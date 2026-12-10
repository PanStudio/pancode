// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Compaction orchestration.
 *
 * Given a list of session entries, finds the cut point, summarizes the
 * history portion via the supplied model, and returns the trimmed entry
 * list plus summary metadata. Callers persist the summary via
 * `session.appendEntry({ kind: "compactionSummary", ... })`.
 *
 * The stream call goes through `src/engine/ai.ts` to honor the engine
 * boundary; this module does not import pi-ai directly.
 */
import type { ThinkingLevel } from "../../../core/defaults.js";
import { sha256Hex } from "../../../core/hash.js";
import { ceilChars } from "../../../core/token-split.js";
import { pancodeDataDir } from "../../../core/xdg.js";
import { outputClampMargin } from "../../../engine/ai.js";
import type { EngineModel } from "../../../engine/types.js";
import { foldWorkingSet, lazyCodeSkeleton, projectWorkingSet, recallableRefs } from "../../context/index.js";
import {
	type CutPointResult,
	calculateContextTokens,
	codeReadSkeletons,
	DEFAULT_KEEP_RECENT_TOKENS,
	DEFAULT_RESERVE_TOKENS,
	estimateAgentContextTokens,
	estimateTokens,
	findCutPoint,
	formatExactFacts,
	getLastAssistantUsage,
	OPERATOR_NOTE_ENTRY,
	type PreservedUserContext,
	type SessionEntry,
	serializeConversation,
	standingOperatorNotes,
	stripEchoedExactFacts,
	summaryBudgetAtThinking,
	summaryOutputBudget,
	summaryOutputForRoom,
	summaryOutputReserve,
	TOOL_RESULT_MAX_CHARS,
} from "../../session/index.js";
import { buildLivePrefixUserText, COMPACTION_SYSTEM_PROMPT } from "../compaction-prompts.js";
import type { MemoryCompactionOffer } from "../contract.js";
import { forgetTextKey, readMemoryTombstones } from "../forget.js";
import { observationTracing, traceObservation } from "../observation-events.js";
import { detectOperatorMemoryIntent, normalizeOperatorStatement } from "../operator-statement.js";
import { selectBoundedPrefixCut } from "./bounded-prefix.js";
import { checkedHistorySummary, tagCompactionFailure } from "./checkpoint-validation.js";
import {
	carriedUserContext,
	conversationMessages,
	extractFileOps,
	extractOperatorNotes,
	findLatestCompactionIndex,
	formatOperatorNotes,
	hasConversation,
	OPERATOR_NOTE_MAX_COUNT,
	operatorMessageText,
	preservedOperatorTurnId,
	priorCompactionContextEntries,
} from "./ledger-extract.js";
import { compactNatively } from "./native.js";
import { createFoldOffers } from "./offers.js";
import { checkpointSkillContext } from "./skill-context.js";
import { summarizePortable } from "./summaries.js";
import {
	addCompactionUsage,
	buildUserMessage,
	LivePrefixPreSendRefusalError,
	runSummaryStream,
	SummaryStallError,
} from "./summary-stream.js";
import type { CompactEmptyReason, CompactInput, CompactResult, FoldScope, LivePrefixSummary } from "./types.js";

/** Skeletons of the over-cap code reads in `entries`, parsed by context's tree-sitter, loaded only when a read qualifies. */
const codeReadSkeletonsOf = (entries: ReadonlyArray<SessionEntry>, sourceEntries: ReadonlyArray<SessionEntry>) =>
	codeReadSkeletons(entries, TOOL_RESULT_MAX_CHARS, lazyCodeSkeleton, sourceEntries);

/** The least room a checkpoint is asked to fit, so a large kept suffix never squeezes the summary to nothing. */
const CHECKPOINT_ROOM_FLOOR = 1024;

/**
 * Run the compaction pipeline: find the cut, serialize the history portion,
 * ask the model for a summary, and return the result. The caller decides
 * what to do with `summary` and `firstKeptTurnId`; typically they persist a
 * `compactionSummary` entry via `session.appendEntry` and swap the live
 * message list for `entries.slice(firstKeptEntryIndex)`.
 */
export async function compact(input: CompactInput): Promise<CompactResult> {
	if (!input.telemetry) return compactWithCalls(input);
	const callIds = new Set<string>();
	const telemetry = input.telemetry;
	const result = await compactWithCalls({
		...input,
		telemetry: {
			...telemetry,
			onSettled: (facts) => {
				callIds.add(facts.callId);
				telemetry.onSettled?.(facts);
			},
		},
	});
	return { ...result, callIds: [...callIds] };
}

