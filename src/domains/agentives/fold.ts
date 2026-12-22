// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The one fold over agent ledger entries (spec 2.4). It folds whatever entries it is given, so a reader's state is the
 * fold of that reader's visible entries and never more. Run liveness is not folded here; `reduceRunLifecycle` stays the
 * authority for it, joined by run id.
 */
import type {
	BodyOf,
	CollectiveOpenBody,
	LedgerAuthor,
	LedgerEntry,
	LedgerKind,
	LedgerTaskDef,
} from "../../lib/worker-wire/agentives.js";
import type { SubmissionRecord } from "./derivation.js";

export type CollectiveStatus = "open" | "settling" | "closed" | "collected" | "told";
export type TaskState =
	| "pending"
	| "ready"
	| "assigned"
	| "running"
	| "done"
	| "failed"
	| "cancelled"
	| "skipped"
	| "superseded";

export interface TaskView {
	id: string;
	rev: number;
	def: LedgerTaskDef;
	state: TaskState;
	attempts: string[];
	skipped?: BodyOf<"task.skip">["reason"];
}

export interface AttemptView {
	id: string;
	member: string;
	task?: string;
	rev?: number;
	slot?: number;
	run?: string;
	/** The id the attempt was queued under before its run existed. */
	alias?: string;
	joined: boolean;
	end?: Omit<BodyOf<"attempt.end">, "kind" | "member" | "attempt"> & { entry: string };
}

interface MemberView {
	id: string;
	join?: Omit<BodyOf<"member.join">, "kind" | "member" | "attempt">;
	attempts: string[];
	/** Some attempt of this seat has not ended. */
	live: boolean;
}

interface Posted {
	id: string;
	author: LedgerAuthor;
	at: string;
	task?: string;
}

interface ClaimView extends Posted {
	scope: string[];
	intent: string;
	/** Not released, and its member still has a live attempt. */
	active: boolean;
	released?: string;
}
interface FindingView extends Posted {
	claim: string;
	path?: string;
	line?: number;
}
interface ReviewView extends Posted {
	target: string;
	passed: boolean;
	evidence: string;
}
interface MessageView extends Posted {
	text: string;
	to?: string[];
	refs?: string[];
}
export interface GraphProposalView extends Posted {
	tasks: BodyOf<"graph.propose">["tasks"];
	status: "pending" | "accepted" | "refused";
	resolvedBy?: string;
	reason?: string;
}
export type SubmissionView = Omit<SubmissionRecord, "run"> & { run?: string; at: string; task?: string };

interface VerdictView extends Omit<BodyOf<"verdict">, "kind"> {
	id: string;
	task?: string;
	decisions: { id: string; act: BodyOf<"decision">["act"] }[];
}
interface DirectiveView extends Omit<BodyOf<"directive">, "kind"> {
	id: string;
	status: "recorded" | "applied" | "rejected";
	reason?: string;
}
export interface GrantView extends Omit<BodyOf<"grant">, "kind"> {
	entry: string;
}
interface StopView {
	id: string;
	author: LedgerAuthor;
	target: string;
	reason: string;
	limit?: BodyOf<"stop">["limit"];
}
interface DetachedCollectiveView {
	at: string;
	batchId?: string;
	session?: string;
	cwd?: string;
	runs?: Array<{ runId: string; assignmentId: string; agentId: string }>;
}

export interface CollectiveView {
	id: string;
	/** A contest round nobody may tell the coders of yet: its joins and every run are left out until the vote. */
	blind?: true;
	status: CollectiveStatus;
	policy: Omit<CollectiveOpenBody, "kind">;
	opened: string;
	openedAt?: string;
	tasks: TaskView[];
	members: MemberView[];
	attempts: AttemptView[];
	board: {
		claims: ClaimView[];
		findings: FindingView[];
		reviews: ReviewView[];
		messages: MessageView[];
		proposals: GraphProposalView[];
		submissions: SubmissionView[];
	};
	/** The round in progress, one past the last barrier. */
	round: number;
	barriers: Omit<BodyOf<"round.barrier">, "kind">[];
	verdicts: VerdictView[];
	directives: DirectiveView[];
	grants: GrantView[];
	stops: StopView[];
	detached?: DetachedCollectiveView;
	close?: Omit<BodyOf<"collective.close">, "kind">;
	pendingCollector?: string;
	collectedBy?: string;
	collectedAt?: string;
	told: boolean;
	toldAt?: string;
}

