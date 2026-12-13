// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { isTurnStart } from "../../../src/domains/context/working-set/horizon.js";
import type { SessionEntry } from "../../../src/domains/session/entries.js";

/** One active-path PanCode ledger prepared for deterministic replay. */
export interface Trace {
	id: string;
	source: string;
	/** Session working directory the ledger's relative paths resolve against; null when the source did not record one. */
	cwd: string | null;
	entries: ReadonlyArray<SessionEntry>;
	turnCount: number;
}

/** Turns in the sense the protection horizon counts them (`isTurnStart` in horizon.ts). */
export function countReplayTurns(entries: ReadonlyArray<SessionEntry>): number {
	let count = 0;
	for (const entry of entries) {
		if (isTurnStart(entry)) count += 1;
	}
	return count;
}

/** The nearest message entry at or before `index`, skipping sidecars. */
function lastMessageBefore(entries: ReadonlyArray<SessionEntry>, index: number): SessionEntry | undefined {
	for (let i = index; i >= 0; i -= 1) {
		const entry = entries[i];
		if (entry?.kind === "message") return entry;
	}
	return undefined;
}

/**
 * Whether the live engine runs a pressure check immediately before `entries[index]`
 * is produced. True at a turn start (the pre-submit check) and before an
 * assistant message that answers a tool result (the continuation guard). The
 * first assistant message of a turn is covered by the turn start; a checkpoint
 * is never counted twice for one request.
 */
export function isPressureCheckpointBefore(entries: ReadonlyArray<SessionEntry>, index: number): boolean {
	const entry = entries[index];
	if (entry === undefined) return false;
	if (isTurnStart(entry)) return true;
	if (entry.kind !== "message" || entry.role !== "assistant") return false;
	const previous = lastMessageBefore(entries, index - 1);
	return previous?.kind === "message" && previous.role === "tool_result";
}

/**
 * For every entry, the number of checkpoints at or before it. An event fired
 * at the checkpoint before entry `i` carries index `positions[i]`, and a
 * reference made by entry `j` is retained through that event exactly when
 * `positions[i] > positions[j]`: the same arithmetic the turn-indexed metrics
 * used, at request granularity.
 */
export function checkpointPositions(entries: ReadonlyArray<SessionEntry>): number[] {
	const positions: number[] = new Array(entries.length);
	let count = 0;
	for (let i = 0; i < entries.length; i += 1) {
		if (isPressureCheckpointBefore(entries, i)) count += 1;
		positions[i] = count;
	}
	return positions;
}
