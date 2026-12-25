// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
	applyEditsToNormalizedContent,
	type Edit,
	type EditDiffDocumentResult,
	formatDiffFilePath,
	generateEditDiffDocument,
	normalizeToLF,
} from "./edit-diff.js";
import { joinSource } from "./read-documents/notebook.js";

/**
 * `edit` on a Jupyter notebook. `read` shows each cell's decoded source, so
 * text edits match that source, never the JSON that escapes it; `cells`
 * replaces, inserts or deletes whole cells by the number `read` shows or by
 * cell id. The result is valid nbformat 4: sources as line lists, an id on
 * every new cell when the notebook carries ids, and a code cell whose source
 * changed loses its outputs and execution count, so a later `read` never
 * shows a result the code no longer produces. Everything else in the JSON
 * (outputs, metadata, key order, indentation) is written back as it was.
 */

export const CELL_OPERATIONS = ["replace", "insert", "delete"] as const;
export const NOTEBOOK_CELL_TYPES = ["code", "markdown", "raw"] as const;
type NotebookCellType = (typeof NOTEBOOK_CELL_TYPES)[number];

export interface CellOperation {
	op: (typeof CELL_OPERATIONS)[number];
	cell: number | string;
	source?: string;
	type?: NotebookCellType;
}

/** read's notebook parse limit: a notebook edit parses the whole JSON. */
export const NOTEBOOK_MAX_BYTES = 64 * 1024 * 1024;

export function isNotebookPath(filePath: string): boolean {
	return path.extname(filePath).toLowerCase() === ".ipynb";
}

function readCellOperation(value: unknown): CellOperation | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const { op, cell, source, type } = value as Record<string, unknown>;
	if (!CELL_OPERATIONS.includes(op as CellOperation["op"])) return null;
	if (typeof cell !== "string" && !(typeof cell === "number" && Number.isInteger(cell))) return null;
	if (source !== undefined && typeof source !== "string") return null;
	if (type !== undefined && !NOTEBOOK_CELL_TYPES.includes(type as NotebookCellType)) return null;
	return {
		op: op as CellOperation["op"],
		cell,
		...(source !== undefined ? { source } : {}),
		...(type !== undefined ? { type: type as NotebookCellType } : {}),
	};
}

/** An `edit` call's `cells` list, or null when any entry is not a cell operation. */
export function readCellOperations(value: unknown): CellOperation[] | null {
	if (!Array.isArray(value)) return null;
	const operations = value.map(readCellOperation);
	return operations.some((entry) => entry === null) ? null : (operations as CellOperation[]);
}

interface NotebookEditResult {
	content: string;
	summary: string;
	diff?: EditDiffDocumentResult;
}

type Cell = Record<string, unknown>;

/** Rendered cell sources the text edits match against; no source can hold it, see `cellSources`. */
const CELL_SEPARATOR = "\n\u0000\n";
const DIFF_LIMIT = 1024 * 1024;

function sourceLines(text: string): string[] {
	if (text.length === 0) return [];
	const lines = text.split("\n").map((line, index, all) => (index < all.length - 1 ? `${line}\n` : line));
	return lines.at(-1) === "" ? lines.slice(0, -1) : lines;
}

function cellType(cell: Cell): string {
	return typeof cell.cell_type === "string" ? cell.cell_type : "unknown";
}

function setSource(cell: Cell, text: string): void {
	cell.source = typeof cell.source === "string" ? text : sourceLines(text);
}

/** A code cell whose source changed keeps no output of the code it replaced. */
function clearRun(cell: Cell): void {
	if (cellType(cell) !== "code") return;
	cell.execution_count = null;
	cell.outputs = [];
}

function newCellId(taken: Set<string>): string {
	for (;;) {
		const id = randomUUID().replaceAll("-", "").slice(0, 8);
		if (!taken.has(id)) {
			taken.add(id);
			return id;
		}
	}
}

function newCell(type: NotebookCellType, source: string, id: string | undefined): Cell {
	return {
		cell_type: type,
		...(type === "code" ? { execution_count: null } : {}),
		...(id !== undefined ? { id } : {}),
		metadata: {},
		...(type === "code" ? { outputs: [] } : {}),
		source: sourceLines(source),
	};
}

function retype(cell: Cell, type: NotebookCellType): void {
	if (cellType(cell) === type) return;
	const { execution_count: _count, outputs: _outputs, ...rest } = cell;
	for (const key of Object.keys(cell)) delete cell[key];
	Object.assign(cell, { ...rest, cell_type: type }, type === "code" ? { execution_count: null, outputs: [] } : {});
}

