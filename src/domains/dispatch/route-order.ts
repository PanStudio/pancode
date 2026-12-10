// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pure measured ordering over an operator's listed route targets.
 *
 * Every listed target is preserved; nothing is ever dropped. A target with fewer than six labeled outcomes keeps its
 * listed index so new targets still run and accrue history. Targets with at least six labeled outcomes fill the
 * remaining positions: those clearing the quality (0.6) and reliability (0.6) floors rank first by the balanced score,
 * followed by targets under a floor in their listed order. Ties are broken stably by listed index.
 */

import type { MeasureRouteOrder } from "../../core/route-rows.js";
import { renderCredit } from "../../core/telemetry/render.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { createDurableQualitySourceCache, type DurableQualitySources } from "./durable-quality-sources.js";
import {
	clearsRouteFloors,
	compareRankedRoutes,
	estimateRoute,
	MINIMUM_QUALITY_LABELED_OUTCOMES,
	ROUTE_ORDER_FLOORS,
	type RouteEstimate,
	type RouteObservation,
	routeScoreScale,
	scoreRoute,
} from "./route-policy.js";

export interface OrderedTarget<T> {
	target: T;
	listedIndex: number;
	estimate: RouteEstimate;
	ranked: boolean;
	reason: string;
}

export interface RouteOrderResult<T> {
	/** Targets in execution order; every listed target appears once. */
	targets: T[];
	/** One concise reason per target in `targets` order. */
	reasons: string[];
	entries: OrderedTarget<T>[];
}

function observedMean(values: ReadonlyArray<number>): number | null {
	if (values.length === 0) return null;
	return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function formatLatency(ms: number): string {
	const roundedMs = Math.max(0, Math.round(ms));
	return roundedMs < 1000 ? `${roundedMs} ms` : `${Math.round(roundedMs / 1000)} s`;
}

function reasonFor(estimate: RouteEstimate, samples: ReadonlyArray<RouteObservation>, ranked: boolean): string {
	const labels = estimate.qualityLabeledCount;
	if (labels < MINIMUM_QUALITY_LABELED_OUTCOMES) {
		return `${labels} of ${MINIMUM_QUALITY_LABELED_OUTCOMES} labels, keeps its place`;
	}
	if (!ranked) {
		const parts = [`q ${estimate.qualityLowerBound.toFixed(2)}`];
		if (estimate.reliability < ROUTE_ORDER_FLOORS.reliability) {
			parts.push(`rel ${estimate.reliability.toFixed(2)}`);
		}
		parts.push("below floor", `${labels} labels`);
		return parts.join(", ");
	}
	const costs = samples.flatMap((sample) => (sample.completedCostUsd === null ? [] : [sample.completedCostUsd]));
	const latencies = samples.flatMap((sample) =>
		sample.completedEndToEndMs === null ? [] : [sample.completedEndToEndMs],
	);
	const meanCost = observedMean(costs);
	const meanLatency = observedMean(latencies);
	const parts = [`q ${estimate.qualityLowerBound.toFixed(2)}`];
	if (meanCost !== null) parts.push(renderCredit(meanCost, "USD"));
	if (meanLatency !== null) parts.push(formatLatency(meanLatency));
	parts.push(`${labels} labels`);
	return parts.join(", ");
}

/** Order `targets` by measured run history without dropping any target or starving unmeasured ones. */
export function orderTargets<T>(
	targets: ReadonlyArray<T>,
	samplesFor: (target: T, index: number) => ReadonlyArray<RouteObservation>,
): RouteOrderResult<T> {
	if (targets.length === 0) return { targets: [], reasons: [], entries: [] };

	const evaluated = targets.map((target, listedIndex) => {
		const samples = samplesFor(target, listedIndex);
		const estimate = estimateRoute(samples);
		const measured = estimate.qualityLabeledCount >= MINIMUM_QUALITY_LABELED_OUTCOMES;
		const ranked = clearsRouteFloors(estimate);
		const entry: OrderedTarget<T> = {
			target,
			listedIndex,
			estimate,
			ranked,
			reason: reasonFor(estimate, samples, ranked),
		};
		return { entry, measured };
	});

	const clearing = evaluated.filter((item) => item.entry.ranked);
	const scale = routeScoreScale(clearing.map((item) => item.entry.estimate));
	const rankedClearing = clearing
		.map((item) => ({
			entry: item.entry,
			rankedRoute: {
				key: String(item.entry.listedIndex),
				order: item.entry.listedIndex,
				estimate: item.entry.estimate,
				score: scoreRoute(item.entry.estimate, scale),
			},
		}))
		.sort((left, right) => compareRankedRoutes(left.rankedRoute, right.rankedRoute))
		.map(({ entry }) => entry);

	const belowFloor = evaluated.filter((item) => item.measured && !item.entry.ranked).map((item) => item.entry);
	const measuredQueue = [...rankedClearing, ...belowFloor];

	let cursor = 0;
	const entries = evaluated.map((item) => {
		if (!item.measured) return item.entry;
		const next = measuredQueue[cursor];
		cursor += 1;
		return next ?? item.entry;
	});

	return {
		targets: entries.map((entry) => entry.target),
		reasons: entries.map((entry) => entry.reason),
		entries,
	};
}

/**
 * Create a lazy, snapshot-consistent `orderMeasured` callback for route-explanation surfaces (`pancode routes --why`).
 * Reads settled run history from `stateDir` at most once per orderer instance.
 */
export function createMeasuredRouteOrderer(stateDir = pancodeStateDir()): MeasureRouteOrder {
	const cache = createDurableQualitySourceCache({ stateDir });
	let snapshot: DurableQualitySources | undefined;
	return (spec, targets, hosts) => {
		snapshot ??= cache.read();
		const host = hosts[0] ?? "local";
		const ordered = orderTargets(targets, (target) =>
			cache.samplesFor(
				{
					role: spec.id,
					connection: target.connection,
					model: target.model,
					thinkingLevel: target.thinkingLevel ?? "off",
					host,
				},
				snapshot,
			),
		);
		return { targets: ordered.targets, reasons: ordered.reasons };
	};
}
