// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { existsSync, readdirSync, readFileSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { readdir, rm } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { makeDirectory, makeDirectorySync } from "../../core/make-directory.js";
import { resolvePackageRoot } from "../../core/package-root.js";
import { processBirthToken } from "../../core/process-identity.js";
import { fsyncDirectory, fsyncMadeDirectories, safeResourceWrite } from "../../core/safe-resource-write.js";
import { readRegularFile, readRegularFileFromSync } from "../../core/state-boundary.js";
import { withStateFileLock } from "../../core/state-file-lock.js";
import type { TelemetryCapture } from "../../core/telemetry/capture.js";
import { captureAdmits, STANDARD_CAPTURE } from "../../core/telemetry/capture.js";
import type { TelemetryContext } from "../../core/telemetry/context.js";
import { mainAgent, telemetryOwner } from "../../core/telemetry/context.js";
import type { ClockOrigin, SegmentHeader, TelemetryRecord } from "../../core/telemetry/envelope.js";
import { makeTelemetryRecord } from "../../core/telemetry/envelope.js";
import type { EventPayload, JournalEventName } from "../../core/telemetry/events.js";
import {
	TELEMETRY_JOURNAL_FILE,
	telemetryJournalFiles,
	telemetryJournalPath,
	telemetrySegmentFile,
	telemetrySegmentSequence,
	telemetrySessionDirectory,
} from "../../core/telemetry/paths.js";
import type { PendingTelemetry, TelemetrySink } from "../../core/telemetry/producer.js";
import {
	registerProcessJournalSink,
	registerRunTelemetrySink,
	registerTelemetrySink,
} from "../../core/telemetry/producer.js";
import type { ObjectRef } from "../../core/telemetry/schemas.js";
import type { SegmentScan } from "../../core/telemetry/segment.js";
import {
	encodeTelemetryLine,
	scanTelemetrySegment,
	scanTelemetrySegmentParts,
	seekTelemetryRows,
} from "../../core/telemetry/segment.js";
import { runInTurns, runWhole } from "../../core/telemetry/turns.js";
import { flushJournalBatch } from "./call-journal/flush.js";
import { openJournalSegment } from "./call-journal/open-segment.js";
import { sealJournalScope } from "./call-journal/seal-writer.js";
import type { CallJournalWriterState } from "./call-journal/writer-state.js";
import { createTelemetryPreimages, storeTelemetryObject } from "./objects.js";
import { telemetryScopeOf } from "./seal.js";

export interface JournalHealth {
	queueDepth: number;
	persisted: number;
	dropped: number;
	invalid: number;
	/** Records queued under a mode their segment no longer admitted at write time (#434). */
	filtered: number;
	/** Research records and preimages refused at the session's research byte cap (#434). */
	capped: number;
	writeErrors: number;
	skipped: number;
}
export interface CallJournal extends TelemetrySink {
	admits(kind: JournalEventName): boolean;
	/** Everything accepted so far is written, published and fsynced. */
	flush(): Promise<void>;
	/**
	 * Everything accepted so far is written and published; the newest batch's fsync may still be pending, so a budget
	 * gate reads the live view without waiting for the disk (TEL-3).
	 */
	writePending(): Promise<void>;
	close(): Promise<void>;
	/**
	 * Seal and close as one operation: appends and object stores are refused from the first moment, accepted work
	 * drains, then the seal lands and the writer closes. False when the seal did not land (#434).
	 */
	sealAndClose(): Promise<boolean>;
	health(): JournalHealth;
	/**
	 * Reserve research-capture bytes for a preimage before storing it. False at the cap: the caller stores
	 * nothing, and the next batch records a research-cap gap (#434).
	 */
	reserveResearchBytes(bytes: number): boolean;
	/**
	 * A reserved preimage its caller could not store: the reservation is released, and the record that would have
	 * cited it is counted as dropped, so the next batch records a writer-drop gap (#434).
	 */
	dropUnstored(bytes: number): void;
	/**
	 * Seal the scope: write what is queued, append the scope's `<kind>.sealed` record over the chain head and write
	 * `bundle.json` (#434). False when the writer failed or closed; the scope then stays unsealed. Records written
	 * after a seal remove `bundle.json` first, so the scope reads live until the next seal.
	 */
	seal(): Promise<boolean>;
	/**
	 * Store an object in the scope's `objects/` behind any seal in progress, removing a current `bundle.json` first so
	 * a sealed scope never holds an object its seal does not list (#434).
	 */
	storeObject(subject: Parameters<typeof storeTelemetryObject>[1], value: unknown): Promise<ObjectRef>;
}
export interface CallJournalOptions {
	/** The scope directory from `paths.ts`: a session's, a run's or the process's. */
	directory: string;
	context: TelemetryContext;
	writer: SegmentHeader["writer"];
	queueCapacity?: number;
	segmentBytes?: number;
	/** Read when a segment opens and before every batch; a change opens a new segment. Defaults to standard (#434). */
	capture?: () => TelemetryCapture;
	/** Research capture budget across the journal's segments and the preimages its records declare. */
	researchBytes?: number;
	/** Reject with `SealedScopeError` when the journal ends with its seal, before a byte of the scope changes. */
	keepSealed?: boolean;
}

