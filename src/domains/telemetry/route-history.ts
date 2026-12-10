// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Route history as a fold over this host's run journals (#434).
 *
 * Every run that settled under a route decision carries, on its run.settled, the executed route's whole identity,
 * its outcome, priced spend, cache reads, attempt and phase timing. Route policy and readiness read that history from
 * here; nothing else persists it. A run's entry is re-read whenever its bundle, journal segments or objects change
 * identity, so a dispatch reads only changed runs. Once a sealed run is folded, its key is the stat of its directory,
 * its bundle and every segment and object the seal covers, at paths listed when it was folded, so a cache hit lists no
 * directory and a file rewritten in place is folded again (r5-3). The fold covers the newest runs only, by directory
 * time, as adaptive routing reads no older history. The journals are the only record: each sealed run's folded entry is
 * also kept in a disposable file in the cache root under that same key, so a new process takes a run it folded before
 * without reading and verifying its journal again.
 */

import { lstatSync, readdirSync, readFileSync, type Stats } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { readBuildStamp } from "../../core/build-info.js";
import { readPancodeVersion } from "../../core/package-root.js";
import { safeResourceWriteAsync } from "../../core/safe-resource-write.js";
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
import type { RunSettled } from "../../core/telemetry/run-schemas.js";
import { isRecord } from "../../core/type-guards.js";
import { pancodeCacheDir, pancodeCachePath } from "../../core/xdg.js";
import { readRunRecordWithSealedRecords, type SettledRunRecord } from "./run-record.js";

/**
 * The run's settled outcome as its record states it: `success`, or the most specific failure class it carries (an
 * outcome code such as `worker_tool_call_cap_exhausted`, `permission_required`, a non-generic outcome such as
 * `timed_out`), else `failure`. Quality labels stay reserved for independent evidence; this label is what every
 * settled route carries. Adaptive routing does not read it yet; routing on it needs a recorded decision first.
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

/** The settled route resolution summary Phase B writes on `run.settled.routeResolution`. */
export interface SettledRouteResolution {
	role: string;
	target: {
		connection: string;
		model: string | null;
		thinkingLevel: string | null;
		host: string;
	};
	origin: {
		scope: string;
		key: string;
		set?: string;
	} | null;
	position: number;
	order: "listed" | "measured";
	reasons: ReadonlyArray<string>;
}

/** Retained until Phase B deletes route-observer's legacy path. */
export type RouteHistoryIdentity = NonNullable<RunSettled["routeDecision"]>["executed"];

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

