// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
export { draftIdentity, rememberIdentity, renderReport } from "./body.js";
export {
	type BuiltBundle,
	buildBundle,
	consentText,
	previewBundle,
	REPORT_BUNDLE_ENVELOPE_SCHEMA,
	type ReportBundleEnvelope,
	renderBundlePreview,
	reportBundlePath,
	saveBuiltBundle,
	sweepReportBundles,
} from "./bundle.js";
export { canaryScan } from "./canary.js";
export type { ReportCommandRunner } from "./command.js";
export type { RelatedVerdict } from "./dedup.js";
export {
	normalizeReportTitle,
	REPORT_ID,
	type ReportDraft,
	stripHiddenText,
	validateReportTitle,
} from "./draft.js";
export type { ReportSessionFacts } from "./environment.js";
export { reportFingerprint } from "./fingerprint.js";
export {
	refreshReportStatus,
	reportsDoctorDetail,
	runReplyCheck,
	setReplyCheck,
	takeFixedReportNotices,
} from "./follow-up.js";
export { observeSession, observeSessionAsync } from "./observe.js";
export {
	createOfferTriggers,
	HEADLESS_OFFER_LINE,
	isFirstSession,
	mayOffer,
	type OfferCandidate,
	offerRefusal,
	type ReportOffersSetting,
	readOfferLedger,
	recordAnswer,
	recordOfferShown,
	takeHeadlessOffer,
} from "./offers.js";
export { outboxEntry, readOutbox, updateOutbox } from "./outbox.js";
export {
	applyReportEdit,
	composeReportDraft,
	type DuplicateChoice,
	forgetReport,
	maskNoun,
	maskSummary,
	planHeadline,
	planReport,
	REPORT_DRAFT_SAVED,
	REPORT_THANKS,
	type ReportDraftSnapshot,
	type ReportFlowOutcome,
	type ReportOfferPrefill,
	type ReportPlan,
	type ReportPlanTransport,
	relatedLine,
	reportEditTemplate,
	reportRows,
	resultLine,
	runReportSend,
	type SessionReportStatusRow,
	sentLine,
	sessionReportStatus,
	snapshotReportDraft,
	upgradeHint,
	verifyReportDraftSnapshot,
} from "./plan.js";
export {
	type IdentitySettings,
	type LocalIdentity,
	localIdentity,
	type ReportMask,
	SECRET_MASK_ID,
	scrubText,
} from "./scrub.js";
export { telemetryShareDigest } from "./share/digest.js";
export {
	openShare,
	type SealedShare,
	type SharePlaintext,
	sealShare,
} from "./share/seal.js";
export { readReportDraft, reportDraftsDirectory, reportMarkdownPath, saveReportDraft } from "./store.js";
export {
	checkLastAttempt,
	detectTransport,
	ghEnvironment,
	type ReportTransport,
	routeFor,
} from "./transport.js";
export * from "./vocabulary.js";
