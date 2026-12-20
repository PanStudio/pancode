// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { isColdRouteFailure } from "../../core/call-failure.js";
import type { PancodeSettings } from "../../core/config.js";
import type { ContextOperationFact } from "../../core/context-operation.js";
import { CONTEXT_OPERATION_CUSTOM_TYPE, createContextOperation } from "../../core/context-operation.js";
import { formatCount } from "../../core/format-time.js";
import { mainRoute, routeOf, targetWithDefaultModel } from "../../core/route-layers.js";
import type { PendingSkillToolPolicy } from "../../core/skill-activation.js";
import type { ContextActivityPhase } from "../../core/telemetry/live-events.js";
import type { CallMessageObserver } from "../../core/telemetry/producer.js";
import type { ContextActivityStatus } from "../../core/telemetry/session-vocabulary.js";
import { requestFits } from "../../domains/context/budget/request-fit.js";
import { supersededStageApplies } from "../../domains/context/fold/contract.js";
import { SMALL_WINDOW_TOKENS } from "../../domains/context/fold/pressure.js";
import { withinRearmBand } from "../../domains/context/working-set/checkpoint.js";
import { foldWorkingSet } from "../../domains/context/working-set/fold.js";
import { resolveWorkingSetPolicy } from "../../domains/context/working-set/policies/index.js";
import type {
	BackgroundCompactionCommitOptions,
	CompactInput,
	CompactResult,
} from "../../domains/memory/compaction/types.js";
import { compactionFailureOf } from "../../domains/memory/index.js";
import { shouldPreCompact } from "../../domains/session/compaction/auto.js";
import { DEFAULT_KEEP_RECENT_TOKENS } from "../../domains/session/compaction/defaults.js";
import { estimateTokens } from "../../domains/session/compaction/tokens.js";
import type { SessionContract } from "../../domains/session/contract.js";
import {
	type CompactionSummaryEntry,
	type CompactionTrigger,
	mainSkillContextState,
	type SessionEntry,
} from "../../domains/session/entries.js";
import { findLastEntry } from "../../domains/session/tree/active-path.js";
import { compactEngineCodex, engineInitialSystemPrompt } from "../../engine/agent.js";
import { type MainRequestRecord, prepareInPrefixSummary } from "../../engine/in-prefix-summary.js";
import { HOST_STATUS_NOTICE_KEY } from "../chat-loop/messages.js";
import { CONTEXT_STATUS_NOTICE_KEY, renderCompactionSummaryLine } from "../compaction-lines.js";
import {
	type ContextFold,
	type EvictionStageInput,
	type FoldDecision,
	type FoldStageInput,
	foldCheckpointFor,
} from "../context-fold.js";
import type { ContinuityReductionHooks } from "../continuity-controller.js";
import { buildModelReplayAgentMessagesFromTurns, continuityContextFromSession } from "../model-session-replay.js";
import { resolveFitOutputReserve, resolveSummaryOutputCap } from "../output-reserve.js";
import type { LiveContextEstimate } from "../turn-context.js";
import type { AgentRuntime } from "../turn-state.js";
import { visibleMessages } from "./helpers.js";
import type { TurnContextAfterProvider } from "./scope.js";
import { sha256Json } from "./scope.js";

const AUTO_COMPACT_FAILURE_LIMIT = 3;

/** A summary that came back empty, by its empty reason: the `context.fold` stage reason and the card's conclusion. */
const EMPTY_SUMMARY = {
	"repeat-no-gain": ["repeat_no_gain", "same history as the last summary without gain; no call made"],
	"protected-skill": ["protected_skill", "nothing older than the protected skill turn to summarize"],
	"protected-recent": ["protected_recent", "nothing older than the protected recent window to summarize"],
	"nothing-to-summarize": ["nothing_to_summarize", "nothing to summarize"],
	"below-summary-room": ["nothing_to_summarize", "nothing to summarize"],
} as const;

/** The summarizer streams a delta every few milliseconds; the rail needs a few redraws a second. */
const SUMMARY_PROGRESS_INTERVAL_MS = 250;

/** The reduction lifecycle one turn context runs at a time: its operation card, facts and fold decision. */
export type CompactionLifecycle = {
	supersededAttemptKey: string | null;
	autoCompactRouteKey: string;
	compactionOperation: ReturnType<typeof createContextOperation> | null;
	compactionLifecycleStarted: boolean;
	compactionLifecycleTrigger: CompactionTrigger;
	compactionFacts: ContextOperationFact[];
	compactionTokens: { before: number; after: number; basis: "runtime-estimate" } | undefined;
	compactionNotice: string | undefined;
	compactionConclusion: string;
	compactionActivityPhase: ContextActivityPhase;
	reductionInFlight: Promise<boolean> | null;
	foldDecision: FoldDecision | null;
};

export const compactionFailureMessage = (error: unknown): string =>
	`compaction failed: ${error instanceof Error ? error.message : String(error)}`;

type EmitCompactionActivity = (
	status: ContextActivityStatus,
	message: string,
	phase?: ContextActivityPhase,
	measure?: {
		current?: number;
		total?: number;
		unit: "tokens";
		compaction?: { readonly beforeTokens: number; readonly targetTokens?: number; readonly route?: string };
	},
) => void;

type CompactionRoute = ReturnType<TurnContextAfterProvider["routeCompaction"]>;

/** What the summary phase of one automatic compaction reads from the pass that led to it. */
interface AutoCompactPass {
	agentRuntime: AgentRuntime;
	force: boolean;
	bypassBackground: boolean;
	instructions: string | undefined;
	pendingUserText: string | undefined;
	signal: AbortSignal | undefined;
	handoff: ContinuityReductionHooks | undefined;
	pendingUserIsOperator: boolean;
	providerFallbackReason: string | undefined;
	pendingUserTurnId: string | undefined;
	originSession: string | undefined;
	originNavigation: number;
	knownWindow: boolean;
	requiredFit: boolean;
	useRequestBudget: boolean;
	activeAutoTurnId: string | null;
	skillContextState: ReturnType<typeof mainSkillContextState>;
	settings: Readonly<PancodeSettings>;
	route: CompactionRoute;
	rearmBand: (summaryChars: number) => number;
	trigger: CompactionTrigger;
	foldInput: (session: SessionContract, estimate: LiveContextEstimate) => Omit<FoldStageInput, "superseded">;
	stageRoute: Pick<EvictionStageInput, "compactionWindow" | "workingSetTarget" | "shouldCompact" | "triggerFraction">;
	decision: FoldDecision;
	preSummaryStageActed: boolean;
	evictionSkipNotice: string | null;
	rememberEmptyAutomaticAttempt: () => void;
	ownershipChanged: () => boolean;
	skipUnpaidNoChangeRecord: () => void;
}

function compactionRouteKey(agentRuntime: AgentRuntime, settings: Readonly<PancodeSettings>): string {
	const compFirst = routeOf(settings, "compaction").targets[0];
	const compactionSlot = compFirst ? targetWithDefaultModel(settings, compFirst) : null;
	return JSON.stringify([
		agentRuntime.connectionId,
		agentRuntime.runtimeId,
		agentRuntime.wireModelId,
		compactionSlot !== null ? [compactionSlot.connection, compactionSlot.model] : null,
	]);
}

function isPrefixLineageUnchanged(
	current: ReadonlyArray<SessionEntry>,
	snapshot: ReadonlyArray<SessionEntry>,
): boolean {
	if (current.length < snapshot.length) return false;
	for (let index = 0; index < snapshot.length; index += 1) {
		if (current[index]?.turnId !== snapshot[index]?.turnId) return false;
	}
	for (let index = snapshot.length; index < current.length; index += 1) {
		if (current[index]?.kind === "compactionSummary") return false;
	}
	return true;
}

function seedSummaryRearm(
	shared: TurnContextAfterProvider,
	originSession: string | undefined,
	rearmBand: (summaryChars: number) => number,
): void {
	if (originSession === undefined || shared.summaryRearmSeededFor === originSession) return;
	shared.summaryRearmSeededFor = originSession;
	const latest = findLastEntry(
		shared.activeEntries(),
		(entry) => (entry.kind === "compactionSummary" && entry.trigger !== "step") || entry.kind === "contextEviction",
	);
	if (shared.summaryRearm === null && latest?.kind === "compactionSummary" && latest.tokensAfter !== undefined)
		shared.summaryRearm = { tokensAfter: latest.tokensAfter, band: rearmBand(latest.summary.length) };
}

