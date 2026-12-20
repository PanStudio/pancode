// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Unified, gate- and distillation-targeted history miner for the idle memory scheduler.
 *
 * Stage B (model-free, 0 tokens, 0 slots) replays verified receipts against pending repo claims
 * (`claimDemonstration`), extracts option-only fix pairs (`fixPairOf` at equal `workspaceEpoch`),
 * and files novel `provenRecipes`.
 *
 * Stage C (strictly idle `memory.history` LLM pass) runs only when Stage B leaves novel,
 * checkout-live, non-tombstoned command or distillation-usable source evidence. Every returned
 * lesson is re-checked against evidence, path safety, tombstones and existing claims; ungrounded
 * notes are never filed. Preempts immediately on `turn-start` or interactive `memory.classify`.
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
import {
	forgetKey,
	forgetTextKey,
	isMemoryRecordExpired,
	type MemoryTombstone,
	readMemoryTombstones,
} from "./forget.js";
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
import type { TaskMemoryTelemetrySink } from "./memory-events.js";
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
const HISTORY_DEPTHS = [
	{ afterIdleMs: 0, horizonMs: 7 * DAY_MS, maxChars: 6_000, timeoutScale: 1 },
	{ afterIdleMs: 3 * 60_000, horizonMs: 30 * DAY_MS, maxChars: 8_000, timeoutScale: 1.5 },
	{ afterIdleMs: 15 * 60_000, horizonMs: Number.POSITIVE_INFINITY, maxChars: 12_000, timeoutScale: 2 },
] as const;

/** Clears `semantic-session-title.ts`'s 15 s trailing debounce so titles stay uncontended. */
const HISTORY_MODEL_IDLE_MS = 20_000;
const HISTORY_SOURCE_IDLE_MS = 60_000;
const HISTORY_MODEL_BURST_CALLS = 2;
const HISTORY_SOURCE_BURST_CALLS = 1;
const HISTORY_MAX_UNAPPROVED_SOURCE_NOTES = 12;
const HISTORY_READ_BYTES_PER_WAKE = 8 * 1024 * 1024;
const HISTORY_UNANSWERED_LIMIT = 2;
/** Unanswered tries one slice gets before the cursor moves past it: three turns of `HISTORY_UNANSWERED_LIMIT` each. */
const HISTORY_SLICE_UNANSWERED_LIMIT = 6;
const DISCOVERY_MIN_MS = 60_000;
const DISCOVERY_MAX_MS = 10 * 60_000;
const SOURCE_QUOTE_MIN_CHARS = 12;
const COMMITTED_SLICE_LIMIT = 512;

type HistoryDepth = (typeof HISTORY_DEPTHS)[number];
type HistoryModelMode = "command" | "source" | "both";

export interface HistoryHeldObservation {
	memoryId: string;
	sessionId: string;
	kind: "held";
	prompted: false;
}

interface MemoryGuardianHistoryStepInput {
	idleMs: number;
	scopeKey: string;
	signal: AbortSignal;
	isCurrent(): boolean;
	/** Called only once a model step begins, keeping idle scans from flickering guardian state. */
	onBusy(): void;
}

interface MemoryGuardianHistoryStepResult {
	outcome: MemoryStepLaunchOutcome;
	nextDelayMs?: number | null;
}

export interface MemoryGuardianHistoryTask {
	enabled(): boolean;
	/** Abort any in-flight `memory.history` model call and yield its slice. Returns true if active. */
	preempt(): boolean;
	/** Wait briefly for an aborted in-flight `memory.history` call to release its endpoint slot. */
	whenIdle?(timeoutMs?: number): Promise<void>;
	onWake(reason: "turn-start" | "turn-end" | "step-settled" | "settings" | "ready"): void;
	reset(): void;
	runIdleStep(input: MemoryGuardianHistoryStepInput): Promise<MemoryGuardianHistoryStepResult>;
}

export interface HistoryMinerClient {
	getModelClient(): TaskMemoryModelClient | null;
	getModelMaxTokens(configuredMaxTokens: number): number;
	backgroundEndpointBusy(): boolean;
}

