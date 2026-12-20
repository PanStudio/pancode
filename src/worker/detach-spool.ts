// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Encrypted remote spool lifecycle, `pancode worker --attach` (attach / status /
 * receipt), and v1-fenced `pancode worker --reap` for Single-Host SSH Recovery v1 (#41).
 *
 * Deletion authority belongs exclusively to a verified Ed25519 home receipt over
 * the locally verified root digest, or expiry past the 8-hour suspend-inclusive
 * boot-clock horizon. Live completion and `--attach` replay never delete spools.
 */

import {
	closeSync,
	existsSync,
	constants as fsConstants,
	fstatSync,
	openSync,
	readFileSync,
	readSync,
	rmSync,
	statSync,
	utimesSync,
} from "node:fs";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as sleep } from "node:timers/promises";
import { makeDirectorySync } from "../core/make-directory.js";
import { safeResourceWrite } from "../core/safe-resource-write.js";
import { flushStdout } from "../core/termination.js";
import { pancodeStateDir } from "../core/xdg.js";
import {
	type AttachHandshakeRequest,
	canonicalDeliveryJson,
	computeReceiptConfirmMac,
	computeStatusMac,
	computeTombstoneMac,
	DELIVERY_FILE_TO_LANE,
	DELIVERY_ID_RE,
	DELIVERY_TOKEN_RE,
	DELIVERY_TTL_MS,
	type DeliveryFileName,
	type DeliveryKeys,
	type DeliveryStatusResponse,
	decryptDeliveryRecord,
	deriveDeliveryKeys,
	encodeDeliveryRecordWireFrame,
	type FinalSpoolMeta,
	maskDeliveryDiagnostics,
	parseAttachHandshakeRequest,
	parseEncryptedRecordEnvelopeLine,
	parseStrictJsonObject,
	type QuarantineConflict,
	type ReceiptConfirmedResponse,
	type ReceiptTombstone,
	type RunningSpoolMeta,
	SHA256_HEX_RE,
	validateEd25519PublicKeyBase64,
	verifyHomeReceiptSignature,
	verifyMetaMac,
	verifyRunningMetaMac,
	verifyTombstoneMac,
} from "../lib/worker-wire/delivery-codec.js";
import type { WorkChunkPayload, WorkReturnPolicy, WorkSummary } from "../lib/worker-wire/delivery-work.js";
import {
	encodeControlFrame,
	WORKER_DETACH_EXITED_MARKER,
	WORKER_DETACH_RECORD_MARKER,
	WORKER_STDIN_FRAME_MAX_BYTES,
	withinFrameBudget,
} from "../lib/worker-wire/protocol.js";
import { DETACH_RUN_ID_RE, validWorkerProcessId } from "../lib/worker-wire/spec-contract.js";
import { emitControlFrame } from "./control-lane.js";
import {
	evaluateSpoolExpiry,
	observeProcessStartId,
	type SpoolClock,
	type SpoolExpiryReason,
	sampleSpoolClock,
	scheduleDetachedExpirySweep,
	sweepExpiredRemoteSpools,
	systemSpoolClock,
} from "./detach-expiry.js";
import {
	acceptReceiptAndPurgeSpool,
	appendEncryptedInboxRecord,
	assertOwnedSpoolDir,
	completeReceiptCleanupIfNeeded,
	createRemoteSpoolWriter,
	type RemoteSpoolPaths,
	readFinalSpoolMeta,
	readQuarantineConflict,
	readReceiptTombstone,
	readRunningSpoolMeta,
	remoteSpoolPaths,
	resolveSpoolIo,
	revalidateAndResyncFinalSpool,
	type SpoolFaultHook,
	type SpoolStoreIo,
	type SpoolStoreOptions,
	withSpoolLockAsync,
	writeConflictQuarantine,
} from "./detach-store.js";
import { exportRemoteWorkToSpool, type InitialWorkInventory, snapshotInitialWorkInventory } from "./detach-work.js";

const ATTACH_EXIT_REFUSED = 2;
const ATTACH_EXIT_CONFLICT = 3;
const ATTACH_EXIT_STALE = 75;
const ATTACH_EXIT_SPOOL_GONE = 76;
const ATTACH_EXIT_UNEXPECTED = 77;
export const ATTACH_EXIT_EXPIRED = 78;

const TAIL_POLL_MS = 50;
const ATTACH_HEARTBEAT_MS = 1_000;
const ATTACH_LIVE_MS = 5_000;
const WORKER_HEARTBEAT_FRESH_MS = 5_000;
const WORKER_HEARTBEAT_DEAD_MS = 15_000;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

const ALLOWED_ATTACH_INBOX_TYPES = new Set([
	"steer",
	"permission_decision",
	"permission_hold",
	"hook_result",
	"ledger_delta",
]);

export interface OpenWorkerDetachSpoolOptions {
	runId: string;
	deliveryId: string;
	attempt: number;
	specDigest: string;
	token: string;
	receiptPublicKey: string;
	pid: number;
	processGroupId?: number | null;
	agentId?: string;
	workReturn?: WorkReturnPolicy;
	stateDir?: string;
	clock?: SpoolClock;
	io?: Partial<SpoolStoreIo>;
	fault?: SpoolFaultHook;
	scheduleSweeper?: boolean;
	diagnosticSecrets?: ReadonlyArray<string>;
	onSpoolError?: (error: unknown, spoolDir: string) => void;
}

export interface WorkerDetachSpool {
	readonly dir: string;
	readonly deliveryId: string;
	readonly attempt: number;
	appendBulk(plaintextLine: string): string;
	appendControl(plaintextControlLine: string): string;
	appendDiagnostic(text: string): void;
	touchHeartbeat(): void;
	isAttachLive(): boolean;
	startInboxTail(onPlaintextLine: (line: string) => void): void;
	finish(exitCode: number, opts?: { exportWork?: boolean }): Promise<FinalSpoolMeta>;
	writeLiveCompletionTailRecords(stdout?: NodeJS.WritableStream): Promise<boolean>;
	closeOnFailure(): void;
}

export interface RunWorkerAttachOptions {
	clock?: SpoolClock;
	io?: Partial<SpoolStoreIo>;
	fault?: SpoolFaultHook;
	stdin?: NodeJS.ReadableStream;
	stdout?: NodeJS.WritableStream;
	stderr?: NodeJS.WritableStream;
}

interface LegacySpoolMeta {
	runId: string;
	pid: number;
	state: "running" | "exited";
}

