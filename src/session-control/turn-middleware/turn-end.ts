// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { runtimeModelField } from "../../core/model-tier.js";
import { normalizeTokenUsage } from "../../core/token-split.js";
import { ToolNames } from "../../core/tool-names.js";
import { turnAllowsContinuation } from "../../core/turn-constraints.js";
import { turnOriginMetadata } from "../../core/turn-origin.js";
import type { MiddlewareEffect, MiddlewareHookInput, MiddlewareMetadataValue } from "../../domains/middleware/index.js";
import { MIDDLEWARE_HOOK_TEXT_MAX_CHARS } from "../../domains/middleware/index.js";
import { STALLED_TURN_REQUEST_CONTINUATION_MESSAGE } from "../../domains/middleware/stalled-turn.js";
import type { AgentMessage } from "../../engine/types.js";
import { sealCompletion } from "../../tools/finish.js";
import { extractText, hasStructuredToolCall, toolNamesFromAgentState } from "../chat-loop/messages.js";
import type { TurnMiddleware } from "../turn-middleware.js";
import type { AgentRuntime } from "../turn-state.js";
import type { createReminderBuffer } from "./buffer.js";
import type { createEffectAppliers } from "./effects.js";
import { type createHookRunners, NO_HOOK_RESULT } from "./hooks.js";
import type { PendingReminder, TurnMiddlewareScope } from "./scope.js";

const lastAssistantMessage = (messages: ReadonlyArray<AgentMessage>): AgentMessage | null => {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (message && typeof message === "object" && "role" in message && message.role === "assistant") {
			return message;
		}
	}
	return null;
};

/**
 * The newest reply text of this turn: a pinned `finish` round may carry none, so the reply it declares is the text
 * before it. Host reminder inserts are crossed; the operator's own message ends the search.
 */
const lastAssistantReplyText = (messages: ReadonlyArray<AgentMessage>): string => {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (!message || typeof message !== "object" || !("role" in message)) continue;
		if (message.role === "assistant") {
			const text = extractText(message);
			if (text.trim().length > 0) return text;
		} else if (message.role === "user" && !extractText(message).trimStart().startsWith("<system-reminder>")) {
			return "";
		}
	}
	return "";
};

