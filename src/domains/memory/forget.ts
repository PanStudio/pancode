// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The forget primitive, decisions journal, tombstones, expiry, hygiene, and
 * cross-process undo for durable memory records (design sections 4 and 6.1).
 */
import { randomBytes } from "node:crypto";
import { closeSync, fstatSync, fsyncSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { sha256Hex } from "../../core/hash.js";
import { makeDirectorySync } from "../../core/make-directory.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { isRecord } from "../../core/type-guards.js";
import { isEvidenceRef } from "./command-evidence.js";
import { commandRefKeys } from "./lesson-evidence.js";
import { cloneMemoryRecord } from "./operations.js";
import {
	normalizeOperatorStatement,
	OPERATOR_SECRET_REFUSAL,
	OPERATOR_STATEMENT_MAX_CHARS,
	operatorStatementHoldsSecret,
} from "./operator-statement.js";
import { memoryClaimKey, memoryRevision } from "./promotion.js";
import {
	isEnoent,
	lastObservedAt,
	type MemoryMutationOptions,
	type MemoryMutationResult,
	memoryRoot,
	mutateMemoryRecords,
	statStamp,
} from "./store.js";
import {
	MEMORY_DISTILLED_FROM_MAX,
	type MemoryDistilledSource,
	type MemoryRecord,
	type MemorySupersedesRef,
	type OperatorStatedKind,
} from "./types.js";
import { collapseWhitespace } from "./util.js";
import { assertValidMemoryRecord } from "./validate.js";

export const MEMORY_DECISIONS_VERSION = 1;
// Fixed memory retention and hygiene bounds (#66): 30-day note and before-snapshot expiry, 180-day guardian lesson
// expiry, and at most 2,000 tombstone deletion markers; independent of prompt token limits.
export const MEMORY_NOTE_EXPIRE_DAYS = 30;
export const MEMORY_GUARDIAN_LESSON_EXPIRE_DAYS = 180;
export const MEMORY_BEFORE_RETENTION_DAYS = 30;
const MEMORY_TOMBSTONES_MAX = 2_000;
const FOLD_CACHE_MAX = 16;
const DAY_MS = 24 * 60 * 60 * 1000;
const DISTILLED_EVIDENCE_REF_CAP = 16;
const UNDOABLE_OPS: ReadonlySet<MemoryDecisionOp> = new Set(["drop", "expire", "merge", "distill", "reject"]);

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
			/** Fold merged targets into the latest locked survivor so concurrent verdicts are preserved. */
			foldSurvivor?: (survivor: MemoryRecord, targets: ReadonlyArray<MemoryRecord>) => MemoryRecord;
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

type MemoryDecisionDraft = Omit<MemoryDecision, "v" | "id"> & { id?: string };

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

const foldCache = new Map<string, MemoryJournalFold>();
const EMPTY_FOLD: MemoryJournalFold = Object.freeze({
	stamp: "missing",
	tombstones: new Map(),
	droppedIds: new Map(),
});

export function memoryDecisionsPath(dataDir: string): string {
	return join(memoryRoot(dataDir), "decisions.jsonl");
}

function newDecisionId(): string {
	return `dec-${randomBytes(8).toString("hex")}`;
}

/** Stable tombstone identity for a durable record: `claim:<claimKey>` when claimed, else `text:<sha256>`. */
export function forgetKey(
	record: Pick<MemoryRecord, "scope" | "repository" | "claim" | "appliesWhen" | "lesson">,
): string {
	const claimKey = memoryClaimKey(record as MemoryRecord);
	return claimKey !== null ? `claim:${claimKey}` : forgetTextKey(record.lesson);
}

/** Normalized text identity for records without a claim. */
export function forgetTextKey(lesson: string): string {
	return `text:${sha256Hex(normalizeOperatorStatement(lesson))}`;
}

/** Cluster digest over sorted source ids and revisions for distillation proposal deduplication and rejection. */
export function distillClusterKey(sources: ReadonlyArray<MemorySupersedesRef>): string {
	const sorted = sources
		.map((item) => [item.id, item.revision] as const)
		.sort(([aId, aRev], [bId, bRev]) => aId.localeCompare(bId) || aRev.localeCompare(bRev));
	return `cluster:${sha256Hex(JSON.stringify(sorted))}`;
}

/** Whether the record has passed its explicit `expiresAt` instant (no store write required). */
export function isMemoryRecordExpiredByField(record: MemoryRecord, now: Date = new Date()): boolean {
	return record.expiresAt !== undefined && isPastIso(record.expiresAt, now);
}

/** Effective expiry timestamp for a record, or null for an operator-decided record without explicit `expiresAt`. */
function memoryRecordExpiresAt(record: MemoryRecord): string | null {
	if (record.expiresAt !== undefined) return record.expiresAt;
	if (record.approval?.by === "operator") return null;
	const base = Date.parse(record.approved ? (record.lastVerifiedAt ?? record.createdAt) : lastObservedAt(record));
	const days = record.approved ? MEMORY_GUARDIAN_LESSON_EXPIRE_DAYS : MEMORY_NOTE_EXPIRE_DAYS;
	return Number.isFinite(base) ? new Date(base + days * DAY_MS).toISOString() : null;
}

/** Whether a record is expired at `now` under explicit `expiresAt` or automatic age rules. */
export function isMemoryRecordExpired(record: MemoryRecord, now: Date = new Date()): boolean {
	const exp = memoryRecordExpiresAt(record);
	return exp !== null && isPastIso(exp, now);
}

export function decisionsStatStamp(dataDir: string): string {
	try {
		return statStamp(statSync(resolve(memoryDecisionsPath(dataDir)), { bigint: true }));
	} catch (error) {
		return isEnoent(error) ? "missing" : "error";
	}
}

/** Append one decision line with fsync; caller MUST hold the `records.json` lock. */
export function appendMemoryDecisionUnlocked(dataDir: string, draft: MemoryDecisionDraft): string {
	const decision: MemoryDecision = { v: MEMORY_DECISIONS_VERSION, ...draft, id: draft.id ?? newDecisionId() };
	const path = resolve(memoryDecisionsPath(dataDir));
	makeDirectorySync(dirname(path));
	const fd = openSync(path, "a+", 0o600);
	try {
		const { size } = fstatSync(fd);
		let prefix = "";
		if (size > 0) {
			const lastByte = Buffer.alloc(1);
			if (readSync(fd, lastByte, 0, 1, size - 1) === 1 && lastByte[0] !== 0x0a) prefix = "\n";
		}
		writeFileSync(fd, `${prefix}${JSON.stringify(decision)}\n`, "utf8");
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	foldCache.delete(path);
	return decision.id;
}

/** Ids of the decisions an `undo` already reversed. */
export function undoneDecisionIds(decisions: ReadonlyArray<MemoryDecision>): Set<string> {
	return new Set(decisions.flatMap((decision) => (decision.op === "undo" && decision.undoes ? [decision.undoes] : [])));
}

/** Whether `undoForget` would take `decision`: an undoable op with before images, not purged, not undone yet. */
export function isUndoableDecision(decision: MemoryDecision, undone: ReadonlySet<string>): boolean {
	return (
		UNDOABLE_OPS.has(decision.op) &&
		decision.purged !== true &&
		!undone.has(decision.id) &&
		decision.items.some((item) => item.before !== undefined)
	);
}

/**
 * The decision an undo that names none reverses: the operator's own newest undoable one. Hygiene and the guardian
 * write decisions between the operator's, and undoing one of those takes its id.
 */
export function latestOperatorUndoable(decisions: ReadonlyArray<MemoryDecision>): MemoryDecision | null {
	const undone = undoneDecisionIds(decisions);
	for (let index = decisions.length - 1; index >= 0; index -= 1) {
		const decision = decisions[index];
		if (decision?.by.actor === "operator" && isUndoableDecision(decision, undone)) return decision;
	}
	return null;
}

/** Read journaled memory decisions oldest-first; missing files yield `[]` and malformed lines are skipped. */
export function readMemoryDecisions(dataDir: string, filter?: MemoryDecisionFilter): MemoryDecision[] {
	let text: string;
	try {
		text = readFileSync(memoryDecisionsPath(dataDir), "utf8");
	} catch (error) {
		if (isEnoent(error)) return [];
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
	return filter?.limit !== undefined && filter.limit >= 0 ? decisions.slice(-filter.limit) : decisions;
}

/** Stat-stamped fold of `decisions.jsonl` (tombstones and dropped record ids); pass `uncached = true` inside the store lock. */
export function readJournalFold(dataDir: string, uncached = false): MemoryJournalFold {
	const path = resolve(memoryDecisionsPath(dataDir));
	const stamp = decisionsStatStamp(dataDir);
	if (stamp === "missing") {
		if (!uncached) setBounded(foldCache, path, EMPTY_FOLD, FOLD_CACHE_MAX);
		return EMPTY_FOLD;
	}
	if (!uncached) {
		const cached = foldCache.get(path);
		if (cached !== undefined && cached.stamp === stamp) return cached;
	}
	const fold = buildJournalFold(readMemoryDecisions(dataDir), stamp);
	if (!uncached && stamp !== "error") setBounded(foldCache, path, fold, FOLD_CACHE_MAX);
	return fold;
}

/** Read the folded active tombstone table for `dataDir`. */
export function readMemoryTombstones(dataDir: string): ReadonlyMap<string, MemoryTombstone> {
	return readJournalFold(dataDir).tombstones;
}

/** Whether a record still sitting in `records.json` was already dropped in `decisions.jsonl` (crash recovery). */
export function isRecordForgottenInJournal(fold: MemoryJournalFold, record: MemoryRecord): boolean {
	const droppedAt = fold.droppedIds.get(record.id);
	return droppedAt !== undefined && record.createdAt <= droppedAt;
}

/** Active tombstone blocking automatic or agent capture of `record`, or null. */
export function findBlockingTombstone(
	tombstones: ReadonlyMap<string, MemoryTombstone>,
	record: Pick<MemoryRecord, "scope" | "repository" | "claim" | "appliesWhen" | "lesson" | "supersedes">,
): MemoryTombstone | null {
	return (
		tombstones.get(forgetKey(record)) ??
		(record.claim !== undefined ? tombstones.get(forgetTextKey(record.lesson)) : undefined) ??
		(record.supersedes?.length ? tombstones.get(distillClusterKey(record.supersedes)) : undefined) ??
		null
	);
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
	return runForget(dataDir, request);
}

/** Reject a durable record or distillation proposal as a drop with a tombstone (D4). */
export async function rejectMemoryWithTombstone(
	dataDir: string,
	memoryId: string,
	by: MemoryDecisionBy,
	now: Date = new Date(),
): Promise<MemoryRecord | null> {
	const outcome = await runForget(dataDir, { ids: [memoryId], mode: "drop", by, reason: "rejected", now }, "reject");
	if (outcome.decisionId === null) return null;
	return readMemoryDecisions(dataDir, { id: outcome.decisionId })[0]?.items[0]?.before ?? null;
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
			const why =
				target === undefined
					? "decision not found"
					: decisions.some((item) => item.op === "undo" && item.undoes === decisionId)
						? "decision was already undone"
						: !UNDOABLE_OPS.has(target.op)
							? `decision op '${target.op}' cannot be undone`
							: target.purged === true
								? "decision was purged and cannot be undone"
								: !target.items.some((item) => item.before !== undefined)
									? "no before images retained; the undo window expired or the text was purged"
									: null;
			if (why !== null || target === undefined) {
				return refusedOutcome([{ id: decisionId, why: why ?? "decision not found" }], { restored: [] });
			}

			let next = [...records];
			const restored: string[] = [];
			const dropped: string[] = [];
			const refused: ForgetRefusal[] = [];
			let droppedDistilledId: string | undefined;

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
						droppedDistilledId = distilled.id;
					} else {
						refused.push({
							id: distilled.id,
							why: "distilled record changed since creation; kept while sources were restored",
						});
					}
				}
			}

			const scheduledExpiry = target.op === "expire" && target.expiresAt !== undefined;
			for (const item of target.items) {
				if (item.before === undefined) continue;
				const idx = next.findIndex((record) => record.id === item.id);
				if (idx < 0) {
					next.push(cloneMemoryRecord(item.before));
					restored.push(item.id);
				} else if (scheduledExpiry) {
					const live = cloneMemoryRecord(next[idx] as MemoryRecord);
					if (item.before.expiresAt !== undefined) live.expiresAt = item.before.expiresAt;
					else Reflect.deleteProperty(live, "expiresAt");
					next[idx] = live;
					restored.push(item.id);
				} else {
					refused.push({ id: item.id, why: "record already exists in store" });
				}
			}

			if (restored.length === 0 && dropped.length === 0) {
				return { result: { decisionId: null, dropped, restored, refused } };
			}
			const undoItems = target.items.map(({ id, key, textKey }) => ({
				id,
				key,
				...(textKey !== undefined ? { textKey } : {}),
			}));
			return commitDecision(
				dataDir,
				next,
				{
					at,
					by,
					op: "undo",
					items: undoItems,
					reason: `undo ${decisionId}`,
					undoes: decisionId,
					...(droppedDistilledId !== undefined ? { into: droppedDistilledId } : {}),
				},
				{ dropped, restored, refused },
			);
		},
		options?.writeOptions,
	);
}

