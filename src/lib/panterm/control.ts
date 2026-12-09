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

import { createConnection } from "node:net";
import { runCommandVector } from "../../core/safe-exec.js";
import { terminalHost } from "../../core/terminal-host.js";
import { statOrNull } from "../programs/paths.js";
import { findExecutableOnPath } from "../programs/resolve.js";
import { findPanterm, resolveWindowsPantermLocation } from "./config.js";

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
			if (expectedPayloadLength === null && receivedBytes > 4 + MAX_CONTROL_FRAME_BYTES) {
				finish({ ok: false, error: "PanTerm control reply exceeded maximum frame size" });
				return;
			}
			if (expectedPayloadLength !== null && receivedBytes >= 4 + expectedPayloadLength) {
				const combined = chunks.length === 1 ? (chunks[0] as Buffer) : Buffer.concat(chunks, receivedBytes);
				const payload = combined.subarray(4, 4 + expectedPayloadLength);
				finish(parseControlReply(decodeControlFields(payload)));
			}
		});

		socket.on("error", (error: Error) => {
			finish({ ok: false, error: error.message || "PanTerm control socket error" });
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
	const present = entries.some((entry) => entry.split("/")[0]?.toUpperCase() === name.toUpperCase());
	return present ? trimmed : `${trimmed}:${name}`;
}

function resolveNamedPipeClientBinary(
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	explicitBinary: string | undefined,
): string | null {
	if (explicitBinary && explicitBinary.trim().length > 0) return explicitBinary.trim();
	if (platform === "win32") return findPanterm({ platform: "win32", env });
	const winLocation = resolveWindowsPantermLocation(env);
	if (winLocation !== null) {
		const wslPath = windowsPathToWslMount(winLocation.path);
		if (wslPath !== null) {
			const stat = statOrNull(wslPath);
			if (stat?.isFile() && stat.size > 0) return wslPath;
		}
	}
	const onPath = findExecutableOnPath("panterm.exe", { platform: "linux", env });
	if (onPath !== null) return onPath;
	return findPanterm({ platform, env });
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
	const binary = resolveNamedPipeClientBinary(options.env, options.platform, options.binaryPath);
	if (binary === null) {
		return { ok: false, error: "panterm.exe not found for named-pipe control channel" };
	}
	const sanitizedFields = fields.map((field) => (field.includes("\0") ? field.replaceAll("\0", "") : field));
	const extraEnv: Record<string, string> = {
		[PANTERM_CONTROL_ENV]: channel,
	};
	if (options.platform !== "win32") {
		extraEnv.WSLENV = ensureWslEnvVariable(options.env.WSLENV, PANTERM_CONTROL_ENV);
	}
	const stdoutChunks: Buffer[] = [];
	let stdoutBytes = 0;
	let oversized = false;
	const result = await runCommandVector(binary, ["--control", ...sanitizedFields], {
		timeoutMs: options.timeoutMs,
		env: extraEnv,
		baseEnv: options.env,
		output: {
			onStdout(chunk: Buffer) {
				if (oversized) return;
				stdoutBytes += chunk.byteLength;
				if (stdoutBytes > MAX_CONTROL_FRAME_BYTES) {
					oversized = true;
					return;
				}
				stdoutChunks.push(chunk);
			},
		},
	});
	if (oversized) {
		return { ok: false, error: "PanTerm control reply exceeded maximum frame size" };
	}
	if (!result.launched) {
		return { ok: false, error: result.failure ?? "failed to launch panterm.exe --control" };
	}
	if (result.timedOut) {
		return { ok: false, error: "PanTerm control request timed out" };
	}
	if (result.aborted) {
		return { ok: false, error: "PanTerm control request aborted" };
	}
	if (stdoutBytes > 0) {
		return parseControlReply(decodeControlFields(Buffer.concat(stdoutChunks, stdoutBytes)));
	}
	const detail = result.stderr.trim();
	return { ok: false, error: detail.length > 0 ? detail : "PanTerm control channel unreachable" };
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

/** List every open PanTerm tab in tab order across windows, or `null` when unavailable or malformed. */
export async function listPantermTabs(options: PantermControlOptions = {}): Promise<PantermTabInfo[] | null> {
	const reply = await sendPantermControl(["list"], options);
	if (!reply.ok) return null;
	const { value } = reply;
	if (value.length % 3 !== 0) return null;
	const tabs: PantermTabInfo[] = [];
	for (let i = 0; i < value.length; i += 3) {
		const id = value[i];
		const selectedRaw = value[i + 1];
		const title = value[i + 2];
		if (id === undefined || id.length === 0 || title === undefined) return null;
		if (selectedRaw !== "0" && selectedRaw !== "1") return null;
		tabs.push({ id, selected: selectedRaw === "1", title });
	}
	return tabs;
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
