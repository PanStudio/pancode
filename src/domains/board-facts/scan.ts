// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { createReadStream, type Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import { type JsonEventSink, JsonStreamParser } from "@pancode/scidata";
import { isRecord } from "../../core/type-guards.js";
import { WORKSPACE_EXCLUDED_DIRS } from "../../core/workspace-files.js";

export const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([".png", ".jpg", ".jpeg", ".svg", ".gif", ".webp"]);
/** Files the board lists as datasets. JSON is left out: most JSON files in a project are configuration. */
export const DATASET_EXTENSIONS: ReadonlySet<string> = new Set([
	".csv",
	".tsv",
	".parquet",
	".xlsx",
	".xls",
	".jsonl",
	".feather",
]);

const WALK_MAX_ENTRIES = 20_000;
const WALK_MAX_DEPTH = 8;
const WALK_MAX_MS = 1500;
/** Folders that hold installed packages, caches or build output rather than what an analysis wrote. */
const SKIPPED_DIRS: ReadonlySet<string> = new Set([...WORKSPACE_EXCLUDED_DIRS, "site-packages"]);
const NOTEBOOK_MAX_BYTES = 32 * 1024 * 1024;
const SCRIPT_MAX_BYTES = 1024 * 1024;
const NOTEBOOK_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/svg+xml"] as const;

export interface ChangedFile {
	path: string;
	mtimeMs: number;
	size: number;
}

/**
 * Image, notebook and dataset files under `root` written at or after `sinceMs`. The walk skips dot folders and
 * package or cache folders, and stops at WALK_MAX_ENTRIES entries, WALK_MAX_DEPTH levels or WALK_MAX_MS, so a huge
 * tree costs a bounded pass and yields what it reached. Every directory listing and stat is awaited, so the session's
 * event loop runs between them.
 */
