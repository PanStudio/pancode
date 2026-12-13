// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Memory hygiene: the model-free policy over the durable store (DESIGN 4.4 and 4.11, decision D1). The idle guardian
 * runs it unasked in attended sessions, and `pancode memory consolidate` runs it now. Every removal is a
 * `forgetMemory` decision of `by.actor: "policy"`, journaled and undoable for 30 days. In order:
 *
 * - the age and evidence rules (`runMemoryHygiene`): a record past its own expiry, a note nobody decided on 30 days
 *   after it was last observed (a distillation proposal included), a gate-approved lesson 180 days after it was last
 *   verified, and an automatic note with no evidence, author or observation are dropped. Store-wide: time and
 *   evidence need no checkout.
 * - merge records whose claim identity (`memoryClaimKey`) is equal into the oldest lesson or note (`foldEqualClaims`).
 *   Distinct claims are never merged, whatever their subject.
 * - re-check every lesson of the current repository against the current checkout by its pinned evidence, the same
 *   delivery check sessions make (`checkoutDeliveryCheck`): a lesson that is certainly dead is demoted to the notes
 *   with a regression, or, when an operator approved it, only reported as withheld with its approval intact.
 *
 * Merges and demotions see the records retrieval would let into this checkout (`repositoryApplies` over the
 * fingerprinted identity). An operator-decided record is never merged, demoted, expired by age, dropped or rewritten.
 * Merges and demotions are planned from the store without its lock; each write names the revisions it was planned
 * from (`expect`), so a record another session rewrote meanwhile aborts that write and the next pass plans again. A
 * store and checkout with nothing to do are left byte for byte as they were.
 */

import { canonicalCheckout } from "../../core/project-root.js";
import { forgetMemory, type MemoryDecisionBy, runMemoryHygiene } from "./forget.js";
import { boundedVerdicts, operatorDecided } from "./guardian-gate.js";
import { checkoutDeliveryCheck } from "./lesson-projection.js";
import {
	canonicalMemoryRepositoryIdentity,
	cloneMemoryRecord,
	primeMemoryRepositoryFingerprint,
	repositoryApplies,
} from "./operations.js";
import { memoryClaimKey, memoryRevision, revisionAuthor } from "./promotion.js";
import { mutateMemoryRecords, readMemoryStoreSnapshot } from "./store.js";
import { MEMORY_REVISIONS_MAX, type MemoryObservation, type MemoryRecord, type MemoryRevision } from "./types.js";

type MemoryConsolidationAction = "merged" | "demoted" | "withheld" | "expired" | "dropped";

export interface MemoryConsolidationItem {
	id: string;
	action: MemoryConsolidationAction;
	/** The record a merged one was folded into. */
	into?: string;
	reason?: string;
}

export interface MemoryConsolidation {
	scanned: number;
	merged: number;
	demoted: number;
	withheld: number;
	expired: number;
	dropped: number;
	/** Whether the store was written; false leaves it as it was. */
	changed: boolean;
	items: MemoryConsolidationItem[];
	/** Planned merges the store refused: a record changed or went since the plan read it. The next pass replans. */
	refused: Array<{ id: string; why: string }>;
}

interface MemoryConsolidationOptions {
	/** The working directory: its repository's lessons are re-checked against its checkout. */
	cwd: string;
	now?: Date;
}

const HYGIENE_BY: MemoryDecisionBy = { actor: "policy", sessionId: null, surface: "hygiene" };

/**
 * Why an approved lesson of the working directory's repository is out of the prompts its sessions build: the same
 * delivery check consolidation and session load make, against the checkout as it is now. Null for a lesson delivered
 * here or one this checkout's pass leaves alone. `memory list` reports it; nothing is written.
 */
export function checkoutWithholding(cwd: string): (record: MemoryRecord) => string | null {
	primeMemoryRepositoryFingerprint(cwd);
	const repository = canonicalMemoryRepositoryIdentity(cwd);
	const check = checkoutDeliveryCheck(canonicalCheckout(cwd).checkout);
	return (record) => {
		if (!record.approved || record.scope !== "repo" || !repositoryApplies(record, repository)) return null;
		const failed = check(record);
		return failed === null ? null : `failed its delivery check: ${failed}`;
	};
}

