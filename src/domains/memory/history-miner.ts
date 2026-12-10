// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Unified, gate- and distillation-targeted history miner for the idle memory
 * scheduler.
 *
 * History mining runs in two stages over closed earlier sessions of the current
 * repository and its linked worktrees:
 *
 *   Stage B (model-free, zero tokens, zero endpoint slots):
 *     1. Replay verified shell/verify receipts against eligible unapproved
 *        `command` and `fix` claims in the durable store (`claimDemonstration`),
 *        recording independent cross-session `held` verdicts so author-only
 *        notes can actually cross the guardian gate.
 *     2. Extract option-only fix pairs (`fixPairOf`) across commands at equal
 *        `workspaceEpoch` and file them through `fileFixNote`.
 *     3. Extract host-proven recipes (`provenRecipes`: `trap_fix` and
 *        `read_run`) that are not already claimed, dead or tombstoned.
 *
 *   Stage C (strictly gated `memory.history` model pass, strictly idle):
 *     Invoked only after Stage B leaves novel, uncaptured, checkout-live
 *     evidence that either the guardian gate can judge (a non-trivial command
 *     with discovery context) or distillation can cluster (substantive quotes
 *     from live checkout reads, capped and deeper in idle). Every returned note
 *     is re-checked against evidence, path safety, tombstones and existing
 *     claims; ungrounded notes are never filed.
 *
 * Contention policy for single-slot local endpoints:
 *   - Never runs while a foreground turn is active.
 *   - Immediately aborts and yields any in-flight `memory.history` call on
 *     `turn-start` or when an interactive `memory.classify` call starts,
 *     leaving the slice cursor uncommitted and without counting an error.
 *   - Waits past the semantic-title debounce before starting Stage C model
 *     calls, and caps bursts tightly (at most 2 model calls per idle period).
 */

import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import { canonicalCheckout } from "../../core/project-root.js";
import type { BackgroundSkipReason } from "./background-budget.js";
import { BACKGROUND_SKIP_REASONS } from "./background-budget.js";
import {
	type CommandSegment,
	commandSegment,
	commandSegments,
	parseSourceEvidenceRef,
	sourceEvidenceRef,
} from "./command-evidence.js";
import { forgetKey, forgetTextKey, type MemoryTombstone, readMemoryTombstones } from "./forget.js";
import { claimDemonstration, operatorDecided } from "./guardian-gate.js";
import type { CommandRun, HistoryReviewSlice, HistoryReviewSource } from "./history-review.js";
import type { MemoryStepLaunchOutcome } from "./intervention/types.js";
import {
	commandRefKeys,
	commandSubject,
	executedFile,
	lessonEvidence,
	lessonSubject,
	programResolves,
	readInsideRoot,
	repositoryRelativePath,
} from "./lesson-evidence.js";
import type { HistoryFiling, HistoryLessons } from "./lesson-feedback.js";
import { checkoutDeliveryCheck, type KeptLesson } from "./lesson-projection.js";
import type { TaskMemoryBankDelta, TaskMemoryTelemetrySink } from "./memory-events.js";
import { taskMemoryBankDelta } from "./memory-events.js";
import { exercisesWork, fileFixNote, fixPairOf } from "./notes.js";
import { canonicalMemoryRepositoryIdentity, repositoryApplies } from "./operations.js";
import { claimCommand, claimPathRefusal, memoryRevision, revisionAuthor } from "./promotion.js";
import { provenRecipes, recipeAlreadyClaimed } from "./recipes.js";
import { readMemoryStoreSnapshot } from "./store.js";
import { TaskMemoryBank, type TaskMemoryEntry } from "./task-bank.js";
import type { TaskMemoryModelClient, TaskMemoryPolicyResult } from "./task-memory-policy.js";
import { runTaskMemoryPolicy } from "./task-memory-policy.js";
import type { MemoryClaim, MemoryRecord, MemoryRepositoryIdentity } from "./types.js";
import { collapseWhitespace } from "./util.js";

const DAY_MS = 24 * 60 * 60 * 1000;

interface HistoryDepth {
	afterIdleMs: number;
	horizonMs: number;
	maxChars: number;
	timeoutScale: number;
}

/**
 * Coherent slice sizes keep a failure, read and fix inside one excerpt instead
 * of chopping a session into tiny 2 KB fragments that multiply model calls.
 */
const HISTORY_DEPTHS: ReadonlyArray<HistoryDepth> = [
	{ afterIdleMs: 0, horizonMs: 7 * DAY_MS, maxChars: 6_000, timeoutScale: 1 },
	{ afterIdleMs: 3 * 60_000, horizonMs: 30 * DAY_MS, maxChars: 8_000, timeoutScale: 1.5 },
	{ afterIdleMs: 15 * 60_000, horizonMs: Number.POSITIVE_INFINITY, maxChars: 12_000, timeoutScale: 2 },
];

/**
 * Quiet idle wait before a model-backed `memory.history` call may start.
 * Clears `semantic-session-title.ts`'s 15 s trailing refresh debounce and any
 * turn-end tier work so single-slot local endpoints stay uncontended.
 */
const HISTORY_MODEL_IDLE_MS = 20_000;
/** Source-only distillation slices wait deeper into idle so command slices go first. */
const HISTORY_SOURCE_IDLE_MS = 60_000;
/** Maximum model-backed `memory.history` calls per idle period. */
const HISTORY_MODEL_BURST_CALLS = 2;
/** Maximum source-only `memory.history` calls per idle period. */
const HISTORY_SOURCE_BURST_CALLS = 1;
/** Stop mining new source-only notes once the repo already holds this many unapproved ones for distillation. */
const HISTORY_MAX_UNAPPROVED_SOURCE_NOTES = 12;
/** Ledger bytes one wake may read before yielding back to the event loop. */
const HISTORY_READ_BYTES_PER_WAKE = 8 * 1024 * 1024;
/** Consecutive unusable model answers (timeout/malformed) park model mining until the next turn end. */
const HISTORY_UNANSWERED_LIMIT = 2;
/** Discovery backoff once the deepest horizon is exhausted or the model burst cap is reached. */
const DISCOVERY_MIN_MS = 60_000;
const DISCOVERY_MAX_MS = 10 * 60_000;
/** Minimum quote length in a read excerpt for distillation-usable source evidence. */
const SOURCE_QUOTE_MIN_CHARS = 12;

