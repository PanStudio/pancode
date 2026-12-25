// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { lstatSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { assertSafeId } from "../../core/safe-id.js";
import {
	listStateDirectory,
	listStateDirectorySync,
	readStateFile,
	readStateFileSync,
	statStatePath,
	statStatePathSync,
	withinStateRoot,
	withinStateRootAsync,
} from "../../core/state-boundary.js";
import type { TelemetryRecord } from "../../core/telemetry/envelope.js";
import {
	isTelemetryJournalFile,
	telemetryJournalPath,
	telemetryProcessDirectory,
	telemetryProcessesDirectory,
	telemetryRunDirectory,
	telemetryRunsDirectory,
	telemetrySessionDirectory,
	telemetrySessionsDirectory,
} from "../../core/telemetry/paths.js";
import type { ObjectRef } from "../../core/telemetry/schemas.js";
import { isRecord } from "../../core/type-guards.js";
import type { CallJournalRead, JournalPosition } from "./call-journal.js";
import { readCallJournal, readCallJournalSync } from "./call-journal.js";
import { readTelemetryObjectSync } from "./objects.js";
import type { JournalSource, ProcessIdentity, SessionSource } from "./read-model-sources.js";
import {
	journalSourceFromRead,
	sessionAccountQuotaWindow,
	spanRecords,
	withSettledCalls,
} from "./read-model-sources.js";
import type { TelemetryScopeFiles } from "./seal.js";
import { readTelemetryScopeFiles, readTelemetryScopeFilesSync } from "./seal.js";

/**
 * Cold-path loader for the telemetry read model (#434 §11): a session's own journal, the run journals it referenced,
 * and its fork ancestors. Session spend is whole-session: every branch the account paid for counts. A fork child's
 * journal holds only its own calls, so its parent's calls are left to the parent's own fold. The journals are the
 * only source; a session or run without one reads as not measured.
 *
 * The loader is one generator over its file reads, run synchronously for the CLI and asynchronously for the live
 * model's seed, so the seed and `pancode telemetry` cannot read a session two different ways.
 */

const MAX_LINEAGE = 32;

type Io =
	| { op: "journal"; directory: string; wanted?: readonly string[] }
	| { op: "text"; path: string }
	| { op: "list"; path: string }
	| { op: "exists"; path: string }
	| { op: "mtime"; path: string }
	| { op: "writtenSince"; paths: readonly string[]; since: number }
	| { op: "scope"; directory: string }
	| { op: "object"; directory: string; ref: ObjectRef };
type Load<T> = Generator<Io, T, unknown>;
/** Where the live model's seed cuts a journal directory it also follows; the CLI passes none and reads every byte. */
export type JournalCut = (directory: string) => JournalPosition | undefined;

/**
 * `wanted` names the only record kinds the caller reads from `records`; the asynchronous read skips decoding lines that
 * cannot be one (`readCallJournal`). The synchronous read keeps its incremental cache, which other readers share whole.
 */
function* journal(directory: string, wanted?: readonly string[]): Load<CallJournalRead> {
	return (yield { op: "journal", directory, ...(wanted !== undefined ? { wanted } : {}) }) as CallJournalRead;
}
/** Null when the file cannot be read for any reason. */
function* text(path: string): Load<string | null> {
	return (yield { op: "text", path }) as string | null;
}
/** Null when the directory cannot be listed. */
function* list(path: string): Load<string[] | null> {
	return (yield { op: "list", path }) as string[] | null;
}
function* exists(path: string): Load<boolean> {
	return (yield { op: "exists", path }) as boolean;
}
/** Last write time in epoch ms; null when the file cannot be stat'ed. */
function* mtime(path: string): Load<number | null> {
	return (yield { op: "mtime", path }) as number | null;
}

/**
 * The regular files, never symlinks, last written at or after `since`, stat'ed together. A filter only: it can skip
 * a path but never admits one, so it takes a plain lstat and leaves the state boundary to the read that follows.
 */
function* writtenSince(paths: readonly string[], since: number): Load<ReadonlySet<string>> {
	return (yield { op: "writtenSince", paths, since }) as ReadonlySet<string>;
}

/** A scope directory's files for its seal verdict; null when the directory cannot be read. */
function* scopeFiles(directory: string): Load<TelemetryScopeFiles | null> {
	return (yield { op: "scope", directory }) as TelemetryScopeFiles | null;
}

/** One verified retained object from a scope's object store; null when missing, commitment-only or corrupt. */
function* scopeObject(directory: string, ref: ObjectRef): Load<unknown> {
	return yield { op: "object", directory, ref };
}

