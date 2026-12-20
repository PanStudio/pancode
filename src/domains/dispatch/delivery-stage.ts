// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Durable local staging, restart cursor reconstruction, and final-metadata
 * verification for Single-Host SSH Recovery v1 (#41).
 *
 * Every incoming encrypted record is authenticated and decrypted BEFORE staging,
 * published atomically to `runs/<runId>/stage/<deliveryId>/<lane>/<seq>.rec`
 * with file + directory fsync BEFORE advancing cursors or forwarding to any
 * consumer, and never overwritten on conflicting bytes.
 */

import { createHash, type Hash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "../../core/hash.js";
import {
	canonicalDeliveryJson,
	computeRootDigest,
	DELIVERY_FILE_TO_LANE,
	DELIVERY_ID_RE,
	type DeliveryFileName,
	type DeliveryKeys,
	type DeliveryLane,
	decryptDeliveryRecord,
	type EncryptedRecordEnvelope,
	emptyFileSpan,
	type FileSpan,
	type FinalSpoolMeta,
	laneKeyFor,
	parseEncryptedRecordEnvelope,
	parseEncryptedRecordEnvelopeLine,
	parseFinalSpoolMeta,
	parseStrictJsonObject,
	verifyMetaMac,
} from "../../lib/worker-wire/delivery-codec.js";
import {
	EMPTY_SHA256_HEX,
	parseWorkChunkPayload,
	summarizeWorkManifest,
	type WorkChunkPayload,
	type WorkManifest,
} from "../../lib/worker-wire/delivery-work.js";
import {
	type DeliveryFaultHook,
	ensureOwnedPrivateDirSync,
	type HomeDeliveryIo,
	type HomeDeliveryRecord,
	homeDeliveryPaths,
	readOwnedRegularFileSync,
	resolveHomeDeliveryIo,
	writeAtomicHomeFileSync,
} from "./delivery-state.js";

const STAGE_REC_FILE_RE = /^([1-9][0-9]*)\.rec$/u;

export interface StageDeliveryRecordInput {
	stateDir: string;
	runId: string;
	deliveryId: string;
	keys: DeliveryKeys;
	lane: DeliveryLane;
	file: DeliveryFileName;
	envelope: unknown;
	io?: Partial<HomeDeliveryIo>;
	fault?: DeliveryFaultHook;
}

export type StageDeliveryRecordResult =
	| { status: "staged"; seq: number; plaintext: Buffer; rawBytes: Buffer }
	| { status: "duplicate"; seq: number; plaintext: Buffer; rawBytes: Buffer }
	| { status: "conflict"; seq: number; reason: string };

export interface StagedRecord {
	seq: number;
	envelope: EncryptedRecordEnvelope;
	plaintext: Buffer;
	rawBytes: Buffer;
}

export interface ReconstructedStage {
	bulkSeq: number;
	controlSeq: number;
	inboxSeq: number;
	workSeq: number;
	bulkRecords: StagedRecord[];
	controlRecords: StagedRecord[];
	inboxRecords: StagedRecord[];
	workBundleRecords: StagedRecord[];
	workFileRecords: StagedRecord[];
	spans: {
		bulk: FileSpan;
		stderr: FileSpan;
		inbox: FileSpan;
		workBundle: FileSpan;
		workFiles: FileSpan;
	};
	totalStagedBytes: number;
	extraRecords: Array<{ lane: DeliveryLane; seq: number }>;
	corrupt: { lane: DeliveryLane; seq: number; reason: string } | null;
}

export interface StageAndVerifyFinalMetaInput {
	stateDir: string;
	runId: string;
	delivery: HomeDeliveryRecord;
	keys: DeliveryKeys;
	meta: unknown;
	io?: Partial<HomeDeliveryIo>;
	fault?: DeliveryFaultHook;
}

export type StageAndVerifyFinalMetaResult =
	| {
			ok: true;
			meta: FinalSpoolMeta;
			rootDigest: string;
			workManifest: WorkManifest | null;
			reconstructed: ReconstructedStage;
	  }
	| {
			ok: false;
			conflict: boolean;
			reason: string;
	  };

function writeStageConflictMarker(input: {
	stateDir: string;
	runId: string;
	deliveryId: string;
	reason: string;
	detail: Record<string, unknown>;
	io: HomeDeliveryIo;
	fault?: DeliveryFaultHook;
}): void {
	const paths = homeDeliveryPaths(input.stateDir, input.runId);
	const body = `${canonicalDeliveryJson({
		version: 1,
		runId: input.runId,
		deliveryId: input.deliveryId,
		reason: input.reason,
		...input.detail,
	})}\n`;
	writeAtomicHomeFileSync(paths.conflictMarkerPath(input.deliveryId), body, input.io, input.fault, "stage.conflict");
}

function validateWorkChunkMatchesFile(file: DeliveryFileName, plaintext: Buffer): WorkChunkPayload {
	const parsedObj = parseStrictJsonObject(plaintext.toString("utf8").trim(), file);
	const chunk = parseWorkChunkPayload(parsedObj, file);
	if (file === "work.bundle.enc" && chunk.kind !== "bundle") {
		throw new Error(`work.bundle.enc record must have kind 'bundle', got '${chunk.kind}'`);
	}
	if (file === "work-files.enc" && chunk.kind === "bundle") {
		throw new Error("work-files.enc record must have kind 'manifest' or 'file', got 'bundle'");
	}
	return chunk;
}

/**
 * Authenticate, decrypt, and durably stage one encrypted delivery record at
 * `runs/<runId>/stage/<deliveryId>/<lane>/<seq>.rec`.
 *
 * Byte-identical repeats are idempotent no-ops (`duplicate`); differing bytes
 * for an existing sequence write a conflict marker and refuse without overwriting.
 */
export function stageDeliveryRecord(input: StageDeliveryRecordInput): StageDeliveryRecordResult {
	if (!DELIVERY_ID_RE.test(input.deliveryId)) {
		throw new Error("stageDeliveryRecord: invalid deliveryId");
	}
	if (DELIVERY_FILE_TO_LANE[input.file] !== input.lane) {
		throw new Error(`stageDeliveryRecord: file '${input.file}' does not match lane '${input.lane}'`);
	}
	const envelope = parseEncryptedRecordEnvelope(input.envelope, `stage(${input.lane})`);
	const canonicalLine = `${canonicalDeliveryJson(envelope)}\n`;
	const rawBytes = Buffer.from(canonicalLine, "utf8");

	// Authenticate & decrypt BEFORE touching disk so forged/corrupt records never stage.
	const plaintext = decryptDeliveryRecord({
		key: laneKeyFor(input.keys, input.lane),
		deliveryId: input.deliveryId,
		lane: input.lane,
		expectedSeq: envelope.seq,
		envelope,
	});
	if (input.lane === "work") {
		validateWorkChunkMatchesFile(input.file, plaintext);
	}

	const paths = homeDeliveryPaths(input.stateDir, input.runId);
	const io = resolveHomeDeliveryIo(input.io);
	const laneDir = paths.laneStageDir(input.deliveryId, input.lane);
	const targetPath = paths.recordPath(input.deliveryId, input.lane, envelope.seq);

	if (existsSync(targetPath)) {
		const existingBytes = readOwnedRegularFileSync(targetPath);
		if (existingBytes.equals(rawBytes) && sha256Hex(existingBytes) === sha256Hex(rawBytes)) {
			return { status: "duplicate", seq: envelope.seq, plaintext, rawBytes };
		}
		const reason = `conflicting bytes for staged record (${input.lane}#${envelope.seq})`;
		writeStageConflictMarker({
			stateDir: input.stateDir,
			runId: input.runId,
			deliveryId: input.deliveryId,
			reason,
			detail: {
				lane: input.lane,
				seq: envelope.seq,
				existingSha256: sha256Hex(existingBytes),
				observedSha256: sha256Hex(rawBytes),
			},
			io,
			...(input.fault !== undefined ? { fault: input.fault } : {}),
		});
		return { status: "conflict", seq: envelope.seq, reason };
	}

	ensureOwnedPrivateDirSync(laneDir, io);
	writeAtomicHomeFileSync(targetPath, rawBytes, io, input.fault, "stage.publish");
	return { status: "staged", seq: envelope.seq, plaintext, rawBytes };
}

function computeSpanFromRecords(records: ReadonlyArray<StagedRecord>): FileSpan {
	if (records.length === 0) return emptyFileSpan();
	const hash = createHash("sha256");
	let bytes = 0;
	for (const rec of records) {
		bytes += rec.rawBytes.byteLength;
		hash.update(rec.rawBytes);
	}
	const first = records[0] as StagedRecord;
	const last = records[records.length - 1] as StagedRecord;
	return {
		bytes,
		sha256: hash.digest("hex"),
		count: records.length,
		firstSeq: first.seq,
		lastSeq: last.seq,
	};
}

function scanLaneContiguous(input: { laneDir: string; deliveryId: string; lane: DeliveryLane; key: Buffer }): {
	records: StagedRecord[];
	extraSeqs: number[];
	corrupt: { lane: DeliveryLane; seq: number; reason: string } | null;
} {
	if (!existsSync(input.laneDir)) {
		return { records: [], extraSeqs: [], corrupt: null };
	}
	const entries = readdirSync(input.laneDir);
	const presentSeqs = new Set<number>();
	for (const name of entries) {
		const match = STAGE_REC_FILE_RE.exec(name);
		if (match?.[1] === undefined) continue;
		const seq = Number(match[1]);
		if (Number.isSafeInteger(seq) && seq >= 1) presentSeqs.add(seq);
	}

	const records: StagedRecord[] = [];
	let expectedSeq = 1;
	while (presentSeqs.has(expectedSeq)) {
		const filePath = join(input.laneDir, `${expectedSeq}.rec`);
		try {
			const rawBytes = readOwnedRegularFileSync(filePath);
			if (rawBytes.byteLength === 0 || rawBytes[rawBytes.byteLength - 1] !== 0x0a) {
				return {
					records,
					extraSeqs: [],
					corrupt: { lane: input.lane, seq: expectedSeq, reason: "staged record missing trailing LF" },
				};
			}
			const line = rawBytes.subarray(0, rawBytes.byteLength - 1).toString("utf8");
			const envelope = parseEncryptedRecordEnvelopeLine(line, `${input.lane}#${expectedSeq}`);
			if (envelope.seq !== expectedSeq) {
				return {
					records,
					extraSeqs: [],
					corrupt: {
						lane: input.lane,
						seq: expectedSeq,
						reason: `staged record seq ${envelope.seq} disagrees with filename ${expectedSeq}`,
					},
				};
			}
			const plaintext = decryptDeliveryRecord({
				key: input.key,
				deliveryId: input.deliveryId,
				lane: input.lane,
				expectedSeq,
				envelope,
			});
			records.push({ seq: expectedSeq, envelope, plaintext, rawBytes });
			expectedSeq += 1;
		} catch (error) {
			return {
				records,
				extraSeqs: [],
				corrupt: {
					lane: input.lane,
					seq: expectedSeq,
					reason: error instanceof Error ? error.message : String(error),
				},
			};
		}
	}

	const extraSeqs = [...presentSeqs].filter((seq) => seq >= expectedSeq).sort((a, b) => a - b);
	return { records, extraSeqs, corrupt: null };
}

/**
 * Rebuild exact contiguous lane cursors, decrypted records, and per-file spans
 * strictly from verified files on disk (ignoring temp files and forward gaps).
 */
export function reconstructContiguousCursors(
	stateDir: string,
	runId: string,
	deliveryId: string,
	keys: DeliveryKeys,
): ReconstructedStage {
	if (!DELIVERY_ID_RE.test(deliveryId)) {
		throw new Error("reconstructContiguousCursors: invalid deliveryId");
	}
	const paths = homeDeliveryPaths(stateDir, runId);
	const bulkScan = scanLaneContiguous({
		laneDir: paths.laneStageDir(deliveryId, "bulk"),
		deliveryId,
		lane: "bulk",
		key: keys.bulk,
	});
	const stderrScan = scanLaneContiguous({
		laneDir: paths.laneStageDir(deliveryId, "stderr"),
		deliveryId,
		lane: "stderr",
		key: keys.stderr,
	});
	const inboxScan = scanLaneContiguous({
		laneDir: paths.laneStageDir(deliveryId, "inbox"),
		deliveryId,
		lane: "inbox",
		key: keys.inbox,
	});
	const workScan = scanLaneContiguous({
		laneDir: paths.laneStageDir(deliveryId, "work"),
		deliveryId,
		lane: "work",
		key: keys.work,
	});

	let corrupt = bulkScan.corrupt ?? stderrScan.corrupt ?? inboxScan.corrupt ?? workScan.corrupt;
	const workBundleRecords: StagedRecord[] = [];
	const workFileRecords: StagedRecord[] = [];
	let seenWorkFiles = false;

	if (corrupt === null) {
		for (const rec of workScan.records) {
			try {
				const parsedObj = parseStrictJsonObject(rec.plaintext.toString("utf8").trim(), `work#${rec.seq}`);
				const chunk = parseWorkChunkPayload(parsedObj, `work#${rec.seq}`);
				if (chunk.kind === "bundle") {
					if (seenWorkFiles) {
						corrupt = {
							lane: "work",
							seq: rec.seq,
							reason: "bundle chunk appeared after work-files records",
						};
						break;
					}
					workBundleRecords.push(rec);
				} else {
					seenWorkFiles = true;
					workFileRecords.push(rec);
				}
			} catch (error) {
				corrupt = {
					lane: "work",
					seq: rec.seq,
					reason: error instanceof Error ? error.message : String(error),
				};
				break;
			}
		}
	}

	const spans = {
		bulk: computeSpanFromRecords(bulkScan.records),
		stderr: computeSpanFromRecords(stderrScan.records),
		inbox: computeSpanFromRecords(inboxScan.records),
		workBundle: computeSpanFromRecords(workBundleRecords),
		workFiles: computeSpanFromRecords(workFileRecords),
	};

	const extraRecords: Array<{ lane: DeliveryLane; seq: number }> = [
		...bulkScan.extraSeqs.map((seq) => ({ lane: "bulk" as const, seq })),
		...stderrScan.extraSeqs.map((seq) => ({ lane: "stderr" as const, seq })),
		...inboxScan.extraSeqs.map((seq) => ({ lane: "inbox" as const, seq })),
		...workScan.extraSeqs.map((seq) => ({ lane: "work" as const, seq })),
	];

	const totalStagedBytes =
		spans.bulk.bytes + spans.stderr.bytes + spans.inbox.bytes + spans.workBundle.bytes + spans.workFiles.bytes;

	return {
		bulkSeq: bulkScan.records.length,
		controlSeq: stderrScan.records.length,
		inboxSeq: inboxScan.records.length,
		workSeq: workScan.records.length,
		bulkRecords: bulkScan.records,
		controlRecords: stderrScan.records,
		inboxRecords: inboxScan.records,
		workBundleRecords,
		workFileRecords,
		spans,
		totalStagedBytes,
		extraRecords,
		corrupt,
	};
}

function spansEqual(actual: FileSpan, expected: FileSpan): boolean {
	return (
		actual.bytes === expected.bytes &&
		actual.sha256 === expected.sha256 &&
		actual.count === expected.count &&
		actual.firstSeq === expected.firstSeq &&
		actual.lastSeq === expected.lastSeq
	);
}

function verifyWorkPayloadCoverage(input: {
	deliveryId: string;
	meta: FinalSpoolMeta;
	workBundleRecords: ReadonlyArray<StagedRecord>;
	workFileRecords: ReadonlyArray<StagedRecord>;
}): { ok: true; manifest: WorkManifest } | { ok: false; reason: string } {
	if (input.meta.work === null || input.meta.lanes.work === null) {
		return { ok: false, reason: "final metadata missing work summary or work spans" };
	}
	if (input.workFileRecords.length < 1) {
		return { ok: false, reason: "work-files.enc missing encrypted WorkManifest record" };
	}
	let manifest: WorkManifest;
	try {
		const firstRec = input.workFileRecords[0] as StagedRecord;
		const firstChunk = parseWorkChunkPayload(
			parseStrictJsonObject(firstRec.plaintext.toString("utf8").trim(), "work-files#0"),
			"work-files#0",
		);
		if (firstChunk.kind !== "manifest") {
			return { ok: false, reason: "first work-files record is not a WorkManifest" };
		}
		manifest = firstChunk.manifest;
	} catch (error) {
		return {
			ok: false,
			reason: `invalid WorkManifest: ${error instanceof Error ? error.message : String(error)}`,
		};
	}

	if (manifest.deliveryId !== input.deliveryId) {
		return { ok: false, reason: "WorkManifest deliveryId mismatch" };
	}

	const summary = summarizeWorkManifest(manifest);
	const expected = input.meta.work;
	if (
		summary.manifestDigest !== expected.manifestDigest ||
		summary.baseCommit !== expected.baseCommit ||
		summary.tip !== expected.tip ||
		summary.fileCount !== expected.fileCount ||
		summary.plainBytes !== expected.plainBytes ||
		summary.unaccountedWork !== expected.unaccountedWork ||
		summary.unreturnedCount !== expected.unreturnedCount ||
		summary.complete !== expected.complete
	) {
		return { ok: false, reason: "recomputed WorkSummary disagrees with final metadata" };
	}

	// Verify bundle chunks contiguously match manifest.bundle descriptor.
	if (manifest.bundle === null) {
		if (input.workBundleRecords.length !== 0) {
			return { ok: false, reason: "unexpected bundle chunks present when WorkManifest.bundle is null" };
		}
	} else {
		const bundleHash = createHash("sha256");
		let bundleOffset = 0;
		for (const rec of input.workBundleRecords) {
			let chunk: WorkChunkPayload;
			try {
				chunk = parseWorkChunkPayload(
					parseStrictJsonObject(rec.plaintext.toString("utf8").trim(), `work.bundle#${rec.seq}`),
					`work.bundle#${rec.seq}`,
				);
			} catch (error) {
				return {
					ok: false,
					reason: `invalid bundle chunk #${rec.seq}: ${error instanceof Error ? error.message : String(error)}`,
				};
			}
			if (chunk.kind !== "bundle") {
				return { ok: false, reason: `work.bundle record #${rec.seq} is not a bundle chunk` };
			}
			if (chunk.offset !== bundleOffset) {
				return {
					ok: false,
					reason: `work.bundle chunk #${rec.seq} offset ${chunk.offset} disagrees with expected ${bundleOffset}`,
				};
			}
			const decoded = Buffer.from(chunk.contentBase64, "base64");
			bundleHash.update(decoded);
			bundleOffset += decoded.byteLength;
		}
		if (bundleOffset !== manifest.bundle.bytes) {
			return {
				ok: false,
				reason: `work.bundle total plaintext bytes ${bundleOffset} disagrees with manifest ${manifest.bundle.bytes}`,
			};
		}
		const actualBundleSha = bundleHash.digest("hex");
		if (actualBundleSha !== manifest.bundle.sha256) {
			return { ok: false, reason: "work.bundle plaintext sha256 disagrees with WorkManifest" };
		}
	}

	// Verify separate `source === "files"` entries from remaining workFileRecords.
	const fileTrackers = new Map<number, { offset: number; hash: Hash }>();
	for (let idx = 0; idx < manifest.entries.length; idx += 1) {
		const entry = manifest.entries[idx];
		if (entry !== undefined && entry.source === "files") {
			fileTrackers.set(idx, { offset: 0, hash: createHash("sha256") });
		}
	}

	for (let i = 1; i < input.workFileRecords.length; i += 1) {
		const rec = input.workFileRecords[i] as StagedRecord;
		let chunk: WorkChunkPayload;
		try {
			chunk = parseWorkChunkPayload(
				parseStrictJsonObject(rec.plaintext.toString("utf8").trim(), `work-files#${rec.seq}`),
				`work-files#${rec.seq}`,
			);
		} catch (error) {
			return {
				ok: false,
				reason: `invalid work file chunk #${rec.seq}: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
		if (chunk.kind !== "file") {
			return { ok: false, reason: `work-files record #${rec.seq} must be a file chunk after manifest` };
		}
		const tracker = fileTrackers.get(chunk.entryIndex);
		if (tracker === undefined) {
			return {
				ok: false,
				reason: `work-files chunk #${rec.seq} references non-file or out-of-range entryIndex ${chunk.entryIndex}`,
			};
		}
		if (chunk.offset !== tracker.offset) {
			return {
				ok: false,
				reason: `work-files chunk #${rec.seq} offset ${chunk.offset} disagrees with expected ${tracker.offset}`,
			};
		}
		const decoded = Buffer.from(chunk.contentBase64, "base64");
		tracker.hash.update(decoded);
		tracker.offset += decoded.byteLength;
	}

	for (const [entryIndex, tracker] of fileTrackers.entries()) {
		const entry = manifest.entries[entryIndex];
		if (entry === undefined) continue;
		if (tracker.offset !== entry.bytes) {
			return {
				ok: false,
				reason: `work file entry[${entryIndex}] '${entry.path}' bytes ${tracker.offset} disagrees with manifest ${entry.bytes}`,
			};
		}
		const digest = tracker.offset === 0 ? EMPTY_SHA256_HEX : tracker.hash.digest("hex");
		if (digest !== entry.sha256) {
			return {
				ok: false,
				reason: `work file entry[${entryIndex}] '${entry.path}' sha256 disagrees with manifest`,
			};
		}
	}

	return { ok: true, manifest };
}

/**
 * Verify complete staged coverage against final metadata, authenticate MAC and
 * recomputed root digest, verify decrypted `WorkManifest` & chunk digests when
 * present, quarantine conflicting existing `stage/meta.json`, and atomically
 * persist `runs/<runId>/stage/meta.json`.
 */
export function stageAndVerifyFinalMeta(input: StageAndVerifyFinalMetaInput): StageAndVerifyFinalMetaResult {
	let parsed: FinalSpoolMeta;
	try {
		parsed = parseFinalSpoolMeta(input.meta, "finalMeta");
	} catch (error) {
		return {
			ok: false,
			conflict: false,
			reason: `malformed final metadata: ${error instanceof Error ? error.message : String(error)}`,
		};
	}

	const { delivery } = input;
	if (parsed.runId !== input.runId || parsed.runId !== delivery.runId) {
		return { ok: false, conflict: false, reason: "final metadata runId mismatch" };
	}
	if (parsed.deliveryId !== delivery.deliveryId) {
		return { ok: false, conflict: false, reason: "final metadata deliveryId mismatch" };
	}
	if (parsed.attempt !== delivery.attempt) {
		return { ok: false, conflict: false, reason: "final metadata attempt mismatch" };
	}
	if (parsed.specDigest !== delivery.specDigest) {
		return { ok: false, conflict: false, reason: "final metadata specDigest mismatch" };
	}
	if (parsed.receiptPublicKey !== delivery.receiptPublicKey) {
		return { ok: false, conflict: false, reason: "final metadata receiptPublicKey mismatch" };
	}
	if (!verifyMetaMac(input.keys.metaMac, parsed)) {
		return { ok: false, conflict: false, reason: "final metadata MAC verification failed" };
	}

	const recomputedRoot = computeRootDigest({
		deliveryId: parsed.deliveryId,
		runId: parsed.runId,
		attempt: parsed.attempt,
		specDigest: parsed.specDigest,
		exitCode: parsed.exitCode,
		finalBulkSeq: parsed.finalBulkSeq,
		finalControlSeq: parsed.finalControlSeq,
		lanes: parsed.lanes,
		work: parsed.work,
	});
	if (recomputedRoot !== parsed.rootDigest) {
		return { ok: false, conflict: false, reason: "recomputed rootDigest disagrees with final metadata" };
	}

	const reconstructed = reconstructContiguousCursors(input.stateDir, input.runId, delivery.deliveryId, input.keys);
	if (reconstructed.corrupt !== null) {
		return {
			ok: false,
			conflict: false,
			reason: `corrupt staged record (${reconstructed.corrupt.lane}#${reconstructed.corrupt.seq}): ${reconstructed.corrupt.reason}`,
		};
	}
	if (reconstructed.extraRecords.length > 0) {
		const firstExtra = reconstructed.extraRecords[0] as { lane: DeliveryLane; seq: number };
		return {
			ok: false,
			conflict: false,
			reason: `unexpected extra or gapped staged record (${firstExtra.lane}#${firstExtra.seq})`,
		};
	}

	if (!spansEqual(reconstructed.spans.bulk, parsed.lanes.bulk)) {
		return { ok: false, conflict: false, reason: "staged bulk span disagrees with final metadata" };
	}
	if (!spansEqual(reconstructed.spans.stderr, parsed.lanes.stderr)) {
		return { ok: false, conflict: false, reason: "staged stderr span disagrees with final metadata" };
	}
	if (!spansEqual(reconstructed.spans.inbox, parsed.lanes.inbox)) {
		return { ok: false, conflict: false, reason: "staged inbox span disagrees with final metadata" };
	}

	let workManifest: WorkManifest | null = null;
	if (parsed.lanes.work === null) {
		if (reconstructed.spans.workBundle.count !== 0 || reconstructed.spans.workFiles.count !== 0) {
			return { ok: false, conflict: false, reason: "staged work records exist when final metadata has no work lanes" };
		}
		if (delivery.work.policyRef !== null) {
			return { ok: false, conflict: false, reason: "expected work delivery under frozen work-return policy" };
		}
	} else {
		if (!spansEqual(reconstructed.spans.workBundle, parsed.lanes.work.bundle)) {
			return { ok: false, conflict: false, reason: "staged work.bundle span disagrees with final metadata" };
		}
		if (!spansEqual(reconstructed.spans.workFiles, parsed.lanes.work.files)) {
			return { ok: false, conflict: false, reason: "staged work-files span disagrees with final metadata" };
		}
		const workCheck = verifyWorkPayloadCoverage({
			deliveryId: delivery.deliveryId,
			meta: parsed,
			workBundleRecords: reconstructed.workBundleRecords,
			workFileRecords: reconstructed.workFileRecords,
		});
		if (!workCheck.ok) {
			return { ok: false, conflict: false, reason: workCheck.reason };
		}
		workManifest = workCheck.manifest;
	}

	const paths = homeDeliveryPaths(input.stateDir, input.runId);
	const io = resolveHomeDeliveryIo(input.io);
	const canonicalMetaBytes = Buffer.from(`${canonicalDeliveryJson(parsed)}\n`, "utf8");

	if (existsSync(paths.finalMetaPath)) {
		const existingBytes = readOwnedRegularFileSync(paths.finalMetaPath);
		if (!existingBytes.equals(canonicalMetaBytes)) {
			const reason = "conflicting final metadata compared to previously staged stage/meta.json";
			writeStageConflictMarker({
				stateDir: input.stateDir,
				runId: input.runId,
				deliveryId: delivery.deliveryId,
				reason,
				detail: {
					existingSha256: sha256Hex(existingBytes),
					observedRoot: parsed.rootDigest,
				},
				io,
				...(input.fault !== undefined ? { fault: input.fault } : {}),
			});
			return { ok: false, conflict: true, reason };
		}
	} else {
		writeAtomicHomeFileSync(paths.finalMetaPath, canonicalMetaBytes, io, input.fault, "stage.verify");
	}

	return {
		ok: true,
		meta: parsed,
		rootDigest: recomputedRoot,
		workManifest,
		reconstructed,
	};
}
