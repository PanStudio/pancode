// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Low-level durable remote spool file store for Single-Host SSH Recovery v1 (#41).
 *
 * Manages `<stateDir>/runs/remote-<runId>/` with mode 0700 directories, mode
 * 0600 regular files (`O_NOFOLLOW`), owner-checked per-run locking, sequential
 * AES-256-GCM record appends with exact `FileSpan` tracking, atomic fsynced
 * final `meta.json` publication, conflict quarantine, and tombstone-first
 * receipt cleanup.
 *
 * Exposes injectable `io`, `fault`, and `clock` seams (`SpoolStoreOptions`) so
 * fault-injection suites can cut every write, fsync, rename, and dir-fsync
 * without production environment backdoors.
 */

import { createHash, type Hash, randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
	constants as fsConstants,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	unlinkSync,
	utimesSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { makeDirectorySync } from "../core/make-directory.js";
import { pancodeStateDir } from "../core/xdg.js";
import {
	canonicalDeliveryJson,
	computeMetaMac,
	computeRootDigest,
	computeRunningMetaMac,
	DELIVERY_FILE_TO_LANE,
	DELIVERY_TTL_MS,
	type DeliveryFileName,
	type DeliveryKeys,
	type DeliveryLane,
	type DeliveryRecordWireFrame,
	type EncryptedRecordEnvelope,
	emptyFileSpan,
	encodeDeliveryRecordWireFrame,
	encryptDeliveryRecord,
	type FileSpan,
	type FinalSpoolMeta,
	laneKeyFor,
	parseEncryptedRecordEnvelopeLine,
	parseFinalSpoolMeta,
	parseQuarantineConflict,
	parseReceiptTombstone,
	parseRunningSpoolMeta,
	parseStrictJsonObject,
	type QuarantineConflict,
	type ReceiptTombstone,
	type RunningSpoolMeta,
} from "../lib/worker-wire/delivery-codec.js";
import type { WorkSummary } from "../lib/worker-wire/delivery-work.js";
import { DETACH_RUN_ID_RE } from "../lib/worker-wire/spec-contract.js";
import { observeProcessStartId, type SpoolClock, sampleSpoolClock, systemSpoolClock } from "./detach-expiry.js";

const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const LOCK_ACQUIRE_TIMEOUT_MS = 5_000;
const LOCK_POLL_MS = 10;

export interface SpoolStoreIo {
	openSync(path: string, flags: number, mode?: number): number;
	writeSync(fd: number, buffer: Uint8Array, offset: number, length: number): number;
	fsyncFileSync(fd: number): void;
	closeSync(fd: number): void;
	renameSync(oldPath: string, newPath: string): void;
	fsyncDirSync(dirPath: string): void;
	unlinkSync(path: string): void;
	rmDirSync(dirPath: string): void;
	mkdirSync(dirPath: string, mode: number): void;
}

export type SpoolFaultHook = (point: string, context?: Record<string, unknown>) => void;

export interface SpoolStoreOptions {
	io?: Partial<SpoolStoreIo>;
	fault?: SpoolFaultHook;
	clock?: SpoolClock;
}

export interface RemoteSpoolPaths {
	readonly stateDir: string;
	readonly runsDir: string;
	readonly dir: string;
	readonly lockPath: string;
	readonly runStateDir: string;
	readonly runningPath: string;
	readonly metaPath: string;
	readonly quarantinePath: string;
	readonly attachBeatPath: string;
	readonly bulk: string;
	readonly stderr: string;
	readonly inbox: string;
	readonly workBundle: string;
	readonly workFiles: string;
	receiptTombstonePath(deliveryId: string): string;
	expiredTombstonePath(deliveryId: string): string;
	filePath(file: DeliveryFileName): string;
}

export function resolveSpoolIo(overrides?: Partial<SpoolStoreIo>): SpoolStoreIo {
	return {
		openSync: overrides?.openSync ?? ((target, flags, mode) => openSync(target, flags, mode)),
		writeSync: overrides?.writeSync ?? ((fd, buffer, offset, length) => writeSync(fd, buffer, offset, length)),
		fsyncFileSync: overrides?.fsyncFileSync ?? ((fd) => fsyncSync(fd)),
		closeSync: overrides?.closeSync ?? ((fd) => closeSync(fd)),
		renameSync: overrides?.renameSync ?? ((oldPath, newPath) => renameSync(oldPath, newPath)),
		fsyncDirSync:
			overrides?.fsyncDirSync ??
			((dirPath) => {
				const fd = openSync(dirPath, fsConstants.O_RDONLY | O_NOFOLLOW);
				try {
					fsyncSync(fd);
				} catch (error) {
					const code = (error as NodeJS.ErrnoException).code;
					if (code !== "EINVAL" && code !== "EROFS") throw error;
				} finally {
					closeSync(fd);
				}
			}),
		unlinkSync: overrides?.unlinkSync ?? ((target) => unlinkSync(target)),
		rmDirSync: overrides?.rmDirSync ?? ((dirPath) => rmSync(dirPath, { recursive: true, force: true })),
		mkdirSync: overrides?.mkdirSync ?? ((dirPath, mode) => mkdirSync(dirPath, { mode })),
	};
}

export function remoteSpoolPaths(runId: string, stateDir: string = pancodeStateDir()): RemoteSpoolPaths {
	if (!DETACH_RUN_ID_RE.test(runId)) throw new Error(`invalid detach runId '${runId}'`);
	const runsDir = join(stateDir, "runs");
	const dir = join(runsDir, `remote-${runId}`);
	const runStateDir = join(runsDir, runId);
	const files: Record<DeliveryFileName, string> = {
		"bulk.ndjson": join(dir, "bulk.ndjson"),
		"stderr.log": join(dir, "stderr.log"),
		"inbox.ndjson": join(dir, "inbox.ndjson"),
		"work.bundle.enc": join(dir, "work.bundle.enc"),
		"work-files.enc": join(dir, "work-files.enc"),
	};
	return {
		stateDir,
		runsDir,
		dir,
		lockPath: join(runsDir, `.lock-remote-${runId}`),
		runStateDir,
		runningPath: join(dir, "running.json"),
		metaPath: join(dir, "meta.json"),
		quarantinePath: join(dir, "quarantine-conflict.json"),
		attachBeatPath: join(dir, ".attach-beat"),
		bulk: files["bulk.ndjson"],
		stderr: files["stderr.log"],
		inbox: files["inbox.ndjson"],
		workBundle: files["work.bundle.enc"],
		workFiles: files["work-files.enc"],
		receiptTombstonePath(deliveryId: string): string {
			return join(runStateDir, `receipt-${deliveryId}.json`);
		},
		expiredTombstonePath(deliveryId: string): string {
			return join(runStateDir, `expired-${deliveryId}.json`);
		},
		filePath(file: DeliveryFileName): string {
			return files[file];
		},
	};
}

/** Verify `dir` is an existing real directory owned by this UID, tightening mode to 0700 if needed. */
export function assertOwnedSpoolDir(dir: string): void {
	const stat = lstatSync(dir);
	if (!stat.isDirectory()) throw new Error("detach spool path is not a directory");
	if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
		throw new Error("detach spool directory is owned by another user");
	}
	if ((stat.mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

/** Verify `filePath` is a regular non-symlink, single-link file owned by this UID. */
function assertOwnedRegularFile(filePath: string): void {
	const stat = lstatSync(filePath);
	if (!stat.isFile()) throw new Error("detach spool entry is not a regular file");
	if (stat.nlink > 1) throw new Error("detach spool entry must not be hardlinked");
	if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
		throw new Error("detach spool entry is owned by another user");
	}
}

function writeAllSync(io: SpoolStoreIo, fd: number, data: Buffer): void {
	let offset = 0;
	while (offset < data.byteLength) {
		const written = io.writeSync(fd, data, offset, data.byteLength - offset);
		if (written <= 0) throw new Error("short write made zero progress");
		offset += written;
	}
}

let tempCounter = 0;

function writeAtomicDurableSync(
	targetPath: string,
	contents: string | Buffer,
	io: SpoolStoreIo,
	fault: SpoolFaultHook | undefined,
	faultPrefix: string,
): void {
	const dir = dirname(targetPath);
	const base = basename(targetPath);
	tempCounter += 1;
	const tempPath = join(dir, `.${base}.tmp-${process.pid}-${tempCounter}-${randomBytes(6).toString("hex")}`);
	const buf = typeof contents === "string" ? Buffer.from(contents, "utf8") : contents;
	let tempCreated = false;
	try {
		const fd = io.openSync(tempPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | O_NOFOLLOW, 0o600);
		tempCreated = true;
		try {
			fault?.(`${faultPrefix}.write`, { path: targetPath, bytes: buf.byteLength });
			writeAllSync(io, fd, buf);
			fault?.(`${faultPrefix}.fsync`, { path: targetPath });
			io.fsyncFileSync(fd);
		} finally {
			io.closeSync(fd);
		}
		fault?.(`${faultPrefix}.rename`, { path: targetPath });
		io.renameSync(tempPath, targetPath);
		tempCreated = false;
		io.fsyncDirSync(dir);
		fault?.(`${faultPrefix}.dirsync`, { dir });
	} catch (error) {
		if (tempCreated) {
			try {
				io.unlinkSync(tempPath);
			} catch {
				// Best-effort temp cleanup.
			}
		}
		throw error;
	}
}

function isPidAlive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 1) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function tryAcquireLockOnce(lockPath: string, io: SpoolStoreIo): (() => void) | null {
	const nonce = randomBytes(8).toString("hex");
	const payload = Buffer.from(
		`${JSON.stringify({ pid: process.pid, startId: observeProcessStartId(process.pid), nonce })}\n`,
		"utf8",
	);
	try {
		const fd = io.openSync(lockPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | O_NOFOLLOW, 0o600);
		try {
			writeAllSync(io, fd, payload);
			io.fsyncFileSync(fd);
		} finally {
			io.closeSync(fd);
		}
		let released = false;
		return () => {
			if (released) return;
			released = true;
			try {
				const checkFd = openSync(lockPath, fsConstants.O_RDONLY | O_NOFOLLOW);
				let raw: string;
				try {
					raw = readFileSync(checkFd, "utf8");
				} finally {
					closeSync(checkFd);
				}
				const parsed = JSON.parse(raw) as { nonce?: unknown };
				if (parsed.nonce === nonce) io.unlinkSync(lockPath);
			} catch {
				// Lock already removed or unreadable.
			}
		};
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		// Inspect existing holder; reclaim only when holder is proven dead or PID-reused.
		try {
			const stat = lstatSync(lockPath);
			if (!stat.isFile() || (typeof process.getuid === "function" && stat.uid !== process.getuid())) {
				return null;
			}
			const readFd = openSync(lockPath, fsConstants.O_RDONLY | O_NOFOLLOW);
			let raw: string;
			try {
				raw = readFileSync(readFd, "utf8");
			} finally {
				closeSync(readFd);
			}
			const holder = JSON.parse(raw) as { pid?: unknown; startId?: unknown };
			const pid = typeof holder.pid === "number" && Number.isSafeInteger(holder.pid) ? holder.pid : null;
			if (pid === null) return null;
			if (pid !== process.pid && !isPidAlive(pid)) {
				try {
					io.unlinkSync(lockPath);
				} catch {
					// Another contender unlinked first.
				}
				return null;
			}
			const recordedStart = typeof holder.startId === "string" ? holder.startId : null;
			const currentStart = observeProcessStartId(pid);
			if (pid !== process.pid && recordedStart !== null && currentStart !== null && recordedStart !== currentStart) {
				try {
					io.unlinkSync(lockPath);
				} catch {
					// Another contender unlinked first.
				}
			}
		} catch {
			// Contention or transient read failure; retry.
		}
		return null;
	}
}

/** Acquire the per-run owner-checked spool lock synchronously with bounded backoff. */
function withSpoolLockSync<T>(
	paths: RemoteSpoolPaths,
	io: SpoolStoreIo,
	fn: () => T,
	timeoutMs = LOCK_ACQUIRE_TIMEOUT_MS,
): T {
	makeDirectorySync(paths.runsDir, 0o700);
	assertOwnedSpoolDir(paths.runsDir);
	const deadline = Date.now() + timeoutMs;
	const waitBuf = new Int32Array(new SharedArrayBuffer(4));
	for (;;) {
		const release = tryAcquireLockOnce(paths.lockPath, io);
		if (release !== null) {
			try {
				return fn();
			} finally {
				release();
			}
		}
		if (Date.now() >= deadline) {
			throw new Error(`timed out acquiring spool lock for '${paths.dir}'`);
		}
		Atomics.wait(waitBuf, 0, 0, LOCK_POLL_MS);
	}
}

/** Acquire the per-run owner-checked spool lock asynchronously with bounded polling. */
export async function withSpoolLockAsync<T>(
	paths: RemoteSpoolPaths,
	io: SpoolStoreIo,
	fn: () => Promise<T> | T,
	timeoutMs = LOCK_ACQUIRE_TIMEOUT_MS,
): Promise<T> {
	makeDirectorySync(paths.runsDir, 0o700);
	assertOwnedSpoolDir(paths.runsDir);
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const release = tryAcquireLockOnce(paths.lockPath, io);
		if (release !== null) {
			try {
				return await fn();
			} finally {
				release();
			}
		}
		if (Date.now() >= deadline) {
			throw new Error(`timed out acquiring spool lock for '${paths.dir}'`);
		}
		await sleep(LOCK_POLL_MS);
	}
}

