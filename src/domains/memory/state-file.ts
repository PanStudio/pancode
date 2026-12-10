// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type BigIntStats, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { safeResourceWrite, safeResourceWriteAsync } from "../../core/safe-resource-write.js";
import { type StateFileLockOptions, withStateFileLock, withStateFileLockSync } from "../../core/state-file-lock.js";
import { isRecord } from "../../core/type-guards.js";
import { readMemoryStoreSnapshot } from "./store.js";
import type { MemoryRecord } from "./types.js";

const STATE_FILE_CACHE_MAX = 16;
const STATE_FILE_DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
const STATE_FILE_DEFAULT_MODE = 0o600;

export interface VersionedStateFileOptions<T extends { version: number }> {
	readonly version: T["version"];
	readonly empty: () => T;
	readonly parse: (raw: Record<string, unknown>) => T | null;
	readonly mode?: number;
	readonly pretty?: boolean;
	readonly lockTimeoutMs?: number;
	readonly lockNote?: string;
	readonly maxBytes?: number;
}

export interface StampedStateRead<T> {
	readonly stamp: string;
	readonly value: T;
}

export interface StateFileUpdateResult<T> {
	readonly changed: boolean;
	readonly value: T;
}

export interface VersionedStateFile<T extends { version: number }> {
	/** Stat-cached read: re-parses only when `(dev, ino, size, mtimeNs, ctimeNs)` changes. */
	read(path: string): T;
	/** Stat-cached read returning both the parsed value and its file stamp for derived caches. */
	readStamped(path: string): StampedStateRead<T>;
	/** Uncached read directly from disk, for locked read-modify-write sections. */
	readFresh(path: string): T;
	/** Locked async read-modify-write via `safeResourceWriteAsync`. Skips writing when `fold` returns null. */
	update(
		path: string,
		fold: (current: T) => T | null,
		options?: Pick<StateFileLockOptions, "timeoutMs" | "signal" | "note">,
	): Promise<StateFileUpdateResult<T>>;
	/** Locked sync read-modify-write via `safeResourceWrite`. Skips writing when `fold` returns null. */
	updateSync(
		path: string,
		fold: (current: T) => T | null,
		options?: Pick<StateFileLockOptions, "timeoutMs" | "signal" | "note">,
	): StateFileUpdateResult<T>;
}

