// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Local client for PanTerm's control channel v2; `control-types.ts` holds the wire contract.
 *
 * Transport:
 * - Unix, and Windows PanCode: connects to the socket or named pipe in `PANTERM_CONTROL`, one connection per
 *   request, plus one shared connection for `events`.
 * - PanCode inside WSL, which cannot open a Windows named pipe: keeps one `panterm.exe --control-relay` per
 *   channel, started without a shell in the safe tool environment (`src/core/safe-exec.ts`), and starts another
 *   when it dies.
 *
 * Every helper answers a {@link PantermControlResult} and never throws or leaves an unhandled rejection.
 */

import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { createConnection, Socket } from "node:net";
import { isAbsolute, join } from "node:path";
import { readBoundedFileSync } from "../../core/bounded-file.js";
import { isSafeId } from "../../core/safe-id.js";
import { terminalHost } from "../../core/terminal-host.js";
import { errorText } from "../../core/type-guards.js";
import { isSurfaceState } from "../../core/views/surface-state.js";
import { resolvePancodeDirs } from "../../core/xdg.js";
import { statOrNull } from "../programs/paths.js";
import { findExecutableOnPath } from "../programs/resolve.js";
import { deriveWslMountRoot, resolveWindowsPantermLocation } from "./config.js";
import type {
	PantermAttachmentActivity,
	PantermAttachmentState,
	PantermAttachmentStateRequest,
	PantermControlErrorKind,
	PantermControlFailure,
	PantermControlResult,
	PantermEvent,
	PantermFloatOrder,
	PantermFloatRect,
	PantermLaneOutcome,
	PantermLanePolicy,
	PantermLaneRequest,
	PantermLaneResult,
	PantermLayoutNode,
	PantermOpenTabRequest,
	PantermPaneRect,
	PantermPlaceRequest,
	PantermRemoteActionName,
	PantermRemoteActionResult,
	PantermSplitDirection,
	PantermSplitRequest,
	PantermSshWorkspaceBindRequest,
	PantermSshWorkspaceTargetResult,
	PantermSurface,
	PantermSurfaceKind,
	PantermTabColor,
	PantermTabFold,
	PantermTabGrouping,
	PantermTabLayout,
	PantermTabMoveHow,
	PantermTabStatus,
	PantermTabStyle,
	PantermWindowEvent,
	PantermWindowSurface,
	PantermWorkspaceTarget,
	PantermWorkspaceTargetResult,
} from "./control-types.js";
import { LANE_HOST_ID_RE, LANE_ID_RE } from "./remote-lane-fields.js";

/** Environment variable naming the PanTerm Unix socket path or Windows named pipe. */
export const PANTERM_CONTROL_ENV = "PANTERM_CONTROL";
/** Environment variable naming the tab a PanTerm pane's child runs in. */
export const PANTERM_TAB_ENV = "PANTERM_TAB";
/** Environment variable naming the pane a PanTerm pane's child runs in. */
export const PANTERM_PANE_ENV = "PANTERM_PANE";
/** Per-launch 128-bit hex capability handed only to the local launcher for marked SSH panes. */
export const PANTERM_REMOTE_ENV = "PANTERM_REMOTE";
/**
 * Internal `fleet view` flag for a view that has a window tab to itself: it marks the tab with the run's state
 * (#65), titles it and jumps to Panos on `p`.
 */
export const PANTERM_LANE_FLAG = "--panterm-lane";
/**
 * Internal `fleet view` flag beside {@link PANTERM_LANE_FLAG} for a worker tab Panos opened itself (#68): the view
 * closes its tab once the run has ended and the person is not looking at it.
 */
export const PANTERM_CLOSE_AFTER_RUN_FLAG = "--close-after-run";
/** Internal `fleet view` flag naming the Panos tab id to focus on `p` or approval-needed. */
export const PANTERM_PARENT_TAB_FLAG = "--parent-tab";
/** Maximum control frame payload, matching `MAX_FRAME` in `0010-control.patch`. */
const MAX_CONTROL_FRAME_BYTES = 1 << 20;
/** A relay frame adds its sequence field to PanTerm's frame. */
const MAX_RELAY_FRAME_BYTES = MAX_CONTROL_FRAME_BYTES + 32;
/** Default per-request timeout, matching `TIMEOUT` in `0010-control.patch`. */
const DEFAULT_TIMEOUT_MS = 5_000;
/** Default bounded lifetime for a pending `lane-ssh` request that may wait on native operator consent. */
const DEFAULT_LANE_TIMEOUT_MS = 120_000;
const MAX_LANE_TIMEOUT_MS = 300_000;
const RECORD_FIELDS = 9;
const REMOTE_CAPABILITY_RE = /^[0-9a-f]{32}$/u;
const VALID_LANE_POLICIES: ReadonlySet<PantermLanePolicy> = new Set(["tailnet-yolo", "normal", "outside"]);
const VALID_LANE_OUTCOMES: ReadonlySet<PantermLaneOutcome> = new Set(["opened", "allowed", "denied", "failed"]);
const VALID_ATTACHMENT_STATES: ReadonlySet<PantermAttachmentState> = new Set([
	"connecting",
	"attached",
	"disconnected",
	"detached",
	"ended",
]);
const VALID_ATTACHMENT_ACTIVITIES: ReadonlySet<PantermAttachmentActivity> = new Set([
	"idle",
	"working",
	"waiting",
	"done",
	"failed",
	"unknown",
]);

const WINDOWS_NAMED_PIPE_PREFIX = "\\\\.\\pipe\\";
// The channel belongs to the PanTerm process, so a missing one means that PanTerm has exited.
const CHANNEL_GONE = "the PanCode window is no longer running";
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export interface PantermControlOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly timeoutMs?: number;
	readonly platform?: NodeJS.Platform;
	/** Explicit override naming the `panterm.exe` relay binary; the only bypass of exact-version resolution. */
	readonly binaryPath?: string;
}

function failure(kind: PantermControlErrorKind, error: string): PantermControlFailure {
	return { ok: false, kind, error };
}

/** True when `channel` addresses a Windows named pipe (`\\.\pipe\...`). */
export function isWindowsNamedPipeChannel(channel: string): boolean {
	return channel.startsWith(WINDOWS_NAMED_PIPE_PREFIX);
}

/**
 * True only when PanCode draws directly into PanTerm (outside `herdr`) and PanTerm exposed its
 * local control channel via `PANTERM_CONTROL`.
 */
export function isPantermControlAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
	const host = terminalHost(env);
	if (host.panterm === null || host.herdr !== null) return false;
	const channel = env[PANTERM_CONTROL_ENV]?.trim();
	return typeof channel === "string" && channel.length > 0;
}

/**
 * The relay sequence is outside the 1 MiB request budget: the relay removes it before forwarding the frame.
 */
function encodeControlFrame(fields: ReadonlyArray<string>, sequence?: string): Buffer {
	const payload = `${fields.map((field) => field.replaceAll("\0", "")).join("\0")}\0`;
	const bytes = Buffer.byteLength(payload);
	if (bytes > MAX_CONTROL_FRAME_BYTES)
		throw new RangeError(`window control frame exceeds ${MAX_CONTROL_FRAME_BYTES} bytes`);
	const prefix = sequence === undefined ? "" : `${sequence}\0`;
	const frame = Buffer.allocUnsafe(4 + prefix.length + bytes);
	frame.writeUInt32LE(frame.length - 4);
	frame.write(prefix + payload, 4);
	return frame;
}

/** The fields of a NUL-terminated UTF-8 payload, or null when it is empty, unterminated or not UTF-8. */
function decodeControlFields(payload: Uint8Array): string[] | null {
	if (payload.byteLength === 0 || payload[payload.byteLength - 1] !== 0) return null;
	try {
		return UTF8_DECODER.decode(payload.subarray(0, payload.byteLength - 1)).split("\0");
	} catch {
		return null;
	}
}

/** Reply fields as a result: `ok` and its values, or PanTerm's `error` message. */
function parseControlReply(fields: ReadonlyArray<string>): PantermControlResult<{ value: string[] }> {
	const [status, ...rest] = fields;
	if (status === "ok") return { ok: true, value: rest };
	if (status !== "error") return failure("failed", "malformed window control reply");
	return failure("refused", rest[0]?.trim() || "window control error");
}

/** Feed stream chunks; calls `onFrame` with each complete frame's fields, `onError` once on a bad frame. */
function frameReader(
	maxBytes: number,
	onFrame: (fields: string[]) => void,
	onError: (message: string) => void,
): (chunk: Buffer) => void {
	const header = Buffer.allocUnsafe(4);
	let pending: Buffer | null = header;
	let used = 0;
	return (chunk) => {
		let offset = 0;
		while (pending && offset < chunk.length) {
			const copied = chunk.copy(pending, used, offset);
			offset += copied;
			used += copied;
			if (used < pending.length) return;
			used = 0;
			if (pending === header) {
				const length = header.readUInt32LE();
				if (length === 0 || length > maxBytes) {
					pending = null;
					return onError(`malformed window control frame length (${length})`);
				}
				pending = Buffer.allocUnsafe(length);
				continue;
			}
			const decoded = decodeControlFields(pending);
			if (decoded === null) {
				pending = null;
				return onError("malformed window control frame");
			}
			pending = header;
			onFrame(decoded);
		}
	};
}

function clampTimeoutMs(timeoutMs: number | undefined): number {
	if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return DEFAULT_TIMEOUT_MS;
	return Math.max(100, Math.floor(timeoutMs));
}

/** Answers a request's reply frames until `onEnd`; the transport ends it after one frame unless it streams. */
interface ReplySink {
	onFrame(fields: string[]): void;
	onEnd(why: PantermControlFailure): void;
}

/** A started request: `close` drops it without a reply. */
interface OpenRequest {
	close(): void;
}

function socketGone(error: NodeJS.ErrnoException): PantermControlFailure {
	return error.code === "ENOENT" || error.code === "ECONNREFUSED"
		? failure("not-running", CHANNEL_GONE)
		: failure("failed", error.message || "window control socket error");
}

