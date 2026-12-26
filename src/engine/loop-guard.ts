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

import { gitCallIdentity } from "../core/git-inspect.js";
import { resolveGuardrail } from "../core/guardrails.js";
import { EXPLORATION_TOOL_NAMES, shellCommandOnlyReads } from "../core/read-only-calls.js";
import { scanShellLike, shellCommandArguments, splitSegments } from "../core/shell-scan.js";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import { stripDeadToolCallMarkup } from "../core/tool-call-markup.js";
import { isHarnessExtensionToolName, ToolNames } from "../core/tool-names.js";
import { effectiveToolCall } from "../core/tool-surface.js";
import type { AgentProduct } from "../domains/agents/spec.js";
import type { MiddlewareHookRegistration } from "../domains/middleware/runtime.js";
import type { MiddlewareEffect, MiddlewareHookInput } from "../domains/middleware/types.js";
import type { SafetyContract } from "../domains/safety/contract.js";
import { isGatewayChain } from "../tools/gateway-display.js";
import { resolveVerifyCall } from "../tools/verify/resolve.js";
import { createLoopGuardBudget } from "./loop-guard/budget.js";
import { createLoopGuardEvidence } from "./loop-guard/evidence.js";
import { createLoopGuardLockout } from "./loop-guard/lockout.js";
import { createLoopGuardReadCoverage } from "./loop-guard/read-coverage.js";
import {
	bumpBoundedCounter,
	NO_TURN_BUCKET,
	RESULT_STAGNATION_THRESHOLD,
	SUCCEEDED_FINGERPRINT_LIMIT,
	setBoundedEntry,
} from "./loop-guard/shared.js";
import { loopBlockBaseReason, refusedArgumentsReason, stagnationBlockReason } from "./loop-guard-reasons.js";
import { callIdentity, stagnationFingerprint } from "./loop-guard-repeat.js";
import { argumentFaultOf, faultWithoutPlace } from "./tool-argument-refusal.js";

export { stripDeadToolCallMarkup };

const LOOP_GUARD_REGISTRATION_ID = "guard.loop";

/** Total identical calls admitted on one armed operator-repeat turn; the fourth still blocks. */
const OPERATOR_REPEAT_MAX_ATTEMPTS = 3;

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
interface DeclaredToolEffect {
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

/**
 * How many reads a read-class call makes: a bash command one per pipeline it runs, since a pipe only filters the one
 * read and a `cd` reads nothing; any other call one.
 */
export function callReadWidth(toolName: string, args: unknown): number {
	const call = effectiveToolCall(toolName, args);
	const command = call.args?.command;
	if (call.toolName !== ToolNames.Bash || typeof command !== "string") return 1;
	const pipelines = splitSegments(scanShellLike(command).filter((token) => !(token.operator && token.value === "|")));
	return Math.max(1, pipelines.filter((segment) => shellCommandArguments(segment)[0] !== "cd").length);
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
	 * denials (`LOOP_SYNTHESIS_BACKSTOP_DENIALS`) falls back to the hard
	 * stop. The orchestrator's stop rides the bus (LoopBlocked "stop" drives
	 * chat.cancel); workers have no bus and instead watch blocked tool-finish
	 * events for `isLoopGuardSynthesisBackstopReason` and abort the run,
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
	/**
	 * Arm or clear the one live operator-authored turn that asked for an extra
	 * identical attempt (three total; the fourth blocks). Cleared on turn
	 * settlement, cancel, or session reset; workers never call this.
	 */
	setOperatorRepeatTurn(turnId: string | null): void;
}

