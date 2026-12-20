// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The agent ledger's files (spec 7.1): `<state>/agentives/<ledgerId>/<n>.seg`, each a run of framed canonical JSON lines
 * (the telemetry framing, `json\t#crc32\n`). A segment opens with a header naming the ledger, its number, its epoch and
 * the head of the segment before it; every later line carries `prev`, the sha256 of the previous line's framed bytes.
 * A flow line holds one restriction set, cited by digest from the entries after it.
 *
 * The scan here only reads. It names the first damage and keeps every entry before it; repairing a torn tail is the
 * writer's job, under the ledger lock.
 */
import { createHash } from "node:crypto";
import { type Dirent, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { canonicalJsonStrict } from "../../core/canonical-json.js";
import type { FlowRestrictionSet } from "../../core/flow-restrictions.js";
import { isFlowRestrictionSet } from "../../core/flow-restrictions.js";
import { checkRecordSchema } from "../../core/telemetry/record-check.js";
import { frameJsonLine, unframeLine } from "../../core/telemetry/segment.js";
import { pancodeStateDir } from "../../core/xdg.js";
import type { LedgerEntry } from "../../lib/worker-wire/agentives.js";
import { parseLedgerEntry } from "../../lib/worker-wire/agentives.js";
import { type MailLine, MailRecordSchema, wellFormedMailRecord } from "./mail-lines.js";

/** A segment past this size is closed and the next append opens the next one, in the same epoch. */
export const SEGMENT_MAX_BYTES = 4 * 1024 * 1024;
/** One restriction set's canonical bytes; the old store's cap. */
export const FLOW_SET_MAX_BYTES = 12_000;

export interface SegmentHeader {
	t: "segment";
	v: 1;
	ledger: string;
	segment: number;
	epoch: number;
	prev: string | null;
	at: string;
	workspace?: string;
}

export interface FlowLine {
	t: "flow";
	digest: string;
	set: FlowRestrictionSet;
	prev: string;
}

const LEDGER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SEGMENT_FILE = /^(\d{6})\.seg$/;

export function agentivesRoot(): string {
	return join(pancodeStateDir(), "agentives");
}

/** The ledger's directory. The id is a session id or fleet root id and never a path. */
export function ledgerDir(ledger: string, root: string = agentivesRoot()): string {
	if (!LEDGER_ID.test(ledger)) throw new Error(`agent ledger id ${JSON.stringify(ledger)} is not a ledger id`);
	return join(root, ledger);
}

/** Valid ledger ids present under `root`. Missing root has none. */
export function listLedgerIds(root: string = agentivesRoot()): string[] {
	let entries: Dirent[];
	try {
		entries = readdirSync(root, { withFileTypes: true });
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw err;
	}
	return entries
		.filter((entry) => entry.isDirectory() && LEDGER_ID.test(entry.name))
		.map((entry) => entry.name)
		.sort();
}

export function segmentPath(dir: string, segment: number): string {
	return join(dir, `${String(segment).padStart(6, "0")}.seg`);
}

/** The segment numbers present, ascending. A missing directory has none. */
export function listSegments(dir: string): number[] {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw err;
	}
	return names
		.map((name) => SEGMENT_FILE.exec(name)?.[1])
		.filter((n): n is string => n !== undefined)
		.map(Number)
		.sort((a, b) => a - b);
}