/** One connection to the socket or pipe carrying `frame`; every reply frame goes to `sink` until it closes. */
function openSocketRequest(channel: string, frame: Buffer, sink: ReplySink): OpenRequest {
	let ended = false;
	const socket = createConnection({ path: channel }).unref();
	const end = (why: PantermControlFailure): void => {
		if (ended) return;
		ended = true;
		socket.destroy();
		sink.onEnd(why);
	};
	const read = frameReader(
		MAX_CONTROL_FRAME_BYTES,
		(fields) => {
			if (!ended) sink.onFrame(fields);
		},
		(message) => end(failure("failed", message)),
	);
	socket.on("connect", () => socket.write(frame));
	socket.on("data", read);
	socket.on("error", (error: NodeJS.ErrnoException) => end(socketGone(error)));
	socket.on("close", () => end(failure("failed", "the PanCode window closed the control connection")));
	return {
		close: () => {
			ended = true;
			socket.destroy();
		},
	};
}

let cachedWslLocalAppData: string | null | undefined;

function wslInteropEnv(env: NodeJS.ProcessEnv): Record<string, string> {
	const interop = env.WSL_INTEROP?.trim() || process.env.WSL_INTEROP?.trim();
	return interop ? { WSL_INTEROP: interop } : {};
}

async function probeWslLocalAppData(env: NodeJS.ProcessEnv): Promise<string | null> {
	const cmd = findExecutableOnPath("cmd.exe", { platform: "linux", env }) ?? "/mnt/c/Windows/System32/cmd.exe";
	if (!statOrNull(cmd)?.isFile()) return null;
	// Loaded here so safe-exec's sandbox planning stays out of the eager import graph of every PanTerm consumer.
	const { runCommandVector } = await import("../../core/safe-exec.js");
	const result = await runCommandVector(cmd, ["/d", "/c", "echo", "%LOCALAPPDATA%"], {
		timeoutMs: 2_000,
		maxOutputBytes: 4_096,
		env: wslInteropEnv(env),
	});
	const value = result.exitCode === 0 ? result.stdout.trim() : "";
	return value.length > 0 && !value.includes("%LOCALAPPDATA%") ? value : null;
}

const MAX_WINDOWS_MANIFEST_BYTES = 1_048_576;

interface WslManifestResolution {
	readonly present: boolean;
	readonly binary: string | null;
}

