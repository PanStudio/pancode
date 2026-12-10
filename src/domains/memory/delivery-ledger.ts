// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Unified delivery and recall-use ledger in the state root (`delivery-ledger-v1.json`).
 *
 * One versioned state file holds both:
 * - `recallUse`: per-record recall/use/exposed counts that demote memory carried unused (`recall-use.ts`),
 * - `unsettled`: per-lesson sessions reminded of a lesson since its last verdict (DESIGN 4.4).
 *
 * Merging both ledgers into one stat-cached file cuts turn reads to one per turn and shares one
 * lock and writer. Recall-use writes from `turn_end` are detached off the critical path, overlaid
 * for immediate in-process visibility, and drained at shutdown via `whenMemoryDeliveryLedgerSettled`.
 */

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isRecord } from "../../core/type-guards.js";
import type { MemoryGateOutcome } from "./guardian-gate.js";
import { createVersionedStateFile, type StampedStateRead } from "./state-file.js";

/** Delivering sessions in a row with no verdict that return a lesson to the note layer. */
export const MEMORY_UNSETTLED_SESSIONS_MAX = 3;
/** Records each section of the ledger keeps; the oldest entries fall off first. */
const LEDGER_MAX_RECORDS = 1_000;
const RECALL_USE_LOCK_TIMEOUT_MS = 500;
const UNSETTLED_LEDGER_LOCK_TIMEOUT_MS = 2_000;
/** Cap on queued detached turns per state file if disk writes repeatedly fail. */
const PENDING_RECALL_USE_TURNS_MAX = 256;

export interface RecallUseEntry {
	recalled: number;
	used: number;
	consecutiveUnused: number;
	lastRecalledAt: string;
	lastUsedAt?: string;
	/** Recalled turns that read or changed a file the record names without using it. */
	exposed?: number;
}

/**
 * One turn: every recalled id, those used, those exposed, and those the turn could not score.
 * Exposed and unscored ids leave the unused run as it was.
 */
export interface RecallUseTurn {
	recalled: ReadonlyArray<string>;
	used: ReadonlyArray<string>;
	exposed?: ReadonlyArray<string>;
	unscored?: ReadonlyArray<string>;
	at: string;
}

export interface UnsettledEntry {
	/** The claim revision the deliveries were of. */
	revision: string;
	/** Delivering sessions, oldest first. */
	sessions: string[];
}

export interface UnsettledLedger {
	version: 1;
	records: Record<string, UnsettledEntry>;
}

export interface MemoryDeliveryLedgerFile {
	version: 1;
	recallUse: Record<string, RecallUseEntry>;
	unsettled: Record<string, UnsettledEntry>;
}

function emptyDeliveryLedger(): MemoryDeliveryLedgerFile {
	return { version: 1, recallUse: {}, unsettled: {} };
}

function isRecallUseEntry(value: unknown): value is RecallUseEntry {
	if (!isRecord(value)) return false;
	return (
		Number.isInteger(value.recalled) &&
		Number.isInteger(value.used) &&
		Number.isInteger(value.consecutiveUnused) &&
		typeof value.lastRecalledAt === "string" &&
		(value.lastUsedAt === undefined || typeof value.lastUsedAt === "string") &&
		(value.exposed === undefined || Number.isInteger(value.exposed))
	);
}

function parseRecallUseMap(raw: unknown): Record<string, RecallUseEntry> {
	if (!isRecord(raw)) return {};
	const records: Record<string, RecallUseEntry> = {};
	for (const [id, entry] of Object.entries(raw)) {
		if (isRecallUseEntry(entry)) records[id] = entry;
	}
	return records;
}

function parseUnsettledMap(raw: unknown): Record<string, UnsettledEntry> {
	if (!isRecord(raw)) return {};
	const records: Record<string, UnsettledEntry> = {};
	for (const [id, entry] of Object.entries(raw)) {
		if (
			isRecord(entry) &&
			typeof entry.revision === "string" &&
			Array.isArray(entry.sessions) &&
			entry.sessions.every((session) => typeof session === "string")
		) {
			records[id] = { revision: entry.revision, sessions: [...entry.sessions] };
		}
	}
	return records;
}

const deliveryLedgerFile = createVersionedStateFile<MemoryDeliveryLedgerFile>({
	version: 1,
	empty: emptyDeliveryLedger,
	parse: (raw) => ({
		version: 1,
		recallUse: parseRecallUseMap(raw.recallUse),
		unsettled: parseUnsettledMap(raw.unsettled),
	}),
	lockTimeoutMs: UNSETTLED_LEDGER_LOCK_TIMEOUT_MS,
	lockNote: "memory delivery ledger",
});