/** Appends need not touch the directory; replacement can keep both size and mtime (#25). */
export function ledgerFilesVersion(dir: string): string {
	return listSegments(dir)
		.map((segment) => {
			const stat = statSync(segmentPath(dir, segment), { bigint: true });
			return `${segment}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
		})
		.join("/");
}

export function encodeLedgerLine(value: SegmentHeader | FlowLine | LedgerEntry | MailLine): Buffer {
	return frameJsonLine(canonicalJsonStrict(value));
}

/** The chain link to a framed line: sha256 of its bytes, newline excluded. */
export function lineHash(framed: Buffer): string {
	return createHash("sha256")
		.update(framed.subarray(0, framed.length - 1))
		.digest("hex");
}

export function flowSetDigest(set: FlowRestrictionSet): string {
	return createHash("sha256").update(canonicalJsonStrict(set)).digest("hex");
}

export interface LedgerScan {
	ledger: string;
	workspace?: string;
	segments: number[];
	/** The newest header's epoch; 0 for a ledger never written. */
	epoch: number;
	/** The hash of the last good line, the next line's `prev`. */
	head: string | null;
	seq: number;
	entries: LedgerEntry[];
	flows: Map<string, FlowRestrictionSet>;
	/** The session's cross-session mail lines (`mail-lines.ts`), in order; no collective fold reads them. */
	mail: MailLine[];
	/** The first damage, named; null for a whole chain. A torn tail is not damage. */
	damage: string | null;
	/** The newest segment's torn tail: the good bytes to keep, and whether not even its header is whole. */
	torn: { segment: number; keep: number; headerless: boolean } | null;
}

interface ScanCursor {
	scan: LedgerScan;
	segment: number;
	segmentEpoch: number;
	newest: boolean;
}

/** Read every segment of one ledger and check its chain. Never writes. */
export function scanLedger(ledger: string, dir: string): LedgerScan {
	const segments = listSegments(dir);
	const scan: LedgerScan = {
		ledger,
		segments,
		epoch: 0,
		head: null,
		seq: 0,
		entries: [],
		flows: new Map(),
		mail: [],
		damage: null,
		torn: null,
	};
	for (const [index, segment] of segments.entries()) {
		if (segment !== index + 1) {
			scan.damage = `segment ${index + 1} is missing`;
			break;
		}
		const cursor: ScanCursor = { scan, segment, segmentEpoch: 0, newest: index === segments.length - 1 };
		scanSegment(cursor, readFileSync(segmentPath(dir, segment)));
		if (scan.damage !== null) break;
	}
	return scan;
}

function scanSegment(cursor: ScanCursor, bytes: Buffer): void {
	const { scan } = cursor;
	let offset = 0;
	while (offset < bytes.length) {
		const newline = bytes.indexOf(0x0a, offset);
		const json = newline === -1 ? null : unframeLine(bytes.subarray(offset, newline));
		if (json === null) {
			if (cursor.newest && (newline === -1 || newline === bytes.length - 1)) {
				scan.torn = { segment: cursor.segment, keep: offset, headerless: cursor.segmentEpoch === 0 };
			} else {
				scan.damage = `segment ${cursor.segment} byte ${offset}: checksum mismatch`;
			}
			break;
		}
		const problem = admitLine(cursor, json, bytes.subarray(offset, newline + 1));
		if (problem !== null) {
			scan.damage = `segment ${cursor.segment} byte ${offset}: ${problem}`;
			break;
		}
		offset = newline + 1;
	}
	if (scan.damage !== null || cursor.segmentEpoch !== 0 || scan.torn !== null) return;
	if (cursor.newest) scan.torn = { segment: cursor.segment, keep: 0, headerless: true };
	else scan.damage = `segment ${cursor.segment} has no header`;
}

function admitLine(cursor: ScanCursor, json: Buffer, framed: Buffer): string | null {
	let value: unknown;
	try {
		value = JSON.parse(json.toString("utf8"));
	} catch {
		return "not JSON";
	}
	if (value === null || typeof value !== "object") return "not a ledger line";
	const line = value as Record<string, unknown>;
	const problem = cursor.segmentEpoch === 0 ? admitHeader(cursor, line) : admitBodyLine(cursor, line);
	if (problem === null) cursor.scan.head = lineHash(framed);
	return problem;
}

function admitHeader(cursor: ScanCursor, header: Record<string, unknown>): string | null {
	const { scan } = cursor;
	if (header.t !== "segment" || header.v !== 1) return "a segment must open with its header";
	if (header.ledger !== scan.ledger) return `header names ledger ${String(header.ledger)}`;
	if (header.segment !== cursor.segment) return `header names segment ${String(header.segment)}`;
	const epoch = header.epoch;
	if (typeof epoch !== "number" || !Number.isInteger(epoch) || epoch < Math.max(1, scan.epoch)) {
		return `header epoch ${String(epoch)} goes back from ${scan.epoch}`;
	}
	if (header.prev !== scan.head) return "header does not chain to the previous segment's head";
	if (header.workspace !== undefined) {
		if (typeof header.workspace !== "string" || header.workspace.length === 0 || header.workspace.length > 1024) {
			return "header workspace must be a bounded non-empty string";
		}
		scan.workspace = header.workspace;
	}
	cursor.segmentEpoch = epoch;
	scan.epoch = epoch;
	return null;
}

function admitBodyLine(cursor: ScanCursor, line: Record<string, unknown>): string | null {
	const { scan } = cursor;
	if (line.prev !== scan.head) return "line does not chain to the one before";
	if (line.t === "flow") {
		const { digest, set } = line;
		if (typeof digest !== "string" || !isFlowRestrictionSet(set) || flowSetDigest(set) !== digest) {
			return "flow set does not match its digest";
		}
		scan.flows.set(digest, set);
		return null;
	}
	if (line.t === "mail") return admitMailLine(cursor, line);
	const entry = parseLedgerEntry(line);
	if (entry === null) return "not an agent ledger entry";
	if (entry.seq !== scan.seq + 1) return `entry seq ${entry.seq} follows ${scan.seq}`;
	if (entry.epoch !== cursor.segmentEpoch)
		return `entry epoch ${entry.epoch} in a segment of epoch ${cursor.segmentEpoch}`;
	if (entry.flow !== undefined && !scan.flows.has(entry.flow))
		return `entry cites flow set ${entry.flow} it does not hold`;
	scan.seq = entry.seq;
	scan.entries.push(entry);
	return null;
}

function admitMailLine(cursor: ScanCursor, line: Record<string, unknown>): string | null {
	const { scan } = cursor;
	const { n, at, epoch, rec, v } = line;
	if (v !== 1 || typeof at !== "string" || !checkRecordSchema(MailRecordSchema, rec, 1) || !wellFormedMailRecord(rec))
		return "not a mail line";
	if (n !== scan.mail.length + 1) return `mail line ${String(n)} follows ${scan.mail.length}`;
	if (epoch !== cursor.segmentEpoch)
		return `mail line epoch ${String(epoch)} in a segment of epoch ${cursor.segmentEpoch}`;
	scan.mail.push(line as unknown as MailLine);
	return null;
}
