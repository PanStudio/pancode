// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The host's hold on the ledgers this process writes. One `AgentLedger` per ledger id per process: dispatch opens a
 * peers collective on it, admits each attempt as a seat, records how the attempt ended and closes the collective. Every
 * fact here is decided by a host authority (dispatch admission, the attempt lifecycle, the scheduler) and appended
 * with `record`; the only proposals are the ones `AgentLedger.propose` admits.
 *
 * A surface in another process reads the files (`readLedgerSource`); only this registry writes.
 */
import { canonicalJson } from "../../core/canonical-json.js";
import { sha256Hex } from "../../core/hash.js";
import type { BodyOf, LedgerTaskDef } from "../../lib/worker-wire/agentives.js";
import type { LedgerReader } from "./audience.js";
import type { CollectiveView } from "./fold.js";
import type { LedgerIngress } from "./ledger.js";
import { AgentLedger } from "./ledger.js";
import type { LedgerSource } from "./store.js";
import { readAgentLedgerFiles } from "./store.js";
import type { WorkerLedgerPage } from "./view.js";
import { workerPage } from "./view.js";

const GRAPH_EDIT_MAX_TASKS = 64;

const opened = new Map<string, Promise<AgentLedger>>();
const live = new Map<string, AgentLedger>();

/** This process's writer for a ledger, opened once. */
export function hostLedger(id: string): Promise<AgentLedger> {
	let pending = opened.get(id);
	if (pending === undefined) {
		pending = AgentLedger.open({ ledger: id, owned: () => true }).then(
			(ledger) => {
				live.set(id, ledger);
				return ledger;
			},
			(error: unknown) => {
				opened.delete(id);
				throw error;
			},
		);
		opened.set(id, pending);
	}
	return pending;
}

/** The writer this process already holds, if any. */
export function heldLedger(id: string): AgentLedger | undefined {
	return live.get(id);
}

/** What a reader in any process sees: the live writer's log when this process holds it, otherwise the files. */
export function readLedgerSource(id: string): LedgerSource {
	return live.get(id)?.source ?? readAgentLedgerFiles(id);
}

/** The collectives on this ledger that are still open, newest first. */
export function openCollectives(ledger: AgentLedger): string[] {
	const ids: string[] = [];
	for (let n = Number(ledger.nextCollectiveId().slice(1)) - 1; n >= 1; n--) {
		const view = ledger.collective(`c${n}`);
		if (view !== undefined && view.close === undefined) ids.push(view.id);
	}
	return ids;
}

/** Flush and drop this process's writer once nothing it holds is still open. */
export async function releaseHostLedger(id: string): Promise<void> {
	const ledger = live.get(id);
	if (ledger === undefined) return;
	live.delete(id);
	opened.delete(id);
	await ledger.close();
}

export interface PeerTask {
	title: string;
	/** The task's brief text; the ledger keeps its digest, the run record keeps the text. */
	brief: string;
	writes?: ReadonlyArray<string>;
	/** Indexes of earlier tasks in the same open that this one takes its input from. */
	dependsOn?: ReadonlyArray<number>;
}

export interface PeerCollective {
	ledger: string;
	collective: string;
	/** One task id per requested task, in order. */
	tasks: string[];
}

export interface OpenPeerCollectiveInput {
	ledger: string;
	/** Who opened it, for the record: a tool call, a plan, a detached batch. */
	origin: string;
	tasks: ReadonlyArray<PeerTask>;
	/** How many seats may write at once; every seat by default. */
	writers?: number;
	plan?: string;
	isolation?: "enforced" | "unenforced";
}

function oneLine(value: string, max: number): string {
	const text = value.replace(/\s+/gu, " ").trim();
	const clipped = text.length > max ? `${text.slice(0, max - 1)}…` : text;
	return clipped.length > 0 ? clipped : "untitled";
}

type CollectivePolicy = Pick<BodyOf<"collective.open">, "form" | "audience" | "carry" | "failure" | "settle"> & {
	/** How many members run at once. */
	workers: number;
};

export interface OpenCollectiveInput extends OpenPeerCollectiveInput {
	policy: CollectivePolicy;
}

/**
 * Open one peers collective: everyone reads everything, a failed member does not stop the rest, and the collective
 * settles when every task has. Its tasks are added with no edges, because peers run at the same time.
 */
