// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { tokenUsageCounts } from "./token-split.js";

export type ReasoningOutcomeKind =
	| "reasoning_exhaustion"
	| "tool_call"
	| "valid_short_answer"
	| "valid_answer"
	| "length_truncated_answer"
	| "normal_empty";

export interface ReasoningOutcomeClassification {
	kind: ReasoningOutcomeKind;
	stopReason: string;
	thinkingChars: number;
	visibleChars: number;
	reportedReasoningTokens?: number;
	reportedOutputTokens?: number;
	reason: string;
}

const SHORT_ANSWER_MAX_CHARS = 64;

function isCompleteStructuredValue(text: string): boolean {
	const first = text[0];
	if (first !== "{" && first !== "[" && first !== '"') return false;
	try {
		JSON.parse(text);
		return true;
	} catch {
		// Incomplete or non-JSON text falls through to the remaining stub checks.
		return false;
	}
}

/**
 * Only empty output, a lone leaked reasoning wrapper tag, or a short dangling
 * lead-in label after heavy reasoning counts as an incomplete stub right before
 * `stopReason: "length"`. Complete structured answers (`[]`, `{}`, `""`, JSON)
 * and short punctuation-only answers are preserved and never retried solely for
 * punctuation.
 */
function isNearEmptyIncompleteStub(
	trimmedVisible: string,
	thinkingChars: number,
	reportedReasoningRatio: number | null,
): boolean {
	if (trimmedVisible.length === 0) return true;
	if (isCompleteStructuredValue(trimmedVisible)) return false;
	if (/^[\p{P}\p{S}\s]+$/u.test(trimmedVisible)) return false;
	if (/^<\/?(?:think(?:ing)?|thought)>?$/iu.test(trimmedVisible)) return true;
	if (
		trimmedVisible.length <= 16 &&
		/\p{L}/u.test(trimmedVisible) &&
		/:$/.test(trimmedVisible) &&
		(thinkingChars >= 512 || (reportedReasoningRatio !== null && reportedReasoningRatio >= 0.92))
	) {
		return true;
	}
	return false;
}

function extractMessageReasoningSignals(message: unknown): {
	isAssistant: boolean;
	stopReason: string;
	hasToolCall: boolean;
	thinkingChars: number;
	trimmedVisible: string;
	reasoningNotRetained: boolean;
	reportedReasoningTokens: number | undefined;
	reportedOutputTokens: number | undefined;
} {
	if (!message || typeof message !== "object" || (message as { role?: unknown }).role !== "assistant") {
		return {
			isAssistant: false,
			stopReason: "none",
			hasToolCall: false,
			thinkingChars: 0,
			trimmedVisible: "",
			reasoningNotRetained: false,
			reportedReasoningTokens: undefined,
			reportedOutputTokens: undefined,
		};
	}
	const stopReason =
		typeof (message as { stopReason?: unknown }).stopReason === "string"
			? (message as { stopReason: string }).stopReason
			: "unknown";
	const rawContent = (message as { content?: unknown }).content;
	const blocks = Array.isArray(rawContent) ? (rawContent as ReadonlyArray<Record<string, unknown>>) : [];
	const hasToolCall = blocks.some((block) => block?.type === "toolCall");
	const thinkingText = blocks
		.filter((block) => block?.type === "thinking" && typeof block.thinking === "string")
		.map((block) => block.thinking as string)
		.join("");
	const visibleText = blocks
		.filter((block) => block?.type === "text" && typeof block.text === "string")
		.map((block) => block.text as string)
		.join("");
	const reasoningNotRetained =
		(message as { pancodeReasoningNotRetained?: unknown }).pancodeReasoningNotRetained === true;
	const rawUsage = (message as { usage?: unknown }).usage;
	const counts =
		rawUsage && typeof rawUsage === "object" ? tokenUsageCounts(rawUsage as Record<string, unknown>) : undefined;
	return {
		isAssistant: true,
		stopReason,
		hasToolCall,
		thinkingChars: thinkingText.trim().length,
		trimmedVisible: visibleText.trim(),
		reasoningNotRetained,
		reportedReasoningTokens: counts?.reasoning,
		reportedOutputTokens: counts?.output,
	};
}

