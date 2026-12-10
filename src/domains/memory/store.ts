// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type BigIntStats, closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { sha256Hex } from "../../core/hash.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { withStateFileLock, withStateFileLockSync } from "../../core/state-file-lock.js";
import { pancodeDataDir } from "../../core/xdg.js";
import {
	appendMemoryDecisionUnlocked,
	decisionItemForRecord,
	decisionsStatStamp,
	findBlockingTombstone,
	forgetMemory,
	isMemoryRecordExpired,
	isRecordForgottenInJournal,
	type MemoryJournalFold,
	readJournalFold,
	tombstoneRefusalMessage,
} from "./forget.js";
import {
	AGENT_NOTE_EVIDENCE_PREFIX,
	MEMORY_VERSION,
	type MemoryRecord,
	type MemoryStatus,
	type MemoryStoreFile,
} from "./types.js";
import { validateMemoryRecord } from "./validate.js";

const MEMORY_STORE_MAX_RECORDS = 500;
/** Prompt compilation fails closed above this read ceiling; store writers are unchanged. */
export const MEMORY_PROMPT_STORE_MAX_BYTES = 16 * 1024 * 1024;

interface InvalidMemoryRecord {
	record: unknown;
	issues: string[];
}

interface ParsedMemoryStore {
	records: MemoryRecord[];
	invalid: InvalidMemoryRecord[];
}

/** Stores this process already told the operator about, so each gets one notice. */
const noticedInvalidStores = new Set<string>();
const pendingStoreNotices: string[] = [];

/** Operator notices the store raised since the last call: invalid records it set aside. */
export function takeMemoryStoreNotices(): string[] {
	return pendingStoreNotices.splice(0);
}

interface MemoryStoreSnapshot {
	readonly revision: string;
	readonly records: readonly MemoryRecord[];
}

interface CachedMemoryStoreSnapshot {
	readonly stamp: string;
	readonly snapshot: MemoryStoreSnapshot;
}

const SNAPSHOT_CACHE_MAX = 16;
const snapshotCache = new Map<string, CachedMemoryStoreSnapshot>();
const EMPTY_MEMORY_SNAPSHOT: MemoryStoreSnapshot = Object.freeze({
	revision: "missing",
	records: Object.freeze([]),
});

function statStamp(info: BigIntStats): string {
	return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

function memoryStoreStatStamp(path: string): string | null {
	try {
		return statStamp(statSync(path, { bigint: true }));
	} catch (error) {
		if (isErrorWithCode(error) && error.code === "ENOENT") return "missing";
		return null;
	}
}

function cacheMemoryStoreSnapshot(path: string, stamp: string, snapshot: MemoryStoreSnapshot): void {
	snapshotCache.delete(path);
	if (snapshotCache.size >= SNAPSHOT_CACHE_MAX) {
		const oldest = snapshotCache.keys().next().value;
		if (oldest !== undefined) snapshotCache.delete(oldest);
	}
	snapshotCache.set(path, { stamp, snapshot });
}

/** Background writes share their caller's deadline and recheck authority after acquiring the lock. */
export interface MemoryMutationOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
	isCurrent?: () => boolean;
}

/**
 * Bounded, stat-stamped snapshot of `records.json`, shared across in-process
 * readers (prompt cache, kept-lesson projection, fix-note candidates, status
 * checks). Re-reads and hashes the exact bounded bytes only when the file's
 * `(dev, ino, size, mtimeNs, ctimeNs)` changes.
 */