/**
 * Automatic model-free hygiene pass (D1, 4.3, 4.5) in one store lock:
 * drops expired records (never operator-decided records without `expiresAt`),
 * drops evidence-free automatic `task-bank-entry` notes, and trims >30d `before` images.
 */
export async function runMemoryHygiene(
	dataDir: string,
	options?: { now?: Date; writeOptions?: MemoryMutationOptions },
): Promise<MemoryHygieneOutcome> {
	const now = options?.now ?? new Date();
	const at = now.toISOString();
	const policyBy: MemoryDecisionBy = { actor: "policy", sessionId: null, surface: "hygiene" };

	return mutateMemoryRecords<MemoryHygieneOutcome>(
		dataDir,
		(records) => {
			// Live distillation proposals protect their undecided source notes until the proposal itself expires.
			const protectedByProposal = new Set<string>();
			for (const record of records) {
				if (
					!record.approved &&
					record.provenance?.sourceKind === "distilled" &&
					record.supersedes !== undefined &&
					!isMemoryRecordExpired(record, now)
				) {
					for (const ref of record.supersedes) protectedByProposal.add(ref.id);
				}
			}
			// A record an undo brought back stays for the undo window, or the next pass would remove it again.
			const undoWindowStart = now.getTime() - MEMORY_BEFORE_RETENTION_DAYS * DAY_MS;
			const restoredByUndo = new Set(
				readMemoryDecisions(dataDir)
					.filter((decision) => decision.op === "undo" && Date.parse(decision.at) >= undoWindowStart)
					.flatMap((decision) => decision.items.map((item) => item.id)),
			);
			const expired: MemoryRecord[] = [];
			const droppedNotes: MemoryRecord[] = [];
			for (const record of records) {
				if (restoredByUndo.has(record.id)) continue;
				if (!record.approved && protectedByProposal.has(record.id)) continue;
				if (isMemoryRecordExpired(record, now)) expired.push(record);
				else if (isDroppableAutomaticNote(record)) droppedNotes.push(record);
			}
			const cutoffMs = now.getTime() - MEMORY_BEFORE_RETENTION_DAYS * DAY_MS;
			const trimmedDecisions = eraseBeforeImagesUnlocked(dataDir, (_item, atMs) => atMs <= cutoffMs);
			const result: MemoryHygieneOutcome = {
				expired: expired.map((record) => record.id),
				droppedNotes: droppedNotes.map((record) => record.id),
				trimmedDecisions,
			};
			if (expired.length === 0 && droppedNotes.length === 0) return { result };
			const removed = new Set([...result.expired, ...result.droppedNotes]);
			return {
				records: records.filter((record) => !removed.has(record.id)),
				beforeWrite: () => {
					if (expired.length > 0) {
						appendMemoryDecisionUnlocked(dataDir, {
							at,
							by: policyBy,
							op: "expire",
							items: expired.flatMap((record) => decisionItemsForRecord(record, false)),
							reason: "expired",
						});
					}
					if (droppedNotes.length > 0) {
						appendMemoryDecisionUnlocked(dataDir, {
							at,
							by: policyBy,
							op: "drop",
							items: droppedNotes.flatMap((record) => decisionItemsForRecord(record, false)),
							reason: "no evidence, no author and no observation",
						});
					}
				},
				result,
			};
		},
		options?.writeOptions,
	);
}