function computeRequestCompactionBudget(input: {
	agentRuntime: AgentRuntime;
	estimate: LiveContextEstimate;
	route: CompactionRoute;
	knownWindow: boolean;
	entries: ReadonlyArray<SessionEntry>;
	footerTokensBefore: number;
}): {
	keepRecentTokens: number;
	retainedTargetTokens: number;
	fullContextTargetTokens: number | undefined;
} {
	const { agentRuntime, estimate, route, knownWindow, entries, footerTokensBefore } = input;
	const { threshold: compactionThreshold, triggerWindow: compactionWindow, ceilingTokens } = route.economic;
	const output = resolveFitOutputReserve(agentRuntime, estimate.tokens);
	const inputTarget = knownWindow
		? Math.min(compactionWindow * compactionThreshold, estimate.contextWindow - output)
		: ceilingTokens;
	const staticTokens = estimate.breakdown.systemPromptTokens + estimate.breakdown.toolSchemaTokens;
	const calibration = Math.max(
		0,
		estimate.tokens - staticTokens - estimate.breakdown.messageTokens - estimate.breakdown.pendingUserTokens,
	);
	// History space is measured below the automatic trigger, not the request-fit target: a reasoning route's
	// summary reserve can put the trigger far below that target, and a suffix sized against the target then
	// kept nearly all history, so each summary landed just under the trigger and the next turn re-fired it
	// (bt-18). The suffix keeps 30% of that space and the checkpoint takes about as much, so the cut lands
	// near 60% and leaves 40% for growth before the next summary. Without room below the trigger the
	// request-fit target still sizes the cut. The cut remains structural, so the continuation guard verifies it.
	const fixedTokens = staticTokens + estimate.breakdown.pendingUserTokens + calibration;
	const belowTrigger = Math.min(inputTarget, route.triggerTokens(estimate.tokens)) - fixedTokens;
	const historyBudget = belowTrigger > 0 ? belowTrigger : inputTarget - fixedTokens;
	// A cumulative checkpoint grows each cycle, so a fixed 30% suffix let the cut creep toward the trigger. The
	// suffix gives back what the current checkpoint takes past its 30%, down to 10%, to hold the cut near 60%.
	// It cannot drop below the newest tool batch, so the summary request also names the room 60% leaves it.
	const checkpoint = findLastEntry(entries, (entry) => entry.kind === "compactionSummary");
	const checkpointShare = checkpoint && historyBudget > 0 ? estimateTokens(checkpoint) / historyBudget : 0.3;
	const suffixShare = Math.min(0.3, Math.max(0.1, 0.6 - checkpointShare));
	const keepRecentTokens = Math.min(DEFAULT_KEEP_RECENT_TOKENS, Math.max(1, Math.floor(historyBudget * suffixShare)));
	const retainedTargetTokens = Math.floor(historyBudget * 0.6);
	let fullContextTargetTokens: number | undefined;
	if (historyBudget > 0 && retainedTargetTokens > 0) {
		const projectedFullTarget = fixedTokens + retainedTargetTokens;
		if (projectedFullTarget >= fixedTokens && projectedFullTarget < footerTokensBefore) {
			fullContextTargetTokens = projectedFullTarget;
		}
	}
	return { keepRecentTokens, retainedTargetTokens, fullContextTargetTokens };
}

function buildCheckpointTokenFigures(input: {
	shared: TurnContextAfterProvider;
	agentRuntime: AgentRuntime;
	route: CompactionRoute;
	pendingUserText: string | undefined;
	footerTokensBefore: number;
	onRecordId?: (turnId: string) => void;
}): NonNullable<CompactInput["checkpointTokenFigures"]> {
	const { shared, agentRuntime, route, pendingUserText, footerTokensBefore, onRecordId } = input;
	const { deps, liveContextEstimate, state } = shared;
	return (entry: Readonly<Omit<CompactionSummaryEntry, "timestamp">>) => {
		onRecordId?.(entry.turnId);
		const stream = deps.readSessionEntries?.() ?? [];
		const replayOptions = {
			...(state.lastTurnId ? { activeLeafTurnId: state.lastTurnId } : {}),
			continuity: continuityContextFromSession(deps.session),
		};
		const messages = buildModelReplayAgentMessagesFromTurns(
			[...stream, { ...entry, timestamp: new Date().toISOString() }],
			replayOptions,
		);
		const tokensAfter = liveContextEstimate(agentRuntime, pendingUserText, messages).tokens;
		// Both sides on one estimate (CLI-P4): the live figure, or the replaced replay at the route's ratio when the
		// runtime does not hold that history (a reset), whichever is larger.
		const replayBefore = liveContextEstimate(
			agentRuntime,
			pendingUserText,
			buildModelReplayAgentMessagesFromTurns(stream, replayOptions),
		).tokens;
		const triggerTokens = route.triggerTokens(tokensAfter);
		// A cut that still sits above the trigger states by how much, never as negative headroom (CTX-2).
		return {
			tokensBefore: Math.max(footerTokensBefore, replayBefore),
			tokensAfter,
			headroomTokens: Math.max(0, triggerTokens - tokensAfter),
			...(tokensAfter > triggerTokens ? { overTriggerTokens: tokensAfter - triggerTokens } : {}),
			fitReserveTokens: resolveFitOutputReserve(agentRuntime, tokensAfter),
		};
	};
}

async function publishCommittedSummaryCheckpoint(input: {
	shared: TurnContextAfterProvider;
	compaction: CompactionLifecycle;
	contextFold: ContextFold;
	emitCompactionActivity: EmitCompactionActivity;
	agentRuntime: AgentRuntime;
	result: CompactResult;
	reportedId: string | undefined;
	preCompactSnapshot: ReturnType<TurnContextAfterProvider["captureRuntimeContextSnapshot"]>;
	snapshotMetadata: NonNullable<Parameters<TurnContextAfterProvider["captureRuntimeContextSnapshot"]>[3]>;
	footerTokensBefore: number;
	compactionThreshold: number;
	pendingUserText: string | undefined;
	trigger: CompactionTrigger;
	originSession: string | undefined;
	originNavigation: number;
	handoff: ContinuityReductionHooks | undefined;
	requiredFit: boolean;
	rearmBand: (summaryChars: number) => number;
	decision: FoldDecision;
}): Promise<true> {
	const {
		shared,
		compaction,
		contextFold,
		emitCompactionActivity,
		agentRuntime,
		result,
		reportedId,
		preCompactSnapshot,
		snapshotMetadata,
		footerTokensBefore,
		compactionThreshold,
		pendingUserText,
		trigger,
		originSession,
		originNavigation,
		handoff,
		requiredFit,
		rearmBand,
		decision,
	} = input;
	const { deps, pinOverflowFit, refreshLiveBudget } = shared;
	const checkpoint = findLastEntry(
		deps.readSessionEntries?.() ?? [],
		(entry) => entry.kind === "compactionSummary" && (reportedId === undefined || entry.turnId === reportedId),
	);
	if (checkpoint?.kind !== "compactionSummary")
		throw new Error("compaction returned a summary but no checkpoint is on the ledger");
	const checkpointId = checkpoint.turnId;

	if (deps.memoryCommitBridge && !handoff && deps.session?.flushAppends) {
		deps.session.flushAppends();
		await deps.session.checkpoint("context-summary");
		if (originSession !== deps.session.current()?.id || originNavigation !== shared.navigationEpoch)
			throw new Error("Context ownership changed during checkpoint.");
		shared.late.notifyMemoryCommit(checkpointId, "summary", "summarized");
	}

	const { tokensBefore, tokensAfter } = await contextFold.publishCheckpoint({
		checkpointId,
		kind: "summary",
		agentRuntime,
		before: preCompactSnapshot,
		threshold: compactionThreshold,
		snapshotMetadata,
		tokensBefore: footerTokensBefore,
		pendingUserText,
		trigger,
		sessionId: originSession,
	});
	decision.committed({ tokensBefore, tokensAfter });
	// The card states the notice's count in conversation messages; ledger entries also hold tool-call rows and
	// bookkeeping, so an entry count disagreed with the notice beside it.
	compaction.compactionFacts.push({
		kind: "summarized",
		unit: "messages",
		count: result.conversationMessagesSummarized,
	});
	compaction.compactionTokens = { before: tokensBefore, after: tokensAfter, basis: "runtime-estimate" };
	emitCompactionActivity("completed", "context compaction complete");
	shared.autoCompactFailures = 0;
	shared.autoCompactWindowPaused = false;
	shared.noGainSummaryDigest = null;
	shared.lastUnsuccessfulBackgroundKey = null;
	// Publishing can change the prompt size. Arm from the same ledger figures a resume will read.
	shared.summaryRearm =
		checkpoint.tokensAfter === undefined
			? null
			: { tokensAfter: checkpoint.tokensAfter, band: rearmBand(checkpoint.summary.length) };

	compaction.compactionNotice = renderCompactionSummaryLine({
		messagesSummarized: result.conversationMessagesSummarized,
		summaryChars: result.summary.length,
		tokensBefore,
		tokensAfter,
		isSplitTurn: result.isSplitTurn,
	});
	deps.emitNotice(compaction.compactionNotice, "info", CONTEXT_STATUS_NOTICE_KEY);
	// The requireFit summary cleared what the fold could not: the next main request pins the same A4 count.
	if (requiredFit) pinOverflowFit(agentRuntime, pendingUserText);
	refreshLiveBudget(pendingUserText);
	return true;
}

interface BackgroundCommitContext {
	agentRuntime: AgentRuntime;
	originSession: string | undefined;
	originNavigation: number;
	pendingUserText: string | undefined;
	pendingUserIsOperator: boolean;
	signal: AbortSignal | undefined;
	trigger: CompactionTrigger;
	requiredFit: boolean;
	route: CompactionRoute;
	rearmBand: (summaryChars: number) => number;
	openDecision: () => FoldDecision;
	ensureOperationOpen: () => void;
}

