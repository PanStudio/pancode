// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared newline-delimited JSON-RPC transport for Herdr's local control socket
 * (Unix domain socket on POSIX, `\\.\pipe\<socketPath>` named pipe on Windows).
 *
 * One request per connection: writes `{ id, method, params }\n`, settles on the
 * matching reply id (or an empty-id parse error), and destroys the socket on
 * every exit path under strict time and byte ceilings.
 */

import * as net from "node:net";
import { asRecord } from "../../core/type-guards.js";

/** Default budget matching `outer-reporter.ts` so an unreachable outer herdr never stalls startup or shutdown. */
const DEFAULT_HERDR_TIMEOUT_MS = 300;
/** Default ceiling on total bytes read for a single RPC reply. */
const DEFAULT_HERDR_MAX_BYTES = 4 * 1024 * 1024;
const NOT_RUNNING_ERRNOS = new Set(["ENOENT", "ECONNREFUSED", "ENOTSOCK", "EHOSTUNREACH"]);

let requestSequence = 0;

export class HerdrRpcError extends Error {
	readonly code: string | number | undefined;
	constructor(method: string, code: unknown, message: unknown) {
		super(`herdr ${method}: ${String(message ?? code ?? "failed")}`);
		this.code = typeof code === "string" || typeof code === "number" ? code : undefined;
	}
}

export class HerdrTransportError extends Error {
	readonly kind: "not-running" | "timeout" | "aborted" | "failed";
	readonly errno: string | undefined;
	constructor(kind: "not-running" | "timeout" | "aborted" | "failed", message: string, errno?: string) {
		super(message);
		this.kind = kind;
		this.errno = errno;
	}
}

/** True when an older herdr reports that a probe RPC is not a known method (serde tagged enum or JSON-RPC -32601). */
export function isUnknownMethodError(error: unknown): boolean {
	if (!(error instanceof HerdrRpcError)) return false;
	if (error.code === -32601 || error.code === "method_not_found" || error.code === "unknown_method") return true;
	return /unknown variant|unknown method|method not found/iu.test(error.message);
}

/** Drops undefined entries so an optional field is absent rather than `null` on the wire. */
export function wireParams(entries: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined));
}

/**
 * What `net.connect` dials for a herdr socket path. On Windows herdr serves a
 * named pipe whose name is the whole path string and writes only a marker file
 * at the path itself, so dialling the file would fail (herdr 0.9.5, Windows 11).
 */
function socketTransportPath(socketPath: string, platform: NodeJS.Platform = process.platform): string {
	if (platform !== "win32" || socketPath.startsWith("\\\\.\\pipe\\")) return socketPath;
	return `\\\\.\\pipe\\${socketPath}`;
}

export interface HerdrCallOptions {
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
	readonly maxBytes?: number;
	readonly platform?: NodeJS.Platform;
}

/** One request per connection: write one JSON line, settle on the reply with the same id, an error, or the budget. */
export function herdrCall(
	socketPath: string,
	method: string,
	params: Record<string, unknown>,
	options: HerdrCallOptions = {},
): Promise<Record<string, unknown>> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_HERDR_TIMEOUT_MS;
	const maxBytes = options.maxBytes ?? DEFAULT_HERDR_MAX_BYTES;
	const { signal } = options;

	return new Promise<Record<string, unknown>>((resolve, reject) => {
		if (signal?.aborted) {
			reject(new HerdrTransportError("aborted", `herdr ${method} was cancelled`));
			return;
		}
		if (socketPath.length === 0 || socketPath.includes("\0")) {
			reject(new HerdrTransportError("failed", `herdr ${method} failed: invalid socket path`));
			return;
		}
		requestSequence += 1;
		const id = `pancode-${process.pid}-${Date.now()}-${requestSequence}`;
		let socket: net.Socket;
		try {
			socket = net.connect({ path: socketTransportPath(socketPath, options.platform) });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const errno = (error as NodeJS.ErrnoException | null)?.code;
			const kind = errno !== undefined && NOT_RUNNING_ERRNOS.has(errno) ? "not-running" : "failed";
			reject(new HerdrTransportError(kind, `herdr ${method} failed: ${message}`, errno));
			return;
		}

		let settled = false;
		let totalBytes = 0;
		let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);

		const finish = (error: Error | null, result?: Record<string, unknown>): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			socket.destroy();
			if (error) reject(error);
			else resolve(result ?? {});
		};

		const onAbort = (): void => finish(new HerdrTransportError("aborted", `herdr ${method} was cancelled`));
		const timer = setTimeout(
			() => finish(new HerdrTransportError("timeout", `herdr ${method} timed out after ${timeoutMs}ms`)),
			timeoutMs,
		);
		timer.unref?.();
		signal?.addEventListener("abort", onAbort, { once: true });

		socket.on("connect", () => {
			if (settled) return;
			socket.write(`${JSON.stringify({ id, method, params })}\n`);
		});
		socket.on("error", (error: NodeJS.ErrnoException) => {
			const errno = typeof error.code === "string" ? error.code : undefined;
			const kind = errno !== undefined && NOT_RUNNING_ERRNOS.has(errno) ? "not-running" : "failed";
			finish(new HerdrTransportError(kind, `herdr ${method} failed: ${error.message}`, errno));
		});
		socket.on("close", () => finish(new HerdrTransportError("failed", `herdr ${method} lost its connection`)));
		socket.on("data", (chunk: Buffer) => {
			if (settled) return;
			totalBytes += chunk.byteLength;
			if (totalBytes > maxBytes) {
				finish(new HerdrTransportError("failed", `herdr ${method} response exceeded ${maxBytes} bytes`));
				return;
			}
			pending = pending.byteLength === 0 ? chunk : Buffer.concat([pending, chunk]);
			for (let newline = pending.indexOf(0x0a); newline >= 0; newline = pending.indexOf(0x0a)) {
				const line = pending.subarray(0, newline).toString("utf8").trim();
				pending = pending.subarray(newline + 1);
				let reply: Record<string, unknown> | null = null;
				try {
					reply = asRecord(JSON.parse(line));
				} catch {
					// Not a reply line; keep reading until the budget ends.
				}
				const error = asRecord(reply?.error);
				// herdr answers a request it could not parse with an empty id.
				if (reply === null || (reply.id !== id && !(reply.id === "" && error !== null))) continue;
				if (error !== null) {
					finish(new HerdrRpcError(method, error.code, error.message));
				} else {
					finish(null, asRecord(reply.result) ?? {});
				}
				return;
			}
		});
	});
}