export function readMemoryStoreSnapshot(dataDir: string): MemoryStoreSnapshot {
	const path = resolve(memoryStorePath(dataDir));
	const storeStamp = memoryStoreStatStamp(path);
	const decStamp = decisionsStatStamp(dataDir);
	const stamp = storeStamp === null ? null : `${storeStamp}|${decStamp}`;
	if (stamp !== null) {
		const cached = snapshotCache.get(path);
		if (cached?.stamp === stamp) return cached.snapshot;
	}
	let fd: number;
	try {
		fd = openSync(path, "r");
	} catch (error) {
		if (isErrorWithCode(error) && error.code === "ENOENT") {
			cacheMemoryStoreSnapshot(path, `missing|${decStamp}`, EMPTY_MEMORY_SNAPSHOT);
			return EMPTY_MEMORY_SNAPSHOT;
		}
		snapshotCache.delete(path);
		throw error;
	}
	const chunks: Buffer[] = [];
	let total = 0;
	let beforeStamp: string;
	let afterStamp: string;
	try {
		beforeStamp = statStamp(fstatSync(fd, { bigint: true }));
		while (true) {
			const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, MEMORY_PROMPT_STORE_MAX_BYTES + 1 - total));
			const count = readSync(fd, chunk);
			if (count === 0) break;
			total += count;
			if (total > MEMORY_PROMPT_STORE_MAX_BYTES) throw new Error("memory prompt store exceeds read ceiling");
			chunks.push(chunk.subarray(0, count));
		}
		afterStamp = statStamp(fstatSync(fd, { bigint: true }));
	} catch (error) {
		snapshotCache.delete(path);
		throw error;
	} finally {
		closeSync(fd);
	}
	try {
		const raw = Buffer.concat(chunks);
		const fold = readJournalFold(dataDir);
		const parsed = parseAndValidate(raw.toString("utf8"), path);
		const records = parsed.records.filter((record) => !isRecordForgottenInJournal(fold, record));
		if (records.length > MEMORY_STORE_MAX_RECORDS) throw new Error("memory prompt store exceeds record limit");
		const rawHash = sha256Hex(raw);
		const revision = fold.stamp === "missing" ? rawHash : sha256Hex(`${rawHash}|${fold.stamp}`);
		const snapshot: MemoryStoreSnapshot = Object.freeze({
			revision,
			records: Object.freeze(records),
		});
		if (beforeStamp === afterStamp && decStamp === fold.stamp) {
			cacheMemoryStoreSnapshot(path, `${afterStamp}|${fold.stamp}`, snapshot);
		} else {
			snapshotCache.delete(path);
		}
		return snapshot;
	} catch (error) {
		snapshotCache.delete(path);
		throw error;
	}
}

export function memoryRoot(dataDir: string): string {
	return join(dataDir, "memory");
}

export function memoryStorePath(dataDir: string): string {
	return join(memoryRoot(dataDir), "records.json");
}

export async function loadMemoryRecords(dataDir: string): Promise<MemoryRecord[]> {
	return (await loadMemoryStore(dataDir)).records;
}

/** The valid records and the ones set aside as invalid; a read never writes, so those stay put until a store write. */
export async function loadMemoryStore(dataDir: string): Promise<ParsedMemoryStore> {
	let raw: string;
	try {
		raw = await readFile(memoryStorePath(dataDir), "utf8");
	} catch (error) {
		if (isErrorWithCode(error) && error.code === "ENOENT") return { records: [], invalid: [] };
		throw error;
	}
	const parsed = parseAndValidate(raw, memoryStorePath(dataDir));
	const fold = readJournalFold(dataDir);
	return {
		records: parsed.records.filter((record) => !isRecordForgottenInJournal(fold, record)),
		invalid: parsed.invalid,
	};
}

/**
 * Synchronous variant for hot prompt-build paths. Reads the local memory
 * store file each call. The store is bounded at MEMORY_STORE_MAX_RECORDS and
 * lives on local disk, so the sync read is cheap and avoids forcing every
 * prompt compile site to thread an async boundary through the chat loop.
 */
export function loadMemoryRecordsSync(dataDir: string): MemoryRecord[] {
	const parsed = readParsedStoreRawSync(dataDir);
	const fold = readJournalFold(dataDir);
	return parsed.records.filter((record) => !isRecordForgottenInJournal(fold, record));
}

/** How many records the operator's store holds, as context reports it. */
export function memoryRecordCount(): number {
	return loadMemoryRecordsSync(pancodeDataDir()).length;
}

function readParsedStoreRawSync(dataDir: string): ParsedMemoryStore {
	let raw: string;
	try {
		raw = readFileSync(memoryStorePath(dataDir), "utf8");
	} catch (error) {
		if (isErrorWithCode(error) && error.code === "ENOENT") return { records: [], invalid: [] };
		throw error;
	}
	return parseAndValidate(raw, memoryStorePath(dataDir));
}

