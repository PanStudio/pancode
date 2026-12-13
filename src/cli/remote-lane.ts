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
import { performance } from "node:perf_hooks";
import {
	inspectRemoteTabHostSession,
	isSafeRemoteTabRef,
	REMOTE_TAB_EXIT_CODES,
	remoteTabHostIdentity,
	remoteTabLaneSocketPath,
	verifyRemoteTabOwnerRegistration,
} from "../lib/herdr/remote-tab-host.js";
import {
	parseRemoteLaneHostMessage,
	parseRemoteLaneLocalMessage,
	parseRemoteLaneOwnerMessage,
	REMOTE_LANE_MAX_FRAME_BYTES,
	REMOTE_LANE_PROTOCOL_VERSION,
	type RemoteLaneHostToLocalMessage,
	type RemoteLaneLocalToHostMessage,
} from "../lib/panterm/remote-lane-protocol.js";

const MAX_UNIX_SOCKET_BYTES = 107;
const MAX_CLIENTS = 6;
const MAX_IN_FLIGHT = 16;
const MAX_DELIVER_TIMEOUT_MS = 10_000;
const MAX_SEEN_DELIVERY_IDS = 1024;
const BRIDGE_ACK_GRACE_MS = 250;
const BRIDGE_CANCEL_GRACE_MAX_MS = 1_200;

interface PendingBridgeRequest {
	readonly socket: Socket;
	readonly clientRequestId: string;
}

interface RegisteredOwner {
	readonly socket: Socket;
	readonly incarnation: string;
	readonly sessionId: string;
}

interface PendingDelivery {
	readonly ownerSocket: Socket;
	readonly deadlineAt: number;
	readonly timer: ReturnType<typeof setTimeout>;
	graceTimer: ReturnType<typeof setTimeout> | null;
	cancelSent: boolean;
}

