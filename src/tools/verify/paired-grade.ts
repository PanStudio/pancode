// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Whether one commit's metric really beats another's. The two are measured in turn, once each per trial, so a trial is
 * a pair taken under the same machine load and the grade is over the gain of each pair, never over two pooled sets.
 */

/** Trials per commit in one comparison, unless the contest asks for another number. */
export const PAIRED_TRIALS = 5;
/** Smallest median gain, as a fraction of the base, that counts as an improvement. */
const MIN_GAIN = 0.05;

export interface PairedGain {
	/** Median gain over the pairs, as a fraction of the base; positive is better whatever the direction. */
	median: number;
	/** 95% bootstrap interval of that median. */
	low: number;
	high: number;
}

/** Linear interpolation between the order statistics of an ascending, non-empty list. */
function percentile(sorted: ReadonlyArray<number>, q: number): number {
	const rank = (sorted.length - 1) * q;
	const low = Math.floor(rank);
	const at = sorted[low] as number;
	return at + (rank - low) * ((sorted[low + 1] ?? at) - at);
}

export function median(values: ReadonlyArray<number>): number {
	return percentile(
		[...values].sort((a, b) => a - b),
		0.5,
	);
}

/** A change from a zero base has no ratio, so it counts as a whole: 100% better or worse. */
function pairGain(direction: "min" | "max", base: number, candidate: number): number {
	const change = direction === "min" ? base - candidate : candidate - base;
	return base === 0 ? Math.sign(change) : change / Math.abs(base);
}

/** The gain of `candidate` over `base`, whose values at one index are one trial. */
export function pairedGain(
	direction: "min" | "max",
	base: ReadonlyArray<number>,
	candidate: ReadonlyArray<number>,
): PairedGain {
	const gains = base.map((value, trial) => pairGain(direction, value, candidate[trial] as number));
	// Few pairs have few resamples (3,125 for five), so every one is taken: the interval is exact and needs no random seed.
	const size = gains.length;
	const medians = Array.from({ length: size ** size }, (_, resample) =>
		median(gains.map((_gain, place) => gains[Math.floor(resample / size ** place) % size] as number)),
	).sort((a, b) => a - b);
	return { median: median(gains), low: percentile(medians, 0.025), high: percentile(medians, 0.975) };
}

/** Better by the minimum gain, with an interval that excludes zero. */
export function gainImproves(gain: PairedGain, minGain = MIN_GAIN): boolean {
	return gain.median >= minGain && gain.low > 0;
}

/** The same bar on either side: what a commit measured against itself must not clear. */
export function gainMoves(gain: PairedGain, minGain = MIN_GAIN): boolean {
	return Math.abs(gain.median) >= minGain && (gain.low > 0 || gain.high < 0);
}

export function formatGain({ median: middle, low, high }: PairedGain): string {
	const percent = (value: number): string => `${value >= 0 ? "+" : ""}${(value * 100).toFixed(1)}%`;
	return `${percent(middle)} (95% ${percent(low)} to ${percent(high)})`;
}