interface HistoryMinerDeps {
	enabled(): boolean;
	currentSessionId?: () => string | null;
	dataDir(): string | null;
	workspaceRoot(): string;
	historySource(): HistoryReviewSource | null;
	client: HistoryMinerClient;
	settings(): { maxTokens: number; timeoutMs: number };
	getKeptLessons(): readonly KeptLesson[];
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
	/** Counted on the slice, not the session: a turn end resets the session count, and the slice would retry forever. */
	unanswered: number;
	/** Grounded lessons already mined from this slice awaiting a store write retry (never re-runs the model). */
	pendingFiling?: HistoryLessons;
}

interface RepoContext {
	repoRecords: MemoryRecord[];
	tombstones: ReadonlyMap<string, MemoryTombstone>;
	claimedCommandKeys: Set<string>;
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
	const committedSlices = new Set<string>();

	const sliceCommitKey = (slice: HistoryReviewSlice): string =>
		`${slice.advance.key}@${slice.advance.cursor.identity}:${slice.advance.cursor.offset}`;

	const commitSlice = (owner: HistoryReviewSource, slice: HistoryReviewSlice): void => {
		const key = sliceCommitKey(slice);
		if (committedSlices.size >= COMMITTED_SLICE_LIMIT && !committedSlices.has(key)) {
			const oldest = committedSlices.values().next().value;
			if (oldest !== undefined) committedSlices.delete(oldest);
		}
		committedSlices.add(key);
		owner.commit(slice);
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
				pending.catch(() => undefined),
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
		heldSlice = null;
		committedSlices.clear();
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
			if (reason === "turn-end" || reason === "settings") unanswered = 0;
		},
		reset,
		async runIdleStep(input) {
			if (!deps.enabled()) {
				source = null;
				heldSlice = null;
				return { outcome: "none", nextDelayMs: null };
			}
			if (input.scopeKey !== sourceScope) {
				source = null;
				heldSlice = null;
				committedSlices.clear();
				sourceScope = input.scopeKey;
			}
			const workspaceRoot = deps.workspaceRoot();
			const dataDir = deps.dataDir();
			const repository = canonicalMemoryRepositoryIdentity(workspaceRoot);
			const resumed = heldSlice !== null;

			if (heldSlice === null) {
				source ??= deps.historySource();
				if (source === null) return { outcome: "none", nextDelayMs: null };
				const depthIndex = HISTORY_DEPTHS.reduce((best, d, i) => (d.afterIdleMs <= input.idleMs ? i : best), 0);
				const depth = HISTORY_DEPTHS[depthIndex] ?? HISTORY_DEPTHS[0];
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
				if (committedSlices.has(sliceCommitKey(slice))) {
					source = null;
					return { outcome: "none", nextDelayMs: discoveryBackoff() };
				}
				const activeSessionId = deps.currentSessionId?.() ?? null;
				if (activeSessionId !== null && slice.sessionId === activeSessionId) {
					commitSlice(owner, slice);
					return { outcome: "none", nextDelayMs: 0 };
				}
				if (modelCalls < HISTORY_MODEL_BURST_CALLS) discoveryMs = DISCOVERY_MIN_MS;

				const stageB = await runDeterministicStage(deps, slice, dataDir, workspaceRoot, repository, safeKeptLessons());
				if (!input.isCurrent()) return { outcome: "none", nextDelayMs: null };
				if (!stageB.ok) return { outcome: "yielded" };

				const mode = classifySliceForModel(slice, dataDir, workspaceRoot, repository, stageB.claimedKeys);
				if (mode === null) {
					commitSlice(owner, slice);
					return { outcome: "ran", nextDelayMs: 0 };
				}
				heldSlice = { slice, owner, depth, mode, stageBClaimedKeys: stageB.claimedKeys, unanswered: 0 };
			}

			const current = heldSlice;
			const retryingFiling = current.pendingFiling !== undefined;
			let burstDelay: number | null = null;
			if (!retryingFiling) {
				const gate = modelGateDelay(current.mode, input.idleMs, modelCalls, sourceModelCalls, modelHoldUntil);
				if (gate === "drop-source") {
					commitSlice(current.owner, current.slice);
					heldSlice = null;
					return { outcome: "ran", nextDelayMs: 0 };
				}
				if (gate > 0) return { outcome: "none", nextDelayMs: gate };
				if (deps.sideRoleBusy?.() === true || deps.client.backgroundEndpointBusy()) return { outcome: "yielded" };

				// Re-verify a held slice before spending an LLM call in case a live turn or /forget already covered it.
				if (resumed) {
					const freshMode = classifySliceForModel(
						current.slice,
						dataDir,
						workspaceRoot,
						repository,
						current.stageBClaimedKeys,
					);
					if (freshMode === null) {
						commitSlice(current.owner, current.slice);
						heldSlice = null;
						return { outcome: "ran", nextDelayMs: 0 };
					}
					current.mode = freshMode;
				}

				input.onBusy();
				const preemptController = new AbortController();
				inFlightPreempt = preemptController;
				const run = runModelStage(
					deps,
					current,
					input,
					dataDir,
					workspaceRoot,
					repository,
					safeKeptLessons(),
					preemptController.signal,
				);
				inFlightModelStep = run;
				let stage: HistoryModelStageResult;
				try {
					stage = await run;
				} finally {
					if (inFlightPreempt === preemptController) inFlightPreempt = null;
					if (inFlightModelStep === run) inFlightModelStep = null;
				}
				if (stage.status === "unanswered") {
					unanswered += 1;
					current.unanswered += 1;
					if (current.unanswered >= HISTORY_SLICE_UNANSWERED_LIMIT) {
						commitSlice(current.owner, current.slice);
						heldSlice = null;
					}
					return {
						outcome: stage.unavailable === true || unanswered >= HISTORY_UNANSWERED_LIMIT ? "unavailable" : "ran",
					};
				}
				if (stage.status === "outcome") return { outcome: stage.outcome };
				unanswered = 0;
				modelCalls += 1;
				if (current.mode === "source") sourceModelCalls += 1;
				if (modelCalls >= HISTORY_MODEL_BURST_CALLS) {
					burstDelay = discoveryBackoff();
					modelHoldUntil = performance.now() + burstDelay;
				}
				if (stage.lessons !== null) current.pendingFiling = stage.lessons;
			}

			if (current.pendingFiling !== undefined) {
				let toFile: HistoryLessons | null = current.pendingFiling;
				if (retryingFiling) {
					// Revalidate quoted checkout evidence and tombstones before retrying a failed store write,
					// because files or decisions may have changed since the model stage ran.
					const revalidated = filterMinedLessons(
						current.pendingFiling.grounded,
						current.slice,
						current.mode,
						workspaceRoot,
						dataDir,
						repository,
						current.stageBClaimedKeys,
					);
					toFile =
						revalidated.grounded.length > 0
							? {
									...current.pendingFiling,
									grounded: revalidated.grounded,
									commandVerified: revalidated.commandVerified,
								}
							: null;
				}
				if (toFile !== null) {
					current.pendingFiling = toFile;
					try {
						const filing = (await deps.onHistoryLessons(toFile)) ?? "filed";
						if (!input.isCurrent()) return { outcome: "none", nextDelayMs: null };
						if (filing === "failed") return { outcome: "yielded" };
					} catch {
						if (!input.isCurrent()) return { outcome: "none", nextDelayMs: null };
						return { outcome: "yielded" };
					}
				}
				Reflect.deleteProperty(current, "pendingFiling");
			}
			commitSlice(current.owner, current.slice);
			heldSlice = null;
			if (burstDelay !== null) {
				modelHoldUntil = performance.now() + burstDelay;
				return { outcome: "ran", nextDelayMs: burstDelay };
			}
			const remainingHold = modelHoldUntil - performance.now();
			return { outcome: "ran", nextDelayMs: remainingHold > 0 ? remainingHold : 0 };
		},
	};
}

