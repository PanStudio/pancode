// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { sha256Hex } from "../../core/hash.js";
import { draftIdentity, isFixedPoint, type RenderedReport, renderReport } from "./body.js";
import { deleteReportBundleUnlocked } from "./bundle.js";
import { issueCanaryFinding, issueCanaryGate } from "./canary.js";
import type { ReportCommandRunner } from "./command.js";
import {
	applyVerdict,
	findRelated,
	type RelatedDeps,
	type RelatedIssue,
	type RelatedVerdict,
	renderComment,
} from "./dedup.js";
import { newReportId, type ReportDraft, stripHiddenText, validateDraft } from "./draft.js";
import { type ReportEnvironment, type ReportSessionFacts, reportEnvironment } from "./environment.js";
import { reportFingerprint } from "./fingerprint.js";
import type { ReportObservation } from "./observe.js";
import {
	type OutboxEntry,
	type OutboxState,
	outboxEntry,
	readOutbox,
	recentSends,
	updateOutbox,
	updateOutboxUnlocked,
	withOutboxLockSync,
} from "./outbox.js";
import { type IdentitySettings, type LocalIdentity, localIdentity, type MaskKind, type ReportMask } from "./scrub.js";
import {
	deleteReportCommentDraft,
	deleteReportDraft,
	listReportDrafts,
	readReportDraft,
	saveReportDraft,
	writeReportMarkdown,
} from "./store.js";
import {
	checkLastAttempt,
	detectTransport,
	type ReportTransport,
	routeFor,
	type SendDeps,
	type SendResult,
	sendReport,
} from "./transport.js";
import { REPORT_HEADINGS, REPORT_REPOSITORY, type ReportKind, type ReportSurface } from "./vocabulary.js";

/**
 * How a plan names the transport. A dry run does not ask GitHub who is signed in, so its `gh` has no login yet.
 * A detected `ReportTransport` is assignable to this.
 */
export type ReportPlanTransport = { kind: "gh"; login: string | null } | { kind: "browser" } | { kind: "file" };

/** What a report host needs to name who reports and which transport a preview would use. */
interface ReportHostProbeDeps {
	cwd: () => string;
	identitySettings?: () => IdentitySettings;
	run?: ReportCommandRunner;
	findGh?: () => string | null;
	browserAvailable?: (env: NodeJS.ProcessEnv) => boolean;
}

/** Shared host dependencies for dialog and text report flows. */
export interface ReportHostDeps extends ReportHostProbeDeps {
	stateDir: string;
	env?: NodeJS.ProcessEnv;
	detect?: (env: NodeJS.ProcessEnv) => Promise<ReportTransport>;
	open?: (url: string) => boolean;
	changelog?: string | null;
	now?: () => Date;
}

/** The local identity, gh lookup and offline transport probes the dialog and text report hosts share. */
export function reportHostProbes(deps: ReportHostProbeDeps, env: NodeJS.ProcessEnv) {
	const identity = () =>
		localIdentity(deps.cwd(), deps.identitySettings?.() ?? {}, {
			env,
			...(deps.run !== undefined ? { run: deps.run } : {}),
		});
	const findGh = async (): Promise<string | null> => {
		if (deps.findGh) return deps.findGh();
		const { resolveProgramBinary } = await import("../../lib/programs/index.js");
		return resolveProgramBinary("gh").binaryPath;
	};
	// The preview names the transport from what is on this machine; it never asks GitHub who is signed in.
	const offline = async (): Promise<ReportPlanTransport> => {
		if ((await findGh()) !== null) return { kind: "gh", login: null };
		const browser = deps.browserAvailable ?? (await import("../../core/open-browser.js")).canOpenBrowser;
		return browser(env) ? { kind: "browser" } : { kind: "file" };
	};
	return { identity, findGh, offline };
}

/**
 * Everything a surface shows before it sends: the CLI, the TUI overlay and the GUI all render this, and none of them
 * decides what is sent. `rendered` is the exact text the transport posts.
 */
