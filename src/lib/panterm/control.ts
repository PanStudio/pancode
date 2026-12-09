// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Local client for PanTerm's control channel (`apps/panterm/patches/0010-control.patch`).
 *
 * Wire format: one request and one reply per connection. Each frame is a 4-byte little-endian
 * unsigned length followed by UTF-8 fields each terminated by a NUL byte (`\0`). Replies start
 * with `"ok"` or `"error"` (followed by an error message).
 *
 * Transport:
 * - Native Unix: connects directly to the 0600 Unix domain socket in `PANTERM_CONTROL`.
 * - WSL / Windows named pipe (`\\.\pipe\...`): invokes `panterm.exe --control <fields...>`
 *   through `runCommandVector` (`src/core/safe-exec.ts`), never through a shell.
 *
 * Every helper degrades cleanly on transport or protocol errors and never throws unhandled
 * rejections.
 */

import { spawn } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join, win32 } from "node:path";
import { readBoundedFileSync } from "../../core/bounded-file.js";
import { terminalHost } from "../../core/terminal-host.js";
import { resolvePancodeDirs, xdgBaseDir } from "../../core/xdg.js";
import { statOrNull } from "../programs/paths.js";
import { findExecutableOnPath } from "../programs/resolve.js";
import { deriveWslMountRoot, findPanterm, resolveWindowsPantermLocation } from "./config.js";

/** Environment variable naming the PanTerm Unix socket path or Windows named pipe. */
export const PANTERM_CONTROL_ENV = "PANTERM_CONTROL";
/** Environment variable naming the current tab's PanTerm route id. */
export const PANTERM_TAB_ENV = "PANTERM_TAB";
/** Internal `fleet view` flag activating PanTerm lane-tab ergonomics (title updates, auto-close, parent jump). */
export const PANTERM_LANE_FLAG = "--panterm-lane";
/** Internal `fleet view` flag naming the Panos tab id to focus on `p` or approval-needed. */
export const PANTERM_PARENT_TAB_FLAG = "--parent-tab";
/** Maximum control frame payload size (1 MiB), matching `MAX_FRAME` in `0010-control.patch`. */
export const MAX_CONTROL_FRAME_BYTES = 1 << 20;
/** Default per-request timeout in milliseconds, matching `TIMEOUT` in `0010-control.patch`. */
export const DEFAULT_PANTERM_CONTROL_TIMEOUT_MS = 5_000;

const WINDOWS_NAMED_PIPE_PREFIX = "\\\\.\\pipe\\";
// The channel belongs to the PanTerm process, so a missing one means that PanTerm has exited.
const CHANNEL_GONE = "PanTerm is no longer running";
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export interface PantermTabInfo {
	readonly id: string;
	readonly selected: boolean;
	readonly title: string;
}

export interface OpenPantermTabInput {
	readonly cwd?: string;
	readonly title?: string;
	readonly program?: string;
	readonly args?: ReadonlyArray<string>;
}

export interface PantermControlOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly timeoutMs?: number;
	readonly platform?: NodeJS.Platform;
	/** Optional override for the `panterm.exe` control client binary (used on named-pipe transport). */
	readonly binaryPath?: string;
}

export type PantermControlResult<T> =
	| { readonly ok: true; readonly value: T }
	| { readonly ok: false; readonly error: string };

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
 * Encode request fields into the NUL-terminated UTF-8 payload defined by `0010-control.patch`.
 * Embedded NUL bytes are stripped from each field before appending its terminator.
 */
export function encodeControlFields(fields: ReadonlyArray<string>): Buffer {
	const parts: Buffer[] = [];
	let totalBytes = 0;
	for (const field of fields) {
		const clean = field.includes("\0") ? field.replaceAll("\0", "") : field;
		const encoded = Buffer.from(clean, "utf8");
		totalBytes += encoded.byteLength + 1;
		if (totalBytes > MAX_CONTROL_FRAME_BYTES) {
			throw new RangeError(`PanTerm control frame exceeds ${MAX_CONTROL_FRAME_BYTES} bytes`);
		}
		parts.push(encoded, Buffer.from([0]));
	}
	return Buffer.concat(parts, totalBytes);
}

