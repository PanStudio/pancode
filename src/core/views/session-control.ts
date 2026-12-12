// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared browser-safe session control views, wire-agnostic frame types, client
 * reconnect fold, and headless takeover exit contract.
 *
 * Pure and Node-free: imported directly by the host control machine, attach,
 * ACP, CLI, TUI, and GUI client/server surfaces so every screen folds control,
 * messages, and pending decisions identically.
 */

import { EXIT_CODES } from "../exit-codes.js";

/** Distinct CLI exit code when a watched headless run is explicitly rescued into interactive control. */
export const HEADLESS_TAKEOVER_EXIT_CODE = EXIT_CODES.takenOver;

/** One-line stderr notice printed when a waiting headless `pancode run` caller exits on rescue. */
export function formatHeadlessTakeoverNotice(sessionId: string): string {
	return `pancode run: session ${sessionId} taken over; continuing interactively (exit ${HEADLESS_TAKEOVER_EXIT_CODE})`;
}

export type SessionControlMode = "interactive" | "headless" | "ended";
export type SessionControlWorkState = "idle" | "running" | "waiting-decision";
export type SessionControlGrantState = "held" | "reserved" | "ended";
export type SessionPrincipalKind = "human" | "panos-agent" | "headless-job";
export type SessionLinkSurface = "tui" | "attach" | "acp" | "gui" | "headless" | "voice";

export type SessionControlDenialCode =
	| "session-ended"
	| "session-mismatch"
	| "stale-link"
	| "not-admitted"
	| "not-holder"
	| "stale-grant"
	| "not-eligible"
	| "invalid-target"
	| "not-owner"
	| "holder-still-active"
	| "not-headless"
	| "headless-requires-rescue"
	| "host-not-independent"
	| "not-authorized"
	| "operator-only"
	| "decision-pending"
	| "invalid-work-state"
	| "stale-request"
	| "duplicate-request"
	| "invalid-input"
	| "caller-already-released";

/** One admitted live link as seen in a control view. Never carries a secret grant token. */
export interface SessionControlLinkSummary {
	readonly linkId: string;
	readonly principalId: string;
	readonly principalKind: SessionPrincipalKind;
	readonly surface: SessionLinkSurface;
	readonly label?: string;
	readonly isOwner: boolean;
	readonly inputEligible: boolean;
	readonly canApprove: boolean;
	readonly canAnswerOperatorOnly: boolean;
	readonly canRescueHeadless: boolean;
	readonly canStop: boolean;
	readonly holdsInput: boolean;
}

/** Actions the host currently permits for the viewing link. */
export interface SessionControlPermissions {
	readonly input: boolean;
	readonly steer: boolean;
	readonly interrupt: boolean;
	readonly answerQuestion: boolean;
	readonly approve: boolean;
	readonly handover: boolean;
	readonly reclaim: boolean;
	readonly rescueHeadless: boolean;
	readonly stop: boolean;
}

/** Host-authoritative control view scoped to one live session and viewing link. */
export interface SessionControlView {
	readonly sessionId: string;
	readonly mode: SessionControlMode;
	readonly work: SessionControlWorkState;
	readonly grantState: SessionControlGrantState;
	readonly holder: SessionControlLinkSummary | null;
	readonly lostHolderPrincipalId: string | null;
	readonly you: SessionControlLinkSummary | null;
	readonly links: ReadonlyArray<SessionControlLinkSummary>;
	readonly transferTargets: ReadonlyArray<string>;
	readonly permitted: SessionControlPermissions;
}

/** One committed conversation input entry, matched strictly by stable `key`, never by `text`. */
export interface SessionControlMessageRecord {
	readonly key: string;
	readonly kind: "message" | "steer";
	readonly text: string;
	readonly linkId: string;
}

export interface SessionControlPendingQuestion {
	readonly requestId: string;
	readonly operatorOnly: boolean;
}

export interface SessionControlPendingApproval {
	readonly requestId: string;
	readonly operatorOnly: boolean;
}

export interface SessionControlSnapshot {
	readonly type: "snapshot";
	readonly seq: number;
	readonly sessionId: string;
	readonly linkId: string;
	readonly control: SessionControlView;
	readonly messages: ReadonlyArray<SessionControlMessageRecord>;
	readonly pendingQuestions: ReadonlyArray<SessionControlPendingQuestion>;
	readonly pendingApprovals: ReadonlyArray<SessionControlPendingApproval>;
}

export type SessionControlEventBody =
	| { readonly type: "control.changed"; readonly control: SessionControlView }
	| { readonly type: "work.changed"; readonly work: SessionControlWorkState }
	| { readonly type: "message.added"; readonly message: SessionControlMessageRecord }
	| { readonly type: "question.opened"; readonly question: SessionControlPendingQuestion }
	| {
			readonly type: "question.closed";
			readonly requestId: string;
			readonly status: "answered" | "cancelled" | "expired";
			readonly answeredBy?: string;
	  }
	| { readonly type: "approval.opened"; readonly approval: SessionControlPendingApproval }
	| {
			readonly type: "approval.closed";
			readonly requestId: string;
			readonly status: "granted" | "denied" | "expired";
			readonly decidedBy?: string;
	  }
	| { readonly type: "session.ended"; readonly reason: string; readonly control: SessionControlView };

