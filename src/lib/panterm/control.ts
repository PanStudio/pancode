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
import { resolvePancodeDirs } from "../../core/xdg.js";
import { statOrNull } from "../programs/paths.js";
import { findExecutableOnPath } from "../programs/resolve.js";
import { deriveWslMountRoot, resolveWindowsPantermLocation } from "./config.js";
import type {
	PantermControlErrorKind,
	PantermControlFailure,
	PantermControlResult,
	PantermEvent,
	PantermOpenTabRequest,
	PantermSplitRequest,
	PantermSurface,
	PantermSurfaceKind,
	PantermWorkspaceTarget,
	PantermWorkspaceTargetResult,
} from "./control-types.js";

/** Environment variable naming the PanTerm Unix socket path or Windows named pipe. */
export const PANTERM_CONTROL_ENV = "PANTERM_CONTROL";
/** Environment variable naming the tab a PanTerm pane's child runs in. */
export const PANTERM_TAB_ENV = "PANTERM_TAB";
/** Environment variable naming the pane a PanTerm pane's child runs in. */
export const PANTERM_PANE_ENV = "PANTERM_PANE";
/** Internal `fleet view` flag activating PanTerm lane-tab ergonomics (title updates, auto-close, parent jump). */
export const PANTERM_LANE_FLAG = "--panterm-lane";
/** Internal `fleet view` flag naming the Panos tab id to focus on `p` or approval-needed. */
export const PANTERM_PARENT_TAB_FLAG = "--parent-tab";
/** Maximum control frame payload, matching `MAX_FRAME` in `0010-control.patch`. */
const MAX_CONTROL_FRAME_BYTES = 1 << 20;
/** A relay frame adds its sequence field to PanTerm's frame. */
const MAX_RELAY_FRAME_BYTES = MAX_CONTROL_FRAME_BYTES + 32;
/** Default per-request timeout, matching `TIMEOUT` in `0010-control.patch`. */
const DEFAULT_TIMEOUT_MS = 5_000;
const RECORD_FIELDS = 9;

const WINDOWS_NAMED_PIPE_PREFIX = "\\\\.\\pipe\\";
// The channel belongs to the PanTerm process, so a missing one means that PanTerm has exited.
const CHANNEL_GONE = "the PanCode window is no longer running";
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export interface PantermTabInfo {
	readonly id: string;
	readonly selected: boolean;
	readonly title: string;
}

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

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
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
					if (fields[0] === "events" && relays.get(key) === transport) relays.delete(key);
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

function parseSurfaces(values: ReadonlyArray<string>): PantermSurface[] | null {
	if (values.length % RECORD_FIELDS !== 0) return null;
	const surfaces: PantermSurface[] = [];
	for (let at = 0; at < values.length; at += RECORD_FIELDS) {
		const [kind, id, tabId, focused, title, cwd, pid, exit, tag] = values.slice(at, at + RECORD_FIELDS);
		if (!isSurfaceKind(kind) || !id || !tabId || (focused !== "0" && focused !== "1")) return null;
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
		});
	}
	return surfaces;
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

/** Every open PanTerm tab in tab order across windows, or `null` when unavailable or malformed. */
export async function listPantermTabs(options: PantermControlOptions = {}): Promise<PantermTabInfo[] | null> {
	const reply = await listPantermSurfaces(options);
	if (!reply.ok) return null;
	return reply.surfaces
		.filter((surface) => surface.kind === "tab")
		.map((tab) => ({ id: tab.id, selected: tab.focused, title: tab.title }));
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

/** Open a tab in the focused PanTerm window; answers the tab's id and its first pane's. */
export async function openPantermTab(
	input: PantermOpenTabRequest,
	options: PantermControlOptions = {},
): Promise<PantermControlResult<{ tabId: string; paneId: string }>> {
	const launch = launchFields(input);
	if (!launch.ok) return launch;
	const reply = await sendPantermControl(
		["open-tab", input.cwd ?? "", input.title ?? "", input.tag ?? "", ...launch.fields],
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

const DECIMAL_PANE_ID = /^\d+$/u;
const CONTROL_CHAR = /\p{Cc}/u;
const MAX_WORKSPACE_CWD_BYTES = 4096;
const MAX_WORKSPACE_SESSION_BYTES = 256;

/** True when `paneId` is a non-empty decimal PanTerm pane identifier. */
export function isPantermDecimalPaneId(paneId: string): boolean {
	return DECIMAL_PANE_ID.test(paneId);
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
	readonly onEvent: (event: PantermEvent) => void;
	readonly onEnd: ((why: PantermControlFailure) => void) | undefined;
	confirmed: boolean;
}

/** One `events` connection per channel, shared by every subscriber in this process. */
interface EventStream {
	readonly subscribers: Set<EventSubscriber>;
	/** Null once PanTerm answered `ok`, else why the stream never opened. */
	readonly opened: Promise<PantermControlFailure | null>;
	ended: boolean;
	endReason: PantermControlFailure | null;
	close(): void;
}

const eventStreams = new Map<string, EventStream>();

function openEventStream(transport: Transport, timeoutMs: number): EventStream {
	const subscribers = new Set<EventSubscriber>();
	let announce: (why: PantermControlFailure | null) => void = () => undefined;
	const opened = new Promise<PantermControlFailure | null>((resolve) => {
		announce = resolve;
	});
	let streaming = false;
	const close = (): void => {
		if (stream.ended) return;
		stream.ended = true;
		clearTimeout(timer);
		request.close();
		if (eventStreams.get(transport.key) === stream) eventStreams.delete(transport.key);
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
		if (!streaming) {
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
	const request = transport.open(["events"], {
		onFrame: (fields) => {
			if (stream.ended) return;
			if (!streaming) {
				clearTimeout(timer);
				const reply = parseControlReply(fields);
				if (!reply.ok) {
					end(reply);
					return;
				}
				streaming = true;
				announce(null);
				return;
			}
			const event = parseEvent(fields);
			if (event === null) return;
			for (const subscriber of [...subscribers]) {
				try {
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
 * Hear PanTerm's events (opened, closed, exited, focus, title) until `unsubscribe` or the stream ends, when
 * `onEnd` says why (PanTerm exited, the relay died). Subscribe before listing, so the list misses no change.
 * The stream never holds PanCode's event loop open.
 */
export async function subscribePantermEvents(
	onEvent: (event: PantermEvent) => void,
	options: PantermControlOptions & { readonly onEnd?: (why: PantermControlFailure) => void } = {},
): Promise<PantermControlResult<{ unsubscribe: () => void }>> {
	try {
		const connected = await connectTransport(options);
		if (!connected.ok) return connected;
		const { transport } = connected;
		let stream = eventStreams.get(transport.key);
		if (stream === undefined || stream.ended) {
			stream = openEventStream(transport, clampTimeoutMs(options.timeoutMs));
			if (!stream.ended) eventStreams.set(transport.key, stream);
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