const EMPTY_READ: CallJournalRead = { records: [], skipped: 0, damaged: 0 };

/**
 * Every file this loader opens goes through the state boundary (`core/state-boundary.ts`): a path that is a symlink
 * or resolves outside the state root reads as absent, so no listing, presence check or scope read can serve a foreign
 * tree as this host's telemetry (#434).
 */
function performSync(stateDir: string, io: Io): unknown {
	switch (io.op) {
		case "scope":
			if (!withinStateRoot(stateDir, io.directory)) return null;
			try {
				return readTelemetryScopeFilesSync(io.directory);
			} catch {
				// No readable scope: the run DTO reports no seal verdict rather than a failed one.
				return null;
			}
		case "object":
			if (!withinStateRoot(stateDir, io.directory)) return null;
			try {
				const read = readTelemetryObjectSync(io.directory, io.ref);
				return read.kind === "resolved" ? read.value : null;
			} catch {
				// A corrupt or unreadable retained object cannot attribute a run; callers treat it as absent.
				return null;
			}
		case "journal":
			return withinStateRoot(stateDir, io.directory) ? readCallJournalSync(io.directory) : { ...EMPTY_READ };
		case "text":
			try {
				return readStateFileSync(stateDir, io.path).toString("utf8");
			} catch {
				// Every caller treats an unreadable file as an absent one.
				return null;
			}
		case "list":
			try {
				return listStateDirectorySync(stateDir, io.path);
			} catch {
				// No directory: nothing to list.
				return null;
			}
		case "exists":
			return withinStateRoot(stateDir, io.path);
		case "mtime":
			return statStatePathSync(stateDir, io.path)?.mtimeMs ?? null;
		case "writtenSince":
			return new Set(
				io.paths.filter((path) => {
					try {
						const stats = lstatSync(path);
						return stats.isFile() && stats.mtimeMs >= io.since;
					} catch {
						// Missing: nothing written since.
						return false;
					}
				}),
			);
	}
}

async function performAsync(stateDir: string, io: Io, upTo: JournalCut | undefined): Promise<unknown> {
	switch (io.op) {
		case "scope":
			if (!(await withinStateRootAsync(stateDir, io.directory))) return null;
			return readTelemetryScopeFiles(io.directory).catch(() => null);
		case "object":
			if (!(await withinStateRootAsync(stateDir, io.directory))) return null;
			try {
				const read = readTelemetryObjectSync(io.directory, io.ref);
				return read.kind === "resolved" ? read.value : null;
			} catch {
				return null;
			}
		case "journal":
			return (await withinStateRootAsync(stateDir, io.directory))
				? readCallJournal(io.directory, io.wanted, upTo && (() => upTo(io.directory)))
				: { ...EMPTY_READ };
		case "text":
			return readStateFile(stateDir, io.path).then(
				(bytes) => bytes.toString("utf8"),
				() => null,
			);
		case "list":
			return listStateDirectory(stateDir, io.path).catch(() => null);
		case "exists":
			return withinStateRootAsync(stateDir, io.path);
		case "mtime":
			return (await statStatePath(stateDir, io.path))?.mtimeMs ?? null;
		case "writtenSince": {
			const written = await Promise.all(
				io.paths.map((path) =>
					lstat(path).then(
						(stats) => (stats.isFile() ? stats.mtimeMs : null),
						() => null,
					),
				),
			);
			return new Set(io.paths.filter((_, index) => (written[index] ?? -1) >= io.since));
		}
	}
}

function runSync<T>(stateDir: string, load: Load<T>): T {
	let step = load.next();
	while (!step.done) {
		let value: unknown;
		try {
			value = performSync(stateDir, step.value);
		} catch (error) {
			step = load.throw(error);
			continue;
		}
		step = load.next(value);
	}
	return step.value;
}

async function runAsync<T>(stateDir: string, load: Load<T>, upTo?: JournalCut): Promise<T> {
	let step = load.next();
	while (!step.done) {
		let value: unknown;
		try {
			value = await performAsync(stateDir, step.value, upTo);
		} catch (error) {
			step = load.throw(error);
			continue;
		}
		step = load.next(value);
	}
	return step.value;
}

/**
 * The session's store directory, which holds its ledger and meta.json. Session ids are path components under a
 * workspace bucket; the first bucket holding the id wins. Its journal lives apart, under the telemetry root (#434).
 */