/** Retained until Phase B removes old route-observer callers; old `routeDecision` records are never read. */
export interface RouteHistoryEntry extends SettledRunFacts {
	settledAt: string;
	route: RouteHistoryIdentity;
	decision: { decisionHash: string; mode: "fixed" | "shadow" | "active"; durationMs: number; constraintsValid: boolean };
	settled: string;
	reliability: RouteReliabilityOutcome;
	firstPass: boolean;
	pricedCostUsd: Fact<number>;
	cacheRead: boolean | null;
	phaseTiming: RunSettled["phaseTiming"];
	reportedNanoAiu?: Fact<number>;
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function readSettledRouteResolution(facts: unknown): SettledRouteResolution | null {
	if (!isRecord(facts)) return null;
	const raw = facts.routeResolution;
	if (!isRecord(raw) || !isNonEmptyString(raw.role) || !isRecord(raw.target)) return null;
	const target = raw.target;
	if (
		!isNonEmptyString(target.connection) ||
		(target.model !== null && !isNonEmptyString(target.model)) ||
		(target.thinkingLevel !== null && !isNonEmptyString(target.thinkingLevel)) ||
		!isNonEmptyString(target.host)
	)
		return null;
	let origin: SettledRouteResolution["origin"] = null;
	if (raw.origin !== null) {
		if (!isRecord(raw.origin) || !isNonEmptyString(raw.origin.scope) || !isNonEmptyString(raw.origin.key)) return null;
		if (raw.origin.set !== undefined && !isNonEmptyString(raw.origin.set)) return null;
		origin = {
			scope: raw.origin.scope,
			key: raw.origin.key,
			...(raw.origin.set !== undefined ? { set: raw.origin.set } : {}),
		};
	}
	if (typeof raw.position !== "number" || !Number.isInteger(raw.position) || raw.position < 0) return null;
	if (raw.order !== "listed" && raw.order !== "measured") return null;
	if (!Array.isArray(raw.reasons) || !raw.reasons.every((item) => typeof item === "string")) return null;
	return {
		role: raw.role,
		target: {
			connection: target.connection,
			model: target.model,
			thinkingLevel: target.thinkingLevel,
			host: target.host,
		},
		origin,
		position: raw.position,
		order: raw.order,
		reasons: [...raw.reasons],
	};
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
	/** Settled runs carrying the new route resolution summary, sorted chronologically. */
	resolutions: ReadonlyArray<RouteResolutionHistoryEntry>;
	/** Always empty until Phase B removes legacy route-observer readers; old `routeDecision` records are never read. */
	entries: ReadonlyArray<RouteHistoryEntry>;
	/** Every settled run, route entries included: a gate may cite a run that settled under no route resolution. */
	runs: ReadonlyArray<SettledRunFacts>;
	/** Changes whenever any entry was added, re-read or removed since the last read. */
	version: number;
}

export interface RouteHistoryFold {
	read(): RouteHistoryRead;
	/**
	 * Fold unread run scopes one per macrotask until `stopped` answers true, so the
	 * synchronous `read` a dispatch makes finds them cached. A cold read parses every
	 * retained journal on the input thread, 8 to 14 ms a run, before the worker card can
	 * paint. Warming decides nothing: `read` still revalidates each scope's identity.
	 */
	warm?(stopped: () => boolean): Promise<void>;
}

const HISTORY_MAX_RUNS = 2_000;
const HISTORY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const FOLD_CACHE_FILE = "route-history.json";
const FOLD_CACHE_FORMAT = 2;
/**
 * A write after a dispatch's read waits this long, so that dispatch admits its runs first; a warm, which runs while
 * nothing is admitted, writes at once. A process that exits sooner leaves its newly folded runs to the next process.
 */
const FOLD_CACHE_WRITE_DELAY_MS = 2_000;
/** A long session rewrites the file at most this often. */
const FOLD_CACHE_WRITE_INTERVAL_MS = 60_000;
/** The build that folded: a dev checkout and an installed PanCode of the same version fold with different code. */
const foldCacheBuild = (): string => JSON.stringify([readPancodeVersion(), readBuildStamp() ?? null]);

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

/**
 * The sealed runs another process folded over this state root. The fold code ships with PanCode, so a file another
 * build wrote is ignored whole; a missing, unreadable or foreign file is an empty cache.
 */
function readFoldCache(stateDir: string): Map<string, PersistedRun> {
	const runs = new Map<string, PersistedRun>();
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(join(pancodeCachePath(), FOLD_CACHE_FILE), "utf8"));
	} catch {
		// No cache yet, or a damaged one: every run is folded from its journal, which rewrites the file.
		return runs;
	}
	if (
		!isRecord(parsed) ||
		parsed.format !== FOLD_CACHE_FORMAT ||
		parsed.build !== foldCacheBuild() ||
		parsed.stateDir !== stateDir ||
		!isRecord(parsed.runs)
	)
		return runs;
	for (const [runId, value] of Object.entries(parsed.runs)) if (isPersistedRun(value)) runs.set(runId, value);
	return runs;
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

/** A run scope as the fold holds it. A sealed one keeps the key and covered paths it was folded at. */
interface FoldedScope {
	identity: string;
	sealed: { paths: string[]; key: string } | null;
	run: SettledRunFacts | null;
	reported?: Fact<number>;
	entry: RouteResolutionHistoryEntry | null;
}

/** Write the sealed runs this fold holds for the next process; racing writers each leave a whole, valid file. */
async function writeFoldCache(stateDir: string, folded: ReadonlyMap<string, FoldedScope>): Promise<void> {
	const runs: Record<string, PersistedRun> = {};
	for (const [runId, scope] of folded) {
		if (scope.sealed === null) continue;
		const directory = telemetryRunDirectory(stateDir, runId);
		runs[runId] = {
			key: scope.sealed.key,
			paths: scope.sealed.paths.map((path) => relative(directory, path)),
			run: scope.run,
			...(scope.reported !== undefined ? { reported: scope.reported } : {}),
		};
	}
	const body = JSON.stringify({ format: FOLD_CACHE_FORMAT, build: foldCacheBuild(), stateDir, runs });
	await safeResourceWriteAsync(join(pancodeCacheDir(), FOLD_CACHE_FILE), body, { durable: false, mode: 0o600 });
}

/**
 * The incremental fold; an unchanged run hands back the same entry object, so callers can memoize by identity. A sealed
 * run the cache file holds under the key its scope still has is taken from the file instead of its journal.
 */
