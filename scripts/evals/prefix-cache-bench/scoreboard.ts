// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * Scoreboard aggregation, Markdown/JSON writers, and `--compare` sprint judge.
 *
 * Implements:
 * - Multi-run aggregation (N>=3): median, IQR, min/max spread, derived noise band.
 * - `runs.jsonl`, `scoreboard.json`, `scoreboard.md` artifacts + stdout Markdown table.
 * - `--compare <baseline.json> <candidate.json>`:
 *   - Hard Oracle Gate: zero oracle regressions / failures -> REVERT (exit 1).
 *   - Hard Guardrail Gate: no cell worsens beyond noise band on breakUsd, cacheReadRatio, or ttftP95Ms -> REVERT (exit 1).
 *   - Primary Improvement Gate: aggregate rePrefilledTokens decreases strictly beyond noise band -> KEEP (exit 0),
 *     within noise band -> INCONCLUSIVE (exit 2), worsens beyond noise band -> REVERT (exit 1).
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NOISE_BAND_FORMULA, round2, round4, summarizeNullableSeries, summarizeSeries } from "./stats.js";
import type {
	BenchMode,
	BenchRunRecord,
	BenchScale,
	CacheVerdictCounts,
	CellComparison,
	CompareResult,
	DivergentSectionCount,
	RunStatus,
	ScenarioId,
	ScoreboardCell,
	ScoreboardJson,
	ScoreboardMetadata,
} from "./types.js";
import { BENCH_SCHEMA_VERSION } from "./types.js";

function emptyVerdicts(): CacheVerdictCounts {
	return { hot: 0, partial: 0, cold: 0, small: 0, unknown: 0 };
}