export interface ReportPlan {
	/** "posted as @login", "opens your browser" or "writes a file"; `planHeadline` makes the first line from it. */
	postedAs: string;
	destination: string;
	rendered: RenderedReport;
	masks: ReportMask[];
	/** "Masked by PanCode: 1 host name, 2 paths. No secrets recognized." */
	maskSummary: string;
	/** The network actions sending takes, in order, as sentences. */
	actions: string[];
	/** The block's `bundle:` value. Sharing is off in this build, so no report points at a share and this is null. */
	bundle: string | null;
	consent: string;
	credit: boolean;
	/** Gate failures that keep the report from being sent; empty when it may go. */
	gates: string[];
	rateWarning: string | null;
}

interface PlanOptions {
	identity: LocalIdentity;
	transport: ReportPlanTransport;
	/** Reads the outbox for the soft rate warning when given. */
	stateDir?: string;
	/** False when the send skips the review screen, so the footer does not say the reporter reviewed it. */
	reviewed?: boolean;
}

const DESTINATION = `github.com/${REPORT_REPOSITORY}`;

function postedAs(transport: ReportPlanTransport): string {
	switch (transport.kind) {
		case "gh":
			return transport.login !== null ? `posted as @${transport.login}` : "posted from your gh account";
		case "browser":
			return "opens your browser";
		case "file":
			return "writes a file";
	}
}

/** The plan's first line, with the separator each surface uses: "Public, posted as @login to github.com/...". */
export function planHeadline(plan: Pick<ReportPlan, "postedAs" | "destination">, separator = ", "): string {
	const joint = plan.postedAs.startsWith("posted") ? "to" : plan.postedAs === "writes a file" ? "to post at" : "at";
	return `Public${separator}${plan.postedAs} ${joint} ${plan.destination}`;
}

function planActions(transport: ReportPlanTransport): string[] {
	if (transport.kind === "gh") {
		const who = transport.login !== null ? `@${transport.login}` : "your gh account";
		return [
			`search ${REPORT_REPOSITORY} for an existing report of the same problem`,
			`post the text you reviewed as a public issue from ${who}`,
		];
	}
	const file = "write the text you reviewed to a file in PanCode's state directory";
	if (transport.kind === "browser")
		return [file, `open ${DESTINATION} in your browser with that text filled in; nothing is posted until you submit it`];
	return [file, `print the link to post it at ${DESTINATION} yourself; nothing goes over the network`];
}

const MASK_NOUNS: Readonly<Record<MaskKind, [string, string]>> = {
	secret: ["secret", "secrets"],
	path: ["path", "paths"],
	url: ["URL", "URLs"],
	email: ["email address", "email addresses"],
	ip: ["IP address", "IP addresses"],
	user: ["user name", "user names"],
	host: ["host name", "host names"],
	project: ["project name", "project names"],
	branch: ["branch name", "branch names"],
	remote: ["repository name", "repository names"],
	connection: ["connection name", "connection names"],
};

export function maskNoun(kind: MaskKind, count: number): string {
	const [one, many] = MASK_NOUNS[kind];
	return `${count} ${count === 1 ? one : many}`;
}

/** One sentence over the masks by kind; values never appear in a mask, so none appear here. */
export function maskSummary(masks: ReadonlyArray<ReportMask>): string {
	const totals = new Map<MaskKind, number>();
	for (const mask of masks) totals.set(mask.kind, (totals.get(mask.kind) ?? 0) + mask.count);
	const secrets = totals.get("secret") ?? 0;
	totals.delete("secret");
	const parts = [...totals.entries()].map(([kind, count]) => maskNoun(kind, count));
	const head = parts.length > 0 ? `Masked by PanCode: ${parts.join(", ")}.` : "Nothing needed masking.";
	return `${head} ${secrets > 0 ? `${maskNoun("secret", secrets)} redacted; those stay masked.` : "No secrets recognized."}`;
}

