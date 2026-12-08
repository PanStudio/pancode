// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { THINKING_LEVELS, type ThinkingLevel } from "../core/defaults.js";
import { markHostAuthored } from "../core/message-accounting.js";
import {
	type RouteReasoningCapabilityRecord,
	thinkingEffortFromMap,
	translateReasoningIntent,
} from "../domains/providers/index.js";
import type { ResolvedThinkingCapability } from "../domains/providers/model-runtime-capabilities.js";
import { type AgentMessage, zeroUsage } from "../engine/types.js";

export {
	classifyReasoningOutcome,
	type ReasoningOutcomeClassification,
	type ReasoningOutcomeKind,
} from "../core/reasoning-outcome.js";

/**
 * A local reasoning model can spend its whole output cap thinking and stop on
 * `length` with no answer (or only an incomplete stub fragment) and no tool
 * call (WTF-P 0.8.4, nemotron on LM Studio: 57K to 68K characters of
 * re-drafting, then the run failed). Once per operator turn the chat loop
 * drops that reply, reminds the model to act or answer, and runs one bounded
 * retry lowering effort, raising the output cap when headroom allows, or
 * issuing one concise reprompt at route bounds; a second exhaustion performs
 * governed escalation (`THINKING_LENGTH_STOP_REASON`).
 */
const THINKING_LENGTH_RECOVERY_TOOL = "pancode_thinking_length_reprompt";
export const THINKING_LENGTH_RECOVERY_NOTICE_KEY = "turn.thinking-length-recovery";
export const THINKING_LENGTH_STOP_NOTICE_KEY = "turn.thinking-length-stop";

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
export interface LowerThinkingOptions {
	effortByLevel?: Partial<Record<ThinkingLevel, string | null>>;
	routeControl?: RouteReasoningCapabilityRecord;
	quirks?: Parameters<typeof translateReasoningIntent>[2];
	harmony?: boolean;
	thinkingFormat?: string;
}

