// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Remote PanCode session client for host-local lane IPC (`remote-tabs/<ref>/l.sock`).
 *
 * Connects over the private Unix socket hosted by `pancode remote-tab lane-bridge <ref>`, sends strictly scoped
 * `lane.request` NDJSON frames, correlates exact single-use `lane.response` frames with bounded timeouts and abort
 * cancellation, and forwards `lane.invalidate` notifications so creator-owned handles drop immediately on link loss,
 * mode change, peer change, or generation replacement.
 */

import { randomBytes } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { remoteTabLaneSocketPath } from "../lib/herdr/remote-tab-host.js";
import type { PantermControlFailure, PantermControlResult, PantermLaneOutcome } from "../lib/panterm/control-types.js";
import {
	parseRemoteLaneLocalMessage,
	REMOTE_LANE_MAX_FRAME_BYTES,
	REMOTE_LANE_PROTOCOL_VERSION,
	type RemoteLaneActionPayload,
	type RemoteLaneRequestMessage,
} from "../lib/panterm/remote-lane-protocol.js";

const DEFAULT_REMOTE_LANE_TIMEOUT_MS = 125_000;

export interface RemoteLaneClient {
	readonly ref: string;
	request(
		payload: RemoteLaneActionPayload,
		options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
	): Promise<PantermControlResult<{ readonly outcome: PantermLaneOutcome; readonly value: string }>>;
	onInvalidate(listener: (reason: string) => void): () => void;
	dispose(): void;
}

function failure(kind: PantermControlFailure["kind"], error: string): PantermControlFailure {
	return { ok: false, kind, error };
}

interface PendingClientRequest {
	readonly resolve: (
		result: PantermControlResult<{ readonly outcome: PantermLaneOutcome; readonly value: string }>,
	) => void;
	readonly cleanup: () => void;
}

