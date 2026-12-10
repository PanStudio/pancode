// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
export { proposeMemoryFromClaim, recordClaimRegressions } from "./claim-link.js";
export { compactionFailureOf } from "./compaction/checkpoint-validation.js";
export { checkoutWithholding, consolidateMemory, type MemoryConsolidation } from "./consolidate.js";
export type { MemoryPromptSelection, ObservationSourceUnit } from "./contract.js";
export { buildDispatchMemorySection } from "./dispatch-section.js";
export {
	distillClusterKey,
	type ForgetActor,
	type ForgetConsolidateTarget,
	type ForgetMode,
	type ForgetOutcome,
	type ForgetRefusal,
	type ForgetRequest,
	forgetKey,
	forgetMemory,
	forgetTextKey,
	forgottenAt,
	isMemoryRecordExpired,
	isMemoryRecordExpiredByField,
	isUndoableDecision,
	latestOperatorUndoable,
	MEMORY_BEFORE_RETENTION_DAYS,
	MEMORY_DECISION_OPS,
	MEMORY_DECISIONS_VERSION,
	MEMORY_GUARDIAN_LESSON_EXPIRE_DAYS,
	MEMORY_NOTE_EXPIRE_DAYS,
	type MemoryDecision,
	type MemoryDecisionBy,
	type MemoryDecisionFilter,
	type MemoryDecisionItem,
	type MemoryDecisionOp,
	type MemoryHygieneOutcome,
	type MemoryTombstone,
	memoryDecisionsPath,
	memoryRecordExpiresAt,
	readMemoryDecisions,
	readMemoryTombstones,
	runMemoryHygiene,
	undoForget,
	undoneDecisionIds,
} from "./forget.js";
export { completedLessonSource } from "./history-review.js";
export { lessonSubject } from "./lesson-evidence.js";
export { MemoryManifest } from "./manifest.js";
export { createTaskMemoryTelemetrySink, type TaskMemoryTelemetryDecision } from "./memory-events.js";
export {
	approveMemoryRecord,
	type ClearedMemoryRegressions,
	canonicalMemoryRepositoryIdentity,
	eligibleMemoryRecords,
	primeMemoryRepositoryFingerprint,
	readClearedMemoryRegressions,
	rejectMemoryRecord,
} from "./operations.js";
export {
	classifyOperatorStatement,
	type DurableOperatorScope,
	detectOperatorMemoryIntent,
	type ForgetCandidate,
	type ForgetMatchingMemoryResult,
	type ForgetMatchResolution,
	forgetMatchingMemory,
	normalizeOperatorStatement,
	OPERATOR_SECRET_REFUSAL,
	OPERATOR_STATEMENT_MAX_CHARS,
	type OperatorMemoryIntent,
	type OperatorMemoryScope,
	operatorStatementHoldsSecret,
	operatorStatementMatch,
	rememberOperatorStatement,
	resolveForgetCandidate,
	type ScoredForgetCandidate,
	slashRememberIntent,
} from "./operator-statement.js";
export {
	type MemoryScopeSelection,
	memoryAgentIdentity,
	memoryRuntimeIdentity,
	proposeMemoryPromotion,
	proposeTaskBankPromotion,
} from "./promotion.js";
export { MEMORY_MAIN_PROMPT_SCOPES } from "./prompt-cache.js";
export {
	type MemoryPromptOptions,
	type MemoryRecordStanding,
	memoryRecordStanding,
	type OperatorSessionNote,
	selectMemoryForPrompt,
	withOperatorSessionNotes,
} from "./prompt-section.js";
export { proposeMemoryFromEvidence } from "./proposal.js";
export { type RecallUseEntry, readRecallUseLedger } from "./recall-use.js";
export { markMemoryOffRecording } from "./recording-marker.js";
export { MemoryRuntime } from "./runtime.js";
export {
	generateSemanticSessionTitle,
	type PreparedSemanticTitleInput,
	prepareSemanticTitleInput,
	type SemanticSessionTitle,
	type SemanticTitleInput,
} from "./semantic-title.js";
export {
	inspectMemoryStoreRepair,
	loadMemoryRecords,
	loadMemoryRecordsSync,
	loadMemoryStore,
	type MemoryStoreRepair,
	memoryRecordCount,
	memoryStatus,
	memoryStorePath,
	repairMemoryStore,
} from "./store.js";
export { TaskMemoryBank, type TaskMemoryEntry, type TaskMemorySnapshot } from "./task-bank.js";
export {
	parseTaskMemoryHandoffSnapshot,
	type ReviewedTaskMemoryHandoffSnapshot,
	renderTaskMemoryHandoffSource,
	seedTaskMemoryFromNewestHandoff,
	type TaskMemoryHandoffEntry,
	type TaskMemoryHandoffSnapshot,
	taskMemoryHandoffSeedOffer,
} from "./task-memory-handoff.js";
export { runTaskMemoryPolicy } from "./task-memory-policy.js";
export { formatTaskMemorySpend, readTaskMemorySpendSummary } from "./task-memory-spend.js";
export {
	describeTaskMemoryActivity,
	type TaskMemoryActivityEvent,
	type TaskMemoryOperatorStatus,
	taskMemoryBankSize,
} from "./task-memory-status.js";
export { createTaskMemoryTrace } from "./task-memory-trace.js";
export {
	MEMORY_DISTILLED_FROM_MAX,
	type MemoryAgentIdentity,
	type MemoryDistilledSource,
	type MemoryProposalResult,
	type MemoryProvenanceSourceKind,
	type MemoryRecord,
	type MemoryRepositoryIdentity,
	type MemoryRuntimeIdentity,
	type MemorySupersedesRef,
	type OperatorStatedKind,
} from "./types.js";