export function planReport(draft: ReportDraft, options: PlanOptions): ReportPlan {
	const identity = draftIdentity(draft, options.identity);
	const rendered = renderReport(draft, identity, options.reviewed ?? true);
	const gates = validateDraft(draft, rendered);
	if (!isFixedPoint(rendered, identity, draft.unmasked))
		gates.push("Scrubbing the report again would change it; edit the text so every masked value is gone.");
	const left = issueCanaryFinding(rendered, identity);
	if (left !== null) gates.push(issueCanaryGate(left));
	let rateWarning: string | null = null;
	if (options.stateDir !== undefined) {
		try {
			rateWarning = recentSends(options.stateDir).warning;
		} catch {
			// A damaged outbox gives no warning here; sending reports the damage.
		}
	}
	return {
		postedAs: postedAs(options.transport),
		destination: DESTINATION,
		rendered,
		masks: rendered.masks,
		maskSummary: maskSummary(rendered.masks),
		actions: planActions(options.transport),
		bundle: null,
		consent: "none",
		credit: draft.credit === true,
		gates,
		rateWarning,
	};
}

interface ComposeReportInput {
	kind: ReportKind;
	surface: ReportSurface;
	title?: string;
	happened?: string;
	/** The session the report is about; its observations fill "What PanCode observed". */
	session?: { id: string; observations: ReadonlyArray<ReportObservation>; facts?: ReportSessionFacts } | null;
	environment?: ReportEnvironment;
	/** The offer the operator answered with /report: its trigger, cause and fingerprint replace the derived ones. */
	offer?: ReportOfferPrefill | null;
	now?: Date;
}

export interface ReportOfferPrefill {
	trigger: "internal" | "crash" | "repeated";
	cause: string;
	fingerprint: string;
	crash?: { name: string; frames: ReadonlyArray<{ fn: string; module: string }>; message: string };
}

/**
 * A new operator draft. With a session, its last turn's cause is recorded; an `internal` cause makes the report
 * machine-triggered, with a fingerprint the dedup step can match exactly.
 */
export function composeReportDraft(input: ComposeReportInput): ReportDraft {
	const now = input.now ?? new Date();
	const environment = input.environment ?? reportEnvironment(input.surface, input.session?.facts);
	const observed = [...(input.session?.observations ?? [])];
	const ended = observed.find((observation) => observation.code === "turn-ended");
	const offer = input.offer ?? null;
	const cause = offer !== null ? offer.cause : ended?.code === "turn-ended" ? ended.values.cause : null;
	const trigger = offer !== null ? offer.trigger : cause === "internal" ? "internal" : "operator";
	const crash = offer?.crash;
	if (crash !== undefined)
		observed.unshift({
			code: "crash",
			values: { name: crash.name, frames: crash.frames.map((frame) => `${frame.fn}@${frame.module}`) },
		});
	// The crash message is raw text from the record, so it goes where the operator's words go and is scrubbed with them.
	// Its escapes and hidden characters are stripped, or the gate refuses text the review cannot show.
	const happened =
		input.happened?.trim() || (crash ? `PanCode crashed: ${crash.name}: ${stripHiddenText(crash.message)}`.trim() : "");
	return {
		id: newReportId(now.getTime()),
		createdAt: now.toISOString(),
		kind: input.kind,
		origin: "operator",
		title: input.title?.trim() ?? "",
		sections: { happened, operatorWords: "", expected: "", reproduce: "", notKnown: [] },
		observed,
		environment,
		includeModel: true,
		area: null,
		trigger,
		cause,
		fingerprint:
			offer !== null
				? offer.fingerprint
				: trigger === "internal"
					? reportFingerprint({ trigger, cause, version: environment.pancode })
					: null,
		links: [],
		sessionId: input.session?.id ?? null,
		unmasked: [],
	};
}

const TEMPLATE_GUIDE = [
	"<!--",
	"Write what happened below. Lines inside comments like this one are removed.",
	"After you save, PanCode masks paths, host names and secrets again and shows the exact text before anything is sent.",
	"-->",
];

/** The draft as an editable document: a `Title:` line, then the sections a person writes, under their headings. */
export function reportEditTemplate(draft: ReportDraft): string {
	const block = (heading: string, text: string) => `### ${heading}\n\n${text.trim()}\n`;
	return [
		`Title: ${draft.title.trim()}`,
		"",
		...TEMPLATE_GUIDE,
		"",
		block(REPORT_HEADINGS.happened, draft.sections.happened),
		block(REPORT_HEADINGS.expected, draft.sections.expected),
		block(REPORT_HEADINGS.reproduce, draft.sections.reproduce),
	].join("\n");
}

