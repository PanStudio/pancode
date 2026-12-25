// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * G1 coordinator helpers for contests (competitors / slot audience), councils (peers / round audience), and gated
 * reviews (serialized / gate verdict). Each opens an `AgentLedger` collective, records host facts, enforces D7 judge
 * blinding (judges and reviewers never receive a ledger binding or candidate entries), and records D15 isolation
 * honestly (`unenforced` whenever the OS sandbox is off or unproved, never "sealed").
 */
import { hostname } from "node:os";
import { sha256Hex } from "../../core/hash.js";
import { processAlive } from "../../core/process-identity.js";
import type { BodyOf, LedgerAuthor } from "../../lib/worker-wire/agentives.js";
import { LEDGER_VERDICT_MAX_SCORES } from "../../lib/worker-wire/agentives.js";
import { type CollectiveView, foldLedger } from "./fold.js";
import { closeCollective, openPeerCollective, type PeerCollective } from "./host.js";
import type { AgentLedger, HostEntryDraft } from "./ledger.js";
import { ledgerDir, ledgerFilesVersion } from "./segment.js";
import { heldLedger, hostLedger, listHostLedgerIds, readLedgerSource, releaseHostLedger } from "./writer-registry.js";

export type ContestIsolation = "enforced" | "unenforced";
type AttemptOutcome = BodyOf<"attempt.end">["outcome"];
type NoRunReason = NonNullable<BodyOf<"attempt.end">["noRun"]>;
type CloseOutcome = BodyOf<"collective.close">["outcome"];

interface SandboxIsolationReceipt {
	readonly mode: string;
	readonly backend: string | null;
	readonly available?: boolean | null;
	readonly unconfined?: boolean;
}

const HEX_64 = /^[0-9a-f]{64}$/;
const INVALID_LEDGER_CHARS = /[^A-Za-z0-9._-]+/g;

function toDigest(value: string | undefined, fallback: string): string {
	if (value !== undefined) {
		const stripped = value.startsWith("sha256:") ? value.slice(7) : value;
		if (HEX_64.test(stripped)) return stripped;
	}
	return sha256Hex(fallback);
}

