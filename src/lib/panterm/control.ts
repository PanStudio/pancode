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

import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { join, win32 } from "node:path";
import { readBoundedFileSync } from "../../core/bounded-file.js";
import { terminalHost } from "../../core/terminal-host.js";
import { resolvePancodeDirs } from "../../core/xdg.js";
import { statOrNull } from "../programs/paths.js";
import { findExecutableOnPath } from "../programs/resolve.js";
import { deriveWslMountRoot, findPanterm, resolveWindowsPantermLocation } from "./config.js";
import type {
	PantermControlErrorKind,
	PantermControlFailure,
	PantermControlResult,
	PantermEvent,
	PantermOpenTabRequest,
	PantermSplitRequest,
	PantermSurface,
	PantermSurfaceKind,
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
const OUTDATED =
	"the running PanCode window is older than this build; restart the PanCode window to load the installed one";
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const NUL_BYTE = Buffer.from([0]);

export interface PantermTabInfo {
	readonly id: string;
	readonly selected: boolean;
	readonly title: string;
}

export interface PantermControlOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly timeoutMs?: number;
	readonly platform?: NodeJS.Platform;
	/** Override for the `panterm.exe` that relays from WSL. */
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

function encodeFrame(fields: ReadonlyArray<string>, maxBytes: number): Buffer {
	const parts: Buffer[] = [Buffer.alloc(4)];
	let payloadBytes = 0;
	for (const field of fields) {
		const encoded = Buffer.from(field.replaceAll("\0", ""), "utf8");
		payloadBytes += encoded.byteLength + 1;
		if (payloadBytes > maxBytes) {
			throw new RangeError(`window control frame exceeds ${maxBytes} bytes`);
		}
		parts.push(encoded, NUL_BYTE);
	}
	(parts[0] as Buffer).writeUInt32LE(payloadBytes, 0);
	return Buffer.concat(parts, 4 + payloadBytes);
}

/**
 * A complete frame: a 4-byte little-endian length, then UTF-8 fields each ending in NUL. Embedded NULs are
 * stripped; a payload over 1 MiB throws a RangeError.
 */
export function encodeControlFrame(fields: ReadonlyArray<string>): Buffer {
	return encodeFrame(fields, MAX_CONTROL_FRAME_BYTES);
}

/** The fields of a NUL-terminated UTF-8 payload, or null when it is empty, unterminated or not UTF-8. */
export function decodeControlFields(payload: Uint8Array): string[] | null {
	if (payload.byteLength === 0 || payload[payload.byteLength - 1] !== 0) return null;
	try {
		return UTF8_DECODER.decode(payload.subarray(0, payload.byteLength - 1)).split("\0");
	} catch {
		return null;
	}
}

/** Reply fields as a result: `ok` and its values, or PanTerm's `error` message (`outdated` for an unknown verb). */
export function parseControlReply(fields: ReadonlyArray<string> | null): PantermControlResult<{ value: string[] }> {
	const [status, ...rest] = fields ?? [];
	if (status === "ok") return { ok: true, value: rest };
	if (status !== "error") return failure("failed", "malformed window control reply");
	const message = rest[0]?.trim() || "window control error";
	return message.startsWith("unknown request") ? failure("outdated", OUTDATED) : failure("refused", message);
}

/** Feed stream chunks; calls `onFrame` with each complete frame's fields, `onError` once on a bad frame. */
function frameReader(
	maxBytes: number,
	onFrame: (fields: string[]) => void,
	onError: (message: string) => void,
): (chunk: Buffer) => void {
	let buffered: Buffer = Buffer.alloc(0);
	let broken = false;
	return (chunk) => {
		if (broken) return;
		buffered = buffered.byteLength === 0 ? chunk : Buffer.concat([buffered, chunk]);
		while (buffered.byteLength >= 4) {
			const length = buffered.readUInt32LE(0);
			if (length === 0 || length > maxBytes) {
				broken = true;
				onError(`malformed window control frame length (${length})`);
				return;
			}
			if (buffered.byteLength < 4 + length) return;
			const decoded = decodeControlFields(buffered.subarray(4, 4 + length));
			buffered = buffered.byteLength === 4 + length ? Buffer.alloc(0) : buffered.subarray(4 + length);
			if (decoded === null) {
				broken = true;
				onError("malformed window control frame");
				return;
			}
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
function openSocketRequest(channel: string, frame: Buffer, sink: ReplySink, passive: boolean): OpenRequest {
	let ended = false;
	const socket = createConnection({ path: channel });
	if (passive) socket.unref();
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

function windowsPathToWslMount(windowsPath: string, mountRoot = "/mnt"): string | null {
	const match = /^([A-Za-z]):[\\/](.+)$/u.exec(windowsPath.trim());
	if (!match?.[1] || !match[2]) return null;
	const root = mountRoot.replace(/\/+$/u, "");
	return `${root}/${match[1].toLowerCase()}/${match[2].replaceAll("\\", "/")}`;
}

let cachedWslWindowsPanterm: string | null | undefined;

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

function scanWslMountedPanterm(env: NodeJS.ProcessEnv): string | null {
	const usersRoot = "/mnt/c/Users";
	let entries: string[];
	try {
		entries = readdirSync(usersRoot);
	} catch {
		return null;
	}
	const linuxUser = env.USER?.trim().toLowerCase();
	const candidates: string[] = [];
	for (const userDir of entries) {
		const candidate = `${usersRoot}/${userDir}/AppData/Local/PanCode/PanTerm/panterm.exe`;
		const stat = statOrNull(candidate);
		if (!stat?.isFile() || stat.size <= 0) continue;
		if (linuxUser && userDir.toLowerCase() === linuxUser) return candidate;
		candidates.push(candidate);
	}
	return candidates.length === 1 ? (candidates[0] ?? null) : null;
}

const MAX_WINDOWS_MANIFEST_BYTES = 1_048_576;

interface WslManifestResolution {
	readonly present: boolean;
	readonly binary: string | null;
}

function existingNonEmptyFile(filePath: string): string | null {
	const stat = statOrNull(filePath);
	return stat?.isFile() && stat.size > 0 ? filePath : null;
}

/** The panterm.exe the state dir's Windows launcher manifest names, read without probing Windows. */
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
		target?: unknown;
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
	if (typeof parsed.target === "string" && win32.basename(parsed.target).toLowerCase() === "panterm.exe") {
		const targetPath = windowsPathToWslMount(parsed.target, mountRoot);
		const found = targetPath === null ? null : existingNonEmptyFile(targetPath);
		if (found !== null) return { present: true, binary: found };
	}
	const localAppData =
		Array.isArray(parsed.folders) && typeof parsed.folders[2] === "string" ? parsed.folders[2] : undefined;
	if (localAppData !== undefined && localAppData.trim().length > 0) {
		const fromManifest = resolveWindowsPantermLocation(env, localAppData, mountRoot);
		if (fromManifest !== null) {
			const wslPath = windowsPathToWslMount(fromManifest.path, mountRoot);
			const found = wslPath === null ? null : existingNonEmptyFile(wslPath);
			if (found !== null) return { present: true, binary: found };
		}
	}
	return { present: true, binary: null };
}

async function resolveNamedPipeClientBinary(
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	explicitBinary: string | undefined,
): Promise<string | null> {
	if (explicitBinary && explicitBinary.trim().length > 0) return explicitBinary.trim();
	if (platform === "win32") return findPanterm({ platform: "win32", env });
	const manifest = resolveWslManifestPanterm(env);
	if (manifest.binary !== null) return manifest.binary;
	const winLocation = resolveWindowsPantermLocation(env);
	if (winLocation !== null) {
		const wslPath = windowsPathToWslMount(winLocation.path);
		const found = wslPath === null ? null : existingNonEmptyFile(wslPath);
		if (found !== null) return found;
	}
	const onPath = findExecutableOnPath("panterm.exe", { platform: "linux", env });
	if (onPath !== null) return onPath;
	// Keep cmd.exe %LOCALAPPDATA% probe + /mnt/c/Users/* scan only as a fallback when windows.json is absent
	// (--no-gui and manual installs omit windows.json).
	if (manifest.present) return null;
	if (cachedWslWindowsPanterm !== undefined) {
		if (cachedWslWindowsPanterm !== null && statOrNull(cachedWslWindowsPanterm)?.isFile()) {
			return cachedWslWindowsPanterm;
		}
		cachedWslWindowsPanterm = undefined;
	}
	const localAppData = await probeWslLocalAppData(env);
	if (localAppData !== null) {
		const probed = resolveWindowsPantermLocation(env, localAppData);
		const wslPath = probed !== null ? windowsPathToWslMount(probed.path) : null;
		if (wslPath !== null && statOrNull(wslPath)?.isFile()) {
			cachedWslWindowsPanterm = wslPath;
			return wslPath;
		}
	}
	const scanned = scanWslMountedPanterm(env);
	cachedWslWindowsPanterm = scanned;
	// Never fall back to a Linux ELF panterm binary for a Windows named pipe.
	return scanned;
}

// EACCES from WSL is a panterm.exe left 0644 on a drvfs `metadata` mount, which doctor --fix and the installer
// repair, or a drive mounted noexec, which only its mount options can change.
function spawnFailure(error: unknown, binary: string, platform: NodeJS.Platform): PantermControlFailure {
	if (platform !== "win32" && (error as NodeJS.ErrnoException | null)?.code === "EACCES") {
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

/** One `panterm.exe --control-relay` and its requests in flight, by sequence field. */
interface Relay {
	readonly child: ChildProcess;
	readonly sinks: Map<string, ReplySink>;
	nextSeq: number;
	/** Requests awaiting a reply; while any are, the relay holds PanCode's event loop open. */
	awaiting: number;
	stderr: string;
}

const relays = new Map<string, Relay>();

function holdWhileAwaiting(relay: Relay): void {
	const held = relay.awaiting > 0;
	for (const stream of [relay.child.stdin, relay.child.stdout, relay.child.stderr]) {
		const handle = stream as unknown as { ref?: () => void; unref?: () => void } | null;
		if (held) handle?.ref?.();
		else handle?.unref?.();
	}
	if (held) relay.child.ref();
	else relay.child.unref();
}

/** A channel the relay could not open: missing or refused means its PanTerm exited. */
function unreachable(message: string | undefined): PantermControlFailure {
	return /\(os error (?:2|61|111)\)/u.test(message ?? "")
		? failure("not-running", CHANNEL_GONE)
		: failure("failed", message?.trim() || "window control channel unreachable");
}

async function relayFor(
	channel: string,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	binaryPath: string | undefined,
): Promise<{ readonly ok: true; readonly key: string; readonly relay: Relay } | PantermControlFailure> {
	const binary = await resolveNamedPipeClientBinary(env, platform, binaryPath);
	if (binary === null) return failure("not-found", "panterm.exe not found for named-pipe control channel");
	const key = `${binary}\0${channel}`;
	const running = relays.get(key);
	if (running !== undefined) return { ok: true, key, relay: running };
	// Loaded here so safe-exec's sandbox planning stays out of the eager import graph of every PanTerm consumer.
	const { buildSafeToolEnv } = await import("../../core/safe-exec.js");
	const raced = relays.get(key);
	if (raced !== undefined) return { ok: true, key, relay: raced };
	let child: ChildProcess;
	try {
		child = spawn(binary, ["--control-relay"], {
			stdio: "pipe",
			shell: false,
			windowsHide: true,
			// The safe environment drops PANTERM_CONTROL so tool commands never reach this terminal; the relay is
			// PanTerm's own client and needs exactly that, carried into Windows by WSLENV, plus WSL_INTEROP on WSL.
			env: {
				...buildSafeToolEnv({}, env),
				...(platform !== "win32" ? wslInteropEnv(env) : {}),
				[PANTERM_CONTROL_ENV]: channel,
				WSLENV: PANTERM_CONTROL_ENV,
			},
		});
	} catch (error) {
		return spawnFailure(error, binary, platform);
	}
	const relay: Relay = { child, sinks: new Map(), nextSeq: 1, awaiting: 0, stderr: "" };
	relays.set(key, relay);
	let dead = false;
	const die = (why: PantermControlFailure): void => {
		if (dead) return;
		dead = true;
		if (relays.get(key) === relay) relays.delete(key);
		const sinks = [...relay.sinks.values()];
		relay.sinks.clear();
		for (const sink of sinks) sink.onEnd(why);
		if (child.exitCode === null && child.signalCode === null) child.kill();
	};
	const read = frameReader(
		MAX_RELAY_FRAME_BYTES,
		([seq, ...reply]) => {
			const sink = seq === undefined ? undefined : relay.sinks.get(seq);
			if (sink === undefined) return;
			if (reply[0] === "unreachable") sink.onEnd(unreachable(reply[1]));
			else if (reply.length > 0) sink.onFrame(reply);
			else sink.onEnd(failure("failed", "the PanCode window closed the control connection"));
		},
		(message) => die(failure("failed", message)),
	);
	child.stdout?.on("data", read);
	child.stderr?.on("data", (chunk: Buffer) => {
		if (relay.stderr.length < 4096) relay.stderr += chunk.toString("utf8");
	});
	child.stdin?.on("error", () => {
		// A relay that died reports through its exit.
	});
	child.on("error", (error) => die(spawnFailure(error, binary, platform)));
	child.on("close", (code) => {
		const text = relay.stderr.trim();
		const why = /unexpected argument ['"]--control-relay['"]/u.test(text)
			? failure("outdated", OUTDATED)
			: failure("failed", text || `panterm.exe --control-relay exited with code ${code}`);
		die(why);
	});
	holdWhileAwaiting(relay);
	return { ok: true, key, relay };
}

function openRelayRequest(relay: Relay, fields: ReadonlyArray<string>, sink: ReplySink, passive: boolean): OpenRequest {
	const seq = String(relay.nextSeq++);
	let open = true;
	const close = (): void => {
		if (!open) return;
		open = false;
		relay.sinks.delete(seq);
		if (!passive) {
			relay.awaiting -= 1;
			holdWhileAwaiting(relay);
		}
	};
	let frame: Buffer;
	try {
		frame = encodeFrame([seq, ...fields], MAX_RELAY_FRAME_BYTES);
	} catch (error) {
		sink.onEnd(failure("failed", errorText(error)));
		return { close: () => undefined };
	}
	relay.sinks.set(seq, {
		onFrame: (reply) => sink.onFrame(reply),
		onEnd: (why) => {
			close();
			sink.onEnd(why);
		},
	});
	if (!passive) {
		relay.awaiting += 1;
		holdWhileAwaiting(relay);
	}
	relay.child.stdin?.write(frame);
	return { close };
}

/** How requests reach the channel this process's PanTerm published. */
interface Transport {
	/** Event streams are shared per channel and relay binary. */
	readonly key: string;
	/** Direct sockets close when the last subscriber leaves; a relay keeps its one stream so pipes do not leak. */
	readonly closeWhenIdle: boolean;
	open(fields: ReadonlyArray<string>, sink: ReplySink, passive: boolean): OpenRequest;
}

async function connectTransport(
	options: PantermControlOptions,
): Promise<{ readonly ok: true; readonly transport: Transport } | PantermControlFailure> {
	const env = options.env ?? process.env;
	if (!isPantermControlAvailable(env)) return failure("unavailable", "window control channel is unavailable");
	const channel = (env[PANTERM_CONTROL_ENV] ?? "").trim();
	const platform = options.platform ?? process.platform;
	if (isWindowsNamedPipeChannel(channel) && platform !== "win32") {
		const relay = await relayFor(channel, env, platform, options.binaryPath);
		if (!relay.ok) return relay;
		return {
			ok: true,
			transport: {
				key: relay.key,
				closeWhenIdle: false,
				open: (fields, sink, passive) => openRelayRequest(relay.relay, fields, sink, passive),
			},
		};
	}
	return {
		ok: true,
		transport: {
			key: channel,
			closeWhenIdle: true,
			open: (fields, sink, passive) => {
				let frame: Buffer;
				try {
					frame = encodeControlFrame(fields);
				} catch (error) {
					sink.onEnd(failure("failed", errorText(error)));
					return { close: () => undefined };
				}
				return openSocketRequest(channel, frame, sink, passive);
			},
		},
	};
}

/**
 * Send one raw request and answer PanTerm's reply. Never throws; a failure says why: unavailable, gone, timed
 * out, refused by PanTerm, or a relay that cannot run.
 */
export async function sendPantermControl(
	fields: ReadonlyArray<string>,
	options: PantermControlOptions = {},
): Promise<PantermControlResult<{ value: string[] }>> {
	try {
		const connected = await connectTransport(options);
		if (!connected.ok) return connected;
		const timeoutMs = clampTimeoutMs(options.timeoutMs);
		return await new Promise((resolve) => {
			let request: OpenRequest | undefined;
			let settled = false;
			const settle = (result: PantermControlResult<{ value: string[] }>): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				request?.close();
				resolve(result);
			};
			const timer = setTimeout(() => settle(failure("timeout", "window control request timed out")), timeoutMs);
			timer.unref();
			request = connected.transport.open(
				fields,
				{ onFrame: (reply) => settle(parseControlReply(reply)), onEnd: settle },
				false,
			);
			if (settled) request.close();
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

/** 0010's `list`: id, selected and title per tab. */
function isControlV1List(values: ReadonlyArray<string>): boolean {
	if (values.length === 0 || values.length % 3 !== 0) return false;
	for (let at = 0; at < values.length; at += 3) {
		if (!/^\d+$/u.test(values[at] ?? "") || (values[at + 1] !== "0" && values[at + 1] !== "1")) return false;
	}
	return true;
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
	if (surfaces !== null) return { ok: true, surfaces };
	return isControlV1List(reply.value)
		? failure("outdated", OUTDATED)
		: failure("failed", "malformed window control reply");
}

/** Every open PanTerm tab in tab order across windows, or why the channel could not list them. */
export async function readPantermTabs(
	options: PantermControlOptions = {},
): Promise<PantermControlResult<{ value: PantermTabInfo[] }>> {
	const reply = await listPantermSurfaces(options);
	if (!reply.ok) return reply;
	const value = reply.surfaces
		.filter((surface) => surface.kind === "tab")
		.map((tab) => ({ id: tab.id, selected: tab.focused, title: tab.title }));
	return { ok: true, value };
}

/** Every open PanTerm tab in tab order across windows, or `null` when unavailable or malformed. */
export async function listPantermTabs(options: PantermControlOptions = {}): Promise<PantermTabInfo[] | null> {
	const reply = await readPantermTabs(options);
	return reply.ok ? reply.value : null;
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
	readonly closeWhenIdle: boolean;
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
	let request: OpenRequest | undefined;
	const close = (): void => {
		if (stream.ended) return;
		stream.ended = true;
		clearTimeout(timer);
		request?.close();
		if (eventStreams.get(transport.key) === stream) eventStreams.delete(transport.key);
	};
	const stream: EventStream = {
		subscribers,
		opened,
		closeWhenIdle: transport.closeWhenIdle,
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
			if (subscriber.confirmed) subscriber.onEnd?.(why);
		}
	};
	// Unlike the stream, this timer holds the event loop, so a caller awaiting the subscription gets its answer.
	const timer = setTimeout(() => end(failure("timeout", "the PanCode window did not open its event stream")), timeoutMs);
	request = transport.open(
		["events"],
		{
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
		},
		true,
	);
	if (stream.ended) request.close();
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
				if (joined.closeWhenIdle && joined.subscribers.size === 0) joined.close();
			},
		};
	} catch (error) {
		return failure("failed", errorText(error));
	}
}
