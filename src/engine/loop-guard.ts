// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Unified loop guard, packaged as a middleware hook registration.
 *
 * Both the orchestrator and worker registries register this single module on
 * `before_tool`, so there is exactly one observation seam and no double-count
 * hazard from separate interactive and worker guards. The registry feeds it
 * every tool-call attempt, including safety-blocked ones, via
 * `metadata.callFingerprint`.
 *
 * Parameterization covers both deployments: the orchestrator passes a bus
 * (LoopBlocked visibility) and the per-turn block budget; workers pass the
 * hard tool-call cap so a degenerate model cannot burn through a run by
 * spamming distinct calls. Operator visibility flows over the event bus only;
 * nothing here imports TUI code.
 */

import {
	resolveGuardrail,
	workerToolCallCapExceededReason,
	workerToolCallCapSynthesisReason,
} from "../core/guardrails.js";
import { EXPLORATION_TOOL_NAMES } from "../core/read-only-calls.js";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import type { LoopBlockedDisposition, LoopBlockedPayload } from "../core/telemetry/live-events.js";
import { stripDeadToolCallMarkup } from "../core/tool-call-markup.js";
import { isHarnessExtensionToolName, ToolNames } from "../core/tool-names.js";
import { effectiveToolCall } from "../core/tool-surface.js";
import type { AgentProduct } from "../domains/agents/spec.js";
import type { MiddlewareHookRegistration } from "../domains/middleware/runtime.js";
import type { MiddlewareEffect, MiddlewareHookInput } from "../domains/middleware/types.js";
import type { SafetyContract } from "../domains/safety/contract.js";
import { isGatewayChain } from "../tools/gateway-display.js";
import { gitCallIdentity } from "../tools/git-inspect.js";
import { resolveReadPath } from "../tools/path-utils.js";
import { resolveVerifyCall } from "../tools/verify/resolve.js";
import { createLoopGuardBudget } from "./loop-guard/budget.js";
import { createLoopGuardEvidence } from "./loop-guard/evidence.js";
import {
	bumpBoundedCounter,
	CONSECUTIVE_IDENTICAL_BLOCK_LIMIT,
	guardEventContext,
	LOOP_GUARD_TURN_LIMIT,
	LOOP_SYNTHESIS_BACKSTOP_DENIALS,
	NO_TURN_BUCKET,
	RESULT_STAGNATION_THRESHOLD,
	resultCarriesEvidence,
	SUCCEEDED_FINGERPRINT_LIMIT,
	WIDE_BATCH_DENIAL_FLOOR,
} from "./loop-guard/shared.js";
import { loopBlockBaseReason, stagnationBlockReason, synthesisBackstopReason } from "./loop-guard-reasons.js";
import { callIdentity, shellCommandOnlyReads, stagnationFingerprint } from "./loop-guard-repeat.js";
import { synthesisLockoutDirective } from "./loop-guard-synthesis.js";

export { stripDeadToolCallMarkup };

const LOOP_GUARD_REGISTRATION_ID = "guard.loop";

/**
 * Loop blocks tolerated per user turn before the turn is interrupted. Combined
 * with the detector's identical-call threshold, a runaway turn is bounded to a
 * few verbatim repeats (threshold-1 free calls plus this many blocked retries)
 * rather than spinning for tens of seconds before the stop lands.
 */
export const INTERACTIVE_LOOP_BLOCK_BUDGET = 3;

/**
 * Blocks of one call identity in a turn, consecutive or not, that lock the
 * turn's tools on the interactive surface. One block alone never locks: a
 * desk drive lost its last next_step to a single false block (WTF-P 0.8.3 A2).
 */
export const INTERACTIVE_SAME_CALL_BLOCK_LIMIT = 2;

/** A short worker run keeps the two-block bound it had before the interactive budget rose. */
const WORKER_LOOP_BLOCK_FLOOR = 2;

/** One loop block tolerated per this many admitted calls in a worker run. */
const WORKER_LOOP_BLOCK_CALLS_PER_BLOCK = 10;

