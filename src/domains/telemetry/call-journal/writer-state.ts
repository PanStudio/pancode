// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { Hash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { TelemetryCapture } from "../../../core/telemetry/capture.js";
import type { TelemetryContext } from "../../../core/telemetry/context.js";
import type { SegmentHeader, TelemetryRecord } from "../../../core/telemetry/envelope.js";
import { makeTelemetryRecord } from "../../../core/telemetry/envelope.js";
import { TELEMETRY_JOURNAL_FILE, telemetryJournalFiles } from "../../../core/telemetry/paths.js";
import type { PendingTelemetry } from "../../../core/telemetry/producer.js";
import type { SegmentScan, TelemetryChain } from "../../../core/telemetry/segment.js";
import { encodeTelemetryLine } from "../../../core/telemetry/segment.js";
import type { WrittenTelemetry } from "../call-journal.js";
import type { ScopeFileEntry, telemetryScopeOf } from "../seal.js";

/** Research mode is capped per session apart from standard retention (#434, §14). */
export const RESEARCH_SESSION_BYTES = 256 * 1024 * 1024;

type GapReason =
	| "torn-tail"
	| "writer-drop"
	| "invalid-record"
	| "mode-filtered"
	| "research-cap"
	| "interior-corruption";

export interface CallJournalWriterState {
	readonly directory: string;
	readonly path: string;
	readonly bundlePath: string;
	readonly markerPath: string;
	readonly context: TelemetryContext;
	readonly writer: SegmentHeader["writer"];
	readonly scope: ReturnType<typeof telemetryScopeOf>;
	readonly segmentBytes: number;
	readonly researchCap: number;
	readonly capacity: number;
	readonly ring: Array<PendingTelemetry | undefined>;
	/** Redaction's memo: every request's records repeat the ids, kinds and digests of the one before. */
	readonly cleanStrings: Set<string>;
	readonly captureNow: () => TelemetryCapture;
	readonly headerFor: (capture: TelemetryCapture) => SegmentHeader;
	readonly publish: (event: WrittenTelemetry) => void;
	readonly setHandle: (handle: FileHandle | undefined) => void;
	handle: FileHandle | undefined;
	capture: TelemetryCapture;
	header: SegmentHeader;
	intact: boolean;
	chain: TelemetryChain;
	segments: ScopeFileEntry[];
	sequence: number;
	sealCurrent: boolean;
	size: number;
	/** A batch is written and published but not yet fsynced; the next batch syncs it before publishing (TEL-3). */
	unsynced: boolean;
	live: Hash;
	researchBytes: number;
	capped: number;
	reportedCapped: number;
	head: number;
	count: number;
	dropped: number;
	reportedDrops: number;
	invalid: number;
	filtered: number;
	persisted: number;
	writeErrors: number;
	failed: boolean;
}

export function makeGapRecord(
	context: TelemetryContext,
	reason: GapReason,
	count: number,
	sink: string = TELEMETRY_JOURNAL_FILE,
) {
	return makeTelemetryRecord("journal.gap", { sink, reason, count }, context, {
		t: new Date().toISOString(),
		mono: performance.now(),
	});
}

export async function appendAll(handle: FileHandle, bytes: Buffer): Promise<void> {
	let offset = 0;
	while (offset < bytes.length) {
		const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset);
		if (bytesWritten === 0) throw new Error("call journal append made no progress");
		offset += bytesWritten;
	}
}

/** Preimage bytes a research record declares it stored in `objects/`. */
function declaredBytes(record: TelemetryRecord): number {
	const declared = (record.data as { bytes?: unknown }).bytes;
	return typeof declared === "number" ? declared : 0;
}

/** Every segment of the journal counts toward the cap. */
export function researchBytesIn(scans: readonly SegmentScan[]): number {
	let total = 0;
	for (const scan of scans)
		for (const row of scan.rows)
			if (row.kind === "record" && row.record.tier === "research")
				total += encodeTelemetryLine(row.record).length + declaredBytes(row.record);
	return total;
}

/** The scope's rotated segments, oldest first, as the chain and the research cap read them on open. */
export async function readRotatedSegments(directory: string): Promise<Array<{ name: string; bytes: Buffer }>> {
	const segments = [];
	for (const name of telemetryJournalFiles(await readdir(directory)))
		if (name !== TELEMETRY_JOURNAL_FILE) segments.push({ name, bytes: await readFile(join(directory, name)) });
	return segments;
}