async function compactWithCalls(input: CompactInput): Promise<CompactResult> {
	const fold: FoldScope = {
		nativeUsage: undefined,
		fallbackReason: input.providerFallbackReason,
		memoryOffer: null,
		commitMemoryOffer: undefined,
		declineMemoryOffer: undefined,
		usage: undefined,
	};
	const providerCompaction = input.providerCompaction;
	if (providerCompaction && input.providerCheckpointSource && input.entries.some((entry) => entry.kind === "message")) {
		const native = await compactNatively(input, providerCompaction, input.providerCheckpointSource, fold);
		if (native) return native;
	}
	// Native checkpoints never replace evidence. A portable route summarizes the original ledger lazily (#423).
	const latestCompaction = [...input.entries].reverse().find((entry) => entry.kind === "compactionSummary");
	if (latestCompaction?.providerCheckpoint) {
		const { providerCompaction: _native, ...portable } = input;
		const original = input.entries.filter((entry) => entry.kind !== "compactionSummary" || !entry.providerCheckpoint);
		const result = await compact({ ...portable, entries: original });
		return {
			...result,
			providerFallbackReason: fold.fallbackReason ?? "native-checkpoint-needs-portable-route",
			firstKeptEntryIndex:
				result.firstKeptTurnId === null
					? input.entries.length
					: input.entries.findIndex((entry) => entry.turnId === result.firstKeptTurnId),
			...(fold.nativeUsage ? { usage: addCompactionUsage(result.usage, fold.nativeUsage) } : {}),
		};
	}
	if (fold.fallbackReason !== undefined) {
		const { providerCompaction: _native, providerFallbackReason: _reason, ...portable } = input;
		const result = await compact(portable);
		return {
			...result,
			providerFallbackReason: fold.fallbackReason,
			...(fold.nativeUsage ? { usage: addCompactionUsage(result.usage, fold.nativeUsage) } : {}),
		};
	}
	const reserveTokens = input.reserveTokens ?? DEFAULT_RESERVE_TOKENS;
	const keepRecentTokens = input.keepRecentTokens ?? DEFAULT_KEEP_RECENT_TOKENS;
	// Apply the same ledger decisions as live replay before pricing or
	// serializing any slice, including the prior checkpoint's retained suffix.
	// Projection preserves positions and turn IDs; cuts still address the raw
	// input, which remains untouched and available for exact recall.
	const workingSet = foldWorkingSet(input.entries);
	const entries = projectWorkingSet(input.entries, workingSet);
	// Iterative compaction: when a prior `compactionSummary` exists, the
	// summary is canonical history. Restrict the cut search and the new-history
	// slice to entries strictly after that boundary; the canonical summary and
	// its retained suffix are recovered below and prepended explicitly rather
	// than rediscovering already-compacted raw history. Mirrors pi-coding-agent's
	// `boundaryStart = prevCompactionIndex + 1` and `usageStart = prevCompactionIndex`
	// in compaction.ts:619-628.
	const prevCompactionIndex = findLatestCompactionIndex(entries);
	const boundaryStart = prevCompactionIndex + 1;
	const priorCheckpoint = entries[prevCompactionIndex];
	const { skillContext, protectedStart } = checkpointSkillContext(entries, input.entries, input.skillContextState);
	const usageStart = prevCompactionIndex >= 0 ? prevCompactionIndex : 0;
	const usageEntries = entries.slice(usageStart);
	const lastUsage = getLastAssistantUsage(usageEntries);
	const tokensBefore = calculateContextTokens(usageEntries, lastUsage, input.continuityNote);
	const rawCut = findCutPoint(entries, keepRecentTokens, { startIndex: boundaryStart });
	const initialCut =
		protectedStart !== null && rawCut.firstKeptEntryIndex > protectedStart
			? { firstKeptEntryIndex: protectedStart, turnStartIndex: -1, isSplitTurn: false }
			: rawCut;
	const previousContextEntries = priorCompactionContextEntries(entries, prevCompactionIndex);
	const rawPriorSuffix = priorCompactionContextEntries(input.entries, prevCompactionIndex).slice(1);
	let slices = buildCutSlices({
		input,
		entries,
		cut: initialCut,
		prevCompactionIndex,
		boundaryStart,
		priorCheckpoint,
		previousContextEntries,
		allowPriorSuffix: true,
	});

	const emptyResult = (emptyReason: CompactEmptyReason): CompactResult => ({
		summary: "",
		firstKeptEntryIndex: slices.cut.firstKeptEntryIndex,
		firstKeptTurnId: slices.firstKept?.turnId ?? null,
		tokensBefore,
		messagesSummarized: 0,
		conversationMessagesSummarized: 0,
		isSplitTurn: slices.cut.isSplitTurn,
		emptyReason,
	});
	if (slices.pre.length === 0 && slices.turnPrefix.length === 0 && !slices.summarizePriorSuffix) {
		return emptyResult(slices.cut === rawCut ? "protected-recent" : "protected-skill");
	}
	if (input.automatic === true && input.requireFit !== true) {
		const preservedTurnId = preservedOperatorTurnId(input, entries);
		const span = (slices.summarizePriorSuffix ? slices.priorSuffix : [...slices.pre, ...slices.turnPrefix]).filter(
			(entry) => entry.turnId !== preservedTurnId,
		);
		if (!hasConversation(span)) return emptyResult("nothing-to-summarize");
		// A capped summary on a small window keeps to the room its cap leaves, so a span above that still gains (bt-18).
		const room = summaryOutputBudget(
			input.model,
			reserveTokens,
			input.summaryOutputCap,
			input.summaryThinkingLevel,
		).summaryRoom;
		if (span.reduce((tokens, entry) => tokens + estimateTokens(entry), 0) < room)
			return { ...emptyResult("below-summary-room"), noGain: true };
	}

	// Notes pinned with "remember ... for this session" stand for the whole session, wherever their entry sits;
	// one the operator undid, unpinned, or forgot leaves the block even when an earlier checkpoint carried it.
	const pinned = standingOperatorNotes(input.entries);
	const unpinned = new Set(
		input.entries.flatMap((entry) => {
			if (entry.kind !== "custom" || entry.customType !== OPERATOR_NOTE_ENTRY) return [];
			const data = entry.data as { id?: unknown; text?: unknown } | undefined;
			if (typeof data?.text !== "string") return [];
			if (pinned.some((note) => note.id === data.id)) return [];
			const normalized = normalizeOperatorStatement(data.text);
			return normalized.length > 0 ? [normalized] : [];
		}),
	);
	const systemPrompt = input.systemPrompt ?? COMPACTION_SYSTEM_PROMPT;
	if (!Number.isFinite(reserveTokens) || reserveTokens <= 0) {
		throw new Error("compaction requires a positive finite reserve token budget");
	}
	const capped = input.summaryOutputCap !== undefined;
	let presentation = buildCutPresentation({
		input,
		entries,
		workingSet,
		prevCompactionIndex,
		boundaryStart,
		reserveTokens,
		pinned,
		unpinned,
		slices,
	});
	// The previous context (the prior checkpoint and the suffix it kept live) shares the slice's tool-result cap and is
	// priced with it: at the fixed floor a read the model last saw whole reached the next summary as its head and tail
	// alone (CTX-6). Message clipping stays on the slice.
	// A code read that would be clipped goes in as its signatures instead (CTX-17); one that fits stays whole.
	const skeletons = await codeReadSkeletonsOf(
		[...previousContextEntries, ...slices.pre, ...slices.turnPrefix],
		input.entries,
	);
	let { represent, offersFailed } = createFoldOffers(
		{
			input,
			entries,
			systemPrompt,
			skeletons,
			maxTokens: presentation.maxTokens,
			summaryRoom: presentation.summaryRoom,
			historyRoom: presentation.historyRoom,
			prefixRoom: presentation.prefixRoom,
			activeRequest: slices.activeRequest,
			firstKept: slices.firstKept,
		},
		fold,
	);
	let historyText =
		slices.pre.length > 0 || slices.summarizePriorSuffix
			? represent(
					slices.summarizePriorSuffix ? slices.priorSuffix : slices.pre,
					slices.summarizePriorSuffix ? rawPriorSuffix : slices.rawPre,
					slices.summarizePriorSuffix ? previousContextEntries.slice(0, 1) : previousContextEntries,
					false,
				)
			: undefined;
	// The previous context rides only one request. When the history summary carries it, a split-turn summary that
	// carried it too wrote the prior checkpoint twice, so each checkpoint grew by a copy of the last (bt-18).
	let prefixText =
		slices.turnPrefix.length > 0
			? represent(slices.turnPrefix, slices.rawTurnPrefix, historyText === undefined ? previousContextEntries : [], true)
			: undefined;
	const boundedCut = selectBoundedPrefixCut({
		entries,
		boundaryStart,
		cut: slices.cut,
		summarizePriorSuffix: slices.summarizePriorSuffix,
		previousEntries: previousContextEntries,
		skeletons,
		model: input.model,
		systemPrompt,
		instructions: input.instructions,
		maxTokens: presentation.maxTokens,
		summaryRoom: presentation.summaryRoom,
		summaryOutputCap: input.summaryOutputCap,
		roomTokens:
			presentation.checkpointRoom ??
			(input.retainedTargetTokens !== undefined
				? Math.max(CHECKPOINT_ROOM_FLOOR, Math.floor(input.retainedTargetTokens / 3))
				: undefined),
		historyText,
		prefixText,
	});
	if (boundedCut !== null) {
		offersFailed();
		fold.memoryOffer = null;
		fold.commitMemoryOffer = undefined;
		fold.declineMemoryOffer = undefined;
		slices = buildCutSlices({
			input,
			entries,
			cut: boundedCut,
			prevCompactionIndex,
			boundaryStart,
			priorCheckpoint,
			previousContextEntries,
			allowPriorSuffix: false,
		});
		presentation = buildCutPresentation({
			input,
			entries,
			workingSet,
			prevCompactionIndex,
			boundaryStart,
			reserveTokens,
			pinned,
			unpinned,
			slices,
		});
		({ represent, offersFailed } = createFoldOffers(
			{
				input,
				entries,
				systemPrompt,
				skeletons,
				maxTokens: presentation.maxTokens,
				summaryRoom: presentation.summaryRoom,
				historyRoom: presentation.historyRoom,
				prefixRoom: presentation.prefixRoom,
				activeRequest: slices.activeRequest,
				firstKept: slices.firstKept,
			},
			fold,
		));
		if (boundedCut.isSplitTurn && slices.turnPrefix.length > 0) {
			historyText = undefined;
			prefixText = represent(slices.turnPrefix, slices.rawTurnPrefix, previousContextEntries, true);
		} else {
			historyText = represent(slices.pre, slices.rawPre, previousContextEntries, false);
			prefixText = undefined;
		}
	}
	const { cut, activeRequest, pre, turnPrefix, firstKept, priorSuffix, summarizePriorSuffix } = slices;
	const { trailer, sendBudget, checkpointRoom, maxTokens } = presentation;
	// T4: the live request is chosen only when its cached price is below the portable requests' plain input, and it
	// fits the window with the whole transcript in it.
	const chooseLivePrefix = async (): Promise<
		{ port: LivePrefixSummary; tail: string; budget: ReturnType<typeof sendBudget> } | undefined
	> => {
		if (!input.livePrefix) return undefined;
		const port = await input.livePrefix(input.signal);
		input.signal?.throwIfAborted();
		if (!port || port.model.id !== input.model.id || port.model.provider !== input.model.provider) return undefined;
		// The live request keeps the turn's thinking, so its cap and stated room are sized at that level (CTX-3). Copilot
		// SDK takes no per-send cap and fits on its own reserve below, so its advisory cap stays the model's.
		const budget = sendBudget(port.thinkingLevel, input.model.api !== "copilot-sdk");
		const retainedFrom = retainedOpening(entries, cut.firstKeptEntryIndex);
		const tail = buildLivePrefixUserText({
			...(retainedFrom !== undefined ? { retainedFrom } : {}),
			...(activeRequest !== undefined ? { activeRequest } : {}),
			...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
			...(budget.checkpointRoom !== undefined ? { roomTokens: budget.checkpointRoom } : {}),
		});
		const portable = [historyText, prefixText].reduce(
			(tokens, text) =>
				text === undefined
					? tokens
					: tokens + estimateAgentContextTokens({ systemPrompt, messages: [buildUserMessage(text)] }),
			0,
		);
		const cost = port.inputCost(tail);
		const window = input.model.contextWindow;
		// Pi's clamp counts the input its own way (chars/3.5 past the newest usage), so the fit takes the larger count (A4)
		// and the output the request names is sent. Left to the cap alone, a 64K route passed this check and the wire
		// refused the request.
		const inputTokens =
			capped || outputClampMargin(input.model.api) > 0
				? Math.max(port.inputTokens(tail), port.clampInputTokens(tail))
				: port.inputTokens(tail);
		const fits =
			!(window > 0) || inputTokens + livePrefixOutputRoom(input.model, budget, capped, reserveTokens) <= window;
		if (observationTracing())
			traceObservation("compaction-route", {
				portable,
				livePrefix: Math.round(cost),
				fits,
				chosen: fits && cost < portable,
			});
		return fits && cost < portable ? { port, tail, budget } : undefined;
	};
	// The exact requests about to be sent, on the route that would serve them.
	// Credentials and headers stay out; they do not change what is summarized.
	const summaryDigest = sha256Hex(
		JSON.stringify({
			route: {
				provider: input.model.provider,
				api: input.model.api,
				id: input.model.id,
				baseUrl: input.model.baseUrl,
				contextWindow: input.model.contextWindow,
				maxTokens: input.model.maxTokens,
			},
			systemPrompt,
			maxTokens: maxTokens ?? null,
			historyText: historyText ?? null,
			prefixText: prefixText ?? null,
		}),
	);
	if (input.skipSummaryDigest === summaryDigest) {
		// No checkpoint comes of this fold, so its offers settle nothing.
		offersFailed();
		return { ...emptyResult("repeat-no-gain"), summaryDigest };
	}
	const summaryParts: string[] = [];
	// T4: on the live main route the summary can be asked inside the cached request prefix, as one call that also
	// covers a split turn. It is priced against the portable texts with memory's substitute already in them.
	const live = await chooseLivePrefix().catch((error: unknown) => {
		offersFailed();
		throw error;
	});
	let liveCovered = false;
	if (live) {
		try {
			const liveSummary = await runSummaryStream(
				input,
				"compaction.live",
				live.tail,
				systemPrompt,
				live.budget.maxTokens,
				live.port,
			);
			fold.usage = addCompactionUsage(fold.usage, liveSummary.usage);
			if (liveSummary.text.length === 0)
				throw tagCompactionFailure(new Error("compaction returned an empty history summary"), "checkpoint_format", "empty");
			summaryParts.push(checkedHistorySummary(liveSummary.text));
			liveCovered = true;
		} catch (error) {
			if (input.signal?.aborted) offersFailed();
			input.signal?.throwIfAborted();
			// A stalled live call means the route is wedged: the portable request goes to the same route and would only
			// spend a second stall window before failing the same way (f-r-summary-stall).
			// A strict host-summary delta (Copilot SDK) permits portable fallback ONLY on an explicit clean pre-send refusal;
			// missing RPC, -32602, tool use, output-bound abort, iterator throw, or any post-admission error fails closed.
			if (
				error instanceof SummaryStallError ||
				(live.port.strictHostDelta === true && !(error instanceof LivePrefixPreSendRefusalError))
			) {
				offersFailed();
				throw error;
			}
			// The failed call reported its own usage; the portable requests below still produce the checkpoint.
			if (observationTracing())
				traceObservation("compaction-live-prefix-fallback", {
					error: error instanceof Error ? error.message : String(error),
				});
		}
	}
	if (liveCovered) {
		fold.declineMemoryOffer?.("live-prefix-cheaper");
		fold.memoryOffer = null;
	} else fold.commitMemoryOffer?.();
	await summarizePortable({
		input,
		fold,
		offersFailed,
		systemPrompt,
		maxTokens,
		liveCovered,
		historyText,
		prefixText,
		summaryParts,
	});

	if (fold.memoryOffer !== null && !(fold.memoryOffer as MemoryCompactionOffer).isCurrent()) {
		offersFailed();
		throw new Error("memory offer became stale during compaction");
	}

	// A generated split summary is not a reliable copy of the active request.
	// Keep it in the canonical checkpoint so live replay and resume agree.
	// A checkpoint's verbatim request belongs to its original turn. Once a new
	// user turn exists, replay must not present the old request as still active.
	let userContext: PreservedUserContext | undefined = input.pendingOperatorTurn
		? undefined
		: carriedUserContext(entries, priorCheckpoint);
	// Manual compaction has no live active-turn hint after a turn settles.
	// Preserve the latest operator request if the split removes it as well.
	let activeUserIndex = -1;
	for (let index = entries.length - 1; !input.pendingOperatorTurn && index >= 0; index--) {
		const entry = entries[index];
		if (entry?.kind !== "message" || entry.role !== "user") continue;
		if ((entry.payload as { synthetic?: unknown } | null)?.synthetic === true) continue;
		if (input.preserveUserTurnId === undefined || entry.turnId === input.preserveUserTurnId) {
			activeUserIndex = index;
			break;
		}
	}
	const activeUser =
		activeUserIndex >= 0 && activeUserIndex < cut.firstKeptEntryIndex ? entries[activeUserIndex] : undefined;
	if (activeUser?.kind === "message" && activeUser.payload && typeof activeUser.payload === "object") {
		const payload = activeUser.payload;
		// Composed text can contain transient reminders. Reassert only the
		// operator's canonical words when present, without normalizing them.
		const operatorText = "operatorText" in payload ? payload.operatorText : undefined;
		const text =
			typeof operatorText === "string" && operatorText.trim().length > 0
				? operatorText
				: "text" in payload && typeof payload.text === "string"
					? payload.text
					: null;
		if (text !== null) userContext = { turnId: activeUser.turnId, text };
	}

	const summary = `${stripEchoedExactFacts(
		summaryParts
			.join("\n\n---\n\n")
			// The model sees the prior blocks inside <previous-context> and may echo them;
			// the harness-built copies below are the one authoritative copy.
			// Only a block is stripped: an opening tag alone on its own line, through
			// its closing tag or, if the echo was cut off, the end. An inline mention
			// of the tag stays as summary text.
			.replace(
				/\n*^[^\S\n]*<operator-notes\b[^>\n]*>[^\S\n]*(?:\n[\s\S]*?<\/operator-notes\s*>|(?:\n[\s\S]*)?(?![\s\S]))\n*/gimu,
				"\n\n",
			),
	).trim()}${trailer}`.trim();
	// The send that wrote the checkpoint names its own cap and room.
	const written = liveCovered && live ? live.budget : { maxTokens, checkpointRoom };

	return {
		summary,
		firstKeptEntryIndex: cut.firstKeptEntryIndex,
		firstKeptTurnId: firstKept?.turnId ?? null,
		tokensBefore,
		messagesSummarized: pre.length + turnPrefix.length + (summarizePriorSuffix ? priorSuffix.length : 0),
		conversationMessagesSummarized:
			conversationMessages(pre) +
			conversationMessages(turnPrefix) +
			(summarizePriorSuffix ? conversationMessages(priorSuffix) : 0),
		isSplitTurn: cut.isSplitTurn,
		summaryDigest,
		...(written.maxTokens !== undefined ? { summaryMaxTokens: written.maxTokens } : {}),
		...(written.checkpointRoom !== undefined ? { summaryRoomTokens: written.checkpointRoom } : {}),
		...(fold.memoryOffer !== null ? { memoryReceipt: (fold.memoryOffer as MemoryCompactionOffer).receipt } : {}),
		...(fold.usage !== undefined ? { usage: fold.usage } : {}),
		...(skillContext !== undefined ? { skillContext } : {}),
		...(userContext !== undefined ? { userContext } : {}),
	};
}