/**
 * What one owner's writer wrote, published once written and at most one batch ahead of its fsync (TEL-3): the
 * records and segment modes a cold read of the same lines returns (#434 §11). `rewritten` means the writer replaced bytes an earlier read may hold (a torn-tail
 * repair), so a live reader re-reads instead of appending; `failed` means the writer stopped and its health changed.
 */
export type PersistedTelemetry =
	| {
			kind: "appended";
			records: readonly TelemetryRecord[];
			modes: ReadonlyArray<SegmentHeader["mode"]>;
			origin: ClockOrigin;
	  }
	| { kind: "rewritten" }
	| { kind: "failed" };
/** Where a writer's bytes end: every rotated segment through `sequence`, then `size` bytes of the segment after it. */
export interface JournalPosition {
	sequence: number;
	size: number;
}
/**
 * What a writer hands `publish`: the framed lines it just wrote, decoded only when someone listens, and where the
 * journal ends with them.
 */
export type WrittenTelemetry =
	| { kind: "appended"; lines: readonly Buffer[]; origin: ClockOrigin; at: JournalPosition }
	| { kind: "rewritten"; at: JournalPosition }
	| { kind: "failed" };
type PersistedListener = (owner: string, event: PersistedTelemetry) => void;
const persistedListeners = new Map<string, Set<PersistedListener>>();
/** Each open writer's published position by owner; a writer registers its position before its first byte. */
const publishedPositions = new Map<string, JournalPosition>();
const openCuts = new Set<Map<string, JournalPosition>>();
const anyOwnerListeners = new Set<PersistedListener>();
const openJournalHealth = new Map<string, () => JournalHealth>();
const openJournals = new Map<string, CallJournal>();

/** Reuse the scope's sole writer for durable coordinator evidence (#434). */
export function ownedCallJournal(context: TelemetryContext): CallJournal | undefined {
	return openJournals.get(telemetryOwner(context));
}

function subscribed(owner: string): boolean {
	return anyOwnerListeners.size > 0 || persistedListeners.has(owner);
}

function addListener(set: Set<PersistedListener>, listener: PersistedListener): PersistedListener {
	// Each subscription is its own entry, so subscribing one callback twice needs two unsubscribes.
	const entry: PersistedListener = (owner, event) => listener(owner, event);
	set.add(entry);
	return entry;
}

/** Owner keys are `telemetryOwner()` values; the listener runs inside the writer's flush and must stay cheap. */
export function subscribePersistedTelemetry(owner: string, listener: PersistedListener): () => void {
	let set = persistedListeners.get(owner);
	if (!set) {
		set = new Set();
		persistedListeners.set(owner, set);
	}
	const entry = addListener(set, listener);
	return () => {
		set.delete(entry);
		if (set.size === 0 && persistedListeners.get(owner) === set) persistedListeners.delete(owner);
	};
}

