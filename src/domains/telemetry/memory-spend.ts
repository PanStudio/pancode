// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { listStateDirectorySync, withinStateRoot } from "../../core/state-boundary.js";
import type { TelemetryRecord } from "../../core/telemetry/envelope.js";
import {
	isTelemetryJournalFile,
	telemetryProcessesDirectory,
	telemetryRunsDirectory,
	telemetrySessionsDirectory,
} from "../../core/telemetry/paths.js";
import { sumFactSums } from "../../core/telemetry/pricing.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { readCallJournalSync } from "./call-journal.js";
import type { TaskMemorySpendSummary } from "./read-model-side-surfaces.js";
import { emptyTaskMemorySpendSummary, foldSideSurfaces } from "./read-model-side-surfaces.js";

interface DirectoryMemorySpendEntry {
	fingerprint: string;
	summary: TaskMemorySpendSummary;
	readableFiles: number;
	invalidRows: number;
	attemptIds: ReadonlySet<string>;
	unresolvedRefs: readonly string[];
}

const cache = new Map<string, { fingerprint: string; summary: TaskMemorySpendSummary }>();
const directoryCaches = new Map<string, Map<string, DirectoryMemorySpendEntry>>();

function combineMemorySpendSummaries(
	entries: readonly DirectoryMemorySpendEntry[],
	unreadableFiles: number,
): TaskMemorySpendSummary {
	const combined = emptyTaskMemorySpendSummary();
	let unresolvedCalls = 0;
	for (const entry of entries) {
		const part = entry.summary;
		combined.llmSteps += part.llmSteps;
		combined.injections += part.injections;
		combined.timeouts += part.timeouts;
		combined.endpointBusySkips += part.endpointBusySkips;
		combined.modelMs += part.modelMs;
		combined.slowestStepMs = Math.max(combined.slowestStepMs, part.slowestStepMs);
		if (part.firstAt !== null && (combined.firstAt === null || part.firstAt < combined.firstAt))
			combined.firstAt = part.firstAt;
		if (part.lastAt !== null && (combined.lastAt === null || part.lastAt > combined.lastAt))
			combined.lastAt = part.lastAt;
		combined.readableFiles += entry.readableFiles;
		combined.invalidRows += entry.invalidRows;
		unresolvedCalls += part.unresolvedCalls ?? 0;
	}
	combined.inputTokens = sumFactSums(entries.map((entry) => entry.summary.inputTokens));
	combined.outputTokens = sumFactSums(entries.map((entry) => entry.summary.outputTokens));
	combined.totalTokens = sumFactSums(entries.map((entry) => entry.summary.totalTokens));
	combined.unreadableFiles = unreadableFiles;
	combined.hitRate = combined.llmSteps === 0 ? 0 : combined.injections / combined.llmSteps;
	if (unresolvedCalls > 0) combined.unresolvedCalls = unresolvedCalls;
	return combined;
}