export function memoryDeliveryLedgerPath(stateDir: string): string {
	return join(stateDir, "memory", "delivery-ledger-v1.json");
}

/** Fold one turn into a recall-use map; returns a new map and leaves the input untouched. */
export function foldRecallUseRecords(
	priorRecords: Readonly<Record<string, RecallUseEntry>>,
	turn: RecallUseTurn,
): Record<string, RecallUseEntry> {
	const records: Record<string, RecallUseEntry> = { ...priorRecords };
	const used = new Set(turn.used);
	const exposed = new Set(turn.exposed ?? []);
	const unscored = new Set(turn.unscored ?? []);
	for (const id of new Set(turn.recalled)) {
		const prior = records[id];
		const hit = used.has(id);
		const seen = (prior?.exposed ?? 0) + (!hit && exposed.has(id) ? 1 : 0);
		const unused = prior?.consecutiveUnused ?? 0;
		records[id] = {
			recalled: (prior?.recalled ?? 0) + 1,
			used: (prior?.used ?? 0) + (hit ? 1 : 0),
			// Exposed and unscored turns are no verdict, so only a scored turn without use extends the unused run.
			consecutiveUnused: hit ? 0 : unscored.has(id) || exposed.has(id) ? unused : unused + 1,
			lastRecalledAt: turn.at,
			...(hit ? { lastUsedAt: turn.at } : prior?.lastUsedAt !== undefined ? { lastUsedAt: prior.lastUsedAt } : {}),
			...(seen > 0 ? { exposed: seen } : {}),
		};
	}
	const ids = Object.keys(records);
	if (ids.length > LEDGER_MAX_RECORDS) {
		ids
			.sort((a, b) => (records[a]?.lastRecalledAt ?? "").localeCompare(records[b]?.lastRecalledAt ?? ""))
			.slice(0, ids.length - LEDGER_MAX_RECORDS)
			.forEach((id) => {
				delete records[id];
			});
	}
	return records;
}

interface PendingRecallUseQueue {
	readonly turns: RecallUseTurn[];
	anchorDir: string;
	generation: number;
	flushing: boolean;
	cachedOverlay?: {
		readonly baseStamp: string;
		readonly generation: number;
		readonly read: StampedStateRead<MemoryDeliveryLedgerFile>;
	};
}

const pendingRecallUse = new Map<string, PendingRecallUseQueue>();
const inFlightWrites = new Set<Promise<unknown>>();

function trackWrite<T>(write: Promise<T>): Promise<T> {
	const settled = write.finally(() => {
		inFlightWrites.delete(settled);
	});
	inFlightWrites.add(settled);
	return settled;
}

