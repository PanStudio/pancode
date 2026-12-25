// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Detached-batch views and collection facts over the agent ledger (agentives D2, spec §§5.6, 10 R14/R15, 13).
 *
 * Detached batches live solely in `<state>/agentives/<ledgerId>/` as `collective.detach`, `collective.close`,
 * `collective.collect`, and `collective.told`. Each fact is counted once by the fold:
 *   - `collective.detach`: marks a collective (detached from start or backgrounded mid-flight) as a detached batch.
 *   - `collective.close`: the work finished.
 *   - `collective.collect`: a session collected it first (possibly a fork; first collector wins).
 *   - `collective.told`: the owning session learned that another session collected it first.
 *
 * Reads scan agent ledgers through the barrel (`src/domains/agentives/index.ts`); callers name the owner whose batches
 * they want, so the scan opens that owner's ledgers alone, and filter ownership via `ownership.ts` before surfacing or
 * collecting.
 *
 * Append rights follow session ownership (agentives spec 7.2, D16): while another live process owns the batch's
 * session, its ledger is that process's, and a write from here would fence its writer. An explicit `monitor collect`
 * from a fork still returns the results without the durable mark (noting that the batch stays open for its owner),
 * while automatic turn-boundary collection refuses unreserved delivery and leaves the batch to its live owner.
 */

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pancodeStateDir } from "../../core/xdg.js";
import { readSessionFileEntries, sessionCurrentPath, sessionRecorded } from "../../engine/session.js";
import { registeredLiveOwner } from "../../lib/heartbeat/live-owner.js";
import { committedCollections } from "../../lib/turn-control/index.js";
import type { CollectiveView, LedgerSource } from "../agentives/index.js";
import {
	collectCollective,
	detachCollective,
	foldLedger,
	heldLedger,
	ledgerDir,
	ledgerFilesVersion,
	listHostLedgerIds,
	normalizeLedgerId,
	openCollective,
	readAgentLedgerFiles,
	SESSIONLESS_COLLECTOR,
	tellCollectiveOwner,
} from "../agentives/index.js";
import type { LedgerBoardRef } from "./agent-ledger.js";
import type { DispatchOwner } from "./ownership.js";

export interface DetachedBatchRun {
	/** First attempt id. */
	runId: string;
	/** Logical assignment id (the root run id). */
	assignmentId: string;
	agentId: string;
}

export interface DetachedBatchRecord {
	id: string;
	runs: DetachedBatchRun[];
	sessionId: string | null;
	/**
	 * Workspace the batch was dispatched from. A batch with no session id is attributed to its project by this field
	 * (see ownership.ts).
	 */
	cwd?: string;
	createdAt: string;
	/** ISO timestamp when the batch's results were collected; null while open. */
	collectedAt: string | null;
	/** Reserved for automatic insertion but not yet committed to that session (#16). */
	pendingCollector?: string | null;
	/** Session that first collected the batch, when the collector named one. */
	collectedBy?: string;
	/**
	 * When the dispatching session learned that another session (a fork of it) collected the batch, so it is told once
	 * rather than every turn.
	 */
	ownerToldAt?: string;
	/**
	 * The collective these concurrent runs coordinated on, when the batch had more than one (`peers` form). Collection
	 * can happen in a later process, which reads the board from here; the collective itself closes when its runs settle.
	 */
	board?: LedgerBoardRef;
}

export interface RegisterDetachedBatchInput {
	batchId: string;
	runs: ReadonlyArray<DetachedBatchRun>;
	sessionId: string | null;
	cwd?: string;
	/** Existing collective opened for this dispatch (`peers` or `serialized`); a `serialized` one is opened here when omitted. */
	collective?: LedgerBoardRef;
}