/** The shipped-version panterm.exe in the LocalAppData recorded by `windows.json`, read without probing Windows. */
export function resolveWslManifestPanterm(env: NodeJS.ProcessEnv): WslManifestResolution {
	const manifestPath = join(resolvePancodeDirs().state, "gui", "background", "windows.json");
	let raw: string;
	try {
		raw = readBoundedFileSync(
			manifestPath,
			MAX_WINDOWS_MANIFEST_BYTES,
			() => true,
			() => new Error("Windows launcher manifest is not a small regular file."),
		).toString("utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | null)?.code;
		return { present: code !== "ENOENT", binary: null };
	}
	let parsed: {
		owner?: unknown;
		mode?: unknown;
		appDirectory?: unknown;
		appLocalDirectory?: unknown;
		folders?: unknown;
	};
	try {
		const value: unknown = JSON.parse(raw);
		if (value === null || typeof value !== "object" || Array.isArray(value)) {
			return { present: true, binary: null };
		}
		parsed = value as typeof parsed;
	} catch {
		return { present: true, binary: null };
	}
	if (parsed.owner !== "pancode-gui-windows" || parsed.mode !== "wsl") {
		return { present: true, binary: null };
	}
	const mountRoot = deriveWslMountRoot(parsed.appDirectory, parsed.appLocalDirectory);
	const localAppData =
		Array.isArray(parsed.folders) && typeof parsed.folders[2] === "string" ? parsed.folders[2] : undefined;
	const binary =
		localAppData !== undefined && localAppData.trim().length > 0
			? (resolveWindowsPantermLocation(env, localAppData, mountRoot)?.localPath ?? null)
			: null;
	return { present: true, binary };
}

async function resolveNamedPipeClientBinary(
	env: NodeJS.ProcessEnv,
	explicitBinary: string | undefined,
): Promise<string | null> {
	// Explicit caller/operator override naming a window binary; the only bypass of exact-version resolution.
	if (explicitBinary && explicitBinary.trim().length > 0) return explicitBinary.trim();
	const manifest = resolveWslManifestPanterm(env);
	if (manifest.binary !== null) return manifest.binary;
	const fromEnv = resolveWindowsPantermLocation(env);
	if (fromEnv !== null) return fromEnv.localPath;
	// Keep cmd.exe %LOCALAPPDATA% probe only when windows.json is absent (--no-gui and manual installs omit it).
	if (manifest.present) return null;
	if (cachedWslLocalAppData === undefined) {
		cachedWslLocalAppData = await probeWslLocalAppData(env);
	}
	// Never fall back to PATH, profile scans, or a Linux ELF panterm binary for a Windows named pipe.
	return cachedWslLocalAppData !== null
		? (resolveWindowsPantermLocation(env, cachedWslLocalAppData)?.localPath ?? null)
		: null;
}

// EACCES from WSL is a panterm.exe left 0644 on a drvfs `metadata` mount, which doctor --fix and the installer
// repair, or a drive mounted noexec, which only its mount options can change.
function spawnFailure(error: unknown, binary: string): PantermControlFailure {
	const code = (error as NodeJS.ErrnoException | null)?.code;
	if (code === "ENOENT") return failure("not-found", "panterm.exe not found for named-pipe control channel");
	if (code === "EACCES") {
		let mode = 0;
		try {
			mode = statSync(binary).mode;
		} catch {
			// Unreadable: treat as missing exec bits, the repairable case.
		}
		return (mode & 0o111) === 0
			? failure("not-executable", "panterm.exe is not executable from WSL; run pancode doctor --fix")
			: failure(
					"noexec",
					`WSL refuses to run programs from the drive holding ${binary}; check its mount options for noexec`,
				);
	}
	return failure("failed", errorText(error) || "failed to launch panterm.exe --control-relay");
}

interface Transport {
	readonly key: string;
	open(fields: ReadonlyArray<string>, sink: ReplySink): OpenRequest;
}

const relays = new Map<string, Transport>();

/** A channel the relay could not open: missing or refused means its PanTerm exited. */
function unreachable(message: string | undefined): PantermControlFailure {
	return /\(os error (?:2|61|111)\)/u.test(message ?? "")
		? failure("not-running", CHANNEL_GONE)
		: failure("failed", message?.trim() || "window control channel unreachable");
}

async function relayFor(
	channel: string,
	env: NodeJS.ProcessEnv,
	binaryPath: string | undefined,
): Promise<PantermControlResult<{ transport: Transport }>> {
	const binary = await resolveNamedPipeClientBinary(env, binaryPath);
	if (binary === null) return failure("not-found", "panterm.exe not found for named-pipe control channel");
	const key = `${binary}\0${channel}`;
	// Loaded here so safe-exec's sandbox planning stays out of the eager import graph of every PanTerm consumer.
	const { buildSafeToolEnv } = await import("../../core/safe-exec.js");
	const running = relays.get(key);
	if (running) return { ok: true, transport: running };
	let child: ChildProcessWithoutNullStreams;
	try {
		child = spawn(binary, ["--control-relay"], {
			stdio: "pipe",
			shell: false,
			windowsHide: true,
			// The safe environment drops PANTERM_CONTROL so tool commands never reach this terminal; the relay is
			// PanTerm's own client and needs exactly that, carried into Windows by WSLENV, plus WSL_INTEROP on WSL.
			env: {
				...buildSafeToolEnv({}, env),
				...wslInteropEnv(env),
				[PANTERM_CONTROL_ENV]: channel,
				WSLENV: PANTERM_CONTROL_ENV,
			},
		});
	} catch (error) {
		return spawnFailure(error, binary);
	}
	const sinks = new Map<string, ReplySink>();
	let nextSeq = 1;
	let stderr = "";
	let ended: PantermControlFailure | undefined;
	const transport: Transport = {
		key,
		open(fields, sink) {
			if (ended) throw new Error(ended.error);
			const seq = String(nextSeq++);
			const frame = encodeControlFrame(fields, seq);
			sinks.set(seq, sink);
			child.stdin.write(frame);
			return {
				close() {
					if (!sinks.delete(seq)) return;
					// The relay has no cancel verb. EOF releases its event pipe once all
					// one-shot replies drain; a subsequent subscriber gets a fresh bridge.
					if (
						(fields[0] === "events" || fields[0] === "watch-window" || fields[0] === "watch-window-2") &&
						relays.get(key) === transport
					)
						relays.delete(key);
					if (!sinks.size && relays.get(key) !== transport) child.stdin.end();
				},
			};
		},
	};
	relays.set(key, transport);
	const die = (why: PantermControlFailure): void => {
		if (ended) return;
		ended = why;
		if (relays.get(key) === transport) relays.delete(key);
		if (child.exitCode === null && child.signalCode === null) child.kill();
		for (const sink of sinks.values()) sink.onEnd(why);
		sinks.clear();
	};
	const read = frameReader(
		MAX_RELAY_FRAME_BYTES,
		([seq, ...reply]) => {
			const sink = seq === undefined ? undefined : sinks.get(seq);
			if (sink === undefined) return;
			if (reply[0] === "unreachable") sink.onEnd(unreachable(reply[1]));
			else if (reply.length > 0) sink.onFrame(reply);
			else sink.onEnd(failure("failed", "the PanCode window closed the control connection"));
		},
		(message) => die(failure("failed", message)),
	);
	child.stdout.on("data", read);
	child.stderr.on("data", (chunk: Buffer) => {
		if (stderr.length < 4096) stderr += chunk.subarray(0, 4096 - stderr.length).toString("utf8");
	});
	// Only outstanding requests' timers hold the client open, never an idle bridge.
	child.unref();
	for (const stream of [child.stdin, child.stdout, child.stderr]) {
		if (stream instanceof Socket) stream.unref();
		stream.on("error", (error) => die(failure("failed", errorText(error))));
	}
	child.on("error", (error) => die(spawnFailure(error, binary)));
	child.on("close", (code) => {
		die(failure("failed", stderr.trim() || `panterm.exe --control-relay exited with code ${code}`));
	});
	return { ok: true, transport };
}

/**
 * Open one isolated `panterm.exe --control-relay` child for a private long-lived request stream (`lane-ssh`).
 * Unlike the shared relay pool, closing this request immediately terminates the relay child and tears down its
 * Windows named pipe connection so PanTerm cancels any pending modal without waiting on other traffic.
 */
async function openPrivateRelayRequest(
	channel: string,
	env: NodeJS.ProcessEnv,
	binaryPath: string | undefined,
	fields: ReadonlyArray<string>,
	sink: ReplySink,
): Promise<{ readonly ok: true; readonly request: OpenRequest } | PantermControlFailure> {
	const binary = await resolveNamedPipeClientBinary(env, binaryPath);
	if (binary === null) return failure("not-found", "panterm.exe not found for named-pipe control channel");
	const { buildSafeToolEnv } = await import("../../core/safe-exec.js");
	let child: ChildProcessWithoutNullStreams;
	try {
		child = spawn(binary, ["--control-relay"], {
			stdio: "pipe",
			shell: false,
			windowsHide: true,
			env: {
				...buildSafeToolEnv({}, env),
				...wslInteropEnv(env),
				[PANTERM_CONTROL_ENV]: channel,
				WSLENV: PANTERM_CONTROL_ENV,
			},
		});
	} catch (error) {
		return spawnFailure(error, binary);
	}
	const seq = "1";
	let closed = false;
	let stderr = "";
	const stopChild = (): void => {
		try {
			child.stdin.end();
		} catch {
			// Best-effort EOF when closing a dedicated relay.
		}
		if (child.exitCode === null && child.signalCode === null) child.kill();
	};
	const end = (why: PantermControlFailure): void => {
		if (closed) return;
		closed = true;
		stopChild();
		sink.onEnd(why);
	};
	const read = frameReader(
		MAX_RELAY_FRAME_BYTES,
		([replySeq, ...reply]) => {
			if (closed || replySeq !== seq) return;
			if (reply[0] === "unreachable") end(unreachable(reply[1]));
			else if (reply.length > 0) sink.onFrame(reply);
			else end(failure("failed", "the PanCode window closed the control connection"));
		},
		(message) => end(failure("failed", message)),
	);
	child.stdout.on("data", read);
	child.stderr.on("data", (chunk: Buffer) => {
		if (stderr.length < 4096) stderr += chunk.subarray(0, 4096 - stderr.length).toString("utf8");
	});
	child.unref();
	for (const stream of [child.stdin, child.stdout, child.stderr]) {
		if (stream instanceof Socket) stream.unref();
		stream.on("error", (error) => end(failure("failed", errorText(error))));
	}
	child.on("error", (error) => end(spawnFailure(error, binary)));
	child.on("close", (code) => {
		end(failure("failed", stderr.trim() || `panterm.exe --control-relay exited with code ${code}`));
	});
	try {
		child.stdin.write(encodeControlFrame(fields, seq));
	} catch (error) {
		end(failure("failed", errorText(error)));
	}
	return {
		ok: true,
		request: {
			close: () => {
				if (closed) return;
				closed = true;
				stopChild();
			},
		},
	};
}

async function openPrivateControlStream(
	fields: ReadonlyArray<string>,
	sink: ReplySink,
	options: PantermControlOptions,
): Promise<{ readonly ok: true; readonly request: OpenRequest } | PantermControlFailure> {
	const env = options.env ?? process.env;
	if (!isPantermControlAvailable(env)) return failure("unavailable", "window control channel is unavailable");
	const channel = (env[PANTERM_CONTROL_ENV] ?? "").trim();
	const platform = options.platform ?? process.platform;
	if (isWindowsNamedPipeChannel(channel) && platform !== "win32") {
		return openPrivateRelayRequest(channel, env, options.binaryPath, fields, sink);
	}
	try {
		return { ok: true, request: openSocketRequest(channel, encodeControlFrame(fields), sink) };
	} catch (error) {
		return failure("failed", errorText(error));
	}
}

async function connectTransport(
	options: PantermControlOptions,
): Promise<{ readonly ok: true; readonly transport: Transport } | PantermControlFailure> {
	const env = options.env ?? process.env;
	if (!isPantermControlAvailable(env)) return failure("unavailable", "window control channel is unavailable");
	const channel = (env[PANTERM_CONTROL_ENV] ?? "").trim();
	const platform = options.platform ?? process.platform;
	if (isWindowsNamedPipeChannel(channel) && platform !== "win32") return relayFor(channel, env, options.binaryPath);
	return {
		ok: true,
		transport: {
			key: channel,
			open: (fields, sink) => openSocketRequest(channel, encodeControlFrame(fields), sink),
		},
	};
}

/**
 * Send one raw request and answer PanTerm's reply. Never throws; a failure says why: unavailable, gone, timed
 * out, refused by PanTerm, or a relay that cannot run.
 */
async function sendPantermControl(
	fields: ReadonlyArray<string>,
	options: PantermControlOptions = {},
): Promise<PantermControlResult<{ value: string[] }>> {
	try {
		const connected = await connectTransport(options);
		if (!connected.ok) return connected;
		const timeoutMs = clampTimeoutMs(options.timeoutMs);
		return await new Promise((resolve) => {
			function settle(result: PantermControlResult<{ value: string[] }>): void {
				clearTimeout(timer);
				request.close();
				resolve(result);
			}
			const request = connected.transport.open(fields, {
				onFrame: (reply) => settle(parseControlReply(reply)),
				onEnd: settle,
			});
			const timer = setTimeout(() => settle(failure("timeout", "window control request timed out")), timeoutMs);
		});
	} catch (error) {
		return failure("failed", errorText(error));
	}
}

const INTEGER = /^-?\d+$/u;

function isSurfaceKind(value: string | undefined): value is PantermSurfaceKind {
	return value === "tab" || value === "pane";
}

/** Records of `fields` fields each: the nine `list` answers, or `list-all`'s ten, which end in the hidden flag. */
function parseSurfaces(values: ReadonlyArray<string>, fields: number = RECORD_FIELDS): PantermSurface[] | null {
	if (values.length % fields !== 0) return null;
	const surfaces: PantermSurface[] = [];
	for (let at = 0; at < values.length; at += fields) {
		const [kind, id, tabId, focused, title, cwd, pid, exit, tag, hidden] = values.slice(at, at + fields);
		if (!isSurfaceKind(kind) || !id || !tabId || (focused !== "0" && focused !== "1")) return null;
		if (fields > RECORD_FIELDS && hidden !== "0" && hidden !== "1") return null;
		if (title === undefined || cwd === undefined || tag === undefined) return null;
		if (pid === undefined || (pid !== "" && !/^\d+$/u.test(pid))) return null;
		if (exit === undefined || (exit !== "" && !INTEGER.test(exit))) return null;
		surfaces.push({
			id,
			kind,
			tabId,
			title,
			cwd,
			pid: pid === "" ? null : Number(pid),
			focused: focused === "1",
			...(exit !== "" ? { exited: { code: Number(exit) } } : {}),
			...(tag !== "" ? { tag } : {}),
			...(hidden === "1" ? { hidden: true as const } : {}),
		});
	}
	return surfaces;
}

const TAB_COLORS: ReadonlySet<PantermTabColor | "custom"> = new Set([
	"default",
	"red",
	"orange",
	"yellow",
	"green",
	"blue",
	"purple",
	"custom",
]);
const TAB_GROUPINGS: ReadonlySet<PantermTabGrouping> = new Set(["auto", "none", "set"]);
const TAB_FOLDS: ReadonlySet<PantermTabFold> = new Set(["manual", "auto"]);

function isNatural(value: string | undefined): value is string {
	return value !== undefined && /^\d+$/u.test(value) && Number.isSafeInteger(Number(value));
}

function parseFloatRectFields(
	x: string | undefined,
	y: string | undefined,
	width: string | undefined,
	height: string | undefined,
): PantermFloatRect | null {
	if (!isNatural(x) || !isNatural(y) || !isNatural(width) || !isNatural(height)) return null;
	const rect: PantermFloatRect = { x: Number(x), y: Number(y), width: Number(width), height: Number(height) };
	if (rect.width <= 0 || rect.height <= 0 || rect.x + rect.width > 1000 || rect.y + rect.height > 1000) return null;
	return rect;
}

function parseWindowEvent(fields: string[], extended: boolean): PantermWindowEvent | null {
	const [type, id] = fields;
	if (type === "ready" || type === "sync") return fields.length === 1 ? { type } : null;
	if (type === "removed") return fields.length === 2 && id && /^\d+$/u.test(id) ? { type, id } : null;
	if (type !== "surface") return null;
	if (extended ? fields.length < 35 : fields.length !== 21) return null;
	const base = parseSurfaces(fields.slice(1, 11), 10)?.[0];
	const [windowId, order, place, x, y, width, height, z, status, ref] = fields.slice(11, 21);
	if (!base || !/^\d+$/u.test(base.id) || !/^\d+$/u.test(base.tabId) || !windowId || !isSurfaceState(status))
		return null;
	if (place !== "tab" && place !== "tile" && place !== "float" && place !== "parked") return null;
	if (base.hidden ? place !== "parked" : base.kind === "tab" ? place !== "tab" : place !== "tile" && place !== "float")
		return null;
	if (!isNatural(order) || !isNatural(z) || (place === "float" ? Number(z) === 0 : Number(z) !== 0)) return null;
	let rect: PantermPaneRect | undefined;
	if (place === "tile" || place === "float") {
		if (![x, y, width, height].every(isNatural)) return null;
		rect = { paneId: base.id, x: Number(x), y: Number(y), width: Number(width), height: Number(height) };
	} else if (x || y || width || height) return null;
	const surfaceBase: PantermWindowSurface = {
		...base,
		windowId,
		order: Number(order),
		place,
		z: Number(z),
		status,
		extended,
		...(rect ? { rect } : {}),
		...(ref ? { ref } : {}),
	};
	if (!extended) return { type, surface: surfaceBase };
	const [color, pinned, group, grouping, folded, fold, mark, zoomed, share, fx, fy, fw, fh, label] = fields.slice(
		21,
		35,
	);
	if (base.kind === "tab") {
		if (zoomed || share || fx || fy || fw || fh || label) return null;
		if (!color || !TAB_COLORS.has(color as PantermTabColor | "custom")) return null;
		if (pinned !== "0" && pinned !== "1") return null;
		if (group === undefined || !grouping || !TAB_GROUPINGS.has(grouping as PantermTabGrouping)) return null;
		if (base.hidden ? folded !== "" : folded !== "0" && folded !== "1") return null;
		if (group === "" ? fold !== "" : !fold || !TAB_FOLDS.has(fold as PantermTabFold)) return null;
		if (mark === undefined || (mark !== "" && !isSurfaceState(mark))) return null;
		return {
			type,
			surface: {
				...surfaceBase,
				color: color as PantermTabColor | "custom",
				pinned: pinned === "1",
				...(group !== "" ? { group } : {}),
				grouping: grouping as PantermTabGrouping,
				...(folded !== "" ? { folded: folded === "1" } : {}),
				...(fold !== "" ? { fold: fold as PantermTabFold } : {}),
				...(mark !== "" ? { mark } : {}),
			},
		};
	}
	if (color || pinned || group || grouping || folded || fold || mark) return null;
	if (zoomed !== "0" && zoomed !== "1") return null;
	if (share === undefined || (share !== "" && (!isNatural(share) || Number(share) > 1000))) return null;
	let floatRect: PantermFloatRect | undefined;
	if (place === "float") {
		const parsed = parseFloatRectFields(fx, fy, fw, fh);
		if (parsed === null) return null;
		floatRect = parsed;
	} else if (fx || fy || fw || fh) return null;
	if (label === undefined) return null;
	return {
		type,
		surface: {
			...surfaceBase,
			zoomed: zoomed === "1",
			...(share !== "" ? { share: Number(share) } : {}),
			...(floatRect ? { floatRect } : {}),
			...(label !== "" ? { label } : {}),
		},
	};
}

type WindowUpdate = { type: "snapshot"; surfaces: readonly PantermWindowSurface[] };

/** Never publish a partial batch. A removal only names one id; its children may have moved. */
function windowBatches() {
	const records = new Map<string, PantermWindowSurface>();
	let ready = false;
	return (event: PantermWindowEvent): WindowUpdate | null | false => {
		if (event.type === "surface") {
			records.set(event.surface.id, event.surface);
			return null;
		}
		if (event.type === "removed") {
			if (!ready) return false;
			records.delete(event.id);
			return null;
		}
		if (ready !== (event.type === "sync")) return false;
		ready = true;
		const byTab = new Map<string, PantermWindowSurface[]>();
		const tabs: PantermWindowSurface[] = [];
		for (const surface of records.values()) {
			if (surface.kind === "tab") tabs.push(surface);
			else {
				const panes = byTab.get(surface.tabId) ?? [];
				panes.push(surface);
				byTab.set(surface.tabId, panes);
			}
		}
		tabs.sort(
			(a, b) => a.windowId.localeCompare(b.windowId) || Number(!!a.hidden) - Number(!!b.hidden) || a.order - b.order,
		);
		const surfaces = tabs.flatMap((tab) => [tab, ...(byTab.get(tab.id) ?? []).sort((a, b) => a.order - b.order)]);
		return surfaces.length === records.size ? { type: "snapshot", surfaces } : false;
	};
}

function parseEvent(fields: ReadonlyArray<string>): PantermEvent | null {
	const [type, ...rest] = fields;
	if (type === "opened") {
		const surface = parseSurfaces(rest)?.[0];
		return surface !== undefined && rest.length === RECORD_FIELDS ? { type, surface } : null;
	}
	if (type === "exited") {
		const [id, code] = rest;
		return rest.length === 2 && id && INTEGER.test(code ?? "") ? { type, id, code: Number(code) } : null;
	}
	if (type === "hidden" || type === "shown") return rest.length === 1 && rest[0] ? { type, id: rest[0] } : null;
	const [kind, id, value] = rest;
	if (!isSurfaceKind(kind) || !id) return null;
	if (type === "focus" && rest.length === 2) return { type, kind, id };
	if (type === "closed" && rest.length === 3 && value) return { type, kind, id, tabId: value };
	if (type === "title" && rest.length === 3 && value !== undefined) return { type, kind, id, title: value };
	return null;
}

/** Every tab and pane, per window each tab then its panes in view order. */
export async function listPantermSurfaces(
	options: PantermControlOptions = {},
): Promise<PantermControlResult<{ surfaces: PantermSurface[] }>> {
	const reply = await sendPantermControl(["list"], options);
	if (!reply.ok) return reply;
	const surfaces = parseSurfaces(reply.value);
	return surfaces !== null ? { ok: true, surfaces } : failure("failed", "malformed window control reply");
}

/**
 * Every tab and pane with the hidden ones (#63): `list`, then each hidden tab with its panes, marked `hidden`. A
 * window that knows no hidden tabs refuses the request and is listed as it always was.
 */
export async function listPantermWindow(
	options: PantermControlOptions = {},
): Promise<PantermControlResult<{ surfaces: PantermSurface[] }>> {
	const reply = await sendPantermControl(["list-all"], options);
	if (!reply.ok) return unknownPantermRequest(reply) ? await listPantermSurfaces(options) : reply;
	const surfaces = parseSurfaces(reply.value, RECORD_FIELDS + 1);
	return surfaces !== null ? { ok: true, surfaces } : failure("failed", "malformed window control reply");
}

const RECT_FIELDS = 5;

/** Where every pane of every visible tab sits in its tab, for telling what is left of, right of, above or below what. */
export async function layoutPantermPanes(
	options: PantermControlOptions = {},
): Promise<PantermControlResult<{ panes: PantermPaneRect[] }>> {
	const reply = await sendPantermControl(["layout"], options);
	if (!reply.ok) return reply;
	const panes: PantermPaneRect[] = [];
	for (let at = 0; at < reply.value.length; at += RECT_FIELDS) {
		const [paneId, ...numbers] = reply.value.slice(at, at + RECT_FIELDS);
		if (!paneId || numbers.length !== RECT_FIELDS - 1 || numbers.some((value) => !/^\d+$/u.test(value)))
			return failure("failed", "malformed window control reply");
		const [x, y, width, height] = numbers.map(Number) as [number, number, number, number];
		panes.push({ paneId, x, y, width, height });
	}
	return { ok: true, panes };
}

/** Only an unknown verb permits retrying a launch on the old protocol. */
export function unknownPantermRequest(result: PantermControlFailure): boolean {
	return result.kind === "refused" && /^unknown request\b/iu.test(result.error);
}

export async function placePantermPane(
	input: PantermPlaceRequest,
	options: PantermControlOptions = {},
): Promise<PantermControlResult<{ tabId: string; paneId: string }>> {
	const rect = input.where === "float" ? input.rect : undefined;
	const fields = [
		"place-pane",
		input.source,
		input.where,
		"target" in input ? input.target : "",
		"ratio" in input && input.ratio !== undefined ? String(input.ratio) : "",
		...(rect ? [rect.x, rect.y, rect.width, rect.height].map(String) : ["", "", "", ""]),
		input.focus ? "1" : "0",
	];
	if (input.launch) {
		const launch = launchFields(input.launch);
		if (!launch.ok) return launch;
		const { cwd, title, tag, ref, program } = input.launch;
		fields.push(cwd ?? "", title ?? "", tag ?? "", ref ?? "", ...launch.fields);
		if (!program) fields.push("");
	} else if (!/^\d+$/u.test(input.source)) return failure("refused", "a move requires a pane id");
	const reply = await sendPantermControl(fields, options);
	if (!reply.ok) return reply;
	const [tabId, paneId] = reply.value;
	if (
		reply.value.length !== 2 ||
		!tabId ||
		!paneId ||
		!/^\d+$/u.test(tabId) ||
		!/^\d+$/u.test(paneId) ||
		(!input.launch && paneId !== input.source)
	)
		return failure("failed", "malformed place-pane reply");
	return { ok: true, tabId, paneId };
}

/** `n`, `NAME=value` x `n`, then the program and its arguments, as `open-tab` and `open-pane` end. */
function launchFields(
	input: PantermOpenTabRequest | PantermSplitRequest,
): { readonly ok: true; readonly fields: string[] } | PantermControlFailure {
	const env: string[] = [];
	for (const [name, value] of Object.entries(input.env ?? {})) {
		if (name.length === 0 || /[=\0:/]/u.test(name)) {
			return failure("refused", "invalid launch environment variable name");
		}
		const upper = name.toUpperCase();
		if (upper.startsWith("PANTERM_") || upper === "WSLENV") {
			return failure("refused", `${name} is set by the PanCode window`);
		}
		env.push(`${name}=${value}`);
	}
	const command = input.program !== undefined && input.program.length > 0 ? [input.program, ...(input.args ?? [])] : [];
	return { ok: true, fields: [String(env.length), ...env, ...command] };
}

/** Open a tab in the focused PanTerm window, in the strip or hidden; answers the tab's id and its first pane's. */
export async function openPantermTab(
	input: PantermOpenTabRequest,
	options: PantermControlOptions = {},
): Promise<PantermControlResult<{ tabId: string; paneId: string }>> {
	const placed = await placePantermPane(
		{
			source: "new",
			where: input.hidden ? "parked" : "tab",
			focus: !input.hidden,
			launch: input,
		},
		options,
	);
	return !placed.ok && unknownPantermRequest(placed) ? openLegacyPantermTab(input, options) : placed;
}

export async function openLegacyPantermTab(
	input: PantermOpenTabRequest,
	options: PantermControlOptions = {},
): Promise<PantermControlResult<{ tabId: string; paneId: string }>> {
	const launch = launchFields(input);
	if (!launch.ok) return launch;
	const reply = await sendPantermControl(
		[
			input.hidden === true ? "open-tab-hidden" : "open-tab",
			input.cwd ?? "",
			input.title ?? "",
			input.tag ?? "",
			...launch.fields,
		],
		options,
	);
	if (!reply.ok) return reply;
	const [tabId, paneId] = reply.value;
	if (!tabId || !paneId) return failure("failed", "window control reply omitted the tab id");
	return { ok: true, tabId, paneId };
}

/** Split a pane (or a tab's active pane, or the focused pane) and answer the new pane's id. */
export async function splitPantermPane(
	input: PantermSplitRequest,
	options: PantermControlOptions = {},
): Promise<PantermControlResult<{ paneId: string }>> {
	const launch = launchFields(input);
	if (!launch.ok) return launch;
	const reply = await sendPantermControl(
		[
			"open-pane",
			input.target?.trim() ?? "",
			input.direction,
			input.ratio !== undefined ? String(input.ratio) : "",
			input.cwd ?? "",
			input.tag ?? "",
			...launch.fields,
		],
		options,
	);
	if (!reply.ok) return reply;
	const [paneId] = reply.value;
	return paneId ? { ok: true, paneId } : failure("failed", "window control reply omitted the pane id");
}

async function sendSurfaceRequest(
	verb: string,
	id: string,
	rest: ReadonlyArray<string>,
	options: PantermControlOptions,
): Promise<PantermControlResult> {
	const trimmed = id.trim();
	if (trimmed.length === 0) return failure("failed", "a window tab or pane id is required");
	const reply = await sendPantermControl([verb, trimmed, ...rest], options);
	return reply.ok ? { ok: true } : reply;
}

/** Close a pane, or a tab with its panes; PanTerm refuses a window's last tab. */
export function closePantermSurface(id: string, options: PantermControlOptions = {}): Promise<PantermControlResult> {
	return sendSurfaceRequest("close", id, [], options);
}

/** Take a tab out of the strip; what runs in it keeps running (#63). PanTerm refuses a window's last visible tab. */
export function hidePantermTab(tabId: string, options: PantermControlOptions = {}): Promise<PantermControlResult> {
	return sendSurfaceRequest("hide", tabId, [], options);
}

/** Put a hidden tab back in the strip, without selecting it. */
export function showPantermTab(tabId: string, options: PantermControlOptions = {}): Promise<PantermControlResult> {
	return sendSurfaceRequest("show", tabId, [], options);
}

/** Select a tab or pane and raise its PanTerm window, unless that window is hidden (tray or `--hidden`). */
export function focusPantermTab(id: string, options: PantermControlOptions = {}): Promise<PantermControlResult> {
	return sendSurfaceRequest("focus", id, [], options);
}

/** Name a tab; an empty title restores PanTerm's automatic one. */
export function titlePantermTab(
	tabId: string,
	title: string,
	options: PantermControlOptions = {},
): Promise<PantermControlResult> {
	return sendSurfaceRequest("title", tabId, [title], options);
}

/**
 * Set the status mark a tab carries in the strip, leaving its color and pin alone. `id` is a tab, or one pane of it:
 * the window then shows the tab the most urgent state among its panes.
 */
export function markPantermTab(
	id: string,
	status: PantermTabStatus,
	options: PantermControlOptions = {},
): Promise<PantermControlResult> {
	return sendSurfaceRequest("style-tab", id, ["", status, ""], options);
}

/** Set any subset of a tab's colour, status mark and pin state over `style-tab` (panes take only `status`). */
export function stylePantermTab(
	id: string,
	style: PantermTabStyle,
	options: PantermControlOptions = {},
): Promise<PantermControlResult> {
	return sendSurfaceRequest(
		"style-tab",
		id,
		[style.color ?? "", style.status ?? "", style.pinned === undefined ? "" : style.pinned ? "1" : "0"],
		options,
	);
}

/** Set a pane's share of its split (PanTerm clamps to 0.1..0.9). */
export function resizePantermPane(
	paneId: string,
	ratio: number,
	options: PantermControlOptions = {},
): Promise<PantermControlResult> {
	return sendSurfaceRequest("resize", paneId, [String(ratio)], options);
}

/** Type `text` into a pane (a tab: its active pane) as if typed; `\r` is Enter. */
export function sendPantermText(
	id: string,
	text: string,
	options: PantermControlOptions = {},
): Promise<PantermControlResult> {
	return sendSurfaceRequest("send", id, [text], options);
}

/** Reorder a strip tab (`index`, `first`, `last`, `before`, `after`) without selecting it; answers its final index. */
export async function movePantermTab(
	id: string,
	how: PantermTabMoveHow,
	ref = "",
	options: PantermControlOptions = {},
): Promise<PantermControlResult<{ index: number }>> {
	const trimmed = id.trim();
	if (trimmed.length === 0) return failure("failed", "a window tab or pane id is required");
	const reply = await sendPantermControl(["move-tab", trimmed, how, ref], options);
	if (!reply.ok) return reply;
	const [index] = reply.value;
	if (reply.value.length !== 1 || !isNatural(index)) return failure("failed", "malformed move-tab reply");
	return { ok: true, index: Number(index) };
}

/** Set a tab's grouping mode (`auto`, `none`, `set`) and key; answers the effective group key and strip index. */
export async function groupPantermTab(
	id: string,
	mode: PantermTabGrouping,
	key = "",
	options: PantermControlOptions = {},
): Promise<PantermControlResult<{ group: string; index: number }>> {
	const trimmed = id.trim();
	if (trimmed.length === 0) return failure("failed", "a window tab or pane id is required");
	const reply = await sendPantermControl(["group-tab", trimmed, mode, key], options);
	if (!reply.ok) return reply;
	const [group, index] = reply.value;
	if (reply.value.length !== 2 || group === undefined || !isNatural(index))
		return failure("failed", "malformed group-tab reply");
	return { ok: true, group, index: Number(index) };
}

/** Manually fold (`on=true`) or return to automatic folding (`on=false`) for a tab's group. */
export async function foldPantermGroup(
	id: string,
	on: boolean,
	options: PantermControlOptions = {},
): Promise<PantermControlResult<{ group: string; folded: boolean }>> {
	const trimmed = id.trim();
	if (trimmed.length === 0) return failure("failed", "a window tab or pane id is required");
	const reply = await sendPantermControl(["fold-group", trimmed, on ? "1" : "0"], options);
	if (!reply.ok) return reply;
	const [group, folded] = reply.value;
	if (reply.value.length !== 2 || group === undefined || (folded !== "0" && folded !== "1"))
		return failure("failed", "malformed fold-group reply");
	return { ok: true, group, folded: folded === "1" };
}

/** Reorder a floating pane (`front`, `back`, `up`, `down`, or 1..count) without changing focus. */
export async function orderPantermFloat(
	id: string,
	to: PantermFloatOrder,
	options: PantermControlOptions = {},
): Promise<PantermControlResult<{ z: number; count: number }>> {
	const trimmed = id.trim();
	if (trimmed.length === 0) return failure("failed", "a window tab or pane id is required");
	const reply = await sendPantermControl(["float-order", trimmed, String(to)], options);
	if (!reply.ok) return reply;
	const [z, count] = reply.value;
	if (reply.value.length !== 2 || !isNatural(z) || !isNatural(count) || Number(z) === 0 || Number(count) === 0)
		return failure("failed", "malformed float-order reply");
	return { ok: true, z: Number(z), count: Number(count) };
}

/** Zoom (`on=true`) or unzoom (`on=false`) a tiled pane; answers the tab's zoomed pane id, or null. */
export async function zoomPantermPane(
	id: string,
	on: boolean,
	options: PantermControlOptions = {},
): Promise<PantermControlResult<{ zoomed: string | null }>> {
	const trimmed = id.trim();
	if (trimmed.length === 0) return failure("failed", "a window tab or pane id is required");
	const reply = await sendPantermControl(["zoom-pane", trimmed, on ? "1" : "0"], options);
	if (!reply.ok) return reply;
	const [zoomed] = reply.value;
	if (reply.value.length !== 1 || zoomed === undefined || (zoomed !== "" && !/^\d+$/u.test(zoomed)))
		return failure("failed", "malformed zoom-pane reply");
	return { ok: true, zoomed: zoomed === "" ? null : zoomed };
}

/** Set a pane's label (empty clears it), separate from the program's OSC terminal title. */
export function titlePantermPane(
	id: string,
	text: string,
	options: PantermControlOptions = {},
): Promise<PantermControlResult> {
	return sendSurfaceRequest("title-pane", id, [text], options);
}

/** Focus the next pane waiting for input; answers its tab and pane ids. */
export async function focusNextWaitingPanterm(
	options: PantermControlOptions = {},
): Promise<PantermControlResult<{ tabId: string; paneId: string }>> {
	const reply = await sendPantermControl(["next-waiting"], options);
	if (!reply.ok) return reply;
	const [tabId, paneId] = reply.value;
	if (reply.value.length !== 2 || !tabId || !paneId || !/^\d+$/u.test(tabId) || !/^\d+$/u.test(paneId))
		return failure("failed", "malformed next-waiting reply");
	return { ok: true, tabId, paneId };
}

function encodeLayoutNode(node: PantermLayoutNode, out: string[]): void {
	if ("pane" in node) {
		out.push("p", node.pane);
		return;
	}
	out.push("s", node.split, String(node.ratio));
	encodeLayoutNode(node.first, out);
	encodeLayoutNode(node.second, out);
}

function encodeTabLayout(layout: PantermTabLayout): string[] {
	const out: string[] = [layout.zoomed ?? "", String(layout.floats.length)];
	for (const float of layout.floats) {
		out.push(float.pane, String(float.rect.x), String(float.rect.y), String(float.rect.width), String(float.rect.height));
	}
	encodeLayoutNode(layout.tiles, out);
	return out;
}

function decodeTabLayout(fields: ReadonlyArray<string>): PantermTabLayout | null {
	if (fields.length < 2) return null;
	const zoomedField = fields[0];
	const nfloatField = fields[1];
	if (zoomedField === undefined || (zoomedField !== "" && !/^\d+$/u.test(zoomedField))) return null;
	if (!isNatural(nfloatField)) return null;
	const nfloat = Number(nfloatField);
	let cursor = 2;
	if (cursor + nfloat * 5 > fields.length) return null;
	const floats: Array<{ readonly pane: string; readonly rect: PantermFloatRect }> = [];
	for (let index = 0; index < nfloat; index += 1) {
		const pane = fields[cursor];
		const rect = parseFloatRectFields(fields[cursor + 1], fields[cursor + 2], fields[cursor + 3], fields[cursor + 4]);
		cursor += 5;
		if (!pane || !/^\d+$/u.test(pane) || rect === null) return null;
		floats.push({ pane, rect });
	}
	const readNode = (depth: number): PantermLayoutNode | null => {
		if (depth > 16 || cursor >= fields.length) return null;
		const tag = fields[cursor++];
		if (tag === "p") {
			const pane = fields[cursor++];
			return pane && /^\d+$/u.test(pane) ? { pane } : null;
		}
		if (tag === "s") {
			const split = fields[cursor++];
			const ratioField = fields[cursor++];
			if ((split !== "right" && split !== "down") || !isNatural(ratioField)) return null;
			const ratio = Number(ratioField);
			if (ratio < 100 || ratio > 900) return null;
			const first = readNode(depth + 1);
			if (first === null) return null;
			const second = readNode(depth + 1);
			if (second === null) return null;
			return { split: split as PantermSplitDirection, ratio, first, second };
		}
		return null;
	};
	const tiles = readNode(0);
	if (tiles === null || cursor !== fields.length) return null;
	return { zoomed: zoomedField === "" ? null : zoomedField, floats, tiles };
}

/** Read a tab's split tree, floats and zoomed pane. */
export async function readPantermTabLayout(
	id: string,
	options: PantermControlOptions = {},
): Promise<PantermControlResult<{ layout: PantermTabLayout }>> {
	const trimmed = id.trim();
	if (trimmed.length === 0) return failure("failed", "a window tab or pane id is required");
	const reply = await sendPantermControl(["tab-layout", trimmed], options);
	if (!reply.ok) return reply;
	const layout = decodeTabLayout(reply.value);
	return layout !== null ? { ok: true, layout } : failure("failed", "malformed tab-layout reply");
}

/** Atomically rebuild a tab's split tree, floats and zoom over its existing panes. */
export async function applyPantermTabLayout(
	id: string,
	layout: PantermTabLayout,
	options: PantermControlOptions = {},
): Promise<PantermControlResult<{ layout: PantermTabLayout }>> {
	const trimmed = id.trim();
	if (trimmed.length === 0) return failure("failed", "a window tab or pane id is required");
	const reply = await sendPantermControl(["apply-layout", trimmed, ...encodeTabLayout(layout)], options);
	if (!reply.ok) return reply;
	const next = decodeTabLayout(reply.value);
	return next !== null ? { ok: true, layout: next } : failure("failed", "malformed apply-layout reply");
}

/** Exchange two live local panes between their slots within one window; answers each pane's resulting tab id. */
export async function swapPantermPanes(
	a: string,
	b: string,
	options: PantermControlOptions = {},
): Promise<PantermControlResult<{ tabA: string; tabB: string }>> {
	const trimmedA = a.trim();
	const trimmedB = b.trim();
	if (trimmedA.length === 0 || trimmedB.length === 0) return failure("failed", "two window pane ids are required");
	const reply = await sendPantermControl(["swap-panes", trimmedA, trimmedB], options);
	if (!reply.ok) return reply;
	const [tabA, tabB] = reply.value;
	if (reply.value.length !== 2 || !tabA || !tabB || !/^\d+$/u.test(tabA) || !/^\d+$/u.test(tabB))
		return failure("failed", "malformed swap-panes reply");
	return { ok: true, tabA, tabB };
}

const DECIMAL_PANE_ID = /^\d+$/u;
const CONTROL_CHAR = /\p{Cc}/u;
const MAX_WORKSPACE_CWD_BYTES = 4096;
const MAX_WORKSPACE_SESSION_BYTES = 256;

/** True when `paneId` is a non-empty decimal PanTerm pane identifier. */
export function isPantermDecimalPaneId(paneId: string): boolean {
	return DECIMAL_PANE_ID.test(paneId);
}

function isPantermRemoteCapability(value: string): boolean {
	return REMOTE_CAPABILITY_RE.test(value);
}

function isPantermTabHostId(id: string): boolean {
	return id.toLowerCase() !== "local" && LANE_HOST_ID_RE.test(id);
}

/**
 * Consume and immediately delete `PANTERM_REMOTE` from `env` so no child process, tool command, SSH invocation, or
 * restart handoff ever inherits the per-launch capability. Distinguishes an unmarked pane (`present: false`) from a
 * marked pane whose capability is malformed (`present: true, capability: null`) so callers never fall back to local.
 */
export function consumePantermRemoteCapability(env: NodeJS.ProcessEnv = process.env): {
	readonly present: boolean;
	readonly capability: string | null;
} {
	const raw = env[PANTERM_REMOTE_ENV];
	// WSLENV forwards the name for every pane, so a local pane on Windows arrives with an empty value. Empty is
	// an unmarked pane, never a malformed capability; refusing it locked the Start Menu launch out of PanCode.
	const present = typeof raw === "string" && raw.trim() !== "";
	Reflect.deleteProperty(env, PANTERM_REMOTE_ENV);
	if (!present) return { present: false, capability: null };
	const trimmed = typeof raw === "string" ? raw.trim() : "";
	return {
		present: true,
		capability: isPantermRemoteCapability(trimmed) ? trimmed : null,
	};
}

function sshWorkspaceTargetSyntaxError(cwd: string, member: string): string | null {
	if (CONTROL_CHAR.test(cwd)) return "remote workspace folder path contains control characters";
	if (Buffer.byteLength(cwd, "utf8") > MAX_WORKSPACE_CWD_BYTES) {
		return "remote workspace folder path exceeds the 4096-byte limit";
	}
	if (CONTROL_CHAR.test(member)) return "remote workspace session ID contains control characters";
	if (Buffer.byteLength(member, "utf8") > MAX_WORKSPACE_SESSION_BYTES) {
		return "remote workspace session ID exceeds the 256-byte limit";
	}
	if (cwd.length === 0) {
		return member.length === 0 ? null : "remote workspace session ID requires a folder path";
	}
	if (!cwd.startsWith("/")) return "remote workspace folder must be an absolute Linux path";
	if (member.length > 0 && !isSafeId(member)) return "remote workspace session ID is invalid";
	return null;
}

/** Query PanTerm's saved or fresh SSH target for a marked remote pane. */
export async function queryPantermSshWorkspaceTarget(
	paneId: string,
	capability: string,
	options: PantermControlOptions = {},
): Promise<PantermSshWorkspaceTargetResult> {
	if (!isPantermDecimalPaneId(paneId)) {
		return failure("refused", "remote workspace request requires a decimal pane id");
	}
	if (!isPantermRemoteCapability(capability)) {
		return failure("refused", "remote workspace request requires a valid launch capability");
	}
	const reply = await sendPantermControl(["workspace-target-ssh", paneId, capability], options);
	if (!reply.ok) return reply;
	if (reply.value.length !== 9) {
		return {
			ok: false,
			kind: "invalid-reply",
			fieldCount: reply.value.length,
			error: `workspace-target-ssh returned ${reply.value.length} fields instead of 9`,
		};
	}
	const [protocol, windowVersion, generation, hostId, peer, ref, cwd, member, ticket] = reply.value;
	if (
		protocol !== "1" ||
		windowVersion === undefined ||
		windowVersion.length === 0 ||
		generation === undefined ||
		!DECIMAL_PANE_ID.test(generation) ||
		hostId === undefined ||
		!isPantermTabHostId(hostId) ||
		peer === undefined ||
		ref === undefined ||
		cwd === undefined ||
		member === undefined ||
		ticket === undefined
	) {
		return {
			ok: false,
			kind: "invalid-reply",
			fieldCount: reply.value.length,
			error: "workspace-target-ssh returned malformed target fields",
		};
	}
	return {
		ok: true,
		target: { protocol: 1, windowVersion, generation, hostId, peer, ref, cwd, member, ticket },
	};
}

/** Record a marked remote pane's verified peer, host ref, folder, and member with strictly increasing `seq`. */
export async function bindPantermSshWorkspace(
	request: PantermSshWorkspaceBindRequest,
	options: PantermControlOptions = {},
): Promise<PantermControlResult> {
	if (!isPantermDecimalPaneId(request.paneId)) {
		return failure("refused", "remote workspace bind requires a decimal pane id");
	}
	if (!isPantermRemoteCapability(request.capability)) {
		return failure("refused", "remote workspace bind requires a valid launch capability");
	}
	if (!DECIMAL_PANE_ID.test(request.generation)) {
		return failure("refused", "remote workspace bind requires a decimal generation");
	}
	if (!Number.isSafeInteger(request.seq) || request.seq <= 0) {
		return failure("refused", "remote workspace bind requires a positive integer seq");
	}
	if (!isPantermTabHostId(request.hostId)) {
		return failure("refused", "remote workspace bind requires a valid fleet host id");
	}
	if (request.peer.length === 0 || CONTROL_CHAR.test(request.peer)) {
		return failure("refused", "remote workspace bind requires a non-empty peer identity");
	}
	if (request.ref.length === 0 || CONTROL_CHAR.test(request.ref)) {
		return failure("refused", "remote workspace bind requires a non-empty host ref");
	}
	const syntaxError = sshWorkspaceTargetSyntaxError(request.cwd, request.member);
	if (syntaxError !== null) return failure("refused", syntaxError);
	const reply = await sendPantermControl(
		[
			"workspace-bind-ssh",
			request.paneId,
			request.capability,
			request.generation,
			String(request.seq),
			request.hostId,
			request.peer,
			request.ref,
			request.cwd,
			request.member,
		],
		options,
	);
	if (!reply.ok) return reply;
	return reply.value.length === 0 ? { ok: true } : failure("failed", "malformed window control reply");
}

/** Report a marked remote pane's attachment lifecycle and activity state to PanTerm. */
export async function reportPantermAttachmentState(
	request: PantermAttachmentStateRequest,
	options: PantermControlOptions = {},
): Promise<PantermControlResult> {
	if (!isPantermDecimalPaneId(request.paneId)) {
		return failure("refused", "attachment-state requires a decimal pane id");
	}
	if (!isPantermRemoteCapability(request.capability)) {
		return failure("refused", "attachment-state requires a valid launch capability");
	}
	if (!DECIMAL_PANE_ID.test(request.generation)) {
		return failure("refused", "attachment-state requires a decimal generation");
	}
	if (!Number.isSafeInteger(request.seq) || request.seq <= 0) {
		return failure("refused", "attachment-state requires a positive integer seq");
	}
	if (!VALID_ATTACHMENT_STATES.has(request.state) || !VALID_ATTACHMENT_ACTIVITIES.has(request.activity)) {
		return failure("refused", "attachment-state requires valid state and activity values");
	}
	const reply = await sendPantermControl(
		[
			"attachment-state",
			request.paneId,
			request.capability,
			request.generation,
			String(request.seq),
			request.state,
			request.activity,
		],
		options,
	);
	if (!reply.ok) return reply;
	return reply.value.length === 0 ? { ok: true } : failure("failed", "malformed window control reply");
}

const VALID_REMOTE_ACTIONS = new Set<PantermRemoteActionName>(["detach", "reattach", "end", "orphans"]);

/** Read and clear any one-shot remote tab action (`end` / `orphans` / `reattach` / `detach`) queued on this pane. */
export async function queryPantermRemoteAction(
	paneId: string,
	capability: string,
	generation: string,
	options: PantermControlOptions = {},
): Promise<PantermRemoteActionResult> {
	if (!isPantermDecimalPaneId(paneId)) return failure("refused", "remote-action requires a decimal pane id");
	if (!isPantermRemoteCapability(capability)) return failure("refused", "remote-action requires a valid capability");
	if (!DECIMAL_PANE_ID.test(generation)) return failure("refused", "remote-action requires a decimal generation");
	const reply = await sendPantermControl(["remote-action", paneId, capability, generation], options);
	if (!reply.ok) return reply;
	if (reply.value.length !== 1) return failure("failed", "malformed remote-action reply");
	const raw = reply.value[0] ?? "";
	if (raw.length === 0) return { ok: true, action: null };
	if (!VALID_REMOTE_ACTIONS.has(raw as PantermRemoteActionName)) {
		return failure("failed", `unknown remote-action value: ${raw}`);
	}
	return { ok: true, action: raw as PantermRemoteActionName };
}

function clampLaneTimeoutMs(timeoutMs: number | undefined): number {
	if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return DEFAULT_LANE_TIMEOUT_MS;
	return Math.min(MAX_LANE_TIMEOUT_MS, Math.max(100, Math.floor(timeoutMs)));
}

function buildLaneFields(
	request: PantermLaneRequest,
): { readonly ok: true; readonly fields: string[] } | PantermControlFailure {
	if (!isPantermDecimalPaneId(request.paneId)) return failure("refused", "lane-ssh requires a decimal pane id");
	if (!isPantermRemoteCapability(request.capability)) {
		return failure("refused", "lane-ssh requires a valid launch capability");
	}
	if (!DECIMAL_PANE_ID.test(request.generation)) return failure("refused", "lane-ssh requires a decimal generation");
	if (!LANE_ID_RE.test(request.requestId)) return failure("refused", "lane-ssh requires a valid request id");
	if (!VALID_LANE_POLICIES.has(request.policy)) return failure("refused", "lane-ssh requires a valid local policy");

	const prefix = [
		"lane-ssh",
		request.paneId,
		request.capability,
		request.generation,
		request.requestId,
		request.policy,
		request.op,
	];
	switch (request.op) {
		case "open": {
			if (request.destination !== "local" && !isPantermTabHostId(request.destination)) {
				return failure("refused", "lane-ssh open requires destination 'local' or a valid fleet host id");
			}
			if (CONTROL_CHAR.test(request.cwd) || Buffer.byteLength(request.cwd, "utf8") > MAX_WORKSPACE_CWD_BYTES) {
				return failure("refused", "lane-ssh open cwd is invalid");
			}
			if (CONTROL_CHAR.test(request.ticket) || Buffer.byteLength(request.ticket, "utf8") > MAX_WORKSPACE_SESSION_BYTES) {
				return failure("refused", "lane-ssh open ticket is invalid");
			}
			return { ok: true, fields: [...prefix, "", request.destination, request.cwd, request.ticket] };
		}
		case "split": {
			if (request.handle.length > 0 && !LANE_ID_RE.test(request.handle)) {
				return failure("refused", "lane-ssh split requires an empty or opaque target handle");
			}
			if (request.direction !== "right" && request.direction !== "down") {
				return failure("refused", "lane-ssh split direction must be 'right' or 'down'");
			}
			if (CONTROL_CHAR.test(request.cwd) || Buffer.byteLength(request.cwd, "utf8") > MAX_WORKSPACE_CWD_BYTES) {
				return failure("refused", "lane-ssh split cwd is invalid");
			}
			if (CONTROL_CHAR.test(request.ticket) || Buffer.byteLength(request.ticket, "utf8") > MAX_WORKSPACE_SESSION_BYTES) {
				return failure("refused", "lane-ssh split ticket is invalid");
			}
			return { ok: true, fields: [...prefix, request.handle, request.direction, request.cwd, request.ticket] };
		}
		case "close": {
			if (!LANE_ID_RE.test(request.handle)) {
				return failure("refused", "lane-ssh close requires a non-empty opaque handle");
			}
			return { ok: true, fields: [...prefix, request.handle] };
		}
		case "send": {
			if (!LANE_ID_RE.test(request.handle)) {
				return failure("refused", "lane-ssh send requires a non-empty opaque handle");
			}
			if (request.text.length === 0 || request.text.includes("\0")) {
				return failure("refused", "lane-ssh send requires non-empty text without NUL bytes");
			}
			return { ok: true, fields: [...prefix, request.handle, request.text] };
		}
	}
}

export interface PantermLaneControlOptions extends PantermControlOptions {
	/** Bounded wait for the initial `ok,pending,<request>` acknowledgement. */
	readonly ackTimeoutMs?: number;
	/** Cancels the pending request immediately by closing the private connection. */
	readonly signal?: AbortSignal;
}

/**
 * Send one private `lane-ssh` request and await its exact matching `ok,pending,<request>` ack followed by its single
 * terminal `lane-result,<request>,<outcome>,<value>` frame on that private connection only (including WSL relay
 * sequencing). Never broadcasts, reuses, or replays a request; closes the private connection immediately on terminal
 * reply, timeout, malformed frame, or abort.
 */
export async function requestPantermLane(
	request: PantermLaneRequest,
	options: PantermLaneControlOptions = {},
): Promise<PantermLaneResult> {
	if (options.signal?.aborted) return failure("failed", "lane request was cancelled");
	const built = buildLaneFields(request);
	if (!built.ok) return built;
	const ackTimeoutMs = clampTimeoutMs(options.ackTimeoutMs);
	const totalTimeoutMs = clampLaneTimeoutMs(options.timeoutMs);

	return await new Promise<PantermLaneResult>((resolve) => {
		let settled = false;
		let pendingAcked = false;
		let openRequest: OpenRequest | null = null;

		const settle = (result: PantermLaneResult): void => {
			if (settled) return;
			settled = true;
			clearTimeout(ackTimer);
			clearTimeout(totalTimer);
			options.signal?.removeEventListener("abort", onAbort);
			openRequest?.close();
			openRequest = null;
			resolve(result);
		};

		const onAbort = (): void => {
			settle(failure("failed", "lane request was cancelled"));
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });

		const ackTimer = setTimeout(
			() => settle(failure("timeout", "window did not acknowledge lane-ssh request in time")),
			ackTimeoutMs,
		);
		const totalTimer = setTimeout(
			() => settle(failure("timeout", "lane-ssh request timed out waiting for lane-result")),
			totalTimeoutMs,
		);

		void openPrivateControlStream(
			built.fields,
			{
				onFrame: (fields) => {
					if (settled) return;
					if (!pendingAcked) {
						clearTimeout(ackTimer);
						const ack = parseControlReply(fields);
						if (!ack.ok) {
							settle(ack);
							return;
						}
						if (ack.value.length !== 2 || ack.value[0] !== "pending" || ack.value[1] !== request.requestId) {
							settle(failure("failed", "malformed lane-ssh pending acknowledgement"));
							return;
						}
						pendingAcked = true;
						return;
					}
					if (fields.length !== 4 || fields[0] !== "lane-result" || fields[1] !== request.requestId) {
						settle(failure("failed", "malformed or mismatched lane-result frame"));
						return;
					}
					const outcome = fields[2] as PantermLaneOutcome;
					const value = fields[3] ?? "";
					if (!VALID_LANE_OUTCOMES.has(outcome)) {
						settle(failure("failed", "invalid lane-result outcome"));
						return;
					}
					if (outcome === "opened") {
						if (!LANE_ID_RE.test(value)) {
							settle(failure("failed", "lane-result opened returned an invalid handle"));
							return;
						}
					} else if (outcome === "allowed") {
						if (value.length !== 0) {
							settle(failure("failed", "lane-result allowed must carry an empty value"));
							return;
						}
					}
					settle({ ok: true, requestId: request.requestId, outcome, value });
				},
				onEnd: (why) => settle(why),
			},
			options,
		).then(
			(opened) => {
				if (settled) {
					if (opened.ok) opened.request.close();
					return;
				}
				if (!opened.ok) {
					settle(opened);
					return;
				}
				openRequest = opened.request;
			},
			(error: unknown) => settle(failure("failed", errorText(error))),
		);
	});
}

