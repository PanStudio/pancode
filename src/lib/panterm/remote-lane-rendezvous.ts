// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Private launcher-to-launcher rendezvous and child target delivery channel.
 *
 * Uses an unpredictable single-use correlation ticket (`rtrv1:<sockId>:<secret>`) passed only through PanTerm's
 * in-memory one-use `ticket` handoff (`lane-ssh` -> `workspace-target-ssh`), backed by an owner-only local Unix
 * socket (`<stateDir>/rt-rv/<sockId>.sock`, dir 0700, socket 0600) with bounded unclaimed lifetime. Keeps any
 * same-host `PANCODE_MAIL_LAUNCH` token strictly separate in memory and releases it once only to the verified
 * matching child launcher. Never derives paths from unchecked remote input and never leaks rendezvous material to
 * SSH, launch env, logs, or disk.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { makeDirectorySync } from "../../core/make-directory.js";
import { isSafeId } from "../../core/safe-id.js";
import { asRecord } from "../../core/type-guards.js";
import { pancodeStateDir, pancodeStatePath } from "../../core/xdg.js";
import { hasControlChars, isSafeRemoteTabRef } from "../herdr/remote-tab-host.js";
import {
	isValidRemoteLaneSendText,
	REMOTE_LANE_MAX_FRAME_BYTES,
	REMOTE_LANE_PROTOCOL_VERSION,
	type RemoteLaneDeliveryVia,
} from "./remote-lane-protocol.js";

const MAX_UNIX_SOCKET_BYTES = 107;
const DEFAULT_UNCLAIMED_TIMEOUT_MS = 60_000;
const DEFAULT_REDEEM_TIMEOUT_MS = 5_000;
const DEFAULT_DELIVER_TIMEOUT_MS = 8_000;
const MAX_DELIVER_TIMEOUT_MS = 10_000;
const PARENT_ACK_GRACE_MS = 600;
const CANCEL_ACK_GRACE_MS = 500;
const CANCEL_CONFIRM_TIMEOUT_MS = 2_000;
const MAX_RETIRED_DELIVERY_IDS = 1024;
const MAX_CANCEL_REASON_CHARS = 256;
const RENDEZVOUS_TICKET_RE = /^rtrv1:([0-9a-f]{16}):([0-9a-f]{32})$/u;
const DECIMAL_GEN_RE = /^\d+$/u;
const INCARNATION_RE = /^[0-9a-f]{16,64}$/u;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

export interface BoundTargetSnapshot {
	readonly childGeneration: string;
	readonly ref: string;
	readonly incarnation: string;
	readonly sessionId: string;
	readonly viewerPid: number;
	readonly fencingSeq: number;
}

export interface ChildTargetDeliverInput {
	readonly deliveryId: string;
	readonly target: BoundTargetSnapshot;
	readonly origin: string;
	readonly text: string;
	readonly timeoutMs?: number;
	readonly signal?: AbortSignal;
}

export type ChildTargetDeliverResult =
	| { readonly ok: true; readonly via: RemoteLaneDeliveryVia }
	| { readonly ok: false; readonly reason: string; readonly outcome?: "denied" | "failed" };

/** Parent-side handle for one pending or bound child launcher rendezvous. */
export interface PendingChildRendezvous {
	readonly rendezvousTicket: string;
	snapshotTarget(): BoundTargetSnapshot | null;
	deliver(input: ChildTargetDeliverInput): Promise<ChildTargetDeliverResult>;
	dispose(reason: string): void;
}

/** Child-side handle returned after redeeming a rendezvous ticket with the parent launcher. */
export interface ChildRendezvousChannel {
	readonly mailLaunchToken: string;
	reportTargetReady(target: {
		readonly ref: string;
		readonly incarnation: string;
		readonly sessionId: string;
		readonly viewerPid: number;
		readonly fencingSeq: number;
	}): void;
	reportTargetUnready(reason: string): void;
	onDeliverRequest(
		handler: (input: {
			readonly deliveryId: string;
			readonly incarnation: string;
			readonly sessionId: string;
			readonly expectedViewerPid: number;
			readonly expectedFencingSeq: number;
			readonly origin: string;
			readonly text: string;
			readonly deadlineMs: number;
			readonly signal: AbortSignal;
		}) => Promise<ChildTargetDeliverResult>,
	): void;
	dispose(): void;
}