function statStamp(info: BigIntStats): string {
	return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

function readFileStat(path: string): BigIntStats | "missing" | null {
	try {
		return statSync(path, { bigint: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return "missing";
		return null;
	}
}

/**
 * Shared helper for versioned JSON state files under `stateDir/memory/`.
 * Keeps one stat-stamped cache per file schema and serializes locked
 * read-modify-write updates over `safeResourceWrite` / `safeResourceWriteAsync`.
 */
export function createVersionedStateFile<T extends { version: number }>(
	options: VersionedStateFileOptions<T>,
): VersionedStateFile<T> {
	const mode = options.mode ?? STATE_FILE_DEFAULT_MODE;
	const pretty = options.pretty ?? true;
	const maxBytes = options.maxBytes ?? STATE_FILE_DEFAULT_MAX_BYTES;
	const cache = new Map<string, StampedStateRead<T>>();

	const serialize = (value: T): string =>
		pretty ? `${JSON.stringify(value, null, 2)}\n` : `${JSON.stringify(value)}\n`;

	const remember = (path: string, entry: StampedStateRead<T>): StampedStateRead<T> => {
		cache.delete(path);
		if (cache.size >= STATE_FILE_CACHE_MAX) {
			const oldest = cache.keys().next().value;
			if (oldest !== undefined) cache.delete(oldest);
		}
		cache.set(path, entry);
		return entry;
	};

	const parseFile = (path: string, info: BigIntStats | "missing" | null): T => {
		if (info === "missing") return options.empty();
		if (info !== null && info.size > BigInt(maxBytes)) return options.empty();
		try {
			const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
			if (!isRecord(parsed) || parsed.version !== options.version) return options.empty();
			return options.parse(parsed) ?? options.empty();
		} catch {
			// Missing, truncated or unreadable advisory state falls back to empty.
			return options.empty();
		}
	};

	const readFresh = (filePath: string): T => {
		const path = resolve(filePath);
		return parseFile(path, readFileStat(path));
	};

	const readStamped = (filePath: string): StampedStateRead<T> => {
		const path = resolve(filePath);
		const info = readFileStat(path);
		const stamp = info === "missing" ? "missing" : info !== null ? statStamp(info) : null;
		if (stamp !== null) {
			const cached = cache.get(path);
			if (cached?.stamp === stamp) return cached;
		}
		const value = parseFile(path, info);
		if (stamp === null) {
			cache.delete(path);
			return { stamp: "unreadable", value };
		}
		return remember(path, { stamp, value });
	};

	const lockOptionsOf = (
		override?: Pick<StateFileLockOptions, "timeoutMs" | "signal" | "note">,
	): StateFileLockOptions => {
		const timeoutMs = override?.timeoutMs ?? options.lockTimeoutMs;
		const note = override?.note ?? options.lockNote;
		return {
			...(timeoutMs !== undefined ? { timeoutMs } : {}),
			...(note !== undefined ? { note } : {}),
			...(override?.signal !== undefined ? { signal: override.signal } : {}),
		};
	};

	const refreshCacheAfterWrite = (path: string, value: T): void => {
		const info = readFileStat(path);
		if (info !== null && info !== "missing") remember(path, { stamp: statStamp(info), value });
		else cache.delete(path);
	};

	return {
		read: (filePath) => readStamped(filePath).value,
		readStamped,
		readFresh,
		async update(filePath, fold, lockOptions) {
			const path = resolve(filePath);
			return withStateFileLock(
				path,
				async () => {
					const current = readFresh(path);
					const next = fold(current);
					if (next === null) return { changed: false, value: current };
					await safeResourceWriteAsync(path, serialize(next), { mode });
					refreshCacheAfterWrite(path, next);
					return { changed: true, value: next };
				},
				lockOptionsOf(lockOptions),
			);
		},
		updateSync(filePath, fold, lockOptions) {
			const path = resolve(filePath);
			return withStateFileLockSync(
				path,
				() => {
					const current = readFresh(path);
					const next = fold(current);
					if (next === null) return { changed: false, value: current };
					safeResourceWrite(path, serialize(next), { mode });
					refreshCacheAfterWrite(path, next);
					return { changed: true, value: next };
				},
				lockOptionsOf(lockOptions),
			);
		},
	};
}

const recordIndexBySnapshot = new WeakMap<readonly MemoryRecord[], ReadonlyMap<string, MemoryRecord>>();

/**
 * Cached id index for a frozen `MemoryStoreSnapshot.records` array so turn-start status
 * lookups and turn-end recall-use checks avoid rebuilding a 500-entry Map on every turn.
 */
export function memoryRecordsById(records: readonly MemoryRecord[]): ReadonlyMap<string, MemoryRecord> {
	let index = recordIndexBySnapshot.get(records);
	if (index === undefined) {
		index = new Map(records.map((record) => [record.id, record]));
		recordIndexBySnapshot.set(records, index);
	}
	return index;
}

export type MemoryStoreSnapshot = ReturnType<typeof readMemoryStoreSnapshot>;

export interface TurnMemorySnapshot {
	/** Pin a prepared turn id (or clear when null). A new turn id invalidates the previous turn's pin. */
	beginTurn(turnId: string | null): void;
	/** Read once per `(turnId, dataDir)` while a prepared turn is active; unpinned reads go straight to `readStore`. */
	read(dataDir: string): MemoryStoreSnapshot;
}

/**
 * Shares one stat-cached store snapshot across the readers that run during a single prepared
 * turn (`createMemoryPromptReader`, `getMemoryRecordStatuses`, and kept-lesson readers).
 */
export function createTurnMemorySnapshot(
	readStore: typeof readMemoryStoreSnapshot = readMemoryStoreSnapshot,
): TurnMemorySnapshot {
	let activeTurnId: string | null = null;
	let pinned: { readonly turnId: string; readonly dataDir: string; readonly snapshot: MemoryStoreSnapshot } | null =
		null;
	return {
		beginTurn(turnId) {
			if (turnId === null) {
				activeTurnId = null;
				pinned = null;
				return;
			}
			if (turnId !== activeTurnId) {
				activeTurnId = turnId;
				pinned = null;
			}
		},
		read(dataDir) {
			const resolved = resolve(dataDir);
			if (activeTurnId !== null && pinned !== null && pinned.turnId === activeTurnId && pinned.dataDir === resolved) {
				return pinned.snapshot;
			}
			const snapshot = readStore(dataDir);
			if (activeTurnId !== null) pinned = { turnId: activeTurnId, dataDir: resolved, snapshot };
			return snapshot;
		},
	};
}
