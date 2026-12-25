// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { formatElapsed } from "../../core/format-time.js";
import type { PermissionRequestedPayload } from "../../core/telemetry/live-events.js";
import { ToolNames } from "../../core/tool-names.js";
import { COMMAND_CONSEQUENCE_MAX_SEVERE, fitConsequenceLine } from "../../domains/safety/command-consequence.js";
import { decisionActionClass } from "../../domains/safety/decision-presentation.js";
import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import { axisViewFromId } from "../../session-control/approval-request-facts.js";
import type { ApprovalRequestView } from "../../session-control/approval-request-view.js";
import type { PermissionCountdownReader, PermissionWindowReader, WorkerWindowReader } from "../permission-overlay.js";
import { startUnattendedCountdown, type UnattendedCountdown } from "../unattended-countdown.js";
import { markPermissionRequestSurfaced, type PermissionLifecycleScope, type WorkerEscalationEntry } from "./scope.js";

/** Worker tools whose effect runs as a child the worker's exec seams spawn under its OS sandbox. */
const WORKER_SANDBOXED_TOOLS: ReadonlySet<string> = new Set([ToolNames.Bash, ToolNames.RunScript, ToolNames.Verify]);

function liveWorkerEscalationRunId(payload: PermissionRequestedPayload): string | null {
	if (typeof payload.requestId !== "string" || payload.escalation !== true) return null;
	const origin = typeof payload.origin === "string" ? payload.origin : undefined;
	if (!origin?.startsWith("worker:")) return null;
	const runId = typeof payload.requestedBy === "string" ? payload.requestedBy : origin.slice("worker:".length);
	return runId.length > 0 ? runId : null;
}

/**
 * The sentences a worker wrote from its own full arguments. They cross the
 * stdout seam as data, so each is sanitized again, and anything that is not a
 * short list of strings is dropped. The host never rebuilds them from `target`,
 * which is flattened to one redacted line.
 */
function workerConsequenceLines(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const lines: string[] = [];
	for (const entry of value.slice(0, COMMAND_CONSEQUENCE_MAX_SEVERE + 1)) {
		if (typeof entry !== "string") return [];
		const line = fitConsequenceLine(sanitizeCallTargetText(entry));
		if (line.length > 0) lines.push(line);
	}
	return lines;
}

function workerEscalationEntry(
	payload: PermissionRequestedPayload,
	autonomy: string,
	foreign: boolean,
): WorkerEscalationEntry | null {
	const runId = liveWorkerEscalationRunId(payload);
	if (runId === null || typeof payload.requestId !== "string") return null;
	const consequence = workerConsequenceLines(payload.consequence);
	return {
		runId,
		...(payload.sessionId === undefined ? {} : { sessionId: payload.sessionId }),
		...(foreign ? { foreign: true } : {}),
		requestId: payload.requestId,
		agentId: typeof payload.agentId === "string" ? payload.agentId : "worker",
		tool: typeof payload.tool === "string" ? payload.tool : "unknown",
		actionClass: decisionActionClass(payload.actionClass),
		axis:
			axisViewFromId(typeof payload.axis === "string" ? payload.axis : undefined, autonomy) ??
			(typeof payload.ruleId === "string"
				? { kind: "net" as const, ruleId: payload.ruleId }
				: { kind: "autonomy" as const, level: autonomy }),
		reason:
			payload.rejection?.short ??
			(typeof payload.summary === "string" ? payload.summary : `${payload.tool ?? "worker"} requires approval`),
		...(typeof payload.target === "string" && payload.target.length > 0
			? { target: sanitizeCallTargetText(payload.target) }
			: {}),
		...(consequence.length > 0 ? { consequence } : {}),
		fallback: payload.fallback === "fail" ? "fail" : "deny",
		...(typeof payload.timeoutMs === "number" && payload.timeoutMs > 0 ? { timeoutMs: payload.timeoutMs } : {}),
		...(payload.approvalAuthority === "main" || payload.approvalAuthority === "operator"
			? {
					grant: {
						authority: payload.approvalAuthority,
						forwardedByMain: payload.forwardedByMain === true,
						...(payload.reviewer === "safety-judge" ? { fromJudge: true } : {}),
					},
				}
			: {}),
	};
}