type HistoryModelMode = "command" | "source" | "both";

export interface HistoryHeldObservation {
	memoryId: string;
	sessionId: string;
	kind: "held";
	prompted: false;
}

export interface MemoryGuardianHistoryStepInput {
	idleMs: number;
	scopeKey: string;
	signal: AbortSignal;
	isCurrent(): boolean;
	/** Called only once a model step or write begins, keeping idle scans from flickering the guardian state. */
	onBusy(): void;
}

export interface MemoryGuardianHistoryStepResult {
	outcome: MemoryStepLaunchOutcome;
	/** Next delay when idle or burst-capped; null parks until the next wake. */
	nextDelayMs?: number | null;
}

export interface MemoryGuardianHistoryTask {
	enabled(): boolean;
	/** Immediately abort any in-flight `memory.history` model call and yield its slice. Returns true if one was active. */
	preempt(): boolean;
	/** Wait briefly for an aborted in-flight `memory.history` call to release its endpoint slot. */
	whenIdle?(timeoutMs?: number): Promise<void>;
	onWake(reason: "turn-start" | "turn-end" | "step-settled" | "settings" | "ready"): void;
	reset(): void;
	runIdleStep(input: MemoryGuardianHistoryStepInput): Promise<MemoryGuardianHistoryStepResult>;
}

export interface HistoryMinerClient {
	getModelClient(): TaskMemoryModelClient | null;
	getFallbackModelClient?(): TaskMemoryModelClient | null;
	getModelMaxTokens(configuredMaxTokens: number): number;
	backgroundEndpointBusy(): boolean;
}

export interface HistoryMinerDeps {
	enabled(): boolean;
	dataDir(): string | null;
	workspaceRoot(): string;
	historySource(): HistoryReviewSource | null;
	client: HistoryMinerClient;
	settings(): { maxTokens: number; timeoutMs: number };
	getKeptLessons(): readonly KeptLesson[];
	/** True when a higher-priority side call (`memory.classify`, etc.) is active on the runtime. */
	sideRoleBusy?(): boolean;
	onHistoryLessons(input: HistoryLessons): Promise<HistoryFiling | undefined> | HistoryFiling | undefined;
	onHistoryObservations?(inputs: ReadonlyArray<HistoryHeldObservation>): Promise<boolean> | boolean;
	telemetry?: TaskMemoryTelemetrySink;
}

interface HeldHistorySlice {
	slice: HistoryReviewSlice;
	owner: HistoryReviewSource;
	depth: HistoryDepth;
	mode: HistoryModelMode;
	stageBClaimedKeys: Set<string>;
}

