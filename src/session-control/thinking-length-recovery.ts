// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { THINKING_LEVELS, type ThinkingLevel } from "../core/defaults.js";
import { markHostAuthored } from "../core/message-accounting.js";
import { tokenUsageCounts } from "../core/token-split.js";
import type { ResolvedThinkingCapability } from "../domains/providers/model-runtime-capabilities.js";
import { type AgentMessage, zeroUsage } from "../engine/types.js";

/**
 * A local reasoning model can spend its whole output cap thinking and stop on
 * `length` with no answer (or only an incomplete stub fragment) and no tool
 * call (WTF-P 0.8.4, nemotron on LM Studio: 57K to 68K characters of
 * re-drafting, then the run failed). Once per operator turn the chat loop
 * drops that reply, reminds the model to act or answer, and runs one bounded
 * retry lowering effort or raising the output cap when possible; otherwise it
 * performs a governed escalation (`THINKING_LENGTH_STOP_REASON`).
 */
const THINKING_LENGTH_RECOVERY_TOOL = "pancode_thinking_length_reprompt";
export const THINKING_LENGTH_RECOVERY_NOTICE_KEY = "turn.thinking-length-recovery";
export const THINKING_LENGTH_STOP_NOTICE_KEY = "turn.thinking-length-stop";

export type ReasoningOutcomeKind =
	| "reasoning_exhaustion"
	| "tool_call"
	| "valid_short_answer"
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

/**
 * Only punctuation, unclosed markup/tags, or dangling lead-in labels emitted
 * right before `stopReason: "length"` after substantial reasoning. A valid
 * standalone answer such as `"4"`, `"yes"`, `"Prime"`, or `"false"` never
 * matches this predicate.
 */