/** Shared unlocked distill path used by `forgetMemory` and `approveMemoryRecord` (proposal approval). */
export function applyDistillUnlocked(
	dataDir: string,
	records: ReadonlyArray<MemoryRecord>,
	byId: ReadonlyMap<string, MemoryRecord>,
	uniqueIds: ReadonlyArray<string>,
	input: {
		target: Extract<ForgetConsolidateTarget, { lesson: string }>;
		by: MemoryDecisionBy;
		reason: string;
		purge?: boolean;
		at: string;
	},
): MemoryMutationResult<ForgetOutcome> {
	if (input.by.actor !== "operator") {
		return refusedOutcome(uniqueIds.map((id) => ({ id, why: "distillation requires operator confirmation" })));
	}
	const lesson = collapseWhitespace(input.target.lesson);
	if (lesson.length === 0) throw new Error("distilled lesson text is required");
	if (lesson.length > OPERATOR_STATEMENT_MAX_CHARS) {
		throw new Error(`distilled lesson exceeds ${OPERATOR_STATEMENT_MAX_CHARS} characters`);
	}
	if (operatorStatementHoldsSecret(lesson)) throw new Error(OPERATOR_SECRET_REFUSAL);
	if (input.target.expiresAt !== undefined && !isValidIsoDate(input.target.expiresAt)) {
		throw new Error(`invalid expiresAt timestamp: ${input.target.expiresAt}`);
	}
	const proposal = input.target.proposalId !== undefined ? byId.get(input.target.proposalId) : undefined;
	if (input.target.proposalId !== undefined && proposal === undefined) {
		return refusedOutcome([{ id: input.target.proposalId, why: "proposal record not found" }]);
	}

	const { targets, refused } = selectTargets(uniqueIds, byId);
	if (refused.length > 0 || targets.length === 0) return refusedOutcome(refused);
	if (targets.length > MEMORY_DISTILLED_FROM_MAX) {
		return refusedOutcome(
			targets.map((r) => ({ id: r.id, why: `at most ${MEMORY_DISTILLED_FROM_MAX} records can be distilled together` })),
		);
	}
	const first = targets[0] as MemoryRecord;
	const isRepo = first.scope === "repo" && first.repository !== undefined;
	const sameApplicability = isRepo
		? targets.every((r) => r.scope === "repo" && r.repository?.key === first.repository?.key)
		: targets.every((r) => r.scope === "global");
	if (!sameApplicability) {
		return refusedOutcome(
			targets.map((r) => ({ id: r.id, why: "sources must share one applicability (same repository or all global)" })),
		);
	}

	const distilledFrom: MemoryDistilledSource[] = targets.map((source) => ({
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
			targets.flatMap((s) => s.evidenceRefs.filter((ref) => ref.startsWith("command:") || ref.startsWith("source:"))),
		),
	]
		.sort()
		.slice(0, DISTILLED_EVIDENCE_REF_CAP);
	const created = assertValidMemoryRecord(
		{
			id: proposal?.id ?? `mem-${randomBytes(8).toString("hex")}`,
			scope: isRepo ? "repo" : "global",
			key: input.target.key ?? `distilled/${sha256Hex(normalizeOperatorStatement(lesson)).slice(0, 16)}`,
			lesson,
			evidenceRefs: [...new Set([...inheritedRefs, `operator:${input.by.sessionId ?? "no-session"}`])],
			appliesWhen: isRepo && first.repository ? [`repository:${first.repository.kind}:${first.repository.key}`] : [],
			avoidWhen: [],
			confidence: 1,
			createdAt: proposal?.createdAt ?? input.at,
			lastVerifiedAt: input.at,
			approved: true,
			approval: { by: "operator", at: input.at },
			...(isRepo && first.repository ? { repository: { ...first.repository } } : {}),
			...(input.target.expiresAt !== undefined ? { expiresAt: input.target.expiresAt } : {}),
			provenance: {
				sourceKind: "distilled",
				distilledFrom,
				distilledBy: input.target.distilledBy ?? "operator",
				...(input.by.sessionId !== null ? { sourceSessionId: input.by.sessionId } : {}),
			},
		},
		"distilled",
	);
	const droppedIds = new Set(targets.map((record) => record.id));
	return commitDecision(
		dataDir,
		[...records.filter((record) => !droppedIds.has(record.id) && record.id !== created.id), created],
		{
			at: input.at,
			by: input.by,
			op: "distill",
			into: created.id,
			intoRevision: memoryRevision(created),
			items: targets.flatMap((record) => decisionItemsForRecord(record, input.purge === true)),
			reason: input.reason,
			...(input.purge === true ? { purged: true } : {}),
		},
		{ dropped: [...droppedIds], created, refused: [] },
	);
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
	return record.supersedes?.length ? [primary, { id: record.id, key: distillClusterKey(record.supersedes) }] : [primary];
}

async function runForget(dataDir: string, request: ForgetRequest, opOverride?: "reject"): Promise<ForgetOutcome> {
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
				const mismatches = Object.entries(request.expect).flatMap(([id, expectedRev]) => {
					const current = byId.get(id);
					return current === undefined
						? [{ id, why: "record not found" }]
						: memoryRevision(current) !== expectedRev
							? [{ id, why: "revision mismatch" }]
							: [];
				});
				if (mismatches.length > 0) return refusedOutcome(mismatches);
			}

			const uniqueIds = [...new Set(request.ids)];
			const purgeFlag = request.purge === true ? { purged: true } : {};

			if (request.mode === "consolidate") {
				if (request.into === undefined) throw new Error("consolidate mode requires an 'into' target");
				if (!("survivorId" in request.into)) {
					return applyDistillUnlocked(dataDir, records, byId, uniqueIds, {
						target: request.into,
						by: request.by,
						reason: request.reason,
						...(request.purge === true ? { purge: true } : {}),
						at,
					});
				}
				const { survivorId, survivor, foldSurvivor } = request.into;
				const survivorCurrent = byId.get(survivorId);
				const mergeCheck = (record: MemoryRecord) =>
					request.by.actor === "policy" && record.approval?.by === "operator"
						? "operator-decided record cannot be merged by policy"
						: null;
				const survivorWhy = survivorCurrent === undefined ? "survivor record not found" : mergeCheck(survivorCurrent);
				if (survivorWhy !== null || survivorCurrent === undefined) {
					return refusedOutcome([{ id: survivorId, why: survivorWhy ?? "survivor record not found" }]);
				}
				const { targets, refused } = selectTargets(
					uniqueIds.filter((id) => id !== survivorId),
					byId,
					mergeCheck,
				);
				if (targets.length === 0) return refusedOutcome(refused);
				const folded = survivor ?? foldSurvivor?.(survivorCurrent, targets) ?? survivorCurrent;
				const survivorNext =
					folded === survivorCurrent ? survivorCurrent : assertValidMemoryRecord(folded, "merged survivor");
				const droppedIds = new Set(targets.map((record) => record.id));
				return commitDecision(
					dataDir,
					records
						.filter((record) => !droppedIds.has(record.id))
						.map((record) => (record.id === survivorNext.id ? survivorNext : record)),
					{
						at,
						by: request.by,
						op: "merge",
						into: survivorNext.id,
						items: targets.map((record) => decisionItemForRecord(record, request.purge === true)),
						reason: request.reason,
						...purgeFlag,
					},
					{ dropped: [...droppedIds], updated: [survivorNext.id], refused },
				);
			}

			if (request.mode === "expire" && request.expiresAt !== undefined) {
				const expiresAt = request.expiresAt;
				const { targets, refused } = selectTargets(uniqueIds, byId, (record) =>
					request.by.actor === "agent"
						? "agent may not schedule expiry"
						: request.by.actor === "policy" && record.approval?.by === "operator"
							? "operator-decided record cannot be expired by policy"
							: null,
				);
				if (targets.length === 0) return refusedOutcome(refused, { updated: [] });
				const updatedById = new Map(
					targets.map((record) => [
						record.id,
						assertValidMemoryRecord({ ...cloneMemoryRecord(record), expiresAt }, "expiring"),
					]),
				);
				return commitDecision(
					dataDir,
					records.map((record) => updatedById.get(record.id) ?? record),
					{
						at,
						by: request.by,
						op: "expire",
						expiresAt,
						items: targets.map((record) => decisionItemForRecord(record, false)),
						reason: request.reason,
					},
					{ dropped: [], updated: targets.map((record) => record.id), refused },
				);
			}

			const { targets, refused } = selectTargets(uniqueIds, byId, (record) => actorRefusal(record, request, now));
			if (targets.length === 0) return refusedOutcome(refused);
			const droppedIds = new Set(targets.map((record) => record.id));
			return commitDecision(
				dataDir,
				records.filter((record) => !droppedIds.has(record.id)),
				{
					at,
					by: request.by,
					op: opOverride ?? (request.mode === "expire" ? "expire" : "drop"),
					items: targets.flatMap((record) => decisionItemsForRecord(record, request.purge === true)),
					reason: request.reason,
					...purgeFlag,
				},
				{ dropped: [...droppedIds], refused },
			);
		},
		request.writeOptions,
	);
}