function advancePublished(owner: string, at: JournalPosition): void {
	// An open cut already holds every owner the registry holds, so one it lacks is a writer opening at `at`.
	for (const cut of openCuts) if (!cut.has(owner)) cut.set(owner, at);
	publishedPositions.set(owner, at);
}

/**
 * Where each owner's published lines end as of this call, for a reader subscribed in the same tick: a cold read cut
 * there (`readCallJournal`'s `cut`) holds exactly the lines published before the subscription, and every line after
 * the cut publishes to it later, so the two join with no line lost or held twice (TEL-3). A writer that opens after
 * the call is cut where it opens. An owner with no writer in this process is not cut: nothing here publishes for it.
 */
export function cutPublishedTelemetry(): { at(owner: string): JournalPosition | undefined; stop(): void } {
	const cut = new Map(publishedPositions);
	openCuts.add(cut);
	return { at: (owner) => cut.get(owner), stop: () => openCuts.delete(cut) };
}

/** Every owner's batches, for a reader that learns which owners it needs only after a cold read (#434). */
export function subscribeAllPersistedTelemetry(listener: PersistedListener): () => void {
	const entry = addListener(anyOwnerListeners, listener);
	return () => anyOwnerListeners.delete(entry);
}

/**
 * A writer's own lines, each a record it accepted or a header it built, read as a cold reader reads them without the
 * checksum and schema passes: a cold read of an accepted line is `JSON.parse` of its text (#434 §11).
 */
function writtenBatch(lines: readonly Buffer[], origin: ClockOrigin): PersistedTelemetry {
	const records: TelemetryRecord[] = [];
	const modes: Array<SegmentHeader["mode"]> = [];
	for (const line of lines) {
		// The frame is a tab, `#`, eight hex digits and a newline.
		const value = JSON.parse(line.toString("utf8", 0, line.length - 11)) as TelemetryRecord | SegmentHeader;
		if (value.k === "segment.open") modes.push(value.mode);
		else records.push(value);
	}
	return { kind: "appended", records, modes, origin };
}

function publishPersisted(owner: string, event: PersistedTelemetry): void {
	for (const listener of [...(persistedListeners.get(owner) ?? []), ...anyOwnerListeners]) {
		try {
			listener(owner, event);
		} catch {
			// A reader's failure never reaches the writer; durability already happened (#434).
		}
	}
}

/** Health of every journal this process holds open, keyed by owner. */
export function openCallJournalHealth(): Array<{ owner: string; health: JournalHealth }> {
	return [...openJournalHealth].map(([owner, health]) => ({ owner, health: health() }));
}

/** Fork initialization and live owners use the same segment and clock contract (#434). */
function callJournalHeader(
	writer: SegmentHeader["writer"],
	capture: TelemetryCapture = STANDARD_CAPTURE,
): SegmentHeader {
	return {
		v: 1,
		k: "segment.open",
		schemaSet: "pancode-telemetry/1",
		mode: capture.mode,
		capture: { ...capture.capture },
		clockOrigin: {
			host: hostname(),
			pid: process.pid,
			birthToken: processBirthToken(),
			monoEpochWallMs: performance.timeOrigin,
		},
		writer: writer,
	};
}

/** Only the newly created child's cold fork path calls this, before any writer can acquire it (#434). */
export function seedForkCallJournal(
	stateDir: string,
	sessionId: string,
	lineage: EventPayload<"session.forked">,
): void {
	const path = telemetryJournalPath(telemetrySessionDirectory(stateDir, sessionId));
	if (existsSync(path)) throw new Error("fork journal already exists");
	const pkg = JSON.parse(readFileSync(join(resolvePackageRoot(), "package.json"), "utf8")) as {
		version: string;
		dependencies: Record<string, string>;
	};
	const header = callJournalHeader({
		pancodeVersion: pkg.version,
		piVersion: pkg.dependencies["@earendil-works/pi-ai"] ?? "unknown",
	});
	const row = makeTelemetryRecord(
		"session.forked",
		lineage,
		{ sessionId, agent: mainAgent(sessionId) },
		{
			t: new Date().toISOString(),
			mono: performance.now(),
		},
	);
	const made = makeDirectorySync(dirname(path));
	safeResourceWrite(path, Buffer.concat([encodeTelemetryLine(header), encodeTelemetryLine(row)]), { mode: 0o600 });
	for (const directory of made) fsyncDirectory(dirname(directory));
}