export function openPeerCollective(input: OpenPeerCollectiveInput): Promise<PeerCollective> {
	const workers = Math.max(1, input.tasks.length);
	return openCollective({
		...input,
		tasks: input.tasks.map(({ dependsOn: _, ...task }) => task),
		policy: { form: "peers", audience: "all", carry: "none", failure: "continue", settle: { kind: "all" }, workers },
	});
}

/**
 * Open one collective and its initial graph. The host records every form this way; only a peers collective's members
 * read the board, so a serialized or competing form's facts stay with the host and the operator (spec 13 F1).
 */
export async function openCollective(input: OpenCollectiveInput): Promise<PeerCollective> {
	const ledger = await hostLedger(input.ledger);
	const collective = ledger.nextCollectiveId();
	const { workers: requested, ...policy } = input.policy;
	const workers = Math.max(1, requested);
	ledger.record({
		collective,
		body: {
			kind: "collective.open",
			...policy,
			limits: { workers, writers: Math.min(workers, Math.max(0, input.writers ?? workers)) },
			origin: oneLine(input.origin, 200),
			...(input.plan === undefined ? {} : { plan: input.plan }),
			isolation: input.isolation ?? "unenforced",
		},
	});
	const ids = ledger.nextTaskIds(input.tasks.length);
	const add = input.tasks.map((task, index) => {
		const def: LedgerTaskDef = {
			title: oneLine(task.title, 200),
			dependsOn: (task.dependsOn ?? []).flatMap((at) => (at < index && ids[at] !== undefined ? [ids[at]] : [])),
			writes: (task.writes ?? []).slice(0, 8).map((path) => oneLine(path, 200)),
			brief: sha256Hex(task.brief),
		};
		return { task: ids[index] as string, def };
	});
	for (let start = 0; start < add.length; start += GRAPH_EDIT_MAX_TASKS) {
		ledger.record({
			collective,
			body: {
				kind: "graph.revise",
				add: add.slice(start, start + GRAPH_EDIT_MAX_TASKS),
				revise: [],
				cancel: [],
				rewire: [],
			},
		});
	}
	return { ledger: input.ledger, collective, tasks: ids };
}

/** A collective member's place on the ledger, as dispatch threads it onto a request. */
export interface LedgerSeatRef {
	id: string;
	collective: string;
	task: string;
	/** Pre-assigned member seat (e.g. a contest slot seat `m1`); when omitted, the next free seat is allocated. */
	member?: string;
	/** 1-based slot index for a contested task (`competitors` / `slot` audience). */
	slot?: number;
}

/** Give an attempt its seat before it spawns. The member id goes into the worker's spec. */
export function assignSeat(ledger: AgentLedger, ref: LedgerSeatRef): { member: string; attempt: string } {
	const member = ref.member ?? ledger.nextSeat(ref.collective);
	const attempt = `a${(ledger.collective(ref.collective)?.attempts.length ?? 0) + 1}`;
	ledger.record({
		collective: ref.collective,
		task: ref.task,
		body: { kind: "task.assign", member, attempt, ...(ref.slot === undefined ? {} : { slot: ref.slot }) },
	});
	return { member, attempt };
}

export type SeatJoin = Omit<BodyOf<"member.join">, "kind">;

/** Record the seat's run once it has one; from here the member may propose. Returns the ingress its posts arrive by. */
export function joinSeat(ledger: AgentLedger, collective: string, join: SeatJoin): LedgerIngress {
	ledger.record({ collective, body: { kind: "member.join", ...join } });
	return {
		principal: "member",
		collective,
		member: join.member,
		attempt: join.attempt,
		run: join.run,
		node: join.node,
	};
}

export type AttemptEnd = Omit<BodyOf<"attempt.end">, "kind">;

/** How the attempt ended. Its posts stop being admitted from here. */
export function endSeat(ledger: AgentLedger, collective: string, end: AttemptEnd): void {
	const view = ledger.collective(collective);
	if (view === undefined || view.close !== undefined) return;
	if (view.attempts.some((attempt) => attempt.id === end.attempt && attempt.end !== undefined)) return;
	ledger.record({ collective, body: { kind: "attempt.end", ...end } });
}

