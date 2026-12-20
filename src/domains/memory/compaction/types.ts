// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { CacheRequestStructure } from "../../../core/cache-telemetry.js";
import type { CallFailureRecord } from "../../../core/call-failure.js";
import type { ThinkingLevel } from "../../../core/defaults.js";
import type { SideCallAuth } from "../../../core/oauth-retry.js";
import type { CallMessageObserver } from "../../../core/telemetry/producer.js";
import type { streamSimple } from "../../../engine/ai.js";
import type { EngineModel, ProviderCheckpointHandle, ProviderCompactionResult } from "../../../engine/types.js";
import type { ContinuityCheckpointPayload } from "../../session/continuity/contract.js";
import type { CompactionSummaryEntry } from "../../session/entries.js";
import type {
	CompactionUsage,
	ContinuityNoteCost,
	PreservedUserContext,
	SessionEntry,
	SkillContextCheckpoint,
	SkillContextState,
} from "../../session/index.js";
import type { AdmissionHold, CallJournalOptions } from "../../telemetry/call-scope.js";
import type { MemoryCompactionOffer, MemoryConsumptionReceipt } from "../contract.js";

/** One invoked summary stream, including failed calls that produce no checkpoint. */
export interface CompactionCallObservation {
	callId?: string;
	attemptId?: string;
	failure?: CallFailureRecord;
	outcome: "success" | "error" | "aborted";
	usage: unknown;
	timestamp: string;
}

export interface CompactInput extends SideCallAuth {
	telemetry?: CallJournalOptions;
	/** Main-route native port, supplied only after runtime, setting and flow admission (#423). */
	providerCompaction?: (
		observe: CompactInput["onCall"],
		callTelemetry?: CallMessageObserver,
	) => Promise<ProviderCompactionResult>;
	providerCheckpointSource?: { sessionId: string; archive: string };
	providerFallbackReason?: string;
	/** The destination must restore original history instead of replaying the existing native handle (#422). */
	providerReplayFallback?: boolean;
	/**
	 * Memory's substitute for one history slice. `slice` holds the raw ledger
	 * entries the slice covers, which is what observation batches were prepared
	 * from and are keyed on; `serializeRefs` renders the entries with those turn
	 * ids from the same positions after the working-set projection (evicted
	 * results as stubs) and under the body caps the ordinary text was serialized
	 * with, so an uncovered unit costs and carries what the ordinary text does.
	 */
	offerMemory?: (
		slice: readonly SessionEntry[],
		ordinary: string,
		serializeRefs: (refs: readonly string[]) => string,
	) => MemoryCompactionOffer | null;
	/**
	 * Admission after exact request-fit, before each provider call. Its time is the call's admission stage; it sets
	 * `hold.waitedOn` when a ceiling held the call (#434).
	 */
	beforeSummaryCall?: ((hold: AdmissionHold, signal?: AbortSignal) => void | Promise<void>) | undefined;
	/**
	 * A split fold's second endpoint slot (MD10), asked once just before its history and split-turn summaries are sent.
	 * A release means the route admits both now: they run concurrently and the release follows the later settle. Null,
	 * or no hook, runs them in sequence, as on a capacity-one route.
	 */
	holdSecondSummarySlot?: () => (() => void) | null;
	/** Price the proposed replay before persisting the operator-visible figures. */
	checkpointTokenFigures?: (entry: Readonly<Omit<CompactionSummaryEntry, "timestamp">>) => {
		tokensBefore: number;
		tokensAfter: number;
		/** Tokens `tokensAfter` sits below the automatic trigger, 0 at or above it; journaled on `compaction.settled`. */
		headroomTokens?: number;
		/** Tokens `tokensAfter` still sits above the automatic trigger. */
		overTriggerTokens?: number;
		/** The output reserve a request of `tokensAfter` input is fitted with. */
		fitReserveTokens?: number;
	};
	checkpointForSummary?:
		| ((summaryRef: string, tokensBefore: number, tokensAfter: number) => ContinuityCheckpointPayload)
		| undefined;
	/** Ordered active-path session entries to compact; returned cut indexes address this same array. */
	entries: ReadonlyArray<SessionEntry>;
	/** Session working directory; the exact-facts block measures the files it names against it. */
	cwd?: string;
	/** Authoritative main-agent selection; omitted when the state is unknown. */
	skillContextState?: SkillContextState | null;
	/**
	 * The main route's live prefix as a summarizer, offered only when the compaction model is the live main model.
	 * Used instead of the portable request when it is the cheaper of the two; null when the prefix is not servable
	 * from cache (T4).
	 */
	livePrefix?: (signal?: AbortSignal) => Promise<LivePrefixSummary | null>;
	/** Pure source-test seam. Production uses the existing summary stream. */
	summarize?: (request: {
		systemPrompt: string;
		userText: string;
		/** Absent when the model reports no output limit and the server decides. */
		maxTokens?: number;
	}) => Promise<{ text: string; usage?: unknown }>;