export function buildScoreboard(input: {
	runs: readonly BenchRunRecord[];
	gitSha: string;
	command: string[];
	mode: BenchMode;
	scale: BenchScale;
	runsPerCell: number;
	metadata: ScoreboardMetadata;
}): ScoreboardJson {
	const grouped = new Map<string, BenchRunRecord[]>();
	for (const run of input.runs) {
		const key = `${run.route}\u0000${run.scenario}`;
		const list = grouped.get(key) ?? [];
		list.push(run);
		grouped.set(key, list);
	}

	const isLive = input.mode === "live";
	const cells: ScoreboardCell[] = [];

	for (const list of grouped.values()) {
		const first = list[0];
		if (!first) continue;

		const completed = list.filter((r) => r.status === "completed" && r.metrics !== null);
		const failed = list.filter((r) => r.status === "failed" || (r.status === "completed" && r.metrics === null));
		const skipped = list.filter((r) => r.status !== "completed" && r.status !== "failed");
		const skipStatuses = [...new Set(skipped.map((r) => r.status))] as RunStatus[];

		const executableRuns = completed.length + failed.length;
		const oraclePassCount = completed.filter((r) => r.oracle.passed).length;
		const oraclePassRate = executableRuns > 0 ? round4(oraclePassCount / executableRuns) : null;

		const promptSeries = completed.map((r) => r.metrics?.promptTokens.value ?? 0);
		const cachedSeries = completed.map((r) => r.metrics?.cachedTokens.value ?? 0);
		const ratioSeries = completed.map((r) => r.metrics?.cacheReadRatio.value ?? 0);
		const reTotalSeries = completed.map((r) => r.metrics?.rePrefilledTokens.total ?? 0);
		const reMainSeries = completed.map((r) => r.metrics?.rePrefilledTokens.main ?? 0);
		const reWorkersSeries = completed.map((r) => r.metrics?.rePrefilledTokens.workers ?? 0);
		const reSideSeries = completed.map((r) => r.metrics?.rePrefilledTokens.side ?? 0);
		const breakUsdSeries = completed.map((r) => r.metrics?.breakUsd.total ?? 0);
		const ttftP50Series = completed.map((r) => r.metrics?.ttftMs.p50 ?? null);
		const ttftP95Series = completed.map((r) => r.metrics?.ttftMs.p95 ?? null);

		const verdictsTotal = emptyVerdicts();
		const divMap = new Map<string, { count: number; prefixCapturedMatched: boolean }>();
		let incompleteRuns = 0;
		const notesSet = new Set<string>();

		for (const run of list) {
			for (const note of run.notes) notesSet.add(note);
			if (run.skipReason) notesSet.add(`${run.status}: ${run.skipReason}`);
			if (!run.metrics) continue;
			verdictsTotal.hot += run.metrics.verdicts.hot;
			verdictsTotal.partial += run.metrics.verdicts.partial;
			verdictsTotal.cold += run.metrics.verdicts.cold;
			verdictsTotal.small += run.metrics.verdicts.small;
			verdictsTotal.unknown += run.metrics.verdicts.unknown;

			if (
				run.metrics.rePrefilledTokens.incomplete ||
				run.metrics.breakUsd.incomplete ||
				run.metrics.cacheReadRatio.incomplete ||
				run.metrics.incompleteCalls > 0
			) {
				incompleteRuns += 1;
			}
			for (const d of run.metrics.topDivergentSections) {
				const prev = divMap.get(d.section) ?? { count: 0, prefixCapturedMatched: false };
				prev.count += d.count;
				prev.prefixCapturedMatched = prev.prefixCapturedMatched || d.prefixCapturedMatched;
				divMap.set(d.section, prev);
			}
		}

		const topDivergentSections: DivergentSectionCount[] = [...divMap.entries()]
			.map(([section, info]) => ({
				section,
				count: info.count,
				prefixCapturedMatched: info.prefixCapturedMatched,
			}))
			.sort((a, b) => b.count - a.count || a.section.localeCompare(b.section))
			.slice(0, 5);

		cells.push({
			route: first.route,
			scenario: first.scenario,
			runs: list.length,
			completedRuns: completed.length,
			failedRuns: failed.length,
			executableRuns,
			skippedRuns: skipped.length,
			skipStatuses,
			oraclePassCount,
			oraclePassRate,
			stats: {
				promptTokens: summarizeSeries(promptSeries),
				cachedTokens: summarizeSeries(cachedSeries),
				cacheReadRatio: summarizeSeries(ratioSeries, { minFloor: 0.5, alwaysApplyFloor: isLive }),
				rePrefilledTokens: {
					total: summarizeSeries(reTotalSeries, { minFloor: 1024, alwaysApplyFloor: isLive }),
					main: summarizeSeries(reMainSeries, { minFloor: 1024, alwaysApplyFloor: isLive }),
					workers: summarizeSeries(reWorkersSeries, { minFloor: 1024, alwaysApplyFloor: isLive }),
					side: summarizeSeries(reSideSeries, { minFloor: 1024, alwaysApplyFloor: isLive }),
				},
				breakUsd: summarizeSeries(breakUsdSeries, { minFloor: 0.001, alwaysApplyFloor: isLive }),
				ttftP50Ms: summarizeNullableSeries(ttftP50Series),
				ttftP95Ms: summarizeNullableSeries(ttftP95Series),
			},
			verdictsTotal,
			topDivergentSections,
			incompleteRuns,
			notes: [...notesSet],
		});
	}

	cells.sort((a, b) => a.route.localeCompare(b.route) || a.scenario.localeCompare(b.scenario));

	const activeCells = cells.filter((c) => c.completedRuns > 0);
	const rePrefilledTokensTotal = round2(activeCells.reduce((acc, c) => acc + c.stats.rePrefilledTokens.total.median, 0));
	const breakUsdTotal = round4(activeCells.reduce((acc, c) => acc + c.stats.breakUsd.median, 0));
	const meanCacheReadRatio =
		activeCells.length > 0
			? round2(activeCells.reduce((acc, c) => acc + c.stats.cacheReadRatio.median, 0) / activeCells.length)
			: 0;
	const oraclePassedRuns = cells.reduce((acc, c) => acc + c.oraclePassCount, 0);
	const oracleExecutableRuns = cells.reduce((acc, c) => acc + c.executableRuns, 0);
	const oraclePassRate = oracleExecutableRuns > 0 ? round4(oraclePassedRuns / oracleExecutableRuns) : null;

	// Aggregate noise band combines cell bands in quadrature (L2 norm) so independent noise does not over-inflate.
	const aggReBand = round2(
		Math.sqrt(
			activeCells.reduce((acc, c) => {
				const b = c.stats.rePrefilledTokens.total.noiseBand ?? 0;
				return acc + b * b;
			}, 0),
		),
	);
	const aggBreakUsdBand = round4(
		Math.sqrt(
			activeCells.reduce((acc, c) => {
				const b = c.stats.breakUsd.noiseBand ?? 0;
				return acc + b * b;
			}, 0),
		),
	);
	const aggRatioBand = round2(
		activeCells.length > 0
			? Math.sqrt(
					activeCells.reduce((acc, c) => {
						const b = c.stats.cacheReadRatio.noiseBand ?? 0;
						return acc + b * b;
					}, 0),
				) / activeCells.length
			: 0,
	);

	return {
		schemaVersion: BENCH_SCHEMA_VERSION,
		generatedAt: new Date().toISOString(),
		gitSha: input.gitSha,
		command: input.command,
		mode: input.mode,
		scale: input.scale,
		runsPerCell: input.runsPerCell,
		metadata: {
			...input.metadata,
			noiseBandFormula: NOISE_BAND_FORMULA,
		},
		cells,
		aggregate: {
			rePrefilledTokensTotal,
			breakUsdTotal,
			meanCacheReadRatio,
			oraclePassRate,
			oraclePassedRuns,
			oracleExecutableRuns,
			noiseBand: {
				rePrefilledTokens: aggReBand,
				breakUsd: aggBreakUsdBand,
				cacheReadRatio: aggRatioBand,
			},
		},
	};
}

