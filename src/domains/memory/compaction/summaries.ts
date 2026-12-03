// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import {
	checkedHistorySummary,
	checkpointRetryText,
	compactionFailureOf,
	tagCompactionFailure,
} from "./checkpoint-validation.js";
import { addCompactionUsage, runSummaryStream } from "./summary-stream.js";
import type { CompactInput, FoldScope } from "./types.js";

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
				cancelSiblingOnFailure(checkedSummary(historyText, true, checkHistory, call(0))),
				cancelSiblingOnFailure(checkedSummary(prefixText, false, checkPrefix, call(1))),
			]);
			if (firstFailure !== undefined) throw firstFailure.error;
			for (const part of parts) if (part.status === "fulfilled") summaryParts.push(part.value);
		} finally {
			releaseSecondSlot();
		}
	} else {
		if (!liveCovered && historyText !== undefined)
			summaryParts.push(await checkedSummary(historyText, true, checkHistory));
		if (!liveCovered && prefixText !== undefined) summaryParts.push(await checkedSummary(prefixText, false, checkPrefix));
	}
}
