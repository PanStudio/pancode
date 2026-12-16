// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Bounded prose / Markdown diff analyzer.
 *
 * Splits prose into ATX headings, verbatim fenced code blocks, inline GFM
 * pipe-tables (delegated to `table.ts`), and blank-line paragraphs. Soft-wrap
 * normalization detects `reflow-only` paragraphs without ever dropping an edit
 * when `before !== after`.
 */

import * as Diff from "diff";
import type { DiffDocument, DiffProseBlock, DiffSummary } from "../../core/views/diff-model.js";
import { DIFF_TRUNCATION_MARKER } from "../../core/views/diff-rows.js";
import {
	computeWordSpans,
	createSpanBudget,
	redactLinePreserving,
	redactMultilinePemBlocks,
	type SpanBudget,
} from "./budget.js";
import { diffCodeLines } from "./code.js";
import { diffMarkdownTable } from "./table.js";

const MAX_PROSE_PARAGRAPH_DIFF_CHARS = 4_000;
const MAX_EMITTED_PROSE_BLOCKS = 160;
const PROSE_CONTEXT_BLOCKS = 1;
const MAX_PROSE_DIFF_EDIT_LENGTH = 2_000;

const FENCE_OPEN_RE = /^(\s*)(`{3,}|~{3,})([^\n]*)$/u;
const ATX_HEADING_RE = /^#{1,6}\s+.+$/u;
const GFM_SEPARATOR_RE = /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)*\|?\s*$/u;
const MAX_PIPE_TABLE_COLS = 100;

function splitPipeCells(line: string): string[] | null {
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
			if (cells.length > MAX_PIPE_TABLE_COLS + 2) return null;
		} else {
			current += ch;
		}
	}
	cells.push(current.trim());
	if (trimmed.startsWith("|")) cells.shift();
	if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) cells.pop();
	if (cells.length === 0 || cells.length > MAX_PIPE_TABLE_COLS) return null;
	return cells;
}

function isGfmTableStart(headerLine: string, sepLine: string | undefined): boolean {
	if (sepLine === undefined || !sepLine.includes("|") || !GFM_SEPARATOR_RE.test(sepLine)) return false;
	const headerCells = splitPipeCells(headerLine);
	const sepCells = splitPipeCells(sepLine);
	return headerCells !== null && sepCells !== null && headerCells.length === sepCells.length;
}

type ParsedBlockKind = "heading" | "paragraph" | "code-fence" | "table";

interface ParsedProseBlock {
	readonly kind: ParsedBlockKind;
	readonly startLine: number;
	readonly raw: string;
	readonly canonical: string;
	readonly lineCount: number;
	readonly language?: string;
}

function canonicalizeParagraph(raw: string): string {
	return raw
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.length > 0)
		.join(" ");
}

function splitProseBlocks(text: string): ParsedProseBlock[] {
	const lines = text.split("\n");
	const blocks: ParsedProseBlock[] = [];
	let i = 0;

	while (i < lines.length) {
		const line = lines[i] ?? "";
		if (line.trim().length === 0) {
			i += 1;
			continue;
		}

		// 1. Fenced code block (verbatim, never reflow-normalized).
		const fenceMatch = FENCE_OPEN_RE.exec(line);
		if (fenceMatch !== null) {
			const fence = fenceMatch[2] ?? "```";
			const fenceChar = fence[0] ?? "`";
			const fenceLen = fence.length;
			const lang = (fenceMatch[3] ?? "").trim();
			const startLine = i + 1;
			const bodyLines: string[] = [];
			i += 1;
			while (i < lines.length) {
				const cur = lines[i] ?? "";
				const trimmed = cur.trim();
				if (
					trimmed.length >= fenceLen &&
					trimmed[0] === fenceChar &&
					new RegExp(`^${fenceChar}{${fenceLen},}$`, "u").test(trimmed)
				) {
					i += 1;
					break;
				}
				bodyLines.push(cur);
				i += 1;
			}
			const raw = bodyLines.join("\n");
			blocks.push({
				kind: "code-fence",
				startLine,
				raw,
				canonical: `code-fence:${lang}\0${raw}`,
				lineCount: Math.max(1, bodyLines.length),
				...(lang.length > 0 ? { language: lang } : {}),
			});
			continue;
		}

		// 2. ATX heading.
		if (ATX_HEADING_RE.test(line)) {
			const canonical = line.trim();
			blocks.push({
				kind: "heading",
				startLine: i + 1,
				raw: line,
				canonical: `heading:${canonical}`,
				lineCount: 1,
			});
			i += 1;
			continue;
		}

		// 3. Inline GFM pipe-table (header line with `|` + separator line with `|` and matching column count).
		const nextLine = lines[i + 1];
		if (isGfmTableStart(line, nextLine) && nextLine !== undefined) {
			const startLine = i + 1;
			const tableLines: string[] = [line, nextLine];
			i += 2;
			while (i < lines.length) {
				const cur = lines[i] ?? "";
				if (cur.trim().length === 0 || !cur.includes("|")) break;
				tableLines.push(cur);
				i += 1;
			}
			const raw = tableLines.join("\n");
			blocks.push({
				kind: "table",
				startLine,
				raw,
				canonical: `table:${raw}`,
				lineCount: tableLines.length,
			});
			continue;
		}

		// 4. Blank-line separated paragraph (stops before blank line, heading, fence, or pipe-table).
		const startLine = i + 1;
		const paraLines: string[] = [line];
		i += 1;
		while (i < lines.length) {
			const cur = lines[i] ?? "";
			if (cur.trim().length === 0) break;
			if (FENCE_OPEN_RE.test(cur) || ATX_HEADING_RE.test(cur)) break;
			const peek = lines[i + 1];
			if (isGfmTableStart(cur, peek)) break;
			paraLines.push(cur);
			i += 1;
		}
		const raw = paraLines.join("\n");
		const canonicalText = canonicalizeParagraph(raw);
		blocks.push({
			kind: "paragraph",
			startLine,
			raw,
			canonical: `paragraph:${canonicalText}`,
			lineCount: paraLines.length,
		});
	}

	return blocks;
}