export interface AgentivesState {
	collectives: CollectiveView[];
}

interface TaskAcc {
	view: TaskView;
	cancelled: boolean;
	/** The latest attempt end or verdict on this task: which revision it settled, and whether it passed. */
	settled: { rev: number; passed: boolean } | null;
}

interface CollectiveAcc {
	view: CollectiveView;
	tasks: Map<string, TaskAcc>;
	members: Map<string, MemberView>;
	attempts: Map<string, AttemptView>;
	claims: Map<string, ClaimView>;
	proposals: Map<string, GraphProposalView>;
	verdicts: Map<string, VerdictView>;
	directives: Map<string, DirectiveView>;
	grants: Map<string, GrantView>;
	stopped: boolean;
}

type Handler<K extends LedgerKind> = (acc: CollectiveAcc, entry: LedgerEntry & { body: BodyOf<K> }) => void;

const HANDLERS: { [K in LedgerKind]: Handler<K> } = {
	"collective.open": () => undefined,
	/** `LedgerFold` and `readContest` read it, over the ledger's collectives rather than inside one. */
	contest: () => undefined,
	"graph.revise": reviseGraph,
	"task.assign": assignTask,
	"task.skip": (acc, entry) => {
		const task = entry.task === undefined ? undefined : acc.tasks.get(entry.task);
		if (task !== undefined) task.view.skipped = entry.body.reason;
	},
	"member.join": joinMember,
	"attempt.end": endAttempt,
	"round.barrier": (acc, { body: { kind: _, ...barrier } }) => {
		acc.view.barriers.push(barrier);
		acc.view.round = Math.max(acc.view.round, barrier.round + 1);
	},
	verdict: recordVerdict,
	decision: (acc, entry) => {
		const verdict = acc.verdicts.get(entry.refs?.[0] ?? "");
		verdict?.decisions.push({ id: entry.id, act: entry.body.act });
	},
	directive: (acc, { id, body: { kind: _, ...directive } }) => {
		const view: DirectiveView = { id, ...directive, status: "recorded" };
		acc.directives.set(id, view);
		acc.view.directives.push(view);
	},
	"directive.ack": (acc, entry) => {
		const directive = acc.directives.get(entry.refs?.[0] ?? "");
		if (directive === undefined || directive.status !== "recorded") return;
		directive.status = entry.body.status;
		if (entry.body.reason !== undefined) directive.reason = entry.body.reason;
	},
	grant: (acc, { id, body: { kind: _, ...grant } }) => {
		const known = acc.grants.get(grant.request);
		if (known !== undefined && grantStep(grant.state) <= grantStep(known.state)) return;
		acc.grants.set(grant.request, { ...grant, entry: id });
	},
	stop: (acc, { id, author, body }) => {
		acc.view.stops.push({
			id,
			author,
			target: body.target,
			reason: body.reason,
			...(body.limit === undefined ? {} : { limit: body.limit }),
		});
		if (body.target === acc.view.id) acc.stopped = true;
	},
	"collective.close": (acc, { body: { kind: _, ...close } }) => {
		acc.view.close ??= close;
	},
	"collective.detach": (acc, { at, body: { kind: _, ...fields } }) => {
		acc.view.detached ??= { at, ...fields };
	},
	"collective.collect": (acc, entry) => {
		const { session, pending } = entry.body;
		const view = acc.view;
		if (view.collectedBy !== undefined) return;
		if (pending) {
			view.pendingCollector = session;
			return;
		}
		delete view.pendingCollector;
		view.collectedBy = session;
		view.collectedAt = entry.at;
	},
	"collective.told": (acc, entry) => {
		acc.view.told = true;
		acc.view.toldAt ??= entry.at;
	},
	claim: (acc, entry) => {
		const claim: ClaimView = { ...posted(entry), scope: entry.body.scope, intent: entry.body.intent, active: true };
		acc.claims.set(entry.id, claim);
		acc.view.board.claims.push(claim);
	},
	release: (acc, entry) => {
		const claim = acc.claims.get(entry.refs?.[0] ?? "");
		if (claim !== undefined) claim.released ??= entry.id;
	},
	message: (acc, entry) => {
		const { to, refs } = entry;
		acc.view.board.messages.push({
			...posted(entry),
			text: entry.body.text,
			...(to === undefined ? {} : { to }),
			...(refs === undefined ? {} : { refs }),
		});
	},
	finding: (acc, { body: { kind: _, ...finding }, ...entry }) => {
		acc.view.board.findings.push({ ...posted(entry), ...finding });
	},
	review: (acc, entry) => {
		const { passed, evidence } = entry.body;
		const target = entry.refs?.[0] ?? "";
		acc.view.board.reviews.push({ ...posted(entry), target, passed, evidence });
		if (entry.author.principal !== "member" && !passed) {
			const proposal = acc.proposals.get(target);
			if (proposal !== undefined && proposal.status === "pending") {
				proposal.status = "refused";
				proposal.resolvedBy = entry.id;
				proposal.reason = evidence;
			}
		}
	},
	"graph.propose": (acc, entry) => {
		const proposal: GraphProposalView = { ...posted(entry), tasks: entry.body.tasks, status: "pending" };
		acc.proposals.set(entry.id, proposal);
		acc.view.board.proposals.push(proposal);
	},
	submit: () => undefined,
	submission: (acc, { id, seq, at, task, body: { kind: _, ...submission } }) => {
		acc.view.board.submissions.push({
			id,
			seq,
			at,
			...(task === undefined ? {} : { task }),
			...submission,
		});
	},
};

