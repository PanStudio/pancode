// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The agent ledger's one writer (spec 7.1, 7.2). It is owned by the process that owns the session (or the fleet root),
 * and that ownership is the caller's `owned` probe. Inside the ledger the writer adds a generation, the epoch: the first
 * batch a writer lands opens a new segment whose header carries the last epoch plus one. Every batch is written under
 * the ledger lock and only while the probe holds and no segment newer than the writer's own exists, so a writer
 * displaced by a forced release or a second owner is fenced and writes nothing more.
 *
 * Best effort (D17): `append` stamps the entry, queues it and returns it, which is the acknowledgment. The batch is
 * written and fsynced on the next macrotask. A failed write turns the store `failed`; nothing is dropped silently, and
 * every later append and flush throws.
 */
import { closeSync, fsyncSync, openSync, truncateSync, unlinkSync, writeSync } from "node:fs";
import { canonicalJsonStrict } from "../../core/canonical-json.js";
import type { FlowRestrictionSet } from "../../core/flow-restrictions.js";
import { makeDirectorySync } from "../../core/make-directory.js";
import { withStateFileLockSection } from "../../core/state-file-lock.js";
import { checkRecordSchema } from "../../core/telemetry/record-check.js";
import type { LedgerEntry } from "../../lib/worker-wire/agentives.js";
import { LEDGER_ENTRY_MAX_BYTES, parseLedgerEntry } from "../../lib/worker-wire/agentives.js";
import {
	MAIL_LINE_MAX_BYTES,
	type MailLine,
	type MailRecord,
	MailRecordSchema,
	wellFormedMailRecord,
} from "./mail-lines.js";
import type { FlowLine, LedgerScan, SegmentHeader } from "./segment.js";
import {
	encodeLedgerLine,
	FLOW_SET_MAX_BYTES,
	flowSetDigest,
	ledgerDir,
	lineHash,
	listSegments,
	SEGMENT_MAX_BYTES,
	scanLedger,
	segmentPath,
} from "./segment.js";
import { workspaceKeyOf } from "./workspace.js";

/** `read-only`: the chain is damaged, entries before the damage stay readable. */
export type LedgerStoreState = "open" | "read-only" | "fenced" | "failed" | "closed";

export class AgentLedgerError extends Error {
	constructor(
		readonly code: "refused" | Exclude<LedgerStoreState, "open">,
		message: string,
	) {
		super(message);
		this.name = "AgentLedgerError";
	}
}

/** What the views read: one ledger's entries in seq order and the flow sets they cite. */
export interface LedgerSource {
	readonly ledger: string;
	readonly workspace?: string | undefined;
	readonly epoch: number;
	readonly entries: readonly LedgerEntry[];
	readonly flows: ReadonlyMap<string, FlowRestrictionSet>;
}

/** An entry before the writer stamps it. A restricted entry names its set; the store holds the set once and cites it. */
type LedgerEntryDraft = Omit<LedgerEntry, "v" | "seq" | "id" | "at" | "epoch" | "prev" | "flow"> & {
	flowSet?: FlowRestrictionSet;
};

export interface LedgerStoreOptions {
	ledger: string;
	/** True while the caller still owns the session or fleet root the ledger belongs to. False fences the writer. */
	owned: () => boolean;
	root?: string;
	workspace?: string;
	now?: () => Date;
}

interface PendingLine {
	segment: number;
	bytes: Buffer;
}

/** Open the writer: scan under the ledger lock and cut a torn tail. A damaged chain opens `read-only`. */
export function openLedgerStore(options: LedgerStoreOptions): Promise<LedgerStore> {
	const dir = ledgerDir(options.ledger, options.root);
	return withStateFileLockSection(dir, () => {
		const scan = scanLedger(options.ledger, dir);
		const owned = options.owned();
		if (scan.damage === null && scan.torn !== null && owned) cutTornTail(dir, scan);
		const state: LedgerStoreState = scan.damage !== null ? "read-only" : owned ? "open" : "fenced";
		return new LedgerStore(dir, scan, state, options);
	});
}

/** Another process's read of a ledger: whole lines only, never a repair. */
export function readAgentLedgerFiles(ledger: string, root?: string): LedgerScan {
	return scanLedger(ledger, ledgerDir(ledger, root));
}

function cutTornTail(dir: string, scan: LedgerScan): void {
	const torn = scan.torn;
	if (torn === null) return;
	if (torn.headerless) {
		unlinkSync(segmentPath(dir, torn.segment));
		scan.segments.pop();
	} else {
		truncateSync(segmentPath(dir, torn.segment), torn.keep);
	}
	scan.torn = null;
}