async function commitAndPublishPreparedBackground(
	shared: TurnContextAfterProvider,
	compaction: CompactionLifecycle,
	contextFold: ContextFold,
	emitCompactionActivity: EmitCompactionActivity,
	input: BackgroundCommitContext & { preparedResult: CompactResult },
): Promise<boolean> {
	const {
		preparedResult,
		agentRuntime,
		originSession,
		originNavigation,
		pendingUserText,
		pendingUserIsOperator,
		signal,
		trigger,
		requiredFit,
		route,
		rearmBand,
		openDecision,
		ensureOperationOpen,
	} = input;
	const prepared = preparedResult.preparedBackground;
	if (!prepared) return false;
	const meta = shared.backgroundCompactionMeta;
	shared.backgroundCompactionMeta = null;
	shared.backgroundCompactionController = null;
	if (
		originSession === undefined ||
		prepared.sessionId !== originSession ||
		(meta !== null &&
			(meta.sessionId !== originSession ||
				meta.navigationEpoch !== originNavigation ||
				meta.routeKey !== compaction.autoCompactRouteKey))
	) {
		prepared.discard();
		return false;
	}
	const { captureRuntimeContextSnapshot, liveContextEstimate, middleware, state } = shared;
	const compactionThreshold = route.economic.threshold;
	const snapshotMetadata =
		shared.currentContextSnapshot &&
		shared.currentContextSnapshot.systemPrompt === engineInitialSystemPrompt(agentRuntime.agent)
			? {
					promptSegments: shared.currentContextSnapshot.promptSegments,
					promptHash: shared.currentContextSnapshot.promptHash,
				}
			: {};
	const preCompactSnapshot = captureRuntimeContextSnapshot(
		agentRuntime,
		state.activeUserTurnId || "compaction",
		compactionThreshold,
		snapshotMetadata,
	);
	const footerTokensBefore = liveContextEstimate(agentRuntime, pendingUserText).tokens;
	let summaryRecordId: string | undefined;
	const commitOptions: BackgroundCompactionCommitOptions = {
		...(signal ? { signal } : {}),
		...(state.lastTurnId ? { leafTurnId: state.lastTurnId } : {}),
		...(pendingUserText !== undefined && state.activeUserTurnId === null && pendingUserIsOperator
			? { pendingOperatorTurn: true }
			: {}),
		checkpointTokenFigures: buildCheckpointTokenFigures({
			shared,
			agentRuntime,
			route,
			pendingUserText,
			footerTokensBefore,
			onRecordId: (turnId) => {
				summaryRecordId = turnId;
			},
		}),
	};
	let committed: CompactResult;
	try {
		committed = prepared.commit(commitOptions);
	} catch (error) {
		if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
		if (compactionFailureOf(error, false).cause === "superseded") {
			if (meta !== null) shared.lastUnsuccessfulBackgroundKey = meta.snapshotKey;
			return false;
		}
		throw error;
	}
	if (committed.noGain || committed.summary.length === 0 || !committed.checkpointId) {
		if (meta !== null) shared.lastUnsuccessfulBackgroundKey = meta.snapshotKey;
		return false;
	}
	const decision = openDecision();
	decision.measure(footerTokensBefore);
	ensureOperationOpen();
	if (!compaction.compactionLifecycleStarted) {
		middleware.fireCompactionHook("llm_summary", trigger);
		emitCompactionActivity("started", "saving checkpoint and rebuilding context", "state");
	} else {
		emitCompactionActivity("running", "saving checkpoint and rebuilding context", "state");
	}
	const recordId = committed.checkpointId ?? summaryRecordId;
	decision.stage({
		stage: "llm_summary",
		outcome: "committed",
		reason: "summarized",
		...(recordId !== undefined ? { recordId } : {}),
	});
	return publishCommittedSummaryCheckpoint({
		shared,
		compaction,
		contextFold,
		emitCompactionActivity,
		agentRuntime,
		result: committed,
		reportedId: recordId,
		preCompactSnapshot,
		snapshotMetadata,
		footerTokensBefore,
		compactionThreshold,
		pendingUserText,
		trigger,
		originSession,
		originNavigation,
		handoff: undefined,
		requiredFit,
		rearmBand,
		decision,
	});
}

async function prepareSnapshotLivePrefix(
	snapshotAgent: AgentRuntime["agent"],
	agentRuntime: AgentRuntime,
	snapshotLastMainRequest: MainRequestRecord | undefined,
	snapshotConnection: string | null | undefined,
	liveConnection: string | null | undefined,
	signal?: AbortSignal,
) {
	if (snapshotAgent.state.model.api === "copilot-sdk") return null;
	if (snapshotConnection !== agentRuntime.connectionId || liveConnection !== agentRuntime.connectionId) return null;
	const prepared = await prepareInPrefixSummary(
		snapshotAgent,
		snapshotLastMainRequest,
		{ free: agentRuntime.runtimeResolution.pricedBy === "free" },
		signal,
	);
	if (typeof prepared === "string") return null;
	const thinkingLevel = agentRuntime.runtimeResolution.effectiveThinkingLevel;
	return thinkingLevel !== undefined ? { ...prepared, thinkingLevel } : prepared;
}

type BackgroundCompactionManager = ReturnType<typeof createBackgroundCompactionManager>;

