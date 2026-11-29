// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, statSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pancodeWorkspaceRoot, projectLookupDirs } from "../../core/project-root.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { isRecord } from "../../core/type-guards.js";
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
export const FACT_FILES_MAX = 500;
const STRING_MAX = 200;
const COLUMNS_MAX = 512;
const FEATURES_MAX = 256;
const LEAKAGE_MAX = 32;
const GRAIN_KEYS_MAX = 32;
const FACT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/u;
/** File times are coarser than the ISO stamp a script writes, so a change must land this much after it to count. */
const STALE_TOLERANCE_MS = 2000;

/**
 * The folder analysis code writes facts into. Not under `.pancode/`, which the main sandbox binds read-only, so a
 * script a sandboxed command runs can still write its facts.
 */
const FACTS_FOLDER = ".pancode-board";

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/**
 * Where analysis code writes its facts for the session at `cwd`: `.pancode-board/facts/` under the nearest project
 * folder that already holds `.pancode-board/`, else under the project root.
 */
export function factsDirectory(cwd: string): string {
	const held = projectLookupDirs(cwd).find((dir) => isDirectory(join(dir, FACTS_FOLDER)));
	return join(held ?? pancodeWorkspaceRoot(cwd), FACTS_FOLDER, "facts");
}

/**
 * Keeps `.pancode-board/` out of Git with a `.gitignore` of its own holding `*`, written once when the folder exists
 * and has none, so the project's own `.gitignore` is never touched. A failure leaves the files visible to Git only.
 */
export function ensureFactsIgnore(directory: string): void {
	const folder = dirname(directory);
	const ignore = join(folder, ".gitignore");
	try {
		if (!isDirectory(folder) || existsSync(ignore)) return;
		safeResourceWrite(ignore, "*\n");
	} catch {
		// Hygiene only: the facts stay readable either way.
	}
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

/**
 * One fact file's record, or null when it does not validate. Paths inside it resolve against the folder holding
 * `.pancode-board/`, the project root the scripts that write facts resolve.
 */
async function parseFactFile(file: string, raw: string): Promise<BoardFact | null> {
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
	const root = dirname(dirname(dirname(file)));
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

/**
 * The facts under `directory`, newest first, one per kind and id (the newest `at` wins). Reads at most
 * FACT_FILES_MAX files of at most FACT_FILE_MAX_BYTES each; a file that is too large or does not validate is counted
 * in `ignored` and left out. A missing directory holds no facts.
 */
export async function readBoardFacts(directory: string): Promise<BoardFactsRead> {
	let names: string[];
	try {
		names = (await readdir(directory)).filter((name) => name.endsWith(".json"));
	} catch {
		return { facts: [], ignored: 0 };
	}
	const files: Array<{ path: string; mtimeMs: number; size: number }> = [];
	for (const name of names) {
		const path = join(directory, name);
		try {
			const info = await stat(path);
			if (info.isFile()) files.push({ path, mtimeMs: info.mtimeMs, size: info.size });
		} catch {
			// Removed between the listing and the stat: not a fact any more.
		}
	}
	files.sort((a, b) => b.mtimeMs - a.mtimeMs);
	let ignored = 0;
	const byKey = new Map<string, BoardFact>();
	for (const file of files.slice(0, FACT_FILES_MAX)) {
		let fact: BoardFact | null = null;
		if (file.size <= FACT_FILE_MAX_BYTES) {
			try {
				fact = await parseFactFile(file.path, await readFile(file.path, "utf8"));
			} catch {
				fact = null;
			}
		}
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