/**
 * Whether an assistant message carried reasoning via retained thinking blocks,
 * stripped reasoning (`pancodeReasoningNotRetained`), or usage-only reasoning
 * counts (`usage.reasoning` / `reasoningTokens` / `reasoning_tokens`).
 */
export function messageHasReasoning(message: unknown): boolean {
	const signals = extractMessageReasoningSignals(message);
	if (!signals.isAssistant) return false;
	return (
		signals.thinkingChars > 0 ||
		signals.reasoningNotRetained ||
		(signals.reportedReasoningTokens !== undefined && signals.reportedReasoningTokens > 0)
	);
}

/**
 * Classify one settled assistant message to separate length-limited full
 * reasoning exhaustion (empty or near-empty incomplete fragment) from normal
 * empty output, valid short or full answers, length-truncated visible answers,
 * and structured tool calls. Shared by both main session-control and worker
 * response bounding so both surfaces agree on retained, stripped, and
 * usage-only reasoning.
 */
export function classifyReasoningOutcome(message: unknown): ReasoningOutcomeClassification {
	const signals = extractMessageReasoningSignals(message);
	if (!signals.isAssistant) {
		return {
			kind: "normal_empty",
			stopReason: "none",
			thinkingChars: 0,
			visibleChars: 0,
			reason: "not an assistant message",
		};
	}
	const {
		stopReason,
		hasToolCall,
		thinkingChars,
		trimmedVisible,
		reasoningNotRetained,
		reportedReasoningTokens,
		reportedOutputTokens,
	} = signals;
	const visibleChars = trimmedVisible.length;
	const base = {
		stopReason,
		thinkingChars,
		visibleChars,
		...(reportedReasoningTokens !== undefined ? { reportedReasoningTokens } : {}),
		...(reportedOutputTokens !== undefined ? { reportedOutputTokens } : {}),
	};

	if (hasToolCall) {
		return { ...base, kind: "tool_call", reason: "structured tool call present" };
	}

	const hasReasoning =
		thinkingChars > 0 || reasoningNotRetained || (reportedReasoningTokens !== undefined && reportedReasoningTokens > 0);
	const reportedReasoningRatio =
		reportedReasoningTokens !== undefined && reportedOutputTokens !== undefined && reportedOutputTokens > 0
			? reportedReasoningTokens / reportedOutputTokens
			: null;

	if (stopReason === "length" && hasReasoning) {
		if (visibleChars === 0) {
			return {
				...base,
				kind: "reasoning_exhaustion",
				reason: "stopped at length with reasoning and empty visible content",
			};
		}
		if (isNearEmptyIncompleteStub(trimmedVisible, thinkingChars, reportedReasoningRatio)) {
			return {
				...base,
				kind: "reasoning_exhaustion",
				reason: "stopped at length after reasoning with only an incomplete stub fragment",
			};
		}
		if (visibleChars <= SHORT_ANSWER_MAX_CHARS) {
			return {
				...base,
				kind: "valid_short_answer",
				reason: "visible short answer present despite length stop",
			};
		}
		return {
			...base,
			kind: "length_truncated_answer",
			reason: "stopped at length with substantial visible answer text",
		};
	}

	if (visibleChars > 0) {
		if (stopReason === "length") {
			if (visibleChars <= SHORT_ANSWER_MAX_CHARS) {
				return {
					...base,
					kind: "valid_short_answer",
					reason: "visible short answer present at length stop without reasoning",
				};
			}
			return {
				...base,
				kind: "length_truncated_answer",
				reason: "visible answer truncated at length",
			};
		}
		return {
			...base,
			kind: visibleChars <= SHORT_ANSWER_MAX_CHARS ? "valid_short_answer" : "valid_answer",
			reason: visibleChars <= SHORT_ANSWER_MAX_CHARS ? "short visible answer present" : "visible answer present",
		};
	}

	return {
		...base,
		kind: "normal_empty",
		reason:
			stopReason === "length"
				? "stopped at length without reasoning or content"
				: "empty response without reasoning exhaustion",
	};
}