/** Coordinates soft-threshold background pre-compaction, promotion on hard threshold, and clean invalidation. */
export function createBackgroundCompactionManager(
	shared: TurnContextAfterProvider,
	compaction: CompactionLifecycle,
	contextFold: ContextFold,
	emitCompactionActivity: EmitCompactionActivity,
) {
	const { activeEntries, compactionTrigger, deps, liveContextEstimate, routeCompaction, state, summaryOnChatRoute } =
		shared;

	const discardBackgroundCompaction = (): void => {
		compactionTrigger.discardBackground();
		shared.backgroundCompactionController?.abort();
		shared.backgroundCompactionController = null;
		shared.backgroundCompactionMeta = null;
	};

	const maybeStartBackgroundCompaction = (
		agentRuntime: AgentRuntime,
		pendingUserText?: string,
		estimate?: LiveContextEstimate,
	): void => {
		if (shared.disposed) return;
		const autoCompact = deps.autoCompact;
		if (!autoCompact || !deps.readSessionEntries) return;
		const currentSession = deps.session?.current();
		if (!currentSession) return;
		if (compactionTrigger.isBusy() || compactionTrigger.isBackgroundInFlight() || compactionTrigger.hasReadyBackground())
			return;
		const settings = deps.getSettings();
		const cfg = settings.context.compaction;
		if (cfg?.auto === false) return;
		if (shared.autoCompactFailures >= AUTO_COMPACT_FAILURE_LIMIT) return;
		if (cfg.provider === "native" && agentRuntime.runtimeId === "openai-codex") return;
		const routeKey = compactionRouteKey(agentRuntime, settings);
		if (routeKey !== compaction.autoCompactRouteKey) {
			compaction.autoCompactRouteKey = routeKey;
			shared.autoCompactFailures = 0;
			shared.autoCompactWindowPaused = false;
			shared.summaryRearm = null;
			shared.lastUnsuccessfulBackgroundKey = null;
			discardBackgroundCompaction();
		}
		const route = routeCompaction(agentRuntime, settings);
		const compactionWindow = route.economic.triggerWindow;
		const rearmBand = (summaryChars: number): number =>
			Math.max(0.08 * compactionWindow, 2 * Math.ceil(summaryChars / 4));
		seedSummaryRearm(shared, currentSession.id, rearmBand);
		const currentEstimate = estimate ?? liveContextEstimate(agentRuntime, pendingUserText);
		if (
			shared.summaryRearm !== null &&
			currentEstimate.tokens < shared.summaryRearm.tokensAfter + shared.summaryRearm.band
		) {
			return;
		}
		const preCompact = shouldPreCompact(
			currentEstimate.tokens,
			route.economic.threshold,
			route.economic.triggerWindow,
			route.triggerReserve(currentEstimate.tokens),
			{ auto: true },
		);
		if (!preCompact.shouldPreCompact) return;
		const sessionId = currentSession.id;
		const navigationEpoch = shared.navigationEpoch;
		const branchAnchorTurnId = shared.branchAnchorTurnId;
		const leafTurnId = state.lastTurnId;
		const snapshotEntries = [...activeEntries()];
		if (snapshotEntries.length === 0 || !snapshotEntries.some((entry) => entry.kind === "message")) return;
		const entryCount = snapshotEntries.length;
		const snapshotKey = sha256Json([sessionId, navigationEpoch, leafTurnId, entryCount, routeKey]);
		if (shared.lastUnsuccessfulBackgroundKey === snapshotKey) return;

		const liveAgent = agentRuntime.agent;
		const snapshotMessages = structuredClone(liveAgent.state.messages);
		const snapshotModel = liveAgent.state.model;
		const snapshotLastMainRequest =
			state.lastMainRequest?.runtime === agentRuntime ? { ...state.lastMainRequest.record } : undefined;
		const snapshotMainConnection = mainRoute(settings)?.connection ?? null;
		const snapshotAgent = {
			state: {
				...liveAgent.state,
				model: snapshotModel,
				messages: snapshotMessages,
			},
			...(liveAgent.transformContext ? { transformContext: liveAgent.transformContext.bind(liveAgent) } : {}),
			convertToLlm: liveAgent.convertToLlm.bind(liveAgent),
			...(liveAgent.getApiKey ? { getApiKey: liveAgent.getApiKey.bind(liveAgent) } : {}),
		} as unknown as AgentRuntime["agent"];

		const effectiveWindow = agentRuntime.runtimeResolution.contextWindowDetails.effectiveContextWindow;
		const knownWindow = effectiveWindow > 0;
		const { keepRecentTokens, retainedTargetTokens } = computeRequestCompactionBudget({
			agentRuntime,
			estimate: currentEstimate,
			route,
			knownWindow,
			entries: snapshotEntries,
			footerTokensBefore: currentEstimate.tokens,
		});
		const skillContextState = mainSkillContextState(
			snapshotEntries,
			state.currentPendingSkillPolicy ?? state.activeSkillSurface,
		);
		const chargeTurnId =
			state.activeUserTurnId ??
			findLastEntry(snapshotEntries, (entry) => entry.kind === "message" && entry.role === "user")?.turnId;
		const chatSummaryCap = resolveSummaryOutputCap(agentRuntime);
		const summaryCap = summaryOnChatRoute(agentRuntime, settings) ? chatSummaryCap : undefined;
		const bgBudget: Pick<
			CompactInput,
			| "skillContextState"
			| "chargeTurnId"
			| "summaryOutputCap"
			| "keepRecentTokens"
			| "retainedTargetTokens"
			| "preserveUserTurnId"
		> & { chatRouteSummaryOutputCap?: number } = {
			keepRecentTokens,
			retainedTargetTokens,
			...(skillContextState !== undefined ? { skillContextState } : {}),
			...(chargeTurnId !== undefined ? { chargeTurnId } : {}),
			...(state.activeUserTurnId ? { preserveUserTurnId: state.activeUserTurnId } : {}),
			...(summaryCap !== undefined
				? { summaryOutputCap: summaryCap }
				: chatSummaryCap !== undefined
					? { chatRouteSummaryOutputCap: chatSummaryCap }
					: {}),
		};
		const isLineageValid = (): boolean =>
			!shared.disposed &&
			deps.session?.current()?.id === sessionId &&
			shared.navigationEpoch === navigationEpoch &&
			shared.branchAnchorTurnId === branchAnchorTurnId &&
			compaction.autoCompactRouteKey === routeKey &&
			isPrefixLineageUnchanged(activeEntries(), snapshotEntries);

		const controller = new AbortController();
		shared.backgroundCompactionController = controller;
		shared.backgroundCompactionMeta = {
			snapshotKey,
			sessionId,
			navigationEpoch,
			branchAnchorTurnId,
			routeKey,
		};
		compactionTrigger.fireBackground(
			async () => {
				try {
					const bgResult =
						(await autoCompact(undefined, "auto", {
							...bgBudget,
							signal: controller.signal,
							...(shared.noGainSummaryDigest !== null ? { skipSummaryDigest: shared.noGainSummaryDigest } : {}),
							livePrefix: (prefixSignal?: AbortSignal) =>
								prepareSnapshotLivePrefix(
									snapshotAgent,
									agentRuntime,
									snapshotLastMainRequest,
									snapshotMainConnection,
									mainRoute(deps.getSettings())?.connection ?? null,
									prefixSignal,
								),
							background: {
								snapshotEntries,
								isLineageValid,
								deferCommit: true,
							},
						})) ?? null;
					const ready =
						bgResult !== null && !bgResult.noGain && bgResult.summary.length > 0 && bgResult.preparedBackground !== undefined;
					if (shared.backgroundCompactionController === controller) {
						shared.backgroundCompactionController = null;
						if (!ready) shared.backgroundCompactionMeta = null;
					}
					if (!ready && !controller.signal.aborted) {
						shared.lastUnsuccessfulBackgroundKey = snapshotKey;
					}
					return bgResult;
				} catch (error) {
					if (shared.backgroundCompactionController === controller) {
						shared.backgroundCompactionController = null;
						shared.backgroundCompactionMeta = null;
					}
					if (!controller.signal.aborted) {
						shared.lastUnsuccessfulBackgroundKey = snapshotKey;
					}
					throw error;
				}
			},
			{
				onAbort: () => {
					if (shared.backgroundCompactionController === controller) {
						shared.backgroundCompactionController = null;
						shared.backgroundCompactionMeta = null;
					}
					controller.abort();
				},
				onDiscard: (value) => {
					if (shared.backgroundCompactionController === controller) {
						shared.backgroundCompactionController = null;
						shared.backgroundCompactionMeta = null;
					}
					value?.preparedBackground?.discard();
				},
				isReady: (value) =>
					value !== null && !value.noGain && value.summary.length > 0 && value.preparedBackground !== undefined,
			},
		);
	};

	const commitPrepared = (input: BackgroundCommitContext & { preparedResult: CompactResult }): Promise<boolean> =>
		commitAndPublishPreparedBackground(shared, compaction, contextFold, emitCompactionActivity, input);

	const tryPromoteOrCommitBackground = async (
		input: BackgroundCommitContext & {
			startSummaryLifecycle: () => void;
			ownershipChanged: () => boolean;
		},
	): Promise<boolean> => {
		const ready = compactionTrigger.takeReadyBackground();
		if (ready !== null) {
			const committed = await commitPrepared({ ...input, preparedResult: ready });
			if (committed) return true;
		}
		if (!compactionTrigger.isBackgroundInFlight()) return false;
		const meta = shared.backgroundCompactionMeta;
		if (
			meta !== null &&
			(meta.sessionId !== input.originSession ||
				meta.navigationEpoch !== input.originNavigation ||
				meta.routeKey !== compaction.autoCompactRouteKey)
		) {
			discardBackgroundCompaction();
			return false;
		}
		const bgController = shared.backgroundCompactionController;
		const promoted = compactionTrigger.promoteBackground();
		if (promoted === null) return false;
		const { signal, startSummaryLifecycle, ownershipChanged } = input;
		const onAbort = (): void => {
			bgController?.abort();
		};
		if (signal?.aborted) bgController?.abort();
		else signal?.addEventListener("abort", onAbort, { once: true });
		if (!compaction.compactionLifecycleStarted) startSummaryLifecycle();
		emitCompactionActivity("running", "finishing background compaction summary", "summarize");
		let bgResult: CompactResult | null = null;
		try {
			bgResult = await promoted;
		} catch (error) {
			if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
			if (ownershipChanged()) throw new Error("Context ownership changed during compaction.");
			if (meta !== null) shared.lastUnsuccessfulBackgroundKey = meta.snapshotKey;
			return false;
		} finally {
			signal?.removeEventListener("abort", onAbort);
			if (shared.backgroundCompactionController === bgController) shared.backgroundCompactionController = null;
		}
		signal?.throwIfAborted();
		if (ownershipChanged()) throw new Error("Context ownership changed during compaction.");
		if (bgResult === null || bgResult.noGain || bgResult.summary.length === 0 || !bgResult.preparedBackground) {
			shared.backgroundCompactionMeta = null;
			if (meta !== null) shared.lastUnsuccessfulBackgroundKey = meta.snapshotKey;
			return false;
		}
		return commitPrepared({ ...input, preparedResult: bgResult });
	};

	return {
		discardBackgroundCompaction,
		maybeStartBackgroundCompaction,
		commitPrepared,
		tryPromoteOrCommitBackground,
	};
}