interface ActiveLaneFile {
	readonly file: DeliveryFileName;
	readonly lane: DeliveryLane;
	readonly path: string;
	fd: number | null;
	bytes: number;
	count: number;
	firstSeq: number | null;
	lastSeq: number | null;
	hash: Hash;
}

function createLaneTracker(file: DeliveryFileName, path: string, fd: number | null): ActiveLaneFile {
	return {
		file,
		lane: DELIVERY_FILE_TO_LANE[file],
		path,
		fd,
		bytes: 0,
		count: 0,
		firstSeq: null,
		lastSeq: null,
		hash: createHash("sha256"),
	};
}

function finalizeSpan(tracker: ActiveLaneFile): FileSpan {
	if (tracker.count === 0) return emptyFileSpan();
	return {
		bytes: tracker.bytes,
		sha256: tracker.hash.digest("hex"),
		count: tracker.count,
		firstSeq: tracker.firstSeq,
		lastSeq: tracker.lastSeq,
	};
}

/**
 * Scan and validate one encrypted spool file from disk, computing exact stored
 * byte length, SHA-256 over envelope bytes + LFs, count, and contiguous seq range.
 */
function measureEncryptedSpoolFile(filePath: string, expectedStartSeq = 1): FileSpan {
	if (!existsSync(filePath)) return emptyFileSpan();
	assertOwnedRegularFile(filePath);
	const fd = openSync(filePath, fsConstants.O_RDONLY | O_NOFOLLOW);
	let raw: Buffer;
	try {
		raw = readFileSync(fd);
	} finally {
		closeSync(fd);
	}
	if (raw.byteLength === 0) return emptyFileSpan();
	if (raw[raw.byteLength - 1] !== 0x0a) {
		throw new Error(`spool file '${filePath}' does not end on a record newline`);
	}
	const text = raw.toString("utf8");
	const lines = text.slice(0, -1).split("\n");
	let expectedSeq = expectedStartSeq;
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index] as string;
		const env = parseEncryptedRecordEnvelopeLine(line, `${filePath}:${index + 1}`);
		if (env.seq !== expectedSeq) {
			throw new Error(`spool file '${filePath}' sequence gap: expected ${expectedSeq}, got ${env.seq}`);
		}
		expectedSeq += 1;
	}
	return {
		bytes: raw.byteLength,
		sha256: createHash("sha256").update(raw).digest("hex"),
		count: lines.length,
		firstSeq: expectedStartSeq,
		lastSeq: expectedStartSeq + lines.length - 1,
	};
}

