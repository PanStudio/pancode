// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * ContextFold's session-control half: the structural eviction stage, the replay
 * rebuild every reduction ends on, and the one publication a summary checkpoint
 * or a step checkpoint runs after its entry is on the ledger. The turn context
 * owns the state these read and write and lends it through the port; this
 * module keeps one record of its own, the automatic eviction it last held on a
 * full-reseed route, which holds that stage until the context grows (C-3).
 */

import type { PancodeSettings } from "../core/config.js";
import { sessionTelemetryContext } from "../core/telemetry/context.js";
import type { ContextFoldPayload, ContextPrunedPayload } from "../core/telemetry/live-events.js";
import type { ContextActivityStatus } from "../core/telemetry/session-vocabulary.js";
import { requestFits } from "../domains/context/budget/request-fit.js";
import type { FoldCheckpoint } from "../domains/context/fold/contract.js";
import { evictionPressure, overflowEvictionInputLimit } from "../domains/context/fold/pressure.js";
import { withinRearmBand } from "../domains/context/working-set/checkpoint.js";
import type { EvictionPlan, PolicyInput, WorkingSetPolicy } from "../domains/context/working-set/contract.js";
import { buildEvictionFields } from "../domains/context/working-set/engine.js";
import { foldWorkingSet } from "../domains/context/working-set/fold.js";
import { isTurnStart, protectionCutoffIndex } from "../domains/context/working-set/horizon.js";
import {
	type FoldPlan,
	planFold,
	recencyBlockedEligibleUnits,
	relaxedProtectLastSteps,
} from "../domains/context/working-set/plan.js";
import { resolveWorkingSetPolicy } from "../domains/context/working-set/policies/index.js";
import {
	type ClassifyCall,
	type SupersededCandidate,
	selectSuperseded,
} from "../domains/context/working-set/superseded.js";
import { selectVisibleEntries } from "../domains/context/working-set/visible.js";
import type { ContextCompactionVerdict } from "../domains/session/compaction/auto.js";
import { DEFAULT_KEEP_RECENT_TOKENS } from "../domains/session/compaction/defaults.js";
import { createTokenEstimator, estimateTokens } from "../domains/session/compaction/tokens.js";
import type { ContextSnapshot } from "../domains/session/context-accounting.js";
import type { SessionContract } from "../domains/session/contract.js";
import type { CompactionTrigger, EvictionAnchor, EvictionTrigger, SessionEntry } from "../domains/session/entries.js";
import { activePath } from "../domains/session/tree/active-path.js";
import { replaceEngineMessages } from "../engine/agent.js";
import type { AgentMessage } from "../engine/types.js";
import { renderEvictionSkipLine } from "./compaction-lines.js";
import type { ContinuityReductionHooks } from "./continuity-controller.js";
import {
	buildModelReplayAgentMessagesFromTurns,
	continuityContextFromSession,
	continuityRenderTime,
	renderModelReplay,
} from "./model-session-replay.js";
import { resolveFitOutputReserve } from "./output-reserve.js";
import { createReplayMessageConverter } from "./session-replay-messages.js";
import type { ExpectedColdReason, LiveContextEstimate, TurnContext, TurnContextDeps } from "./turn-context.js";
import type { AgentRuntime, TurnContextState } from "./turn-state.js";

/** The last reduction a context stage published, as `/context` reports it. */
interface CompactionEvent {
	stage: string;
	tokensBefore: number;
	tokensAfter: number;
	trigger: string;
}

/** What the fold reads and writes of the turn context that owns it. */
interface ContextFoldPort {
	deps: Pick<
		TurnContextDeps,
		"session" | "readSessionEntries" | "planEviction" | "bus" | "emitNotice" | "middleware" | "hostInserts"
	>;
	state: TurnContextState;
	liveContextEstimate(
		agentRuntime: AgentRuntime,
		pendingUserText?: string,
		replayMessages?: ReadonlyArray<AgentMessage>,
	): LiveContextEstimate;
	/** The overflow path's one count (A4): the live estimate or Pi's chars/3.5 count, whichever is larger. */
	overflowFitTokens(agentRuntime: AgentRuntime, pendingUserText?: string): number;
	/** Unmeasured A4 count over a hypothetical post-eviction replay before appending it to the ledger. */
	projectedOverflowTokens(
		agentRuntime: AgentRuntime,
		replayMessages: ReadonlyArray<AgentMessage>,
		pendingUserText?: string,
	): number;
	/** Whether the request now fits on the A4 count; a fit pins that count for the next main request. */
	pinOverflowFit(agentRuntime: AgentRuntime, pendingUserText?: string): boolean;
	/** `commit` seeds a live anchor from a replayed usage when none exists, so the carry has a figure (§4 Commit). */
	reconciledHistoryTokens(agentRuntime: AgentRuntime, commit?: boolean): number | null;
	/** What the carry will leave behind, stored on the eviction record; undefined with no live anchor (§4). */
	evictionAnchor(
		agentRuntime: AgentRuntime,
		historyTokens: number | null,
		tokensRemoved: number,
	): EvictionAnchor | undefined;
	carryReconciledAnchorThroughProjection(
		agentRuntime: AgentRuntime,
		historyTokens: number | null,
		tokensRemoved: number,
	): void;
	/** A rewrite the attestation did not describe: the next call re-anchors. */
	dropReconciledAnchor(): void;
	/** Capture the rebuilt context, make it the current snapshot and persist it. */
	publishSnapshot(
		agentRuntime: AgentRuntime,
		threshold: number | null,
		metadata?: Parameters<TurnContext["captureRuntimeContextSnapshot"]>[3],
	): ContextSnapshot;
	persistContextSnapshot(snapshot: ContextSnapshot): void;
	noteCompactionEvent(event: CompactionEvent): void;
	notifyMemoryCommit: TurnContext["notifyMemoryCommit"];
	resetCacheCallBaseline(): void;
	noteColdReason(reason: ExpectedColdReason): void;
	refreshLiveBudget(pendingUserText?: string): void;
	emitCompactionActivity(status: ContextActivityStatus, message: string): void;
	compactionFailureMessage(error: unknown): string;
	/** A working-set eviction's facts and figures for the compaction card, and its completed activity. */
	noteStructuralEviction(planned: EvictionPlan): void;
	/** After a summary rebuild: recompile the prompt when a posture generation is in force. */
	recompilePosturePrompt(agentRuntime: AgentRuntime): Promise<void>;
}

