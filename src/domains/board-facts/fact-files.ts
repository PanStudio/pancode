// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { realpathSync } from "node:fs";
import { constants, lstat, open, readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { sha256Hex } from "../../core/hash.js";
import { pancodeWorkspaceRoot } from "../../core/project-root.js";
import { isRecord } from "../../core/type-guards.js";
import { pancodeStatePath } from "../../core/xdg.js";
import {
	BOARD_FACT_SCHEMA,
	type BoardFact,
	type BoardFactsRead,
	type DatasetColumn,
	type DatasetFact,
	type ExperimentFact,
} from "./types.js";

/** A fact file above this size is not read. */
export const FACT_FILE_MAX_BYTES = 64 * 1024;
/** Only the newest fact files by modification time are read. */
const FACT_FILES_MAX = 500;
const STRING_MAX = 200;
const COLUMNS_MAX = 512;
const FEATURES_MAX = 256;
const LEAKAGE_MAX = 32;
const GRAIN_KEYS_MAX = 32;
const FACT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/u;
/**
 * Sandboxed commands write this directory, so a fact file is opened without following a link and without waiting on a
 * FIFO a command swapped in after the listing; Windows has neither flag.
 */
const FACT_FILE_FLAGS =
	process.platform === "win32" ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
/** Fact files stated or read at once. */
const FACT_IO_BATCH = 64;
/** File times are coarser than the ISO stamp a script writes, so a change must land this much after it to count. */
const STALE_TOLERANCE_MS = 2000;

/**
 * Where analysis code writes the facts of the project at `cwd`: a folder in PanCode's state directory keyed by the
 * project root's real path, so a project's facts outlive its sessions and never land in the project. Tool commands
 * get it as `PANCODE_BOARD_FACTS`.
 */
export function factsDirectory(cwd: string): string {
	const root = pancodeWorkspaceRoot(cwd);
	let real = root;
	try {
		real = realpathSync(root);
	} catch {
		// A root that cannot be resolved keys by its resolved path, as the session store does.
	}
	return join(pancodeStatePath(), "board", "projects", sha256Hex(real).slice(0, 32), "facts");
}

function text(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 && value.length <= STRING_MAX ? value : null;
}

function count(value: unknown): number | null {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function texts(value: unknown, max: number): string[] | null {
	if (!Array.isArray(value) || value.length > max) return null;
	const out: string[] = [];
	for (const item of value) {
		const entry = text(item);
		if (entry === null) return null;
		out.push(entry);
	}
	return out;
}

function datasetColumns(value: unknown): DatasetColumn[] | null {
	if (!Array.isArray(value) || value.length > COLUMNS_MAX) return null;
	const out: DatasetColumn[] = [];
	for (const item of value) {
		if (!isRecord(item)) return null;
		const name = text(item.name);
		const type = text(item.type);
		const nulls = count(item.nulls);
		if (name === null || type === null || nulls === null) return null;
		out.push({ name, type, nulls });
	}
	return out;
}

function datasetFact(value: unknown): DatasetFact | null {
	if (!isRecord(value)) return null;
	const name = text(value.name);
	if (name === null) return null;
	const fact: DatasetFact = { name };
	if (value.path !== undefined) {
		const path = text(value.path);
		if (path === null) return null;
		fact.path = path;
	}
	if (value.rows !== undefined) {
		const rows = count(value.rows);
		if (rows === null) return null;
		fact.rows = rows;
	}
	if (value.columns !== undefined) {
		const columns = datasetColumns(value.columns);
		if (columns === null) return null;
		fact.columns = columns;
	}
	if (value.grain !== undefined) {
		const grain = value.grain;
		if (!isRecord(grain) || typeof grain.holds !== "boolean") return null;
		const keys = texts(grain.keys, GRAIN_KEYS_MAX);
		if (keys === null || keys.length === 0) return null;
		const duplicates = grain.duplicates === undefined ? undefined : count(grain.duplicates);
		if (duplicates === null) return null;
		fact.grain = { keys, holds: grain.holds, ...(duplicates !== undefined ? { duplicates } : {}) };
	}
	return fact;
}

function finite(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function experimentFact(value: unknown): ExperimentFact | null {
	if (!isRecord(value) || !isRecord(value.metric)) return null;
	const model = text(value.model);
	const target = text(value.target);
	const split = text(value.split);
	const features = texts(value.features, FEATURES_MAX);
	const leakage = value.leakage === undefined ? [] : texts(value.leakage, LEAKAGE_MAX);
	const metricName = text(value.metric.name);
	const metricValue = finite(value.metric.value);
	const better = value.metric.better;
	if (model === null || target === null || split === null || features === null || leakage === null) return null;
	if (metricName === null || metricValue === null || (better !== "higher" && better !== "lower")) return null;
	const fact: ExperimentFact = {
		model,
		target,
		features,
		split,
		metric: { name: metricName, value: metricValue, better },
		leakage,
	};
	if (value.baseline !== undefined) {
		if (!isRecord(value.baseline)) return null;
		const name = text(value.baseline.name);
		const baselineValue = finite(value.baseline.value);
		if (name === null || baselineValue === null) return null;
		fact.baseline = { name, value: baselineValue };
	}
	return fact;
}

async function changedAfter(path: string, at: number): Promise<boolean> {
	try {
		return (await stat(path)).mtimeMs > at + STALE_TOLERANCE_MS;
	} catch {
		return false;
	}
}

/** One fact file's record, or null when it does not validate. Relative paths inside it resolve against `root`. */
async function parseFactFile(file: string, raw: string, root: string): Promise<BoardFact | null> {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!isRecord(value) || value.schema !== BOARD_FACT_SCHEMA) return null;
	const id = typeof value.id === "string" && FACT_ID.test(value.id) ? value.id : null;
	const at = text(value.at);
	const atMs = at === null ? Number.NaN : Date.parse(at);
	if (id === null || at === null || !Number.isFinite(atMs)) return null;
	const source = value.source === undefined ? undefined : text(value.source);
	if (source === null) return null;
	const sourceStale = source !== undefined && (await changedAfter(resolve(root, source), atMs));
	const base = { id, at, file, ...(source !== undefined ? { source } : {}) };
	if (value.kind === "dataset") {
		const dataset = datasetFact(value.dataset);
		if (dataset === null) return null;
		const dataStale = dataset.path !== undefined && (await changedAfter(resolve(root, dataset.path), atMs));
		return { ...base, kind: "dataset", dataset, stale: sourceStale || dataStale };
	}
	if (value.kind === "experiment") {
		const experiment = experimentFact(value.experiment);
		if (experiment === null) return null;
		return { ...base, kind: "experiment", experiment, stale: sourceStale };
	}
	return null;
}

/** A fact file's text when the opened handle is a regular file of at most FACT_FILE_MAX_BYTES, else null. */
async function readFactText(path: string): Promise<string | null> {
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		handle = await open(path, FACT_FILE_FLAGS);
	} catch {
		return null;
	}
	try {
		const info = await handle.stat();
		if (!info.isFile() || info.size > FACT_FILE_MAX_BYTES) return null;
		const buffer = Buffer.alloc(FACT_FILE_MAX_BYTES + 1);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		return bytesRead > FACT_FILE_MAX_BYTES ? null : buffer.toString("utf8", 0, bytesRead);
	} finally {
		await handle.close();
	}
}

/** `map` over `items` in order, FACT_IO_BATCH at a time, so a folder of thousands of files is not read one file per wait. */
async function inBatches<T, R>(items: ReadonlyArray<T>, map: (item: T) => Promise<R>): Promise<R[]> {
	const out: R[] = [];
	for (let start = 0; start < items.length; start += FACT_IO_BATCH)
		out.push(...(await Promise.all(items.slice(start, start + FACT_IO_BATCH).map(map))));
	return out;
}

/**
 * The facts under `directory`, newest first, one per kind and id (the newest `at` wins), their relative paths
 * resolving against the project root `root`. Reads at most
 * FACT_FILES_MAX regular files of at most FACT_FILE_MAX_BYTES each and skips links, FIFOs and other entries; a file
 * that is too large, is swapped for something else before it opens or does not validate is counted in `ignored` and
 * left out. A missing directory holds no facts.
 */
export async function readBoardFacts(directory: string, root: string): Promise<BoardFactsRead> {
	let names: string[];
	try {
		names = (await readdir(directory)).filter((name) => name.endsWith(".json"));
	} catch {
		return { facts: [], ignored: 0 };
	}
	const listed = await inBatches(names, async (name) => {
		const path = join(directory, name);
		try {
			const info = await lstat(path);
			return info.isFile() ? { path, mtimeMs: info.mtimeMs, size: info.size } : null;
		} catch {
			// Removed between the listing and the stat: not a fact any more.
			return null;
		}
	});
	const files = listed.filter((file) => file !== null).sort((a, b) => b.mtimeMs - a.mtimeMs);
	const read = await inBatches(files.slice(0, FACT_FILES_MAX), async (file) => {
		if (file.size > FACT_FILE_MAX_BYTES) return null;
		try {
			const text = await readFactText(file.path);
			return text === null ? null : await parseFactFile(file.path, text, root);
		} catch {
			return null;
		}
	});
	let ignored = 0;
	const byKey = new Map<string, BoardFact>();
	for (const fact of read) {
		if (fact === null) {
			ignored += 1;
			continue;
		}
		const key = `${fact.kind}:${fact.id}`;
		const held = byKey.get(key);
		if (held === undefined || Date.parse(held.at) < Date.parse(fact.at)) byKey.set(key, fact);
	}
	const facts = [...byKey.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
	return { facts, ignored };
}
