// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared diff document contract and view model types.
 *
 * Pure and browser-safe (`rule22`): value-imports only within `src/core/views/**`,
 * takes types only from `src/**`, and imports no Node builtins or npm packages.
 */

import type { OutputStyle } from "../defaults.js";
import { DIFF_TRUNCATION_MARKER, parseReviewDiffRow, WIRE_TRUNCATION_SUFFIX } from "./diff-rows.js";

export type DiffContentKind = "code" | "prose" | "structured" | "table" | "binary" | "empty" | "text";

export type InlineSpanKind = "del" | "add" | "change";

export interface InlineSpan {
	readonly start: number;
	readonly end: number;
	readonly kind: InlineSpanKind;
}

/**
 * Compact flat array of `[start, end, kindCode, ...]` triples:
 * 0 = "del", 1 = "add", 2 = "change".
 */
export type PackedInlineSpans = readonly number[];

export interface DiffSummary {
	readonly addedLines: number;
	readonly removedLines: number;
	readonly firstChangedLine?: number;
	readonly movedBlocks?: number;
	readonly reflowedParagraphs?: number;
	readonly changedParagraphs?: number;
	readonly addedKeys?: number;
	readonly removedKeys?: number;
	readonly changedKeys?: number;
	readonly movedKeys?: number;
	readonly addedRows?: number;
	readonly removedRows?: number;
	readonly changedRows?: number;
	readonly changedCells?: number;
	readonly binary?: boolean;
	readonly skippedReason?: string;
	readonly newFile?: boolean;
}

export type DiffCodeRowKind = "context" | "add" | "del" | "elision" | "moved-out" | "moved-in";

export interface DiffCodeRow {
	readonly kind: DiffCodeRowKind;
	readonly oldLine?: number;
	readonly newLine?: number;
	readonly text: string;
	readonly spans?: PackedInlineSpans;
	readonly moveId?: number;
	readonly note?: string;
	readonly lineCapped?: boolean;
}

export interface DiffTableCellChange {
	readonly col: number;
	readonly header?: string;
	readonly before: string;
	readonly after: string;
	readonly beforeSpans?: PackedInlineSpans;
	readonly afterSpans?: PackedInlineSpans;
}

export type DiffTableRowKind = "context" | "add" | "del" | "change" | "elision";

export interface DiffTableRow {
	readonly kind: DiffTableRowKind;
	readonly oldRow?: number;
	readonly newRow?: number;
	readonly cells?: readonly string[];
	readonly changes?: readonly DiffTableCellChange[];
	readonly note?: string;
}

export type DiffProseBlockKind =
	| "heading"
	| "paragraph"
	| "reflow-only"
	| "code-fence"
	| "table"
	| "context"
	| "elision";

export interface DiffProseBlock {
	readonly kind: DiffProseBlockKind;
	readonly change: "unchanged" | "add" | "del" | "change" | "reflow-only";
	readonly oldLine?: number;
	readonly newLine?: number;
	readonly text?: string;
	readonly before?: string;
	readonly after?: string;
	readonly beforeSpans?: PackedInlineSpans;
	readonly afterSpans?: PackedInlineSpans;
	readonly language?: string;
	readonly codeRows?: readonly DiffCodeRow[];
	readonly tableHeaders?: readonly string[];
	readonly tableRows?: readonly DiffTableRow[];
	readonly note?: string;
}

export type DiffStructuredEntryKind = "add" | "del" | "change" | "move";

export interface DiffStructuredEntry {
	readonly kind: DiffStructuredEntryKind;
	readonly path: string;
	readonly fromPath?: string;
	readonly before?: string;
	readonly after?: string;
	readonly beforeSpans?: PackedInlineSpans;
	readonly afterSpans?: PackedInlineSpans;
}

export type DiffFallbackReason = "binary" | "too-large" | "empty" | "text";

