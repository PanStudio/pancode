// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Bounded RFC-4180 CSV/TSV and GFM pipe-table diff analyzer.
 *
 * Aligns rows with Myers `Diff.diffArrays`, pairs adjacent del/add runs into
 * sparse `DiffTableCellChange` entries with word-level `PackedInlineSpans`,
 * and returns `null` (signaling fallback to `code`) when limits are exceeded
 * or when parsed headers+rows are equal despite `before !== after`.
 */

import * as Diff from "diff";
import type { DiffDocument, DiffSummary, DiffTableCellChange, DiffTableRow } from "../../core/views/diff-model.js";
import { capDiffLine, DIFF_TRUNCATION_MARKER } from "../../core/views/diff-rows.js";
import { computeWordSpans, createSpanBudget, redactLinePreserving, type SpanBudget } from "./budget.js";

const MAX_TABLE_ROWS = 2_000;
const MAX_TABLE_COLS = 100;
const TABLE_CONTEXT_ROWS = 3;
const MAX_EMITTED_TABLE_ROWS = 200;
const MAX_PAIRED_TABLE_ROWS_PER_HUNK = 40;
const MAX_INLINE_CELL_CHARS = 500;
const MAX_TABLE_DIFF_EDIT_LENGTH = 2_000;

interface ParsedTable {
	readonly headers: readonly string[];
	readonly rows: readonly (readonly string[])[];
}

function parseDelimitedTable(text: string, delimiter: "," | "\t"): ParsedTable | null {
	const allRows: string[][] = [];
	let currentRow: string[] = [];
	let field = "";
	let inQuotes = false;
	let i = 0;

	const pushField = (): boolean => {
		currentRow.push(field);
		field = "";
		return currentRow.length <= MAX_TABLE_COLS;
	};

	const pushRow = (): boolean => {
		allRows.push(currentRow);
		currentRow = [];
		return allRows.length <= MAX_TABLE_ROWS + 1;
	};

	while (i < text.length) {
		const ch = text[i] ?? "";
		if (inQuotes) {
			if (ch === '"') {
				if (text[i + 1] === '"') {
					field += '"';
					i += 2;
				} else {
					inQuotes = false;
					i += 1;
				}
			} else {
				field += ch;
				i += 1;
			}
			continue;
		}

		if (ch === '"' && field.length === 0) {
			inQuotes = true;
			i += 1;
		} else if (ch === delimiter) {
			if (!pushField()) return null;
			i += 1;
		} else if (ch === "\r" || ch === "\n") {
			if (ch === "\r" && text[i + 1] === "\n") i += 2;
			else i += 1;
			if (!pushField() || !pushRow()) return null;
		} else {
			field += ch;
			i += 1;
		}
	}

	if (inQuotes) return null;
	if (field.length > 0 || currentRow.length > 0) {
		if (!pushField() || !pushRow()) return null;
	}

	// Trim trailing completely empty row caused by final newline if any.
	while (allRows.length > 0) {
		const last = allRows[allRows.length - 1];
		if (last !== undefined && last.length === 1 && last[0] === "") {
			allRows.pop();
		} else {
			break;
		}
	}

	if (allRows.length === 0) return null;
	const headers = allRows[0] ?? [];
	const rows = allRows.slice(1);
	if (headers.length === 0 || headers.length > MAX_TABLE_COLS || rows.length > MAX_TABLE_ROWS) return null;
	return { headers, rows };
}

const GFM_SEPARATOR_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/u;

function splitPipeRow(line: string): string[] | null {
	const trimmed = line.trim();
	if (!trimmed.includes("|")) return null;
	const cells: string[] = [];
	let current = "";
	for (let i = 0; i < trimmed.length; i += 1) {
		const ch = trimmed[i] ?? "";
		if (ch === "\\" && trimmed[i + 1] === "|") {
			current += "|";
			i += 1;
		} else if (ch === "|") {
			cells.push(current.trim());
			current = "";
			if (cells.length > MAX_TABLE_COLS + 2) return null;
		} else {
			current += ch;
		}
	}
	cells.push(current.trim());
	if (trimmed.startsWith("|")) cells.shift();
	if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) cells.pop();
	if (cells.length === 0 || cells.length > MAX_TABLE_COLS) return null;
	return cells;
}