function posted(entry: Pick<LedgerEntry, "id" | "author" | "at" | "task">): Posted {
	return { id: entry.id, author: entry.author, at: entry.at, ...(entry.task === undefined ? {} : { task: entry.task }) };
}

function reviseGraph(acc: CollectiveAcc, entry: LedgerEntry & { body: BodyOf<"graph.revise"> }): void {
	const { body } = entry;
	for (const { task, def } of body.add) {
		const view: TaskView = { id: task, rev: 1, def, state: "pending", attempts: [] };
		acc.tasks.set(task, { view, cancelled: false, settled: null });
		acc.view.tasks.push(view);
	}
	for (const { task, def } of body.revise) {
		const current = acc.tasks.get(task);
		if (current === undefined) continue;
		current.view.rev += 1;
		current.view.def = def;
	}
	for (const { task, dependsOn } of body.rewire) {
		const current = acc.tasks.get(task);
		if (current === undefined) continue;
		current.view.rev += 1;
		current.view.def = { ...current.view.def, dependsOn };
	}
	for (const task of body.cancel) {
		const current = acc.tasks.get(task);
		if (current !== undefined) current.cancelled = true;
	}
	for (const ref of entry.refs ?? []) {
		const proposal = acc.proposals.get(ref);
		if (proposal !== undefined && proposal.status === "pending") {
			proposal.status = "accepted";
			proposal.resolvedBy = entry.id;
		}
	}
}

function seat(acc: CollectiveAcc, id: string): MemberView {
	let member = acc.members.get(id);
	if (member === undefined) {
		member = { id, attempts: [], live: false };
		acc.members.set(id, member);
		acc.view.members.push(member);
	}
	return member;
}

function attemptOf(acc: CollectiveAcc, id: string, member: string): AttemptView {
	let attempt = acc.attempts.get(id);
	if (attempt === undefined) {
		attempt = { id, member, joined: false };
		acc.attempts.set(id, attempt);
		acc.view.attempts.push(attempt);
		seat(acc, member).attempts.push(id);
	}
	return attempt;
}

function verdictSettles(acc: CollectiveAcc): boolean {
	const kind = acc.view.policy.settle.kind;
	return kind === "winner" || kind === "gate";
}