/** One stage's entry in a `context.fold` decision. */
type FoldStageEntry = ContextFoldPayload["stages"][number];

/** What one fold checkpoint decided, written as one `context.fold` event when it closes. */
export interface FoldDecision {
	/** One stage's outcome; a commit names the ledger record it wrote. */
	stage(entry: FoldStageEntry): void;
	/** A context size the checkpoint measured: the first is its before figure, the latest its after figure. */
	measure(tokens: number): void;
	/**
	 * A committed stage's own figures, as its `context.pruned` states them. Once one is reported, the event's before
	 * is the first committed stage's and its after the latest one's; a later re-measure no longer replaces them.
	 */
	committed(tokens: { tokensBefore: number; tokensAfter: number }): void;
	/** Writes the event when a stage was recorded; a checkpoint that reached no stage writes nothing. */
	close(): void;
}

interface FoldDecisionInput {
	checkpoint: FoldCheckpoint;
	agentRuntime: AgentRuntime;
	sessionId: string | undefined;
}

/**
 * Where a reduction ran, read from how it was asked for: overflow recovery, a
 * request about to carry a pending prompt, an operator command, or the guard
 * between tool batches.
 */
export function foldCheckpointFor(trigger: CompactionTrigger, pendingUserText: string | undefined): FoldCheckpoint {
	if (trigger === "overflow") return "overflow";
	if (pendingUserText !== undefined) return "submit";
	if (trigger === "force") return "operator";
	return trigger === "step" ? "step" : "tool_batch";
}

/** The expected cold-cache reason each committing stage notes. */
const COMMIT_CAUSE: Partial<Record<FoldStageEntry["stage"], NonNullable<ContextFoldPayload["cause"]>>> = {
	superseded: "observation_aging",
	working_set: "working_set_evict",
	llm_summary: "compaction",
	step_checkpoint: "step_checkpoint",
};

export interface FoldStageInput {
	agentRuntime: AgentRuntime;
	/** The checkpoint's decision, which this stage reports its outcome to. */
	decision: FoldDecision;
	session: SessionContract;
	settings: Readonly<PancodeSettings>;
	compactionThreshold: number;
	/** S0 runs: an uncached route, on a checkpoint that may evict (SPEC §3.4). */
	superseded: boolean;
	estimate: LiveContextEstimate;
	beforeSnapshotId: string | null;
	trigger: CompactionTrigger;
	originSession: string | undefined;
	pendingUserText: string | undefined;
	handoff: ContinuityReductionHooks | undefined;
	/** The loop guard's call identity and read test, for S0. */
	classify: ClassifyCall;
}

export interface EvictionStageInput extends FoldStageInput {
	/** Overflow on a known window: the stage plans to fit the request, not to the trigger. */
	requiredFit: boolean;
	/** The summary already failed: recover on fit alone rather than declining in favor of a stage that cannot run. */
	summaryFailed?: boolean;
	compactionWindow: number;
	workingSetTarget: number;
	shouldCompact(tokens: number): ContextCompactionVerdict;
	/** S1 runs: the checkpoint is past the trigger, or forced. False runs S0 alone. */
	structural: boolean;
	/** The fraction of the window at which the automatic trigger fires, counting the reserve for `tokens`. */
	triggerFraction(tokens: number): number;
}

interface EvictionStageResult {
	/** S1 placed items in an eviction record. */
	acted: boolean;
	/** An eviction record was written, by either stage. */
	committed: boolean;
	/** The eviction alone brought the context under the trigger, or fitted the request. */
	fit: boolean;
	/** Why the stage declined, held for the transcript until a summary follows. */
	skipNotice: string | null;
}

interface CheckpointPublicationInput {
	/** The checkpoint's turn id, which the ledger must already hold. */
	checkpointId: string;
	kind: "summary" | "step";
	agentRuntime: AgentRuntime;
	/** The snapshot captured before the checkpoint was written. */
	before: ContextSnapshot;
	threshold: number | null;
	snapshotMetadata?: Parameters<TurnContext["captureRuntimeContextSnapshot"]>[3];
	tokensBefore: number;
	pendingUserText: string | undefined;
	trigger: CompactionTrigger;
	sessionId: string | undefined;
}

interface CheckpointPublication {
	checkpointId: string;
	tokensBefore: number;
	tokensAfter: number;
}

/** The ledger holds a compaction checkpoint with this turn id. */
export function ledgerHoldsCheckpoint(entries: ReadonlyArray<SessionEntry>, checkpointId: string): boolean {
	return entries.some((entry) => entry.kind === "compactionSummary" && entry.turnId === checkpointId);
}

export interface ContextFold {
	beginDecision(input: FoldDecisionInput): FoldDecision;
	refreshAgentMessagesFromSession(agentRuntime: AgentRuntime): ReadonlyArray<SessionEntry>;
	runEvictionStage(input: EvictionStageInput): EvictionStageResult;
	/** The one publication for a checkpoint of either kind, keyed on the id the ledger confirmed. */
	publishCheckpoint(input: CheckpointPublicationInput): Promise<CheckpointPublication>;
	/**
	 * An automatic eviction this fold held below the minimum yield holds the working-set stage, never the checkpoint:
	 * true while the same session, branch, user turn, pending prompt and newest reduction have grown by less than
	 * `rearmFraction` of the window. Anything else drops the hold.
	 */
	autoEvictionHeld(input: AutoEvictionHoldInput): boolean;
	/** Session or branch navigation: a held automatic eviction described the history this context left. */
	resetAutoHold(): void;
}