export function createHistoryMiner(deps: HistoryMinerDeps): MemoryGuardianHistoryTask {
	let source: HistoryReviewSource | null = null;
	let sourceScope: string | null = null;
	let heldSlice: HeldHistorySlice | null = null;
	let discoveryMs = DISCOVERY_MIN_MS;
	let modelCalls = 0;
	let sourceModelCalls = 0;
	let unanswered = 0;
	let modelHoldUntil = 0;
	let inFlightPreempt: AbortController | null = null;
	let inFlightModelStep: Promise<unknown> | null = null;

	const clearHeld = (): void => {
		heldSlice = null;
	};

	const discoveryBackoff = (): number => {
		const delay = discoveryMs;
		discoveryMs = Math.min(DISCOVERY_MAX_MS, discoveryMs * 2);
		return delay;
	};

	const preempt = (): boolean => {
		if (inFlightPreempt !== null && !inFlightPreempt.signal.aborted) {
			inFlightPreempt.abort(new Error("preempted by higher-priority turn or side role"));
			return true;
		}
		return inFlightModelStep !== null;
	};

	const whenIdle = async (timeoutMs = 500): Promise<void> => {
		const pending = inFlightModelStep;
		if (pending === null) return;
		let timer: NodeJS.Timeout | undefined;
		try {
			await Promise.race([
				pending.then(
					() => undefined,
					() => undefined,
				),
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, Math.max(0, timeoutMs));
					timer.unref?.();
				}),
			]);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	};

	const reset = (): void => {
		preempt();
		source = null;
		sourceScope = null;
		clearHeld();
		discoveryMs = DISCOVERY_MIN_MS;
		modelCalls = 0;
		sourceModelCalls = 0;
		unanswered = 0;
		modelHoldUntil = 0;
	};

	const safeKeptLessons = (): readonly KeptLesson[] => {
		try {
			return deps.getKeptLessons();
		} catch {
			return [];
		}
	};

	const executeStageC = async (
		held: HeldHistorySlice,
		input: MemoryGuardianHistoryStepInput,
		dataDir: string | null,
		workspaceRoot: string,
		repository: MemoryRepositoryIdentity | null,
	): Promise<MemoryStepLaunchOutcome> => {
		const preemptController = new AbortController();
		inFlightPreempt = preemptController;
		const run = runHistoryModelStage({
			deps,
			held,
			input,
			dataDir,
			workspaceRoot,
			repository,
			kept: safeKeptLessons(),
			preemptSignal: preemptController.signal,
		});
		inFlightModelStep = run;
		try {
			const stage = await run;
			if (stage.status === "unanswered") {
				unanswered += 1;
				return unanswered >= HISTORY_UNANSWERED_LIMIT ? "unavailable" : "ran";
			}
			if (stage.status === "outcome") return stage.outcome;
			unanswered = 0;
			held.owner.commit(held.slice);
			clearHeld();
			modelCalls += 1;
			if (held.mode === "source") sourceModelCalls += 1;
			return "ran";
		} finally {
			if (inFlightPreempt === preemptController) inFlightPreempt = null;
			if (inFlightModelStep === run) inFlightModelStep = null;
		}
	};

	return {
		enabled: () => deps.enabled(),
		preempt,
		whenIdle,
		onWake(reason) {
			if (reason === "turn-start") preempt();
			if (reason === "turn-end") {
				modelCalls = 0;
				sourceModelCalls = 0;
				modelHoldUntil = 0;
				discoveryMs = DISCOVERY_MIN_MS;
			}
			if (reason === "turn-end" || reason === "settings") {
				unanswered = 0;
			}
		},
		reset,
		async runIdleStep(input) {
			if (!deps.enabled()) {
				source = null;
				clearHeld();
				return { outcome: "none", nextDelayMs: null };
			}
			if (input.scopeKey !== sourceScope) {
				source = null;
				clearHeld();
				sourceScope = input.scopeKey;
			}
			const workspaceRoot = deps.workspaceRoot();
			const dataDir = deps.dataDir();
			const repository = canonicalMemoryRepositoryIdentity(workspaceRoot);

			// Resume a slice whose Stage B already ran and is waiting for its idle settle window or slot.
			if (heldSlice !== null) {
				const gate = modelGateDelay(heldSlice.mode, input.idleMs, modelCalls, sourceModelCalls, modelHoldUntil);
				if (gate === "drop-source") {
					heldSlice.owner.commit(heldSlice.slice);
					clearHeld();
					return { outcome: "ran", nextDelayMs: 0 };
				}
				if (gate > 0) return { outcome: "none", nextDelayMs: gate };
				if (deps.sideRoleBusy?.() === true || deps.client.backgroundEndpointBusy()) {
					return { outcome: "yielded" };
				}
				input.onBusy();
				const outcome = await executeStageC(heldSlice, input, dataDir, workspaceRoot, repository);
				if (outcome !== "ran") return { outcome };
				if (modelCalls >= HISTORY_MODEL_BURST_CALLS) {
					const delay = discoveryBackoff();
					modelHoldUntil = performance.now() + delay;
					return { outcome: "ran", nextDelayMs: delay };
				}
				return { outcome: "ran", nextDelayMs: 0 };
			}

			source ??= deps.historySource();
			if (source === null) return { outcome: "none", nextDelayMs: null };

			const depthIndex = deepestDepth(input.idleMs);
			const depth = HISTORY_DEPTHS[depthIndex] ?? HISTORY_DEPTHS[0];
			if (depth === undefined) return { outcome: "none", nextDelayMs: null };
			const owner = source;
			const { slice, exhausted } = owner.next({
				horizonMs: depth.horizonMs,
				maxChars: depth.maxChars,
				maxReadBytes: HISTORY_READ_BYTES_PER_WAKE,
			});
			if (slice === null) {
				if (!exhausted) return { outcome: "none", nextDelayMs: 0 };
				const deeper = HISTORY_DEPTHS[depthIndex + 1];
				if (deeper !== undefined) return { outcome: "none", nextDelayMs: Math.max(0, deeper.afterIdleMs - input.idleMs) };
				source = null;
				return { outcome: "none", nextDelayMs: discoveryBackoff() };
			}
			if (modelCalls < HISTORY_MODEL_BURST_CALLS) discoveryMs = DISCOVERY_MIN_MS;

			// Stage B runs first with zero LLM calls and zero endpoint slots.
			const kept = safeKeptLessons();
			const stageB = await runHistoryDeterministicStage(deps, slice, dataDir, workspaceRoot, repository, kept);
			if (!input.isCurrent()) return { outcome: "none", nextDelayMs: null };
			if (!stageB.ok) return { outcome: "skipped" };

			const mode = classifySliceForModel({
				slice,
				dataDir,
				workspaceRoot,
				repository,
				stageBClaimedKeys: stageB.claimedKeys,
			});
			if (mode === null) {
				owner.commit(slice);
				return { outcome: "ran", nextDelayMs: 0 };
			}

			const candidate: HeldHistorySlice = {
				slice,
				owner,
				depth,
				mode,
				stageBClaimedKeys: stageB.claimedKeys,
			};
			const gate = modelGateDelay(mode, input.idleMs, modelCalls, sourceModelCalls, modelHoldUntil);
			if (gate === "drop-source") {
				owner.commit(slice);
				return { outcome: "ran", nextDelayMs: 0 };
			}
			if (gate > 0) {
				heldSlice = candidate;
				return { outcome: "none", nextDelayMs: gate };
			}
			if (deps.sideRoleBusy?.() === true || deps.client.backgroundEndpointBusy()) {
				heldSlice = candidate;
				return { outcome: "yielded" };
			}

			heldSlice = candidate;
			input.onBusy();
			const outcome = await executeStageC(candidate, input, dataDir, workspaceRoot, repository);
			if (outcome !== "ran") return { outcome };
			if (modelCalls >= HISTORY_MODEL_BURST_CALLS) {
				const delay = discoveryBackoff();
				modelHoldUntil = performance.now() + delay;
				return { outcome: "ran", nextDelayMs: delay };
			}
			return { outcome: "ran", nextDelayMs: 0 };
		},
	};
}