const TEMPLATE_SECTIONS: ReadonlyArray<[string, "happened" | "expected" | "reproduce"]> = [
	[REPORT_HEADINGS.happened.toLowerCase(), "happened"],
	[REPORT_HEADINGS.expected.toLowerCase(), "expected"],
	[REPORT_HEADINGS.reproduce.toLowerCase(), "reproduce"],
];

/** The draft with an edited template read back; text before the first heading other than the title is kept in "What happened". */
export function applyReportEdit(draft: ReportDraft, text: string): ReportDraft {
	const lines = text.replace(/<!--[\s\S]*?(?:-->|$)/gu, "").split(/\r?\n/u);
	let title = draft.title;
	let titleRead = false;
	const found: Record<"happened" | "expected" | "reproduce", string[]> = { happened: [], expected: [], reproduce: [] };
	let current: keyof typeof found = "happened";
	for (const line of lines) {
		const titleMatch = titleRead ? null : /^title:\s*(.*)$/iu.exec(line);
		if (titleMatch !== null) {
			title = (titleMatch[1] ?? "").trim();
			titleRead = true;
			continue;
		}
		const heading = /^#{1,6}\s+(.*?)\s*$/u.exec(line);
		const section = heading ? TEMPLATE_SECTIONS.find(([name]) => name === heading[1]?.toLowerCase()) : undefined;
		if (section !== undefined) {
			current = section[1];
			continue;
		}
		found[current].push(line);
	}
	const join = (parts: string[]) => parts.join("\n").trim();
	return {
		...draft,
		title,
		sections: {
			...draft.sections,
			happened: join(found.happened),
			expected: join(found.expected),
			reproduce: join(found.reproduce),
		},
	};
}

/** What the reporter may do when the search found a match; null when the verdict needs no choice. */
export type DuplicateChoice = "comment" | "new" | "stop";

function duplicateOptions(verdict: RelatedVerdict): Array<{ value: DuplicateChoice; label: string }> | null {
	if (verdict.kind === "comment")
		return [
			{ value: "comment", label: `Add mine to #${verdict.issue.number} (a +1 and my details as a comment)` },
			{ value: "new", label: `File a new issue that links #${verdict.issue.number}` },
			{ value: "stop", label: "Cancel" },
		];
	if (verdict.kind === "upgrade")
		return [
			{ value: "stop", label: `Upgrade first: ${verdict.latest} is out and #${verdict.issue.number} was closed` },
			{ value: "new", label: `Report anyway, linking #${verdict.issue.number}` },
		];
	if (verdict.kind === "regression")
		return [
			{ value: "new", label: `File it as a regression of #${verdict.issue.number} (the title gains "regression:")` },
			{ value: "stop", label: "Cancel" },
		];
	return null;
}

/** One line per match, for the duplicates step. */
export function relatedLine(issue: RelatedIssue): string {
	const fixed = issue.fixedIn !== null ? ` · fixed in ${issue.fixedIn}` : "";
	return `#${issue.number}  ${issue.state}  ${issue.title}${fixed}`;
}

/** Shared transport detection for dialog and text report hosts. */
export function detectHostReportTransport(
	deps: Pick<ReportHostDeps, "detect">,
	env: NodeJS.ProcessEnv,
	gh: string | null,
): Promise<ReportTransport> {
	return (deps.detect ?? ((e) => detectTransport(e, { findGh: () => gh })))(env).catch(
		(): ReportTransport => ({ kind: "file" }),
	);
}