function assignTask(acc: CollectiveAcc, entry: LedgerEntry & { body: BodyOf<"task.assign"> }): void {
	const attempt = attemptOf(acc, entry.body.attempt, entry.body.member);
	if (entry.task !== undefined) {
		attempt.task = entry.task;
		const task = acc.tasks.get(entry.task);
		if (task !== undefined) {
			task.view.attempts.push(attempt.id);
			if (acc.view.policy.settle.kind === "gate") task.settled = null;
		}
	}
	if (entry.rev !== undefined) attempt.rev = entry.rev;
	if (entry.body.slot !== undefined) attempt.slot = entry.body.slot;
}

function joinMember(acc: CollectiveAcc, { body }: { body: BodyOf<"member.join"> }): void {
	const { kind: _, member, attempt: attemptId, ...join } = body;
	const attempt = attemptOf(acc, attemptId, member);
	attempt.joined = true;
	attempt.run = join.run;
	if (join.alias !== undefined) attempt.alias = join.alias;
	seat(acc, member).join = join;
}

/**
 * One terminal fact per attempt: a second end for the same attempt is the same fact and changes nothing. A task's
 * revision passes once any attempt on it succeeds, except under winner/gate policies where only a verdict settles it.
 */
function endAttempt(acc: CollectiveAcc, entry: LedgerEntry & { body: BodyOf<"attempt.end"> }): void {
	const { kind: _, member, attempt: attemptId, ...end } = entry.body;
	const attempt = attemptOf(acc, attemptId, member);
	if (attempt.end !== undefined) return;
	attempt.end = { ...end, entry: entry.id };
	if (verdictSettles(acc)) return;
	const task = attempt.task === undefined ? undefined : acc.tasks.get(attempt.task);
	if (task === undefined || attempt.rev === undefined) return;
	const passedBefore = task.settled?.rev === attempt.rev && task.settled.passed;
	task.settled = { rev: attempt.rev, passed: passedBefore || end.outcome === "succeeded" };
}

function recordVerdict(acc: CollectiveAcc, entry: LedgerEntry & { body: BodyOf<"verdict"> }): void {
	const { kind: _, ...verdict } = entry.body;
	const view: VerdictView = {
		id: entry.id,
		...verdict,
		decisions: [],
		...(entry.task === undefined ? {} : { task: entry.task }),
	};
	acc.verdicts.set(entry.id, view);
	acc.view.verdicts.push(view);
	const task = entry.task === undefined ? undefined : acc.tasks.get(entry.task);
	if (task !== undefined) {
		task.settled = {
			rev: entry.rev ?? task.view.rev,
			passed: verdict.outcome === "passed" || verdict.outcome === "winner",
		};
	}
}

function openCollective(entry: LedgerEntry & { body: CollectiveOpenBody }): CollectiveAcc {
	const { kind: _, ...policy } = entry.body;
	return {
		view: {
			id: entry.collective,
			status: "open",
			policy,
			opened: entry.id,
			openedAt: entry.at,
			tasks: [],
			members: [],
			attempts: [],
			board: { claims: [], findings: [], reviews: [], messages: [], proposals: [], submissions: [] },
			round: 1,
			barriers: [],
			verdicts: [],
			directives: [],
			grants: [],
			stops: [],
			told: false,
		},
		tasks: new Map(),
		members: new Map(),
		attempts: new Map(),
		claims: new Map(),
		proposals: new Map(),
		verdicts: new Map(),
		directives: new Map(),
		grants: new Map(),
		stopped: false,
	};
}

/** Folds entries one at a time; `state()` derives the task, member and claim states from what it holds. */
export class LedgerFold {
	private readonly collectives = new Map<string, CollectiveAcc>();
	/** The rounds of a contest the operator votes on: those that may say who sat in them, and those that wait. */
	private vote: { told: Set<string>; waiting: Set<string>; stopped: boolean } | null = null;

	add(entry: LedgerEntry): void {
		if (entry.body.kind === "contest") {
			this.followVote(entry.collective, entry.body);
			return;
		}
		if (entry.body.kind === "collective.open") {
			if (!this.collectives.has(entry.collective)) {
				this.collectives.set(entry.collective, openCollective(entry as LedgerEntry & { body: CollectiveOpenBody }));
			}
			return;
		}
		const acc = this.collectives.get(entry.collective);
		if (acc === undefined) return;
		(HANDLERS[entry.body.kind] as Handler<LedgerKind>)(acc, entry);
	}

