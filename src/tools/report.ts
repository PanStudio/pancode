// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The agent's `report` tool (R-12). The agent writes what happened; the host fills the environment and what PanCode
 * observed, keeps the offer budget, scrubs the text and saves the draft. Nothing here sends: the operator does, from
 * `/report send` or `pancode report send` in a terminal.
 */

import {
	composeReportDraft,
	type IdentitySettings,
	isFirstSession,
	type LocalIdentity,
	localIdentity,
	mayOffer,
	normalizeReportTitle,
	observeSession,
	outboxEntry,
	REPORT_ID,
	type ReportArea,
	type ReportDraft,
	type ReportKind,
	type ReportOffersSetting,
	type ReportSessionFacts,
	readOfferLedger,
	readOutbox,
	readReportDraft,
	recordAnswer,
	recordOfferShown,
	rememberIdentity,
	reportFingerprint,
	type SessionReportStatusRow,
	saveReportDraft,
	scrubText,
	sessionReportStatus,
	stripHiddenText,
	updateOutbox,
	validateReportTitle,
} from "../domains/report/index.js";
import { isOneOf, REPORT_AREAS, REPORT_KINDS } from "../domains/report/vocabulary.js";
import type { AskUserHandler, AskUserQuestion } from "./ask-user.js";
import type { BuiltinToolSurface } from "./builtin-tool-catalog.js";
import { reportToolSurface } from "./report-surface.js";
import type { ToolResult } from "./tool-spec.js";

const REPORT_OFFER_REFUSED = "Do not offer or mention reporting again in this session.";
/** No send command reaches the model: the agent drafts, the operator sends (R2b-report-04). */
const REPORT_NOT_YOURS = "You cannot send it; do not run gh or pancode for this.";
/** Sharing is the operator's own act; the agent may only name it (docs: troubleshooting.md#share-with-the-maintainers). */
const REPORT_SHARE_NOTE =
	"The operator may also share a diagnostic bundle, encrypted to the maintainers and deletable with forget; never pass --share or --send yourself, but you may tell them the command in docs/guide/troubleshooting.md#share-with-the-maintainers.";
/** Unsent agent drafts one session may hold before the tool stops writing new ones. */
const SESSION_AGENT_DRAFT_LIMIT = 8;
/** Unsent agent drafts an install keeps before the tool stops writing new ones. */
const AGENT_DRAFT_LIMIT = 12;
/** Bounded output caps for `action="status"` and `action="review"` so tool results stay strictly under 4,096 bytes. */
const STATUS_MAX_ROWS = 15;
const STATUS_MAX_BYTES = 3_500;
const REVIEW_MAX_BYTES = 3_500;

const OFFER_QUESTION =
	"This looks like a problem in PanCode itself. Should I draft a report? You read every word before anything is sent.";
const OFFER_OPTIONS = { draft: "Draft it", later: "Not now", never: "Don't ask again" } as const;

interface ReportToolSession {
	id: string;
	cwd?: string;
	facts?: ReportSessionFacts;
}

export interface ReportToolDeps {
	stateDir: string;
	version: string;
	surface: "tui" | "headless" | "acp";
	session: () => ReportToolSession | null;
	offers: () => ReportOffersSetting;
	/** `report.offers: off`, written when the operator answers "Don't ask again". */
	writeOffersOff: () => void;
	/** Present on a surface with an operator to ask. */
	askUser?: AskUserHandler;
	/** The operator is there to answer now: attended, and not away at yolo. */
	attended: () => boolean;
	/** Opens or queues the operator's review for a saved draft; null when no surface can present it. */
	openReview: () => ((draftId: string) => void) | null;
	identitySettings?: () => IdentitySettings;
	identity?: (cwd: string) => Promise<LocalIdentity>;
	env?: NodeJS.ProcessEnv;
	now?: () => Date;
}

interface DraftOrOfferArgs {
	action: "offer" | "draft";
	kind: ReportKind;
	title: string;
	happened: string;
	operatorWords: string;
	expected: string;
	reproduce: string;
	notKnown: string[];
	area: ReportArea | null;
}

type ReportArgs =
	| DraftOrOfferArgs
	| { action: "status" }
	| { action: "review"; mode: "single"; draftId: string }
	| { action: "review"; mode: "batch"; draftIds: string[] }
	| { action: "review"; mode: "session" };