function fmtInt(n: number): string {
	return Math.round(n).toLocaleString("en-US");
}

function fmtUsd(n: number): string {
	return `$${n.toFixed(4)}`;
}

function fmtTtft(p50: number | null, p95: number | null): string {
	if (p50 === null && p95 === null) return "n/a";
	return `${p50 !== null ? Math.round(p50) : "-"} / ${p95 !== null ? Math.round(p95) : "-"}`;
}

export function renderScoreboardMarkdown(board: ScoreboardJson): string {
	const lines: string[] = [];
	lines.push("# Prefix-Cache Replay Benchmark Scoreboard");
	lines.push("");
	lines.push(
		`- **Mode:** \`${board.mode}\` | **Scale:** \`${board.scale}\` | **Runs/cell:** \`${board.runsPerCell}\` | **Git SHA:** \`${board.gitSha}\``,
	);
	lines.push(`- **Generated:** ${board.generatedAt}`);
	lines.push(`- **Command:** \`${board.command.join(" ")}\``);
	if (board.metadata.fixtureHonestyNotice) {
		lines.push(`- **Fixture Scope:** ${board.metadata.fixtureHonestyNotice}`);
	}
	lines.push(`- **Noise Band Rule:** ${board.metadata.noiseBandFormula}`);
	lines.push("");
	lines.push(
		"| Route | Scen | Oracle | Prompt | Cached | Cache Read % | Re-Prefilled (M/W/S/Tot) | Break $ | TTFT p50/p95 ms | Verdicts (H/P/C/S/U) | Top Divergence | Spread / Noise Band |",
	);
	lines.push("| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | --- |");

	for (const cell of board.cells) {
		const oracleText =
			cell.executableRuns === 0 && cell.skippedRuns > 0
				? cell.skipStatuses.join(",")
				: cell.executableRuns === 0
					? "n/a"
					: `${cell.oraclePassCount}/${cell.executableRuns}${cell.incompleteRuns > 0 ? " (!inc)" : ""}`;
		const reM = fmtInt(cell.stats.rePrefilledTokens.main.median);
		const reW = fmtInt(cell.stats.rePrefilledTokens.workers.median);
		const reS = fmtInt(cell.stats.rePrefilledTokens.side.median);
		const reT = fmtInt(cell.stats.rePrefilledTokens.total.median);
		const v = cell.verdictsTotal;
		const verdictsText = `${v.hot}/${v.partial}/${v.cold}/${v.small}/${v.unknown}`;
		const topDiv =
			cell.topDivergentSections.length > 0
				? cell.topDivergentSections
						.slice(0, 2)
						.map((d) => `${d.section}(${d.count})`)
						.join(", ")
				: "-";
		const nb = cell.stats.rePrefilledTokens.total.noiseBand;
		const spreadText =
			nb === null
				? `spread=${fmtInt(cell.stats.rePrefilledTokens.total.spread)} (N<3)`
				: `IQR=${fmtInt(cell.stats.rePrefilledTokens.total.iqr)}, spr=${fmtInt(cell.stats.rePrefilledTokens.total.spread)}, band=±${fmtInt(nb)}`;

		lines.push(
			`| \`${cell.route}\` | ${cell.scenario} | ${oracleText} | ${fmtInt(cell.stats.promptTokens.median)} | ${fmtInt(cell.stats.cachedTokens.median)} | ${cell.stats.cacheReadRatio.median.toFixed(1)}% | ${reM}/${reW}/${reS}/${reT} | ${fmtUsd(cell.stats.breakUsd.median)} | ${fmtTtft(cell.stats.ttftP50Ms?.median ?? null, cell.stats.ttftP95Ms?.median ?? null)} | ${verdictsText} | ${topDiv} | ${spreadText} |`,
		);
	}

	lines.push("");
	lines.push("## Aggregate Summary");
	lines.push("");
	lines.push(
		`- **Total Re-Prefilled Tokens (median sum):** ${fmtInt(board.aggregate.rePrefilledTokensTotal)} (noise band ±${fmtInt(board.aggregate.noiseBand.rePrefilledTokens)})`,
	);
	lines.push(
		`- **Total Break USD (median sum):** ${fmtUsd(board.aggregate.breakUsdTotal)} (noise band ±${fmtUsd(board.aggregate.noiseBand.breakUsd)})`,
	);
	lines.push(`- **Mean Cache Read Ratio:** ${board.aggregate.meanCacheReadRatio.toFixed(1)}%`);
	const aggOracleText =
		board.aggregate.oracleExecutableRuns === 0 || board.aggregate.oraclePassRate === null
			? "n/a"
			: `${(board.aggregate.oraclePassRate * 100).toFixed(1)}% (${board.aggregate.oraclePassedRuns}/${board.aggregate.oracleExecutableRuns})`;
	lines.push(`- **Oracle Pass Rate:** ${aggOracleText}`);
	lines.push(
		`- **Cumulative Settled Spend:** ${fmtUsd(board.metadata.cumulativeSpentUsd)}${board.metadata.spendCapUsd !== undefined ? ` / cap ${fmtUsd(board.metadata.spendCapUsd)}` : ""}`,
	);
	if (board.metadata.unpricedRoutesWarned.length > 0) {
		lines.push(
			`- **Unpriced / Seat-Billed Routes Warning:** ${board.metadata.unpricedRoutesWarned.join(", ")} (USD spend cap cannot bound unpriced/nAIU routes).`,
		);
	}

	const notedCells = board.cells.filter((c) => c.notes.length > 0);
	if (notedCells.length > 0) {
		lines.push("");
		lines.push("## Cell Notes");
		lines.push("");
		for (const c of notedCells) {
			lines.push(`- \`${c.route}\` / **${c.scenario}**: ${c.notes.join("; ")}`);
		}
	}

	lines.push("");
	return lines.join("\n");
}

