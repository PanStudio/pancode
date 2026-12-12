// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Parsed SKILL.md frontmatter, cached across processes. YAML parsing was the
 * bulk of a skill catalog load (about 22 ms of a 47-61 ms first load for 34
 * skills), and every boot and every `context(scope="skills")` call paid it
 * again for files that had not changed. Agent recipe discovery parses its
 * recipes' frontmatter through the same cache.
 *
 * An entry is keyed by file path and answers only when the file's mtime and
 * size match and the frontmatter text is byte-identical to what was parsed, so
 * an edit inside one mtime tick still reparses. The file records the PanCode
 * version that wrote it and is dropped whole on a version change, because the
 * YAML parser ships with PanCode. Only JSON-exact values are cached; a
 * frontmatter whose YAML yields anything JSON cannot carry is parsed every time.
 */

import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { readPancodeVersion } from "../../core/package-root.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { isRecord } from "../../core/type-guards.js";
import { pancodeCacheDir, pancodeCachePath } from "../../core/xdg.js";

const CACHE_FILE = "skill-frontmatter.json";
const CACHE_FORMAT = 1;
/** Bounds the file when skill roots churn; a full cache simply stops adding entries. */
const MAX_ENTRIES = 2048;

interface CacheEntry {
	mtimeMs: number;
	size: number;
	text: string;
	/** JSON of the parsed frontmatter; parsed per hit so callers never share objects. */
	json: string;
}

interface CacheFile {
	format: number;
	pancodeVersion: string;
	entries: Record<string, CacheEntry>;
}

interface LoadedCache {
	file: string;
	/** mtime and size of the file as last read or written; another writer changes them. */
	signature: string;
	entries: Map<string, CacheEntry>;
	touched: Set<string>;
	dirty: boolean;
}

let loaded: LoadedCache | null = null;
/** Nesting depth of active `withFrontmatterCache` passes; only the outermost pass opens and flushes. */
let passDepth = 0;
/** Nonzero while a caller that promises to leave the home unchanged runs; parses stay in memory, unflushed. */
let readOnlyDepth = 0;
/** Set by repo scripts: the cache never reads or writes the user's cache root, only this process's memory. */
let memoryOnly = false;
const IN_MEMORY = "";

/**
 * Keep this process's cache in memory for good. Build and authoring scripts
 * (`hub:pin`, `hub:check`, `hub:review`) load skills through PanCode modules
 * and must not touch the operator's real home.
 */
export function keepFrontmatterCacheInMemory(): void {
	memoryOnly = true;
}

/**
 * Run `work` with the cache read but never written. `doctor` without `--fix`
 * must leave the home byte-identical, and it loads skill catalogs.
 */
export async function withFrontmatterCacheReadOnly<T>(work: () => Promise<T>): Promise<T> {
	readOnlyDepth += 1;
	try {
		return await work();
	} finally {
		readOnlyDepth -= 1;
	}
}

function cacheFilePath(): string | null {
	try {
		// Resolving the creating root would make the cache root and its marker in a fresh home.
		return path.join(readOnlyDepth > 0 ? pancodeCachePath() : pancodeCacheDir(), CACHE_FILE);
	} catch {
		// No usable cache root (unwritable XDG dir): parsing uncached is still correct.
		return null;
	}
}

function isEntry(value: unknown): value is CacheEntry {
	return (
		isRecord(value) &&
		typeof value.mtimeMs === "number" &&
		typeof value.size === "number" &&
		typeof value.text === "string" &&
		typeof value.json === "string"
	);
}

function fileSignature(file: string): string {
	try {
		const stat = statSync(file);
		return `${stat.mtimeMs}:${stat.size}`;
	} catch {
		return "missing";
	}
}

function readCache(file: string): Map<string, CacheEntry> {
	const entries = new Map<string, CacheEntry>();
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(file, "utf8"));
	} catch {
		// Missing or corrupt cache: start empty and rewrite it on the next flush.
		return entries;
	}
	// Anything but this format's envelope, `null` and arrays included, reads as an empty cache.
	if (!isRecord(parsed) || parsed.format !== CACHE_FORMAT || parsed.pancodeVersion !== readPancodeVersion())
		return entries;
	if (!isRecord(parsed.entries)) return entries;
	for (const [key, value] of Object.entries(parsed.entries)) {
		if (isEntry(value)) entries.set(key, value);
	}
	return entries;
}

function currentCache(): LoadedCache | null {
	return loaded;
}

