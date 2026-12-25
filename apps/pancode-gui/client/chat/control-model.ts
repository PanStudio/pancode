// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ClientIdentity } from "../../contracts/auth.js";
import type { ControlLink, SessionControl } from "../../contracts/control.js";

export type ControlState =
	| { kind: "unknown" }
	| { kind: "reserved"; canReclaim: boolean }
	| {
			kind: "yours";
			linkId: string;
			grantId: string;
			canHandover: boolean;
			canAnswerQuestion: boolean;
			canAnswerOperatorOnly: boolean;
			canAnswerElicitation: boolean;
			canApprove: boolean;
			targets: ReadonlyArray<ControlLink>;
	  }
	| { kind: "viewing"; controller: ControlLink };

/** Who can take a task that nobody holds, true for the owner's own window and for every other one. */
export const RESERVED_DETAIL = "Its owner can reclaim control now, any other window 30 seconds after the owner left.";

/** Deliberate handover target bound to the session, opaque host grantId, and exact live target link. */
export interface HandoverSelection {
	readonly sessionId: string;
	readonly grantId: string;
	readonly linkId: string;
	readonly label: string;
}

/**
 * Monotonically merges an incoming host control view into the cached query data.
 * Rejects an older seq on the same link and prevents a late transfer response from an old link from overwriting a
 * newer bound link. A query takes an equal seq: when an owner leaves for good, only `canReclaim` changes.
 */
export function mergeSessionControl(
	current: SessionControl | undefined,
	incoming: SessionControl,
	mode: "query" | "transfer",
): SessionControl {
	if (!current || current.sessionId !== incoming.sessionId || current.state === "unknown") return incoming;
	// An ended control view cannot become live again on the same subscription/link.
	if (current.state === "ended" && incoming.state !== "ended" && current.linkId === incoming.linkId) return current;
	if (mode === "transfer") {
		if (current.linkId !== null && incoming.linkId !== null && current.linkId !== incoming.linkId) return current;
		if (incoming.state === "unknown") return current;
		if (incoming.seq <= current.seq) return current;
		return incoming;
	}
	if (incoming.state === "unknown") return incoming;
	if (current.linkId !== null && incoming.linkId === current.linkId && incoming.seq < current.seq) return current;
	return incoming;
}

export function controlState(control: SessionControl | undefined): ControlState {
	if (!control || control.state === "unknown" || control.state === "ended") return { kind: "unknown" };
	if (control.state === "reserved" || !control.holder) {
		return { kind: "reserved", canReclaim: control.canReclaim };
	}
	if (control.linkId !== null && control.holder.linkId === control.linkId && control.grantId !== null) {
		return {
			kind: "yours",
			linkId: control.linkId,
			grantId: control.grantId,
			canHandover: control.canHandover,
			canAnswerQuestion: control.canAnswerQuestion,
			canAnswerOperatorOnly: control.canAnswerOperatorOnly,
			canAnswerElicitation: control.canAnswerElicitation,
			canApprove: control.canApprove,
			targets: control.targets,
		};
	}
	return { kind: "viewing", controller: control.holder };
}

/**
 * Resolves a deliberately chosen handover target only while the same session, opaque grantId, and
 * named live host link remain eligible. Never substitutes another target link.
 */
export function resolveHandoverTarget(
	selection: HandoverSelection | null,
	sessionId: string,
	state: ControlState,
): ControlLink | null {
	if (!selection || state.kind !== "yours" || !state.canHandover) return null;
	if (selection.sessionId !== sessionId || selection.grantId !== state.grantId) return null;
	return state.targets.find((t) => t.linkId === selection.linkId && t.label === selection.label) ?? null;
}

/**
 * Pure access policy for a pending interview round: only the current holder with host-permitted
 * question-answer (and operator-only, when required) rights gets actionable controls; everyone else
 * sees a non-blocking read-only view, with explicit handover or reclaim when host-permitted.
 */
export function interviewAccess(
	state: ControlState,
	operatorOnly: boolean,
): {
	readonly canAnswer: boolean;
	readonly canHandover: boolean;
	readonly canReclaim: boolean;
	readonly reason: string | null;
} {
	const canHandover = state.kind === "yours" && state.canHandover && state.targets.length > 0;
	const canReclaim = state.kind === "reserved" && state.canReclaim;
	if (state.kind === "yours") {
		if (!state.canAnswerQuestion) {
			return {
				canAnswer: false,
				canHandover,
				canReclaim: false,
				reason: "This link holds input but does not have permission to answer questions.",
			};
		}
		if (operatorOnly && !state.canAnswerOperatorOnly) {
			return {
				canAnswer: false,
				canHandover,
				canReclaim: false,
				reason: "Operator-only question: this link cannot answer it. Hand over control to an operator link.",
			};
		}
		return { canAnswer: true, canHandover, canReclaim: false, reason: null };
	}
	if (state.kind === "reserved") {
		return {
			canAnswer: false,
			canHandover: false,
			canReclaim,
			reason: canReclaim
				? "Control is reserved after disconnect. Reclaim control to answer this question."
				: `Control is reserved after disconnect. ${RESERVED_DETAIL}`,
		};
	}
	if (state.kind === "viewing") {
		return {
			canAnswer: false,
			canHandover: false,
			canReclaim: false,
			reason: `${state.controller.label} controls this session. Watching this pending question read-only.`,
		};
	}
	return {
		canAnswer: false,
		canHandover: false,
		canReclaim: false,
		reason: "Waiting for confirmed host control before answering this question.",
	};
}

