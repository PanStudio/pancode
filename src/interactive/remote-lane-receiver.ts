// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Managed-only target TUI receiver for approved remote-lane `send` admissions.
 *
 * Activates only inside a PanCode-managed remote-tab `herdr` pane (`pc-<ref>`), registers this exact live owner
 * process and ephemeral session incarnation with the ref-private host bridge (`remote-tabs/<ref>/l.sock`) without
 * waiting for any `terminal` tool call, and serializes every incoming `lane.deliver` under the per-ref lease lock
 * (`withRemoteTabTargetSendLock`). Never writes to the PTY/stdin, never injects key events, never touches approval or
 * interview cards, never uses `/attach` or `operatorAuthored`, and acknowledges only actual synchronous queue
 * acceptance (`chat.queueFollowUp` while streaming, or bounded target-owned FIFO while idle).
 */

import { randomBytes } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { performance } from "node:perf_hooks";
import { ownerIdentity } from "../core/process-identity.js";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import type { AgentStatusChangedPayload } from "../core/telemetry/live-events.js";
import { managedHerdrRef } from "../core/terminal-host.js";
import {
	claimRemoteTabOwnerAuthToken,
	isManagedRemoteTabSession,
	remoteTabLaneSocketPath,
	verifyRemoteTabOwnerLeaseNow,
	withRemoteTabTargetSendLock,
} from "../lib/herdr/remote-tab-host.js";
import {
	isValidRemoteLaneSendText,
	parseRemoteLaneLocalMessage,
	REMOTE_LANE_MAX_FRAME_BYTES,
	REMOTE_LANE_PROTOCOL_VERSION,
	type RemoteLaneDeliverMessage,
	type RemoteLaneDeliveryVia,
	type RemoteLaneOwnerToBridgeMessage,
} from "../lib/panterm/remote-lane-protocol.js";
import type { ChatLoop } from "../session-control/chat-loop.js";

const MAX_IDLE_FIFO_ITEMS = 16;
const MAX_SEEN_DELIVERY_IDS = 1024;
const MAX_CANCELLED_DELIVERY_IDS = 1024;
const RECONNECT_INITIAL_MS = 500;
const RECONNECT_MAX_MS = 5_000;
const CREATING_RETRY_MS = 100;
const CREATING_MAX_RETRIES = 50;
const MAX_DELIVER_TIMEOUT_MS = 10_000;

interface ResolvedRemoteLaneSession {
	readonly id: string;
	readonly reserved: boolean;
}

interface RemoteLaneIdleQueueItem {
	readonly deliveryId: string;
	readonly text: string;
	readonly origin: string;
	readonly incarnation: string;
	readonly sessionId: string;
	readonly expectedViewerPid: number;
	readonly expectedFencingSeq: number;
}

interface RemoteLaneReceiverDeps {
	readonly bus: Pick<TelemetryHub, "subscribe">;
	readonly chat: Pick<
		ChatLoop,
		"submit" | "queueFollowUp" | "isStreaming" | "turnPreparation" | "getSessionId" | "onSessionReset"
	> &
		Partial<Pick<ChatLoop, "onTurnPreparation">>;
	/** Live UI blocker check: true when any approval card, ask_user question, modal, or shutdown guard is active. */
	readonly isUiBlocked: () => boolean;
	/** Paint a remote-lane idle turn once `chat.submit` actually admits it. */
	readonly showTurn: (text: string, origin: string) => void;
	/** Optional notice sink for surfacing delivery failures of already-acknowledged idle-queue items. */
	readonly notify?: (level: "info" | "warn" | "error", text: string) => void;
	/**
	 * Optional managed session resolver supporting lazily reserved fresh sessions without starting a turn.
	 * Defaults to reading `chat.getSessionId()` only.
	 */
	readonly resolveSession?: (allowReserve: boolean) => ResolvedRemoteLaneSession | null;
	readonly env?: NodeJS.ProcessEnv;
	/** Optional override for host-local `l.sock` path (defaults to `remoteTabLaneSocketPath(ref)`). */
	readonly socketPath?: string;
	/** Optional explicit managed ref (defaults to `managedHerdrRef(env)` when `isManagedRemoteTabSession(env)`). */
	readonly ref?: string;
}

interface RemoteLaneReceiver {
	readonly ref: string;
	readonly activeIncarnation: () => string | null;
	readonly snapshotIdleQueue: () => ReadonlyArray<RemoteLaneIdleQueueItem>;
	dispose(): void;
}

