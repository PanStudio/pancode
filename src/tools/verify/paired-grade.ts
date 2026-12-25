// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Whether one commit's metric really beats another's. The two are measured in turn, once each per trial, so a trial is
 * a pair taken under the same machine load and the grade is over the gain of each pair, never over two pooled sets.
 */

/**
 * Trials per commit in one comparison, unless the contest asks for another number. The interval of five leaves out no
 * pair and that of seven one at each end, so one disturbed trial no longer hides a gain: simulated with 5% noise, a
 * real 10% gain is kept in 80% of the rounds instead of 46%, and a change that does nothing in under 1%.
 */
export const PAIRED_TRIALS = 7;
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
	const sorted = base
		.map((value, trial) => pairGain(direction, value, candidate[trial] as number))
		.sort((a, b) => a - b);
	const size = sorted.length;
	// Every resample counts, so the interval is exact and needs no random seed. Seven pairs have 823,543 of them but only
	// 1,716 that differ by more than order: each is graded once and weighed by the orders that draw it.
	const medians: Array<{ value: number; weight: number }> = [];
	const draw = (place: number, drawn: ReadonlyArray<number>, weight: number): void => {
		const left = size - drawn.length;
		if (left === 0) medians.push({ value: percentile(drawn, 0.5), weight });
		else if (place < size) {
			let ways = weight;
			for (let times = 0; times <= left; times += 1) {
				draw(place + 1, [...drawn, ...Array<number>(times).fill(sorted[place] as number)], ways);
				ways = (ways * (left - times)) / (times + 1);
			}
		}
	};
	draw(0, [], 1);
	medians.sort((a, b) => a.value - b.value);
	const at = (rank: number): number => {
		let left = rank;
		for (const { value, weight } of medians) {
			if (left < weight) return value;
			left -= weight;
		}
		return medians.at(-1)?.value ?? Number.NaN;
	};
	const bound = (q: number): number => {
		const rank = (size ** size - 1) * q;
		const low = Math.floor(rank);
		return at(low) + (rank - low) * (at(low + 1) - at(low));
	};
	return { median: percentile(sorted, 0.5), low: bound(0.025), high: bound(0.975) };
}

/** What a gain lacks to count as an improvement, or null when it lacks nothing. */
export function gainShortfall({ median: middle, low }: PairedGain, minGain = MIN_GAIN): string | null {
	if (middle < minGain) return "gain too small";
	return low > 0 ? null : "interval includes zero";
}

/** Better by the minimum gain, with an interval that excludes zero. */
export function gainImproves(gain: PairedGain, minGain?: number): boolean {
	return gainShortfall(gain, minGain) === null;
}

/**
 * Whether a commit measured against itself gave a gain too unsteady to show the smallest one: it clears the same bar on
 * either side, or its interval is wider than that gain on both sides of zero.
 */
export function gainMoves(gain: PairedGain, minGain = MIN_GAIN): boolean {
	const moves = Math.abs(gain.median) >= minGain && (gain.low > 0 || gain.high < 0);
	return moves || gain.high - gain.low > 2 * minGain;
}

/** The smallest gain, in whole percent, that {@link gainMoves} would have found this measurement steady enough for. */
export function steadyGainPercent({ median, low, high }: PairedGain): number {
	const beyondMedian = low > 0 || high < 0 ? Math.floor(Math.abs(median) * 100) + 1 : 1;
	return Math.max(beyondMedian, Math.ceil((high - low) * 50));
}

export function formatGain({ median: middle, low, high }: PairedGain): string {
	const percent = (value: number): string => `${value >= 0 ? "+" : ""}${(value * 100).toFixed(1)}%`;
	return `${percent(middle)} (95% ${percent(low)} to ${percent(high)})`;
}