/** One pass of the hygiene rules over the store; see the module comment. */
export async function consolidateMemory(
	dataDir: string,
	options: MemoryConsolidationOptions,
): Promise<MemoryConsolidation> {
	const now = options.now ?? new Date();
	const aged = await runMemoryHygiene(dataDir, { now });
	// The identity retrieval uses: its fingerprint tells this repository from an earlier one at the same path.
	primeMemoryRepositoryFingerprint(options.cwd);
	const repository = canonicalMemoryRepositoryIdentity(options.cwd);
	const check = checkoutDeliveryCheck(canonicalCheckout(options.cwd).checkout);
	const { records } = readMemoryStoreSnapshot(dataDir);
	const inScope = records.filter((record) => repositoryApplies(record, repository));
	const revisions = new Map(inScope.map((record) => [record.id, memoryRevision(record)]));
	const outcome: MemoryConsolidation = {
		scanned: records.length + aged.expired.length + aged.droppedNotes.length,
		merged: 0,
		demoted: 0,
		withheld: 0,
		expired: aged.expired.length,
		dropped: aged.droppedNotes.length,
		changed: aged.expired.length + aged.droppedNotes.length > 0,
		items: [
			...aged.expired.map((id) => ({ id, action: "expired" as const, reason: "expired" })),
			...aged.droppedNotes.map((id) => ({
				id,
				action: "dropped" as const,
				reason: "no evidence, no author and no observation",
			})),
		],
		refused: [],
	};

	const merged = new Set<string>();
	for (const group of claimGroups(inScope)) {
		const [survivor, ...others] = [...group].sort(survivorOrder);
		if (survivor === undefined || others.length === 0) continue;
		const ids = others.map((record) => record.id);
		const reason = "merged into the record of the same claim";
		const result = await forgetMemory(dataDir, {
			ids,
			mode: "consolidate",
			into: { survivorId: survivor.id, foldSurvivor: foldEqualClaims },
			by: HYGIENE_BY,
			reason,
			expect: Object.fromEntries([survivor, ...others].map((record) => [record.id, revisions.get(record.id) ?? ""])),
			now,
		});
		outcome.refused.push(...result.refused);
		for (const id of result.dropped) {
			merged.add(id);
			outcome.items.push({ id, action: "merged", into: survivor.id, reason });
		}
		outcome.merged += result.dropped.length;
		if (result.dropped.length > 0) outcome.changed = true;
	}

	const demotes: Array<{ id: string; reason: string }> = [];
	for (const record of inScope) {
		if (merged.has(record.id) || !record.approved || record.scope !== "repo") continue;
		const failed = check(record);
		if (failed === null) continue;
		const reason = `failed its delivery check: ${failed}`;
		if (operatorDecided(record)) {
			outcome.items.push({ id: record.id, action: "withheld", reason });
			outcome.withheld += 1;
		} else demotes.push({ id: record.id, reason });
	}
	if (demotes.length > 0) {
		const demoted = await demoteDeadLessons(dataDir, demotes, revisions, now);
		for (const { id, reason } of demoted) outcome.items.push({ id, action: "demoted", reason });
		outcome.demoted = demoted.length;
		if (demoted.length > 0) outcome.changed = true;
	}
	return outcome;
}

/**
 * Demote lessons whose delivery check failed, in one locked write. A lesson rewritten, decided by an operator or
 * already demoted since the plan read it is left as it is.
 */
async function demoteDeadLessons(
	dataDir: string,
	demotes: ReadonlyArray<{ id: string; reason: string }>,
	revisions: ReadonlyMap<string, string>,
	now: Date,
): Promise<Array<{ id: string; reason: string }>> {
	const at = now.toISOString();
	return mutateMemoryRecords(dataDir, (records) => {
		const done: Array<{ id: string; reason: string }> = [];
		const next = records.map((record) => {
			const planned = demotes.find((item) => item.id === record.id);
			if (
				planned === undefined ||
				!record.approved ||
				operatorDecided(record) ||
				memoryRevision(record) !== revisions.get(record.id)
			)
				return record;
			const note = cloneMemoryRecord(record);
			note.approved = false;
			Reflect.deleteProperty(note, "approval");
			note.regressions = [...(note.regressions ?? []), `demoted by memory hygiene at ${at}: ${planned.reason}`];
			done.push(planned);
			return note;
		});
		return done.length === 0 ? { result: done } : { records: next, result: done };
	});
}