function sourcesView(cells: ReadonlyArray<Cell>): string {
	return cells
		.map((cell, index) => {
			const id = typeof cell.id === "string" ? ` id=${cell.id}` : "";
			return `## [${index + 1}] ${cellType(cell)}${id}\n${normalizeToLF(joinSource(cell.source))}`;
		})
		.join("\n\n");
}

function resolveCell(cells: ReadonlyArray<Cell>, ref: number | string, op: CellOperation["op"]): number {
	const byId = typeof ref === "string" ? cells.findIndex((cell) => cell.id === ref) : -1;
	if (byId >= 0) return byId + 1;
	const number = typeof ref === "number" ? ref : /^\d+$/u.test(ref) ? Number(ref) : Number.NaN;
	if (!Number.isInteger(number)) throw new Error(`no cell has id ${JSON.stringify(ref)}`);
	const lowest = op === "insert" ? 0 : 1;
	if (number < lowest || number > cells.length) {
		throw new Error(
			`cell ${number} is out of range: the notebook has ${cells.length} cells (1 to ${cells.length}${op === "insert" ? ", or 0 to insert at the top" : ""})`,
		);
	}
	return number;
}

/** The heading `read` puts above each cell, which is not part of the cell's source. */
const READ_HEADING = /^## \[\d+\] (?:code|markdown|raw|unknown)(?: id=\S+)?(?: \[exec \d+\])?$/u;

/** Apply text edits to cell sources; returns the 0-based indexes of the cells they changed. */
function applyTextEdits(cells: Cell[], edits: ReadonlyArray<Edit>, path: string): number[] {
	edits.forEach((edit, index) => {
		const heading = normalizeToLF(edit.oldText)
			.split("\n")
			.find((line) => READ_HEADING.test(line));
		if (heading === undefined) return;
		const id = /id=(\S+)/u.exec(heading)?.[1];
		throw new Error(
			`edits[${index}].oldText holds the heading read shows ("${heading}"), which is not in the cell; match the cell's source alone, or replace the whole cell with cells: [{"op":"replace","cell":${JSON.stringify(id ?? Number(/\[(\d+)\]/u.exec(heading)?.[1]))},"source":"..."}]`,
		);
	});
	const sources = cells.map((cell) => normalizeToLF(joinSource(cell.source)));
	const nul = sources.findIndex((source) => source.includes("\u0000"));
	if (nul >= 0) throw new Error(`cell ${nul + 1} holds a NUL character; replace that cell with cells`);
	let applied: string;
	try {
		applied = applyEditsToNormalizedContent(sources.join(CELL_SEPARATOR), edits, path).newContent;
	} catch (err) {
		throw new Error(
			`${err instanceof Error ? err.message : String(err)} In a notebook, oldText matches a cell's source as read shows it, not the JSON.`,
		);
	}
	const next = applied.split(CELL_SEPARATOR);
	if (next.length !== sources.length) throw new Error("each oldText and newText must stay inside one cell");
	const changed: number[] = [];
	next.forEach((source, index) => {
		if (source === sources[index]) return;
		const cell = cells[index] as Cell;
		setSource(cell, source);
		clearRun(cell);
		changed.push(index);
	});
	return changed;
}

