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

import type { PancodeSettings } from "../../core/config.js";
import { routeOutputBound } from "../../core/output-bound.js";
import { targetWithDefaultModel } from "../../core/route-layers.js";
import type { LiveRouteOrder, MeasureRouteOrder } from "../../core/route-rows.js";
import { combineRouteReason, formatRouteTarget, type RouteResolution, type RouteTarget } from "../../core/routes.js";
import { renderCredit } from "../../core/telemetry/render.js";
import { pancodeStateDir } from "../../core/xdg.js";
import {
	calculatePricingCostUsd,
	canonicalizeWireModelId,
	type EndpointCapacity,
	endpointCapacityFor,
	endpointCapacityForStatus,
	isConnectionEligibleRuntime,
	type ProvidersContract,
	resolveEffectivePricing,
	resolveEndpointCapacities,
	resolveModelCapabilities,
} from "../providers/index.js";
import { isQuotaExhausted } from "../quota/exhausted.js";
import { createLiveQuotaLookup, createSharedPollReader, streamedRouteQuotaFor } from "./bundle-quota.js";
import { budgetExemptRoute, UNKNOWN_PRICING_ADMISSION_ESTIMATE_USD } from "./bundle-support.js";
import { endpointCapacityUsage } from "./capacity-lease.js";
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
import { type LiveCostFact, type LiveTargetFacts, reorderTargetsByLiveFacts } from "./route-smart-order.js";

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
 * Merge a live-fact permutation onto a `RouteResolution` without mutating steps, placement, hosts, or `order`.
 * Unchanged results return `resolution` byte-for-byte; changed measured chains permute history reasons to match the
 * new target order and prefix index 0 with the live clause.
 */
export function applyLiveRouteOrder(
	resolution: RouteResolution,
	ordered: {
		targets: ReadonlyArray<RouteTarget>;
		changed: boolean;
		reasons: ReadonlyArray<string>;
	},
): RouteResolution {
	if (!ordered.changed || ordered.targets.length !== resolution.targets.length) return resolution;
	const used = new Set<number>();
	const permutation = ordered.targets.map((target) => {
		const byRef = resolution.targets.findIndex((orig, index) => orig === target && !used.has(index));
		if (byRef >= 0) {
			used.add(byRef);
			return byRef;
		}
		const formatted = formatRouteTarget(target);
		const byKey = resolution.targets.findIndex(
			(orig, index) => !used.has(index) && formatRouteTarget(orig) === formatted,
		);
		if (byKey >= 0) {
			used.add(byKey);
			return byKey;
		}
		return -1;
	});
	const liveLine = ordered.reasons[0];
	if (resolution.order === "measured") {
		const prevReasons = resolution.reasons ?? [];
		const permuted = permutation.map((origIndex) => (origIndex >= 0 ? (prevReasons[origIndex] ?? "") : ""));
		if (liveLine !== undefined && permuted.length > 0) {
			permuted[0] = combineRouteReason(liveLine, permuted[0]);
		}
		return { ...resolution, targets: [...ordered.targets], reasons: permuted };
	}
	return {
		...resolution,
		targets: [...ordered.targets],
		...(liveLine !== undefined ? { reasons: [liveLine] } : {}),
	};
}

/** Lock budget for advisory endpoint-occupancy reads in live ordering. */
export const LIVE_OCCUPANCY_LOCK_TIMEOUT_MS = 200;

/**
 * Create a lazy, cache-only `orderLive` callback for `pancode routes --why`. Reads endpoint occupancy and
 * credential-matched quota cache lazily without starting a dispatch engine, probe, or network call.
 */
