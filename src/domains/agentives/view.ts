// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The two reads every surface gets (spec 8): `snapshot(reader)` and paged `deltas(reader, from)`. Both are built from the
 * reader's visible entries only; no path returns a raw entry. A view entry carries neither the chain link nor the
 * restriction set it cites.
 *
 * A reader's subsequence only grows. When it cannot (the epoch changed under the reader, or a council barrier opens
 * entries the reader already scanned past) the page says `resync` and the reader takes a new snapshot.
 */
import type { FlowRestrictionSet } from "../../core/flow-restrictions.js";
import type { LedgerEntry, LedgerWireEntry } from "../../lib/worker-wire/agentives.js";
import type { BarrierIndex, LedgerReader } from "./audience.js";
import { isCrossCollectiveSharedKind, visibleTo } from "./audience.js";
import type { AgentivesState } from "./fold.js";
import { foldLedger } from "./fold.js";
import type { LedgerSource } from "./store.js";

export const DELTA_PAGE_MAX_BYTES = 256 * 1024;

export type LedgerViewEntry = Omit<LedgerEntry, "prev" | "flow"> & { restricted?: true };

export interface LedgerCursor {
	epoch: number;
	/** The last seq scanned for this reader, visible or not. */
	seq: number;
}

export interface LedgerSnapshot {
	ledger: string;
	cursor: LedgerCursor;
	state: AgentivesState;
}

export type LedgerDeltas =
	| { resync: false; ledger: string; cursor: LedgerCursor; entries: LedgerViewEntry[]; more: boolean }
	| { resync: true; ledger: string; reason: string };

function headSeq(source: LedgerSource): number {
	return source.entries.at(-1)?.seq ?? 0;
}

function barriersOf(entries: Iterable<LedgerEntry>): Map<string, number> {
	const barriers = new Map<string, number>();
	for (const entry of entries) noteBarrier(barriers, entry);
	return barriers;
}

function noteBarrier(barriers: Map<string, number>, entry: LedgerEntry): void {
	if (entry.body.kind !== "round.barrier") return;
	barriers.set(entry.collective, Math.max(barriers.get(entry.collective) ?? 0, entry.body.round));
}

/** Collectives belonging to a blinded contest: `competitors` collectives and per-slot `peers` teams sharing their `root`. */
function isolatedCollectivesOf(entries: readonly LedgerEntry[]): ReadonlySet<string> {
	const competitorsRoots = new Set<string>();
	const isolated = new Set<string>();
	const peersWithRoot: Array<{ collective: string; root: string }> = [];
	for (const entry of entries) {
		if (entry.body.kind !== "collective.open") continue;
		if (entry.body.form === "competitors") {
			isolated.add(entry.collective);
			if (entry.body.root !== undefined) competitorsRoots.add(entry.body.root);
		} else if (entry.body.form === "peers" && entry.body.root !== undefined) {
			peersWithRoot.push({ collective: entry.collective, root: entry.body.root });
		}
	}
	if (competitorsRoots.size > 0) {
		for (const peer of peersWithRoot) {
			if (competitorsRoots.has(peer.root)) isolated.add(peer.collective);
		}
	}
	return isolated;
}

/** Whether contest blinding isolates a member reader in `readerCollective` from entries in `entryCollective`. */
export function contestIsolated(
	entries: readonly LedgerEntry[],
	readerCollective: string,
	entryCollective: string,
): boolean {
	if (readerCollective === entryCollective) return false;
	const isolated = isolatedCollectivesOf(entries);
	return isolated.has(readerCollective) || isolated.has(entryCollective);
}

function entryIsolated(isolated: ReadonlySet<string> | null, reader: LedgerReader, entry: LedgerEntry): boolean {
	if (isolated === null || reader.role !== "member" || entry.collective === reader.collective) return false;
	return isolated.has(reader.collective) || isolated.has(entry.collective);
}

/** The reader's entries, in seq order. */
export function visibleEntries(source: LedgerSource, reader: LedgerReader): LedgerEntry[] {
	const barriers: BarrierIndex = barriersOf(source.entries);
	const isolated = reader.role === "member" ? isolatedCollectivesOf(source.entries) : null;
	return source.entries.filter(
		(entry) => !entryIsolated(isolated, reader, entry) && visibleTo(reader, entry, barriers, source.flows),
	);
}

export function viewEntry(entry: LedgerEntry): LedgerViewEntry {
	const { prev: _, flow, ...view } = entry;
	return flow === undefined ? view : { ...view, restricted: true };
}

export function snapshot(source: LedgerSource, reader: LedgerReader): LedgerSnapshot {
	return {
		ledger: source.ledger,
		cursor: { epoch: source.epoch, seq: headSeq(source) },
		state: foldLedger(visibleEntries(source, reader)),
	};
}