function parseMarkdownPipeTable(text: string): ParsedTable | null {
	const lines = text
		.split("\n")
		.map((l) => l.trimEnd())
		.filter((l) => l.trim().length > 0);
	if (lines.length < 2) return null;
	const headerLine = lines[0];
	const sepLine = lines[1];
	if (headerLine === undefined || sepLine === undefined || !GFM_SEPARATOR_RE.test(sepLine)) return null;
	const headers = splitPipeRow(headerLine);
	const sepCells = splitPipeRow(sepLine);
	if (headers === null || sepCells === null || headers.length !== sepCells.length) return null;

	const rows: string[][] = [];
	for (let i = 2; i < lines.length; i += 1) {
		if (rows.length >= MAX_TABLE_ROWS) return null;
		const cells = splitPipeRow(lines[i] ?? "");
		if (cells === null) return null;
		rows.push(cells);
	}
	return { headers, rows };
}

function tablesEqual(a: ParsedTable, b: ParsedTable): boolean {
	if (a.headers.length !== b.headers.length || a.rows.length !== b.rows.length) return false;
	for (let i = 0; i < a.headers.length; i += 1) {
		if (a.headers[i] !== b.headers[i]) return false;
	}
	for (let r = 0; r < a.rows.length; r += 1) {
		const ra = a.rows[r];
		const rb = b.rows[r];
		if (ra === undefined || rb === undefined || ra.length !== rb.length) return false;
		for (let c = 0; c < ra.length; c += 1) {
			if (ra[c] !== rb[c]) return false;
		}
	}
	return true;
}

function safeCell(raw: string): { text: string; safeForSpans: boolean } {
	const redacted = redactLinePreserving(raw);
	const capped = capDiffLine(redacted.text);
	return {
		text: capped,
		safeForSpans: !redacted.mutated && capped === redacted.text && capped.length <= MAX_INLINE_CELL_CHARS,
	};
}