function existingAncestor(dir: string): string {
	let current = resolve(dir);
	while (!existsSync(current)) {
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return current;
}

async function flushPendingRecallUse(path: string, queue: PendingRecallUseQueue): Promise<void> {
	try {
		while (queue.turns.length > 0) {
			if (!existsSync(queue.anchorDir)) {
				queue.turns.length = 0;
				return;
			}
			const batch = queue.turns.slice();
			try {
				await deliveryLedgerFile.update(
					path,
					(current) => {
						let recallUse = current.recallUse;
						for (const turn of batch) recallUse = foldRecallUseRecords(recallUse, turn);
						return { ...current, recallUse };
					},
					{ timeoutMs: RECALL_USE_LOCK_TIMEOUT_MS, note: "memory recall-use" },
				);
				queue.turns.splice(0, batch.length);
				queue.generation += 1;
			} catch {
				// Counts are advisory: drop the failed batch so contention or a removed dir never leaks or stalls.
				queue.turns.splice(0, batch.length);
				queue.generation += 1;
				return;
			}
		}
	} finally {
		queue.flushing = false;
		if (queue.turns.length === 0) pendingRecallUse.delete(path);
	}
}

/**
 * Enqueue a turn's recall-use update off the turn-end critical path. In-process readers immediately
 * see the folded counts; the locked async write runs on the next microtask and is drained at shutdown.
 */
export function enqueueRecallUse(stateDir: string, turn: RecallUseTurn): void {
	if (turn.recalled.length === 0) return;
	const path = resolve(memoryDeliveryLedgerPath(stateDir));
	let queue = pendingRecallUse.get(path);
	if (queue === undefined) {
		queue = { turns: [], anchorDir: existingAncestor(stateDir), generation: 0, flushing: false };
		pendingRecallUse.set(path, queue);
	} else {
		queue.anchorDir = existingAncestor(stateDir);
	}
	if (queue.turns.length >= PENDING_RECALL_USE_TURNS_MAX) queue.turns.shift();
	queue.turns.push(turn);
	queue.generation += 1;
	if (!queue.flushing) {
		queue.flushing = true;
		const scheduled = Promise.resolve().then(() => flushPendingRecallUse(path, queue));
		void trackWrite(scheduled);
	}
}

/** Wait for all detached recall-use and delivery-ledger writes started so far to settle. */
export async function whenMemoryDeliveryLedgerSettled(): Promise<void> {
	while (inFlightWrites.size > 0) await Promise.allSettled([...inFlightWrites]);
}

/**
 * The unified ledger on disk, stat-cached so recall-use and delivery-gate reads share one read
 * per turn. Unflushed in-process recall-use turns are folded on top for read-your-own-writes.
 */
export function readMemoryDeliveryLedger(stateDir: string): StampedStateRead<MemoryDeliveryLedgerFile> {
	const path = resolve(memoryDeliveryLedgerPath(stateDir));
	const base = deliveryLedgerFile.readStamped(path);
	const queue = pendingRecallUse.get(path);
	if (queue === undefined || queue.turns.length === 0) return base;
	if (queue.cachedOverlay?.baseStamp === base.stamp && queue.cachedOverlay.generation === queue.generation) {
		return queue.cachedOverlay.read;
	}
	let recallUse = base.value.recallUse;
	for (const turn of queue.turns) recallUse = foldRecallUseRecords(recallUse, turn);
	const overlaid: StampedStateRead<MemoryDeliveryLedgerFile> = {
		stamp: `${base.stamp}:pending:${queue.generation}`,
		value: { version: 1, recallUse, unsettled: base.value.unsettled },
	};
	queue.cachedOverlay = { baseStamp: base.stamp, generation: queue.generation, read: overlaid };
	return overlaid;
}

/** The unsettled-session view of the unified ledger; missing or unreadable files read as empty. */
export function readUnsettledLedger(stateDir: string): UnsettledLedger {
	return { version: 1, records: readMemoryDeliveryLedger(stateDir).value.unsettled };
}

/** Sessions that were delivered this revision of the record since its last verdict. */
export function unsettledSessions(ledger: UnsettledLedger, id: string, revision: string): readonly string[] {
	const entry = ledger.records[id];
	return entry?.revision === revision ? entry.sessions : [];
}

/** Fold recorded observations into the unsettled map; returns null when nothing changed. */
function foldUnsettledRecords(
	priorRecords: Readonly<Record<string, UnsettledEntry>>,
	observed: MemoryGateOutcome["observed"],
): Record<string, UnsettledEntry> | null {
	const records: Record<string, UnsettledEntry> = { ...priorRecords };
	for (const item of observed) {
		if (item.operator || item.kind !== "delivered") {
			delete records[item.memoryId];
			continue;
		}
		const prior = records[item.memoryId];
		const sessions = (prior?.revision === item.revision ? prior.sessions : []).filter((id) => id !== item.sessionId);
		delete records[item.memoryId];
		records[item.memoryId] = {
			revision: item.revision,
			sessions: [...sessions, item.sessionId].slice(-(MEMORY_UNSETTLED_SESSIONS_MAX + 1)),
		};
	}
	const ids = Object.keys(records);
	for (const id of ids.slice(0, Math.max(0, ids.length - LEDGER_MAX_RECORDS))) delete records[id];
	return JSON.stringify(records) === JSON.stringify(priorRecords) ? null : records;
}

/** Record observations under the unified ledger's lock; nothing is written when none of them changes it. */
export async function recordUnsettled(stateDir: string, observed: MemoryGateOutcome["observed"]): Promise<void> {
	if (observed.length === 0) return;
	const path = memoryDeliveryLedgerPath(stateDir);
	await trackWrite(
		deliveryLedgerFile.update(
			path,
			(current) => {
				const unsettled = foldUnsettledRecords(current.unsettled, observed);
				return unsettled === null ? null : { ...current, unsettled };
			},
			{ timeoutMs: UNSETTLED_LEDGER_LOCK_TIMEOUT_MS, note: "memory delivery ledger" },
		),
	);
}
