// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { CacheReportV1, CallRowV1, RunCacheReportV1 } from "../../core/telemetry/dto.js";
import type { FactMetric, ParsedFactRef } from "../../core/telemetry/dto-refs.js";
import type { AgentRole } from "../../core/telemetry/enums.js";
import { type Analysis, analyze, analyzeRun } from "./read-model/analysis.js";
import {
	cacheBreaks,
	cacheState,
	coldKeys,
	divergence,
	engineFloorCalls,
	engineFloors,
	promptParts,
} from "./read-model/cache-state.js";
import { type Attempt, header, invoked, own, routeOf, textFact, type View } from "./read-model/primitives.js";
import { quantity } from "./read-model.js";
import type { JournalSource, ReadOptions, SessionSource } from "./read-model-sources.js";

const emptyVerdicts = () => ({ hot: 0, partial: 0, cold: 0, small: 0, unknown: 0 });

const countVerdicts = (attempts: readonly Attempt[], floorCalls: ReadonlyMap<Attempt, number>) => {
	const verdicts = emptyVerdicts();
	for (const attempt of attempts)
		if (invoked(attempt) && attempt.settled)
			verdicts[floorCalls.has(attempt) ? "hot" : attempt.settled.cache.verdict] += 1;
	return verdicts;
};

const formatBreak = (view: View, attempt: Attempt, refFor: (metric: FactMetric) => ParsedFactRef) => ({
	callId: attempt.started.callId as CallRowV1["callId"],
	attemptId: attempt.started.attemptId as CallRowV1["attemptId"],
	at: attempt.settledAt ?? attempt.startedAt,
	verdict: attempt.settled?.cache.verdict ?? "unknown",
	expectedColdReasons: attempt.settled?.cache.expectedColdReasons ?? [],
	firstDivergentSection: textFact(divergence(attempt)),
	rePrefilled: quantity(view, refFor("rePrefilled")),
	uncachedPrefill: quantity(view, refFor("uncachedPrefill")),
	breakUsd: quantity(view, refFor("breakUsd")),
	share: quantity(view, refFor("cacheShare")),
});

const formatFloorRows = (floors: ReadonlyMap<string, number>, floorCalls: ReadonlyMap<Attempt, number>) =>
	[...floors].flatMap(([route, granularity]) => {
		const calls = [...floorCalls.keys()].filter((attempt) => routeOf(attempt) === route);
		if (calls.length === 0) return [];
		const rePrefilled = calls.reduce((total, attempt) => {
			const settled = attempt.settled;
			const re = settled?.cache.rePrefilledTokens;
			return total + (re?.kind === "measured" ? re.value : (promptParts(attempt)?.input ?? 0));
		}, 0);
		return [{ route, granularity, calls: calls.length, rePrefilled }];
	});

