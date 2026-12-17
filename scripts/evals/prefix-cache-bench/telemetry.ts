// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * Zero-shadow-math telemetry extractor.
 *
 * Reads PanCode's own telemetry journals via:
 * - `loadSessionTelemetrySource` / `loadRunCallsTelemetrySource`
 * - `cacheReport` / `runCacheReport`
 * - `analyze` / `attemptFact` / `attemptsSum`
 * - `prompt.prefix_captured` and lifecycle records directly from `source.journal.records`
 *
 * Inspects EVERY `byRole` and `workers` entry (not only top-level `own`) when computing
 * totals and checking for incomplete/unmeasured calls.
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Quantity } from "../../../src/core/telemetry/dto-quantities.js";
import type { Fact, FactSum } from "../../../src/core/telemetry/fact.js";
import { analyze, analyzeRun } from "../../../src/domains/telemetry/read-model/analysis.js";
import { attemptFact, attemptsSum } from "../../../src/domains/telemetry/read-model/metrics.js";
import { cacheReport, runCacheReport } from "../../../src/domains/telemetry/read-model-cache.js";
import {
	listRunTelemetryIds,
	loadRunCallsTelemetrySource,
	loadSessionTelemetrySource,
} from "../../../src/domains/telemetry/telemetry-source.js";
import { percentile, round2, round4 } from "./stats.js";
import type {
	CacheVerdictCounts,
	CoverageCounts,
	DivergentSectionCount,
	QuantityValue,
	RoleCacheBreakdown,
	RunTelemetryMetrics,
} from "./types.js";

function unpackFactOrSum(input: Fact<number> | FactSum): {
	value: number;
	coverage: CoverageCounts;
	incomplete: boolean;
} {
	if ("kind" in input) {
		if (input.kind === "measured") {
			return { value: input.value, coverage: { measured: 1, estimated: 0, unknown: 0 }, incomplete: false };
		}
		if (input.kind === "estimated") {
			return { value: input.value, coverage: { measured: 0, estimated: 1, unknown: 0 }, incomplete: false };
		}
		if (input.kind === "absent") {
			return { value: 0, coverage: { measured: 0, estimated: 0, unknown: 0 }, incomplete: false };
		}
		return { value: 0, coverage: { measured: 0, estimated: 0, unknown: 1 }, incomplete: true };
	}
	const value = input.measured + input.estimated;
	const unknown = input.coverage.unknown + input.unknownCount;
	return {
		value,
		coverage: {
			measured: input.coverage.measured,
			estimated: input.coverage.estimated,
			unknown: input.coverage.unknown,
		},
		incomplete: unknown > 0,
	};
}

function unpackQuantity(q: Quantity | undefined): QuantityValue {
	if (!q) {
		return {
			value: 0,
			coverage: { measured: 0, estimated: 0, unknown: 0 },
			display: "0",
			incomplete: false,
		};
	}
	const unpacked = unpackFactOrSum(q.fact);
	return {
		value: unpacked.value,
		coverage: unpacked.coverage,
		display: q.display,
		incomplete: unpacked.incomplete,
	};
}

function mergeQuantity(a: QuantityValue, b: QuantityValue): QuantityValue {
	const value = a.value + b.value;
	return {
		value,
		coverage: {
			measured: a.coverage.measured + b.coverage.measured,
			estimated: a.coverage.estimated + b.coverage.estimated,
			unknown: a.coverage.unknown + b.coverage.unknown,
		},
		display: String(round4(value)),
		incomplete: a.incomplete || b.incomplete,
	};
}

function emptyQuantity(): QuantityValue {
	return {
		value: 0,
		coverage: { measured: 0, estimated: 0, unknown: 0 },
		display: "0",
		incomplete: false,
	};
}

function emptyVerdicts(): CacheVerdictCounts {
	return { hot: 0, partial: 0, cold: 0, small: 0, unknown: 0 };
}

function addVerdicts(target: CacheVerdictCounts, src: CacheVerdictCounts): void {
	target.hot += src.hot;
	target.partial += src.partial;
	target.cold += src.cold;
	target.small += src.small;
	target.unknown += src.unknown;
}

/** Discover all session IDs persisted under `<stateDir>/telemetry/sessions/`. */
export function discoverSessionIds(stateDir: string): string[] {
	const sessionsDir = join(stateDir, "telemetry", "sessions");
	if (!existsSync(sessionsDir)) return [];
	try {
		return readdirSync(sessionsDir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name)
			.sort();
	} catch {
		return [];
	}
}

/**
 * Extract canonical telemetry metrics across one or more session IDs (and any standalone worker runs)
 * from `<stateDir>` strictly using PanCode's read model.
 */