interface AutoEvictionHoldInput {
	agentRuntime: AgentRuntime;
	projectedTokens: number;
	contextWindow: number;
	rearmFraction: number;
	pendingUserText: string | undefined;
}

/** Copilot SDK sessions reseed the whole request when the history diverges, so any eviction costs the cache (XR-40). */
const fullReseedRoute = (agentRuntime: AgentRuntime): boolean => agentRuntime.agent.state.model?.api === "copilot-sdk";

/**
 * Why the working-set stage declined, said in the terms the operator can act
 * on. The two cases are worth separating: a session whose every turn is inside
 * `protectLastTurns` was never offered a candidate, while a longer one was
 * offered candidates the policy refused. The first is the shape smoke pass 2
 * found (G1), and the setting it names is the one that changes it.
 */
function evictionSkipMessage(
	visibleEntries: ReadonlyArray<SessionEntry>,
	workingSet: Readonly<{ protectLastTurns: number; protectLastSteps: number; policy: string }>,
	policyId: string,
	recencyBlocked: boolean,
): string {
	const turns = visibleEntries.filter(isTurnStart).length;
	// Only claim every visible turn/step sits inside the window when the cutoff is literally zero.
	const allProtected = recencyBlocked && protectionCutoffIndex(visibleEntries, workingSet) === 0;
	return renderEvictionSkipLine({
		reason: allProtected ? "all-protected" : "nothing-evictable",
		turns,
		protectLastTurns: workingSet.protectLastTurns,
		protectLastSteps: workingSet.protectLastSteps,
		policyId,
	});
}

/**
 * Shared retained-suffix token budget used by both S2 (`keepRecentTokens` / `retainedTargetTokens`)
 * and S1's pre-summary token-horizon retry. History space is measured below the automatic trigger,
 * shrinking the suffix share down to 10% as a cumulative checkpoint grows (bt-18).
 */
export function computeRetainedSuffixBudget(input: {
	estimate: LiveContextEstimate;
	knownWindow: boolean;
	compactionWindow: number;
	compactionThreshold: number;
	ceilingTokens: number;
	fitOutputReserve: number;
	triggerTokens: number;
	activeEntries: ReadonlyArray<SessionEntry>;
}): { keepRecentTokens: number; retainedTargetTokens: number } {
	const { estimate, knownWindow, compactionWindow, compactionThreshold, ceilingTokens, fitOutputReserve } = input;
	const inputTarget = knownWindow
		? Math.min(compactionWindow * compactionThreshold, estimate.contextWindow - fitOutputReserve)
		: ceilingTokens;
	const staticTokens = estimate.breakdown.systemPromptTokens + estimate.breakdown.toolSchemaTokens;
	const calibration = Math.max(
		0,
		estimate.tokens - staticTokens - estimate.breakdown.messageTokens - estimate.breakdown.pendingUserTokens,
	);
	const fixedTokens = staticTokens + estimate.breakdown.pendingUserTokens + calibration;
	const belowTrigger = Math.min(inputTarget, input.triggerTokens) - fixedTokens;
	const historyBudget = belowTrigger > 0 ? belowTrigger : inputTarget - fixedTokens;
	let checkpoint: SessionEntry | undefined;
	for (let i = input.activeEntries.length - 1; i >= 0; i -= 1) {
		if (input.activeEntries[i]?.kind === "compactionSummary") {
			checkpoint = input.activeEntries[i];
			break;
		}
	}
	const checkpointShare = checkpoint && historyBudget > 0 ? estimateTokens(checkpoint) / historyBudget : 0.3;
	const suffixShare = Math.min(0.3, Math.max(0.1, 0.6 - checkpointShare));
	return {
		keepRecentTokens: Math.min(DEFAULT_KEEP_RECENT_TOKENS, Math.max(1, Math.floor(historyBudget * suffixShare))),
		retainedTargetTokens: Math.floor(historyBudget * 0.6),
	};
}

/**
 * Pre-summary retry when large reads fill `protectLastSteps`: narrow the step horizon to the trailing
 * steps fitting S2's retained-suffix token budget, and accept that plan only if it clears the checkpoint
 * on the post-eviction counting basis without falling through to S2.
 */
