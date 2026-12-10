// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Unified delivery and recall-use ledger in the state root (`delivery-ledger-v1.json`).
 *
 * Holds both `recallUse` (counts that demote memory carried unused) and `unsettled` (sessions
 * reminded of a lesson since its last verdict, DESIGN 4.4) behind one stat-cached file and lock.
 * Recall-use writes from `turn_end` are detached off the critical path, overlaid in memory until
 * committed, and drained at shutdown via `whenMemoryDeliveryLedgerSettled`.
 */

import { type BigIntStats, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { withStateFileLock } from "../../core/state-file-lock.js";
import { isRecord } from "../../core/type-guards.js";
import type { MemoryGateOutcome } from "./guardian-gate.js";

/** Delivering sessions in a row with no verdict that return a lesson to the note layer. */
export const MEMORY_UNSETTLED_SESSIONS_MAX = 3;
const LEDGER_MAX_RECORDS = 1_000;
const LEDGER_MAX_BYTES = 4n * 1024n * 1024n;
const RECALL_USE_LOCK_TIMEOUT_MS = 500;
const UNSETTLED_LEDGER_LOCK_TIMEOUT_MS = 2_000;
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

/** One turn: every recalled id, those used, those exposed, and those the turn could not score. */
export interface RecallUseTurn {
	recalled: ReadonlyArray<string>;
	used: ReadonlyArray<string>;
	exposed?: ReadonlyArray<string>;
	unscored?: ReadonlyArray<string>;
	at: string;
}

interface UnsettledEntry {
	revision: string;
	sessions: string[];
}

export interface UnsettledLedger {
	version: 1;
	records: Record<string, UnsettledEntry>;
}

interface MemoryDeliveryLedgerFile {
	version: 1;
	recallUse: Record<string, RecallUseEntry>;
	unsettled: Record<string, UnsettledEntry>;
}

const emptyLedger = (): MemoryDeliveryLedgerFile => ({ version: 1, recallUse: {}, unsettled: {} });
const ledgerPath = (stateDir: string): string => resolve(join(stateDir, "memory", "delivery-ledger-v1.json"));

function isRecallUseEntry(v: unknown): v is RecallUseEntry {
	return (
		isRecord(v) &&
		Number.isInteger(v.recalled) &&
		Number.isInteger(v.used) &&
		Number.isInteger(v.consecutiveUnused) &&
		typeof v.lastRecalledAt === "string" &&
		(v.lastUsedAt === undefined || typeof v.lastUsedAt === "string") &&
		(v.exposed === undefined || Number.isInteger(v.exposed))
	);
}

function parseUnsettled(raw: unknown): Record<string, UnsettledEntry> {
	if (!isRecord(raw)) return {};
	const records: Record<string, UnsettledEntry> = {};
	for (const [id, v] of Object.entries(raw)) {
		if (
			isRecord(v) &&
			typeof v.revision === "string" &&
			Array.isArray(v.sessions) &&
			v.sessions.every((session) => typeof session === "string")
		) {
			records[id] = { revision: v.revision, sessions: [...v.sessions] };
		}
	}
	return records;
}

function parseLedger(path: string, knownSize?: bigint): MemoryDeliveryLedgerFile {
	try {
		if ((knownSize ?? statSync(path, { bigint: true }).size) > LEDGER_MAX_BYTES) return emptyLedger();
		const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!isRecord(raw) || raw.version !== 1) return emptyLedger();
		const recallUse: Record<string, RecallUseEntry> = isRecord(raw.recallUse)
			? Object.fromEntries(
					Object.entries(raw.recallUse).filter((entry): entry is [string, RecallUseEntry] => isRecallUseEntry(entry[1])),
				)
			: {};
		return { version: 1, recallUse, unsettled: parseUnsettled(raw.unsettled) };
	} catch {
		// Missing, truncated or unreadable advisory ledger falls back to empty.
		return emptyLedger();
	}
}

function fileStat(path: string): BigIntStats | null {
	try {
		return statSync(path, { bigint: true });
	} catch {
		return null;
	}
}

