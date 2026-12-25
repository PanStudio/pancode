// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import { replySegment } from "../core/answer-segments.js";
import {
	COMPLETION_LIMITATION_REASONS,
	COMPLETION_STATES,
	type CompletionDeclaration,
	type CompletionState,
	parseCompletionDeclaration,
} from "../core/completion.js";
import { ToolNames } from "../core/tool-names.js";
import { effectiveToolCall } from "../core/tool-surface.js";
import { isRecord } from "../core/type-guards.js";
import type { CompletionFact } from "../domains/middleware/index.js";
import { StringEnum } from "../engine/ai.js";
import type { BuiltinToolSurface } from "./builtin-tool-catalog.js";
import { claimsToolsGone, TOOLS_OPEN_REFUSAL } from "./limitation.js";
import type { ToolResult } from "./tool-spec.js";

/**
 * How a turn ended as the host seals it (fleet design 4.3): the claim as given beside the host's assessment.
 * `assessed` is min(claimed, facts): a `done` claim over any open coordinator obligation is `partly_done`; an
 * undeclared turn is `unknown`. `missingOutputs` are the files the operator named as outputs that do not exist at the
 * seal (M-4): each is the `missing_output` fact and an unverified `missing output: <path>` line.
 */
export interface SealedCompletion {
	declared: boolean;
	claimed: CompletionState | null;
	assessed: CompletionState | "unknown";
	facts: CompletionFact[];
	limitations: CompletionDeclaration["limitations"];
	unverified: string[];
	remaining?: string[];
}

export function sealCompletion(
	declaration: CompletionDeclaration | null,
	facts: ReadonlyArray<CompletionFact>,
	missingOutputs: ReadonlyArray<string> = [],
): SealedCompletion {
	const unique = [
		...new Set<CompletionFact>([...facts, ...(missingOutputs.length > 0 ? ["missing_output" as const] : [])]),
	];
	const missing = [...new Set(missingOutputs)].map((path) => `missing output: ${path}`);
	if (declaration === null)
		return { declared: false, claimed: null, assessed: "unknown", facts: unique, limitations: [], unverified: missing };
	return {
		declared: true,
		claimed: declaration.state,
		assessed:
			declaration.state === "done" && unique.some((fact) => fact !== "no_checks_declared")
				? "partly_done"
				: declaration.state,
		facts: unique,
		limitations: declaration.limitations,
		unverified: [...declaration.unverified, ...missing.filter((line) => !declaration.unverified.includes(line))],
		...(declaration.remaining !== undefined ? { remaining: declaration.remaining } : {}),
	};
}

/** The declaration in a `finish` call's arguments or result details, or null when it is not one. */
function parseCompletion(value: unknown): CompletionDeclaration | null {
	const parsed = parseCompletionDeclaration(value, { closed: false });
	return parsed.ok ? parsed.completion : null;
}

/** The declaration a settled tool result carries, read from its details; null for any other result. */
export function completionOfToolResult(toolName: string, result: unknown): CompletionDeclaration | null {
	if (toolName !== ToolNames.Finish) return null;
	const details = (result as { details?: { completion?: unknown } } | null | undefined)?.details;
	return parseCompletion(details?.completion);
}

/** A closing finish result, or a pending one immediately followed by its text-only reply (#316). */
export function closingCompletion(last: unknown, previous: unknown): CompletionDeclaration | null {
	const delayed = isRecord(last) && last.role === "assistant";
	const result = delayed ? previous : last;
	if (
		!isRecord(result) ||
		result.role !== "toolResult" ||
		result.toolName !== ToolNames.Finish ||
		result.isError === true ||
		!isRecord(result.details)
	)
		return null;
	if (delayed !== (result.details.replyPending === true)) return null;
	if (
		delayed &&
		(last.stopReason !== "stop" ||
			!Array.isArray(last.content) ||
			last.content.some((block) => block?.type === "toolCall") ||
			replySegment(last) === null)
	)
		return null;
	return parseCompletion(result.details.completion);
}

/**
 * `finish` declares how the reply it closes ended, so it runs alone: a call beside it would settle after the turn
 * ended. Only the finish call is refused; its siblings run, and the model declares once it has their results.
 */
export function finishSiblingRefusal(
	toolCall: { name: string; arguments: unknown },
	assistantMessage: { content: ReadonlyArray<{ type: string }> },
): { block: true; reason: string } | undefined {
	if (effectiveToolCall(toolCall.name, toolCall.arguments).toolName !== ToolNames.Finish) return undefined;
	if (assistantMessage.content.filter((block) => block.type === "toolCall").length === 1) return undefined;
	return {
		block: true,
		reason:
			"finish must be the only tool call in its response. The other calls ran; use their results, then call finish.",
	};
}

/**
 * Nobody watches the turn: a headless run, a job, or a yolo continuation (fleet design 4.3, ruling 11) of a prompt
 * nobody watches. A continuation is judged by the prompt that owns its chain, so a roll of an operator's or a peer's
 * prompt in an attended session stays attended (CLI-P46); an unknown owner keeps it unattended.
 */