/** Slice ranges, file operations, and retained boundary derived from a chosen cut point. */
function buildCutSlices({
	input,
	entries,
	cut,
	prevCompactionIndex,
	boundaryStart,
	priorCheckpoint,
	previousContextEntries,
	allowPriorSuffix,
}: {
	input: CompactInput;
	entries: ReadonlyArray<SessionEntry>;
	cut: CutPointResult;
	prevCompactionIndex: number;
	boundaryStart: number;
	priorCheckpoint: SessionEntry | undefined;
	previousContextEntries: ReadonlyArray<SessionEntry>;
	allowPriorSuffix: boolean;
}) {
	const historyEnd = cut.isSplitTurn ? cut.turnStartIndex : cut.firstKeptEntryIndex;
	const splitTurnStart = cut.isSplitTurn ? entries[cut.turnStartIndex] : undefined;
	const activeRequest = splitTurnStart === undefined ? undefined : (operatorMessageText(splitTurnStart) ?? undefined);
	const preRange = [boundaryStart, Math.max(boundaryStart, historyEnd)] as const;
	const prefixRange = [Math.max(boundaryStart, cut.turnStartIndex), cut.firstKeptEntryIndex] as const;
	// A slice of bookkeeping alone counts as empty, so no call is paid for it.
	const pre = hasConversation(entries.slice(...preRange)) ? entries.slice(...preRange) : [];
	const turnPrefix =
		cut.isSplitTurn && hasConversation(entries.slice(...prefixRange)) ? entries.slice(...prefixRange) : [];
	// The projection keeps every ledger position, so the same ranges over
	// `input.entries` are the raw slices memory prepared its observations from.
	const rawPre = pre.length > 0 ? input.entries.slice(...preRange) : [];
	const rawTurnPrefix = turnPrefix.length > 0 ? input.entries.slice(...prefixRange) : [];
	const compactedEntries = [
		...priorCompactionContextEntries(input.entries, prevCompactionIndex),
		...input.entries.slice(boundaryStart, cut.firstKeptEntryIndex),
	];
	const fileOps = extractFileOps(compactedEntries);
	const firstKept = input.entries[cut.firstKeptEntryIndex] ?? null;
	// The newest complete exchange can begin immediately after the checkpoint.
	// Its earlier retained suffix is still live context, even though it sits
	// before boundaryStart in the append-only ledger. Summarize that suffix
	// with the canonical prior summary instead of declaring nothing to compact.
	// Never use this path to cross a protected cut or to re-summarize a bare
	// checkpoint with no retained work. An automatic pass rewrites only a suffix
	// at least twice the checkpoint, so one small exchange is not worth a paid
	// call; a pass the pending request needs to fit rewrites any retained work,
	// because the alternative is refusing that request.
	const priorSuffix = previousContextEntries.slice(1);
	const summarizePriorSuffix =
		allowPriorSuffix &&
		pre.length === 0 &&
		turnPrefix.length === 0 &&
		firstKept !== null &&
		cut.firstKeptEntryIndex >= boundaryStart &&
		hasConversation(priorSuffix) &&
		(input.requireFit === true ||
			priorSuffix.reduce((tokens, entry) => tokens + estimateTokens(entry), 0) >=
				2 * (priorCheckpoint?.kind === "compactionSummary" ? estimateTokens(priorCheckpoint) : 0));
	return {
		cut,
		activeRequest,
		pre,
		turnPrefix,
		rawPre,
		rawTurnPrefix,
		compactedEntries,
		fileOps,
		firstKept,
		priorSuffix,
		summarizePriorSuffix,
	};
}