function capProseText(text: string): string {
	if (text.length <= MAX_PROSE_PARAGRAPH_DIFF_CHARS) return text;
	return `${text.slice(0, MAX_PROSE_PARAGRAPH_DIFF_CHARS)}… (+${text.length - MAX_PROSE_PARAGRAPH_DIFF_CHARS} chars)`;
}

function safeProseText(raw: string): { text: string; safeForSpans: boolean } {
	const redacted = redactLinePreserving(raw);
	const capped = capProseText(redacted.text);
	return {
		text: capped,
		safeForSpans: !redacted.mutated && capped === redacted.text,
	};
}

/**
 * Diff two prose / Markdown documents into a `DiffDocument`.
 * Returns `null` when no prose block difference is detected while `before !== after`
 * (e.g. blank-line-only edit) so caller falls back to `code` diff without losing edits.
 */
export function diffProse(
	before: string,
	after: string,
	options?: { filePath?: string; language?: string; spanBudget?: SpanBudget },
): DiffDocument | null {
	const safeBefore = redactMultilinePemBlocks(before);
	const safeAfter = redactMultilinePemBlocks(after);
	const spanBudget = options?.spanBudget ?? createSpanBudget();
	const beforeBlocks = splitProseBlocks(safeBefore);
	const afterBlocks = splitProseBlocks(safeAfter);

	const beforeKeys = beforeBlocks.map((b) => b.canonical);
	const afterKeys = afterBlocks.map((b) => b.canonical);
	const parts = Diff.diffArrays(beforeKeys, afterKeys, { maxEditLength: MAX_PROSE_DIFF_EDIT_LENGTH });
	if (parts === undefined) {
		return null;
	}

	const outBlocks: DiffProseBlock[] = [];
	let truncated = false;
	let truncationNote: string | undefined;
	let addedLines = 0;
	let removedLines = 0;
	let reflowedParagraphs = 0;
	let changedParagraphs = 0;
	let firstChangedLine: number | undefined;
	let sawAnyEdit = false;

	const pushBlock = (block: DiffProseBlock): boolean => {
		if (outBlocks.length >= MAX_EMITTED_PROSE_BLOCKS) {
			truncated = true;
			return false;
		}
		outBlocks.push(block);
		return true;
	};

	let oldIdx = 0;
	let newIdx = 0;
	let lastWasChange = false;

	for (let i = 0; i < parts.length; i += 1) {
		const part = parts[i];
		if (part === undefined) continue;
		const count = part.value.length;

		if (!part.added && !part.removed) {
			// Check each matched block for paragraph soft-wrap reflow (canonical equal, raw differs).
			const nextPart = parts[i + 1];
			const nextIsChange = Boolean(nextPart?.added || nextPart?.removed);
			let pendingUnchanged = 0;

			const flushUnchanged = (): void => {
				if (pendingUnchanged <= 0) return;
				pushBlock({
					kind: "elision",
					change: "unchanged",
					text: "...",
					note: `${pendingUnchanged} unchanged block${pendingUnchanged === 1 ? "" : "s"}`,
				});
				pendingUnchanged = 0;
			};

			for (let k = 0; k < count; k += 1) {
				const bBlock = beforeBlocks[oldIdx + k];
				const aBlock = afterBlocks[newIdx + k];
				if (bBlock === undefined || aBlock === undefined) continue;

				if (bBlock.kind === "paragraph" && bBlock.raw !== aBlock.raw) {
					flushUnchanged();
					sawAnyEdit = true;
					reflowedParagraphs += 1;
					addedLines += aBlock.lineCount;
					removedLines += bBlock.lineCount;
					firstChangedLine ??= aBlock.startLine;
					const canonical = safeProseText(canonicalizeParagraph(aBlock.raw)).text;
					pushBlock({
						kind: "reflow-only",
						change: "reflow-only",
						oldLine: bBlock.startLine,
						newLine: aBlock.startLine,
						text: canonical,
						note: "reflow-only (soft-wrap change)",
					});
					lastWasChange = true;
					continue;
				}

				const keepContext =
					(lastWasChange && k < PROSE_CONTEXT_BLOCKS) || (nextIsChange && k >= count - PROSE_CONTEXT_BLOCKS);
				if (keepContext) {
					flushUnchanged();
					const preview = safeProseText(aBlock.kind === "paragraph" ? canonicalizeParagraph(aBlock.raw) : aBlock.raw).text;
					pushBlock({
						kind: "context",
						change: "unchanged",
						oldLine: bBlock.startLine,
						newLine: aBlock.startLine,
						text: preview,
					});
				} else {
					pendingUnchanged += 1;
				}
			}
			flushUnchanged();
			oldIdx += count;
			newIdx += count;
			lastWasChange = false;
			continue;
		}

		// Paired removed + added blocks.
		const nextPart = parts[i + 1];
		if (part.removed && nextPart?.added) {
			const delCount = count;
			const addCount = nextPart.value.length;
			const pairCount = Math.min(delCount, addCount);

			for (let p = 0; p < pairCount; p += 1) {
				const bBlock = beforeBlocks[oldIdx + p];
				const aBlock = afterBlocks[newIdx + p];
				if (bBlock === undefined || aBlock === undefined) continue;
				sawAnyEdit = true;
				firstChangedLine ??= aBlock.startLine;

				if (bBlock.kind === "code-fence" && aBlock.kind === "code-fence") {
					const codeRes = diffCodeLines(bBlock.raw, aBlock.raw, spanBudget);
					addedLines += codeRes.summary.addedLines;
					removedLines += codeRes.summary.removedLines;
					changedParagraphs += 1;
					if (codeRes.truncated) {
						truncated = true;
						truncationNote ??= codeRes.truncationNote;
					}
					pushBlock({
						kind: "code-fence",
						change: "change",
						oldLine: bBlock.startLine,
						newLine: aBlock.startLine,
						...(aBlock.language !== undefined ? { language: aBlock.language } : {}),
						codeRows: codeRes.rows,
					});
				} else if (bBlock.kind === "table" && aBlock.kind === "table") {
					const tableRes = diffMarkdownTable(bBlock.raw, aBlock.raw, spanBudget);
					if (tableRes !== null) {
						addedLines += tableRes.summary.addedLines;
						removedLines += tableRes.summary.removedLines;
						changedParagraphs += 1;
						if (tableRes.truncated) {
							truncated = true;
							truncationNote ??= tableRes.truncationNote;
						}
						pushBlock({
							kind: "table",
							change: "change",
							oldLine: bBlock.startLine,
							newLine: aBlock.startLine,
							tableHeaders: tableRes.headers,
							tableRows: tableRes.rows,
						});
					} else {
						const codeRes = diffCodeLines(bBlock.raw, aBlock.raw, spanBudget);
						addedLines += codeRes.summary.addedLines;
						removedLines += codeRes.summary.removedLines;
						changedParagraphs += 1;
						if (codeRes.truncated) {
							truncated = true;
							truncationNote ??= codeRes.truncationNote;
						}
						pushBlock({
							kind: "code-fence",
							change: "change",
							oldLine: bBlock.startLine,
							newLine: aBlock.startLine,
							language: "markdown",
							codeRows: codeRes.rows,
						});
					}
				} else if (bBlock.kind === aBlock.kind && (bBlock.kind === "paragraph" || bBlock.kind === "heading")) {
					const bCanon = bBlock.kind === "paragraph" ? canonicalizeParagraph(bBlock.raw) : bBlock.raw.trim();
					const aCanon = aBlock.kind === "paragraph" ? canonicalizeParagraph(aBlock.raw) : aBlock.raw.trim();
					addedLines += aBlock.lineCount;
					removedLines += bBlock.lineCount;

					if (bCanon === aCanon) {
						reflowedParagraphs += 1;
						pushBlock({
							kind: "reflow-only",
							change: "reflow-only",
							oldLine: bBlock.startLine,
							newLine: aBlock.startLine,
							text: safeProseText(aCanon).text,
							note: "reflow-only (soft-wrap change)",
						});
					} else {
						changedParagraphs += 1;
						const bSafe = safeProseText(bCanon);
						const aSafe = safeProseText(aCanon);
						const withinGuard =
							bCanon.length <= MAX_PROSE_PARAGRAPH_DIFF_CHARS && aCanon.length <= MAX_PROSE_PARAGRAPH_DIFF_CHARS;
						const spans =
							withinGuard && bSafe.safeForSpans && aSafe.safeForSpans
								? computeWordSpans(bSafe.text, aSafe.text, spanBudget, MAX_PROSE_PARAGRAPH_DIFF_CHARS)
								: {};
						pushBlock({
							kind: bBlock.kind,
							change: "change",
							oldLine: bBlock.startLine,
							newLine: aBlock.startLine,
							before: bSafe.text,
							after: aSafe.text,
							...(spans.beforeSpans !== undefined ? { beforeSpans: spans.beforeSpans } : {}),
							...(spans.afterSpans !== undefined ? { afterSpans: spans.afterSpans } : {}),
						});
					}
				} else {
					// Mismatched block kinds: emit del then add.
					removedLines += bBlock.lineCount;
					addedLines += aBlock.lineCount;
					changedParagraphs += 1;
					pushBlock({
						kind: bBlock.kind,
						change: "del",
						oldLine: bBlock.startLine,
						before: safeProseText(bBlock.kind === "paragraph" ? canonicalizeParagraph(bBlock.raw) : bBlock.raw).text,
					});
					pushBlock({
						kind: aBlock.kind,
						change: "add",
						newLine: aBlock.startLine,
						after: safeProseText(aBlock.kind === "paragraph" ? canonicalizeParagraph(aBlock.raw) : aBlock.raw).text,
					});
				}
			}

			for (let d = pairCount; d < delCount; d += 1) {
				const bBlock = beforeBlocks[oldIdx + d];
				if (bBlock === undefined) continue;
				sawAnyEdit = true;
				removedLines += bBlock.lineCount;
				changedParagraphs += 1;
				firstChangedLine ??= bBlock.startLine;
				pushBlock({
					kind: bBlock.kind,
					change: "del",
					oldLine: bBlock.startLine,
					before: safeProseText(bBlock.kind === "paragraph" ? canonicalizeParagraph(bBlock.raw) : bBlock.raw).text,
				});
			}

			for (let a = pairCount; a < addCount; a += 1) {
				const aBlock = afterBlocks[newIdx + a];
				if (aBlock === undefined) continue;
				sawAnyEdit = true;
				addedLines += aBlock.lineCount;
				changedParagraphs += 1;
				firstChangedLine ??= aBlock.startLine;
				pushBlock({
					kind: aBlock.kind,
					change: "add",
					newLine: aBlock.startLine,
					after: safeProseText(aBlock.kind === "paragraph" ? canonicalizeParagraph(aBlock.raw) : aBlock.raw).text,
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
				const bBlock = beforeBlocks[oldIdx + d];
				if (bBlock === undefined) continue;
				sawAnyEdit = true;
				removedLines += bBlock.lineCount;
				changedParagraphs += 1;
				firstChangedLine ??= bBlock.startLine;
				pushBlock({
					kind: bBlock.kind,
					change: "del",
					oldLine: bBlock.startLine,
					before: safeProseText(bBlock.kind === "paragraph" ? canonicalizeParagraph(bBlock.raw) : bBlock.raw).text,
				});
			}
			oldIdx += count;
		} else {
			for (let a = 0; a < count; a += 1) {
				const aBlock = afterBlocks[newIdx + a];
				if (aBlock === undefined) continue;
				sawAnyEdit = true;
				addedLines += aBlock.lineCount;
				changedParagraphs += 1;
				firstChangedLine ??= aBlock.startLine;
				pushBlock({
					kind: aBlock.kind,
					change: "add",
					newLine: aBlock.startLine,
					after: safeProseText(aBlock.kind === "paragraph" ? canonicalizeParagraph(aBlock.raw) : aBlock.raw).text,
				});
			}
			newIdx += count;
		}
		lastWasChange = true;
	}

	// No lost edits: if raw text changed (e.g. blank lines only) but no block changed, fall back to code diff.
	if (safeBefore !== safeAfter && !sawAnyEdit) {
		return null;
	}

	const summary: DiffSummary = {
		addedLines,
		removedLines,
		...(firstChangedLine !== undefined ? { firstChangedLine } : {}),
		...(reflowedParagraphs > 0 ? { reflowedParagraphs } : {}),
		...(changedParagraphs > 0 ? { changedParagraphs } : {}),
	};

	return {
		version: 1,
		kind: "prose",
		...(options?.filePath !== undefined ? { filePath: options.filePath } : {}),
		...(options?.language !== undefined ? { language: options.language } : {}),
		summary,
		body: {
			kind: "prose",
			blocks: outBlocks,
		},
		truncated,
		...(truncated ? { truncationNote: truncationNote ?? DIFF_TRUNCATION_MARKER } : {}),
	};
}
