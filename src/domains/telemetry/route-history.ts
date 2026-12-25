// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Route history as a fold over this host's run journals (#434).
 *
 * Every run that settled under a route resolution carries, on its `run.settled`, the executed route's summary, its
 * outcome, priced spend, cache reads, attempt and phase timing. Measured route ordering and plan-card forecasts read
 * that history from here; nothing else persists it. A run's entry is re-read whenever its bundle, journal segments or
 * objects change identity, so a dispatch reads only changed runs. Once a sealed run is folded, its key is the stat of
 * its directory, its bundle and every segment and object the seal covers, at paths listed when it was folded, so a
 * cache hit lists no directory and a file rewritten in place is folded again (r5-3). The fold covers the newest runs
 * only, by directory time. The journals are the only record: each sealed run's folded entry is also appended, as it is
 * folded, to a disposable file in the cache root under that same key, so a new process takes a run any process folded
 * before without reading and verifying its journal again.
 */

import { appendFileSync, closeSync, lstatSync, openSync, readdirSync, readSync, type Stats } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { readPancodeVersion } from "../../core/package-root.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { listStateDirectorySync, withinStateRoot } from "../../core/state-boundary.js";
import type { TelemetryRecord } from "../../core/telemetry/envelope.js";
import type { Fact } from "../../core/telemetry/fact.js";
import {
	telemetryBundlePath,
	telemetryJournalFiles,
	telemetryObjectsDirectory,
	telemetryRunDirectory,
	telemetryRunsDirectory,
} from "../../core/telemetry/paths.js";
import type { RouteResolutionSummary, RunSettled } from "../../core/telemetry/run-schemas.js";
import { type Parts, runInTurns, runWhole } from "../../core/telemetry/turns.js";
import { isRecord } from "../../core/type-guards.js";
import { pancodeCacheDir, pancodeCachePath } from "../../core/xdg.js";
import { foldCode } from "./fold-code.js";
import { readRunRecordWithSealedRecords, type SettledRunRecord } from "./run-record.js";

/**
 * The run's settled outcome as its record states it: `success`, or the most specific failure class it carries (an
 * outcome code such as `worker_tool_call_cap_exhausted`, `permission_required`, a non-generic outcome such as
 * `timed_out`), else `failure`. Quality labels stay reserved for independent evidence; this label is what every
 * settled route carries.
 */
export function routeSettledLabel(
	settled: Pick<RunSettled, "outcome"> & {
		outcomeCode?: RunSettled["outcomeCode"] | undefined;
		outcomeDetail?: RunSettled["outcomeDetail"] | undefined;
	},
): string {
	if (settled.outcome === "succeeded") return "success";
	if (settled.outcomeCode !== undefined && settled.outcomeCode !== null) return settled.outcomeCode;
	if (/^permission_required(?:;|$)/u.test(settled.outcomeDetail ?? "")) return "permission_required";
	return settled.outcome === "failed" ? "failure" : settled.outcome;
}

export type RouteReliabilityOutcome = "success" | "failure" | "neutral";

/** History key for measured route ordering: role id, connection, model, thinking level, host. */
export interface RouteHistoryKey {
	role: string;
	connection: string;
	model: string | null;
	thinkingLevel: string | null;
	host: string;
}

/** The settled route resolution summary recorded on `run.settled.routeResolution`. */
export type SettledRouteResolution = RouteResolutionSummary;

/** One settled run on this host, as the route quality reduction reads it. */
export interface SettledRunFacts {
	runId: string;
	/** The run's identity, the digest of its run.settled. */
	digest: string;
	/** Only a run whose seal verifies may contribute quality, cost or timing; any other is an integrity failure. */
	sealVerified: boolean;
	facts: SettledRunRecord["settled"];
}