function detectIndent(text: string): string {
	return /^\{\r?\n([ \t]+)/u.exec(text)?.[1] ?? "";
}

export function editNotebook(
	text: string,
	edits: ReadonlyArray<Edit>,
	operations: ReadonlyArray<CellOperation>,
	path: string,
	diffPath: string = path,
): NotebookEditResult {
	let notebook: Record<string, unknown>;
	try {
		notebook = JSON.parse(text) as Record<string, unknown>;
	} catch (err) {
		throw new Error(`not a valid notebook: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (notebook === null || typeof notebook !== "object" || notebook.nbformat !== 4 || !Array.isArray(notebook.cells)) {
		throw new Error("only nbformat 4 notebooks are edited cell by cell; rewrite another format with write");
	}
	const cells = (notebook.cells as unknown[]).map((raw) =>
		typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Cell) : {},
	);
	const before = sourcesView(cells);
	const textChanged = new Set(edits.length > 0 ? applyTextEdits(cells, edits, path) : []);

	const taken = new Set(cells.flatMap((cell) => (typeof cell.id === "string" ? [cell.id] : [])));
	const carriesIds = (typeof notebook.nbformat_minor === "number" && notebook.nbformat_minor >= 5) || taken.size > 0;
	const replaced = new Map<number, CellOperation>();
	const deleted = new Set<number>();
	const inserts = new Map<number, Cell[]>();
	const inserted: Cell[] = [];
	operations.forEach((operation, index) => {
		const label = `cells[${index}]`;
		let position: number;
		try {
			position = resolveCell(cells, operation.cell, operation.op);
		} catch (err) {
			throw new Error(`${label}: ${err instanceof Error ? err.message : String(err)}`);
		}
		if (operation.op === "insert") {
			if (operation.source === undefined) throw new Error(`${label}: insert needs source`);
			const id = carriesIds ? newCellId(taken) : undefined;
			const cell = newCell(operation.type ?? "code", normalizeToLF(operation.source), id);
			inserts.set(position, [...(inserts.get(position) ?? []), cell]);
			inserted.push(cell);
			return;
		}
		const target = position - 1;
		if (replaced.has(target) || deleted.has(target)) {
			throw new Error(`${label}: cell ${position} is already replaced or deleted in this call`);
		}
		if (textChanged.has(target)) throw new Error(`${label}: cell ${position} is also changed by edits in this call`);
		if (operation.op === "delete") deleted.add(target);
		else if (operation.source === undefined && operation.type === undefined) {
			throw new Error(`${label}: replace needs source, type or both`);
		} else replaced.set(target, operation);
	});

	const changed = new Set<Cell>([...textChanged].map((index) => cells[index] as Cell));
	for (const [target, operation] of replaced) {
		const cell = cells[target] as Cell;
		const source = operation.source !== undefined ? normalizeToLF(operation.source) : undefined;
		const sourceChanged = source !== undefined && source !== normalizeToLF(joinSource(cell.source));
		if (!sourceChanged && (operation.type === undefined || operation.type === cellType(cell))) continue;
		if (operation.type !== undefined) retype(cell, operation.type);
		if (source !== undefined) setSource(cell, source);
		if (sourceChanged) clearRun(cell);
		changed.add(cell);
	}
	if (changed.size === 0 && deleted.size === 0 && inserted.length === 0) {
		throw new Error(`No changes made to ${path}. The edit produced identical cells.`);
	}
	const result: Cell[] = [...(inserts.get(0) ?? [])];
	cells.forEach((cell, index) => {
		if (!deleted.has(index)) result.push(cell);
		result.push(...(inserts.get(index + 1) ?? []));
	});
	notebook.cells = result;

	const number = (cell: Cell): number => result.indexOf(cell) + 1;
	// Each touched cell is named with its type and id, so a call aimed at the wrong cell (a 0-based count, say) shows it.
	const named = (cell: Cell, at: number): string =>
		`${at} (${cellType(cell)}${typeof cell.id === "string" ? `, id ${cell.id}` : ""})`;
	const byNumber = (list: Cell[]) =>
		list
			.map((cell) => ({ cell, at: number(cell) }))
			.sort((a, b) => a.at - b.at)
			.map(({ cell, at }) => named(cell, at))
			.join(", ");
	const cleared = [...changed]
		.filter((cell) => cellType(cell) === "code")
		.map(number)
		.sort((a, b) => a - b);
	const parts = [
		...(changed.size > 0 ? [`changed cell ${byNumber([...changed])}`] : []),
		...(inserted.length > 0 ? [`inserted cell ${byNumber(inserted)}`] : []),
		...(deleted.size > 0
			? [
					`deleted cell ${[...deleted]
						.sort((a, b) => a - b)
						.map((index) => named(cells[index] as Cell, index + 1))
						.join(", ")} (numbers before this call)`,
				]
			: []),
	];
	const summary = `${parts.join("; ")}; the notebook now has ${result.length} cells${
		cleared.length > 0 ? `. Code cell ${cleared.join(", ")} lost its stale outputs: run the notebook to refresh them` : ""
	}`;
	const after = sourcesView(result);
	const indent = detectIndent(text);
	const content = `${JSON.stringify(notebook, null, indent)}${text.endsWith("\n") ? "\n" : ""}`;
	return {
		content,
		summary,
		...(Math.max(Buffer.byteLength(before, "utf8"), Buffer.byteLength(after, "utf8")) <= DIFF_LIMIT
			? {
					diff: {
						...generateEditDiffDocument(before, after, {
							filePath: formatDiffFilePath(process.cwd(), diffPath),
							language: "python",
						}),
						// The compared text is a view of the cells and is not in the file, so an editor could not place it.
						textHunks: [],
					},
				}
			: {}),
	};
}