/**
 * Validate the wire-level syntax of a workspace target (`cwd` and `session`), returning a plain error message or `null`.
 * Shared by both `bindPantermWorkspace` and startup target validation.
 */
export function workspaceTargetSyntaxError(target: PantermWorkspaceTarget): string | null {
	const { cwd, session } = target;
	if (cwd.length === 0) return "workspace folder must be an absolute path";
	if (CONTROL_CHAR.test(cwd)) return "workspace folder path contains control characters";
	if (Buffer.byteLength(cwd, "utf8") > MAX_WORKSPACE_CWD_BYTES) {
		return "workspace folder path exceeds the 4096-byte limit";
	}
	if (!isAbsolute(cwd)) return "workspace folder must be an absolute path";
	if (CONTROL_CHAR.test(session)) return "workspace session ID contains control characters";
	if (Buffer.byteLength(session, "utf8") > MAX_WORKSPACE_SESSION_BYTES) {
		return "workspace session ID exceeds the 256-byte limit";
	}
	if (session.length > 0 && !isSafeId(session)) return "workspace session ID is invalid";
	return null;
}

/** Ask PanTerm whether this pane was activated from a saved tab; `target: null` means an ordinary launch. */
export async function queryPantermWorkspaceTarget(
	paneId: string,
	options: PantermControlOptions = {},
): Promise<PantermWorkspaceTargetResult> {
	if (!isPantermDecimalPaneId(paneId)) {
		return failure("refused", "workspace request requires a decimal pane id");
	}
	const reply = await sendPantermControl(["workspace-target", paneId], options);
	if (!reply.ok) return reply;
	if (reply.value.length === 0) return { ok: true, target: null };
	if (reply.value.length === 2) {
		const [cwd, session] = reply.value;
		if (cwd !== undefined && session !== undefined) return { ok: true, target: { cwd, session } };
	}
	return {
		ok: false,
		kind: "invalid-reply",
		fieldCount: reply.value.length,
		error: `workspace-target returned ${reply.value.length} fields instead of 0 or 2`,
	};
}

