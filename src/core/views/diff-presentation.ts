// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pure presentation projection from `DiffDocument` to `DiffViewModel`.
 *
 * Pure and browser-safe (`rule22`): never mutates `doc`, value-imports only
 * within `src/core/views/**`, and takes `OutputStyle` as a type-only import.
 */

import type { OutputStyle } from "../defaults.js";
import {
	type DiffCodeRow,
	type DiffDocument,
	type DiffProseBlock,
	type DiffStructuredEntry,
	type DiffSummary,
	type DiffTableRow,
	type DiffViewModel,
	type DiffViewRow,
	decodeInlineSpans,
} from "./diff-model.js";

export interface ProjectDiffOptions {
	/** Maximum body rows emitted in standard/detailed modes. */
	readonly maxRows?: number;
	/** Context lines kept around changes in standard mode (default 2). */
	readonly standardContextLines?: number;
}

const DEFAULT_STANDARD_MAX_ROWS = 60;
const DEFAULT_DETAILED_MAX_ROWS = 400;
const DEFAULT_STANDARD_CONTEXT = 2;
const MAX_COMPACT_NEW_FILE_HEADLINE_CHARS = 120;

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
	return `${count} ${count === 1 ? singular : plural}`;
}

function capCompactHeadline(text: string, maxChars = MAX_COMPACT_NEW_FILE_HEADLINE_CHARS): string {
	const singleLine = text.replace(/[\r\n]+/gu, " ");
	if (singleLine.length <= maxChars) return singleLine;
	return `${singleLine.slice(0, Math.max(0, maxChars - 1))}…`;
}

function buildSemanticParts(doc: DiffDocument): string[] {
	const s: DiffSummary = doc.summary;
	const parts: string[] = [];
	if (doc.kind === "structured") {
		if ((s.addedKeys ?? 0) > 0) parts.push(`+${pluralize(s.addedKeys ?? 0, "key")}`);
		if ((s.removedKeys ?? 0) > 0) parts.push(`-${pluralize(s.removedKeys ?? 0, "key")}`);
		if ((s.changedKeys ?? 0) > 0) parts.push(`~${pluralize(s.changedKeys ?? 0, "key")}`);
		if ((s.movedKeys ?? 0) > 0) parts.push(`${pluralize(s.movedKeys ?? 0, "moved key")}`);
	} else if (doc.kind === "table") {
		if ((s.addedRows ?? 0) > 0) parts.push(`+${pluralize(s.addedRows ?? 0, "row")}`);
		if ((s.removedRows ?? 0) > 0) parts.push(`-${pluralize(s.removedRows ?? 0, "row")}`);
		if ((s.changedRows ?? 0) > 0) parts.push(`~${pluralize(s.changedRows ?? 0, "row")}`);
		if ((s.changedCells ?? 0) > 0) parts.push(pluralize(s.changedCells ?? 0, "cell"));
	} else if (doc.kind === "prose") {
		if ((s.changedParagraphs ?? 0) > 0) parts.push(pluralize(s.changedParagraphs ?? 0, "changed block"));
		if ((s.reflowedParagraphs ?? 0) > 0) parts.push(pluralize(s.reflowedParagraphs ?? 0, "reflowed paragraph"));
	}
	return parts;
}

