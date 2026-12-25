// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { SESSION_CODE_CONSENT_RULE_ID, SHELL_EGRESS_RULE_ID } from "../core/views/approval-words.js";
import type { ClassifierCall } from "../domains/safety/action-classifier.js";
import { operatorCallArgs, sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { approvalRequestTask, mainApprovalRequestView } from "../session-control/approval-request-facts.js";
import type { ApprovalRequestView } from "../session-control/approval-request-view.js";
import { resolvePermission } from "../session-control/index.js";
import { rememberAllowedPermission } from "../session-control/permission-history.js";
import { createMutationInspector, type MutationInspector } from "./mutation-preview.js";
import { createMainCountdowns } from "./overlay-permission-lifecycle/main-countdowns.js";
import {
	markPermissionRequestSurfaced,
	type OverlayPermissionLifecycle,
	type OverlayPermissionLifecycleDeps,
	type PermissionLifecycleScope,
	type PermissionLifecycleState,
} from "./overlay-permission-lifecycle/scope.js";
import { createWorkerEscalations } from "./overlay-permission-lifecycle/worker-escalations.js";
import type { PermissionAdvisoryReader } from "./permission-overlay.js";

export type { OverlayPermissionLifecycle } from "./overlay-permission-lifecycle/scope.js";

/**
 * The inspector for a main-agent ask, or undefined when there is nothing local
 * to read. A worker escalation never gets one: its arguments stay in the
 * worker, and the card says so rather than implying an inspection it cannot do.
 */
function mainMutationInspector(call: ClassifierCall, view: ApprovalRequestView): MutationInspector | undefined {
	if (view.mutation === undefined) return undefined;
	return createMutationInspector(call.tool, call.args, view.mutation);
}

/**
 * The advisory of a card the safety judge handed over: the judge's own reason,
 * present from the first frame. It passes the same sanitizer as a call target
 * before it is drawn. A reason may end with the answering build in parentheses
 * and the Requested-by row already names that build. Only that exact suffix is
 * dropped, so a reason in any other shape keeps every word it has.
 */
function gateAdvisory(reason: string, build: string | undefined): PermissionAdvisoryReader {
	const line = sanitizeCallTargetText(reason);
	const buildText = build === undefined ? "" : sanitizeCallTargetText(build);
	const suffix = buildText === "" ? "" : ` (${buildText})`;
	const shown = suffix !== "" && line.endsWith(suffix) ? line.slice(0, -suffix.length) : line;
	return () => shown;
}

export function createOverlayPermissionLifecycle(deps: OverlayPermissionLifecycleDeps): OverlayPermissionLifecycle {
	const state: PermissionLifecycleState = {
		pendingPermission: null,
		pendingWorker: null,
		pendingWorkerView: null,
		answeredBy: null,
		confirmed: false,
		confirmedForSession: false,
		denied: false,
		stopping: false,
		withdrawingWorker: false,
		timedOut: null,
	};
	const cardListeners = new Set<(view: ApprovalRequestView) => void>();
	const cardShown = (view: ApprovalRequestView): void => {
		for (const listener of cardListeners) {
			try {
				listener(view);
			} catch {
				// An observer of the card never changes what happens to it.
			}
		}
	};
	const announcedRequestIds = new Set<string>();
	/** The card each main ask was given as it parked, read back while the registry still holds the ask. */
	const mainViews = new Map<string, ApprovalRequestView>();
	const onScreenRequestId = (): string | undefined => state.pendingPermission?.meta?.requestId;
	const scope: PermissionLifecycleScope = { deps, state, cardShown, onScreenRequestId };
	const mainCountdowns = createMainCountdowns(scope);

	// The judge holds a started call before admission: the transcript and the rail say so until it is admitted (B01).
	const unsubscribeAdmissionReview =
		deps.toolRegistry?.onAdmissionReview?.((event) =>
			deps.applyApprovalState({
				type: "tool_approval_state",
				toolCallId: event.toolCallId,
				state: event.state === "judging" ? "judging" : "resumed",
			}),
		) ?? (() => {});

	const unsubscribePermission =
		deps.toolRegistry?.onPermissionRequired((call, decision, meta) => {
			const autonomy = deps.getAutonomy();
			const view = mainApprovalRequestView(
				call,
				decision,
				meta,
				autonomy,
				deps.toolRegistry?.parkedCount(),
				approvalRequestTask(meta, (turnId) => deps.getApprovalTask?.(turnId)),
			);
			// The registry has no settle event, so asks settled elsewhere (an abort, a cancelled turn) leave at the next park.
			for (const id of mainViews.keys()) if (deps.toolRegistry?.isParked(id) !== true) mainViews.delete(id);
			mainViews.set(view.requestId, view);
			// The window runs from the park whether or not a card can show yet: an
			// operator who left a picker open is as absent as one who left the card.
			mainCountdowns.arm(meta, call.tool, decision.classification.actionClass);
			const advisory = meta.gateReason !== undefined ? gateAdvisory(meta.gateReason, meta.gateBuild) : undefined;
			const opened = deps.openPermissionOverlay(
				view,
				mainMutationInspector(call, view),
				() => operatorCallArgs(call.args),
				advisory,
				mainCountdowns.reader(meta.requestId),
				undefined,
				mainCountdowns.window(meta.requestId),
			);
			if (meta.toolCallId !== undefined) {
				deps.applyApprovalState({
					type: "tool_approval_state",
					toolCallId: meta.toolCallId,
					state: "awaiting-approval",
					view,
					...(opened ? { docked: true } : {}),
				});
			}
			if (markPermissionRequestSurfaced(announcedRequestIds, meta.requestId)) deps.onOperatorParked?.();
			if (!opened) return;
			state.pendingPermission = { call, decision, meta, view };
			state.pendingWorker = null;
			state.confirmed = false;
			state.denied = false;
			state.answeredBy = null;
			cardShown(view);
		}) ?? (() => {});

	const workers = createWorkerEscalations(scope);
	const cardOnScreen = (): ApprovalRequestView | null =>
		state.pendingPermission?.view ?? (state.pendingWorker !== null ? state.pendingWorkerView : null);

	const retryPending = (): void => {
		workers.maybeOpen();
		if (deps.getOverlayState() !== "permission-confirm" && deps.toolRegistry?.hasParkedCalls()) {
			deps.toolRegistry.renotifyHead();
		}
	};

	const onPermissionOverlayClosed = (): void => {
		if (state.withdrawingWorker) {
			state.withdrawingWorker = false;
			state.confirmed = false;
			retryPending();
			return;
		}
		const permission = state.pendingPermission;
		const worker = state.pendingWorker;
		const workerView = state.pendingWorkerView;
		state.pendingPermission = null;
		state.pendingWorker = null;
		state.pendingWorkerView = null;
		const wasConfirmed = state.confirmed;
		const forSession = state.confirmedForSession;
		const wasDenied = state.denied;
		const wasTimedOut = state.timedOut;
		const answerer = state.answeredBy;
		const decidedBy = answerer?.decidedBy ?? "operator";
		state.answeredBy = null;
		state.confirmed = false;
		state.confirmedForSession = false;
		state.denied = false;
		state.timedOut = null;
		// Closing a modal is not an operator decision. Re-present the parked
		// request when another lifecycle closes its screen without an answer.
		if (!wasConfirmed && !wasDenied && !state.stopping && wasTimedOut === null) {
			// The card left the dock unanswered, so the row carries its facts again until it returns.
			if (permission?.meta?.toolCallId !== undefined) {
				deps.applyApprovalState({
					type: "tool_approval_state",
					toolCallId: permission.meta.toolCallId,
					state: "awaiting-approval",
					view: permission.view,
				});
			}
			if (worker) workers.requeue(worker);
			retryPending();
			return;
		}
		mainCountdowns.drop(permission?.meta?.requestId);
		if (permission !== null) mainViews.delete(permission.view.requestId);
		if (wasTimedOut !== null && permission?.meta !== undefined) {
			mainCountdowns.denyUnattended(permission.meta.requestId, wasTimedOut);
		} else if (worker !== null && workers.refusalOf(worker) !== null) {
			// The session changed under the open card: the answer is not this session's to give.
			workers.requeue(worker);
		} else if (worker) {
			workers.dropCountdown(worker.requestId);
			try {
				const approve = deps.dispatch.resolveWorkerPermission;
				approve?.call(deps.dispatch, worker.runId, worker.requestId, wasConfirmed ? "approve" : "deny");
				if (approve && wasConfirmed && workerView && worker.sessionId && !worker.foreign) {
					rememberAllowedPermission(
						{ sessionId: worker.sessionId, view: workerView, by: answerer?.name ?? "you", lifetime: "once" },
						Date.now(),
					);
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (
					/run or assignment '.+' is not active|run '.+' is (?:aborting|terminating)|no longer accepts input/u.test(message)
				) {
					workers.announceExpiry(worker, worker.fallback, "late-answer");
				} else {
					deps.appendNotice("warn", `Could not deliver permission decision to run ${worker.runId}: ${message}`);
				}
			}
		} else if (wasConfirmed && permission) {
			const { view, meta, decision } = permission;
			const sessionScope = forSession && meta?.escapeScope !== undefined;
			const rule = decision.kind === "ask" ? decision.confirmationRuleId : undefined;
			const sessionGrant = sessionScope || rule === SESSION_CODE_CONSENT_RULE_ID || rule === SHELL_EGRESS_RULE_ID;
			void resolvePermission(
				{ bus: deps.bus, ...(deps.toolRegistry ? { registry: deps.toolRegistry } : {}) },
				{
					action: "grant",
					payload: {
						status: "granted",
						...(permission.meta ? { requestId: permission.meta.requestId } : {}),
						...(permission.meta?.sessionId !== undefined ? { sessionId: permission.meta.sessionId } : {}),
						...(permission.meta?.turnId !== undefined ? { turnId: permission.meta.turnId } : {}),
						origin: "main",
						decidedBy,
						tool: permission.call.tool,
						actionClass: permission.decision.classification.actionClass,
						requestedBy: "tool",
						at: Date.now(),
					},
					grantRequestedBy: "tool:one_shot",
					...(sessionScope ? { sessionScope: true as const } : {}),
					...(meta?.sessionId
						? {
								history: {
									sessionId: meta.sessionId,
									view,
									by: answerer?.name ?? "you",
									...(view.artifact?.kind === "mcp-skill" ? {} : { lifetime: sessionGrant ? "session" : "once" }),
								},
							}
						: {}),
					beforeRelease: () => {
						if (permission.meta?.toolCallId !== undefined)
							deps.applyApprovalState({
								type: "tool_approval_state",
								toolCallId: permission.meta.toolCallId,
								state: "resumed",
								...(answerer !== null ? { grantedBy: answerer.name } : {}),
							});
					},
				},
			);
		} else {
			// One sentence each. The blocked-call composer always closes with the
			// standing "do not retry, pivot or report" instruction, so restating it
			// here printed the same guidance twice in one payload.
			const cancellationReason = state.stopping
				? "User stopped the turn at this call's approval card. It did not run, and the turn is over."
				: `${answerer?.name ?? "User"} denied this call at the permission prompt. It will not run; no approval is pending.`;
			void resolvePermission(
				{ bus: deps.bus, ...(deps.toolRegistry ? { registry: deps.toolRegistry } : {}) },
				{
					action: state.stopping ? "stop" : "deny",
					reason: cancellationReason,
					payload: {
						status: "denied",
						...(permission?.meta ? { requestId: permission.meta.requestId } : {}),
						...(permission?.meta?.sessionId !== undefined ? { sessionId: permission.meta.sessionId } : {}),
						...(permission?.meta?.turnId !== undefined ? { turnId: permission.meta.turnId } : {}),
						origin: "main",
						decidedBy,
						...(permission
							? { tool: permission.call.tool, actionClass: permission.decision.classification.actionClass }
							: {}),
						reason: "operator cancelled",
						requestedBy: "tool",
						at: Date.now(),
					},
				},
			);
		}
		if (state.stopping) {
			state.stopping = false;
			mainCountdowns.dropAll();
			// Another worker's ask is not part of the turn this ended. Dropping it from the
			// queue left that worker waiting out its window on a card nobody could see.
			workers.maybeOpen();
			return;
		}
		retryPending();
	};

	const requireLocalControl = (): boolean => {
		const check = deps.canLocalDecide?.();
		if (check !== undefined && !check.ok) {
			deps.appendNotice("warn", `Input control is held elsewhere: ${check.reason}`);
			deps.requestRender();
			return false;
		}
		return true;
	};

	return {
		confirm: () => {
			if (state.pendingPermission === null && state.pendingWorker === null) return;
			if (!requireLocalControl()) return;
			state.confirmed = true;
			deps.closeOverlay();
		},
		canConfirmForSession: () => state.pendingWorker === null && state.pendingPermission?.meta?.escapeScope !== undefined,
		confirmForSession: () => {
			if (state.pendingWorker !== null || state.pendingPermission?.meta?.escapeScope === undefined) return;
			if (!requireLocalControl()) return;
			state.confirmed = true;
			state.confirmedForSession = true;
			deps.closeOverlay();
		},
		cancel: () => {
			if (state.pendingPermission === null && state.pendingWorker === null) return;
			if (!requireLocalControl()) return;
			state.denied = true;
			deps.closeOverlay();
		},
		stopTurn: () => {
			if (state.pendingPermission === null && state.pendingWorker === null) return;
			if (!requireLocalControl()) return;
			const tool =
				state.pendingPermission?.call.tool ??
				(state.pendingWorker === null ? undefined : `${state.pendingWorker.agentId}'s ${state.pendingWorker.tool} call`);
			state.stopping = true;
			state.confirmed = false;
			// closeOverlay drives onPermissionOverlayClosed, which denies under the
			// stop reason. The run is cancelled after that, so the denial reaches the
			// parked calls before the abort settles them.
			deps.closeOverlay();
			deps.stopActiveTurn(
				tool === undefined
					? "[PanCode] turn stopped at the approval card; the tool call did not run."
					: `[PanCode] turn stopped at the approval card; ${tool} did not run.`,
			);
		},
		notePresence: () => {
			// Clear main-countdown away latch on any operator presence, even when no card is on screen.
			const mainChanged = mainCountdowns.notePresence();
			const workerChanged =
				state.pendingPermission !== null || state.pendingWorker !== null ? workers.notePresence() : false;
			if (mainChanged || workerChanged) deps.requestRender();
		},
		waitingViews: () => {
			const onScreen = cardOnScreen();
			const main = [...mainViews.values()].filter(
				(view) => view.requestId !== onScreen?.requestId && deps.toolRegistry?.isParked(view.requestId) === true,
			);
			return [...(onScreen === null ? [] : [onScreen]), ...main, ...workers.queuedViews()];
		},
		isWaiting: () =>
			cardOnScreen() !== null ||
			workers.hasQueued() ||
			[...mainViews.keys()].some((id) => deps.toolRegistry?.isParked(id) === true),
		cardOnScreen,
		answerOnScreen: (requestId, decision, by) => {
			const onScreen = state.pendingPermission?.meta?.requestId ?? state.pendingWorker?.requestId;
			if (onScreen === undefined || onScreen !== requestId || state.stopping) return false;
			state.answeredBy = by;
			if (decision === "approve") state.confirmed = true;
			else state.denied = true;
			deps.closeOverlay();
			return true;
		},
		onCardShown: (listener) => {
			cardListeners.add(listener);
			return () => cardListeners.delete(listener);
		},
		onPermissionOverlayClosed,
		retryPending,
		dispose: () => {
			mainCountdowns.dropAll();
			workers.dispose();
			cardListeners.clear();
			unsubscribePermission();
			unsubscribeAdmissionReview();
		},
	};
}
