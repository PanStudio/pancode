// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { createHash, type Hash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import type { SessionAppendObservation } from "../../engine/session.js";
import {
	isSessionJsonlHeader,
	readSessionFileEntriesRange,
	sessionHeaderIssue,
	UnreadableSessionError,
} from "../../engine/session.js";
import { collectSessionEntries } from "./compaction/session-entries.js";
import { isSessionEntry, type SessionEntry } from "./entries.js";

/**
 * Freeze a parsed entry. Where `written`, the entry its line was made from, holds an equal string at the same place, the
 * parsed copy gives way to it: the transcript and the model's messages keep that string anyway.
 */
function freezeJson(value: unknown, written?: unknown): void {
	if (typeof value !== "object" || value === null || Object.isFrozen(value)) return;
	const parsed = value as Record<string, unknown>;
	for (const key of Object.keys(parsed)) {
		const source = (written as Record<string, unknown> | null | undefined)?.[key];
		if (typeof source === "string" && source === parsed[key]) parsed[key] = source;
		else freezeJson(parsed[key], source);
	}
	Object.freeze(value);
}

function sameSnapshot(a: BigIntStats | null, b: BigIntStats | null): boolean {
	return (
		a !== null &&
		b !== null &&
		a.dev === b.dev &&
		a.ino === b.ino &&
		a.size === b.size &&
		a.mtimeNs === b.mtimeNs &&
		a.ctimeNs === b.ctimeNs
	);
}

const PREFIX_READ_BYTES = 64 * 1024;

/** sha256 of the file's first `length` bytes, or null when the file is shorter. */
function prefixDigest(path: string, length: number): Buffer | null {
	const hash = createHash("sha256");
	const fd = openSync(path, "r");
	try {
		const buffer = Buffer.allocUnsafe(Math.min(PREFIX_READ_BYTES, Math.max(length, 1)));
		let position = 0;
		while (position < length) {
			const read = readSync(fd, buffer, 0, Math.min(buffer.length, length - position), position);
			if (read === 0) return null;
			hash.update(buffer.subarray(0, read));
			position += read;
		}
	} finally {
		closeSync(fd);
	}
	return hash.digest();
}

/** One live ledger index; no state survives closing or reopening its manager. */
export class SessionEntriesIndex {
	private stat: BigIntStats | null = null;
	// Private storage grows in place; published snapshots are separate frozen
	// copies, built only when a reader asks, so appends never copy the prefix.
	private entries: SessionEntry[] = [];
	private snapshot: ReadonlyArray<SessionEntry> | null = Object.freeze([]);
	private completeEntries = 0;
	private offset = 0;
	private lineNumber = 0;
	// A running digest of the committed bytes [0, offset), never the bytes
	// themselves: a long session must not hold a second copy of its ledger.
	private committed: Hash = createHash("sha256");

	constructor(private readonly path: string) {}

	/**
	 * Advance from the bytes our writer just appended, with no stat or read (TURN-3).
	 * Only an append that lands exactly at the committed cursor of the snapshot
	 * this index last saw counts. Anything else (a peer's bytes, a torn tail, a
	 * replaced file) leaves the index behind its stat, and the next read
	 * reconciles from disk through the prefix check.
	 */
	noteAppend({ before, after, bytes }: SessionAppendObservation, written: SessionEntry): void {
		if (
			this.entries.length !== this.completeEntries ||
			!sameSnapshot(this.stat, before) ||
			before.size !== BigInt(this.offset) ||
			after.size !== before.size + BigInt(bytes.length)
		)
			return;
		const entry: unknown = JSON.parse(bytes.toString("utf8"));
		// The disk read reports an entry the replay schema refuses.
		if (!isSessionEntry(entry)) return;
		freezeJson(entry, written);
		this.entries.push(entry);
		this.completeEntries += 1;
		this.offset += bytes.length;
		this.lineNumber += 1;
		this.committed.update(bytes);
		this.stat = after;
		this.snapshot = null;
	}

	read(): ReadonlyArray<SessionEntry> {
		this.ingest();
		this.snapshot ??= Object.freeze(this.entries.slice());
		return this.snapshot;
	}

	/** Whether the ledger is still the file this index last read, so `load` has nothing to add. */
	isCurrent(): boolean {
		return sameSnapshot(this.stat, statSync(this.path, { bigint: true, throwIfNoEntry: false }) ?? null);
	}