function recordModelTelemetry(
	telemetry: TaskMemoryTelemetrySink | undefined,
	result: TaskMemoryPolicyResult,
	client: TaskMemoryModelClient,
	elapsed: bigint,
	bankDelta: TaskMemoryBankDelta,
): void {
	try {
		telemetry?.record({
			triggerReasons: ["idle_review"],
			tier: "llm",
			bankDelta,
			decision:
				result.reason === "endpoint_preempted" || BACKGROUND_SKIP_REASONS.has(result.reason as BackgroundSkipReason)
					? "dropped"
					: result.decision,
			reason: result.reason,
			...(result.calls === undefined ? {} : { calls: result.calls }),
			bankOperations: result.bankOperations,
			droppedOperations: result.droppedOperations,
			citedEntries: 0,
			inputTokens: result.inputTokens,
			outputTokens: result.outputTokens,
			latencyMs: Number(elapsed) / 1_000_000,
			...(client.route === undefined ? {} : { route: client.route }),
			...(result.resumeAt === undefined ? {} : { resumeAt: result.resumeAt }),
		});
	} catch {
		// Observability never steers mining.
	}
}

function recordDeterministicTelemetry(
	telemetry: TaskMemoryTelemetrySink | undefined,
	added: number,
	elapsed: bigint,
): void {
	if (added <= 0) return;
	try {
		const absent = { kind: "absent" as const, reason: "not-applicable" as const };
		telemetry?.record({
			triggerReasons: ["idle_review"],
			tier: "rules",
			bankDelta: {
				status: { added: 0, updated: 0, deleted: 0 },
				knowledge: { added, updated: 0, deleted: 0 },
				procedural: { added: 0, updated: 0, deleted: 0 },
			},
			decision: "silent",
			reason: "model_silent",
			bankOperations: added,
			droppedOperations: 0,
			citedEntries: 0,
			inputTokens: absent,
			outputTokens: absent,
			latencyMs: Number(elapsed) / 1_000_000,
		});
	} catch {
		// Observability never steers mining.
	}
}

async function runHistoryDeterministicStage(
	deps: HistoryMinerDeps,
	slice: HistoryReviewSlice,
	dataDir: string | null,
	workspaceRoot: string,
	repository: MemoryRepositoryIdentity | null,
	kept: readonly KeptLesson[],
): Promise<{ ok: boolean; claimedKeys: Set<string>; actions: number }> {
	const started = process.hrtime.bigint();
	const claimedKeys = new Set<string>();
	let actions = 0;
	const runs = slice.commandRuns ?? [];
	if (dataDir === null || repository === null) return { ok: true, claimedKeys, actions };

	const nowMs = Date.now();
	let storeRecords: readonly MemoryRecord[] = [];
	try {
		storeRecords = readMemoryStoreSnapshot(dataDir).records;
	} catch {
		return { ok: false, claimedKeys, actions };
	}
	const tombstones = readMemoryTombstones(dataDir);
	const repoRecords = storeRecords.filter(
		(record) => !isExpired(record, nowMs) && repositoryApplies(record, repository),
	);
	const checkoutCheck = checkoutDeliveryCheck(canonicalCheckout(workspaceRoot).checkout);

	// 1. Replay receipts against unapproved command/fix claims authored by other sessions.
	const receipts = runs.map((run) => ({ command: run.command, ok: run.ok }));
	const verifiedInputs: HistoryHeldObservation[] = [];
	if (receipts.length > 0) {
		const scratchRoots = [tmpdir()];
		for (const record of repoRecords) {
			if (
				record.approved ||
				(record.regressions?.length ?? 0) > 0 ||
				record.supersedes !== undefined ||
				operatorDecided(record)
			)
				continue;
			const claim = record.claim;
			if (claim === undefined || (claim.kind !== "command" && claim.kind !== "fix")) continue;
			if (record.provenance?.sourceSessionId === slice.sessionId || revisionAuthor(record) === slice.sessionId) continue;
			if (tombstones.has(forgetKey(record))) continue;
			const currentRev = memoryRevision(record);
			const alreadyHeld = (record.observations ?? []).some(
				(obs) => obs.sessionId === slice.sessionId && obs.kind === "held" && obs.revision === currentRev,
			);
			if (alreadyHeld) continue;
			if (checkoutCheck(record) !== null) continue;
			// Never record contradictions from older history: an older session cannot refute a newer lesson.
			if (claimDemonstration(claim, receipts, slice.root, scratchRoots) === "held") {
				verifiedInputs.push({ memoryId: record.id, sessionId: slice.sessionId, kind: "held", prompted: false });
			}
		}
	}
	if (verifiedInputs.length > 0) {
		try {
			const ok = (await deps.onHistoryObservations?.(verifiedInputs)) ?? true;
			if (!ok) return { ok: false, claimedKeys, actions };
			actions += verifiedInputs.length;
		} catch {
			return { ok: false, claimedKeys, actions };
		}
	}

	const existingCommandKeys = collectClaimedCommandKeys(repoRecords);
	const decidedFixKeys = collectDecidedClaimKeys(repoRecords);

	// 2. Deterministic option-only fix pairs (same rule as live rules capture).
	const filingRoot = canonicalMemoryRepositoryIdentity(slice.root) !== null ? slice.root : workspaceRoot;
	const fixPairs = extractHistoryFixPairs(runs, slice.root, workspaceRoot, repository, tombstones, decidedFixKeys);
	for (const pair of fixPairs) {
		try {
			const id = await fileFixNote(dataDir, {
				sessionId: slice.sessionId,
				cwd: filingRoot,
				failed: pair.failed,
				fixed: pair.fixed,
			});
			if (id !== null) {
				claimedKeys.add(pair.fixed.key);
				actions += 1;
			}
		} catch {
			return { ok: false, claimedKeys, actions };
		}
	}

	// 3. Deterministic proven recipes (`trap_fix` and `read_run`) not already claimed or tombstoned.
	const bank = new TaskMemoryBank();
	for (const recipe of provenRecipes({ commandRuns: runs, observedReads: slice.observedReads }, slice.root)) {
		const seg = commandSegment(recipe.command, slice.root);
		if (seg === null || !exercisesWork(seg)) continue;
		if (claimedKeys.has(seg.key) || existingCommandKeys.has(seg.key)) continue;
		if (!programResolves(seg.argv[0] ?? "", workspaceRoot)) continue;
		const cmdClaim = claimCommand(seg);
		if (cmdClaim === null) continue;
		const claim: MemoryClaim = { kind: "command", command: cmdClaim };
		if (claimPathRefusal(claim, repository.key) !== null) continue;
		if (isClaimTombstoned(repository, claim, recipe.content, tombstones)) continue;
		if (recipeAlreadyClaimed(recipe, kept)) continue;
		bank.saveKnowledge(recipe.content, { durable: true, evidenceCommand: recipe.command });
		claimedKeys.add(seg.key);
	}
	const recipeEntries = bank.snapshot().knowledge.filter((entry) => entry.durable === true);
	if (recipeEntries.length > 0) {
		let filing: HistoryFiling = "failed";
		try {
			filing =
				(await deps.onHistoryLessons({
					sessionId: slice.sessionId,
					root: filingRoot,
					grounded: recipeEntries,
					ungrounded: [],
					commandVerified: recipeEntries.map((entry) => entry.id),
				})) ?? "filed";
		} catch {
			filing = "failed";
		}
		if (filing === "failed") return { ok: false, claimedKeys, actions };
		actions += recipeEntries.length;
	}
	recordDeterministicTelemetry(deps.telemetry, actions, process.hrtime.bigint() - started);
	return { ok: true, claimedKeys, actions };
}

