// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolveTemplateCeiling, templateBudgetLimit } from "../../core/guardrails.js";
import type { ToolBudgetExceededPayload } from "../../core/telemetry/live-events.js";
import { ToolNames } from "../../core/tool-names.js";
import { effectiveToolCall } from "../../core/tool-surface.js";
import type { MiddlewareEffect, MiddlewareHookInput } from "../../domains/middleware/types.js";
import type { CreateLoopGuardRegistrationOptions, OrchTurnToolCallBudget } from "../loop-guard.js";
import { parallelStepReason, stepPolicyReason, turnBudgetRefusalTail } from "../loop-guard-reasons.js";
import {
	bumpBoundedCounter,
	FINISH_ATTEMPTS_PAST_BUDGET,
	guardEventContext,
	LOOP_GUARD_TURN_LIMIT,
	NO_TURN_BUCKET,
} from "./shared.js";

export function createLoopGuardBudget(options: CreateLoopGuardRegistrationOptions) {
	const callsByTurn = new Map<string, number>();
	/** Per turn: direct `finish` attempts admitted past a spent turn budget (CLI-P43). */
	const finishesPastBudgetByTurn = new Map<string, number>();
	/** Per turn: calls by effective tool (a gateway call counts as its capability), named in the budget refusal. */
	const callsByToolByTurn = new Map<string, Map<string, number>>();
	/**
	 * Per turn: the last parallel batch judged against the soft budget, the
	 * attempts made before it and whether it was refused whole. A batch that
	 * would cross the budget runs none of its calls, so the model never gets a
	 * partial batch it mistakes for finished work (CLI-H1).
	 */
	const budgetBatchByTurn = new Map<
		string,
		{ batch: string; size: number; spent: number; refused: boolean; announced: boolean }
	>();
	/**
	 * Per turn a continuation follows: the call or parallel batch that crossed the
	 * soft budget and was admitted as the turn's last, so the chat loop rolls the
	 * turn at its tool boundary (XR-6).
	 */
	const rolledBatchByTurn = new Map<string, string>();
	/** The turn and effective soft budget the latest budgeted call was judged against, for the footer meter (FX-30). */
	let latestTurnBudget: { key: string; soft: number } | undefined;
	/** Per turn under a step policy: its step tool succeeded ("done"), then a second call locked the turn ("locked"). */
	const stepByTurn = new Map<string, "done" | "locked">();
	/**
	 * Per turn under a step policy: the step-tool call the guard admitted and
	 * whose result has not come back, by its batch and call id. Success is only
	 * known after the call completes, so without this a second call in the same
	 * parallel batch passed admission too and both steps ran (WTF-P 0.8.3 C5).
	 */
	const stepInFlightByTurn = new Map<string, { batch?: string; call?: string }>();

	const emitBudgetEvent = (
		input: MiddlewareHookInput,
		turnBudget: OrchTurnToolCallBudget,
		callsThisTurn: number,
		interrupted: boolean,
		at: number,
		bound?: { template?: string; stepTool?: string; rolled?: true },
	): void => {
		const payload: ToolBudgetExceededPayload = {
			tool: input.toolName ?? "unknown",
			callsThisTurn,
			softBudget: turnBudget.soft,
			hardCeiling: turnBudget.hard,
			interrupted,
			at,
			...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
			...(bound?.template !== undefined ? { template: bound.template } : {}),
			...(bound?.stepTool !== undefined ? { stepTool: bound.stepTool } : {}),
			...(bound?.rolled === true ? { rolled: true as const } : {}),
		};
		options.bus?.emit("safety.tool_budget_exceeded", payload, guardEventContext(input));
	};

	/**
	 * The turn's budget under a prompt template's `budget.toolCalls`: the
	 * smaller of that value and the larger of the operator's budget and
	 * `safety.limits.templateToolCallsPerTurnMax`. Lowering always applies;
	 * raising applies up to that ceiling, and not at all without one. The hard
	 * ceiling keeps the operator's margin above the effective soft budget, so a
	 * template budget ends the turn exactly the way the operator's does
	 * (WTF-P 0.8.3 B4). `source` names the bound that applied, for refusal text.
	 */
	const resolveTurnBudget = (
		input: MiddlewareHookInput,
	): { budget: OrchTurnToolCallBudget; template?: string; source: string } | undefined => {
		const budgetSource = options.turnToolCallBudget;
		const configured = typeof budgetSource === "function" ? budgetSource() : budgetSource;
		if (configured === undefined) return undefined;
		// A wide-parallel route keeps the same number of rounds: the chat loop measures its calls per round and
		// passes the multiplier, 1 to 3 (`turn-budget-width.ts`). The ceiling keeps the operator's margin (CLI-P26).
		const width = input.metadata?.turnBudgetScale;
		const scale = typeof width === "number" && width > 1 ? width : 1;
		const scaledSoft = Math.round(configured.soft * scale);
		const operator =
			scaledSoft > configured.soft
				? { soft: scaledSoft, hard: scaledSoft + (configured.hard - configured.soft) }
				: configured;
		const widthNote =
			operator === configured
				? ""
				: `, safety.limits.chatToolCallsPerTurn ${configured.soft} scaled x${scale.toFixed(1)} for this route's measured calls per round`;
		const templateCalls = input.metadata?.templateToolCalls;
		if (typeof templateCalls !== "number" || !(templateCalls >= 1)) return { budget: operator, source: widthNote };
		const name = input.metadata?.templateName;
		const template = typeof name === "string" && name.length > 0 ? name : "unnamed";
		const ceiling = resolveTemplateCeiling("templateTurnToolCallCeiling");
		const { limit, bound } = templateBudgetLimit(templateCalls, operator.soft, ceiling);
		if (bound === "operator")
			return {
				budget: operator,
				source:
					templateCalls > operator.soft
						? `, safety.limits.chatToolCallsPerTurn; prompt template "${template}" asked for ${templateCalls} and safety.limits.templateToolCallsPerTurnMax is unset`
						: "",
			};
		const margin = operator.hard - operator.soft;
		return {
			budget: { soft: limit, hard: limit + margin },
			template,
			source:
				bound === "ceiling"
					? `, safety.limits.templateToolCallsPerTurnMax; prompt template "${template}" asked for ${templateCalls}`
					: limit > operator.soft
						? `, set by prompt template "${template}" budget.toolCalls, raised within safety.limits.templateToolCallsPerTurnMax ${ceiling}`
						: `, set by prompt template "${template}" budget.toolCalls`,
		};
	};

	/**
	 * The batch this call belongs to when the soft budget refuses it whole: a
	 * parallel response judged once, at its first call, by whether all of it
	 * fits the calls the turn has left. A batch wider than the whole budget
	 * can never fit a turn, so it keeps the per-call cut instead of being
	 * refused again in every continuation.
	 */
	const refusedBudgetBatch = (
		input: MiddlewareHookInput,
		turnKey: string,
		soft: number,
	): { size: number; spent: number; announced: boolean } | null => {
		const batch = input.correlationId;
		const size = input.metadata?.batchSize;
		if (batch === undefined || typeof size !== "number" || !(size > 1)) return null;
		let judged = budgetBatchByTurn.get(turnKey);
		if (judged?.batch !== batch) {
			const spent = callsByTurn.get(turnKey) ?? 0;
			while (!budgetBatchByTurn.has(turnKey) && budgetBatchByTurn.size >= LOOP_GUARD_TURN_LIMIT) {
				const oldest = budgetBatchByTurn.keys().next().value;
				if (typeof oldest !== "string") break;
				budgetBatchByTurn.delete(oldest);
			}
			judged = { batch, size, spent, refused: spent < soft && spent + size > soft && size <= soft, announced: false };
			budgetBatchByTurn.set(turnKey, judged);
		}
		return judged.refused ? judged : null;
	};

	const evaluateTurnBudget = (input: MiddlewareHookInput, now: number): ReadonlyArray<MiddlewareEffect> | null => {
		const resolved = resolveTurnBudget(input);
		if (resolved === undefined) return null;
		const turnBudget = resolved.budget;
		const bound = resolved.template === undefined ? undefined : { template: resolved.template };
		const source = resolved.source;
		const turnKey = input.turnId ?? NO_TURN_BUCKET;
		latestTurnBudget = { key: turnKey, soft: turnBudget.soft };
		// The chat loop says whether a turn this refusal ends continues without
		// the operator, as its settle path will decide (CLI-H1). Then the budget
		// rolls the turn instead of refusing a batch, so no whole-batch judgment.
		const continues = input.metadata?.turnBudgetContinues === true;
		const refusedBatch = continues ? null : refusedBudgetBatch(input, turnKey, turnBudget.soft);
		const callsThisTurn = bumpBoundedCounter(callsByTurn, turnKey);
		let byTool = callsByToolByTurn.get(turnKey);
		if (byTool === undefined) {
			while (callsByToolByTurn.size >= LOOP_GUARD_TURN_LIMIT) {
				const oldest = callsByToolByTurn.keys().next().value;
				if (typeof oldest !== "string") break;
				callsByToolByTurn.delete(oldest);
			}
			byTool = new Map();
			callsByToolByTurn.set(turnKey, byTool);
		}
		const effectiveTool = effectiveToolCall(input.toolName ?? "unknown", input.toolArgs).toolName;
		byTool.set(effectiveTool, (byTool.get(effectiveTool) ?? 0) + 1);
		// `callsThisTurn` counts attempts, this one included. A soft budget of N
		// admits N calls, so attempt N + 1 is the first refusal; counting the
		// pending attempt as spent refused the Nth call and a budget of one ran
		// nothing (Astra r6-4). The stop keeps its margin: hard - soft refused
		// attempts, then attempt hard + 1 ends the turn.
		const firstRefusal = turnBudget.soft + 1;
		const stopAttempt = turnBudget.hard + 1;
		if (continues && callsThisTurn >= firstRefusal) {
			// Silent roll (XR-6): a continuation follows with a fresh budget, so the
			// call that crosses the budget runs, with every sibling of its parallel
			// batch, and the chat loop ends the turn at the batch's tool boundary
			// without asking the model for a progress note nobody reads.
			const batch = input.correlationId ?? `attempt:${callsThisTurn}`;
			const rolled = rolledBatchByTurn.get(turnKey);
			if (rolled === undefined) {
				while (rolledBatchByTurn.size >= LOOP_GUARD_TURN_LIMIT) {
					const oldest = rolledBatchByTurn.keys().next().value;
					if (typeof oldest !== "string") break;
					rolledBatchByTurn.delete(oldest);
				}
				rolledBatchByTurn.set(turnKey, batch);
				emitBudgetEvent(input, turnBudget, callsThisTurn, false, now, { ...bound, rolled: true });
				return null;
			}
			if (rolled === batch) return null;
		}
		if (refusedBatch !== null) {
			// The whole batch is refused, its siblings included. It counts as the
			// turn's first refusal attempt and its siblings as nothing more: they
			// were emitted before the model saw any refusal, so they never bring a
			// later call nearer the hard ceiling than one refused call would.
			callsByTurn.set(turnKey, firstRefusal);
			if (!refusedBatch.announced) {
				refusedBatch.announced = true;
				emitBudgetEvent(input, turnBudget, refusedBatch.spent + refusedBatch.size, false, now, bound);
			}
			return [
				{
					kind: "block_tool",
					reason:
						`tool-call budget: this parallel batch of ${refusedBatch.size} tool calls would take the turn past its soft budget ` +
						`of ${turnBudget.soft} (${refusedBatch.spent} made${source}), so no call in the batch ran. ` +
						turnBudgetRefusalTail(continues, byTool),
					severity: "hard-block",
				},
			];
		}
		if (callsThisTurn >= stopAttempt) {
			// Hard ceiling: interrupt the turn the same way the block budget does.
			// The bus event drives chat.cancel() in the interactive layer; the
			// block effect makes the in-flight attempt fail with the same reason.
			if (callsThisTurn === stopAttempt) emitBudgetEvent(input, turnBudget, callsThisTurn, true, now, bound);
			return [
				{
					kind: "block_tool",
					reason:
						`tool-call budget exhausted: ${callsThisTurn} tool-call attempts in this turn passed the hard ceiling ` +
						`(${turnBudget.hard}${source}); the turn is being stopped. Summarize what you found and end your reply.`,
					severity: "hard-block",
				},
			];
		}
		if (callsThisTurn >= firstRefusal) {
			// Soft budget: block this attempt and every further one this turn.
			// The directive must say so plainly — an earlier wording implied a
			// narrower call could still succeed, which sent even compliant
			// models into a retry spiral because no call after the crossing can
			// ever run. The operator sees one warn notice per turn (the first
			// crossing); the model keeps getting the directive on every further
			// over-budget attempt so it cannot quietly resume spraying calls.
			if (callsThisTurn === firstRefusal) emitBudgetEvent(input, turnBudget, callsThisTurn, false, now, bound);
			return [
				{
					kind: "block_tool",
					reason:
						`tool-call budget: this turn has made its ${turnBudget.soft} tool calls (soft budget ${turnBudget.soft}${source}), so this call did not run. ` +
						turnBudgetRefusalTail(continues, byTool),
					severity: "hard-block",
				},
			];
		}
		return null;
	};

	/**
	 * A step-policy turn after its step tool succeeded: a second call to it,
	 * and every call after that, is refused with the step text. The first
	 * refusal locks tools for the turn (`lock_tools`, a text-only round that
	 * keeps the prompt prefix and tool schemas) and raises the tool-budget lock,
	 * so a yolo turn continues into a fresh turn that runs the next step. The
	 * call still counts toward the turn budget, whose hard ceiling stays the
	 * backstop for a model that keeps calling (WTF-P 0.8.3 C5).
	 */
	const evaluateStepPolicy = (
		input: MiddlewareHookInput,
		turnKey: string,
		now: number,
	): ReadonlyArray<MiddlewareEffect> | null => {
		const stepTool = input.metadata?.templateStepTool;
		const step = stepByTurn.get(turnKey);
		const template = typeof input.metadata?.templateName === "string" ? input.metadata.templateName : undefined;
		if (typeof stepTool === "string" && step === undefined && input.toolName === stepTool) {
			// A call admitted in another batch whose result never came back was refused
			// by a later guard; only a sibling of the same batch, or a call with no batch
			// to tell them apart, is still running.
			// The admitted call itself, judged again after a rewrite, is not its own sibling.
			const admitted = stepInFlightByTurn.get(turnKey);
			if (admitted !== undefined && admitted.call !== undefined && admitted.call === input.toolCallId) return null;
			if (admitted !== undefined && (admitted.batch === undefined || admitted.batch === input.correlationId))
				return [{ kind: "block_tool", reason: parallelStepReason(stepTool, template), severity: "hard-block" }];
			return null;
		}
		if (typeof stepTool !== "string" || step === undefined || (step === "done" && input.toolName !== stepTool))
			return null;
		const refusal: MiddlewareEffect = {
			kind: "block_tool",
			reason: stepPolicyReason(stepTool, template),
			severity: "hard-block",
		};
		const budgetBlock = evaluateTurnBudget(input, now);
		if (step === "locked") return budgetBlock ?? [refusal];
		stepByTurn.set(turnKey, "locked");
		if (budgetBlock === null) {
			const calls = callsByTurn.get(turnKey) ?? 1;
			const hard = resolveTurnBudget(input)?.budget.hard ?? calls;
			emitBudgetEvent(input, { soft: calls, hard }, calls, false, now, {
				...(template !== undefined ? { template } : {}),
				stepTool,
			});
		}
		return [...(budgetBlock ?? [refusal]), { kind: "lock_tools" }];
	};

	const turnBudgetEffects = (
		hookInput: MiddlewareHookInput,
		input: MiddlewareHookInput,
		turnKey: string,
		now: number,
		rejudge: boolean,
		chainWrapper: boolean,
	): ReadonlyArray<MiddlewareEffect> => {
		if (rejudge) return [];
		// A run that spent its turn's calls can still declare how it ended: a direct `finish` called alone past the soft
		// budget or the hard ceiling runs and spends nothing, at most FINISH_ATTEMPTS_PAST_BUDGET times a turn, so an
		// invalid or varying declaration cannot spin. A gateway-wrapped finish cannot run, and a finish in a wider
		// batch would end the turn over its refused siblings, so both count as any call does; the repeat and
		// stagnation detectors still see every attempt (CLI-P43).
		const batched = typeof input.metadata?.batchSize === "number" && input.metadata.batchSize > 1;
		if (hookInput.toolName === ToolNames.Finish && !batched) {
			const soft = resolveTurnBudget(input)?.budget.soft;
			const spent = callsByTurn.get(turnKey) ?? 0;
			if (
				soft !== undefined &&
				spent >= soft &&
				(finishesPastBudgetByTurn.get(turnKey) ?? 0) < FINISH_ATTEMPTS_PAST_BUDGET
			) {
				bumpBoundedCounter(finishesPastBudgetByTurn, turnKey);
				return [];
			}
		}
		if (chainWrapper) {
			const soft = resolveTurnBudget(input)?.budget.soft;
			if (
				soft === undefined ||
				((callsByTurn.get(turnKey) ?? 0) < soft && refusedBudgetBatch(input, turnKey, soft) === null)
			)
				return [];
		}
		return evaluateTurnBudget(input, now) ?? [];
	};

	const markStepDone = (input: MiddlewareHookInput, turnKey: string): void => {
		if (
			typeof input.metadata?.templateStepTool === "string" &&
			input.toolName === input.metadata.templateStepTool &&
			input.metadata.resultKind === "ok" &&
			!stepByTurn.has(turnKey)
		) {
			while (stepByTurn.size >= LOOP_GUARD_TURN_LIMIT) {
				const oldest = stepByTurn.keys().next().value;
				if (typeof oldest !== "string") break;
				stepByTurn.delete(oldest);
			}
			stepByTurn.set(turnKey, "done");
		}
	};

	const clearStepInFlight = (input: MiddlewareHookInput, turnKey: string): void => {
		const inFlight = stepInFlightByTurn.get(turnKey);
		if (
			inFlight !== undefined &&
			input.toolName === input.metadata?.templateStepTool &&
			inFlight.call === input.toolCallId
		)
			stepInFlightByTurn.delete(turnKey);
	};

	const markStepInFlight = (input: MiddlewareHookInput, turnKey: string, admitted: boolean): void => {
		const stepTool = input.metadata?.templateStepTool;
		if (typeof stepTool === "string" && input.toolName === stepTool && !stepByTurn.has(turnKey) && admitted) {
			while (!stepInFlightByTurn.has(turnKey) && stepInFlightByTurn.size >= LOOP_GUARD_TURN_LIMIT) {
				const oldest = stepInFlightByTurn.keys().next().value;
				if (typeof oldest !== "string") break;
				stepInFlightByTurn.delete(oldest);
			}
			stepInFlightByTurn.set(turnKey, {
				...(input.correlationId !== undefined ? { batch: input.correlationId } : {}),
				...(input.toolCallId !== undefined ? { call: input.toolCallId } : {}),
			});
		}
	};

	const turnMeter = (settledSinceSubmit: number, fallbackBudget: number): { toolCalls: number; budget: number } => {
		// A fresh submit has settled nothing yet and the guard still holds the last turn: show the new turn at zero.
		if (latestTurnBudget === undefined || settledSinceSubmit === 0) {
			return { toolCalls: settledSinceSubmit, budget: latestTurnBudget?.soft ?? fallbackBudget };
		}
		return { toolCalls: callsByTurn.get(latestTurnBudget.key) ?? 0, budget: latestTurnBudget.soft };
	};

	return {
		evaluateStepPolicy,
		turnBudgetEffects,
		markStepDone,
		clearStepInFlight,
		markStepInFlight,
		turnMeter,
	};
}