function openCache(): void {
	if (memoryOnly) {
		if (loaded?.file === IN_MEMORY) loaded.touched.clear();
		else loaded = { file: IN_MEMORY, signature: "", entries: new Map(), touched: new Set(), dirty: false };
		return;
	}
	const file = cacheFilePath();
	if (file === null) {
		loaded = null;
		return;
	}
	// Relocated homes move the cache root inside one process, and another
	// process may have added parses since this one last looked.
	const signature = fileSignature(file);
	if (loaded?.file === file && loaded.signature === signature) {
		loaded.touched.clear();
		return;
	}
	loaded = { file, signature, entries: readCache(file), touched: new Set(), dirty: false };
}

/**
 * Run one catalog load against the cache: reopen it if its file changed, then
 * persist new parses and drop entries for skill files that no longer exist.
 * Nested passes (such as agent recipe discovery loading skills) share the outer
 * pass so the cache opens and flushes once instead of rewriting mid-pass.
 */
export function withFrontmatterCache<T>(load: () => T, readOnly = false): T {
	if (readOnly) readOnlyDepth += 1;
	passDepth += 1;
	try {
		if (passDepth === 1) openCache();
		return load();
	} finally {
		passDepth -= 1;
		if (passDepth === 0) flushFrontmatterCache();
		if (readOnly) readOnlyDepth -= 1;
	}
}

/**
 * True when JSON round-trips the value exactly, so a cache hit equals a fresh parse. A recursive YAML alias yields
 * a cycle, which JSON cannot carry, so `ancestors` holds the objects on the current path and a cycle answers false.
 */
function isJsonExact(value: unknown, ancestors: Set<object> = new Set()): boolean {
	if (value === null || typeof value === "string" || typeof value === "boolean") return true;
	if (typeof value === "number") return Number.isFinite(value) && !Object.is(value, -0);
	if (typeof value !== "object" || ancestors.has(value)) return false;
	if (!Array.isArray(value)) {
		const proto = Object.getPrototypeOf(value);
		if (proto !== Object.prototype && proto !== null) return false;
	}
	ancestors.add(value);
	const exact = Object.values(value).every((child) => isJsonExact(child, ancestors));
	ancestors.delete(value);
	return exact;
}

/** The cached parse, or undefined when the entry's JSON does not parse and the source must be read instead. */
function decodeEntry(entry: CacheEntry): { value: unknown } | undefined {
	try {
		return { value: JSON.parse(entry.json) as unknown };
	} catch {
		return undefined;
	}
}

/**
 * A frontmatter text parser for one skill file, answering from the cache when
 * the file is unchanged. Throws exactly what the YAML parser throws.
 */
export function cachedFrontmatterParser(
	filePath: string,
	stat: { mtimeMs: number; size: number },
): (text: string) => unknown {
	return (text) => {
		const cache = currentCache();
		let hit = cache?.entries.get(filePath);
		if (cache && hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size && hit.text === text) {
			const decoded = decodeEntry(hit);
			if (decoded) {
				cache.touched.add(filePath);
				return decoded.value;
			}
			// A damaged entry is evicted and the source parsed below, which replaces it when the parse is cacheable.
			cache.entries.delete(filePath);
			cache.dirty = true;
			hit = undefined;
		}
		const value = parseYaml(text) as unknown;
		if (cache && isJsonExact(value) && (hit !== undefined || cache.entries.size < MAX_ENTRIES)) {
			cache.entries.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, text, json: JSON.stringify(value) });
			cache.touched.add(filePath);
			cache.dirty = true;
		}
		return value;
	};
}

function pruneMissing(cache: LoadedCache): void {
	for (const filePath of [...cache.entries.keys()]) {
		if (cache.touched.has(filePath)) continue;
		try {
			statSync(filePath);
		} catch {
			cache.entries.delete(filePath);
			cache.dirty = true;
		}
	}
}

function flushFrontmatterCache(): void {
	const cache = loaded;
	if (!cache || readOnlyDepth > 0 || cache.file === IN_MEMORY) return;
	// A pass touches every skill it loaded, so this stats only entries from other roots.
	pruneMissing(cache);
	if (!cache.dirty) return;
	const body: CacheFile = {
		format: CACHE_FORMAT,
		pancodeVersion: readPancodeVersion(),
		entries: Object.fromEntries(cache.entries),
	};
	try {
		safeResourceWrite(cache.file, `${JSON.stringify(body)}\n`, { durable: false });
		cache.dirty = false;
		cache.signature = fileSignature(cache.file);
	} catch {
		// The cache is disposable; a failed write costs the next process a reparse, nothing more.
	}
}