/** Shared `runReportSend` options and duplicate-choice dispatch for dialog and text report hosts. */
export function hostReportSendDeps(options: {
	deps: ReportHostDeps;
	env: NodeJS.ProcessEnv;
	identity: LocalIdentity;
	transport: ReportTransport;
	choices: { replyCheck?: boolean; duplicate?: { comment: number } | "new" };
	includeReplyCheck: boolean;
	onDuplicate: (verdict: RelatedVerdict, allowed: DuplicateChoice[], number: number | null) => void;
}): ReportFlowDeps {
	const { deps, env } = options;
	return {
		stateDir: deps.stateDir,
		identity: options.identity,
		transport: options.transport,
		env,
		...(options.includeReplyCheck && options.choices.replyCheck === true ? { replyCheck: true } : {}),
		...(deps.run !== undefined ? { run: deps.run } : {}),
		...(deps.open !== undefined ? { open: deps.open } : {}),
		...(deps.now !== undefined ? { now: deps.now } : {}),
		related: {
			...(deps.changelog !== undefined ? { changelog: deps.changelog } : {}),
			...(deps.now !== undefined ? { now: deps.now } : {}),
		},
		chooseDuplicate: async (verdict, choices) => {
			const allowed = choices.map((option) => option.value);
			const wanted = options.choices.duplicate;
			const number = "issue" in verdict ? verdict.issue.number : null;
			if (wanted === "new" && allowed.includes("new")) return "new";
			if (typeof wanted === "object" && wanted.comment === number && allowed.includes("comment")) return "comment";
			options.onDuplicate(verdict, allowed, number);
			return "stop";
		},
	};
}

interface ReportFlowDeps extends SendDeps {
	identity: LocalIdentity;
	transport: ReportTransport;
	related?: RelatedDeps;
	/** The reporter ticked the daily reply check for this report (R-14); off unless asked. */
	replyCheck?: boolean;
	/** As in `PlanOptions`: false when the send skipped the review screen. */
	reviewed?: boolean;
	/** Asked only when the search found an open match, a fixed closed match or a fix in a newer version. */
	chooseDuplicate: (
		verdict: RelatedVerdict,
		options: Array<{ value: DuplicateChoice; label: string }>,
	) => Promise<DuplicateChoice>;
}

interface SentReportOutcome {
	kind: "sent";
	result: SendResult;
	draft: ReportDraft;
	rendered: RenderedReport;
	verdict: RelatedVerdict;
}

export type ReportFlowOutcome = SentReportOutcome | { kind: "stopped"; draft: ReportDraft; verdict: RelatedVerdict };

/**
 * The send step every surface runs after the reporter pressed send: search, ask about a match, then file, add to the
 * match or open the browser. A regression or a linked new issue re-renders the draft so its title and block say so.
 */