/** One lease for the writer's lifetime, adjudicated by host, pid and birth token (#434). */
export async function openCallJournal(options: CallJournalOptions): Promise<CallJournal> {
	const path = telemetryJournalPath(options.directory);
	// A scope directory this open makes is an entry its parent holds only once the parent is fsynced (fsync(2)).
	const made = await makeDirectory(dirname(path));
	// Settled attempts carry their economics from the journal that first receives them (token economy S8).
	const economy = await import("./economy-settlement.js");
	let ready!: (journal: CallJournal) => void;
	let reject!: (error: unknown) => void;
	const opened = new Promise<CallJournal>((resolve, fail) => {
		ready = resolve;
		reject = fail;
	});
	let release!: () => void;
	const lifetime = new Promise<void>((resolve) => {
		release = resolve;
	});
	let unregister: (() => void) | undefined;
	let registered = false;
	let handle: FileHandle | undefined;
	let positioned = false;
	const hubOwner = telemetryOwner(options.context);
	// A mode lookup that throws captures standard only; the segment header must still say what it admits (#434).
	const captureNow = (): TelemetryCapture => {
		try {
			return options.capture?.() ?? STANDARD_CAPTURE;
		} catch {
			return STANDARD_CAPTURE;
		}
	};
	const owner = withStateFileLock(
		path,
		async () => {
			const position = (at: JournalPosition) => {
				positioned = true;
				advancePublished(hubOwner, at);
			};
			// Nothing is decoded for a headless run or worker that nobody reads live (#434).
			const publish = (event: WrittenTelemetry) => {
				// A failed writer writes nothing more, so a later cut reads its whole file as the CLI does.
				if (event.kind === "failed") publishedPositions.delete(hubOwner);
				else position(event.at);
				if (subscribed(hubOwner))
					publishPersisted(hubOwner, event.kind === "appended" ? writtenBatch(event.lines, event.origin) : event);
			};
			const headerFor = (nextCapture: TelemetryCapture) => callJournalHeader(options.writer, nextCapture);
			const setHandle = (nextHandle: FileHandle | undefined) => {
				handle = nextHandle;
			};
			const openedSegment = await openJournalSegment({
				directory: options.directory,
				path,
				context: options.context,
				researchBytes: options.researchBytes,
				keepSealed: options.keepSealed,
				captureNow,
				headerFor,
				position,
				publish,
				setHandle,
			});
			// Synced after the header: overlapping the two measured about 6 ms slower on ext4.
			await fsyncMadeDirectories(made);
			const capacity = options.queueCapacity ?? 4096;
			if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 1_000_000)
				throw new Error("invalid call journal queue capacity");
			const state: CallJournalWriterState = {
				directory: options.directory,
				path,
				bundlePath: openedSegment.bundlePath,
				markerPath: openedSegment.markerPath,
				context: options.context,
				writer: options.writer,
				scope: telemetryScopeOf(options.context),
				segmentBytes: options.segmentBytes ?? 32 * 1024 * 1024,
				researchCap: openedSegment.researchCap,
				capacity,
				ring: new Array<PendingTelemetry | undefined>(capacity),
				cleanStrings: new Set(),
				captureNow,
				headerFor,
				publish,
				setHandle,
				handle: openedSegment.handle,
				capture: openedSegment.capture,
				header: openedSegment.header,
				intact: openedSegment.intact,
				chain: openedSegment.chain,
				segments: openedSegment.segments,
				sequence: openedSegment.sequence,
				sealCurrent: false,
				size: openedSegment.size,
				unsynced: false,
				live: openedSegment.live,
				researchBytes: openedSegment.researchBytes,
				capped: 0,
				reportedCapped: 0,
				head: 0,
				count: 0,
				dropped: 0,
				reportedDrops: 0,
				invalid: 0,
				filtered: 0,
				persisted: 0,
				writeErrors: 0,
				failed: false,
			};
			let closed = false;
			let scheduled: NodeJS.Immediate | undefined;
			let flushing: Promise<void> | undefined;
			let syncingOnly = false;
			const skipped = openedSegment.skipped;
			const health = (): JournalHealth => ({
				queueDepth: state.count,
				persisted: state.persisted,
				dropped: state.dropped,
				invalid: state.invalid,
				filtered: state.filtered,
				capped: state.capped,
				writeErrors: state.writeErrors,
				skipped,
			});
			const pending = () => state.count > 0 || state.dropped > state.reportedDrops || state.capped > state.reportedCapped;
			const schedule = () => {
				if (scheduled || flushing || closed || state.failed) return;
				scheduled = setImmediate(() => {
					scheduled = undefined;
					void flush();
				});
			};
			const startBatch = (deferSync: boolean): Promise<void> => {
				if (scheduled) {
					clearImmediate(scheduled);
					scheduled = undefined;
				}
				syncingOnly = !pending();
				flushing = flushJournalBatch(state, deferSync).finally(() => {
					flushing = undefined;
					syncingOnly = false;
					// The scheduled flush also syncs the batch a `writePending` left unsynced.
					if (pending() || state.unsynced) schedule();
				});
				return flushing;
			};
			const flush = (): Promise<void> => {
				if (state.failed) return Promise.resolve();
				// Behind a batch in flight, check again once it lands: another waiter may have started the next batch with
				// the records queued meanwhile, and this flush must not return before that batch is durable either (#434).
				if (flushing) return flushing.then(flush);
				return pending() || state.unsynced ? startBatch(false) : Promise.resolve();
			};
			const writePending = (): Promise<void> => {
				if (state.failed) return Promise.resolve();
				// A sync in flight with nothing queued behind it holds no record this caller has not seen published (TEL-3).
				if (flushing) return syncingOnly && !pending() ? Promise.resolve() : flushing.then(writePending);
				return pending() ? startBatch(true) : Promise.resolve();
			};
			/** Seals, object stores and close run one at a time, in call order (#434). */
			let exclusive: Promise<unknown> = Promise.resolve();
			const exclusively = <T>(work: () => Promise<T>): Promise<T> => {
				const run = exclusive.then(work);
				exclusive = run.then(
					() => undefined,
					() => undefined,
				);
				return run;
			};
			/**
			 * Write everything queued, then hold the batch slot so no batch lands while `work` runs. A failed writer
			 * stops draining at once: its counters no longer advance (#434). A seal does not sync what it drains: the
			 * seal line's fsync makes that batch durable with it, before the marker and bundle rename (E2). A seal that
			 * did not land syncs the batch here, so the slot never releases with written bytes unsynced.
			 */
			const holdingBatches = async <T>(work: () => Promise<T>, sealing: boolean): Promise<T> => {
				while (flushing || (!state.failed && (pending() || (!sealing && state.unsynced))))
					await (flushing ?? startBatch(sealing));
				let done!: () => void;
				flushing = new Promise<void>((resolve) => {
					done = resolve;
				});
				try {
					return await work();
				} finally {
					if (state.unsynced && !state.failed) await flushJournalBatch(state, false);
					flushing = undefined;
					done();
					if (pending()) schedule();
				}
			};
			const sealNow = () => sealJournalScope(state);
			let finishing: Promise<boolean> | undefined;
			/**
			 * Close the writer, sealing first when asked. One operation: new appends and object stores are refused at
			 * once, then the work already accepted drains, then the seal lands and the writer closes, so nothing can
			 * slip in between the seal and the close (#434). A second call shares the first one's result.
			 */
			const finish = (sealing: boolean): Promise<boolean> => {
				if (finishing) return finishing;
				closed = true;
				unregister?.();
				finishing = (async () => {
					// Closing a writer never seals by itself: sealing follows the scope's lifecycle (#434).
					const sealed = await exclusively(() => holdingBatches(async () => (sealing ? sealNow() : false), sealing));
					if (scheduled) clearImmediate(scheduled);
					release();
					await owner;
					return sealed;
				})();
				return finishing;
			};
			const preimages = createTelemetryPreimages();
			const journal: CallJournal = {
				seal() {
					if (closed) return Promise.resolve(false);
					return exclusively(() => holdingBatches(sealNow, true));
				},
				storeObject(subject, value) {
					if (closed || state.failed) return Promise.reject(new Error("call journal is closed"));
					return exclusively(async () => {
						if (state.sealCurrent) {
							await rm(state.bundlePath, { force: true });
							state.sealCurrent = false;
						}
						return storeTelemetryObject(options.directory, subject, value, preimages);
					});
				},
				admits(kind) {
					return captureAdmits(captureNow(), kind);
				},
				reserveResearchBytes(bytes) {
					if (closed || state.failed) return false;
					if (!Number.isSafeInteger(bytes) || bytes < 0 || state.researchBytes + bytes > state.researchCap) {
						state.capped += 1;
						schedule();
						return false;
					}
					state.researchBytes += bytes;
					return true;
				},
				dropUnstored(bytes) {
					if (Number.isSafeInteger(bytes) && bytes > 0) state.researchBytes = Math.max(0, state.researchBytes - bytes);
					state.dropped += 1;
					schedule();
				},
				enqueue(record) {
					if (
						closed ||
						state.failed ||
						telemetryOwner(record.ctx) !== telemetryOwner(options.context) ||
						state.count === state.capacity
					) {
						state.dropped += 1;
						schedule();
						return false;
					}
					if (record.kind === "call.started") economy.noteCallStarted(record.data);
					state.ring[(state.head + state.count) % state.capacity] =
						record.kind === "call.settled"
							? { ...record, data: economy.stampCallEconomics(record.data, record.wallMs) }
							: record;
					state.count += 1;
					schedule();
					return true;
				},
				flush,
				writePending,
				health,
				close() {
					return finish(false).then(() => undefined);
				},
				sealAndClose() {
					return finish(true);
				},
			};
			// The lazy process owner handles unscoped emits; explicit contexts also route during recovery (#434).
			if ("processId" in options.context) unregister = registerProcessJournalSink(options.context.processId, journal);
			else if (options.context.runId !== undefined) unregister = registerRunTelemetrySink(options.context.runId, journal);
			else if (options.context.sessionId !== null) unregister = registerTelemetrySink(options.context.sessionId, journal);
			else throw new Error("telemetry journal requires a session or run owner");
			openJournalHealth.set(hubOwner, health);
			openJournals.set(hubOwner, journal);
			registered = true;
			ready(journal);
			await lifetime;
		},
		{ timeoutMs: 0 },
	).finally(async () => {
		unregister?.();
		if (positioned) publishedPositions.delete(hubOwner);
		if (registered) {
			openJournalHealth.delete(hubOwner);
			openJournals.delete(hubOwner);
		}
		await handle?.close();
	});
	void owner.catch(reject);
	return opened;
}