/** The reader's entries after `from`, at most `maxBytes` of them (one at least), and the cursor to ask from next. */
export function deltas(
	source: LedgerSource,
	reader: LedgerReader,
	from: LedgerCursor,
	maxBytes: number = DELTA_PAGE_MAX_BYTES,
): LedgerDeltas {
	if (from.epoch !== source.epoch) return { resync: true, ledger: source.ledger, reason: "the ledger epoch changed" };
	if (from.seq > headSeq(source)) return { resync: true, ledger: source.ledger, reason: "the cursor is past the head" };
	const entries = source.entries;
	const barriers = barriersOf(entries.slice(0, from.seq));
	const isolated = reader.role === "member" ? isolatedCollectivesOf(entries) : null;
	const page: LedgerViewEntry[] = [];
	let seq = from.seq;
	let bytes = 0;
	for (const entry of entries.slice(from.seq)) {
		if (opensScanned(reader, entry, entries, isolated, barriers)) {
			if (page.length > 0)
				return { resync: false, ledger: source.ledger, cursor: { epoch: source.epoch, seq }, entries: page, more: true };
			return {
				resync: true,
				ledger: source.ledger,
				reason: `round ${barrierRound(entry)} opened entries already scanned`,
			};
		}
		noteBarrier(barriers, entry);
		if (!entryIsolated(isolated, reader, entry) && visibleTo(reader, entry, barriers, source.flows)) {
			const view = viewEntry(entry);
			const size = Buffer.byteLength(JSON.stringify(view));
			if (page.length > 0 && bytes + size > maxBytes) {
				return { resync: false, ledger: source.ledger, cursor: { epoch: source.epoch, seq }, entries: page, more: true };
			}
			page.push(view);
			bytes += size;
		}
		seq = entry.seq;
	}
	return { resync: false, ledger: source.ledger, cursor: { epoch: source.epoch, seq }, entries: page, more: false };
}

/** What a worker is paged: its visible entries after `after`, each citing its flow set by digest, and those sets. */
export interface WorkerLedgerPage {
	/** The last seq scanned, visible or not. */
	head: number;
	entries: LedgerWireEntry[];
	flows: ReadonlyMap<string, FlowRestrictionSet>;
}

/**
 * A member's page for the worker wire (spec 6.1). The worker needs each cited set, because reading a restricted entry
 * carries its restrictions into the reader's own flow state; only surfaces get the stripped view. The cursor is a bare
 * seq: a worker lives inside one host writer's epoch, and a member of a round collective is not paged until G1.
 */
export function workerPage(
	source: LedgerSource,
	reader: LedgerReader,
	after: number,
	maxBytes: number = DELTA_PAGE_MAX_BYTES,
): WorkerLedgerPage {
	const entries = source.entries;
	const barriers = barriersOf(entries.slice(0, after));
	const isolated = reader.role === "member" ? isolatedCollectivesOf(entries) : null;
	const page: LedgerWireEntry[] = [];
	const flows = new Map<string, FlowRestrictionSet>();
	let head = after;
	let bytes = 0;
	for (const entry of entries.slice(after)) {
		noteBarrier(barriers, entry);
		if (!entryIsolated(isolated, reader, entry) && visibleTo(reader, entry, barriers, source.flows)) {
			const { prev: _, ...wire } = entry;
			const size = Buffer.byteLength(JSON.stringify(wire));
			if (page.length > 0 && bytes + size > maxBytes) break;
			page.push(wire);
			bytes += size;
			const set = wire.flow === undefined ? undefined : source.flows.get(wire.flow);
			if (wire.flow !== undefined && set !== undefined) flows.set(wire.flow, set);
		}
		head = entry.seq;
	}
	return { head, entries: page, flows };
}

function barrierRound(entry: LedgerEntry): number {
	return entry.body.kind === "round.barrier" ? entry.body.round : 0;
}

/** A barrier that opens earlier round entries this reader scanned hidden, in its own or a shared peer collective. */
function opensScanned(
	reader: LedgerReader,
	entry: LedgerEntry,
	entries: readonly LedgerEntry[],
	isolated: ReadonlySet<string> | null,
	barriers: BarrierIndex,
): boolean {
	if (reader.role !== "member" || entry.body.kind !== "round.barrier") return false;
	const barrierRoundNum = entry.body.round;
	if (entry.collective === reader.collective) {
		const prefix = `round:${barrierRoundNum}:`;
		return entries.some(
			(earlier) =>
				earlier.seq < entry.seq &&
				earlier.collective === reader.collective &&
				earlier.aud.startsWith(prefix) &&
				earlier.aud.slice(prefix.length) !== reader.member,
		);
	}
	if (reader.shareAcrossCollectives === false || entryIsolated(isolated, reader, entry)) return false;
	const prior = barriers.get(entry.collective) ?? 0;
	if (barrierRoundNum <= prior) return false;
	return entries.some((earlier) => {
		if (
			earlier.seq >= entry.seq ||
			earlier.collective !== entry.collective ||
			!earlier.aud.startsWith("round:") ||
			!isCrossCollectiveSharedKind(earlier.body.kind)
		) {
			return false;
		}
		const [, round] = earlier.aud.split(":");
		const roundNum = Number(round);
		return roundNum > prior && roundNum <= barrierRoundNum;
	});
}
