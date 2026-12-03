// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The board as text: what a worker's prompt and `ledger read` show, and what main gets back from a peers batch. It
 * renders the entries a reader can already see and nothing else, so every caller passes its own view.
 *
 * A finding is corroborated when two runs cite the same path, a failed review marks its target disputed, and a live
 * claim names the other seats' live claims its scope overlaps. Under a character budget the oldest contributions go
 * first; the caller's preamble lines (assignments, findings from run records) survive longest.
 */
import { isAbsolute, relative } from "node:path";
import { relativePathEscapes } from "../../core/path-containment.js";
import type { LedgerEntry } from "../../lib/worker-wire/agentives.js";
import {
	type ClassifiedSubmission,
	classifySubmissions,
	type DerivationSummary,
	type SubmissionRecord,
} from "./derivation.js";

export const LEDGER_BOARD_MAX_CHARS = 4000;

/** The fields the board reads; a view entry, a wire entry and a stored entry all have them. */
export type BoardEntry = Pick<LedgerEntry, "id" | "seq" | "author" | "body" | "refs" | "to" | "collective" | "task">;

export interface BoardOptions {
	maxChars?: number;
	/** Pre-rendered lines the caller owns, one per assignment. */
	assignments?: ReadonlyArray<string>;
	/** Pre-rendered findings from run records. */
	runFindings?: ReadonlyArray<string>;
	/** `answeredKey(run, claim)` of findings the run record already reports, so the board does not repeat them. */
	answered?: ReadonlySet<string>;
	/**
	 * The reader's seat (`m2`) or `main`, and every entry it can see, however the board was filtered: the board then
	 * opens with the seats the reader can address, its own marked.
	 */
	roster?: { self: string; entries: ReadonlyArray<BoardEntry> };
}

type CorroborationState =
	| "corroborated (independent)"
	| "corroborated (exposure possible)"
	| "corroborated"
	| "uncorroborated"
	| "ungrounded lead";

function oneLine(value: string): string {
	return value.replace(/\s+/gu, " ").trim();
}

export function answeredKey(run: string, claim: string): string {
	return `${run}\0${oneLine(claim)}`;
}

function normalizeScopePrefix(value: string): string {
	return value.trim().replace(/\/+$/u, "");
}