/**
 * The envelope must be valid; a record that is not is set aside rather than
 * failing every read, and is dropped by the next write.
 * A store of any other version is never touched; it reads as an error.
 */
function parseAndValidate(raw: string, source: string): ParsedMemoryStore {
	const parsed = parseJson(raw, source);
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("memory store invalid: $: expected object");
	}
	const envelope = parsed as Record<string, unknown>;
	const extra = Object.keys(envelope).filter((key) => key !== "version" && key !== "records");
	if (typeof envelope.version === "number" && envelope.version > MEMORY_VERSION) {
		throw new Error(`memory store version ${envelope.version} is newer than this build supports (${MEMORY_VERSION})`);
	}
	if (envelope.version !== MEMORY_VERSION)
		throw new Error(`memory store invalid: $.version: expected ${MEMORY_VERSION}`);
	if (extra.length > 0) throw new Error(`memory store invalid: $.${extra[0]}: unexpected field`);
	if (!Array.isArray(envelope.records)) throw new Error("memory store invalid: $.records: expected array");
	const records: MemoryRecord[] = [];
	const invalid: InvalidMemoryRecord[] = [];
	envelope.records.forEach((value: unknown, index) => {
		const result = validateMemoryRecord(value, `$.records[${index}]`);
		if (result.valid) records.push(result.record);
		else invalid.push({ record: value, issues: result.issues.map((issue) => `${issue.path}: ${issue.message}`) });
	});
	if (invalid.length > 0 && !noticedInvalidStores.has(source)) {
		noticedInvalidStores.add(source);
		pendingStoreNotices.push(
			`memory store: ${invalid.length} invalid record${invalid.length === 1 ? "" : "s"} skipped; dropped by the next store write`,
		);
	}
	return { records: sortMemoryRecords(records), invalid };
}

export interface MemoryStoreRepair {
	path: string;
	kept: number;
	dropped: number;
}

/**
 * What `pancode doctor --fix` would change in the memory store, read-only: records this build does not read and
 * fields the envelope does not have. Null when there is nothing to repair; a store of another version or an
 * unparseable one is never touched.
 */
export function inspectMemoryStoreRepair(dataDir: string): MemoryStoreRepair | null {
	return planMemoryStoreRepair(dataDir)?.repair ?? null;
}

function planMemoryStoreRepair(dataDir: string): { repair: MemoryStoreRepair; records: MemoryRecord[] } | null {
	const path = memoryStorePath(dataDir);
	let records: MemoryRecord[] | null = null;
	let dropped = 0;
	let raw: string | null = null;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		if (!isErrorWithCode(error) || error.code !== "ENOENT") throw error;
	}
	if (raw !== null) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			parsed = null;
		}
		const envelope =
			typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
		if (envelope !== null && envelope.version === MEMORY_VERSION && Array.isArray(envelope.records)) {
			const kept: MemoryRecord[] = [];
			for (const value of envelope.records) {
				const result = validateMemoryRecord(value);
				if (result.valid) kept.push(result.record);
				else dropped += 1;
			}
			const extra = Object.keys(envelope).some((key) => key !== "version" && key !== "records");
			if (dropped > 0 || extra) records = kept;
		}
	}
	if (records === null) return null;
	return { repair: { path, kept: records.length, dropped }, records };
}

/** Rewrite a partly unreadable store with only the records this build reads. Records are kept as written. */
export function repairMemoryStore(dataDir: string): MemoryStoreRepair | null {
	return withStateFileLockSync(memoryStorePath(dataDir), () => {
		const plan = planMemoryStoreRepair(dataDir);
		if (plan === null) return null;
		const { kept, evicted } = evictForRoom(plan.records, new Set(plan.records.map((record) => record.id)));
		journalEvictionsUnlocked(dataDir, evicted, new Date().toISOString());
		writeMemoryFileUnlocked(dataDir, kept);
		return plan.repair;
	});
}