/** One settled run that executed under a route resolution, keyed by `(role, connection, model, thinkingLevel, host)`. */
export interface RouteResolutionHistoryEntry extends SettledRunFacts {
	settledAt: string;
	key: RouteHistoryKey;
	resolution: SettledRouteResolution;
	settled: string;
	/** A canceled, policy-denied or permission-stopped run is neutral: it says nothing about the route. */
	reliability: RouteReliabilityOutcome;
	/** Succeeded on the assignment's first attempt; retries are never independent first-pass work. */
	firstPass: boolean;
	/** The run's spend when every part of it was priced; unknown when any part went unpriced, never read as free. */
	pricedCostUsd: Fact<number>;
	/** Whether the run read cache tokens, as measured; null when not measured. */
	cacheRead: boolean | null;
	phaseTiming: RunSettled["phaseTiming"];
	/**
	 * The seat debit the run's runtime reported, summed over its sealed `call.settled` billing when every call reported
	 * a measured one; absent otherwise, so the economics fold falls back to its estimate and never mixes the two.
	 */
	reportedNanoAiu?: Fact<number>;
}

function readSettledRouteResolution(facts: SettledRunRecord["settled"]): SettledRouteResolution | null {
	return facts.routeResolution ?? null;
}

function reliabilityOf(settled: SettledRunRecord["settled"]): RouteReliabilityOutcome {
	const detail = settled.outcomeDetail?.toLowerCase() ?? "";
	if (
		settled.outcome === "canceled" ||
		settled.outcome === "denied_by_policy" ||
		(detail.includes("permission") && (detail.includes("denied") || detail.includes("required")))
	)
		return "neutral";
	return settled.outcome === "succeeded" ? "success" : "failure";
}

function pricedCostOf(settled: SettledRunRecord["settled"]): Fact<number> {
	const usd = settled.pricing.usd;
	return usd.kind === "measured" || usd.kind === "estimated" ? usd : { kind: "unknown", reason: "not-observed" };
}

function settledRunFacts(record: SettledRunRecord): SettledRunFacts {
	return {
		runId: record.row.runId,
		digest: record.settled.digest,
		sealVerified: record.seal?.status === "verified",
		facts: record.settled,
	};
}

/** The run's reported seat debit, read only from the records its verified seal vouches for. */
function reportedSeatDebit(run: SettledRunFacts, sealed: readonly TelemetryRecord[] | null): Fact<number> | undefined {
	if (!run.sealVerified || sealed === null || readSettledRouteResolution(run.facts) === null) return undefined;
	const calls = sealed.flatMap((record) => (record.k === "call.settled" ? [record.data] : []));
	let total = 0;
	for (const call of calls) {
		const debit = call.billing?.nanoAiu;
		if (debit?.kind !== "measured") return undefined;
		total += debit.value;
	}
	return calls.length > 0 && Number.isSafeInteger(total)
		? { kind: "measured", value: total, source: "provider" }
		: undefined;
}

/** Read only the new `routeResolution` settled record; old `routeDecision` entries are ignored (no legacy reader). */
function resolutionEntryOf(run: SettledRunFacts, reportedNanoAiu?: Fact<number>): RouteResolutionHistoryEntry | null {
	const settled = run.facts;
	const resolution = readSettledRouteResolution(settled);
	if (resolution === null) return null;
	const cacheRead = settled.usage.cacheRead;
	return {
		...run,
		settledAt: settled.endedAt,
		key: {
			role: resolution.role,
			connection: resolution.target.connection,
			model: resolution.target.model,
			thinkingLevel: resolution.target.thinkingLevel,
			host: resolution.target.host,
		},
		resolution,
		settled: routeSettledLabel(settled),
		reliability: reliabilityOf(settled),
		firstPass: settled.outcome === "succeeded" && settled.attempt === 0,
		pricedCostUsd: pricedCostOf(settled),
		cacheRead: cacheRead.kind === "measured" ? cacheRead.value > 0 : null,
		phaseTiming: settled.phaseTiming,
		...(reportedNanoAiu ? { reportedNanoAiu } : {}),
	};
}

export interface RouteHistoryRead {
	/** Settled runs carrying the route resolution summary, sorted chronologically. */
	resolutions: ReadonlyArray<RouteResolutionHistoryEntry>;
	/** Every settled run, route entries included: a gate may cite a run that settled under no route resolution. */
	runs: ReadonlyArray<SettledRunFacts>;
	/** Changes whenever any entry was added, re-read or removed since the last read. */
	version: number;
}

export interface RouteHistoryFold {
	read(): RouteHistoryRead;
	/**
	 * Fold unread run scopes in short turns until `stopped` answers true, so the
	 * synchronous `read` a dispatch makes finds them cached. A cold read parses every
	 * retained journal on the input thread, 8 to 14 ms a run, before the worker card can
	 * paint. Warming decides nothing: `read` still revalidates each scope's identity.
	 */
	warm?(stopped: () => boolean): Promise<void>;
}

