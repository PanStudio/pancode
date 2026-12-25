// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { TelemetryHub } from "../../core/telemetry/hub.js";
import type { DispatchContract } from "../../domains/dispatch/contract.js";
import type { ActionClass, ClassifierCall } from "../../domains/safety/action-classifier.js";
import type { SafetyDecision } from "../../domains/safety/contract.js";
import type { ApprovalRequestView } from "../../session-control/approval-request-view.js";
import type { ToolApprovalStateEvent } from "../../session-control/chat-loop.js";
import type { NoticeSource } from "../../session-control/notice-source.js";
import type { PermissionRequiredMeta, ToolRegistry } from "../../tools/registry/contract.js";
import type { NoticeLevel } from "../command-output.js";
import type { MotionClock } from "../motion.js";
import type { MutationInspector } from "../mutation-preview.js";
import type { OverlayState } from "../overlay-key-routing.js";
import type {
	PermissionAdvisoryReader,
	PermissionCountdownReader,
	PermissionWindowReader,
	WorkerWindowReader,
} from "../permission-overlay.js";
import type { UnattendedTimers } from "../unattended-countdown.js";

type PermissionToolRegistry = Pick<
	ToolRegistry,
	| "cancelParkedCall"
	| "cancelParkedCalls"
	| "hasParkedCalls"
	| "isParked"
	| "onPermissionRequired"
	| "onAdmissionReview"
	| "parkedCount"
	| "renotifyHead"
	| "resumeParkedCalls"
>;

/** What an unattended denial says about the call it refuses. */
export interface UnattendedPark {
	tool: string;
	actionClass: string;
	seconds: number;
	sessionId?: string;
	turnId?: string;
}

export interface WorkerEscalationEntry {
	runId: string;
	sessionId?: string;
	foreign?: true;
	requestId: string;
	agentId: string;
	tool: string;
	actionClass: ActionClass;
	axis: ApprovalRequestView["axis"];
	reason: string;
	target?: string;
	consequence?: string[];
	fallback: "deny" | "fail";
	/** The worker's own window for this ask, when it named one. */
	timeoutMs?: number;
	/** Present on a worker ask routed through the main agent (Phase D). */
	grant?: ApprovalRequestView["workerGrant"];
}

interface PendingMainPermission {
	call: ClassifierCall;
	decision: SafetyDecision;
	meta?: PermissionRequiredMeta;
	view: ApprovalRequestView;
}

export interface OverlayPermissionLifecycleDeps {
	toolRegistry?: PermissionToolRegistry;
	bus: Pick<TelemetryHub, "emit" | "subscribe">;
	dispatch: Pick<
		DispatchContract,
		| "resolveWorkerPermission"
		| "workerPermissionRefusal"
		| "workerPermissionWindow"
		| "holdWorkerPermission"
		| "restartWorkerPermission"
		| "workerRunEndsWithTurn"
		| "workerRunShellConfined"
	>;
	getAutonomy(): string;
	/** The operator's request a main-agent card names on its `task` row, read from the session ledger. */
	getApprovalTask?(turnId: string | undefined): ApprovalRequestView["task"];
	getOverlayState(): OverlayState;
	/**
	 * Open the dialog for one parked call. `inspect` carries the complete
	 * mutation text and is the only channel that does; it is process-local by
	 * construction, so it is passed here rather than folded into the view.
	 */
	openPermissionOverlay(
		view: ApprovalRequestView,
		inspect?: MutationInspector,
		invocation?: () => unknown,
		advisory?: PermissionAdvisoryReader,
		countdown?: PermissionCountdownReader,
		workerWindow?: WorkerWindowReader,
		window?: PermissionWindowReader,
	): boolean;
	closeOverlay(): void;
	appendNotice(level: NoticeLevel, text: string, source?: NoticeSource): void;
	applyApprovalState(event: ToolApprovalStateEvent): void;
	requestRender(): void;
	/** End the in-flight run, carrying the text the operator will see. */
	stopActiveTurn(reason: string): void;
	/**
	 * A permission request parked waiting for the operator. Fired once per
	 * request, on the same dedup the operator-facing surfaces use, so a
	 * re-presented dialog does not notify twice.
	 */
	onOperatorParked?(): void;
	/**
	 * How long a main-agent card waits for the operator before PanCode denies the
	 * call and the turn continues (`safety.unattendedAfterMs`, #421). Read
	 * once per request when it parks; settings-change cards and yolo cards
	 * enforce the unattended floor and away latch even when this returns 0.
	 * Worker escalations keep their own `fleet.permissions.escalation.timeoutMs`.
	 */
	getUnattendedWindowMs?(): number;
	/** Monotonic timers for the countdowns; tests inject a manual clock. */
	unattendedTimers?: UnattendedTimers;
	/** Drains the card's timer bar on every frame. */
	motion?: MotionClock;
	/** Host control check before local TUI keyboard approval/denial/stop commits. */
	canLocalDecide?(): { readonly ok: true } | { readonly ok: false; readonly reason: string };
}