export function writeScoreboardArtifacts(
	outDir: string,
	runs: readonly BenchRunRecord[],
	board: ScoreboardJson,
	markdown: string,
): { runsPath: string; jsonPath: string; mdPath: string } {
	mkdirSync(outDir, { recursive: true, mode: 0o700 });
	const runsPath = join(outDir, "runs.jsonl");
	const jsonPath = join(outDir, "scoreboard.json");
	const mdPath = join(outDir, "scoreboard.md");
	const jsonl = runs.map((r) => JSON.stringify(r)).join("\n") + (runs.length > 0 ? "\n" : "");
	writeFileSync(runsPath, jsonl, "utf8");
	writeFileSync(jsonPath, `${JSON.stringify(board, null, 2)}\n`, "utf8");
	writeFileSync(mdPath, markdown, "utf8");
	return { runsPath, jsonPath, mdPath };
}

export function loadScoreboardJson(filePath: string): ScoreboardJson {
	const raw = readFileSync(filePath, "utf8");
	const parsed = JSON.parse(raw) as Partial<ScoreboardJson>;
	if (parsed.schemaVersion !== BENCH_SCHEMA_VERSION || !Array.isArray(parsed.cells) || !parsed.aggregate) {
		throw new Error(
			`Invalid or incompatible scoreboard schema in ${filePath} (expected schemaVersion=${BENCH_SCHEMA_VERSION}).`,
		);
	}
	return parsed as ScoreboardJson;
}