	/** A blind vote is on what each seat built, so its joins show once the vote is in, or the round left none to cast. */
	private followVote(collective: string, body: BodyOf<"contest">): void {
		if (body.act === "open" && body.pick === "vote") this.vote = { told: new Set(), waiting: new Set(), stopped: false };
		if (this.vote === null) return;
		const { told, waiting } = this.vote;
		this.vote.stopped = body.act === "stop" || (body.act === "vote" && this.vote.stopped);
		if (body.act !== "round" && body.act !== "vote") return;
		const submissions = this.collectives.get(collective)?.view.board.submissions ?? [];
		const waits = body.act === "round" && submissions.some((each) => each.check?.status !== "failed");
		(waits ? waiting : told).add(collective);
		if (!waits) waiting.delete(collective);
	}

	/** An interrupted round never gets a vote, so it is blind only as long as the contest runs or another one waits. */
	private isBlind(collective: string): boolean {
		if (this.vote === null || this.vote.told.has(collective)) return false;
		return !this.vote.stopped || this.vote.waiting.size > 0;
	}

	/** What readers get: every collective, without what names the coders of a blind round. */
	state(): AgentivesState {
		return {
			collectives: [...this.collectives.values()].map((acc) => {
				const view = structuredClone(deriveCollective(acc));
				return this.isBlind(view.id) ? withoutCoders(view) : view;
			}),
		};
	}

	/** The fold's live accumulator for one collective, for admission checks; never handed to a reader. */
	collective(id: string): CollectiveView | undefined {
		const acc = this.collectives.get(id);
		return acc === undefined ? undefined : deriveCollective(acc);
	}

	has(id: string): boolean {
		return this.collectives.has(id);
	}
}

/** Every run and join of `view` goes, and what an attempt's end quotes of its coder. */
function withoutCoders(view: CollectiveView): CollectiveView {
	const { claims, findings, reviews, messages, proposals, submissions } = view.board;
	for (const { author } of [claims, findings, reviews, messages, proposals].flat()) delete author.run;
	for (const named of [...view.attempts, ...submissions]) delete named.run;
	for (const member of view.members) delete member.join;
	for (const attempt of view.attempts) {
		delete attempt.alias;
		if (attempt.end !== undefined) attempt.end = { entry: attempt.end.entry, outcome: attempt.end.outcome };
	}
	return { ...view, blind: true };
}

/**
 * A request moves pending, then authorized, then to one terminal state (spec 2.3). A later entry that does not move it
 * forward, such as an answer recorded after the request expired, changes nothing.
 */
function grantStep(state: GrantView["state"]): number {
	return state === "pending" ? 0 : state === "authorized" ? 1 : 2;
}

/** Whether the broker can still decide or finish this request. */
export function grantOpen(grant: Pick<GrantView, "state">): boolean {
	return grantStep(grant.state) < 2;
}

/** The requests in one collective still waiting for a decision, oldest first. */
export function pendingGrants(view: Pick<CollectiveView, "grants">): GrantView[] {
	return view.grants.filter((grant) => grant.state === "pending");
}

export function foldLedger(entries: Iterable<LedgerEntry>): AgentivesState {
	const fold = new LedgerFold();
	for (const entry of entries) fold.add(entry);
	return fold.state();
}

function deriveCollective(acc: CollectiveAcc): CollectiveView {
	for (const member of acc.members.values()) {
		member.live = member.attempts.some((id) => acc.attempts.get(id)?.end === undefined);
	}
	for (const claim of acc.view.board.claims) {
		const member = claim.author.member === undefined ? undefined : acc.members.get(claim.author.member);
		const holderLive = member === undefined ? acc.view.close === undefined : member.live;
		claim.active = claim.released === undefined && holderLive;
	}
	const states = new Map<string, TaskState | null>();
	for (const task of acc.tasks.values()) task.view.state = taskState(acc, task, states);
	acc.view.grants = [...acc.grants.values()];
	acc.view.status = collectiveStatus(acc);
	return acc.view;
}