export interface CallJournalRead {
	records: Array<{ record: TelemetryRecord; origin: ClockOrigin }>;
	skipped: number;
	damaged: number;
	/** Each readable segment's capture mode, in read order (#434 §9). */
	modes?: Array<SegmentHeader["mode"]>;
	/** The clock origin of the last segment read: the process that last owned the journal (#434 §6.1). */
	writer?: ClockOrigin;
}

/**
 * Read-only readers preserve future records and never repair a writer's file (#434). `wanted` is for a caller that
 * reads only `records` whose line holds one of those strings, such as their kinds: `seekTelemetryRows` looks at no other
 * line, so `records` lacks the rest and `skipped` and `damaged` undercount, while `modes`, `writer` and each wanted
 * record with its origin are as an unfiltered read's. `cut` reads only the bytes before a `cutPublishedTelemetry` cut, asked after each file is read.
 */
export async function readCallJournal(
	directory: string,
	wanted?: readonly string[],
	cut?: () => JournalPosition | undefined,
): Promise<CallJournalRead> {
	return readCallJournalSnapshot(directory, 3, wanted, cut);
}

async function readCallJournalSnapshot(
	directory: string,
	retries: number,
	wanted: readonly string[] | undefined,
	cut: (() => JournalPosition | undefined) | undefined,
): Promise<CallJournalRead> {
	const result: CallJournalRead = { records: [], skipped: 0, damaged: 0 };
	let names: string[];
	try {
		names = await readdir(directory);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return result;
		throw error;
	}
	const files = telemetryJournalFiles(names);
	for (const file of files) {
		let bytes: Buffer;
		try {
			bytes = await readRegularFile(join(directory, file));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT" && retries > 0)
				return readCallJournalSnapshot(directory, retries - 1, wanted, cut);
			throw error;
		}
		// Asked once the bytes are in hand: a writer that registered while they were read is cut where it opened.
		const upTo = cut?.();
		// A cut ends in the live segment it was taken on, which a rotation since has renamed to the next sequence.
		const rotated = upTo && telemetrySegmentFile(upTo.sequence + 1);
		const end = rotated && files.includes(rotated) ? rotated : TELEMETRY_JOURNAL_FILE;
		if (upTo && file !== end && (telemetrySegmentSequence(file) ?? Number.POSITIVE_INFINITY) > upTo.sequence) continue;
		if (upTo && file === end) bytes = bytes.subarray(0, upTo.size);
		if (wanted) foldSegmentRows(result, await runInTurns(seekTelemetryRows(bytes, wanted)), undefined);
		else appendScannedSegment(result, await runInTurns(scanTelemetrySegmentParts(bytes)));
	}
	// A rotation during the read may have swapped the file a name held, so the read starts over.
	const after = telemetryJournalFiles(await readdir(directory)).sort();
	if (after.join("\n") !== [...files].sort().join("\n")) {
		if (retries > 0) return readCallJournalSnapshot(directory, retries - 1, wanted, cut);
		throw new Error("call journal rotated repeatedly during read");
	}
	return result;
}