function clampText(value: string, max: number, fallback: string): string {
	const trimmed = value.trim();
	if (trimmed.length === 0) return fallback;
	return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}…`;
}

function clampPaths(paths: readonly string[] | undefined): string[] {
	if (!paths || paths.length === 0) return [];
	return paths
		.filter((entry) => entry.trim().length > 0)
		.slice(0, 8)
		.map((entry) => clampText(entry, 200, "."));
}

/** Map a session or group identifier to a safe agent ledger id (`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`). */
export function normalizeLedgerId(raw: string): string {
	const cleaned = raw.replace(INVALID_LEDGER_CHARS, "-").replace(/^-+/, "");
	const prefixed = /^[A-Za-z0-9]/.test(cleaned) ? cleaned : `g-${cleaned}`;
	return prefixed.slice(0, 128) || "g-default";
}

const DIRECT_LEDGER_OUTCOMES: ReadonlySet<string> = new Set([
	"succeeded",
	"timed_out",
	"denied_by_policy",
	"spawn_failed",
	"stalled",
	"abandoned",
]);

/** Map a dispatch run outcome string to an agent ledger `attempt.end` outcome. */
export function ledgerOutcomeOf(status: string): AttemptOutcome {
	if (status === "aborted" || status === "cancelled" || status === "canceled") return "canceled";
	return DIRECT_LEDGER_OUTCOMES.has(status) ? (status as AttemptOutcome) : "failed";
}

/**
 * D15: isolation is `enforced` only when every candidate receipt proves an active, non-off, non-unconfined OS sandbox
 * backend. Otherwise it is `unenforced` and must never be described as "sealed".
 */
export function contestIsolationOf(
	receipts: ReadonlyArray<{ readonly sandbox?: SandboxIsolationReceipt | undefined }>,
): ContestIsolation {
	return receipts.length > 0 &&
		receipts.every(
			({ sandbox: sb }) =>
				sb !== undefined &&
				sb.mode !== "off" &&
				sb.backend !== null &&
				sb.backend !== "" &&
				sb.available === true &&
				sb.unconfined !== true,
		)
		? "enforced"
		: "unenforced";
}

/** Shared `winner=...` token for contest boards and `fleet view`. */
export function formatVerdictWinner(verdict: { winner?: string; winnerMember?: number }): string | null {
	return verdict.winner === undefined
		? null
		: `winner=${verdict.winner}${verdict.winnerMember !== undefined ? `.${verdict.winnerMember}` : ""}`;
}

/** Shared `scores=[...]` token for contest boards and `fleet view`. */
export function formatVerdictScores(
	scores: ReadonlyArray<{ member: string; teamMember?: number; value: number }> | undefined,
): string | null {
	if (scores === undefined || scores.length === 0) return null;
	return `scores=[${scores
		.map((entry) => `${entry.member}${entry.teamMember !== undefined ? `.${entry.teamMember}` : ""}:${entry.value}`)
		.join(",")}]`;
}

/**
 * Coordinator-only summary of a contest, council, or review collective. Never sent to candidates, judges, or reviewers.
 * Surfaces `isolation: unenforced` explicitly whenever isolation is unenforced and never calls a collective "sealed".
 */
function renderCollectiveBoard(
	view: CollectiveView,
	isolationOverride?: ContestIsolation,
	teams: ReadonlyArray<CollectiveView> = [],
): string {
	const isolation = isolationOverride ?? view.policy.isolation;
	const lines: string[] = [
		`collective ${view.id} (${view.policy.form}, audience=${view.policy.audience}, status=${view.status}, isolation=${isolation})`,
	];
	for (const task of view.tasks) {
		lines.push(`  task ${task.id}: ${task.state} (${task.attempts.length} attempts)`);
	}
	const orderedTeams = teams
		.map((team) => ({ team, slot: team.attempts.find((attempt) => attempt.slot !== undefined)?.slot }))
		.sort((left, right) => (left.slot ?? Number.MAX_SAFE_INTEGER) - (right.slot ?? Number.MAX_SAFE_INTEGER));
	for (const { team, slot } of orderedTeams) {
		const label = slot !== undefined ? `slot ${slot} (${team.id}, ` : `${team.id} (`;
		lines.push(`  team ${label}status=${team.status}, members=${team.members.length}, attempts=${team.attempts.length})`);
	}
	for (const barrier of view.barriers) {
		const present = barrier.present.join(", ") || "none";
		const missing =
			barrier.missing.length > 0 ? ` missing=[${barrier.missing.map((m) => `${m.member}:${m.reason}`).join(", ")}]` : "";
		lines.push(`  round ${barrier.round} barrier: present=[${present}]${missing}`);
	}
	for (const verdict of view.verdicts) {
		const parts = [`verdict ${verdict.id}: ${verdict.outcome}`, `cycle=${verdict.cycle}`];
		const winner = formatVerdictWinner(verdict);
		if (winner !== null) parts.push(winner);
		parts.push(`packet=${verdict.packet.slice(0, 12)}`);
		const scores = formatVerdictScores(verdict.scores);
		if (scores !== null) parts.push(scores);
		if (verdict.decisions.length > 0) {
			parts.push(`decisions=[${verdict.decisions.map((d) => d.act).join(",")}]`);
		}
		lines.push(`  ${parts.join(" ")}`);
	}
	if (view.close) {
		lines.push(`  closed: ${view.close.outcome}`);
	}
	return lines.join("\n");
}

function defaultMemberCapabilities(peerData: boolean): BodyOf<"member.join">["capabilities"] {
	return {
		hostFacts: true,
		readBoard: peerData,
		propose: false,
		peerData,
		directive: false,
		abort: true,
	};
}

interface MemberJoinInput {
	run: string;
	agent: string;
	role?: string;
	host?: string;
	connection?: string;
	model?: string;
}

interface AttemptEndInput {
	outcome: AttemptOutcome;
	run?: string;
	noRun?: NoRunReason;
	evidence?: string;
	preview?: string;
	settlement?: string;
}

interface ContestBoardOptions {
	ledgerId: string;
	root?: string | undefined;
	/** Optional `collective.open.root` linking the contest collective and its per-slot team collectives. */
	collectiveRoot?: string | undefined;
	origin: string;
	confirm: "operator" | "policy";
	/** Absent means the judge selects; `"score"` records scored settlement on the collective policy. */
	select?: "score" | undefined;
	isolation: ContestIsolation;
	candidateCount: number;
	/** Members per candidate team when `team > 1`; opens one peers collective per slot. */
	teamSize?: number | undefined;
	/** Optional collective envelope limits enforced across candidate seats. */
	limits?: Pick<BodyOf<"collective.open">["limits"], "deadlineAt" | "tokens" | "runs"> | undefined;
	writes?: readonly string[] | undefined;
	title: string;
	brief: string;
	plan?: string | undefined;
}

interface ContestVerdictScore {
	check: string;
	metric: string;
	value: number;
	receipt: string;
	slot: number;
	member?: number;
}

export interface ContestBoard {
	readonly ledger: AgentLedger;
	readonly ledgerId: string;
	readonly collective: string;
	readonly task: string;
	readonly isolation: ContestIsolation;
	seatForSlot(slot: number): string;
	/** The peers collective for 1-based `slot` when `teamSize > 1`; undefined for single-worker compete. */
	teamForSlot(slot: number): PeerCollective | undefined;
	hasMemberRun(slot: number, runId: string): boolean;
	assignCandidate(slot: number, member?: number): string | null;
	joinCandidate(slot: number, attempt: string, join: MemberJoinInput): string | null;
	endCandidate(slot: number, attempt: string, end: AttemptEndInput): string | null;
	recordVerdict(input: {
		outcome: "winner" | "no-winner" | "exhausted";
		winnerSlot?: number;
		winnerMember?: number;
		cycle?: number;
		decision: string;
		packet: string;
		scores?: ReadonlyArray<ContestVerdictScore>;
	}): string | null;
	recordDecision(verdictEntryId: string, act: "confirm" | "apply", author?: LedgerAuthor): string | null;
	renderBoard(isolationOverride?: ContestIsolation): string | null;
	close(outcome: CloseOutcome, manifestSeed: string): Promise<void>;
}

function singleTaskDef(options: Pick<ContestBoardOptions, "title" | "writes" | "brief">, fallbackTitle: string) {
	return {
		title: clampText(options.title, 200, fallbackTitle),
		dependsOn: [],
		writes: clampPaths(options.writes),
		brief: toDigest(undefined, options.brief),
	};
}

function verdictDetails(input: Pick<BodyOf<"verdict">, "outcome" | "decision" | "packet">, cycle: number) {
	return {
		cycle: Math.max(1, cycle),
		decision: clampText(input.decision, 200, input.outcome),
		packet: toDigest(input.packet, input.decision),
	};
}

/** The `member.join` a board records for one of its seats. */
function memberJoinBody(
	member: string,
	attempt: string,
	join: MemberJoinInput,
	defaults: { agent: string; role: string; peerData: boolean },
): BodyOf<"member.join"> {
	return {
		kind: "member.join",
		member,
		attempt,
		agent: clampText(join.agent, 200, defaults.agent),
		role: clampText(join.role ?? defaults.role, 64, defaults.role),
		run: clampText(join.run, 128, attempt),
		host: clampText(join.host ?? "local", 128, "local"),
		route: {
			connection: clampText(join.connection ?? "default", 200, "default"),
			model: clampText(join.model ?? "default", 200, "default"),
		},
		capabilities: defaultMemberCapabilities(defaults.peerData),
	};
}

function attemptEndBody(member: string, attempt: string, end: AttemptEndInput): BodyOf<"attempt.end"> {
	return {
		kind: "attempt.end",
		member,
		attempt,
		...(end.run ? { run: clampText(end.run, 128, attempt) } : { noRun: end.noRun ?? "cancelled-before-spawn" }),
		outcome: end.outcome,
		...(end.settlement ? { settlement: toDigest(end.settlement, attempt) } : {}),
		...(end.evidence ? { evidence: clampText(end.evidence, 400, end.outcome) } : {}),
		...(end.preview ? { preview: clampText(end.preview, 1000, "") } : {}),
	};
}

/** What every board shares: its collective on the host writer, a refusal-tolerant append, the render and the close. */
interface Board {
	readonly ledger: AgentLedger;
	readonly ledgerId: string;
	readonly collective: string;
	readonly tasks: string[];
	record(draft: Omit<HostEntryDraft, "collective">): string | null;
	assign(task: string, assignment: Omit<BodyOf<"task.assign">, "kind">): string | null;
	renderBoard(isolationOverride?: ContestIsolation): string | null;
	close(outcome: CloseOutcome, manifestSeed: string): Promise<void>;
}

/**
 * Open a collective and its initial tasks on the host writer. Null, with the writer released, when the store cannot
 * open or refuses the collective.
 */
async function openBoard(
	options: { ledgerId: string; root?: string | undefined },
	taskCount: number,
	open: BodyOf<"collective.open">,
	add: (tasks: readonly string[]) => BodyOf<"graph.revise">["add"],
): Promise<Board | null> {
	const ledgerId = normalizeLedgerId(options.ledgerId);
	const root = options.root || undefined;
	let ledger: AgentLedger;
	try {
		ledger = await hostLedger(ledgerId, root);
	} catch {
		return null;
	}
	const collective = ledger.nextCollectiveId();
	const tasks = ledger.nextTaskIds(taskCount);
	const record = (draft: Omit<HostEntryDraft, "collective">): string | null => {
		try {
			return ledger.record({ collective, ...draft }).id;
		} catch {
			return null;
		}
	};
	if (record({ body: open }) === null) {
		await releaseHostLedger(ledgerId, root).catch(() => {});
		return null;
	}
	record({ body: { kind: "graph.revise", add: add(tasks), revise: [], cancel: [], rewire: [] } });
	let closed = false;
	return {
		ledger,
		ledgerId,
		collective,
		tasks,
		record,
		assign(task, assignment) {
			return record({ task, body: { kind: "task.assign", ...assignment } }) === null ? null : assignment.attempt;
		},
		renderBoard(isolationOverride) {
			const snap = ledger.snapshot({ role: "coord" });
			const view = snap.state.collectives.find((c) => c.id === collective);
			if (!view) return null;
			const teams =
				view.policy.form === "competitors" && view.policy.root !== undefined
					? snap.state.collectives.filter(
							(c) => c.id !== collective && c.policy.form === "peers" && c.policy.root === view.policy.root,
						)
					: [];
			return renderCollectiveBoard(view, isolationOverride, teams);
		},
		async close(outcome, manifestSeed) {
			if (!closed) {
				closed = true;
				record({ body: { kind: "collective.close", outcome, manifest: toDigest(undefined, manifestSeed) } });
			}
			await releaseHostLedger(ledgerId, root).catch(() => {});
		},
	};
}

/** Open a `competitors` / `slot` collective for `dispatch(compete)`. Returns null if the store cannot open. */
export async function openContestBoard(options: ContestBoardOptions): Promise<ContestBoard | null> {
	const teamSize = Math.max(1, Math.floor(options.teamSize ?? 1));
	const workers = Math.max(1, options.candidateCount * teamSize);
	const collectiveRoot =
		teamSize > 1 && options.collectiveRoot ? clampText(options.collectiveRoot, 128, "compete") : undefined;
	const board = await openBoard(
		options,
		1,
		{
			kind: "collective.open",
			form: "competitors",
			audience: "slot",
			carry: "none",
			failure: "continue",
			settle: {
				kind: "winner",
				confirm: options.confirm,
				...(options.select === "score" ? { select: "score" as const } : {}),
			},
			limits: { workers, writers: workers, ...(options.limits ?? {}) },
			origin: clampText(options.origin, 200, "compete"),
			...(options.plan ? { plan: toDigest(options.plan, options.origin) } : {}),
			...(collectiveRoot !== undefined ? { root: collectiveRoot } : {}),
			isolation: options.isolation,
		},
		([task]) => [{ task: task ?? "t1", def: singleTaskDef(options, "contest") }],
	);
	if (board === null) return null;
	const { ledger, ledgerId, collective, record } = board;
	const task = board.tasks[0] ?? "t1";
	const teamCollectives = new Map<number, PeerCollective>();
	if (teamSize > 1) {
		const writes = options.writes !== undefined ? [...options.writes] : undefined;
		const candidateCount = Math.max(1, options.candidateCount);
		const teamLimits =
			options.limits === undefined
				? undefined
				: {
						...(options.limits.deadlineAt !== undefined ? { deadlineAt: options.limits.deadlineAt } : {}),
						...(options.limits.tokens !== undefined ? { tokens: Math.floor(options.limits.tokens / candidateCount) } : {}),
						...(options.limits.runs !== undefined ? { runs: Math.floor(options.limits.runs / candidateCount) } : {}),
					};
		for (let slot = 1; slot <= options.candidateCount; slot += 1) {
			const peer = await openPeerCollective({
				ledger: ledgerId,
				origin: `${options.origin}:slot-${slot}`,
				...(collectiveRoot !== undefined ? { root: collectiveRoot } : {}),
				...(options.plan ? { plan: toDigest(options.plan, options.origin) } : {}),
				isolation: options.isolation,
				...(teamLimits !== undefined ? { envelope: teamLimits } : {}),
				tasks: Array.from({ length: teamSize }, (_, memberIndex) => ({
					title: `${options.title} (slot ${slot} member ${memberIndex + 1})`,
					brief: options.brief,
					...(writes !== undefined ? { writes } : {}),
				})),
			});
			teamCollectives.set(slot, peer);
		}
	}
	const seatForSlot = (slot: number): string => `m${Math.max(1, Math.floor(slot))}`;
	const join = { agent: "candidate", role: "candidate", peerData: false };

	return {
		ledger,
		ledgerId,
		collective,
		task,
		isolation: options.isolation,
		seatForSlot,
		teamForSlot(slot) {
			return teamCollectives.get(slot);
		},
		hasMemberRun(slot, runId) {
			const member = seatForSlot(slot);
			const view = ledger.collective(collective);
			return view?.attempts.some((attempt) => attempt.member === member && attempt.run === runId) ?? false;
		},
		assignCandidate(slot, member) {
			const attempt = member !== undefined ? `a${slot}m${member}` : `a${slot}`;
			return board.assign(task, { member: seatForSlot(slot), attempt, slot });
		},
		joinCandidate(slot, attempt, input) {
			return record({ task, body: memberJoinBody(seatForSlot(slot), attempt, input, join) });
		},
		endCandidate(slot, attempt, end) {
			return record({ task, body: attemptEndBody(seatForSlot(slot), attempt, end) });
		},
		recordVerdict(input) {
			const scores =
				input.scores !== undefined && input.scores.length > 0
					? input.scores.slice(0, LEDGER_VERDICT_MAX_SCORES).map((entry) => ({
							member: seatForSlot(entry.slot),
							...(entry.member !== undefined ? { teamMember: entry.member } : {}),
							check: clampText(entry.check, 256, "check"),
							metric: clampText(entry.metric, 200, "metric"),
							value: entry.value,
							receipt: toDigest(
								entry.receipt,
								`${entry.slot}:${entry.member ?? 0}:${entry.check}:${entry.metric}:${entry.value}`,
							),
						}))
					: undefined;
			return record({
				task,
				body: {
					kind: "verdict",
					outcome: input.outcome,
					...(input.outcome === "winner" && input.winnerSlot !== undefined ? { winner: seatForSlot(input.winnerSlot) } : {}),
					...(input.outcome === "winner" && input.winnerMember !== undefined ? { winnerMember: input.winnerMember } : {}),
					...verdictDetails(input, input.cycle ?? 1),
					...(scores !== undefined ? { scores } : {}),
				},
			});
		},
		recordDecision(verdictEntryId, act, author) {
			return record({ refs: [verdictEntryId], ...(author ? { author } : {}), body: { kind: "decision", act } });
		},
		renderBoard: board.renderBoard,
		async close(outcome, manifestSeed) {
			const errors: unknown[] = [];
			for (const team of teamCollectives.values()) {
				try {
					await closeCollective(team.ledger, team.collective, outcome === "canceled");
				} catch (err) {
					errors.push(err);
				}
			}
			await board.close(outcome, manifestSeed);
			if (errors.length === 1) throw errors[0];
			if (errors.length > 1) {
				throw new AggregateError(
					errors,
					`failed to close ${errors.length} team collectives: ${errors.map((e) => (e instanceof Error ? e.message : String(e))).join("; ")}`,
				);
			}
		},
	};
}

export type ContestSettings = Omit<Extract<BodyOf<"contest">, { act: "open" }>, "kind" | "act">;
export type ContestStop = Omit<Extract<BodyOf<"contest">, { act: "stop" }>, "kind" | "act">;
type ContestVote = Omit<Extract<BodyOf<"contest">, { act: "vote" }>, "kind" | "act" | "round">;

/**
 * The candidate of `round` that does without the unit. It alternates, so the coder that starts first, whose requests a
 * local server caches or queues first, is not always the same one.
 */
export const withoutSeat = (round: number): number => (round % 2 === 1 ? 2 : 1);

/** What a round's coder goes by: a letter, which says nothing of who built what, or what tells it from the other one. */
export function seatName({ without }: ContestSettings, round: number, seat: number): string {
	if (without === undefined) return String.fromCharCode(64 + seat);
	return seat === withoutSeat(round) ? "without" : "with";
}

export interface ContestRoundView extends Omit<Extract<BodyOf<"contest">, { act: "round" }>, "kind" | "act"> {
	/** The round's candidates: who they were, what they submitted and how the gates judged it. */
	collective: CollectiveView | undefined;
	vote?: ContestVote;
}

export interface ContestView {
	id: string;
	/** As opened, with the owner and limits of the last resume. */
	settings: ContestSettings;
	/** Finished rounds in order; an interrupted one is absent and is repeated by a resume. */
	rounds: ContestRoundView[];
	/** Every round that opened, in order, an interrupted one's included. */
	collectives: CollectiveView[];
	/** What it had cost at its last recorded round or stop. */
	spentUsd: number;
	/** Each seat's runs as they joined, which the collective of a blind round leaves out; absent before any was read. */
	runs?: { collective: string; member: string; run: string }[];
	/** The operator's last hint to a climb's coders. */
	hint?: string;
	/** Absent while the contest runs, and after its owner died. */
	stop?: ContestStop;
}

/** One contest as its ledger records it, or null when the ledger holds no contest. */
export function readContest(id: string): ContestView | null {
	const { entries } = readLedgerSource(id);
	const collectives = foldLedger(entries).collectives;
	const runs = entries.flatMap(({ collective, body }) =>
		body.kind === "member.join" ? { collective, member: body.member, run: body.run } : [],
	);
	let view: ContestView | null = null;
	for (const { body, collective } of entries) {
		if (body.kind !== "contest") continue;
		if (body.act === "open") {
			const { kind: _kind, act: _act, ...settings } = body;
			view ??= { id, settings, rounds: [], collectives, runs, spentUsd: 0 };
		} else if (view === null) return null;
		else if (body.act === "resume") {
			const { kind: _kind, act: _act, hint, ...changed } = body;
			view.settings = { ...view.settings, ...changed };
			if (hint !== undefined) view.hint = hint;
			delete view.stop;
		} else if (body.act === "round") {
			const { kind: _kind, act: _act, ...round } = body;
			view.spentUsd = round.spentUsd;
			view.rounds.push({ ...round, collective: collectives.find((each) => each.id === collective) });
		} else if (body.act === "vote") {
			const { kind: _kind, act: _act, round, ...vote } = body;
			const voted = view.rounds.find((each) => each.round === round);
			if (voted !== undefined) voted.vote = vote;
		} else {
			const { kind: _kind, act: _act, ...stop } = body;
			view.spentUsd = stop.spentUsd;
			view.stop = stop;
		}
	}
	return view;
}

/** Contests as last read, by the version of their files: a screen asks again and again, and nearly every one is over. */
const contestReads = new Map<string, { version: string; view: ContestView | null }>();

/** Every contest of these forms this process can see; one it writes itself is read from the writer. */
export function readContests(...forms: ContestSettings["form"][]): ContestView[] {
	return listHostLedgerIds().flatMap((id) => {
		if (!forms.some((form) => id.startsWith(`${form}-`))) return [];
		if (heldLedger(id) !== undefined) return readContest(id) ?? [];
		const version = ledgerFilesVersion(ledgerDir(id));
		const last = contestReads.get(id);
		const read = last?.version === version ? last : { version, view: readContest(id) };
		contestReads.set(id, read);
		return read.view ?? [];
	});
}

/** Whether the operator still votes on a round; one that left no change to win has no vote to wait for. */
export function awaitsVote({ settings }: ContestView, { collective, vote }: ContestRoundView): boolean {
	const submissions = collective?.board.submissions ?? [];
	return settings.pick === "vote" && vote === undefined && submissions.some((each) => each.check?.status !== "failed");
}

/** What a view says for the runs {@link blindRuns} makes it leave out. */
export const BLIND_RUNS_NOTE = "an arena's coders are left out until your vote; pancode arena list shows the round";

/**
 * The rounds whose coders nobody may tell apart yet: those that wait for the operator's vote and the one being played.
 * Its owner died with an interrupted round, which never gets a vote, so that one is blind only as long as another waits.
 */
export function blindRounds(view: ContestView): CollectiveView[] {
	const { owner } = view.settings;
	const blind = view.collectives.filter((each) => each.blind);
	const held =
		blind.length > 0 &&
		(view.rounds.some((round) => awaitsVote(view, round)) || owner.host !== hostname() || processAlive(owner.pid));
	return held ? blind : [];
}

/**
 * The runs of every blind round, and the dispatch groups they ran in: the operator votes without knowing who built
 * what, so no read may name one with its model, time or cost. `history` is the dispatch ledger's rows, read only when a
 * round is blind: a run is among them before its round's ledger names it, and may leave them while it waits.
 */
export function blindRuns(
	history: () => Iterable<{ readonly id: string; readonly gate?: { readonly group: string } | null | undefined }>,
): ReadonlySet<string> {
	const names = new Set<string>();
	for (const view of readContests("arena"))
		for (const { id, policy } of blindRounds(view)) {
			names.add(policy.origin.slice(policy.origin.indexOf(":") + 1));
			for (const { collective, run } of view.runs ?? []) if (collective === id) names.add(run);
		}
	if (names.size > 0) for (const { id, gate } of history()) if (gate && names.has(gate.group)) names.add(id);
	return names;
}

interface CouncilBoardOptions {
	ledgerId: string;
	root?: string;
	origin: string;
	rounds: number;
	synthesis: "none" | "vote" | "judge";
	isolation: ContestIsolation;
	rosterSize: number;
	title: string;
	brief: string;
}

export interface CouncilBoard {
	readonly ledger: AgentLedger;
	readonly ledgerId: string;
	readonly collective: string;
	readonly tasks: readonly string[];
	readonly isolation: ContestIsolation;
	seatForIndex(seatIndex: number): string;
	assignSeat(round: number, seatIndex: number): string | null;
	joinSeat(round: number, seatIndex: number, attempt: string, join: MemberJoinInput): string | null;
	endSeat(round: number, seatIndex: number, attempt: string, end: AttemptEndInput): string | null;
	recordBarrier(
		round: number,
		presentSeats: string[],
		missingSeats: Array<{ member: string; reason: string }>,
	): string | null;
	renderBoard(isolationOverride?: ContestIsolation): string | null;
	close(outcome: CloseOutcome, manifestSeed: string): Promise<void>;
}

/** Open a `peers` / `round` collective for `dispatch(council)`. Returns null if the store cannot open. */
export async function openCouncilBoard(options: CouncilBoardOptions): Promise<CouncilBoard | null> {
	const workers = Math.max(1, options.rosterSize);
	const briefDigest = toDigest(undefined, options.brief);
	const board = await openBoard(
		options,
		Math.max(1, options.rounds),
		{
			kind: "collective.open",
			form: "peers",
			audience: "round",
			carry: "output",
			failure: "continue",
			settle: { kind: "synthesis", synthesis: options.synthesis },
			limits: { workers, writers: 0 },
			origin: clampText(options.origin, 200, "council"),
			isolation: options.isolation,
		},
		(tasks) =>
			tasks.map((task, idx) => {
				const prev = idx > 0 ? tasks[idx - 1] : undefined;
				return {
					task,
					def: {
						title: clampText(`${options.title} (round ${idx + 1})`, 200, `round ${idx + 1}`),
						dependsOn: prev !== undefined ? [prev] : [],
						writes: [],
						brief: briefDigest,
					},
				};
			}),
	);
	if (board === null) return null;
	const { ledger, ledgerId, collective, tasks, record } = board;
	const seatForIndex = (seatIndex: number): string => `m${Math.max(1, seatIndex + 1)}`;
	const taskForRound = (round: number): string =>
		tasks[Math.max(0, Math.min(tasks.length - 1, round - 1))] ?? tasks[0] ?? "t1";
	const join = { agent: "member", role: "council", peerData: true };

	return {
		ledger,
		ledgerId,
		collective,
		tasks,
		isolation: options.isolation,
		seatForIndex,
		assignSeat(round, seatIndex) {
			const attempt = `r${round}a${seatIndex + 1}`;
			return board.assign(taskForRound(round), { member: seatForIndex(seatIndex), attempt });
		},
		joinSeat(round, seatIndex, attempt, input) {
			return record({ task: taskForRound(round), body: memberJoinBody(seatForIndex(seatIndex), attempt, input, join) });
		},
		endSeat(round, seatIndex, attempt, end) {
			return record({ task: taskForRound(round), body: attemptEndBody(seatForIndex(seatIndex), attempt, end) });
		},
		recordBarrier(round, presentSeats, missingSeats) {
			return record({
				body: {
					kind: "round.barrier",
					round,
					present: presentSeats,
					missing: missingSeats.map((m) => ({
						member: m.member,
						reason: clampText(m.reason, 200, "missing"),
					})),
				},
			});
		},
		renderBoard: board.renderBoard,
		close: board.close,
	};
}

interface ReviewBoardOptions {
	ledgerId: string;
	root?: string | undefined;
	origin: string;
	cycles: number;
	isolation: ContestIsolation;
	title: string;
	brief: string;
	writes?: readonly string[] | undefined;
}

interface ReviewBoard {
	readonly ledger: AgentLedger;
	readonly ledgerId: string;
	readonly collective: string;
	readonly task: string;
	readonly seat: string;
	assignCycle(cycle: number): string | null;
	joinBuilder(attempt: string, join: MemberJoinInput): string | null;
	endBuilder(attempt: string, end: AttemptEndInput): string | null;
	recordVerdict(input: {
		outcome: "passed" | "failed" | "exhausted";
		cycle: number;
		decision: string;
		packet: string;
	}): string | null;
	renderBoard(isolationOverride?: ContestIsolation): string | null;
	close(outcome: CloseOutcome, manifestSeed: string): Promise<void>;
}

/** Open a `serialized` / `gate` collective for `dispatch(review)`. Returns null if the store cannot open. */
export async function openReviewBoard(options: ReviewBoardOptions): Promise<ReviewBoard | null> {
	const board = await openBoard(
		options,
		1,
		{
			kind: "collective.open",
			form: "serialized",
			audience: "all",
			carry: "none",
			failure: "halt-on-quality",
			settle: { kind: "gate", cycles: Math.max(1, options.cycles) },
			limits: { workers: 1, writers: 1 },
			origin: clampText(options.origin, 200, "review"),
			isolation: options.isolation,
		},
		([task]) => [{ task: task ?? "t1", def: singleTaskDef(options, "review") }],
	);
	if (board === null) return null;
	const { ledger, ledgerId, collective, record } = board;
	const task = board.tasks[0] ?? "t1";
	const seat = "m1";
	const join = { agent: "builder", role: "builder", peerData: true };

	return {
		ledger,
		ledgerId,
		collective,
		task,
		seat,
		assignCycle(cycle) {
			return board.assign(task, { member: seat, attempt: `a${cycle}` });
		},
		joinBuilder(attempt, input) {
			return record({ task, body: memberJoinBody(seat, attempt, input, join) });
		},
		endBuilder(attempt, end) {
			return record({ task, body: attemptEndBody(seat, attempt, end) });
		},
		recordVerdict(input) {
			return record({ task, body: { kind: "verdict", outcome: input.outcome, ...verdictDetails(input, input.cycle) } });
		},
		renderBoard: board.renderBoard,
		close: board.close,
	};
}