function diffParsedTables(
	beforeTable: ParsedTable,
	afterTable: ParsedTable,
	spanBudget: SpanBudget,
	textDiffers = true,
): {
	headers: string[];
	rows: DiffTableRow[];
	summary: DiffSummary;
	truncated: boolean;
	truncationNote?: string;
} | null {
	const safeHeaders = afterTable.headers.map((h) => safeCell(h).text);
	const headerChanged =
		beforeTable.headers.length !== afterTable.headers.length ||
		beforeTable.headers.some((h, idx) => h !== afterTable.headers[idx]);

	const beforeKeys = beforeTable.rows.map((r) => JSON.stringify(r));
	const afterKeys = afterTable.rows.map((r) => JSON.stringify(r));
	const parts = Diff.diffArrays(beforeKeys, afterKeys, { maxEditLength: MAX_TABLE_DIFF_EDIT_LENGTH });
	if (parts === undefined) {
		return null;
	}

	const outRows: DiffTableRow[] = [];
	let truncated = false;
	let addedRows = 0;
	let removedRows = 0;
	let changedRows = 0;
	let changedCells = 0;

	const pushRow = (row: DiffTableRow): boolean => {
		if (outRows.length >= MAX_EMITTED_TABLE_ROWS) {
			truncated = true;
			return false;
		}
		outRows.push(row);
		return true;
	};

	// Record header changes as row 0 change when headers differ.
	if (headerChanged) {
		const maxCols = Math.max(beforeTable.headers.length, afterTable.headers.length);
		const changes: DiffTableCellChange[] = [];
		for (let c = 0; c < maxCols; c += 1) {
			const inBefore = c < beforeTable.headers.length;
			const inAfter = c < afterTable.headers.length;
			const bRaw = inBefore ? (beforeTable.headers[c] ?? "") : "";
			const aRaw = inAfter ? (afterTable.headers[c] ?? "") : "";
			if (inBefore && inAfter && bRaw === aRaw) continue;
			const b = inBefore ? safeCell(bRaw) : { text: "(missing)", safeForSpans: false };
			const a = inAfter ? safeCell(aRaw) : { text: "(missing)", safeForSpans: false };
			const spans =
				inBefore && inAfter && b.safeForSpans && a.safeForSpans
					? computeWordSpans(b.text, a.text, spanBudget, MAX_INLINE_CELL_CHARS)
					: {};
			changes.push({
				col: c,
				header: `header ${c + 1}`,
				before: b.text,
				after: a.text,
				...(spans.beforeSpans !== undefined ? { beforeSpans: spans.beforeSpans } : {}),
				...(spans.afterSpans !== undefined ? { afterSpans: spans.afterSpans } : {}),
			});
		}
		if (changes.length > 0) {
			changedRows += 1;
			changedCells += changes.length;
			pushRow({ kind: "change", oldRow: 0, newRow: 0, changes, note: "header changed" });
		}
	}

	let oldIdx = 0;
	let newIdx = 0;
	let lastWasChange = headerChanged;

	for (let i = 0; i < parts.length; i += 1) {
		const part = parts[i];
		if (part === undefined) continue;
		const count = part.value.length;

		if (part.removed || part.added) {
			const nextPart = parts[i + 1];
			if (part.removed && nextPart?.added) {
				const delCount = count;
				const addCount = nextPart.value.length;
				const pairCount = Math.min(delCount, addCount);

				for (let p = 0; p < pairCount; p += 1) {
					const bRow = beforeTable.rows[oldIdx + p] ?? [];
					const aRow = afterTable.rows[newIdx + p] ?? [];
					const maxCols = Math.max(bRow.length, aRow.length);
					const changes: DiffTableCellChange[] = [];
					const allowSpans = p < MAX_PAIRED_TABLE_ROWS_PER_HUNK;
					for (let c = 0; c < maxCols; c += 1) {
						const inBefore = c < bRow.length;
						const inAfter = c < aRow.length;
						const bRaw = inBefore ? (bRow[c] ?? "") : "";
						const aRaw = inAfter ? (aRow[c] ?? "") : "";
						if (inBefore && inAfter && bRaw === aRaw) continue;
						const b = inBefore ? safeCell(bRaw) : { text: "(missing)", safeForSpans: false };
						const a = inAfter ? safeCell(aRaw) : { text: "(missing)", safeForSpans: false };
						const header = safeHeaders[c];
						const spans =
							allowSpans && inBefore && inAfter && b.safeForSpans && a.safeForSpans
								? computeWordSpans(b.text, a.text, spanBudget, MAX_INLINE_CELL_CHARS)
								: {};
						changes.push({
							col: c,
							...(header !== undefined ? { header } : {}),
							before: b.text,
							after: a.text,
							...(spans.beforeSpans !== undefined ? { beforeSpans: spans.beforeSpans } : {}),
							...(spans.afterSpans !== undefined ? { afterSpans: spans.afterSpans } : {}),
						});
					}
					changedRows += 1;
					changedCells += changes.length;
					pushRow({
						kind: "change",
						oldRow: oldIdx + p + 1,
						newRow: newIdx + p + 1,
						changes,
					});
				}

				for (let d = pairCount; d < delCount; d += 1) {
					removedRows += 1;
					const bRow = beforeTable.rows[oldIdx + d] ?? [];
					pushRow({
						kind: "del",
						oldRow: oldIdx + d + 1,
						cells: bRow.map((cell) => safeCell(cell).text),
					});
				}
				for (let a = pairCount; a < addCount; a += 1) {
					addedRows += 1;
					const aRow = afterTable.rows[newIdx + a] ?? [];
					pushRow({
						kind: "add",
						newRow: newIdx + a + 1,
						cells: aRow.map((cell) => safeCell(cell).text),
					});
				}

				oldIdx += delCount;
				newIdx += addCount;
				i += 1;
				lastWasChange = true;
				continue;
			}

			if (part.removed) {
				for (let d = 0; d < count; d += 1) {
					removedRows += 1;
					const bRow = beforeTable.rows[oldIdx + d] ?? [];
					pushRow({
						kind: "del",
						oldRow: oldIdx + d + 1,
						cells: bRow.map((cell) => safeCell(cell).text),
					});
				}
				oldIdx += count;
			} else {
				for (let a = 0; a < count; a += 1) {
					addedRows += 1;
					const aRow = afterTable.rows[newIdx + a] ?? [];
					pushRow({
						kind: "add",
						newRow: newIdx + a + 1,
						cells: aRow.map((cell) => safeCell(cell).text),
					});
				}
				newIdx += count;
			}
			lastWasChange = true;
			continue;
		}

		// Unchanged rows with 3-row context window.
		const nextPart = parts[i + 1];
		const nextIsChange = Boolean(nextPart?.added || nextPart?.removed);
		if (lastWasChange || nextIsChange) {
			const leading = lastWasChange ? Math.min(count, TABLE_CONTEXT_ROWS) : 0;
			const trailing = nextIsChange ? Math.min(count - leading, TABLE_CONTEXT_ROWS) : 0;
			const skipped = count - leading - trailing;

			for (let k = 0; k < leading; k += 1) {
				const rowCells = afterTable.rows[newIdx + k] ?? [];
				pushRow({
					kind: "context",
					oldRow: oldIdx + k + 1,
					newRow: newIdx + k + 1,
					cells: rowCells.map((cell) => safeCell(cell).text),
				});
			}
			if (skipped > 0) {
				pushRow({ kind: "elision", note: `${skipped} unchanged rows` });
			}
			const tailOffset = count - trailing;
			for (let k = 0; k < trailing; k += 1) {
				const idx = tailOffset + k;
				const rowCells = afterTable.rows[newIdx + idx] ?? [];
				pushRow({
					kind: "context",
					oldRow: oldIdx + idx + 1,
					newRow: newIdx + idx + 1,
					cells: rowCells.map((cell) => safeCell(cell).text),
				});
			}
		}

		oldIdx += count;
		newIdx += count;
		lastWasChange = false;
	}

	// Lossless invariant: never return an empty diff or only empty-change rows when raw text differs.
	const hasVisibleChange = outRows.some(
		(row) =>
			row.kind === "add" ||
			row.kind === "del" ||
			(row.kind === "change" && row.changes !== undefined && row.changes.length > 0),
	);
	if (textDiffers && (outRows.length === 0 || !hasVisibleChange)) {
		return null;
	}

	const summary: DiffSummary = {
		addedLines: addedRows + changedRows,
		removedLines: removedRows + changedRows,
		...(addedRows > 0 ? { addedRows } : {}),
		...(removedRows > 0 ? { removedRows } : {}),
		...(changedRows > 0 ? { changedRows } : {}),
		...(changedCells > 0 ? { changedCells } : {}),
	};

	return {
		headers: safeHeaders,
		rows: outRows,
		summary,
		truncated,
		...(truncated ? { truncationNote: DIFF_TRUNCATION_MARKER } : {}),
	};
}