type HistoryModelStageResult =
	| { status: "committed" }
	| { status: "unanswered" }
	| { status: "outcome"; outcome: MemoryStepLaunchOutcome };

async function runHistoryModelStage(args: {
	deps: HistoryMinerDeps;
	held: HeldHistorySlice;
	input: MemoryGuardianHistoryStepInput;
	dataDir: string | null;
	workspaceRoot: string;
	repository: MemoryRepositoryIdentity | null;
	kept: readonly KeptLesson[];
	preemptSignal: AbortSignal;
}): Promise<HistoryModelStageResult> {
	const { deps, held, input, dataDir, workspaceRoot, repository, kept, preemptSignal } = args;
	if (deps.sideRoleBusy?.() === true || deps.client.backgroundEndpointBusy()) {
		return { status: "outcome", outcome: "yielded" };
	}
	let client: TaskMemoryModelClient | null;
	try {
		client = deps.client.getModelClient();
	} catch {
		return { status: "outcome", outcome: "unavailable" };
	}
	if (client === null) return { status: "outcome", outcome: "unavailable" };
	if (deps.sideRoleBusy?.() === true || deps.client.backgroundEndpointBusy()) {
		return { status: "outcome", outcome: "yielded" };
	}

	const combinedSignal = AbortSignal.any([input.signal, preemptSignal]);
	const isCurrent = () => input.isCurrent() && !preemptSignal.aborted;
	const live = deps.settings();
	const bank = new TaskMemoryBank();
	const systemPrompt = buildHistoryMinerSystemPrompt(held.mode);

	const runAttempt = async (selected: TaskMemoryModelClient) => {
		const started = process.hrtime.bigint();
		const before = bank.snapshot();
		const result = await runTaskMemoryPolicy(bank, selected, {
			purpose: "memory.history",
			isCurrent,
			signal: combinedSignal,
			task: "Mine only durable, evidence-grounded repository lessons from an earlier session.",
			trajectory: [],
			workspaceRoot: held.slice.root,
			deterministicTrigger: false,
			maxTokens: live.maxTokens,
			modelMaxTokens: deps.client.getModelMaxTokens(live.maxTokens),
			timeoutMs: Math.round(live.timeoutMs * held.depth.timeoutScale),
			pass: {
				systemPrompt,
				trajectoryText: held.slice.text,
				keptLessons: kept.slice(0, 10).map(({ id, text }) => ({ id, text })),
				trajectoryMaxChars: held.depth.maxChars,
			},
		});
		return { result, selected, started, ended: process.hrtime.bigint(), before };
	};

	const recordAttempt = (attempt: Awaited<ReturnType<typeof runAttempt>>): void =>
		recordModelTelemetry(
			deps.telemetry,
			attempt.result,
			attempt.selected,
			attempt.ended - attempt.started,
			taskMemoryBankDelta(attempt.before, bank.snapshot()),
		);

	let attempt = await runAttempt(client);
	if (
		(attempt.result.reason === "client_error" || attempt.result.reason === "information_flow_blocked") &&
		isCurrent()
	) {
		let fallback: TaskMemoryModelClient | null = null;
		try {
			fallback = deps.client.getFallbackModelClient?.() ?? null;
		} catch {
			fallback = null;
		}
		if (fallback !== null && deps.sideRoleBusy?.() !== true && !deps.client.backgroundEndpointBusy()) {
			recordAttempt(attempt);
			attempt = await runAttempt(fallback);
		}
	}
	const { result } = attempt;
	if (preemptSignal.aborted) {
		recordAttempt(attempt);
		return { status: "outcome", outcome: "yielded" };
	}
	if (!input.isCurrent()) {
		recordAttempt(attempt);
		return { status: "outcome", outcome: "none" };
	}
	if (result.reason === "endpoint_busy" || result.reason === "endpoint_preempted") {
		recordAttempt(attempt);
		return { status: "outcome", outcome: "yielded" };
	}
	if (BACKGROUND_SKIP_REASONS.has(result.reason as BackgroundSkipReason)) {
		recordAttempt(attempt);
		return { status: "outcome", outcome: "skipped" };
	}
	if (
		result.reason === "client_error" ||
		result.reason === "information_flow_blocked" ||
		result.reason === "no_client"
	) {
		recordAttempt(attempt);
		return { status: "outcome", outcome: "unavailable" };
	}
	if (result.decision === "timeout" || result.decision === "malformed") {
		recordAttempt(attempt);
		return { status: "unanswered" };
	}
	recordAttempt(attempt);

	const lessons = bank.snapshot().knowledge.filter((entry) => entry.durable === true);
	const filtered = filterMinedLessons({
		lessons,
		slice: held.slice,
		mode: held.mode,
		workspaceRoot,
		dataDir,
		repository,
		stageBClaimedKeys: held.stageBClaimedKeys,
	});
	if (filtered.grounded.length > 0) {
		const filingRoot = canonicalMemoryRepositoryIdentity(held.slice.root) !== null ? held.slice.root : workspaceRoot;
		let filing: HistoryFiling = "failed";
		try {
			filing =
				(await deps.onHistoryLessons({
					sessionId: held.slice.sessionId,
					root: filingRoot,
					grounded: filtered.grounded,
					ungrounded: [],
					commandVerified: filtered.commandVerified,
				})) ?? "filed";
		} catch {
			filing = "failed";
		}
		if (filing === "failed") return { status: "outcome", outcome: "skipped" };
	}
	return { status: "committed" };
}