function workerApprovalRequestView(
	entry: WorkerEscalationEntry,
	queueDepth: number,
	endsWithTurn: boolean,
	shellConfined = false,
): ApprovalRequestView {
	return {
		requestId: entry.requestId,
		tool: entry.tool,
		actionClass: entry.actionClass,
		axis: entry.axis,
		origin: { kind: "worker", agentId: entry.agentId, runId: entry.runId, ...(endsWithTurn ? { endsWithTurn } : {}) },
		reason: entry.reason,
		...(entry.target !== undefined && entry.target.length > 0 ? { target: entry.target } : {}),
		...(entry.consequence !== undefined ? { consequence: entry.consequence } : {}),
		...(entry.grant !== undefined ? { workerGrant: entry.grant } : {}),
		workerFallback: entry.fallback,
		...(queueDepth > 1 ? { queueDepth } : {}),
		// A worker's approved command still spawns through its sandbox; the grant does not lift it.
		...(shellConfined && WORKER_SANDBOXED_TOOLS.has(entry.tool) ? { sandboxed: true as const } : {}),
	};
}

type WorkerWithdrawCause =
	| "timeout"
	| "terminal"
	| "revoked"
	| "answered"
	| "answered-main"
	| "answered-judge"
	| "answered-other";

export interface WorkerEscalations {
	maybeOpen(): void;
	refusalOf(entry: WorkerEscalationEntry): string | null;
	dropCountdown(requestId: string): void;
	announceExpiry(
		entry: WorkerEscalationEntry,
		fallback: "deny" | "fail",
		cause: WorkerWithdrawCause | "late-answer",
	): void;
	requeue(entry: WorkerEscalationEntry): void;
	hasQueued(): boolean;
	/** The asks waiting behind the card on screen, as their cards would show them. */
	queuedViews(): ApprovalRequestView[];
	notePresence(): boolean;
	dispose(): void;
}