export function createLoopGuardRegistration(options: CreateLoopGuardRegistrationOptions): LoopGuardRegistration {
	const cap = options.toolCallCeiling;
	let advisoryEmitted = false;
	const unavailableChecks = new Map<string, string>();
	const turnBudget = createLoopGuardBudget(options);
	/**
	 * Calls this guard admitted, by turn and call id, until their result comes
	 * back. The registry judges a call again after an extension rewrites its
	 * input; that second pass checks the new arguments but is the same call, so
	 * it never spends the caps or the turn budget again (Astra r2-3).
	 */
	const admittedCalls = new Map<string, number>();
	/** Per turn and tool: calls whose arguments passed. Each starts that tool's refusals anew, so a repaired slip never adds up. */
	const passedCalls = new Map<string, number>();
	/**
	 * Per message and fault: the block its first refused call got, empty when it got none. The model wrote the message's
	 * other calls before it read that answer, so they get the same one and count neither as a repeat nor as a block.
	 */
	const faultBlocks = new Map<string, ReadonlyArray<MiddlewareEffect>>();
	let clearReadCoverage = () => {};
	const evidence = createLoopGuardEvidence(() => {
		clearReadCoverage();
	});
	const lockout = createLoopGuardLockout(options, INTERACTIVE_LOOP_BLOCK_BUDGET, evidence.priorFailure);
	const readCoverage = createLoopGuardReadCoverage(options, lockout);
	clearReadCoverage = readCoverage.clearReadCoverage;
	let operatorRepeatTurnId: string | null = null;
	let count = 0;

	return {
		id: LOOP_GUARD_REGISTRATION_ID,
		description:
			"blocks repeated tool calls, enforces tool-call caps, and annotates substantial identical read results across distinct arguments",
		hooks: ["before_tool", "after_tool", "on_compaction"],
		refusedCalls: true,
		evidence: "count:repeated-call@tool-args",
		callCount: () => count,
		turnMeter: turnBudget.turnMeter,
		mutationEpoch: evidence.mutationEpoch,
		setOperatorRepeatTurn: (turnId) => {
			operatorRepeatTurnId = turnId;
		},
		evaluate(hookInput): ReadonlyArray<MiddlewareEffect> {
			if (hookInput.hook === "on_compaction") {
				// A fold removed results whose lines coverage counts as shown, so a
				// later reread is not redundant (X5). A recall only adds context, and
				// a superseded result leaves the later identical call's lines in place.
				const stage = hookInput.metadata?.stage;
				if (stage !== "working_set_recall" && stage !== "superseded") {
					readCoverage.clearReadCoverage();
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
			const refusal = hookInput.metadata?.argumentFault;
			const argumentFault = typeof refusal === "string" ? argumentFaultOf(refusal) : undefined;
			const input: MiddlewareHookInput =
				// A call refused for its arguments is known by its fault: the model may change the values and keep the mistake.
				argumentFault !== undefined
					? { ...hookInput, toolArgs: { argumentFault: faultWithoutPlace(argumentFault) } }
					: unwrapped.viaGateway ||
							unwrapped.toolName === ToolNames.Git ||
							unwrapped.toolName === ToolNames.Bash ||
							unwrapped.toolName === ToolNames.Finish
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
					// A runner that rejected its arguments or hit a recoverable startup failure stays retryable after setup (L10).
					input.toolResultDetails?.usageError !== true &&
					input.toolResultDetails?.recoverable !== true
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
				lockout.resetIdenticalBlockStreak(input, turnKey);
				const repeat = evidence.recordRepeatCredit(input, options.now?.() ?? Date.now());
				const workspaceMutated = evidence.recordWorkspaceMutation(input, repeat);
				evidence.recordMonitorCollectProgress(input);
				lockout.recordRecovery(input, turnKey, workspaceMutated);
				evidence.recordSuccessfulResult(input);
				evidence.recordResultForStagnation(input);
				if (repeat.ranLong) evidence.clearStagnation(turnKey);
				const effects = [
					...evidence.crossArgumentResultEffects(input),
					...readCoverage.readCoverageEffects(input),
					...readCoverage.readEofEffects(input),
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
			const passedKey = `${turnKey}\0${hookInput.toolName ?? "unknown"}`;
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
				if (unavailable !== undefined && !lockout.isCapLockedOut() && !lockout.isTurnLockedOut(turnKey)) {
					return lockout.blockAsLoop(
						input,
						turnKey,
						ToolNames.Verify,
						2,
						`verify: unavailable '${check}' was already reported in this run. Rerunning this entry with other arguments or cwd cannot help; follow the previous error. Previous error: ${unavailable}`,
						now,
					);
				}
				const capLocked = lockout.checkCapLockout(input, rejudge);
				if (capLocked !== null) return capLocked;

				const turnLocked = lockout.checkTurnLockout(input, turnKey, now, rejudge);
				if (turnLocked !== null) return turnLocked;

				const step = turnBudget.evaluateStepPolicy(input, turnKey, now);
				if (step !== null) return step;

				if (!rejudge && !chainWrapper) count += 1;
				if (cap !== undefined && count > cap) {
					return lockout.handleCapExceeded(input, cap);
				}

				if (argumentFault !== undefined) {
					const tool = input.toolName ?? "unknown";
					const identity = callIdentity(tool, input.toolArgs);
					const messageKey =
						input.correlationId === undefined ? undefined : `${turnKey}\0${input.correlationId}\0${identity}`;
					let block = messageKey === undefined ? undefined : faultBlocks.get(messageKey);
					if (block === undefined) {
						const fault = evidence.recordRefusal(identity, argumentFault);
						const passed = passedCalls.get(passedKey) ?? 0;
						const { looping, count: seen } = options.safety.observeLoop(`${turnKey}|refused|${passed}|${identity}`, now);
						block = looping
							? lockout.blockAsLoop(input, turnKey, tool, seen, refusedArgumentsReason(tool, seen, fault), now)
							: [];
						if (messageKey !== undefined) setBoundedEntry(faultBlocks, messageKey, block, SUCCEEDED_FINGERPRINT_LIMIT);
					}
					return block.length > 0 ? block : turnBudgetEffects();
				}
				if (!rejudge) bumpBoundedCounter(passedCalls, passedKey, SUCCEEDED_FINGERPRINT_LIMIT);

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
					input.toolName !== undefined ? evidence.takeRepeatCredit(turnKey, input.toolName, input.toolArgs, now) : undefined;
				const progress = collectEpoch === null ? (credit?.epoch ?? 0) : `collect:${collectEpoch}`;
				const repeatKey = `${turnKey}|${epoch}|${progress}|${credit?.waited ?? 0}|${fingerprint}`;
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
				const operatorRepeatArmed =
					operatorRepeatTurnId !== null && input.turnId !== undefined && input.turnId === operatorRepeatTurnId;
				if (verdict?.looping === true && (!operatorRepeatArmed || verdict.count > OPERATOR_REPEAT_MAX_ATTEMPTS)) {
					const tool = input.toolName ?? "unknown";
					const priorSuccesses = evidence.priorSuccessCount(fingerprint);
					return lockout.blockAsLoop(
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
						return lockout.blockAsLoop(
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
			const verdict = lockout.boundRunDenials(decide(), input);
			const admitted = argumentFault === undefined && !verdict.some((effect) => effect.kind === "block_tool");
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