/**
 * Delay before a Stage C model call may start, 0 when ready now, or `"drop-source"`
 * when a source-only slice has exhausted this idle period's source quota so it
 * does not block command slices behind it.
 */
function modelGateDelay(
	mode: HistoryModelMode,
	idleMs: number,
	modelCalls: number,
	sourceModelCalls: number,
	modelHoldUntil: number,
): number | "drop-source" {
	if (mode === "source" && sourceModelCalls >= HISTORY_SOURCE_BURST_CALLS) return "drop-source";
	const holdMs = modelHoldUntil - performance.now();
	if (holdMs > 0) return holdMs;
	if (modelCalls >= HISTORY_MODEL_BURST_CALLS) return DISCOVERY_MIN_MS;
	const requiredIdle = mode === "source" ? HISTORY_SOURCE_IDLE_MS : HISTORY_MODEL_IDLE_MS;
	return idleMs < requiredIdle ? requiredIdle - idleMs : 0;
}

function deepestDepth(idleMs: number): number {
	let index = 0;
	for (let candidate = 0; candidate < HISTORY_DEPTHS.length; candidate += 1) {
		if ((HISTORY_DEPTHS[candidate]?.afterIdleMs ?? Number.POSITIVE_INFINITY) <= idleMs) index = candidate;
	}
	return index;
}

function isExpired(record: MemoryRecord, nowMs: number): boolean {
	if (record.expiresAt === undefined) return false;
	const parsed = Date.parse(record.expiresAt);
	return Number.isFinite(parsed) && parsed <= nowMs;
}

function collectClaimedCommandKeys(records: ReadonlyArray<MemoryRecord>): Set<string> {
	const keys = new Set<string>();
	for (const record of records) {
		for (const key of commandRefKeys(record.evidenceRefs)) keys.add(key);
		if (record.claim?.kind === "command") keys.add(record.claim.command.key);
		if (record.claim?.kind === "fix") keys.add(record.claim.fixed.key);
	}
	return keys;
}

function collectDecidedClaimKeys(records: ReadonlyArray<MemoryRecord>): Set<string> {
	const keys = new Set<string>();
	for (const record of records) {
		if (!record.approved && !operatorDecided(record)) continue;
		keys.add(forgetKey(record));
	}
	return keys;
}

function isClaimTombstoned(
	repository: MemoryRepositoryIdentity,
	claim: MemoryClaim,
	lesson: string,
	tombstones: ReadonlyMap<string, MemoryTombstone>,
): boolean {
	if (tombstones.size === 0) return false;
	const key = forgetKey({ scope: "repo", repository, claim, appliesWhen: [], lesson });
	return tombstones.has(key) || tombstones.has(forgetTextKey(lesson));
}

function extractHistoryFixPairs(
	runs: readonly CommandRun[],
	sliceRoot: string,
	workspaceRoot: string,
	repository: MemoryRepositoryIdentity,
	tombstones: ReadonlyMap<string, MemoryTombstone>,
	decidedClaimKeys: ReadonlySet<string>,
): Array<{ failed: CommandSegment; fixed: CommandSegment }> {
	const waiting = new Map<string, { segment: CommandSegment; epoch: number }>();
	const pairs: Array<{ failed: CommandSegment; fixed: CommandSegment }> = [];
	const emittedKeys = new Set<string>();

	for (const run of runs) {
		const epoch = run.workspaceEpoch ?? 0;
		const segments = commandSegments(run.command, sliceRoot);
		if (!run.ok) {
			const [segment] = segments;
			if (segments.length !== 1 || segment === undefined || !exercisesWork(segment)) continue;
			const subject = commandSubject(segment.argv, sliceRoot);
			if (subject === null) continue;
			waiting.set(subject.key, { segment, epoch });
			continue;
		}
		for (const segment of segments) {
			if (!exercisesWork(segment)) continue;
			const subject = commandSubject(segment.argv, sliceRoot);
			if (subject === null) continue;
			const open = waiting.get(subject.key);
			if (open === undefined) continue;
			if (open.epoch !== epoch) {
				waiting.delete(subject.key);
				continue;
			}
			if (open.segment.key === segment.key) {
				waiting.delete(subject.key);
				continue;
			}
			if (!fixPairOf(open.segment, segment)) continue;
			waiting.delete(subject.key);
			if (!programResolves(segment.argv[0] ?? "", workspaceRoot)) continue;
			const failedClaim = claimCommand(open.segment);
			const fixedClaim = claimCommand(segment);
			if (failedClaim === null || fixedClaim === null) continue;
			const claim: MemoryClaim = { kind: "fix", failed: failedClaim, fixed: fixedClaim };
			if (claimPathRefusal(claim, repository.key) !== null) continue;
			const claimKey = forgetKey({ scope: "repo", repository, claim, appliesWhen: [], lesson: "" });
			if (emittedKeys.has(claimKey) || decidedClaimKeys.has(claimKey) || tombstones.has(claimKey)) continue;
			emittedKeys.add(claimKey);
			pairs.push({ failed: open.segment, fixed: segment });
		}
	}
	return pairs;
}