/** Read and parse a JSON file safely with `O_NOFOLLOW` and regular-file ownership checks. */
function readOwnedJsonObject(filePath: string, source: string): Record<string, unknown> | null {
	if (!existsSync(filePath)) return null;
	assertOwnedRegularFile(filePath);
	const fd = openSync(filePath, fsConstants.O_RDONLY | O_NOFOLLOW);
	let raw: string;
	try {
		raw = readFileSync(fd, "utf8").trim();
	} finally {
		closeSync(fd);
	}
	return parseStrictJsonObject(raw, source);
}

export function readRunningSpoolMeta(paths: RemoteSpoolPaths): RunningSpoolMeta | null {
	try {
		const obj = readOwnedJsonObject(paths.runningPath, "running.json");
		return obj === null ? null : parseRunningSpoolMeta(obj, "running.json");
	} catch {
		return null;
	}
}

export function readFinalSpoolMeta(paths: RemoteSpoolPaths): FinalSpoolMeta | null {
	try {
		const obj = readOwnedJsonObject(paths.metaPath, "meta.json");
		return obj === null ? null : parseFinalSpoolMeta(obj, "meta.json");
	} catch {
		return null;
	}
}

export function readQuarantineConflict(paths: RemoteSpoolPaths): QuarantineConflict | null {
	try {
		const obj = readOwnedJsonObject(paths.quarantinePath, "quarantine-conflict.json");
		return obj === null ? null : parseQuarantineConflict(obj, "quarantine-conflict.json");
	} catch {
		return null;
	}
}