function readRepoContext(
	dataDir: string | null,
	repository: MemoryRepositoryIdentity | null,
	extraClaimedKeys?: ReadonlySet<string>,
): RepoContext | null {
	if (repository === null) return null;
	if (dataDir === null) return { repoRecords: [], tombstones: new Map(), claimedCommandKeys: new Set(extraClaimedKeys) };
	try {
		const now = new Date();
		const repoRecords = readMemoryStoreSnapshot(dataDir).records.filter(
			(record) => !isMemoryRecordExpired(record, now) && repositoryApplies(record, repository),
		);
		const claimedCommandKeys = new Set(extraClaimedKeys);
		for (const record of repoRecords) {
			for (const key of commandRefKeys(record.evidenceRefs)) claimedCommandKeys.add(key);
			if (record.claim?.kind === "command") claimedCommandKeys.add(record.claim.command.key);
			if (record.claim?.kind === "fix") claimedCommandKeys.add(record.claim.fixed.key);
		}
		return { repoRecords, tombstones: readMemoryTombstones(dataDir), claimedCommandKeys };
	} catch {
		return null;
	}
}

function isClaimTombstoned(
	repository: MemoryRepositoryIdentity,
	claim: MemoryClaim,
	lesson: string,
	tombstones: ReadonlyMap<string, MemoryTombstone>,
): boolean {
	if (tombstones.size === 0) return false;
	return (
		tombstones.has(forgetKey({ scope: "repo", repository, claim, appliesWhen: [], lesson })) ||
		(lesson.length > 0 && tombstones.has(forgetTextKey(lesson)))
	);
}