export type DiffBody =
	| {
			readonly kind: "code";
			readonly language?: string;
			readonly rows: readonly DiffCodeRow[];
	  }
	| {
			readonly kind: "prose";
			readonly blocks: readonly DiffProseBlock[];
	  }
	| {
			readonly kind: "structured";
			readonly format: "json" | "jsonc" | "yaml" | "toml";
			readonly entries: readonly DiffStructuredEntry[];
	  }
	| {
			readonly kind: "table";
			readonly format: "csv" | "tsv" | "markdown";
			readonly headers: readonly string[];
			readonly rows: readonly DiffTableRow[];
	  }
	| {
			readonly kind: "fallback";
			readonly reason: DiffFallbackReason;
			readonly message?: string;
			readonly rows?: readonly DiffCodeRow[];
	  };

export interface DiffDocument {
	readonly version: 1;
	readonly kind: DiffContentKind;
	readonly filePath?: string;
	readonly language?: string;
	readonly summary: DiffSummary;
	readonly body: DiffBody;
	readonly truncated: boolean;
	readonly truncationNote?: string;
}

const ownDiffs = new WeakMap<DiffDocument, DiffDocument>();

/** `shared`, which hides secret values, with the document that shows them kept beside it in this process only. */
export function keepOwnDiff(shared: DiffDocument, own: DiffDocument): DiffDocument {
	ownDiffs.set(shared, own);
	return shared;
}

/** The document for the terminal of the person whose file it is. Nothing that leaves the process may read it. */
export function ownDiff(doc: DiffDocument): DiffDocument {
	return ownDiffs.get(doc) ?? doc;
}

export type DiffViewRowKind =
	| "context"
	| "add"
	| "del"
	| "change"
	| "moved-out"
	| "moved-in"
	| "elision"
	| "header"
	| "notice";

export interface DiffViewRow {
	readonly kind: DiffViewRowKind;
	readonly gutter?: string;
	readonly text: string;
	readonly spans?: readonly InlineSpan[];
	readonly secondaryText?: string;
	readonly secondarySpans?: readonly InlineSpan[];
	readonly keyPath?: string;
	readonly note?: string;
	readonly lineCapped?: boolean;
}

export interface DiffViewModel {
	readonly style: OutputStyle;
	readonly kind: DiffContentKind;
	readonly filePath?: string;
	readonly language?: string;
	readonly headline: string;
	readonly subline?: string;
	readonly rows: readonly DiffViewRow[];
	readonly truncated: boolean;
	readonly truncationNote?: string;
}

function spanKindToCode(kind: InlineSpanKind): number {
	if (kind === "del") return 0;
	if (kind === "add") return 1;
	return 2;
}

function codeToSpanKind(code: number): InlineSpanKind | null {
	if (code === 0) return "del";
	if (code === 1) return "add";
	if (code === 2) return "change";
	return null;
}

/** Pack inline spans into flat `[start, end, kindCode, ...]` triples. */
export function encodeInlineSpans(spans: readonly InlineSpan[]): PackedInlineSpans {
	const out: number[] = [];
	for (const span of spans) {
		if (!Number.isFinite(span.start) || !Number.isFinite(span.end) || span.start < 0 || span.end <= span.start) {
			continue;
		}
		out.push(Math.trunc(span.start), Math.trunc(span.end), spanKindToCode(span.kind));
	}
	return out;
}

/**
 * Unpack `[start, end, kindCode, ...]` triples defensively.
 * Ignores non-array inputs, non-number / non-finite elements, invalid ranges,
 * unknown kind codes, and incomplete trailing triples.
 */
export function decodeInlineSpans(packed: unknown): InlineSpan[] {
	if (!Array.isArray(packed)) return [];
	const out: InlineSpan[] = [];
	for (let i = 0; i + 2 < packed.length; i += 3) {
		const start = packed[i];
		const end = packed[i + 1];
		const code = packed[i + 2];
		if (
			typeof start !== "number" ||
			typeof end !== "number" ||
			typeof code !== "number" ||
			!Number.isFinite(start) ||
			!Number.isFinite(end) ||
			!Number.isFinite(code)
		) {
			continue;
		}
		const kind = codeToSpanKind(code);
		if (kind === null || start < 0 || end <= start) continue;
		out.push({ start: Math.trunc(start), end: Math.trunc(end), kind });
	}
	return out;
}

const UNIFIED_HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u;

/**
 * Parse a plain review-format or unified diff string into a `DiffDocument`
 * with `body: { kind: "fallback", reason: "text", rows }`.
 */