// Fold at most the newest 2,000 telemetry scopes within 30 days. `fleet.history.maxRuns` trims the dispatch ledger,
// not these journals (#66).
const HISTORY_MAX_RUNS = 2_000;
const HISTORY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const FOLD_CACHE_FILE = "route-history.json";
const FOLD_CACHE_FORMAT = 3;
/**
 * Superseded and pruned runs keep their lines, so a file that outgrew this is replaced by one line for each of the
 * `HISTORY_MAX_RUNS` newest runs, by the directory time the fold bounds them with.
 */
const FOLD_CACHE_BYTES_MAX = 96 * 1024 * 1024;
const FOLD_CACHE_READ_BYTES = 1024 * 1024;
/** The code that folded, whichever build carries it; a source run names its version, which no built hash equals. */
const foldCacheBuild = (): string => foldCode ?? JSON.stringify([readPancodeVersion(), null]);

/** One sealed run as the fold cache file keeps it: what folding its scope produced, under the key it was folded at. */
interface PersistedRun {
	key: string;
	/** The files the seal covers, relative to the run directory. */
	paths: string[];
	run: SettledRunFacts | null;
	reported?: Fact<number>;
}

function isPersistedRun(value: unknown): value is PersistedRun {
	if (!isRecord(value) || typeof value.key !== "string" || !Array.isArray(value.paths)) return false;
	if (
		!value.paths.every(
			(path) => typeof path === "string" && path.length > 0 && !isAbsolute(path) && !path.split(/[\\/]/u).includes(".."),
		)
	)
		return false;
	if (
		value.reported !== undefined &&
		(!isRecord(value.reported) ||
			value.reported.kind !== "measured" ||
			typeof value.reported.value !== "number" ||
			!Number.isSafeInteger(value.reported.value) ||
			typeof value.reported.source !== "string")
	)
		return false;
	const run = value.run;
	return (
		run === null ||
		(isRecord(run) &&
			typeof run.runId === "string" &&
			typeof run.digest === "string" &&
			typeof run.sealVerified === "boolean" &&
			isRecord(run.facts) &&
			typeof run.facts.endedAt === "string")
	);
}

/** How every line of the file this process may read starts, up to its one run: the format, the fold code and the root. */
const foldCacheHead = (stateDir: string): string =>
	`${JSON.stringify({ format: FOLD_CACHE_FORMAT, build: foldCacheBuild(), stateDir }).slice(0, -1)},"runs":{`;

/** One write per line, begun by the newline that ends whatever a stopped writer left before it. */
function appendToFoldCache(line: string): void {
	try {
		appendFileSync(join(pancodeCacheDir(), FOLD_CACHE_FILE), `\n${line}`, { mode: 0o600 });
	} catch {
		// The file is disposable: a failed write costs the next process a fold, nothing more.
	}
}

/**
 * Each sealed run's newest line in the cache file, not parsed yet. A line that other fold code wrote, or that was
 * written for another state root, is passed over; a missing or damaged file is an empty cache.
 */