/** Encode a complete length-prefixed PanTerm control frame (4-byte LE uint32 + NUL-terminated fields). */
export function encodeControlFrame(fields: ReadonlyArray<string>): Buffer {
	const payload = encodeControlFields(fields);
	const frame = Buffer.allocUnsafe(4 + payload.byteLength);
	frame.writeUInt32LE(payload.byteLength, 0);
	payload.copy(frame, 4);
	return frame;
}

/**
 * Decode a NUL-terminated UTF-8 payload into fields. Rejects empty, oversized, unterminated, or
 * invalid-UTF-8 payloads by returning `null`.
 */
export function decodeControlFields(payload: Uint8Array): string[] | null {
	if (payload.byteLength === 0 || payload.byteLength > MAX_CONTROL_FRAME_BYTES) return null;
	if (payload[payload.byteLength - 1] !== 0) return null;
	try {
		const text = UTF8_DECODER.decode(payload.subarray(0, payload.byteLength - 1));
		return text.split("\0");
	} catch {
		return null;
	}
}

/** Parse decoded reply fields into `{ ok: true, value }` or `{ ok: false, error }`. */
export function parseControlReply(fields: ReadonlyArray<string> | null): PantermControlResult<string[]> {
	if (fields === null || fields.length === 0) {
		return { ok: false, error: "malformed PanTerm control reply" };
	}
	const [status, ...rest] = fields;
	if (status === "ok") return { ok: true, value: rest };
	if (status === "error") {
		const message = rest[0]?.trim();
		return { ok: false, error: message && message.length > 0 ? message : "PanTerm control error" };
	}
	return { ok: false, error: "malformed PanTerm control reply" };
}

function clampTimeoutMs(timeoutMs: number | undefined): number {
	if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		return DEFAULT_PANTERM_CONTROL_TIMEOUT_MS;
	}
	return Math.max(100, Math.floor(timeoutMs));
}

function sendOverUnixSocket(
	socketPath: string,
	fields: ReadonlyArray<string>,
	timeoutMs: number,
): Promise<PantermControlResult<string[]>> {
	let frame: Buffer;
	try {
		frame = encodeControlFrame(fields);
	} catch (error) {
		return Promise.resolve({
			ok: false,
			error: error instanceof Error ? error.message : "PanTerm control request encoding failed",
		});
	}

	return new Promise((resolve) => {
		let settled = false;
		const chunks: Buffer[] = [];
		let receivedBytes = 0;
		let expectedPayloadLength: number | null = null;
		const socket = createConnection({ path: socketPath });

		const finish = (result: PantermControlResult<string[]>): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.removeAllListeners();
			socket.destroy();
			resolve(result);
		};

		const timer = setTimeout(() => {
			finish({ ok: false, error: "PanTerm control request timed out" });
		}, timeoutMs);
		timer.unref?.();

		socket.on("connect", () => {
			if (!settled) socket.write(frame);
		});

		socket.on("data", (chunk: Buffer) => {
			if (settled) return;
			chunks.push(chunk);
			receivedBytes += chunk.byteLength;
			if (expectedPayloadLength === null && receivedBytes >= 4) {
				const combinedHeader = chunks.length === 1 ? (chunks[0] as Buffer) : Buffer.concat(chunks, receivedBytes);
				const length = combinedHeader.readUInt32LE(0);
				if (length === 0 || length > MAX_CONTROL_FRAME_BYTES) {
					finish({ ok: false, error: `malformed PanTerm control frame length (${length})` });
					return;
				}
				expectedPayloadLength = length;
			}
			if (expectedPayloadLength !== null && receivedBytes >= 4 + expectedPayloadLength) {
				const combined = chunks.length === 1 ? (chunks[0] as Buffer) : Buffer.concat(chunks, receivedBytes);
				const payload = combined.subarray(4, 4 + expectedPayloadLength);
				finish(parseControlReply(decodeControlFields(payload)));
			}
		});

		socket.on("error", (error: NodeJS.ErrnoException) => {
			const gone = error.code === "ENOENT" || error.code === "ECONNREFUSED";
			finish({ ok: false, error: gone ? CHANNEL_GONE : error.message || "PanTerm control socket error" });
		});

		socket.on("end", () => {
			finish({ ok: false, error: "PanTerm control connection closed before complete reply" });
		});

		socket.on("close", () => {
			finish({ ok: false, error: "PanTerm control connection closed" });
		});
	});
}

