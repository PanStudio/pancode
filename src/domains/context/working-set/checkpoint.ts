// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pressure checkpoints: the rearm band that keeps two consecutive checkpoints
 * from both firing.
 *
 * Live, a checkpoint is every model request. The chat loop runs one before
 * submitting an operator turn (`runAutoCompact` from `submit` in
 * chat-loop.ts) and one between tool batches (`postToolContinuationGuard`,
 * reached from pi's `prepareNextTurnWithContext`).
 *
 * The rearm band is the hysteresis. An event batches the projection down to
 * `target`; every step after it adds a tool result, and a policy whose
 * structural rungs are unconditional would fire again on the very next
 * request to take one more stale read out. Each event cold-starts the prefix
 * cache from the earliest evicted position, so an event per step is the most
 * expensive way to save the fewest tokens. `withinRearmBand` says whether the
 * projection has grown by `rearmFraction` of the window since the last event;
 * until it has, an automatic checkpoint does nothing, the overflow path excepted.
 * Live checkpoints compare the complete request estimate with the recorded
 * request-context `tokensAfter`. Historical events without that basis do not
 * establish a band; their ledger-JSON totals priced different material (#422).
 */

interface RearmBandInput {
	/** Projected working-set tokens now, priced like `tokensAfter` was. */
	projectedTokens: number;
	contextWindow: number;
	/** `context.workingSet.rearmFraction`. */
	rearmFraction: number;
	/** `tokensAfter` of the newest eviction event on the active path, null when none or when a summary followed it. */
	lastEvictionTokensAfter: number | null;
}

/**
 * True while the projection has not yet grown by `rearmFraction` of the window
 * since the last eviction event. A zero fraction disables the band. A summary
 * after the event resets it (the fold reports null), because the summary moved
 * the baseline and the old `tokensAfter` no longer describes the prompt.
 */
export function withinRearmBand(input: RearmBandInput): boolean {
	if (input.lastEvictionTokensAfter === null) return false;
	if (!(input.rearmFraction > 0) || !(input.contextWindow > 0)) return false;
	const grown = input.projectedTokens - input.lastEvictionTokensAfter;
	return grown < input.rearmFraction * input.contextWindow;
}