function rememberSeenDeliveryId(set: Set<string>, id: string): void {
	set.add(id);
	if (set.size > MAX_SEEN_DELIVERY_IDS) {
		const oldest = set.values().next().value;
		if (oldest !== undefined) set.delete(oldest);
	}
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
	const socketRoles = new Map<Socket, "unknown" | "requester" | "owner">();
	const pending = new Map<string, PendingBridgeRequest>();
	const pendingDeliveries = new Map<string, PendingDelivery>();
	const seenDeliveryIds = new Set<string>();
	let registeredOwner: RegisteredOwner | null = null;
	let nextSeq = 1;
	let closed = false;
	let server: Server | null = null;

	const clearDeliveryTimers = (entry: PendingDelivery): void => {
		clearTimeout(entry.timer);
		if (entry.graceTimer !== null) {
			clearTimeout(entry.graceTimer);
			entry.graceTimer = null;
		}
	};

	const sendOwnerCancel = (entry: PendingDelivery, deliveryId: string, reason: string): void => {
		if (entry.cancelSent) return;
		entry.cancelSent = true;
		if (!entry.ownerSocket.destroyed) {
			writeNdjson(entry.ownerSocket, {
				v: REMOTE_LANE_PROTOCOL_VERSION,
				type: "lane.deliver.cancel",
				deliveryId,
				reason,
			});
		}
	};

	const failAllDeliveries = (reason: string): void => {
		const entries = [...pendingDeliveries.entries()];
		pendingDeliveries.clear();
		for (const [deliveryId, entry] of entries) {
			clearDeliveryTimers(entry);
			sendOwnerCancel(entry, deliveryId, reason);
			writeNdjson(process.stdout, {
				v: REMOTE_LANE_PROTOCOL_VERSION,
				type: "lane.deliver.ack",
				deliveryId,
				accepted: false,
				outcome: "failed",
				reason: `target send delivery outcome unknown: ${reason}`,
			});
		}
	};

	const clearRegisteredOwner = (reason: string, notifyLocal: boolean): void => {
		if (registeredOwner === null) return;
		registeredOwner = null;
		failAllDeliveries(reason);
		if (notifyLocal) {
			writeNdjson(process.stdout, {
				v: REMOTE_LANE_PROTOCOL_VERSION,
				type: "target.unready",
				ref,
				reason,
			});
		}
	};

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
		failAllDeliveries(reason);
		for (const socket of clients) {
			if (socketRoles.get(socket) === "owner") continue;
			writeNdjson(socket, { v: REMOTE_LANE_PROTOCOL_VERSION, type: "lane.invalidate", reason });
		}
	};

	return await new Promise<number>((resolveExit) => {
		const shutdown = (code: number, reason?: string): void => {
			if (closed) return;
			closed = true;
			process.off("SIGTERM", onSignal);
			process.off("SIGINT", onSignal);
			if (reason !== undefined) {
				clearRegisteredOwner(reason, false);
				broadcastInvalidation(reason);
			}
			for (const socket of clients) socket.destroy();
			clients.clear();
			socketRoles.clear();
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
			socketRoles.set(socket, "unknown");

			const cleanupClient = (): void => {
				clients.delete(socket);
				socketRoles.delete(socket);
				for (const [bridgeId, entry] of pending) {
					if (entry.socket === socket) pending.delete(bridgeId);
				}
				if (registeredOwner?.socket === socket) {
					clearRegisteredOwner("target owner disconnected", !closed);
				}
			};
			socket.on("close", cleanupClient);
			socket.on("error", cleanupClient);

			attachLineReader(
				socket,
				REMOTE_LANE_MAX_FRAME_BYTES,
				(line) => {
					const role = socketRoles.get(socket) ?? "unknown";
					const ownerMsg = parseRemoteLaneOwnerMessage(line);
					if (ownerMsg !== null) {
						if (role === "requester") {
							socket.destroy();
							return;
						}
						if (ownerMsg.type === "owner.register") {
							if (ownerMsg.ref !== ref) {
								socket.destroy();
								return;
							}
							socketRoles.set(socket, "owner");
							void verifyRemoteTabOwnerRegistration(ref, ownerMsg.ownerPid, ownerMsg.ownerBirthToken, {
								...(ownerMsg.ownerAuthToken !== undefined ? { ownerAuthToken: ownerMsg.ownerAuthToken } : {}),
							}).then(
								(verified) => {
									if (closed || socket.destroyed) return;
									if (!verified.ok) {
										socket.destroy();
										return;
									}
									if (registeredOwner !== null && registeredOwner.socket !== socket) {
										const previous = registeredOwner.socket;
										clearRegisteredOwner("target owner replaced", false);
										previous.destroy();
									} else if (
										registeredOwner !== null &&
										(registeredOwner.incarnation !== ownerMsg.incarnation || registeredOwner.sessionId !== ownerMsg.sessionId)
									) {
										failAllDeliveries("target session incarnation changed");
									}
									registeredOwner = {
										socket,
										incarnation: ownerMsg.incarnation,
										sessionId: ownerMsg.sessionId,
									};
									writeNdjson(process.stdout, {
										v: REMOTE_LANE_PROTOCOL_VERSION,
										type: "target.ready",
										ref,
										incarnation: ownerMsg.incarnation,
										sessionId: ownerMsg.sessionId,
										viewerPid: verified.viewerPid,
										fencingSeq: verified.fencingSeq,
									});
								},
								() => {
									if (!socket.destroyed) socket.destroy();
								},
							);
							return;
						}
						if (role !== "owner" || registeredOwner?.socket !== socket) {
							socket.destroy();
							return;
						}
						if (ownerMsg.type === "owner.unready") {
							if (ownerMsg.ref === ref) clearRegisteredOwner(ownerMsg.reason, !closed);
							return;
						}
						const pendingEntry = pendingDeliveries.get(ownerMsg.deliveryId);
						if (pendingEntry === undefined) return;
						clearDeliveryTimers(pendingEntry);
						pendingDeliveries.delete(ownerMsg.deliveryId);
						writeNdjson(process.stdout, {
							v: REMOTE_LANE_PROTOCOL_VERSION,
							type: "lane.deliver.ack",
							deliveryId: ownerMsg.deliveryId,
							accepted: ownerMsg.accepted,
							...(ownerMsg.via !== undefined ? { via: ownerMsg.via } : {}),
							...(!ownerMsg.accepted ? { outcome: "denied" as const } : {}),
							...(ownerMsg.reason !== undefined ? { reason: ownerMsg.reason } : {}),
						});
						return;
					}

					const message = parseRemoteLaneHostMessage(line);
					if (role === "owner" || message === null || message.type !== "lane.request") {
						socket.destroy();
						return;
					}
					socketRoles.set(socket, "requester");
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
					if (incoming.type === "lane.deliver.cancel") {
						rememberSeenDeliveryId(seenDeliveryIds, incoming.deliveryId);
						const entry = pendingDeliveries.get(incoming.deliveryId);
						if (entry === undefined) return;
						clearTimeout(entry.timer);
						sendOwnerCancel(entry, incoming.deliveryId, incoming.reason);
						if (entry.graceTimer === null) {
							const remainingMs = Math.floor(entry.deadlineAt - performance.now());
							const graceMs = Math.min(
								BRIDGE_CANCEL_GRACE_MAX_MS,
								Math.max(BRIDGE_ACK_GRACE_MS, remainingMs + BRIDGE_ACK_GRACE_MS),
							);
							entry.graceTimer = setTimeout(() => {
								if (!pendingDeliveries.delete(incoming.deliveryId)) return;
								writeNdjson(process.stdout, {
									v: REMOTE_LANE_PROTOCOL_VERSION,
									type: "lane.deliver.ack",
									deliveryId: incoming.deliveryId,
									accepted: false,
									outcome: "failed",
									reason: `target send delivery outcome unknown: ${incoming.reason}`,
								});
							}, graceMs);
						}
						return;
					}
					if (incoming.type === "lane.deliver") {
						const rejectDelivery = (reason: string, outcome: "denied" | "failed" = "denied"): void => {
							writeNdjson(process.stdout, {
								v: REMOTE_LANE_PROTOCOL_VERSION,
								type: "lane.deliver.ack",
								deliveryId: incoming.deliveryId,
								accepted: false,
								outcome,
								reason,
							});
						};
						if (seenDeliveryIds.has(incoming.deliveryId) || pendingDeliveries.has(incoming.deliveryId)) {
							rejectDelivery("duplicate delivery id");
							return;
						}
						if (
							registeredOwner === null ||
							registeredOwner.socket.destroyed ||
							registeredOwner.incarnation !== incoming.incarnation ||
							registeredOwner.sessionId !== incoming.sessionId
						) {
							rejectDelivery("target owner incarnation is not registered or changed");
							return;
						}
						const remainingMs = Math.min(MAX_DELIVER_TIMEOUT_MS, Math.floor(incoming.deadlineMs));
						if (remainingMs <= 0) {
							rejectDelivery("target delivery deadline expired");
							return;
						}
						rememberSeenDeliveryId(seenDeliveryIds, incoming.deliveryId);
						const ownerSocket = registeredOwner.socket;
						const deadlineAt = performance.now() + remainingMs;
						const entry: PendingDelivery = {
							ownerSocket,
							deadlineAt,
							graceTimer: null,
							cancelSent: false,
							timer: setTimeout(() => {
								if (pendingDeliveries.get(incoming.deliveryId) !== entry) return;
								sendOwnerCancel(entry, incoming.deliveryId, "target delivery deadline expired");
								entry.graceTimer = setTimeout(() => {
									if (!pendingDeliveries.delete(incoming.deliveryId)) return;
									rejectDelivery(
										"target send delivery outcome unknown: target owner delivery acknowledgement timed out",
										"failed",
									);
								}, BRIDGE_ACK_GRACE_MS);
							}, remainingMs + BRIDGE_ACK_GRACE_MS),
						};
						pendingDeliveries.set(incoming.deliveryId, entry);
						writeNdjson(ownerSocket, { ...incoming, deadlineMs: remainingMs });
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