	/** Resolved orchestrator or compaction-override model. */
	model: EngineModel;
	/**
	 * The thinking level the portable summary request runs at: what its route resolves for a request with thinking off,
	 * so an always-on model still reads as thinking. Under `summaryOutputCap` only a level above off reserves reasoning
	 * room in the summary's output cap (CTX-3); an uncapped summary keys on the model. Absent reads as off.
	 */
	summaryThinkingLevel?: ThinkingLevel;
	/** The reasoning the portable summary request asks for, set when the compaction slot names a level; absent asks none. */
	summaryReasoning?: ThinkingLevel;
	/** API key for the model. Optional because local engines accept a fallback handled upstream. */
	apiKey?: string;
	/** Per-provider headers to pass through with the stream request. */
	headers?: Record<string, string>;
	/** AbortSignal to cancel the summarization mid-stream. */
	signal?: AbortSignal;
	/** Optional user-supplied focus appended to the summarization instructions. */
	instructions?: string;
	/** Override the built-in COMPACTION_SYSTEM_PROMPT for the call. */
	systemPrompt?: string;
	/** Override the built-in reserve-tokens default (DEFAULT_RESERVE_TOKENS). */
	reserveTokens?: number;
	/** Override the built-in keep-recent default (DEFAULT_KEEP_RECENT_TOKENS). */
	keepRecentTokens?: number;
	/** A bound on the summary request's output cap: a chat-route summary on a small window (bt-18). */
	summaryOutputCap?: number;
	/** The silence each summary stream may keep before it is stopped (CLI-P9); absent, a stream waits unbounded. */
	summaryStall?: SummaryStallWindow;
	/**
	 * History the cut aims to leave: the checkpoint plus the retained suffix. The summary request states the room
	 * this leaves the checkpoint when that room is below the summary's own output room.
	 */
	retainedTargetTokens?: number;
	/**
	 * The pending request does not fit without a reduction, so it is refused
	 * unless this pass shrinks the context. A retained suffix smaller than the
	 * checkpoint-rewrite threshold then still justifies the rewrite; the no-gain
	 * check discards one that would not reduce context.
	 */
	requireFit?: boolean;
	/** Carry this user message verbatim if removed; defaults to the latest operator turn for manual compaction. */
	preserveUserTurnId?: string;
	/** A new operator request is pending admission and is not yet in `entries`. */
	pendingOperatorTurn?: boolean;
	/** The turn this compaction's calls are journaled under and charged to; unset leaves the ledger order to decide. */
	chargeTurnId?: string;
	/**
	 * Output the summarizer has streamed so far, estimated from the characters
	 * received, beside the request's output cap when it sends one. Called as
	 * text or reasoning arrives; the test seam `summarize` never calls it.
	 */
	onSummaryOutput?: (written: { tokens: number; limit?: number }) => void;
	/** Accounting observer; called once per invoked stream, including failures. */
	onCall?: (call: CompactionCallObservation) => void;
	/**
	 * The continuity note replay projects, from `continuityProjectionTokens` and
	 * the projection's `noteAnchorTurnId`. The note survives the reduction, so it
	 * is on both sides of the before/after comparison; counting it needs the
	 * session and fork facts the caller has and this module does not, and the
	 * anchor id is what keeps it from being counted twice once a provider usage
	 * anchor already includes it.
	 */
	continuityNote?: ContinuityNoteCost;
	/**
	 * `summaryDigest` of the last automatic attempt whose checkpoint would not
	 * reduce context. A request that hashes to it again is not sent: the same
	 * input cannot produce a different verdict, and each repeat is paid (#422).
	 */
	skipSummaryDigest?: string;
	/**
	 * An automatic threshold pass, neither `/compact` nor overflow recovery. It makes no summary call when the span it
	 * would compress, outside the kept suffix and the preserved user turn, prices below the summary room, since the
	 * summary may take as much as it replaces (bt-47 cf1j-d).
	 */
	automatic?: boolean;
}

/**
 * The live main-route request as a summarizer (T4): the next turn's prefix, still served by the provider cache, with
 * the compaction instruction appended as its one new message. Built by session-control from the engine's request.
 */
export interface LivePrefixSummary {
	/** The route the request goes to; a compaction resolved to any other model cannot use it. */
	model: { id: string; provider: string };
	/** True for strict host-owned deltas (Copilot SDK): portable fallback is permitted only on an explicit clean pre-send refusal. */
	strictHostDelta?: true;
	/** The turn's effective thinking level, which this request keeps; a capped request is sized for it (CTX-3). Absent reads as off. */
	thinkingLevel?: ThinkingLevel;
	/** Base-input-equivalent tokens the request costs before output, with `tail` as the appended message. */
	inputCost(tail: string): number;
	/** Estimated input tokens of the whole request, for the window fit check. */
	inputTokens(tail: string): number;
	/**
	 * The same request's input as the wire's output clamp counts it (Pi: the newest usage plus chars/3.5 past it). A
	 * capped fit takes the larger of the two, the A4 count.
	 */
	clampInputTokens(tail: string): number;
	stream(
		tail: string,
		options: { maxTokens?: number; signal?: AbortSignal; fetch?: typeof globalThis.fetch },
	): ReturnType<typeof streamSimple>;
	/** Optional request-structure digest for live-prefix cache telemetry (#434). */
	requestStructure?(userText: string): CacheRequestStructure;
}