/** Who answered a card from somewhere other than this terminal's keys: the journal's id and the row's words for it. */
interface ApprovalAnswerer {
	/** `approval.resolved.decidedBy`, such as `attach:c2`. */
	decidedBy: string;
	/** How the call's row names them, as their host notice does: `attach c2 (apr)`. */
	name: string;
}

export interface OverlayPermissionLifecycle {
	confirm(): void;
	/** Whether the card on screen offers its sandbox escape's session option (M-7). */
	canConfirmForSession(): boolean;
	/** Approve the parked escape and grant the scope its session option shows for the rest of the session. */
	confirmForSession(): void;
	cancel(): void;
	/**
	 * Deny the parked call and end the turn that keeps asking. Escape answers one
	 * call and leaves the run going, which is the loop the operator could not get
	 * out of: six denials produced six re-requests with the command mutated each
	 * time, and quitting the app was the only exit.
	 */
	stopTurn(): void;
	/**
	 * The operator pressed a key while a card was on screen. The card's own
	 * countdown stops for good, and calls queued behind it start their window
	 * again, so a present operator never loses a queued ask to the timeout.
	 */
	notePresence(): void;
	/** Every decision waiting on the operator, the card on screen first, for the rail's chips. */
	waitingViews(): ApprovalRequestView[];
	/** Whether `waitingViews` has any. */
	isWaiting(): boolean;
	/** The card on screen now, main or worker, or null. */
	cardOnScreen(): ApprovalRequestView | null;
	/**
	 * Answer the card on screen when it is `requestId`, as Enter or Escape would, recording `by.decidedBy` on the
	 * journal and naming `by.name` on the call's row. False, and nothing changes, when that request is not the card on
	 * screen.
	 */
	answerOnScreen(requestId: string, decision: "approve" | "deny", by: ApprovalAnswerer): boolean;
	/** Called with the card's view each time a card takes the screen. */
	onCardShown(listener: (view: ApprovalRequestView) => void): () => void;
	onPermissionOverlayClosed(): void;
	/**
	 * Re-present whatever is still parked once no overlay holds the screen. A
	 * request that arrived while `/context` or a picker was open could only be
	 * announced, and nothing re-attempted the dialog when that overlay closed:
	 * the transcript said awaiting approval, the footer said confirm, and the
	 * operator had no key to press (issue #186).
	 */
	retryPending(): void;
	dispose(): void;
}

export interface PermissionLifecycleState {
	pendingPermission: PendingMainPermission | null;
	pendingWorker: WorkerEscalationEntry | null;
	pendingWorkerView: ApprovalRequestView | null;
	/** Who answered the card on screen when it was not the operator at this terminal. */
	answeredBy: ApprovalAnswerer | null;
	confirmed: boolean;
	/** The operator chose the session option of the escape on screen (M-7), so the grant carries its scope. */
	confirmedForSession: boolean;
	denied: boolean;
	stopping: boolean;
	withdrawingWorker: boolean;
	/** Set when the card on screen closed because its countdown ran out, not because anyone answered. */
	timedOut: UnattendedPark | null;
}

export interface PermissionLifecycleScope {
	deps: OverlayPermissionLifecycleDeps;
	state: PermissionLifecycleState;
	cardShown: (view: ApprovalRequestView) => void;
	onScreenRequestId: () => string | undefined;
}

/**
 * Mark a permission request as surfaced to the operator and report whether this
 * was the first time. Both surfaces (the dialog and the fallback notice) mark,
 * so a re-notified head that already had a dialog does not also produce a
 * notice.
 */
export function markPermissionRequestSurfaced(seenRequestIds: Set<string>, requestId: string, maxSize = 2048): boolean {
	if (seenRequestIds.has(requestId)) return false;
	seenRequestIds.add(requestId);
	if (seenRequestIds.size > maxSize) {
		const oldest = seenRequestIds.values().next().value;
		if (oldest !== undefined) seenRequestIds.delete(oldest);
	}
	return true;
}