function removeQuietly(path: string): void {
	try {
		unlinkSync(path);
	} catch {
		// Missing or already removed.
	}
}

function writeJsonLine(socket: Socket, value: unknown): boolean {
	if (socket.destroyed) return false;
	try {
		socket.write(`${JSON.stringify(value)}\n`);
		return true;
	} catch {
		// Peer closed before receiving the frame.
		return false;
	}
}

function attachNdjsonReader(socket: Socket, onRecord: (rec: Record<string, unknown>) => void, onBad: () => void): void {
	let buffered = "";
	socket.setEncoding("utf8");
	socket.on("data", (chunk: string) => {
		buffered += chunk;
		if (Buffer.byteLength(buffered, "utf8") > REMOTE_LANE_MAX_FRAME_BYTES * 2) {
			buffered = "";
			onBad();
			return;
		}
		for (;;) {
			const nl = buffered.indexOf("\n");
			if (nl < 0) break;
			const line = buffered.slice(0, nl).replace(/\r$/u, "");
			buffered = buffered.slice(nl + 1);
			if (line.length === 0) continue;
			if (Buffer.byteLength(line, "utf8") > REMOTE_LANE_MAX_FRAME_BYTES) {
				onBad();
				return;
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				// Malformed JSON frame disconnects the peer.
				onBad();
				return;
			}
			const rec = asRecord(parsed);
			if (rec === null || rec.v !== REMOTE_LANE_PROTOCOL_VERSION) {
				onBad();
				return;
			}
			onRecord(rec);
		}
	});
}

function isPositiveInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function secretsEqual(a: string, b: string): boolean {
	const bufA = Buffer.from(a, "utf8");
	const bufB = Buffer.from(b, "utf8");
	return bufA.byteLength === bufB.byteLength && timingSafeEqual(bufA, bufB);
}

function rememberRetiredId(set: Set<string>, id: string): void {
	set.add(id);
	if (set.size > MAX_RETIRED_DELIVERY_IDS) {
		const oldest = set.values().next().value;
		if (oldest !== undefined) set.delete(oldest);
	}
}

/** True when `ticket` carries a launcher-local rendezvous correlation token (`rtrv1:...`). */
export function isRendezvousTicket(ticket: string): boolean {
	return ticket.startsWith("rtrv1:");
}

function parseRendezvousTicket(ticket: string): { readonly sockId: string; readonly secret: string } | null {
	const match = RENDEZVOUS_TICKET_RE.exec(ticket);
	if (match === null || match[1] === undefined || match[2] === undefined) return null;
	return { sockId: match[1], secret: match[2] };
}

function rendezvousSocketPath(sockId: string, createDir: boolean): string | null {
	const dir = join(createDir ? pancodeStateDir() : pancodeStatePath(), "rt-rv");
	if (createDir) makeDirectorySync(dir, 0o700);
	const sockPath = join(dir, `${sockId}.sock`);
	return Buffer.byteLength(sockPath, "utf8") <= MAX_UNIX_SOCKET_BYTES ? sockPath : null;
}

/**
 * Create a private single-use local rendezvous socket before issuing `lane-ssh` `open` or `split`.
 * Returns `null` if the local state path cannot host a bounded Unix socket, allowing ordinary open to proceed
 * without a send binding.
 */