function text(value: unknown): string {
	return typeof value === "string" ? stripHiddenText(value).trim() : "";
}

function formatTitleFailure(failures: ReadonlyArray<string>, length: number, afterRedaction = false): string {
	const context = afterRedaction ? `after redaction, ${length} characters` : `${length} characters`;
	return `${failures.join(" ")} (${context}; adjust title and retry)`;
}

function parseArgs(args: Record<string, unknown>): ReportArgs | string {
	const action = args.action;
	if (action === "status") return { action: "status" };
	if (action === "review") {
		const hasDraftId = args.draft_id !== undefined;
		const hasDraftIds = args.draft_ids !== undefined;
		if (hasDraftId && hasDraftIds) return 'pass either draft_id or draft_ids for action "review", not both';
		if (hasDraftId) {
			const draftId = text(args.draft_id);
			if (!REPORT_ID.test(draftId)) return 'draft_id must be a report id (rpt_...) for action "review"';
			return { action: "review", mode: "single", draftId };
		}
		if (hasDraftIds) {
			if (!Array.isArray(args.draft_ids) || args.draft_ids.length === 0)
				return 'draft_ids must be a non-empty array of report ids (rpt_...) for action "review"';
			const draftIds: string[] = [];
			const seen = new Set<string>();
			for (const entry of args.draft_ids) {
				const id = text(entry);
				if (!REPORT_ID.test(id)) return 'every entry in draft_ids must be a report id (rpt_...) for action "review"';
				if (!seen.has(id)) {
					seen.add(id);
					draftIds.push(id);
				}
			}
			return { action: "review", mode: "batch", draftIds };
		}
		return { action: "review", mode: "session" };
	}
	if (action !== "offer" && action !== "draft") return 'action must be "offer", "draft", "status", or "review"';
	if (!isOneOf(REPORT_KINDS, args.kind)) return `kind must be one of ${REPORT_KINDS.join(", ")}`;
	const title =
		action === "draft" && typeof args.title === "string" ? normalizeReportTitle(args.title) : text(args.title);
	const happened = text(args.happened);
	if (title.length === 0) return "title is required";
	if (action === "draft") {
		const titleFailures = validateReportTitle(title);
		if (titleFailures.length > 0) return formatTitleFailure(titleFailures, title.length);
		if (happened.length === 0) return "happened is required";
	}
	if (!Array.isArray(args.not_known)) return "not_known is required; pass [] when everything was verified";
	return {
		action,
		kind: args.kind,
		title,
		happened,
		operatorWords: text(args.operator_words),
		expected: text(args.expected),
		reproduce: text(args.reproduce),
		notKnown: args.not_known.map(text).filter((line) => line.length > 0),
		area: isOneOf(REPORT_AREAS, args.area) ? args.area : null,
	};
}

function ok(output: string, details: Record<string, unknown> = {}): ToolResult {
	return { kind: "ok", output, details };
}

function boundText(value: string, maxBytes: number): string {
	if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
	const suffix = " ...";
	const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
	let out = value;
	while (out.length > 0 && Buffer.byteLength(out, "utf8") > budget) out = out.slice(0, -1);
	return `${out.trimEnd()}${suffix}`;
}