export function extractSessionMetrics(stateDir: string, explicitSessionIds?: readonly string[]): RunTelemetryMetrics {
	const sessionIds =
		explicitSessionIds && explicitSessionIds.length > 0 ? [...new Set(explicitSessionIds)] : discoverSessionIds(stateDir);

	let promptTokens = emptyQuantity();
	let cachedTokens = emptyQuantity();
	let cacheWriteTokens = emptyQuantity();
	let uncachedPrefillTokens = emptyQuantity();

	let rePrefilledMain = 0;
	let rePrefilledWorkers = 0;
	let rePrefilledSide = 0;
	let rePrefilledIncomplete = false;

	let breakUsdMain = 0;
	let breakUsdWorkers = 0;
	let breakUsdSide = 0;
	let breakUsdIncomplete = false;

	let totalUsd = 0;
	let totalUsdIncomplete = false;

	const ttftSamples: number[] = [];
	const verdicts = emptyVerdicts();
	const divergentCounts = new Map<string, { count: number; prefixCapturedMatched: boolean }>();
	const roleMap = new Map<string, RoleCacheBreakdown>();
	const referencedRunIds = new Set<string>();
	const seenAttemptIds = new Set<string>();

	let workerRunsTotal = 0;
	let workerRunsMeasured = 0;
	let workerRunsUnmeasurable = 0;
	let apiCalls = 0;
	let incompleteCalls = 0;
	let prefixCapturedRecords = 0;
	let compactionEvents = 0;
	let workingSetEvictions = 0;
	let sessionForkEvents = 0;
	let replayMismatchBreaks = 0;

	const upsertRole = (entry: RoleCacheBreakdown): void => {
		const existing = roleMap.get(entry.role);
		if (!existing) {
			roleMap.set(entry.role, {
				...entry,
				verdicts: { ...entry.verdicts },
			});
			return;
		}
		addVerdicts(existing.verdicts, entry.verdicts);
		existing.cacheRead += entry.cacheRead;
		existing.cacheWrite += entry.cacheWrite;
		existing.uncachedPrefill += entry.uncachedPrefill;
		existing.rePrefilled += entry.rePrefilled;
		existing.breakUsd += entry.breakUsd;
		existing.breakCount += entry.breakCount;
		existing.incomplete = existing.incomplete || entry.incomplete;
	};

	for (const sessionId of sessionIds) {
		const source = loadSessionTelemetrySource(stateDir, sessionId);
		if (!source) continue;

		const report = cacheReport(source);
		const analysis = analyze(source);

		// Count journal lifecycle / research records directly.
		const prefixCapturedSections = new Set<string>();
		let sessionFoldEvictions = 0;
		let sessionPrunedEvictions = 0;
		for (const record of source.journal.records) {
			if (record.k === "prompt.prefix_captured") {
				prefixCapturedRecords += 1;
				const data = record.data as { blocks?: ReadonlyArray<{ kind?: string; id?: string }> };
				if (Array.isArray(data.blocks)) {
					for (const b of data.blocks) {
						if (typeof b.kind === "string" && b.kind.length > 0) prefixCapturedSections.add(b.kind);
						if (typeof b.id === "string" && b.id.length > 0) prefixCapturedSections.add(b.id);
					}
				}
			} else if (record.k === "compaction.settled") {
				compactionEvents += 1;
			} else if (record.k === "session.forked") {
				sessionForkEvents += 1;
			} else if (record.k === "context.fold") {
				const data = record.data as {
					stages?: ReadonlyArray<{ stage?: string; outcome?: string }>;
				};
				if (
					Array.isArray(data.stages) &&
					data.stages.some((s) => (s.stage === "working_set" || s.stage === "superseded") && s.outcome === "committed")
				) {
					sessionFoldEvictions += 1;
				}
			} else if (record.k === "context.pruned") {
				const data = record.data as { stage?: string; evictedItems?: number };
				if (
					(data.stage === "working_set" || data.stage === "superseded") &&
					(data.evictedItems === undefined || data.evictedItems > 0)
				) {
					sessionPrunedEvictions += 1;
				}
			}
		}
		workingSetEvictions += sessionFoldEvictions > 0 ? sessionFoldEvictions : sessionPrunedEvictions;

		// Also inspect session attempts for prompt tokens, USD, TTFT, and API call counts.
		const sessionPromptSum = unpackFactOrSum(attemptsSum(analysis.attempts, "prompt"));
		promptTokens = mergeQuantity(promptTokens, {
			...sessionPromptSum,
			display: String(sessionPromptSum.value),
		});
		const sessionUsdSum = unpackFactOrSum(attemptsSum(analysis.attempts, "usd"));
		totalUsd += sessionUsdSum.value;
		if (sessionUsdSum.incomplete) totalUsdIncomplete = true;

		const sessionApiCalls = unpackFactOrSum(attemptsSum(analysis.attempts, "apiCalls"));
		apiCalls += sessionApiCalls.value;
		const sessionIncomplete = unpackFactOrSum(attemptsSum(analysis.attempts, "incomplete"));
		incompleteCalls += sessionIncomplete.value;

		for (const attempt of analysis.attempts) {
			seenAttemptIds.add(attempt.started.attemptId);
			const ttft = attemptFact(attempt, "ttft");
			if (ttft.kind === "measured" || ttft.kind === "estimated") {
				ttftSamples.push(ttft.value);
			}
		}

		// Accumulate cacheRead / cacheWrite / uncachedPrefill across own + workers.
		cachedTokens = mergeQuantity(cachedTokens, unpackQuantity(report.cacheRead));
		cacheWriteTokens = mergeQuantity(cacheWriteTokens, unpackQuantity(report.cacheWrite));
		uncachedPrefillTokens = mergeQuantity(uncachedPrefillTokens, unpackQuantity(report.uncachedPrefill));
		addVerdicts(verdicts, report.verdicts);

		if (report.replayMismatch) {
			replayMismatchBreaks += report.replayMismatch.breaks;
		}

		// Inspect EVERY `byRole` entry (main, side roles, worker).
		if (report.byRole && report.byRole.length > 0) {
			for (const roleRow of report.byRole) {
				const cr = unpackQuantity(roleRow.cacheRead);
				const cw = unpackQuantity(roleRow.cacheWrite);
				const up = unpackQuantity(roleRow.uncachedPrefill);
				const rp = unpackQuantity(roleRow.rePrefilled);
				const bu = unpackQuantity(roleRow.breakUsd);
				const roleIncomplete = cr.incomplete || cw.incomplete || up.incomplete || rp.incomplete || bu.incomplete;

				upsertRole({
					role: roleRow.role,
					verdicts: roleRow.verdicts,
					cacheRead: cr.value,
					cacheWrite: cw.value,
					uncachedPrefill: up.value,
					rePrefilled: rp.value,
					breakUsd: bu.value,
					breakCount: roleRow.breakCount,
					incomplete: roleIncomplete,
				});

				if (roleRow.role === "main") {
					rePrefilledMain += rp.value;
					breakUsdMain += bu.value;
				} else if (roleRow.role === "worker") {
					// Worker totals are accounted below from `report.workers` so we never double count.
				} else {
					rePrefilledSide += rp.value;
					breakUsdSide += bu.value;
				}
				if (rp.incomplete) rePrefilledIncomplete = true;
				if (bu.incomplete) breakUsdIncomplete = true;
			}
		} else {
			// Fallback when byRole is absent: attribute own report to main.
			const rp = unpackQuantity(report.rePrefilled);
			const bu = unpackQuantity(report.breakUsd);
			rePrefilledMain += rp.value;
			breakUsdMain += bu.value;
			if (rp.incomplete) rePrefilledIncomplete = true;
			if (bu.incomplete) breakUsdIncomplete = true;
		}

		// Inspect `report.workers` and every referenced run in `analysis.runs`.
		if (report.workers) {
			workerRunsTotal += report.workers.runs;
			workerRunsMeasured += report.workers.measuredRuns;
			workerRunsUnmeasurable += report.workers.unmeasurableRuns;
			addVerdicts(verdicts, report.workers.verdicts);

			const wCr = unpackQuantity(report.workers.cacheRead);
			const wCw = unpackQuantity(report.workers.cacheWrite);
			const wUp = unpackQuantity(report.workers.uncachedPrefill);
			const wRp = unpackQuantity(report.workers.rePrefilled);
			const wBu = unpackQuantity(report.workers.breakUsd);

			cachedTokens = mergeQuantity(cachedTokens, wCr);
			cacheWriteTokens = mergeQuantity(cacheWriteTokens, wCw);
			uncachedPrefillTokens = mergeQuantity(uncachedPrefillTokens, wUp);
			rePrefilledWorkers += wRp.value;
			breakUsdWorkers += wBu.value;
			if (wRp.incomplete || report.workers.unmeasurableRuns > 0) rePrefilledIncomplete = true;
			if (wBu.incomplete || report.workers.unmeasurableRuns > 0) breakUsdIncomplete = true;

			for (const b of report.workers.breaks) {
				const sec =
					b.firstDivergentSection.fact.kind === "measured" || b.firstDivergentSection.fact.kind === "estimated"
						? String(b.firstDivergentSection.fact.value ?? "unknown")
						: b.firstDivergentSection.display || "unknown";
				const prev = divergentCounts.get(sec) ?? { count: 0, prefixCapturedMatched: false };
				prev.count += 1;
				divergentCounts.set(sec, prev);
			}
		}

		for (const [runId, run] of analysis.runs) {
			referencedRunIds.add(runId);
			const runPrompt = unpackFactOrSum(attemptsSum(run.attempts, "prompt"));
			promptTokens = mergeQuantity(promptTokens, { ...runPrompt, display: String(runPrompt.value) });
			const runUsd = unpackFactOrSum(attemptsSum(run.attempts, "usd"));
			totalUsd += runUsd.value;
			if (runUsd.incomplete) totalUsdIncomplete = true;
			apiCalls += unpackFactOrSum(attemptsSum(run.attempts, "apiCalls")).value;
			incompleteCalls += unpackFactOrSum(attemptsSum(run.attempts, "incomplete")).value;
			for (const attempt of run.attempts) {
				seenAttemptIds.add(attempt.started.attemptId);
				const ttft = attemptFact(attempt, "ttft");
				if (ttft.kind === "measured" || ttft.kind === "estimated") {
					ttftSamples.push(ttft.value);
				}
			}
		}

		// Record top divergent sections from session breaks, cross-referenced with prompt.prefix_captured.
		for (const b of report.breaks) {
			const rawSec =
				b.firstDivergentSection.fact.kind === "measured" || b.firstDivergentSection.fact.kind === "estimated"
					? String(b.firstDivergentSection.fact.value ?? "unknown")
					: b.firstDivergentSection.display || "unknown";
			const sec = rawSec.length > 0 ? rawSec : "unknown";
			const matched =
				prefixCapturedRecords > 0 &&
				(prefixCapturedSections.has(sec) || [...prefixCapturedSections].some((k) => sec.includes(k) || k.includes(sec)));
			const prev = divergentCounts.get(sec) ?? { count: 0, prefixCapturedMatched: false };
			prev.count += 1;
			prev.prefixCapturedMatched = prev.prefixCapturedMatched || matched;
			divergentCounts.set(sec, prev);
		}
	}

	// Pick up any standalone worker runs in stateDir not already linked to a session.
	// Skip headless `pancode run` mirrors whose attempts were already counted in session journals.
	for (const runId of listRunTelemetryIds(stateDir)) {
		if (referencedRunIds.has(runId)) continue;
		const runSource = loadRunCallsTelemetrySource(stateDir, runId);
		if (!runSource.present) continue;
		const runAnalysis = analyzeRun(runId, runSource);
		if (
			runAnalysis.attempts.length > 0 &&
			runAnalysis.attempts.every((attempt) => seenAttemptIds.has(attempt.started.attemptId))
		) {
			continue;
		}
		for (const attempt of runAnalysis.attempts) {
			seenAttemptIds.add(attempt.started.attemptId);
			const ttft = attemptFact(attempt, "ttft");
			if (ttft.kind === "measured" || ttft.kind === "estimated") {
				ttftSamples.push(ttft.value);
			}
		}
		const runPrompt = unpackFactOrSum(attemptsSum(runAnalysis.attempts, "prompt"));
		promptTokens = mergeQuantity(promptTokens, { ...runPrompt, display: String(runPrompt.value) });
		const runUsd = unpackFactOrSum(attemptsSum(runAnalysis.attempts, "usd"));
		totalUsd += runUsd.value;
		if (runUsd.incomplete) totalUsdIncomplete = true;
		apiCalls += unpackFactOrSum(attemptsSum(runAnalysis.attempts, "apiCalls")).value;
		incompleteCalls += unpackFactOrSum(attemptsSum(runAnalysis.attempts, "incomplete")).value;

		const rr = runCacheReport(runId, runSource);
		workerRunsTotal += 1;
		if (rr.measurable) workerRunsMeasured += 1;
		else workerRunsUnmeasurable += 1;
		addVerdicts(verdicts, rr.verdicts);
		const wCr = unpackQuantity(rr.cacheRead);
		const wCw = unpackQuantity(rr.cacheWrite);
		const wUp = unpackQuantity(rr.uncachedPrefill);
		const wRp = unpackQuantity(rr.rePrefilled);
		const wBu = unpackQuantity(rr.breakUsd);
		cachedTokens = mergeQuantity(cachedTokens, wCr);
		cacheWriteTokens = mergeQuantity(cacheWriteTokens, wCw);
		uncachedPrefillTokens = mergeQuantity(uncachedPrefillTokens, wUp);
		rePrefilledWorkers += wRp.value;
		breakUsdWorkers += wBu.value;
		if (wRp.incomplete || !rr.measurable) rePrefilledIncomplete = true;
		if (wBu.incomplete || !rr.measurable) breakUsdIncomplete = true;

		const roleIncomplete =
			wCr.incomplete || wCw.incomplete || wUp.incomplete || wRp.incomplete || wBu.incomplete || !rr.measurable;
		upsertRole({
			role: "worker",
			verdicts: rr.verdicts,
			cacheRead: wCr.value,
			cacheWrite: wCw.value,
			uncachedPrefill: wUp.value,
			rePrefilled: wRp.value,
			breakUsd: wBu.value,
			breakCount: rr.breaks.length,
			incomplete: roleIncomplete,
		});

		for (const b of rr.breaks) {
			const rawSec =
				b.firstDivergentSection.fact.kind === "measured" || b.firstDivergentSection.fact.kind === "estimated"
					? String(b.firstDivergentSection.fact.value ?? "unknown")
					: b.firstDivergentSection.display || "unknown";
			const sec = rawSec.length > 0 ? rawSec : "unknown";
			const prev = divergentCounts.get(sec) ?? { count: 0, prefixCapturedMatched: false };
			prev.count += 1;
			divergentCounts.set(sec, prev);
		}
	}

	// Prompt tokens = cacheRead + uncachedPrefill (uncachedPrefill already includes cacheWrite).
	// Reconcile so cachedTokens <= promptTokens ALWAYS holds and cacheReadRatio is strictly in [0, 100].
	const derivedPromptTotal = cachedTokens.value + uncachedPrefillTokens.value;
	if (derivedPromptTotal > promptTokens.value) {
		promptTokens = {
			...promptTokens,
			value: derivedPromptTotal,
			display: String(derivedPromptTotal),
			incomplete: promptTokens.incomplete || cachedTokens.incomplete || uncachedPrefillTokens.incomplete,
		};
	}
	const promptTotal = promptTokens.value > 0 ? promptTokens.value : derivedPromptTotal;
	const cacheReadRatioValue =
		promptTotal > 0 ? Math.min(100, Math.max(0, round2((cachedTokens.value / promptTotal) * 100))) : 0;
	const cacheReadRatioIncomplete = promptTokens.incomplete || cachedTokens.incomplete || incompleteCalls > 0;

	const topDivergentSections: DivergentSectionCount[] = [...divergentCounts.entries()]
		.map(([section, info]) => ({
			section,
			count: info.count,
			prefixCapturedMatched: info.prefixCapturedMatched,
		}))
		.sort((a, b) => b.count - a.count || a.section.localeCompare(b.section))
		.slice(0, 10);

	return {
		promptTokens,
		cachedTokens,
		cacheWriteTokens,
		uncachedPrefillTokens,
		cacheReadRatio: {
			value: cacheReadRatioValue,
			display: `${cacheReadRatioValue.toFixed(1)}%`,
			incomplete: cacheReadRatioIncomplete,
		},
		rePrefilledTokens: {
			main: round2(rePrefilledMain),
			workers: round2(rePrefilledWorkers),
			side: round2(rePrefilledSide),
			total: round2(rePrefilledMain + rePrefilledWorkers + rePrefilledSide),
			incomplete: rePrefilledIncomplete || incompleteCalls > 0,
		},
		breakUsd: {
			main: round4(breakUsdMain),
			workers: round4(breakUsdWorkers),
			side: round4(breakUsdSide),
			total: round4(breakUsdMain + breakUsdWorkers + breakUsdSide),
			incomplete: breakUsdIncomplete || incompleteCalls > 0,
		},
		totalUsd: round4(totalUsd),
		totalUsdIncomplete,
		ttftMs: {
			p50: percentile(ttftSamples, 50),
			p95: percentile(ttftSamples, 95),
			samples: ttftSamples.length,
		},
		verdicts,
		topDivergentSections,
		byRole: [...roleMap.values()].sort((a, b) => a.role.localeCompare(b.role)),
		workerRuns: {
			total: workerRunsTotal,
			measured: workerRunsMeasured,
			unmeasurable: workerRunsUnmeasurable,
		},
		apiCalls,
		incompleteCalls,
		prefixCapturedRecords,
		compactionEvents,
		workingSetEvictions,
		sessionForkEvents,
		replayMismatchBreaks,
	};
}
