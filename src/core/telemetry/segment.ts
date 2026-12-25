// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { createHash } from "node:crypto";
import { crc32 as crc32Of } from "node:zlib";
import type { RecordRead, SegmentHeader, TelemetryRecord } from "./envelope.js";
import { readTelemetryRecord } from "./envelope.js";
import type { Parts } from "./turns.js";
import { runWhole } from "./turns.js";

/** IEEE CRC32 over UTF-8 bytes; corruption detection, never a content commitment (#434). */
export function crc32(bytes: Uint8Array): string {
	return crc32Of(bytes).toString(16).padStart(8, "0");
}

export function encodeTelemetryLine(value: TelemetryRecord | SegmentHeader): Buffer {
	return frameJsonLine(JSON.stringify(value));
}

/** One JSON text as a framed line: the text, a tab, `#`, its CRC32 and a newline. Shared with the agent ledger. */
export function frameJsonLine(text: string): Buffer {
	const json = Buffer.from(text, "utf8");
	return Buffer.concat([json, Buffer.from(`\t#${crc32(json)}\n`)]);
}

/** The JSON bytes of one framed line without its newline, or null when its checksum suffix is missing or wrong. */
export function unframeLine(line: Buffer): Buffer | null {
	const json = line.subarray(0, -10);
	return line.toString("latin1", json.length) === `\t#${crc32(json)}` ? json : null;
}

/**
 * The exact JSON text of records this process already accepted through `readTelemetryRecord`, as its writer or as a
 * reader. Schema validation costs one to five milliseconds a record, and every journal this process writes is read
 * back by the same process (the live fold, run usage, seal checks), as a resumed session's journal is read by several
 * cold readers (the reopened segment and its seal check, context snapshots, prompt compiles), so a line whose text is
 * byte-identical to one accepted here reads without validating again. The verdict is a function of the text alone;
 * any other text, including an edit of an accepted line, takes the full check. The JSON round trip keeps an accepted
 * record accepted: the schemas hold only JSON types and finite numbers.
 */
const acceptedLines = new Set<string>();
let acceptedChars = 0;
// About 1300 records at the ~760 characters a record measures, process-wide and held for the process's life: at
// most 1 MB of one-byte strings, 2 MB if a record carries non-Latin-1 text. Readers re-read recent lines (the live
// fold right after a batch, run usage at a turn's end), so older lines falling out only costs a full check.
const ACCEPTED_CHARS_MAX = 1024 * 1024;

/** Encode a record `readTelemetryRecord` has just accepted, and remember its text for this process's readers. */
export function encodeAcceptedTelemetryLine(record: TelemetryRecord): Buffer {
	const text = JSON.stringify(record);
	rememberAccepted(text);
	return frameJsonLine(text);
}

function rememberAccepted(text: string): void {
	if (acceptedLines.has(text) || text.length > ACCEPTED_CHARS_MAX) return;
	acceptedLines.add(text);
	acceptedChars += text.length;
	for (const oldest of acceptedLines) {
		if (acceptedChars <= ACCEPTED_CHARS_MAX) break;
		acceptedLines.delete(oldest);
		acceptedChars -= oldest.length;
	}
}

function readTelemetryLine(text: string): RecordRead {
	if (acceptedLines.has(text)) return { kind: "record", record: JSON.parse(text) as TelemetryRecord };
	const read = readTelemetryRecord(JSON.parse(text));
	if (read.kind === "record") rememberAccepted(text);
	return read;
}

export interface SegmentScan {
	rows: RecordRead[];
	/** Last complete physical line, including future records the reader cannot interpret. */
	validBytes: number;
	tornTailBytes: number;
	/** First damaged interior line; it never truncates valid later records, which the scan keeps reading. */
	corruptOffset: number | null;
}

/** A `SegmentScan` with one row per complete line, in order; a line the scan left unparsed is a null row. */
export interface SegmentLineScan extends Omit<SegmentScan, "rows"> {
	rows: Array<RecordRead | null>;
}

const BACKSLASH = 0x5c;
const SEGMENT_OPEN = "segment.open";

/** Pure scan: only the adjudicated writer may repair a tail; read-only queries never mutate (#434). */
export function scanTelemetrySegment(bytes: Buffer): SegmentScan {
	return runWhole(scanTelemetrySegmentParts(bytes));
}

/** `scanTelemetrySegment` for a reader that shares its thread: it yields after every `SCAN_PART_BYTES` it read. */
export function scanTelemetrySegmentParts(bytes: Buffer): Parts<SegmentScan> {
	// Without `wanted` the scan never pushes a null row.
	return scanSegment(bytes) as Parts<SegmentScan>;
}

/**
 * `scanTelemetrySegment` for a reader that decodes only some records and keeps each line's place: a line it leaves
 * unparsed is a null row where its record would be, so `rows[n]` is line `n + 1` for a reader that walks the bytes
 * line by line. `wanted` names strings the wanted lines hold: their kinds, or an id their context names. A checksummed
 * line that holds no backslash, no wanted string and no `segment.open` is left unparsed: without a backslash JSON can
 * spell no key or value through an escape, so such a line is neither a header nor a wanted record. The checksum runs
 * first, so everything but those rows is as an unfiltered scan's.
 */
export function scanTelemetrySegmentLines(bytes: Buffer, wanted: readonly string[]): SegmentLineScan {
	return runWhole(scanSegment(bytes, wanted));
}

/**
 * The rows of every header and of every line holding one of `wanted`, in order, found by searching the bytes instead of
 * walking the lines: a journal is megabytes, and a reader after one kind needs a few of its lines. The lines between are
 * neither checksummed nor counted, so this is for a reader of records alone, and it finds a kind as this product's
 * writers spell it, never one written through a JSON escape. A row it returns passed the checks an unfiltered scan's does.
 */