export async function runReportSend(
	draft: ReportDraft,
	rendered: RenderedReport,
	deps: ReportFlowDeps,
): Promise<ReportFlowOutcome> {
	// Every surface checks the gates before it offers send; this keeps a caller that skipped them from posting.
	const gates = validateDraft(draft, rendered);
	if (!isFixedPoint(rendered, deps.identity, draft.unmasked)) gates.push("scrubbing the report again would change it");
	if (gates.length > 0) {
		saveReportDraft(deps.stateDir, draft);
		const path = writeReportMarkdown(deps.stateDir, draft.id, rendered.body);
		return {
			kind: "sent",
			result: {
				status: "failed",
				reason: `cannot send yet: ${gates.map((gate) => gate.replace(/\.$/, "")).join("; ")}`,
				path,
			},
			draft,
			rendered,
			verdict: { kind: "create", upgradeHint: null },
		};
	}
	// A create that may have filed is checked before the search, which could find that very issue and stop as a duplicate.
	if (deps.transport.kind === "gh") {
		const last = await checkLastAttempt(draft.id, deps.transport, deps);
		if (last.status !== "unfiled") {
			const path = writeReportMarkdown(deps.stateDir, draft.id, rendered.body);
			const result: SendResult =
				last.status === "filed"
					? { status: "sent", url: last.url, number: last.number, adopted: true }
					: { status: "failed", reason: last.reason, path };
			return { kind: "sent", result, draft, rendered, verdict: { kind: "create", upgradeHint: null } };
		}
	}
	const related = await findRelated(draft, rendered, deps.transport, {
		...deps.related,
		...(deps.run !== undefined ? { run: deps.run } : {}),
		...(deps.env !== undefined ? { env: deps.env } : {}),
	});
	const verdict = related.verdict;
	const options = duplicateOptions(verdict);
	const choice = options === null ? null : await deps.chooseDuplicate(verdict, options);
	if (choice === "stop") {
		saveReportDraft(deps.stateDir, draft);
		updateOutbox(deps.stateDir, draft.id, {
			kind: draft.kind,
			title: rendered.title,
			state: "draft",
			...(draft.sessionId !== null ? { sessionId: draft.sessionId } : {}),
		});
		return { kind: "stopped", draft, verdict };
	}
	let final = applyVerdict(draft, verdict);
	if (choice === "new" && "issue" in verdict && !final.links.includes(verdict.issue.number))
		final = { ...final, links: [...final.links, verdict.issue.number] };
	const route = routeFor(final.kind);
	const commenting = choice === "comment" && verdict.kind === "comment";
	const finalRendered = final === draft ? rendered : renderReport(final, deps.identity, deps.reviewed ?? true);
	saveReportDraft(deps.stateDir, final);
	const action =
		commenting && verdict.kind === "comment"
			? { kind: "comment" as const, number: verdict.issue.number, body: renderComment(finalRendered, final) }
			: { kind: "create" as const };
	const result = await sendReport(finalRendered, route, deps.transport, action, {
		...deps,
		identity: draftIdentity(final, deps.identity),
	});
	const filed = result.status === "sent" || result.status === "commented" || result.status === "reacted";
	const now = (deps.now ?? (() => new Date()))().toISOString();
	const facts = {
		kind: final.kind,
		title: finalRendered.title,
		consent: "none",
		credit: final.credit === true,
		...(final.sessionId !== null ? { sessionId: final.sessionId } : {}),
		...(deps.replyCheck === true && filed ? { replyCheck: (deps.now ?? (() => new Date()))().toISOString() } : {}),
	};
	if (result.status === "commented" || result.status === "reacted") {
		updateOutbox(deps.stateDir, final.id, {
			...facts,
			route: "issue",
			transport: "gh",
			state: "sent",
			url: result.url,
			number: result.number,
			sentAt: now,
		});
		// Remove the transient comment body file once posted; failed sends keep it so the reporter can reuse it.
		if (result.status === "commented") deleteReportCommentDraft(deps.stateDir, final.id);
	} else if (result.status !== "failed") updateOutbox(deps.stateDir, final.id, facts);
	return {
		kind: "sent",
		result,
		draft: final,
		rendered: finalRendered,
		verdict,
	};
}

/** The advice to upgrade that comes with a new report, when a newer version is out. A batch gives it once, at its end. */
export function upgradeHint({ result, verdict }: Pick<SentReportOutcome, "result" | "verdict">): string | null {
	return result.status !== "failed" && verdict.kind === "create" ? verdict.upgradeHint : null;
}

/** What one send came to, for every surface that sends a single report: its line, then the advice to upgrade. */
export function sentLine(outcome: Pick<SentReportOutcome, "result" | "verdict">): string {
	const hint = upgradeHint(outcome);
	return hint === null ? resultLine(outcome.result) : `${resultLine(outcome.result)}\n${hint}`;
}

/** What one send came to, in one line. */
export function resultLine(result: SendResult): string {
	switch (result.status) {
		case "sent":
			return `Sent: ${result.url}`;
		case "commented":
			return `Added to #${result.number}: ${result.url}`;
		case "reacted":
			return `Added a +1 to #${result.number}: ${result.url}`;
		case "opened":
			return `Opened your browser at ${result.url.split("?")[0]}; submit the form there to post it. The full text is in ${result.path}${result.cut ? " (the link holds only part of it)" : ""}.`;
		case "written":
			return `Wrote ${result.path}. Post it at ${result.url}.`;
		case "failed":
			return `Not sent: ${result.reason}. The text is in ${result.path}.`;
	}
}

export const REPORT_THANKS = "Thank you. Reports like this are how PanCode gets fixed.";
export const REPORT_DRAFT_SAVED = "saved as a draft; /report status";