/** Operator notes, exact-facts trailer, and per-send output budgets derived from a chosen cut. */
function buildCutPresentation({
	input,
	entries,
	workingSet,
	prevCompactionIndex,
	boundaryStart,
	reserveTokens,
	pinned,
	unpinned,
	slices,
}: {
	input: CompactInput;
	entries: ReadonlyArray<SessionEntry>;
	workingSet: ReturnType<typeof foldWorkingSet>;
	prevCompactionIndex: number;
	boundaryStart: number;
	reserveTokens: number;
	pinned: ReturnType<typeof standingOperatorNotes>;
	unpinned: ReadonlySet<string>;
	slices: ReturnType<typeof buildCutSlices>;
}) {
	// The instructions also ride verbatim as an operator note, so they survive
	// a summarizer that ignores them and carry into later checkpoints (DF-7).
	const compactInstructions = input.instructions?.trim();
	const tombstones = readMemoryTombstones(pancodeDataDir());
	const operatorNotes = [
		...extractOperatorNotes(
			[
				...priorCompactionContextEntries(entries, prevCompactionIndex),
				...entries.slice(boundaryStart, slices.cut.firstKeptEntryIndex),
			],
			compactInstructions ? `/compact: ${compactInstructions}` : undefined,
			// "Remember that X" is kept as typed, so an undone pin or forgotten durable statement drops the sentence too.
		).filter((note) => {
			const normalized = normalizeOperatorStatement(note);
			if ([...unpinned].some((text) => normalized.includes(text))) return false;
			if (tombstones.size > 0) {
				if (tombstones.has(forgetTextKey(note))) return false;
				const intent = detectOperatorMemoryIntent(note);
				if (intent?.action === "remember" && tombstones.has(forgetTextKey(intent.text))) return false;
			}
			return true;
		}),
		...pinned.map((note) => note.text.trim()),
	]
		.filter((note, index, all) => all.indexOf(note) === index)
		.slice(-OPERATOR_NOTE_MAX_COUNT);
	// PanCode's own blocks follow the model's text; they are built before the calls so the checkpoint's room counts them.
	const hidden = recallableRefs(input.entries, workingSet, { keptFrom: slices.cut.firstKeptEntryIndex });
	const trailer = `${formatOperatorNotes(operatorNotes)}${formatExactFacts(slices.fileOps, slices.compactedEntries, input.cwd, hidden)}`;
	// A cumulative checkpoint told nothing of its room outgrew a small window's history space a little more each cycle,
	// while the retained suffix could shrink no further than the newest tool batch, so each cut landed closer to the
	// trigger (bt-18). The request names what the target leaves once the kept suffix and PanCode's blocks are counted.
	// A capped summary on a small window always names its budget, the tighter of that and its own room (item 8).
	const capped = input.summaryOutputCap !== undefined;
	const retainedRoom = (() => {
		if (input.retainedTargetTokens === undefined) return undefined;
		const kept = entries
			.slice(slices.cut.firstKeptEntryIndex)
			.reduce((tokens, entry) => tokens + estimateTokens(entry), 0);
		return Math.max(
			CHECKPOINT_ROOM_FLOOR,
			Math.floor(input.retainedTargetTokens / 3),
			input.retainedTargetTokens - kept - ceilChars(trailer.length),
		);
	})();
	// A fixed cap let reasoning consume it and the summary was never saved (pi upstream #9512); summaryOutputBudget
	// sizes it per route. Under a cap, or on the live prefix, each send is sized at the thinking level it runs at: such
	// a summary with thinking off keeps no reasoning room, whatever the model could do (CTX-3). An uncapped portable
	// one keys on the model.
	const sendBudget = (thinking: ThinkingLevel | undefined, livePrefix = false) => {
		const outputBudget = livePrefix
			? summaryBudgetAtThinking(input.model, reserveTokens, thinking, input.summaryOutputCap)
			: summaryOutputBudget(input.model, reserveTokens, input.summaryOutputCap, thinking);
		const { summaryRoom } = outputBudget;
		const checkpointRoom =
			retainedRoom !== undefined && retainedRoom < summaryRoom ? retainedRoom : capped ? summaryRoom : undefined;
		// The stated budget is the request's too: the output cap leaves it past the send's reasoning share.
		const maxTokens =
			capped && checkpointRoom !== undefined && outputBudget.maxTokens !== undefined
				? Math.min(outputBudget.maxTokens, summaryOutputForRoom(input.model, checkpointRoom, thinking))
				: outputBudget.maxTokens;
		return { summaryRoom, checkpointRoom, maxTokens };
	};
	const { summaryRoom, checkpointRoom, maxTokens } = sendBudget(input.summaryThinkingLevel);
	// A split turn's summary is the smaller part of the checkpoint, so it gets a third of the room.
	const historyRoom =
		checkpointRoom === undefined || slices.turnPrefix.length === 0 ? checkpointRoom : Math.ceil((checkpointRoom * 2) / 3);
	const prefixRoom =
		checkpointRoom === undefined || (slices.pre.length === 0 && !slices.summarizePriorSuffix)
			? checkpointRoom
			: checkpointRoom - (historyRoom ?? 0);
	return { trailer, sendBudget, summaryRoom, checkpointRoom, maxTokens, historyRoom, prefixRoom };
}

