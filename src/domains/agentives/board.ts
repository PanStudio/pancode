// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The board as text: what a worker's prompt and `ledger read` show, and what main gets back from a peers batch. It
 * renders the entries a reader can already see and nothing else, so every caller passes its own view.
 *
 * A finding is corroborated when two runs cite the same path, a failed review marks its target disputed, and a live
 * claim names the other seats' live claims its scope overlaps. Under a character budget the oldest contributions go
 * first; the caller's assignment lines survive longest.
 */
import { isAbsolute, relative } from "node:path";
import { relativePathEscapes } from "../../core/path-containment.js";
import type { BodyOf, LedgerEntry } from "../../lib/worker-wire/agentives.js";
import {
	type ClassifiedSubmission,
	classifySubmissions,
	type DerivationSummary,
	type SubmissionRecord,
} from "./derivation.js";

export const LEDGER_BOARD_MAX_CHARS = 4000;

/** The fields the board reads; a view entry, a wire entry and a stored entry all have them. */
type BoardEntry = Pick<LedgerEntry, "id" | "seq" | "author" | "body" | "refs" | "to" | "collective" | "task"> & {
	at?: string;
};

interface BoardOptions {
	maxChars?: number;
	/** Pre-rendered lines the caller owns, one per assignment. */
	assignments?: ReadonlyArray<string>;
	/**
	 * Set when the reader holds each run's printed answer: how a run ended is left out, and so is a finding post whose
	 * `answeredKey(run, claim)` is here.
	 */
	answered?: ReadonlySet<string>;
	/**
	 * The reader's seat (`m2`) or `main`, and every entry it can see, however the board was filtered: the board then
	 * opens with the seats the reader can address, its own marked. When `collective` is set, only seats of that
	 * collective populate `Seats:`, while all entries still resolve cross-collective member names and worktree flags.
	 */
	roster?: { self: string; entries: ReadonlyArray<BoardEntry>; collective?: string };
	/** The reader's collective, when no `roster` is passed; entries from other collectives prefix their collective id. */
	localCollective?: string;
	/** Shared board entries from sibling sessions' ledgers in the same workspace. */
	workspacePeers?: ReadonlyArray<{ ledger: string; entries: ReadonlyArray<BoardEntry> }>;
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

function prefixesOverlap(left: string, right: string): boolean {
	const a = left.trim().replace(/\/+$/u, "");
	const b = right.trim().replace(/\/+$/u, "");
	if (a.length === 0 || b.length === 0) return false;
	return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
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
	for (const { body } of entries) {
		if ((body.kind !== "submission" && body.kind !== "attempt.end") || body.seen === undefined) continue;
		if (body.run !== undefined) seenByRun.set(body.run, Math.max(seenByRun.get(body.run) ?? 0, body.seen));
	}
	const runsByPath = new Map<string, Map<string, number>>();
	for (const entry of entries) {
		if (entry.body.kind !== "finding" || entry.body.path === undefined) continue;
		const key = citedPathKey(entry.body.path);
		const runs = runsByPath.get(key) ?? new Map<string, number>();
		const runKey = runOf(entry) ?? authorKey(entry);
		const existing = runs.get(runKey);
		if (existing === undefined || entry.seq < existing) runs.set(runKey, entry.seq);
		runsByPath.set(key, runs);
	}
	const pathState = new Map<string, CorroborationState>();
	for (const [key, runs] of runsByPath) {
		if (runs.size < 2) {
			pathState.set(key, "uncorroborated");
			continue;
		}
		const ordered = [...runs.entries()].sort((left, right) => left[1] - right[1]);
		const first = ordered[0];
		let observedCursor = false;
		let independent = false;
		for (const [runKey] of ordered.slice(1)) {
			const seen = seenByRun.get(runKey);
			if (seen === undefined) continue;
			observedCursor = true;
			if (first !== undefined && first[1] > seen) {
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

function submissionDerivationLabel(item: ClassifiedSubmission): string | null {
	if (item.classification === undefined) return null;
	if (item.classification === "distinct") return "distinct";
	const ref = `${item.source.member}#${item.source.id}`;
	if (item.classification === "reuse") return `reuse of ${ref} (after cursor exposure)`;
	if (item.classification === "derived") {
		return `derived from ${ref} (${item.source.basis}, after cursor exposure)`;
	}
	return `independent reproduction of ${ref} (without cursor exposure)`;
}

function submissionSummaryLine(summary: DerivationSummary): string | null {
	if (summary.total === 0) return null;
	const grouped = new Map<string, string[]>();
	for (const item of summary.items) {
		if (item.source === undefined) continue;
		const label = submissionDerivationLabel(item);
		if (label === null) continue;
		const members = grouped.get(label) ?? [];
		members.push(item.submission.member);
		grouped.set(label, members);
	}
	const clauses = [...grouped.entries()].map(([label, members]) => `${members.join(", ")}: ${label}`);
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

function isWorktreeMember(entry: BoardEntry, joins: ReadonlyMap<string, BodyOf<"member.join">>): boolean {
	return (
		entry.author.principal === "member" &&
		entry.author.member !== undefined &&
		joins.get(`${entry.collective}/${entry.author.member}`)?.worktree === true
	);
}

/** Live claims by other authors whose scope overlaps this claim's (worktree-isolated members never conflict). */
function overlaps(
	entry: BoardEntry,
	entries: ReadonlyArray<BoardEntry>,
	gone: ReadonlySet<string>,
	joins: ReadonlyMap<string, BodyOf<"member.join">>,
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
	joins: ReadonlyMap<string, BodyOf<"member.join">>;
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
			const tag = classified === undefined ? null : submissionDerivationLabel(classified);
			const prefix = body.midRun === true ? "mid-run submission" : "submission";
			const retention = body.retention === undefined ? "" : ` (${body.retention})`;
			return `${entry.id} ${prefix} tree=${body.tree.slice(0, 12)} commit=${body.commit.slice(0, 12)}${retention} ${check}${tag === null ? "" : ` [${tag}]`}`;
		}
		default:
			return null;
	}
}

interface HeadingScope {
	localCollective?: string;
	multiCollective: boolean;
	peerLedger?: string;
}

function shouldPrefixCollective(entry: BoardEntry, scope: HeadingScope): boolean {
	if (scope.peerLedger !== undefined) return true;
	if (scope.localCollective !== undefined) return entry.collective !== scope.localCollective;
	return scope.multiCollective;
}

function seatLabel(entry: BoardEntry, member: string, scope: HeadingScope): string {
	if (scope.peerLedger !== undefined) return `${scope.peerLedger}/${entry.collective}/${member}`;
	return shouldPrefixCollective(entry, scope) ? `${entry.collective}/${member}` : member;
}

/** The heading line of one author's group. A member is named by its agent from its own `member.join`. */
function authorHeading(
	entry: BoardEntry,
	joins: ReadonlyMap<string, BodyOf<"member.join">>,
	scope: HeadingScope,
): string {
	const { author, body } = entry;
	if (body.kind === "attempt.end" || body.kind === "submission") {
		const agent = joins.get(`${entry.collective}/${body.member}`)?.agent ?? body.member;
		const seat = seatLabel(entry, body.member, scope);
		return `${agent} (${seat}${body.run === undefined ? "" : `, run ${body.run}`}):`;
	}
	if (author.principal !== "member") {
		if (scope.peerLedger !== undefined) return `${author.principal} (${scope.peerLedger}/${entry.collective}):`;
		return shouldPrefixCollective(entry, scope) ? `${author.principal} (${entry.collective}):` : `${author.principal}:`;
	}
	const member = author.member ?? "member";
	const agent = joins.get(`${entry.collective}/${author.member}`)?.agent ?? member;
	const host = author.host === undefined ? "" : `, host ${author.host}`;
	const seat = seatLabel(entry, member, scope);
	return `${agent} (${seat}, run ${author.run ?? "?"}${host}):`;
}

function headingKey(entry: BoardEntry, scope: HeadingScope): string {
	if (entry.body.kind === "attempt.end" || entry.body.kind === "submission")
		return `${entry.collective}/${entry.body.member}/${entry.body.run ?? ""}`;
	if (entry.author.principal !== "member" && shouldPrefixCollective(entry, scope)) {
		return `${entry.collective}/${entry.author.principal}`;
	}
	return authorKey(entry);
}

function buildRenderContext(
	all: ReadonlyArray<BoardEntry>,
	submissions: ReadonlyMap<string, ClassifiedSubmission>,
	rosterEntries: ReadonlyArray<BoardEntry> = [],
): RenderContext {
	const joins = new Map<string, BodyOf<"member.join">>();
	for (const entry of [...rosterEntries, ...all]) {
		if (entry.body.kind === "member.join") joins.set(`${entry.collective}/${entry.body.member}`, entry.body);
	}
	const disputedTargets = new Set<string>();
	const releasedClaims = new Set<string>();
	for (const entry of all) {
		if (entry.body.kind === "review" && !entry.body.passed) {
			for (const ref of entry.refs ?? []) disputedTargets.add(ref);
		} else if (entry.body.kind === "release") {
			for (const ref of entry.refs ?? []) releasedClaims.add(ref);
		}
	}
	return {
		states: corroboration(all),
		disputed: disputedTargets,
		released: releasedClaims,
		proposals: proposalStates(all),
		submissions,
		joins,
		all,
	};
}

function renderGroups(entries: ReadonlyArray<BoardEntry>, context: RenderContext, scope: HeadingScope): string {
	const groups = new Map<string, { heading: string; lines: string[] }>();
	for (const entry of entries) {
		const line = renderLine(entry, context);
		if (line === null) continue;
		const key = headingKey(entry, scope);
		const group = groups.get(key) ?? { heading: authorHeading(entry, context.joins, scope), lines: [] };
		group.lines.push(`  ${line}`);
		groups.set(key, group);
	}
	return [...groups.values()].flatMap((group) => [group.heading, ...group.lines]).join("\n");
}

const SHOWN_KINDS: ReadonlySet<BoardEntry["body"]["kind"]> = new Set([
	"message",
	"claim",
	"release",
	"finding",
	"review",
	"graph.propose",
	"attempt.end",
	"submission",
]);

function shownOnBoard(entry: BoardEntry, answered: ReadonlySet<string> | undefined): boolean {
	if (!SHOWN_KINDS.has(entry.body.kind)) return false;
	if (answered === undefined) return true;
	if (entry.body.kind === "attempt.end") return false;
	return entry.body.kind !== "finding" || !answered.has(answeredKey(runOf(entry) ?? "", entry.body.claim));
}

/** Board contributions in the entries, for a caller deciding whether there is a board to show. */
export function boardContributions(entries: ReadonlyArray<BoardEntry>, answered?: ReadonlySet<string>): number {
	return entries.filter((entry) => shownOnBoard(entry, answered)).length;
}

interface PreparedPeerLedger {
	ledger: string;
	visible: BoardEntry[];
	context: RenderContext;
}

function classifySubmissionMap(entries: ReadonlyArray<BoardEntry>): {
	classified: Map<string, ClassifiedSubmission>;
	summaryLine: string | null;
} {
	const classified = new Map<string, ClassifiedSubmission>();
	const records: SubmissionRecord[] = [];
	for (const entry of entries) {
		if (entry.body.kind !== "submission") continue;
		const { kind: _, ...body } = entry.body;
		records.push({ id: entry.id, seq: entry.seq, ...body });
	}
	if (records.length === 0) return { classified, summaryLine: null };
	const summary = classifySubmissions(records);
	for (const item of summary.items) classified.set(item.submission.id, item);
	return { classified, summaryLine: submissionSummaryLine(summary) };
}

function prepareWorkspacePeers(peers: BoardOptions["workspacePeers"]): PreparedPeerLedger[] {
	if (peers === undefined || peers.length === 0) return [];
	const prepared: PreparedPeerLedger[] = [];
	for (const peer of peers) {
		if (boardContributions(peer.entries) === 0) continue;
		const peerOrdered = [...peer.entries].sort((left, right) => left.seq - right.seq);
		const peerVisible = peerOrdered.filter((entry) => shownOnBoard(entry, undefined));
		if (peerVisible.length === 0) continue;
		const peerSubmissions = peerVisible.some((entry) => entry.body.kind === "submission")
			? classifySubmissionMap(peerOrdered).classified
			: new Map<string, ClassifiedSubmission>();
		prepared.push({
			ledger: peer.ledger,
			visible: peerVisible,
			context: buildRenderContext(peerOrdered, peerSubmissions),
		});
	}
	return prepared;
}

function dropOldestPeerEntry(peers: PreparedPeerLedger[]): boolean {
	let target: PreparedPeerLedger | undefined;
	let oldest: BoardEntry | undefined;
	for (const peer of peers) {
		const head = peer.visible[0];
		if (head === undefined) continue;
		if (oldest === undefined) {
			target = peer;
			oldest = head;
			continue;
		}
		if (head.at !== undefined && oldest.at !== undefined && head.at < oldest.at) {
			target = peer;
			oldest = head;
		}
	}
	if (target === undefined) return false;
	target.visible = target.visible.slice(1);
	return true;
}

export function renderLedgerBoard(entries: ReadonlyArray<BoardEntry>, options: BoardOptions = {}): string {
	const ordered = [...entries].sort((left, right) => left.seq - right.seq);
	let visible = ordered.filter((entry) => shownOnBoard(entry, options.answered));
	const assignments = options.assignments ?? [];
	const rosterOrdered =
		options.roster !== undefined ? [...options.roster.entries].sort((left, right) => left.seq - right.seq) : undefined;
	let submissionLine: string | null = null;
	let classifiedSubmissions = new Map<string, ClassifiedSubmission>();
	if (visible.some((entry) => entry.body.kind === "submission")) {
		const submissionSource = rosterOrdered !== undefined && rosterOrdered.length > 0 ? rosterOrdered : ordered;
		const result = classifySubmissionMap(submissionSource);
		classifiedSubmissions = result.classified;
		submissionLine = result.summaryLine;
	}
	const seats = new Map<string, string>();
	if (rosterOrdered !== undefined) {
		const seatCollective = options.roster?.collective;
		const seatEntries =
			seatCollective === undefined ? rosterOrdered : rosterOrdered.filter((entry) => entry.collective === seatCollective);
		const titles = new Map<string, string>();
		for (const entry of seatEntries) {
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
	const collectives = new Set(ordered.map((entry) => entry.collective));
	const localCollective = options.localCollective ?? options.roster?.collective;
	const localHeadingScope: HeadingScope = {
		...(localCollective === undefined ? {} : { localCollective }),
		multiCollective: collectives.size > 1,
	};
	const renderContext = buildRenderContext(ordered, classifiedSubmissions, options.roster?.entries);
	const peers = prepareWorkspacePeers(options.workspacePeers);
	for (;;) {
		const peerBlocks = peers
			.filter((peer) => peer.visible.length > 0)
			.map((peer) => renderGroups(peer.visible, peer.context, { multiCollective: true, peerLedger: peer.ledger }))
			.filter((block) => block.length > 0);
		const text = [
			...(named.length > 0 ? [`Seats: ${named.join(", ")}`] : []),
			...(assignments.length > 0 ? ["Assignments:", ...assignments] : []),
			...(submissionLine !== null ? [submissionLine] : []),
			...(visible.length > 0
				? [renderGroups(visible, renderContext, localHeadingScope)]
				: assignments.length === 0 && submissionLine === null && peerBlocks.length === 0
					? ["No peer contributions yet."]
					: []),
			...(peerBlocks.length > 0 ? ["Workspace peers (other sessions):", ...peerBlocks] : []),
		].join("\n");
		// Known assignments survive even when they alone exceed the budget. Oldest workspace-peer entries trim first.
		if (options.maxChars === undefined || text.length <= options.maxChars) return text;
		if (dropOldestPeerEntry(peers)) continue;
		if (visible.length === 0) return text;
		visible = visible.slice(1);
	}
}