const statStamp = (info: BigIntStats | null): string =>
	info === null ? "missing" : `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;

let cachedLedger: { path: string; stamp: string; value: MemoryDeliveryLedgerFile } | null = null;

function readDiskLedger(path: string): { path: string; stamp: string; value: MemoryDeliveryLedgerFile } {
	const info = fileStat(path);
	const stamp = statStamp(info);
	if (cachedLedger?.path === path && cachedLedger.stamp === stamp) return cachedLedger;
	const value = info === null ? emptyLedger() : parseLedger(path, info.size);
	cachedLedger = { path, stamp, value };
	return cachedLedger;
}

async function updateLedger(
	path: string,
	fold: (current: MemoryDeliveryLedgerFile) => MemoryDeliveryLedgerFile | null,
	timeoutMs: number,
	note: string,
	onCommitted?: () => void,
): Promise<void> {
	await withStateFileLock(
		path,
		() => {
			const next = fold(parseLedger(path));
			if (next !== null) {
				safeResourceWrite(path, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
				cachedLedger = { path, stamp: statStamp(fileStat(path)), value: next };
			}
			onCommitted?.();
		},
		{ timeoutMs, note },
	);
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

const pendingRecallUse = new Map<string, { turns: RecallUseTurn[]; anchorDir: string }>();
const inFlightWrites = new Set<Promise<unknown>>();
let pendingSeq = 0;

function trackWrite<T>(write: Promise<T>): Promise<T> {
	const settled = write.finally(() => {
		inFlightWrites.delete(settled);
	});
	inFlightWrites.add(settled);
	return settled;
}

function existingAncestor(dir: string): string {
	let current = resolve(dir);
	while (!existsSync(current) && dirname(current) !== current) current = dirname(current);
	return current;
}

async function flushRecallUse(path: string, queue: { turns: RecallUseTurn[]; anchorDir: string }): Promise<void> {
	try {
		while (queue.turns.length > 0 && existsSync(queue.anchorDir)) {
			const batch = queue.turns.slice();
			await updateLedger(
				path,
				(current) => ({ ...current, recallUse: batch.reduce(foldRecallUseRecords, current.recallUse) }),
				RECALL_USE_LOCK_TIMEOUT_MS,
				"memory recall-use",
				() => {
					// Splice inside the lock right after the write so readers never double-count the batch.
					queue.turns.splice(0, batch.length);
					pendingSeq += 1;
				},
			);
		}
	} catch {
		// Counts are advisory: drop pending turns so contention or a removed dir never leaks or stalls.
	} finally {
		if (queue.turns.length > 0) pendingSeq += 1;
		queue.turns.length = 0;
		pendingRecallUse.delete(path);
	}
}

/** Enqueue a recall-use turn off `turn_end`; overlaid immediately for in-process reads and drained at shutdown. */
export function enqueueRecallUse(stateDir: string, turn: RecallUseTurn): void {
	if (turn.recalled.length === 0) return;
	const path = ledgerPath(stateDir);
	let queue = pendingRecallUse.get(path);
	const start = queue === undefined;
	if (queue === undefined) {
		queue = { turns: [], anchorDir: existingAncestor(stateDir) };
		pendingRecallUse.set(path, queue);
	} else {
		queue.anchorDir = existingAncestor(stateDir);
	}
	if (queue.turns.length < PENDING_RECALL_USE_TURNS_MAX) {
		queue.turns.push(turn);
		pendingSeq += 1;
	}
	if (start) void trackWrite(Promise.resolve().then(() => flushRecallUse(path, queue)));
}

/** Wait for all detached recall-use and delivery-ledger writes started so far to settle. */
export async function whenMemoryDeliveryLedgerSettled(): Promise<void> {
	while (inFlightWrites.size > 0) await Promise.allSettled([...inFlightWrites]);
}

/** Stat-cached unified ledger, with any unflushed in-process recall-use turns folded on top. */
export function readMemoryDeliveryLedger(stateDir: string): {
	path: string;
	stamp: string;
	value: MemoryDeliveryLedgerFile;
} {
	const path = ledgerPath(stateDir);
	const base = readDiskLedger(path);
	const queue = pendingRecallUse.get(path);
	if (queue === undefined || queue.turns.length === 0) return base;
	return {
		path,
		stamp: `${base.stamp}:p${pendingSeq}`,
		value: {
			version: 1,
			recallUse: queue.turns.reduce(foldRecallUseRecords, base.value.recallUse),
			unsettled: base.value.unsettled,
		},
	};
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

/** Record observations under the unified ledger's lock; nothing is written when none of them changes it. */
export async function recordUnsettled(stateDir: string, observed: MemoryGateOutcome["observed"]): Promise<void> {
	if (observed.length === 0) return;
	await trackWrite(
		updateLedger(
			ledgerPath(stateDir),
			(current) => {
				const records: Record<string, UnsettledEntry> = { ...current.unsettled };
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
				return JSON.stringify(records) === JSON.stringify(current.unsettled) ? null : { ...current, unsettled: records };
			},
			UNSETTLED_LEDGER_LOCK_TIMEOUT_MS,
			"memory delivery ledger",
		),
	);
}