/** Why a pass returned without a summary and without calling the summarizer. */
export type CompactEmptyReason =
	| "protected-recent"
	| "protected-skill"
	| "repeat-no-gain"
	| "nothing-to-summarize"
	| "below-summary-room";

/** Options supplied when committing a deferred background compaction checkpoint at a clean boundary. */
export interface BackgroundCompactionCommitOptions {
	signal?: AbortSignal;
	leafTurnId?: string;
	pendingOperatorTurn?: boolean;
	checkpointTokenFigures?: CompactInput["checkpointTokenFigures"];
	checkpointForSummary?: CompactInput["checkpointForSummary"];
}

/** Deferred commit/discard handle returned on `CompactResult` when `runCompactionFlow` ran in background mode. */
export interface PreparedBackgroundCompaction {
	readonly sessionId: string;
	readonly snapshotEntryCount: number;
	commit(options?: BackgroundCompactionCommitOptions): CompactResult;
	discard(): void;
}

/** Background pre-compaction mode options threaded through `CompactionFlowBudget`. */
export interface BackgroundCompactionBudget {
	/** Immutable active-path prefix snapshot to summarize instead of re-reading live growing entries. */
	snapshotEntries: ReadonlyArray<SessionEntry>;
	/** True while the snapshot's session and branch lineage are still valid. */
	isLineageValid: () => boolean;
	/** Do not mutate `session` when the summary settles; return a `preparedBackground` handle instead. */
	deferCommit: true;
}

export interface CompactResult {
	/** Journal calls belonging to this checkpoint attempt, including retries (#434). */
	callIds?: string[];
	/** Deferred commit/discard handle when `runCompactionFlow` ran in background mode (`deferCommit: true`). */
	preparedBackground?: PreparedBackgroundCompaction;
	providerCheckpoint?: ProviderCheckpointHandle;
	/** Called synchronously by the session owner immediately before its durable ledger append (#423). */
	publishProviderCheckpoint?: () => void;
	providerFallbackReason?: string;
	checkpointParentTurnId?: string;
	/** Turn id of the checkpoint entry the flow confirmed in the ledger; publication keys on it. */
	checkpointId?: string;
	memoryReceipt?: MemoryConsumptionReceipt;
	/** The paid checkpoint was discarded because it would not reduce context. */
	noGain?: boolean;
	/** Digest of the summarizer request(s) this pass sent, or matched against `skipSummaryDigest`. */
	summaryDigest?: string;
	/** Set on an empty result that made no summarizer call. */
	emptyReason?: CompactEmptyReason;
	/** The output cap the summary request was sent with, when one was set. */
	summaryMaxTokens?: number;
	/** The checkpoint room the summary request stated, when it stated one. */
	summaryRoomTokens?: number;
	skillContext?: SkillContextCheckpoint;
	userContext?: PreservedUserContext;
	/** Generated summary text. Empty when there was nothing to summarize. */
	summary: string;
	/**
	 * Provider usage for the summarization call(s), summed. A compaction is a
	 * real model call and is billed like one; absent when the provider reported
	 * no usage at all, so a caller never records a fabricated zero-token call.
	 */
	usage?: CompactionUsage;
	/** Index into `entries` of the first entry that remains post-compaction. */
	firstKeptEntryIndex: number;
	/** Turn id of that first-kept entry, or null when entries is empty. */
	firstKeptTurnId: string | null;
	/** Estimated total context tokens before compaction. */
	tokensBefore: number;
	/** Number of newly compacted entries (excluding a carried-forward prior checkpoint and retained suffix). */
	messagesSummarized: number;
	/** The same span counted in provider messages, the unit a context snapshot's `messageRange` counts. */
	conversationMessagesSummarized: number;
	/** True when the cut split a turn (caller may want to show a banner). */
	isSplitTurn: boolean;
}

/**
 * The silence a summary stream may keep, by the main turn's `chat.retry` rule for the compaction route (CLI-P9):
 * `streamMs` once output has started, `firstTokenMs` before it (null: no limit before the first token). A `streamMs`
 * of 0 never stops a stream.
 */
export interface SummaryStallWindow {
	streamMs: number;
	firstTokenMs: number | null;
}

/** One fold's state shared by compactWithCalls and its native, offer and summary modules. */
export interface FoldScope {
	nativeUsage: CompactionUsage | undefined;
	fallbackReason: string | undefined;
	memoryOffer: MemoryCompactionOffer | null;
	// Recorded only once a portable request carrying the offer is sent, so a
	// request skipped as a repeat or replaced by a cheaper live prefix leaves no
	// offer-used event behind.
	commitMemoryOffer: (() => void) | undefined;
	declineMemoryOffer: ((reason: string) => void) | undefined;
	usage: CompactionUsage | undefined;
}