/** The turn_end hook: the host's seal of the ended turn, and the effects that carry the turn on or close it. */
export function createTurnEnd(
	scope: Pick<TurnMiddlewareScope, "deps" | "state" | "pendingReminders" | "armed" | "owedEnd">,
	buffer: ReturnType<typeof createReminderBuffer>,
	hooks: ReturnType<typeof createHookRunners>,
	appliers: ReturnType<typeof createEffectAppliers>,
	activeCapabilityNames: (runtime: AgentRuntime) => string,
) {
	const { deps, state, pendingReminders, armed } = scope;
	const { entryFirings, releaseFirings, suppressUnentered } = buffer;
	const { runMiddlewareTurnHook, runMiddlewareTurnHookAsync } = hooks;
	const { applyTurnEndReminder, pairedReminderPersists, announceAssessment, notifyOperator, applyRequestContinuation } =
		appliers;

	/** The last declared hooks' run, which a stopped turn leaves going and the next turn's start waits for. */
	let ending: Promise<unknown> = Promise.resolve();
	const runOwedHooks = async (priorEffects: ReadonlyArray<MiddlewareEffect>): Promise<typeof NO_HOOK_RESULT> => {
		const owed = scope.owedEnd;
		if (owed === null) return NO_HOOK_RESULT;
		scope.owedEnd = null;
		const run = runMiddlewareTurnHookAsync(owed.input, priorEffects, true);
		ending = run;
		return run;
	};

	const endTurn: TurnMiddleware["endTurn"] = async (token) => {
		if (token === undefined) await ending;
		else if (scope.owedEnd?.token !== token) return;
		// No run is left to apply an effect to.
		suppressUnentered((await runOwedHooks([])).firings, new Set());
	};

	const fireTurnEnd: TurnMiddleware["fireTurnEnd"] = async (
		agentRuntime,
		messages,
		terminalToolResult,
		pinFinishRound,
	): Promise<boolean> => {
		// Fleet design 4.3: the host seals every ended turn, the claim beside its assessment from the turn's facts.
		state.turnSealedCompletion = sealCompletion(
			state.turnCompletion,
			deps.hostCompletionFacts?.() ?? [],
			deps.missingOutputs?.() ?? [],
		);
		if (!deps.middleware) return false;
		// A turn `finish` ended closes on the reply the model wrote beside it (fleet design 4.3): that text is the
		// final answer, as a settled stop turn's would be. Any other terminal tool's result stands in for the reply.
		const declared = terminalToolResult?.toolName === ToolNames.Finish;
		const message = terminalToolResult === undefined ? lastAssistantMessage(messages) : null;
		if (message === null && terminalToolResult === undefined) return false;
		const text = declared ? lastAssistantReplyText(messages) : message === null ? "" : extractText(message);
		// Empty error/abort completions still close a tool-bearing turn. Let
		// lifecycle observers settle their state even without final prose.
		const stopReason = message === null ? "stop" : (message as { stopReason?: unknown }).stopReason;
		const metadata: Record<string, MiddlewareMetadataValue> = {
			assistantTextChars: text.length,
			hasStructuredToolCall: terminalToolResult !== undefined || (message !== null && hasStructuredToolCall(message)),
			runtimeId: agentRuntime.runtimeId,
			runtimeTier: agentRuntime.runtimeResolution.runtimeTier ?? "",
			activeToolNames: toolNamesFromAgentState(agentRuntime.agent.state.tools).join(","),
			activeCapabilityNames: activeCapabilityNames(agentRuntime),
			turnToolCalls: state.turnToolCalls,
			turnToolNames: state.turnToolNames.join(","),
			sharedWorkerNote: state.turnSharedWorkerNote,
			collectedDetachedBatch: state.turnCollectedDetachedBatch,
			turnMode: state.currentTurnConstraints?.mode ?? "",
			toolsLocked: state.synthesisToolLock || state.toolBudgetLock,
			// An unattended turn's one pinned `finish` round is spent: the stalled-turn nudge does not fall back to prose (MD14).
			...(state.finishRoundSpent ? { finishRoundSpent: true } : {}),
			...turnOriginMetadata(state.currentTurnOrigin),
			...(state.turnCompletion !== null ? { completionState: state.turnCompletion.state } : {}),
			// Metadata carries scalars, so the declaration's `remaining` items ride one per line (memory design MD14).
			...(state.turnCompletion?.remaining?.length
				? {
						completionRemaining: state.turnCompletion.remaining.map((item) => item.replace(/\s+/gu, " ").trim()).join("\n"),
					}
				: {}),
		};
		// The final call's input includes cache tokens and measures the context
		// a plan-close continuation would repeat (#431).
		const contextMessage = message ?? lastAssistantMessage(messages);
		if (contextMessage !== null && "usage" in contextMessage && contextMessage.usage) {
			const usage = normalizeTokenUsage(contextMessage.usage as unknown as Record<string, unknown>);
			if (usage.observed) metadata.contextTokens = usage.input + usage.cacheRead + usage.cacheWrite;
		}
		if (terminalToolResult !== undefined) {
			metadata.terminalToolResult = true;
			metadata.terminalToolCallId = terminalToolResult.toolCallId;
			metadata.terminalToolName = terminalToolResult.toolName;
		}
		// turnId intentionally identifies the final assistant ledger entry (the
		// finish contract needs that evidence boundary). Registrations that span
		// tool hooks and turn_end correlate through the initiating user turn.
		if (state.activeUserTurnId) metadata.userTurnId = state.activeUserTurnId;
		if (typeof stopReason === "string") metadata.stopReason = stopReason;
		const step = deps.stepTurnEnd?.() ?? null;
		if (step?.continues === true) metadata.stepContinues = true;
		if (step?.startTurnId !== undefined) metadata.stepPipelineStartTurnId = step.startTurnId;
		const sessionId = deps.session?.current()?.id;
		const input: MiddlewareHookInput = {
			hook: "turn_end",
			...(sessionId ? { sessionId } : {}),
			...(state.lastTurnId ? { turnId: state.lastTurnId } : {}),
			modelId: agentRuntime.wireModelId,
			...runtimeModelField(agentRuntime.runtimeResolution),
			text: text.slice(0, MIDDLEWARE_HOOK_TEXT_MAX_CHARS),
			metadata,
		};
		const sync = runMiddlewareTurnHook(input);
		const later = await runMiddlewareTurnHookAsync(input, sync.effects);
		const effects = [...sync.effects, ...later.effects];
		const firings = new Map([...sync.firings, ...later.firings]);
		/** The settling firings an effect of which entered the reminder buffer, so the next request carries it. */
		const entered = new Set<string>();
		const enter = (effect: MiddlewareEffect, carried: boolean): void => {
			const firingId = firings.get(effect);
			if (carried && firingId !== undefined) entered.add(firingId);
		};
		// The four coordinator obligations come from the producers that already watch them, as typed tags.
		const facts = effects.flatMap((effect) =>
			(effect.kind === "inject_reminder" || effect.kind === "request_continuation") && effect.fact !== undefined
				? [effect.fact]
				: [],
		);
		state.turnSealedCompletion = sealCompletion(
			state.turnCompletion,
			[...facts, ...(deps.hostCompletionFacts?.() ?? [])],
			deps.missingOutputs?.() ?? [],
		);
		// `finish` is turn-terminal: a declared turn never continues, and what a nudge would have asked is sealed
		// as a fact above. An undeclared turn keeps today's continuations.
		const declaredTurn = state.turnCompletion !== null;
		/** Esc can arrive while a hook is running, after the assistant already reported a normal stop. */
		const cutShort = (): boolean => {
			const interrupted = stopReason === "aborted" || state.activeInterruptReason !== null;
			if (interrupted) {
				const removed: PendingReminder[] = [];
				for (let index = pendingReminders.length - 1; index >= 0; index--) {
					if (pendingReminders[index]?.deferred) removed.push(...pendingReminders.splice(index, 1));
				}
				releaseFirings(entryFirings(removed));
			}
			if (stopReason !== "error" && !interrupted) return false;
			suppressUnentered(firings, entered);
			return true;
		};
		const owed = scope.owedEnd;
		if (owed !== null) owed.input = input;
		if (cutShort()) return false;
		// FX-38: a declared turn is over, so a finish-gate reminder from any producer (one that tags a completion fact,
		// footer advisories included, or voices a continuation the turn drops) is sealed, not delivered: the operator
		// reads the assessment in one footer line and the model is not reminded. A model-only fact is context for the
		// next turn and still rides its request; a factless advisory the footer already carries stays there.
		if (declaredTurn) announceAssessment(effects);
		let yieldedToFinish: string | null = null;
		const apply = (effects: ReadonlyArray<MiddlewareEffect>): void => {
			// A continuation paired with a reminder of the same text is written to the ledger by the reminder alone.
			const paired = new Set(
				effects.flatMap((effect) =>
					effect.kind === "inject_reminder" && pairedReminderPersists(effect) ? [effect.message] : [],
				),
			);
			const voiced = new Set(
				declaredTurn ? effects.flatMap((effect) => (effect.kind === "request_continuation" ? [effect.message] : [])) : [],
			);
			const sealedOnly = (effect: MiddlewareEffect): boolean =>
				declaredTurn &&
				effect.kind === "inject_reminder" &&
				effect.audience !== "model" &&
				effect.severity !== "hard-block" &&
				(effect.fact !== undefined || (pairedReminderPersists(effect) && voiced.has(effect.message)));
			// The stalled-turn nudge yields only when nothing else carries the turn on: another continuation, already asked or
			// asked in this pass, goes out instead of the pinned round, so the nudge then takes its own path (MD14).
			const otherContinuation =
				state.continuation.requested ||
				effects.some(
					(effect) =>
						effect.kind === "request_continuation" &&
						effect.message !== STALLED_TURN_REQUEST_CONTINUATION_MESSAGE &&
						!sealedOnly(effect) &&
						turnAllowsContinuation(state.currentTurnConstraints) &&
						(effect.toolFree === true || !(state.synthesisToolLock || state.toolBudgetLock)),
				);
			for (const effect of effects) {
				if (sealedOnly(effect)) continue;
				if (effect.kind === "inject_reminder") {
					const carried = applyTurnEndReminder(
						agentRuntime,
						effect.message,
						effect.severity ?? "info",
						effect.source === "memory" ? "memory" : "reminder",
						effect.audience === "model",
						firings.get(effect),
						effect.failedChecks,
						effect.retired,
					);
					enter(effect, carried);
					continue;
				}
				if (effect.kind === "request_continuation" && declaredTurn) continue;
				// Memory design 4.6 (MD14): on an unattended turn the stalled-turn nudge yields to the turn's pinned `finish`
				// round, which asks for the typed declaration instead of prose. Its firing rides that round's request. Where no
				// pinned round can go out (an attended turn, a spent round, locked tools, no `finish`), the nudge stands.
				if (
					effect.kind === "request_continuation" &&
					effect.message === STALLED_TURN_REQUEST_CONTINUATION_MESSAGE &&
					!declaredTurn &&
					!otherContinuation &&
					turnAllowsContinuation(state.currentTurnConstraints) &&
					pinFinishRound?.() === true
				) {
					const firingId = firings.get(effect);
					yieldedToFinish = firingId ?? "";
					if (firingId !== undefined) armed.add(firingId);
					enter(effect, true);
					continue;
				}
				if (effect.kind === "request_continuation" && turnAllowsContinuation(state.currentTurnConstraints)) {
					// A locked request cannot call the tool a nudge asks for: a plan close
					// here reasoned over that conflict for 131k tokens until max_tokens.
					if (effect.toolFree === true || !(state.synthesisToolLock || state.toolBudgetLock))
						enter(
							effect,
							applyRequestContinuation(
								effect.message,
								effect.note,
								effect.reserved,
								paired.has(effect.message),
								firings.get(effect),
							),
						);
					continue;
				}
				if (effect.kind === "notify_operator") notifyOperator(effect.message, effect.key);
			}
		};
		apply(effects);
		// The declared hooks run once, here where nothing carries the turn on; the pinned `finish` round only declares
		// what already ended. A hook that asks to continue keeps the turn going, so its end is still to come.
		if (!state.continuation.requested && agentRuntime.agent.hasQueuedMessages?.() !== true) {
			const declared = await runOwedHooks(effects);
			for (const [effect, firingId] of declared.firings) firings.set(effect, firingId);
			if (cutShort()) return false;
			apply(declared.effects);
			if (state.continuation.requested) scope.owedEnd = owed;
		}
		// The yielded firing is armed only for the pinned round: if a continuation was asked after all, that request is not
		// the round's, and the firing never enters it.
		if (yieldedToFinish !== null && state.continuation.requested) {
			if (yieldedToFinish !== "") {
				armed.delete(yieldedToFinish);
				entered.delete(yieldedToFinish);
			}
			yieldedToFinish = null;
		}
		// A declared turn, a locked request or a spent nudge left these firings nothing to carry.
		suppressUnentered(firings, entered);
		return yieldedToFinish !== null;
	};

	return { fireTurnEnd, endTurn };
}