export function createPendingChildRendezvous(options: {
	readonly expectedFleetId: string;
	readonly expectedPeer: string;
	readonly mailLaunchToken: string;
	readonly unclaimedTimeoutMs?: number;
}): PendingChildRendezvous | null {
	const sockId = randomBytes(8).toString("hex");
	const secret = randomBytes(16).toString("hex");
	const sockPath = rendezvousSocketPath(sockId, true);
	if (sockPath === null) return null;

	const rendezvousTicket = `rtrv1:${sockId}:${secret}`;
	let server: Server | null = null;
	let childSocket: Socket | null = null;
	let redeemed = false;
	let disposed = false;
	let childGeneration: string | null = null;
	let liveTarget: BoundTargetSnapshot | null = null;
	const retiredDeliveryIds = new Set<string>();
	const pendingDeliveries = new Map<
		string,
		{
			readonly resolve: (result: ChildTargetDeliverResult) => void;
			readonly cleanup: () => void;
			readonly cancel: (reason: string) => void;
		}
	>();

	const failAllDeliveries = (reason: string): void => {
		const entries = [...pendingDeliveries.entries()];
		pendingDeliveries.clear();
		for (const [deliveryId, entry] of entries) {
			if (childSocket !== null && !childSocket.destroyed) {
				writeJsonLine(childSocket, {
					v: REMOTE_LANE_PROTOCOL_VERSION,
					type: "child.deliver.cancel",
					deliveryId,
					reason,
				});
			}
			entry.cleanup();
			entry.resolve({
				ok: false,
				outcome: "failed",
				reason: `target send delivery outcome unknown: ${reason}`,
			});
		}
	};

	const cancelAllDeliveries = (reason: string): void => {
		for (const entry of [...pendingDeliveries.values()]) {
			entry.cancel(reason);
		}
	};

	const closeServerOnly = (): void => {
		if (server !== null) {
			server.close();
			server = null;
		}
		removeQuietly(sockPath);
	};

	const dispose = (reason: string): void => {
		if (disposed) return;
		disposed = true;
		clearTimeout(unclaimedTimer);
		liveTarget = null;
		closeServerOnly();
		failAllDeliveries(reason);
		if (childSocket !== null) {
			childSocket.destroy();
			childSocket = null;
		}
	};

	const unclaimedTimer = setTimeout(
		() => {
			if (!redeemed) dispose("child rendezvous expired unclaimed");
		},
		Math.max(1_000, options.unclaimedTimeoutMs ?? DEFAULT_UNCLAIMED_TIMEOUT_MS),
	);
	unclaimedTimer.unref?.();

	server = createServer((socket) => {
		if (disposed || redeemed) {
			socket.destroy();
			return;
		}
		let acceptedThisSocket = false;
		const redeemTimer = setTimeout(() => {
			if (!acceptedThisSocket) socket.destroy();
		}, DEFAULT_REDEEM_TIMEOUT_MS);
		redeemTimer.unref?.();

		attachNdjsonReader(
			socket,
			(rec) => {
				if (disposed) {
					socket.destroy();
					return;
				}
				if (!acceptedThisSocket) {
					clearTimeout(redeemTimer);
					if (
						redeemed ||
						rec.type !== "rendezvous.redeem" ||
						typeof rec.secret !== "string" ||
						!secretsEqual(rec.secret, secret) ||
						typeof rec.childGeneration !== "string" ||
						!DECIMAL_GEN_RE.test(rec.childGeneration) ||
						rec.fleetId !== options.expectedFleetId ||
						rec.peer !== options.expectedPeer
					) {
						socket.destroy();
						return;
					}
					redeemed = true;
					acceptedThisSocket = true;
					childSocket = socket;
					childGeneration = rec.childGeneration;
					clearTimeout(unclaimedTimer);
					closeServerOnly();
					writeJsonLine(socket, {
						v: REMOTE_LANE_PROTOCOL_VERSION,
						type: "rendezvous.accepted",
						mailLaunchToken: options.mailLaunchToken,
					});
					return;
				}
				if (rec.type === "child.target") {
					const ref = rec.ref;
					const incarnation = rec.incarnation;
					const sessionId = rec.sessionId;
					const viewerPid = rec.viewerPid;
					const fencingSeq = rec.fencingSeq;
					if (
						childGeneration === null ||
						typeof ref !== "string" ||
						!isSafeRemoteTabRef(ref) ||
						typeof incarnation !== "string" ||
						!INCARNATION_RE.test(incarnation) ||
						typeof sessionId !== "string" ||
						!isSafeId(sessionId) ||
						!isPositiveInt(viewerPid) ||
						!isPositiveInt(fencingSeq)
					) {
						liveTarget = null;
						cancelAllDeliveries("malformed child target update");
						return;
					}
					const prev = liveTarget;
					liveTarget = { childGeneration, ref, incarnation, sessionId, viewerPid, fencingSeq };
					if (
						prev !== null &&
						(prev.ref !== ref ||
							prev.incarnation !== incarnation ||
							prev.sessionId !== sessionId ||
							prev.viewerPid !== viewerPid ||
							prev.fencingSeq !== fencingSeq)
					) {
						cancelAllDeliveries("target session or host input lease changed");
					}
					return;
				}
				if (rec.type === "child.unready") {
					liveTarget = null;
					const reason =
						typeof rec.reason === "string" &&
						rec.reason.length > 0 &&
						rec.reason.length <= MAX_CANCEL_REASON_CHARS &&
						!hasControlChars(rec.reason)
							? rec.reason
							: "target became unready";
					cancelAllDeliveries(reason);
					return;
				}
				if (rec.type === "child.deliver.ack") {
					const deliveryId = rec.deliveryId;
					const accepted = rec.accepted;
					if (typeof deliveryId !== "string" || typeof accepted !== "boolean") return;
					const entry = pendingDeliveries.get(deliveryId);
					if (entry === undefined) return;
					pendingDeliveries.delete(deliveryId);
					entry.cleanup();
					if (accepted && (rec.via === "follow-up" || rec.via === "idle-queue")) {
						entry.resolve({ ok: true, via: rec.via });
					} else {
						const outcome = rec.outcome === "failed" ? "failed" : "denied";
						const reason =
							typeof rec.reason === "string" && rec.reason.length > 0 ? rec.reason : "target refused send admission";
						entry.resolve({ ok: false, outcome, reason });
					}
				}
			},
			() => {
				if (acceptedThisSocket) dispose("malformed child rendezvous frame");
				else socket.destroy();
			},
		);

		const onSocketEnd = (): void => {
			clearTimeout(redeemTimer);
			if (acceptedThisSocket && childSocket === socket) {
				childSocket = null;
				liveTarget = null;
				failAllDeliveries("child launcher channel closed");
			}
		};
		socket.once("close", onSocketEnd);
		socket.once("error", onSocketEnd);
	});

	server.on("error", () => {
		dispose("child rendezvous socket error");
	});

	try {
		removeQuietly(sockPath);
		server.listen(sockPath, () => {
			try {
				chmodSync(sockPath, 0o600);
			} catch {
				// Fail closed if socket permissions cannot be restricted to owner-only.
				dispose("failed to restrict child rendezvous socket permissions");
			}
		});
		server.unref();
	} catch {
		// Fail closed if the private rendezvous socket cannot be bound.
		dispose("failed to listen on child rendezvous socket");
		return null;
	}

	return {
		rendezvousTicket,
		snapshotTarget: () => (disposed ? null : liveTarget),
		async deliver(input): Promise<ChildTargetDeliverResult> {
			if (disposed || childSocket === null || childSocket.destroyed) {
				return { ok: false, outcome: "denied", reason: "target child launcher channel is not connected" };
			}
			if (input.signal?.aborted) return { ok: false, outcome: "denied", reason: "send delivery cancelled" };
			const current = liveTarget;
			if (
				current === null ||
				current.childGeneration !== input.target.childGeneration ||
				current.ref !== input.target.ref ||
				current.incarnation !== input.target.incarnation ||
				current.sessionId !== input.target.sessionId ||
				current.viewerPid !== input.target.viewerPid ||
				current.fencingSeq !== input.target.fencingSeq
			) {
				return { ok: false, outcome: "denied", reason: "target binding or host input lease changed before commit" };
			}
			if (retiredDeliveryIds.has(input.deliveryId) || pendingDeliveries.has(input.deliveryId)) {
				return { ok: false, outcome: "denied", reason: "duplicate delivery id" };
			}
			rememberRetiredId(retiredDeliveryIds, input.deliveryId);
			const totalTimeoutMs = Math.max(
				1,
				Math.min(MAX_DELIVER_TIMEOUT_MS, Math.floor(input.timeoutMs ?? DEFAULT_DELIVER_TIMEOUT_MS)),
			);
			const deadlineAt = performance.now() + totalTimeoutMs;
			return await new Promise<ChildTargetDeliverResult>((resolveDelivery) => {
				let done = false;
				let cancelSent = false;
				let graceTimer: ReturnType<typeof setTimeout> | null = null;
				const settle = (result: ChildTargetDeliverResult): void => {
					if (done) return;
					done = true;
					pendingDeliveries.delete(input.deliveryId);
					cleanup();
					resolveDelivery(result);
				};
				const requestCancel = (cancelReason: string): void => {
					if (done || cancelSent) return;
					cancelSent = true;
					clearTimeout(timer);
					const activeChild = childSocket;
					const wroteCancel =
						activeChild !== null &&
						writeJsonLine(activeChild, {
							v: REMOTE_LANE_PROTOCOL_VERSION,
							type: "child.deliver.cancel",
							deliveryId: input.deliveryId,
							reason: cancelReason,
						});
					if (!wroteCancel) {
						settle({
							ok: false,
							outcome: "failed",
							reason: `target send delivery outcome unknown: ${cancelReason}`,
						});
						return;
					}
					const remainingMs = Math.floor(deadlineAt - performance.now());
					const graceMs = Math.min(
						CANCEL_CONFIRM_TIMEOUT_MS,
						Math.max(CANCEL_ACK_GRACE_MS, remainingMs + CANCEL_ACK_GRACE_MS),
					);
					graceTimer = setTimeout(() => {
						settle({
							ok: false,
							outcome: "failed",
							reason: `target send delivery outcome unknown: ${cancelReason}`,
						});
					}, graceMs);
				};
				const onAbort = (): void => requestCancel("send delivery cancelled");
				const timer = setTimeout(
					() => requestCancel("target delivery deadline expired"),
					totalTimeoutMs + PARENT_ACK_GRACE_MS,
				);
				const cleanup = (): void => {
					clearTimeout(timer);
					if (graceTimer !== null) {
						clearTimeout(graceTimer);
						graceTimer = null;
					}
					input.signal?.removeEventListener("abort", onAbort);
				};
				input.signal?.addEventListener("abort", onAbort, { once: true });
				pendingDeliveries.set(input.deliveryId, { resolve: settle, cleanup, cancel: requestCancel });

				const wrote = writeJsonLine(childSocket as Socket, {
					v: REMOTE_LANE_PROTOCOL_VERSION,
					type: "child.deliver",
					deliveryId: input.deliveryId,
					incarnation: input.target.incarnation,
					sessionId: input.target.sessionId,
					expectedViewerPid: input.target.viewerPid,
					expectedFencingSeq: input.target.fencingSeq,
					origin: input.origin,
					text: input.text,
					deadlineMs: totalTimeoutMs,
				});
				if (!wrote) {
					settle({ ok: false, outcome: "denied", reason: "failed to send delivery request to child launcher" });
				}
			});
		},
		dispose,
	};
}