/** Report this pane's current validated folder and resumable session id (or `""` when folder-only) to PanTerm. */
export async function bindPantermWorkspace(
	paneId: string,
	target: PantermWorkspaceTarget,
	options: PantermControlOptions = {},
): Promise<PantermControlResult> {
	if (!isPantermDecimalPaneId(paneId)) {
		return failure("refused", "workspace request requires a decimal pane id");
	}
	const syntaxError = workspaceTargetSyntaxError(target);
	if (syntaxError !== null) return failure("refused", syntaxError);
	const reply = await sendPantermControl(["workspace-bind", paneId, target.cwd, target.session], options);
	if (!reply.ok) return reply;
	if (reply.value.length !== 0) return failure("failed", "malformed window control reply");
	return { ok: true };
}

interface EventSubscriber {
	readonly onEvent: (event: PantermEvent | WindowUpdate) => void;
	readonly onEnd: ((why: PantermControlFailure) => void) | undefined;
	confirmed: boolean;
	delivered?: true;
}

/** One stream per channel and verb, shared by every subscriber in this process. */
interface EventStream {
	readonly subscribers: Set<EventSubscriber>;
	latest?: WindowUpdate;
	/** Null at `ready` (`ok` for legacy events), else why the stream never opened. */
	readonly opened: Promise<PantermControlFailure | null>;
	ended: boolean;
	endReason: PantermControlFailure | null;
	close(): void;
}

