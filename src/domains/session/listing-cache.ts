// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * What the session listing reads out of each ledger, cached across processes, one file per project bucket. Parsing
 * every ledger was nearly all of a `/resume` picker or `pancode session list` over a project with hundreds of sessions,
 * and most of those ledgers never change again.
 *
 * The facts are a function of `current.jsonl`'s bytes and the session id alone, so an entry answers only while the
 * ledger's size, mtime, ctime and inode match the stat taken before it was parsed. An append from any process, a worker or a
 * remote host included, changes that stat and re-parses that one ledger; an append that lands during the parse leaves
 * the older stat stored, so the next listing re-parses too. A ledger that failed to parse, or read with a damaged line,
 * is never stored, so its error or warning repeats on every listing as before. The file is disposable: a missing,
 * corrupt or other-version file reads as empty, and a failed write costs the next listing a re-parse.
 */
import { readFileSync, type Stats } from "node:fs";
import { join } from "node:path";
import { runningBuildId } from "../../core/build-info.js";
import { readPancodeVersion } from "../../core/package-root.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { isRecord } from "../../core/type-guards.js";
import { pancodeCacheDir, pancodeCachePath } from "../../core/xdg.js";
import { SESSION_FILE_MODE } from "../../engine/session.js";

/**
 * Bump when what history.ts derives into {@link ListingFacts} changes, so no file written before is trusted. A file is
 * also trusted only by the build that wrote it: every landing installs under the same version, and a later build may
 * derive rows differently without anyone bumping this.
 */
const CACHE_FORMAT = 2;

/** The ledger-derived part of one listing row; history.ts applies it to the session's meta.json. */
export interface ListingFacts {
	hasModelTurn: boolean;
	connection: string | null;
	model: string | null;
	/** Latest trimmed `sessionInfo` name (`""` when explicitly cleared), or `null` when no ledger row sets one. */
	name: string | null;
	labels: string[];
	preview: string | null;
	messageCount: number;
	lastTimestamp: string | null;
}

/** The ledger's stat when it was parsed. ctime catches what size and mtime miss: a chmod, or a same-size rewrite that restored the mtime. */
interface CacheEntry {
	size: number;
	mtimeMs: number;
	ctimeMs: number;
	ino: number;
	facts: ListingFacts;
}

export interface ListingCache {
	get(id: string, ledger: Stats): ListingFacts | undefined;
	set(id: string, ledger: Stats, facts: ListingFacts): void;
	/** Writes the file when anything changed; `keep` drops every entry it does not name. */
	save(keep?: ReadonlySet<string>): void;
}

function cacheFile(root: string, bucket: string): string {
	return join(root, "session-listings", `${bucket}.json`);
}

const isStringOrNull = (value: unknown): boolean => value === null || typeof value === "string";

/** Every fact is checked: a row built from a damaged entry would list a healthy session as unreadable. */
function isFacts(value: unknown): value is ListingFacts {
	return (
		isRecord(value) &&
		typeof value.hasModelTurn === "boolean" &&
		isStringOrNull(value.connection) &&
		isStringOrNull(value.model) &&
		isStringOrNull(value.name) &&
		Array.isArray(value.labels) &&
		value.labels.every((label) => typeof label === "string") &&
		isStringOrNull(value.preview) &&
		typeof value.messageCount === "number" &&
		isStringOrNull(value.lastTimestamp)
	);
}

function isEntry(value: unknown): value is CacheEntry {
	return (
		isRecord(value) &&
		typeof value.size === "number" &&
		typeof value.mtimeMs === "number" &&
		typeof value.ctimeMs === "number" &&
		typeof value.ino === "number" &&
		isFacts(value.facts)
	);
}

/** The file's JSON, or undefined when it is missing or corrupt. */
function readCacheFile(file: string): unknown {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		// Missing or corrupt reads as nothing cached; the next save rewrites it.
		return undefined;
	}
}

function readEntries(file: string): Map<string, CacheEntry> {
	const entries = new Map<string, CacheEntry>();
	const parsed = readCacheFile(file);
	if (
		!isRecord(parsed) ||
		parsed.format !== CACHE_FORMAT ||
		parsed.pancodeVersion !== readPancodeVersion() ||
		(parsed.build ?? null) !== runningBuildId
	)
		return entries;
	if (!isRecord(parsed.sessions)) return entries;
	for (const [id, value] of Object.entries(parsed.sessions)) if (isEntry(value)) entries.set(id, value);
	return entries;
}

function writeCache(file: string, body: unknown): void {
	try {
		// Previews are transcript text: owner-only, like the ledgers they come from.
		safeResourceWrite(file, `${JSON.stringify(body)}\n`, { durable: false, mode: SESSION_FILE_MODE });
	} catch {
		// Disposable: a failed write costs the next listing a re-parse, nothing more.
	}
}

/** The listing cache of one `sessions/<bucket>` directory, read once; concurrent writers race harmlessly. */
export function openListingCache(bucket: string): ListingCache {
	let file: string;
	try {
		file = cacheFile(pancodeCacheDir(), bucket);
	} catch {
		// No usable cache root: every listing parses, as it did before the cache.
		return { get: () => undefined, set() {}, save() {} };
	}
	const entries = readEntries(file);
	let dirty = false;
	return {
		get(id, ledger) {
			const entry = entries.get(id);
			return entry &&
				entry.size === ledger.size &&
				entry.mtimeMs === ledger.mtimeMs &&
				entry.ctimeMs === ledger.ctimeMs &&
				entry.ino === ledger.ino
				? entry.facts
				: undefined;
		},
		set(id, ledger, facts) {
			entries.set(id, { size: ledger.size, mtimeMs: ledger.mtimeMs, ctimeMs: ledger.ctimeMs, ino: ledger.ino, facts });
			dirty = true;
		},
		save(keep) {
			if (keep) {
				for (const id of entries.keys()) {
					if (keep.has(id)) continue;
					entries.delete(id);
					dirty = true;
				}
			}
			if (dirty) {
				const sessions = Object.fromEntries(entries);
				const stamp = { format: CACHE_FORMAT, pancodeVersion: readPancodeVersion(), build: runningBuildId };
				writeCache(file, { ...stamp, sessions });
			}
			dirty = false;
		},
	};
}

/**
 * Drops a removed session's row, so its preview does not outlive its transcript until the next full listing. A file of
 * another format or version is edited too: it still holds the text.
 */
export function forgetCachedListing(bucket: string, id: string): void {
	const file = cacheFile(pancodeCachePath(), bucket);
	const parsed = readCacheFile(file);
	if (!isRecord(parsed) || !isRecord(parsed.sessions) || !Object.hasOwn(parsed.sessions, id)) return;
	delete parsed.sessions[id];
	writeCache(file, parsed);
}