const FIXTURE_RE_PREFILL_MIN_NOISE_FLOOR = 32;
const LIVE_TTFT_P95_MIN_FLOOR_MS = 50;

/**
 * Compare baseline vs candidate scoreboards and enforce the sprint KEEP / REVERT / INCONCLUSIVE rule.
 */
export function compareScoreboards(baseline: ScoreboardJson, candidate: ScoreboardJson): CompareResult {
	const baseMap = new Map<string, ScoreboardCell>();
	for (const cell of baseline.cells) baseMap.set(`${cell.route}\u0000${cell.scenario}`, cell);

	const candMap = new Map<string, ScoreboardCell>();
	for (const cell of candidate.cells) candMap.set(`${cell.route}\u0000${cell.scenario}`, cell);

	const cellComparisons: CellComparison[] = [];
	const reasons: string[] = [];
	let anyOracleFailure = false;
	let anyGuardrailBreach = false;

	let baseReTotal = 0;
	let candReTotal = 0;
	let baseBreakTotal = 0;
	let candBreakTotal = 0;
	let baseRatioSum = 0;
	let candRatioSum = 0;
	let aggBandSq = 0;

	// Check every candidate cell for oracle failures (even if unmatched or all runs failed).
	for (const cand of candidate.cells) {
		const candExec = cand.executableRuns ?? cand.completedRuns;
		if (candExec > 0 && (cand.oraclePassRate === null || cand.oraclePassRate < 1)) {
			anyOracleFailure = true;
			reasons.push(`Oracle failure in candidate cell ${cand.route}/${cand.scenario}: passRate=${cand.oraclePassRate}`);
		}
	}

	for (const [key, base] of baseMap) {
		const cand = candMap.get(key);
		if (!cand) continue;
		if (base.completedRuns === 0 && cand.completedRuns === 0) continue;

		const reDelta = round2(cand.stats.rePrefilledTokens.total.median - base.stats.rePrefilledTokens.total.median);
		const reMainDelta = round2(cand.stats.rePrefilledTokens.main.median - base.stats.rePrefilledTokens.main.median);
		const reWorkersDelta = round2(
			cand.stats.rePrefilledTokens.workers.median - base.stats.rePrefilledTokens.workers.median,
		);
		const reSideDelta = round2(cand.stats.rePrefilledTokens.side.median - base.stats.rePrefilledTokens.side.median);
		const breakUsdDelta = round4(cand.stats.breakUsd.median - base.stats.breakUsd.median);
		const ratioDeltaPp = round2(cand.stats.cacheReadRatio.median - base.stats.cacheReadRatio.median);

		const ttftP50DeltaMs =
			base.stats.ttftP50Ms && cand.stats.ttftP50Ms
				? round2(cand.stats.ttftP50Ms.median - base.stats.ttftP50Ms.median)
				: null;
		const ttftP95DeltaMs =
			base.stats.ttftP95Ms && cand.stats.ttftP95Ms
				? round2(cand.stats.ttftP95Ms.median - base.stats.ttftP95Ms.median)
				: null;

		const oraclePassDelta = cand.oraclePassCount - base.oraclePassCount;
		const baseRate = base.oraclePassRate ?? 1;
		const candRate = cand.oraclePassRate ?? 0;
		const oracleRegressed = candRate < baseRate || candRate < 1;

		const rawReBand = base.stats.rePrefilledTokens.total.noiseBand ?? 0;
		const reBand = baseline.mode === "fixture" ? Math.max(FIXTURE_RE_PREFILL_MIN_NOISE_FLOOR, rawReBand) : rawReBand;
		const breakBand = base.stats.breakUsd.noiseBand ?? 0;
		const ratioBand = base.stats.cacheReadRatio.noiseBand ?? 0;
		const ttftP95Band = base.stats.ttftP95Ms?.noiseBand ?? 0;

		const guardrailBreaches: string[] = [];
		if (reDelta > reBand) {
			guardrailBreaches.push(`rePrefilledTokens worsened by +${reDelta} (band ±${reBand})`);
		}
		if (breakUsdDelta > breakBand) {
			guardrailBreaches.push(`breakUsd worsened by +$${breakUsdDelta.toFixed(4)} (band ±$${breakBand.toFixed(4)})`);
		}
		if (ratioDeltaPp < -ratioBand) {
			guardrailBreaches.push(`cacheReadRatio dropped by ${ratioDeltaPp}pp (band ±${ratioBand}pp)`);
		}
		// Loopback mock TTFT jitters with OS scheduling; report deltas in fixture mode but gate only in live mode.
		if (baseline.mode === "live" && ttftP95DeltaMs !== null && base.stats.ttftP95Ms) {
			const allowedTtft = Math.max(LIVE_TTFT_P95_MIN_FLOOR_MS, 0.1 * base.stats.ttftP95Ms.median, ttftP95Band);
			if (ttftP95DeltaMs > allowedTtft) {
				guardrailBreaches.push(`ttftP95Ms regressed by +${ttftP95DeltaMs}ms (limit +${round2(allowedTtft)}ms)`);
			}
		}

		if (guardrailBreaches.length > 0) {
			anyGuardrailBreach = true;
			reasons.push(`Guardrail breach on ${base.route}/${base.scenario}: ${guardrailBreaches.join("; ")}`);
		}

		baseReTotal += base.stats.rePrefilledTokens.total.median;
		candReTotal += cand.stats.rePrefilledTokens.total.median;
		baseBreakTotal += base.stats.breakUsd.median;
		candBreakTotal += cand.stats.breakUsd.median;
		baseRatioSum += base.stats.cacheReadRatio.median;
		candRatioSum += cand.stats.cacheReadRatio.median;
		aggBandSq += reBand * reBand;

		cellComparisons.push({
			route: base.route,
			scenario: base.scenario as ScenarioId,
			rePrefilledDelta: reDelta,
			rePrefilledMainDelta: reMainDelta,
			rePrefilledWorkersDelta: reWorkersDelta,
			rePrefilledSideDelta: reSideDelta,
			breakUsdDelta,
			cacheReadRatioDeltaPp: ratioDeltaPp,
			ttftP50DeltaMs,
			ttftP95DeltaMs,
			oraclePassDelta,
			oracleRegressed,
			guardrailBreaches,
			rePrefilledNoiseBand: reBand,
		});
	}

	const matched = cellComparisons.length;
	const aggReDelta = round2(candReTotal - baseReTotal);
	const aggReBand = round2(Math.sqrt(aggBandSq));
	const aggBreakDelta = round4(candBreakTotal - baseBreakTotal);
	const baseMeanRatio = matched > 0 ? round2(baseRatioSum / matched) : 0;
	const candMeanRatio = matched > 0 ? round2(candRatioSum / matched) : 0;
	const ratioDeltaPp = round2(candMeanRatio - baseMeanRatio);

	let verdict: CompareResult["verdict"];
	let exitCode: CompareResult["exitCode"];

	if (anyOracleFailure || anyGuardrailBreach) {
		verdict = "REVERT";
		exitCode = 1;
	} else if (aggReDelta > aggReBand) {
		verdict = "REVERT";
		exitCode = 1;
		reasons.push(`Aggregate rePrefilledTokens worsened by +${aggReDelta} beyond noise band ±${aggReBand}.`);
	} else if (aggReDelta < -aggReBand) {
		verdict = "KEEP";
		exitCode = 0;
		reasons.push(
			`Aggregate rePrefilledTokens improved by ${aggReDelta} (strictly better than noise band ±${aggReBand}) with zero oracle or guardrail regressions.`,
		);
	} else {
		verdict = "INCONCLUSIVE";
		exitCode = 2;
		reasons.push(
			`Aggregate rePrefilledTokens delta (${aggReDelta}) is within noise band ±${aggReBand} with zero regressions.`,
		);
	}

	return {
		verdict,
		exitCode,
		reasons,
		matchedCells: matched,
		aggregate: {
			baselineRePrefilledTotal: round2(baseReTotal),
			candidateRePrefilledTotal: round2(candReTotal),
			rePrefilledDelta: aggReDelta,
			rePrefilledNoiseBand: aggReBand,
			baselineBreakUsdTotal: round4(baseBreakTotal),
			candidateBreakUsdTotal: round4(candBreakTotal),
			breakUsdDelta: aggBreakDelta,
			baselineMeanCacheReadRatio: baseMeanRatio,
			candidateMeanCacheReadRatio: candMeanRatio,
			cacheReadRatioDeltaPp: ratioDeltaPp,
		},
		cells: cellComparisons,
	};
}

