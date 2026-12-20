// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** The read boundary every telemetry reader opens its paths through, for surfaces that report a store present (#434). */
export { withinStateRoot } from "../../core/state-boundary.js";
export {
	telemetryBundlePath,
	telemetryInstallPath,
	telemetryJournalPath,
	telemetryRunDirectory,
	telemetryRunsDirectory,
	telemetrySessionDirectory,
} from "../../core/telemetry/paths.js";
export type { AccountabilitySummary } from "./accountability.js";
export { summarizeRunAccountability } from "./accountability.js";
export type {
	AppliedCachePhysics,
	ApplyCachePhysicsInput,
	CacheBaselineKey,
	CacheBaselineTracker,
	CacheTrackerMode,
} from "./cache-physics.js";
export {
	cacheBaselineKey,
	clearScopedCacheBaselineTrackers,
	createCacheBaselineTracker,
	getScopedCacheBaselineTracker,
} from "./cache-physics.js";
export { type RepairSealedScopeResult, repairSealedScopeDescriptors } from "./call-journal/seal-writer.js";
export { openCallScope } from "./call-scope.js";
export type {
	PricedSpendRow,
	TelemetryContract,
	TelemetryRunReaderBinder,
	TelemetrySnapshot,
	TelemetryView,
	TokenThroughputSnapshot,
} from "./contract.js";
export { publishGateDecision } from "./gate-publication.js";
export { readTaskMemorySpendSummary } from "./memory-spend.js";
export { READ_MODEL_FOLD } from "./read-model/primitives.js";
export { explain } from "./read-model.js";
export { cacheReport, runCacheReport } from "./read-model-cache.js";
export { costReport, describePricedSpend, runCostReport } from "./read-model-cost.js";
export { callsReport, sessionTelemetry } from "./read-model-reports.js";
export { type EnqueuedRun, runRowTelemetry, runTelemetry } from "./read-model-runs.js";
export {
	emptyTaskMemorySpendSummary,
	type TaskMemorySpendSummary,
} from "./read-model-side-surfaces.js";
export { runTimeline, timeline } from "./read-model-timeline.js";
export { sessionOperatorMetrics } from "./read-model-usage.js";
export { whyStopped } from "./read-model-why-stopped.js";
export type { RetentionPruners } from "./retention.js";
export type {
	RouteHistoryFold,
	RouteResolutionHistoryEntry,
	SettledRunFacts,
} from "./route-history.js";
export { createRouteHistoryFold, routeSettledLabel } from "./route-history.js";
export type { SettledRunRecord } from "./run-record.js";
export {
	readRunJournalRecords,
	readRunRecord,
	readRunRecordAsync,
	readSettledRun,
	readVerifiedRun,
} from "./run-record.js";
export { readSessionContextSnapshots, readSessionPromptCompiles } from "./session-artifacts.js";
export {
	freshShareSource,
	packShare,
	planShare,
	resolveShareScopes,
	verifyShareArchive,
} from "./share.js";
export { packTelemetryArchive, type ShareArchiveEntry, unpackTelemetryArchive } from "./share-archive.js";
export { carriesPath, isBuiltinRuntimeId, RUNTIME_VOCABULARY } from "./share-projection.js";
export type { FleetHostStateRecord } from "./telemetry-source.js";
export {
	listRunTelemetryIds,
	listRunTelemetrySources,
	loadLocalFleetHostStateRecords,
	loadRunCallsTelemetrySource,
	loadRunScopeFiles,
	loadRunTelemetrySource,
	loadSessionTelemetrySource,
	loadSessionTelemetrySourceAsync,
	runTelemetryDirectoryExists,
	runTelemetryWrittenMs,
} from "./telemetry-source.js";
export { explainRepoRef, isRepoRef, usageReportWindow } from "./usage-window.js";