/** One report as every status view lists it: the outbox, plus saved drafts the outbox has no entry for. */
export interface ReportRow {
	id: string;
	kind: ReportKind;
	title: string;
	state: string;
	url: string | null;
	consent: string;
	credit: boolean;
	bundle: boolean;
	/** On when the reporter asked PanCode to check for replies once a day. */
	replyCheck: boolean;
	/** What GitHub last said about it: "OPEN, 2 comments, checked <time>". */
	lastSeen: string | null;
}

/** Every report on this machine, newest first. */
export function reportRows(stateDir: string): ReportRow[] {
	const outbox = readOutbox(stateDir);
	const rows: ReportRow[] = Object.entries(outbox).map(([id, entry]) => ({
		id,
		kind: entry.kind,
		title: entry.title,
		state: entry.state,
		url: entry.url,
		consent: entry.consent,
		credit: entry.credit,
		bundle: entry.bundle !== null,
		replyCheck: Boolean(entry.replyCheck),
		lastSeen:
			entry.lastSeen !== null
				? `${entry.lastSeen.state}, ${entry.lastSeen.comments} comment${entry.lastSeen.comments === 1 ? "" : "s"}, checked ${entry.lastSeen.at}`
				: null,
	}));
	for (const id of listReportDrafts(stateDir)) {
		if (outbox[id] !== undefined) continue;
		const draft = readReportDraft(stateDir, id);
		if (draft !== null)
			rows.push({
				id,
				kind: draft.kind,
				title: draft.title,
				state: "draft",
				url: null,
				consent: "none",
				credit: draft.credit === true,
				bundle: false,
				replyCheck: false,
				lastSeen: null,
			});
	}
	return rows.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
}

/** Safe session-scoped metadata for the agent's `report(action="status")` view. */
export interface SessionReportStatusRow {
	id: string;
	state: OutboxState;
	kind: ReportKind;
	title: string;
	createdAt: string | null;
	updatedAt: string | null;
	url: string | null;
	number: number | null;
}

const PUBLISHED_STATES: ReadonlySet<OutboxState> = new Set(["sent", "opened", "written"]);

/** Reports strictly belonging to `sessionId`, safe metadata only, newest first by id (ULID descending). */
export function sessionReportStatus(stateDir: string, sessionId: string): SessionReportStatusRow[] {
	if (sessionId.length === 0) return [];
	const outbox = readOutbox(stateDir);
	const rows: SessionReportStatusRow[] = [];
	for (const [id, entry] of Object.entries(outbox)) {
		const draft = readReportDraft(stateDir, id);
		const owned = entry.sessionId === sessionId || (entry.sessionId === undefined && draft?.sessionId === sessionId);
		if (!owned) continue;
		const published = PUBLISHED_STATES.has(entry.state);
		rows.push({
			id,
			state: entry.state,
			kind: entry.kind,
			title: stripHiddenText(entry.title),
			createdAt: draft?.createdAt ?? null,
			updatedAt: entry.updatedAt ?? entry.sentAt ?? draft?.createdAt ?? null,
			url: published ? entry.url : null,
			number: published ? entry.number : null,
		});
	}
	for (const id of listReportDrafts(stateDir)) {
		if (outbox[id] !== undefined) continue;
		const draft = readReportDraft(stateDir, id);
		if (draft === null || draft.sessionId !== sessionId) continue;
		rows.push({
			id,
			state: "draft",
			kind: draft.kind,
			title: stripHiddenText(draft.title),
			createdAt: draft.createdAt,
			updatedAt: draft.createdAt,
			url: null,
			number: null,
		});
	}
	return rows.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
}

/** Snapshot of a saved draft and its outbox metadata at review time, to detect concurrent changes before send or forget. */
export interface ReportDraftSnapshot {
	id: string;
	draftDigest: string;
	outboxState: OutboxState | null;
	outboxUpdatedAt: string | null;
}

function draftContentDigest(draft: ReportDraft): string {
	return sha256Hex(JSON.stringify(draft));
}