export function planReasoningExhaustionRecovery(input: {
	currentLevel: ThinkingLevel;
	thinking: Pick<ResolvedThinkingCapability, "mechanism" | "supportedLevels">;
	effortByLevel?: Partial<Record<ThinkingLevel, string | null>>;
	routeControl?: RouteReasoningCapabilityRecord;
	quirks?: Parameters<typeof translateReasoningIntent>[2];
	harmony?: boolean;
	thinkingFormat?: string;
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
	const lowered = lowerThinkingLevel(input.currentLevel, input.thinking, {
		...(input.effortByLevel ? { effortByLevel: input.effortByLevel } : {}),
		...(input.routeControl ? { routeControl: input.routeControl } : {}),
		...(input.quirks ? { quirks: input.quirks } : {}),
		...(input.harmony ? { harmony: true } : {}),
		...(input.thinkingFormat ? { thinkingFormat: input.thinkingFormat } : {}),
	});
	if (lowered !== input.currentLevel) {
		return {
			action: "lower-effort",
			nextLevel: lowered,
			reason: `lowering thinking effort from ${input.currentLevel} to ${lowered}`,
		};
	}
	// Require known finite positive retry headroom; 0, negative, NaN, or non-finite
	// remaining context must never fall back to modelMaxTokens and claim a cap raise.
	const hasKnownHeadroom =
		typeof input.remainingContextTokens === "number" &&
		Number.isFinite(input.remainingContextTokens) &&
		input.remainingContextTokens > 0;
	const modelLimit =
		typeof input.modelMaxTokens === "number" && Number.isFinite(input.modelMaxTokens) && input.modelMaxTokens > 0
			? input.modelMaxTokens
			: Number.POSITIVE_INFINITY;
	const ceiling = hasKnownHeadroom ? Math.min(modelLimit, input.remainingContextTokens) : 0;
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

function resolveClampedLevelForNullMap(
	level: ThinkingLevel,
	supportedLevels: ReadonlyArray<ThinkingLevel>,
	effortByLevel: Partial<Record<ThinkingLevel, string | null>> | undefined,
): ThinkingLevel {
	if (effortByLevel?.[level] !== null) return level;
	const rank = THINKING_LEVELS.indexOf(level);
	for (let i = rank + 1; i < THINKING_LEVELS.length; i++) {
		const next = THINKING_LEVELS[i];
		if (next !== undefined && supportedLevels.includes(next) && effortByLevel[next] !== null) return next;
	}
	for (let i = rank - 1; i >= 0; i--) {
		const prev = THINKING_LEVELS[i];
		if (prev !== undefined && supportedLevels.includes(prev) && effortByLevel[prev] !== null) return prev;
	}
	return level;
}

function effectiveWireEffort(
	level: ThinkingLevel,
	mechanism: ResolvedThinkingCapability["mechanism"],
	options: Pick<LowerThinkingOptions, "effortByLevel" | "harmony" | "thinkingFormat">,
): string {
	if (options.harmony || options.thinkingFormat === "harmony") {
		if (level === "high" || level === "xhigh" || level === "max") return "high";
		if (level === "medium") return "medium";
		return "low";
	}
	if (level === "off") {
		return thinkingEffortFromMap(options.effortByLevel, "off") ?? "off";
	}
	const mapped = thinkingEffortFromMap(options.effortByLevel, level);
	if (mapped !== undefined) return mapped;
	if (options.thinkingFormat === "anthropic-extended") {
		if (level === "minimal" && mechanism === "effort-levels") return "low";
		if (level === "xhigh" || level === "max") return "high";
	}
	return level;
}

function wireTranslationSignature(level: ThinkingLevel, options: LowerThinkingOptions): string | null {
	const { routeControl, quirks, effortByLevel, harmony, thinkingFormat } = options;
	if (!routeControl) return null;
	const isHarmony = harmony === true || thinkingFormat === "harmony";
	const translated = translateReasoningIntent(routeControl, level, quirks, {
		...(isHarmony ? { harmony: true } : {}),
		...(thinkingFormat ? { thinkingFormat } : {}),
		...(effortByLevel ? { effortByLevel } : {}),
	});
	const wire = translated.wire;
	const hasWireControl =
		wire.reasoningEffort !== undefined ||
		wire.budgetTokens !== undefined ||
		(wire.chatTemplateKwargs !== undefined && Object.keys(wire.chatTemplateKwargs).length > 0);
	if (!hasWireControl && translated.thinkingActive) return null;
	const kwargsEntries = wire.chatTemplateKwargs
		? Object.entries(wire.chatTemplateKwargs).sort(([a], [b]) => a.localeCompare(b))
		: [];
	return JSON.stringify({
		thinkingActive: translated.thinkingActive,
		reasoningEffort: wire.reasoningEffort ?? null,
		budgetTokens: wire.budgetTokens ?? null,
		chatTemplateKwargs: kwargsEntries,
	});
}

/**
 * The next reachable supported level below `level`, skipping unattainable `off`,
 * explicitly unsupported (`null`) catalog levels, and any intermediate alias
 * that resolves to the exact same wire control as `level` (for example Qwen4's
 * `medium` -> `high`, Codex's `minimal` -> `low`, or Harmony `xhigh` -> `high`),
 * or `level` itself when the route has no thinking control (`none`, `always-on`)
 * or nothing lower to offer.
 */
export function lowerThinkingLevel(
	level: ThinkingLevel,
	thinking: Pick<ResolvedThinkingCapability, "mechanism" | "supportedLevels">,
	options?: LowerThinkingOptions,
): ThinkingLevel {
	if (thinking.mechanism === "none" || thinking.mechanism === "always-on") return level;
	const resolvedOptions = options ?? {};
	const { effortByLevel, routeControl } = resolvedOptions;
	const currentEffective = resolveClampedLevelForNullMap(level, thinking.supportedLevels, effortByLevel);
	const currentWire = effectiveWireEffort(currentEffective, thinking.mechanism, resolvedOptions);
	const currentSignature = wireTranslationSignature(currentEffective, resolvedOptions);
	const rank = THINKING_LEVELS.indexOf(level);
	for (let index = rank - 1; index >= 0; index--) {
		const candidate = THINKING_LEVELS[index];
		if (candidate === undefined || !thinking.supportedLevels.includes(candidate)) continue;
		if (effortByLevel?.[candidate] === null) continue;
		if (candidate === "off" && routeControl?.offReachable === "unattainable") continue;
		if (routeControl && routeControl.effortEnum.length > 0 && !routeControl.effortEnum.includes(candidate)) {
			continue;
		}
		if (effectiveWireEffort(candidate, thinking.mechanism, resolvedOptions) === currentWire) continue;
		if (currentSignature !== null) {
			const candidateSignature = wireTranslationSignature(candidate, resolvedOptions);
			if (candidateSignature !== null && candidateSignature === currentSignature) continue;
		}
		return candidate;
	}
	return level;
}