/** A cold read of a journal whose segments, oldest first, the caller already read and scanned. */
export function callJournalReadOfScans(scans: readonly SegmentScan[]): CallJournalRead {
	const result: CallJournalRead = { records: [], skipped: 0, damaged: 0 };
	for (const scan of scans) appendScannedSegment(result, scan);
	return result;
}

function appendScannedSegment(result: CallJournalRead, scan: SegmentScan): void {
	if (scan.tornTailBytes > 0) result.damaged += 1;
	foldSegmentRows(result, scan.rows, undefined);
}

/** Fold scanned rows from `origin`; returns the origin the next row would take, so a later scan can continue. */
function foldSegmentRows(
	result: CallJournalRead,
	rows: SegmentScan["rows"],
	origin: ClockOrigin | undefined,
): ClockOrigin | undefined {
	for (const row of rows) {
		if (row.kind === "header") {
			origin = row.header.clockOrigin;
			result.writer = origin;
			result.modes = [...(result.modes ?? []), row.header.mode];
		} else if (row.kind === "record" && origin)
			result.records.push({ record: row.record, origin: row.record.origin ?? origin });
		else if (row.kind === "damaged") result.damaged += 1;
		else {
			if (row.kind === "skipped" && row.segment) origin = undefined;
			result.skipped += 1;
		}
	}
	return origin;
}