function commitDecision(
	dataDir: string,
	records: ReadonlyArray<MemoryRecord>,
	draft: MemoryDecisionDraft,
	result: Omit<ForgetOutcome, "decisionId">,
): MemoryMutationResult<ForgetOutcome> {
	const id = newDecisionId();
	return {
		records,
		beforeWrite: () => {
			// An earlier decision that dropped or changed the same record or words would bring a purged one back.
			if (draft.purged === true)
				eraseBeforeImagesUnlocked(dataDir, (item) =>
					draft.items.some((purged) => purged.id === item.id || textKeyOf(purged) === textKeyOf(item)),
				);
			appendMemoryDecisionUnlocked(dataDir, { ...draft, id });
		},
		result: { decisionId: id, ...result },
	};
}

function selectTargets(
	ids: ReadonlyArray<string>,
	byId: ReadonlyMap<string, MemoryRecord>,
	check?: (record: MemoryRecord) => string | null,
): { targets: MemoryRecord[]; refused: ForgetRefusal[] } {
	const targets: MemoryRecord[] = [];
	const refused: ForgetRefusal[] = [];
	for (const id of ids) {
		const record = byId.get(id);
		const why = record === undefined ? "record not found" : (check?.(record) ?? null);
		if (why !== null || record === undefined) refused.push({ id, why: why ?? "record not found" });
		else targets.push(record);
	}
	return { targets, refused };
}