export function createLiveRouteOrderer(input: {
	settings: Readonly<PancodeSettings>;
	providers: Pick<
		ProvidersContract,
		"auth" | "getConnection" | "getDetectedReasoning" | "getRuntime" | "knowledgeBase" | "list"
	>;
	nowMs?: number;
	occupancyTimeoutMs?: number;
}): LiveRouteOrder {
	const nowMs = input.nowMs ?? Date.now();
	const timeoutMs = input.occupancyTimeoutMs ?? LIVE_OCCUPANCY_LOCK_TIMEOUT_MS;
	let capacities: Readonly<Record<string, EndpointCapacity>> | undefined;
	let occupancy: Readonly<Record<string, number>> | null | undefined;
	let quotaLookup: ReturnType<typeof createLiveQuotaLookup> | undefined;

	const getCapacities = (): Readonly<Record<string, EndpointCapacity>> => {
		capacities ??= resolveEndpointCapacities({
			statuses: input.providers.list(),
			connections: input.settings.connections,
			runtimeFor: (runtimeId) => input.providers.getRuntime(runtimeId),
		});
		return capacities;
	};

	const getOccupancy = (): Readonly<Record<string, number>> | null => {
		if (occupancy === undefined) {
			try {
				occupancy = endpointCapacityUsage({ nowMs, timeoutMs });
			} catch {
				occupancy = null;
			}
		}
		return occupancy;
	};

	const getQuotaLookup = () => {
		quotaLookup ??= createLiveQuotaLookup({ providers: input.providers, nowMs });
		return quotaLookup;
	};

	const configuredCeiling =
		Number.isFinite(input.settings.safety.limits.sessionCostUsd) && input.settings.safety.limits.sessionCostUsd > 0
			? input.settings.safety.limits.sessionCostUsd
			: undefined;

	return (spec, resolution) => {
		if (
			resolution.status !== "routed" ||
			spec.group !== "agents" ||
			spec.id === "main" ||
			resolution.targets.length < 2
		) {
			return resolution;
		}
		const statuses = input.providers.list();
		const byConnection = new Map(statuses.map((status) => [status.connection.id, status]));
		const endpointCapacities = getCapacities();
		const currentOccupancy = getOccupancy();
		const lookupQuota = getQuotaLookup();
		const facts: Array<LiveTargetFacts | undefined> = [];

		for (const rawTarget of resolution.targets) {
			if (rawTarget.connection.startsWith("acp:")) return resolution;
			const connection = input.providers.getConnection(rawTarget.connection);
			if (!connection) return resolution;
			const runtime = input.providers.getRuntime(connection.runtime);
			if (!runtime || runtime.kind === "acp" || !isConnectionEligibleRuntime(runtime)) return resolution;

			const status = byConnection.get(connection.id);
			const withDefault = targetWithDefaultModel(input.settings, rawTarget);
			const requestedModel = withDefault.model ?? connection.defaultModel ?? null;
			if (requestedModel === null) return resolution;
			const wireModelId = status ? canonicalizeWireModelId(status, requestedModel) : requestedModel;

			const baseEndpoint =
				status !== undefined ? endpointCapacityForStatus(status) : endpointCapacityFor({ connection, runtime });
			const endpoint = baseEndpoint !== null ? (endpointCapacities[baseEndpoint.key] ?? baseEndpoint) : null;
			const capacity =
				endpoint !== null && currentOccupancy !== null
					? { key: endpoint.key, limit: endpoint.limit, occupied: currentOccupancy[endpoint.key] ?? 0 }
					: null;

			const quota = lookupQuota(connection, runtime, wireModelId);

			let cost: LiveCostFact | null = null;
			if (configuredCeiling !== undefined) {
				const pricing = resolveEffectivePricing(connection, runtime, wireModelId);
				const detectedReasoning = input.providers.getDetectedReasoning(connection.id, wireModelId);
				const caps = status
					? resolveModelCapabilities(status, wireModelId, input.providers.knowledgeBase, { detectedReasoning })
					: null;
				const maxOutputTokens = routeOutputBound(
					{ contextWindow: caps?.contextWindow ?? 0, maxTokens: caps?.maxTokens ?? 0 },
					input.settings.chat.maxOutputTokens,
				);
				const estimateUsd =
					pricing.pricedBy === "free"
						? 0
						: pricing.rates === null
							? UNKNOWN_PRICING_ADMISSION_ESTIMATE_USD
							: calculatePricingCostUsd(pricing.rates, { input: 4096, output: Math.max(1, maxOutputTokens) });
				cost = {
					pricedBy: pricing.pricedBy,
					estimateUsd,
					budgetExempt: budgetExemptRoute(pricing),
				};
			}

			facts.push({
				capacity,
				quota,
				cost,
				modelLabel: wireModelId,
			});
		}

		const ordered = reorderTargetsByLiveFacts({
			targets: resolution.targets,
			facts,
			...(configuredCeiling !== undefined
				? { remainingCostUsd: configuredCeiling, costBoundLabel: "configured ceiling" }
				: {}),
			batchSize: 1,
		});
		return applyLiveRouteOrder(resolution, ordered);
	};
}

/** Whether a route's account is out of quota for a model, by every reading already held; one instance per view. */
export function createRouteQuotaDenial(providers: ProvidersContract): (connectionId: string, model: string) => boolean {
	const nowMs = Date.now();
	const polled = createSharedPollReader({ providers, nowMs }, Number.POSITIVE_INFINITY);
	return (connectionId, model) => {
		const connection = providers.getConnection(connectionId);
		const runtime = connection === null ? null : providers.getRuntime(connection.runtime);
		if (connection === null || runtime === null) return false;
		try {
			const streamed = streamedRouteQuotaFor(providers, connection, runtime, nowMs, true)?.snapshot ?? null;
			const held = [polled(connection, runtime), streamed].filter((reading) => reading !== null);
			return isQuotaExhausted(held, model, nowMs);
		} catch {
			// A credential that cannot be read matches no reading.
			return false;
		}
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