/**
 * One journal file's fold up to its last complete line, keyed by the file's identity so a rotation's rename keeps it.
 * Scanning is line-local, so folding the bytes from `offset` onto this state equals a cold scan of the whole file.
 */
interface CachedSegment {
	offset: number;
	/** The bytes just before `offset`: a rewrite in place that kept the size must not pass for the same file. */
	tail: Buffer;
	origin: ClockOrigin | undefined;
	/** Whether `read.damaged` counts a torn tail, which a later complete line replaces. */
	torn: 0 | 1;
	/** This file alone, as a cold read of its bytes would count it. */
	read: CallJournalRead;
}

const CACHED_TAIL_BYTES = 64;
// Directories whose folds this process keeps; each holds the records a cold read would return anyway.
const CACHED_DIRECTORIES_MAX = 16;
const journalCache = new Map<string, Map<string, CachedSegment>>();

function readCachedSegment(path: string, files: Map<string, CachedSegment>, seen: Map<string, CachedSegment>) {
	let entry: CachedSegment | undefined;
	let key = "";
	const read = (reuse: boolean) =>
		readRegularFileFromSync(path, (stats) => {
			key = `${stats.dev}:${stats.ino}`;
			entry = reuse ? files.get(key) : undefined;
			// A file shorter than the folded prefix was truncated or replaced: fold it again from the start.
			if (entry && stats.size < entry.offset) entry = undefined;
			return entry ? entry.offset - entry.tail.length : 0;
		});
	let bytes = read(true);
	if (entry && !bytes.bytes.subarray(0, entry.tail.length).equals(entry.tail)) bytes = read(false);
	const start = entry ? entry.tail.length : 0;
	const state: CachedSegment = entry ?? {
		offset: 0,
		tail: Buffer.alloc(0),
		origin: undefined,
		torn: 0,
		read: { records: [], skipped: 0, damaged: 0 },
	};
	const scan = scanTelemetrySegment(bytes.bytes.subarray(start));
	state.origin = foldSegmentRows(state.read, scan.rows, state.origin);
	const torn = scan.tornTailBytes > 0 ? 1 : 0;
	state.read.damaged += torn - state.torn;
	state.torn = torn;
	const end = start + scan.validBytes;
	state.offset = bytes.start + end;
	state.tail = Buffer.from(bytes.bytes.subarray(Math.max(0, end - CACHED_TAIL_BYTES), end));
	seen.set(key, state);
	return state;
}

