// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type Dirent, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { isRecord } from "../../core/type-guards.js";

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
const SKIPPED_DIRS: ReadonlySet<string> = new Set(["node_modules", "__pycache__", "venv", "site-packages"]);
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
 * tree costs a bounded pass and yields what it reached.
 */
export function changedWorkspaceFiles(root: string, sinceMs: number, now: () => number = Date.now): ChangedFile[] {
	const deadline = now() + WALK_MAX_MS;
	const found: ChangedFile[] = [];
	const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
	let entries = 0;
	while (stack.length > 0) {
		const next = stack.pop();
		if (next === undefined || entries >= WALK_MAX_ENTRIES || now() > deadline) break;
		let listing: Dirent[];
		try {
			listing = readdirSync(next.dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of listing) {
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
				const stat = statSync(path);
				if (stat.mtimeMs >= sinceMs) found.push({ path, mtimeMs: stat.mtimeMs, size: stat.size });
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
	output: number;
	mimeType: string;
}

interface NotebookCells {
	images: NotebookImageOutput[];
	/** The code cells' source text. */
	code: string[];
}

function readNotebook(path: string): NotebookCells | null {
	try {
		if (statSync(path).size > NOTEBOOK_MAX_BYTES) return null;
		const value: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!isRecord(value) || !Array.isArray(value.cells)) return null;
		const images: NotebookImageOutput[] = [];
		const code: string[] = [];
		for (const [index, cell] of value.cells.entries()) {
			if (!isRecord(cell) || cell.cell_type !== "code") continue;
			const source = Array.isArray(cell.source) ? cell.source.join("") : cell.source;
			if (typeof source === "string") code.push(source);
			if (!Array.isArray(cell.outputs)) continue;
			for (const [output, entry] of cell.outputs.entries()) {
				const data = isRecord(entry) && isRecord(entry.data) ? entry.data : null;
				const mimeType = data === null ? undefined : NOTEBOOK_IMAGE_TYPES.find((type) => data[type] !== undefined);
				if (mimeType === undefined) continue;
				images.push({
					cell: index + 1,
					...(typeof cell.id === "string" && cell.id.length > 0 ? { cellId: cell.id } : {}),
					output,
					mimeType,
				});
			}
		}
		return { images, code };
	} catch {
		return null;
	}
}

/**
 * The image one notebook output holds, by 1-based cell number and output index, decoded from the notebook itself so
 * the board never keeps a copy. Null when the notebook, the cell or an image in that output is missing.
 */
export function notebookOutputImage(
	path: string,
	cell: number,
	output: number,
): { mimeType: string; bytes: Uint8Array } | null {
	try {
		if (statSync(path).size > NOTEBOOK_MAX_BYTES) return null;
		const value: unknown = JSON.parse(readFileSync(path, "utf8"));
		const cells = isRecord(value) && Array.isArray(value.cells) ? value.cells : [];
		const entry: unknown = cells[cell - 1];
		const outputs = isRecord(entry) && Array.isArray(entry.outputs) ? entry.outputs : [];
		const held: unknown = outputs[output];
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

/** The image outputs a notebook holds, in cell order; none when it cannot be read or is over NOTEBOOK_MAX_BYTES. */
export function notebookImageOutputs(path: string): NotebookImageOutput[] {
	return readNotebook(path)?.images ?? [];
}

const QUOTED_DATA_PATH = /["']([^"'\n\r]{1,300}?\.(?:csv|tsv|parquet|xlsx|xls|jsonl|feather))["']/giu;

/**
 * The dataset paths a script or notebook names in string literals (`pd.read_csv("data/orders.csv")`), as written.
 * A notebook contributes its code cells; any other file up to SCRIPT_MAX_BYTES its whole text.
 */
export function datasetPathsNamedIn(path: string): string[] {
	let sources: string[];
	if (path.toLowerCase().endsWith(".ipynb")) sources = readNotebook(path)?.code ?? [];
	else {
		try {
			if (statSync(path).size > SCRIPT_MAX_BYTES) return [];
			sources = [readFileSync(path, "utf8")];
		} catch {
			return [];
		}
	}
	const named = new Set<string>();
	for (const source of sources) for (const match of source.matchAll(QUOTED_DATA_PATH)) named.add(match[1] as string);
	return [...named];
}

/** The dataset paths an SQL query reads: quoted file names such as `read_csv('x.csv')` or `FROM 'x.parquet'`. */
export function datasetPathsInQuery(sql: string): string[] {
	return [...new Set([...sql.matchAll(QUOTED_DATA_PATH)].map((match) => match[1] as string))];
}
