// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * Deterministic statistical helpers for multi-run aggregation:
 * median, quartiles, IQR, min/max spread, percentiles, and noise-band derivation.
 */

import type { SeriesStats } from "./types.js";

export const NOISE_BAND_FORMULA =
	"For N>=3: max(minFloor, 1.5 * IQR, 0.5 * spread) where minFloor is 1024 tokens for rePrefilledTokens (0 in deterministic 0-variance fixture mode), 0.001 USD for breakUsd, and 0.5 pp for cacheReadRatio.";

/** Linear-interpolation quantile over a sorted ascending array, p in [0, 1]. */
export function quantileSorted(sorted: readonly number[], p: number): number {
	if (sorted.length === 0) return 0;
	if (sorted.length === 1) return sorted[0] ?? 0;
	const clamped = Math.max(0, Math.min(1, p));
	const pos = clamped * (sorted.length - 1);
	const lo = Math.floor(pos);
	const hi = Math.ceil(pos);
	const loVal = sorted[lo] ?? 0;
	const hiVal = sorted[hi] ?? loVal;
	if (lo === hi) return loVal;
	return loVal + (pos - lo) * (hiVal - loVal);
}

/** Nearest-rank percentile for latency samples (p in [0, 100]). */
export function percentile(values: readonly number[], p: number): number | null {
	const finite = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
	if (finite.length === 0) return null;
	if (finite.length === 1) return round2(finite[0] ?? 0);
	const rank = Math.ceil((Math.max(0, Math.min(100, p)) / 100) * finite.length);
	const index = Math.max(0, Math.min(finite.length - 1, rank - 1));
	return round2(finite[index] ?? 0);
}

export function round2(value: number): number {
	return Math.round(value * 100) / 100;
}

export function round4(value: number): number {
	return Math.round(value * 10_000) / 10_000;
}

/**
 * Summarize a numeric series across replicate runs.
 * `minFloor` applies only when N >= 3 and there is non-zero variance (or when `alwaysApplyFloor` is true).
 */
export function summarizeSeries(
	values: readonly number[],
	options: { minFloor?: number; alwaysApplyFloor?: boolean } = {},
): SeriesStats {
	const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
	const count = sorted.length;
	if (count === 0) {
		return { count: 0, median: 0, q1: 0, q3: 0, iqr: 0, min: 0, max: 0, spread: 0, noiseBand: null };
	}
	const min = sorted[0] ?? 0;
	const max = sorted[count - 1] ?? 0;
	const median = quantileSorted(sorted, 0.5);
	const q1 = quantileSorted(sorted, 0.25);
	const q3 = quantileSorted(sorted, 0.75);
	const iqr = Math.max(0, q3 - q1);
	const spread = Math.max(0, max - min);
	let noiseBand: number | null = null;
	if (count >= 3) {
		const empirical = Math.max(1.5 * iqr, 0.5 * spread);
		const floor = options.minFloor ?? 0;
		noiseBand = options.alwaysApplyFloor === true || empirical > 0 ? Math.max(floor, empirical) : 0;
		noiseBand = round4(noiseBand);
	}
	return {
		count,
		median: round4(median),
		q1: round4(q1),
		q3: round4(q3),
		iqr: round4(iqr),
		min: round4(min),
		max: round4(max),
		spread: round4(spread),
		noiseBand,
	};
}

export function summarizeNullableSeries(values: ReadonlyArray<number | null>): SeriesStats | null {
	const present = values.filter((v): v is number => v !== null && Number.isFinite(v));
	if (present.length === 0) return null;
	return summarizeSeries(present);
}