export function createRouteHistoryFold(options: { stateDir: string }): RouteHistoryFold {
	const cache = new Map<string, FoldedScope>();
	/** The cache file's runs, read on the first pass and dropped after the first read has taken what still matches. */
	let persisted: Map<string, PersistedRun> | null = null;
	/** A sealed run was folded from its journal since the cache file was last written. */
	let unpersisted = false;
	let persistTimer: ReturnType<typeof setTimeout> | null = null;
	let nextPersistAt = 0;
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
		persisted ??= readFoldCache(options.stateDir);
		const stored = persisted.get(runId);
		// A run scope that is symlinked or leaves the state root is not this host's route history (#434).
		if (stored === undefined || !withinStateRoot(options.stateDir, directory)) return undefined;
		const paths = stored.paths.map((path) => join(directory, path));
		if (stored.key !== sealedKeyOf(directory, stats, paths)) return undefined;
		let entry: RouteResolutionHistoryEntry | null;
		try {
			entry = stored.run === null ? null : resolutionEntryOf(stored.run, stored.reported);
		} catch {
			// Facts the shape check let through but the fold cannot read: the run is folded from its journal instead.
			return undefined;
		}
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
	const persist = (delayMs: number): void => {
		if (!unpersisted || persistTimer !== null) return;
		persistTimer = setTimeout(
			() => {
				persistTimer = null;
				unpersisted = false;
				nextPersistAt = Date.now() + FOLD_CACHE_WRITE_INTERVAL_MS;
				writeFoldCache(options.stateDir, cache).catch(() => {
					// The file is disposable: a failed write costs the next process a fold, nothing more.
				});
			},
			Math.max(delayMs, nextPersistAt - Date.now()),
		);
		persistTimer.unref();
	};
	const listRuns = (): string[] => {
		try {
			return listStateDirectorySync(options.stateDir, telemetryRunsDirectory(options.stateDir));
		} catch {
			// No run has opened a journal on this host yet.
			return [];
		}
	};
	const foldRun = (runId: string, identity: string): FoldedScope => {
		const directory = telemetryRunDirectory(options.stateDir, runId);
		// Taken before the read: any later change to the scope's entries moves the directory's own stat.
		const dir = statOrNull(directory);
		const sealed = dir === null ? null : sealedScopeOf(directory, dir);
		let run: SettledRunFacts | null = null;
		let reported: Fact<number> | undefined;
		try {
			const read = readRunRecordWithSealedRecords(options.stateDir, runId);
			run = read?.run.settled ? settledRunFacts(read.run as SettledRunRecord) : null;
			reported = run && read ? reportedSeatDebit(run, read.sealed) : undefined;
		} catch {
			// An unreadable run scope contributes no history.
			run = null;
		}
		const folded: FoldedScope = {
			identity,
			sealed,
			run,
			...(reported !== undefined ? { reported } : {}),
			entry: run === null ? null : resolutionEntryOf(run, reported),
		};
		cache.set(runId, folded);
		if (sealed !== null) unpersisted = true;
		return folded;
	};
	/**
	 * The runs the fold covers, newest first: one lstat per listed run not yet retired, then the newest
	 * `HISTORY_MAX_RUNS` from the last `HISTORY_MAX_AGE_MS` by directory time. A sealed run outside the bound is retired.
	 * A symlink is not a directory, so it never enters (#434).
	 */
	const boundedScopes = (): Array<{ runId: string; directory: string; stats: Stats }> => {
		const names = listRuns();
		const listed = new Set(names);
		for (const runId of retired) if (!listed.has(runId)) retired.delete(runId);
		const scopes: Array<{ runId: string; directory: string; stats: Stats }> = [];
		for (const runId of names) {
			if (retired.has(runId)) continue;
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
	return {
		async warm(stopped) {
			for (const { runId, directory, stats } of boundedScopes()) {
				if (stopped()) return;
				if (sealedHit(runId, directory, stats) !== undefined) continue;
				const identity = withinStateRoot(options.stateDir, directory) ? scopeIdentity(directory) : null;
				if (identity === null || cache.get(runId)?.identity === identity) continue;
				foldRun(runId, identity);
				addedSinceRead = true;
				await new Promise<void>((resolve) => setImmediate(resolve).unref());
			}
			persist(0);
		},
		read() {
			let changed = false;
			const seen = new Set<string>();
			const resolutions: RouteResolutionHistoryEntry[] = [];
			const runs: SettledRunFacts[] = [];
			for (const { runId, directory, stats } of boundedScopes()) {
				const hit = sealedHit(runId, directory, stats);
				if (hit !== undefined) {
					seen.add(runId);
					if (hit.run !== null) runs.push(hit.run);
					if (hit.entry !== null) resolutions.push(hit.entry);
					continue;
				}
				// A run scope that is symlinked or leaves the state root is not this host's route history (#434).
				const identity = withinStateRoot(options.stateDir, directory) ? scopeIdentity(directory) : null;
				if (identity === null) continue;
				seen.add(runId);
				const cached = cache.get(runId);
				if (cached !== undefined && cached.identity === identity) {
					if (cached.run !== null) runs.push(cached.run);
					if (cached.entry !== null) resolutions.push(cached.entry);
					continue;
				}
				changed = true;
				const { run, entry } = foldRun(runId, identity);
				if (run !== null) runs.push(run);
				if (entry !== null) resolutions.push(entry);
			}
			// Every listed run took what the file held for it, so the file is not read again in this process.
			persisted = new Map();
			for (const runId of [...cache.keys()]) {
				if (seen.has(runId)) continue;
				cache.delete(runId);
				changed = true;
			}
			if (addedSinceRead) changed = true;
			addedSinceRead = false;
			persist(FOLD_CACHE_WRITE_DELAY_MS);
			if (last !== null && !changed) return last;
			version += 1;
			last = { resolutions: resolutions.sort(sortEntries), entries: [], runs, version };
			return last;
		},
	};
}