/** The automatic compaction pass up to its summary: the pressure checks, the holds and the eviction stage. */
export function createTurnContextAutoCompact(
	shared: TurnContextAfterProvider,
	compaction: CompactionLifecycle,
	contextFold: ContextFold,
	summarizeHistory: (pass: AutoCompactPass) => Promise<boolean>,
	background: BackgroundCompactionManager,
) {
	const {
		activeEntries,
		bindProviderCompaction,
		classifyCall,
		deps,
		liveBudgetInput,
		liveContextEstimate,
		observeHistory,
		routeCompaction,
		state,
	} = shared;
	/**
	 * Two-mechanism context protection. When pressure crosses the single
	 * threshold, first apply a non-destructive working-set eviction. If pressure
	 * stays above the threshold, delegate to the pi-style LLM compaction path:
	 * append a compaction summary entry, then replay from the session view. The
	 * destructive observation mask remains only as a one-release escape hatch.
	 *
	 * `force = true` skips the pressure check and every pre-stage and runs
	 * the LLM summary directly. Used for `/context compact`, PANCODE_FORCE_COMPACT=1,
	 * and overflow recovery.
	 */
	const performAutoCompact = async (
		agentRuntime: AgentRuntime,
		force: boolean,
		instructions?: string,
		triggerOverride?: CompactionTrigger,
		pendingUserText?: string,
		pendingSkillPolicy?: PendingSkillToolPolicy,
		signal?: AbortSignal,
		handoff?: ContinuityReductionHooks,
		pendingUserIsOperator = true,
		providerFallbackReason?: string,
		pendingUserTurnId?: string,
	): Promise<boolean> => {
		bindProviderCompaction(agentRuntime);
		shared.lastCompactionNoGain = false;
		shared.overflowInputPin = null;
		if (!deps.readSessionEntries) return false;
		// A fresh prompt has no history to shrink; request admission reports its budget (#438).
		if (deps.session && !deps.session.current()) return false;
		const originSession = deps.session?.current()?.id;
		const originNavigation = shared.navigationEpoch;
		// A known window lets overflow recovery force a fit attempt. With an
		// unknown window, summarize directly and let the server judge the retry.
		const effectiveWindow = agentRuntime.runtimeResolution.contextWindowDetails.effectiveContextWindow;
		const knownWindow = effectiveWindow > 0;
		const requiredFit = triggerOverride === "overflow" && knownWindow;
		// Under 52,428 tokens the fixed 20K recent suffix can hold every turn, so /compact refused as too short while
		// the window had no room left for a tool call. A forced pass there sizes its suffix from the window as the
		// automatic one does, so it always has history to summarize (memory-audit 13). Larger windows are unchanged.
		const smallWindowForce = force && knownWindow && effectiveWindow < SMALL_WINDOW_TOKENS;
		const useRequestBudget =
			!force || requiredFit || smallWindowForce || handoff !== undefined || providerFallbackReason !== undefined;
		const activeAutoTurnId = useRequestBudget ? state.activeUserTurnId : null;
		const skillContextState = mainSkillContextState(
			activeEntries(),
			pendingSkillPolicy ?? state.currentPendingSkillPolicy ?? state.activeSkillSurface,
		);
		const settings = deps.getSettings();
		const cfg = settings.context.compaction;
		const routeKey = compactionRouteKey(agentRuntime, settings);
		if (routeKey !== compaction.autoCompactRouteKey) {
			compaction.autoCompactRouteKey = routeKey;
			shared.autoCompactFailures = 0;
			shared.autoCompactWindowPaused = false;
			shared.summaryRearm = null;
			shared.lastUnsuccessfulBackgroundKey = null;
			background.discardBackgroundCompaction();
		}
		// The re-checks after a free stage use the same reserve, so a stage that stops short of it does not re-arm.
		const route = routeCompaction(agentRuntime, settings);
		const economic = route.economic;
		const compactionThreshold = economic.threshold;
		const compactionWindow = economic.triggerWindow;
		const rearmBand = (summaryChars: number): number =>
			Math.max(0.08 * compactionWindow, 2 * Math.ceil(summaryChars / 4));
		const trigger: CompactionTrigger = triggerOverride ?? (force ? "force" : "auto");
		const bypassBackground =
			(force && trigger !== "overflow") ||
			(instructions !== undefined && instructions.trim().length > 0) ||
			handoff !== undefined ||
			providerFallbackReason !== undefined;
		if (bypassBackground) background.discardBackgroundCompaction();
		// S0 (SPEC §3.4): automatic and fit checkpoints on an uncached route, never a manual force or an unknown-window
		// overflow. It reads none of the summary's settings, so every exit below the trigger still runs it (§3.1).
		const supersededApplies =
			(!force || requiredFit) &&
			supersededStageApplies(agentRuntime.runtimeResolution) &&
			Boolean(deps.session?.current());
		let openedDecision: FoldDecision | null = null;
		const openDecision = (): FoldDecision => {
			if (openedDecision === null) {
				openedDecision = contextFold.beginDecision({
					// The portable-fallback resolution is forced on the operator's behalf; its pending prompt is not a submit (cf-q2 R1).
					checkpoint: foldCheckpointFor(trigger, providerFallbackReason === undefined ? pendingUserText : undefined),
					agentRuntime,
					sessionId: originSession,
				});
				compaction.foldDecision = openedDecision;
			}
			return openedDecision;
		};
		// The fields every fold stage shares; `superseded` stays explicit at each call.
		const foldInput = (session: SessionContract, estimate: LiveContextEstimate) => ({
			agentRuntime,
			decision: openDecision(),
			session,
			settings,
			compactionThreshold,
			estimate,
			beforeSnapshotId: shared.currentContextSnapshot?.snapshotId ?? null,
			trigger,
			originSession,
			pendingUserText,
			handoff,
			classify: classifyCall,
		});
		const stageRoute = {
			compactionWindow,
			workingSetTarget: settings.context.workingSet.target * economic.fractionScale,
			shouldCompact: route.shouldCompact,
			triggerFraction: route.triggerFraction,
		};
		/** S0 alone, where the checkpoint goes no further: it commits once its floor is met, under the trigger too. */
		const supersededOnly = (estimate: LiveContextEstimate | null): false => {
			const session = deps.session;
			if (!session?.current()) return false;
			const current = estimate ?? liveContextEstimate(agentRuntime, pendingUserText);
			// A hold or a release states the context it left as it was; a commit's own figures take precedence.
			const settle = (): false => {
				openedDecision?.measure(current.tokens);
				return false;
			};
			if (!supersededApplies) return settle();
			// What this checkpoint was asked; an equal key plans the same record, so a declined one is not re-planned.
			const view = foldWorkingSet(deps.readSessionEntries?.() ?? [], state.lastTurnId ?? undefined);
			const key = sha256Json([
				state.activeUserTurnId || null,
				state.lastTurnId ?? null,
				[[...view.evicted.keys()], view.evictionEvents, view.lastEvictionTurnId, view.recalls],
				observeHistory(agentRuntime).digest(),
			]);
			if (key === compaction.supersededAttemptKey) return settle();
			const stage = contextFold.runEvictionStage({
				...foldInput(session, current),
				...stageRoute,
				requiredFit: false,
				structural: false,
				superseded: true,
			});
			if (!stage.committed) compaction.supersededAttemptKey = key;
			return settle();
		};
		if (!force && cfg?.auto === false) {
			background.discardBackgroundCompaction();
			return supersededOnly(null);
		}
		seedSummaryRearm(shared, originSession, rearmBand);
		const operationCwd = process.cwd();
		let preSummaryStageActed = false;
		let recordOutcome = true;
		const skipUnpaidNoChangeRecord = (): void => {
			if (!preSummaryStageActed && compaction.compactionFacts.length === 0) recordOutcome = false;
		};
		const ownershipChanged = (): boolean =>
			originSession !== deps.session?.current()?.id ||
			originNavigation !== shared.navigationEpoch ||
			operationCwd !== process.cwd();
		const ensureOperationOpen = (): void => {
			if (compaction.compactionOperation !== null) return;
			compaction.compactionLifecycleTrigger = trigger;
			compaction.compactionFacts = [];
			compaction.compactionTokens = undefined;
			compaction.compactionNotice = undefined;
			compaction.compactionConclusion = "No useful reduction available";
			compaction.compactionOperation = createContextOperation(
				{
					kind: "compaction",
					sessionId: originSession ?? null,
					cwd: operationCwd,
					origin: trigger === "force" ? "operator" : "automatic",
					reason:
						trigger === "auto" ? "automatic threshold" : trigger === "overflow" ? "request overflow" : "manual request",
				},
				(event) => {
					if (ownershipChanged()) return;
					deps.bus?.emit("context.activity_changed", event);
					if (recordOutcome && event.operation?.outcome && originSession && deps.session)
						deps.session.appendEntry({
							kind: "custom",
							customType: CONTEXT_OPERATION_CUSTOM_TYPE,
							parentTurnId: state.lastTurnId,
							data: event.operation,
						});
				},
			);
			compaction.compactionOperation.start(
				"compact",
				`${compaction.compactionOperation.operation.reason}; preparing context`,
			);
		};
		const batchOutgrows = requiredFit && pendingUserText === undefined && shared.latestBatchOutgrowsRoom(agentRuntime);
		if (!bypassBackground && cfg?.auto !== false && !batchOutgrows && shared.compactionTrigger.hasReadyBackground()) {
			const ready = shared.compactionTrigger.takeReadyBackground();
			if (ready !== null) {
				const committed = await background.commitPrepared({
					preparedResult: ready,
					agentRuntime,
					originSession,
					originNavigation,
					pendingUserText,
					pendingUserIsOperator,
					signal,
					trigger,
					requiredFit,
					route,
					rearmBand,
					openDecision,
					ensureOperationOpen,
				});
				if (committed) {
					if (!requiredFit || shared.pinOverflowFit(agentRuntime, pendingUserText)) return true;
					preSummaryStageActed = true;
				}
			}
		}
		const pressureEstimate = force && !requiredFit ? null : liveContextEstimate(agentRuntime, pendingUserText);
		if (pressureEstimate && !requiredFit && !route.shouldCompact(pressureEstimate.tokens).shouldCompact) {
			supersededOnly(pressureEstimate);
			if (!bypassBackground && cfg?.auto !== false) {
				background.maybeStartBackgroundCompaction(agentRuntime, pendingUserText);
			}
			return false;
		}
		// Past the trigger, or forced: every stage this checkpoint reaches from here goes into its `context.fold` event.
		const decision = openDecision();
		if (pressureEstimate) decision.measure(pressureEstimate.tokens);
		const aboveFitLine = (tokens: number): boolean =>
			knownWindow && !requestFits(tokens, resolveFitOutputReserve(agentRuntime, tokens), effectiveWindow);
		// T4: while this runtime's last request can carry an in-prefix summary, a hold that lets the context grow past
		// the room that summary needs trades a cached-prefix read for a full portable prefill. From one step (the fit
		// reserve) short of that room until it is gone, the rearm and below-yield holds keep only their eviction stage.
		const livePrefixRoom = force || !knownWindow ? null : shared.livePrefixRoom(agentRuntime, settings);
		const livePrefixDue = (tokens: number): boolean =>
			livePrefixRoom !== null &&
			requestFits(tokens, livePrefixRoom, effectiveWindow) &&
			!requestFits(tokens, resolveFitOutputReserve(agentRuntime, tokens) + livePrefixRoom, effectiveWindow);
		// Paused or inside the rearm band, the paid summary waits; the free pre-summary stages below still run.
		// Never hold for rearm_band once the live estimate is already past the local fit line, or the T4 line.
		const summaryHoldReason = (tokens: number): "paused" | "rearm_band" | null =>
			force
				? null
				: shared.autoCompactFailures >= AUTO_COMPACT_FAILURE_LIMIT
					? "paused"
					: triggerOverride !== "overflow" &&
							shared.summaryRearm !== null &&
							!aboveFitLine(tokens) &&
							!livePrefixDue(tokens) &&
							tokens < shared.summaryRearm.tokensAfter + shared.summaryRearm.band
						? "rearm_band"
						: null;
		// A held automatic eviction holds only its own stage until the context grows (C-3): the summary keeps its own
		// holds, and with the stage held it short-circuits here before an operation opens, as with the stage disabled.
		const rearmWorkingSet =
			pressureEstimate !== null &&
			!requiredFit &&
			settings.context.workingSet.enabled &&
			!aboveFitLine(pressureEstimate.tokens);
		const workingSetHeld =
			rearmWorkingSet &&
			contextFold.autoEvictionHeld({
				agentRuntime,
				projectedTokens: pressureEstimate.tokens,
				contextWindow: economic.budgetWindow,
				rearmFraction: settings.context.workingSet.rearmFraction,
				pendingUserText,
			});
		const preSummaryStageAvailable =
			pressureEstimate !== null &&
			Boolean(deps.session?.current()) &&
			settings.context.workingSet.enabled &&
			!workingSetHeld;
		if (!force && !preSummaryStageAvailable) {
			const hold = summaryHoldReason(pressureEstimate?.tokens ?? 0);
			if (hold !== null) {
				if (workingSetHeld) decision.stage({ stage: "working_set", outcome: "held", reason: "rearm_band" });
				decision.stage({ stage: "llm_summary", outcome: "held", reason: hold });
				return supersededOnly(pressureEstimate);
			}
		}
		// The hysteresis band. A checkpoint runs before every request, so without
		// it a policy with unconditional rungs fires an event per step and
		// cold-starts the prefix cache each time. Below the fit line the eviction
		// band holds the automatic fold, summary included, before an operation
		// opens so repeated holds do not create rail activity or ledger noise (#422).
		// On the T4 line it holds only its eviction stage and the summary runs.
		let bandHeld = false;
		if (rearmWorkingSet && deps.session?.current()) {
			try {
				const entries = deps.readSessionEntries() ?? [];
				const view = foldWorkingSet(entries, state.lastTurnId ?? undefined);
				resolveWorkingSetPolicy(settings.context.workingSet.policy);
				bandHeld = withinRearmBand({
					projectedTokens: pressureEstimate.tokens,
					contextWindow: economic.budgetWindow,
					rearmFraction: settings.context.workingSet.rearmFraction,
					lastEvictionTokensAfter: view.lastEvictionTokensAfter,
				});
			} catch {
				// Safe to ignore here: the eviction stage repeats this read inside the
				// operation and surfaces the same error with its activity.
			}
			if (bandHeld && !livePrefixDue(pressureEstimate.tokens)) {
				decision.stage({ stage: "working_set", outcome: "held", reason: "rearm_band" });
				return supersededOnly(pressureEstimate);
			}
		}
		const evictionHeld = workingSetHeld || bandHeld;
		// Empty cuts are reusable only while their source and provider context
		// remain unchanged. Tools can grow the same user turn into a useful cut.
		const attemptKey =
			!force && activeAutoTurnId
				? sha256Json({
						turn: activeAutoTurnId,
						leaf: state.lastTurnId,
						entries: deps
							.readSessionEntries()
							.filter((entry) => entry.kind !== "custom" || entry.customType !== CONTEXT_OPERATION_CUSTOM_TYPE),
						context: {
							systemPrompt: engineInitialSystemPrompt(agentRuntime.agent),
							messages: visibleMessages(agentRuntime.agent.state.messages),
							tools: agentRuntime.agent.state.tools,
							model: agentRuntime.agent.state.model,
							thinkingLevel: agentRuntime.agent.state.thinkingLevel,
						},
						pendingUserText,
						skillContextState,
						estimate: pressureEstimate,
						compaction: cfg,
						workingSet: settings.context.workingSet,
						output: settings.chat.maxOutputTokens,
					})
				: null;
		if (attemptKey && shared.emptyAutoCompactContextKey === attemptKey) return false;
		// G1 from smoke pass 2: a short session generates all its pressure inside
		// the protection window, the non-destructive layer finds nothing, and the
		// destructive summary ran with nothing in the transcript saying eviction
		// was considered and declined. Held here and emitted only if a summary
		// actually follows.
		let evictionSkipNotice: string | null = null;
		const rememberEmptyAutomaticAttempt = (): void => {
			if (force || preSummaryStageActed || !attemptKey) return;
			shared.emptyAutoCompactContextKey = attemptKey;
			// The reducer was actually asked and found nothing. Record the request
			// it was asked about, so the pressure policy can suppress a repeat
			// advisory for that exact request and no other.
			shared.noUsefulCutBasisKey = liveBudgetInput(pendingUserText).reductionBasisKey;
		};

		ensureOperationOpen();
		// Give the host a render opportunity before route discovery or the reducer awaits.
		await new Promise<void>((resolve) => setImmediate(resolve));
		signal?.throwIfAborted();
		if (ownershipChanged()) throw new Error("Context ownership changed before compaction.");

		if (pressureEstimate && deps.session?.current()) {
			if (evictionHeld) decision.stage({ stage: "working_set", outcome: "held", reason: "rearm_band" });
			const stage = contextFold.runEvictionStage({
				...foldInput(deps.session, pressureEstimate),
				...stageRoute,
				requiredFit,
				structural: !evictionHeld,
				superseded: supersededApplies,
			});
			if (stage.acted) preSummaryStageActed = true;
			else if (stage.committed) compaction.compactionConclusion = "superseded tool results evicted";
			if (stage.fit) return true;
			evictionSkipNotice = stage.skipNotice;
		}

		// One batch larger than all the room the window leaves: on every known window, a summary of the history before it
		// cannot spare it the cut. Summarizing first would leave the cut batch more room, but loses older detail to a paid,
		// lossy summary; cut first so the cut lines stay readable from the ledger by offset and limit, and any later
		// overflow the history causes still summarizes.
		if (requiredFit && pendingUserText === undefined && shared.latestBatchOutgrowsRoom(agentRuntime)) {
			const cutBefore = liveContextEstimate(agentRuntime).tokens;
			if (shared.boundBatchToFit(agentRuntime).kind === "fit") {
				const cutAfter = liveContextEstimate(agentRuntime).tokens;
				decision.stage({ stage: "batch_cut", outcome: "committed", reason: "fit" });
				decision.committed({ tokensBefore: cutBefore, tokensAfter: cutAfter });
				compaction.compactionConclusion = "latest tool results cut to fit the window; no summary needed";
				compaction.compactionTokens = { before: cutBefore, after: cutAfter, basis: "runtime-estimate" };
				shared.pinOverflowFit(agentRuntime);
				shared.refreshLiveBudget();
				return true;
			}
		}

		const heldTokens = liveContextEstimate(agentRuntime, pendingUserText).tokens;
		decision.measure(heldTokens);
		const hold = summaryHoldReason(heldTokens);
		if (hold !== null) {
			decision.stage({ stage: "llm_summary", outcome: "held", reason: hold });
			if (!preSummaryStageActed) {
				compaction.compactionConclusion =
					hold === "paused"
						? shared.autoCompactWindowPaused
							? "automatic summaries paused: compaction model context window is too small"
							: "automatic summaries paused after repeated failures"
						: "summary held until context grows past the last summary";
				// A held checkpoint that freed nothing settles the rail but writes no session entry;
				// otherwise every checkpoint while paused or inside the band appends an "unchanged" record.
				skipUnpaidNoChangeRecord();
			}
			return preSummaryStageActed;
		}
		if (!deps.autoCompact) {
			decision.stage({ stage: "llm_summary", outcome: "none", reason: "unavailable" });
			rememberEmptyAutomaticAttempt();
			return false;
		}
		return summarizeHistory({
			agentRuntime,
			force,
			bypassBackground,
			instructions,
			pendingUserText,
			signal,
			handoff,
			pendingUserIsOperator,
			providerFallbackReason,
			pendingUserTurnId,
			originSession,
			originNavigation,
			knownWindow,
			requiredFit,
			useRequestBudget,
			activeAutoTurnId,
			skillContextState,
			settings,
			route,
			rearmBand,
			trigger,
			foldInput,
			stageRoute,
			decision,
			preSummaryStageActed,
			evictionSkipNotice,
			rememberEmptyAutomaticAttempt,
			ownershipChanged,
			skipUnpaidNoChangeRecord,
		});
	};
	return performAutoCompact;
}

