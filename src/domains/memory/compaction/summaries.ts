// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { estimateTokens, type SessionEntry } from "../../session/index.js";
import {
	checkedHistorySummary,
	checkpointRetryText,
	compactionFailureOf,
	tagCompactionFailure,
} from "./checkpoint-validation.js";
import { addCompactionUsage, runSummaryStream } from "./summary-stream.js";
import type { CompactInput, FoldScope } from "./types.js";

export interface ChunkFoldSource {
	slice: readonly SessionEntry[];
	previousEntries: readonly SessionEntry[];
	representChunk: (slice: readonly SessionEntry[], previousEntries: readonly SessionEntry[], split: boolean) => string;
	exceedsWindow: (userText: string) => boolean;
	chunkTokenBudget: number;
}

/** The portable summary calls of one fold: the checkpoint retry, and the split fold's concurrent or serial pair. */
export async function summarizePortable({
	input,
	fold,
	offersFailed,
	systemPrompt,
	maxTokens,
	liveCovered,
	historyText,
	prefixText,
	historyChunks,
	prefixChunks,
	summaryParts,
}: {
	input: CompactInput;
	fold: FoldScope;
	offersFailed: () => void;
	systemPrompt: string;
	maxTokens: number | undefined;
	liveCovered: boolean;
	historyText: string | undefined;
	prefixText: string | undefined;
	historyChunks?: ChunkFoldSource;
	prefixChunks?: ChunkFoldSource;
	summaryParts: string[];
}): Promise<void> {
	// A reply the checkpoint validator refuses is asked for once more with the refusal in the request, on every pass
	// (CLI-P5). The retry is an ordinary summary call; a failed call (provider, window, cap, stop) is never retried.
	const checkedSummary = async (
		userText: string,
		history: boolean,
		check: (text: string) => string,
		call: CompactInput = input,
	) => {
		let request = userText;
		for (let attempt = 0; ; attempt++) {
			const reply = await runSummaryStream(
				call,
				history ? "compaction.history" : "compaction.split",
				request,
				systemPrompt,
				maxTokens,
			).catch((error: unknown) => {
				offersFailed();
				throw error;
			});
			fold.usage = addCompactionUsage(fold.usage, reply.usage);
			try {
				return check(reply.text);
			} catch (error) {
				if (attempt > 0 || compactionFailureOf(error, false).cause !== "checkpoint_format") {
					offersFailed();
					throw error;
				}
				if (call.signal?.aborted) {
					// Stopped between a refused reply and its retry: the fold fails here, so its offers hear so (MD10).
					offersFailed();
					call.signal.throwIfAborted();
				}
				request = checkpointRetryText(userText, error, history);
			}
		}
	};
	const checkHistory = (text: string): string => {
		if (text.length === 0)
			throw tagCompactionFailure(new Error("compaction returned an empty history summary"), "checkpoint_format", "empty");
		return checkedHistorySummary(text);
	};
	const checkPrefix = (text: string): string => {
		if (text.length === 0)
			throw tagCompactionFailure(
				new Error("compaction returned an empty split-turn summary"),
				"checkpoint_format",
				"empty",
			);
		return `**Turn Context (split turn):**\n\n${text}`;
	};
	const summarizeMaybeChunked = async (
		userText: string,
		history: boolean,
		check: (text: string) => string,
		source: ChunkFoldSource | undefined,
		call: CompactInput = input,
	): Promise<string> => {
		if (!source?.exceedsWindow(userText)) return checkedSummary(userText, history, check, call);
		// Fold an oversized span in window-sized rolling chunks so a smaller compaction model succeeds instead of
		// failing deterministically at the window fit check (item 235).
		let entriesToFold = source.slice;
		let carryPrevious = source.previousEntries;
		if (carryPrevious.length > 1 && carryPrevious[0]?.kind === "compactionSummary") {
			entriesToFold = [...carryPrevious.slice(1), ...entriesToFold];
			carryPrevious = carryPrevious.slice(0, 1);
		}
		if (entriesToFold.length <= 1) return checkedSummary(userText, history, check, call);
		let cursor = 0;
		let summary = "";
		for (let chunkIndex = 0; cursor < entriesToFold.length; chunkIndex += 1) {
			const prevTokens = carryPrevious.reduce((sum, entry) => sum + estimateTokens(entry), 0);
			const target = Math.max(1024, source.chunkTokenBudget - prevTokens);
			let end = cursor + 1;
			let acc = Math.min(estimateTokens(entriesToFold[cursor] as SessionEntry), 512);
			while (end < entriesToFold.length) {
				const next = Math.min(estimateTokens(entriesToFold[end] as SessionEntry), 512);
				if (acc + next > target) break;
				acc += next;
				end += 1;
			}
			let text = source.representChunk(
				entriesToFold.slice(cursor, end),
				carryPrevious,
				!history && end === entriesToFold.length,
			);
			if (source.exceedsWindow(text) && end > cursor + 1) {
				let lo = cursor + 1;
				let hi = end;
				while (lo + 1 < hi) {
					const mid = Math.floor((lo + hi) / 2);
					const probe = source.representChunk(
						entriesToFold.slice(cursor, mid),
						carryPrevious,
						!history && mid === entriesToFold.length,
					);
					if (source.exceedsWindow(probe)) hi = mid;
					else {
						lo = mid;
						text = probe;
					}
				}
				end = lo;
				text = source.representChunk(
					entriesToFold.slice(cursor, end),
					carryPrevious,
					!history && end === entriesToFold.length,
				);
			}
			const isFinal = end >= entriesToFold.length;
			summary = await checkedSummary(text, history || !isFinal, isFinal ? check : checkHistory, call);
			carryPrevious = [
				{
					kind: "compactionSummary",
					turnId: `chunk-${chunkIndex}`,
					parentTurnId: null,
					timestamp: "",
					summary,
					firstKeptTurnId: "",
					tokensBefore: 0,
				},
			];
			cursor = end;
		}
		return summary;
	};
	// MD10: with a second slot free, a split fold's two portable summaries run together. The requests are the serial
	// ones and the results install history first. A failure cancels the sibling and commits nothing; a sibling that
	// already completed reported its own call, so it is still charged.
	let releaseSecondSlot: (() => void) | null = null;
	if (!liveCovered && historyText !== undefined && prefixText !== undefined) {
		try {
			releaseSecondSlot = input.holdSecondSummarySlot?.() ?? null;
		} catch (error) {
			offersFailed();
			throw error;
		}
	}
	if (releaseSecondSlot !== null && historyText !== undefined && prefixText !== undefined) {
		const sibling = new AbortController();
		const signal = input.signal ? AbortSignal.any([input.signal, sibling.signal]) : sibling.signal;
		// Progress is the two streams' sum, so the operator sees one count rather than two alternating.
		const streamed: Array<{ tokens: number; limit?: number } | undefined> = [undefined, undefined];
		const call = (index: 0 | 1): CompactInput => ({
			...input,
			signal,
			...(input.onSummaryOutput
				? {
						onSummaryOutput: (written: { tokens: number; limit?: number }) => {
							streamed[index] = written;
							const limits = streamed.map((part) => part?.limit ?? maxTokens);
							input.onSummaryOutput?.({
								tokens: (streamed[0]?.tokens ?? 0) + (streamed[1]?.tokens ?? 0),
								...(limits[0] !== undefined && limits[1] !== undefined ? { limit: limits[0] + limits[1] } : {}),
							});
						},
					}
				: {}),
		});
		let firstFailure: { error: unknown } | undefined;
		const cancelSiblingOnFailure = (run: Promise<string>): Promise<string> =>
			run.catch((error: unknown) => {
				firstFailure ??= { error };
				sibling.abort();
				throw error;
			});
		try {
			// Both settle before the slot is released: a cancelled request may still hold the server until it stops.
			const parts = await Promise.allSettled([
				cancelSiblingOnFailure(summarizeMaybeChunked(historyText, true, checkHistory, historyChunks, call(0))),
				cancelSiblingOnFailure(summarizeMaybeChunked(prefixText, false, checkPrefix, prefixChunks, call(1))),
			]);
			if (firstFailure !== undefined) throw firstFailure.error;
			for (const part of parts) if (part.status === "fulfilled") summaryParts.push(part.value);
		} finally {
			releaseSecondSlot();
		}
	} else {
		if (!liveCovered && historyText !== undefined)
			summaryParts.push(await summarizeMaybeChunked(historyText, true, checkHistory, historyChunks));
		if (!liveCovered && prefixText !== undefined)
			summaryParts.push(await summarizeMaybeChunked(prefixText, false, checkPrefix, prefixChunks));
	}
}