function isNearEmptyIncompleteStub(
	trimmedVisible: string,
	thinkingChars: number,
	reportedReasoningRatio: number | null,
): boolean {
	if (trimmedVisible.length === 0) return true;
	// Pure punctuation, whitespace-like symbols, or unclosed markup/tag fragments.
	if (/^[\p{P}\p{S}\s<>`*_#-]+$/u.test(trimmedVisible)) return true;
	if (/^<\/?think(?:ing)?>?$/iu.test(trimmedVisible)) return true;
	// Tiny lead-in label that ends on a colon/open delimiter after substantial reasoning.
	if (
		trimmedVisible.length <= 16 &&
		(thinkingChars >= 512 || (reportedReasoningRatio !== null && reportedReasoningRatio >= 0.92)) &&
		/[:([{,;-]$/u.test(trimmedVisible)
	) {
		return true;
	}
	return false;
}

/**
 * Classify one settled assistant message to separate length-limited full
 * reasoning exhaustion (empty or near-empty incomplete fragment) from normal
 * empty output, valid short answers, partial answers, and structured tool calls.
 */
export function classifyReasoningOutcome(message: AgentMessage | undefined): ReasoningOutcomeClassification {
	if (!message || typeof message !== "object" || message.role !== "assistant") {
		return {
			kind: "normal_empty",
			stopReason: "none",
			thinkingChars: 0,
			visibleChars: 0,
			reason: "not an assistant message",
		};
	}
	const stopReason =
		typeof (message as { stopReason?: unknown }).stopReason === "string"
			? (message as { stopReason: string }).stopReason
			: "unknown";
	const rawContent = (message as unknown as { content?: unknown }).content;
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
	const thinkingChars = thinkingText.trim().length;
	const trimmedVisible = visibleText.trim();
	const visibleChars = trimmedVisible.length;

	const rawUsage = (message as { usage?: unknown }).usage;
	const counts =
		rawUsage && typeof rawUsage === "object" ? tokenUsageCounts(rawUsage as Record<string, unknown>) : undefined;
	const reportedReasoningTokens = counts?.reasoning;
	const reportedOutputTokens = counts?.output;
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

	const hasReasoning = thinkingChars > 0 || (reportedReasoningTokens !== undefined && reportedReasoningTokens > 0);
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
		if (visibleChars <= 64) {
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
		return {
			...base,
			kind: stopReason === "length" && visibleChars > 64 ? "length_truncated_answer" : "valid_short_answer",
			reason: stopReason === "length" ? "visible answer truncated at length" : "visible answer present",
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

export type ReasoningExhaustionPlan =
	| { action: "lower-effort"; nextLevel: ThinkingLevel; reason: string }
	| { action: "raise-cap"; nextCap: number; reason: string }
	| { action: "reprompt"; reason: string }
	| { action: "escalate"; reason: string };

const MIN_CAP_RAISE_STEP_TOKENS = 4_096;

/**
 * Plan the single bounded recovery action for a reasoning exhaustion stop:
 * 1. If a bounded retry already ran in this turn (`priorRetries >= 1`), escalate immediately.
 * 2. Lower thinking effort one step if the route controls effort and has a lower level.
 * 3. Otherwise raise the output cap within the model limit and remaining context window.
 * 4. Otherwise issue the single bounded reminder reprompt asking the model to answer concisely;
 *    if that retry also exhausts reasoning, governed escalation stops the turn.
 */
export function planReasoningExhaustionRecovery(input: {
	currentLevel: ThinkingLevel;
	thinking: Pick<ResolvedThinkingCapability, "mechanism" | "supportedLevels">;
	effortByLevel?: Partial<Record<ThinkingLevel, string | null>>;
	currentCap: number | null;
	modelMaxTokens: number;
	remainingContextTokens: number;
	priorRetries?: number;
}): ReasoningExhaustionPlan {
	if ((input.priorRetries ?? 0) >= 1) {
		return {
			action: "escalate",
			reason: "bounded recovery retry already ran in this turn and hit reasoning exhaustion again",
		};
	}
	const lowered = lowerThinkingLevel(input.currentLevel, input.thinking, input.effortByLevel);
	if (lowered !== input.currentLevel) {
		return {
			action: "lower-effort",
			nextLevel: lowered,
			reason: `lowering thinking effort from ${input.currentLevel} to ${lowered}`,
		};
	}
	const ceiling = Math.min(
		input.modelMaxTokens > 0 ? input.modelMaxTokens : Number.POSITIVE_INFINITY,
		input.remainingContextTokens > 0 ? input.remainingContextTokens : Number.POSITIVE_INFINITY,
	);
	if (
		input.currentCap !== null &&
		Number.isFinite(input.currentCap) &&
		input.currentCap > 0 &&
		Number.isFinite(ceiling) &&
		ceiling > input.currentCap
	) {
		const doubled = Math.max(input.currentCap * 2, input.currentCap + MIN_CAP_RAISE_STEP_TOKENS);
		const nextCap = Math.min(Math.floor(ceiling), Math.floor(doubled));
		if (nextCap > input.currentCap) {
			return {
				action: "raise-cap",
				nextCap,
				reason: `raising output cap from ${input.currentCap} to ${nextCap} tokens`,
			};
		}
	}
	return {
		action: "reprompt",
		reason: "thinking effort and output cap are already at route bounds; asking once to act or answer concisely",
	};
}

/**
 * The reminder rides the message tail as a paired synthetic tool exchange, as
 * the repetition nudge does, so the system prompt, the tool schemas and the
 * last user message stay byte-identical for the prompt cache.
 */
export function thinkingLengthRecoveryMessages(
	origin: {
		provider: string;
		api: string;
		model: string;
	},
	strategy: "lower-effort" | "raise-cap" | "reprompt" = "lower-effort",
): ReadonlyArray<AgentMessage> {
	const id = `pancode-thinking-length-reprompt-${Date.now()}`;
	const timestamp = Date.now();
	const guidance =
		strategy === "raise-cap"
			? "Your last response hit the output limit while still thinking, before any answer or tool call, so it was discarded and the output cap was raised once. Think concisely, then make the next tool call or answer directly."
			: "Your last response hit the output limit while still thinking, before any answer or tool call, so it was discarded. Think briefly. Make the next tool call the task needs, or answer now from what you already have.";
	return [
		markHostAuthored({
			role: "assistant",
			content: [{ type: "toolCall", id, name: THINKING_LENGTH_RECOVERY_TOOL, arguments: {} }],
			stopReason: "toolUse",
			usage: {
				...zeroUsage(),
				// PanCode wrote this message; no provider was called for it.
				callInvoked: false,
			},
			...origin,
			timestamp,
		} as AgentMessage),
		{
			role: "toolResult",
			toolCallId: id,
			toolName: THINKING_LENGTH_RECOVERY_TOOL,
			content: [{ type: "text", text: guidance }],
			isError: true,
			timestamp,
		},
	] as unknown as ReadonlyArray<AgentMessage>;
}

/**
 * The next supported level below `level`, skipping any intermediate alias that
 * maps to the exact same wire effort as `level` (for example Qwen4's `medium`
 * -> `high`), or `level` itself when the route has no thinking control
 * (`none`, `always-on`) or nothing lower to offer.
 */
export function lowerThinkingLevel(
	level: ThinkingLevel,
	thinking: Pick<ResolvedThinkingCapability, "mechanism" | "supportedLevels">,
	effortByLevel?: Partial<Record<ThinkingLevel, string | null>>,
): ThinkingLevel {
	if (thinking.mechanism === "none" || thinking.mechanism === "always-on") return level;
	const currentWire = effortByLevel?.[level];
	const rank = THINKING_LEVELS.indexOf(level);
	for (let index = rank - 1; index >= 0; index--) {
		const candidate = THINKING_LEVELS[index];
		if (candidate === undefined || !thinking.supportedLevels.includes(candidate)) continue;
		const candidateWire = effortByLevel?.[candidate];
		if (typeof currentWire === "string" && typeof candidateWire === "string" && candidateWire === currentWire) {
			continue;
		}
		return candidate;
	}
	return level;
}