function* findSessionDirectory(stateDir: string, sessionId: string): Load<string | null> {
	assertSafeId(sessionId, "session");
	const root = join(stateDir, "sessions");
	const buckets = (yield* list(root))?.sort() ?? [];
	for (const bucket of buckets) {
		const directory = join(root, bucket, sessionId);
		if ((yield* exists(join(directory, "current.jsonl"))) || (yield* exists(join(directory, "meta.json"))))
			return directory;
	}
	return null;
}

/** `meta.json`'s close and owner; absent when the file is missing or unreadable, so nothing claims a clean close. */
function* readLifecycle(directory: string): Load<SessionSource["ledger"] | undefined> {
	const raw = yield* text(join(directory, "meta.json"));
	if (raw === null) return undefined;
	let meta: { endedAt?: unknown; owner?: { host?: unknown; pid?: unknown; birth?: unknown } };
	try {
		meta = JSON.parse(raw) as typeof meta;
	} catch {
		// A torn meta.json cannot say whether the session closed; the journal's writer decides instead.
		return undefined;
	}
	const owner = meta.owner;
	const identity: ProcessIdentity | null =
		owner && typeof owner.host === "string" && owner.host.length > 0 && Number.isSafeInteger(owner.pid)
			? {
					host: owner.host,
					pid: owner.pid as number,
					birthToken: typeof owner.birth === "string" ? owner.birth : null,
				}
			: null;
	return { endedAt: typeof meta.endedAt === "string" ? meta.endedAt : null, owner: identity };
}

function* loadRun(stateDir: string, runId: string): Load<JournalSource> {
	assertSafeId(runId, "run");
	const directory = telemetryRunDirectory(stateDir, runId);
	try {
		const read = yield* journal(directory);
		return journalSourceFromRead(read, yield* exists(telemetryJournalPath(directory)), runId);
	} catch {
		// An unreadable run journal stays visible as unknown coverage (#434).
		return { present: false, records: [], modes: [], skipped: 1, damaged: 0 };
	}
}

/**
 * Null when neither a store directory nor a journal holds the id. `given` is the session's store directory, which
 * holds its meta.json; its journal is the telemetry root's. The fork parent is the one the journal's
 * `session.forked` names. A missing or unreadable ancestor leaves `parent.source` null, which the lineage fold
 * reports as unknown coverage.
 */
function* loadSession(
	stateDir: string,
	sessionId: string,
	given: string | null | undefined,
	seen: Set<string>,
	ancestors = true,
): Load<SessionSource | null> {
	const directory = given === undefined ? yield* findSessionDirectory(stateDir, sessionId) : given;
	const journalDirectory = telemetrySessionDirectory(stateDir, sessionId);
	const journaled = yield* exists(telemetryJournalPath(journalDirectory));
	if (directory === null && !journaled) return null;
	seen.add(sessionId);
	const own = journalSourceFromRead(yield* journal(journalDirectory), journaled);
	const ledger = directory === null ? undefined : yield* readLifecycle(directory);
	const forked = own.records.find((record) => record.k === "session.forked");
	const lineage =
		forked?.k === "session.forked"
			? {
					sessionId: forked.data.parentSessionId,
					turnId: forked.data.parentTurnId,
					at: forked.data.parentTurnAt,
					directory: join(stateDir, "sessions", forked.data.parentCwdHash, forked.data.parentSessionId),
				}
			: null;
	const runs = new Map<string, JournalSource>();
	for (const record of own.records)
		if ((record.k === "call.linked" || record.k === "run.linked") && !runs.has(record.data.runId))
			runs.set(record.data.runId, yield* loadRun(stateDir, record.data.runId));
	let parent: SessionSource | null = null;
	if (ancestors && lineage && !seen.has(lineage.sessionId) && seen.size < MAX_LINEAGE) {
		try {
			assertSafeId(lineage.sessionId, "parent session");
			parent = yield* loadSession(stateDir, lineage.sessionId, lineage.directory, seen);
		} catch {
			// A missing or unsupported ancestor cannot prevent reading the child's own facts (#434).
			parent = null;
		}
	}
	return {
		sessionId,
		journal: own,
		runs,
		parent: lineage ? { sessionId: lineage.sessionId, turnId: lineage.turnId, at: lineage.at, source: parent } : null,
		...(forked?.k === "session.forked" ? { forkTurnId: forked.data.parentTurnId } : {}),
		...(ledger ? { ledger } : {}),
	};
}

