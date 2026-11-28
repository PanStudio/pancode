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
import { rmSync } from "node:fs";
import { canonicalJson } from "../../core/canonical-json.js";
import { sha256Hex } from "../../core/hash.js";
import type { BodyOf, LedgerTaskDef } from "../../lib/worker-wire/agentives.js";
import type { LedgerDelivery } from "../../lib/worker-wire/peer-data.js";
import type { LedgerReader } from "./audience.js";
import { createPeerDelivery, type PeerDelivery } from "./delivery.js";
import type { CollectiveView, GrantView } from "./fold.js";
import { foldLedger, grantOpen } from "./fold.js";
import type { LedgerIngress } from "./ledger.js";
import { AgentLedger } from "./ledger.js";
import { agentivesRoot, ledgerDir, listLedgerIds } from "./segment.js";
import type { LedgerSource } from "./store.js";
import { AgentLedgerError, readAgentLedgerFiles } from "./store.js";
import type { WorkerLedgerPage } from "./view.js";
import { workerPage } from "./view.js";

const GRAPH_EDIT_MAX_TASKS = 64;

const opened = new Map<string, Promise<AgentLedger>>();
const live = new Map<string, AgentLedger>();
/** Writers still flushing their close; a reopen waits for them, since a second writer on the files fences the first. */
const closing = new Map<string, Promise<void>>();
/** Called with each writer this process opens; the handler it returns runs on every append to that writer. */
type LedgerFollower = (id: string, ledger: AgentLedger) => () => void;
const followers = new Set<LedgerFollower>();

function attachFollower(follow: LedgerFollower, ledger: AgentLedger): void {
	const onAppend = follow(ledger.source.ledger, ledger);
	const stop = ledger.onAppend(() => {
		if (followers.has(follow)) onAppend();
		else stop();
	});
}

/** Subscribe to every host-owned ledger append burst in this process (wakes live view services). */
export function onHostLedgerAppend(listener: (ledger: string, seq: number) => void): () => void {
	const follow: LedgerFollower = (id, ledger) => () => {
		const seq = ledger.source.entries.at(-1)?.seq ?? 0;
		try {
			listener(id, seq);
		} catch {
			// Listener errors stay isolated from the ledger writer.
		}
	};
	followers.add(follow);
	for (const ledger of live.values()) attachFollower(follow, ledger);
	return () => {
		followers.delete(follow);
	};
}

function registryKey(id: string, root: string | undefined): string {
	return `${root ?? agentivesRoot()}\n${id}`;
}

/** This process's writer for a ledger, opened once. `root` overrides `<state>/agentives` for tests. */
export function hostLedger(id: string, root?: string): Promise<AgentLedger> {
	const key = registryKey(id, root);
	let pending = opened.get(key);
	if (pending === undefined) {
		pending = (closing.get(key)?.catch(() => undefined) ?? Promise.resolve())
			.then(() => AgentLedger.open({ ledger: id, owned: () => true, ...(root === undefined ? {} : { root }) }))
			.then(
				(ledger) => {
					live.set(key, ledger);
					for (const follow of followers) attachFollower(follow, ledger);
					return ledger;
				},
				(error: unknown) => {
					opened.delete(key);
					throw error;
				},
			);
		opened.set(key, pending);
	}
	return pending;
}

/** The writer this process already holds, if any. */
export function heldLedger(id: string, root?: string): AgentLedger | undefined {
	return live.get(registryKey(id, root));
}

/**
 * Hand main the messages addressed to it on the ledger `ledgerId` names now, its session's (spec 5.3, bind c). A ledger
 * is followed from the head its first writer here opened at, so nothing an earlier process left is replayed, and each
 * message is offered at most once; `push` decides whether a run is going to take it. Every writer this process holds or
 * later opens is followed, across releases and reopens. Returns the unsubscribe.
 */
export function followMainPeerData(
	ledgerId: () => string | null,
	push: (deliveries: LedgerDelivery[]) => void,
): () => void {
	const followed = new Map<string, { cursor: number; delivery: PeerDelivery }>();
	const follow: LedgerFollower = (id, ledger) => {
		let state = followed.get(id);
		if (state === undefined) {
			const cursor = ledger.source.entries.at(-1)?.seq ?? 0;
			state = { cursor, delivery: createPeerDelivery({ recipient: { kind: "main" }, after: cursor }) };
			followed.set(id, state);
		}
		const current = state;
		return () => {
			const entries = ledger.source.entries;
			let from = entries.length;
			while (from > 0 && (entries[from - 1]?.seq ?? 0) > current.cursor) from -= 1;
			const fresh = entries.slice(from);
			current.cursor = fresh.at(-1)?.seq ?? current.cursor;
			if (id !== ledgerId()) return;
			const deliveries = current.delivery.select(fresh);
			if (deliveries.length > 0) push(deliveries);
		};
	};
	followers.add(follow);
	for (const ledger of live.values()) attachFollower(follow, ledger);
	return () => {
		followers.delete(follow);
	};
}

