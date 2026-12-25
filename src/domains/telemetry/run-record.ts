// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * A finished run's record as every reader gets it (#434): the read model's run DTO over the run's journal and its
 * scope files, so the settled facts, the seal verdict and the result object come from one read.
 */

import { existsSync, readdirSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { assertSafeId } from "../../core/safe-id.js";
import { withinStateRoot, withinStateRootAsync } from "../../core/state-boundary.js";
import type { RunTelemetryV1 } from "../../core/telemetry/dto.js";
import type { TelemetryRecord } from "../../core/telemetry/envelope.js";
import {
	telemetryBundlePath,
	telemetryJournalFiles,
	telemetryRunDirectory,
	telemetrySessionDirectory,
} from "../../core/telemetry/paths.js";
import { type SegmentScan, scanTelemetrySegment, scanTelemetrySegmentParts } from "../../core/telemetry/segment.js";
import { type Parts, runInTurns, runWhole } from "../../core/telemetry/turns.js";
import type { CallJournalRead } from "./call-journal.js";
import { callJournalReadOfScans, readCallJournal, readCallJournalSync } from "./call-journal.js";
import { runTelemetry } from "./read-model-runs.js";
import { journalSourceFromRead } from "./read-model-sources.js";
import type { SealVerdict, TelemetryScopeFiles } from "./seal.js";
import { readTelemetryScopeFiles, readTelemetryScopeFilesSync, verifyTelemetryScope } from "./seal.js";

/** A run DTO whose run settled: the facts its run.settled recorded are present. */
export type SettledRunRecord = RunTelemetryV1 & { settled: NonNullable<RunTelemetryV1["settled"]> };

function record(runId: string, read: CallJournalRead, scope: TelemetryScopeFiles, sealVerdict?: SealVerdict) {
	return runTelemetry(runId, journalSourceFromRead(read, scope.segments.length > 0, runId), {}, scope, sealVerdict);
}

/** A sealed scope's DTO journal read, its seal verdict, and the segment scans both came from, by segment index. */
type SealedRead = { read: CallJournalRead; seal: SealVerdict; scans: SegmentScan[] };

/**
 * A sealed scope's journal read and seal verdict from one scan of the segment bytes the scope read already holds.
 * Verifying a sealed scope walks every line, so a second journal read would checksum and decode each line twice. Null
 * keeps the journal's own read: a live scope's verdict walks nothing and its incremental read is cheaper than a
 * scan, and a journal listing (`names`, read after the scope; null when the directory went away) that differs from
 * the scope read's means a rotation raced it, which that read retries.
 */
function* sealedReadOf(scope: TelemetryScopeFiles, names: readonly string[] | null): Parts<SealedRead | null> {
	if (scope.manifest === null || names === null) return null;
	if (telemetryJournalFiles([...names]).join("\n") !== scope.segments.map(({ name }) => name).join("\n")) return null;
	const scans: SegmentScan[] = [];
	for (const { bytes } of scope.segments) scans.push(yield* scanTelemetrySegmentParts(bytes));
	yield;
	const seal = verifyTelemetryScope(scope, scans);
	yield;
	return { read: callJournalReadOfScans(scans), seal, scans };
}

function sealedRead(directory: string, scope: TelemetryScopeFiles): Parts<SealedRead | null> {
	let names: string[] | null;
	try {
		names = readdirSync(directory);
	} catch {
		// The directory went away after the scope read; the journal read reports that as it always has.
		names = null;
	}
	return sealedReadOf(scope, names);
}

async function sealedReadAsync(directory: string, scope: TelemetryScopeFiles): Promise<SealedRead | null> {
	if (scope.manifest === null) return null;
	let names: string[] | null;
	try {
		names = await readdir(directory);
	} catch {
		// As in `sealedRead`.
		names = null;
	}
	return runInTurns(sealedReadOf(scope, names));
}

/**
 * The run's DTO with its seal verdict and result object; null when the run has no readable scope directory beneath the
 * state root.
 */
export function readRunRecord(stateDir: string, runId: string): RunTelemetryV1 | null {
	return runWhole(readRunRecordParts(stateDir, runId));
}

export function* readRunRecordParts(stateDir: string, runId: string): Parts<RunTelemetryV1 | null> {
	return (yield* readRunRecordWithSealedRecords(stateDir, runId))?.run ?? null;
}

/**
 * The run's DTO, as `readRunRecord`, beside the records its verified seal authenticates from that same read; `sealed`
 * is null unless the seal verifies. A reader needing both reads the scope once. Its first part reads every file.
 */
export function* readRunRecordWithSealedRecords(
	stateDir: string,
	runId: string,
): Parts<{ run: RunTelemetryV1; sealed: readonly TelemetryRecord[] | null } | null> {
	assertSafeId(runId, "run");
	const directory = telemetryRunDirectory(stateDir, runId);
	if (!withinStateRoot(stateDir, directory)) return null;
	let scope: TelemetryScopeFiles;
	try {
		scope = readTelemetryScopeFilesSync(directory);
	} catch {
		// No run directory: the run never opened a journal on this host.
		return null;
	}
	const sealed = yield* sealedRead(directory, scope);
	if (sealed === null) return { run: record(runId, readCallJournalSync(directory), scope), sealed: null };
	yield;
	return {
		run: record(runId, sealed.read, scope, sealed.seal),
		sealed: sealed.seal.status === "verified" ? sealed.read.records.map(({ record }) => record) : null,
	};
}

export async function readRunRecordAsync(stateDir: string, runId: string): Promise<RunTelemetryV1 | null> {
	return (await readRunRecordWithScopeRecordsAsync(stateDir, runId))?.run ?? null;
}

/**
 * The run's DTO, as `readRunRecordAsync`, beside what `readSealedScopeRecords` returns for the run scope's bytes this
 * same read holds: the records in chain order when the seal verifies, else null. A reader needing both, such as an
 * evidence listing that also reads the run's gate decisions, reads and verifies the scope once.
 */
export async function readRunRecordWithScopeRecordsAsync(
	stateDir: string,
	runId: string,
): Promise<{ run: RunTelemetryV1; sealed: TelemetryRecord[] | null } | null> {
	assertSafeId(runId, "run");
	const directory = telemetryRunDirectory(stateDir, runId);
	if (!(await withinStateRootAsync(stateDir, directory))) return null;
	let scope: TelemetryScopeFiles;
	try {
		scope = await readTelemetryScopeFiles(directory);
	} catch {
		// No run directory: the run never opened a journal on this host.
		return null;
	}
	const sealed = await sealedReadAsync(directory, scope);
	// The gate records are the verified scans' raw rows, as `readSealedScopeRecords` takes them, never the DTO's
	// clock fold: that fold drops records after an interior header of a future version, which the seal still covers.
	if (sealed !== null)
		return {
			run: record(runId, sealed.read, scope, sealed.seal),
			sealed: sealed.seal.status === "verified" ? sealedRecordsOf(scope, sealed.scans) : null,
		};
	const run = record(runId, await readCallJournal(directory), scope);
	return { run, sealed: run.seal?.status === "verified" ? sealedRecordsOf(scope) : null };
}

/**
 * The records a run's journal holds, live or sealed, without folding them; empty when the run has no journal beneath
 * the state root. Recovery folds an abandoned run's call records from them (FL-24).
 */
export function readRunJournalRecords(stateDir: string, runId: string): readonly TelemetryRecord[] {
	assertSafeId(runId, "run");
	const directory = telemetryRunDirectory(stateDir, runId);
	if (!withinStateRoot(stateDir, directory)) return [];
	return readCallJournalSync(directory).records.map(({ record }) => record);
}

/** The run's record when it settled; a run with no run.settled did not finish, which is what recovery needs to know. */
export function readSettledRun(stateDir: string, runId: string): SettledRunRecord | null {
	const run = readRunRecord(stateDir, runId);
	return run?.settled ? (run as SettledRunRecord) : null;
}

/**
 * The run's settled record when its seal verifies and, given a cited identity, when its run.settled digest is that
 * identity; anything else is not evidence a reader may act on (#434).
 */
export function readVerifiedRun(stateDir: string, runId: string, digest?: string): SettledRunRecord | null {
	const run = readSettledRun(stateDir, runId);
	if (run?.seal?.status !== "verified") return null;
	return digest === undefined || run.settled.digest === digest ? run : null;
}

/**
 * The records a run or session scope's seal authenticates, in chain order; null unless the scope sits beneath the
 * state root and its seal verifies. The records come from the very bytes the seal verdict checked, so a reader that
 * acts on them acts only on what the seal vouches for (#434).
 */
export function readSealedScopeRecords(
	stateDir: string,
	scope: { kind: "run" | "session"; id: string },
): TelemetryRecord[] | null {
	const directory =
		scope.kind === "run" ? telemetryRunDirectory(stateDir, scope.id) : telemetrySessionDirectory(stateDir, scope.id);
	// Only a bundle can verify. The live session has none, and its whole journal would be read here for every worker.
	if (!withinStateRoot(stateDir, directory) || !existsSync(telemetryBundlePath(directory))) return null;
	let files: TelemetryScopeFiles;
	try {
		files = readTelemetryScopeFilesSync(directory);
	} catch {
		// No readable scope: nothing it holds is authenticated.
		return null;
	}
	const scans = files.segments.map(({ bytes }) => scanTelemetrySegment(bytes));
	if (verifyTelemetryScope(files, scans).status !== "verified") return null;
	return sealedRecordsOf(files, scans);
}

/** Every record row of a scope's segments in chain order; `scans`, when given, are those segments' scans by index. */
function sealedRecordsOf(files: TelemetryScopeFiles, scans?: readonly SegmentScan[]): TelemetryRecord[] {
	const records: TelemetryRecord[] = [];
	for (const [index, segment] of files.segments.entries())
		for (const row of (scans?.[index] ?? scanTelemetrySegment(segment.bytes)).rows)
			if (row.kind === "record") records.push(row.record);
	return records;
}