export function createWorkerEscalations(
	scope: Pick<PermissionLifecycleScope, "deps" | "state" | "cardShown">,
): WorkerEscalations {
	const { deps, state, cardShown } = scope;
	const workerQueue: WorkerEscalationEntry[] = [];
	/** Worker escalations already surfaced, so one request parks the operator once. */
	const announcedWorkerRequestIds = new Set<string>();
	/** Expiry notices already printed, including a decision that lost the terminal-state race. */
	const expiredWorkerRequestIds = new Set<string>();
	/**
	 * Asks of workers another session dispatched (a fork sees its parent's), by request id. They wait off the card,
	 * because only the dispatching session may answer them (bt-11 f), and return to it when that session is current.
	 */
	const foreignWorkers = new Map<string, WorkerEscalationEntry>();
	const foreignNoticeIds = new Set<string>();
	/**
	 * Display clocks of worker asks. Dispatch runs the window where it can, and this
	 * only redraws the card until the longest that window can last. Elsewhere the
	 * worker's process owns the window and this is the time shown.
	 */
	const workerCountdowns = new Map<string, UnattendedCountdown>();
	/** Asks whose window dispatch runs, so its answer is the only time to show for them. */
	const dispatchWindows = new Set<string>();
	/** The whole wait of an ask a key held, so its expiry says how long it was held. */
	const heldWorkerCeilings = new Map<string, number>();
	/** The window each ask was given when it arrived, which the card's timer drains against until a hold extends it. */
	const workerWindows = new Map<string, number>();

	/** Started when the ask arrives, because the worker's window runs from then, seen or not. */
	const armWorkerCountdown = (entry: WorkerEscalationEntry): void => {
		if (workerCountdowns.has(entry.requestId)) return;
		const window = deps.dispatch.workerPermissionWindow?.(entry.requestId) ?? null;
		if (window !== null) dispatchWindows.add(entry.requestId);
		const windowMs = window?.ceilingRemainingMs ?? entry.timeoutMs;
		if (windowMs === undefined) return;
		workerWindows.set(entry.requestId, window?.remainingMs ?? windowMs);
		workerCountdowns.set(
			entry.requestId,
			startUnattendedCountdown({
				windowMs,
				...(deps.unattendedTimers !== undefined ? { timers: deps.unattendedTimers } : {}),
				...(deps.motion !== undefined ? { motion: deps.motion } : {}),
				// The worker applies its fallback itself and that resolution withdraws the card.
				onExpire: () => {},
				onTick: () => {
					if (state.pendingWorker?.requestId === entry.requestId) deps.requestRender();
				},
			}),
		);
	};

	const dropCountdown = (requestId: string): void => {
		workerCountdowns.get(requestId)?.cancel();
		workerCountdowns.delete(requestId);
		dispatchWindows.delete(requestId);
		heldWorkerCeilings.delete(requestId);
		workerWindows.delete(requestId);
	};

	/** The clock of an ask only the worker times. An ask dispatch times reads its window instead. */
	const workerClockReader =
		(requestId: string): PermissionCountdownReader =>
		() =>
			dispatchWindows.has(requestId) ? null : (workerCountdowns.get(requestId)?.remainingMs() ?? null);

	const workerWindowReader =
		(requestId: string): WorkerWindowReader =>
		() => {
			const window = deps.dispatch.workerPermissionWindow?.(requestId) ?? null;
			return window === null ? null : { remainingMs: window.remainingMs, held: window.held };
		};

	/** A held window runs to its ceiling, so that is the whole wait its timer drains against. */
	const workerWindowTotal =
		(requestId: string): PermissionWindowReader =>
		() => {
			const window = deps.dispatch.workerPermissionWindow?.(requestId) ?? null;
			return window?.held === true ? window.ceilingMs : (workerWindows.get(requestId) ?? null);
		};

	const viewOf = (entry: WorkerEscalationEntry): ApprovalRequestView =>
		workerApprovalRequestView(
			entry,
			workerQueue.length,
			deps.dispatch.workerRunEndsWithTurn?.(entry.runId) === true,
			deps.dispatch.workerRunShellConfined?.(entry.runId) === true,
		);

	const openWorker = (entry: WorkerEscalationEntry): boolean => {
		// The entry is still at the head of the queue here, so the queue's length counts it.
		const view = viewOf(entry);
		const { requestId } = entry;
		if (
			!deps.openPermissionOverlay(
				view,
				undefined,
				undefined,
				undefined,
				workerClockReader(requestId),
				workerWindowReader(requestId),
				workerWindowTotal(requestId),
			)
		) {
			return false;
		}
		state.pendingWorker = entry;
		state.pendingWorkerView = view;
		state.pendingPermission = null;
		state.confirmed = false;
		state.denied = false;
		state.answeredBy = null;
		cardShown(view);
		return true;
	};

	const refusalOf = (entry: WorkerEscalationEntry): string | null =>
		deps.dispatch.workerPermissionRefusal?.(entry.runId, entry.requestId) ?? null;

	const holdForeignWorker = (entry: WorkerEscalationEntry, refusal: string): void => {
		foreignWorkers.set(entry.requestId, entry);
		if (!markPermissionRequestSurfaced(foreignNoticeIds, entry.requestId)) return;
		const after = entry.fallback === "fail" ? ", and the worker run fails" : "";
		deps.appendNotice(
			"warn",
			`${entry.agentId}'s ${entry.tool} call needs approval, but ${refusal}. Unanswered, it is denied when its window ends${after}. /views dispatch:${entry.runId}`,
		);
	};

	const maybeOpen = (): void => {
		for (let index = workerQueue.length - 1; index >= 0; index -= 1) {
			const entry = workerQueue[index];
			const refusal = entry === undefined ? null : refusalOf(entry);
			if (entry === undefined || refusal === null) continue;
			workerQueue.splice(index, 1);
			holdForeignWorker(entry, refusal);
		}
		const next = workerQueue[0];
		if (next && openWorker(next)) workerQueue.shift();
	};

	/** The current session changed: its own held asks return to the card, and asks it no longer owns leave it. */
	const reconsiderWorkerOwnership = (): void => {
		for (const [requestId, entry] of foreignWorkers) {
			if (refusalOf(entry) !== null) continue;
			foreignWorkers.delete(requestId);
			foreignNoticeIds.delete(requestId);
			workerQueue.push(entry);
			deps.onOperatorParked?.();
		}
		const shown = state.pendingWorker;
		if (shown !== null && refusalOf(shown) !== null) {
			state.pendingWorker = null;
			state.confirmed = false;
			state.withdrawingWorker = true;
			workerQueue.unshift(shown);
			// The close re-runs the queue, which holds the withdrawn ask and opens the next one this session owns.
			deps.closeOverlay();
		} else maybeOpen();
		deps.requestRender();
	};

	const announceExpiry = (
		entry: WorkerEscalationEntry,
		fallback: "deny" | "fail",
		cause: WorkerWithdrawCause | "late-answer",
	): void => {
		const heldFor = heldWorkerCeilings.get(entry.requestId);
		dropCountdown(entry.requestId);
		if (!markPermissionRequestSurfaced(expiredWorkerRequestIds, entry.requestId)) return;
		const call = `${entry.agentId}'s ${entry.tool} call`;
		const after = fallback === "fail" ? "and the worker run fails" : "and the worker carries on without it";
		const waited =
			heldFor !== undefined
				? `in the ${formatElapsed(heldFor)} it was held`
				: `in ${entry.timeoutMs === undefined ? "its window" : formatElapsed(entry.timeoutMs)}`;
		const what =
			cause === "timeout"
				? `${call} was denied: nobody answered ${waited}. It did not run, ${after}.`
				: cause === "terminal"
					? `${call} no longer needs an answer: its run ended, and the call did not run.`
					: cause === "revoked"
						? `${call} no longer needs an answer: the ask was withdrawn, and the call did not run.`
						: cause === "answered"
							? `${call} was answered in another PanCode session.`
							: cause === "answered-main"
								? `${call} was decided by the main agent.`
								: cause === "answered-judge"
									? `${call} was decided by the safety judge.`
									: cause === "answered-other"
										? `${call} was already answered.`
										: `Your answer to ${call} came too late. It did not run, ${after}.`;
		deps.appendNotice("warn", `${what} /views dispatch:${entry.runId}`);
	};

	const removeQueuedWorkers = (matches: (entry: WorkerEscalationEntry) => boolean): WorkerEscalationEntry[] => {
		const removed: WorkerEscalationEntry[] = [];
		for (let index = workerQueue.length - 1; index >= 0; index -= 1) {
			const entry = workerQueue[index];
			if (entry === undefined || !matches(entry)) continue;
			removed.unshift(entry);
			workerQueue.splice(index, 1);
		}
		return removed;
	};

	const withdrawWorkers = (
		matches: (entry: WorkerEscalationEntry) => boolean,
		cause: WorkerWithdrawCause,
		fallback?: "deny" | "fail",
	): void => {
		const active = state.pendingWorker !== null && matches(state.pendingWorker) ? state.pendingWorker : null;
		const held = [...foreignWorkers.values()].filter(matches);
		for (const entry of held) foreignWorkers.delete(entry.requestId);
		const expired = [...(active === null ? [] : [active]), ...removeQueuedWorkers(matches), ...held];
		if (expired.length === 0) return;
		if (active !== null) {
			state.pendingWorker = null;
			state.confirmed = false;
			state.withdrawingWorker = true;
			deps.closeOverlay();
		}
		for (const entry of expired) announceExpiry(entry, fallback ?? entry.fallback, cause);
		deps.requestRender();
	};

	const onWorkerRequested = (payload: PermissionRequestedPayload, foreign = false): void => {
		const entry = workerEscalationEntry(payload, deps.getAutonomy(), foreign);
		if (!entry) return;
		if (!markPermissionRequestSurfaced(announcedWorkerRequestIds, entry.requestId)) return;
		armWorkerCountdown(entry);
		const refusal = refusalOf(entry);
		if (refusal !== null) {
			holdForeignWorker(entry, refusal);
			return;
		}
		workerQueue.push(entry);
		deps.onOperatorParked?.();
		maybeOpen();
	};
	const unsubscribeWorker = deps.bus.subscribe("approval.requested", (payload) => onWorkerRequested(payload));
	// An ask another PanCode process holds on this state directory (cross-process fleet state): the same card, and when
	// it settles there, whoever answered, it leaves this one.
	const unsubscribeForeignWorker = deps.bus.subscribe("approval.foreign_changed", (change) => {
		if (change.kind === "requested") {
			// The owner refused the answer given here and still holds the ask: it shows again, saying why.
			if (change.refusal !== undefined && typeof change.request.requestId === "string") {
				announcedWorkerRequestIds.delete(change.request.requestId);
				expiredWorkerRequestIds.delete(change.request.requestId);
			}
			onWorkerRequested(change.request, true);
			return;
		}
		const { requestId, status, decidedBy } = change.resolved;
		if (typeof requestId !== "string") return;
		const cause: WorkerWithdrawCause =
			status === "expired" || decidedBy === "timeout"
				? "timeout"
				: decidedBy === "revoked"
					? "revoked"
					: decidedBy === "main"
						? "answered-main"
						: decidedBy === "safety-judge"
							? "answered-judge"
							: "answered";
		withdrawWorkers(
			(entry) => entry.requestId === requestId,
			cause,
			change.resolved.fallback === "fail" ? "fail" : undefined,
		);
	});
	const unsubscribeSessionReattached = deps.bus.subscribe("session.reattached", reconsiderWorkerOwnership);
	const unsubscribeSessionCreated = deps.bus.subscribe("session.created", reconsiderWorkerOwnership);
	const unsubscribeWorkerResolution = deps.bus.subscribe("approval.resolved", (payload) => {
		if (typeof payload.requestId !== "string") return;
		const { requestId, status, decidedBy } = payload;
		// A brokered request the owner revoked (turn cancel, session end) leaves
		// the card the same way an expired one does.
		if (decidedBy === "timeout" || decidedBy === "revoked" || status === "expired") {
			const fallback = payload.fallback === "fail" ? "fail" : "deny";
			withdrawWorkers((entry) => entry.requestId === requestId, decidedBy === "revoked" ? "revoked" : "timeout", fallback);
			return;
		}
		// A held ask its owner answered leaves silently; this session never showed it.
		if (foreignWorkers.delete(requestId)) dropCountdown(requestId);
		// Answers applied locally on this terminal already closed their own card.
		if (
			decidedBy === "operator" ||
			decidedBy === "operator:forwarded-by-main" ||
			(typeof decidedBy === "string" && decidedBy.startsWith("attach:"))
		) {
			return;
		}
		const cause: WorkerWithdrawCause =
			decidedBy === "main"
				? "answered-main"
				: decidedBy === "safety-judge"
					? "answered-judge"
					: decidedBy === "operator:another-process"
						? "answered"
						: "answered-other";
		withdrawWorkers((entry) => entry.requestId === requestId, cause);
	});
	const withdrawTerminalRun = (payload: { runId?: unknown }): void => {
		if (typeof payload.runId !== "string") return;
		withdrawWorkers((entry) => entry.runId === payload.runId, "terminal");
	};
	const unsubscribeWorkerCompleted = deps.bus.subscribe("run.completed", withdrawTerminalRun);
	const unsubscribeWorkerFailed = deps.bus.subscribe("run.failed", withdrawTerminalRun);

	const notePresence = (): boolean => {
		let changed = false;
		if (state.pendingWorker !== null && deps.dispatch.holdWorkerPermission?.(state.pendingWorker.requestId) === true) {
			const ceiling = deps.dispatch.workerPermissionWindow?.(state.pendingWorker.requestId)?.ceilingMs;
			if (ceiling !== undefined) heldWorkerCeilings.set(state.pendingWorker.requestId, ceiling);
			changed = true;
		}
		for (const queued of workerQueue) {
			if (deps.dispatch.restartWorkerPermission?.(queued.requestId) === true) changed = true;
		}
		return changed;
	};

	return {
		maybeOpen,
		refusalOf,
		dropCountdown,
		announceExpiry,
		requeue: (entry) => {
			workerQueue.unshift(entry);
		},
		hasQueued: () => workerQueue.length > 0,
		queuedViews: () => workerQueue.map(viewOf),
		notePresence,
		dispose: () => {
			for (const countdown of workerCountdowns.values()) countdown.cancel();
			workerCountdowns.clear();
			dispatchWindows.clear();
			heldWorkerCeilings.clear();
			workerWindows.clear();
			foreignWorkers.clear();
			unsubscribeWorker();
			unsubscribeForeignWorker();
			unsubscribeWorkerResolution();
			unsubscribeWorkerCompleted();
			unsubscribeWorkerFailed();
			unsubscribeSessionReattached();
			unsubscribeSessionCreated();
		},
	};
}