/**
 * T4: build the cached-prefix summary port for the in-flight chat runtime, or null when the chat connection
 * switched mid-turn so the old runtime's cached prefix is never billed or admitted under the new connection.
 */
async function prepareChatRouteLivePrefix(
	agentRuntime: AgentRuntime,
	lastMainRequest: TurnContextAfterProvider["state"]["lastMainRequest"],
	snapshotConnection: string | null | undefined,
	liveConnection: string | null | undefined,
	signal?: AbortSignal,
) {
	if (snapshotConnection !== agentRuntime.connectionId || liveConnection !== agentRuntime.connectionId) return null;
	const prepared = await prepareInPrefixSummary(
		agentRuntime.agent,
		lastMainRequest?.runtime === agentRuntime ? lastMainRequest.record : undefined,
		{ free: agentRuntime.runtimeResolution.pricedBy === "free" },
		signal,
	);
	if (typeof prepared === "string") return null;
	// The live request keeps the turn's thinking, so its output cap is sized for it (CTX-3).
	const thinkingLevel = agentRuntime.runtimeResolution.effectiveThinkingLevel;
	return thinkingLevel !== undefined ? { ...prepared, thinkingLevel } : prepared;
}

/** The summary phase of an automatic compaction: the paid summary call, its activity rail and how the pass settles. */
export function createAutoCompactSummary(
	shared: TurnContextAfterProvider,
	compaction: CompactionLifecycle,
	contextFold: ContextFold,
	emitCompactionActivity: EmitCompactionActivity,
	background: BackgroundCompactionManager,
) {
	const {
		activeEntries,
		captureRuntimeContextSnapshot,
		compactionTrigger,
		deps,
		liveContextEstimate,
		middleware,
		state,
		summaryOnChatRoute,
	} = shared;
	const summarizeHistory = async (pass: AutoCompactPass): Promise<boolean> => {
		const {
			agentRuntime,
			force,
			bypassBackground,
			instructions,
			pendingUserText,
			signal,
			handoff,
			pendingUserIsOperator,
			providerFallbackReason,
			pendingUserTurnId,
			originSession,
			originNavigation,
			knownWindow,
			requiredFit,
			useRequestBudget,
			activeAutoTurnId,
			skillContextState,
			settings,
			route,
			rearmBand,
			trigger,
			foldInput,
			stageRoute,
			decision,
			rememberEmptyAutomaticAttempt,
			ownershipChanged,
			skipUnpaidNoChangeRecord,
		} = pass;
		const { threshold: compactionThreshold } = route.economic;
		let { evictionSkipNotice, preSummaryStageActed } = pass;
		let summaryLifecycleStarted = false;
		let summaryReportedAt = 0;
		// Summary calls between entering beforeSummaryCall and its end; a split fold's two summaries may overlap (MD10).
		let summaryEntriesOpen = 0;
		const startSummaryLifecycle = (): void => {
			// Set first, so a concurrent entry never starts the lifecycle twice.
			summaryLifecycleStarted = true;
			middleware.fireCompactionHook("llm_summary", trigger);
			emitCompactionActivity("started", "summarizing session history", "summarize");
		};
		if (!bypassBackground && settings.context.compaction.auto !== false) {
			const promotedCommitted = await background.tryPromoteOrCommitBackground({
				agentRuntime,
				originSession,
				originNavigation,
				pendingUserText,
				pendingUserIsOperator,
				signal,
				trigger,
				requiredFit,
				route,
				rearmBand,
				openDecision: () => decision,
				ensureOperationOpen: () => {},
				startSummaryLifecycle,
				ownershipChanged,
			});
			if (promotedCommitted) {
				if (!requiredFit || shared.pinOverflowFit(agentRuntime, pendingUserText)) return true;
				preSummaryStageActed = true;
			}
		}
		// Started lazily, in beforeSummaryCall, for forced runs too. Starting it here
		// made a forced compaction with no older history fire the llm_summary hook
		// and end its activity rail on a success tick labelled complete (p8/B2).
		// Said in beforeSummaryCall, not earlier or after: the operator is about to wait
		// on a destructive stage, and the reason the cheap one was skipped is only
		// useful ahead of it. A pass that skips the summary says nothing (bt3 m2a-3).
		let result: CompactResult | null = null;
		let summaryRecordId: string | undefined;
		// Compare full runtime estimates on both sides. The current snapshot and
		// result.tokensBefore may instead carry provider-calibrated history usage.
		const snapshotMetadata =
			shared.currentContextSnapshot &&
			shared.currentContextSnapshot.systemPrompt === engineInitialSystemPrompt(agentRuntime.agent)
				? {
						promptSegments: shared.currentContextSnapshot.promptSegments,
						promptHash: shared.currentContextSnapshot.promptHash,
					}
				: {};
		const preCompactSnapshot = captureRuntimeContextSnapshot(
			agentRuntime,
			state.activeUserTurnId || "compaction",
			compactionThreshold,
			snapshotMetadata,
		);
		// The footer's own figure, taken before the summary replaces the messages,
		// so the transcript row and the footer name one number (p6/U1: the
		// snapshot said 5590 beside a footer that read 28.6K).
		const footerTokensBefore = liveContextEstimate(agentRuntime, pendingUserText).tokens;
		const budget: Pick<
			CompactInput,
			| "skillContextState"
			| "pendingOperatorTurn"
			| "chargeTurnId"
			| "summaryOutputCap"
			| "keepRecentTokens"
			| "retainedTargetTokens"
			| "requireFit"
			| "preserveUserTurnId"
		> & { chatRouteSummaryOutputCap?: number } = {};
		if (skillContextState !== undefined) budget.skillContextState = skillContextState;
		if (pendingUserText !== undefined && state.activeUserTurnId === null && pendingUserIsOperator)
			budget.pendingOperatorTurn = true;
		// The calls are charged to the turn they serve: the pending prompt's, the open one, or, for a /compact between
		// turns, the latest. Ledger order alone charged that last case to the next turn, and a discarded run by time.
		const chargeTurnId =
			pendingUserTurnId ??
			state.activeUserTurnId ??
			(pendingUserText === undefined
				? findLastEntry(activeEntries(), (entry) => entry.kind === "message" && entry.role === "user")?.turnId
				: undefined);
		if (chargeTurnId !== undefined) budget.chargeTurnId = chargeTurnId;
		// A summary written on this route shares its small window with the history it reads (bt-18). An override route
		// carries the chat cap only for its fallback to the chat route.
		const chatSummaryCap = resolveSummaryOutputCap(agentRuntime);
		const summaryCap = summaryOnChatRoute(agentRuntime, settings) ? chatSummaryCap : undefined;
		if (summaryCap !== undefined) budget.summaryOutputCap = summaryCap;
		else if (chatSummaryCap !== undefined) budget.chatRouteSummaryOutputCap = chatSummaryCap;
		// The route the rail names; a fallback to the chat route replaces it before its attempt.
		const compFirst2 = routeOf(settings, "compaction").targets[0];
		const compactionSlot = compFirst2 ? targetWithDefaultModel(settings, compFirst2) : null;
		let activeSummaryRoute: string | undefined =
			compactionSlot !== null ? `${compactionSlot.connection}/${compactionSlot.model ?? ""}` : undefined;
		let fullContextTargetTokens: number | undefined;
		if (useRequestBudget) {
			const estimate = liveContextEstimate(agentRuntime, pendingUserText);
			const computed = computeRequestCompactionBudget({
				agentRuntime,
				estimate,
				route,
				knownWindow,
				entries: activeEntries(),
				footerTokensBefore,
			});
			budget.keepRecentTokens = computed.keepRecentTokens;
			budget.retainedTargetTokens = computed.retainedTargetTokens;
			fullContextTargetTokens = computed.fullContextTargetTokens;
			if (requiredFit) budget.requireFit = true;
			if (activeAutoTurnId) budget.preserveUserTurnId = activeAutoTurnId;
		}
		let summarySignal = shared.compactionController?.signal;
		const automaticSummary = trigger === "auto" && !force;
		// An unchanged or summary-less settle still names the measured context
		// and the specific reason nothing was reduced (#422).
		const settleWithoutSummary = (reason: string | null): void => {
			if (reason !== null)
				compaction.compactionConclusion = preSummaryStageActed ? `${compaction.compactionConclusion}; ${reason}` : reason;
			// An eviction earlier in this pass reported its own figures, and a settle without a summary changed nothing after it.
			compaction.compactionTokens ??= {
				before: footerTokensBefore,
				after: liveContextEstimate(agentRuntime, pendingUserText).tokens,
				basis: "runtime-estimate",
			};
			decision.measure(compaction.compactionTokens.after);
		};
		// A failed overflow summary counts too, so later automatic folds stop paying a broken summarizer; overflow
		// recovery and /compact still run while paused. Only an operator's /compact stays out of the count.
		const countAutomaticFailure = (): void => {
			if ((!force || trigger === "overflow") && ++shared.autoCompactFailures === AUTO_COMPACT_FAILURE_LIMIT)
				deps.emitNotice(
					`automatic compaction paused after ${AUTO_COMPACT_FAILURE_LIMIT} consecutive failures; run /compact to retry`,
				);
		};
		// Falls back to working-set eviction with only the newest step protected when an overflow summary fails or any
		// summary exceeds the compaction model's context window (item 235).
		const tryEvictionFallback = (): boolean => {
			const session = deps.session;
			if (!session?.current() || !settings.context.workingSet.enabled) return false;
			const workingSet = { ...settings.context.workingSet, protectLastSteps: 1 };
			try {
				const stage = contextFold.runEvictionStage({
					...foldInput(session, liveContextEstimate(agentRuntime, pendingUserText)),
					...stageRoute,
					settings: { ...settings, context: { ...settings.context, workingSet } },
					requiredFit: true,
					summaryFailed: true,
					structural: true,
					superseded: false,
				});
				return requiredFit ? stage.fit : stage.committed;
			} catch {
				return false;
			}
		};
		try {
			result = await compactionTrigger.fire(async () => {
				summarySignal = signal;
				summarySignal?.throwIfAborted();
				return (
					(await deps.autoCompact?.(instructions, trigger, {
						...budget,
						...handoff,
						...(providerFallbackReason ? { providerFallbackReason, providerReplayFallback: true } : {}),
						...(settings.context.compaction.provider === "native" &&
						agentRuntime.runtimeId === "openai-codex" &&
						providerFallbackReason === undefined
							? {
									providerCompaction: async (observe: CompactInput["onCall"], callTelemetry?: CallMessageObserver) => {
										// A fresh process has history before its first prompt compile; native must use the main prefix (#423).
										await shared.late.controller.ensureSessionPrompt(agentRuntime, false, undefined, true);
										const timestamp = new Date().toISOString();
										const sessionId = deps.session?.current()?.id;
										return compactEngineCodex(agentRuntime.agent, {
											...(callTelemetry ? { callTelemetry } : {}),
											...(sessionId ? { sessionId } : {}),
											...(summarySignal ? { signal: summarySignal } : {}),
											onUsage: (usage, outcome, failure) =>
												observe?.({ usage, outcome, timestamp, ...(failure ? { failure } : {}) }),
										});
									},
								}
							: {}),
						// T4: the summary may ride the cached prefix of the last request this runtime sent.
						livePrefix: (prefixSignal?: AbortSignal) =>
							prepareChatRouteLivePrefix(
								agentRuntime,
								state.lastMainRequest,
								mainRoute(settings)?.connection ?? null,
								mainRoute(deps.getSettings())?.connection ?? null,
								prefixSignal,
							),
						...(summarySignal ? { signal: summarySignal } : {}),
						onRouteFallback: ({ connectionId, modelId }) => {
							activeSummaryRoute = `${connectionId}/${modelId}`;
						},
						...(automaticSummary && shared.noGainSummaryDigest !== null
							? { skipSummaryDigest: shared.noGainSummaryDigest }
							: {}),
						checkpointTokenFigures: buildCheckpointTokenFigures({
							shared,
							agentRuntime,
							route,
							pendingUserText,
							footerTokensBefore,
							onRecordId: (turnId) => {
								summaryRecordId = turnId;
							},
						}),
						beforeSummaryCall: async () => {
							// An entry that overlaps another keeps that one's progress line and pacing.
							const overlapping = summaryEntriesOpen > 0;
							summaryEntriesOpen += 1;
							try {
								await handoff?.beforeSummaryCall?.();
							} finally {
								summaryEntriesOpen -= 1;
							}
							if (evictionSkipNotice) deps.emitNotice(evictionSkipNotice, "info", CONTEXT_STATUS_NOTICE_KEY);
							evictionSkipNotice = null;
							if (!summaryLifecycleStarted) startSummaryLifecycle();
							if (overlapping) return;
							// Nothing is measurable while the summarizer reads, so the rail
							// stays indeterminate and says what it is waiting for.
							summaryReportedAt = 0;
							const compactionMeta = {
								beforeTokens: footerTokensBefore,
								...(fullContextTargetTokens !== undefined ? { targetTokens: fullContextTargetTokens } : {}),
								...(activeSummaryRoute ? { route: activeSummaryRoute } : {}),
							};
							emitCompactionActivity("running", `reading ${formatCount(footerTokensBefore)} tokens of history`, "summarize", {
								unit: "tokens",
								compaction: compactionMeta,
							});
						},
						// Once the summary streams, its written size is the scale: against
						// the request's output cap when it sends one, as a count otherwise.
						onSummaryOutput: ({ tokens, limit }) => {
							const now = Date.now();
							if (now - summaryReportedAt < SUMMARY_PROGRESS_INTERVAL_MS) return;
							summaryReportedAt = now;
							const compactionMeta = {
								beforeTokens: footerTokensBefore,
								...(fullContextTargetTokens !== undefined ? { targetTokens: fullContextTargetTokens } : {}),
								...(activeSummaryRoute ? { route: activeSummaryRoute } : {}),
							};
							emitCompactionActivity(
								"running",
								`summarizing ${formatCount(footerTokensBefore)} tokens of history`,
								"summarize",
								{
									current: tokens,
									...(limit !== undefined ? { total: limit } : {}),
									unit: "tokens",
									compaction: compactionMeta,
								},
							);
						},
					})) ?? null
				);
			});
		} catch (error) {
			decision.stage({ stage: "llm_summary", outcome: "failed", reason: "error" });
			const windowFailure = compactionFailureOf(error, summarySignal?.aborted === true).cause === "window";
			if (windowFailure) {
				if (!force || trigger === "overflow") {
					shared.autoCompactFailures = AUTO_COMPACT_FAILURE_LIMIT;
					shared.autoCompactWindowPaused = true;
				}
				const fitted = tryEvictionFallback();
				if (fitted || !requiredFit) {
					compaction.compactionNotice = `[PanCode] compaction summary skipped: history exceeds compaction model context window; ${fitted ? "compacted" : "continuing"} without a summary.`;
					deps.emitNotice(compaction.compactionNotice, "info", CONTEXT_STATUS_NOTICE_KEY);
					settleWithoutSummary(
						`summary exceeded compaction model window; ${fitted ? "compacted by eviction only" : "continuing without a summary"}`,
					);
					return fitted || preSummaryStageActed;
				}
			}
			if (!summaryLifecycleStarted) startSummaryLifecycle();
			emitCompactionActivity("failed", compactionFailureMessage(error));
			if (windowFailure) throw error;
			summarySignal?.throwIfAborted();
			// A cold compaction slot is the residency guard's answer, not a broken summarizer.
			if (!isColdRouteFailure(error)) countAutomaticFailure();
			if (requiredFit && tryEvictionFallback()) {
				const reason = (error instanceof Error ? error.message : String(error)).replace(/[.\s]+$/u, "");
				deps.emitNotice(
					`[PanCode] overflow summary failed (${reason}); the request was fitted by evicting older observations instead, without a summary.`,
					"info",
					CONTEXT_STATUS_NOTICE_KEY,
				);
				settleWithoutSummary("summary failed; request fitted by eviction only");
				return true;
			}
			throw error;
		}
		if (result?.noGain) decision.stage({ stage: "llm_summary", outcome: "none", reason: "no_gain" });
		else if (!result || result.summary.length === 0)
			decision.stage({
				stage: "llm_summary",
				outcome: "none",
				reason: EMPTY_SUMMARY[result?.emptyReason ?? "nothing-to-summarize"][0],
			});
		else {
			const recordId = result.checkpointId ?? summaryRecordId;
			decision.stage({
				stage: "llm_summary",
				outcome: "committed",
				reason: "summarized",
				...(recordId !== undefined ? { recordId } : {}),
			});
		}
		if (ownershipChanged()) throw new Error("Context ownership changed during compaction.");
		// The summarizer checks the signal before it saves, so a summary in hand is already on disk. A stop arriving now
		// would report `cancelled` over a changed context and leave the runtime replaying the old history (J2-F04).
		if (result === null || result.summary.length === 0) summarySignal?.throwIfAborted();
		if (result?.providerFallbackReason)
			deps.emitNotice(
				`Native compaction used PanCode's portable path: ${result.providerFallbackReason}.`,
				"info",
				HOST_STATUS_NOTICE_KEY,
			);
		if (result?.noGain) {
			shared.lastCompactionNoGain = true;
			// Remembered even when eviction acted in this pass: the summary request
			// is what repeats, and eviction already changed what it would read.
			if (automaticSummary && result.summaryDigest !== undefined) shared.noGainSummaryDigest = result.summaryDigest;
			// A span below the summary room was skipped before any call, so nothing was paid or discarded (bt-47 cf1j-d).
			if (result.emptyReason === undefined) {
				deps.emitNotice(
					"compaction would not reduce context; checkpoint discarded (usage recorded)",
					"info",
					CONTEXT_STATUS_NOTICE_KEY,
				);
				// A paid call that changed nothing is a failure toward the pause.
				countAutomaticFailure();
			}
			settleWithoutSummary(
				result.emptyReason === undefined
					? "summary would not reduce context (usage recorded)"
					: "history outside the kept turns is smaller than a summary; no call made",
			);
			if (result.emptyReason !== undefined) skipUnpaidNoChangeRecord();
			rememberEmptyAutomaticAttempt();
			return false;
		}
		if (!result || result.summary.length === 0) {
			if (summaryLifecycleStarted) {
				emitCompactionActivity("completed", "nothing to compact");
				settleWithoutSummary(null);
			} else {
				settleWithoutSummary(EMPTY_SUMMARY[result?.emptyReason ?? "nothing-to-summarize"][1]);
				skipUnpaidNoChangeRecord();
				rememberEmptyAutomaticAttempt();
			}
			return false;
		}
		if (!summaryLifecycleStarted) startSummaryLifecycle();
		emitCompactionActivity("running", "saving checkpoint and rebuilding context", "state");
		return publishCommittedSummaryCheckpoint({
			shared,
			compaction,
			contextFold,
			emitCompactionActivity,
			agentRuntime,
			result,
			reportedId: result.checkpointId ?? summaryRecordId,
			preCompactSnapshot,
			snapshotMetadata,
			footerTokensBefore,
			compactionThreshold,
			pendingUserText,
			trigger,
			originSession,
			originNavigation,
			handoff,
			requiredFit,
			rearmBand,
			decision,
		});
	};
	return summarizeHistory;
}