function targetAlive(target: number): boolean {
	if (!Number.isSafeInteger(target) || target === 0 || target === -1) return false;
	try {
		process.kill(target, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function mtimeAgeMs(filePath: string): number | null {
	try {
		return Math.abs(Date.now() - statSync(filePath).mtimeMs);
	} catch {
		return null;
	}
}

function touchMtime(filePath: string): void {
	try {
		const now = new Date();
		utimesSync(filePath, now, now);
	} catch {
		// Best-effort liveness beat touch.
	}
}

function totalLaneBytes(meta: FinalSpoolMeta): number {
	const workBytes = meta.lanes.work === null ? 0 : meta.lanes.work.bundle.bytes + meta.lanes.work.files.bytes;
	return meta.lanes.bulk.bytes + meta.lanes.stderr.bytes + meta.lanes.inbox.bytes + workBytes;
}

function isRunningWorkerLive(running: RunningSpoolMeta, clock: SpoolClock): boolean {
	const sample = sampleSpoolClock(clock);
	if (sample === null || sample.bootId !== running.startBootId) return false;
	if (!targetAlive(running.pid)) return false;
	if (running.processStartId !== null) {
		const observed = observeProcessStartId(running.pid);
		if (observed !== null && observed !== running.processStartId) return false;
	}
	return true;
}

async function writeStreamLine(stream: NodeJS.WritableStream, line: string): Promise<boolean> {
	if (stream.write(line)) return true;
	if (stream === process.stdout) {
		return (await flushStdout(process.stdout, 2_000)).kind === "flushed";
	}
	return new Promise<boolean>((resolve) => {
		const timer = setTimeout(() => {
			cleanup();
			resolve(false);
		}, 2_000);
		const onDrain = (): void => {
			cleanup();
			resolve(true);
		};
		const onError = (): void => {
			cleanup();
			resolve(false);
		};
		const cleanup = (): void => {
			clearTimeout(timer);
			stream.off("drain", onDrain);
			stream.off("error", onError);
			stream.off("close", onError);
		};
		stream.once("drain", onDrain);
		stream.once("error", onError);
		stream.once("close", onError);
	});
}

async function replayEncryptedFileToStream(input: {
	filePath: string;
	file: DeliveryFileName;
	deliveryId: string;
	afterSeq: number;
	stream: NodeJS.WritableStream;
	prefix?: string;
	shouldAbort?: () => boolean;
}): Promise<{ ok: boolean; lastSeq: number }> {
	if (!existsSync(input.filePath)) return { ok: true, lastSeq: input.afterSeq };
	const fd = openSync(input.filePath, fsConstants.O_RDONLY | O_NOFOLLOW);
	let raw: string;
	try {
		raw = readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
	if (raw.length === 0) return { ok: true, lastSeq: input.afterSeq };
	const lines = raw.endsWith("\n") ? raw.slice(0, -1).split("\n") : raw.split("\n");
	let lastSeq = input.afterSeq;
	const lane = DELIVERY_FILE_TO_LANE[input.file];
	const prefix = input.prefix ?? "";
	for (let i = 0; i < lines.length; i += 1) {
		if (input.shouldAbort?.()) return { ok: false, lastSeq };
		const line = lines[i] as string;
		if (line.length === 0) continue;
		const record = parseEncryptedRecordEnvelopeLine(line, `${input.file}:${i + 1}`);
		if (record.seq <= input.afterSeq) continue;
		const wire = encodeDeliveryRecordWireFrame({
			type: "delivery_record",
			deliveryId: input.deliveryId,
			lane,
			file: input.file,
			record,
		});
		const written = await writeStreamLine(input.stream, `${prefix}${wire}\n`);
		if (!written) return { ok: false, lastSeq };
		lastSeq = record.seq;
	}
	return { ok: true, lastSeq };
}

/**
 * Open a durable encrypted remote delivery spool after verified v5 admission.
 * Refuses to open if the host boot clock is untrusted, credentials are invalid,
 * or the spool directory already exists.
 */
export function openWorkerDetachSpool(opts: OpenWorkerDetachSpoolOptions): WorkerDetachSpool {
	if (!DETACH_RUN_ID_RE.test(opts.runId)) throw new Error(`invalid detach runId '${opts.runId}'`);
	if (!DELIVERY_ID_RE.test(opts.deliveryId)) throw new Error("invalid deliveryId");
	if (!DELIVERY_TOKEN_RE.test(opts.token)) throw new Error("invalid delivery token");
	if (!SHA256_HEX_RE.test(opts.specDigest)) throw new Error("invalid specDigest");
	if (!Number.isSafeInteger(opts.attempt) || opts.attempt < 0) throw new Error("invalid attempt");
	validateEd25519PublicKeyBase64(opts.receiptPublicKey, "receiptPublicKey");

	const stateDir = opts.stateDir ?? pancodeStateDir();
	const clock = opts.clock ?? systemSpoolClock();
	sweepExpiredRemoteSpools(stateDir, clock, { skipRunId: opts.runId });

	const keys = deriveDeliveryKeys(opts.token, opts.deliveryId);
	const secretsToMask = [opts.token, ...(opts.diagnosticSecrets ?? [])];
	const storeOptions: SpoolStoreOptions = {
		clock,
		...(opts.io !== undefined ? { io: opts.io } : {}),
		...(opts.fault !== undefined ? { fault: opts.fault } : {}),
	};
	const writer = createRemoteSpoolWriter({
		runId: opts.runId,
		deliveryId: opts.deliveryId,
		attempt: opts.attempt,
		specDigest: opts.specDigest,
		receiptPublicKey: opts.receiptPublicKey,
		pid: opts.pid,
		processGroupId: opts.processGroupId ?? null,
		keys,
		stateDir,
		storeOptions,
	});

	const initialInventory: InitialWorkInventory | null =
		opts.workReturn !== undefined ? snapshotInitialWorkInventory(opts.workReturn) : null;

	let spoolFailed = false;
	let finishedMeta: FinalSpoolMeta | null = null;
	let lastBeatMtimeMs = 0;
	let lastAttachLiveAt = Number.NEGATIVE_INFINITY;
	let inboxTimer: ReturnType<typeof setInterval> | null = null;
	let inboxOffset = 0;
	let inboxRemainder = "";
	let expectedInboxSeq = 1;
	const inboxDecoder = new StringDecoder("utf8");
	let inboxHandler: ((line: string) => void) | null = null;

	const reportSpoolError = (error: unknown): void => {
		if (spoolFailed) return;
		spoolFailed = true;
		writer.closeWithoutCommit();
		opts.onSpoolError?.(error, writer.paths.dir);
	};

	const pollInbox = (): void => {
		const onPlaintext = inboxHandler;
		if (onPlaintext === null || spoolFailed || finishedMeta !== null) return;
		let chunk: Buffer | null = null;
		try {
			const fd = openSync(writer.paths.inbox, fsConstants.O_RDONLY | O_NOFOLLOW);
			try {
				const size = fstatSync(fd).size;
				if (size > inboxOffset) {
					const buf = Buffer.allocUnsafe(size - inboxOffset);
					const read = readSync(fd, buf, 0, buf.byteLength, inboxOffset);
					chunk = buf.subarray(0, read);
				}
			} finally {
				closeSync(fd);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				appendDiagnosticInternal(
					`detach spool inbox read failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			return;
		}
		if (chunk === null || chunk.byteLength === 0) return;
		inboxOffset += chunk.byteLength;
		const parts = (inboxRemainder + inboxDecoder.write(chunk)).split("\n");
		inboxRemainder = parts.pop() ?? "";
		for (const rawLine of parts) {
			if (rawLine.length === 0) continue;
			try {
				const envelope = parseEncryptedRecordEnvelopeLine(rawLine, "inbox.ndjson");
				const plaintext = decryptDeliveryRecord({
					key: keys.inbox,
					deliveryId: opts.deliveryId,
					lane: "inbox",
					expectedSeq: expectedInboxSeq,
					envelope,
				});
				expectedInboxSeq += 1;
				const decoded = plaintext.toString("utf8").replace(/\r?\n$/u, "");
				if (decoded.length > 0) onPlaintext(decoded);
			} catch (error) {
				appendDiagnosticInternal(
					`rejected invalid inbox record: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
	};

	const appendControlInternal = (plaintextControlLine: string): string => {
		if (spoolFailed) throw new Error("detach spool has failed");
		try {
			const { wireFrameLine } = writer.appendEncryptedRecord("stderr.log", plaintextControlLine);
			return `${WORKER_DETACH_RECORD_MARKER}${wireFrameLine}`;
		} catch (error) {
			reportSpoolError(error);
			throw error;
		}
	};

	const appendDiagnosticInternal = (text: string): void => {
		if (spoolFailed || finishedMeta !== null) return;
		const masked = maskDeliveryDiagnostics(text, secretsToMask);
		if (masked.length === 0) return;
		try {
			appendControlInternal(encodeControlFrame({ kind: "diagnostic", text: masked }));
		} catch {
			// Error already surfaced via onSpoolError.
		}
	};

	return {
		dir: writer.paths.dir,
		deliveryId: opts.deliveryId,
		attempt: opts.attempt,
		appendBulk(plaintextLine: string): string {
			if (spoolFailed) throw new Error("detach spool has failed");
			try {
				const { wireFrameLine } = writer.appendEncryptedRecord("bulk.ndjson", plaintextLine);
				return wireFrameLine;
			} catch (error) {
				reportSpoolError(error);
				throw error;
			}
		},
		appendControl: appendControlInternal,
		appendDiagnostic: appendDiagnosticInternal,
		touchHeartbeat(): void {
			if (!spoolFailed && finishedMeta === null) writer.touchRunningHeartbeat();
		},
		isAttachLive(): boolean {
			try {
				const mtime = statSync(writer.paths.attachBeatPath).mtimeMs;
				if (mtime > 0 && mtime !== lastBeatMtimeMs) {
					lastBeatMtimeMs = mtime;
					lastAttachLiveAt = performance.now();
				}
				return performance.now() - lastAttachLiveAt <= ATTACH_LIVE_MS;
			} catch {
				return false;
			}
		},
		startInboxTail(onPlaintextLine: (line: string) => void): void {
			inboxHandler = onPlaintextLine;
			if (inboxTimer !== null) return;
			pollInbox();
			inboxTimer = setInterval(pollInbox, TAIL_POLL_MS);
			inboxTimer.unref?.();
		},
		async finish(exitCode: number, finishOpts?: { exportWork?: boolean }): Promise<FinalSpoolMeta> {
			if (finishedMeta !== null) return finishedMeta;
			if (inboxTimer !== null) {
				clearInterval(inboxTimer);
				inboxTimer = null;
			}
			pollInbox();
			if (spoolFailed) {
				throw new Error("cannot commit final spool meta after a spool write failure");
			}
			let workSummary: WorkSummary | null = null;
			const includeWorkLanes = opts.workReturn !== undefined && finishOpts?.exportWork !== false;
			if (includeWorkLanes && opts.workReturn !== undefined) {
				const appendWorkChunk = (file: "work.bundle.enc" | "work-files.enc", chunk: WorkChunkPayload): void => {
					writer.appendEncryptedRecord(file, `${canonicalDeliveryJson(chunk)}\n`);
				};
				workSummary = await exportRemoteWorkToSpool({
					deliveryId: opts.deliveryId,
					runId: opts.runId,
					...(opts.agentId !== undefined ? { agentId: opts.agentId } : {}),
					policy: opts.workReturn,
					initialInventory,
					appendWorkChunk,
					...(opts.fault !== undefined ? { fault: opts.fault } : {}),
				});
			}
			finishedMeta = writer.commitFinalMeta({ exitCode, work: workSummary, includeWorkLanes });
			if (
				opts.scheduleSweeper !== false &&
				opts.clock === undefined &&
				opts.io === undefined &&
				opts.fault === undefined
			) {
				scheduleDetachedExpirySweep(stateDir);
			}
			return finishedMeta;
		},
		async writeLiveCompletionTailRecords(stdout: NodeJS.WritableStream = process.stdout): Promise<boolean> {
			const meta = finishedMeta;
			if (meta === null) return false;
			const inboxRes = await replayEncryptedFileToStream({
				filePath: writer.paths.inbox,
				file: "inbox.ndjson",
				deliveryId: opts.deliveryId,
				afterSeq: 0,
				stream: stdout,
			});
			if (!inboxRes.ok) return false;
			if (meta.lanes.work !== null) {
				const bundleRes = await replayEncryptedFileToStream({
					filePath: writer.paths.workBundle,
					file: "work.bundle.enc",
					deliveryId: opts.deliveryId,
					afterSeq: 0,
					stream: stdout,
				});
				if (!bundleRes.ok) return false;
				const filesRes = await replayEncryptedFileToStream({
					filePath: writer.paths.workFiles,
					file: "work-files.enc",
					deliveryId: opts.deliveryId,
					afterSeq: 0,
					stream: stdout,
				});
				if (!filesRes.ok) return false;
			}
			return true;
		},
		closeOnFailure(): void {
			if (inboxTimer !== null) {
				clearInterval(inboxTimer);
				inboxTimer = null;
			}
			spoolFailed = true;
			writer.closeWithoutCommit();
		},
	};
}

function createIncrementalEnvelopeTail(input: {
	filePath: string;
	file: DeliveryFileName;
	deliveryId: string;
	fromSeq: number;
	prefix?: string;
}): {
	drain: (stream: NodeJS.WritableStream, shouldAbort: () => boolean) => Promise<boolean>;
	lastSeq: () => number;
} {
	let offset = 0;
	let remainder = "";
	let lastSeq = input.fromSeq;
	const decoder = new StringDecoder("utf8");
	const lane = DELIVERY_FILE_TO_LANE[input.file];
	const prefix = input.prefix ?? "";
	return {
		lastSeq: () => lastSeq,
		async drain(stream, shouldAbort): Promise<boolean> {
			if (!existsSync(input.filePath)) return true;
			let chunk: Buffer | null = null;
			const fd = openSync(input.filePath, fsConstants.O_RDONLY | O_NOFOLLOW);
			try {
				const size = fstatSync(fd).size;
				if (size < offset) throw new Error(`${input.file} shrank during replay`);
				if (size > offset) {
					const buf = Buffer.allocUnsafe(size - offset);
					const read = readSync(fd, buf, 0, buf.byteLength, offset);
					chunk = buf.subarray(0, read);
				}
			} finally {
				closeSync(fd);
			}
			if (chunk === null || chunk.byteLength === 0) return true;
			offset += chunk.byteLength;
			const parts = (remainder + decoder.write(chunk)).split("\n");
			remainder = parts.pop() ?? "";
			for (const line of parts) {
				if (shouldAbort()) return false;
				if (line.length === 0) continue;
				const record = parseEncryptedRecordEnvelopeLine(line, input.file);
				if (record.seq <= input.fromSeq) continue;
				const wire = encodeDeliveryRecordWireFrame({
					type: "delivery_record",
					deliveryId: input.deliveryId,
					lane,
					file: input.file,
					record,
				});
				if (!(await writeStreamLine(stream, `${prefix}${wire}\n`))) return false;
				lastSeq = record.seq;
			}
			return true;
		},
	};
}

interface AuthenticatedSpoolView {
	tombstone: ReceiptTombstone | null;
	finalMeta: FinalSpoolMeta | null;
	runningMeta: RunningSpoolMeta | null;
	quarantine: QuarantineConflict | null;
}

function inspectAuthenticatedSpool(
	paths: RemoteSpoolPaths,
	runId: string,
	deliveryId: string,
	keys: DeliveryKeys,
): AuthenticatedSpoolView {
	let tombstone = readReceiptTombstone(paths, deliveryId);
	if (
		tombstone !== null &&
		(tombstone.runId !== runId || tombstone.deliveryId !== deliveryId || !verifyTombstoneMac(keys.metaMac, tombstone))
	) {
		tombstone = null;
	}

	let finalMeta: FinalSpoolMeta | null = null;
	let runningMeta: RunningSpoolMeta | null = null;
	let quarantine: QuarantineConflict | null = null;

	if (existsSync(paths.dir)) {
		try {
			assertOwnedSpoolDir(paths.dir);
			const candidateFinal = readFinalSpoolMeta(paths);
			if (
				candidateFinal !== null &&
				candidateFinal.runId === runId &&
				candidateFinal.deliveryId === deliveryId &&
				verifyMetaMac(keys.metaMac, candidateFinal)
			) {
				finalMeta = candidateFinal;
			}
			const candidateRunning = readRunningSpoolMeta(paths);
			if (
				candidateRunning !== null &&
				candidateRunning.runId === runId &&
				candidateRunning.deliveryId === deliveryId &&
				verifyRunningMetaMac(keys.metaMac, candidateRunning)
			) {
				runningMeta = candidateRunning;
			}
			const candidateQuarantine = readQuarantineConflict(paths);
			if (
				candidateQuarantine !== null &&
				candidateQuarantine.runId === runId &&
				candidateQuarantine.deliveryId === deliveryId
			) {
				quarantine = candidateQuarantine;
			}
		} catch {
			// Unowned or non-directory spool is treated as inaccessible.
		}
	}

	return { tombstone, finalMeta, runningMeta, quarantine };
}

function purgeExpiredSpoolUnderLock(
	paths: RemoteSpoolPaths,
	runId: string,
	deliveryId: string,
	reason: SpoolExpiryReason,
	clock: SpoolClock,
	io: SpoolStoreIo,
): void {
	if (reason !== "ttl_elapsed" && reason !== "boot_changed") return;
	try {
		makeDirectorySync(paths.runStateDir, 0o700);
		assertOwnedSpoolDir(paths.runStateDir);
		const wallNow = Math.max(0, Math.floor(clock.wallNowMs()));
		const payload = canonicalDeliveryJson({
			version: 1,
			runId,
			deliveryId,
			reason,
			purgedAtMs: Number.isSafeInteger(wallNow) ? wallNow : 0,
		});
		safeResourceWrite(paths.expiredTombstonePath(deliveryId), `${payload}\n`, { mode: 0o600, durable: true });
	} catch {
		// Best-effort non-secret expiry notice.
	}
	try {
		io.rmDirSync(paths.dir);
		io.fsyncDirSync(paths.runsDir);
	} catch {
		// Best-effort purge of expired spool.
	}
}

async function handleStatusHandshake(input: {
	req: Extract<AttachHandshakeRequest, { type: "status" }>;
	paths: RemoteSpoolPaths;
	keys: DeliveryKeys;
	clock: SpoolClock;
	io: SpoolStoreIo;
	stdout: NodeJS.WritableStream;
	stderr: NodeJS.WritableStream;
}): Promise<number> {
	const { req, paths, keys, clock, io, stdout, stderr } = input;
	const response = await withSpoolLockAsync(paths, io, () => {
		const view = inspectAuthenticatedSpool(paths, req.runId, req.deliveryId, keys);
		if (view.tombstone === null && view.finalMeta === null && view.runningMeta === null) {
			return null;
		}
		const build = (
			state: DeliveryStatusResponse["state"],
			fields: {
				remainingMs: number | null;
				bulkCount: number | null;
				controlCount: number | null;
				bytes: number | null;
				rootDigest: string | null;
			},
		): DeliveryStatusResponse => {
			const body: Omit<DeliveryStatusResponse, "mac"> = {
				type: "delivery_status",
				deliveryId: req.deliveryId,
				state,
				remainingMs: fields.remainingMs,
				bulkCount: fields.bulkCount,
				controlCount: fields.controlCount,
				bytes: fields.bytes,
				rootDigest: fields.rootDigest,
			};
			return { ...body, mac: computeStatusMac(keys.metaMac, body) };
		};

		if (view.tombstone !== null) {
			const evalResult = evaluateSpoolExpiry(
				{
					finishedBootId: view.tombstone.finishedBootId,
					finishedMonotonicMs: view.tombstone.finishedMonotonicMs,
					expiresAfterMs: view.tombstone.expiresAfterMs,
				},
				clock,
			);
			if (evalResult.expired) {
				if (evalResult.reason === "ttl_elapsed" || evalResult.reason === "boot_changed") {
					try {
						io.unlinkSync(paths.receiptTombstonePath(req.deliveryId));
						io.fsyncDirSync(paths.runStateDir);
					} catch {
						// Best-effort tombstone expiry cleanup.
					}
				}
				return build("expired", {
					remainingMs: evalResult.remainingMs,
					bulkCount: null,
					controlCount: null,
					bytes: null,
					rootDigest: null,
				});
			}
			return build("receipted", {
				remainingMs: evalResult.remainingMs,
				bulkCount: null,
				controlCount: null,
				bytes: null,
				rootDigest: view.tombstone.root,
			});
		}

		if (view.finalMeta !== null) {
			const meta = view.finalMeta;
			const evalResult = evaluateSpoolExpiry(
				{
					finishedBootId: meta.finishedBootId,
					finishedMonotonicMs: meta.finishedMonotonicMs,
					expiresAfterMs: meta.expiresAfterMs,
				},
				clock,
			);
			if (evalResult.expired) {
				purgeExpiredSpoolUnderLock(paths, req.runId, req.deliveryId, evalResult.reason, clock, io);
				return build("expired", {
					remainingMs: evalResult.remainingMs,
					bulkCount: null,
					controlCount: null,
					bytes: null,
					rootDigest: null,
				});
			}
			if (view.quarantine !== null) {
				return build("conflict", {
					remainingMs: evalResult.remainingMs,
					bulkCount: meta.finalBulkSeq,
					controlCount: meta.finalControlSeq,
					bytes: totalLaneBytes(meta),
					rootDigest: meta.rootDigest,
				});
			}
			const intact = revalidateAndResyncFinalSpool(paths, meta, io);
			if (!intact) {
				return build("incomplete", {
					remainingMs: evalResult.remainingMs,
					bulkCount: null,
					controlCount: null,
					bytes: null,
					rootDigest: null,
				});
			}
			return build("finished", {
				remainingMs: evalResult.remainingMs,
				bulkCount: meta.finalBulkSeq,
				controlCount: meta.finalControlSeq,
				bytes: totalLaneBytes(meta),
				rootDigest: meta.rootDigest,
			});
		}

		const running = view.runningMeta as RunningSpoolMeta;
		const live = isRunningWorkerLive(running, clock);
		return build(live ? "running" : "incomplete", {
			remainingMs: null,
			bulkCount: null,
			controlCount: null,
			bytes: null,
			rootDigest: null,
		});
	});

	if (response === null) {
		stderr.write("[worker] delivery status refused: unknown delivery or invalid credentials\n");
		return ATTACH_EXIT_REFUSED;
	}
	await writeStreamLine(stdout, `${canonicalDeliveryJson(response)}\n`);
	return 0;
}

async function handleReceiptHandshake(input: {
	req: Extract<AttachHandshakeRequest, { type: "receipt" }>;
	paths: RemoteSpoolPaths;
	keys: DeliveryKeys;
	clock: SpoolClock;
	io: SpoolStoreIo;
	storeOptions: SpoolStoreOptions;
	stdout: NodeJS.WritableStream;
	stderr: NodeJS.WritableStream;
}): Promise<number> {
	const { req, paths, keys, clock, io, storeOptions, stdout, stderr } = input;
	const emitConfirmed = async (root: string): Promise<number> => {
		const body: Omit<ReceiptConfirmedResponse, "mac"> = {
			type: "receipt_confirmed",
			deliveryId: req.deliveryId,
			root,
		};
		const confirmed: ReceiptConfirmedResponse = {
			...body,
			mac: computeReceiptConfirmMac(keys.metaMac, body),
		};
		await writeStreamLine(stdout, `${canonicalDeliveryJson(confirmed)}\n`);
		return 0;
	};

	const decision = await withSpoolLockAsync(paths, io, () => {
		const view = inspectAuthenticatedSpool(paths, req.runId, req.deliveryId, keys);

		if (view.tombstone !== null) {
			const evalResult = evaluateSpoolExpiry(
				{
					finishedBootId: view.tombstone.finishedBootId,
					finishedMonotonicMs: view.tombstone.finishedMonotonicMs,
					expiresAfterMs: view.tombstone.expiresAfterMs,
				},
				clock,
			);
			if (evalResult.expired) {
				return { kind: "expired" as const, reason: evalResult.reason };
			}
			if (!verifyHomeReceiptSignature(view.tombstone.receiptPublicKey, req.receipt, req.signature)) {
				return { kind: "refused" as const, reason: "invalid receipt signature" };
			}
			if (req.receipt.root !== view.tombstone.root) {
				return { kind: "conflict_existing" as const };
			}
			return { kind: "already_confirmed" as const, root: view.tombstone.root };
		}

		if (view.finalMeta === null) {
			return { kind: "refused" as const, reason: "unknown delivery, unfinished spool, or invalid credentials" };
		}
		const meta = view.finalMeta;
		const evalResult = evaluateSpoolExpiry(
			{
				finishedBootId: meta.finishedBootId,
				finishedMonotonicMs: meta.finishedMonotonicMs,
				expiresAfterMs: meta.expiresAfterMs,
			},
			clock,
		);
		if (evalResult.expired) {
			purgeExpiredSpoolUnderLock(paths, req.runId, req.deliveryId, evalResult.reason, clock, io);
			return { kind: "expired" as const, reason: evalResult.reason };
		}
		if (view.quarantine !== null) {
			return { kind: "conflict_existing" as const };
		}
		// Always verify signature against the pinned SPKI in meta.json before comparing root or quarantining.
		if (!verifyHomeReceiptSignature(meta.receiptPublicKey, req.receipt, req.signature)) {
			return { kind: "refused" as const, reason: "invalid receipt signature" };
		}
		if (req.receipt.root !== meta.rootDigest) {
			const conflict: QuarantineConflict = {
				version: 1,
				runId: meta.runId,
				deliveryId: meta.deliveryId,
				expectedRoot: meta.rootDigest,
				observedRoot: req.receipt.root,
				reason: "validly signed home receipt named a different root digest",
				finishedBootId: meta.finishedBootId,
				finishedMonotonicMs: meta.finishedMonotonicMs,
				expiresAfterMs: DELIVERY_TTL_MS,
				recordedAtMs: Math.max(0, Math.floor(clock.wallNowMs())),
			};
			return { kind: "quarantine" as const, conflict };
		}

		const tombstoneWithoutMac: Omit<ReceiptTombstone, "mac"> = {
			version: 1,
			runId: meta.runId,
			deliveryId: meta.deliveryId,
			root: meta.rootDigest,
			receiptPublicKey: meta.receiptPublicKey,
			signature: req.signature,
			finishedBootId: meta.finishedBootId,
			finishedMonotonicMs: meta.finishedMonotonicMs,
			expiresAfterMs: DELIVERY_TTL_MS,
		};
		const tombstone: ReceiptTombstone = {
			...tombstoneWithoutMac,
			mac: computeTombstoneMac(keys.metaMac, tombstoneWithoutMac),
		};
		return { kind: "accept" as const, tombstone };
	});

	if (decision.kind === "refused") {
		stderr.write(`[worker] receipt refused: ${decision.reason}\n`);
		return ATTACH_EXIT_REFUSED;
	}
	if (decision.kind === "expired") {
		stderr.write(
			`[worker] Expired / incomplete — ${decision.reason === "ttl_elapsed" ? "retention window elapsed" : "worker rebooted or age unavailable"}\n`,
		);
		return ATTACH_EXIT_EXPIRED;
	}
	if (decision.kind === "conflict_existing") {
		stderr.write("[worker] receipt refused: delivery is quarantined due to conflicting signed root\n");
		return ATTACH_EXIT_CONFLICT;
	}
	if (decision.kind === "quarantine") {
		await writeConflictQuarantine(paths, decision.conflict, storeOptions);
		stderr.write("[worker] receipt conflict quarantined: signed receipt root disagreed with committed spool\n");
		return ATTACH_EXIT_CONFLICT;
	}
	if (decision.kind === "already_confirmed") {
		await completeReceiptCleanupIfNeeded(paths, storeOptions);
		return emitConfirmed(decision.root);
	}
	await acceptReceiptAndPurgeSpool(paths, decision.tombstone, storeOptions);
	return emitConfirmed(decision.tombstone.root);
}

async function handleAttachReplayHandshake(input: {
	req: Extract<AttachHandshakeRequest, { type: "attach" }>;
	paths: RemoteSpoolPaths;
	keys: DeliveryKeys;
	clock: SpoolClock;
	io: SpoolStoreIo;
	storeOptions: SpoolStoreOptions;
	lines: AsyncIterableIterator<string>;
	closeReadline: () => void;
	stdout: NodeJS.WritableStream;
	stderr: NodeJS.WritableStream;
}): Promise<number> {
	const { req, paths, keys, clock, io, storeOptions, lines, closeReadline, stdout, stderr } = input;
	const secretsToMask = [req.token];

	const initialCheck = await withSpoolLockAsync(paths, io, () => {
		const view = inspectAuthenticatedSpool(paths, req.runId, req.deliveryId, keys);
		if (view.tombstone !== null) return { kind: "gone" as const };
		if (view.quarantine !== null) return { kind: "conflict" as const };
		if (view.finalMeta !== null) {
			const evalResult = evaluateSpoolExpiry(
				{
					finishedBootId: view.finalMeta.finishedBootId,
					finishedMonotonicMs: view.finalMeta.finishedMonotonicMs,
					expiresAfterMs: view.finalMeta.expiresAfterMs,
				},
				clock,
			);
			if (evalResult.expired) {
				purgeExpiredSpoolUnderLock(paths, req.runId, req.deliveryId, evalResult.reason, clock, io);
				return { kind: "expired" as const, reason: evalResult.reason };
			}
			return { kind: "ready" as const };
		}
		if (view.runningMeta !== null) return { kind: "ready" as const };
		return { kind: "refused" as const };
	});

	if (initialCheck.kind === "refused") {
		stderr.write("[worker] detach attach refused: unknown delivery or invalid credentials\n");
		return ATTACH_EXIT_REFUSED;
	}
	if (initialCheck.kind === "gone") {
		stderr.write("[worker] detach attach refused: delivery already receipted\n");
		return ATTACH_EXIT_SPOOL_GONE;
	}
	if (initialCheck.kind === "conflict") {
		stderr.write("[worker] detach attach refused: delivery quarantined due to conflict\n");
		return ATTACH_EXIT_CONFLICT;
	}
	if (initialCheck.kind === "expired") {
		stderr.write(
			`[worker] Expired / incomplete — ${initialCheck.reason === "ttl_elapsed" ? "retention window elapsed" : "worker rebooted or age unavailable"}\n`,
		);
		return ATTACH_EXIT_EXPIRED;
	}

	touchMtime(paths.attachBeatPath);
	let stdinClosed = false;
	let rejectedAck = false;
	let stdoutBroken = false;
	const onStdoutError = (): void => {
		stdoutBroken = true;
	};
	stdout.on("error", onStdoutError);

	// Accept allowlisted inbound control frames only; reject `attach_ack`, `admit`, etc.
	const stdinLoop = (async () => {
		try {
			for await (const rawLine of lines) {
				if (rawLine.length === 0) continue;
				if (!withinFrameBudget(rawLine, WORKER_STDIN_FRAME_MAX_BYTES)) continue;
				let frame: Record<string, unknown>;
				try {
					frame = parseStrictJsonObject(rawLine, "attach-stdin");
				} catch {
					continue;
				}
				if (frame.type === "attach_ack") {
					rejectedAck = true;
					stderr.write("[worker] attach_ack rejected: deletion requires a signed home receipt\n");
					closeReadline();
					return;
				}
				if (typeof frame.type !== "string" || !ALLOWED_ATTACH_INBOX_TYPES.has(frame.type)) {
					continue;
				}
				try {
					await appendEncryptedInboxRecord({
						paths,
						deliveryId: req.deliveryId,
						keys,
						plaintextLine: `${rawLine}\n`,
						storeOptions,
					});
				} catch {
					// Inbox may have frozen during finalization; stop accepting new inbound controls.
				}
			}
		} finally {
			stdinClosed = true;
		}
	})();

	const bulkTail = createIncrementalEnvelopeTail({
		filePath: paths.bulk,
		file: "bulk.ndjson",
		deliveryId: req.deliveryId,
		fromSeq: req.fromSeq,
	});
	const stderrTail = createIncrementalEnvelopeTail({
		filePath: paths.stderr,
		file: "stderr.log",
		deliveryId: req.deliveryId,
		fromSeq: req.fromControlSeq,
		prefix: WORKER_DETACH_RECORD_MARKER,
	});

	const emitHeartbeatIfFresh = (): void => {
		touchMtime(paths.attachBeatPath);
		const view = inspectAuthenticatedSpool(paths, req.runId, req.deliveryId, keys);
		if (view.finalMeta !== null) {
			if (stderr === process.stderr) emitControlFrame({ kind: "heartbeat" });
			else stderr.write(encodeControlFrame({ kind: "heartbeat" }));
			return;
		}
		if (
			view.runningMeta !== null &&
			(mtimeAgeMs(paths.runningPath) ?? Number.POSITIVE_INFINITY) <= WORKER_HEARTBEAT_FRESH_MS
		) {
			if (stderr === process.stderr) emitControlFrame({ kind: "heartbeat" });
			else stderr.write(encodeControlFrame({ kind: "heartbeat" }));
		}
	};
	emitHeartbeatIfFresh();
	const hb = setInterval(emitHeartbeatIfFresh, ATTACH_HEARTBEAT_MS);
	hb.unref?.();

	const shouldAbortLive = (): boolean => stdoutBroken || stdinClosed || rejectedAck;
	const shouldAbortFinished = (): boolean => stdoutBroken || rejectedAck;

	try {
		while (!shouldAbortFinished()) {
			const view = inspectAuthenticatedSpool(paths, req.runId, req.deliveryId, keys);
			if (view.quarantine !== null) {
				stderr.write("[worker] detached delivery quarantined due to conflict\n");
				return ATTACH_EXIT_CONFLICT;
			}
			if (view.finalMeta === null && view.runningMeta === null) {
				stderr.write("[worker] detached worker spool disappeared\n");
				return ATTACH_EXIT_SPOOL_GONE;
			}

			const abortCheck = view.finalMeta !== null ? shouldAbortFinished : shouldAbortLive;
			if (!(await stderrTail.drain(stderr, abortCheck))) {
				return rejectedAck ? ATTACH_EXIT_REFUSED : 255;
			}
			if (!(await bulkTail.drain(stdout, abortCheck))) {
				return rejectedAck ? ATTACH_EXIT_REFUSED : 255;
			}

			if (view.finalMeta !== null) {
				const meta = view.finalMeta;
				if (req.fromSeq > meta.finalBulkSeq || req.fromControlSeq > meta.finalControlSeq) {
					stderr.write("[worker] attach cursor exceeds committed spool sequence\n");
					return 255;
				}
				const leaseCheck = await withSpoolLockAsync(paths, io, () => {
					const evalResult = evaluateSpoolExpiry(
						{
							finishedBootId: meta.finishedBootId,
							finishedMonotonicMs: meta.finishedMonotonicMs,
							expiresAfterMs: meta.expiresAfterMs,
						},
						clock,
					);
					if (evalResult.expired) {
						purgeExpiredSpoolUnderLock(paths, req.runId, req.deliveryId, evalResult.reason, clock, io);
						return { ok: false as const, kind: "expired" as const, reason: evalResult.reason };
					}
					const intact = revalidateAndResyncFinalSpool(paths, meta, io);
					return intact ? { ok: true as const } : { ok: false as const, kind: "corrupt" as const };
				});

				if (!leaseCheck.ok) {
					if (leaseCheck.kind === "expired") {
						stderr.write(
							`[worker] Expired / incomplete — ${leaseCheck.reason === "ttl_elapsed" ? "retention window elapsed" : "worker rebooted or age unavailable"}\n`,
						);
						return ATTACH_EXIT_EXPIRED;
					}
					stderr.write("[worker] detached spool integrity check failed\n");
					return 255;
				}

				// Final drain of bulk + stderr after meta.json publication.
				if (
					!(await stderrTail.drain(stderr, shouldAbortFinished)) ||
					!(await bulkTail.drain(stdout, shouldAbortFinished))
				) {
					return rejectedAck ? ATTACH_EXIT_REFUSED : 255;
				}
				if (bulkTail.lastSeq() < meta.finalBulkSeq || stderrTail.lastSeq() < meta.finalControlSeq) {
					stderr.write("[worker] incomplete spool replay coverage\n");
					return 255;
				}

				// Replay inbox and work files from seq 1 so home verifies complete delivery coverage.
				const inboxRes = await replayEncryptedFileToStream({
					filePath: paths.inbox,
					file: "inbox.ndjson",
					deliveryId: req.deliveryId,
					afterSeq: 0,
					stream: stdout,
					shouldAbort: shouldAbortFinished,
				});
				if (!inboxRes.ok) return rejectedAck ? ATTACH_EXIT_REFUSED : 255;

				if (meta.lanes.work !== null) {
					const midLease = evaluateSpoolExpiry(
						{
							finishedBootId: meta.finishedBootId,
							finishedMonotonicMs: meta.finishedMonotonicMs,
							expiresAfterMs: meta.expiresAfterMs,
						},
						clock,
					);
					if (midLease.expired) {
						stderr.write("[worker] Expired / incomplete — retention window elapsed during replay\n");
						return ATTACH_EXIT_EXPIRED;
					}
					const bundleRes = await replayEncryptedFileToStream({
						filePath: paths.workBundle,
						file: "work.bundle.enc",
						deliveryId: req.deliveryId,
						afterSeq: 0,
						stream: stdout,
						shouldAbort: shouldAbortFinished,
					});
					if (!bundleRes.ok) return rejectedAck ? ATTACH_EXIT_REFUSED : 255;

					const filesRes = await replayEncryptedFileToStream({
						filePath: paths.workFiles,
						file: "work-files.enc",
						deliveryId: req.deliveryId,
						afterSeq: 0,
						stream: stdout,
						shouldAbort: shouldAbortFinished,
					});
					if (!filesRes.ok) return rejectedAck ? ATTACH_EXIT_REFUSED : 255;
				}

				if (stdout === process.stdout && (await flushStdout(process.stdout, 2_000)).kind !== "flushed") {
					stderr.write("[worker] detached replay did not flush\n");
					return 255;
				}
				if (shouldAbortFinished()) return rejectedAck ? ATTACH_EXIT_REFUSED : 255;

				// Emit v3 terminal marker carrying exact canonical FinalSpoolMeta and RETAIN spool!
				stderr.write(`${WORKER_DETACH_EXITED_MARKER}${canonicalDeliveryJson(meta)}\n`);
				return meta.exitCode;
			}

			if (stdinClosed) return 255;
			const running = view.runningMeta as RunningSpoolMeta;
			if (!isRunningWorkerLive(running, clock)) {
				if (readFinalSpoolMeta(paths) !== null) continue;
				stderr.write(`[worker] detached worker pid ${running.pid} exited unexpectedly\n`);
				return ATTACH_EXIT_UNEXPECTED;
			}
			const age = mtimeAgeMs(paths.runningPath);
			if (age !== null && age > WORKER_HEARTBEAT_DEAD_MS) {
				if (readFinalSpoolMeta(paths) !== null) continue;
				stderr.write(`[worker] detached worker pid ${running.pid} heartbeat stale (${Math.round(age / 1000)}s)\n`);
				return ATTACH_EXIT_STALE;
			}
			await sleep(TAIL_POLL_MS);
		}
		return rejectedAck ? ATTACH_EXIT_REFUSED : 255;
	} catch (error) {
		const masked = maskDeliveryDiagnostics(error instanceof Error ? error.message : String(error), secretsToMask);
		stderr.write(`[worker] detached replay failed: ${masked}\n`);
		return 255;
	} finally {
		clearInterval(hb);
		stdout.off("error", onStdoutError);
		closeReadline();
		await stdinLoop.catch(() => undefined);
	}
}

/**
 * Entry point for `pancode worker --attach`.
 * Handles the closed first-line handshake union (`attach` | `status` | `receipt`),
 * rejecting `attach_ack` and any malformed frame with exit code 2.
 */
export async function runWorkerAttach(
	stateDir: string = pancodeStateDir(),
	opts: RunWorkerAttachOptions = {},
): Promise<number> {
	const clock = opts.clock ?? systemSpoolClock();
	const io = resolveSpoolIo(opts.io);
	const storeOptions: SpoolStoreOptions = {
		clock,
		...(opts.io !== undefined ? { io: opts.io } : {}),
		...(opts.fault !== undefined ? { fault: opts.fault } : {}),
	};
	const stdin = opts.stdin ?? process.stdin;
	const stdout = opts.stdout ?? process.stdout;
	const stderr = opts.stderr ?? process.stderr;

	sweepExpiredRemoteSpools(stateDir, clock);

	const rl = createInterface({ input: stdin, crlfDelay: Number.POSITIVE_INFINITY });
	const lines = rl[Symbol.asyncIterator]();
	const closeReadline = (): void => rl.close();

	const refuse = (reason: string): number => {
		stderr.write(`[worker] detach attach refused: ${reason}\n`);
		closeReadline();
		return ATTACH_EXIT_REFUSED;
	};

	const first = await lines.next();
	if (first.done) return refuse("missing handshake on stdin");
	if (!withinFrameBudget(first.value, WORKER_STDIN_FRAME_MAX_BYTES)) {
		return refuse("oversized handshake");
	}
	let req: AttachHandshakeRequest;
	try {
		const parsed = parseStrictJsonObject(first.value, "attachHandshake");
		req = parseAttachHandshakeRequest(parsed, "attachHandshake");
	} catch {
		return refuse("invalid handshake");
	}

	const paths = remoteSpoolPaths(req.runId, stateDir);
	const keys = deriveDeliveryKeys(req.token, req.deliveryId);

	if (req.type === "status") {
		closeReadline();
		return handleStatusHandshake({ req, paths, keys, clock, io, stdout, stderr });
	}
	if (req.type === "receipt") {
		closeReadline();
		return handleReceiptHandshake({ req, paths, keys, clock, io, storeOptions, stdout, stderr });
	}
	return handleAttachReplayHandshake({
		req,
		paths,
		keys,
		clock,
		io,
		storeOptions,
		lines,
		closeReadline,
		stdout,
		stderr,
	});
}

function readLegacyMeta(metaPath: string): LegacySpoolMeta | null {
	try {
		const fd = openSync(metaPath, fsConstants.O_RDONLY | O_NOFOLLOW);
		let raw: string;
		try {
			raw = readFileSync(fd, "utf8");
		} finally {
			closeSync(fd);
		}
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		if (parsed.version === 1) return null;
		if (
			typeof parsed.runId === "string" &&
			typeof parsed.pid === "number" &&
			(parsed.state === "running" || parsed.state === "exited")
		) {
			return { runId: parsed.runId, pid: parsed.pid, state: parsed.state };
		}
		return null;
	} catch {
		return null;
	}
}

/**
 * Orphan reaper (`pancode worker --reap`).
 * Sweeps expired v1 spools first, then refuses to kill or delete any active,
 * retained, or quarantined v1 delivery. Preserves verified legacy orphan
 * cleanup for pre-v1 spools only.
 */
export async function runWorkerReap(
	stateDir: string = pancodeStateDir(),
	opts: {
		clock?: SpoolClock;
		io?: Partial<SpoolStoreIo>;
		stdin?: NodeJS.ReadableStream;
		stderr?: NodeJS.WritableStream;
	} = {},
): Promise<number> {
	const clock = opts.clock ?? systemSpoolClock();
	const io = resolveSpoolIo(opts.io);
	const stdin = opts.stdin ?? process.stdin;
	const stderr = opts.stderr ?? process.stderr;

	sweepExpiredRemoteSpools(stateDir, clock);

	const rl = createInterface({ input: stdin, crlfDelay: Number.POSITIVE_INFINITY });
	const first = await rl[Symbol.asyncIterator]().next();
	rl.close();

	let parsed: Record<string, unknown> | null = null;
	if (!first.done && withinFrameBudget(first.value, WORKER_STDIN_FRAME_MAX_BYTES)) {
		try {
			parsed = parseStrictJsonObject(first.value, "reap");
		} catch {
			parsed = null;
		}
	}
	const runId = typeof parsed?.runId === "string" && DETACH_RUN_ID_RE.test(parsed.runId) ? parsed.runId : null;
	const pid = validWorkerProcessId(parsed?.pid);
	const pgid = parsed?.processGroupId == null ? null : validWorkerProcessId(parsed?.processGroupId);
	if (parsed?.type !== "reap" || runId === null || pid === null || (parsed.processGroupId != null && pgid === null)) {
		stderr.write("[worker] reap refused: invalid runId, pid or processGroupId\n");
		return 1;
	}

	const paths = remoteSpoolPaths(runId, stateDir);
	if (!existsSync(paths.dir)) {
		return targetAlive(pid) ? 1 : 0;
	}

	return withSpoolLockAsync(paths, io, async () => {
		if (!existsSync(paths.dir)) return targetAlive(pid) ? 1 : 0;

		// Fence v1 recoverable deliveries: never kill or delete active, retained, or quarantined v1 spools.
		const hasV1Running = readRunningSpoolMeta(paths) !== null;
		const v1Final = readFinalSpoolMeta(paths);
		const hasQuarantine = readQuarantineConflict(paths) !== null;
		if (hasV1Running || hasQuarantine) {
			stderr.write(`[worker] reap refused: v1 delivery '${runId}' is protected from legacy reap\n`);
			return 1;
		}
		if (v1Final !== null) {
			const evalResult = evaluateSpoolExpiry(
				{
					finishedBootId: v1Final.finishedBootId,
					finishedMonotonicMs: v1Final.finishedMonotonicMs,
					expiresAfterMs: v1Final.expiresAfterMs,
				},
				clock,
			);
			if (!evalResult.expired || evalResult.reason === "clock_unavailable" || evalResult.reason === "clock_rollback") {
				stderr.write(`[worker] reap refused: v1 delivery '${runId}' is retained for recovery\n`);
				return 1;
			}
			// Expired/prior-boot finalized v1 spool may be cleaned up without signalling any PID.
			purgeExpiredSpoolUnderLock(paths, runId, v1Final.deliveryId, evalResult.reason, clock, io);
			return 0;
		}

		// Legacy pre-v1 orphan path.
		const meta = readLegacyMeta(paths.metaPath);
		if (meta === null || meta.runId !== runId || meta.pid !== pid) return targetAlive(pid) ? 1 : 0;
		const target = pgid !== null ? -pgid : pid;
		const anyAlive = (): boolean => targetAlive(target) || targetAlive(pid);
		if (meta.state === "exited" || !anyAlive()) {
			rmSync(paths.dir, { recursive: true, force: true });
			return 0;
		}
		const age = mtimeAgeMs(paths.metaPath);
		if (age === null || age > WORKER_HEARTBEAT_FRESH_MS) {
			stderr.write(`[worker] reap incomplete: stale meta.json for live pid ${pid}\n`);
			return 1;
		}
		const inboxAge = mtimeAgeMs(paths.inbox);
		if (inboxAge !== null && inboxAge < ATTACH_LIVE_MS) {
			stderr.write(`[worker] reap refused: live attach active for run '${runId}'\n`);
			return 1;
		}
		try {
			process.kill(target, "SIGTERM");
		} catch {
			// Process exited concurrently.
		}
		for (let i = 0; i < 60 && anyAlive(); i += 1) await sleep(50);
		if (anyAlive()) {
			try {
				process.kill(target, "SIGKILL");
			} catch {
				// Process exited concurrently.
			}
			await sleep(200);
		}
		if (anyAlive()) return 1;
		rmSync(paths.dir, { recursive: true, force: true });
		return 0;
	});
}