const PROCESS_ID = /^prc_[0-9a-f-]+$/u;
const QUOTA_KINDS = ["quota.read"] as const;
const HOST_STATE_KINDS = ["host.state_changed"] as const;

/**
 * The quota readings this host's process journals hold, oldest journal first. A quota window belongs to the account,
 * so the process that saw it journals it; `since` skips a journal last written before it (#434).
 */
function* hostQuotaRecords(stateDir: string, since: number | null): Load<TelemetryRecord[]> {
	const host = hostname();
	const records: TelemetryRecord[] = [];
	const directories = ((yield* list(telemetryProcessesDirectory(stateDir))) ?? [])
		.filter((name) => PROCESS_ID.test(name))
		.sort()
		.map((name) => telemetryProcessDirectory(stateDir, name));
	// One batched stat, not a boundary check per journal: a host keeps hundreds, and most predate the window.
	const recent = since === null ? null : yield* writtenSince(directories.map(telemetryJournalPath), since);
	for (const directory of directories) {
		if (recent !== null && !recent.has(telemetryJournalPath(directory))) continue;
		// Reads only `records`, and of them only quota.read with its origin, which is all `QUOTA_KINDS` keeps exact.
		for (const { record, origin } of (yield* journal(directory, QUOTA_KINDS)).records)
			if (record.k === "quota.read" && origin.host === host) records.push(record);
	}
	return records;
}

/** The account readings recorded while the session ran: from its first record to its close, or until now (#434). */
function* withAccountQuota(stateDir: string, load: Load<SessionSource | null>): Load<SessionSource | null> {
	const source = yield* load;
	if (!source) return source;
	const window = sessionAccountQuotaWindow(spanRecords(source.journal.records));
	if (!window) return source;
	const { from, to } = window;
	const accountQuota = (yield* hostQuotaRecords(stateDir, from)).filter((record) => {
		const at = Date.parse(record.t);
		return at >= from && at <= to;
	});
	return accountQuota.length > 0 ? { ...source, accountQuota } : source;
}

/** This host's journaled quota readings, for the live quota view's seed (#434); `since` as in `hostQuotaRecords`. */
export function loadHostQuotaRecordsAsync(stateDir: string, since: number | null = null): Promise<TelemetryRecord[]> {
	return runAsync(stateDir, hostQuotaRecords(stateDir, since));
}

export type FleetHostStateRecord = Extract<TelemetryRecord, { k: "host.state_changed" }>;

function* localFleetHostStateRecords(stateDir: string): Load<FleetHostStateRecord[]> {
	const host = hostname();
	const records: FleetHostStateRecord[] = [];
	const directories = ((yield* list(telemetryProcessesDirectory(stateDir))) ?? [])
		.filter((name) => PROCESS_ID.test(name))
		.sort()
		.map((name) => telemetryProcessDirectory(stateDir, name));
	for (const directory of directories) {
		for (const { record, origin } of (yield* journal(directory, HOST_STATE_KINDS)).records) {
			if (record.k === "host.state_changed" && origin.host === host) records.push(record);
		}
	}
	records.sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
	return records;
}

/** This host's persisted host state transitions across process journals, oldest first. */
export function loadLocalFleetHostStateRecords(stateDir: string): FleetHostStateRecord[] {
	return runSync(stateDir, localFleetHostStateRecords(stateDir));
}

/** One process journal: the calls its process made with no session or run (#434). */
function* loadProcess(stateDir: string, processId: string): Load<JournalSource> {
	assertSafeId(processId, "process");
	const directory = telemetryProcessDirectory(stateDir, processId);
	try {
		return journalSourceFromRead(yield* journal(directory), yield* exists(telemetryJournalPath(directory)));
	} catch {
		// An unreadable process journal stays visible as unknown coverage (#434).
		return { present: false, records: [], modes: [], skipped: 1, damaged: 0 };
	}
}

export function loadProcessTelemetrySourceAsync(stateDir: string, processId: string): Promise<JournalSource> {
	return runAsync(stateDir, loadProcess(stateDir, processId));
}

export function loadRunTelemetrySource(stateDir: string, runId: string): JournalSource {
	return runSync(stateDir, loadRun(stateDir, runId));
}

