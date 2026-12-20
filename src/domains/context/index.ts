// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
export { adoptionSourcesChanged } from "./adoption.js";
export { fallbackBootstrapOutput, runBootstrap } from "./bootstrap.js";
export { acceptHandbookProposal } from "./bootstrap-proposals.js";
export type {
	BootstrapFallbackMode,
	BootstrapGenerate,
	BootstrapGenerateInput,
	BootstrapGenerationTelemetry,
	BootstrapProgressEvent,
	BootstrapRunTelemetry,
	BootstrapStructuredOutput,
	HandbookLedgerEntry,
} from "./bootstrap-types.js";
export {
	judgeInstructionFiles,
	proposeHandbookVerification,
	verifyHandbook,
} from "./bootstrap-verify.js";
export { runContextClear } from "./clear.js";
export {
	codemapPath,
	codewikiEntries,
	readCodewiki,
} from "./codewiki/artifact.js";
export { renderCodewikiDigest } from "./codewiki/digest.js";
export { lazyCodeSkeleton } from "./codewiki/lazy-skeleton.js";
export { renderEffectivePromptContext } from "./compiled-handbook.js";
export type {
	ContextContract,
	ContextState,
	ProjectPromptContext,
} from "./contract.js";
export {
	computeFingerprint,
	isStale,
} from "./fingerprint.js";
export {
	type BriefingNotice,
	type BriefingPart,
	type BuiltBriefing,
	buildBriefing,
} from "./fold/briefing.js";
export type { FoldCursor, FoldOwner } from "./fold/contract.js";
export { type FoldPlannerView, foldProjection } from "./fold/pressure.js";
export { describeHandbookFreshness } from "./handbook-ledger.js";
export {
	ensureHomeMapFresh,
	type HomeMapAreaRecord,
	type HomeMapEntry,
	type HomeMapRootRecord,
	homeMapFolderCompletions,
	type PersistedHomeMap,
	readHomeMap,
	renderHomeMapPromptSection,
} from "./home-map.js";
export {
	type LoadedOperatorProfile,
	loadOperatorProfile,
	renderOperatorProfile,
} from "./operator-profile.js";
export { loadProjectPancodeMd } from "./pancode-md.js";
export { compilePeerHandbook } from "./peer-handbook.js";
export { type ProjectPreloadClass, selectProjectPreload } from "./preload.js";
export {
	loadProjectRules,
	type ProjectRule,
	type ProjectRulesLoad,
	selectActiveRules,
} from "./project-rules.js";
export { renderPromptContext } from "./prompt-context.js";
export { runContextRefresh } from "./refresh.js";
export { type CompiledScopedRules, compileScopedRules, formatScopedRulePointer } from "./scoped-rule-reminder.js";
export {
	type BootstrapParserOutcome,
	readPancodeState,
} from "./state.js";
export { findResumableWikiStagingDir, runWikiGenerate } from "./wiki/generate.js";
export {
	createWikiIdleUpdater,
	WIKI_IDLE_BATCH_PAGES,
	type WikiIdleUpdater,
	type WikiIdleUpdaterDeps,
} from "./wiki/idle-update.js";
export {
	captureWikiLandingAfter,
	captureWikiLandingBefore,
	emitWikiLandingOffer,
	evaluateWikiLandingOffer,
	formatWikiLandingOfferMessage,
	scheduleWikiLandingOffer,
	type WikiLandingBefore,
	type WikiLandingCapture,
	type WikiLandingExpected,
	wikiLandingOfferDedupKey,
} from "./wiki/landing.js";
export {
	listWikiPages,
	wikiDir,
} from "./wiki/layout.js";
export {
	currentWikiGitHead,
	readWikiMeta,
} from "./wiki/meta.js";
export {
	type ComputeWikiPreflightInput,
	computeWikiPreflight,
	formatWikiPreflight,
	type WikiPreflightAction,
	type WikiPreflightResult,
	type WikiPreflightRouteInput,
} from "./wiki/preflight.js";
export {
	formatWikiRead,
	type ReadWikiSnapshotOptions,
	readWikiSnapshot,
	resolveWikiPage,
	type WikiCompletenessState,
	type WikiDependencyChange,
	type WikiDependencyChangeKind,
	type WikiGitState,
	type WikiGitStatus,
	type WikiIntegrity,
	type WikiIntegrityIssue,
	type WikiIntegrityIssueCode,
	type WikiIntegrityState,
	type WikiPageResolution,
	type WikiPublicationState,
	type WikiReadPageStatus,
	type WikiSnapshot,
	type WikiSnapshotCompleteness,
	type WikiSnapshotPage,
	wikiPageId,
} from "./wiki/reader.js";
export { foldWorkingSet } from "./working-set/fold.js";
export {
	canonicalize,
	createPathIndexBuilder,
	type PathIndexBuilder,
	type PathObservation,
} from "./working-set/path-index.js";
export { recalledRef } from "./working-set/payload.js";
export { projectWorkingSet } from "./working-set/project.js";
export { recallableRefs } from "./working-set/recall.js";
export { compactionCut } from "./working-set/visible.js";