function refusedOutcome(
	refused: ForgetRefusal[],
	extra?: Pick<ForgetOutcome, "restored" | "updated">,
): { result: ForgetOutcome } {
	return { result: { decisionId: null, dropped: [], ...extra, refused } };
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
		return record.approval?.by === "operator"
			? "operator-decided record cannot be dropped by policy"
			: record.approved
				? "approved record cannot be dropped by policy"
				: null;
	}
	return record.approved ||
		record.approval?.by === "operator" ||
		request.by.sessionId === null ||
		record.provenance?.sourceSessionId !== request.by.sessionId
		? "agent may only drop undecided notes authored in its own session"
		: null;
}

function isDroppableAutomaticNote(record: MemoryRecord): boolean {
	return (
		!record.approved &&
		record.approval?.by !== "operator" &&
		record.provenance?.sourceKind === "task-bank-entry" &&
		!record.evidenceRefs.some(isEvidenceRef) &&
		(record.observations ?? []).length === 0 &&
		(record.deliveredCount ?? 0) === 0
	);
}

function isDecisionItemRecord(item: unknown): item is RawDecisionItem {
	return isRecord(item) && typeof item.id === "string" && typeof item.key === "string";
}

function splitBufferLines(raw: Buffer): Buffer[] {
	const lines: Buffer[] = [];
	const end = raw.length > 0 && raw[raw.length - 1] === 0x0a ? raw.length - 1 : raw.length;
	let start = 0;
	while (start <= end) {
		const nl = raw.indexOf(0x0a, start);
		if (nl === -1 || nl >= end) {
			lines.push(raw.subarray(start, end));
			break;
		}
		lines.push(raw.subarray(start, nl));
		start = nl + 1;
	}
	return lines;
}