function journalEvictionsUnlocked(dataDir: string, evicted: ReadonlyArray<MemoryRecord>, at: string): void {
	if (evicted.length === 0) return;
	appendMemoryDecisionUnlocked(dataDir, {
		at,
		by: { actor: "policy", sessionId: null, surface: "store" },
		op: "evict",
		items: evicted.map((record) => decisionItemForRecord(record, false)),
		reason: `memory store cap (${MEMORY_STORE_MAX_RECORDS}) reached`,
	});
}

function writeMemoryFileUnlocked(dataDir: string, records: ReadonlyArray<MemoryRecord>): string {
	const store: MemoryStoreFile = { version: MEMORY_VERSION, records: sortMemoryRecords(records) };
	const path = memoryStorePath(dataDir);
	safeResourceWrite(path, `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
	snapshotCache.delete(resolve(path));
	return path;
}

/**
 * At the cap, make room from notes nobody decided on: first those with no
 * command or source evidence ref that no agent wrote through `memory_note`,
 * then the other unpromoted notes, the one observed longest
 * ago first. A lesson, an operator decision, and a record this
 * write adds are never evicted, so a write never reports a record it already
 * dropped.
 */
function evictForRoom(
	records: ReadonlyArray<MemoryRecord>,
	storedIds: ReadonlySet<string>,
): { kept: ReadonlyArray<MemoryRecord>; evicted: MemoryRecord[] } {
	const excess = records.length - MEMORY_STORE_MAX_RECORDS;
	if (excess <= 0) return { kept: records, evicted: [] };
	const evictable = records
		.filter((record) => storedIds.has(record.id) && !record.approved && record.approval?.by !== "operator")
		.sort(
			(left, right) =>
				Number(hasEvidenceRef(left)) - Number(hasEvidenceRef(right)) ||
				lastObservedAt(left).localeCompare(lastObservedAt(right)) ||
				left.id.localeCompare(right.id),
		);
	if (evictable.length < excess) {
		throw new Error(`memory store limit reached (${MEMORY_STORE_MAX_RECORDS}); run pancode memory consolidate`);
	}
	const evicted = evictable.slice(0, excess);
	const evictedSet = new Set(evicted);
	return { kept: records.filter((record) => !evictedSet.has(record)), evicted };
}

/** The newest thing the store saw of a record: a verdict, a delivery, or its creation. */
export function lastObservedAt(record: MemoryRecord): string {
	let latest = record.lastDeliveredAt ?? record.createdAt;
	for (const item of record.observations ?? []) if (item.at > latest) latest = item.at;
	return latest;
}

function hasEvidenceRef(record: MemoryRecord): boolean {
	return (
		record.evidenceRefs.some((ref) => /^(?:command|source):/u.test(ref)) ||
		record.provenance?.evidenceId?.startsWith(AGENT_NOTE_EVIDENCE_PREFIX) === true
	);
}

export interface MemoryMutationContext {
	readonly fold: MemoryJournalFold;
}

export type MemoryMutationResult<T> =
	| { records: ReadonlyArray<MemoryRecord>; beforeWrite?: () => void; result: T }
	| { result: T };

/**
 * The one way to change the store. Several sessions and `pancode memory`
 * share `records.json`, so the read, the edit and the write happen under one
 * cross-process lock: a whole-file write from a stale copy would lose
 * concurrent observations or replace an operator's decision.
 * Callers never nest it: a mutation that needs to look before it writes does
 * both inside `mutate`.
 */
export async function mutateMemoryRecords<T>(
	dataDir: string,
	mutate: (records: MemoryRecord[], context: MemoryMutationContext) => MemoryMutationResult<T>,
	options: MemoryMutationOptions = {},
): Promise<T> {
	return withStateFileLock(
		memoryStorePath(dataDir),
		() => {
			options.signal?.throwIfAborted();
			if (options.isCurrent?.() === false) throw new Error("memory write lost content authority");
			const parsed = readParsedStoreRawSync(dataDir);
			const fold = readJournalFold(dataDir, true);
			const live = parsed.records.filter((record) => !isRecordForgottenInJournal(fold, record));
			const outcome = mutate(live, { fold });
			options.signal?.throwIfAborted();
			if (options.isCurrent?.() === false) throw new Error("memory write lost content authority");
			if ("records" in outcome) {
				// Plan eviction before appending any decision line so a cap refusal never writes a phantom journal entry.
				const { kept, evicted } = evictForRoom(outcome.records, new Set(live.map((record) => record.id)));
				outcome.beforeWrite?.();
				const now = new Date().toISOString();
				if (parsed.invalid.length > 0) {
					appendMemoryDecisionUnlocked(dataDir, {
						at: now,
						by: { actor: "policy", sessionId: null, surface: "store" },
						op: "invalid",
						items: parsed.invalid.map((item, index) => ({
							id:
								typeof item.record === "object" &&
								item.record !== null &&
								"id" in item.record &&
								typeof (item.record as { id?: unknown }).id === "string"
									? (item.record as { id: string }).id
									: `invalid-${index}`,
							key: `invalid:${index}`,
						})),
						reason: `dropped ${parsed.invalid.length} invalid record(s) during store write`,
					});
				}
				journalEvictionsUnlocked(dataDir, evicted, now);
				writeMemoryFileUnlocked(dataDir, kept);
			}
			return outcome.result;
		},
		options,
	);
}

/** Insert `record` unless tombstoned or the store already holds it or `findExisting` names an equivalent. */
export async function insertMemoryRecordIfAbsent(
	dataDir: string,
	record: MemoryRecord,
	findExisting?: (records: ReadonlyArray<MemoryRecord>) => MemoryRecord | null,
	options: MemoryMutationOptions = {},
): Promise<{ record: MemoryRecord; created: boolean; refused?: string }> {
	return mutateMemoryRecords<{ record: MemoryRecord; created: boolean; refused?: string }>(
		dataDir,
		(records, { fold }) => {
			const blocked = findBlockingTombstone(fold.tombstones, record);
			if (blocked !== null) {
				return { result: { record, created: false, refused: tombstoneRefusalMessage(blocked) } };
			}
			const existing = records.find((item) => item.id === record.id) ?? findExisting?.(records) ?? null;
			if (existing !== null) return { result: { record: existing, created: false } };
			return { records: [...records, record], result: { record, created: true } };
		},
		options,
	);
}

/** Bridge until mem-surf removes `pancode memory prune --stale`: drops expired records via `forgetMemory`, exempting operator decisions. */
export async function pruneStaleMemoryRecords(dataDir: string, now: Date = new Date()): Promise<MemoryRecord[]> {
	const expired = (await loadMemoryRecords(dataDir)).filter((record) => isMemoryRecordExpired(record, now));
	if (expired.length === 0) return [];
	const outcome = await forgetMemory(dataDir, {
		ids: expired.map((record) => record.id),
		mode: "expire",
		by: { actor: "policy", sessionId: null, surface: "cli" },
		reason: "expired",
		now,
	});
	const droppedSet = new Set(outcome.dropped);
	return expired.filter((record) => droppedSet.has(record.id));
}

export function memoryStatus(record: MemoryRecord): MemoryStatus {
	return record.approved ? "approved" : "proposed";
}

export function sortMemoryRecords(records: ReadonlyArray<MemoryRecord>): MemoryRecord[] {
	return [...records].sort(compareMemoryRecords);
}

function compareMemoryRecords(left: MemoryRecord, right: MemoryRecord): number {
	const byScope = scopeRank(left.scope) - scopeRank(right.scope);
	if (byScope !== 0) return byScope;
	const byKey = left.key.localeCompare(right.key);
	if (byKey !== 0) return byKey;
	const byCreated = left.createdAt.localeCompare(right.createdAt);
	if (byCreated !== 0) return byCreated;
	return left.id.localeCompare(right.id);
}

function scopeRank(scope: MemoryRecord["scope"]): number {
	switch (scope) {
		case "global":
			return 0;
		case "repo":
			return 1;
		case "language":
			return 2;
		case "runtime":
			return 3;
		case "agent":
			return 4;
		case "task-family":
			return 5;
		case "hpc-domain":
			return 6;
	}
}

function parseJson(raw: string, source: string): unknown {
	try {
		return JSON.parse(raw) as unknown;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`${source}: invalid JSON: ${message}`);
	}
}

function isErrorWithCode(error: unknown): error is NodeJS.ErrnoException {
	return typeof error === "object" && error !== null && "code" in error;
}