export class LedgerStore implements LedgerSource {
	readonly ledger: string;
	readonly epoch: number;
	readonly damage: string | null;
	private workspaceKey: string | undefined;
	private workspaceHeaderPending = false;
	private readonly flowSets: Map<string, FlowRestrictionSet>;
	private readonly log: LedgerEntry[];
	private readonly mailLog: MailLine[];
	private readonly owned: () => boolean;
	private readonly now: () => Date;
	private current: LedgerStoreState;
	private failure: string | null = null;
	/** The newest segment on disk as this writer last left it; a different one means another writer moved in. */
	private diskNewest: number;
	/** The segment this writer appends to; 0 until its first append claims the epoch. */
	private segment = 0;
	private segmentBytes = 0;
	private head: string | null;
	private pending: PendingLine[] = [];
	private flushScheduled = false;
	private flushTail: Promise<void> = Promise.resolve();

	constructor(
		private readonly dir: string,
		scan: LedgerScan,
		state: LedgerStoreState,
		options: LedgerStoreOptions,
	) {
		this.ledger = scan.ledger;
		this.epoch = state === "open" ? scan.epoch + 1 : scan.epoch;
		this.damage = scan.damage;
		this.workspaceKey = scan.workspace ?? workspaceKeyOf(options.workspace) ?? undefined;
		this.flowSets = scan.flows;
		this.log = scan.entries;
		this.mailLog = scan.mail;
		this.head = scan.head;
		this.diskNewest = scan.segments.at(-1) ?? 0;
		this.current = state;
		this.owned = options.owned;
		this.now = options.now ?? (() => new Date());
	}

	get state(): LedgerStoreState {
		return this.current;
	}

	/** Whether this writer appended: until then it owns nothing, and another process may be the one that writes. */
	get appended(): boolean {
		return this.segment > 0;
	}

	get workspace(): string | undefined {
		return this.workspaceKey;
	}

	/** Bind the canonical workspace key once known, when not already set. */
	bindWorkspace(cwd: string): void {
		if (this.workspaceKey !== undefined) return;
		const resolved = workspaceKeyOf(cwd);
		if (resolved === null) return;
		this.workspaceKey = resolved;
		if (this.segment > 0) this.workspaceHeaderPending = true;
	}

	get entries(): readonly LedgerEntry[] {
		return this.log;
	}

	get flows(): ReadonlyMap<string, FlowRestrictionSet> {
		return this.flowSets;
	}

	get mail(): readonly MailLine[] {
		return this.mailLog;
	}

	get seq(): number {
		return this.log.length === 0 ? 0 : (this.log.at(-1) as LedgerEntry).seq;
	}

	/** Stamp, queue and return one entry. The return is the acknowledgment; the write follows on the next macrotask. */
	append(draft: LedgerEntryDraft): LedgerEntry {
		this.assertWritable();
		const { flowSet, ...fields } = draft;
		const flow = flowSet === undefined ? undefined : this.flowDigest(flowSet);
		const at = this.now().toISOString();
		const seq = this.seq + 1;
		const entry: LedgerEntry = {
			...fields,
			v: 1,
			seq,
			id: `e${seq}`,
			at,
			epoch: this.epoch,
			...(flow === undefined ? {} : { flow }),
			prev: "0".repeat(64),
		};
		const size = this.checkEntry(entry);
		if (this.segment === 0 || this.workspaceHeaderPending || this.segmentBytes + size > SEGMENT_MAX_BYTES)
			this.queueHeader(at);
		if (flow !== undefined && flowSet !== undefined && !this.flowSets.has(flow)) {
			this.flowSets.set(flow, flowSet);
			this.queueLine({ t: "flow", digest: flow, set: flowSet, prev: this.head as string } satisfies FlowLine);
		}
		entry.prev = this.head as string;
		this.queueLine(entry);
		this.log.push(entry);
		this.scheduleFlush();
		return entry;
	}

	/** Stamp, queue and return one mail line; written on the same chain and flush as entries. */
	appendMail(rec: MailRecord): MailLine {
		this.assertWritable();
		const kind = rec.kind;
		if (!checkRecordSchema(MailRecordSchema, rec, 1) || !wellFormedMailRecord(rec))
			throw new AgentLedgerError("refused", `mail ${kind} record does not match the mail line schema`);
		const at = this.now().toISOString();
		const line: MailLine = { t: "mail", v: 1, n: this.mailLog.length + 1, at, epoch: this.epoch, rec, prev: "" };
		const size = encodeLedgerLine({ ...line, prev: "0".repeat(64) }).length;
		if (size > MAIL_LINE_MAX_BYTES)
			throw new AgentLedgerError("refused", `mail ${rec.kind} line is ${size} bytes, over ${MAIL_LINE_MAX_BYTES}`);
		if (this.segment === 0 || this.workspaceHeaderPending || this.segmentBytes + size > SEGMENT_MAX_BYTES)
			this.queueHeader(at);
		line.prev = this.head as string;
		this.queueLine(line);
		this.mailLog.push(line);
		this.scheduleFlush();
		return line;
	}