export const TERMINAL: ReadonlySet<TaskState> = new Set(["done", "failed", "cancelled", "skipped"]);

/** Pending R3 decisions (unadmitted proposals, open grants) that prevent a collective from closing normally (spec 5.2). */
export function pendingCollectiveDecisions(view: CollectiveView): string[] {
	const blockers: string[] = [];
	for (const proposal of view.board.proposals) {
		if (proposal.status === "pending") blockers.push(`proposal ${proposal.id} awaiting admission or refusal`);
	}
	for (const grant of view.grants) {
		if (grantOpen(grant)) blockers.push(`grant ${grant.request} is ${grant.state}`);
	}
	return blockers;
}

/** Reasons the collective has not yet settled every admitted task and pending decision (spec 5.2). */
export function unsettledCloseBlockers(view: CollectiveView): string[] {
	const blockers = pendingCollectiveDecisions(view);
	for (const attempt of view.attempts) {
		if (attempt.end === undefined) blockers.push(`attempt ${attempt.id} of ${attempt.member} is still open`);
	}
	const winnerSettle = view.policy.settle.kind === "winner";
	for (const task of view.tasks) {
		if (TERMINAL.has(task.state)) continue;
		if (
			winnerSettle &&
			view.attempts.some((attempt) => attempt.task === task.id && attempt.rev === task.rev && attempt.end !== undefined)
		) {
			continue;
		}
		blockers.push(`task ${task.id} is ${task.state}`);
	}
	return blockers;
}

/** `memo` holds each task's state once derived, and null while deriving it, so a dependency cycle reads as pending. */
function taskState(acc: CollectiveAcc, task: TaskAcc, memo: Map<string, TaskState | null>): TaskState {
	const known = memo.get(task.view.id);
	if (known !== undefined) return known ?? "pending";
	memo.set(task.view.id, null);
	const state = deriveTaskState(acc, task, memo);
	memo.set(task.view.id, state);
	return state;
}

function deriveTaskState(acc: CollectiveAcc, task: TaskAcc, memo: Map<string, TaskState | null>): TaskState {
	if (task.cancelled) return "cancelled";
	if (task.view.skipped !== undefined) return "skipped";
	const attempts = task.view.attempts.flatMap((id) => {
		const attempt = acc.attempts.get(id);
		return attempt === undefined ? [] : [attempt];
	});
	const open = attempts.filter((attempt) => attempt.end === undefined);
	const current = open.filter((attempt) => attempt.rev === task.view.rev);
	if (current.some((attempt) => attempt.joined)) return "running";
	if (current.length > 0) return "assigned";
	if (task.settled !== null && task.settled.rev === task.view.rev) return task.settled.passed ? "done" : "failed";
	if (open.length > 0) return "superseded";
	if (verdictSettles(acc) && attempts.some((attempt) => attempt.rev === task.view.rev && attempt.end !== undefined)) {
		return "pending";
	}
	const ready = task.view.def.dependsOn.every((dep) => {
		const upstream = acc.tasks.get(dep);
		return upstream !== undefined && taskState(acc, upstream, memo) === "done";
	});
	return ready ? "ready" : "pending";
}

function collectiveStatus(acc: CollectiveAcc): CollectiveStatus {
	const view = acc.view;
	if (view.told) return "told";
	if (view.collectedBy !== undefined) return "collected";
	if (view.close !== undefined) return "closed";
	const awaitingWinnerDecision =
		view.policy.settle.kind === "winner" &&
		view.policy.settle.confirm === "operator" &&
		view.verdicts.some((verdict) => verdict.outcome === "winner" && verdict.decisions.length === 0);
	const pendingDecisions = awaitingWinnerDecision || pendingCollectiveDecisions(view).length > 0;
	const settled = view.tasks.length > 0 && view.tasks.every((task) => TERMINAL.has(task.state)) && !pendingDecisions;
	return acc.stopped || settled ? "settling" : "open";
}