function buildNewFileHeadline(doc: DiffDocument, style: OutputStyle): { headline: string; subline?: string } {
	const s: DiffSummary = doc.summary;
	let baseHeadline: string;
	if (s.binary) {
		baseHeadline = "new file · binary file";
	} else if (s.skippedReason !== undefined) {
		baseHeadline = `new file · ${s.skippedReason}`;
	} else if (doc.kind === "empty" && s.addedLines === 0 && s.removedLines === 0) {
		baseHeadline = "new file (empty)";
	} else {
		const parts = buildSemanticParts(doc);
		baseHeadline =
			parts.length > 0
				? `new file · ${parts.join(", ")} (+${s.addedLines})`
				: `new file · +${pluralize(s.addedLines, "line")}`;
	}

	if (style === "compact") {
		const withPath = doc.filePath !== undefined ? `${baseHeadline} · ${doc.filePath}` : baseHeadline;
		return { headline: capCompactHeadline(withPath) };
	}

	if (
		s.binary ||
		s.skippedReason !== undefined ||
		(doc.kind === "empty" && s.addedLines === 0 && s.removedLines === 0)
	) {
		return {
			headline: baseHeadline,
			...(doc.filePath !== undefined ? { subline: doc.filePath } : {}),
		};
	}

	const subParts: string[] = [];
	if (doc.filePath !== undefined) subParts.push(doc.filePath);
	if (doc.language !== undefined) subParts.push(doc.language);
	if ((s.movedBlocks ?? 0) > 0) subParts.push(pluralize(s.movedBlocks ?? 0, "moved block"));
	if (doc.truncated && doc.truncationNote !== undefined) subParts.push(doc.truncationNote);

	return {
		headline: baseHeadline,
		...(subParts.length > 0 ? { subline: subParts.join(" · ") } : {}),
	};
}

function buildHeadline(doc: DiffDocument, style: OutputStyle): { headline: string; subline?: string } {
	const s: DiffSummary = doc.summary;
	if (s.newFile === true) {
		return buildNewFileHeadline(doc, style);
	}
	if (s.binary) {
		return {
			headline: "Binary file differs",
			...(doc.filePath !== undefined ? { subline: doc.filePath } : {}),
		};
	}
	if (s.skippedReason !== undefined) {
		return {
			headline: s.skippedReason,
			...(doc.filePath !== undefined ? { subline: doc.filePath } : {}),
		};
	}
	if (doc.kind === "empty" && s.addedLines === 0 && s.removedLines === 0) {
		return {
			headline: "No changes",
			...(doc.filePath !== undefined ? { subline: doc.filePath } : {}),
		};
	}

	const parts = buildSemanticParts(doc);
	const lineStat = `+${s.addedLines} -${s.removedLines}`;
	const headline = parts.length > 0 ? `${parts.join(", ")} (${lineStat})` : `${lineStat} lines`;

	const subParts: string[] = [];
	if (doc.filePath !== undefined) subParts.push(doc.filePath);
	if (doc.language !== undefined) subParts.push(doc.language);
	if ((s.movedBlocks ?? 0) > 0) subParts.push(pluralize(s.movedBlocks ?? 0, "moved block"));
	if (doc.truncated && doc.truncationNote !== undefined) subParts.push(doc.truncationNote);

	return {
		headline,
		...(subParts.length > 0 ? { subline: subParts.join(" · ") } : {}),
	};
}

function formatCodeGutter(row: DiffCodeRow): string | undefined {
	if (row.kind === "elision") return undefined;
	if (row.kind === "del" || row.kind === "moved-out") {
		return row.oldLine !== undefined ? `-${row.oldLine}` : "-";
	}
	if (row.kind === "add" || row.kind === "moved-in") {
		return row.newLine !== undefined ? `+${row.newLine}` : "+";
	}
	const num = row.newLine ?? row.oldLine;
	return num !== undefined ? ` ${num}` : " ";
}

function isChangedCodeRow(row: DiffCodeRow): boolean {
	return row.kind !== "context" && row.kind !== "elision";
}

const UNCHANGED_LINE_NOTE_RE = /^(\d+)\s+unchanged\s+lines?(?:\s+hidden)?$/u;
const UNCHANGED_ROW_NOTE_RE = /^(\d+)\s+unchanged\s+rows?(?:\s+hidden)?$/u;

