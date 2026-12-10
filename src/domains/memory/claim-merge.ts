// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Folding records of one claim identity into one: the merge rule of memory hygiene (DESIGN 4.3, `consolidate`). */

import { boundedVerdicts } from "./guardian-gate.js";
import { cloneMemoryRecord } from "./operations.js";
import { memoryRevision, revisionAuthor } from "./promotion.js";
import { MEMORY_REVISIONS_MAX, type MemoryObservation, type MemoryRecord, type MemoryRevision } from "./types.js";

/**
 * The survivor of an equal-claim merge with the others folded in, a new record: the survivor's id, current wording,
 * evidence and claim stay, so verdicts already counted toward it still count; the others' wordings join as earlier
 * revisions. Verdicts are joined once per session, kind and revision, within the verdict window; deliveries are
 * summed. Pure, so the store's lock can run it over the records it holds (`forgetMemory`'s `survivorId` merge).
 */
export function foldEqualClaims(survivor: MemoryRecord, others: ReadonlyArray<MemoryRecord>): MemoryRecord {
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
	const joined = boundedVerdicts([...verdicts.values()].sort((left, right) => left.at.localeCompare(right.at)));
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