/**
 * What `read` makes of a journal's files, oldest first, or null when there is no such journal. A rotation that renames
 * one meanwhile may have hidden records, so `read` starts over on the new listing.
 */
export function readJournalFilesSync<T>(directory: string, read: (files: readonly string[]) => T): T | null {
	const names = () => telemetryJournalFiles(readdirSync(directory));
	for (let retry = 0; retry < 3; retry += 1) {
		let files: string[];
		try {
			files = names();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw error;
		}
		try {
			const result = read(files);
			if (files.join("\n") === names().join("\n")) return result;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	throw new Error("call journal rotated repeatedly during read");
}

/**
 * Session switches already read their ledger synchronously; take the journal snapshot in that same cold path (#434).
 * `wanted` filters as `readCallJournal`'s does; a filtered read bypasses the fold cache, whose segments hold every kind.
 */
export function readCallJournalSync(directory: string, wanted?: readonly string[]): CallJournalRead {
	let seen = new Map<string, CachedSegment>();
	const read = readJournalFilesSync(directory, (files) => {
		const result: CallJournalRead = { records: [], skipped: 0, damaged: 0 };
		if (wanted !== undefined) {
			for (const file of files) {
				const bytes = readRegularFileFromSync(join(directory, file), () => 0).bytes;
				foldSegmentRows(result, runWhole(seekTelemetryRows(bytes, wanted)), undefined);
			}
			return result;
		}
		const cached = journalCache.get(directory) ?? new Map<string, CachedSegment>();
		seen = new Map();
		for (const file of files) {
			const segment = readCachedSegment(join(directory, file), cached, seen).read;
			for (const record of segment.records) result.records.push(record);
			result.skipped += segment.skipped;
			result.damaged += segment.damaged;
			if (segment.modes) result.modes = [...(result.modes ?? []), ...segment.modes];
			if (segment.writer) result.writer = segment.writer;
		}
		return result;
	});
	if (wanted === undefined) {
		journalCache.delete(directory);
		if (read !== null) journalCache.set(directory, seen);
		for (const oldest of journalCache.keys()) {
			if (journalCache.size <= CACHED_DIRECTORIES_MAX) break;
			journalCache.delete(oldest);
		}
	}
	return read ?? { records: [], skipped: 0, damaged: 0 };
}