/** Validate a novel, checkout-live, path-safe, non-tombstoned command claim. */
function validNovelCommand(
	command: string,
	roots: readonly string[],
	workspaceRoot: string,
	repository: MemoryRepositoryIdentity,
	claimedKeys: ReadonlySet<string>,
	tombstones: ReadonlyMap<string, MemoryTombstone>,
	lesson = "",
): CommandSegment | null {
	let seg: CommandSegment | null = null;
	for (const root of roots) {
		seg = commandSegment(command, root);
		if (seg !== null) break;
	}
	if (seg === null || claimedKeys.has(seg.key) || !exercisesWork(seg)) return null;
	if (!programResolves(seg.argv[0] ?? "", workspaceRoot)) return null;
	const cmd = claimCommand(seg);
	if (cmd === null) return null;
	const claim: MemoryClaim = { kind: "command", command: cmd };
	if (claimPathRefusal(claim, repository.key) !== null) return null;
	return isClaimTombstoned(repository, claim, lesson, tombstones) ? null : seg;
}

async function runDeterministicStage(
	deps: HistoryMinerDeps,
	slice: HistoryReviewSlice,
	dataDir: string | null,
	workspaceRoot: string,
	repository: MemoryRepositoryIdentity | null,
	kept: readonly KeptLesson[],
): Promise<{ ok: boolean; claimedKeys: Set<string> }> {
	const claimedKeys = new Set<string>();
	const runs = slice.commandRuns ?? [];
	if (dataDir === null || repository === null) return { ok: true, claimedKeys };

	const ctx = readRepoContext(dataDir, repository);
	if (ctx === null) return { ok: false, claimedKeys };

	// 1. Replay verified receipts against unapproved command/fix claims authored by other sessions.
	const receipts = runs.map((run) => ({ command: run.command, ok: run.ok }));
	if (receipts.length > 0) {
		const checkoutCheck = checkoutDeliveryCheck(canonicalCheckout(workspaceRoot).checkout);
		const scratchRoots = [tmpdir()];
		const verified: HistoryHeldObservation[] = [];
		const parentSessionId =
			typeof slice.parentSessionId === "string" && slice.parentSessionId.length > 0 ? slice.parentSessionId : null;
		for (const record of ctx.repoRecords) {
			const claim = record.claim;
			if (
				record.approved ||
				(record.regressions?.length ?? 0) > 0 ||
				record.supersedes !== undefined ||
				operatorDecided(record) ||
				(claim?.kind !== "command" && claim?.kind !== "fix") ||
				record.provenance?.sourceSessionId === slice.sessionId ||
				revisionAuthor(record) === slice.sessionId ||
				(parentSessionId !== null &&
					(record.provenance?.sourceSessionId === parentSessionId || revisionAuthor(record) === parentSessionId)) ||
				ctx.tombstones.has(forgetKey(record))
			)
				continue;
			const rev = memoryRevision(record);
			if (
				record.observations?.some(
					(obs) => obs.sessionId === slice.sessionId && obs.kind === "held" && obs.revision === rev,
				) ||
				checkoutCheck(record) !== null
			)
				continue;
			// Never record contradictions from older history: an older session cannot refute a newer lesson.
			if (claimDemonstration(claim, receipts, slice.root, scratchRoots) === "held") {
				verified.push({ memoryId: record.id, sessionId: slice.sessionId, kind: "held", prompted: false });
			}
		}
		if (verified.length > 0) {
			try {
				if ((await deps.onHistoryObservations?.(verified)) === false) return { ok: false, claimedKeys };
			} catch {
				return { ok: false, claimedKeys };
			}
		}
	}

	const filingRoot = canonicalMemoryRepositoryIdentity(slice.root) !== null ? slice.root : workspaceRoot;
	const decidedClaimKeys = new Set(
		ctx.repoRecords.filter((record) => record.approved || operatorDecided(record)).map((record) => forgetKey(record)),
	);

	// 2. Option-only fix pairs at equal workspaceEpoch.
	for (const pair of extractHistoryFixPairs(
		runs,
		slice.root,
		workspaceRoot,
		repository,
		ctx.tombstones,
		decidedClaimKeys,
	)) {
		try {
			const id = await fileFixNote(dataDir, {
				sessionId: slice.sessionId,
				cwd: filingRoot,
				failed: pair.failed,
				fixed: pair.fixed,
			});
			if (id !== null) {
				claimedKeys.add(pair.fixed.key);
				ctx.claimedCommandKeys.add(pair.fixed.key);
			}
		} catch {
			return { ok: false, claimedKeys };
		}
	}

	// 3. Proven recipes (`trap_fix` and `read_run`) not already claimed, dead or tombstoned.
	const bank = new TaskMemoryBank();
	for (const recipe of provenRecipes({ commandRuns: runs, observedReads: slice.observedReads }, slice.root)) {
		const seg = validNovelCommand(
			recipe.command,
			[slice.root],
			workspaceRoot,
			repository,
			ctx.claimedCommandKeys,
			ctx.tombstones,
			recipe.content,
		);
		if (seg === null || recipeAlreadyClaimed(recipe, kept)) continue;
		bank.saveKnowledge(recipe.content, { durable: true, evidenceCommand: recipe.command });
		claimedKeys.add(seg.key);
		ctx.claimedCommandKeys.add(seg.key);
	}
	const recipeEntries = bank.snapshot().knowledge.filter((entry) => entry.durable === true);
	if (recipeEntries.length > 0) {
		try {
			const filing =
				(await deps.onHistoryLessons({
					sessionId: slice.sessionId,
					root: filingRoot,
					grounded: recipeEntries,
					ungrounded: [],
					commandVerified: recipeEntries.map((entry) => entry.id),
				})) ?? "filed";
			if (filing === "failed") return { ok: false, claimedKeys };
		} catch {
			return { ok: false, claimedKeys };
		}
	}
	return { ok: true, claimedKeys };
}