/**
 * The window room a live-prefix summary (T4) keeps past the input it rides: the output it names, and the margin Pi's clamp
 * keeps past the input on every route but copilot-sdk, at any window size. Uncapped copilot-sdk takes no per-send cap,
 * so its room is the trigger's reserve rather than model.maxTokens, which lets 100K windows qualify.
 */
function livePrefixOutputRoom(
	model: EngineModel,
	budget: { maxTokens: number | undefined; summaryRoom: number },
	capped: boolean,
	reserveTokens: number,
): number {
	const output =
		!capped && model.api === "copilot-sdk"
			? summaryOutputReserve(model, { summaryOnChatRoute: true, reserveTokens })
			: (budget.maxTokens ?? budget.summaryRoom);
	return output + outputClampMargin(model.api);
}

/**
 * The window room a live-prefix summary (T4) needs past the context, read before a fold plans its cut: the send at the
 * turn's thinking with no checkpoint room stated, the clamp's margin and the bare compaction request. The fold's own
 * check, on the exact request, still decides whether it rides the prefix.
 */
export function livePrefixSummaryRoom(
	model: EngineModel,
	thinking: ThinkingLevel | undefined,
	summaryOutputCap: number | undefined,
): number {
	const budget = summaryBudgetAtThinking(model, DEFAULT_RESERVE_TOKENS, thinking, summaryOutputCap);
	const request = estimateAgentContextTokens({ messages: [buildUserMessage(buildLivePrefixUserText({}))] });
	return livePrefixOutputRoom(model, budget, summaryOutputCap !== undefined, DEFAULT_RESERVE_TOKENS) + request;
}

/** How the first retained message opens, as the live transcript shows it, so the summarizer can find the cut. */
function retainedOpening(entries: ReadonlyArray<SessionEntry>, firstKeptIndex: number): string | undefined {
	for (const entry of entries.slice(firstKeptIndex)) {
		const opening = serializeConversation([entry])
			.split(/\n(?=\[[A-Z][A-Za-z ]*\]: )/u)[0]
			?.replace(/\s+/gu, " ")
			.trim();
		if (opening) return opening.length > 240 ? `${opening.slice(0, 240)}…` : opening;
	}
	return undefined;
}