function retryWithTokenHorizon(params: {
	folded: FoldPlan;
	policy: WorkingSetPolicy | null;
	supersededCandidates: ReadonlyArray<SupersededCandidate>;
	policyInput: PolicyInput;
	entries: ReadonlyArray<SessionEntry>;
	activeLeafTurnId: string | null;
	session: SessionContract;
	planner: TurnContextDeps["planEviction"];
	port: Pick<
		ContextFoldPort,
		"liveContextEstimate" | "projectedOverflowTokens" | "reconciledHistoryTokens" | "evictionAnchor"
	>;
	agentRuntime: AgentRuntime;
	estimate: LiveContextEstimate;
	pendingUserText: string | undefined;
	effectiveWindow: number;
	compactionWindow: number;
	compactionThreshold: number;
	requiredFit: boolean;
	yieldLimit: number | undefined;
	triggerFraction: (tokens: number) => number;
	shouldCompact: (tokens: number) => ContextCompactionVerdict;
}): {
	folded: FoldPlan;
	recencyBlocked: boolean;
	relaxedInsufficient: EvictionPlan | null;
	relaxedMissedYield: boolean;
} {
	const { folded, policy, supersededCandidates, policyInput, entries, activeLeafTurnId, session, planner, port } =
		params;
	const { agentRuntime, estimate, pendingUserText, effectiveWindow, compactionWindow, compactionThreshold } = params;
	const { requiredFit, yieldLimit } = params;
	const replayTokens = (plan: EvictionPlan): number => {
		// A synthetic leaf can make an eviction look visible on a branch where the actual append would not be.
		const pendingEntry: SessionEntry = {
			...buildEvictionFields(plan, { trigger: "pressure", pressureBefore: null, snapshotIdBefore: null }),
			turnId: `pending-eviction-${entries.length}`,
			parentTurnId: activeLeafTurnId,
			timestamp: "",
		};
		const projectedMessages = buildModelReplayAgentMessagesFromTurns([...entries, pendingEntry], {
			...(activeLeafTurnId ? { activeLeafTurnId } : {}),
			continuity: continuityContextFromSession(session),
		});
		return requiredFit
			? port.projectedOverflowTokens(agentRuntime, projectedMessages, pendingUserText)
			: port.liveContextEstimate(agentRuntime, pendingUserText, projectedMessages).tokens;
	};
	const carriedReconciledTokens = (plan: EvictionPlan): number => {
		const tokensRemoved = plan.tokensBefore - plan.tokensAfter;
		const historyTokens = port.reconciledHistoryTokens(agentRuntime, false);
		const anchor = port.evictionAnchor(agentRuntime, historyTokens, tokensRemoved);
		if (anchor !== undefined) {
			return (
				anchor.tokens +
				estimate.breakdown.pendingUserTokens +
				Math.max(0, estimate.breakdown.systemPromptTokens - anchor.sys) +
				Math.max(0, estimate.breakdown.toolSchemaTokens - anchor.tools)
			);
		}
		// Without a live anchor, commitEviction seeds from replayed usage (estimate.estimatedTokens when above projection).
		const projection =
			estimate.breakdown.systemPromptTokens +
			estimate.breakdown.messageTokens +
			estimate.breakdown.pendingUserTokens +
			estimate.breakdown.toolSchemaTokens;
		return estimate.estimatedTokens > projection ? Math.max(0, estimate.estimatedTokens - tokensRemoved) : 0;
	};
	const projectedTokens = (plan: EvictionPlan): number => Math.max(replayTokens(plan), carriedReconciledTokens(plan));
	const satisfiesCheckpoint = (tokensAfter: number): boolean =>
		requiredFit
			? requestFits(tokensAfter, resolveFitOutputReserve(agentRuntime, tokensAfter), effectiveWindow)
			: !params.shouldCompact(tokensAfter).shouldCompact;
	// If S0 alone clears the checkpoint on its post-commit count (projected replay plus any carried anchor),
	// S1 had no pressure left to act on (not recency-blocked).
	if (folded.plan !== null && (yieldLimit === undefined || folded.plan.tokensAfter <= yieldLimit)) {
		if (satisfiesCheckpoint(projectedTokens(folded.plan))) {
			return { folded, recencyBlocked: false, relaxedInsufficient: null, relaxedMissedYield: false };
		}
	}
	const s0Excluded = folded.plan !== null ? new Set(folded.plan.items.map((item) => item.ref.entry)) : undefined;
	const pinRecalledTwice =
		policy !== null &&
		"pinRecalledTwice" in policy &&
		(policy as { pinRecalledTwice?: unknown }).pinRecalledTwice === true;
	const recencyBlocked = recencyBlockedEligibleUnits(policyInput, pinRecalledTwice, s0Excluded);
	// Only composed structural policies enforce all absolute protection predicates on newly exposed steps.
	if (!recencyBlocked || !(effectiveWindow > 0) || policy === null || policy.id === "age-horizon") {
		return { folded, recencyBlocked, relaxedInsufficient: null, relaxedMissedYield: false };
	}
	const active = activePath(entries, activeLeafTurnId ?? undefined);
	const { keepRecentTokens } = computeRetainedSuffixBudget({
		estimate,
		knownWindow: true,
		compactionWindow,
		compactionThreshold,
		ceilingTokens: compactionWindow,
		fitOutputReserve: resolveFitOutputReserve(agentRuntime, estimate.tokens),
		triggerTokens: Math.floor(params.triggerFraction(estimate.tokens) * compactionWindow),
		activeEntries: active,
	});
	const relaxedSteps = relaxedProtectLastSteps(policyInput, keepRecentTokens);
	if (relaxedSteps === null) return { folded, recencyBlocked, relaxedInsufficient: null, relaxedMissedYield: false };
	const relaxed = planFold({
		policy,
		superseded: supersededCandidates,
		input: {
			...policyInput,
			settings: { ...policyInput.settings, protectLastSteps: relaxedSteps },
		},
		...(planner !== undefined ? { planner } : {}),
	});
	if (relaxed.plan !== null && relaxed.structural) {
		const postTokens = Math.max(relaxed.plan.tokensAfter, projectedTokens(relaxed.plan));
		const missedYield = yieldLimit !== undefined && postTokens > yieldLimit;
		if (!missedYield && satisfiesCheckpoint(postTokens)) {
			return { folded: relaxed, recencyBlocked, relaxedInsufficient: null, relaxedMissedYield: false };
		}
		return { folded, recencyBlocked, relaxedInsufficient: relaxed.plan, relaxedMissedYield: missedYield };
	}
	return { folded, recencyBlocked, relaxedInsufficient: null, relaxedMissedYield: false };
}