function* readFoldCache(stateDir: string): Parts<Map<string, Buffer>> {
	const lines = new Map<string, Buffer>();
	const head = Buffer.from(`${foldCacheHead(stateDir)}"`);
	const take = (line: Buffer): void => {
		if (!line.subarray(0, head.length).equals(head)) return;
		const end = line.indexOf('"', head.length);
		// A later line of the same run replaces the earlier one.
		if (end > 0) lines.set(line.toString("utf8", head.length, end), line);
	};
	let size = 0;
	try {
		const path = join(pancodeCachePath(), FOLD_CACHE_FILE);
		const fd = openSync(path, "r");
		try {
			let rest: Buffer = Buffer.alloc(0);
			for (;;) {
				const chunk = Buffer.allocUnsafe(FOLD_CACHE_READ_BYTES);
				const read = readSync(fd, chunk);
				if (read === 0) break;
				size += read;
				const bytes = Buffer.concat([rest, chunk.subarray(0, read)]);
				let from = 0;
				for (let end = bytes.indexOf(0x0a); end >= 0; end = bytes.indexOf(0x0a, from)) {
					take(bytes.subarray(from, end));
					from = end + 1;
				}
				rest = bytes.subarray(from);
				// Its head alone passes a foreign line over, however long: one file of an earlier format is a single line.
				if (!rest.subarray(0, head.length).equals(head)) rest = rest.subarray(0, head.length);
				yield;
			}
			take(rest);
		} finally {
			closeSync(fd);
		}
		if (size > FOLD_CACHE_BYTES_MAX) {
			const runs = telemetryRunsDirectory(stateDir);
			const dated: Array<{ line: Buffer; at: number }> = [];
			for (const [runId, line] of lines) {
				const stats = statOrNull(join(runs, runId));
				if (stats !== null) dated.push({ line, at: stats.mtimeMs });
				yield;
			}
			dated.sort((left, right) => right.at - left.at);
			const kept = dated.slice(0, HISTORY_MAX_RUNS).flatMap(({ line }) => [line, Buffer.from("\n")]);
			safeResourceWrite(path, Buffer.concat(kept), { durable: false, mode: 0o600 });
		}
	} catch {
		// No cache yet, or an unreadable one: a run without a line is folded from its journal, which appends one.
	}
	return lines;
}

function statOrNull(path: string): Stats | null {
	try {
		return lstatSync(path);
	} catch {
		return null;
	}
}