/**
 * Loop blocks a worker run tolerates before it is locked to synthesis.
 *
 * A worker has no turns: it never sets a turnId, so every block it collects
 * lands in one bucket that lives for the whole run. Measuring that run-long
 * count against the interactive per-turn budget made the second verbatim
 * spiral anywhere in a ninety-call editing pass end the run, which is a
 * verdict about run length rather than about degeneracy. The detector still
 * blocks each spiral on the spot; this is the separate judgment that the run
 * as a whole is not converging, so it scales with how long the run is allowed
 * to be. The interactive budget stays the floor, so a short worker keeps
 * exactly the bound it has today.
 */
export function workerLoopBlockBudget(toolCalls: number): number {
	if (!Number.isSafeInteger(toolCalls) || toolCalls <= 0) return WORKER_LOOP_BLOCK_FLOOR;
	return Math.max(WORKER_LOOP_BLOCK_FLOOR, Math.ceil(toolCalls / WORKER_LOOP_BLOCK_CALLS_PER_BLOCK));
}

/**
 * Hard ceiling sits this many calls above the soft budget. Reaching it
 * interrupts the turn outright instead of merely nudging, bounding a model
 * that ignores the directive to a small number of blocked retries.
 */
const ORCH_TURN_TOOL_CALL_HARD_MARGIN = 15;

/** What an api 2 extension tool declared about its effect (A1); absent for every other tool. */
export interface DeclaredToolEffect {
	readOnly?: boolean;
	idempotent?: boolean;
}

/**
 * Whether an identical repeat of this call answers from the same state the
 * earlier copy read, by the classes A1 reads as making no change: a builtin
 * read-class tool, a bash command that only reads, a typed git inspection, or
 * an extension tool declared read-only or idempotent. A gateway call is judged
 * as the capability it runs. Anything else, such as a desk's `next_step`, may
 * answer the same arguments with a new state, so its later result is not a
 * fresh copy of the earlier one; the superseded stage never evicts it.
 */
export function callRepeatsAsRead(
	toolName: string,
	args: unknown,
	declared: (tool: string) => DeclaredToolEffect | undefined,
): boolean {
	const call = effectiveToolCall(toolName, args);
	if (call.toolName === ToolNames.Git) return call.args !== undefined && gitCallIdentity(call.args) !== null;
	if (EXPLORATION_TOOL_NAMES.has(call.toolName)) return true;
	if (call.toolName === ToolNames.Bash) return shellCommandOnlyReads(call.args?.command);
	if (!isHarnessExtensionToolName(call.toolName)) return false;
	const effect = declared(call.toolName);
	return effect?.readOnly === true || effect?.idempotent === true;
}

/** Soft/hard per-turn tool-call budget for the interactive orchestrator. */
export interface OrchTurnToolCallBudget {
	/** Calls a turn may make; the next attempt gets the re-plan refusal. */
	soft: number;
	/** Attempts a turn may make; the next one interrupts the turn. */
	hard: number;
}

export function readOrchTurnToolCallBudget(): OrchTurnToolCallBudget {
	const soft = resolveGuardrail("turnToolCallBudget");
	return { soft, hard: soft + ORCH_TURN_TOOL_CALL_HARD_MARGIN };
}

