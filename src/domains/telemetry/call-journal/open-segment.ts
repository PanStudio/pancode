// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { Hash } from "node:crypto";
import { createHash } from "node:crypto";
import { constants, existsSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { safeResourceWriteAsync } from "../../../core/safe-resource-write.js";
import type { TelemetryCapture } from "../../../core/telemetry/capture.js";
import type { TelemetryContext } from "../../../core/telemetry/context.js";
import type { SegmentHeader } from "../../../core/telemetry/envelope.js";
import {
	TELEMETRY_JOURNAL_FILE,
	telemetryBundlePath,
	telemetrySealMarkerPath,
	telemetrySegmentFile,
	telemetrySegmentSequence,
} from "../../../core/telemetry/paths.js";
import type { SegmentScan, TelemetryChain } from "../../../core/telemetry/segment.js";
import {
	chainTelemetryBytes,
	EMPTY_TELEMETRY_CHAIN,
	encodeTelemetryLine,
	scanTelemetrySegment,
	scanTelemetrySegmentParts,
	telemetryChainHead,
} from "../../../core/telemetry/segment.js";
import { runInTurns } from "../../../core/telemetry/turns.js";
import type { JournalPosition, WrittenTelemetry } from "../call-journal.js";
import type { ChainWalk, ScopeFileEntry } from "../seal.js";
import {
	describeSealMismatch,
	readTelemetryScopeFiles,
	removeInterruptedObjectWrites,
	verifyTelemetryScopeParts,
	walkTelemetryChainParts,
} from "../seal.js";
import { SealedScopeError } from "./seal-writer.js";
import {
	appendAll,
	makeGapRecord,
	RESEARCH_SESSION_BYTES,
	readRotatedSegments,
	researchBytesIn,
} from "./writer-state.js";

interface OpenedJournalSegment {
	handle: FileHandle;
	capture: TelemetryCapture;
	header: SegmentHeader;
	bundlePath: string;
	markerPath: string;
	intact: boolean;
	chain: TelemetryChain;
	segments: ScopeFileEntry[];
	sequence: number;
	size: number;
	live: Hash;
	researchCap: number;
	researchBytes: number;
	skipped: number;
}

interface OpenJournalSegmentDeps {
	directory: string;
	path: string;
	context: TelemetryContext;
	researchBytes: number | undefined;
	keepSealed: boolean | undefined;
	captureNow: () => TelemetryCapture;
	headerFor: (capture: TelemetryCapture) => SegmentHeader;
	/** Registers where this writer's bytes start, before it writes one (`cutPublishedTelemetry`). */
	position: (at: JournalPosition) => void;
	publish: (event: WrittenTelemetry) => void;
	setHandle: (handle: FileHandle | undefined) => void;
}

export async function openJournalSegment(deps: OpenJournalSegmentDeps): Promise<OpenedJournalSegment> {
	const capture = deps.captureNow();
	const header = deps.headerFor(capture);
	let bytes: Buffer;
	try {
		const existing = await open(deps.path, constants.O_RDONLY | constants.O_NOFOLLOW);
		try {
			bytes = await existing.readFile();
		} finally {
			await existing.close();
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		bytes = Buffer.alloc(0);
	}
	let scan = await runInTurns(scanTelemetrySegmentParts(bytes));
	const first = scan.rows[0]?.kind;
	if (bytes.length > 0 && first !== "header" && first !== "damaged") {
		// Another installation may own a newer segment format. Never truncate or retire it (#434).
		// A first line that fails its checksum is damage, retired whole below like any other damaged line.
		throw new Error("call journal segment header is unsupported");
	}
	// The chain is a function of the bytes alone: replay the rotated segments, then the live prefix (#434).
	let rotated: Array<{ name: string; bytes: Buffer }> = [];
	let rotatedRead = true;
	try {
		rotated = await readRotatedSegments(deps.directory);
	} catch {
		// An unreadable rotated segment leaves research capture at its cap, and the scope cannot be sealed.
		rotatedRead = false;
	}
	const rotatedScans: SegmentScan[] = [];
	for (const segment of rotated) rotatedScans.push(await runInTurns(scanTelemetrySegmentParts(segment.bytes)));
	// A damaged segment cannot be chained or sealed; its records still read, and new calls still journal.
	let intact = rotatedRead && rotatedScans.every((rotatedScan) => rotatedScan.corruptOffset === null);
	const bundlePath = telemetryBundlePath(deps.directory);
	const markerPath = telemetrySealMarkerPath(deps.directory);
	// An object write a stopped process left half done is not an object; the lock makes it abandoned (#434).
	await removeInterruptedObjectWrites(deps.directory);
	let walk: ChainWalk | null = null;
	// A sealed scope must still verify before this writer makes it live, so reopening never launders an edit; a
	// scope that lost its bundle is held to the seal its marker names (RL-7).
	if (existsSync(bundlePath) || existsSync(markerPath)) {
		const files = await readTelemetryScopeFiles(deps.directory);
		// A scan is a function of the bytes alone, so a segment read back unchanged reuses the scan made above.
		const known = [{ name: TELEMETRY_JOURNAL_FILE, bytes }, ...rotated];
		const knownScans = [scan, ...rotatedScans];
		const scans = files.segments.map((segment) => {
			const index = known.findIndex((file) => file.name === segment.name && file.bytes.equals(segment.bytes));
			return knownScans[index] ?? scanTelemetrySegment(segment.bytes);
		});
		const verdict = await runInTurns(
			verifyTelemetryScopeParts(files, scans, (verified) => {
				// The files read back are the bytes read above, so their chain is the one this writer continues.
				if (scans.length === known.length && scans.every((given) => knownScans.includes(given as SegmentScan)))
					walk = verified;
			}),
		);
		if (verdict.status === "failed")
			throw new Error(`sealed telemetry scope does not verify: ${describeSealMismatch(verdict.mismatch)}`);
	}
	const damaged = scan.corruptOffset !== null;
	const prefix = damaged ? Buffer.alloc(0) : bytes.subarray(0, scan.validBytes);
	// Every earlier seal must still match the history it covers, with or without a manifest (#434).
	// A prefix that is the whole file was scanned above; one cut before a torn tail is scanned again.
	if (intact && walk === null) {
		const replayed = await runInTurns(
			walkTelemetryChainParts(
				[...rotated, ...(prefix.length > 0 ? [{ name: TELEMETRY_JOURNAL_FILE, bytes: prefix }] : [])],
				{ scans: prefix.length === bytes.length ? [...rotatedScans, scan] : rotatedScans },
			),
		);
		if ("mismatch" in replayed)
			throw new Error(`telemetry chain does not verify: ${describeSealMismatch(replayed.mismatch)}`);
		walk = replayed;
	}
	if (deps.keepSealed && walk?.tipIsSeal) throw new SealedScopeError("telemetry scope is already sealed");
	let chain: TelemetryChain = walk ? walk.chain : EMPTY_TELEMETRY_CHAIN;
	const segments: ScopeFileEntry[] = walk ? walk.segments.slice(0, rotated.length) : [];
	let sequence = rotated.reduce((max, { name }) => Math.max(max, telemetrySegmentSequence(name) ?? 0), 0);
	// A damaged live segment is retired whole under the next sealed name, its bytes untouched, and a fresh one
	// opens behind it, so one bad line never stops journaling or hides the records after it.
	let retired: { name: string; lines: number } | undefined;
	if (damaged) {
		sequence += 1;
		retired = {
			name: telemetrySegmentFile(sequence),
			lines: scan.rows.filter((row) => row.kind === "damaged").length,
		};
		await rename(deps.path, join(deps.directory, retired.name));
		rotatedScans.push(scan);
		intact = false;
		bytes = Buffer.alloc(0);
		scan = scanTelemetrySegment(bytes);
	}
	// Appending makes a sealed scope live again; its manifest goes before the first new byte (#434).
	await rm(bundlePath, { force: true });
	// Initial creation and tail repair use the durable replacement primitive. Normal batches
	// append with a checked async write and fsync under this exclusive lease (#434).
	// A live segment opened after rotated ones continues their chain, as a rotation would have (#434).
	const recovered = bytes.length === 0 ? telemetryChainHead(chain) : null;
	const openingLines = [
		encodeTelemetryLine(recovered ? { ...header, chainHead: recovered } : header),
		...(scan.tornTailBytes ? [encodeTelemetryLine(makeGapRecord(deps.context, "torn-tail", 1))] : []),
		...(retired
			? [encodeTelemetryLine(makeGapRecord(deps.context, "interior-corruption", retired.lines, retired.name))]
			: []),
	];
	const opening = Buffer.concat(openingLines);
	const size = prefix.length + opening.length;
	deps.position({ sequence, size: prefix.length });
	let handle: FileHandle;
	if (bytes.length === 0 || scan.tornTailBytes > 0) {
		await safeResourceWriteAsync(deps.path, Buffer.concat([prefix, opening]), { mode: 0o600 });
		handle = await open(deps.path, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW);
		deps.setHandle(handle);
	} else {
		handle = await open(deps.path, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW);
		deps.setHandle(handle);
		await appendAll(handle, opening);
		await handle.sync();
	}
	deps.publish(
		scan.tornTailBytes > 0 || retired
			? { kind: "rewritten", at: { sequence, size } }
			: { kind: "appended", lines: openingLines, origin: header.clockOrigin, at: { sequence, size } },
	);
	chain = chainTelemetryBytes(chain, opening);
	const live = (walk && prefix.length > 0 ? walk.content : createHash("sha256").update(prefix)).update(opening);
	const researchCap = deps.researchBytes ?? RESEARCH_SESSION_BYTES;
	const researchBytes = rotatedRead ? researchBytesIn([scan, ...rotatedScans]) : researchCap;
	const skipped = scan.rows.filter((row) => row.kind === "skipped").length;
	return {
		handle,
		capture,
		header,
		bundlePath,
		markerPath,
		intact,
		chain,
		segments,
		sequence,
		size,
		live,
		researchCap,
		researchBytes,
		skipped,
	};
}