export async function changedWorkspaceFiles(
	root: string,
	sinceMs: number,
	now: () => number = Date.now,
): Promise<ChangedFile[]> {
	const deadline = now() + WALK_MAX_MS;
	const found: ChangedFile[] = [];
	const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
	let entries = 0;
	// Checked per entry: one flat folder of many matching files is a whole walk on its own.
	const spent = () => entries >= WALK_MAX_ENTRIES || now() > deadline;
	while (stack.length > 0 && !spent()) {
		const next = stack.pop();
		if (next === undefined) break;
		let listing: Dirent[];
		try {
			listing = await readdir(next.dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of listing) {
			if (spent()) break;
			entries += 1;
			if (entry.name.startsWith(".")) continue;
			const path = join(next.dir, entry.name);
			if (entry.isDirectory()) {
				if (next.depth < WALK_MAX_DEPTH && !SKIPPED_DIRS.has(entry.name)) stack.push({ dir: path, depth: next.depth + 1 });
				continue;
			}
			if (!entry.isFile()) continue;
			const extension = extname(entry.name).toLowerCase();
			if (!IMAGE_EXTENSIONS.has(extension) && !DATASET_EXTENSIONS.has(extension) && extension !== ".ipynb") continue;
			try {
				const info = await stat(path);
				if (info.mtimeMs >= sinceMs) found.push({ path, mtimeMs: info.mtimeMs, size: info.size });
			} catch {
				// Removed while the walk ran.
			}
		}
	}
	return found;
}

export interface NotebookImageOutput {
	/** 1-based, counting every cell, as `read` numbers them. */
	cell: number;
	cellId?: string;
	/** 1-based among the cell's outputs, as the board's image locator counts them. */
	output: number;
	mimeType: string;
}

export interface NotebookCells {
	images: NotebookImageOutput[];
	/** The code cells' source text. */
	code: string[];
}

interface CellState {
	number: number;
	type: string | null;
	id: string | null;
	source: string[];
	images: NotebookImageOutput[];
	output: number;
	mimeTypes: Set<string>;
}

/**
 * A notebook's code cell sources and image outputs, read as a stream through the data tool's incremental JSON parser:
 * image payloads are measured, never held, and each 64 KiB chunk is parsed on its own turn of the event loop, so a
 * large executed notebook never holds the session. Depths follow the nbformat layout: the root object is 0, `cells`
 * 1, a cell 2, its members 3, an output 4, an output's members 5 and the MIME keys of its `data` 6. Null when the
 * notebook is missing, over NOTEBOOK_MAX_BYTES or not valid JSON.
 */
export async function readNotebookCells(path: string): Promise<NotebookCells | null> {
	const keys: string[] = [];
	const result: NotebookCells = { images: [], code: [] };
	let inCells = false;
	let cellCount = 0;
	let cell: CellState | null = null;
	const inCell = (depth: number) => inCells && cell !== null && depth >= 3;
	const sink: JsonEventSink = {
		onStartObject(depth) {
			if (inCells && depth === 2) {
				cellCount += 1;
				cell = { number: cellCount, type: null, id: null, source: [], images: [], output: 0, mimeTypes: new Set() };
			} else if (inCell(depth) && depth === 4 && keys[3] === "outputs" && cell !== null) {
				cell.output += 1;
				cell.mimeTypes.clear();
			}
			return undefined;
		},
		onKey(key, depth) {
			keys[depth] = key;
			if (inCell(depth) && depth === 6 && keys[3] === "outputs" && keys[5] === "data") cell?.mimeTypes.add(key);
			return undefined;
		},
		onEndObject(depth) {
			if (!inCells || cell === null) return undefined;
			if (depth === 4 && keys[3] === "outputs") {
				const held = cell;
				const mimeType = NOTEBOOK_IMAGE_TYPES.find((type) => held.mimeTypes.has(type));
				if (mimeType !== undefined)
					held.images.push({
						cell: held.number,
						...(held.id !== null ? { cellId: held.id } : {}),
						output: held.output,
						mimeType,
					});
			} else if (depth === 2) {
				if (cell.type === "code") {
					result.code.push(cell.source.join(""));
					result.images.push(...cell.images);
				}
				cell = null;
			}
			return undefined;
		},
		onStartArray(depth) {
			if (depth === 1 && keys[1] === "cells") inCells = true;
			return undefined;
		},
		onEndArray(depth) {
			if (depth === 1 && inCells) inCells = false;
			return undefined;
		},
		onScalar(scalar, depth) {
			if (!inCell(depth) || cell === null || typeof scalar.value !== "string") return undefined;
			if (depth === 3 && keys[3] === "cell_type") cell.type = scalar.value;
			else if (depth === 3 && keys[3] === "id") cell.id = scalar.value.length > 0 ? scalar.value : null;
			else if ((depth === 3 || depth === 4) && keys[3] === "source") cell.source.push(scalar.value);
			return undefined;
		},
		captureStrings(depth) {
			if (!inCells || cell === null) return false;
			return (
				(depth === 3 && (keys[3] === "cell_type" || keys[3] === "id" || keys[3] === "source")) ||
				(depth === 4 && keys[3] === "source")
			);
		},
	};
	try {
		if ((await stat(path)).size > NOTEBOOK_MAX_BYTES) return null;
		const parser = new JsonStreamParser(sink);
		for await (const chunk of createReadStream(path, { encoding: "utf8", highWaterMark: 64 * 1024 })) {
			parser.push(chunk as string);
			await new Promise<void>((done) => setImmediate(done));
		}
		parser.end();
		return result;
	} catch {
		return null;
	}
}

/**
 * The image one notebook output holds, by cell number and output index (both 1-based), decoded from the notebook itself so
 * the board never keeps a copy. The whole notebook is parsed on the caller's thread, so only the board pane's own
 * process calls it, never a session. Null when the notebook, the cell or an image in that output is missing.
 */
export async function notebookOutputImage(
	path: string,
	cell: number,
	output: number,
): Promise<{ mimeType: string; bytes: Uint8Array } | null> {
	try {
		if ((await stat(path)).size > NOTEBOOK_MAX_BYTES) return null;
		const value: unknown = JSON.parse(await readFile(path, "utf8"));
		const cells = isRecord(value) && Array.isArray(value.cells) ? value.cells : [];
		const entry: unknown = cells[cell - 1];
		const outputs = isRecord(entry) && Array.isArray(entry.outputs) ? entry.outputs : [];
		const held: unknown = outputs[output - 1];
		const data = isRecord(held) && isRecord(held.data) ? held.data : null;
		const mimeType = data === null ? undefined : NOTEBOOK_IMAGE_TYPES.find((type) => data[type] !== undefined);
		if (data === null || mimeType === undefined) return null;
		const raw = data[mimeType];
		const text = Array.isArray(raw) ? raw.join("") : raw;
		if (typeof text !== "string") return null;
		return { mimeType, bytes: mimeType === "image/svg+xml" ? Buffer.from(text, "utf8") : Buffer.from(text, "base64") };
	} catch {
		return null;
	}
}

const QUOTED_DATA_PATH = /["']([^"'\n\r]{1,300}?\.(?:csv|tsv|parquet|xlsx|xls|jsonl|feather))["']/giu;
/**
 * A dataset path built from quoted parts: `ROOT / "data" / "orders.csv"` (pathlib) or
 * `os.path.join("data", "orders.csv")`. The last part names the file; the parts before it are the folders.
 */
const JOINED_DATA_PATH =
	/((?:["'][^"'\n\r/\\]{1,100}["']\s*[/,]\s*){1,8})["']([^"'\n\r/\\]{1,200}?\.(?:csv|tsv|parquet|xlsx|xls|jsonl|feather))["']/giu;
const QUOTED_PART = /["']([^"']+)["']/gu;

/**
 * The dataset paths a script or notebook names in string literals (`pd.read_csv("data/orders.csv")`), as written,
 * including paths joined from quoted parts (`ROOT / "data" / "orders.csv"` as `data/orders.csv`).
 * A notebook contributes its code cells (pass `notebook` when it was already read); any other file up to
 * SCRIPT_MAX_BYTES its whole text.
 */
export async function datasetPathsNamedIn(path: string, notebook?: NotebookCells | null): Promise<string[]> {
	let sources: string[];
	if (path.toLowerCase().endsWith(".ipynb")) sources = (notebook ?? (await readNotebookCells(path)))?.code ?? [];
	else {
		try {
			if ((await stat(path)).size > SCRIPT_MAX_BYTES) return [];
			sources = [await readFile(path, "utf8")];
		} catch {
			return [];
		}
	}
	const named = new Set<string>();
	for (const source of sources) {
		for (const match of source.matchAll(QUOTED_DATA_PATH)) named.add(match[1] as string);
		for (const match of source.matchAll(JOINED_DATA_PATH)) {
			const folders = [...(match[1] as string).matchAll(QUOTED_PART)].map((part) => part[1] as string);
			named.add([...folders, match[2] as string].join("/"));
		}
	}
	return [...named];
}

/** The dataset paths an SQL query reads: quoted file names such as `read_csv('x.csv')` or `FROM 'x.parquet'`. */
export function datasetPathsInQuery(sql: string): string[] {
	return [...new Set([...sql.matchAll(QUOTED_DATA_PATH)].map((match) => match[1] as string))];
}