function classifySliceForModel(input: {
	slice: HistoryReviewSlice;
	dataDir: string | null;
	workspaceRoot: string;
	repository: MemoryRepositoryIdentity | null;
	stageBClaimedKeys: ReadonlySet<string>;
}): HistoryModelMode | null {
	const { slice, dataDir, workspaceRoot, repository, stageBClaimedKeys } = input;
	if (repository === null) return null;
	const nowMs = Date.now();
	let repoRecords: MemoryRecord[] = [];
	let tombstones: ReadonlyMap<string, MemoryTombstone> = new Map();
	if (dataDir !== null) {
		try {
			repoRecords = readMemoryStoreSnapshot(dataDir).records.filter(
				(record) => !isExpired(record, nowMs) && repositoryApplies(record, repository),
			);
			tombstones = readMemoryTombstones(dataDir);
		} catch {
			return null;
		}
	}

	const claimedCommandKeys = collectClaimedCommandKeys(repoRecords);
	for (const key of stageBClaimedKeys) claimedCommandKeys.add(key);

	// 1. Novel gate-judgable command signal (requires discovery context, not a bare first-try routine run).
	const novelCommands: CommandSegment[] = [];
	const seenCmdKeys = new Set<string>();
	for (const command of slice.succeededCommands) {
		const seg = commandSegment(command, slice.root);
		if (seg === null || seenCmdKeys.has(seg.key) || claimedCommandKeys.has(seg.key)) continue;
		if (!exercisesWork(seg) || !programResolves(seg.argv[0] ?? "", workspaceRoot)) continue;
		const cmd = claimCommand(seg);
		if (cmd === null) continue;
		const claim: MemoryClaim = { kind: "command", command: cmd };
		if (claimPathRefusal(claim, repository.key) !== null) continue;
		const claimKey = forgetKey({ scope: "repo", repository, claim, appliesWhen: [], lesson: "" });
		if (tombstones.has(claimKey)) continue;
		seenCmdKeys.add(seg.key);
		novelCommands.push(seg);
	}
	const hasDiscoveryContext =
		slice.hasFailure === true ||
		slice.hadVerify === true ||
		slice.observedReads.size > 0 ||
		novelCommands.some((seg) => seg.assignments.length > 0 || executedFile(seg, workspaceRoot) !== null);
	const hasCommandSignal = novelCommands.length > 0 && hasDiscoveryContext;

	// 2. Distillation-usable source signal: >= 2 live repo files with verifiable quotes and room in the unapproved pool.
	const coveredSourcePaths = new Set<string>();
	let unapprovedSourceNotes = 0;
	for (const record of repoRecords) {
		for (const ref of record.evidenceRefs) {
			const parsed = parseSourceEvidenceRef(ref);
			if (parsed !== null) coveredSourcePaths.add(parsed.path);
		}
		if (!record.approved && record.claim?.kind === "source") {
			unapprovedSourceNotes += 1;
		}
	}
	let liveReadPaths = 0;
	let novelReadPath = false;
	if (unapprovedSourceNotes < HISTORY_MAX_UNAPPROVED_SOURCE_NOTES && slice.observedReads.size >= 2) {
		for (const [rawPath, snippets] of slice.observedReads) {
			const relPath = repositoryRelativePath(rawPath, [workspaceRoot]);
			if (relPath === null) continue;
			const content = readInsideRoot(workspaceRoot, relPath);
			if (content === null) continue;
			const collapsedContent = collapseWhitespace(content);
			const verifiable = snippets.some((snippet) => {
				const collapsed = collapseWhitespace(snippet);
				return collapsed.length >= SOURCE_QUOTE_MIN_CHARS && collapsedContent.includes(collapsed);
			});
			if (!verifiable) continue;
			liveReadPaths += 1;
			if (!coveredSourcePaths.has(relPath)) novelReadPath = true;
		}
	}
	const hasSourceSignal = liveReadPaths >= 2 && novelReadPath;

	if (hasCommandSignal && hasSourceSignal) return "both";
	if (hasCommandSignal) return "command";
	if (hasSourceSignal) return "source";
	return null;
}