function newIncarnation(): string {
	return randomBytes(16).toString("hex");
}

function writeOwnerFrame(socket: Socket | null, frame: RemoteLaneOwnerToBridgeMessage): void {
	if (socket === null || socket.destroyed) return;
	try {
		socket.write(`${JSON.stringify(frame)}\n`);
	} catch {
		// Bridge closed while sending owner frame.
	}
}

type SyncCommitOutcome =
	| { readonly accepted: true; readonly via: RemoteLaneDeliveryVia }
	| { readonly accepted: false; readonly reason: string };

type TargetLockOutcome =
	| { readonly ok: true; readonly result: SyncCommitOutcome }
	| { readonly ok: false; readonly reason: string };

interface InFlightDelivery {
	readonly abort: AbortController;
	cancelledReason: string | null;
	committed: boolean;
}

function rememberBoundedSet(set: Set<string>, id: string, limit: number): void {
	set.add(id);
	if (set.size > limit) {
		const oldest = set.values().next().value;
		if (oldest !== undefined) set.delete(oldest);
	}
}

function rememberBoundedMap<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
	map.set(key, value);
	if (map.size > limit) {
		const oldest = map.keys().next().value;
		if (oldest !== undefined) map.delete(oldest);
	}
}

function commitDeliverySync(
	msg: RemoteLaneDeliverMessage,
	entry: InFlightDelivery,
	cancelledDeliveryIds: ReadonlyMap<string, string>,
	deadlineAt: number,
	state: {
		readonly closed: boolean;
		readonly activeIncarnation: string | null;
		readonly sessionId: string | null;
		readonly lastPhase: AgentStatusChangedPayload["phase"] | null;
		readonly isUiBlocked: () => boolean;
		readonly chat: RemoteLaneReceiverDeps["chat"];
		readonly idleQueue: RemoteLaneIdleQueueItem[];
	},
): SyncCommitOutcome {
	if (entry.cancelledReason !== null || entry.abort.signal.aborted || cancelledDeliveryIds.has(msg.deliveryId)) {
		return {
			accepted: false,
			reason: entry.cancelledReason ?? cancelledDeliveryIds.get(msg.deliveryId) ?? "send delivery cancelled",
		};
	}
	if (state.closed) return { accepted: false, reason: "target TUI connection invalidated" };
	if (performance.now() >= deadlineAt) return { accepted: false, reason: "target delivery deadline expired" };
	if (state.activeIncarnation !== msg.incarnation || state.sessionId !== msg.sessionId) {
		return { accepted: false, reason: "target session incarnation changed before commit" };
	}
	if (state.lastPhase === "tool_blocked") {
		return { accepted: false, reason: "target session is waiting on a blocked tool or approval card" };
	}
	if (state.isUiBlocked()) {
		return { accepted: false, reason: "target TUI has an open card, question, modal, or busy operator state" };
	}
	if (state.chat.isStreaming()) {
		const accepted = state.chat.queueFollowUp(msg.text, { text: msg.text, note: msg.origin }, msg.origin);
		if (!accepted) return { accepted: false, reason: "target follow-up queue refused input" };
		entry.committed = true;
		return { accepted: true, via: "follow-up" };
	}
	if (state.chat.turnPreparation().phase !== "idle") {
		return { accepted: false, reason: "target session turn state is transitioning" };
	}
	if (state.lastPhase !== null && state.lastPhase !== "idle" && state.lastPhase !== "ended") {
		return { accepted: false, reason: `target session phase '${state.lastPhase}' cannot admit idle input` };
	}
	if (state.idleQueue.length >= MAX_IDLE_FIFO_ITEMS) {
		return { accepted: false, reason: "target remote-lane idle queue is full" };
	}
	state.idleQueue.push({
		deliveryId: msg.deliveryId,
		text: msg.text,
		origin: msg.origin,
		incarnation: msg.incarnation,
		sessionId: msg.sessionId,
		expectedViewerPid: msg.expectedViewerPid,
		expectedFencingSeq: msg.expectedFencingSeq,
	});
	entry.committed = true;
	return { accepted: true, via: "idle-queue" };
}

/**
 * Create the managed-only remote-lane target receiver, or `null` when this process is not running inside a
 * PanCode-managed remote-tab `herdr` session (`pc-<ref>`).
 */