type HistoryModelStageResult =
	| { status: "mined"; lessons: HistoryLessons | null }
	| { status: "unanswered"; unavailable?: true }
	| { status: "outcome"; outcome: MemoryStepLaunchOutcome };

/**
 * True when a `client_error` reached the provider and was rejected as a request/slice failure rather than an
 * infrastructure outage (cold slot, auth, admission, transport, rate limit, or 5xx). Counting these lets the
 * cursor advance past a slice a provider keeps rejecting with HTTP 400 while outages leave the slice uncounted.
 */
function isSliceClientRejection(result: TaskMemoryPolicyResult): boolean {
	if (result.reason !== "client_error") return false;
	const failure = result.usage?.failure;
	if (failure === undefined) return true;
	if (!failure.invoked) return false;
	if (failure.stage === "auth" || failure.stage === "admission" || failure.stage === "transport") return false;
	if (
		failure.httpStatus === 401 ||
		failure.httpStatus === 403 ||
		failure.httpStatus === 409 ||
		failure.httpStatus === 429 ||
		(failure.httpStatus !== null && failure.httpStatus >= 500)
	) {
		return false;
	}
	return true;
}

async function runModelStage(
	deps: HistoryMinerDeps,
	held: HeldHistorySlice,
	input: MemoryGuardianHistoryStepInput,
	dataDir: string | null,
	workspaceRoot: string,
	repository: MemoryRepositoryIdentity | null,
	kept: readonly KeptLesson[],
	preemptSignal: AbortSignal,
): Promise<HistoryModelStageResult> {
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

	const combinedSignal = AbortSignal.any([input.signal, preemptSignal]);
	const isCurrent = () => input.isCurrent() && !preemptSignal.aborted;
	const live = deps.settings();
	const bank = new TaskMemoryBank();
	const systemPrompt = buildHistoryMinerSystemPrompt(held.mode);

	const runAttempt = async (selected: TaskMemoryModelClient): Promise<TaskMemoryPolicyResult> => {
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
		recordModelTelemetry(
			deps.telemetry,
			result,
			selected,
			process.hrtime.bigint() - started,
			taskMemoryBankDelta(before, bank.snapshot()),
		);
		return result;
	};

	const result = await runAttempt(client);
	if (preemptSignal.aborted || result.reason === "endpoint_busy" || result.reason === "endpoint_preempted") {
		return { status: "outcome", outcome: "yielded" };
	}
	if (!input.isCurrent()) return { status: "outcome", outcome: "none" };
	if (BACKGROUND_SKIP_REASONS.has(result.reason as BackgroundSkipReason)) {
		return { status: "outcome", outcome: "skipped" };
	}
	if (isSliceClientRejection(result)) {
		return { status: "unanswered", unavailable: true };
	}
	if (
		result.reason === "client_error" ||
		result.reason === "information_flow_blocked" ||
		result.reason === "no_client"
	) {
		return { status: "outcome", outcome: "unavailable" };
	}
	if (result.decision === "timeout" || result.decision === "malformed") return { status: "unanswered" };

	const lessons = bank.snapshot().knowledge.filter((entry) => entry.durable === true);
	const filtered = filterMinedLessons(
		lessons,
		held.slice,
		held.mode,
		workspaceRoot,
		dataDir,
		repository,
		held.stageBClaimedKeys,
	);
	if (filtered.grounded.length > 0) {
		const filingRoot = canonicalMemoryRepositoryIdentity(held.slice.root) !== null ? held.slice.root : workspaceRoot;
		return {
			status: "mined",
			lessons: {
				sessionId: held.slice.sessionId,
				root: filingRoot,
				grounded: filtered.grounded,
				ungrounded: [],
				commandVerified: filtered.commandVerified,
			},
		};
	}
	return { status: "mined", lessons: null };
}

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
	const emitted = new Set<string>();

	for (const run of runs) {
		const epoch = run.workspaceEpoch ?? 0;
		const segments = commandSegments(run.command, sliceRoot);
		if (!run.ok) {
			const [segment] = segments;
			if (segments.length !== 1 || segment === undefined || !exercisesWork(segment)) continue;
			const subject = commandSubject(segment.argv, sliceRoot);
			if (subject !== null) waiting.set(subject.key, { segment, epoch });
			continue;
		}
		for (const segment of segments) {
			if (!exercisesWork(segment)) continue;
			const subject = commandSubject(segment.argv, sliceRoot);
			const open = subject === null ? undefined : waiting.get(subject.key);
			if (subject === null || open === undefined) continue;
			if (open.epoch !== epoch || open.segment.key === segment.key) {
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
			const key = forgetKey({ scope: "repo", repository, claim, appliesWhen: [], lesson: "" });
			if (emitted.has(key) || decidedClaimKeys.has(key) || tombstones.has(key)) continue;
			emitted.add(key);
			pairs.push({ failed: open.segment, fixed: segment });
		}
	}
	return pairs;
}

