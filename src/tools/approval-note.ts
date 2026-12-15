// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The sentence a granted call carries back to the model.
 *
 * A one-shot grant was invisible in the tool result: a damage-control
 * confirmation the operator approved produced the same result text as a call
 * that never asked, so the model reported "no prompt, no block" for a run the
 * audit recorded as `permission_requested` then `allowed`. The
 * transcript marker is the operator's record; this is the model's.
 *
 * Five sources release a parked call and they are not the same fact. The main
 * TUI card (`tool:one_shot`), the PanCode GUI's card (`gui:operator`) and a
 * forwarded worker escalation (`escalation:operator`) are the operator
 * answering. Any other ACP client answering `allow-once` is that client, not
 * this session's operator. A main-agent
 * grant (`grant:main`, Phase D) is the main agent answering, not a person.
 * An escalation timeout always denies and
 * never releases a call; any source not named here gets the neutral wording.
 *
 * The operator's own card already recorded the answer, so the operator notes
 * are conditional: a model told to "say" the approval narrated it at the end of
 * every reply (v0.6.0 flywheel s3, s6). Every wording states the scope the
 * registry already enforces: one call, session test-runner consent, or an
 * exact sandbox escape scope for the session. Reusing that scope is not a
 * fresh approval.
 *
 * A call the System One gate parked also carries the gate's reason. The rail
 * id says which rail asked, but a gate park is a judgment of this command and
 * not a rule the model can look up, so without the reason it cannot tell why
 * it was stopped.
 */

import { isRecord } from "../core/type-guards.js";
import { SESSION_CODE_CONSENT_RULE_ID } from "../core/views/approval-words.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { recordResolvedResultSizing, resolvedResultSizing } from "./registry/nested-calls.js";
import { carryDispositionProjection } from "./result-shaping.js";
import type { ToolResult } from "./tool-spec.js";

/** Prefix for a grant a person gave. */
export const OPERATOR_APPROVAL_NOTE_PREFIX = "[operator approval]";
/** Prefix for a grant no operator of this session gave. */
export const APPROVAL_NOTE_PREFIX = "[approval]";

const OPERATOR_APPROVAL_SOURCES: ReadonlySet<string> = new Set([
	"tool:one_shot",
	"gui:operator",
	"escalation:operator",
]);

/** Whether a grant's `requestedBy` names a person answering this session's approval card. */
export function isOperatorApprovalSource(requestedBy: string | undefined): boolean {
	return requestedBy !== undefined && OPERATOR_APPROVAL_SOURCES.has(requestedBy);
}

interface FreshApproval {
	actionClass: string;
	/** `OneShotGrant.requestedBy`: which surface released the parked call. */
	requestedBy: string;
	/** Damage-control rule or policy rail that parked the call, when one named it. */
	ruleId?: string | undefined;
	/** `PermissionRequiredMeta.gateReason`: why the System One gate parked the call, set only for a gate park. */
	gateReason?: string | undefined;
	/** The session option was selected and the registry kept the grant. */
	escapeScopeGranted?: boolean;
}

export type ApprovalNoteInput = FreshApproval | { reusedEscapeScope: true };

const SCOPE = "The grant covers this call only; another call still needs its own approval.";
const SESSION_CONSENT_SCOPE =
	"The grant also lets test runners run without asking for the rest of this session; any other call still needs its own approval.";

/**
 * The gate's sentences run about 110 characters plus a build id. The bound is
 * for an engine that says more, because this text lands in the model's context.
 */
const GATE_REASON_MAX_CHARS = 200;

/**
 * The reason came from an engine build, so it takes the sanitizer a call target
 * takes, is quoted as data and is cut on a code point boundary.
 */
export function gateReasonText(reason: string | undefined): string {
	if (reason === undefined) return "";
	const line = sanitizeCallTargetText(reason).replaceAll('"', "'");
	const points = Array.from(line);
	return points.length > GATE_REASON_MAX_CHARS ? `${points.slice(0, GATE_REASON_MAX_CHARS - 1).join("")}…` : line;
}

/** ` (rail: <id>)`, extended with the gate's reason when there is one, or empty when neither exists. */
function railClause(input: FreshApproval): string {
	const ruleId = input.ruleId?.trim() ?? "";
	const reason = gateReasonText(input.gateReason);
	const parts = [...(ruleId !== "" ? [`rail: ${ruleId}`] : []), ...(reason !== "" ? [`reason: "${reason}"`] : [])];
	return parts.length === 0 ? "" : ` (${parts.join(", ")})`;
}