function windowsPathToWslMount(windowsPath: string, mountRoot = "/mnt"): string | null {
	const match = /^([A-Za-z]):[\\/](.+)$/u.exec(windowsPath.trim());
	if (!match?.[1] || !match[2]) return null;
	const root = mountRoot.replace(/\/+$/u, "");
	return `${root}/${match[1].toLowerCase()}/${match[2].replaceAll("\\", "/")}`;
}

function ensureWslEnvVariable(existing: string | undefined, name: string): string {
	const trimmed = existing?.trim() ?? "";
	if (trimmed.length === 0) return name;
	const entries = trimmed.split(":").filter((entry) => entry.length > 0);
	const upper = name.toUpperCase();
	let replaced = false;
	const next = entries.map((entry) => {
		const [key, flags = ""] = entry.split("/");
		if (key?.toUpperCase() !== upper) return entry;
		replaced = true;
		// `/u` forwards only Win32 -> WSL; drop `u` (or replace with bare name) so WSL -> Win32 works too.
		const filteredFlags = flags.replace(/u/giu, "");
		return filteredFlags.length > 0 ? `${name}/${filteredFlags}` : name;
	});
	return replaced ? next.join(":") : `${trimmed}:${name}`;
}

const MINIMAL_PIPE_ENV_KEYS = ["PATH", "SYSTEMROOT", "SystemRoot", "WINDIR", "COMSPEC"] as const;

function minimalPantermCliEnv(
	env: NodeJS.ProcessEnv,
	channel: string,
	platform: NodeJS.Platform,
): Record<string, string> {
	const clean: Record<string, string> = {};
	for (const key of MINIMAL_PIPE_ENV_KEYS) {
		const value = env[key];
		if (typeof value === "string" && value.length > 0) clean[key] = value;
	}
	clean[PANTERM_CONTROL_ENV] = channel;
	if (platform !== "win32") {
		clean.WSLENV = ensureWslEnvVariable(env.WSLENV, PANTERM_CONTROL_ENV);
	}
	return clean;
}

let cachedWslWindowsPanterm: string | null | undefined;

async function probeWslLocalAppData(env: NodeJS.ProcessEnv): Promise<string | null> {
	const cmd = findExecutableOnPath("cmd.exe", { platform: "linux", env }) ?? "/mnt/c/Windows/System32/cmd.exe";
	if (!statOrNull(cmd)?.isFile()) return null;
	const cleanEnv: Record<string, string> = {};
	for (const key of MINIMAL_PIPE_ENV_KEYS) {
		const value = env[key];
		if (typeof value === "string" && value.length > 0) cleanEnv[key] = value;
	}
	return await new Promise<string | null>((resolve) => {
		let settled = false;
		const finish = (value: string | null): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(value);
		};
		let out = "";
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(cmd, ["/d", "/c", "echo", "%LOCALAPPDATA%"], {
				stdio: ["ignore", "pipe", "ignore"],
				shell: false,
				windowsHide: true,
				env: cleanEnv,
			});
		} catch {
			finish(null);
			return;
		}
		const timer = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {
				// Best-effort timeout kill.
			}
			finish(null);
		}, 2_000);
		timer.unref?.();
		child.stdout?.on("data", (chunk: Buffer) => {
			if (out.length < 4096) out += chunk.toString("utf8");
		});
		child.on("error", () => finish(null));
		child.on("close", (code) => {
			if (code !== 0) {
				finish(null);
				return;
			}
			const trimmed = out.trim();
			finish(trimmed.length > 0 && !trimmed.includes("%LOCALAPPDATA%") ? trimmed : null);
		});
	});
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