export function readReceiptTombstone(paths: RemoteSpoolPaths, deliveryId: string): ReceiptTombstone | null {
	try {
		const obj = readOwnedJsonObject(paths.receiptTombstonePath(deliveryId), "receipt-tombstone");
		return obj === null ? null : parseReceiptTombstone(obj, "receipt-tombstone");
	} catch {
		return null;
	}
}

/**
 * Revalidate all stored data files against a visible `FinalSpoolMeta` and fsync
 * files + spool directory so a crash around rename/dir-fsync is durably healed
 * before serving or returning status.
 */
export function revalidateAndResyncFinalSpool(
	paths: RemoteSpoolPaths,
	meta: FinalSpoolMeta,
	io: SpoolStoreIo,
): boolean {
	try {
		assertOwnedSpoolDir(paths.dir);
		const checkSpan = (file: DeliveryFileName, expected: FileSpan, startSeq: number): boolean => {
			const filePath = paths.filePath(file);
			if (expected.count === 0 && !existsSync(filePath)) return true;
			const actual = measureEncryptedSpoolFile(filePath, startSeq);
			if (
				actual.bytes !== expected.bytes ||
				actual.sha256 !== expected.sha256 ||
				actual.count !== expected.count ||
				actual.firstSeq !== expected.firstSeq ||
				actual.lastSeq !== expected.lastSeq
			) {
				return false;
			}
			const fd = io.openSync(filePath, fsConstants.O_RDONLY | O_NOFOLLOW);
			try {
				io.fsyncFileSync(fd);
			} finally {
				io.closeSync(fd);
			}
			return true;
		};
		if (!checkSpan("bulk.ndjson", meta.lanes.bulk, 1)) return false;
		if (!checkSpan("stderr.log", meta.lanes.stderr, 1)) return false;
		if (!checkSpan("inbox.ndjson", meta.lanes.inbox, 1)) return false;
		if (meta.lanes.work !== null) {
			if (!checkSpan("work.bundle.enc", meta.lanes.work.bundle, 1)) return false;
			const filesStart = meta.lanes.work.bundle.count > 0 ? (meta.lanes.work.bundle.lastSeq as number) + 1 : 1;
			if (!checkSpan("work-files.enc", meta.lanes.work.files, filesStart)) return false;
		}
		const metaFd = io.openSync(paths.metaPath, fsConstants.O_RDONLY | O_NOFOLLOW);
		try {
			io.fsyncFileSync(metaFd);
		} finally {
			io.closeSync(metaFd);
		}
		io.fsyncDirSync(paths.dir);
		return true;
	} catch {
		return false;
	}
}