export function fromPlainTextDiff(diff: string, filePath?: string): DiffDocument {
	let truncated = false;
	let truncationNote: string | undefined;
	let source = diff;
	if (source.endsWith(WIRE_TRUNCATION_SUFFIX)) {
		truncated = true;
		truncationNote = WIRE_TRUNCATION_SUFFIX;
		source = source.slice(0, -WIRE_TRUNCATION_SUFFIX.length);
	}

	const rows: DiffCodeRow[] = [];
	let addedLines = 0;
	let removedLines = 0;
	let firstChangedLine: number | undefined;
	let inUnifiedHunk = false;
	let unifiedOldLine = 1;
	let unifiedNewLine = 1;

	const lines = source.length === 0 ? [] : source.split("\n");
	for (const line of lines) {
		if (line === DIFF_TRUNCATION_MARKER) {
			truncated = true;
			truncationNote = DIFF_TRUNCATION_MARKER;
			continue;
		}

		const hunkMatch = UNIFIED_HUNK_RE.exec(line);
		if (hunkMatch !== null) {
			inUnifiedHunk = true;
			unifiedOldLine = Number.parseInt(hunkMatch[1] ?? "1", 10);
			unifiedNewLine = Number.parseInt(hunkMatch[2] ?? "1", 10);
			if (rows.length > 0) {
				rows.push({ kind: "elision", text: "...", note: line });
			}
			continue;
		}

		if (!inUnifiedHunk) {
			if (line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("diff --git ")) {
				continue;
			}
			const reviewRow = parseReviewDiffRow(line);
			if (reviewRow !== null) {
				const trimmedNum = reviewRow.numberField.trim();
				const lineNum = trimmedNum.length > 0 ? Number.parseInt(trimmedNum, 10) : undefined;
				if (lineNum === undefined) {
					rows.push({ kind: "elision", text: reviewRow.text || "..." });
				} else if (reviewRow.sign === "+") {
					addedLines += 1;
					firstChangedLine ??= lineNum;
					rows.push({ kind: "add", newLine: lineNum, text: reviewRow.text });
				} else if (reviewRow.sign === "-") {
					removedLines += 1;
					firstChangedLine ??= lineNum;
					rows.push({ kind: "del", oldLine: lineNum, text: reviewRow.text });
				} else {
					rows.push({ kind: "context", oldLine: lineNum, newLine: lineNum, text: reviewRow.text });
				}
				continue;
			}
		}

		if (inUnifiedHunk) {
			if (line.startsWith("+")) {
				addedLines += 1;
				firstChangedLine ??= unifiedNewLine;
				rows.push({ kind: "add", newLine: unifiedNewLine, text: line.slice(1) });
				unifiedNewLine += 1;
				continue;
			}
			if (line.startsWith("-")) {
				removedLines += 1;
				firstChangedLine ??= unifiedOldLine;
				rows.push({ kind: "del", oldLine: unifiedOldLine, text: line.slice(1) });
				unifiedOldLine += 1;
				continue;
			}
			if (line.startsWith(" ")) {
				rows.push({
					kind: "context",
					oldLine: unifiedOldLine,
					newLine: unifiedNewLine,
					text: line.slice(1),
				});
				unifiedOldLine += 1;
				unifiedNewLine += 1;
				continue;
			}
			if (line.startsWith("\\ ")) {
				rows.push({ kind: "elision", text: line });
				continue;
			}
		}

		if (line.startsWith("+") && !line.startsWith("+++")) {
			addedLines += 1;
			rows.push({ kind: "add", text: line.slice(1) });
		} else if (line.startsWith("-") && !line.startsWith("---")) {
			removedLines += 1;
			rows.push({ kind: "del", text: line.slice(1) });
		} else if (line.length > 0) {
			rows.push({ kind: "context", text: line });
		}
	}

	return {
		version: 1,
		kind: "text",
		...(filePath !== undefined ? { filePath } : {}),
		summary: {
			addedLines,
			removedLines,
			...(firstChangedLine !== undefined ? { firstChangedLine } : {}),
		},
		body: {
			kind: "fallback",
			reason: "text",
			rows,
		},
		truncated,
		...(truncationNote !== undefined ? { truncationNote } : {}),
	};
}