export function cacheReport(source: SessionSource, options: ReadOptions = {}): CacheReportV1 {
	const view: View = { session: source };
	const analysis = analyze(source);
	const id = source.sessionId;
	// A cold state lists the floors in the order their routes first read the cache, as a report always has.
	const cache = cacheState(analysis.attempts);
	const floors = engineFloors(cache);
	const floorCalls = engineFloorCalls(analysis.attempts, floors);
	const verdicts = countVerdicts(analysis.attempts, floorCalls);
	const breaks = cacheBreaks(cache);
	const causes = [...new Set(breaks.flatMap(coldKeys))].sort();
	const floorRows = formatFloorRows(floors, floorCalls);

	const activeRoles = [
		...new Set(analysis.attempts.flatMap((attempt) => (attempt.ctx?.agent.role ? [attempt.ctx.agent.role] : []))),
	].sort() as AgentRole[];

	const runsRef = (metric: FactMetric): ParsedFactRef => ({ scope: "runs", owner: id, metric });
	let workersSummary: NonNullable<CacheReportV1["workers"]> | undefined;
	if (analysis.runs.size > 0) {
		const workerVerdicts = emptyVerdicts();
		const workerBreaks: NonNullable<CacheReportV1["workers"]>["breaks"] = [];
		let measuredRuns = 0;
		let unmeasurableRuns = 0;
		for (const run of analysis.runs.values()) {
			const measurable =
				run.fold.source === "calls" &&
				run.attempts.some((attempt) => attempt.settled?.cache.rePrefilledTokens.kind === "measured");
			if (measurable) measuredRuns += 1;
			else unmeasurableRuns += 1;
			const runCache = cacheState(run.attempts, { includeAllRoles: true });
			const runFloors = engineFloors(runCache);
			const runFloorCalls = engineFloorCalls(run.attempts, runFloors, { includeAllRoles: true });
			const runVerdicts = countVerdicts(run.attempts, runFloorCalls);
			workerVerdicts.hot += runVerdicts.hot;
			workerVerdicts.partial += runVerdicts.partial;
			workerVerdicts.cold += runVerdicts.cold;
			workerVerdicts.small += runVerdicts.small;
			workerVerdicts.unknown += runVerdicts.unknown;
			for (const attempt of cacheBreaks(runCache)) {
				workerBreaks.push({
					runId: run.runId,
					...formatBreak(view, attempt, (metric) => ({
						scope: "run",
						owner: run.runId,
						metric,
						attemptId: attempt.started.attemptId,
					})),
				});
			}
		}
		workersSummary = {
			runs: analysis.runs.size,
			measuredRuns,
			unmeasurableRuns,
			verdicts: workerVerdicts,
			cacheRead: quantity(view, runsRef("cacheRead")),
			cacheWrite: quantity(view, runsRef("cacheWrite")),
			uncachedPrefill: quantity(view, runsRef("uncachedPrefill")),
			rePrefilled: quantity(view, runsRef("rePrefilled")),
			breakUsd: quantity(view, runsRef("breakUsd")),
			share: quantity(view, runsRef("cacheShare")),
			breakCount: workerBreaks.length,
			breaks: workerBreaks,
		};
	}

	const byRole: NonNullable<CacheReportV1["byRole"]> = activeRoles.map((role) => {
		const roleAttempts = analysis.attempts.filter((attempt) => attempt.ctx?.agent.role === role);
		const roleBreaks = breaks.filter((attempt) => attempt.ctx?.agent.role === role);
		const roleRef = (metric: FactMetric) => own(id, metric, { group: { by: "role", key: role } });
		return {
			role,
			verdicts: countVerdicts(roleAttempts, floorCalls),
			cacheRead: quantity(view, roleRef("cacheRead")),
			cacheWrite: quantity(view, roleRef("cacheWrite")),
			uncachedPrefill: quantity(view, roleRef("uncachedPrefill")),
			rePrefilled: quantity(view, roleRef("rePrefilled")),
			breakUsd: quantity(view, roleRef("breakUsd")),
			share: quantity(view, roleRef("cacheShare")),
			breakCount: roleBreaks.length,
		};
	});
	if (workersSummary) {
		byRole.push({
			role: "worker",
			verdicts: workersSummary.verdicts,
			cacheRead: workersSummary.cacheRead,
			cacheWrite: workersSummary.cacheWrite,
			uncachedPrefill: workersSummary.uncachedPrefill,
			rePrefilled: workersSummary.rePrefilled,
			breakUsd: workersSummary.breakUsd,
			...(workersSummary.share !== undefined ? { share: workersSummary.share } : {}),
			breakCount: workersSummary.breakCount,
		});
	}

	return {
		...header(options),
		kind: "cache",
		sessionId: id,
		verdicts,
		cacheRead: quantity(view, own(id, "cacheRead")),
		cacheWrite: quantity(view, own(id, "cacheWrite")),
		uncachedPrefill: quantity(view, own(id, "uncachedPrefill")),
		rePrefilled: quantity(view, own(id, "rePrefilled")),
		breakUsd: quantity(view, own(id, "breakUsd")),
		breaks: breaks.map((attempt) =>
			formatBreak(view, attempt, (metric) => own(id, metric, { attemptId: attempt.started.attemptId })),
		),
		byCause: causes.map((cause) => ({
			cause,
			breaks: breaks.filter((attempt) => coldKeys(attempt).includes(cause)).length,
			rePrefilled: quantity(view, own(id, "rePrefilled", { group: { by: "cold", key: cause } })),
			breakUsd: quantity(view, own(id, "breakUsd", { group: { by: "cold", key: cause } })),
		})),
		...cacheShares(view, analysis, id),
		...replayMismatch(view, id, breaks),
		engineFloor: floorRows,
		...(byRole.length > 0 ? { byRole } : {}),
		...(workersSummary !== undefined ? { workers: workersSummary } : {}),
	};
}