/**
 * Append one authenticated plaintext control line from `--attach` into `inbox.ndjson`
 * under the per-run spool lock. Returns false if `meta.json` has already finalized
 * (inbox frozen).
 */
export async function appendEncryptedInboxRecord(input: {
	paths: RemoteSpoolPaths;
	deliveryId: string;
	keys: DeliveryKeys;
	plaintextLine: string;
	storeOptions?: SpoolStoreOptions;
}): Promise<{ accepted: boolean; seq: number }> {
	const io = resolveSpoolIo(input.storeOptions?.io);
	const fault = input.storeOptions?.fault;
	return withSpoolLockAsync(input.paths, io, () => {
		if (existsSync(input.paths.metaPath)) {
			return { accepted: false, seq: 0 };
		}
		assertOwnedSpoolDir(input.paths.dir);
		const currentSpan = measureEncryptedSpoolFile(input.paths.inbox, 1);
		const nextSeq = currentSpan.count + 1;
		const { line } = encryptDeliveryRecord({
			key: input.keys.inbox,
			deliveryId: input.deliveryId,
			lane: "inbox",
			seq: nextSeq,
			plaintext: input.plaintextLine,
		});
		const buf = Buffer.from(line, "utf8");
		const fd = io.openSync(
			input.paths.inbox,
			fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | O_NOFOLLOW,
			0o600,
		);
		try {
			fault?.("inbox.accept", { seq: nextSeq, bytes: buf.byteLength });
			fault?.("record.append", { file: "inbox.ndjson", lane: "inbox", seq: nextSeq });
			writeAllSync(io, fd, buf);
			fault?.("record.fsync", { file: "inbox.ndjson", lane: "inbox", seq: nextSeq });
			io.fsyncFileSync(fd);
		} finally {
			io.closeSync(fd);
		}
		return { accepted: true, seq: nextSeq };
	});
}

/** Record an authenticated conflict quarantine without extending the delivery's original TTL. */
export async function writeConflictQuarantine(
	paths: RemoteSpoolPaths,
	conflict: QuarantineConflict,
	storeOptions?: SpoolStoreOptions,
): Promise<void> {
	const io = resolveSpoolIo(storeOptions?.io);
	const fault = storeOptions?.fault;
	await withSpoolLockAsync(paths, io, () => {
		assertOwnedSpoolDir(paths.dir);
		const body = `${canonicalDeliveryJson(conflict)}\n`;
		writeAtomicDurableSync(paths.quarantinePath, body, io, fault, "quarantine");
	});
}