function unattendedTurn(turn: {
	headless: boolean;
	origin: string | undefined;
	promptOrigin?: string | null | undefined;
}): boolean {
	if (turn.headless) return true;
	if (turn.origin !== "continuation") return turn.origin === "job";
	return turn.promptOrigin !== "operator" && turn.promptOrigin !== "peer";
}

/** What a declaration recorded before any reply asks for (#316); the reply that follows ends the turn. */
export const FINISH_REPLY_REQUEST = "No reply has reached the operator yet: write it now as text, with no tool call.";

/** What a declaration beside a text as short as narration asks for: only the model knows whether that text answers. */
const FINISH_SHORT_REPLY_REQUEST =
	"The operator has only the short text beside this call. If it is your whole answer, call finish again without text; if not, write the answer now as text, with no tool call.";

/** What a declaration's result says: its state and how many limitations it records. */
function declarationText(completion: CompletionDeclaration): string {
	const count = completion.limitations.length;
	const suffix = count > 0 ? ` (${count} limitation${count === 1 ? "" : "s"})` : "";
	return `completion declared: ${completion.state}${suffix}\n`;
}

/** The host's note on the one round an unattended turn spends to declare; it rides the request tail, never the prefix. */
export const FINISH_DECLARATION_REMINDER =
	"<system-reminder>Nobody is watching this turn and it ended without a completion declaration. Call finish now with the state the work is in (done, partly_done or not_done), its limitations and anything left unverified. Do not repeat your reply.</system-reminder>";

/**
 * Whether a turn that just ended gets the one round pinned to `finish` (fleet design 4.3, ruling 11): only an unattended
 * turn (a headless run, a job, a yolo continuation of a prompt nobody watches) that did work, already wrote a reply,
 * and ended without declaring, once per operator prompt, while tools are not locked and `finish` is attached. Requiring
 * `replied` ensures a forced declaration round never precedes a reply; an attended turn may leave its declaration out.
 */
export function finishRoundDue(turn: {
	headless: boolean;
	origin: string | undefined;
	promptOrigin?: string | null;
	replied: boolean;
	declared: boolean;
	calledWork: boolean;
	spent: boolean;
	toolsLocked: boolean;
	endedOnTerminalTool: boolean;
	finishAttached: boolean;
}): boolean {
	return (
		unattendedTurn(turn) &&
		turn.calledWork &&
		turn.replied &&
		!turn.declared &&
		!turn.spent &&
		!turn.toolsLocked &&
		!turn.endedOnTerminalTool &&
		turn.finishAttached
	);
}

/** A model that writes the reason as prose still declares; the prose stays in `what`. */
function normalizeLimitations(value: unknown): unknown {
	if (!Array.isArray(value)) return value;
	return value.map((item) => {
		const entry = item as { what?: unknown; why?: unknown } | null;
		if (
			entry === null ||
			typeof entry !== "object" ||
			(COMPLETION_LIMITATION_REASONS as ReadonlyArray<unknown>).includes(entry.why)
		)
			return item;
		const why = typeof entry.why === "string" ? entry.why.trim() : "";
		const what = typeof entry.what === "string" ? entry.what.trim() : "";
		return { ...entry, what: why.length > 0 && what.length > 0 ? `${what} (${why})` : what || why, why: "other" };
	});
}

export const finishTool: BuiltinToolSurface = {
	name: ToolNames.Finish,
	// Lead with the work precondition: otherwise models call finish even on greetings (CLI-P49).
	description:
		"After tool work, declare done, partly_done or not_done with finish as the only tool call. Reply with what is done and what is left for the user, beside finish or as text afterward. No tool work: just reply.",
	parameters: Type.Object({
		state: StringEnum(COMPLETION_STATES),
		limitations: Type.Optional(
			Type.Array(Type.Object({ what: Type.String(), why: StringEnum(COMPLETION_LIMITATION_REASONS) })),
		),
		unverified: Type.Optional(Type.Array(Type.String())),
		remaining: Type.Optional(Type.Array(Type.String())),
	}),
	prepareArguments(args) {
		return args.limitations === undefined ? args : { ...args, limitations: normalizeLimitations(args.limitations) };
	},
	async run(args, options): Promise<ToolResult> {
		const completion = parseCompletion(args);
		if (completion === null)
			return {
				kind: "error",
				message: `finish: state must be one of ${COMPLETION_STATES.join(", ")}, each limitation needs what and why (${COMPLETION_LIMITATION_REASONS.join(", ")}), and unverified and remaining are string arrays`,
			};
		// M-37: a finish call that runs proves the tools are open, so a limitation saying they are gone is false.
		if (completion.limitations.some((entry) => claimsToolsGone(entry.what)))
			return { kind: "error", message: `finish: ${TOOLS_OPEN_REFUSAL}`, details: { refusal: "tools_open" } };
		const output = declarationText(completion);
		return options?.finishReplied === true
			? { kind: "ok", output, details: { completion }, terminate: true }
			: {
					kind: "ok",
					output: `${output}${options?.finishReplied === "short" ? FINISH_SHORT_REPLY_REQUEST : FINISH_REPLY_REQUEST}\n`,
					details: { completion, replyPending: true },
				};
	},
};
