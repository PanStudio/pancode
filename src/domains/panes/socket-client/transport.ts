// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import * as net from "node:net";
import { performance } from "node:perf_hooks";
import { asRecord } from "../../../core/type-guards.js";
import { MuxError, MuxRequestTimeout, muxErrorKind } from "../types.js";

/** Default per-request budget from spec 4.3. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;
/** Connect budget. Detection uses a tighter one; see `detect.ts`. */
export const DEFAULT_CONNECT_TIMEOUT_MS = 2_000;
export const DEFAULT_BACKOFF = { initialDelayMs: 250, maxDelayMs: 5_000, factor: 2 } as const;
/**
 * A single response line larger than this means the peer is not a herdr server
 * (or is wedged), so the connection is dropped rather than buffered forever.
 */
const MAX_LINE_BYTES = 8 * 1024 * 1024;

export interface MuxBackoffOptions {
	initialDelayMs: number;
	maxDelayMs: number;
	factor: number;
}

interface MuxTransportOptions {
	socketPath: string;
	requestTimeoutMs: number;
	connectTimeoutMs: number;
	backoff: MuxBackoffOptions;
}

interface MuxTransport {
	connected(): boolean;
	isDisposed(): boolean;
	delayFor(failures: number): number;
	call(method: string, callParams: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal): Promise<unknown>;
	callObject(
		method: string,
		callParams: Record<string, unknown>,
		timeoutMs?: number,
		signal?: AbortSignal,
	): Promise<Record<string, unknown>>;
	close(): void;
}

/**
 * What `net.connect` dials for a herdr socket path. On Windows herdr serves a
 * named pipe whose name is the whole path string (`\\.\pipe\C:\...\herdr.sock`)
 * and writes only a marker file at the path itself, so dialling the file would
 * fail. Verified against herdr 0.9.5 on Windows 11.
 */
export function socketTransportPath(socketPath: string, platform: NodeJS.Platform = process.platform): string {
	if (platform !== "win32" || socketPath.startsWith("\\\\.\\pipe\\")) return socketPath;
	return `\\\\.\\pipe\\${socketPath}`;
}

/**
 * Opens one socket, or rejects with a typed error: `transport` when the host
 * could not be reached inside `timeoutMs`, `aborted` when the caller's signal
 * ended the attempt first. An abort destroys the half-open socket, so a
 * connect that never completes cannot outlive the caller's interest in it.
 */
export function connectSocket(socketPath: string, timeoutMs: number, signal?: AbortSignal): Promise<net.Socket> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new MuxError("aborted", `mux socket connect to ${socketPath} was cancelled`, { beforeSend: true }));
			return;
		}
		const socket = net.connect({ path: socketTransportPath(socketPath) });
		socket.setNoDelay(true);
		const finish = (outcome: MuxError | null): void => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			socket.removeListener("connect", onConnect);
			socket.removeListener("error", onError);
			if (outcome) {
				socket.destroy();
				reject(outcome);
				return;
			}
			resolve(socket);
		};
		const timer = setTimeout(
			() =>
				finish(
					new MuxError("transport", `mux socket connect to ${socketPath} timed out after ${timeoutMs}ms`, {
						beforeSend: true,
					}),
				),
			timeoutMs,
		);
		timer.unref?.();
		const onAbort = (): void =>
			finish(new MuxError("aborted", `mux socket connect to ${socketPath} was cancelled`, { beforeSend: true }));
		const onConnect = (): void => finish(null);
		const onError = (error: Error): void =>
			finish(
				new MuxError("transport", `mux socket connect to ${socketPath} failed: ${error.message}`, {
					beforeSend: true,
				}),
			);
		socket.once("connect", onConnect);
		socket.once("error", onError);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * Splits an incoming byte stream into JSON lines.
 *
 * `onOverflow` fires when one line exceeds the sanity cap, which the caller
 * treats as a dead connection rather than growing the buffer without bound.
 */
export function readJsonLines(
	socket: net.Socket,
	onValue: (value: Record<string, unknown>) => void,
	onOverflow: () => void,
): void {
	let buffer = "";
	socket.setEncoding("utf8");
	socket.on("data", (chunk: string) => {
		buffer += chunk;
		if (buffer.length > MAX_LINE_BYTES) {
			buffer = "";
			onOverflow();
			return;
		}
		let newline = buffer.indexOf("\n");
		while (newline >= 0) {
			const line = buffer.slice(0, newline).trim();
			buffer = buffer.slice(newline + 1);
			if (line.length > 0) {
				let parsed: unknown;
				try {
					parsed = JSON.parse(line);
				} catch {
					parsed = null;
				}
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					onValue(parsed as Record<string, unknown>);
				}
			}
			newline = buffer.indexOf("\n");
		}
	});
}