const COLLECTIVE_BATCH_ID = /^([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/(c[1-9][0-9]*)$/;

function collectiveBatchId(ledger: string, collective: string): string {
	return `${ledger}/${collective}`;
}

function parseCollectiveBatchId(batchId: string): LedgerBoardRef | null {
	const match = COLLECTIVE_BATCH_ID.exec(batchId);
	if (match === null || match[1] === undefined || match[2] === undefined) return null;
	return { ledger: match[1], collective: match[2] };
}

function projectRuns(view: CollectiveView): DetachedBatchRun[] {
	const memberById = new Map(view.members.map((member) => [member.id, member]));
	const taskById = new Map(view.tasks.map((task) => [task.id, task]));
	const latestAttemptByTask = new Map<string, (typeof view.attempts)[number]>();
	const supersededRuns = new Set<string>();
	for (const attempt of view.attempts) {
		if (attempt.run === undefined || attempt.task === undefined) continue;
		const prior = latestAttemptByTask.get(attempt.task);
		if (prior?.run !== undefined && prior.run !== attempt.run) {
			supersededRuns.add(prior.run);
		}
		latestAttemptByTask.set(attempt.task, attempt);
	}
	const seenRuns = new Set<string>();
	const runs: DetachedBatchRun[] = [];
	if (view.detached?.runs !== undefined) {
		for (const run of view.detached.runs) {
			if (supersededRuns.has(run.runId)) continue;
			runs.push({
				runId: run.runId,
				assignmentId: run.assignmentId,
				agentId: run.agentId,
			});
			seenRuns.add(run.runId);
		}
	}
	for (const attempt of view.attempts) {
		if (attempt.run === undefined || seenRuns.has(attempt.run) || supersededRuns.has(attempt.run)) {
			continue;
		}
		seenRuns.add(attempt.run);
		const agentId =
			memberById.get(attempt.member)?.join?.agent ??
			(attempt.task !== undefined ? taskById.get(attempt.task)?.def.title : undefined) ??
			"unknown";
		runs.push({ runId: attempt.run, assignmentId: attempt.run, agentId });
	}
	return runs;
}

function projectDetachedBatch(ledgerId: string, view: CollectiveView): DetachedBatchRecord | null {
	const detached = view.detached;
	if (detached === undefined) return null;
	const collectedBy =
		view.collectedBy !== undefined && view.collectedBy !== SESSIONLESS_COLLECTOR ? view.collectedBy : undefined;
	return {
		id: detached.batchId ?? collectiveBatchId(ledgerId, view.id),
		runs: projectRuns(view),
		sessionId: detached.session ?? null,
		...(detached.cwd !== undefined ? { cwd: detached.cwd } : {}),
		createdAt: detached.at,
		collectedAt: view.collectedAt ?? null,
		...(view.pendingCollector !== undefined
			? { pendingCollector: view.pendingCollector === SESSIONLESS_COLLECTOR ? null : view.pendingCollector }
			: {}),
		...(collectedBy !== undefined ? { collectedBy } : {}),
		...(view.toldAt !== undefined ? { ownerToldAt: view.toldAt } : {}),
		...(view.policy.form === "peers" ? { board: { ledger: ledgerId, collective: view.id } } : {}),
	};
}

type LedgerBatch = { collective: string; record: DetachedBatchRecord };
const projections = new Map<
	string,
	{ version: string; last: LedgerSource["entries"][number] | undefined; batches: LedgerBatch[] }
>();

function readLedgerDetachedBatches(ledgerId: string): LedgerBatch[] {
	const dir = ledgerDir(ledgerId);
	const live = heldLedger(ledgerId);
	const last = live?.source.entries.at(-1);
	let version: string;
	let views: CollectiveView[];
	try {
		version = ledgerFilesVersion(dir);
		const prior = projections.get(dir);
		if (prior?.version === version && prior.last === last) return prior.batches;
		// A new owner may have appended since our last flush. Only the writer's unflushed suffix can be ahead of disk.
		const disk = readAgentLedgerFiles(ledgerId);
		views =
			live && live.source.epoch >= disk.epoch && live.source.entries.length > disk.entries.length
				? live.collectiveViews()
				: foldLedger(disk.entries).collectives;
	} catch {
		return [];
	}
	const batches: LedgerBatch[] = [];
	for (const view of views) {
		const record = projectDetachedBatch(ledgerId, view);
		if (record !== null) batches.push({ collective: view.id, record });
	}
	projections.delete(dir);
	projections.set(dir, { version, last, batches });
	if (projections.size > 512) {
		const oldest = projections.keys().next().value;
		if (oldest !== undefined) projections.delete(oldest);
	}
	return batches;
}

function locateDetachedBatch(
	batchId: string,
): { ledger: string; collective: string; record: DetachedBatchRecord } | null {
	const parsed = parseCollectiveBatchId(batchId);
	if (parsed !== null) {
		const direct = readLedgerDetachedBatches(parsed.ledger).find((entry) => entry.collective === parsed.collective);
		if (direct !== undefined) return { ledger: parsed.ledger, ...direct };
	}
	for (const ledgerId of listHostLedgerIds()) {
		const match = readLedgerDetachedBatches(ledgerId).find((entry) => entry.record.id === batchId);
		if (match !== undefined) return { ledger: ledgerId, ...match };
	}
	return null;
}

/** Another live process owns the batch's session, and so its ledger (spec 7.2, D16). */
function ownedElsewhere(record: DetachedBatchRecord): boolean {
	return record.sessionId !== null && registeredLiveOwner(record.sessionId) !== null;
}

const preparations = new Map<string, AbortSignal>();
const preparationKey = (id: string, session: string) => JSON.stringify([pancodeStateDir(), id, session]);

/** A stopped collector has either delivered the result or left it for another session (#16). */
function pendingDelivery(id: string, session: string): "held" | "open" | { at: string } {
	const signal = preparations.get(preparationKey(id, session));
	if (signal && !signal.aborted) return "held";
	if (session === SESSIONLESS_COLLECTOR) return "open";
	if (registeredLiveOwner(session)) return "held";
	const state = pancodeStateDir();
	if (!existsSync(join(state, "sessions")) || !sessionRecorded(state, session)) return "open";
	try {
		const at = committedCollections(readSessionFileEntries(sessionCurrentPath(session))).get(id);
		return at === undefined ? "open" : { at };
	} catch {
		// An unreadable session is not evidence that its result went undelivered.
		return "held";
	}
}

function deliveryView(record: DetachedBatchRecord): DetachedBatchRecord {
	if (record.pendingCollector === undefined) return record;
	const { pendingCollector, ...batch } = record;
	const delivery = pendingDelivery(record.id, pendingCollector ?? SESSIONLESS_COLLECTOR);
	if (delivery === "held") return record;
	if (delivery === "open" || pendingCollector === null) return batch;
	// Keep pendingCollector alongside collectedAt so turn control can finalize the ledger mark once.
	return { ...batch, pendingCollector, collectedBy: pendingCollector, collectedAt: delivery.at };
}

export async function registerDetachedBatch(input: RegisterDetachedBatchInput): Promise<DetachedBatchRecord> {
	let target = input.collective ?? null;
	if (target === null) {
		const ledgerId =
			input.sessionId !== null && input.sessionId.length > 0
				? normalizeLedgerId(input.sessionId)
				: `ledger-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
		const opened = await openCollective({
			ledger: ledgerId,
			origin: input.runs.length > 1 ? "dispatch detached batch" : "dispatch detached",
			tasks: input.runs.map((run) => ({ title: run.agentId, brief: run.assignmentId })),
			policy: {
				form: "serialized",
				audience: "all",
				carry: "none",
				failure: "continue",
				settle: { kind: "all" },
				workers: Math.max(1, input.runs.length),
			},
		});
		target = { ledger: opened.ledger, collective: opened.collective };
	}
	const view = await detachCollective(target.ledger, target.collective, {
		batchId: input.batchId,
		...(input.sessionId !== null && input.sessionId.length > 0 ? { session: input.sessionId } : {}),
		...(input.cwd !== undefined && input.cwd.length > 0 ? { cwd: input.cwd } : {}),
		runs: input.runs.map((run) => ({
			runId: run.runId,
			assignmentId: run.assignmentId,
			agentId: run.agentId,
		})),
	});
	const record = view === undefined ? null : projectDetachedBatch(target.ledger, view);
	if (record === null) {
		throw new Error(`failed to record detached batch '${input.batchId}' on ledger ${target.ledger}/${target.collective}`);
	}
	return record;
}

export interface ListDetachedBatchesOptions {
	includeCollected?: boolean;
	/** Read only the ledgers that can hold a batch this owner owns or inherits; the caller still filters the records. */
	owner?: Pick<DispatchOwner, "sessionId" | "ancestorSessionIds">;
}

/**
 * A session's batches sit on the ledger named after it, and a batch with no session on a `ledger-` one of its own
 * (`sessionLedgerId`). Every turn boundary asks, and checking each ledger on the host blocked it for 130 ms and more.
 */
function ownerLedgerIds(owner: NonNullable<ListDetachedBatchesOptions["owner"]>): string[] {
	const sessions = [...(owner.sessionId === null ? [] : [owner.sessionId]), ...(owner.ancestorSessionIds ?? [])];
	const named = new Set(sessions.map(normalizeLedgerId));
	return listHostLedgerIds().filter((id) => named.has(id) || id.startsWith("ledger-"));
}

export function listDetachedBatches(opts?: ListDetachedBatchesOptions): ReadonlyArray<DetachedBatchRecord> {
	const batches: DetachedBatchRecord[] = [];
	for (const ledgerId of opts?.owner === undefined ? listHostLedgerIds() : ownerLedgerIds(opts.owner)) {
		for (const entry of readLedgerDetachedBatches(ledgerId)) {
			const record = deliveryView(entry.record);
			if (opts?.includeCollected === true || record.collectedAt === null) batches.push(structuredClone(record));
		}
	}
	batches.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	return batches;
}

export function getDetachedBatch(batchId: string): DetachedBatchRecord | null {
	const located = locateDetachedBatch(batchId);
	return located ? structuredClone(deliveryView(located.record)) : null;
}

/**
 * Idempotent: an already-collected batch keeps its original collection time and collector. A later collect by the
 * dispatching session itself counts as that session having learned who collected it first (`collective.told`). Null,
 * with nothing written, while another live process owns the batch's session.
 */
export async function markDetachedBatchCollected(
	batchId: string,
	collectorSessionId?: string | null,
	preparing?: AbortSignal,
): Promise<DetachedBatchRecord | null> {
	const located = locateDetachedBatch(batchId);
	if (located === null || ownedElsewhere(located.record)) return null;
	// The first user append can itself create a session. Finish a project-only
	// reservation under the identity it had before that append.
	const collector = located.record.pendingCollector === null ? null : collectorSessionId;
	const key = preparationKey(batchId, collector ?? SESSIONLESS_COLLECTOR);
	const release = () => {
		if (preparations.get(key) === preparing) preparations.delete(key);
	};
	if (preparing) {
		preparing.throwIfAborted();
		preparations.set(key, preparing);
		preparing.addEventListener("abort", release, { once: true });
	}
	let reserved = false;
	try {
		const view = await collectCollective(located.ledger, located.collective, collector, undefined, {
			prepare: preparing !== undefined,
			canReplace: (session) => pendingDelivery(batchId, session) === "open",
		});
		reserved = preparing !== undefined && view?.pendingCollector === (collector ?? SESSIONLESS_COLLECTOR);
		if (!preparing && view?.collectedBy !== undefined) preparations.delete(key);
		return view === undefined ? null : projectDetachedBatch(located.ledger, view);
	} finally {
		if (!reserved) {
			preparing?.removeEventListener("abort", release);
			release();
		}
	}
}

/** Records `collective.told` once the dispatching session learned another session collected the batch. */
export async function markDetachedBatchOwnerTold(batchId: string): Promise<void> {
	const located = locateDetachedBatch(batchId);
	if (located === null || ownedElsewhere(located.record)) return;
	await tellCollectiveOwner(located.ledger, located.collective);
}