/**
 * Diff two inline GFM pipe tables (used by `prose.ts`).
 * Returns `null` when parsing fails, bounds are exceeded, or parsed tables are equal while `before !== after`.
 */
export function diffMarkdownTable(
	before: string,
	after: string,
	spanBudget: SpanBudget = createSpanBudget(),
): {
	headers: string[];
	rows: DiffTableRow[];
	summary: DiffSummary;
	truncated: boolean;
	truncationNote?: string;
} | null {
	const beforeTable = parseMarkdownPipeTable(before);
	const afterTable = parseMarkdownPipeTable(after);
	if (beforeTable === null || afterTable === null) return null;
	if (before !== after && tablesEqual(beforeTable, afterTable)) return null;
	return diffParsedTables(beforeTable, afterTable, spanBudget, before !== after);
}

/**
 * Diff two CSV or TSV documents into a `DiffDocument`.
 * Returns `null` when parsing fails, row/col limits are exceeded, or parsed headers+rows
 * are equal while `before !== after` (so caller falls back to `code` diff without losing edits).
 */
export function diffTable(
	before: string,
	after: string,
	format: "csv" | "tsv",
	options?: { filePath?: string; language?: string; spanBudget?: SpanBudget },
): DiffDocument | null {
	const delimiter = format === "tsv" ? "\t" : ",";
	const beforeTable = parseDelimitedTable(before, delimiter);
	const afterTable = parseDelimitedTable(after, delimiter);
	if (beforeTable === null || afterTable === null) return null;
	if (before !== after && tablesEqual(beforeTable, afterTable)) return null;

	const result = diffParsedTables(beforeTable, afterTable, options?.spanBudget ?? createSpanBudget(), before !== after);
	if (result === null) return null;
	return {
		version: 1,
		kind: "table",
		...(options?.filePath !== undefined ? { filePath: options.filePath } : {}),
		...(options?.language !== undefined ? { language: options.language } : {}),
		summary: result.summary,
		body: {
			kind: "table",
			format,
			headers: result.headers,
			rows: result.rows,
		},
		truncated: result.truncated,
		...(result.truncationNote !== undefined ? { truncationNote: result.truncationNote } : {}),
	};
}