export function createMuxTransport(options: MuxTransportOptions): MuxTransport {
	const { socketPath, requestTimeoutMs, connectTimeoutMs, backoff } = options;
	let disposed = false;
	let nextId = 0;
	let reachable = false;
	/** Consecutive failed connect attempts. */
	let connectFailures = 0;
	/** Wall clock before which a new connect is refused. */
	let retryAt = 0;

	const delayFor = (failures: number): number =>
		Math.min(backoff.maxDelayMs, backoff.initialDelayMs * backoff.factor ** Math.max(0, failures - 1));

	/**
	 * One request, one connection.
	 *
	 * The id counter and the response-id check survive from the pending-map
	 * design because they still catch a server answering something other than
	 * what was asked, but there is no pending map: a connection carries exactly
	 * one outstanding call and is destroyed as soon as it settles.
	 */
	const call = async (
		method: string,
		callParams: Record<string, unknown>,
		timeoutMs?: number,
		signal?: AbortSignal,
	): Promise<unknown> => {
		if (disposed) throw new MuxError("transport", "mux client is closed");
		if (signal?.aborted) throw new MuxError("aborted", `mux request ${method} was cancelled`, { method });
		const waitMs = retryAt - Date.now();
		if (waitMs > 0) {
			throw new MuxError("transport", `mux socket ${socketPath} is in backoff for another ${waitMs}ms`);
		}
		// One deadline for the whole request, on the monotonic clock. Connecting
		// spends from the same budget the reply does, so a slow connect cannot
		// push a request past what its caller allowed.
		const budget = timeoutMs ?? requestTimeoutMs;
		const deadline = performance.now() + budget;
		const connectBudget = Math.min(connectTimeoutMs, budget);
		let socket: net.Socket;
		try {
			socket = await connectSocket(socketPath, connectBudget, signal);
		} catch (error) {
			// A cancelled connect says nothing about the host, and neither does one
			// cut short by a caller budget smaller than the connect timeout. Only a
			// refusal or a full-length connect timeout counts against the socket.
			if (error instanceof MuxError && error.kind === "aborted") {
				throw new MuxError("aborted", `mux request ${method} was cancelled`, { method });
			}
			if (connectBudget < connectTimeoutMs && performance.now() >= deadline) {
				throw new MuxRequestTimeout(method, budget);
			}
			connectFailures += 1;
			retryAt = Date.now() + delayFor(connectFailures);
			reachable = false;
			throw error;
		}
		connectFailures = 0;
		retryAt = 0;
		const replyBudget = deadline - performance.now();
		if (signal?.aborted || replyBudget <= 0) {
			socket.destroy();
			if (signal?.aborted) throw new MuxError("aborted", `mux request ${method} was cancelled`, { method });
			throw new MuxRequestTimeout(method, budget);
		}
		nextId += 1;
		const id = `pancode-${nextId}`;
		try {
			const result = await new Promise<unknown>((resolve, reject) => {
				let settled = false;
				// An abort ends the request itself, not just the caller's interest in
				// it: the socket is destroyed, so a host that never answers cannot
				// hold the caller past its own cancellation.
				const onAbort = (): void =>
					finish(() => reject(new MuxError("aborted", `mux request ${method} was cancelled`, { method })));
				const finish = (settle: () => void): void => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					signal?.removeEventListener("abort", onAbort);
					socket.destroy();
					settle();
				};
				const timer = setTimeout(() => finish(() => reject(new MuxRequestTimeout(method, budget))), replyBudget);
				timer.unref?.();
				signal?.addEventListener("abort", onAbort, { once: true });
				readJsonLines(
					socket,
					(line) => {
						const responseId = line.id;
						if (typeof responseId !== "string") return;
						const error = asRecord(line.error);
						// herdr answers a request it could not even parse with an empty id,
						// so an empty-id error line on this connection is still ours.
						if (responseId !== id && !(responseId === "" && error)) return;
						if (error) {
							const code = typeof error.code === "string" ? error.code : undefined;
							// Absence is different from a host literally saying "unknown".
							// Keep supplied text verbatim and make missing text explicit here.
							const message =
								typeof error.message === "string" ? error.message : "no failure message was supplied by the pane host";
							finish(() =>
								reject(
									new MuxError(muxErrorKind(code ?? "unknown"), message, {
										...(code === undefined ? {} : { wireCode: code }),
										method,
									}),
								),
							);
							return;
						}
						finish(() => resolve(line.result));
					},
					() => finish(() => reject(new MuxError("protocol", `mux ${method} response line was oversized`, { method }))),
				);
				socket.on("error", (error: Error) =>
					finish(() => reject(new MuxError("transport", `mux request ${method} failed: ${error.message}`, { method }))),
				);
				socket.on("close", () =>
					finish(() => reject(new MuxError("transport", `mux request ${method} lost its connection`, { method }))),
				);
				socket.write(`${JSON.stringify({ id, method, params: callParams })}\n`, (error) => {
					if (!error) return;
					finish(() =>
						reject(new MuxError("transport", `mux request ${method} failed to write: ${error.message}`, { method })),
					);
				});
			});
			reachable = true;
			return result;
		} catch (error) {
			if (error instanceof MuxError && error.kind === "transport") reachable = false;
			throw error;
		}
	};

	const callObject = async (
		method: string,
		callParams: Record<string, unknown>,
		timeoutMs?: number,
		signal?: AbortSignal,
	): Promise<Record<string, unknown>> => {
		const result = asRecord(await call(method, callParams, timeoutMs, signal));
		if (!result) throw new MuxError("protocol", `mux ${method} returned a non-object result`, { method });
		return result;
	};

	return {
		connected(): boolean {
			return reachable;
		},
		isDisposed(): boolean {
			return disposed;
		},
		delayFor,
		call,
		callObject,
		close(): void {
			disposed = true;
			reachable = false;
		},
	};
}