/** A seal covers every segment and object, so any changed or missing file invalidates the cached verdict (#434). */
function scopeIdentity(directory: string): string | null {
	try {
		const dir = lstatSync(directory);
		if (!dir.isDirectory()) return null;
		const paths = [
			directory,
			telemetryBundlePath(directory),
			...telemetryJournalFiles(readdirSync(directory)).map((name) => join(directory, name)),
		];
		const objects = telemetryObjectsDirectory(directory);
		paths.push(objects);
		try {
			paths.push(
				...readdirSync(objects)
					.sort()
					.map((name) => join(objects, name)),
			);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		return JSON.stringify(
			paths.map((path) => {
				const stats = statOrNull(path);
				return [path, stats === null ? null : [stats.ino, stats.size, stats.mtimeMs, stats.ctimeMs]];
			}),
		);
	} catch {
		// An unreadable scope cannot contribute evidence (#434).
		return null;
	}
}

function sortEntries(left: RouteResolutionHistoryEntry, right: RouteResolutionHistoryEntry): number {
	return left.settledAt.localeCompare(right.settledAt) || left.digest.localeCompare(right.digest);
}

interface RunScope {
	runId: string;
	directory: string;
	stats: Stats;
}

/** A run scope as the fold holds it. A sealed one keeps the key and covered paths it was folded at. */
interface FoldedScope {
	identity: string;
	sealed: { paths: string[]; key: string } | null;
	run: SettledRunFacts | null;
	reported?: Fact<number>;
	entry: RouteResolutionHistoryEntry | null;
}

/**
 * The incremental fold; an unchanged run hands back the same entry object, so callers can memoize by identity. A sealed
 * run the cache file holds under the key its scope still has is taken from the file instead of its journal.
 */
export function createRouteHistoryFold(options: { stateDir: string }): RouteHistoryFold {
	const cache = new Map<string, FoldedScope>();
	/** The cache file's lines, read on the first pass and dropped once a pass over every run has taken what still matches. */
	let persisted: ReadonlyMap<string, Buffer> = new Map();
	/** Shared by a warm and the read that overtakes it, so the file is read once. */
	const reading = (function* (): Parts<void> {
		persisted = yield* readFoldCache(options.stateDir);
	})();
	/** Sealed runs outside the bound; a sealed run only ages, so it is never stat'd again while it stays listed. */
	const retired = new Set<string>();
	const statKey = (stats: Stats): string => `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
	const isSealed = (directory: string): boolean => statOrNull(telemetryBundlePath(directory))?.isFile() === true;
	/**
	 * The stat of the directory, its bundle and each of `paths`; null while the run is unsealed. A write in place to a
	 * file that already exists moves only that file's stat, never its directory's, so each covered file is stat'd (r5-3).
	 */
	const sealedKeyOf = (directory: string, dir: Stats, paths: readonly string[]): string | null => {
		const bundle = statOrNull(telemetryBundlePath(directory));
		if (bundle?.isFile() !== true) return null;
		const parts = [statKey(dir), statKey(bundle)];
		for (const path of paths) {
			const stats = statOrNull(path);
			parts.push(stats === null ? "-" : statKey(stats));
		}
		return parts.join("|");
	};
	/**
	 * The files a sealed run's seal covers besides its bundle: its segments, its objects directory and each object. The
	 * directory stats in the key move with any entry added, removed or renamed, so the listing holds while they match.
	 */
	const sealedScopeOf = (directory: string, dir: Stats): { paths: string[]; key: string } | null => {
		if (!isSealed(directory)) return null;
		const objects = telemetryObjectsDirectory(directory);
		const objectsKey = (): string => {
			const stats = statOrNull(objects);
			return stats === null ? "-" : statKey(stats);
		};
		try {
			const paths = [...telemetryJournalFiles(readdirSync(directory)).map((name) => join(directory, name)), objects];
			const listed = objectsKey();
			if (listed !== "-")
				paths.push(
					...readdirSync(objects)
						.sort()
						.map((name) => join(objects, name)),
				);
			const key = sealedKeyOf(directory, dir, paths);
			// An object written while it was listed: the next read takes the full identity path instead.
			return key === null || objectsKey() !== listed ? null : { paths, key };
		} catch {
			return null;
		}
	};
	let version = 0;
	let last: RouteHistoryRead | null = null;
	// A scope warmed or taken from the cache file since the last read is a cache hit there, but `last` does not hold it.
	let addedSinceRead = false;
	/**
	 * The fold of a sealed run whose directory, bundle, segments and objects are unchanged since it was folded, in this
	 * process or by the one that wrote the cache file; undefined when the run must be read from its journal.
	 */
	const sealedHit = (runId: string, directory: string, stats: Stats): FoldedScope | undefined => {
		const cached = cache.get(runId);
		if (cached !== undefined)
			return cached.sealed !== null && cached.sealed.key === sealedKeyOf(directory, stats, cached.sealed.paths)
				? cached
				: undefined;
		const line = persisted.get(runId);
		// A run scope that is symlinked or leaves the state root is not this host's route history (#434).
		if (line === undefined || !withinStateRoot(options.stateDir, directory)) return undefined;
		let stored: PersistedRun;
		let entry: RouteResolutionHistoryEntry | null;
		try {
			const value = (JSON.parse(line.toString("utf8")) as { runs: Record<string, unknown> }).runs[runId];
			if (!isPersistedRun(value)) return undefined;
			stored = value;
			entry = stored.run === null ? null : resolutionEntryOf(stored.run, stored.reported);
		} catch {
			// A torn line, or facts the shape check let through but the fold cannot read: folded from its journal instead.
			return undefined;
		}
		const paths = stored.paths.map((path) => join(directory, path));
		if (stored.key !== sealedKeyOf(directory, stats, paths)) return undefined;
		const adopted: FoldedScope = {
			// Never a scope identity, so a later change to the scope is folded again from its journal.
			identity: "",
			sealed: { paths, key: stored.key },
			run: stored.run,
			...(stored.reported !== undefined ? { reported: stored.reported } : {}),
			entry,
		};
		cache.set(runId, adopted);
		addedSinceRead = true;
		return adopted;
	};
	const listRuns = (): string[] => {
		try {
			return listStateDirectorySync(options.stateDir, telemetryRunsDirectory(options.stateDir));
		} catch {
			// No run has opened a journal on this host yet.
			return [];
		}
	};
	const foldRun = function* (runId: string, identity: string): Parts<FoldedScope> {
		const directory = telemetryRunDirectory(options.stateDir, runId);
		const before = cache.get(runId);
		// Taken before the read: any later change to the scope's entries moves the directory's own stat.
		const dir = statOrNull(directory);
		const sealed = dir === null ? null : sealedScopeOf(directory, dir);
		let run: SettledRunFacts | null = null;
		let reported: Fact<number> | undefined;
		try {
			const read = yield* readRunRecordWithSealedRecords(options.stateDir, runId);
			run = read?.run.settled ? settledRunFacts(read.run as SettledRunRecord) : null;
			reported = run && read ? reportedSeatDebit(run, read.sealed) : undefined;
		} catch {
			// An unreadable run scope contributes no history.
			run = null;
		}
		const overtaken = cache.get(runId);
		// A dispatch's read folded the run while this warm waited its turn; its entry is the one callers hold.
		if (overtaken !== undefined && overtaken !== before) return overtaken;
		const facts = { run, ...(reported !== undefined ? { reported } : {}) };
		const folded: FoldedScope = {
			identity,
			sealed,
			...facts,
			entry: run === null ? null : resolutionEntryOf(run, reported),
		};
		cache.set(runId, folded);
		addedSinceRead = true;
		if (sealed !== null) {
			const paths = sealed.paths.map((path) => relative(directory, path));
			const stored: PersistedRun = { key: sealed.key, paths, ...facts };
			appendToFoldCache(`${foldCacheHead(options.stateDir)}${JSON.stringify(runId)}:${JSON.stringify(stored)}}}`);
		}
		return folded;
	};
	/**
	 * The runs the fold covers, newest first: one lstat per listed run not yet retired, then the newest
	 * `HISTORY_MAX_RUNS` from the last `HISTORY_MAX_AGE_MS` by directory time. A sealed run outside the bound is retired.
	 * A symlink is not a directory, so it never enters (#434).
	 */
	const boundedScopes = function* (): Parts<RunScope[]> {
		const names = listRuns();
		const listed = new Set(names);
		for (const runId of retired) if (!listed.has(runId)) retired.delete(runId);
		const scopes: RunScope[] = [];
		for (const runId of names) {
			if (retired.has(runId)) continue;
			yield;
			let directory: string;
			try {
				directory = telemetryRunDirectory(options.stateDir, runId);
			} catch {
				// A name that is not a safe run id is not a run scope.
				continue;
			}
			const stats = statOrNull(directory);
			if (stats?.isDirectory()) scopes.push({ runId, directory, stats });
		}
		const oldest = Date.now() - HISTORY_MAX_AGE_MS;
		scopes.sort((left, right) => right.stats.mtimeMs - left.stats.mtimeMs);
		const bounded = scopes.filter((scope) => scope.stats.mtimeMs >= oldest).slice(0, HISTORY_MAX_RUNS);
		const kept = new Set(bounded);
		for (const scope of scopes) if (!kept.has(scope) && isSealed(scope.directory)) retired.add(scope.runId);
		return bounded;
	};
	/** The scope as this fold holds it, folding it only when nothing kept still matches; null when it is not readable. */
	const foldScope = function* ({ runId, directory, stats }: RunScope): Parts<FoldedScope | null> {
		const hit = sealedHit(runId, directory, stats);
		if (hit !== undefined) return hit;
		// A run scope that is symlinked or leaves the state root is not this host's route history (#434).
		const identity = withinStateRoot(options.stateDir, directory) ? scopeIdentity(directory) : null;
		if (identity === null) return null;
		const cached = cache.get(runId);
		return cached?.identity === identity ? cached : yield* foldRun(runId, identity);
	};
	const warmParts = function* (stopped: () => boolean): Parts<void> {
		yield* reading;
		for (const scope of yield* boundedScopes()) {
			if (stopped()) return;
			yield* foldScope(scope);
			yield;
		}
		persisted = new Map();
	};
	return {
		warm: (stopped) => runInTurns(warmParts(stopped), true),
		read() {
			runWhole(reading);
			const seen = new Set<string>();
			const resolutions: RouteResolutionHistoryEntry[] = [];
			const runs: SettledRunFacts[] = [];
			for (const scope of runWhole(boundedScopes())) {
				const folded = runWhole(foldScope(scope));
				if (folded === null) continue;
				seen.add(scope.runId);
				if (folded.run !== null) runs.push(folded.run);
				if (folded.entry !== null) resolutions.push(folded.entry);
			}
			// Every listed run took what the file held for it, so the file is not read again in this process.
			persisted = new Map();
			let changed = addedSinceRead;
			addedSinceRead = false;
			for (const runId of [...cache.keys()]) {
				if (seen.has(runId)) continue;
				cache.delete(runId);
				changed = true;
			}
			if (last !== null && !changed) return last;
			version += 1;
			last = { resolutions: resolutions.sort(sortEntries), runs, version };
			return last;
		},
	};
}