/**
 * Durably record receipt acceptance tombstone OUTSIDE the removable spool BEFORE
 * removing `<stateDir>/runs/remote-<runId>/`, then fsync parent directories.
 */
export async function acceptReceiptAndPurgeSpool(
	paths: RemoteSpoolPaths,
	tombstone: ReceiptTombstone,
	storeOptions?: SpoolStoreOptions,
): Promise<void> {
	const io = resolveSpoolIo(storeOptions?.io);
	const fault = storeOptions?.fault;
	await withSpoolLockAsync(paths, io, () => {
		const made = makeDirectorySync(paths.runStateDir, 0o700);
		assertOwnedSpoolDir(paths.runStateDir);
		for (const dir of made) io.fsyncDirSync(dirname(dir));

		const tombstonePath = paths.receiptTombstonePath(tombstone.deliveryId);
		const body = `${canonicalDeliveryJson(tombstone)}\n`;
		fault?.("receipt.tombstone", { deliveryId: tombstone.deliveryId, root: tombstone.root });
		writeAtomicDurableSync(tombstonePath, body, io, fault, "receipt.tombstone");

		if (existsSync(paths.dir)) {
			fault?.("cleanup.unlink", { dir: paths.dir });
			io.rmDirSync(paths.dir);
			io.fsyncDirSync(paths.runsDir);
			fault?.("cleanup.dirsync", { dir: paths.runsDir });
		}
	});
}

/** Complete interrupted spool removal when an authenticated matching receipt tombstone already exists. */
export async function completeReceiptCleanupIfNeeded(
	paths: RemoteSpoolPaths,
	storeOptions?: SpoolStoreOptions,
): Promise<void> {
	const io = resolveSpoolIo(storeOptions?.io);
	const fault = storeOptions?.fault;
	await withSpoolLockAsync(paths, io, () => {
		if (!existsSync(paths.dir)) return;
		fault?.("cleanup.unlink", { dir: paths.dir });
		io.rmDirSync(paths.dir);
		io.fsyncDirSync(paths.runsDir);
		fault?.("cleanup.dirsync", { dir: paths.runsDir });
	});
}

export interface RemoteSpoolWriter {
	readonly paths: RemoteSpoolPaths;
	readonly runningMeta: RunningSpoolMeta;
	appendEncryptedRecord(
		file: "bulk.ndjson" | "stderr.log" | "work.bundle.enc" | "work-files.enc",
		plaintext: string | Uint8Array,
	): { seq: number; envelope: EncryptedRecordEnvelope; wireFrameLine: string };
	touchRunningHeartbeat(): void;
	commitFinalMeta(input: { exitCode: number; work: WorkSummary | null; includeWorkLanes: boolean }): FinalSpoolMeta;
	closeWithoutCommit(): void;
}

/**
 * Create a brand-new remote spool directory exclusively (`mkdir` without
 * recursive overwrite), write authenticated `running.json`, and open writable
 * lane descriptors. Refuses to start if the host clock cannot supply trusted
 * boot identity and boottime or if the spool directory already exists.
 */