export function createRemoteLaneClient(ref: string, options: { readonly socketPath?: string } = {}): RemoteLaneClient {
	const socketPath = options.socketPath ?? remoteTabLaneSocketPath(ref);
	const pending = new Map<string, PendingClientRequest>();
	const invalidationListeners = new Set<(reason: string) => void>();
	let socket: Socket | null = null;
	let connecting: Promise<Socket | PantermControlFailure> | null = null;
	let nextSeq = 1;
	let disposed = false;

	const notifyInvalidated = (reason: string): void => {
		for (const listener of [...invalidationListeners]) {
			try {
				listener(reason);
			} catch {
				// Listener errors must not prevent clearing remaining handles.
			}
		}
	};

	const failAllPending = (why: PantermControlFailure, invalidateReason?: string): void => {
		const entries = [...pending.values()];
		pending.clear();
		for (const entry of entries) {
			entry.cleanup();
			entry.resolve(why);
		}
		if (invalidateReason !== undefined) notifyInvalidated(invalidateReason);
	};

	const teardownSocket = (why: PantermControlFailure, invalidateReason?: string): void => {
		const current = socket;
		socket = null;
		connecting = null;
		current?.destroy();
		failAllPending(why, invalidateReason);
	};

	const connect = (): Promise<Socket | PantermControlFailure> => {
		if (disposed) return Promise.resolve(failure("unavailable", "the session this remote lane served has ended"));
		if (socket !== null && !socket.destroyed) return Promise.resolve(socket);
		if (connecting !== null) return connecting;

		connecting = new Promise<Socket | PantermControlFailure>((resolveConnect) => {
			let settled = false;
			let buffered = "";
			const conn = createConnection({ path: socketPath });
			conn.unref();
			conn.setEncoding("utf8");

			const finishConnect = (result: Socket | PantermControlFailure): void => {
				if (settled) return;
				settled = true;
				connecting = null;
				resolveConnect(result);
			};

			conn.once("connect", () => {
				if (disposed) {
					conn.destroy();
					finishConnect(failure("unavailable", "the session this remote lane served has ended"));
					return;
				}
				socket = conn;
				finishConnect(conn);
			});

			conn.on("data", (chunk: string) => {
				buffered += chunk;
				if (Buffer.byteLength(buffered, "utf8") > REMOTE_LANE_MAX_FRAME_BYTES * 2) {
					teardownSocket(failure("failed", "remote lane bridge frame exceeded maximum size"), "framing overflow");
					return;
				}
				for (;;) {
					const nl = buffered.indexOf("\n");
					if (nl < 0) break;
					const line = buffered.slice(0, nl).replace(/\r$/u, "");
					buffered = buffered.slice(nl + 1);
					if (line.length === 0) continue;
					const msg = parseRemoteLaneLocalMessage(line);
					if (msg === null) {
						teardownSocket(failure("failed", "malformed remote lane bridge frame"), "malformed frame");
						return;
					}
					if (msg.type === "lane.invalidate") {
						failAllPending(failure("refused", `remote lane invalidated: ${msg.reason}`), msg.reason);
						continue;
					}
					if (msg.type !== "lane.response") {
						teardownSocket(failure("failed", "unexpected delivery frame on requester socket"), "protocol violation");
						return;
					}
					const entry = pending.get(msg.requestId);
					if (entry === undefined) continue;
					pending.delete(msg.requestId);
					entry.cleanup();
					entry.resolve({ ok: true, outcome: msg.outcome, value: msg.value });
				}
			});

			conn.once("error", (error: NodeJS.ErrnoException) => {
				const why =
					error.code === "ENOENT" || error.code === "ECONNREFUSED"
						? failure("unavailable", "remote tab lane bridge is not connected")
						: failure("failed", error.message || "remote tab lane socket error");
				if (!settled) {
					conn.destroy();
					finishConnect(why);
					return;
				}
				teardownSocket(why, why.error);
			});

			conn.once("close", () => {
				const why = failure("failed", "remote tab lane bridge disconnected");
				if (!settled) {
					finishConnect(why);
					return;
				}
				teardownSocket(why, why.error);
			});
		});

		return connecting;
	};

	return {
		ref,
		async request(payload, reqOptions = {}) {
			if (disposed) return failure("unavailable", "the session this remote lane served has ended");
			if (reqOptions.signal?.aborted) return failure("failed", "remote lane request was cancelled");
			const conn = await connect();
			if ("ok" in conn) return conn;
			if (reqOptions.signal?.aborted) return failure("failed", "remote lane request was cancelled");

			const requestId = `rl-${nextSeq}-${randomBytes(4).toString("hex")}`;
			nextSeq += 1;
			const timeoutMs =
				reqOptions.timeoutMs !== undefined && Number.isFinite(reqOptions.timeoutMs) && reqOptions.timeoutMs > 0
					? Math.max(100, Math.floor(reqOptions.timeoutMs))
					: DEFAULT_REMOTE_LANE_TIMEOUT_MS;

			return await new Promise((resolveRequest) => {
				let done = false;
				const finish = (
					result: PantermControlResult<{ readonly outcome: PantermLaneOutcome; readonly value: string }>,
				): void => {
					if (done) return;
					done = true;
					pending.delete(requestId);
					cleanup();
					resolveRequest(result);
				};
				const onAbort = (): void => {
					finish(failure("failed", "remote lane request was cancelled"));
				};
				const timer = setTimeout(() => {
					finish(failure("timeout", "remote lane request timed out"));
				}, timeoutMs);
				const cleanup = (): void => {
					clearTimeout(timer);
					reqOptions.signal?.removeEventListener("abort", onAbort);
				};
				reqOptions.signal?.addEventListener("abort", onAbort, { once: true });
				pending.set(requestId, { resolve: finish, cleanup });

				const frame: RemoteLaneRequestMessage = {
					v: REMOTE_LANE_PROTOCOL_VERSION,
					type: "lane.request",
					requestId,
					payload,
				};
				try {
					conn.write(`${JSON.stringify(frame)}\n`);
				} catch (error) {
					finish(failure("failed", error instanceof Error ? error.message : String(error)));
				}
			});
		},
		onInvalidate(listener) {
			invalidationListeners.add(listener);
			return () => invalidationListeners.delete(listener);
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			invalidationListeners.clear();
			teardownSocket(failure("unavailable", "the session this remote lane served has ended"));
		},
	};
}