function classifySliceForModel(
	slice: HistoryReviewSlice,
	dataDir: string | null,
	workspaceRoot: string,
	repository: MemoryRepositoryIdentity | null,
	stageBClaimedKeys: ReadonlySet<string>,
): HistoryModelMode | null {
	const ctx = readRepoContext(dataDir, repository, stageBClaimedKeys);
	if (ctx === null || repository === null) return null;

	let hasNovelCmd = false;
	let cmdHasContext = slice.hasFailure === true || slice.hadVerify === true || slice.observedReads.size > 0;
	for (const command of slice.succeededCommands) {
		const seg = validNovelCommand(
			command,
			[slice.root],
			workspaceRoot,
			repository,
			ctx.claimedCommandKeys,
			ctx.tombstones,
		);
		if (seg === null) continue;
		ctx.claimedCommandKeys.add(seg.key);
		hasNovelCmd = true;
		if (seg.assignments.length > 0 || executedFile(seg, workspaceRoot) !== null) cmdHasContext = true;
	}
	const hasCommandSignal = hasNovelCmd && cmdHasContext;

	const coveredPaths = new Set(
		ctx.repoRecords.flatMap((r) => r.evidenceRefs.flatMap((ref) => parseSourceEvidenceRef(ref)?.path ?? [])),
	);
	const unapprovedSources = ctx.repoRecords.filter((r) => !r.approved && r.claim?.kind === "source").length;
	let liveReadPaths = 0;
	let novelReadPath = false;
	if (unapprovedSources < HISTORY_MAX_UNAPPROVED_SOURCE_NOTES && slice.observedReads.size >= 2) {
		for (const [rawPath, snippets] of slice.observedReads) {
			const relPath = repositoryRelativePath(rawPath, [workspaceRoot]);
			const content = relPath === null ? null : readInsideRoot(workspaceRoot, relPath);
			if (relPath === null || content === null) continue;
			const flat = collapseWhitespace(content);
			if (
				!snippets.some((s) => {
					const q = collapseWhitespace(s);
					return q.length >= SOURCE_QUOTE_MIN_CHARS && flat.includes(q);
				})
			)
				continue;
			liveReadPaths += 1;
			if (!coveredPaths.has(relPath)) novelReadPath = true;
		}
	}
	const hasSourceSignal = liveReadPaths >= 2 && novelReadPath;
	return hasCommandSignal && hasSourceSignal ? "both" : hasCommandSignal ? "command" : hasSourceSignal ? "source" : null;
}

