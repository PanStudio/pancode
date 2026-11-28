// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { workerToolCallCapExceededReason, workerToolCallCapSynthesisReason } from "../../core/guardrails.js";
import type { LoopBlockedDisposition, LoopBlockedPayload } from "../../core/telemetry/live-events.js";
import { ToolNames } from "../../core/tool-names.js";
import type { MiddlewareEffect, MiddlewareHookInput } from "../../domains/middleware/types.js";
import type { CreateLoopGuardRegistrationOptions } from "../loop-guard.js";
import { synthesisBackstopReason } from "../loop-guard-reasons.js";
import { callIdentity } from "../loop-guard-repeat.js";
import { synthesisLockoutDirective } from "../loop-guard-synthesis.js";
import {
	bumpBoundedCounter,
	CONSECUTIVE_IDENTICAL_BLOCK_LIMIT,
	guardEventContext,
	LOOP_GUARD_TURN_LIMIT,
	LOOP_SYNTHESIS_BACKSTOP_DENIALS,
	resultCarriesEvidence,
	SUCCEEDED_FINGERPRINT_LIMIT,
	WIDE_BATCH_DENIAL_FLOOR,
} from "./shared.js";

export function createLoopGuardLockout(
	options: CreateLoopGuardRegistrationOptions,
	defaultBudget: number,
	priorFailureFor: (identity: string) => string | undefined,
) {
	const budget = options.turnBlockBudget ?? defaultBudget;
	const cap = options.toolCallCeiling;
	const synthesisLockout = options.turnSynthesisLockout === true;
	/**
	 * Run-level bound on refused attempts, counted per call and blind to
	 * correlation. Every other bound here is per model round, which is correct
	 * for steering a model that keeps answering with tool calls but assumes a
	 * round is a handful of them. A degenerate local model emits one response
	 * whose parsed tool calls number in the hundreds, and every one of those
	 * siblings shares a correlation id, so the per-round bounds see a single
	 * denial while the batch drains. Charging refusals to the lifetime cap used
	 * to stop that by accident, at the cost of killing runs for obeying the
	 * guard. This is the same bound stated directly: a run may be refused as
	 * many calls as it was allowed to execute, and past that it is degenerate
	 * and ends on the backstop the worker already aborts on. The orchestrator
	 * has no cap and no bound here; it has an operator instead.
	 */
	let deniedAttempts = 0;
	const denialBudget =
		options.toolCallCap === undefined ? undefined : Math.max(options.toolCallCap, WIDE_BATCH_DENIAL_FLOOR);
	const boundRunDenials = (
		effects: ReadonlyArray<MiddlewareEffect>,
		input: MiddlewareHookInput,
	): ReadonlyArray<MiddlewareEffect> => {
		if (denialBudget === undefined || !effects.some((effect) => effect.kind === "block_tool")) return effects;
		deniedAttempts += 1;
		if (deniedAttempts <= denialBudget) return effects;
		return [{ kind: "block_tool", reason: synthesisBackstopReason(input.toolName ?? "unknown"), severity: "hard-block" }];
	};
	const blocksByTurn = new Map<string, number>();
	const lastBlockedCallByTurn = new Map<string, string>();
	/** Per turn: the call blocked last and how many times in a row it was blocked. */
	const identicalBlockStreakByTurn = new Map<string, { identity: string; count: number }>();
	/**
	 * Turns whose tool use is locked to synthesis after reaching the block
	 * budget. Key present means locked; the value carries the block that tripped
	 * the lockout (so the backstop's stop message names the looping tool) plus a
	 * running count of denials since the lockout for the backstop threshold.
	 */
	const lockoutByTurn = new Map<
		string,
		{
			tool: string;
			repeatCount: number;
			blocksThisTurn: number;
			denials: number;
			correlationId?: string;
			/** The batch holding the turn's first block, whose other calls the lockout never refuses. */
			exemptBatch?: string;
		}
	>();
	/** Per turn: the model round (correlation id) of the first block since the last recovery. */
	const firstBlockBatchByTurn = new Map<string, string>();
	/** Per turn: blocks by call identity, consecutive or not. */
	const blocksByIdentityByTurn = new Map<string, Map<string, number>>();
	/**
	 * Lifetime-cap synthesis lockout (workers). Entered exactly once when the
	 * observed attempt count crosses the cap while the synthesis lockout is
	 * wired, however many parallel calls cross it in the same batch; further
	 * attempts count denials toward the same bounded backstop the loop lockout
	 * uses. Null until the cap is crossed; without the lockout the cap keeps
	 * its original immediate-abort reason.
	 */
	let capLockout: { denials: number; correlationId?: string } | null = null;

	const bumpTurnBlocks = (turnId: string): number => bumpBoundedCounter(blocksByTurn, turnId);

	const enterLockout = (
		input: MiddlewareHookInput,
		turnKey: string,
		state: { tool: string; repeatCount: number; blocksThisTurn: number },
	): void => {
		if (!lockoutByTurn.has(turnKey)) {
			while (lockoutByTurn.size >= LOOP_GUARD_TURN_LIMIT) {
				const oldest = lockoutByTurn.keys().next().value;
				if (typeof oldest !== "string") break;
				lockoutByTurn.delete(oldest);
			}
		}
		const firstBatch = firstBlockBatchByTurn.get(turnKey);
		lockoutByTurn.set(turnKey, {
			...state,
			denials: 0,
			...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
			...(firstBatch !== undefined && firstBatch === input.correlationId ? { exemptBatch: firstBatch } : {}),
		});
	};

	/**
	 * Count non-compliance by provider/model round, not by sibling tool call.
	 * Parallel calls share correlationId; only the first call from a new round
	 * spends one denial. Calls without correlation are bounded per call.
	 */
	const reachesLockoutBackstop = (
		state: { denials: number; correlationId?: string },
		input: MiddlewareHookInput,
	): boolean => {
		if (input.correlationId !== undefined && state.correlationId === input.correlationId) return false;
		state.denials += 1;
		if (input.correlationId !== undefined) state.correlationId = input.correlationId;
		else delete state.correlationId;
		return state.denials > LOOP_SYNTHESIS_BACKSTOP_DENIALS;
	};

	const emitLoopBlocked = (
		input: MiddlewareHookInput,
		info: {
			tool: string;
			repeatCount: number;
			blocksThisTurn: number;
			disposition: LoopBlockedDisposition;
			priorFailure?: string;
		},
		at: number,
	): void => {
		const payload: LoopBlockedPayload = {
			tool: info.tool,
			repeatCount: info.repeatCount,
			blocksThisTurn: info.blocksThisTurn,
			budget,
			interrupted: info.disposition === "stop",
			disposition: info.disposition,
			...(info.priorFailure !== undefined ? { priorFailure: info.priorFailure } : {}),
			at,
			...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
		};
		options.bus?.emit("safety.loop_blocked", payload, guardEventContext(input));
	};

	// Shared loop-block machinery for both detectors: bump the turn's block
	// count, enter the synthesis lockout at the budget, and emit visibility.
	const blockAsLoop = (
		input: MiddlewareHookInput,
		turnKey: string,
		tool: string,
		repeatCount: number,
		baseReason: string,
		now: number,
		/** The identical call already succeeded this run; see `block_tool.redundantRepeat`. */
		redundantRepeat = false,
	): ReadonlyArray<MiddlewareEffect> => {
		const marker = redundantRepeat ? ({ redundantRepeat: true } as const) : {};
		if (!lastBlockedCallByTurn.has(turnKey) && lastBlockedCallByTurn.size >= LOOP_GUARD_TURN_LIMIT) {
			const oldest = lastBlockedCallByTurn.keys().next().value;
			if (oldest !== undefined) lastBlockedCallByTurn.delete(oldest);
		}
		const identity = callIdentity(tool, input.toolArgs);
		lastBlockedCallByTurn.set(turnKey, identity);
		const previous = identicalBlockStreakByTurn.get(turnKey);
		const streak = previous?.identity === identity ? previous.count + 1 : 1;
		if (previous === undefined && identicalBlockStreakByTurn.size >= LOOP_GUARD_TURN_LIMIT) {
			const oldest = identicalBlockStreakByTurn.keys().next().value;
			if (oldest !== undefined) identicalBlockStreakByTurn.delete(oldest);
		}
		identicalBlockStreakByTurn.set(turnKey, { identity, count: streak });
		const blocksThisTurn = bumpTurnBlocks(turnKey);
		if (blocksThisTurn === 1) {
			if (input.correlationId !== undefined) {
				if (!firstBlockBatchByTurn.has(turnKey) && firstBlockBatchByTurn.size >= LOOP_GUARD_TURN_LIMIT) {
					const oldest = firstBlockBatchByTurn.keys().next().value;
					if (oldest !== undefined) firstBlockBatchByTurn.delete(oldest);
				}
				firstBlockBatchByTurn.set(turnKey, input.correlationId);
			} else firstBlockBatchByTurn.delete(turnKey);
		}
		let byIdentity = blocksByIdentityByTurn.get(turnKey);
		if (byIdentity === undefined) {
			while (blocksByIdentityByTurn.size >= LOOP_GUARD_TURN_LIMIT) {
				const oldest = blocksByIdentityByTurn.keys().next().value;
				if (typeof oldest !== "string") break;
				blocksByIdentityByTurn.delete(oldest);
			}
			byIdentity = new Map();
			blocksByIdentityByTurn.set(turnKey, byIdentity);
		}
		const sameCallBlocks = bumpBoundedCounter(byIdentity, identity, SUCCEEDED_FINGERPRINT_LIMIT);
		const reachedBudget =
			blocksThisTurn >= budget ||
			streak >= CONSECUTIVE_IDENTICAL_BLOCK_LIMIT ||
			(options.sameCallBlockLimit !== undefined && sameCallBlocks >= options.sameCallBlockLimit);
		const priorFailure = priorFailureFor(identity);
		const failed = priorFailure !== undefined ? { priorFailure } : {};
		// Budget reached with the synthesis lockout wired: enter the lockout
		// instead of stopping the turn. The block reason becomes the
		// synthesize-now directive; the LoopBlocked event carries "lockout"
		// (not "stop") so no surface cancels — the model gets its one bounded
		// chance to answer from what it gathered.
		if (synthesisLockout && reachedBudget) {
			enterLockout(input, turnKey, { tool, repeatCount, blocksThisTurn });
			options.onSynthesisLockout?.();
			emitLoopBlocked(input, { tool, repeatCount, blocksThisTurn, disposition: "lockout", ...failed }, now);
			return [
				{
					kind: "block_tool",
					reason: synthesisLockoutDirective(priorFailure),
					severity: "hard-block",
					...marker,
				},
			];
		}
		// Below budget, or a surface without the lockout (workers): the
		// existing per-block behavior. Reaching the budget without a lockout
		// still stops the turn with the "being stopped" reason.
		emitLoopBlocked(
			input,
			{ tool, repeatCount, blocksThisTurn, disposition: reachedBudget ? "stop" : "block", ...failed },
			now,
		);
		const reason = reachedBudget
			? `${baseReason} Loop budget exhausted (${blocksThisTurn} blocks this turn); the agent is being stopped.`
			: baseReason;
		return [{ kind: "block_tool", reason, severity: "hard-block", ...marker }];
	};

	const resetIdenticalBlockStreak = (input: MiddlewareHookInput, turnKey: string): void => {
		// Any other call that ran breaks a run of identical blocks.
		if (
			input.toolName !== undefined &&
			identicalBlockStreakByTurn.get(turnKey)?.identity !== callIdentity(input.toolName, input.toolArgs)
		) {
			identicalBlockStreakByTurn.delete(turnKey);
		}
	};

	const recordRecovery = (input: MiddlewareHookInput, turnKey: string, workspaceMutated: boolean): void => {
		const blocked = lastBlockedCallByTurn.get(turnKey);
		if (
			blocked !== undefined &&
			(workspaceMutated || (input.metadata?.resultKind === "ok" && resultCarriesEvidence(input.toolResultDetails))) &&
			input.toolResultDetails?.unchanged !== true &&
			input.toolName !== undefined &&
			input.toolName !== ToolNames.Read &&
			callIdentity(input.toolName, input.toolArgs) !== blocked
		) {
			// A different productive call is evidence of recovery; give the
			// model another chance before a turn-wide synthesis lockout.
			blocksByTurn.delete(turnKey);
			lastBlockedCallByTurn.delete(turnKey);
		}
	};

	const checkCapLockout = (input: MiddlewareHookInput, rejudge: boolean): ReadonlyArray<MiddlewareEffect> | null => {
		// Once a synthesis phase begins, sibling calls from the already-emitted
		// parallel batch are denied without consuming the lifetime cap or the
		// per-round non-compliance backstop.
		if (capLockout !== null && cap !== undefined && !rejudge) {
			if (reachesLockoutBackstop(capLockout, input)) {
				return [
					{ kind: "block_tool", reason: synthesisBackstopReason(input.toolName ?? "unknown"), severity: "hard-block" },
				];
			}
			return [{ kind: "block_tool", reason: workerToolCallCapSynthesisReason(cap), severity: "hard-block" }];
		}
		return null;
	};

	const checkTurnLockout = (
		input: MiddlewareHookInput,
		turnKey: string,
		now: number,
		rejudge: boolean,
	): ReadonlyArray<MiddlewareEffect> | null => {
		// Synthesis lockout after repeated calls. Check before counting the
		// attempt so a wide parallel batch cannot turn a graceful lock into a
		// lifetime-cap failure before the model gets its synthesis round.
		const lockout = synthesisLockout && !rejudge ? lockoutByTurn.get(turnKey) : undefined;
		// The other calls of the batch that held the turn's first block were
		// emitted before the model saw any block; refusing them all for one
		// sibling's repeat lost a drive's final next_step (WTF-P 0.8.3 A2).
		const exemptSibling = lockout?.exemptBatch !== undefined && input.correlationId === lockout.exemptBatch;
		if (lockout !== undefined && !exemptSibling) {
			if (reachesLockoutBackstop(lockout, input)) {
				emitLoopBlocked(
					input,
					{
						tool: lockout.tool,
						repeatCount: lockout.repeatCount,
						blocksThisTurn: lockout.blocksThisTurn,
						disposition: "stop",
					},
					now,
				);
				return [{ kind: "block_tool", reason: synthesisBackstopReason(lockout.tool), severity: "hard-block" }];
			}
			return [{ kind: "block_tool", reason: synthesisLockoutDirective(), severity: "hard-block" }];
		}
		return null;
	};

	const handleCapExceeded = (input: MiddlewareHookInput, exceededCap: number): ReadonlyArray<MiddlewareEffect> => {
		// No tool body executes past the cap. With the synthesis lockout
		// wired the run is not aborted on the spot: the first crossing flips
		// the request-level tool lock (onSynthesisLockout) and directs the
		// model to answer from what it gathered; a model that keeps emitting
		// tool calls anyway reaches the bounded backstop, whose reason the
		// worker runtime recognizes and aborts on. Parallel calls crossing
		// the cap in one batch enter the lockout exactly once.
		if (!synthesisLockout) {
			return [{ kind: "block_tool", reason: workerToolCallCapExceededReason(exceededCap), severity: "hard-block" }];
		}
		capLockout = {
			denials: 0,
			...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
		};
		options.onSynthesisLockout?.();
		return [{ kind: "block_tool", reason: workerToolCallCapSynthesisReason(exceededCap), severity: "hard-block" }];
	};

	return {
		boundRunDenials,
		blockAsLoop,
		isTurnLockedOut: (turnKey: string) => lockoutByTurn.has(turnKey),
		isCapLockedOut: () => capLockout !== null,
		resetIdenticalBlockStreak,
		recordRecovery,
		checkCapLockout,
		checkTurnLockout,
		handleCapExceeded,
	};
}
