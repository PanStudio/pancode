// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Bounded-prefix compaction fallback.
 *
 * When a configured compaction model has a smaller context window than the
 * full history span selected by `findCutPoint`, compressing tool results and
 * messages down to their floor can still exceed the compaction model's window.
 * Rather than failing immediately or issuing a multi-round chunk loop, select
 * the longest oldest contiguous prefix that fits in ONE bounded summary call,
 * keeping open tool-call / tool-result batches unsplit and leaving all middle
 * and recent turns intact in the retained suffix.
 */
import {
	type CutPointResult,
	classifyCutPoint,
	type codeReadSkeletons,
	estimateAgentContextTokens,
	findValidCutPoints,
	isTurnStart,
	type SessionEntry,
	TOOL_RESULT_MAX_CHARS,
	widenCutForBookkeeping,
} from "../../session/index.js";
import { buildTurnPrefixUserText, buildUserText } from "../compaction-prompts.js";
import { hasConversation } from "./ledger-extract.js";
import {
	computeSummaryInputBudget,
	MESSAGE_MIN_CHARS,
	serializeSummarySlice,
	summaryHardInputLimit,
} from "./offers.js";
import { buildUserMessage } from "./summary-stream.js";
import type { CompactInput } from "./types.js";

interface BoundedPrefixInput {
	entries: ReadonlyArray<SessionEntry>;
	boundaryStart: number;
	cut: CutPointResult;
	summarizePriorSuffix: boolean;
	previousEntries: ReadonlyArray<SessionEntry>;
	skeletons: Awaited<ReturnType<typeof codeReadSkeletons>>;
	model: Pick<CompactInput["model"], "contextWindow" | "api">;
	systemPrompt: string;
	instructions: string | undefined;
	maxTokens: number | undefined;
	summaryRoom: number;
	summaryOutputCap: number | undefined;
	roomTokens: number | undefined;
	historyText: string | undefined;
	prefixText: string | undefined;
}

/**
 * Return the largest valid cut in `(boundaryStart, cut.firstKeptEntryIndex)`
 * whose maximally compressed summary request fits the compaction model's window,
 * or `null` when the full span already fits or no valid prefix can fit.
 *
 * Prefers clean turn-start boundaries so whole turns are summarized and retained
 * turns remain intact; falls back to mid-turn boundaries inside the first turn
 * only when no turn-start cut fits.
 */
export function selectBoundedPrefixCut({
	entries,
	boundaryStart,
	cut,
	summarizePriorSuffix,
	previousEntries,
	skeletons,
	model,
	systemPrompt,
	instructions,
	maxTokens,
	summaryRoom,
	summaryOutputCap,
	roomTokens,
	historyText,
	prefixText,
}: BoundedPrefixInput): CutPointResult | null {
	if (summarizePriorSuffix) return null;
	const maxCutIndex = cut.firstKeptEntryIndex;
	if (maxCutIndex <= boundaryStart) return null;
	if (!(model.contextWindow > 0)) return null;

	const hardLimit = summaryHardInputLimit(model.contextWindow, maxTokens);
	if (hardLimit <= 0) return null;

	const requestTokens = (userText: string): number =>
		estimateAgentContextTokens({
			systemPrompt,
			messages: [buildUserMessage(userText)],
		});
	const exceedsHardLimit =
		(historyText !== undefined && requestTokens(historyText) > hardLimit) ||
		(prefixText !== undefined && requestTokens(prefixText) > hardLimit);
	if (!exceedsHardLimit) return null;

	const turnCandidates: CutPointResult[] = [];
	const midTurnCandidates: CutPointResult[] = [];
	let prevCandidate = boundaryStart;
	let seenConversation = false;
	let scanFrom = boundaryStart;
	for (const rawIndex of findValidCutPoints(entries, boundaryStart, maxCutIndex)) {
		const cutIndex = widenCutForBookkeeping(entries, rawIndex, boundaryStart);
		if (cutIndex <= prevCandidate || cutIndex >= maxCutIndex) continue;
		if (!seenConversation) {
			seenConversation = hasConversation(entries.slice(scanFrom, cutIndex));
			scanFrom = cutIndex;
			if (!seenConversation) continue;
		}
		prevCandidate = cutIndex;
		if (isTurnStart(entries[rawIndex])) {
			turnCandidates.push({ firstKeptEntryIndex: cutIndex, turnStartIndex: -1, isSplitTurn: false });
		} else if (turnCandidates.length === 0) {
			const classified = classifyCutPoint(entries, cutIndex, boundaryStart);
			if (classified.isSplitTurn && hasConversation(entries.slice(boundaryStart, classified.turnStartIndex))) continue;
			midTurnCandidates.push(classified);
		}
	}
	if (turnCandidates.length === 0 && midTurnCandidates.length === 0) return null;

	const summaryInputBudget = computeSummaryInputBudget(model, maxTokens, summaryRoom, summaryOutputCap);
	const preferredBudget = summaryInputBudget > 0 ? Math.min(summaryInputBudget, hardLimit) : hardLimit;

	const probeTokens = (candidate: CutPointResult): number => {
		const sliceStart = candidate.isSplitTurn ? Math.max(boundaryStart, candidate.turnStartIndex) : boundaryStart;
		const serialized = serializeSummarySlice(
			entries,
			entries.slice(sliceStart, candidate.firstKeptEntryIndex),
			previousEntries,
			skeletons,
			TOOL_RESULT_MAX_CHARS,
			MESSAGE_MIN_CHARS,
		);
		const userText = candidate.isSplitTurn
			? buildTurnPrefixUserText(serialized.text, instructions, serialized.previous, roomTokens)
			: buildUserText(serialized.text, instructions, serialized.previous, undefined, roomTokens);
		return requestTokens(userText);
	};

	const selectFrom = (candidates: ReadonlyArray<CutPointResult>): CutPointResult | null => {
		const firstCandidate = candidates[0];
		if (firstCandidate === undefined) return null;
		const firstTokens = probeTokens(firstCandidate);
		if (firstTokens > hardLimit) return null;
		if (firstTokens > preferredBudget) return firstCandidate;

		let lo = 0;
		let hi = candidates.length - 1;
		while (lo < hi) {
			const mid = Math.ceil((lo + hi) / 2);
			const candidate = candidates[mid];
			if (candidate !== undefined && probeTokens(candidate) <= preferredBudget) lo = mid;
			else hi = mid - 1;
		}
		return candidates[lo] ?? null;
	};

	return selectFrom(turnCandidates) ?? selectFrom(midTurnCandidates);
}