	/** Write what is queued and fsync it. Rejects when the batch could not be written, or the store already failed. */
	flush(): Promise<void> {
		const run = this.flushTail.then(() => this.writePending());
		this.flushTail = run.catch(() => undefined);
		return run;
	}

	async close(): Promise<void> {
		await this.flush();
		if (this.current === "open") this.current = "closed";
	}

	/** Throws the store's state error unless it takes appends. */
	assertWritable(): void {
		if (this.current === "open") return;
		throw this.stateError();
	}

	private stateError(): AgentLedgerError {
		const state = this.current === "open" ? "failed" : this.current;
		const why = {
			"read-only": `its chain is damaged (${this.damage ?? "unknown"})`,
			fenced: "another owner holds it",
			failed: `a write failed (${this.failure ?? "unknown"})`,
			closed: "it is closed",
		}[state];
		return new AgentLedgerError(state, `agent ledger ${this.ledger} takes no appends: ${why}`);
	}

	private flowDigest(set: FlowRestrictionSet): string {
		const bytes = Buffer.byteLength(canonicalJsonStrict(set));
		if (bytes > FLOW_SET_MAX_BYTES) {
			throw new AgentLedgerError("refused", `flow restriction set is ${bytes} bytes, over ${FLOW_SET_MAX_BYTES}`);
		}
		return flowSetDigest(set);
	}

	private checkEntry(entry: LedgerEntry): number {
		if (parseLedgerEntry(entry) === null) {
			throw new AgentLedgerError("refused", `${entry.body.kind} entry does not match the agent ledger entry schema`);
		}
		const size = encodeLedgerLine(entry).length;
		if (size > LEDGER_ENTRY_MAX_BYTES) {
			throw new AgentLedgerError("refused", `${entry.body.kind} entry is ${size} bytes, over ${LEDGER_ENTRY_MAX_BYTES}`);
		}
		return size;
	}

	private queueHeader(at: string): void {
		this.workspaceHeaderPending = false;
		this.segment = this.segment === 0 ? this.diskNewest + 1 : this.segment + 1;
		this.segmentBytes = 0;
		const header: SegmentHeader = {
			t: "segment",
			v: 1,
			ledger: this.ledger,
			segment: this.segment,
			epoch: this.epoch,
			prev: this.head,
			at,
			...(this.workspaceKey === undefined ? {} : { workspace: this.workspaceKey }),
		};
		this.queueLine(header);
	}

	private queueLine(value: SegmentHeader | FlowLine | LedgerEntry | MailLine): void {
		const bytes = encodeLedgerLine(value);
		this.pending.push({ segment: this.segment, bytes });
		this.head = lineHash(bytes);
		this.segmentBytes += bytes.length;
	}

	private scheduleFlush(): void {
		if (this.flushScheduled) return;
		this.flushScheduled = true;
		setImmediate(() => {
			this.flushScheduled = false;
			this.flush().catch(() => undefined);
		});
	}

	private async writePending(): Promise<void> {
		if (this.pending.length === 0) {
			if (this.current === "fenced" || this.current === "failed") throw this.stateError();
			return;
		}
		const batch = this.pending.splice(0);
		try {
			await withStateFileLockSection(this.dir, () => this.writeBatch(batch));
		} catch (err) {
			if (this.current === "open") {
				this.current = "failed";
				this.failure = err instanceof Error ? err.message : String(err);
			}
			throw err instanceof AgentLedgerError ? err : this.stateError();
		}
	}

	private writeBatch(batch: readonly PendingLine[]): void {
		const newest = listSegments(this.dir).at(-1) ?? 0;
		if (!this.owned() || newest !== this.diskNewest) {
			this.current = "fenced";
			throw this.stateError();
		}
		makeDirectorySync(this.dir);
		let created = false;
		for (const segment of new Set(batch.map((line) => line.segment))) {
			created ||= segment > this.diskNewest;
			appendSynced(
				segmentPath(this.dir, segment),
				batch.filter((line) => line.segment === segment).map((line) => line.bytes),
			);
			this.diskNewest = Math.max(this.diskNewest, segment);
		}
		if (created) fsyncPath(this.dir);
	}
}

function appendSynced(path: string, lines: readonly Buffer[]): void {
	const fd = openSync(path, "a");
	try {
		const bytes = Buffer.concat(lines);
		let written = 0;
		while (written < bytes.length) written += writeSync(fd, bytes, written);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function fsyncPath(path: string): void {
	const fd = openSync(path, "r");
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}