function filterMinedLessons(input: {
	lessons: ReadonlyArray<TaskMemoryEntry>;
	slice: HistoryReviewSlice;
	mode: HistoryModelMode;
	workspaceRoot: string;
	dataDir: string | null;
	repository: MemoryRepositoryIdentity | null;
	stageBClaimedKeys: ReadonlySet<string>;
}): { grounded: TaskMemoryEntry[]; commandVerified: string[] } {
	const { lessons, slice, mode, workspaceRoot, dataDir, repository, stageBClaimedKeys } = input;
	if (lessons.length === 0 || repository === null) return { grounded: [], commandVerified: [] };

	const nowMs = Date.now();
	let repoRecords: MemoryRecord[] = [];
	let tombstones: ReadonlyMap<string, MemoryTombstone> = new Map();
	if (dataDir !== null) {
		try {
			repoRecords = readMemoryStoreSnapshot(dataDir).records.filter(
				(record) => !isExpired(record, nowMs) && repositoryApplies(record, repository),
			);
			tombstones = readMemoryTombstones(dataDir);
		} catch {
			// Fall back to empty snapshot; filing still goes through the locked store write.
		}
	}

	const existingCommandKeys = collectClaimedCommandKeys(repoRecords);
	for (const key of stageBClaimedKeys) existingCommandKeys.add(key);
	const existingSourceRefs = new Set<string>();
	for (const record of repoRecords) {
		for (const ref of record.evidenceRefs) {
			if (ref.startsWith("source:")) existingSourceRefs.add(ref);
		}
	}

	const grounded: TaskMemoryEntry[] = [];
	const commandVerified: string[] = [];
	const acceptedCommandKeys = new Set<string>();
	const acceptedSourceRefs = new Set<string>();

	for (const entry of lessons) {
		if (tombstones.has(forgetTextKey(entry.content))) continue;
		const kind = lessonEvidence(entry, {
			succeededCommands: slice.succeededCommands,
			observedReads: slice.observedReads,
			workspaceRoot,
		});
		// Never file ungrounded notes: they carry no claim, cannot pass the gate, and pollute distillation.
		if (kind === null) continue;

		if (kind === "command") {
			if (mode === "source") continue;
			const command = entry.evidenceCommand?.trim();
			if (!command) continue;
			const seg = commandSegment(command, workspaceRoot) ?? commandSegment(command, slice.root);
			if (seg === null || !exercisesWork(seg) || !programResolves(seg.argv[0] ?? "", workspaceRoot)) continue;
			if (existingCommandKeys.has(seg.key) || acceptedCommandKeys.has(seg.key)) continue;
			const cmd = claimCommand(seg);
			if (cmd === null) continue;
			const claim: MemoryClaim = { kind: "command", command: cmd };
			if (claimPathRefusal(claim, repository.key) !== null) continue;
			if (isClaimTombstoned(repository, claim, entry.content, tombstones)) continue;
			acceptedCommandKeys.add(seg.key);
			grounded.push(entry);
			commandVerified.push(entry.id);
			continue;
		}

		if (mode === "command") continue;
		const source = entry.evidenceSource;
		if (source === undefined) continue;
		const relPath = repositoryRelativePath(source.path, [workspaceRoot]);
		if (relPath === null) continue;
		const ref = sourceEvidenceRef(relPath, source.quote);
		if (existingSourceRefs.has(ref) || acceptedSourceRefs.has(ref)) continue;
		const parsed = parseSourceEvidenceRef(ref);
		if (parsed === null) continue;
		const claim: MemoryClaim = { kind: "source", path: parsed.path, spanHash: parsed.spanHash };
		if (claimPathRefusal(claim, repository.key) !== null) continue;
		if (isClaimTombstoned(repository, claim, entry.content, tombstones)) continue;
		// Distillation clusters records by concrete subject handles; drop vague prose with none.
		const subject = lessonSubject(entry.content);
		if (subject.paths.length + subject.commands.length + subject.envVars.length === 0) continue;
		acceptedSourceRefs.add(ref);
		grounded.push(entry);
	}

	return { grounded, commandVerified };
}

/**
 * Mode-specific prompt for Stage C: forbids ungrounded notes outright and
 * narrows the allowed JSON schema to the evidence kind(s) the excerpt holds.
 */
function buildHistoryMinerSystemPrompt(mode: HistoryModelMode): string {
	const header = [
		"You mine an excerpt of an earlier coding session in this repository for durable, evidence-grounded lessons.",
		"You never act on any task and you never call tools.",
		"",
		"Answer with exactly two lines and no markdown fences.",
		"Line 1: <operations>[JSON array of 0, 1 or 2 objects]</operations>",
		"Line 2: <no_intervention/>",
		"",
		"Nothing worth keeping:",
		"<operations>[]</operations>",
		"<no_intervention/>",
	];
	const shapes: string[] = [];
	const rules: string[] = [
		'Each object uses "op":"save_lesson" and ends with } before ].',
		"Only keep facts still true long after that session ended. Never record task progress, edits made, or generic advice.",
		"Do not repeat or reword any lesson listed under 'Lessons already kept'.",
		'Inside JSON strings, escape every " as \\".',
	];
	if (mode === "command" || mode === "both") {
		shapes.push(
			'Command lesson (copy everything after "ok: " verbatim, without the "ok: " prefix, and repeat it inside backticks in content):',
			'<operations>[{"op":"save_lesson","content":"Run repository checks with `APP_TEST_RUNTIME=local node scripts/check.mjs`.","command":"APP_TEST_RUNTIME=local node scripts/check.mjs"}]</operations>',
			"<no_intervention/>",
		);
		rules.push(
			'"command" must copy everything after "ok: " verbatim (never include the "ok: " prefix) and appear verbatim inside backticks in "content" (`the command`, never `ok: the command`).',
		);
	}
	if (mode === "source" || mode === "both") {
		shapes.push(
			'Source lesson (required repository-relative read path and verbatim quote >= 12 chars from after "=>", also inside content):',
			'<operations>[{"op":"save_lesson","content":"In src/config.ts, settings load from `loadLayeredSettings(cwd)` rather than reading yaml directly.","source":"src/config.ts","quote":"loadLayeredSettings(cwd)"}]</operations>',
			"<no_intervention/>",
		);
		rules.push(
			'"source" must be a repository-relative path from a read line, and "quote" must copy at least 12 characters verbatim from after "=>" on that line and appear in "content".',
		);
	}
	rules.push(
		mode === "command"
			? 'Never emit a lesson without a verbatim "command". Most excerpts teach nothing new: answer <operations>[]</operations>.'
			: mode === "source"
				? 'Never emit a lesson without both "source" and "quote". Most excerpts teach nothing new: answer <operations>[]</operations>.'
				: 'Every lesson MUST include either "command" OR both "source" and "quote". Never emit an ungrounded lesson. Most excerpts teach nothing new: answer <operations>[]</operations>.',
	);
	return [...header, "", ...shapes, "", "Rules:", ...rules.map((rule) => `- ${rule}`)].join("\n");
}