function resolveWslStateDir(env: NodeJS.ProcessEnv): string {
	const stateDir = env.PANCODE_STATE_DIR?.trim();
	if (stateDir) return stateDir;
	const pancodeHome = env.PANCODE_HOME?.trim();
	if (pancodeHome) return join(pancodeHome, "state");
	if (env === process.env) return resolvePancodeDirs().state;
	const home = env.HOME?.trim() || homedir();
	return join(xdgBaseDir(env.XDG_STATE_HOME, join(home, ".local", "state")), "pancode");
}

function existingNonEmptyFile(filePath: string): string | null {
	const stat = statOrNull(filePath);
	return stat?.isFile() && stat.size > 0 ? filePath : null;
}

/** The panterm.exe the state dir's Windows launcher manifest names, read without probing Windows. */
export function resolveWslManifestPanterm(env: NodeJS.ProcessEnv): WslManifestResolution {
	const manifestPath = join(resolveWslStateDir(env), "gui", "background", "windows.json");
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
function spawnError(error: unknown, binary: string, platform: NodeJS.Platform): string {
	if (platform !== "win32" && (error as NodeJS.ErrnoException | null)?.code === "EACCES") {
		let mode = 0;
		try {
			mode = statSync(binary).mode;
		} catch {
			// Unreadable: treat as missing exec bits, the repairable case.
		}
		return (mode & 0o111) === 0
			? "panterm.exe is not executable from WSL; run pancode doctor --fix"
			: `WSL refuses to run programs from the drive holding ${binary}; check its mount options for noexec`;
	}
	return error instanceof Error ? error.message || "failed to launch panterm.exe --control" : String(error);
}

async function sendOverPantermCli(
	channel: string,
	fields: ReadonlyArray<string>,
	options: {
		env: NodeJS.ProcessEnv;
		platform: NodeJS.Platform;
		timeoutMs: number;
		binaryPath?: string;
	},
): Promise<PantermControlResult<string[]>> {
	const binary = await resolveNamedPipeClientBinary(options.env, options.platform, options.binaryPath);
	if (binary === null) {
		return { ok: false, error: "panterm.exe not found for named-pipe control channel" };
	}
	const sanitizedFields = fields.map((field) => (field.includes("\0") ? field.replaceAll("\0", "") : field));
	const cleanEnv = minimalPantermCliEnv(options.env, channel, options.platform);
	return await new Promise<PantermControlResult<string[]>>((resolve) => {
		let settled = false;
		let timedOut = false;
		let oversized = false;
		const stdoutChunks: Buffer[] = [];
		let stdoutBytes = 0;
		const stderrChunks: Buffer[] = [];
		let stderrBytes = 0;
		const finish = (result: PantermControlResult<string[]>): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(result);
		};
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(binary, ["--control", ...sanitizedFields], {
				stdio: ["ignore", "pipe", "pipe"],
				shell: false,
				windowsHide: true,
				env: cleanEnv,
			});
		} catch (error) {
			finish({ ok: false, error: spawnError(error, binary, options.platform) });
			return;
		}
		const timer = setTimeout(() => {
			timedOut = true;
			try {
				child.kill("SIGKILL");
			} catch {
				// Best-effort timeout kill.
			}
			finish({ ok: false, error: "PanTerm control request timed out" });
		}, options.timeoutMs);
		timer.unref?.();
		child.stdout?.on("data", (chunk: Buffer) => {
			if (oversized) return;
			stdoutBytes += chunk.byteLength;
			if (stdoutBytes > MAX_CONTROL_FRAME_BYTES) {
				oversized = true;
				try {
					child.kill("SIGKILL");
				} catch {
					// Best-effort cap kill.
				}
				finish({ ok: false, error: "PanTerm control reply exceeded maximum frame size" });
				return;
			}
			stdoutChunks.push(chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			if (stderrBytes >= 4096) return;
			const take = chunk.subarray(0, 4096 - stderrBytes);
			stderrBytes += take.byteLength;
			stderrChunks.push(take);
		});
		child.on("error", (error: Error) => {
			finish({ ok: false, error: spawnError(error, binary, options.platform) });
		});
		child.on("close", (code) => {
			if (timedOut || oversized) return;
			if (stdoutBytes > 0) {
				finish(parseControlReply(decodeControlFields(Buffer.concat(stdoutChunks, stdoutBytes))));
				return;
			}
			const detail = Buffer.concat(stderrChunks, stderrBytes).toString("utf8").trim();
			// Exit 2 is an unreachable channel (`0010-control.patch`); Windows error 2 means its pipe no longer exists.
			if (code === 2 && detail.includes("(os error 2)")) {
				finish({ ok: false, error: CHANNEL_GONE });
				return;
			}
			finish({ ok: false, error: detail.length > 0 ? detail : "PanTerm control channel unreachable" });
		});
	});
}