/** A run journal with the calls its session journal holds for it, for the run reports that group by call (#434). */
export function loadRunCallsTelemetrySource(stateDir: string, runId: string): JournalSource {
	return runSync(
		stateDir,
		(function* (): Load<JournalSource> {
			const run = yield* loadRun(stateDir, runId);
			const sessionId = run.records.find((record) => record.k === "run.settled")?.ctx.sessionId;
			if (!sessionId) return run;
			try {
				assertSafeId(sessionId, "session");
				const directory = telemetrySessionDirectory(stateDir, sessionId);
				return withSettledCalls(
					run,
					journalSourceFromRead(yield* journal(directory), yield* exists(telemetryJournalPath(directory))),
				);
			} catch {
				// An unreadable session journal leaves the run its settled aggregate (#434).
				return run;
			}
		})(),
	);
}

/** The same read off the event loop's critical path, for the live model and ACP (#434). */
export function loadRunTelemetrySourceAsync(
	stateDir: string,
	runId: string,
	upTo?: JournalCut,
): Promise<JournalSource> {
	return runAsync(stateDir, loadRun(stateDir, runId), upTo);
}

function* loadRunScope(stateDir: string, runId: string): Load<TelemetryScopeFiles | null> {
	assertSafeId(runId, "run");
	return yield* scopeFiles(telemetryRunDirectory(stateDir, runId));
}

/** A run scope's own files, which the run DTO reads its seal verdict and result object from (#434). */
export function loadRunScopeFiles(stateDir: string, runId: string): TelemetryScopeFiles | null {
	return runSync(stateDir, loadRunScope(stateDir, runId));
}

export function loadRunScopeFilesAsync(stateDir: string, runId: string): Promise<TelemetryScopeFiles | null> {
	return runAsync(stateDir, loadRunScope(stateDir, runId));
}

export function loadSessionTelemetrySource(
	stateDir: string,
	sessionId: string,
	directory?: string | null,
): SessionSource | null {
	return runSync(stateDir, withAccountQuota(stateDir, loadSession(stateDir, sessionId, directory, new Set())));
}

export function loadSessionTelemetrySourceAsync(
	stateDir: string,
	sessionId: string,
	upTo?: JournalCut,
): Promise<SessionSource | null> {
	return runAsync(stateDir, withAccountQuota(stateDir, loadSession(stateDir, sessionId, undefined, new Set())), upTo);
}

/** The keyset after a page of run journals: the last row's write time and id. */
interface RunListCursor {
	writtenMs: number | null;
	runId: string;
}
export interface RunTelemetryListing {
	runs: Array<{ runId: string; writtenAt: string | null; source: JournalSource }>;
	/** Null on the last page. */
	nextBefore: RunListCursor | null;
}

const writeKey = (writtenMs: number | null) => writtenMs ?? -1;
/** Newest write first, then the higher id, so two runs written in the same millisecond page deterministically. */
function newestFirst(a: { runId: string; writtenMs: number | null }, b: { runId: string; writtenMs: number | null }) {
	return writeKey(b.writtenMs) - writeKey(a.writtenMs) || (a.runId < b.runId ? 1 : a.runId > b.runId ? -1 : 0);
}

/**
 * Every run journal under the telemetry root's `runs/`, newest write first. Dispatch run ids are random, and ordering by a run's
 * first record would read every journal, so the page key is the journal file's write time: one stat per run, and
 * only the page's journals are read. A run directory with no journal lists last, as `present: false`, which the
 * read model reports as unknown coverage rather than leaving the run out (#434 R9).
 */
function* listRuns(
	stateDir: string,
	page: { limit: number; before?: RunListCursor | null },
): Load<RunTelemetryListing> {
	const root = telemetryRunsDirectory(stateDir);
	const entries: Array<{ runId: string; writtenMs: number | null }> = [];
	for (const name of (yield* list(root)) ?? []) {
		try {
			assertSafeId(name, "run");
		} catch {
			// A name that is not a run id cannot be a run directory.
			continue;
		}
		entries.push({ runId: name, writtenMs: yield* mtime(telemetryJournalPath(telemetryRunDirectory(stateDir, name))) });
	}
	entries.sort(newestFirst);
	const before = page.before;
	const after = before ? entries.filter((entry) => newestFirst(entry, before) > 0) : entries;
	const window = after.slice(0, Math.max(1, Math.floor(page.limit)));
	const runs: RunTelemetryListing["runs"] = [];
	for (const entry of window)
		runs.push({
			runId: entry.runId,
			writtenAt: entry.writtenMs === null ? null : new Date(entry.writtenMs).toISOString(),
			source: yield* loadRun(stateDir, entry.runId),
		});
	const last = window.at(-1);
	return {
		runs,
		nextBefore: after.length > window.length && last ? { writtenMs: last.writtenMs, runId: last.runId } : null,
	};
}