type RawDecisionItem = Record<string, unknown> & { id: string; key: string };

const textKeyOf = (item: Pick<MemoryDecisionItem, "key"> & { textKey?: unknown }): unknown => item.textKey ?? item.key;

/** Erase every `before` image that holds `text`, so no undo brings back a purged pin or task-bank entry as a record. */
export async function purgeTextFromDecisions(dataDir: string, text: string): Promise<void> {
	if (decisionsStatStamp(dataDir) === "missing") return;
	const key = forgetTextKey(text);
	await mutateMemoryRecords(dataDir, () => ({
		result: eraseBeforeImagesUnlocked(dataDir, (item) => textKeyOf(item) === key),
	}));
}

/** Rewrite the journal without the `before` images `erases` picks; returns how many decisions lost one. */
function eraseBeforeImagesUnlocked(dataDir: string, erases: (item: RawDecisionItem, atMs: number) => boolean): number {
	const path = resolve(memoryDecisionsPath(dataDir));
	let raw: Buffer;
	try {
		raw = readFileSync(path);
	} catch (error) {
		if (isEnoent(error)) return 0;
		throw error;
	}
	if (raw.length === 0) return 0;
	const hasTrailingNewline = raw[raw.length - 1] === 0x0a;
	const rawLines = splitBufferLines(raw);
	let trimmed = 0;
	const nextChunks: Buffer[] = [];
	const newline = Buffer.from("\n");
	for (const [index, lineBytes] of rawLines.entries()) {
		const isLast = index === rawLines.length - 1;
		const parsed = parseRawDecisionRecord(lineBytes.toString("utf8"));
		const atMs = parsed === null ? Number.NaN : Date.parse(parsed.at);
		const erased = (item: unknown): item is RawDecisionItem =>
			isDecisionItemRecord(item) && item.before !== undefined && erases(item, atMs);
		if (parsed === null || !parsed.items.some(erased)) {
			nextChunks.push(lineBytes);
		} else {
			trimmed += 1;
			const nextItems = parsed.items.map((item) => {
				if (!erased(item)) return item;
				const { before: _dropped, ...rest } = item;
				return rest;
			});
			nextChunks.push(Buffer.from(JSON.stringify({ ...parsed, items: nextItems }), "utf8"));
		}
		if (!isLast || hasTrailingNewline) nextChunks.push(newline);
	}
	if (trimmed === 0) return 0;
	safeResourceWrite(path, Buffer.concat(nextChunks), {
		mode: 0o600,
	});
	foldCache.delete(path);
	return trimmed;
}

