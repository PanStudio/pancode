// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Remote Linux host-side NDJSON lane bridge (`pancode remote-tab lane-bridge <ref>`).
 *
 * Bridges strictly scoped lane requests from the hosted PanCode session inside `pc-<ref>` over a private mode-0600
 * Unix socket (`remote-tabs/<ref>/l.sock`) to the local launcher over SSH `-T` stdin/stdout NDJSON. Correlates every
 * reply strictly to its originating socket and single-use request ID; never broadcasts, reuses, or replays frames.
 */

import { randomBytes } from "node:crypto";
import { chmodSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import {
	inspectRemoteTabHostSession,
	isSafeRemoteTabRef,
	REMOTE_TAB_EXIT_CODES,
	remoteTabHostIdentity,
	remoteTabLaneSocketPath,
} from "../lib/herdr/remote-tab-host.js";
import {
	parseRemoteLaneHostMessage,
	parseRemoteLaneLocalMessage,
	REMOTE_LANE_MAX_FRAME_BYTES,
	REMOTE_LANE_PROTOCOL_VERSION,
	type RemoteLaneHostToLocalMessage,
	type RemoteLaneLocalToHostMessage,
} from "../lib/panterm/remote-lane-protocol.js";

const MAX_UNIX_SOCKET_BYTES = 107;
const MAX_CLIENTS = 4;
const MAX_IN_FLIGHT = 16;

interface PendingBridgeRequest {
	readonly socket: Socket;
	readonly clientRequestId: string;
}

function writeNdjson(
	stream: NodeJS.WritableStream,
	message: RemoteLaneHostToLocalMessage | RemoteLaneLocalToHostMessage,
): void {
	try {
		stream.write(`${JSON.stringify(message)}\n`);
	} catch {
		// Peer closed before receiving the frame.
	}
}

function removeSocketQuietly(path: string): void {
	try {
		unlinkSync(path);
	} catch {
		// Missing or already unlinked.
	}
}

function attachLineReader(
	stream: NodeJS.ReadableStream,
	maxBytes: number,
	onLine: (line: string) => void,
	onOverflow: () => void,
): void {
	let buffered = "";
	stream.setEncoding("utf8");
	stream.on("data", (chunk: string) => {
		buffered += chunk;
		if (Buffer.byteLength(buffered, "utf8") > maxBytes * 2) {
			buffered = "";
			onOverflow();
			return;
		}
		for (;;) {
			const nl = buffered.indexOf("\n");
			if (nl < 0) break;
			const line = buffered.slice(0, nl).replace(/\r$/u, "");
			buffered = buffered.slice(nl + 1);
			if (line.length === 0) continue;
			if (Buffer.byteLength(line, "utf8") > maxBytes) {
				onOverflow();
				return;
			}
			onLine(line);
		}
	});
}

export async function runRemoteLaneBridge(ref: string): Promise<number> {
	if (!isSafeRemoteTabRef(ref)) {
		process.stderr.write(`pancode remote-tab lane-bridge: invalid ref '${ref}'\n`);
		return REMOTE_TAB_EXIT_CODES.usage;
	}
	const report = await inspectRemoteTabHostSession(ref);
	if (report.status === "unknown") {
		process.stderr.write(`pancode remote-tab lane-bridge: ref '${ref}' is unknown\n`);
		return REMOTE_TAB_EXIT_CODES.unknown;
	}
	if (report.status === "ended") {
		process.stderr.write(`pancode remote-tab lane-bridge: ref '${ref}' has ended\n`);
		return REMOTE_TAB_EXIT_CODES.ended;
	}

	const sockPath = remoteTabLaneSocketPath(ref);
	if (Buffer.byteLength(sockPath, "utf8") > MAX_UNIX_SOCKET_BYTES) {
		process.stderr.write(`pancode remote-tab lane-bridge: socket path exceeds ${MAX_UNIX_SOCKET_BYTES} bytes\n`);
		return REMOTE_TAB_EXIT_CODES.failed;
	}

	removeSocketQuietly(sockPath);

	const clients = new Set<Socket>();
	const pending = new Map<string, PendingBridgeRequest>();
	let nextSeq = 1;
	let closed = false;
	let server: Server | null = null;

	const failAllPending = (reason: string): void => {
		const entries = [...pending.entries()];
		pending.clear();
		for (const [, entry] of entries) {
			writeNdjson(entry.socket, {
				v: REMOTE_LANE_PROTOCOL_VERSION,
				type: "lane.response",
				requestId: entry.clientRequestId,
				outcome: "failed",
				value: reason,
			});
		}
	};

	const broadcastInvalidation = (reason: string): void => {
		failAllPending(reason);
		for (const socket of clients) {
			writeNdjson(socket, { v: REMOTE_LANE_PROTOCOL_VERSION, type: "lane.invalidate", reason });
		}
	};

	return await new Promise<number>((resolveExit) => {
		const shutdown = (code: number, reason?: string): void => {
			if (closed) return;
			closed = true;
			process.off("SIGTERM", onSignal);
			process.off("SIGINT", onSignal);
			if (reason !== undefined) broadcastInvalidation(reason);
			for (const socket of clients) socket.destroy();
			clients.clear();
			pending.clear();
			server?.close();
			removeSocketQuietly(sockPath);
			resolveExit(code);
		};

		const onSignal = (): void => shutdown(REMOTE_TAB_EXIT_CODES.ok, "lane bridge stopped");
		process.on("SIGTERM", onSignal);
		process.on("SIGINT", onSignal);

		server = createServer((socket) => {
			if (closed || clients.size >= MAX_CLIENTS) {
				socket.destroy();
				return;
			}
			clients.add(socket);

			const cleanupClient = (): void => {
				clients.delete(socket);
				for (const [bridgeId, entry] of pending) {
					if (entry.socket === socket) pending.delete(bridgeId);
				}
			};
			socket.on("close", cleanupClient);
			socket.on("error", cleanupClient);

			attachLineReader(
				socket,
				REMOTE_LANE_MAX_FRAME_BYTES,
				(line) => {
					const message = parseRemoteLaneHostMessage(line);
					if (message === null || message.type !== "lane.request") {
						socket.destroy();
						return;
					}
					if (pending.size >= MAX_IN_FLIGHT) {
						writeNdjson(socket, {
							v: REMOTE_LANE_PROTOCOL_VERSION,
							type: "lane.response",
							requestId: message.requestId,
							outcome: "failed",
							value: "too many in-flight lane requests",
						});
						return;
					}
					const bridgeId = `br-${nextSeq}-${randomBytes(4).toString("hex")}`;
					nextSeq += 1;
					pending.set(bridgeId, { socket, clientRequestId: message.requestId });
					writeNdjson(process.stdout, {
						v: REMOTE_LANE_PROTOCOL_VERSION,
						type: "lane.request",
						requestId: bridgeId,
						payload: message.payload,
					});
				},
				() => socket.destroy(),
			);
		});

		server.on("error", (error) => {
			process.stderr.write(
				`pancode remote-tab lane-bridge: socket error: ${error instanceof Error ? error.message : String(error)}\n`,
			);
			shutdown(REMOTE_TAB_EXIT_CODES.failed, "lane bridge socket error");
		});

		server.listen(sockPath, () => {
			try {
				chmodSync(sockPath, 0o600);
			} catch (error) {
				process.stderr.write(
					`pancode remote-tab lane-bridge: failed to restrict socket permissions: ${error instanceof Error ? error.message : String(error)}\n`,
				);
				shutdown(REMOTE_TAB_EXIT_CODES.failed, "lane bridge permissions error");
				return;
			}

			const identity = remoteTabHostIdentity();
			writeNdjson(process.stdout, {
				v: REMOTE_LANE_PROTOCOL_VERSION,
				type: "bridge.ready",
				ref,
				pancodeVersion: identity.pancodeVersion,
				buildId: identity.buildId,
			});

			attachLineReader(
				process.stdin,
				REMOTE_LANE_MAX_FRAME_BYTES,
				(line) => {
					const incoming = parseRemoteLaneLocalMessage(line);
					if (incoming === null) return;
					if (incoming.type === "lane.invalidate") {
						broadcastInvalidation(incoming.reason);
						return;
					}
					const entry = pending.get(incoming.requestId);
					if (entry === undefined) return;
					pending.delete(incoming.requestId);
					writeNdjson(entry.socket, {
						v: REMOTE_LANE_PROTOCOL_VERSION,
						type: "lane.response",
						requestId: entry.clientRequestId,
						outcome: incoming.outcome,
						value: incoming.value,
					});
				},
				() => shutdown(REMOTE_TAB_EXIT_CODES.failed, "lane bridge framing overflow"),
			);
			process.stdin.on("end", () => shutdown(REMOTE_TAB_EXIT_CODES.ok, "lane bridge disconnected"));
			process.stdin.on("close", () => shutdown(REMOTE_TAB_EXIT_CODES.ok, "lane bridge disconnected"));
			process.stdin.on("error", () => shutdown(REMOTE_TAB_EXIT_CODES.failed, "lane bridge input error"));
		});
	});
}