/**
 * Run ids with a directory under the telemetry root's `runs/`; none when it does not exist or leaves the state root,
 * and other errors throw.
 */
export function listRunTelemetryIds(stateDir: string): string[] {
	try {
		return listStateDirectorySync(stateDir, telemetryRunsDirectory(stateDir));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

/** Whether the run has a telemetry directory; one whose journal is missing or torn is unknown coverage, not absent. */
export function runTelemetryDirectoryExists(stateDir: string, runId: string): boolean {
	assertSafeId(runId, "run");
	return statStatePathSync(stateDir, telemetryRunDirectory(stateDir, runId))?.isDirectory() === true;
}

/** The run journal's last write in epoch ms, the key run listings page by; null when it was never written. */
export function runTelemetryWrittenMs(stateDir: string, runId: string): number | null {
	assertSafeId(runId, "run");
	return statStatePathSync(stateDir, telemetryJournalPath(telemetryRunDirectory(stateDir, runId)))?.mtimeMs ?? null;
}

export function listRunTelemetrySources(
	stateDir: string,
	page: { limit: number; before?: RunListCursor | null },
): RunTelemetryListing {
	return runSync(stateDir, listRuns(stateDir, page));
}

/** A report window: one workspace bucket's sessions, or every bucket's, between two epoch-ms bounds (#434 §11.1). */
export interface RepoTelemetryWindow {
	/** Null reads every bucket. */
	cwdHash: string | null;
	/** Other buckets whose sessions ran in a cwd this accepts also count, such as a project's task worktrees. */
	owns?: (cwd: string) => boolean;
	from: number;
	to: number;
	/**
	 * Run journals with no session that count toward the window: every one (`"all"`), only the ids the caller
	 * attributes (a set), or workspace attribution (`"by-workspace"` using `runLedger` first, then retained objects).
	 */
	standaloneRuns: "all" | ReadonlySet<string> | "by-workspace";
	/** Known `runs.json` rows keyed by run id: fast path for `"by-workspace"` before reading a run's retained objects. */
	runLedger?: ReadonlyMap<string, { cwd: string | null }>;
}
export interface RepoTelemetrySources {
	sessions: SessionSource[];
	/** Standalone run journals, windowed. */
	runs: Map<string, JournalSource>;
	/**
	 * Standalone runs with reportable in-window records that were evicted from `runs.json` and carried no recoverable
	 * workspace `cwd` in their retained objects, so `--repo` could not attribute them.
	 */
	unattributedStandaloneRuns?: number;
}

const isCall = (record: TelemetryRecord) => record.k === "call.started" || record.k === "call.settled";
const accounting = (record: TelemetryRecord) => record.k === "run.usage_reported" || isCall(record);
// A run may settle before any call starts; its outcome and tool facts still belong in reports (#434).
const reportableRun = (record: TelemetryRecord) => accounting(record) || record.k === "run.settled";

/**
 * An attempt counts in the window its settlement falls in, or its start while it has none; any other record counts by
 * its own time. This is how `usage report` has always windowed calls (#434).
 */
function windowRecords(records: readonly TelemetryRecord[], from: number, to: number): TelemetryRecord[] {
	const within = (at: string) => {
		const ms = Date.parse(at);
		return ms >= from && ms <= to;
	};
	const selected = new Map<string, boolean>();
	for (const record of records)
		if (isCall(record) && (record.k === "call.settled" || !selected.has(record.data.attemptId)))
			selected.set(record.data.attemptId, within(record.t));
	return records.filter((record) => (isCall(record) ? selected.get(record.data.attemptId) === true : within(record.t)));
}

/**
 * A session as the window sees it: its in-window records, the runs with in-window accounting or settlement (or no
 * accounting but an in-window reference), and no ancestor, since an ancestor in the window is one of its own sessions.
 * A fork keeps its start, which scopes its verified outcomes and adds no ancestor to a lineage or cost fold.
 */
function windowSession(source: SessionSource, from: number, to: number): SessionSource {
	const records = windowRecords(source.journal.records, from, to);
	const referenced = new Set(
		records.flatMap((record) => (record.k === "run.linked" || record.k === "call.linked" ? [record.data.runId] : [])),
	);
	const runs = new Map<string, JournalSource>();
	for (const [runId, run] of source.runs) {
		const windowed = { ...run, records: windowRecords(run.records, from, to) };
		if (windowed.records.some(reportableRun) || (!run.records.some(accounting) && referenced.has(runId)))
			runs.set(runId, windowed);
	}
	return {
		sessionId: source.sessionId,
		...(source.processId === undefined ? {} : { processId: source.processId }),
		journal: {
			...source.journal,
			// A reference to a run the window leaves out would read as an unreadable run.
			records: records.filter(
				(record) => (record.k !== "run.linked" && record.k !== "call.linked") || runs.has(record.data.runId),
			),
		},
		runs,
		parent: null,
		...(source.forkTurnId === undefined ? {} : { forkTurnId: source.forkTurnId }),
	};
}

/** Newest write among the files `matches` accepts; +∞ when one vanished mid-scan, since it was just written. */
function* newestWrite(directory: string, matches: (name: string) => boolean): Load<number> {
	let newest = Number.NEGATIVE_INFINITY;
	for (const name of (yield* list(directory)) ?? []) {
		if (!matches(name)) continue;
		newest = Math.max(newest, (yield* mtime(join(directory, name))) ?? Number.POSITIVE_INFINITY);
	}
	return newest;
}

const isLedger = (name: string) => name === "current.jsonl";
const safeId = (name: string) => /^[a-zA-Z0-9_-]+$/u.test(name);

/**
 * The workspace's own bucket and each bucket whose sessions ran in a cwd `owns` accepts. A bucket is one cwd's hash,
 * so the first session meta.json naming a cwd speaks for the whole bucket.
 */
function* projectBuckets(
	root: string,
	buckets: readonly string[],
	cwdHash: string,
	owns: (cwd: string) => boolean,
): Load<string[]> {
	const owned: string[] = [];
	for (const bucket of buckets) {
		if (bucket === cwdHash) {
			owned.push(bucket);
			continue;
		}
		for (const sessionId of ((yield* list(join(root, bucket))) ?? []).filter(safeId).sort()) {
			const cwd = metaCwd(yield* text(join(root, bucket, sessionId, "meta.json")));
			if (cwd === null) continue;
			if (owns(cwd)) owned.push(bucket);
			break;
		}
	}
	return owned;
}

function metaCwd(raw: string | null): string | null {
	if (raw === null) return null;
	try {
		const meta = JSON.parse(raw) as unknown;
		return isRecord(meta) && typeof meta.cwd === "string" ? meta.cwd : null;
	} catch {
		return null;
	}
}

function nonEmptyString(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

/** Workspace path recoverable from a `run-result` object when `evidence-findings` has no `cwd`. */
function resultObjectCwd(result: unknown): string | null {
	if (!isRecord(result)) return null;
	if (isRecord(result.checkoutChanges)) {
		const cwd = nonEmptyString(result.checkoutChanges.cwd);
		if (cwd !== null) return cwd;
	}
	if (isRecord(result.worktree)) {
		const cwd = nonEmptyString(result.worktree.path);
		if (cwd !== null) return cwd;
	}
	if (isRecord(result.hostVerification) && Array.isArray(result.hostVerification.checks)) {
		for (const check of result.hostVerification.checks) {
			if (!isRecord(check)) continue;
			const cwd = nonEmptyString(check.cwd);
			if (cwd !== null) return cwd;
		}
	}
	return null;
}

/**
 * Recover a standalone run's workspace from its retained objects once the bounded run ledger drops its row (#434).
 * Checks `evidence.assessed` (`evidence-findings` `cwd`) first, then `run.settled` (`run-result` checkout/worktree/check `cwd`).
 */
function* resolveRunCwd(directory: string, records: readonly TelemetryRecord[]): Load<string | null> {
	for (let i = records.length - 1; i >= 0; i -= 1) {
		const record = records[i];
		if (record?.k !== "evidence.assessed") continue;
		const findings = yield* scopeObject(directory, record.data.text);
		if (isRecord(findings)) {
			const cwd = nonEmptyString(findings.cwd);
			if (cwd !== null) return cwd;
		}
	}
	for (let i = records.length - 1; i >= 0; i -= 1) {
		const record = records[i];
		if (record?.k !== "run.settled") continue;
		const result = yield* scopeObject(directory, record.data.result);
		const cwd = resultObjectCwd(result);
		if (cwd !== null) return cwd;
	}
	return null;
}

function* loadRepo(stateDir: string, window: RepoTelemetryWindow): Load<RepoTelemetrySources> {
	const { from, to } = window;
	const root = join(stateDir, "sessions");
	const every = ((yield* list(root)) ?? []).filter(safeId).sort();
	const buckets =
		window.cwdHash === null ? every : yield* projectBuckets(root, every, window.cwdHash, window.owns ?? (() => false));
	const sessions: SessionSource[] = [];
	const referenced = new Set<string>();
	for (const bucket of buckets)
		for (const sessionId of ((yield* list(join(root, bucket))) ?? []).filter(safeId).sort()) {
			const directory = join(root, bucket, sessionId);
			const written = Math.max(
				yield* newestWrite(directory, isLedger),
				yield* newestWrite(telemetrySessionDirectory(stateDir, sessionId), isTelemetryJournalFile),
			);
			if (written < from) continue;
			const source = yield* loadSession(stateDir, sessionId, directory, new Set(), false);
			if (!source) continue;
			for (const runId of source.runs.keys()) referenced.add(runId);
			sessions.push(windowSession(source, from, to));
		}
	// Every workspace's window also holds a journal whose session no store bucket names; its spend still happened.
	if (window.cwdHash === null) {
		const bucketed = new Set(sessions.map((session) => session.sessionId));
		const journals = telemetrySessionsDirectory(stateDir);
		for (const sessionId of ((yield* list(journals)) ?? []).filter(safeId).sort()) {
			if (bucketed.has(sessionId) || (yield* findSessionDirectory(stateDir, sessionId)) !== null) continue;
			if ((yield* newestWrite(join(journals, sessionId), isTelemetryJournalFile)) < from) continue;
			const source = yield* loadSession(stateDir, sessionId, null, new Set(), false);
			if (!source) continue;
			for (const runId of source.runs.keys()) referenced.add(runId);
			sessions.push(windowSession(source, from, to));
		}
	}
	// A call no session or run owned lives in its process's journal and belongs to no workspace, so only the
	// every-workspace window counts it, as its own sessionless source (#434).
	if (window.cwdHash === null) {
		const processes = telemetryProcessesDirectory(stateDir);
		for (const processId of ((yield* list(processes)) ?? []).filter((name) => PROCESS_ID.test(name)).sort()) {
			if ((yield* newestWrite(join(processes, processId), isTelemetryJournalFile)) < from) continue;
			const journal = yield* loadProcess(stateDir, processId);
			if (!journal.records.some(isCall)) continue;
			const source: SessionSource = { sessionId: processId, processId, journal, runs: new Map(), parent: null };
			sessions.push(windowSession(source, from, to));
		}
	}
	const runs = new Map<string, JournalSource>();
	let unattributedStandaloneRuns = 0;
	for (const runId of ((yield* list(telemetryRunsDirectory(stateDir))) ?? []).filter(safeId).sort()) {
		if (referenced.has(runId)) continue;
		let needsObjectCwd = false;
		if (window.standaloneRuns === "by-workspace") {
			const owns = window.owns;
			if (!owns) continue;
			const ledgerRow = window.runLedger?.get(runId);
			if (ledgerRow !== undefined) {
				if (ledgerRow.cwd !== null) {
					if (!owns(ledgerRow.cwd)) continue;
				} else {
					needsObjectCwd = true;
				}
			} else {
				needsObjectCwd = true;
			}
		} else if (window.standaloneRuns !== "all" && !window.standaloneRuns.has(runId)) {
			continue;
		}
		const runDirectory = telemetryRunDirectory(stateDir, runId);
		// A run directory with no journal was never written, so no window holds it.
		if ((yield* newestWrite(runDirectory, isTelemetryJournalFile)) < from) continue;
		const source = yield* loadRun(stateDir, runId);
		// A run a session owns belongs to that session's accounting, in or out of this window (#434).
		if (source.records.some((record) => record.ctx.sessionId !== null)) continue;
		const windowed = { ...source, records: windowRecords(source.records, from, to) };
		const inWindow = windowed.records.some(reportableRun);
		if (needsObjectCwd) {
			if (!inWindow) continue;
			const cwd = yield* resolveRunCwd(runDirectory, source.records);
			if (cwd === null) {
				unattributedStandaloneRuns += 1;
				continue;
			}
			if (!window.owns?.(cwd)) continue;
			runs.set(runId, windowed);
			continue;
		}
		if (inWindow || !source.present) runs.set(runId, windowed);
	}
	return {
		sessions,
		runs,
		...(unattributedStandaloneRuns > 0 ? { unattributedStandaloneRuns } : {}),
	};
}

/** Every session and standalone run a `usage report` window covers, windowed; a cold, synchronous read for the CLI. */
export function loadRepoTelemetrySources(stateDir: string, window: RepoTelemetryWindow): RepoTelemetrySources {
	return runSync(stateDir, loadRepo(stateDir, window));
}