/** Records of one claim identity, two or more, none of them decided by an operator. */
function claimGroups(records: ReadonlyArray<MemoryRecord>): MemoryRecord[][] {
	const groups = new Map<string, MemoryRecord[]>();
	for (const record of records) {
		if (operatorDecided(record)) continue;
		const key = memoryClaimKey(record);
		if (key === null) continue;
		groups.set(key, [...(groups.get(key) ?? []), record]);
	}
	return [...groups.values()].filter((group) => group.length > 1);
}

/** The record a group keeps: a lesson before a note, then the oldest, then by id. */
function survivorOrder(left: MemoryRecord, right: MemoryRecord): number {
	return (
		Number(right.approved) - Number(left.approved) ||
		left.createdAt.localeCompare(right.createdAt) ||
		left.id.localeCompare(right.id)
	);
}

/**
 * Fold equal-claim records into their survivor under `forgetMemory`'s lock: the survivor's id, wording, evidence and
 * claim stay, while others' wordings join as earlier revisions and verdicts/deliveries combine without losing
 * concurrent observations.
 */
function foldEqualClaims(survivor: MemoryRecord, others: ReadonlyArray<MemoryRecord>): MemoryRecord {
	const folded = cloneMemoryRecord(survivor);
	for (const other of others) foldInto(folded, other);
	return folded;
}

function foldInto(survivor: MemoryRecord, other: MemoryRecord): void {
	const current = memoryRevision(survivor);
	const known = new Map<string, MemoryRevision>();
	for (const entry of [...revisionHistory(survivor), ...revisionHistory(other)]) {
		if (entry.revision === current) continue;
		const seen = known.get(entry.revision);
		if (seen === undefined || entry.at < seen.at) known.set(entry.revision, entry);
	}
	if (known.size > 0) {
		const ownCurrent = revisionHistory(survivor).at(-1);
		const earlier = [...known.values()].sort((left, right) => left.at.localeCompare(right.at));
		survivor.revisions = [...earlier, ...(ownCurrent === undefined ? [] : [ownCurrent])].slice(-MEMORY_REVISIONS_MAX);
	}

	const deliveries = (survivor.deliveredCount ?? 0) + (other.deliveredCount ?? 0);
	const verdicts = new Map<string, MemoryObservation>();
	for (const item of [...(survivor.observations ?? []), ...(other.observations ?? [])]) {
		const key = JSON.stringify([item.sessionId, item.kind, item.revision]);
		const seen = verdicts.get(key);
		if (seen === undefined || item.at < seen.at) verdicts.set(key, { ...item });
	}
	const joined = boundedVerdicts(
		[...verdicts.values()].sort((left, right) => left.at.localeCompare(right.at)),
		survivor,
	);
	const lastDelivered = latest(survivor.lastDeliveredAt, other.lastDeliveredAt);
	if (joined.length > 0) survivor.observations = joined;
	else Reflect.deleteProperty(survivor, "observations");
	if (deliveries > 0) survivor.deliveredCount = deliveries;
	if (lastDelivered !== undefined) survivor.lastDeliveredAt = lastDelivered;
	const lastVerified = latest(survivor.lastVerifiedAt, other.lastVerifiedAt);
	if (lastVerified !== undefined) survivor.lastVerifiedAt = lastVerified;

	const regressions = unique([...(survivor.regressions ?? []), ...(other.regressions ?? [])]);
	if (regressions.length > 0) survivor.regressions = regressions;
	survivor.appliesWhen = unique([...survivor.appliesWhen, ...other.appliesWhen]);
	survivor.avoidWhen = unique([...survivor.avoidWhen, ...other.avoidWhen]);
	survivor.confidence = Math.max(survivor.confidence, other.confidence);
	if (other.createdAt < survivor.createdAt) survivor.createdAt = other.createdAt;
}

/** A record's wordings, oldest first, its current one last; one entry for a record with a single wording. */
function revisionHistory(record: MemoryRecord): MemoryRevision[] {
	if (record.revisions !== undefined && record.revisions.length > 0)
		return record.revisions.map((item) => ({ ...item }));
	return [
		{
			revision: memoryRevision(record),
			lesson: record.lesson,
			at: record.createdAt,
			sessionId: revisionAuthor(record) ?? record.id,
		},
	];
}

function latest(...values: Array<string | undefined>): string | undefined {
	let result: string | undefined;
	for (const value of values) if (value !== undefined && (result === undefined || value > result)) result = value;
	return result;
}

function unique(values: ReadonlyArray<string>): string[] {
	return [...new Set(values)];
}