const eventStreams = new Map<string, EventStream>();

function openEventStream(
	transport: Transport,
	timeoutMs: number,
	verb: "events" | "watch-window" | "watch-window-2",
	key: string,
): EventStream {
	const subscribers = new Set<EventSubscriber>();
	let announce: (why: PantermControlFailure | null) => void = () => undefined;
	const opened = new Promise<PantermControlFailure | null>((resolve) => {
		announce = resolve;
	});
	let streaming = false;
	const watch = verb === "watch-window" || verb === "watch-window-2";
	const extended = verb === "watch-window-2";
	const batch = watch ? windowBatches() : null;
	const close = (): void => {
		if (stream.ended) return;
		stream.ended = true;
		clearTimeout(timer);
		request.close();
		if (eventStreams.get(key) === stream) eventStreams.delete(key);
	};
	const stream: EventStream = {
		subscribers,
		opened,
		ended: false,
		endReason: null,
		close,
	};
	const end = (why: PantermControlFailure): void => {
		if (stream.ended) return;
		stream.endReason = why;
		close();
		if (!streaming || (batch && !stream.latest)) {
			announce(why);
			return;
		}
		const heard = [...subscribers];
		subscribers.clear();
		for (const subscriber of heard) {
			if (!subscriber.confirmed) continue;
			try {
				subscriber.onEnd?.(why);
			} catch {
				// A broken observer must not prevent the remaining hosts from detaching.
			}
		}
	};
	const request = transport.open([verb], {
		onFrame: (fields) => {
			if (stream.ended) return;
			if (!streaming) {
				const reply = parseControlReply(fields);
				if (!reply.ok) {
					end(reply);
					return;
				}
				streaming = true;
				if (!batch) {
					clearTimeout(timer);
					announce(null);
				}
				return;
			}
			let event: PantermEvent | WindowUpdate | null;
			if (batch) {
				const parsed = parseWindowEvent(fields, extended);
				const update = parsed && batch(parsed);
				if (!parsed || update === false) {
					end(failure("failed", `malformed ${verb} batch`));
					return;
				}
				if (!update) return;
				stream.latest = update;
				clearTimeout(timer);
				announce(null);
				event = update;
			} else event = parseEvent(fields);
			if (event === null) return;
			for (const subscriber of [...subscribers]) {
				try {
					if (event.type === "snapshot") subscriber.delivered = true;
					subscriber.onEvent(event);
				} catch {
					// One subscriber's failure must not end the stream for the others.
				}
			}
		},
		onEnd: end,
	});
	const timer = setTimeout(() => end(failure("timeout", "the PanCode window did not open its event stream")), timeoutMs);
	return stream;
}