export interface CreateLoopGuardRegistrationOptions {
	safety: SafetyContract;
	/** Enables returned-read coverage only when the caller supplies its result-shaping cap; a getter reads a live cap. */
	readResultMaxBytes?: number | (() => number);
	/** Orchestrator only: LoopBlocked events for the interactive layer. */
	bus?: TelemetryHub;
	/** Loop blocks tolerated per turn before the block reason announces a stop. */
	turnBlockBudget?: number;
	/** Blocks of one call identity in a turn that reach the lockout before the block budget does. */
	sameCallBlockLimit?: number;
	/**
	 * Worker only: the run's estimated tool-call budget. It advises rather than
	 * stops: it sizes the refused-attempt bound, marks the registration as a
	 * worker's, and stands in for {@link toolCallSoftLimit} as the advisory
	 * threshold. Absent for the
	 * orchestrator, which has an operator who can intervene.
	 */
	toolCallCap?: number;
	/** Worker only: hard lifetime ceiling on observed attempts; absent leaves the run unbounded. */
	toolCallCeiling?: number;
	/**
	 * Worker only: attempts after which one tool result carries the advisory to
	 * reassess and finish. Tools stay available up to {@link toolCallCeiling}.
	 */
	toolCallSoftLimit?: number;
	/**
	 * Orchestrator only: soft/hard per-turn tool-call budget. Crossing the soft
	 * budget blocks this and every further call in the turn with a
	 * stop-and-summarize directive; the hard ceiling additionally interrupts
	 * the turn over the bus. Absent for workers, which rely on the lifetime
	 * {@link toolCallCeiling} instead.
	 */
	turnToolCallBudget?: OrchTurnToolCallBudget | (() => OrchTurnToolCallBudget);
	/**
	 * When the per-turn loop-block budget is exhausted, lock tool use for the
	 * rest of the turn instead of cancelling it outright. Every further call is
	 * denied with a synthesize-now directive so the model produces a final
	 * answer from what it already gathered; only a bounded backstop of extra
	 * denials ({@link LOOP_SYNTHESIS_BACKSTOP_DENIALS}) falls back to the hard
	 * stop. The orchestrator's stop rides the bus (LoopBlocked "stop" drives
	 * chat.cancel); workers have no bus and instead watch blocked tool-finish
	 * events for {@link isLoopGuardSynthesisBackstopReason} and abort the run,
	 * so a looping worker returns a synthesized report after a bounded number
	 * of denials rather than burning the lifetime {@link toolCallCeiling}.
	 */
	turnSynthesisLockout?: boolean;
	/**
	 * Invoked when a turn enters the synthesis lockout. Surfaces without a bus
	 * (workers) use it to flip their request-level tool-choice lock so the next
	 * model round is text-only; the orchestrator gets the same signal from the
	 * LoopBlocked "lockout" bus event instead.
	 */
	onSynthesisLockout?: () => void;
	now?: () => number;
}

interface LoopGuardRegistration extends MiddlewareHookRegistration {
	/** Read-only attempt counter for tests and telemetry. */
	callCount(): number;
	/**
	 * The footer's per-turn meter (FX-30): the guard's own calls for the turn it is judging against that turn's
	 * effective soft budget (width scale and template included), so a hand-over or a budget roll that starts a fresh
	 * guard turn shows as one. `settledSinceSubmit` is the autonomy window's count, zero right after a submit.
	 */
	turnMeter(settledSinceSubmit: number, fallbackBudget: number): { toolCalls: number; budget: number };
	/** The turn's parent-workspace mutation epoch, which the registry's denial memory keys on. */
	mutationEpoch(turnId: string): number;
}