export function runCacheReport(runId: string, source: JournalSource, options: ReadOptions = {}): RunCacheReportV1 {
	const run = analyzeRun(runId, source);
	const view: View = { run };
	const runRef = (metric: FactMetric, extra: Partial<ParsedFactRef> = {}): ParsedFactRef => ({
		scope: "run",
		owner: runId,
		metric,
		...extra,
	});
	const cache = cacheState(run.attempts, { includeAllRoles: true });
	const floors = engineFloors(cache);
	const floorCalls = engineFloorCalls(run.attempts, floors, { includeAllRoles: true });
	const verdicts = countVerdicts(run.attempts, floorCalls);
	const breaks = cacheBreaks(cache);
	const causes = [...new Set(breaks.flatMap(coldKeys))].sort();
	const floorRows = formatFloorRows(floors, floorCalls);
	const measurable =
		run.fold.source === "calls" &&
		run.attempts.some((attempt) => attempt.settled?.cache.rePrefilledTokens.kind === "measured");
	return {
		...header(options),
		kind: "run-cache",
		runId,
		sessionId: run.sessionId,
		measurable,
		verdicts,
		cacheRead: quantity(view, runRef("cacheRead")),
		cacheWrite: quantity(view, runRef("cacheWrite")),
		uncachedPrefill: quantity(view, runRef("uncachedPrefill")),
		rePrefilled: quantity(view, runRef("rePrefilled")),
		breakUsd: quantity(view, runRef("breakUsd")),
		breaks: breaks.map((attempt) =>
			formatBreak(view, attempt, (metric) => runRef(metric, { attemptId: attempt.started.attemptId })),
		),
		byCause: causes.map((cause) => ({
			cause,
			breaks: breaks.filter((attempt) => coldKeys(attempt).includes(cause)).length,
			rePrefilled: quantity(view, runRef("rePrefilled", { group: { by: "cold", key: cause } })),
			breakUsd: quantity(view, runRef("breakUsd", { group: { by: "cold", key: cause } })),
		})),
		share: quantity(view, runRef("cacheShare")),
		engineFloor: floorRows,
	};
}

/** The session's cached share and its last turn's, read by `telemetry cache`, the exit summary and ACP alike. */
export function cacheShares(view: View, analysis: Analysis, id: string) {
	let lastTurn: string | undefined;
	for (let index = analysis.attempts.length - 1; index >= 0 && lastTurn === undefined; index -= 1) {
		const attempt = analysis.attempts[index] as Attempt;
		if (invoked(attempt) && attempt.ctx?.turnId) lastTurn = attempt.ctx.turnId;
	}
	return {
		share: quantity(view, own(id, "cacheShare")),
		...(lastTurn === undefined
			? {}
			: { lastTurnShare: quantity(view, own(id, "cacheShare", { group: { by: "turn", key: lastTurn } })) }),
	};
}

/** The cache breaks among `breaks` a resumed transcript caused, read by `telemetry cache`, the exit summary and ACP. */
export function replayMismatch(view: View, id: string, breaks: readonly Attempt[]) {
	const replays = breaks.filter((attempt) => coldKeys(attempt).includes("replay_mismatch"));
	const latest = replays.at(-1);
	if (latest === undefined) return {};
	return {
		replayMismatch: {
			breaks: replays.length,
			rePrefilled: quantity(view, own(id, "rePrefilled", { group: { by: "cold", key: "replay_mismatch" } })),
			firstDivergentSection: textFact(divergence(latest)),
		},
	};
}