/** What a reader in any process sees: the live writer's log when this process holds it, otherwise the files. */
export function readLedgerSource(id: string, root?: string): LedgerSource {
	return live.get(registryKey(id, root))?.source ?? readAgentLedgerFiles(id, root);
}

/** Every ledger id visible to this process: on disk under `root`, plus any writer held in memory. */
export function listHostLedgerIds(root?: string): string[] {
	const resolvedRoot = root ?? agentivesRoot();
	const prefix = `${resolvedRoot}\n`;
	const ids = new Set(listLedgerIds(resolvedRoot));
	for (const key of live.keys()) {
		if (key.startsWith(prefix)) ids.add(key.slice(prefix.length));
	}
	return [...ids].sort();
}

/** Flush and drop this process's writer once nothing it holds is still open. */
export async function releaseHostLedger(id: string, root?: string): Promise<void> {
	const key = registryKey(id, root);
	const ledger = live.get(key);
	if (ledger === undefined) return;
	// A caller already resumed with this writer records its collective within the current tick; wait that out.
	await new Promise<void>((resolve) => setImmediate(resolve));
	if (live.get(key) !== ledger || (ledger.state === "open" && holdsOpenCollective(ledger))) return;
	const fenced = ledger.state === "fenced";
	live.delete(key);
	opened.delete(key);
	const done = ledger
		.close()
		.catch((error: unknown) => {
			if (!fenced) throw error;
		})
		.finally(() => {
			if (closing.get(key) === done) closing.delete(key);
		});
	closing.set(key, done);
	await done;
}

/** Remove a ledger's files once this process's writer on it is released. False, keeping them, while it holds an open collective. */
export async function deleteLedger(id: string, root?: string): Promise<boolean> {
	const key = registryKey(id, root);
	await releaseHostLedger(id, root);
	if (live.has(key) || opened.has(key)) return false;
	await closing.get(key);
	rmSync(ledgerDir(id, root), { recursive: true, force: true, maxRetries: 3 });
	return true;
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
	root?: BodyOf<"collective.open">["root"];
	resumes?: BodyOf<"collective.open">["resumes"];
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
			...(input.root === undefined ? {} : { root: input.root }),
			...(input.resumes === undefined ? {} : { resumes: input.resumes }),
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
	const view = ledger.collective(ref.collective);
	// A seat survives its task's retries (spec 1): a retry takes a seat of the task none of whose attempts is still live.
	const free = view?.members.find(
		(seat) => !seat.live && view.attempts.some((attempt) => attempt.member === seat.id && attempt.task === ref.task),
	);
	const member = ref.member ?? free?.id ?? ledger.nextSeat(ref.collective);
	const attempt = `a${(view?.attempts.length ?? 0) + 1}`;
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

/** Where a run's grants go: the seat its run registry row names (spec 7.1, locator). */
export interface LedgerSeat {
	ledger: string;
	collective: string;
	member: string;
}

export type GrantFact = Omit<BodyOf<"grant">, "kind" | "member">;

/**
 * Record a broker outcome for a seat on the writer this process already holds (D4). The broker stays the authority;
 * this is its public record, so a ledger this process does not hold, a closed collective, a repeat of the state the
 * ledger already shows, or a request the ledger already shows settled is left as it is. Returns whether it appended.
 */
export function recordGrant(seat: LedgerSeat, fact: GrantFact): boolean {
	const ledger = heldLedger(seat.ledger);
	if (ledger === undefined || ledger.state !== "open") return false;
	const view = ledger.collective(seat.collective);
	if (view === undefined || view.close !== undefined) return false;
	const known = view.grants.find((grant) => grant.request === fact.request);
	if (known !== undefined && (known.state === fact.state || !grantOpen(known))) return false;
	ledger.record({
		collective: seat.collective,
		body: {
			kind: "grant",
			member: seat.member,
			request: fact.request,
			tool: oneLine(fact.tool, 128),
			actionClass: oneLine(fact.actionClass, 64),
			state: fact.state,
		},
	});
	return true;
}

/** One collective's grants as its ledger records them, from this process's writer or the files. */
export function collectiveGrants(ledgerId: string, collective: string): GrantView[] {
	const view =
		heldLedger(ledgerId)?.collective(collective) ??
		foldLedger(readAgentLedgerFiles(ledgerId).entries).collectives.find((candidate) => candidate.id === collective);
	return view?.grants ?? [];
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
						...(attempt.end?.command === undefined ? {} : { command: attempt.end.command }),
					})),
			})),
		}),
	);
}

/** An outcome the closer decides, overriding the one the attempts imply, with why. */
export type CloseVerdict = Pick<BodyOf<"collective.close">, "outcome"> & { reason: string };

/**
 * Close a collective once its work settled, ending any attempt that never reported as abandoned. Closing an already
 * closed collective is a no-op. The writer is released when it holds no open collective.
 */