export function createLoopGuardRegistration(options: CreateLoopGuardRegistrationOptions): LoopGuardRegistration {
	const budget = options.turnBlockBudget ?? INTERACTIVE_LOOP_BLOCK_BUDGET;
	const cap = options.toolCallCeiling;
	let advisoryEmitted = false;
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
	const unavailableChecks = new Map<string, string>();
	const turnBudget = createLoopGuardBudget(options);
	/**
	 * Calls this guard admitted, by turn and call id, until their result comes
	 * back. The registry judges a call again after an extension rewrites its
	 * input; that second pass checks the new arguments but is the same call, so
	 * it never spends the caps or the turn budget again (Astra r2-3).
	 */
	const admittedCalls = new Map<string, number>();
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
	const eofByTurn = new Map<string, { identity: string; streak: number }>();
	// Actual returned line coverage, not requested limits. File stamps retire old
	// coverage after external changes; successful writes/edits clear it as well.
	const readCoverage = new Map<string, { bytes: number; mtimeMs: number; ranges: Array<[number, number]> }>();
	const redundantReadsByTurn = new Map<string, number>();
	const evidence = createLoopGuardEvidence(() => {
		readCoverage.clear();
		redundantReadsByTurn.clear();
	});
	let count = 0;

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
		const priorFailure = evidence.priorFailure(identity);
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

	const readCoverageEffects = (input: MiddlewareHookInput): ReadonlyArray<MiddlewareEffect> => {
		const turnKey = input.turnId ?? NO_TURN_BUCKET;
		const reset = () => {
			redundantReadsByTurn.delete(turnKey);
			return [];
		};
		// Only a read that may have shown new lines ends a redundant run: a
		// grep between two rereads of one range is still a reread (X5). A
		// failed read showed nothing; an ok read this guard cannot measure may
		// have shown new lines, so it resets.
		if (input.toolName !== ToolNames.Read || input.metadata?.resultKind !== "ok") return [];
		const details = input.toolResultDetails;
		const file = details?.file as { bytes?: unknown; mtimeMs?: unknown } | undefined;
		const observation = details?.observation as
			| { tool?: unknown; unit?: unknown; format?: unknown; shownCount?: unknown; truncated?: unknown }
			| undefined;
		const path = input.toolArgs?.path;
		const offset = input.toolArgs?.offset ?? 1;
		const resultBytes = input.metadata?.resultBytes;
		// after_tool precedes the registry's final shaping pass. If that pass
		// could shorten the source, its pre-shaping line count is not evidence.
		// A getter that throws turns coverage off for this read, not the rest of after_tool.
		let shapingCap: number | undefined;
		try {
			shapingCap =
				typeof options.readResultMaxBytes === "function" ? options.readResultMaxBytes() : options.readResultMaxBytes;
		} catch {
			return reset();
		}
		const deliveredCap = Math.min(shapingCap ?? 0, resolveGuardrail("readMaxBytes"));
		if (
			!Number.isFinite(deliveredCap) ||
			deliveredCap <= 0 ||
			typeof resultBytes !== "number" ||
			!Number.isFinite(resultBytes) ||
			resultBytes > deliveredCap ||
			typeof path !== "string" ||
			input.toolArgs?.tail !== undefined ||
			typeof offset !== "number" ||
			!Number.isSafeInteger(offset) ||
			offset < 1 ||
			typeof file?.bytes !== "number" ||
			!Number.isFinite(file.bytes) ||
			typeof file.mtimeMs !== "number" ||
			!Number.isFinite(file.mtimeMs) ||
			details?.fileChange !== undefined ||
			observation?.tool !== ToolNames.Read ||
			observation.unit !== "lines" ||
			observation.format !== "text" ||
			typeof observation.shownCount !== "number" ||
			!Number.isSafeInteger(observation.shownCount) ||
			observation.shownCount <= 0
		)
			return reset();
		// A byte-truncated final line may only be a prefix. Conservatively exclude
		// the last line of any truncated window from previously observed coverage.
		const end = offset + observation.shownCount - 1;
		const coveredEnd = end - (observation.truncated === true ? 1 : 0);
		if (!Number.isSafeInteger(end)) return reset();
		// Use the same path resolution as read (including symlinks and aliases).
		// Numbered output is separate evidence: the first citation reread is useful.
		let canonicalPath: string;
		try {
			canonicalPath = resolveReadPath(path);
		} catch {
			return reset();
		}
		// A PDF page range or an archive member renders its own numbered lines, so
		// each is separate coverage, keyed as read normalizes them.
		const pages = input.toolArgs?.pages;
		const member = input.toolArgs?.member;
		const document = JSON.stringify([
			typeof pages === "string" && pages.trim().length > 0 ? pages : null,
			typeof member === "string" && member.length > 0 ? member : null,
		]);
		const key = `${turnKey}\0${canonicalPath}\0${input.toolArgs?.line_numbers === true}\0${document}`;
		let entry = readCoverage.get(key);
		if (!entry || entry.bytes !== file.bytes || entry.mtimeMs !== file.mtimeMs) {
			entry = { bytes: file.bytes, mtimeMs: file.mtimeMs, ranges: [] };
		}
		const redundant = entry.ranges.some(([start, stop]) => start <= offset && stop >= end);
		// Even a possibly partial one-line result is redundant when an earlier
		// complete read already covered that line. It need not add new coverage.
		const ranges: Array<[number, number]> = [...entry.ranges];
		if (coveredEnd >= offset) ranges.push([offset, coveredEnd]);
		ranges.sort((a, b) => a[0] - b[0]);
		entry.ranges = [];
		for (const range of ranges) {
			const last = entry.ranges.at(-1);
			if (last && range[0] <= last[1] + 1) last[1] = Math.max(last[1], range[1]);
			else entry.ranges.push(range);
		}
		// Forget excess evidence conservatively instead of retaining unbounded state.
		entry.ranges = entry.ranges.slice(-SUCCEEDED_FINGERPRINT_LIMIT);
		readCoverage.delete(key);
		if (readCoverage.size >= SUCCEEDED_FINGERPRINT_LIMIT) {
			const oldest = readCoverage.keys().next().value;
			if (oldest !== undefined) readCoverage.delete(oldest);
		}
		readCoverage.set(key, entry);
		if (!redundant) return reset();
		const streak = bumpBoundedCounter(redundantReadsByTurn, turnKey);
		if (streak < RESULT_STAGNATION_THRESHOLD || lockoutByTurn.has(turnKey)) return [];
		// The read already ran and remains successful. The threshold is an
		// annotation (DESIGN 3.5): it spends no loop block budget and cannot
		// lock the turn, and the count starts over once it fires. The text is
		// advice: wording a model can read as a block makes it report one (ACP-H5).
		redundantReadsByTurn.delete(turnKey);
		return [
			{
				kind: "annotate_tool_result",
				message: "These lines were already shown in this turn; reuse them unless the file changed.",
				severity: "warn",
			},
		];
	};

	// Read's typed EOF result proves that changing offsets cannot reveal more
	// content in this file version. Error strings contain offsets and therefore
	// cannot use the byte-identical successful-result detector.
	const readEofEffects = (input: MiddlewareHookInput): ReadonlyArray<MiddlewareEffect> => {
		const turnKey = input.turnId ?? NO_TURN_BUCKET;
		const details = input.toolResultDetails;
		const file = details?.file as { bytes?: unknown; mtimeMs?: unknown } | undefined;
		if (
			input.toolName !== ToolNames.Read ||
			input.metadata?.resultKind !== "error" ||
			details?.code !== "read_past_eof" ||
			typeof input.toolArgs?.path !== "string" ||
			typeof file?.bytes !== "number" ||
			!Number.isFinite(file.bytes) ||
			typeof file.mtimeMs !== "number" ||
			!Number.isFinite(file.mtimeMs) ||
			typeof details.totalLines !== "number" ||
			!Number.isSafeInteger(details.totalLines) ||
			details.totalLines < 0
		) {
			eofByTurn.delete(turnKey);
			return [];
		}
		let path: string;
		try {
			path = resolveReadPath(input.toolArgs.path);
		} catch {
			eofByTurn.delete(turnKey);
			return [];
		}
		const identity = JSON.stringify([path, file.bytes, file.mtimeMs, details.totalLines]);
		const previous = eofByTurn.get(turnKey);
		const streak = previous?.identity === identity ? previous.streak + 1 : 1;
		if (!eofByTurn.has(turnKey) && eofByTurn.size >= LOOP_GUARD_TURN_LIMIT) {
			const oldest = eofByTurn.keys().next().value;
			if (oldest !== undefined) eofByTurn.delete(oldest);
		}
		eofByTurn.set(turnKey, { identity, streak });
		if (streak < 2 || lockoutByTurn.has(turnKey)) return [];
		const reason = `loop detected: ${streak} consecutive reads went past the end of the same unchanged file. Changing offset or limit cannot reveal more content. Reuse the evidence already returned and synthesize the answer.`;
		return blockAsLoop(input, turnKey, ToolNames.Read, streak, reason, options.now?.() ?? Date.now()).map((effect) =>
			effect.kind === "block_tool"
				? { kind: "annotate_tool_result" as const, message: effect.reason, severity: "warn" as const }
				: effect,
		);
	};

	return {
		id: LOOP_GUARD_REGISTRATION_ID,
		description:
			"blocks repeated tool calls, enforces tool-call caps, and annotates substantial identical read results across distinct arguments",
		hooks: ["before_tool", "after_tool", "on_compaction"],
		evidence: "count:repeated-call@tool-args",
		callCount: () => count,
		turnMeter: turnBudget.turnMeter,
		mutationEpoch: evidence.mutationEpoch,
		evaluate(hookInput): ReadonlyArray<MiddlewareEffect> {
			if (hookInput.hook === "on_compaction") {
				// A fold removed results whose lines coverage counts as shown, so a
				// later reread is not redundant (X5). A recall only adds context, and
				// a superseded result leaves the later identical call's lines in place.
				const stage = hookInput.metadata?.stage;
				if (stage !== "working_set_recall" && stage !== "superseded") {
					readCoverage.clear();
					redundantReadsByTurn.clear();
				}
				return [];
			}
			// A nested invocation (the gateway calling the capability the model
			// asked for) is the same model call the outer gateway occurrence
			// already counted and fingerprinted. Counting it again would spend
			// the worker cap and the turn budget twice per gateway call, and its
			// inner fingerprint would never repeat across a model's retries the
			// outer one does not already show.
			// Harness work is independent of the model, so it cannot spend its budget or seed repeat history.
			if (hookInput.metadata?.nested === true || hookInput.metadata?.origin === "harness") return [];
			// Judge that outer op=call as the capability it runs. The coordinator
			// reaches monitor, bash and the search tools only this way, and the
			// collect exemption, size-only stagnation and mutation epochs key on
			// the capability and its own arguments. Unwrapping from arguments
			// alone keeps before_tool and after_tool fingerprints identical, and
			// the repeat fingerprint is re-derived the same way so the repeat
			// detector and the success memory share one identity (#F8). A bash call
			// is re-derived too, so a leading cd into its own directory drops (XR-9).
			const unwrapped = effectiveToolCall(hookInput.toolName ?? "", hookInput.toolArgs);
			const input: MiddlewareHookInput =
				unwrapped.viaGateway || unwrapped.toolName === ToolNames.Git || unwrapped.toolName === ToolNames.Bash
					? {
							...hookInput,
							toolName: unwrapped.toolName,
							toolArgs: unwrapped.args ?? {},
							...(typeof hookInput.metadata?.callFingerprint === "string"
								? {
										metadata: {
											...hookInput.metadata,
											callFingerprint: callIdentity(unwrapped.toolName, unwrapped.args),
										},
									}
								: {}),
						}
					: hookInput;
			if (input.hook === "after_tool" && isGatewayChain(hookInput.toolName ?? "", hookInput.toolArgs)) {
				// A chain's completion is aggregate bookkeeping. Each step already ran
				// its own after_tool as the capability it is, so the steps own the
				// progress signals (stagnation, identical-result streaks, read
				// coverage, EOF streaks, recovery and mutation epochs); letting the
				// aggregate record them would overwrite the streak its steps built,
				// which is how a wrapped grep escaped stagnation (#F4). The wrapper
				// keeps only its success memory for a verbatim repeat of the whole plan.
				evidence.recordSuccessfulResult(input);
				return [];
			}
			if (input.hook === "after_tool") {
				const turnKey = input.turnId ?? NO_TURN_BUCKET;
				turnBudget.markStepDone(input, turnKey);
				if (input.toolCallId !== undefined) admittedCalls.delete(`${turnKey}\0${input.toolCallId}`);
				turnBudget.clearStepInFlight(input, turnKey);
				const judgement = input.toolResultDetails?.judgement as { execution?: unknown } | undefined;
				if (
					options.toolCallCap !== undefined &&
					input.toolName === ToolNames.Verify &&
					judgement?.execution === "unavailable" &&
					// A runner that rejected its arguments runs with others, so only the entry's own startup failure locks it (L10).
					input.toolResultDetails?.usageError !== true
				) {
					for (const id of [input.toolResultDetails?.check, input.toolArgs?.check]) {
						if (typeof id === "string" && id.trim()) {
							unavailableChecks.set(
								`${turnKey}\0${id.trim()}`,
								typeof input.metadata?.errorMessage === "string" ? input.metadata.errorMessage : "runner unavailable",
							);
						}
					}
				}
				const blocked = lastBlockedCallByTurn.get(turnKey);
				// Any other call that ran breaks a run of identical blocks.
				if (
					input.toolName !== undefined &&
					identicalBlockStreakByTurn.get(turnKey)?.identity !== callIdentity(input.toolName, input.toolArgs)
				) {
					identicalBlockStreakByTurn.delete(turnKey);
				}
				const workspaceMutated = evidence.recordWorkspaceMutation(input);
				evidence.recordMonitorCollectProgress(input);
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
				evidence.recordSuccessfulResult(input);
				evidence.recordResultForStagnation(input);
				if (evidence.recordRepeatCredit(input)) evidence.clearStagnation(turnKey);
				const effects = [
					...evidence.crossArgumentResultEffects(input),
					...readCoverageEffects(input),
					...readEofEffects(input),
				];
				if (!advisoryEmitted && count >= (options.toolCallSoftLimit ?? options.toolCallCap ?? Infinity)) {
					advisoryEmitted = true;
					effects.push({
						kind: "annotate_tool_result",
						message: `Advisory tool estimate reached (${count} calls). Reassess remaining work and finish the assignment; tools remain available${options.toolCallCeiling !== undefined ? ` until the hard ceiling of ${options.toolCallCeiling} calls` : ""}. Explicit task requirements still apply.`,
						severity: "warn",
					});
				}
				return effects;
			}
			const now = options.now?.() ?? Date.now();
			const turnKey = input.turnId ?? NO_TURN_BUCKET;
			const callKey = input.toolCallId === undefined ? undefined : `${turnKey}\0${input.toolCallId}`;
			// A rewrite's second judgement: only the checks that read the arguments run again.
			const rejudge = callKey !== undefined && admittedCalls.has(callKey);
			// Every step of a chain is judged and charged as the capability it runs
			// (the gateway invokes each one with nested: false), so the wrapper is
			// not charged too: an N-step chain spends N units of the worker cap and
			// the turn budget, as N plain calls do, where charging the wrapper made
			// it N + 1 and ran chain-heavy turns into the soft budget (bt-14). The
			// wrapper still passes every lockout, the repeat detector for a verbatim
			// repeat of the whole plan, and the turn budget once that is spent, where
			// a refused wrapper is an attempt like any other refused call.
			const chainWrapper = isGatewayChain(hookInput.toolName ?? "", hookInput.toolArgs);
			const turnBudgetEffects = (): ReadonlyArray<MiddlewareEffect> =>
				turnBudget.turnBudgetEffects(hookInput, input, turnKey, now, rejudge, chainWrapper);
			const decide = (): ReadonlyArray<MiddlewareEffect> => {
				// DF-10: startup failures belong to the entry, not to its test arguments or cwd.
				let check = typeof input.toolArgs?.check === "string" ? input.toolArgs.check.trim() : "";
				let unavailable = input.toolName === ToolNames.Verify ? unavailableChecks.get(`${turnKey}\0${check}`) : undefined;
				if (input.toolName === ToolNames.Verify && check && unavailable === undefined && unavailableChecks.size > 0) {
					const resolution = resolveVerifyCall(process.cwd(), { ...input.toolArgs });
					if ("check" in resolution) {
						check = resolution.check.id;
						unavailable = unavailableChecks.get(`${turnKey}\0${check}`);
					}
				}
				if (unavailable !== undefined && capLockout === null && !lockoutByTurn.has(turnKey)) {
					return blockAsLoop(
						input,
						turnKey,
						ToolNames.Verify,
						2,
						`verify: unavailable '${check}' was already reported in this run. Rerunning this entry with other arguments or cwd cannot help; follow the previous error. Previous error: ${unavailable}`,
						now,
					);
				}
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

				const step = turnBudget.evaluateStepPolicy(input, turnKey, now);
				if (step !== null) return step;

				if (!rejudge && !chainWrapper) count += 1;
				if (cap !== undefined && count > cap) {
					// No tool body executes past the cap. With the synthesis lockout
					// wired the run is not aborted on the spot: the first crossing flips
					// the request-level tool lock (onSynthesisLockout) and directs the
					// model to answer from what it gathered; a model that keeps emitting
					// tool calls anyway reaches the bounded backstop, whose reason the
					// worker runtime recognizes and aborts on. Parallel calls crossing
					// the cap in one batch enter the lockout exactly once.
					if (!synthesisLockout) {
						return [{ kind: "block_tool", reason: workerToolCallCapExceededReason(cap), severity: "hard-block" }];
					}
					capLockout = {
						denials: 0,
						...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
					};
					options.onSynthesisLockout?.();
					return [{ kind: "block_tool", reason: workerToolCallCapSynthesisReason(cap), severity: "hard-block" }];
				}

				// Idempotent read-only polls may return the same cursor indefinitely.
				// They still spend the worker cap and the per-turn soft/hard budget.
				if (input.metadata?.repeatableRead === true) return turnBudgetEffects();

				// Identical-repeat detection runs BEFORE the volume budget so verbatim
				// retries of budget-blocked calls still reach the detector. Its tighter
				// interrupt (a couple of blocks per turn) is what ends the retry spiral
				// a weak model falls into once the budget starts rejecting calls;
				// checking the budget first starved the detector and let that spiral
				// churn all the way to the hard ceiling.
				const fingerprint = input.metadata?.callFingerprint;
				if (typeof fingerprint !== "string" || fingerprint.length === 0) {
					return turnBudgetEffects();
				}
				// The detector key is turn-scoped: its state lives for the whole
				// session, and the detector now retains the most recent attempts
				// regardless of age, so an unscoped key would let one identical call
				// per user turn (rerunning a build across turns) accumulate into a
				// false loop.
				// The epoch scopes repeats to "since the last parent-workspace
				// mutation": a live session repeated a batch of eleven read-only bash
				// calls five times, every one admitted, because the detector kept
				// only a 30 s window or the last four attempts and no batch ever
				// showed a third repeat inside either.
				const epoch = evidence.repeatEpoch(turnKey, callIdentity(input.toolName ?? "", input.toolArgs));
				// A successful collect that observed fewer pending runs restarts only
				// this collect call; other tools retain their normal repeat keys.
				const collectEpoch =
					input.toolName === ToolNames.Monitor && input.toolArgs?.mode === "collect"
						? evidence.collectEpoch(turnKey, input.toolArgs)
						: null;
				const credit =
					input.toolName !== undefined ? evidence.getRepeatCredit(turnKey, input.toolName, input.toolArgs) : undefined;
				const creditEpoch = credit?.epoch ?? 0;
				const repeatKey =
					collectEpoch === null
						? `${turnKey}|${epoch}|${creditEpoch}|${fingerprint}`
						: `${turnKey}|${epoch}|collect:${collectEpoch}|${fingerprint}`;
				// An extension tool declared neither read-only nor idempotent, such as
				// a desk's next_step, answers the same arguments with a new step, so a
				// verbatim repeat is not a loop. Stagnation and the turn budget still
				// bound it (F-C13).
				const repeatCandidate = !(
					input.toolName !== undefined &&
					isHarnessExtensionToolName(input.toolName) &&
					input.metadata?.toolReadOnly === false &&
					input.metadata?.toolIdempotent === false
				);
				const verdict = repeatCandidate ? options.safety.observeLoop(repeatKey, now) : null;
				if (verdict?.looping === true) {
					const tool = input.toolName ?? "unknown";
					const priorSuccesses = evidence.priorSuccessCount(fingerprint);
					return blockAsLoop(
						input,
						turnKey,
						tool,
						verdict.count,
						loopBlockBaseReason(
							tool,
							verdict.count,
							priorSuccesses,
							evidence.priorFailure(fingerprint),
							credit?.repeatedResult === true,
						),
						now,
						priorSuccesses > 0,
					);
				}

				// Stagnation detection: the incoming call has the same shape (size
				// args ignored) as a streak of calls whose results hashed identical.
				// The escalation cycle (limit: 10k -> 20k -> 50k -> 10k ...) varies
				// arguments enough to evade the verbatim detector while never
				// producing new information; block the attempt the streak proves
				// futile.
				const toolName = input.toolName;
				if (typeof toolName === "string" && toolName.length > 0) {
					const entry = evidence.stagnationEntry(turnKey);
					if (
						entry !== undefined &&
						entry.streak >= RESULT_STAGNATION_THRESHOLD - 1 &&
						entry.reducedFingerprint === stagnationFingerprint(toolName, input.toolArgs)
					) {
						return blockAsLoop(
							input,
							turnKey,
							toolName,
							entry.streak + 1,
							stagnationBlockReason(toolName, input.toolArgs, entry.streak),
							now,
						);
					}
				}
				return turnBudgetEffects();
			};
			const verdict = boundRunDenials(decide(), input);
			const admitted = !verdict.some((effect) => effect.kind === "block_tool");
			if (callKey !== undefined) {
				if (!admitted) admittedCalls.delete(callKey);
				else if (!rejudge) bumpBoundedCounter(admittedCalls, callKey, SUCCEEDED_FINGERPRINT_LIMIT);
			}
			turnBudget.markStepInFlight(input, turnKey, admitted);
			return verdict;
		},
	};
}

export function resolveDeliveryTools(
	allowedTools: ReadonlyArray<string> | ReadonlySet<string>,
	product?: AgentProduct,
): string[] {
	const candidates: string[] =
		product === "orientation" ? [ToolNames.Write, ToolNames.Edit, ToolNames.CodeNav] : [ToolNames.Write, ToolNames.Edit];
	if (allowedTools instanceof Set) {
		return candidates.filter((tool) => allowedTools.has(tool));
	}
	return candidates.filter((tool) => (allowedTools as ReadonlyArray<string>).includes(tool));
}