function filterMinedLessons(
	lessons: ReadonlyArray<TaskMemoryEntry>,
	slice: HistoryReviewSlice,
	mode: HistoryModelMode,
	workspaceRoot: string,
	dataDir: string | null,
	repository: MemoryRepositoryIdentity | null,
	stageBClaimedKeys: ReadonlySet<string>,
): { grounded: TaskMemoryEntry[]; commandVerified: string[] } {
	if (lessons.length === 0 || repository === null) return { grounded: [], commandVerified: [] };
	const ctx = readRepoContext(dataDir, repository, stageBClaimedKeys) ?? {
		repoRecords: [],
		tombstones: new Map(),
		claimedCommandKeys: new Set(stageBClaimedKeys),
	};
	const existingSourceRefs = new Set(
		ctx.repoRecords.flatMap((record) => record.evidenceRefs.filter((ref) => ref.startsWith("source:"))),
	);
	const grounded: TaskMemoryEntry[] = [];
	const commandVerified: string[] = [];

	for (const entry of lessons) {
		if (ctx.tombstones.has(forgetTextKey(entry.content))) continue;
		const kind = lessonEvidence(entry, {
			succeededCommands: slice.succeededCommands,
			observedReads: slice.observedReads,
			workspaceRoot,
		});
		if (kind === null) continue;

		if (kind === "command") {
			if (mode === "source" || !entry.evidenceCommand?.trim()) continue;
			const seg = validNovelCommand(
				entry.evidenceCommand.trim(),
				[workspaceRoot, slice.root],
				workspaceRoot,
				repository,
				ctx.claimedCommandKeys,
				ctx.tombstones,
				entry.content,
			);
			if (seg === null) continue;
			ctx.claimedCommandKeys.add(seg.key);
			grounded.push(entry);
			commandVerified.push(entry.id);
			continue;
		}

		if (mode === "command" || entry.evidenceSource === undefined) continue;
		const relPath = repositoryRelativePath(entry.evidenceSource.path, [workspaceRoot]);
		if (relPath === null) continue;
		const ref = sourceEvidenceRef(relPath, entry.evidenceSource.quote);
		const parsed = existingSourceRefs.has(ref) ? null : parseSourceEvidenceRef(ref);
		if (parsed === null) continue;
		const claim: MemoryClaim = { kind: "source", path: parsed.path, spanHash: parsed.spanHash };
		if (
			claimPathRefusal(claim, repository.key) !== null ||
			isClaimTombstoned(repository, claim, entry.content, ctx.tombstones)
		)
			continue;
		const subject = lessonSubject(entry.content);
		if (subject.paths.length + subject.commands.length + subject.envVars.length === 0) continue;
		existingSourceRefs.add(ref);
		grounded.push(entry);
	}
	return { grounded, commandVerified };
}