export type SessionControlFrame =
	| SessionControlSnapshot
	| ({
			readonly seq: number;
			readonly sessionId: string;
			readonly linkId: string;
	  } & SessionControlEventBody);

/** Client-side projection bound to one live session and one fresh link subscription. */
export interface SessionControlClientView {
	readonly sessionId: string;
	readonly linkId: string;
	readonly lastSeq: number;
	readonly control: SessionControlView | null;
	readonly work: SessionControlWorkState;
	readonly messages: ReadonlyArray<SessionControlMessageRecord>;
	readonly pendingQuestions: ReadonlyMap<string, SessionControlPendingQuestion>;
	readonly pendingApprovals: ReadonlyMap<string, SessionControlPendingApproval>;
	readonly ended: boolean;
}

export function createSessionControlClientView(sessionId: string, linkId: string): SessionControlClientView {
	return {
		sessionId,
		linkId,
		lastSeq: 0,
		control: null,
		work: "idle",
		messages: [],
		pendingQuestions: new Map(),
		pendingApprovals: new Map(),
		ended: false,
	};
}

/**
 * Pure reconnect-safe fold for one client link.
 *
 * Ignores frames from any other session or stale link, replaces the entire view
 * on a fresh snapshot, ignores replayed/older sequence numbers, deduplicates
 * messages strictly by `key` (preserving equal text with distinct keys), and
 * tracks pending questions and approvals strictly by `requestId`.
 */
export function applySessionControlFrame(
	view: SessionControlClientView,
	frame: SessionControlFrame,
): SessionControlClientView {
	if (frame.sessionId !== view.sessionId || frame.linkId !== view.linkId) return view;
	if (frame.type === "snapshot") {
		const seenKeys = new Set<string>();
		const messages: SessionControlMessageRecord[] = [];
		for (const msg of frame.messages) {
			if (seenKeys.has(msg.key)) continue;
			seenKeys.add(msg.key);
			messages.push(msg);
		}
		const pendingQuestions = new Map<string, SessionControlPendingQuestion>();
		for (const question of frame.pendingQuestions) pendingQuestions.set(question.requestId, question);
		const pendingApprovals = new Map<string, SessionControlPendingApproval>();
		for (const approval of frame.pendingApprovals) pendingApprovals.set(approval.requestId, approval);
		return {
			sessionId: view.sessionId,
			linkId: view.linkId,
			lastSeq: frame.seq,
			control: frame.control,
			work: frame.control.work,
			messages,
			pendingQuestions,
			pendingApprovals,
			ended: frame.control.mode === "ended",
		};
	}
	if (frame.seq <= view.lastSeq) return view;
	switch (frame.type) {
		case "control.changed":
			return {
				...view,
				lastSeq: frame.seq,
				control: frame.control,
				work: frame.control.work,
				ended: frame.control.mode === "ended",
			};
		case "work.changed":
			return {
				...view,
				lastSeq: frame.seq,
				work: frame.work,
				control: view.control === null ? null : { ...view.control, work: frame.work },
			};
		case "message.added": {
			if (view.messages.some((existing) => existing.key === frame.message.key)) {
				return { ...view, lastSeq: frame.seq };
			}
			return {
				...view,
				lastSeq: frame.seq,
				messages: [...view.messages, frame.message],
			};
		}
		case "question.opened": {
			const pendingQuestions = new Map(view.pendingQuestions);
			pendingQuestions.set(frame.question.requestId, frame.question);
			return { ...view, lastSeq: frame.seq, pendingQuestions, work: "waiting-decision" };
		}
		case "question.closed": {
			const pendingQuestions = new Map(view.pendingQuestions);
			pendingQuestions.delete(frame.requestId);
			return { ...view, lastSeq: frame.seq, pendingQuestions };
		}
		case "approval.opened": {
			const pendingApprovals = new Map(view.pendingApprovals);
			pendingApprovals.set(frame.approval.requestId, frame.approval);
			return { ...view, lastSeq: frame.seq, pendingApprovals, work: "waiting-decision" };
		}
		case "approval.closed": {
			const pendingApprovals = new Map(view.pendingApprovals);
			pendingApprovals.delete(frame.requestId);
			return { ...view, lastSeq: frame.seq, pendingApprovals };
		}
		case "session.ended":
			return {
				...view,
				lastSeq: frame.seq,
				control: frame.control,
				work: "idle",
				pendingQuestions: new Map(),
				pendingApprovals: new Map(),
				ended: true,
			};
	}
}