function createFoldDecision(bus: TurnContextDeps["bus"], input: FoldDecisionInput): FoldDecision {
	const { modelTier, promptCaching } = input.agentRuntime.runtimeResolution;
	const route: ContextFoldPayload["route"] = {
		...(modelTier !== undefined ? { modelTier } : {}),
		...(promptCaching !== undefined ? { promptCaching } : {}),
	};
	const stages: FoldStageEntry[] = [];
	let tokensBefore: number | null = null;
	let tokensAfter = 0;
	let reported: { tokensBefore: number; tokensAfter: number } | null = null;
	let closed = false;
	const figure = (tokens: number): number => Math.max(0, Math.round(tokens));
	return {
		stage: (entry) => {
			stages.push(entry);
		},
		measure: (tokens) => {
			tokensBefore ??= figure(tokens);
			tokensAfter = figure(tokens);
		},
		committed: (tokens) => {
			reported = {
				tokensBefore: reported?.tokensBefore ?? figure(tokens.tokensBefore),
				tokensAfter: figure(tokens.tokensAfter),
			};
		},
		close: () => {
			if (closed || stages.length === 0) return;
			closed = true;
			const cause = stages.filter((entry) => entry.outcome === "committed").at(-1)?.stage;
			const coldReason = cause === undefined ? undefined : COMMIT_CAUSE[cause];
			bus?.emit(
				"context.fold",
				{
					checkpoint: input.checkpoint,
					route,
					stages,
					...(reported ?? { tokensBefore: tokensBefore ?? tokensAfter, tokensAfter }),
					...(coldReason !== undefined ? { cause: coldReason } : {}),
				} satisfies ContextFoldPayload,
				sessionTelemetryContext(input.sessionId),
			);
		},
	};
}