function recordModelTelemetry(
	telemetry: TaskMemoryTelemetrySink | undefined,
	result: TaskMemoryPolicyResult,
	client: TaskMemoryModelClient,
	elapsed: bigint,
	bankDelta: ReturnType<typeof taskMemoryBankDelta>,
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

function buildHistoryMinerSystemPrompt(mode: HistoryModelMode): string {
	const lines = [
		"You mine an excerpt of an earlier coding session in this repository for durable, evidence-grounded lessons. Never call tools.",
		"Answer with exactly two lines and no markdown fences:",
		"Line 1: <operations>[JSON array of 0, 1 or 2 objects]</operations>",
		"Line 2: <no_intervention/>",
		"Nothing worth keeping: <operations>[]</operations>\\n<no_intervention/>",
	];
	if (mode === "command" || mode === "both") {
		lines.push(
			'Command lesson (copy everything after "ok: " verbatim without "ok: ", and repeat it inside backticks in content):',
			'<operations>[{"op":"save_lesson","content":"Run repository checks with `APP_TEST_RUNTIME=local node scripts/check.mjs`.","command":"APP_TEST_RUNTIME=local node scripts/check.mjs"}]</operations>',
		);
	}
	if (mode === "source" || mode === "both") {
		lines.push(
			'Source lesson (repo-relative read path and verbatim quote >= 12 chars from after "=>", also in content):',
			'<operations>[{"op":"save_lesson","content":"In src/config.ts, settings load from `loadLayeredSettings(cwd)`.","source":"src/config.ts","quote":"loadLayeredSettings(cwd)"}]</operations>',
		);
	}
	const grounding =
		mode === "command"
			? 'Never emit a lesson without verbatim "command" (no "ok: " prefix).'
			: mode === "source"
				? 'Never emit a lesson without both "source" and "quote".'
				: 'Every lesson MUST carry either verbatim "command" (no "ok: " prefix) OR both "source" and "quote".';
	lines.push(
		'Rules: use "op":"save_lesson", escape " as \\", keep only durable facts not already under \'Lessons already kept\', never record task progress or ungrounded prose. ' +
			`${grounding} Most excerpts teach nothing new: answer <operations>[]</operations>.`,
	);
	return lines.join("\n");
}
