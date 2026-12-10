// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Route history reader and `route.decided` emitter.
 *
 * Reads durable route history over this host's settled runs (via `createDurableQualitySourceCache`), serves
 * snapshot-consistent observations for `orderTargets` and plan-card forecasts (`forecastRoute`), and journals each
 * admitted route's `route.decided` summary (#434).
 */

import type { TelemetryContext } from "../../core/telemetry/context.js";
import { runEconomicsOf } from "../../core/telemetry/economy.js";
import { telemetryHub } from "../../core/telemetry/hub.js";
import type { RouteResolutionSummary } from "../../core/telemetry/run-schemas.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { foldEconomy } from "../telemetry/economy-fold.js";
import type { RouteHistoryFold } from "../telemetry/index.js";
import {
	createDurableQualitySourceCache,
	type DurableQualitySourceCache,
	type DurableQualitySources,
	type RouteResolutionHistoryEntry,
	type RouteSampleKey,
} from "./durable-quality-sources.js";
import { forecastRoute, type RouteAttemptEvidence, type RouteForecast, type RouteObservation } from "./route-policy.js";
import type { RouteQualityLabel } from "./route-quality.js";

function matchesSampleKey(entry: RouteSampleKey, target: RouteSampleKey): boolean {
	return (
		entry.role === target.role &&
		entry.connection === target.connection &&
		entry.model === target.model &&
		entry.thinkingLevel === target.thinkingLevel &&
		entry.host === target.host
	);
}

/** History entries are immutable and held by the fold, so each run's economics folds once. */
const foldedAttempts = new WeakMap<RouteResolutionHistoryEntry, Omit<RouteAttemptEvidence, "accepted">>();

/** One run as the one economics fold (S10) settles it, so a forecast never prices a run its own way. */
function attemptEconomics(entry: RouteResolutionHistoryEntry): Omit<RouteAttemptEvidence, "accepted"> {
	const cached = foldedAttempts.get(entry);
	if (cached) return cached;
	const { marginalCharge, seatCredits } = foldEconomy([
		{
			ref: { kind: "run", runId: entry.runId },
			at: entry.settledAt,
			economics: runEconomicsOf(entry.facts),
			settled: true,
			...(entry.reportedNanoAiu ? { reportedNanoAiu: entry.reportedNanoAiu } : {}),
			cut: {
				role: entry.facts.executionRole,
				model: entry.resolution.target.model ?? entry.facts.route.wireModelId,
				connection: entry.resolution.target.connection,
			},
		},
	]).total;
	const folded = { marginalCharge, seatCredits };
	foldedAttempts.set(entry, folded);
	return folded;
}

function routeAttemptFromEntry(
	entry: RouteResolutionHistoryEntry,
	qualityLabel: RouteQualityLabel,
): RouteAttemptEvidence | null {
	if (!entry.sealVerified || entry.reliability === "neutral") return null;
	return { accepted: entry.reliability === "success" && qualityLabel !== "fail", ...attemptEconomics(entry) };
}

export interface RouteHistorySnapshot {
	samplesFor(key: RouteSampleKey): ReadonlyArray<RouteObservation>;
	forecastFor(key: RouteSampleKey, exclusion?: string | null): RouteForecast;
}

export interface RouteObserver {
	/** Lazy, snapshot-consistent route history view shared across one admission or preview pass. */
	snapshot(): RouteHistorySnapshot;
	/** Fold retained route history off the dispatch path; a first dispatch pays only for what is still cold. */
	warmHistory?(stopped: () => boolean): Promise<void>;
	/** Journal the admitted route resolution summary as `route.decided`. */
	record(summary: RouteResolutionSummary, ctx?: TelemetryContext): void;
}

interface CreateRouteObserverOptions {
	/** The route history fold to read; one over the state directory when absent. */
	history?: RouteHistoryFold;
	/** Durable source directory override, primarily for restart/replay tests. */
	stateDir?: string;
}

export function createRouteObserver(options: CreateRouteObserverOptions): RouteObserver {
	let qualitySources: DurableQualitySourceCache | undefined;
	const sourceCache = (): DurableQualitySourceCache => {
		qualitySources ??= createDurableQualitySourceCache({
			stateDir: options.stateDir ?? pancodeStateDir(),
			...(options.history !== undefined ? { history: options.history } : {}),
		});
		return qualitySources;
	};

	const snapshot = (): RouteHistorySnapshot => {
		let current: DurableQualitySources | undefined;
		const read = (): DurableQualitySources => {
			current ??= sourceCache().read();
			return current;
		};
		return {
			samplesFor(key) {
				return sourceCache().samplesFor(key, read());
			},
			forecastFor(key, exclusion = null) {
				const sources = read();
				const cache = sourceCache();
				const observations = cache.samplesFor(key, sources);
				const attempts: RouteAttemptEvidence[] = [];
				for (const entry of sources.resolutions) {
					if (!matchesSampleKey(entry.key, key)) continue;
					const attempt = routeAttemptFromEntry(entry, cache.qualityOf(entry, sources));
					if (attempt !== null) attempts.push(attempt);
				}
				return forecastRoute({ observations, attempts, exclusion });
			},
		};
	};

	return {
		snapshot,
		warmHistory: (stopped) => sourceCache().warm(stopped),
		record(summary, ctx) {
			try {
				telemetryHub().emit("route.decided", summary, ctx);
			} catch {
				// Recording must never disturb dispatch.
			}
		},
	};
}