function snapshotMatches(draft: ReportDraft | null, entry: OutboxEntry | null, expected: ReportDraftSnapshot): boolean {
	if (draft === null || draft.id !== expected.id) return false;
	if (draftContentDigest(draft) !== expected.draftDigest) return false;
	const state = entry?.state ?? null;
	const updatedAt = entry?.updatedAt ?? null;
	return state === expected.outboxState && updatedAt === expected.outboxUpdatedAt;
}

/** Capture the on-disk saved draft and outbox metadata under the outbox lock so later send/forget can detect drift. */
export function snapshotReportDraft(stateDir: string, id: string): ReportDraftSnapshot | null {
	return withOutboxLockSync(stateDir, () => {
		const draft = readReportDraft(stateDir, id);
		if (draft === null) return null;
		const entry = outboxEntry(stateDir, id);
		return {
			id,
			draftDigest: draftContentDigest(draft),
			outboxState: entry?.state ?? null,
			outboxUpdatedAt: entry?.updatedAt ?? null,
		};
	});
}

/** Verify under the outbox lock that the on-disk saved draft and outbox entry still match the reviewed snapshot. */
export function verifyReportDraftSnapshot(
	stateDir: string,
	id: string,
	expected: ReportDraftSnapshot,
): { ok: true } | { ok: false; reason: string } {
	return withOutboxLockSync(stateDir, () => {
		const draft = readReportDraft(stateDir, id);
		const entry = outboxEntry(stateDir, id);
		if (!snapshotMatches(draft, entry, expected))
			return { ok: false, reason: "draft changed since review; reopen review to confirm" };
		return { ok: true };
	});
}

function forgetReportUnlocked(
	stateDir: string,
	id: string,
	expected?: ReportDraftSnapshot,
): { ok: true; message: string } | { ok: false; reason: string } {
	const entry = outboxEntry(stateDir, id);
	const draft = readReportDraft(stateDir, id);
	const sessionId = entry?.sessionId ?? draft?.sessionId ?? null;
	if (entry?.state === "sending")
		return {
			ok: false,
			reason: `the last attempt to send ${id} may have been filed; run pancode report send ${id} in a terminal to check (it asks before sending), then forget it`,
		};
	if (expected !== undefined && !snapshotMatches(draft, entry, expected))
		return { ok: false, reason: "draft changed since review; reopen review to confirm" };
	if (entry?.state === "sent") {
		const left = `${id} already left this machine${entry.url !== null ? ` (${entry.url})` : ""}`;
		if (entry.bundle === null)
			return { ok: false, reason: `${left}. PanCode cannot withdraw a public report; edit or close it on GitHub.` };
		deleteReportBundleUnlocked(stateDir, id);
		return {
			ok: true,
			message: `deleted the diagnostic bundle of ${id} from this machine. The report itself ${left.slice(id.length + 1)}; PanCode cannot withdraw it, so edit or close it on GitHub`,
		};
	}
	if (entry === null && draft === null) return { ok: false, reason: `no report ${id}` };
	const bundled = (entry?.bundle ?? null) !== null;
	deleteReportBundleUnlocked(stateDir, id);
	deleteReportDraft(stateDir, id);
	if (entry !== null)
		updateOutboxUnlocked(stateDir, id, {
			kind: entry.kind,
			title: entry.title,
			state: "withdrawn",
			...(sessionId !== null ? { sessionId } : {}),
		});
	else if (draft !== null && draft.sessionId !== null)
		updateOutboxUnlocked(stateDir, id, {
			kind: draft.kind,
			title: draft.title,
			state: "withdrawn",
			sessionId: draft.sessionId,
		});
	return { ok: true, message: `forgot ${id}; its local draft${bundled ? " and diagnostic bundle are" : " is"} deleted` };
}

/**
 * Delete what this machine keeps of a report: a draft and its bundle, or, for a posted report, its diagnostic bundle.
 * The public issue itself is refused: PanCode cannot withdraw a public post. One whose last create may have been filed
 * waits until `report send` checks GitHub and finds nothing.
 */
export function forgetReport(
	stateDir: string,
	id: string,
	expected?: ReportDraftSnapshot,
): { ok: true; message: string } | { ok: false; reason: string } {
	return withOutboxLockSync(stateDir, () => forgetReportUnlocked(stateDir, id, expected));
}