	/** Resume's one full read: the raw records, header included, seed both the index and the writer (TURN-8). */
	load(): unknown[] {
		return this.ingest() ?? [];
	}

	/** The raw records this call read, or null when the ledger is unchanged. */
	private ingest(): unknown[] | null {
		let current: BigIntStats | null;
		try {
			current = statSync(this.path, { bigint: true });
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
			current = null;
		}
		const prior = this.stat;
		const sameFile = prior !== null && current !== null && prior.dev === current.dev && prior.ino === current.ino;
		if (sameSnapshot(prior, current)) return null;
		// Appends preserve the prefix; atomic rewrites change identity. Same-size
		// edits and truncation must invalidate even when the entry count is unchanged.
		let append = sameFile && prior !== null && current !== null && current.size > prior.size;
		// Growth noteAppend did not take must keep the committed prefix byte for byte.
		// The unterminated tail past the cursor is always reparsed, so it needs no check.
		if (append) {
			const onDisk = prefixDigest(this.path, this.offset);
			append = onDisk?.equals(this.committed.copy().digest()) === true;
		}
		const committed = append ? this.committed.copy() : createHash("sha256");
		const range = readSessionFileEntriesRange(this.path, append ? this.offset : 0, append ? this.lineNumber : 0, {
			hash: committed,
		});
		// An atomic replacement between stat and open invalidates the tail cursor.
		if (
			append &&
			range.stat !== null &&
			(prior === null || range.stat.dev !== prior.dev || range.stat.ino !== prior.ino || range.stat.size < prior.size)
		) {
			this.stat = null;
			return this.ingest();
		}
		const parsed = collectSessionEntries(
			range.entries.filter((entry) => !isSessionJsonlHeader(entry)),
			this.path,
		);
		for (const entry of parsed) freezeJson(entry);
		// Entries past completeEntries came from an unterminated tail that the
		// range just reparsed from the committed cursor; drop them, never duplicate.
		const prefixLength = append ? this.completeEntries : 0;
		if (append) {
			this.entries.length = prefixLength;
			for (const entry of parsed) this.entries.push(entry);
		} else {
			this.entries = parsed;
		}
		let completeParsed = 0;
		// A header consumes an engine entry but does not appear in the domain list.
		for (let i = 0; i < range.completeEntries; i++) if (!isSessionJsonlHeader(range.entries[i])) completeParsed++;
		this.completeEntries = prefixLength + completeParsed;
		this.committed = committed;
		this.offset = range.nextOffset;
		this.lineNumber = range.nextLineNumber;
		this.stat = range.stat;
		this.snapshot = null;
		return range.entries;
	}
}

interface ReadLedger {
	index: SessionEntriesIndex;
	/** The raw records, header included. */
	records: ReadonlyArray<unknown>;
}

/**
 * The ledger the last single-session listing read. Such a listing checks the session its caller is about to open, so
 * the open takes this read instead of parsing the ledger again, and a launch parses it before the first paint, where
 * no key waits. A refused open leaves it unclaimed; the timer then drops it.
 */
let readAhead: (ReadLedger & { path: string }) | null = null;
let readAheadExpiry: NodeJS.Timeout | undefined;
const READ_AHEAD_MS = 60_000;

/** The pending timer refers to this alone, so it holds no read. */
function dropReadAhead(): void {
	readAhead = null;
}

/** Read the ledger of a session about to be opened, and keep it for `takeLedger`. Throws when it cannot be opened. */
export function readLedgerAhead(path: string, sessionId: string): ReadonlyArray<SessionEntry> {
	const index = new SessionEntriesIndex(path);
	const records = index.load();
	const issue = sessionHeaderIssue(records, path, sessionId);
	if (issue !== null) throw new UnreadableSessionError(path, issue.reason, issue.message, sessionId);
	readAhead = { path, index, records };
	clearTimeout(readAheadExpiry);
	readAheadExpiry = setTimeout(dropReadAhead, READ_AHEAD_MS).unref();
	return index.read();
}

/** The ledger as it is on disk now: the read `readLedgerAhead` kept while the file has not changed, else a new one. */
export function takeLedger(path: string): ReadLedger {
	const held = readAhead;
	readAhead = null;
	if (held?.path === path && held.index.isCurrent()) return held;
	const index = new SessionEntriesIndex(path);
	return { index, records: index.load() };
}
