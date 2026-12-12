// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared browser-safe session control views, denial codes, and headless
 * takeover exit contract.
 *
 * Pure and Node-free: imported directly by the host control machine, attach,
 * ACP, CLI, TUI, and GUI client/server surfaces so every screen observes the
 * same host-authoritative control view without a second state store.
 */

/** Distinct CLI exit code when a watched headless run is explicitly rescued into interactive control. */
export const HEADLESS_TAKEOVER_EXIT_CODE = 6;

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
	| "invalid-input"
	| "caller-already-released";

/** One admitted live link as seen in a control view. Never carries a grant token. */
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
	/** Monotonic host control sequence (0 at creation); a viewer ignores older or equal-seq frames on the same link. */
	readonly seq: number;
	readonly sessionId: string;
	readonly mode: SessionControlMode;
	readonly work: SessionControlWorkState;
	readonly grantState: SessionControlGrantState;
	readonly holder: SessionControlLinkSummary | null;
	readonly lostHolderPrincipalId: string | null;
	readonly you: SessionControlLinkSummary | null;
	/** Host-issued holder grant revision, present ONLY in the current holder's own scoped view; never exposed to others. */
	readonly yourGrantId?: string;
	readonly links: ReadonlyArray<SessionControlLinkSummary>;
	readonly transferTargets: ReadonlyArray<string>;
	readonly permitted: SessionControlPermissions;
}

/**
 * Accept a strictly newer control view for the current `(sessionId, linkId)` subscription,
 * rejecting foreign sessions, stale links, or older/equal sequence numbers while
 * accepting the initial `seq === 0` view when `current` is null.
 */
export function foldSessionControlView(
	current: SessionControlView | null,
	incoming: SessionControlView,
	expectedSessionId: string,
	expectedLinkId?: string | null,
): SessionControlView | null {
	if (incoming.sessionId !== expectedSessionId) return current;
	if (expectedLinkId != null && incoming.you !== null && incoming.you.linkId !== expectedLinkId) {
		return current;
	}
	if (current !== null) {
		if (current.mode === "ended" && incoming.mode !== "ended") return current;
		if (incoming.seq <= current.seq) return current;
	}
	return incoming;
}
