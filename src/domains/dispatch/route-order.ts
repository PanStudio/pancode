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

import { renderCredit } from "../../core/telemetry/render.js";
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
	return ms < 1000 ? `${Math.round(ms)} ms` : `${Math.round(ms / 1000)} s`;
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
function orderTargets<T>(
	targets: ReadonlyArray<T>,
	samplesFor: (target: T, index: number) => ReadonlyArray<RouteObservation>,
): RouteOrderResult<T> {
	if (targets.length === 0) return { targets: [], reasons: [], entries: [] };

	const evaluated = targets.map((target, listedIndex) => {
		const samples = samplesFor(target, listedIndex);
		const estimate = estimateRoute(samples);
		const measured = estimate.qualityLabeledCount >= MINIMUM_QUALITY_LABELED_OUTCOMES;
		const ranked = measured && clearsRouteFloors(estimate);
		return {
			target,
			listedIndex,
			estimate,
			measured,
			ranked,
			reason: reasonFor(estimate, samples, ranked),
		};
	});

	const clearing = evaluated.filter((item) => item.ranked);
	const scale = routeScoreScale(clearing.map((item) => item.estimate));
	const rankedClearing = clearing
		.map((item) => ({
			item,
			rankedRoute: {
				key: String(item.listedIndex),
				order: item.listedIndex,
				estimate: item.estimate,
				score: scoreRoute(item.estimate, scale),
			},
		}))
		.sort((left, right) => compareRankedRoutes(left.rankedRoute, right.rankedRoute))
		.map(({ item }) => item);

	const belowFloor = evaluated.filter((item) => item.measured && !item.ranked);
	const measuredQueue = [...rankedClearing, ...belowFloor];

	const placed: Array<OrderedTarget<T>> = new Array(targets.length);
	for (const item of evaluated) {
		if (!item.measured) {
			placed[item.listedIndex] = {
				target: item.target,
				listedIndex: item.listedIndex,
				estimate: item.estimate,
				ranked: false,
				reason: item.reason,
			};
		}
	}

	let cursor = 0;
	for (let index = 0; index < placed.length; index += 1) {
		if (placed[index] !== undefined) continue;
		const next = measuredQueue[cursor];
		cursor += 1;
		if (next !== undefined) {
			placed[index] = {
				target: next.target,
				listedIndex: next.listedIndex,
				estimate: next.estimate,
				ranked: next.ranked,
				reason: next.reason,
			};
		}
	}

	return {
		targets: placed.map((entry) => entry.target),
		reasons: placed.map((entry) => entry.reason),
		entries: placed,
	};
}

// Trailing export list until Phase B wiring and route-order.test.ts import orderTargets.
export { orderTargets };