function prefixesOverlap(left: string, right: string): boolean {
	const a = normalizeScopePrefix(left);
	const b = normalizeScopePrefix(right);
	if (a.length === 0 || b.length === 0) return false;
	if (a === b) return true;
	return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** The path a finding cites, keyed so `./src/a.ts`, `src/a.ts` and its absolute form under the cwd agree. */
function citedPathKey(path: string): string {
	const trimmed = path.trim();
	if (trimmed.length === 0) return trimmed;
	const absolute = isAbsolute(trimmed);
	const candidate = absolute ? relative(process.cwd(), trimmed) : trimmed;
	if (absolute && (candidate.length === 0 || relativePathEscapes(candidate))) return trimmed;
	const normalized = candidate
		.split("/")
		.filter((segment) => segment.length > 0 && segment !== ".")
		.join("/");
	return normalized.length === 0 ? trimmed : normalized;
}

/** Who wrote an entry, as one stable key: a member seat with its run, main, the operator, or the host. */
function authorKey(entry: BoardEntry): string {
	const { author } = entry;
	return author.principal === "member" ? `${entry.collective}/${author.member}/${author.run ?? ""}` : author.principal;
}

/** The run a contribution counts for: a member's own, or the run a host entry reports. */
function runOf(entry: BoardEntry): string | undefined {
	if (entry.body.kind === "attempt.end" || entry.body.kind === "submission") return entry.body.run;
	return entry.author.run;
}

function corroboration(entries: ReadonlyArray<BoardEntry>): Map<string, CorroborationState> {
	const seenByRun = new Map<string, number>();
	const seenByMember = new Map<string, number>();
	for (const { collective, body } of entries) {
		if ((body.kind !== "submission" && body.kind !== "attempt.end") || body.seen === undefined) continue;
		const member = `${collective}/${body.member}`;
		if (body.run !== undefined) seenByRun.set(body.run, Math.max(seenByRun.get(body.run) ?? 0, body.seen));
		seenByMember.set(member, Math.max(seenByMember.get(member) ?? 0, body.seen));
	}
	const runsByPath = new Map<string, Map<string, { seq: number; member?: string }>>();
	for (const entry of entries) {
		if (entry.body.kind !== "finding" || entry.body.path === undefined) continue;
		const key = citedPathKey(entry.body.path);
		const runs = runsByPath.get(key) ?? new Map<string, { seq: number; member?: string }>();
		const runKey = runOf(entry) ?? authorKey(entry);
		const existing = runs.get(runKey);
		if (existing === undefined || entry.seq < existing.seq) {
			runs.set(runKey, {
				seq: entry.seq,
				...(entry.author.member === undefined ? {} : { member: `${entry.collective}/${entry.author.member}` }),
			});
		}
		runsByPath.set(key, runs);
	}
	const pathState = new Map<string, CorroborationState>();
	for (const [key, runs] of runsByPath) {
		if (runs.size < 2) {
			pathState.set(key, "uncorroborated");
			continue;
		}
		const ordered = [...runs.entries()].sort((left, right) => left[1].seq - right[1].seq);
		const first = ordered[0];
		let observedCursor = false;
		let independent = false;
		for (const [runKey, info] of ordered.slice(1)) {
			const seen = seenByRun.get(runKey) ?? (info.member === undefined ? undefined : seenByMember.get(info.member));
			if (seen === undefined) continue;
			observedCursor = true;
			if (first !== undefined && first[1].seq > seen) {
				independent = true;
				break;
			}
		}
		pathState.set(
			key,
			independent ? "corroborated (independent)" : observedCursor ? "corroborated (exposure possible)" : "corroborated",
		);
	}
	const states = new Map<string, CorroborationState>();
	for (const entry of entries) {
		if (entry.body.kind !== "finding") continue;
		const path = entry.body.path;
		if (path === undefined) states.set(entry.id, "ungrounded lead");
		else states.set(entry.id, pathState.get(citedPathKey(path)) ?? "uncorroborated");
	}
	return states;
}

function classifyBoardSubmissions(entries: ReadonlyArray<BoardEntry>): {
	summary: DerivationSummary;
	byId: Map<string, ClassifiedSubmission>;
} {
	const records: SubmissionRecord[] = [];
	for (const entry of entries) {
		if (entry.body.kind !== "submission") continue;
		const { kind: _, ...body } = entry.body;
		records.push({ id: entry.id, seq: entry.seq, ...body });
	}
	const summary = classifySubmissions(records);
	return { summary, byId: new Map(summary.items.map((item) => [item.submission.id, item])) };
}

function submissionDerivationLabel(item: ClassifiedSubmission, form: "summary" | "line"): string | null {
	if (item.classification === undefined) return null;
	if (item.source === undefined || item.classification === "distinct") return "distinct";
	const ref = `${item.source.member}#${item.source.id}`;
	if (form === "summary") {
		const verb =
			item.classification === "reuse"
				? "reused after exposure"
				: item.classification === "derived"
					? "derived after exposure"
					: "independently reproduced without exposure";
		return `${ref} ${verb} by`;
	}
	return item.classification === "reuse"
		? `reuse of ${ref} (after cursor exposure)`
		: item.classification === "derived"
			? `derived from ${ref} (after cursor exposure)`
			: `independent reproduction of ${ref} (without cursor exposure)`;
}

function submissionSummaryLine(summary: DerivationSummary): string | null {
	if (summary.total === 0) return null;
	const grouped = new Map<string, { label: string; members: string[] }>();
	for (const item of summary.items) {
		if (item.source === undefined) continue;
		const label = submissionDerivationLabel(item, "summary");
		if (label === null) continue;
		const group = grouped.get(label) ?? { label, members: [] };
		group.members.push(item.submission.member);
		grouped.set(label, group);
	}
	const clauses = [...grouped.values()].map((group) => `${group.label} ${group.members.join(", ")}`);
	const note =
		clauses.length > 0 ? ` (${clauses.join("; ")}; exposure reflects cursor delivery, not proof of reading)` : "";
	const subs = `${summary.total} ${summary.total === 1 ? "submission" : "submissions"}`;
	const discs = `${summary.discoveries} ${summary.discoveries === 1 ? "discovery" : "discoveries"}`;
	const best =
		summary.best === undefined
			? ""
			: `; best ${summary.best.member}#${summary.best.id} (${summary.best.metric ?? summary.best.check}=${summary.best.value}, ${summary.best.direction})`;
	return `Submissions: ${subs}, ${discs}${best}${note}`;
}

function disputed(entries: ReadonlyArray<BoardEntry>): Set<string> {
	const targets = new Set<string>();
	for (const entry of entries) {
		if (entry.body.kind === "review" && !entry.body.passed) for (const ref of entry.refs ?? []) targets.add(ref);
	}
	return targets;
}

function released(entries: ReadonlyArray<BoardEntry>): Set<string> {
	const claims = new Set<string>();
	for (const entry of entries) if (entry.body.kind === "release") for (const ref of entry.refs ?? []) claims.add(ref);
	return claims;
}

function proposalStates(entries: ReadonlyArray<BoardEntry>): Map<string, string> {
	const states = new Map<string, string>();
	for (const entry of entries) {
		if (entry.body.kind === "graph.propose") states.set(entry.id, "pending");
	}
	for (const entry of entries) {
		if (entry.body.kind === "graph.revise") {
			for (const ref of entry.refs ?? []) {
				if (states.get(ref) === "pending") states.set(ref, `accepted by ${entry.id}`);
			}
		} else if (entry.body.kind === "review" && !entry.body.passed && entry.author.principal !== "member") {
			const target = entry.refs?.[0];
			if (target !== undefined && states.get(target) === "pending") {
				states.set(target, `refused: ${oneLine(entry.body.evidence)}`);
			}
		}
	}
	return states;
}

function isWorktreeMember(entry: BoardEntry, joins: ReadonlyMap<string, BoardEntry>): boolean {
	if (entry.author.principal !== "member" || entry.author.member === undefined) return false;
	const join = joins.get(`${entry.collective}/${entry.author.member}`);
	return join?.body.kind === "member.join" && join.body.worktree === true;
}

/** Live claims by other authors whose scope overlaps this claim's (worktree-isolated members never conflict). */
function overlaps(
	entry: BoardEntry,
	entries: ReadonlyArray<BoardEntry>,
	gone: ReadonlySet<string>,
	joins: ReadonlyMap<string, BoardEntry>,
): string[] {
	if (entry.body.kind !== "claim") return [];
	const scope = entry.body.scope;
	const entryWorktree = isWorktreeMember(entry, joins);
	return entries
		.filter(
			(other) =>
				other.seq < entry.seq &&
				other.body.kind === "claim" &&
				!gone.has(other.id) &&
				authorKey(other) !== authorKey(entry) &&
				!(entryWorktree && isWorktreeMember(other, joins)) &&
				other.body.scope.some((peer) => scope.some((mine) => prefixesOverlap(mine, peer))),
		)
		.map((other) => other.id);
}

function addressed(entry: BoardEntry): string {
	const to = entry.to === undefined ? "" : ` to ${entry.to.join(", ")}`;
	const refs = entry.refs === undefined ? "" : ` re ${entry.refs.join(", ")}`;
	return `${to}${refs}`;
}

interface RenderContext {
	states: ReadonlyMap<string, CorroborationState>;
	disputed: ReadonlySet<string>;
	released: ReadonlySet<string>;
	proposals: ReadonlyMap<string, string>;
	submissions: ReadonlyMap<string, ClassifiedSubmission>;
	joins: ReadonlyMap<string, BoardEntry>;
	all: ReadonlyArray<BoardEntry>;
}

function marks(entry: BoardEntry, context: RenderContext): string {
	const list: string[] = [];
	const state = context.states.get(entry.id);
	if (state !== undefined) list.push(state);
	if (context.disputed.has(entry.id)) list.push("disputed");
	if (context.released.has(entry.id)) list.push("released");
	const proposalState = context.proposals.get(entry.id);
	if (proposalState !== undefined) list.push(proposalState);
	return list.length > 0 ? ` [${list.join(", ")}]` : "";
}

/** One line for an entry, or null for a host fact the board does not show. */
function renderLine(entry: BoardEntry, context: RenderContext): string | null {
	const { body } = entry;
	switch (body.kind) {
		case "message":
			return `${entry.id} message${addressed(entry)}: ${oneLine(body.text)}`;
		case "claim": {
			const overlapping = context.released.has(entry.id)
				? []
				: overlaps(entry, context.all, context.released, context.joins);
			const note = overlapping.length > 0 ? ` (overlaps ${overlapping.join(", ")})` : "";
			return `${entry.id} claim ${body.scope.join(" ")}${note}: ${oneLine(body.intent)}${marks(entry, context)}`;
		}
		case "release":
			return `${entry.id} release${addressed(entry)}`;
		case "finding": {
			const citation = body.path === undefined ? "" : ` ${body.path}${body.line === undefined ? "" : `:${body.line}`}`;
			return `${entry.id} finding${citation}: ${oneLine(body.claim)}${marks(entry, context)}`;
		}
		case "review":
			return `${entry.id} review${addressed(entry)} ${body.passed ? "passed" : "failed"}: ${oneLine(body.evidence)}${marks(entry, context)}`;
		case "graph.propose":
			return `${entry.id} proposes ${body.tasks.length} task${body.tasks.length === 1 ? "" : "s"}: ${body.tasks.map((task) => oneLine(task.title)).join("; ")}${marks(entry, context)}`;
		case "attempt.end":
			return `${entry.id} final report (${body.outcome}${body.run === undefined ? "" : `, run ${body.run}`}): ${body.preview === undefined ? "no preview; the run record has the full report" : oneLine(body.preview)}`;
		case "submission": {
			const classified = context.submissions.get(entry.id);
			const check =
				body.check === undefined
					? "check none"
					: `check ${body.check.id}:${body.check.status}${body.check.value === undefined ? "" : ` ${body.check.metric ?? "value"}=${body.check.value}`}`;
			const tag = classified === undefined ? null : submissionDerivationLabel(classified, "line");
			const prefix = body.midRun === true ? "mid-run submission" : "submission";
			const retention = body.retention === undefined ? "" : ` (${body.retention})`;
			return `${entry.id} ${prefix} tree=${body.tree.slice(0, 12)} commit=${body.commit.slice(0, 12)}${retention} ${check}${tag === null ? "" : ` [${tag}]`}`;
		}
		default:
			return null;
	}
}

/** The heading line of one author's group. A member is named by its agent from its own `member.join`. */
function authorHeading(entry: BoardEntry, joins: ReadonlyMap<string, BoardEntry>): string {
	const { author } = entry;
	if (entry.body.kind === "attempt.end" || entry.body.kind === "submission") {
		const join = joins.get(`${entry.collective}/${entry.body.member}`);
		const agent = join?.body.kind === "member.join" ? join.body.agent : entry.body.member;
		return `${agent} (${entry.body.member}${entry.body.run === undefined ? "" : `, run ${entry.body.run}`}):`;
	}
	if (author.principal !== "member") return `${author.principal}:`;
	const join = joins.get(`${entry.collective}/${author.member}`);
	const agent = join?.body.kind === "member.join" ? join.body.agent : (author.member ?? "member");
	const node = author.node === undefined ? "" : `, node ${author.node}`;
	return `${agent} (${author.member}, run ${author.run ?? "?"}${node}):`;
}

function headingKey(entry: BoardEntry): string {
	if (entry.body.kind === "attempt.end" || entry.body.kind === "submission")
		return `${entry.collective}/${entry.body.member}/${entry.body.run ?? ""}`;
	return authorKey(entry);
}

function renderGroups(
	entries: ReadonlyArray<BoardEntry>,
	all: ReadonlyArray<BoardEntry>,
	submissions: ReadonlyMap<string, ClassifiedSubmission>,
	rosterEntries: ReadonlyArray<BoardEntry> = [],
): string {
	const joins = new Map<string, BoardEntry>();
	for (const entry of [...rosterEntries, ...all])
		if (entry.body.kind === "member.join") joins.set(`${entry.collective}/${entry.body.member}`, entry);
	const context: RenderContext = {
		states: corroboration(all),
		disputed: disputed(all),
		released: released(all),
		proposals: proposalStates(all),
		submissions,
		joins,
		all,
	};
	const groups = new Map<string, { heading: string; lines: string[] }>();
	for (const entry of entries) {
		const line = renderLine(entry, context);
		if (line === null) continue;
		const key = headingKey(entry);
		const group = groups.get(key) ?? { heading: authorHeading(entry, joins), lines: [] };
		group.lines.push(`  ${line}`);
		groups.set(key, group);
	}
	return [...groups.values()].flatMap((group) => [group.heading, ...group.lines]).join("\n");
}

/** True when an entry has a board line. */
function shown(entry: BoardEntry): boolean {
	switch (entry.body.kind) {
		case "message":
		case "claim":
		case "release":
		case "finding":
		case "review":
		case "graph.propose":
		case "attempt.end":
		case "submission":
			return true;
		default:
			return false;
	}
}

/** Board contributions in the entries, for a caller deciding whether there is a board to show. */
export function boardContributions(entries: ReadonlyArray<BoardEntry>): number {
	return entries.filter(shown).length;
}

export function renderLedgerBoard(entries: ReadonlyArray<BoardEntry>, options: BoardOptions = {}): string {
	const ordered = [...entries].sort((left, right) => left.seq - right.seq);
	const answered = options.answered;
	let visible = ordered.filter(
		(entry) =>
			shown(entry) &&
			!(
				answered !== undefined &&
				entry.body.kind === "finding" &&
				answered.has(answeredKey(runOf(entry) ?? "", entry.body.claim))
			),
	);
	const assignments = options.assignments ?? [];
	const findings = [...(options.runFindings ?? [])];
	const classificationSource =
		options.roster !== undefined ? [...options.roster.entries].sort((left, right) => left.seq - right.seq) : ordered;
	const { summary: submissionSummary, byId: classifiedSubmissions } = classifyBoardSubmissions(classificationSource);
	const submissionLine = visible.some((entry) => entry.body.kind === "submission")
		? submissionSummaryLine(submissionSummary)
		: null;
	const seats = new Map<string, string>();
	if (options.roster !== undefined) {
		const titles = new Map<string, string>();
		for (const entry of [...options.roster.entries].sort((left, right) => left.seq - right.seq)) {
			const { body } = entry;
			if (body.kind === "graph.revise") {
				for (const { task, def } of [...body.add, ...body.revise]) titles.set(`${entry.collective}/${task}`, def.title);
			} else if (body.kind === "task.assign") {
				const title = entry.task === undefined ? undefined : titles.get(`${entry.collective}/${entry.task}`);
				seats.set(body.member, oneLine(title ?? seats.get(body.member) ?? body.member));
			} else if (body.kind === "member.join" && seats.get(body.member) === body.member) {
				seats.set(body.member, oneLine(body.agent));
			}
		}
	}
	const named = [...seats].map(([seat, name]) =>
		[seat, ...(name === seat ? [] : [name]), ...(seat === options.roster?.self ? ["(you)"] : [])].join(" "),
	);
	for (;;) {
		const text = [
			...(named.length > 0 ? [`Seats: ${named.join(", ")}`] : []),
			...(assignments.length > 0 ? ["Assignments:", ...assignments] : []),
			...(submissionLine !== null ? [submissionLine] : []),
			...(findings.length > 0 ? ["Findings (from run record):", ...findings] : []),
			...(visible.length > 0
				? [renderGroups(visible, ordered, classifiedSubmissions, options.roster?.entries)]
				: assignments.length === 0 && findings.length === 0 && submissionLine === null
					? ["No peer contributions yet."]
					: []),
		].join("\n");
		if (options.maxChars === undefined || text.length <= options.maxChars) return text;
		if (visible.length > 0) visible = visible.slice(1);
		else if (findings.length > 0) findings.pop();
		// Known assignments survive even when they alone exceed the budget.
		else return text;
	}
}