export function createRemoteSpoolWriter(input: {
	runId: string;
	deliveryId: string;
	attempt: number;
	specDigest: string;
	receiptPublicKey: string;
	pid: number;
	processGroupId: number | null;
	keys: DeliveryKeys;
	stateDir?: string;
	storeOptions?: SpoolStoreOptions;
}): RemoteSpoolWriter {
	const io = resolveSpoolIo(input.storeOptions?.io);
	const fault = input.storeOptions?.fault;
	const clock = input.storeOptions?.clock ?? systemSpoolClock();
	const startSample = sampleSpoolClock(clock);
	if (startSample === null) {
		throw new Error("cannot open recoverable SSH spool: host boot identity or boottime clock is unavailable");
	}
	const paths = remoteSpoolPaths(input.runId, input.stateDir);
	const madeRuns = makeDirectorySync(paths.runsDir, 0o700);
	assertOwnedSpoolDir(paths.runsDir);
	for (const created of madeRuns) io.fsyncDirSync(dirname(created));

	const initialized = withSpoolLockSync(paths, io, () => {
		fault?.("spool.open", { runId: input.runId, deliveryId: input.deliveryId });
		// Exclusive create: collides rather than truncating an existing delivery for this runId.
		io.mkdirSync(paths.dir, 0o700);
		io.fsyncDirSync(paths.runsDir);
		assertOwnedSpoolDir(paths.dir);

		const openExclusive = (filePath: string): number =>
			io.openSync(filePath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | O_NOFOLLOW, 0o600);

		const bulkFd = openExclusive(paths.bulk);
		const stderrFd = openExclusive(paths.stderr);
		const inboxFd = openExclusive(paths.inbox);
		io.fsyncFileSync(inboxFd);
		io.closeSync(inboxFd);

		const beatFd = openExclusive(paths.attachBeatPath);
		io.closeSync(beatFd);
		try {
			utimesSync(paths.attachBeatPath, 0, 0);
		} catch {
			// Best-effort initial zero timestamp for attach liveness file.
		}

		const bulk = createLaneTracker("bulk.ndjson", paths.bulk, bulkFd);
		const stderr = createLaneTracker("stderr.log", paths.stderr, stderrFd);
		const workBundle = createLaneTracker("work.bundle.enc", paths.workBundle, null);
		const workFiles = createLaneTracker("work-files.enc", paths.workFiles, null);

		const runningWithoutMac: Omit<RunningSpoolMeta, "mac"> = {
			version: 1,
			runId: input.runId,
			deliveryId: input.deliveryId,
			attempt: input.attempt,
			specDigest: input.specDigest,
			receiptPublicKey: input.receiptPublicKey,
			pid: input.pid,
			processGroupId: input.processGroupId,
			processStartId: observeProcessStartId(input.pid),
			startBootId: startSample.bootId,
			startElapsedMs: startSample.bootElapsedMs,
		};
		const running: RunningSpoolMeta = {
			...runningWithoutMac,
			mac: computeRunningMetaMac(input.keys.metaMac, runningWithoutMac),
		};
		writeAtomicDurableSync(paths.runningPath, `${canonicalDeliveryJson(running)}\n`, io, fault, "running");
		io.fsyncDirSync(paths.dir);
		return { bulk, stderr, workBundle, workFiles, running };
	});
	const {
		bulk: bulkTracker,
		stderr: stderrTracker,
		workBundle: workBundleTracker,
		workFiles: workFilesTracker,
		running: runningMeta,
	} = initialized;

	let frozen = false;
	let nextWorkSeq = 1;
	let workFilesStarted = false;

	const closeTracker = (tracker: ActiveLaneFile, syncFirst: boolean): void => {
		const fd = tracker.fd;
		if (fd === null) return;
		tracker.fd = null;
		try {
			if (syncFirst) {
				fault?.("data.sync", { file: tracker.file });
				io.fsyncFileSync(fd);
			}
		} finally {
			io.closeSync(fd);
		}
	};

	const ensureWorkFd = (tracker: ActiveLaneFile): number => {
		if (tracker.fd !== null) return tracker.fd;
		const fd = io.openSync(
			tracker.path,
			fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | O_NOFOLLOW,
			0o600,
		);
		tracker.fd = fd;
		return fd;
	};

	return {
		paths,
		runningMeta,
		appendEncryptedRecord(file, plaintext) {
			if (frozen) throw new Error(`cannot append to frozen spool file '${file}'`);
			let tracker: ActiveLaneFile;
			let seq: number;
			if (file === "bulk.ndjson") {
				tracker = bulkTracker;
				seq = tracker.count + 1;
			} else if (file === "stderr.log") {
				tracker = stderrTracker;
				seq = tracker.count + 1;
			} else if (file === "work.bundle.enc") {
				if (workFilesStarted) {
					throw new Error("work.bundle.enc cannot be appended after work-files.enc started");
				}
				tracker = workBundleTracker;
				seq = nextWorkSeq;
				nextWorkSeq += 1;
			} else {
				workFilesStarted = true;
				tracker = workFilesTracker;
				seq = nextWorkSeq;
				nextWorkSeq += 1;
			}
			const fd = file === "work.bundle.enc" || file === "work-files.enc" ? ensureWorkFd(tracker) : tracker.fd;
			if (fd === null) throw new Error(`spool file '${file}' descriptor is closed`);

			const { envelope, line } = encryptDeliveryRecord({
				key: laneKeyFor(input.keys, tracker.lane),
				deliveryId: input.deliveryId,
				lane: tracker.lane,
				seq,
				plaintext,
			});
			const buf = Buffer.from(line, "utf8");
			fault?.("record.append", { file, lane: tracker.lane, seq, bytes: buf.byteLength });
			writeAllSync(io, fd, buf);
			tracker.bytes += buf.byteLength;
			tracker.count += 1;
			if (tracker.firstSeq === null) tracker.firstSeq = seq;
			tracker.lastSeq = seq;
			tracker.hash.update(buf);

			const wireFrame: DeliveryRecordWireFrame = {
				type: "delivery_record",
				deliveryId: input.deliveryId,
				lane: tracker.lane,
				file,
				record: envelope,
			};
			return { seq, envelope, wireFrameLine: `${encodeDeliveryRecordWireFrame(wireFrame)}\n` };
		},
		touchRunningHeartbeat(): void {
			if (frozen) return;
			try {
				const now = new Date();
				utimesSync(paths.runningPath, now, now);
			} catch {
				// Best-effort liveness touch; running.json contents remain unchanged.
			}
		},
		commitFinalMeta({ exitCode, work, includeWorkLanes }): FinalSpoolMeta {
			return withSpoolLockSync(paths, io, () => {
				if (frozen) throw new Error("spool final meta already committed");
				frozen = true;
				fault?.("spool.freeze", { runId: input.runId, deliveryId: input.deliveryId });

				// Ensure empty work files exist on disk when work lanes are part of this delivery.
				if (includeWorkLanes) {
					if (workBundleTracker.fd === null && !existsSync(paths.workBundle)) {
						ensureWorkFd(workBundleTracker);
					}
					if (workFilesTracker.fd === null && !existsSync(paths.workFiles)) {
						ensureWorkFd(workFilesTracker);
					}
				}

				closeTracker(bulkTracker, true);
				closeTracker(stderrTracker, true);
				closeTracker(workBundleTracker, true);
				closeTracker(workFilesTracker, true);

				// Seal & measure inbox.ndjson under lock before publishing meta.json.
				const inboxSpan = measureEncryptedSpoolFile(paths.inbox, 1);
				const inboxFd = io.openSync(paths.inbox, fsConstants.O_RDONLY | O_NOFOLLOW);
				try {
					fault?.("data.sync", { file: "inbox.ndjson" });
					io.fsyncFileSync(inboxFd);
				} finally {
					io.closeSync(inboxFd);
				}
				io.fsyncDirSync(paths.dir);

				const finishSample = sampleSpoolClock(clock);
				if (finishSample === null) {
					throw new Error("cannot commit final spool meta: host boot identity or boottime clock is unavailable");
				}

				const normalizedExit = Number.isSafeInteger(exitCode) && exitCode >= 0 && exitCode <= 255 ? exitCode : 1;
				const bulkSpan = finalizeSpan(bulkTracker);
				const stderrSpan = finalizeSpan(stderrTracker);
				const workLanes = includeWorkLanes
					? { bundle: finalizeSpan(workBundleTracker), files: finalizeSpan(workFilesTracker) }
					: null;
				if ((workLanes === null) !== (work === null)) {
					throw new Error("work lanes and work summary presence disagree at final commit");
				}
				const lanes: FinalSpoolMeta["lanes"] = {
					bulk: bulkSpan,
					stderr: stderrSpan,
					inbox: inboxSpan,
					work: workLanes,
				};
				const rootDigest = computeRootDigest({
					deliveryId: input.deliveryId,
					runId: input.runId,
					attempt: input.attempt,
					specDigest: input.specDigest,
					exitCode: normalizedExit,
					finalBulkSeq: bulkSpan.count,
					finalControlSeq: stderrSpan.count,
					lanes,
					work,
				});
				const metaWithoutMac: Omit<FinalSpoolMeta, "mac"> = {
					version: 1,
					runId: input.runId,
					deliveryId: input.deliveryId,
					attempt: input.attempt,
					specDigest: input.specDigest,
					receiptPublicKey: input.receiptPublicKey,
					exitCode: normalizedExit,
					finalBulkSeq: bulkSpan.count,
					finalControlSeq: stderrSpan.count,
					lanes,
					work,
					finishedBootId: finishSample.bootId,
					finishedMonotonicMs: finishSample.bootElapsedMs,
					expiresAfterMs: DELIVERY_TTL_MS,
					rootDigest,
				};
				const finalMeta: FinalSpoolMeta = {
					...metaWithoutMac,
					mac: computeMetaMac(input.keys.metaMac, metaWithoutMac),
				};
				// Validate our own committed structure before publication.
				parseFinalSpoolMeta(finalMeta, "commitFinalMeta");
				writeAtomicDurableSync(paths.metaPath, `${canonicalDeliveryJson(finalMeta)}\n`, io, fault, "meta");
				return finalMeta;
			});
		},
		closeWithoutCommit(): void {
			frozen = true;
			for (const tracker of [bulkTracker, stderrTracker, workBundleTracker, workFilesTracker]) {
				try {
					closeTracker(tracker, false);
				} catch {
					// Best-effort descriptor close on abort/error.
				}
			}
		},
	};
}