export function renderCompareMarkdown(result: CompareResult): string {
	const lines: string[] = [];
	lines.push(`# Prefix-Cache Benchmark Comparison: **${result.verdict}**`);
	lines.push("");
	for (const r of result.reasons) {
		lines.push(`- ${r}`);
	}
	lines.push("");
	lines.push(
		`- **Aggregate Re-Prefilled Delta:** ${result.aggregate.rePrefilledDelta >= 0 ? "+" : ""}${fmtInt(result.aggregate.rePrefilledDelta)} tokens (baseline ${fmtInt(result.aggregate.baselineRePrefilledTotal)} → candidate ${fmtInt(result.aggregate.candidateRePrefilledTotal)}, noise band ±${fmtInt(result.aggregate.rePrefilledNoiseBand)})`,
	);
	lines.push(
		`- **Aggregate Break USD Delta:** ${result.aggregate.breakUsdDelta >= 0 ? "+" : ""}${fmtUsd(result.aggregate.breakUsdDelta)}`,
	);
	lines.push(
		`- **Mean Cache Read Ratio Delta:** ${result.aggregate.cacheReadRatioDeltaPp >= 0 ? "+" : ""}${result.aggregate.cacheReadRatioDeltaPp.toFixed(1)} pp`,
	);
	lines.push("");
	lines.push(
		"| Route | Scen | Re-Prefill Δ (M/W/S/Tot) | Break $ Δ | Cache Read Δ | TTFT p50/p95 Δ ms | Oracle | Guardrails |",
	);
	lines.push("| --- | --- | ---: | ---: | ---: | ---: | --- | --- |");
	for (const c of result.cells) {
		const sign = (n: number) => (n > 0 ? `+${fmtInt(n)}` : fmtInt(n));
		const ttft =
			c.ttftP50DeltaMs === null && c.ttftP95DeltaMs === null
				? "n/a"
				: `${c.ttftP50DeltaMs ?? "-"} / ${c.ttftP95DeltaMs ?? "-"}`;
		lines.push(
			`| \`${c.route}\` | ${c.scenario} | ${sign(c.rePrefilledMainDelta)}/${sign(c.rePrefilledWorkersDelta)}/${sign(c.rePrefilledSideDelta)}/${sign(c.rePrefilledDelta)} | ${c.breakUsdDelta >= 0 ? "+" : ""}${fmtUsd(c.breakUsdDelta)} | ${c.cacheReadRatioDeltaPp >= 0 ? "+" : ""}${c.cacheReadRatioDeltaPp.toFixed(1)}pp | ${ttft} | ${c.oracleRegressed ? "REGRESSED" : "ok"} | ${c.guardrailBreaches.length > 0 ? c.guardrailBreaches.join("; ") : "ok"} |`,
		);
	}
	lines.push("");
	return lines.join("\n");
}