/** Format the model-facing approval fact sentence for one granted call (#66). */
export function approvalNote(input: ApprovalNoteInput): string {
	if ("reusedEscapeScope" in input) {
		return `${APPROVAL_NOTE_PREFIX} This call used the existing sandbox-escape grant for this session. No new approval was requested.`;
	}
	const rail = railClause(input);
	const call = `this ${input.actionClass} call`;
	const once = input.escapeScopeGranted ? "" : " once";
	const scope = input.escapeScopeGranted
		? "For the rest of this session, this sandbox-escape grant covers only the same unchanged script files, working directory and environment assignments."
		: input.ruleId?.trim() === SESSION_CODE_CONSENT_RULE_ID
			? SESSION_CONSENT_SCOPE
			: SCOPE;
	if (isOperatorApprovalSource(input.requestedBy)) {
		const via = input.requestedBy === "escalation:operator" ? ", through a forwarded worker escalation" : "";
		return `${OPERATOR_APPROVAL_NOTE_PREFIX} The operator approved ${call}${once}${rail}${via}. ${scope} If you describe how this call ran, say the operator approved it, never that it ran without a prompt.`;
	}
	switch (input.requestedBy) {
		case "acp-client":
			return `${APPROVAL_NOTE_PREFIX} The connected ACP client approved ${call}${once}${rail}. ${scope} Say the client was asked and granted it, and do not claim this session's operator approved it.`;
		case "grant:main":
			return `${APPROVAL_NOTE_PREFIX} The main agent granted ${call} once${rail}, through its grant broker. ${scope} Say the main agent approved it, and do not claim the operator was asked.`;
		default:
			return `${APPROVAL_NOTE_PREFIX} ${capitalize(call)} was released by '${input.requestedBy}'${rail}. ${scope} Name that source rather than claiming an operator was asked.`;
	}
}

/**
 * Whose grant a released call ran under, as a noun phrase for a note that
 * names it (a rewrite that kept the approval, WX3). The surfaces match
 * approvalNote's, so another ACP client's approval is never called the operator's.
 */
export function approvalGiver(requestedBy: string): string {
	if (isOperatorApprovalSource(requestedBy)) return "the operator's approval";
	switch (requestedBy) {
		case "acp-client":
			return "the connected ACP client's approval";
		case "grant:main":
			return "the main agent's grant";
		default:
			return `the approval released by '${requestedBy}'`;
	}
}

function capitalize(text: string): string {
	return text.length === 0 ? text : `${text[0]?.toUpperCase() ?? ""}${text.slice(1)}`;
}

type NotedResult = ({ kind: "ok"; output: string } | { kind: "error"; message: string }) & {
	modelContext?: string;
	details?: Record<string, unknown>;
};

/**
 * Prepend the note to every text the result can show the model. A tool that
 * declares a result disposition, bash among them, is read through its
 * `modelContext` projection rather than `output`. Projecting the text early
 * lost the note in that model-facing result. For non-scoped tools the note
 * lands after the projection's byte cap so it displaces none of the result;
 * scoped results fit the note inside their byte bound via `shapeToolResult` (#66).
 */
export function withApprovalNote<T extends NotedResult>(result: T, input: ApprovalNoteInput): T {
	const note = `${approvalNote(input)}\n`;
	const text = result.kind === "ok" ? { output: `${note}${result.output}` } : { message: `${note}${result.message}` };
	const priorSizing = resolvedResultSizing(result as ToolResult);
	const carryIdentity = (noted: T): T => {
		// Preserve trusted WeakMap sizing and disposition boundaries across the returned clone (#66).
		if (priorSizing !== undefined) recordResolvedResultSizing(noted as ToolResult, priorSizing);
		carryDispositionProjection(result as ToolResult, noted as ToolResult);
		return noted;
	};
	if (result.modelContext === undefined) return carryIdentity({ ...result, ...text });
	const disposition = result.details?.resultDisposition;
	const details =
		isRecord(disposition) && typeof disposition.contextBytes === "number"
			? {
					...result.details,
					resultDisposition: { ...disposition, contextBytes: disposition.contextBytes + Buffer.byteLength(note) },
				}
			: result.details;
	return carryIdentity({
		...result,
		...text,
		modelContext: `${note}${result.modelContext}`,
		...(details === undefined ? {} : { details }),
	});
}
