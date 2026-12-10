// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The forget primitive, decisions journal, tombstones, and cross-process undo
 * for durable memory records (design sections 4 and 6.1).
 */
import { join } from "node:path";
import { sha256Hex } from "../../core/hash.js";
import { normalizeOperatorStatement } from "./operator-statement.js";
import { memoryClaimKey } from "./promotion.js";
import { type MemoryMutationOptions, memoryRoot } from "./store.js";
import type { MemoryRecord, MemorySupersedesRef, OperatorStatedKind } from "./types.js";

export const MEMORY_DECISIONS_VERSION = 1;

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
	commandKeys?: string[];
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
}

export interface MemoryDecisionFilter {
	id?: string;
	recordId?: string;
	op?: MemoryDecisionOp;
	limit?: number;
}

export function memoryDecisionsPath(dataDir: string): string {
	return join(memoryRoot(dataDir), "decisions.jsonl");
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

/** Remove, expire, or consolidate durable memory records inside one store lock with journal audit. */
export async function forgetMemory(_dataDir: string, _request: ForgetRequest): Promise<ForgetOutcome> {
	throw new Error("forgetMemory is not yet implemented");
}

/** Reverse a journaled forget decision across processes when its `before` images are still retained. */
export async function undoForget(
	_dataDir: string,
	_decisionId: string,
	_by: MemoryDecisionBy,
	_options?: { now?: Date; writeOptions?: MemoryMutationOptions },
): Promise<ForgetOutcome> {
	throw new Error("undoForget is not yet implemented");
}

/** Read journaled memory decisions oldest-first; missing files yield `[]` and malformed lines are skipped. */
export function readMemoryDecisions(_dataDir: string, _filter?: MemoryDecisionFilter): MemoryDecision[] {
	return [];
}

/** Read the folded active tombstone table for `dataDir`. */
export function readMemoryTombstones(_dataDir: string): ReadonlyMap<string, MemoryTombstone> {
	return new Map();
}

/** Timestamp when `key` was tombstoned, or null when not tombstoned or after a lift/undo. */
export function forgottenAt(dataDir: string, key: string): string | null {
	return readMemoryTombstones(dataDir).get(key)?.at ?? null;
}
