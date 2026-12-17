// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * Shared types and schema constants for the Phase 0.3 deterministic
 * S1–S10 prefix-cache replay benchmark and scoreboard CLI.
 */

export const BENCH_SCHEMA_VERSION = 1 as const;

export type BenchMode = "fixture" | "live";
export type BenchScale = "quick" | "full";

export const SCENARIO_IDS = ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8", "S9", "S10"] as const;
export type ScenarioId = (typeof SCENARIO_IDS)[number];

export type MockEngineKind = "anthropic" | "openai" | "openai-legacy" | "llamacpp" | "vllm" | "sglang" | "llama-swap";

export type RunStatus = "completed" | "failed" | "skipped_spend_cap" | "skipped_guard" | "skipped_unsupported";

export interface BenchCliOptions {
	mode: BenchMode;
	routes: string[];
	scenarios: ScenarioId[];
	runs: number;
	scale: BenchScale;
	outDir: string;
	seedHome?: string;
	spendCapUsd: number;
	allowLocalSwap: boolean;
	ttlWaitSec: number;
	fixtureTtlMs: number;
	fixturePrefillMsPerKtok: number;
	keepScratch: boolean;
	worktree: string;
	timeoutMs: number;
}

export interface CompareCliOptions {
	baselinePath: string;
	candidatePath: string;
	outDir?: string;
	json: boolean;
}

export interface CoverageCounts {
	measured: number;
	estimated: number;
	unknown: number;
}

export interface QuantityValue {
	value: number;
	coverage: CoverageCounts;
	display: string;
	incomplete: boolean;
}

export interface RoleSplitValues {
	main: number;
	workers: number;
	side: number;
	total: number;
	incomplete: boolean;
}

export interface CacheVerdictCounts {
	hot: number;
	partial: number;
	cold: number;
	small: number;
	unknown: number;
}

export interface DivergentSectionCount {
	section: string;
	count: number;
	prefixCapturedMatched: boolean;
}

export interface RoleCacheBreakdown {
	role: string;
	verdicts: CacheVerdictCounts;
	cacheRead: number;
	cacheWrite: number;
	uncachedPrefill: number;
	rePrefilled: number;
	breakUsd: number;
	breakCount: number;
	incomplete: boolean;
}

export interface RunTelemetryMetrics {
	promptTokens: QuantityValue;
	cachedTokens: QuantityValue;
	cacheWriteTokens: QuantityValue;
	uncachedPrefillTokens: QuantityValue;
	cacheReadRatio: {
		value: number;
		display: string;
		incomplete: boolean;
	};
	rePrefilledTokens: RoleSplitValues;
	breakUsd: RoleSplitValues;
	totalUsd: number;
	totalUsdIncomplete: boolean;
	ttftMs: {
		p50: number | null;
		p95: number | null;
		samples: number;
	};
	verdicts: CacheVerdictCounts;
	topDivergentSections: DivergentSectionCount[];
	byRole: RoleCacheBreakdown[];
	workerRuns: {
		total: number;
		measured: number;
		unmeasurable: number;
	};
	apiCalls: number;
	incompleteCalls: number;
	prefixCapturedRecords: number;
	compactionEvents: number;
	workingSetEvictions: number;
	sessionForkEvents: number;
	replayMismatchBreaks: number;
}

export interface OracleCheck {
	name: string;
	passed: boolean;
	detail: string;
}

export interface OracleResult {
	passed: boolean;
	checks: OracleCheck[];
}

export interface BenchRunRecord {
	schemaVersion: typeof BENCH_SCHEMA_VERSION;
	runId: string;
	mode: BenchMode;
	route: string;
	scenario: ScenarioId;
	scale: BenchScale;
	replicate: number;
	gitSha: string;
	startedAt: string;
	elapsedMs: number;
	sessionIds: string[];
	status: RunStatus;
	skipReason?: string;
	notes: string[];
	oracle: OracleResult;
	metrics: RunTelemetryMetrics | null;
}

export interface SeriesStats {
	count: number;
	median: number;
	q1: number;
	q3: number;
	iqr: number;
	min: number;
	max: number;
	spread: number;
	/** Derived keep/revert noise band (null if count < 3). */
	noiseBand: number | null;
}

export interface ScoreboardCell {
	route: string;
	scenario: ScenarioId;
	runs: number;
	completedRuns: number;
	failedRuns: number;
	executableRuns: number;
	skippedRuns: number;
	skipStatuses: RunStatus[];
	oraclePassCount: number;
	oraclePassRate: number | null;
	stats: {
		promptTokens: SeriesStats;
		cachedTokens: SeriesStats;
		cacheReadRatio: SeriesStats;
		rePrefilledTokens: {
			total: SeriesStats;
			main: SeriesStats;
			workers: SeriesStats;
			side: SeriesStats;
		};
		breakUsd: SeriesStats;
		ttftP50Ms: SeriesStats | null;
		ttftP95Ms: SeriesStats | null;
	};
	verdictsTotal: CacheVerdictCounts;
	topDivergentSections: DivergentSectionCount[];
	incompleteRuns: number;
	notes: string[];
}

export interface ScoreboardMetadata {
	fixtureHonestyNotice?: string;
	noiseBandFormula: string;
	spendCapUsd?: number;
	cumulativeSpentUsd: number;
	unpricedRoutesWarned: string[];
}

export interface ScoreboardJson {
	schemaVersion: typeof BENCH_SCHEMA_VERSION;
	generatedAt: string;
	gitSha: string;
	command: string[];
	mode: BenchMode;
	scale: BenchScale;
	runsPerCell: number;
	metadata: ScoreboardMetadata;
	cells: ScoreboardCell[];
	aggregate: {
		rePrefilledTokensTotal: number;
		breakUsdTotal: number;
		meanCacheReadRatio: number;
		oraclePassRate: number | null;
		oraclePassedRuns: number;
		oracleExecutableRuns: number;
		noiseBand: {
			rePrefilledTokens: number;
			breakUsd: number;
			cacheReadRatio: number;
		};
	};
}

export interface CellComparison {
	route: string;
	scenario: ScenarioId;
	rePrefilledDelta: number;
	rePrefilledMainDelta: number;
	rePrefilledWorkersDelta: number;
	rePrefilledSideDelta: number;
	breakUsdDelta: number;
	cacheReadRatioDeltaPp: number;
	ttftP50DeltaMs: number | null;
	ttftP95DeltaMs: number | null;
	oraclePassDelta: number;
	oracleRegressed: boolean;
	guardrailBreaches: string[];
	rePrefilledNoiseBand: number;
}

export type CompareVerdict = "KEEP" | "REVERT" | "INCONCLUSIVE";

export interface CompareResult {
	verdict: CompareVerdict;
	exitCode: 0 | 1 | 2;
	reasons: string[];
	matchedCells: number;
	aggregate: {
		baselineRePrefilledTotal: number;
		candidateRePrefilledTotal: number;
		rePrefilledDelta: number;
		rePrefilledNoiseBand: number;
		baselineBreakUsdTotal: number;
		candidateBreakUsdTotal: number;
		breakUsdDelta: number;
		baselineMeanCacheReadRatio: number;
		candidateMeanCacheReadRatio: number;
		cacheReadRatioDeltaPp: number;
	};
	cells: CellComparison[];
}

export interface MockRouteProfile {
	route: string;
	connectionId: string;
	modelId: string;
	engine: MockEngineKind;
	runtime: "anthropic-compat" | "openai" | "openai-compat" | "llamacpp" | "vllm" | "sglang";
	minCacheTokens: number;
	granularityTokens: number;
	pricing: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
	};
	contextWindow: number;
}