function buildJournalFold(decisions: ReadonlyArray<MemoryDecision>, stamp: string): MemoryJournalFold {
	const tombstones = new Map<string, MemoryTombstone>();
	const droppedIds = new Map<string, string>();
	for (const decision of decisions) {
		if (decision.op === "drop" || decision.op === "reject" || decision.op === "distill") {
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
				setBounded(tombstones, item.key, { key: item.key, ...base }, MEMORY_TOMBSTONES_MAX);
				if (item.textKey !== undefined) {
					setBounded(tombstones, item.textKey, { key: item.textKey, ...base }, MEMORY_TOMBSTONES_MAX);
				}
			}
		} else if (
			decision.op === "merge" ||
			decision.op === "evict" ||
			(decision.op === "expire" && decision.expiresAt === undefined)
		) {
			for (const item of decision.items) droppedIds.set(item.id, decision.at);
		} else if (decision.op === "undo" || decision.op === "lift" || decision.op === "approve") {
			for (const item of decision.items) {
				droppedIds.delete(item.id);
				tombstones.delete(item.key);
				if (item.textKey !== undefined) tombstones.delete(item.textKey);
			}
			if (decision.op === "undo" && decision.into !== undefined) droppedIds.set(decision.into, decision.at);
		}
	}
	return Object.freeze({ stamp, tombstones, droppedIds });
}