/** Record tasks the collective will not run, e.g. the steps after a halted pipeline's failure. */
export function skipTasks(
	ledgerId: string,
	collective: string,
	tasks: ReadonlyArray<string>,
	reason: BodyOf<"task.skip">["reason"],
): void {
	const ledger = heldLedger(ledgerId);
	const view = ledger?.collective(collective);
	if (ledger === undefined || view === undefined || view.close !== undefined) return;
	for (const task of tasks) {
		const state = view.tasks.find((candidate) => candidate.id === task)?.state;
		if (state === "pending" || state === "ready")
			ledger.record({ collective, task, body: { kind: "task.skip", reason } });
	}
}

function closeOutcome(view: CollectiveView, canceled: boolean): BodyOf<"collective.close">["outcome"] {
	if (canceled) return "canceled";
	const ends = view.attempts.flatMap((attempt) => (attempt.end === undefined ? [] : [attempt.end.outcome]));
	const won = view.tasks.filter((task) =>
		view.attempts.some((attempt) => attempt.task === task.id && attempt.end?.outcome === "succeeded"),
	).length;
	if (won === view.tasks.length && ends.length > 0) return "succeeded";
	return won === 0 ? "failed" : "partial";
}

/** The completion manifest: each task in order, its attempts and how each ended. */
function completionManifest(view: CollectiveView): string {
	return sha256Hex(
		canonicalJson({
			collective: view.id,
			tasks: view.tasks.map((task) => ({
				task: task.id,
				rev: task.rev,
				state: task.state,
				attempts: view.attempts
					.filter((attempt) => attempt.task === task.id)
					.map((attempt) => ({
						attempt: attempt.id,
						member: attempt.member,
						run: attempt.run ?? null,
						outcome: attempt.end?.outcome ?? null,
						settlement: attempt.end?.settlement ?? null,
					})),
			})),
		}),
	);
}

/**
 * Close a collective once its work settled, ending any attempt that never reported as abandoned. Closing an already
 * closed collective is a no-op. The writer is released when it holds no open collective.
 */
export async function closeCollective(ledgerId: string, collective: string, canceled = false): Promise<void> {
	const ledger = await hostLedger(ledgerId);
	try {
		const view = ledger.collective(collective);
		if (view === undefined || view.close !== undefined || ledger.state !== "open") return;
		for (const attempt of view.attempts) {
			if (attempt.end !== undefined) continue;
			ledger.record({
				collective,
				body: {
					kind: "attempt.end",
					member: attempt.member,
					attempt: attempt.id,
					...(attempt.run === undefined ? { noRun: "cancelled-before-spawn" as const } : { run: attempt.run }),
					outcome: "abandoned",
				},
			});
		}
		const settled = ledger.collective(collective) ?? view;
		ledger.record({
			collective,
			body: { kind: "collective.close", outcome: closeOutcome(settled, canceled), manifest: completionManifest(settled) },
		});
	} finally {
		await ledger.flush();
		if (ledger.state !== "open" || !holdsOpenCollective(ledger)) await releaseHostLedger(ledgerId);
	}
}

/** Close every collective still open on a ledger: a detached batch's, at its first collection, maybe in a later process. */
export async function closeLedgerCollectives(ledgerId: string): Promise<void> {
	const ledger = await hostLedger(ledgerId);
	const open = ledger.source.entries.flatMap((entry) =>
		entry.body.kind === "collective.open" && ledger.collective(entry.collective)?.close === undefined
			? [entry.collective]
			: [],
	);
	if (open.length === 0) {
		await releaseHostLedger(ledgerId);
		return;
	}
	for (const collective of open) await closeCollective(ledgerId, collective);
}

function holdsOpenCollective(ledger: AgentLedger): boolean {
	return ledger.source.entries.some(
		(entry) => entry.body.kind === "collective.open" && ledger.collective(entry.collective)?.close === undefined,
	);
}

/** A member's pages for the worker wire, read from this process's writer at call time. */
export function memberPageSource(
	ledger: AgentLedger,
	reader: Extract<LedgerReader, { role: "member" }>,
): (after: number) => WorkerLedgerPage {
	return (after) => workerPage(ledger.source, reader, after);
}