export function createRemoteLaneReceiver(deps: RemoteLaneReceiverDeps): RemoteLaneReceiver | null {
	const env = deps.env ?? process.env;
	const ref = deps.ref ?? (isManagedRemoteTabSession(env) ? managedHerdrRef(env) : null);
	if (ref === null) return null;

	const sockPath = deps.socketPath ?? remoteTabLaneSocketPath(ref);
	const identity = ownerIdentity();
	const disposeAbort = new AbortController();
	const seenDeliveryIds = new Set<string>();
	const cancelledDeliveryIds = new Map<string, string>();
	const inFlightDeliveries = new Map<string, InFlightDelivery>();
	const idleQueue: RemoteLaneIdleQueueItem[] = [];

	let socket: Socket | null = null;
	let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	let creatingTimer: ReturnType<typeof setTimeout> | null = null;
	let creatingRetries = 0;
	let reconnectDelayMs = RECONNECT_INITIAL_MS;
	let lastPhase: AgentStatusChangedPayload["phase"] | null = null;
	let activeIncarnation: string | null = null;
	let registeredSessionId: string | null = null;
	let registeredReserved = false;
	let parked = false;
	let ownerAuthClaimed = false;
	let cachedOwnerAuthToken: string | null = null;
	let draining = false;
	let shuttingDown = false;
	let disposed = false;

	const recordCancelled = (deliveryId: string, reason: string): void => {
		rememberBoundedSet(seenDeliveryIds, deliveryId, MAX_SEEN_DELIVERY_IDS);
		rememberBoundedMap(cancelledDeliveryIds, deliveryId, reason, MAX_CANCELLED_DELIVERY_IDS);
	};

	const cancelAllInFlight = (reason: string): void => {
		for (const [deliveryId, entry] of inFlightDeliveries) {
			if (entry.committed) continue;
			entry.cancelledReason = reason;
			recordCancelled(deliveryId, reason);
			if (!entry.abort.signal.aborted) entry.abort.abort(reason);
		}
	};

	const clearReconnectTimer = (): void => {
		if (reconnectTimer !== null) {
			clearTimeout(reconnectTimer);
			reconnectTimer = null;
		}
	};

	const clearCreatingTimer = (): void => {
		if (creatingTimer !== null) {
			clearTimeout(creatingTimer);
			creatingTimer = null;
		}
	};

	const resolveTargetSession = (allowReserve: boolean): ResolvedRemoteLaneSession | null => {
		if (disposed || shuttingDown || parked) return null;
		if (deps.resolveSession !== undefined) return deps.resolveSession(allowReserve);
		const id = deps.chat.getSessionId();
		return id !== null ? { id, reserved: false } : null;
	};

	const currentBoundSessionId = (): string | null => resolveTargetSession(registeredReserved)?.id ?? null;

	const notifyUndelivered = (origin: string, reason: string): void => {
		deps.notify?.("warn", `remote send from ${origin} was not delivered: ${reason}`);
	};

	const dropIdleQueue = (reason: string): void => {
		if (idleQueue.length === 0) return;
		const dropped = idleQueue.splice(0, idleQueue.length);
		for (const item of dropped) {
			notifyUndelivered(item.origin, reason);
		}
	};

	const invalidateSession = (reason: string): void => {
		cancelAllInFlight(reason);
		const hadRegistration = activeIncarnation !== null;
		activeIncarnation = null;
		registeredSessionId = null;
		registeredReserved = false;
		dropIdleQueue(reason);
		if (hadRegistration) {
			writeOwnerFrame(socket, {
				v: REMOTE_LANE_PROTOCOL_VERSION,
				type: "owner.unready",
				ref,
				reason,
			});
		}
	};

	const syncRegistration = (forceRotate = false): void => {
		if (disposed || shuttingDown || parked) return;
		const resolved = resolveTargetSession(true);
		if (resolved === null) {
			invalidateSession("target session is absent");
			return;
		}
		if (forceRotate || activeIncarnation === null || registeredSessionId !== resolved.id) {
			cancelAllInFlight("target session incarnation changed");
			dropIdleQueue("target session incarnation changed");
			activeIncarnation = newIncarnation();
			registeredSessionId = resolved.id;
			registeredReserved = resolved.reserved;
		} else if (registeredReserved && !resolved.reserved) {
			registeredReserved = false;
		}
		if (socket !== null && !socket.destroyed) {
			if (!ownerAuthClaimed) {
				const claim = claimRemoteTabOwnerAuthToken(ref);
				if (claim.kind === "creating") {
					if (creatingTimer === null && creatingRetries < CREATING_MAX_RETRIES) {
						creatingRetries += 1;
						creatingTimer = setTimeout(() => {
							creatingTimer = null;
							syncRegistration(false);
						}, CREATING_RETRY_MS);
						creatingTimer.unref?.();
					}
					return;
				}
				clearCreatingTimer();
				if (claim.kind === "denied") {
					invalidateSession(claim.reason);
					return;
				}
				ownerAuthClaimed = true;
				cachedOwnerAuthToken = claim.token;
			}
			writeOwnerFrame(socket, {
				v: REMOTE_LANE_PROTOCOL_VERSION,
				type: "owner.register",
				ref,
				incarnation: activeIncarnation,
				sessionId: resolved.id,
				ownerPid: identity.pid,
				ownerBirthToken: identity.birthToken,
				...(cachedOwnerAuthToken !== null ? { ownerAuthToken: cachedOwnerAuthToken } : {}),
			});
		}
	};

	const itemInvalidReason = (item: RemoteLaneIdleQueueItem): string | null => {
		if (disposed || shuttingDown) return "target TUI is shutting down";
		if (parked) return "target session is parked";
		if (activeIncarnation !== item.incarnation || currentBoundSessionId() !== item.sessionId) {
			return "target session changed";
		}
		if (lastPhase === "tool_blocked") return "target session is waiting on a blocked tool or approval card";
		if (deps.isUiBlocked()) return "target TUI has an open card, question, modal, or busy operator state";
		if (!verifyRemoteTabOwnerLeaseNow(ref, item.expectedViewerPid, item.expectedFencingSeq)) {
			return "target host input lease expired";
		}
		return null;
	};

	const drainIdleQueue = (): void => {
		if (disposed || shuttingDown || draining || idleQueue.length === 0) return;
		const next = idleQueue[0];
		if (next === undefined) return;

		// Re-verify session incarnation, host input lease, and live UI guards before starting a deferred turn.
		// Discard invalidated or card-blocked items rather than deferring input across an open approval/question card.
		const invalidReason = itemInvalidReason(next);
		if (invalidReason !== null) {
			idleQueue.shift();
			notifyUndelivered(next.origin, invalidReason);
			if (idleQueue.length > 0) queueMicrotask(drainIdleQueue);
			return;
		}

		if (deps.chat.isStreaming()) {
			// A turn started before drain: try follow-up queue only while still valid; notify on refusal.
			idleQueue.shift();
			const queued = deps.chat.queueFollowUp(next.text, { text: next.text, note: next.origin }, next.origin);
			if (!queued) notifyUndelivered(next.origin, "target follow-up queue refused input");
			if (idleQueue.length > 0) queueMicrotask(drainIdleQueue);
			return;
		}
		// Wait in place when the turn state is still transitioning; the idle subscription re-drains it.
		if (deps.chat.turnPreparation().phase !== "idle") return;
		if (lastPhase !== null && lastPhase !== "idle" && lastPhase !== "ended") return;

		idleQueue.shift();
		draining = true;
		let admitted = false;
		let admissionRefusedReason: string | null = null;
		let released = false;
		const release = (): void => {
			if (released) return;
			released = true;
			draining = false;
			if (!disposed && !shuttingDown && idleQueue.length > 0) queueMicrotask(drainIdleQueue);
		};

		deps.chat
			.submit(next.text, {
				display: { text: next.text, note: next.origin },
				origin: next.origin,
				isAdmissionCurrent: () => {
					const reason = itemInvalidReason(next);
					if (reason !== null) {
						admissionRefusedReason = reason;
						return false;
					}
					return true;
				},
				onAdmitted: () => {
					admitted = true;
					deps.showTurn(next.text, next.origin);
					release();
				},
			})
			.then(
				() => {
					if (!admitted) {
						notifyUndelivered(next.origin, admissionRefusedReason ?? "target session refused submission");
					}
					release();
				},
				(error: unknown) => {
					if (!admitted) {
						const message = error instanceof Error ? error.message : String(error);
						notifyUndelivered(next.origin, admissionRefusedReason ?? message);
					}
					release();
				},
			);
	};

	const handleDelivery = async (msg: RemoteLaneDeliverMessage, targetSocket: Socket): Promise<void> => {
		const sendAck = (outcome: SyncCommitOutcome): void => {
			writeOwnerFrame(targetSocket, {
				v: REMOTE_LANE_PROTOCOL_VERSION,
				type: "owner.deliver.ack",
				deliveryId: msg.deliveryId,
				accepted: outcome.accepted,
				...(outcome.accepted ? { via: outcome.via } : { reason: outcome.reason }),
			});
		};

		if (disposed || shuttingDown) {
			sendAck({ accepted: false, reason: "target TUI is shutting down" });
			return;
		}
		const priorCancelReason = cancelledDeliveryIds.get(msg.deliveryId);
		if (priorCancelReason !== undefined) {
			sendAck({ accepted: false, reason: priorCancelReason });
			return;
		}
		if (seenDeliveryIds.has(msg.deliveryId)) {
			sendAck({ accepted: false, reason: "duplicate delivery id" });
			return;
		}
		rememberBoundedSet(seenDeliveryIds, msg.deliveryId, MAX_SEEN_DELIVERY_IDS);
		if (!isValidRemoteLaneSendText(msg.text)) {
			sendAck({ accepted: false, reason: "send text must be non-empty plain text without controls within 200 chars" });
			return;
		}
		if (activeIncarnation === null || msg.incarnation !== activeIncarnation) {
			sendAck({ accepted: false, reason: "target session incarnation mismatch" });
			return;
		}
		const sessionNow = currentBoundSessionId();
		if (sessionNow === null || sessionNow !== msg.sessionId) {
			sendAck({ accepted: false, reason: "target session is absent or changed" });
			return;
		}

		const remainingBudgetMs = Math.min(MAX_DELIVER_TIMEOUT_MS, Math.floor(msg.deadlineMs));
		if (remainingBudgetMs <= 0) {
			sendAck({ accepted: false, reason: "target delivery deadline expired" });
			return;
		}
		const deadlineAt = performance.now() + remainingBudgetMs;
		const deliveryAbort = new AbortController();
		const entry = { abort: deliveryAbort, cancelledReason: null as string | null, committed: false };
		const onDisposeAbort = (): void => {
			if (!entry.committed && entry.cancelledReason === null) entry.cancelledReason = "target TUI disposed";
			if (!deliveryAbort.signal.aborted) deliveryAbort.abort("target TUI disposed");
		};
		if (disposeAbort.signal.aborted) {
			sendAck({ accepted: false, reason: "target TUI is shutting down" });
			return;
		}
		disposeAbort.signal.addEventListener("abort", onDisposeAbort, { once: true });
		inFlightDeliveries.set(msg.deliveryId, entry);

		let locked: TargetLockOutcome;
		try {
			const lockBudgetMs = Math.floor(deadlineAt - performance.now());
			if (lockBudgetMs <= 0) {
				sendAck({ accepted: false, reason: "target delivery deadline expired" });
				return;
			}
			locked = await withRemoteTabTargetSendLock<SyncCommitOutcome>(
				ref,
				{ viewerPid: msg.expectedViewerPid, fencingSeq: msg.expectedFencingSeq },
				(): SyncCommitOutcome =>
					commitDeliverySync(msg, entry, cancelledDeliveryIds, deadlineAt, {
						closed: disposed || shuttingDown || socket !== targetSocket,
						activeIncarnation,
						sessionId: currentBoundSessionId(),
						lastPhase,
						isUiBlocked: deps.isUiBlocked,
						chat: deps.chat,
						idleQueue,
					}),
				{ timeoutMs: Math.min(2_000, lockBudgetMs), signal: deliveryAbort.signal },
			);
		} finally {
			inFlightDeliveries.delete(msg.deliveryId);
			disposeAbort.signal.removeEventListener("abort", onDisposeAbort);
		}

		if (!locked.ok) {
			const reason =
				entry.cancelledReason ??
				(deliveryAbort.signal.aborted
					? "send delivery cancelled"
					: performance.now() >= deadlineAt
						? "target delivery deadline expired"
						: locked.reason);
			sendAck({ accepted: false, reason });
			return;
		}
		sendAck(locked.result);
		if (locked.result.accepted && locked.result.via === "idle-queue") {
			queueMicrotask(drainIdleQueue);
		}
	};

	const scheduleReconnect = (): void => {
		if (disposed || shuttingDown || reconnectTimer !== null) return;
		const delay = reconnectDelayMs;
		reconnectDelayMs = Math.min(RECONNECT_MAX_MS, reconnectDelayMs * 2);
		reconnectTimer = setTimeout(() => {
			reconnectTimer = null;
			connect();
		}, delay);
		reconnectTimer.unref?.();
	};

	const connect = (): void => {
		if (disposed || shuttingDown || socket !== null) return;
		const conn = createConnection({ path: sockPath });
		conn.unref();
		conn.setEncoding("utf8");
		socket = conn;
		let buffered = "";

		conn.once("connect", () => {
			if (disposed || shuttingDown || socket !== conn) {
				conn.destroy();
				return;
			}
			reconnectDelayMs = RECONNECT_INITIAL_MS;
			// Every fresh bridge connection rotates the ephemeral incarnation so pre-drop tokens never replay.
			syncRegistration(true);
		});

		conn.on("data", (chunk: string) => {
			if (disposed || shuttingDown || socket !== conn) return;
			buffered += chunk;
			if (Buffer.byteLength(buffered, "utf8") > REMOTE_LANE_MAX_FRAME_BYTES * 2) {
				conn.destroy();
				return;
			}
			for (;;) {
				const nl = buffered.indexOf("\n");
				if (nl < 0) break;
				const line = buffered.slice(0, nl).replace(/\r$/u, "");
				buffered = buffered.slice(nl + 1);
				if (line.length === 0) continue;
				const msg = parseRemoteLaneLocalMessage(line);
				if (msg === null || (msg.type !== "lane.deliver" && msg.type !== "lane.deliver.cancel")) {
					conn.destroy();
					return;
				}
				if (msg.type === "lane.deliver.cancel") {
					recordCancelled(msg.deliveryId, msg.reason);
					const pending = inFlightDeliveries.get(msg.deliveryId);
					if (pending !== undefined && !pending.committed) {
						pending.cancelledReason = msg.reason;
						if (!pending.abort.signal.aborted) pending.abort.abort(msg.reason);
					}
					continue;
				}
				void handleDelivery(msg, conn);
			}
		});

		const onDisconnect = (): void => {
			if (socket === conn) {
				socket = null;
				clearCreatingTimer();
				cancelAllInFlight("target lane bridge disconnected");
				activeIncarnation = null;
				registeredSessionId = null;
				registeredReserved = false;
				dropIdleQueue("target lane bridge disconnected");
			}
			conn.destroy();
			scheduleReconnect();
		};
		conn.once("error", onDisconnect);
		conn.once("close", onDisconnect);
	};

	const onSessionRotated = (reason: string): void => {
		invalidateSession(reason);
		syncRegistration(true);
	};

	const unsubscribeReset = deps.chat.onSessionReset?.(() => onSessionRotated("target session reset"));
	const unsubscribePreparation = deps.chat.onTurnPreparation?.((phase) => {
		if (phase === "idle") queueMicrotask(drainIdleQueue);
	});
	const unsubscribers = [
		deps.bus.subscribe("agent.status_changed", (payload) => {
			lastPhase = payload.phase;
			if (!parked && currentBoundSessionId() !== registeredSessionId) syncRegistration(true);
			if (payload.phase === "idle" || payload.phase === "ended") queueMicrotask(drainIdleQueue);
		}),
		deps.bus.subscribe("session.created", (payload) => {
			parked = false;
			if (
				registeredReserved &&
				activeIncarnation !== null &&
				registeredSessionId !== null &&
				payload.sessionId === registeredSessionId
			) {
				registeredReserved = false;
				return;
			}
			onSessionRotated("target session created");
		}),
		deps.bus.subscribe("session.reattached", () => {
			parked = false;
			onSessionRotated("target session reattached");
		}),
		deps.bus.subscribe("session.parked", () => {
			parked = true;
			invalidateSession("target session parked");
		}),
		deps.bus.subscribe("shutdown.requested", () => {
			shuttingDown = true;
			invalidateSession("target TUI shutting down");
		}),
		...(unsubscribeReset ? [unsubscribeReset] : []),
		...(unsubscribePreparation ? [unsubscribePreparation] : []),
	];

	connect();

	return {
		ref,
		activeIncarnation: () => activeIncarnation,
		snapshotIdleQueue: () => [...idleQueue],
		dispose() {
			if (disposed) return;
			disposed = true;
			shuttingDown = true;
			disposeAbort.abort();
			clearReconnectTimer();
			clearCreatingTimer();
			for (const unsubscribe of unsubscribers) unsubscribe();
			invalidateSession("target TUI disposed");
			const current = socket;
			socket = null;
			current?.destroy();
		},
	};
}