export async function closeCollective(
	ledgerId: string,
	collective: string,
	canceled = false,
	verdict?: CloseVerdict,
): Promise<void> {
	const ledger = await hostLedger(ledgerId);
	try {
		const view = ledger.collective(collective);
		if (view === undefined || view.close !== undefined || ledger.state !== "open") return;
		// Nothing decides or runs a request once its collective closes, so the ledger may not leave one open. A broker
		// that outlived its run already recorded the end; this covers a host that died first.
		for (const grant of view.grants) {
			if (!grantOpen(grant)) continue;
			const { entry: _, ...open } = grant;
			ledger.record({
				collective,
				body: { kind: "grant", ...open, state: grant.state === "pending" ? "revoked" : "failed" },
			});
		}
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
			body: {
				kind: "collective.close",
				outcome: verdict?.outcome ?? closeOutcome(settled, canceled),
				manifest: completionManifest(settled),
				...(verdict === undefined ? {} : { reason: verdict.reason }),
			},
		});
	} finally {
		await ledger.flush();
		await releaseHostLedger(ledgerId);
	}
}

/** Marker written in `collective.collect.session` when a sessionless process (e.g. `pancode fleet`) collects. */
export const SESSIONLESS_COLLECTOR = "(sessionless)";

export type DetachCollectiveInput = Omit<BodyOf<"collective.detach">, "kind">;

async function withCollectiveWrite<T>(ledgerId: string, action: (ledger: AgentLedger) => T, root?: string): Promise<T> {
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const ledger = await hostLedger(ledgerId, root);
		let flushed = false;
		try {
			const result = action(ledger);
			await ledger.flush();
			flushed = true;
			return result;
		} catch (error) {
			const fenced = error instanceof AgentLedgerError && error.code === "fenced";
			if (!fenced || attempt === 1) throw error;
		} finally {
			// Release only when no open collective remains; a fenced writer is always dropped by releaseHostLedger.
			if (flushed || live.get(registryKey(ledgerId, root))?.state !== "open") {
				await releaseHostLedger(ledgerId, root);
			}
		}
	}
	throw new Error(`unreachable: ledger write retry exhausted for ${ledgerId}`);
}

/**
 * Mark a collective as a detached batch (either detached from the start or converted mid-flight). Idempotent: an
 * already-detached collective keeps its original detachment facts.
 */
export async function detachCollective(
	ledgerId: string,
	collective: string,
	input: DetachCollectiveInput = {},
	root?: string,
): Promise<CollectiveView | undefined> {
	await withCollectiveWrite(
		ledgerId,
		(ledger) => {
			const view = ledger.collective(collective);
			if (view === undefined || view.detached !== undefined || ledger.state !== "open") return;
			ledger.record({
				collective,
				body: {
					kind: "collective.detach",
					...(input.batchId !== undefined ? { batchId: oneLine(input.batchId, 128) } : {}),
					...(input.session !== undefined ? { session: oneLine(input.session, 128) } : {}),
					...(input.cwd !== undefined ? { cwd: oneLine(input.cwd, 400) } : {}),
					...(input.runs !== undefined
						? {
								runs: input.runs.slice(0, 64).map((run) => ({
									runId: oneLine(run.runId, 128),
									assignmentId: oneLine(run.assignmentId, 128),
									agentId: oneLine(run.agentId, 200),
								})),
							}
						: {}),
				},
			});
		},
		root,
	);
	const source = root === undefined ? readLedgerSource(ledgerId) : readAgentLedgerFiles(ledgerId, root);
	return foldLedger(source.entries).collectives.find((entry) => entry.id === collective);
}

/**
 * Record `collective.collect` (first collector wins). If the owning session re-collects a collective that another
 * session (a fork) already collected, record `collective.told` so the owner is not reminded again.
 */
export async function collectCollective(
	ledgerId: string,
	collective: string,
	collectorSessionId?: string | null,
	root?: string,
): Promise<CollectiveView | undefined> {
	const collector =
		collectorSessionId !== undefined && collectorSessionId !== null && collectorSessionId.length > 0
			? oneLine(collectorSessionId, 128)
			: null;
	await withCollectiveWrite(
		ledgerId,
		(ledger) => {
			const view = ledger.collective(collective);
			if (view === undefined || ledger.state !== "open") return;
			if (view.collectedBy === undefined) {
				ledger.record({
					collective,
					body: { kind: "collective.collect", session: collector ?? SESSIONLESS_COLLECTOR },
				});
				return;
			}
			const ownerSession = view.detached?.session ?? null;
			if (
				collector !== null &&
				ownerSession !== null &&
				collector === ownerSession &&
				view.collectedBy !== collector &&
				!view.told
			) {
				ledger.record({ collective, body: { kind: "collective.told" } });
			}
		},
		root,
	);
	const source = root === undefined ? readLedgerSource(ledgerId) : readAgentLedgerFiles(ledgerId, root);
	return foldLedger(source.entries).collectives.find((entry) => entry.id === collective);
}

/** Record `collective.told` once the owning session has learned that another session collected the collective. */
export async function tellCollectiveOwner(ledgerId: string, collective: string, root?: string): Promise<void> {
	await withCollectiveWrite(
		ledgerId,
		(ledger) => {
			const view = ledger.collective(collective);
			if (view === undefined || view.told || ledger.state !== "open") return;
			ledger.record({ collective, body: { kind: "collective.told" } });
		},
		root,
	);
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