export function* seekTelemetryRows(bytes: Buffer, wanted: readonly string[]): Parts<RecordRead[]> {
	const rows: RecordRead[] = [];
	const needles = [SEGMENT_OPEN, ...wanted];
	const next = needles.map(() => -1);
	let offset = 0;
	for (;;) {
		for (const [index, needle] of needles.entries()) {
			if ((next[index] as number) >= offset) continue;
			const found = bytes.indexOf(needle, offset);
			next[index] = found < 0 ? Number.POSITIVE_INFINITY : found;
			yield;
		}
		const at = Math.min(...next);
		// A line without its newline is still being written, or was torn: not a record.
		const newline = at === Number.POSITIVE_INFINITY ? -1 : bytes.indexOf(0x0a, at);
		if (newline < 0) return rows;
		const json = unframeLine(bytes.subarray(bytes.lastIndexOf(0x0a, at) + 1, newline));
		rows.push(json === null ? { kind: "damaged" } : readFramedJson(json));
		offset = newline + 1;
	}
}

/** The newest record that `accept` takes among the lines holding `wanted`, searched from the end of the bytes back. */
export function newestTelemetryRecord<T>(
	bytes: Buffer,
	wanted: string,
	accept: (record: TelemetryRecord) => T | null,
): T | null {
	for (let end = bytes.lastIndexOf(0x0a); end > 0; ) {
		const at = bytes.lastIndexOf(wanted, end);
		if (at < 0) return null;
		const start = bytes.lastIndexOf(0x0a, at) + 1;
		const json = unframeLine(bytes.subarray(start, bytes.indexOf(0x0a, at)));
		const row = json === null ? null : readFramedJson(json);
		const taken = row?.kind === "record" ? accept(row.record) : null;
		if (taken !== null) return taken;
		end = start - 1;
	}
	return null;
}

function readFramedJson(json: Buffer): RecordRead {
	try {
		return readTelemetryLine(json.toString("utf8"));
	} catch {
		// A complete checksummed but invalid JSON record is skipped and counted, never truncated (#434).
		return { kind: "skipped", reason: "invalid-record" };
	}
}

/** About 40 records, one to three milliseconds of schema checks. */
const SCAN_PART_BYTES = 32 * 1024;

function* scanSegment(bytes: Buffer, wanted?: readonly string[]): Parts<SegmentLineScan> {
	const result: SegmentLineScan = { rows: [], validBytes: 0, tornTailBytes: 0, corruptOffset: null };
	let offset = 0;
	let part = SCAN_PART_BYTES;
	while (offset < bytes.length) {
		if (offset >= part) {
			yield;
			part = offset + SCAN_PART_BYTES;
		}
		const newline = bytes.indexOf(0x0a, offset);
		if (newline < 0) {
			result.tornTailBytes = bytes.length - offset;
			break;
		}
		const json = unframeLine(bytes.subarray(offset, newline));
		if (json === null) {
			if (newline === bytes.length - 1) {
				result.tornTailBytes = bytes.length - offset;
				break;
			}
			// A damaged interior line is one unknown row; the scan resyncs at its newline and keeps later records.
			result.corruptOffset ??= offset;
			result.rows.push({ kind: "damaged" });
			offset = newline + 1;
			result.validBytes = offset;
			continue;
		}
		// Byte search equals text search here: UTF-8 never encodes an ASCII character inside a multi-byte sequence. A
		// wanted line's kind sits near its start, so testing the kinds first keeps the search short on lines parsed anyway.
		if (
			wanted !== undefined &&
			!wanted.some((kind) => json.includes(kind)) &&
			!json.includes(SEGMENT_OPEN) &&
			!json.includes(BACKSLASH)
		) {
			result.rows.push(null);
		} else result.rows.push(readFramedJson(json));
		offset = newline + 1;
		result.validBytes = offset;
	}
	return result;
}

/**
 * A scope's journal hash chain (#434): `head_n = sha256(head_{n-1} || line_n)` over the raw 32-byte previous head and
 * the exact bytes of each framed line, CRC suffix included and newline excluded. The empty chain has no head, so
 * `head_0` is the sha256 of the first segment header line. `lines` counts every chained line, headers included.
 */
export interface TelemetryChain {
	head: Buffer | null;
	lines: number;
}

export const EMPTY_TELEMETRY_CHAIN: TelemetryChain = Object.freeze({ head: null, lines: 0 });

/** Extend a chain by one framed line, with or without its trailing newline. */
export function chainTelemetryLine(chain: TelemetryChain, line: Uint8Array): TelemetryChain {
	const body = line.length > 0 && line[line.length - 1] === 0x0a ? line.subarray(0, -1) : line;
	const hash = createHash("sha256");
	if (chain.head) hash.update(chain.head);
	return { head: hash.update(body).digest(), lines: chain.lines + 1 };
}

/** Extend a chain by every complete line in `bytes`; a trailing partial line is not chained. */
export function chainTelemetryBytes(chain: TelemetryChain, bytes: Buffer): TelemetryChain {
	let next = chain;
	let offset = 0;
	while (offset < bytes.length) {
		const newline = bytes.indexOf(0x0a, offset);
		if (newline < 0) break;
		next = chainTelemetryLine(next, bytes.subarray(offset, newline));
		offset = newline + 1;
	}
	return next;
}

export function telemetryChainHead(chain: TelemetryChain): string | null {
	return chain.head ? chain.head.toString("hex") : null;
}