/** Retained memory facts live in the session, run and process journals, including every rotated segment (#434). */
export function readTaskMemorySpendSummary(stateDir: string = pancodeStateDir()): TaskMemorySpendSummary {
	const directories: string[] = [];
	let unreadableFiles = 0;
	for (const root of [
		telemetrySessionsDirectory(stateDir),
		telemetryRunsDirectory(stateDir),
		telemetryProcessesDirectory(stateDir),
	]) {
		try {
			// Scope directories are read through the state boundary; a symlinked or escaping one holds no spend (#434).
			directories.push(
				...listStateDirectorySync(stateDir, root)
					.map((name) => join(root, name))
					.filter((directory) => withinStateRoot(stateDir, directory)),
			);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") unreadableFiles += 1;
		}
	}
	directories.sort();
	const perDirectory = directoryCaches.get(stateDir) ?? new Map<string, DirectoryMemorySpendEntry>();
	if (perDirectory.size > 0) {
		const present = new Set(directories);
		for (const cachedDirectory of perDirectory.keys())
			if (!present.has(cachedDirectory)) perDirectory.delete(cachedDirectory);
		if (perDirectory.size === 0) directoryCaches.delete(stateDir);
	}
	const directoryFingerprints: Array<{ directory: string; fingerprint: string | null }> = [];
	const stamps: string[] = [];
	for (const directory of directories) {
		try {
			const dirStamps: string[] = [];
			for (const name of readdirSync(directory).filter(isTelemetryJournalFile).sort()) {
				const path = join(directory, name);
				const stat = statSync(path);
				const stamp = `${path}:${stat.dev}:${stat.ino}:${stat.ctimeMs}:${stat.mtimeMs}:${stat.size}`;
				dirStamps.push(stamp);
				stamps.push(stamp);
			}
			directoryFingerprints.push({ directory, fingerprint: dirStamps.join("|") });
		} catch {
			unreadableFiles += 1;
			perDirectory.delete(directory);
			directoryFingerprints.push({ directory, fingerprint: null });
		} // A partial retained scope cannot establish zero spend (#434).
	}
	const fingerprint = stamps.join("|");
	const prior = cache.get(stateDir);
	if (unreadableFiles === 0 && prior?.fingerprint === fingerprint) return prior.summary;
	const scanUnreadableFiles = unreadableFiles;
	const entries: DirectoryMemorySpendEntry[] = [];
	for (const { directory, fingerprint: dirFingerprint } of directoryFingerprints) {
		const cached = dirFingerprint === null ? undefined : perDirectory.get(directory);
		if (cached && cached.fingerprint === dirFingerprint) {
			entries.push(cached);
			continue;
		}
		try {
			const read = readCallJournalSync(directory);
			const records = read.records.map(({ record }) => record);
			const dirSummary = foldSideSurfaces(records).memory;
			const attemptIds = new Set<string>();
			for (const record of records) {
				if (record.k === "call.started" || record.k === "call.settled") attemptIds.add(record.data.attemptId);
			}
			const unresolvedRefs: string[] = [];
			if ((dirSummary.unresolvedCalls ?? 0) > 0) {
				const seenRefs = new Set<string>();
				for (const record of records) {
					if (record.k !== "memory.step_decided" || !record.data.calls) continue;
					for (const ref of record.data.calls) {
						if (seenRefs.has(ref.attemptId)) continue;
						seenRefs.add(ref.attemptId);
						unresolvedRefs.push(ref.attemptId);
					}
				}
			}
			const entry: DirectoryMemorySpendEntry = {
				fingerprint: dirFingerprint ?? "",
				summary: dirSummary,
				readableFiles: readdirSync(directory).filter(isTelemetryJournalFile).length,
				invalidRows: read.skipped + read.damaged,
				attemptIds,
				unresolvedRefs,
			};
			if (dirFingerprint !== null) perDirectory.set(directory, entry);
			entries.push(entry);
		} catch {
			unreadableFiles += 1;
			perDirectory.delete(directory);
		} // Keep other scopes' known subtotal and retry failed reads (#434).
	}
	let summary: TaskMemorySpendSummary;
	// Refold all directories only when another directory holds an attempt an unresolved decision references, so one
	// permanently unsettled decision does not force a full rescan on every journal append.
	const hasCrossDirectoryUnresolved = entries.some(
		(entry) =>
			entry.unresolvedRefs.length > 0 &&
			entries.some(
				(other) => other !== entry && entry.unresolvedRefs.some((attemptId) => other.attemptIds.has(attemptId)),
			),
	);
	if (hasCrossDirectoryUnresolved) {
		unreadableFiles = scanUnreadableFiles;
		const allRecords: TelemetryRecord[] = [];
		let readableFiles = 0;
		let invalidRows = 0;
		for (const directory of directories) {
			try {
				const read = readCallJournalSync(directory);
				allRecords.push(...read.records.map(({ record }) => record));
				readableFiles += readdirSync(directory).filter(isTelemetryJournalFile).length;
				invalidRows += read.skipped + read.damaged;
			} catch {
				unreadableFiles += 1;
				perDirectory.delete(directory);
			} // Keep other scopes' known subtotal and retry failed reads (#434).
		}
		summary = foldSideSurfaces(allRecords).memory;
		summary.readableFiles = readableFiles;
		summary.unreadableFiles = unreadableFiles;
		summary.invalidRows = invalidRows;
	} else {
		summary = combineMemorySpendSummaries(entries, unreadableFiles);
	}
	if (perDirectory.size > 0) directoryCaches.set(stateDir, perDirectory);
	else directoryCaches.delete(stateDir);
	if (unreadableFiles === 0) cache.set(stateDir, { fingerprint, summary });
	else cache.delete(stateDir);
	return summary;
}