/**
 * Pure access policy for a pending MCP elicitation: requires host-adjudicated support (or a legacy
 * non-control runtime) AND a human holder with question-answer permission. Everyone else gets a
 * non-blocking read-only view with handover/reclaim when host-permitted.
 */
export function elicitationAccess(
	state: ControlState,
	hostSupported: boolean,
): {
	readonly canAnswer: boolean;
	readonly canHandover: boolean;
	readonly canReclaim: boolean;
	readonly reason: string | null;
} {
	const canHandover = state.kind === "yours" && state.canHandover && state.targets.length > 0;
	const canReclaim = state.kind === "reserved" && state.canReclaim;
	if (!hostSupported) {
		return {
			canAnswer: false,
			canHandover,
			canReclaim,
			reason:
				"Host-adjudicated MCP elicitation decisions are not supported by this runtime. This request is shown read-only.",
		};
	}
	if (state.kind === "yours") {
		if (!state.canAnswerElicitation) {
			return {
				canAnswer: false,
				canHandover,
				canReclaim: false,
				reason: "Only a human input holder with question-answer permission may decide an MCP elicitation.",
			};
		}
		return { canAnswer: true, canHandover, canReclaim: false, reason: null };
	}
	if (state.kind === "reserved") {
		return {
			canAnswer: false,
			canHandover: false,
			canReclaim,
			reason: canReclaim
				? "Control is reserved after disconnect. Reclaim control to answer this MCP request."
				: `Control is reserved after disconnect. ${RESERVED_DETAIL}`,
		};
	}
	if (state.kind === "viewing") {
		return {
			canAnswer: false,
			canHandover: false,
			canReclaim: false,
			reason: `${state.controller.label} controls this session. Watching this MCP request read-only.`,
		};
	}
	return {
		canAnswer: false,
		canHandover: false,
		canReclaim: false,
		reason: "Waiting for confirmed host control before answering this MCP request.",
	};
}

/** Pure access policy for a pending approval card, keeping separate approval and operator-only rights explicit. */
export function approvalAccess(
	state: ControlState,
	operatorOnly: boolean,
): { readonly canApprove: boolean; readonly reason: string | null } {
	if (state.kind === "yours") {
		if (!state.canApprove) {
			return {
				canApprove: false,
				reason: "Input control does not grant approval rights for this link.",
			};
		}
		if (operatorOnly && !state.canAnswerOperatorOnly) {
			return {
				canApprove: false,
				reason: "Operator-only approval: this link cannot decide it.",
			};
		}
		return { canApprove: true, reason: null };
	}
	if (state.kind === "reserved") {
		return {
			canApprove: false,
			reason: state.canReclaim
				? "Control is reserved after disconnect. Reclaim control to decide this approval."
				: `Control is reserved after disconnect. ${RESERVED_DETAIL}`,
		};
	}
	if (state.kind === "viewing") {
		return {
			canApprove: false,
			reason: `${state.controller.label} controls this session. Watching this approval read-only.`,
		};
	}
	return {
		canApprove: false,
		reason: "Waiting for confirmed host control before deciding this approval.",
	};
}

/** Banner copy when another window controls this session or control is reserved after holder loss. */
export function controlBanner(state: ControlState): { title: string; detail: string } | null {
	if (state.kind === "viewing") {
		return {
			title: `${state.controller.label} controls this session.`,
			detail: "Watching read-only. Only the holder can hand over input; approvals stay separate.",
		};
	}
	if (state.kind === "reserved") {
		return {
			title: "Control is reserved after disconnect.",
			detail: state.canReclaim
				? "Reclaim control from the message box to continue."
				: `Watching read-only. ${RESERVED_DETAIL}`,
		};
	}
	return null;
}

/**
 * The notice for the window that ceased holding control after an explicit handover, or null for every other window.
 * `you` is this window's id where the session lives: a host knows a proxied window by its own id.
 */
export function lostControlNotice(
	payload: { controller: ClientIdentity | null; previous: ClientIdentity | null },
	you: string | null,
) {
	const { controller, previous } = payload;
	if (!you || !controller || previous?.clientId !== you || controller.clientId === you) return null;
	return {
		title: `Control moved to ${controller.label}`,
		detail: "This window is now watching. Only the current holder can hand control back.",
	};
}
