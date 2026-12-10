// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The forget primitive, decisions journal, tombstones, expiry, hygiene, and
 * cross-process undo for durable memory records (design sections 4 and 6.1).
 */
import { randomBytes } from "node:crypto";
import { type BigIntStats, closeSync, fsyncSync, openSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { sha256Hex } from "../../core/hash.js";
import { makeDirectorySync } from "../../core/make-directory.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { withStateFileLock } from "../../core/state-file-lock.js";
import { isRecord } from "../../core/type-guards.js";
import { commandRefKeys } from "./lesson-evidence.js";
import { cloneMemoryRecord } from "./operations.js";
import {
	normalizeOperatorStatement,
	OPERATOR_SECRET_REFUSAL,
	OPERATOR_STATEMENT_MAX_CHARS,
	operatorStatementHoldsSecret,
} from "./operator-statement.js";
import { memoryClaimKey, memoryRevision } from "./promotion.js";
import { type MemoryMutationOptions, memoryRoot, memoryStorePath, mutateMemoryRecords } from "./store.js";
import {
	MEMORY_DISTILLED_FROM_MAX,
	type MemoryDistilledSource,
	type MemoryRecord,
	type MemorySupersedesRef,
	type OperatorStatedKind,
} from "./types.js";
import { assertValidMemoryRecord } from "./validate.js";

export const MEMORY_DECISIONS_VERSION = 1;
export const MEMORY_NOTE_EXPIRE_DAYS = 30;
export const MEMORY_GUARDIAN_LESSON_EXPIRE_DAYS = 180;
export const MEMORY_BEFORE_RETENTION_DAYS = 30;
const MEMORY_TOMBSTONES_MAX = 2_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DISTILLED_EVIDENCE_REF_CAP = 16;

export const MEMORY_DECISION_OPS = [
	"drop",
	"expire",
	"merge",
	"distill",
	"undo",
	"lift",
	"approve",
	"reject",
	"demote",
	"evict",
	"invalid",
] as const;

export type MemoryDecisionOp = (typeof MEMORY_DECISION_OPS)[number];

export type ForgetActor = "operator" | "agent" | "policy";

export type ForgetMode = "drop" | "expire" | "consolidate";

export interface MemoryDecisionBy {
	actor: ForgetActor;
	sessionId: string | null;
	surface: string;
}

export type ForgetConsolidateTarget =
	| {
			/** Distill sources into one record carrying this text. */
			lesson: string;
			key?: string;
			statedKind?: OperatorStatedKind;
			distilledBy?: string;
			expiresAt?: string;
			/** Proposal record id being approved and applied in place. */
			proposalId?: string;
	  }
	| {
			/** Model-free merge of equal-claim records into an existing survivor record. */
			survivorId: string;
			survivor?: MemoryRecord;
	  };

export interface ForgetRequest {
	ids: ReadonlyArray<string>;
	mode: ForgetMode;
	by: MemoryDecisionBy;
	reason: string;
	/** Erase content immediately: write no `before` image so undo is permanently refused. */
	purge?: boolean;
	/** ISO timestamp for `mode: "expire"`; omitted drops already-expired records. */
	expiresAt?: string;
	/** Target specification for `mode: "consolidate"`. */
	into?: ForgetConsolidateTarget;
	/** Expected current `memoryRevision(record)` per id; any mismatch aborts the entire write. */
	expect?: Readonly<Record<string, string>>;
	now?: Date;
	writeOptions?: MemoryMutationOptions;
}

export interface ForgetRefusal {
	id: string;
	why: string;
}

export interface ForgetOutcome {
	decisionId: string | null;
	dropped: string[];
	restored?: string[];
	updated?: string[];
	created?: MemoryRecord;
	refused: ForgetRefusal[];
}

export interface MemoryDecisionItem {
	id: string;
	key: string;
	/** Normalized text key alongside a `claim:` key so claim-less re-capture of the same words is also refused. */
	textKey?: string;
	commandKeys?: string[];
	repositoryKey?: string;
	before?: MemoryRecord;
}

export interface MemoryDecision {
	v: typeof MEMORY_DECISIONS_VERSION;
	id: string;
	at: string;
	by: MemoryDecisionBy;
	op: MemoryDecisionOp;
	items: MemoryDecisionItem[];
	into?: string;
	reason: string;
	undoes?: string;
	purged?: boolean;
	/** Set when `op === "expire"` scheduled a future expiry instead of dropping records. */
	expiresAt?: string;
	clearedRegressions?: string[];
	intoRevision?: string;
}

export interface MemoryTombstone {
	key: string;
	at: string;
	decisionId: string;
	op: MemoryDecisionOp;
	by: MemoryDecisionBy;
	into?: string;
	commandKeys?: string[];
	repositoryKey?: string;
	textKey?: string;
}

export interface MemoryDecisionFilter {
	id?: string;
	recordId?: string;
	op?: MemoryDecisionOp;
	limit?: number;
}

export interface MemoryHygieneOutcome {
	expired: string[];
	droppedNotes: string[];
	trimmedDecisions: number;
}

export interface MemoryJournalFold {
	readonly stamp: string;
	readonly tombstones: ReadonlyMap<string, MemoryTombstone>;
	readonly droppedIds: ReadonlyMap<string, string>;
}

const FOLD_CACHE_MAX = 16;
const foldCache = new Map<string, MemoryJournalFold>();
const EMPTY_FOLD: MemoryJournalFold = Object.freeze({
	stamp: "missing",
	tombstones: new Map(),
	droppedIds: new Map(),
});

export function memoryDecisionsPath(dataDir: string): string {
	return join(memoryRoot(dataDir), "decisions.jsonl");
}

export function newDecisionId(): string {
	return `dec-${randomBytes(8).toString("hex")}`;
}

/** Stable tombstone identity for a durable record: `claim:<claimKey>` when claimed, else `text:<sha256>`. */
export function forgetKey(
	record: Pick<MemoryRecord, "scope" | "repository" | "claim" | "appliesWhen" | "lesson">,
): string {
	const claimKey = memoryClaimKey(record as MemoryRecord);
	if (claimKey !== null) return `claim:${claimKey}`;
	return forgetTextKey(record.lesson);
}

/** Normalized text identity for records without a claim. */
export function forgetTextKey(lesson: string): string {
	return `text:${sha256Hex(normalizeOperatorStatement(lesson))}`;
}

/** Cluster digest over sorted source ids and revisions for distillation proposal deduplication and rejection. */
export function distillClusterKey(sources: ReadonlyArray<MemorySupersedesRef>): string {
	const sorted = [...sources]
		.map((item) => [item.id, item.revision] as const)
		.sort(([leftId, leftRev], [rightId, rightRev]) => leftId.localeCompare(rightId) || leftRev.localeCompare(rightRev));
	return `cluster:${sha256Hex(JSON.stringify(sorted))}`;
}

/** Whether the record has passed its explicit `expiresAt` instant (no store write required). */
export function isMemoryRecordExpiredByField(record: MemoryRecord, now: Date = new Date()): boolean {
	if (record.expiresAt === undefined) return false;
	const expMs = Date.parse(record.expiresAt);
	return Number.isFinite(expMs) && now.getTime() >= expMs;
}

/** Effective expiry timestamp for a record, or null for an operator-decided record without explicit `expiresAt`. */
export function memoryRecordExpiresAt(record: MemoryRecord): string | null {
	if (record.expiresAt !== undefined) return record.expiresAt;
	if (record.approval?.by === "operator") return null;
	if (record.approved) {
		const base = Date.parse(record.lastVerifiedAt ?? record.createdAt);
		return Number.isFinite(base) ? new Date(base + MEMORY_GUARDIAN_LESSON_EXPIRE_DAYS * DAY_MS).toISOString() : null;
	}
	const base = Date.parse(recordLastObservedAt(record));
	return Number.isFinite(base) ? new Date(base + MEMORY_NOTE_EXPIRE_DAYS * DAY_MS).toISOString() : null;
}

/** Whether a record is expired at `now` under explicit `expiresAt` or automatic age rules. */
export function isMemoryRecordExpired(record: MemoryRecord, now: Date = new Date()): boolean {
	const exp = memoryRecordExpiresAt(record);
	if (exp === null) return false;
	const expMs = Date.parse(exp);
	return Number.isFinite(expMs) && now.getTime() >= expMs;
}

function recordLastObservedAt(record: MemoryRecord): string {
	let latest = record.lastDeliveredAt ?? record.createdAt;
	for (const item of record.observations ?? []) if (item.at > latest) latest = item.at;
	return latest;
}

function statStamp(info: BigIntStats): string {
	return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

export function decisionsStatStamp(dataDir: string): string {
	const path = resolve(memoryDecisionsPath(dataDir));
	try {
		return statStamp(statSync(path, { bigint: true }));
	} catch (error) {
		if (isErrorWithCode(error) && error.code === "ENOENT") return "missing";
		return "error";
	}
}

function cacheFold(path: string, fold: MemoryJournalFold): void {
	foldCache.delete(path);
	if (foldCache.size >= FOLD_CACHE_MAX) {
		const oldest = foldCache.keys().next().value;
		if (oldest !== undefined) foldCache.delete(oldest);
	}
	foldCache.set(path, fold);
}

/** Append one decision line with fsync; caller MUST hold the `records.json` lock. */
export function appendMemoryDecisionUnlocked(dataDir: string, decision: MemoryDecision): void {
	const path = resolve(memoryDecisionsPath(dataDir));
	makeDirectorySync(dirname(path));
	const fd = openSync(path, "a", 0o600);
	try {
		writeFileSync(fd, `${JSON.stringify(decision)}\n`, "utf8");
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	foldCache.delete(path);
}

/** Read journaled memory decisions oldest-first; missing files yield `[]` and malformed lines are skipped. */
export function readMemoryDecisions(dataDir: string, filter?: MemoryDecisionFilter): MemoryDecision[] {
	let text: string;
	try {
		text = readFileSync(memoryDecisionsPath(dataDir), "utf8");
	} catch (error) {
		if (isErrorWithCode(error) && error.code === "ENOENT") return [];
		throw error;
	}
	const decisions: MemoryDecision[] = [];
	for (const line of text.split("\n")) {
		const parsed = parseDecisionLine(line);
		if (parsed === null) continue;
		if (filter?.id !== undefined && parsed.id !== filter.id) continue;
		if (filter?.op !== undefined && parsed.op !== filter.op) continue;
		if (
			filter?.recordId !== undefined &&
			parsed.into !== filter.recordId &&
			!parsed.items.some((item) => item.id === filter.recordId)
		) {
			continue;
		}
		decisions.push(parsed);
	}
	if (filter?.limit !== undefined && filter.limit >= 0) {
		return decisions.slice(-filter.limit);
	}
	return decisions;
}

/** Stat-stamped fold of `decisions.jsonl` (tombstones and dropped record ids). */
export function readJournalFold(dataDir: string): MemoryJournalFold {
	const path = resolve(memoryDecisionsPath(dataDir));
	const stamp = decisionsStatStamp(dataDir);
	if (stamp === "missing") {
		cacheFold(path, EMPTY_FOLD);
		return EMPTY_FOLD;
	}
	const cached = foldCache.get(path);
	if (cached !== undefined && cached.stamp === stamp) return cached;
	const fold = buildJournalFold(readMemoryDecisions(dataDir), stamp);
	if (stamp !== "error") cacheFold(path, fold);
	return fold;
}

/** Uncached fold for callers already holding the `records.json` lock. */
export function readJournalFoldUncached(dataDir: string): MemoryJournalFold {
	const stamp = decisionsStatStamp(dataDir);
	if (stamp === "missing") return EMPTY_FOLD;
	return buildJournalFold(readMemoryDecisions(dataDir), stamp);
}

/** Read the folded active tombstone table for `dataDir`. */
export function readMemoryTombstones(dataDir: string): ReadonlyMap<string, MemoryTombstone> {
	return readJournalFold(dataDir).tombstones;
}

/** Timestamp when `key` was tombstoned, or null when not tombstoned or after a lift/undo. */
export function forgottenAt(dataDir: string, key: string): string | null {
	return readMemoryTombstones(dataDir).get(key)?.at ?? null;
}

/** Whether a record still sitting in `records.json` was already forgotten in `decisions.jsonl` (crash recovery). */
export function isRecordForgottenInJournal(fold: MemoryJournalFold, record: MemoryRecord): boolean {
	const droppedAt = fold.droppedIds.get(record.id);
	if (droppedAt !== undefined && record.createdAt <= droppedAt) return true;
	const tombstone = fold.tombstones.get(forgetKey(record));
	if (tombstone !== undefined && record.createdAt <= tombstone.at) return true;
	return false;
}

/** Active tombstone blocking automatic or agent capture of `record`, or null. */
export function findBlockingTombstone(
	tombstones: ReadonlyMap<string, MemoryTombstone>,
	record: Pick<MemoryRecord, "scope" | "repository" | "claim" | "appliesWhen" | "lesson" | "supersedes">,
): MemoryTombstone | null {
	const primary = tombstones.get(forgetKey(record));
	if (primary !== undefined) return primary;
	if (record.claim !== undefined) {
		const byText = tombstones.get(forgetTextKey(record.lesson));
		if (byText !== undefined) return byText;
	}
	if (record.supersedes !== undefined && record.supersedes.length > 0) {
		const byCluster = tombstones.get(distillClusterKey(record.supersedes));
		if (byCluster !== undefined) return byCluster;
	}
	return null;
}

/** Human-readable refusal message returned to an automatic or agent capture that hit a tombstone. */
export function tombstoneRefusalMessage(tombstone: MemoryTombstone): string {
	const date = tombstone.at.slice(0, 10);
	return tombstone.by.actor === "operator"
		? `the operator asked PanCode to forget this on ${date}; not stored`
		: `PanCode forgot this on ${date}; not stored`;
}

/** Remove, expire, or consolidate durable memory records inside one store lock with journal audit. */
export async function forgetMemory(dataDir: string, request: ForgetRequest): Promise<ForgetOutcome> {
	return executeForget(dataDir, request);
}

/** Reject a durable record or distillation proposal as a drop with a tombstone (D4). */
export async function rejectMemoryWithTombstone(
	dataDir: string,
	memoryId: string,
	by: MemoryDecisionBy,
	now: Date = new Date(),
): Promise<{ outcome: ForgetOutcome; droppedRecord: MemoryRecord | null }> {
	let droppedRecord: MemoryRecord | null = null;
	const outcome = await executeForget(
		dataDir,
		{
			ids: [memoryId],
			mode: "drop",
			by,
			reason: "rejected",
			now,
		},
		"reject",
		(records) => {
			droppedRecord = records[0] ?? null;
		},
	);
	return { outcome, droppedRecord };
}

/** Reverse a journaled forget decision across processes when its `before` images are still retained. */
export async function undoForget(
	dataDir: string,
	decisionId: string,
	by: MemoryDecisionBy,
	options?: { now?: Date; writeOptions?: MemoryMutationOptions },
): Promise<ForgetOutcome> {
	const at = (options?.now ?? new Date()).toISOString();
	return mutateMemoryRecords<ForgetOutcome>(
		dataDir,
		(records) => {
			const decisions = readMemoryDecisions(dataDir);
			const target = decisions.find((item) => item.id === decisionId);
			if (target === undefined) {
				return {
					result: { decisionId: null, dropped: [], restored: [], refused: [{ id: decisionId, why: "decision not found" }] },
				};
			}
			if (decisions.some((item) => item.op === "undo" && item.undoes === decisionId)) {
				return {
					result: {
						decisionId: null,
						dropped: [],
						restored: [],
						refused: [{ id: decisionId, why: "decision was already undone" }],
					},
				};
			}
			if (
				target.op !== "drop" &&
				target.op !== "expire" &&
				target.op !== "merge" &&
				target.op !== "distill" &&
				target.op !== "reject"
			) {
				return {
					result: {
						decisionId: null,
						dropped: [],
						restored: [],
						refused: [{ id: decisionId, why: `decision op '${target.op}' cannot be undone` }],
					},
				};
			}
			if (target.purged === true) {
				return {
					result: {
						decisionId: null,
						dropped: [],
						restored: [],
						refused: [{ id: decisionId, why: "decision was purged and cannot be undone" }],
					},
				};
			}
			const hasBefore = target.items.some((item) => item.before !== undefined);
			if (!hasBefore) {
				return {
					result: {
						decisionId: null,
						dropped: [],
						restored: [],
						refused: [{ id: decisionId, why: "no before images retained; undo window expired" }],
					},
				};
			}

			let next = [...records];
			const restored: string[] = [];
			const dropped: string[] = [];
			const refused: ForgetRefusal[] = [];
			const undoItems: MemoryDecisionItem[] = [];

			if (target.op === "expire" && target.expiresAt !== undefined) {
				for (const item of target.items) {
					undoItems.push({
						id: item.id,
						key: item.key,
						...(item.textKey !== undefined ? { textKey: item.textKey } : {}),
					});
					if (item.before === undefined) continue;
					const idx = next.findIndex((record) => record.id === item.id);
					if (idx >= 0) next[idx] = cloneMemoryRecord(item.before);
					else next.push(cloneMemoryRecord(item.before));
					restored.push(item.id);
				}
			} else {
				if (target.op === "distill" && target.into !== undefined) {
					const distilled = next.find((record) => record.id === target.into);
					if (distilled !== undefined) {
						const unchanged =
							(target.intoRevision === undefined || memoryRevision(distilled) === target.intoRevision) &&
							(distilled.observations?.length ?? 0) === 0 &&
							(distilled.deliveredCount ?? 0) === 0 &&
							(distilled.regressions?.length ?? 0) === 0 &&
							distilled.lastVerifiedAt === target.at;
						if (unchanged) {
							next = next.filter((record) => record.id !== distilled.id);
							dropped.push(distilled.id);
						} else {
							refused.push({
								id: distilled.id,
								why: "distilled record changed since creation; kept while sources were restored",
							});
						}
					}
				}
				for (const item of target.items) {
					undoItems.push({
						id: item.id,
						key: item.key,
						...(item.textKey !== undefined ? { textKey: item.textKey } : {}),
					});
					if (item.before === undefined) continue;
					if (next.some((record) => record.id === item.id)) {
						refused.push({ id: item.id, why: "record already exists in store" });
						continue;
					}
					next.push(cloneMemoryRecord(item.before));
					restored.push(item.id);
				}
			}

			if (restored.length === 0 && dropped.length === 0) {
				return { result: { decisionId: null, dropped, restored, refused } };
			}
			const undoId = newDecisionId();
			const decision: MemoryDecision = {
				v: MEMORY_DECISIONS_VERSION,
				id: undoId,
				at,
				by,
				op: "undo",
				items: undoItems,
				reason: `undo ${decisionId}`,
				undoes: decisionId,
			};
			return {
				records: next,
				beforeWrite: () => appendMemoryDecisionUnlocked(dataDir, decision),
				result: { decisionId: undoId, dropped, restored, refused },
			};
		},
		options?.writeOptions,
	);
}

/**
 * Automatic model-free hygiene pass (D1, 4.3, 4.5):
 * - drops records expired by explicit `expiresAt` or age rules (never operator-decided records without `expiresAt`),
 * - drops automatic `task-bank-entry` notes with no evidence, observations, or deliveries,
 * - trims `before` images older than 30 days from `decisions.jsonl` while keeping tombstones.
 */
export async function runMemoryHygiene(
	dataDir: string,
	options?: { now?: Date; writeOptions?: MemoryMutationOptions },
): Promise<MemoryHygieneOutcome> {
	const now = options?.now ?? new Date();
	const policyBy: MemoryDecisionBy = { actor: "policy", sessionId: null, surface: "hygiene" };

	const candidates = await mutateMemoryRecords<{ expiredIds: string[]; droppableNoteIds: string[] }>(
		dataDir,
		(records) => {
			const expiredIds: string[] = [];
			const droppableNoteIds: string[] = [];
			for (const record of records) {
				if (isMemoryRecordExpired(record, now)) {
					expiredIds.push(record.id);
				} else if (isDroppableAutomaticNote(record)) {
					droppableNoteIds.push(record.id);
				}
			}
			return { result: { expiredIds, droppableNoteIds } };
		},
		options?.writeOptions,
	);

	const expiredOutcome =
		candidates.expiredIds.length > 0
			? await forgetMemory(dataDir, {
					ids: candidates.expiredIds,
					mode: "expire",
					by: policyBy,
					reason: "expired",
					now,
					...(options?.writeOptions !== undefined ? { writeOptions: options.writeOptions } : {}),
				})
			: null;

	const noteOutcome =
		candidates.droppableNoteIds.length > 0
			? await forgetMemory(dataDir, {
					ids: candidates.droppableNoteIds,
					mode: "drop",
					by: policyBy,
					reason: "no evidence, no author and no observation",
					now,
					...(options?.writeOptions !== undefined ? { writeOptions: options.writeOptions } : {}),
				})
			: null;

	const trimmedDecisions = await trimExpiredDecisionBeforeImages(dataDir, now, options?.writeOptions);

	return {
		expired: expiredOutcome?.dropped ?? [],
		droppedNotes: noteOutcome?.dropped ?? [],
		trimmedDecisions,
	};
}

function isDroppableAutomaticNote(record: MemoryRecord): boolean {
	return (
		!record.approved &&
		record.approval?.by !== "operator" &&
		record.provenance?.sourceKind === "task-bank-entry" &&
		!record.evidenceRefs.some((ref) => /^(?:command|source):/u.test(ref)) &&
		(record.observations ?? []).length === 0 &&
		(record.deliveredCount ?? 0) === 0
	);
}

async function trimExpiredDecisionBeforeImages(
	dataDir: string,
	now: Date,
	writeOptions?: MemoryMutationOptions,
): Promise<number> {
	return withStateFileLock(
		memoryStorePath(dataDir),
		() => {
			const decisions = readMemoryDecisions(dataDir);
			if (decisions.length === 0) return 0;
			const cutoffMs = now.getTime() - MEMORY_BEFORE_RETENTION_DAYS * DAY_MS;
			let trimmed = 0;
			const next = decisions.map((decision) => {
				const atMs = Date.parse(decision.at);
				if (!Number.isFinite(atMs) || atMs > cutoffMs) return decision;
				if (!decision.items.some((item) => item.before !== undefined)) return decision;
				trimmed += 1;
				return {
					...decision,
					items: decision.items.map((item) => {
						if (item.before === undefined) return item;
						const { before: _dropped, ...rest } = item;
						return rest;
					}),
				};
			});
			if (trimmed === 0) return 0;
			const path = resolve(memoryDecisionsPath(dataDir));
			const serialized = `${next.map((decision) => JSON.stringify(decision)).join("\n")}\n`;
			safeResourceWrite(path, serialized, { encoding: "utf8", mode: 0o600 });
			foldCache.delete(path);
			return trimmed;
		},
		writeOptions,
	);
}

async function executeForget(
	dataDir: string,
	request: ForgetRequest,
	opOverride?: "reject",
	onTargets?: (records: ReadonlyArray<MemoryRecord>) => void,
): Promise<ForgetOutcome> {
	const now = request.now ?? new Date();
	const at = now.toISOString();
	if (request.purge === true && request.by.actor !== "operator") {
		return {
			decisionId: null,
			dropped: [],
			refused: request.ids.map((id) => ({ id, why: "only an operator may purge memory records" })),
		};
	}
	if (request.mode === "expire" && request.expiresAt !== undefined && !isValidIsoDate(request.expiresAt)) {
		throw new Error(`invalid expiresAt timestamp: ${request.expiresAt}`);
	}

	return mutateMemoryRecords<ForgetOutcome>(
		dataDir,
		(records) => {
			const byId = new Map(records.map((record) => [record.id, record]));

			if (request.expect !== undefined) {
				const mismatches: ForgetRefusal[] = [];
				for (const [id, expectedRev] of Object.entries(request.expect)) {
					const current = byId.get(id);
					if (current === undefined) mismatches.push({ id, why: "record not found" });
					else if (memoryRevision(current) !== expectedRev) mismatches.push({ id, why: "revision mismatch" });
				}
				if (mismatches.length > 0) {
					return { result: { decisionId: null, dropped: [], refused: mismatches } };
				}
			}

			const uniqueIds = [...new Set(request.ids)];
			if (request.mode === "consolidate") {
				return executeConsolidate(dataDir, records, byId, uniqueIds, request, at);
			}
			if (request.mode === "expire" && request.expiresAt !== undefined) {
				return executeScheduleExpiry(dataDir, records, byId, uniqueIds, request, request.expiresAt, at);
			}

			const targets: MemoryRecord[] = [];
			const refused: ForgetRefusal[] = [];
			for (const id of uniqueIds) {
				const record = byId.get(id);
				if (record === undefined) {
					refused.push({ id, why: "record not found" });
					continue;
				}
				const refusal = actorRefusal(record, request, now);
				if (refusal !== null) {
					refused.push({ id, why: refusal });
					continue;
				}
				targets.push(record);
			}
			if (targets.length === 0) {
				return { result: { decisionId: null, dropped: [], refused } };
			}
			onTargets?.(targets);

			const decisionId = newDecisionId();
			const op: MemoryDecisionOp = opOverride ?? (request.mode === "expire" ? "expire" : "drop");
			const items = targets.flatMap((record) => decisionItemsForRecord(record, request.purge === true));
			const decision: MemoryDecision = {
				v: MEMORY_DECISIONS_VERSION,
				id: decisionId,
				at,
				by: request.by,
				op,
				items,
				reason: request.reason,
				...(request.purge === true ? { purged: true } : {}),
			};
			const droppedIds = new Set(targets.map((record) => record.id));
			return {
				records: records.filter((record) => !droppedIds.has(record.id)),
				beforeWrite: () => appendMemoryDecisionUnlocked(dataDir, decision),
				result: { decisionId, dropped: [...droppedIds], refused },
			};
		},
		request.writeOptions,
	);
}

function executeScheduleExpiry(
	dataDir: string,
	records: ReadonlyArray<MemoryRecord>,
	byId: ReadonlyMap<string, MemoryRecord>,
	uniqueIds: ReadonlyArray<string>,
	request: ForgetRequest,
	expiresAt: string,
	at: string,
): { records?: ReadonlyArray<MemoryRecord>; beforeWrite?: () => void; result: ForgetOutcome } {
	const targets: MemoryRecord[] = [];
	const refused: ForgetRefusal[] = [];
	for (const id of uniqueIds) {
		const record = byId.get(id);
		if (record === undefined) {
			refused.push({ id, why: "record not found" });
			continue;
		}
		if (request.by.actor === "policy" && record.approval?.by === "operator") {
			refused.push({ id, why: "operator-decided record cannot be expired by policy" });
			continue;
		}
		if (request.by.actor === "agent") {
			refused.push({ id, why: "agent may not schedule expiry" });
			continue;
		}
		targets.push(record);
	}
	if (targets.length === 0) {
		return { result: { decisionId: null, dropped: [], updated: [], refused } };
	}
	const updatedById = new Map<string, MemoryRecord>();
	for (const record of targets) {
		const next = cloneMemoryRecord(record);
		next.expiresAt = expiresAt;
		updatedById.set(record.id, assertValidMemoryRecord(next, "expiring"));
	}
	const decisionId = newDecisionId();
	const decision: MemoryDecision = {
		v: MEMORY_DECISIONS_VERSION,
		id: decisionId,
		at,
		by: request.by,
		op: "expire",
		expiresAt,
		items: targets.map((record) => decisionItemForRecord(record, false)),
		reason: request.reason,
	};
	return {
		records: records.map((record) => updatedById.get(record.id) ?? record),
		beforeWrite: () => appendMemoryDecisionUnlocked(dataDir, decision),
		result: { decisionId, dropped: [], updated: targets.map((record) => record.id), refused },
	};
}

function executeConsolidate(
	dataDir: string,
	records: ReadonlyArray<MemoryRecord>,
	byId: ReadonlyMap<string, MemoryRecord>,
	uniqueIds: ReadonlyArray<string>,
	request: ForgetRequest,
	at: string,
): { records?: ReadonlyArray<MemoryRecord>; beforeWrite?: () => void; result: ForgetOutcome } {
	const into = request.into;
	if (into === undefined) {
		throw new Error("consolidate mode requires an 'into' target");
	}
	if ("survivorId" in into) {
		const survivorCurrent = byId.get(into.survivorId);
		if (survivorCurrent === undefined) {
			return {
				result: {
					decisionId: null,
					dropped: [],
					refused: [{ id: into.survivorId, why: "survivor record not found" }],
				},
			};
		}
		if (request.by.actor === "policy" && survivorCurrent.approval?.by === "operator") {
			return {
				result: {
					decisionId: null,
					dropped: [],
					refused: [{ id: into.survivorId, why: "operator-decided record cannot be merged by policy" }],
				},
			};
		}
		const targets: MemoryRecord[] = [];
		const refused: ForgetRefusal[] = [];
		for (const id of uniqueIds) {
			if (id === into.survivorId) continue;
			const record = byId.get(id);
			if (record === undefined) {
				refused.push({ id, why: "record not found" });
				continue;
			}
			if (request.by.actor === "policy" && record.approval?.by === "operator") {
				refused.push({ id, why: "operator-decided record cannot be merged by policy" });
				continue;
			}
			targets.push(record);
		}
		if (targets.length === 0) {
			return { result: { decisionId: null, dropped: [], refused } };
		}
		const survivorNext =
			into.survivor !== undefined ? assertValidMemoryRecord(into.survivor, "merged survivor") : survivorCurrent;
		const decisionId = newDecisionId();
		const decision: MemoryDecision = {
			v: MEMORY_DECISIONS_VERSION,
			id: decisionId,
			at,
			by: request.by,
			op: "merge",
			into: survivorNext.id,
			items: targets.map((record) => decisionItemForRecord(record, request.purge === true)),
			reason: request.reason,
			...(request.purge === true ? { purged: true } : {}),
		};
		const droppedIds = new Set(targets.map((record) => record.id));
		return {
			records: records
				.filter((record) => !droppedIds.has(record.id))
				.map((record) => (record.id === survivorNext.id ? survivorNext : record)),
			beforeWrite: () => appendMemoryDecisionUnlocked(dataDir, decision),
			result: { decisionId, dropped: [...droppedIds], updated: [survivorNext.id], refused },
		};
	}

	// Distill consolidation: always operator-confirmed.
	if (request.by.actor !== "operator") {
		return {
			result: {
				decisionId: null,
				dropped: [],
				refused: uniqueIds.map((id) => ({ id, why: "distillation requires operator confirmation" })),
			},
		};
	}
	const lesson = into.lesson.replace(/\s+/gu, " ").trim();
	if (lesson.length === 0) throw new Error("distilled lesson text is required");
	if (lesson.length > OPERATOR_STATEMENT_MAX_CHARS) {
		throw new Error(`distilled lesson exceeds ${OPERATOR_STATEMENT_MAX_CHARS} characters`);
	}
	if (operatorStatementHoldsSecret(lesson)) throw new Error(OPERATOR_SECRET_REFUSAL);
	if (into.expiresAt !== undefined && !isValidIsoDate(into.expiresAt)) {
		throw new Error(`invalid expiresAt timestamp: ${into.expiresAt}`);
	}

	const targets: MemoryRecord[] = [];
	const refused: ForgetRefusal[] = [];
	for (const id of uniqueIds) {
		const record = byId.get(id);
		if (record === undefined) refused.push({ id, why: "record not found" });
		else targets.push(record);
	}
	if (refused.length > 0 || targets.length === 0) {
		return { result: { decisionId: null, dropped: [], refused } };
	}
	if (targets.length > MEMORY_DISTILLED_FROM_MAX) {
		return {
			result: {
				decisionId: null,
				dropped: [],
				refused: targets.map((record) => ({
					id: record.id,
					why: `at most ${MEMORY_DISTILLED_FROM_MAX} records can be distilled together`,
				})),
			},
		};
	}

	const allGlobal = targets.every((record) => record.scope === "global");
	const firstRepo = targets[0]?.repository;
	const sameRepo =
		firstRepo !== undefined &&
		targets.every((record) => record.scope === "repo" && record.repository?.key === firstRepo.key);
	if (!allGlobal && !sameRepo) {
		return {
			result: {
				decisionId: null,
				dropped: [],
				refused: targets.map((record) => ({
					id: record.id,
					why: "sources must share one applicability (same repository or all global)",
				})),
			},
		};
	}

	const proposal = into.proposalId !== undefined ? byId.get(into.proposalId) : undefined;
	const created = buildDistilledMemoryRecord({
		targets,
		lesson,
		at,
		sessionId: request.by.sessionId,
		distilledBy: into.distilledBy ?? "operator",
		...(into.key !== undefined ? { key: into.key } : {}),
		...(into.expiresAt !== undefined ? { expiresAt: into.expiresAt } : {}),
		...(proposal !== undefined ? { existingId: proposal.id, createdAt: proposal.createdAt } : {}),
	});

	const decisionId = newDecisionId();
	const decision: MemoryDecision = {
		v: MEMORY_DECISIONS_VERSION,
		id: decisionId,
		at,
		by: request.by,
		op: "distill",
		into: created.id,
		intoRevision: memoryRevision(created),
		items: targets.flatMap((record) => decisionItemsForRecord(record, request.purge === true)),
		reason: request.reason,
		...(request.purge === true ? { purged: true } : {}),
	};
	const droppedIds = new Set(targets.map((record) => record.id));
	const remaining = records.filter((record) => !droppedIds.has(record.id) && record.id !== created.id);
	return {
		records: [...remaining, created],
		beforeWrite: () => appendMemoryDecisionUnlocked(dataDir, decision),
		result: { decisionId, dropped: [...droppedIds], created, refused: [] },
	};
}

/** Build an operator-approved distilled `MemoryRecord` from validated same-applicability source records. */
export function buildDistilledMemoryRecord(input: {
	targets: ReadonlyArray<MemoryRecord>;
	lesson: string;
	at: string;
	sessionId: string | null;
	distilledBy: string;
	key?: string;
	expiresAt?: string;
	existingId?: string;
	createdAt?: string;
}): MemoryRecord {
	const first = input.targets[0];
	if (first === undefined) throw new Error("distillation requires at least one source record");
	const isRepo = first.scope === "repo" && first.repository !== undefined;
	const distilledFrom: MemoryDistilledSource[] = input.targets.slice(0, MEMORY_DISTILLED_FROM_MAX).map((source) => ({
		id: source.id,
		revision: memoryRevision(source),
		key: source.key,
		...(source.provenance?.sourceKind !== undefined ? { sourceKind: source.provenance.sourceKind } : {}),
		...(source.approval?.by !== undefined ? { approvedBy: source.approval.by } : {}),
		held: (source.observations ?? []).filter((item) => item.kind === "held").length,
		contradicted: (source.observations ?? []).filter((item) => item.kind === "contradicted").length,
	}));
	const inheritedRefs = [
		...new Set(
			input.targets.flatMap((source) =>
				source.evidenceRefs.filter((ref) => ref.startsWith("command:") || ref.startsWith("source:")),
			),
		),
	]
		.sort()
		.slice(0, DISTILLED_EVIDENCE_REF_CAP);
	const operatorRef = `operator:${input.sessionId ?? "no-session"}`;
	const evidenceRefs = [...new Set([...inheritedRefs, operatorRef])];
	const record: MemoryRecord = {
		id: input.existingId ?? `mem-${randomBytes(8).toString("hex")}`,
		scope: isRepo ? "repo" : "global",
		key: input.key ?? `distilled/${sha256Hex(normalizeOperatorStatement(input.lesson)).slice(0, 16)}`,
		lesson: input.lesson,
		evidenceRefs,
		appliesWhen:
			isRepo && first.repository !== undefined ? [`repository:${first.repository.kind}:${first.repository.key}`] : [],
		avoidWhen: [],
		confidence: 1,
		createdAt: input.createdAt ?? input.at,
		lastVerifiedAt: input.at,
		approved: true,
		approval: { by: "operator", at: input.at },
		...(isRepo && first.repository !== undefined ? { repository: { ...first.repository } } : {}),
		...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
		provenance: {
			sourceKind: "distilled",
			distilledFrom,
			distilledBy: input.distilledBy,
			...(input.sessionId !== null ? { sourceSessionId: input.sessionId } : {}),
		},
	};
	return assertValidMemoryRecord(record, "distilled");
}

function actorRefusal(record: MemoryRecord, request: ForgetRequest, now: Date): string | null {
	if (request.by.actor === "operator") return null;
	if (request.by.actor === "policy") {
		if (request.mode === "expire") {
			if (record.approval?.by === "operator") {
				return isMemoryRecordExpiredByField(record, now) ? null : "operator-decided record cannot be expired by age";
			}
			return isMemoryRecordExpired(record, now) ? null : "record is not expired";
		}
		if (record.approval?.by === "operator") return "operator-decided record cannot be dropped by policy";
		if (record.approved) return "approved record cannot be dropped by policy";
		return null;
	}
	// Agent actor: may only drop undecided notes authored by its own session.
	if (record.approved || record.approval?.by === "operator") {
		return "agent may only drop undecided notes authored in its own session";
	}
	if (request.by.sessionId === null || record.provenance?.sourceSessionId !== request.by.sessionId) {
		return "agent may only drop undecided notes authored in its own session";
	}
	return null;
}

export function decisionItemForRecord(record: MemoryRecord, purge: boolean): MemoryDecisionItem {
	const key = forgetKey(record);
	const textKey = key.startsWith("claim:") ? forgetTextKey(record.lesson) : undefined;
	const commandKeys = [...commandRefKeys(record.evidenceRefs)].sort();
	return {
		id: record.id,
		key,
		...(textKey !== undefined ? { textKey } : {}),
		...(commandKeys.length > 0 ? { commandKeys } : {}),
		...(record.repository !== undefined ? { repositoryKey: record.repository.key } : {}),
		...(purge ? {} : { before: cloneMemoryRecord(record) }),
	};
}

function decisionItemsForRecord(record: MemoryRecord, purge: boolean): MemoryDecisionItem[] {
	const primary = decisionItemForRecord(record, purge);
	if (record.supersedes === undefined || record.supersedes.length === 0) return [primary];
	return [primary, { id: record.id, key: distillClusterKey(record.supersedes) }];
}

function buildJournalFold(decisions: ReadonlyArray<MemoryDecision>, stamp: string): MemoryJournalFold {
	const tombstones = new Map<string, MemoryTombstone>();
	const droppedIds = new Map<string, string>();
	for (const decision of decisions) {
		switch (decision.op) {
			case "drop":
			case "reject":
			case "distill": {
				for (const item of decision.items) {
					droppedIds.set(item.id, decision.at);
					const repoKey = item.repositoryKey ?? item.before?.repository?.key;
					const base: Omit<MemoryTombstone, "key"> = {
						at: decision.at,
						decisionId: decision.id,
						op: decision.op,
						by: decision.by,
						...(decision.into !== undefined ? { into: decision.into } : {}),
						...(item.commandKeys !== undefined ? { commandKeys: item.commandKeys } : {}),
						...(repoKey !== undefined ? { repositoryKey: repoKey } : {}),
						...(item.textKey !== undefined ? { textKey: item.textKey } : {}),
					};
					setBoundedTombstone(tombstones, item.key, { key: item.key, ...base });
					if (item.textKey !== undefined) {
						setBoundedTombstone(tombstones, item.textKey, { key: item.textKey, ...base });
					}
				}
				break;
			}
			case "expire": {
				if (decision.expiresAt === undefined) {
					for (const item of decision.items) droppedIds.set(item.id, decision.at);
				}
				break;
			}
			case "merge":
			case "evict": {
				for (const item of decision.items) droppedIds.set(item.id, decision.at);
				break;
			}
			case "undo": {
				for (const item of decision.items) {
					droppedIds.delete(item.id);
					tombstones.delete(item.key);
					if (item.textKey !== undefined) tombstones.delete(item.textKey);
				}
				break;
			}
			case "lift":
			case "approve": {
				for (const item of decision.items) {
					tombstones.delete(item.key);
					if (item.textKey !== undefined) tombstones.delete(item.textKey);
				}
				break;
			}
			case "demote":
			case "invalid":
				break;
		}
	}
	return Object.freeze({ stamp, tombstones, droppedIds });
}

function setBoundedTombstone(tombstones: Map<string, MemoryTombstone>, key: string, value: MemoryTombstone): void {
	tombstones.delete(key);
	tombstones.set(key, value);
	while (tombstones.size > MEMORY_TOMBSTONES_MAX) {
		const oldest = tombstones.keys().next().value;
		if (oldest === undefined) break;
		tombstones.delete(oldest);
	}
}

function parseDecisionLine(line: string): MemoryDecision | null {
	if (line.trim().length === 0) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return null;
	}
	if (!isRecord(parsed)) return null;
	if (parsed.v !== MEMORY_DECISIONS_VERSION) return null;
	if (typeof parsed.id !== "string" || typeof parsed.at !== "string" || typeof parsed.reason !== "string") return null;
	if (typeof parsed.op !== "string" || !(MEMORY_DECISION_OPS as ReadonlyArray<string>).includes(parsed.op)) return null;
	if (!isRecord(parsed.by)) return null;
	const actor = parsed.by.actor;
	if (actor !== "operator" && actor !== "agent" && actor !== "policy") return null;
	const sessionId =
		parsed.by.sessionId === null ? null : typeof parsed.by.sessionId === "string" ? parsed.by.sessionId : undefined;
	const surface = parsed.by.surface;
	if (sessionId === undefined || typeof surface !== "string") return null;
	if (!Array.isArray(parsed.items)) return null;
	const items: MemoryDecisionItem[] = [];
	for (const rawItem of parsed.items) {
		if (!isRecord(rawItem) || typeof rawItem.id !== "string" || typeof rawItem.key !== "string") continue;
		const item: MemoryDecisionItem = { id: rawItem.id, key: rawItem.key };
		if (typeof rawItem.textKey === "string") item.textKey = rawItem.textKey;
		if (Array.isArray(rawItem.commandKeys)) {
			item.commandKeys = rawItem.commandKeys.filter((value): value is string => typeof value === "string");
		}
		if (typeof rawItem.repositoryKey === "string") item.repositoryKey = rawItem.repositoryKey;
		if (isRecord(rawItem.before)) item.before = rawItem.before as unknown as MemoryRecord;
		items.push(item);
	}
	const decision: MemoryDecision = {
		v: MEMORY_DECISIONS_VERSION,
		id: parsed.id,
		at: parsed.at,
		by: { actor, sessionId, surface },
		op: parsed.op as MemoryDecisionOp,
		items,
		reason: parsed.reason,
	};
	if (typeof parsed.into === "string") decision.into = parsed.into;
	if (typeof parsed.undoes === "string") decision.undoes = parsed.undoes;
	if (parsed.purged === true) decision.purged = true;
	if (typeof parsed.expiresAt === "string") decision.expiresAt = parsed.expiresAt;
	if (Array.isArray(parsed.clearedRegressions)) {
		decision.clearedRegressions = parsed.clearedRegressions.filter((value): value is string => typeof value === "string");
	}
	if (typeof parsed.intoRevision === "string") decision.intoRevision = parsed.intoRevision;
	return decision;
}

function isValidIsoDate(value: string): boolean {
	return value.length > 0 && Number.isFinite(Date.parse(value));
}

function isErrorWithCode(error: unknown): error is NodeJS.ErrnoException {
	return typeof error === "object" && error !== null && "code" in error;
}
