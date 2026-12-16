// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
export { createBackgroundCallJournal } from "./background-route.js";
export { proposeMemoryFromClaim, recordClaimRegressions } from "./claim-link.js";
export { compactionFailureOf } from "./compaction/checkpoint-validation.js";
export { checkoutWithholding, consolidateMemory, type MemoryConsolidation } from "./consolidate.js";
export type { MemoryPromptSelection, ObservationSourceUnit } from "./contract.js";
export { buildDispatchMemorySection } from "./dispatch-section.js";
export {
	type ForgetOutcome,
	type ForgetRequest,
	forgetMemory,
	isMemoryRecordExpired,
	isMemoryRecordExpiredByField,
	isUndoableDecision,
	latestOperatorUndoable,
	type MemoryDecision,
	type MemoryDecisionBy,
	readMemoryDecisions,
	undoForget,
	undoneDecisionIds,
} from "./forget.js";
export { completedLessonSource } from "./history-review.js";
export { lessonSubject } from "./lesson-evidence.js";
export { createTaskMemoryTelemetrySink, type TaskMemoryTelemetryDecision } from "./memory-events.js";
export {
	createNextPromptSuggestionService,
	evaluateSuggestionRouteEligibility,
	generateNextPromptSuggestions,
	type NextPromptSuggestionInput,
	type NextPromptSuggestionOutcome,
	type NextPromptSuggestionService,
	type NextPromptSuggestionServiceOptions,
	type NextPromptSuggestionSkipReason,
	type NextPromptSuggestions,
	parseNextPromptSuggestions,
	type SuggestionRouteEligibility,
	sanitizeSuggestionText,
} from "./next-prompt-suggestions.js";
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
	applicableTo,
	classifyOperatorStatement,
	type DurableOperatorScope,
	detectOperatorMemoryIntent,
	type ForgetCandidate,
	OPERATOR_SECRET_REFUSAL,
	OPERATOR_STATEMENT_MAX_CHARS,
	type OperatorMemoryIntent,
	type OperatorMemoryScope,
	operatorStatementHoldsSecret,
	rememberOperatorStatement,
	resolveForgetCandidate,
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
	clearScratchpadEntries,
	exportScratchpadEntries,
	getScratchpadEntry,
	listScratchpadEntries,
	retireScratchpadEntry,
	type ScratchpadClearInput,
	type ScratchpadClearResult,
	type ScratchpadEntry,
	type ScratchpadEvictedEntry,
	type ScratchpadGetResult,
	type ScratchpadListResult,
	type ScratchpadOptions,
	type ScratchpadRepositoryIdentity,
	type ScratchpadRetireResult,
	type ScratchpadSelector,
	type ScratchpadSetInput,
	type ScratchpadSetResult,
	type ScratchpadStoreFile,
	setScratchpadEntry,
} from "./scratchpad.js";
export {
	generateSemanticSessionTitle,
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
export { formatTaskMemorySpend } from "./task-memory-spend.js";
export {
	describeTaskMemoryActivity,
	type TaskMemoryActivityEvent,
	type TaskMemoryOperatorStatus,
	taskMemoryBankSize,
} from "./task-memory-status.js";
export { createTaskMemoryTrace } from "./task-memory-trace.js";
export type {
	MemoryAgentIdentity,
	MemoryProposalResult,
	MemoryRecord,
	MemoryRepositoryIdentity,
	MemoryRuntimeIdentity,
	OperatorStatedKind,
} from "./types.js";