/**
 * Redeem a `rtrv1:` ticket from the verified child launcher, returning the parent's private same-host
 * `mailLaunchToken` (if any) and the live parent <-> child delivery channel. Returns `null` if redemption fails.
 */
export async function redeemChildRendezvous(options: {
	readonly ticket: string;
	readonly childGeneration: string;
	readonly fleetId: string;
	readonly peer: string;
	readonly timeoutMs?: number;
}): Promise<ChildRendezvousChannel | null> {
	const parsed = parseRendezvousTicket(options.ticket);
	if (parsed === null || !DECIMAL_GEN_RE.test(options.childGeneration)) return null;
	const sockPath = rendezvousSocketPath(parsed.sockId, false);
	if (sockPath === null) return null;

	return await new Promise<ChildRendezvousChannel | null>((resolveRedeem) => {
		let settled = false;
		let disposed = false;
		const inFlightDeliveries = new Map<string, AbortController>();
		const retiredDeliveryIds = new Set<string>();
		const abortAllInFlight = (reason: string): void => {
			for (const controller of inFlightDeliveries.values()) {
				if (!controller.signal.aborted) controller.abort(reason);
			}
			inFlightDeliveries.clear();
		};
		let deliverHandler:
			| ((input: {
					readonly deliveryId: string;
					readonly incarnation: string;
					readonly sessionId: string;
					readonly expectedViewerPid: number;
					readonly expectedFencingSeq: number;
					readonly origin: string;
					readonly text: string;
					readonly deadlineMs: number;
					readonly signal: AbortSignal;
			  }) => Promise<ChildTargetDeliverResult>)
			| null = null;
		const socket = createConnection({ path: sockPath });
		socket.unref();

		const finish = (channel: ChildRendezvousChannel | null): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (channel === null) socket.destroy();
			resolveRedeem(channel);
		};

		const timer = setTimeout(() => finish(null), Math.max(500, options.timeoutMs ?? DEFAULT_REDEEM_TIMEOUT_MS));

		attachNdjsonReader(
			socket,
			(rec) => {
				if (disposed) return;
				if (!settled) {
					if (rec.type !== "rendezvous.accepted" || typeof rec.mailLaunchToken !== "string") {
						finish(null);
						return;
					}
					const mailLaunchToken = rec.mailLaunchToken;
					const channel: ChildRendezvousChannel = {
						mailLaunchToken,
						reportTargetReady(target) {
							if (disposed) return;
							writeJsonLine(socket, {
								v: REMOTE_LANE_PROTOCOL_VERSION,
								type: "child.target",
								ref: target.ref,
								incarnation: target.incarnation,
								sessionId: target.sessionId,
								viewerPid: target.viewerPid,
								fencingSeq: target.fencingSeq,
							});
						},
						reportTargetUnready(reason) {
							if (disposed) return;
							writeJsonLine(socket, { v: REMOTE_LANE_PROTOCOL_VERSION, type: "child.unready", reason });
						},
						onDeliverRequest(handler) {
							deliverHandler = handler;
						},
						dispose() {
							if (disposed) return;
							disposed = true;
							abortAllInFlight("child rendezvous channel disposed");
							deliverHandler = null;
							socket.destroy();
						},
					};
					finish(channel);
					return;
				}
				if (rec.type === "child.deliver.cancel") {
					const deliveryId = rec.deliveryId;
					const reason = rec.reason;
					if (
						typeof deliveryId !== "string" ||
						!SAFE_ID_RE.test(deliveryId) ||
						typeof reason !== "string" ||
						reason.length === 0 ||
						reason.length > MAX_CANCEL_REASON_CHARS ||
						hasControlChars(reason)
					) {
						return;
					}
					rememberRetiredId(retiredDeliveryIds, deliveryId);
					const controller = inFlightDeliveries.get(deliveryId);
					if (controller !== undefined && !controller.signal.aborted) {
						controller.abort(reason);
					}
					return;
				}
				if (rec.type === "child.deliver") {
					const deliveryId = rec.deliveryId;
					const incarnation = rec.incarnation;
					const sessionId = rec.sessionId;
					const expectedViewerPid = rec.expectedViewerPid;
					const expectedFencingSeq = rec.expectedFencingSeq;
					const origin = rec.origin;
					const text = rec.text;
					const deadlineMs = rec.deadlineMs;
					if (
						typeof deliveryId !== "string" ||
						!SAFE_ID_RE.test(deliveryId) ||
						typeof incarnation !== "string" ||
						!INCARNATION_RE.test(incarnation) ||
						typeof sessionId !== "string" ||
						!isSafeId(sessionId) ||
						!isPositiveInt(expectedViewerPid) ||
						!isPositiveInt(expectedFencingSeq) ||
						typeof origin !== "string" ||
						origin.length === 0 ||
						hasControlChars(origin) ||
						typeof text !== "string" ||
						!isValidRemoteLaneSendText(text) ||
						!isPositiveInt(deadlineMs)
					) {
						if (typeof deliveryId === "string" && SAFE_ID_RE.test(deliveryId)) {
							writeJsonLine(socket, {
								v: REMOTE_LANE_PROTOCOL_VERSION,
								type: "child.deliver.ack",
								deliveryId,
								accepted: false,
								outcome: "denied",
								reason: "malformed delivery request",
							});
						}
						return;
					}
					if (retiredDeliveryIds.has(deliveryId) || inFlightDeliveries.has(deliveryId)) {
						writeJsonLine(socket, {
							v: REMOTE_LANE_PROTOCOL_VERSION,
							type: "child.deliver.ack",
							deliveryId,
							accepted: false,
							outcome: "denied",
							reason: "duplicate or retired delivery id",
						});
						return;
					}
					if (deliverHandler === null) {
						writeJsonLine(socket, {
							v: REMOTE_LANE_PROTOCOL_VERSION,
							type: "child.deliver.ack",
							deliveryId,
							accepted: false,
							outcome: "denied",
							reason: "child launcher delivery handler is not ready",
						});
						return;
					}
					rememberRetiredId(retiredDeliveryIds, deliveryId);
					const deliveryAbort = new AbortController();
					inFlightDeliveries.set(deliveryId, deliveryAbort);
					const remainingMs = Math.max(1, Math.min(MAX_DELIVER_TIMEOUT_MS, Math.floor(deadlineMs)));
					void deliverHandler({
						deliveryId,
						incarnation,
						sessionId,
						expectedViewerPid,
						expectedFencingSeq,
						origin,
						text,
						deadlineMs: remainingMs,
						signal: deliveryAbort.signal,
					}).then(
						(result) => {
							inFlightDeliveries.delete(deliveryId);
							if (disposed) return;
							writeJsonLine(
								socket,
								result.ok
									? {
											v: REMOTE_LANE_PROTOCOL_VERSION,
											type: "child.deliver.ack",
											deliveryId,
											accepted: true,
											via: result.via,
										}
									: {
											v: REMOTE_LANE_PROTOCOL_VERSION,
											type: "child.deliver.ack",
											deliveryId,
											accepted: false,
											outcome: result.outcome ?? "denied",
											reason: result.reason,
										},
							);
						},
						(error: unknown) => {
							inFlightDeliveries.delete(deliveryId);
							if (disposed) return;
							writeJsonLine(socket, {
								v: REMOTE_LANE_PROTOCOL_VERSION,
								type: "child.deliver.ack",
								deliveryId,
								accepted: false,
								outcome: "failed",
								reason: error instanceof Error ? error.message : String(error),
							});
						},
					);
				}
			},
			() => {
				if (!settled) finish(null);
				else {
					disposed = true;
					abortAllInFlight("malformed parent rendezvous frame");
					socket.destroy();
				}
			},
		);

		socket.once("connect", () => {
			writeJsonLine(socket, {
				v: REMOTE_LANE_PROTOCOL_VERSION,
				type: "rendezvous.redeem",
				secret: parsed.secret,
				childGeneration: options.childGeneration,
				fleetId: options.fleetId,
				peer: options.peer,
			});
		});
		const onCloseOrError = (): void => {
			if (!settled) {
				finish(null);
				return;
			}
			disposed = true;
			abortAllInFlight("parent rendezvous channel closed");
			deliverHandler = null;
			socket.destroy();
		};
		socket.once("error", onCloseOrError);
		socket.once("close", onCloseOrError);
	});
}