function parseElisionCount(note: string | undefined, unit: "line" | "row"): number | null {
	if (note === undefined) return null;
	const match = (unit === "line" ? UNCHANGED_LINE_NOTE_RE : UNCHANGED_ROW_NOTE_RE).exec(note.trim());
	if (match === null) return null;
	const parsed = Number.parseInt(match[1] ?? "", 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function buildCoalescedElisionNote(
	count: number,
	extraNotes: readonly string[],
	unit: "line" | "row",
): string | undefined {
	const parts: string[] = [];
	if (count > 0) {
		parts.push(pluralize(count, unit === "line" ? "unchanged line" : "unchanged row"));
	}
	parts.push(...extraNotes);
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

function foldCodeRowsForStandard(rows: readonly DiffCodeRow[], contextLines: number): DiffCodeRow[] {
	const keep = new Array<boolean>(rows.length).fill(false);
	for (let i = 0; i < rows.length; i += 1) {
		const row = rows[i];
		if (row === undefined) continue;
		if (isChangedCodeRow(row)) {
			const start = Math.max(0, i - contextLines);
			const end = Math.min(rows.length - 1, i + contextLines);
			for (let j = start; j <= end; j += 1) keep[j] = true;
		}
	}

	const out: DiffCodeRow[] = [];
	let pendingCount = 0;
	const pendingNotes: string[] = [];
	let hasPendingElision = false;
	const flushElision = (): void => {
		if (!hasPendingElision) return;
		const note = buildCoalescedElisionNote(pendingCount, pendingNotes, "line");
		out.push({
			kind: "elision",
			text: "...",
			...(note !== undefined ? { note } : {}),
		});
		pendingCount = 0;
		pendingNotes.length = 0;
		hasPendingElision = false;
	};

	for (let i = 0; i < rows.length; i += 1) {
		const row = rows[i];
		if (row === undefined) continue;
		if (row.kind === "elision") {
			hasPendingElision = true;
			const parsed = parseElisionCount(row.note, "line");
			if (parsed !== null) {
				pendingCount += parsed;
			} else if (row.note !== undefined && !pendingNotes.includes(row.note)) {
				pendingNotes.push(row.note);
			}
			continue;
		}
		if (keep[i]) {
			flushElision();
			out.push(row);
		} else {
			pendingCount += 1;
			hasPendingElision = true;
		}
	}
	flushElision();
	return out;
}

function mapCodeRowToView(row: DiffCodeRow, decodeSpans: boolean): DiffViewRow {
	const gutter = formatCodeGutter(row);
	const spans = decodeSpans && row.spans !== undefined ? decodeInlineSpans(row.spans) : undefined;
	return {
		kind: row.kind,
		...(gutter !== undefined ? { gutter } : {}),
		text: row.text,
		...(spans !== undefined && spans.length > 0 ? { spans } : {}),
		...(row.note !== undefined ? { note: row.note } : {}),
		...(row.lineCapped ? { lineCapped: true } : {}),
	};
}

function projectCodeRows(
	rows: readonly DiffCodeRow[],
	style: "standard" | "detailed",
	contextLines: number,
): DiffViewRow[] {
	const effective = style === "standard" ? foldCodeRowsForStandard(rows, contextLines) : rows;
	return effective.map((row) => mapCodeRowToView(row, true));
}

function projectStructuredEntries(
	entries: readonly DiffStructuredEntry[],
	style: "standard" | "detailed",
): DiffViewRow[] {
	const out: DiffViewRow[] = [];
	for (const entry of entries) {
		if (entry.kind === "add") {
			out.push({
				kind: "add",
				gutter: "+",
				keyPath: entry.path,
				text: `${entry.path}: ${entry.after ?? ""}`,
			});
		} else if (entry.kind === "del") {
			out.push({
				kind: "del",
				gutter: "-",
				keyPath: entry.path,
				text: `${entry.path}: ${entry.before ?? ""}`,
			});
		} else if (entry.kind === "move") {
			const from = entry.fromPath ?? "";
			out.push({
				kind: "moved-in",
				gutter: "~",
				keyPath: entry.path,
				text: `${from} -> ${entry.path}`,
				...(entry.after !== undefined ? { secondaryText: entry.after } : {}),
				note: `moved from ${from}`,
			});
		} else {
			const beforeSpans =
				style === "detailed" && entry.beforeSpans !== undefined ? decodeInlineSpans(entry.beforeSpans) : undefined;
			const afterSpans =
				style === "detailed" && entry.afterSpans !== undefined ? decodeInlineSpans(entry.afterSpans) : undefined;
			if (style === "standard") {
				out.push({
					kind: "change",
					gutter: "~",
					keyPath: entry.path,
					text: `${entry.path}: ${entry.before ?? ""} -> ${entry.after ?? ""}`,
				});
			} else {
				out.push({
					kind: "change",
					gutter: "~",
					keyPath: entry.path,
					text: entry.before ?? "",
					...(beforeSpans !== undefined && beforeSpans.length > 0 ? { spans: beforeSpans } : {}),
					secondaryText: entry.after ?? "",
					...(afterSpans !== undefined && afterSpans.length > 0 ? { secondarySpans: afterSpans } : {}),
				});
			}
		}
	}
	return out;
}

function formatTableCells(cells: readonly string[] | undefined): string {
	return cells === undefined ? "" : cells.join(" | ");
}

function projectTableRows(
	headers: readonly string[],
	rows: readonly DiffTableRow[],
	style: "standard" | "detailed",
	contextLines: number,
): DiffViewRow[] {
	const out: DiffViewRow[] = [];
	if (headers.length > 0) {
		out.push({
			kind: "header",
			text: headers.join(" | "),
		});
	}

	const keep = new Array<boolean>(rows.length).fill(style === "detailed");
	if (style === "standard") {
		for (let i = 0; i < rows.length; i += 1) {
			const row = rows[i];
			if (row !== undefined && row.kind !== "context" && row.kind !== "elision") {
				const start = Math.max(0, i - contextLines);
				const end = Math.min(rows.length - 1, i + contextLines);
				for (let j = start; j <= end; j += 1) keep[j] = true;
			}
		}
	}

	let pendingCount = 0;
	const pendingNotes: string[] = [];
	let hasPendingElision = false;
	const flushElision = (): void => {
		if (!hasPendingElision) return;
		const note = buildCoalescedElisionNote(pendingCount, pendingNotes, "row");
		out.push({
			kind: "elision",
			text: "...",
			...(note !== undefined ? { note } : {}),
		});
		pendingCount = 0;
		pendingNotes.length = 0;
		hasPendingElision = false;
	};

	for (let i = 0; i < rows.length; i += 1) {
		const row = rows[i];
		if (row === undefined) continue;
		if (row.kind === "elision") {
			hasPendingElision = true;
			const parsed = parseElisionCount(row.note, "row");
			if (parsed !== null) {
				pendingCount += parsed;
			} else if (row.note !== undefined && !pendingNotes.includes(row.note)) {
				pendingNotes.push(row.note);
			}
			continue;
		}
		if (!keep[i]) {
			pendingCount += 1;
			hasPendingElision = true;
			continue;
		}
		flushElision();
		if (row.kind === "context") {
			const num = row.newRow ?? row.oldRow;
			out.push({
				kind: "context",
				...(num !== undefined ? { gutter: ` ${num}` } : {}),
				text: formatTableCells(row.cells),
			});
		} else if (row.kind === "add") {
			out.push({
				kind: "add",
				gutter: row.newRow !== undefined ? `+${row.newRow}` : "+",
				text: formatTableCells(row.cells),
			});
		} else if (row.kind === "del") {
			out.push({
				kind: "del",
				gutter: row.oldRow !== undefined ? `-${row.oldRow}` : "-",
				text: formatTableCells(row.cells),
			});
		} else if (row.kind === "change") {
			const changes = row.changes ?? [];
			const rowNum = row.newRow ?? row.oldRow;
			if (style === "standard") {
				const summary = changes.map((c) => `${c.header ?? `col ${c.col + 1}`}: ${c.before} -> ${c.after}`).join("; ");
				out.push({
					kind: "change",
					gutter: rowNum !== undefined ? `~${rowNum}` : "~",
					text: summary,
				});
			} else {
				for (const c of changes) {
					const beforeSpans = c.beforeSpans !== undefined ? decodeInlineSpans(c.beforeSpans) : undefined;
					const afterSpans = c.afterSpans !== undefined ? decodeInlineSpans(c.afterSpans) : undefined;
					const colName = c.header ?? `col ${c.col + 1}`;
					out.push({
						kind: "change",
						gutter: rowNum !== undefined ? `~${rowNum}` : "~",
						keyPath: colName,
						text: c.before,
						...(beforeSpans !== undefined && beforeSpans.length > 0 ? { spans: beforeSpans } : {}),
						secondaryText: c.after,
						...(afterSpans !== undefined && afterSpans.length > 0 ? { secondarySpans: afterSpans } : {}),
					});
				}
			}
		}
	}
	flushElision();
	return out;
}

function projectProseBlocks(
	blocks: readonly DiffProseBlock[],
	style: "standard" | "detailed",
	contextLines: number,
): DiffViewRow[] {
	const out: DiffViewRow[] = [];
	let collapsedReflows = 0;

	const flushReflows = (): void => {
		if (collapsedReflows <= 0) return;
		out.push({
			kind: "notice",
			text: `${pluralize(collapsedReflows, "reflowed paragraph")} (no text change)`,
		});
		collapsedReflows = 0;
	};

	for (const block of blocks) {
		if (block.kind === "reflow-only" || block.change === "reflow-only") {
			if (style === "standard") {
				collapsedReflows += 1;
			} else {
				out.push({
					kind: "notice",
					...(block.newLine !== undefined ? { gutter: `~${block.newLine}` } : {}),
					text: block.text ?? "",
					note: block.note ?? "reflow-only (soft-wrap change)",
				});
			}
			continue;
		}

		flushReflows();

		if (block.kind === "elision") {
			out.push({
				kind: "elision",
				text: block.text ?? "...",
				...(block.note !== undefined ? { note: block.note } : {}),
			});
			continue;
		}

		if (block.kind === "context" || block.change === "unchanged") {
			if (style === "detailed" && block.text !== undefined) {
				out.push({
					kind: "context",
					...(block.newLine !== undefined ? { gutter: ` ${block.newLine}` } : {}),
					text: block.text,
				});
			}
			continue;
		}

		if (block.kind === "code-fence" && block.codeRows !== undefined) {
			out.push({
				kind: "header",
				text: `\`\`\`${block.language ?? ""}`,
			});
			out.push(...projectCodeRows(block.codeRows, style, contextLines));
			continue;
		}

		if (block.kind === "table" && block.tableRows !== undefined) {
			out.push(...projectTableRows(block.tableHeaders ?? [], block.tableRows, style, contextLines));
			continue;
		}

		if (block.change === "add") {
			out.push({
				kind: "add",
				gutter: block.newLine !== undefined ? `+${block.newLine}` : "+",
				text: block.after ?? block.text ?? "",
			});
		} else if (block.change === "del") {
			out.push({
				kind: "del",
				gutter: block.oldLine !== undefined ? `-${block.oldLine}` : "-",
				text: block.before ?? block.text ?? "",
			});
		} else if (block.change === "change") {
			const beforeSpans = block.beforeSpans !== undefined ? decodeInlineSpans(block.beforeSpans) : undefined;
			const afterSpans = block.afterSpans !== undefined ? decodeInlineSpans(block.afterSpans) : undefined;
			out.push({
				kind: "change",
				gutter: block.newLine !== undefined ? `~${block.newLine}` : "~",
				text: block.before ?? "",
				...(beforeSpans !== undefined && beforeSpans.length > 0 ? { spans: beforeSpans } : {}),
				secondaryText: block.after ?? "",
				...(afterSpans !== undefined && afterSpans.length > 0 ? { secondarySpans: afterSpans } : {}),
				...(block.note !== undefined ? { note: block.note } : {}),
			});
		}
	}

	flushReflows();
	return out;
}

function capViewRows(
	rows: readonly DiffViewRow[],
	maxRows: number,
	docTruncated: boolean,
	docTruncationNote: string | undefined,
): { rows: readonly DiffViewRow[]; truncated: boolean; truncationNote?: string } {
	if (rows.length <= maxRows) {
		return {
			rows,
			truncated: docTruncated,
			...(docTruncationNote !== undefined ? { truncationNote: docTruncationNote } : {}),
		};
	}
	if (maxRows <= 1) {
		const hidden = rows.length;
		const note = `… ${pluralize(hidden, "more row")} hidden`;
		return {
			rows: [{ kind: "elision", text: "...", note }],
			truncated: true,
			truncationNote: docTruncationNote ?? note,
		};
	}
	const kept = rows.slice(0, maxRows - 1);
	const hidden = rows.length - kept.length;
	const note = `… ${pluralize(hidden, "more row")} hidden`;
	const capped: DiffViewRow[] = [...kept, { kind: "elision", text: "...", note }];
	return {
		rows: capped,
		truncated: true,
		truncationNote: docTruncationNote ?? note,
	};
}

/**
 * Pure presentation projection from a `DiffDocument` to a `DiffViewModel`.
 * Never mutates `doc`; switching `style` changes presentation only.
 */
export function projectDiff(doc: DiffDocument, style: OutputStyle, options?: ProjectDiffOptions): DiffViewModel {
	const { headline, subline } = buildHeadline(doc, style);

	if (style === "compact") {
		return {
			style,
			kind: doc.kind,
			...(doc.filePath !== undefined ? { filePath: doc.filePath } : {}),
			...(doc.language !== undefined ? { language: doc.language } : {}),
			headline,
			...(subline !== undefined ? { subline } : {}),
			rows: [],
			truncated: doc.truncated,
			...(doc.truncationNote !== undefined ? { truncationNote: doc.truncationNote } : {}),
		};
	}

	const contextLines = options?.standardContextLines ?? DEFAULT_STANDARD_CONTEXT;
	const maxRows = options?.maxRows ?? (style === "standard" ? DEFAULT_STANDARD_MAX_ROWS : DEFAULT_DETAILED_MAX_ROWS);

	let rawRows: DiffViewRow[];
	switch (doc.body.kind) {
		case "code":
			rawRows = projectCodeRows(doc.body.rows, style, contextLines);
			break;
		case "structured":
			rawRows = projectStructuredEntries(doc.body.entries, style);
			break;
		case "table":
			rawRows = projectTableRows(doc.body.headers, doc.body.rows, style, contextLines);
			break;
		case "prose":
			rawRows = projectProseBlocks(doc.body.blocks, style, contextLines);
			break;
		case "fallback":
			if (doc.body.rows !== undefined && doc.body.rows.length > 0) {
				rawRows = projectCodeRows(doc.body.rows, style, contextLines);
			} else if (doc.body.message !== undefined) {
				rawRows = [{ kind: "notice", text: doc.body.message }];
			} else {
				rawRows = [];
			}
			break;
	}

	const capped = capViewRows(rawRows, maxRows, doc.truncated, doc.truncationNote);
	return {
		style,
		kind: doc.kind,
		...(doc.filePath !== undefined ? { filePath: doc.filePath } : {}),
		...(doc.language !== undefined ? { language: doc.language } : {}),
		headline,
		...(subline !== undefined ? { subline } : {}),
		rows: capped.rows,
		truncated: capped.truncated,
		...(capped.truncationNote !== undefined ? { truncationNote: capped.truncationNote } : {}),
	};
}