/**
 * Hear PanTerm's events (opened, closed, exited, focus, title, hidden, shown) until `unsubscribe` or the stream ends, when
 * `onEnd` says why (PanTerm exited, the relay died). Subscribe before listing, so the list misses no change.
 * The stream never holds PanCode's event loop open.
 */
export function subscribePantermEvents(
	onEvent: (event: PantermEvent) => void,
	options: PantermControlOptions & { readonly onEnd?: (why: PantermControlFailure) => void } = {},
): Promise<PantermControlResult<{ unsubscribe: () => void }>> {
	return subscribeStream(
		"events",
		(event) => {
			if (event.type !== "snapshot") onEvent(event);
		},
		options,
	);
}

/**
 * Watch the PanTerm window's surfaces as atomic snapshots. Requests `watch-window-2` (35+ fields) first and falls
 * back to `watch-window` (21 fields) on an older window. The initial callback runs before the promise resolves; late
 * subscribers get the latest complete snapshot.
 */
export async function watchPantermWindow(
	onSnapshot: (surfaces: readonly PantermWindowSurface[]) => void,
	options: PantermControlOptions & { readonly onEnd?: (why: PantermControlFailure) => void } = {},
): Promise<PantermControlResult<{ unsubscribe: () => void }>> {
	const deliver: EventSubscriber["onEvent"] = (event) => {
		if (event.type === "snapshot") onSnapshot(event.surfaces);
	};
	const v2 = await subscribeStream("watch-window-2", deliver, options);
	if (!v2.ok && unknownPantermRequest(v2)) return await subscribeStream("watch-window", deliver, options);
	return v2;
}