/**
 * Send one raw control request over the active PanTerm channel. Never throws; returns
 * `{ ok: false, error }` when unavailable, malformed, timed out, or refused.
 */
export async function sendPantermControl(
	fields: ReadonlyArray<string>,
	options: PantermControlOptions = {},
): Promise<PantermControlResult<string[]>> {
	try {
		const env = options.env ?? process.env;
		if (!isPantermControlAvailable(env)) {
			return { ok: false, error: "PanTerm control channel is unavailable" };
		}
		const channel = (env[PANTERM_CONTROL_ENV] ?? "").trim();
		const timeoutMs = clampTimeoutMs(options.timeoutMs);
		const platform = options.platform ?? process.platform;
		if (isWindowsNamedPipeChannel(channel)) {
			return await sendOverPantermCli(channel, fields, {
				env,
				platform,
				timeoutMs,
				...(options.binaryPath !== undefined ? { binaryPath: options.binaryPath } : {}),
			});
		}
		return await sendOverUnixSocket(channel, fields, timeoutMs);
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

/** Every open PanTerm tab in tab order across windows, or why the channel could not list them. */
export async function readPantermTabs(
	options: PantermControlOptions = {},
): Promise<PantermControlResult<PantermTabInfo[]>> {
	const reply = await sendPantermControl(["list"], options);
	if (!reply.ok) return reply;
	const { value } = reply;
	const malformed = { ok: false, error: "malformed PanTerm control reply" } as const;
	if (value.length % 3 !== 0) return malformed;
	const tabs: PantermTabInfo[] = [];
	for (let i = 0; i < value.length; i += 3) {
		const id = value[i];
		const selectedRaw = value[i + 1];
		const title = value[i + 2];
		if (id === undefined || id.length === 0 || title === undefined) return malformed;
		if (selectedRaw !== "0" && selectedRaw !== "1") return malformed;
		tabs.push({ id, selected: selectedRaw === "1", title });
	}
	return { ok: true, value: tabs };
}

/** List every open PanTerm tab in tab order across windows, or `null` when unavailable or malformed. */
export async function listPantermTabs(options: PantermControlOptions = {}): Promise<PantermTabInfo[] | null> {
	const reply = await readPantermTabs(options);
	return reply.ok ? reply.value : null;
}

/** Open a new tab in the focused PanTerm window and return its tab id. */
export async function openPantermTab(
	input: OpenPantermTabInput,
	options: PantermControlOptions = {},
): Promise<{ readonly ok: true; readonly tabId: string } | { readonly ok: false; readonly error: string }> {
	const fields: string[] = ["new", input.cwd ?? "", input.title ?? ""];
	if (input.program !== undefined && input.program.length > 0) {
		fields.push(input.program, ...(input.args ?? []));
	}
	const reply = await sendPantermControl(fields, options);
	if (!reply.ok) return reply;
	const tabId = reply.value[0]?.trim();
	if (!tabId) return { ok: false, error: "PanTerm control reply omitted tab id" };
	return { ok: true, tabId };
}

/** Select `tabId` and raise its PanTerm window. */
export async function focusPantermTab(
	tabId: string,
	options: PantermControlOptions = {},
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
	const trimmed = tabId.trim();
	if (trimmed.length === 0) return { ok: false, error: "tab id is required" };
	const reply = await sendPantermControl(["focus", trimmed], options);
	if (!reply.ok) return reply;
	return { ok: true };
}