export function createContextFold(port: ContextFoldPort): ContextFold {
	const { deps, state } = port;
	/**
	 * The automatic eviction last held below the minimum yield: the leaf it was planned at, what the request stood for
	 * (session, last user message on the path, pending prompt, newest reduction) and its size then.
	 */
	let autoHold: { leaf: string | null; key: string; tokens: number } | null = null;
	/** The request a hold stands for, and the path's turn ids; the hold's leaf must still be on that path. */
	const autoHoldIdentity = (pendingUserText: string | undefined): { key: string; path: Set<string> } => {
		const path = activePath(deps.readSessionEntries?.() ?? [], state.lastTurnId ?? undefined);
		let user: string | null = null;
		let reduction: string | null = null;
		for (const entry of path) {
			if (entry.kind === "message" && entry.role === "user") user = entry.turnId;
			if (entry.kind === "contextEviction" || entry.kind === "compactionSummary") reduction = entry.turnId;
		}
		const key = JSON.stringify([deps.session?.current()?.id ?? null, user, pendingUserText ?? null, reduction]);
		return { key, path: new Set(path.map((entry) => entry.turnId)) };
	};
	const autoEvictionHeld = (input: AutoEvictionHoldInput): boolean => {
		if (autoHold === null) return false;
		const hold = autoHold;
		const current = fullReseedRoute(input.agentRuntime) ? autoHoldIdentity(input.pendingUserText) : null;
		const held =
			current !== null &&
			current.key === hold.key &&
			(hold.leaf === null || current.path.has(hold.leaf)) &&
			withinRearmBand({
				projectedTokens: input.projectedTokens,
				contextWindow: input.contextWindow,
				rearmFraction: input.rearmFraction,
				lastEvictionTokensAfter: hold.tokens,
			});
		if (!held) autoHold = null;
		return held;
	};

	const refreshAgentMessagesFromSession = (agentRuntime: AgentRuntime): ReadonlyArray<SessionEntry> => {
		const refreshedEntries = deps.readSessionEntries?.() ?? [];
		const messages = buildModelReplayAgentMessagesFromTurns(refreshedEntries, {
			...(state.lastTurnId ? { activeLeafTurnId: state.lastTurnId } : {}),
			// The post-compaction rebuild is where an accepted note has to
			// survive: wiring continuity only into /fork would lose it on the
			// very refresh the reduction triggers.
			continuity: continuityContextFromSession(deps.session),
		});
		replaceEngineMessages(agentRuntime.agent, messages);
		state.continuityAtMs = continuityRenderTime(messages) ?? null;
		state.replayedContextMessages = [];
		return refreshedEntries;
	};

	const beginDecision = (input: FoldDecisionInput): FoldDecision => createFoldDecision(deps.bus, input);

	/** The request's superseded results, read over the render `refreshAgentMessagesFromSession` builds. */
	const supersededIn = (
		entries: ReadonlyArray<SessionEntry>,
		view: PolicyInput["view"],
		classify: ClassifyCall,
	): SupersededCandidate[] => {
		const { sourceIds } = renderModelReplay(entries, {
			...(state.lastTurnId ? { activeLeafTurnId: state.lastTurnId } : {}),
			continuity: continuityContextFromSession(deps.session),
		});
		return selectSuperseded({ entries, sourceIds, view, classify });
	};

	/** The selection's view of the ledger: what the model sees, priced as the replay converter prices it. */
	const selectionInput = (
		entries: ReadonlyArray<SessionEntry>,
		session: SessionContract,
		settings: Readonly<PancodeSettings>,
		pressure: PolicyInput["pressure"],
	): PolicyInput => {
		const leaf = state.lastTurnId ?? undefined;
		const visibleEntries = selectVisibleEntries(entries, leaf);
		const estimator = createTokenEstimator(
			visibleEntries,
			createReplayMessageConverter(entries, { ...(leaf ? { activeLeafTurnId: leaf } : {}) }),
		);
		return {
			entries: visibleEntries,
			view: foldWorkingSet(entries, leaf),
			cwd: session.current()?.cwd ?? null,
			settings: settings.context.workingSet,
			pressure,
			estimateTokens: (entry) => estimator.estimateEntry(entry),
		};
	};

	interface CommitInput {
		agentRuntime: AgentRuntime;
		decision: FoldDecision;
		session: SessionContract;
		planned: EvictionPlan;
		/** No S1 item: the superseded stage's commit, which has no rail activity and its own cold reason. */
		superseded: boolean;
		stages(recordId: string | undefined): FoldStageEntry[];
		pressureBefore: number | null;
		beforeSnapshotId: string | null;
		compactionThreshold: number;
		trigger: CompactionTrigger;
		originSession: string | undefined;
		pendingUserText: string | undefined;
		handoff: ContinuityReductionHooks | undefined;
		notice: string;
	}

	/** Append one eviction record and publish it: rebuild, carry the anchor, snapshot, `context.pruned`, budget. */
	const commitEviction = (input: CommitInput): void => {
		const { agentRuntime, decision, session, planned, superseded, trigger, pendingUserText } = input;
		const stage = superseded ? "superseded" : "working_set";
		let committed = false;
		try {
			const historyTokens = port.reconciledHistoryTokens(agentRuntime, true);
			const tokensRemoved = planned.tokensBefore - planned.tokensAfter;
			const anchor = port.evictionAnchor(agentRuntime, historyTokens, tokensRemoved);
			const evictionEntry = session.appendEntry({
				...buildEvictionFields(planned, {
					trigger: superseded ? "superseded" : ("pressure" satisfies EvictionTrigger),
					pressureBefore: input.pressureBefore,
					snapshotIdBefore: input.beforeSnapshotId,
				}),
				...(anchor !== undefined ? { anchor } : {}),
				// appendEntry does not infer this anchor; the interactive
				// cursor is the leaf the next message will extend.
				parentTurnId: state.lastTurnId,
			});
			// Read without assuming the append returned its entry, as the commit above does: only the memory notice needs it.
			const recordId = (evictionEntry as SessionEntry | undefined)?.turnId;
			for (const entry of input.stages(recordId)) decision.stage(entry);
			committed = true;
			if (session.flushAppends) {
				session.flushAppends();
				if (!input.handoff) port.notifyMemoryCommit(evictionEntry.turnId, "summary", "evicted");
			}
			port.resetCacheCallBaseline();
			port.noteColdReason(superseded ? "observation_aging" : "working_set_evict");
			refreshAgentMessagesFromSession(agentRuntime);
			port.carryReconciledAnchorThroughProjection(agentRuntime, historyTokens, tokensRemoved);

			const postEvictionSnapshot = port.publishSnapshot(agentRuntime, input.compactionThreshold);

			// All event surfaces quote the request anchor less the priced
			// bodies; the live re-check below remains authoritative (#422).
			port.noteCompactionEvent({ stage, tokensBefore: planned.tokensBefore, tokensAfter: planned.tokensAfter, trigger });
			deps.bus?.emit(
				"context.pruned",
				{
					stage,
					pressure: input.pressureBefore,
					tokensBefore: planned.tokensBefore,
					tokensAfter: planned.tokensAfter,
					trigger,
					snapshotIdBefore: input.beforeSnapshotId,
					snapshotIdAfter: postEvictionSnapshot.snapshotId,
					policyId: planned.policyId,
					evictedItems: planned.items.length,
					at: Date.now(),
				} satisfies ContextPrunedPayload,
				sessionTelemetryContext(input.originSession),
			);
			if (!superseded) port.noteStructuralEviction(planned);
			deps.emitNotice(input.notice);

			// Published only after the carried anchor and the post-eviction
			// capture are both in place: `liveContextEstimate` clears an
			// anchor whose message prefix no longer matches, so pricing the
			// rebuilt list any earlier would discard the attestation the
			// projection carry exists to preserve.
			port.refreshLiveBudget(pendingUserText);
			// The event and the card state the record's own figures, as `context.pruned` does. The live re-estimate the
			// fit check reads can sit on another basis: after a resume no live anchor carries through the rebuild, and
			// the replayed usage this eviction invalidated leaves only the structural estimate (bt-47 D1).
			decision.committed({ tokensBefore: planned.tokensBefore, tokensAfter: planned.tokensAfter });
		} catch (error) {
			if (!committed) decision.stage({ stage, outcome: "failed", reason: "error" });
			if (!superseded) port.emitCompactionActivity("failed", port.compactionFailureMessage(error));
			throw error;
		}
	};

	const supersededNotice = (planned: EvictionPlan, lead: string): string =>
		`[context engine] superseded: ${lead}; ~${planned.tokensBefore} -> ~${planned.tokensAfter} tokens, recall by ref with context(scope="recall")`;

	/**
	 * S0 and S1 as one record (SPEC §2.4), then a re-check of pressure (or fit) on the rebuilt request. S0 alone
	 * commits below the trigger once its floor is met; S1 runs only when the checkpoint reached it.
	 */
	const runEvictionStage = (input: EvictionStageInput): EvictionStageResult => {
		const { agentRuntime, session, settings, estimate, beforeSnapshotId, requiredFit } = input;
		const { compactionWindow, compactionThreshold, workingSetTarget, trigger, originSession, pendingUserText } = input;
		const { decision } = input;
		const workingSet = settings.context.workingSet;
		const structural = input.structural && workingSet.enabled;
		let skipNotice: string | null = null;
		if (input.structural && !workingSet.enabled) {
			decision.stage({ stage: "working_set", outcome: "none", reason: "disabled" });
			skipNotice = renderEvictionSkipLine({
				reason: "disabled",
				turns: 0,
				protectLastTurns: workingSet.protectLastTurns,
				protectLastSteps: workingSet.protectLastSteps,
				policyId: workingSet.policy,
			});
		}
		if (!structural && !input.superseded) return { acted: false, committed: false, fit: false, skipNotice };
		// An overflow fold must leave Pi's clamp the output floor too, so it plans and fits on the A4 count (cf-q15).
		const fitTokens = (): number =>
			requiredFit
				? port.overflowFitTokens(agentRuntime, pendingUserText)
				: port.liveContextEstimate(agentRuntime, pendingUserText).tokens;
		let folded: FoldPlan;
		let yieldLimit: number | undefined;
		let autoGated = false;
		let heldTokens = 0;
		let visibleEntries: ReadonlyArray<SessionEntry> = [];
		let policyId = workingSet.policy;
		let recencyBlocked = false;
		let relaxedInsufficient: EvictionPlan | null = null;
		let relaxedMissedYield = false;
		const effectiveWindow = agentRuntime.runtimeResolution.contextWindowDetails.effectiveContextWindow;
		try {
			const entries = deps.readSessionEntries?.() ?? [];
			const policy = structural ? resolveWorkingSetPolicy(workingSet.policy) : null;
			if (policy !== null) policyId = policy.id;
			const tokens = fitTokens();
			const fullReseed = fullReseedRoute(agentRuntime);
			// Row 144's minimum yield (XR-40) also gates an automatic working-set fold on a full-reseed route with a known
			// window: there any eviction resends the whole request, and a few dozen tokens cost the provider cache (C-3).
			// Other routes' automatic folds, and an unknown window, are unchanged.
			autoGated = fullReseed && trigger === "auto" && !requiredFit && structural && estimate.contextWindow > 0;
			heldTokens = tokens;
			const gated = (requiredFit && !input.summaryFailed) || autoGated;
			const reserve = requiredFit || gated ? resolveFitOutputReserve(agentRuntime, Math.max(tokens, estimate.tokens)) : 0;
			const fitShare = requiredFit ? Math.max(0, 1 - reserve / estimate.contextWindow) : 0;
			if (gated) {
				yieldLimit = overflowEvictionInputLimit({
					window: estimate.contextWindow,
					reserve,
					tokens,
					fullReseed,
				});
			}
			// S1's figures (ContextFold A3); S0's selection reads neither, so its floor and gate are unchanged.
			const pressure = evictionPressure({
				automatic: trigger === "auto" && !requiredFit,
				window: effectiveWindow,
				threshold: compactionThreshold,
				target: workingSetTarget,
				triggerFraction: () => input.triggerFraction(estimate.tokens),
				prefixTokens: estimate.breakdown.systemPromptTokens + estimate.breakdown.toolSchemaTokens,
			});
			// The limit bounds the selection too, as on overflow, so the age rung does not stop above what the gate admits.
			const yieldShare = yieldLimit === undefined ? 1 : Math.max(0, yieldLimit / compactionWindow);
			const policyInput = selectionInput(entries, session, settings, {
				tokens,
				contextWindow: compactionWindow,
				threshold: requiredFit ? Math.min(compactionThreshold, fitShare) : pressure.threshold,
				target: requiredFit
					? Math.min(workingSetTarget, fitShare, yieldShare)
					: autoGated
						? Math.min(pressure.target, yieldShare)
						: pressure.target,
				...(requiredFit ? { forced: true } : {}),
			});
			visibleEntries = policyInput.entries;
			const supersededCandidates = input.superseded ? supersededIn(entries, policyInput.view, input.classify) : [];
			folded = planFold({
				policy,
				superseded: supersededCandidates,
				input: policyInput,
				...(deps.planEviction !== undefined ? { planner: deps.planEviction } : {}),
			});
			if (structural && !folded.structural) {
				const retried = retryWithTokenHorizon({
					folded,
					policy,
					supersededCandidates,
					policyInput,
					entries,
					activeLeafTurnId: state.lastTurnId,
					session,
					planner: deps.planEviction,
					port,
					agentRuntime,
					estimate,
					pendingUserText,
					effectiveWindow,
					compactionWindow,
					compactionThreshold,
					requiredFit,
					yieldLimit,
					triggerFraction: input.triggerFraction,
					shouldCompact: input.shouldCompact,
				});
				folded = retried.folded;
				recencyBlocked = retried.recencyBlocked;
				relaxedInsufficient = retried.relaxedInsufficient;
				relaxedMissedYield = retried.relaxedMissedYield;
			}
		} catch (error) {
			if (!structural) {
				// S0 alone is never what lets a request through, so a failed selection costs only its gain.
				decision.stage({ stage: "superseded", outcome: "failed", reason: "error" });
				return { acted: false, committed: false, fit: false, skipNotice };
			}
			decision.stage({ stage: "working_set", outcome: "failed", reason: "error" });
			deps.middleware.fireCompactionHook("working_set_evict", "pressure", estimate.tokens);
			port.emitCompactionActivity("started", "compacting context (working-set eviction)");
			port.emitCompactionActivity("failed", port.compactionFailureMessage(error));
			throw error;
		}
		const { plan: planned, superseded } = folded;
		if (superseded.outcome === "held") decision.stage({ stage: "superseded", outcome: "held", reason: "below_floor" });
		if (superseded.outcome === "dropped") decision.stage({ stage: "superseded", outcome: "none", reason: "no_gain" });
		const emptyStageReason = recencyBlocked ? "protected_recent" : "no_candidates";
		const structuralSkip = () => evictionSkipMessage(visibleEntries, workingSet, policyId, recencyBlocked);
		if (!planned) {
			if (!structural) return { acted: false, committed: false, fit: false, skipNotice };
			if (relaxedInsufficient !== null) {
				// Keep the C-3 minimum-yield hold strictly tied to an actual yield miss.
				if (autoGated && relaxedMissedYield)
					autoHold = {
						leaf: state.lastTurnId ?? null,
						key: autoHoldIdentity(pendingUserText).key,
						tokens: heldTokens,
					};
				decision.stage({ stage: "working_set", outcome: "held", reason: "no_gain" });
				return {
					acted: false,
					committed: false,
					fit: false,
					skipNotice: `[context engine] working set: saving ~${relaxedInsufficient.tokensBefore - relaxedInsufficient.tokensAfter} tokens would not yield enough ${requiredFit ? "overflow " : ""}relief; llm_summary runs instead`,
				};
			}
			decision.stage({ stage: "working_set", outcome: "none", reason: emptyStageReason });
			return { acted: false, committed: false, fit: false, skipNotice: structuralSkip() };
		}
		if (yieldLimit !== undefined && planned.tokensAfter > yieldLimit) {
			// Until the context grows past the rearm band, the next automatic checkpoint skips this stage (C-3).
			if (autoGated && (folded.structural || relaxedMissedYield))
				autoHold = {
					leaf: state.lastTurnId ?? null,
					key: autoHoldIdentity(pendingUserText).key,
					tokens: heldTokens,
				};
			if (superseded.outcome === "planned") decision.stage({ stage: "superseded", outcome: "held", reason: "no_gain" });
			if (structural)
				decision.stage({
					stage: "working_set",
					outcome: folded.structural || relaxedInsufficient !== null ? "held" : "none",
					reason: folded.structural || relaxedInsufficient !== null ? "no_gain" : emptyStageReason,
				});
			return {
				acted: false,
				committed: false,
				fit: false,
				skipNotice: `[context engine] working set: saving ~${planned.tokensBefore - planned.tokensAfter} tokens would not yield enough ${requiredFit ? "overflow " : ""}relief; llm_summary runs instead`,
			};
		}
		const alone = !folded.structural;
		if (alone) deps.middleware.fireCompactionHook("superseded", "superseded", estimate.tokens);
		else {
			deps.middleware.fireCompactionHook("working_set_evict", "pressure", estimate.tokens);
			port.emitCompactionActivity("started", "compacting context (working-set eviction)");
		}
		const s0Items = superseded.outcome === "planned" ? superseded.items : 0;
		const itemsWord = planned.items.length === 1 ? "item" : "items";
		commitEviction({
			agentRuntime,
			decision,
			session,
			planned,
			superseded: alone,
			stages: (recordId) => {
				const ref = recordId !== undefined ? { recordId } : {};
				const entries: FoldStageEntry[] = [];
				if (s0Items > 0) entries.push({ stage: "superseded", outcome: "committed", reason: "evicted", ...ref });
				if (folded.structural) entries.push({ stage: "working_set", outcome: "committed", reason: "evicted", ...ref });
				else if (structural)
					entries.push({
						stage: "working_set",
						outcome: relaxedInsufficient !== null ? "held" : "none",
						reason: relaxedInsufficient !== null ? "no_gain" : emptyStageReason,
					});
				return entries;
			},
			pressureBefore: input.shouldCompact(estimate.tokens).pressure,
			beforeSnapshotId,
			compactionThreshold,
			trigger,
			originSession,
			pendingUserText,
			handoff: input.handoff,
			notice: alone
				? supersededNotice(
						planned,
						`${s0Items} ${s0Items === 1 ? "result" : "results"} a later identical call covers evicted`,
					)
				: `[context engine] working set: ${planned.items.length} ${itemsWord} evicted by ${planned.policyId}; ~${planned.tokensBefore} -> ~${planned.tokensAfter} tokens, recall by ref with context(scope="recall")`,
		});
		const fit = requiredFit
			? port.pinOverflowFit(agentRuntime, pendingUserText)
			: !input.shouldCompact(port.liveContextEstimate(agentRuntime, pendingUserText).tokens).shouldCompact;
		return { acted: !alone, committed: true, fit, skipNotice: alone && structural ? structuralSkip() : skipNotice };
	};

	/**
	 * After a checkpoint is on the ledger, for either kind: confirm the ledger holds
	 * `checkpointId`, rebuild, drop the anchor, snapshot, emit `context.pruned` once.
	 * A summary also restarts the cache baseline and recompiles a posture prompt;
	 * a step checkpoint does neither.
	 */
	const publishCheckpoint = async (input: CheckpointPublicationInput): Promise<CheckpointPublication> => {
		const { agentRuntime, kind, before, threshold, pendingUserText, tokensBefore, trigger } = input;
		if (!ledgerHoldsCheckpoint(deps.readSessionEntries?.() ?? [], input.checkpointId))
			throw new Error(`checkpoint ${input.checkpointId} is not on the session ledger; nothing was published`);
		if (kind === "summary") {
			port.resetCacheCallBaseline();
			port.noteColdReason("compaction");
		}
		// Durable before the rebuild, so render places what no attempt has carried yet after the checkpoint.
		deps.hostInserts?.reissueUnsent();
		refreshAgentMessagesFromSession(agentRuntime);
		if (kind === "summary") await port.recompilePosturePrompt(agentRuntime);
		// A checkpoint replaces the conversation the attestation described, so no
		// arithmetic carries it forward; the next call re-anchors it.
		port.dropReconciledAnchor();

		// The before snapshot persists ahead of the after one.
		port.persistContextSnapshot(before);
		const after = port.publishSnapshot(agentRuntime, threshold, input.snapshotMetadata);

		const tokensAfter = port.liveContextEstimate(agentRuntime, pendingUserText).tokens;
		const stage = kind === "summary" ? "llm_summary" : "step_checkpoint";
		port.noteCompactionEvent({ stage, tokensBefore, tokensAfter, trigger });
		deps.bus?.emit(
			"context.pruned",
			{
				stage,
				tokensBefore,
				tokensAfter,
				trigger,
				snapshotIdBefore: before.snapshotId,
				snapshotIdAfter: after.snapshotId,
				at: Date.now(),
			} satisfies ContextPrunedPayload,
			sessionTelemetryContext(input.sessionId),
		);
		return { checkpointId: input.checkpointId, tokensBefore, tokensAfter };
	};

	return {
		beginDecision,
		refreshAgentMessagesFromSession,
		runEvictionStage,
		publishCheckpoint,
		autoEvictionHeld,
		resetAutoHold: () => {
			autoHold = null;
		},
	};
}