async function subscribeStream(
	verb: "events" | "watch-window" | "watch-window-2",
	onEvent: EventSubscriber["onEvent"],
	options: PantermControlOptions & { readonly onEnd?: (why: PantermControlFailure) => void },
): Promise<PantermControlResult<{ unsubscribe: () => void }>> {
	try {
		const connected = await connectTransport(options);
		if (!connected.ok) return connected;
		const { transport } = connected;
		const key = `${verb}\0${transport.key}`;
		let stream = eventStreams.get(key);
		if (stream === undefined || stream.ended) {
			stream = openEventStream(transport, clampTimeoutMs(options.timeoutMs), verb, key);
			if (!stream.ended) eventStreams.set(key, stream);
		}
		const subscriber: EventSubscriber = { onEvent, onEnd: options.onEnd, confirmed: false };
		stream.subscribers.add(subscriber);
		const refused = await stream.opened;
		if (refused !== null) {
			stream.subscribers.delete(subscriber);
			return refused;
		}
		if (stream.ended) {
			stream.subscribers.delete(subscriber);
			return stream.endReason ?? failure("failed", "the PanCode window closed the control connection");
		}
		subscriber.confirmed = true;
		if (stream.latest && !subscriber.delivered) {
			try {
				onEvent(stream.latest);
			} catch (error) {
				stream.subscribers.delete(subscriber);
				if (stream.subscribers.size === 0) stream.close();
				return failure("failed", errorText(error));
			}
		}
		const joined = stream;
		let active = true;
		return {
			ok: true,
			unsubscribe: () => {
				if (!active) return;
				active = false;
				joined.subscribers.delete(subscriber);
				if (joined.subscribers.size === 0) joined.close();
			},
		};
	} catch (error) {
		return failure("failed", errorText(error));
	}
}