function setBounded<V>(map: Map<string, V>, key: string, value: V, max: number): void {
	map.delete(key);
	map.set(key, value);
	while (map.size > max) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) break;
		map.delete(oldest);
	}
}

function parseRawDecisionRecord(line: string): (Record<string, unknown> & { at: string; items: unknown[] }) | null {
	if (line.trim().length === 0) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return null;
	}
	if (!isRecord(parsed) || parsed.v !== MEMORY_DECISIONS_VERSION || !Array.isArray(parsed.items)) return null;
	if (typeof parsed.id !== "string" || typeof parsed.at !== "string" || typeof parsed.reason !== "string") return null;
	if (typeof parsed.op !== "string" || !(MEMORY_DECISION_OPS as ReadonlyArray<string>).includes(parsed.op)) return null;
	if (!isRecord(parsed.by) || typeof parsed.by.surface !== "string") return null;
	const { actor, sessionId } = parsed.by;
	if (
		(actor !== "operator" && actor !== "agent" && actor !== "policy") ||
		(sessionId !== null && typeof sessionId !== "string")
	) {
		return null;
	}
	return parsed as Record<string, unknown> & { at: string; items: unknown[] };
}

function parseDecisionLine(line: string): MemoryDecision | null {
	const parsed = parseRawDecisionRecord(line);
	if (parsed === null) return null;
	parsed.items = parsed.items.filter((raw): raw is MemoryDecisionItem => isDecisionItemRecord(raw));
	return parsed as unknown as MemoryDecision;
}

const isValidIsoDate = (value: string): boolean => value.length > 0 && Number.isFinite(Date.parse(value));
const isPastIso = (value: string, now: Date): boolean => {
	const ms = Date.parse(value);
	return Number.isFinite(ms) && now.getTime() >= ms;
};