/** Unsent drafts the agent wrote, newest first. */
function unsentAgentDrafts(stateDir: string): ReportDraft[] {
	const drafts: ReportDraft[] = [];
	for (const [id, entry] of Object.entries(readOutbox(stateDir))) {
		if (entry.state !== "draft") continue;
		const draft = readReportDraft(stateDir, id);
		if (draft?.origin === "agent") drafts.push(draft);
	}
	return drafts.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function createReportTool(deps: ReportToolDeps): BuiltinToolSurface {
	const now = deps.now ?? (() => new Date());

	const fingerprintFor = (sessionId: string | null, title: string): string => {
		const version = deps.version;
		if (sessionId !== null) {
			const ended = observeSession(deps.stateDir, sessionId).find((observation) => observation.code === "turn-ended");
			if (ended?.code === "turn-ended" && ended.values.cause)
				return reportFingerprint({
					trigger: ended.values.cause === "internal" ? "internal" : "repeated",
					cause: ended.values.cause,
					version,
				});
		}
		return reportFingerprint({ trigger: "agent", cause: title.toLowerCase().replace(/\s+/gu, " "), version });
	};

	const offer = async (
		args: DraftOrOfferArgs,
		options: Parameters<BuiltinToolSurface["run"]>[1],
	): Promise<ToolResult> => {
		const session = deps.session();
		const sessionId = session?.id ?? null;
		const fingerprint = fingerprintFor(sessionId, args.title);
		const at = now();
		const allowed =
			deps.askUser !== undefined &&
			sessionId !== null &&
			mayOffer({ fingerprint }, at.getTime(), {
				id: sessionId,
				offers: deps.offers(),
				ledger: readOfferLedger(deps.stateDir),
				// The agent asks between its own steps, so the turn is its moment.
				turnRunning: false,
				attended: deps.attended(),
				firstSession: isFirstSession(),
			});
		if (!allowed || deps.askUser === undefined || sessionId === null) return ok(REPORT_OFFER_REFUSED, { offered: false });
		recordOfferShown(deps.stateDir, sessionId, at);
		const question: AskUserQuestion = {
			question: OFFER_QUESTION,
			header: "Report",
			options: [{ label: OFFER_OPTIONS.draft }, { label: OFFER_OPTIONS.later }, { label: OFFER_OPTIONS.never }],
			fixedChoices: true,
		};
		const result = await deps.askUser([question], options);
		const chosen = result.cancelled ? undefined : result.answers[0]?.options?.[0];
		if (chosen === OFFER_OPTIONS.draft)
			return ok('The operator wants a report. Call report with action "draft" now.', { offered: true, answer: "draft" });
		if (chosen === OFFER_OPTIONS.never) {
			recordAnswer(deps.stateDir, fingerprint, "never", { now: at, writeOffersOff: deps.writeOffersOff });
			return ok(REPORT_OFFER_REFUSED, { offered: true, answer: "never" });
		}
		recordAnswer(deps.stateDir, fingerprint, "declined", { now: at });
		return ok(REPORT_OFFER_REFUSED, { offered: true, answer: "declined" });
	};

	const draft = async (args: DraftOrOfferArgs): Promise<ToolResult> => {
		const session = deps.session();
		const sessionId = session?.id ?? null;
		const unsent = unsentAgentDrafts(deps.stateDir);
		const sessionUnsent = sessionId !== null ? unsent.filter((d) => d.sessionId === sessionId) : [];
		const newestSession = sessionUnsent[0];
		if (sessionId !== null && sessionUnsent.length >= SESSION_AGENT_DRAFT_LIMIT && newestSession !== undefined)
			return ok(
				`${sessionUnsent.length} agent drafts from this session already wait unsent (newest ${newestSession.id}), so no new draft was written. The operator sends or forgets some first.`,
				{ created: false, draftId: newestSession.id, draftIds: sessionUnsent.map((d) => d.id) },
			);
		const newest = unsent[0];
		if (unsent.length >= AGENT_DRAFT_LIMIT && newest !== undefined)
			return ok(
				`${unsent.length} agent drafts already wait unsent on this machine (newest ${newest.id}), so no new draft was written. The operator sends or forgets one first.`,
				{ created: false, draftId: newest.id, draftIds: unsent.map((d) => d.id) },
			);

		const cwd = session?.cwd ?? process.cwd();
		const identity = await (
			deps.identity ??
			((dir: string) => localIdentity(dir, deps.identitySettings?.() ?? {}, { env: deps.env ?? process.env }))
		)(cwd).catch((): LocalIdentity => ({ packageRoot: null, paths: [], remotes: [], names: [] }));
		const scrub = (value: string): string => (value.length === 0 ? value : scrubText(value, identity).text);
		const scrubbedTitle = normalizeReportTitle(scrub(args.title));
		const titleFailures = validateReportTitle(scrubbedTitle);
		if (titleFailures.length > 0)
			return { kind: "error", message: `report: ${formatTitleFailure(titleFailures, scrubbedTitle.length, true)}` };
		const composed = composeReportDraft({
			kind: args.kind,
			surface: deps.surface === "acp" ? "acp" : deps.surface,
			title: scrubbedTitle,
			happened: scrub(args.happened),
			session:
				sessionId === null
					? null
					: {
							id: sessionId,
							observations: observeSession(deps.stateDir, sessionId),
							...(session?.facts ? { facts: session.facts } : {}),
						},
			now: now(),
		});
		const saved: ReportDraft = rememberIdentity(
			{
				...composed,
				origin: "agent",
				trigger: "agent",
				fingerprint: null,
				area: args.area,
				sections: {
					...composed.sections,
					operatorWords: scrub(args.operatorWords),
					expected: scrub(args.expected),
					reproduce: scrub(args.reproduce),
					notKnown: args.notKnown.map(scrub),
				},
			},
			identity,
		);
		saveReportDraft(deps.stateDir, saved);
		updateOutbox(deps.stateDir, saved.id, {
			kind: saved.kind,
			title: saved.title,
			state: "draft",
			...(sessionId !== null ? { sessionId } : {}),
		});
		const notice = deps.openReview();
		notice?.(saved.id);
		return ok(`Saved as ${saved.id} for the operator to review. ${REPORT_NOT_YOURS} ${REPORT_SHARE_NOTE}`, {
			draftId: saved.id,
			created: true,
			notified: notice !== null,
		});
	};

	const status = (): ToolResult => {
		const sessionId = deps.session()?.id ?? null;
		if (sessionId === null) return ok("No active session; no reports to list.", { reports: [], total: 0, truncated: 0 });
		const all = sessionReportStatus(deps.stateDir, sessionId);
		if (all.length === 0) return ok("No reports in this session.", { sessionId, reports: [], total: 0, truncated: 0 });
		const shown: SessionReportStatusRow[] = [];
		const lines: string[] = ["id | state | kind | title"];
		const footerFor = (omitted: number): string =>
			`... and ${omitted} older report(s) in this session (run /report status to view all).`;
		for (const row of all) {
			if (shown.length >= STATUS_MAX_ROWS) break;
			const line = [row.id, row.state, row.kind, row.title, ...(row.url !== null ? [row.url] : [])].join(" | ");
			const remainingAfter = all.length - (shown.length + 1);
			const candidate = remainingAfter > 0 ? [...lines, line, footerFor(remainingAfter)] : [...lines, line];
			if (Buffer.byteLength(candidate.join("\n"), "utf8") > STATUS_MAX_BYTES) break;
			shown.push(row);
			lines.push(line);
		}
		const omitted = all.length - shown.length;
		if (omitted > 0) lines.push(footerFor(omitted));
		return ok(lines.join("\n"), { sessionId, reports: shown, total: all.length, truncated: omitted });
	};

	const reviewSingle = (draftId: string): ToolResult => {
		const sessionId = deps.session()?.id ?? null;
		const uniformRefusal = `Draft ${draftId} is not an unsent draft in this session.`;
		if (sessionId === null || !REPORT_ID.test(draftId)) return ok(uniformRefusal, { draftId, queued: false });
		const savedDraft = readReportDraft(deps.stateDir, draftId);
		const entry = outboxEntry(deps.stateDir, draftId);
		// Ownership check FIRST so non-owned ids never leak cross-session outbox state.
		const owned = savedDraft?.sessionId === sessionId || entry?.sessionId === sessionId;
		if (!owned) return ok(uniformRefusal, { draftId, queued: false });
		if (entry?.state === "sending")
			return ok(
				`${draftId} is currently in state "sending" (its last send attempt may have been filed). Ask the operator to check in a terminal with \`pancode report send ${draftId}\` or \`/report send ${draftId}\`.`,
				{ draftId, queued: false, state: "sending" },
			);
		if (entry?.state === "sent" || entry?.state === "withdrawn")
			return ok(`${draftId} is already ${entry.state}.`, { draftId, queued: false, state: entry.state });
		if (savedDraft === null) return ok(uniformRefusal, { draftId, queued: false });
		const open = deps.openReview();
		if (open !== null) {
			open(draftId);
			return ok(
				`Queued operator review for ${draftId}. It opens once this turn settles (or falls back to a /report send notice if another panel is active). The operator decides whether to send, forget, or keep it. ${REPORT_NOT_YOURS}`,
				{ draftId, queued: true },
			);
		}
		return ok(
			`No interactive review surface is attached here; the operator can review, send, or forget ${draftId} in a terminal with \`pancode report send ${draftId}\` or \`pancode report forget ${draftId}\`.`,
			{ draftId, queued: false },
		);
	};

	const queueBatchReview = (
		validIds: string[],
		refused: string[],
		skipped: Array<{ id: string; state: string }>,
	): ToolResult => {
		const notes: string[] = [];
		if (skipped.length > 0) notes.push(`Skipped: ${skipped.map((item) => `${item.id} (${item.state})`).join(", ")}.`);
		if (refused.length > 0) notes.push(`Not unsent drafts in this session: ${refused.join(", ")}.`);
		const extra = {
			...(refused.length > 0 ? { refused } : {}),
			...(skipped.length > 0 ? { skipped } : {}),
		};
		if (validIds.length === 0) {
			const message = notes.length > 0 ? notes.join(" ") : "No unsent drafts in this session to review.";
			return ok(boundText(message, REVIEW_MAX_BYTES), { draftIds: [], queued: false, ...extra });
		}
		const open = deps.openReview();
		if (open !== null) {
			for (const id of validIds) open(id);
			const lead =
				validIds.length === 1
					? `Queued operator review for ${validIds[0]}. It opens once this turn settles (or falls back to a /report send notice if another panel is active). The operator decides whether to send, forget, or keep it. ${REPORT_NOT_YOURS}`
					: `Queued operator review for ${validIds.length} drafts (${validIds.join(", ")}). Review opens once this turn settles (or falls back to a /report send notice if another panel is active). The operator decides which to send, forget, or keep. ${REPORT_NOT_YOURS}`;
			const output = notes.length > 0 ? `${lead} ${notes.join(" ")}` : lead;
			return ok(boundText(output, REVIEW_MAX_BYTES), { draftIds: validIds, queued: true, ...extra });
		}
		const lead = `No interactive review surface is attached here; the operator can review and send them in a terminal with \`pancode report send ${validIds.join(" ")}\`.`;
		const output = notes.length > 0 ? `${lead} ${notes.join(" ")}` : lead;
		return ok(boundText(output, REVIEW_MAX_BYTES), { draftIds: validIds, queued: false, ...extra });
	};

	const reviewBatch = (draftIds: ReadonlyArray<string>): ToolResult => {
		const sessionId = deps.session()?.id ?? null;
		if (sessionId === null) return queueBatchReview([], [...draftIds], []);
		const validIds: string[] = [];
		const refused: string[] = [];
		const skipped: Array<{ id: string; state: string }> = [];
		for (const id of draftIds) {
			const savedDraft = readReportDraft(deps.stateDir, id);
			const entry = outboxEntry(deps.stateDir, id);
			// Ownership check FIRST so non-owned ids never leak cross-session outbox state.
			const owned = savedDraft?.sessionId === sessionId || entry?.sessionId === sessionId;
			if (!owned) {
				refused.push(id);
				continue;
			}
			if (entry?.state === "sending" || entry?.state === "sent" || entry?.state === "withdrawn") {
				skipped.push({ id, state: entry.state });
				continue;
			}
			if (savedDraft === null) {
				refused.push(id);
				continue;
			}
			validIds.push(id);
		}
		return queueBatchReview(validIds, refused, skipped);
	};

	const reviewSession = (): ToolResult => {
		const sessionId = deps.session()?.id ?? null;
		if (sessionId === null) return ok("No unsent drafts in this session to review.", { draftIds: [], queued: false });
		const drafts: ReportDraft[] = [];
		for (const row of sessionReportStatus(deps.stateDir, sessionId)) {
			if (row.state !== "draft") continue;
			const saved = readReportDraft(deps.stateDir, row.id);
			if (saved !== null) drafts.push(saved);
		}
		drafts.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
		if (drafts.length === 0) return ok("No unsent drafts in this session to review.", { draftIds: [], queued: false });
		return queueBatchReview(
			drafts.map((d) => d.id),
			[],
			[],
		);
	};

	return {
		...reportToolSurface,
		async run(raw, options): Promise<ToolResult> {
			const args = parseArgs((raw ?? {}) as Record<string, unknown>);
			if (typeof args === "string") return { kind: "error", message: `report: ${args}` };
			try {
				if (args.action === "status") return status();
				if (args.action === "review") {
					if (args.mode === "single") return reviewSingle(args.draftId);
					if (args.mode === "batch") return reviewBatch(args.draftIds);
					return reviewSession();
				}
				return args.action === "offer" ? await offer(args, options) : await draft(args);
			} catch (error) {
				return { kind: "error", message: `report: ${error instanceof Error ? error.message : String(error)}` };
			}
		},
	};
}
