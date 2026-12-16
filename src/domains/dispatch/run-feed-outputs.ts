// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Per-run sidecar for rich worker tool outputs: structured diffs and bounded
 * command output previews (`<stateDir>/runs/<runId>/feed-outputs.jsonl`).
 *
 * Kept separate from `feed.jsonl` and `telemetry/runs/<runId>/journal.jsonl` so
 * existing feed/telemetry schemas and size budgets stay untouched. Every write
 * is best-effort and redacted before truncation (#446).
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { makeDirectorySync } from "../../core/make-directory.js";
import { isRecord } from "../../core/type-guards.js";
import type {
	DiffBody,
	DiffCodeRow,
	DiffCodeRowKind,
	DiffContentKind,
	DiffDocument,
	DiffFallbackReason,
	DiffProseBlock,
	DiffProseBlockKind,
	DiffStructuredEntry,
	DiffStructuredEntryKind,
	DiffSummary,
	DiffTableCellChange,
	DiffTableRow,
	DiffTableRowKind,
	PackedInlineSpans,
} from "../../core/views/diff-model.js";
import { pancodeStateDir, stateRootRemoved } from "../../core/xdg.js";
import { createRedactionTally, redactSecretsDeep, redactSecretsText } from "../../lib/secrets/redact.js";
import { utf8Prefix, utf8Suffix } from "../../tools/truncate-utf8.js";
import type { RunFeedOutputEntry, WorkerCommandOutputPreview } from "./run-event-journal.js";
import { runFeedPath } from "./run-feed.js";
import { isSafeRunId } from "./run-id.js";

const RUN_FEED_OUTPUTS_VERSION = 1;
const RUN_FEED_OUTPUTS_FILE = "feed-outputs.jsonl";
/** Per-run sidecar cap; past this, rich outputs stop appending without touching `feed.jsonl`. */
const RUN_FEED_OUTPUTS_CAP_BYTES = 2 * 1024 * 1024;
/** Default tail read budget for `readRunFeedOutputs`. */
const RUN_FEED_OUTPUTS_READ_TAIL_BYTES = 512 * 1024;
/** Per-entry diff document serialized byte cap. */
const FEED_DIFF_DOC_MAX_BYTES = 32 * 1024;
/** Per-entry command output preview byte cap (4 KiB head + marker + remaining tail within 16 KiB). */
const FEED_OUTPUT_PREVIEW_MAX_BYTES = 16 * 1024;
const FEED_OUTPUT_PREVIEW_MARKER = "\n… (truncated) …\n";
const FEED_OUTPUT_PREVIEW_MARKER_BYTES = Buffer.byteLength(FEED_OUTPUT_PREVIEW_MARKER, "utf8");
const FEED_OUTPUT_PREVIEW_HEAD_BYTES = 4 * 1024;
const FEED_OUTPUT_PREVIEW_TAIL_BYTES =
	FEED_OUTPUT_PREVIEW_MAX_BYTES - FEED_OUTPUT_PREVIEW_HEAD_BYTES - FEED_OUTPUT_PREVIEW_MARKER_BYTES;

const DIFF_TOOLS: ReadonlySet<string> = new Set(["edit", "write", "artifact"]);
const OUTPUT_TOOLS: ReadonlySet<string> = new Set(["bash", "run_script", "verify"]);

const DIFF_CONTENT_KINDS: ReadonlySet<string> = new Set([
	"code",
	"prose",
	"structured",
	"table",
	"binary",
	"empty",
	"text",
]);
const DIFF_CODE_ROW_KINDS: ReadonlySet<string> = new Set(["context", "add", "del", "elision", "moved-out", "moved-in"]);
const DIFF_TABLE_ROW_KINDS: ReadonlySet<string> = new Set(["context", "add", "del", "change", "elision"]);
const DIFF_PROSE_BLOCK_KINDS: ReadonlySet<string> = new Set([
	"heading",
	"paragraph",
	"reflow-only",
	"code-fence",
	"table",
	"context",
	"elision",
]);
const DIFF_PROSE_CHANGES: ReadonlySet<string> = new Set(["unchanged", "add", "del", "change", "reflow-only"]);
const DIFF_STRUCTURED_ENTRY_KINDS: ReadonlySet<string> = new Set(["add", "del", "change", "move"]);
const DIFF_STRUCTURED_FORMATS: ReadonlySet<string> = new Set(["json", "jsonc", "yaml", "toml"]);
const DIFF_TABLE_FORMATS: ReadonlySet<string> = new Set(["csv", "tsv", "markdown"]);
const DIFF_FALLBACK_REASONS: ReadonlySet<string> = new Set(["binary", "too-large", "empty", "text"]);

const APPEND_FLAGS = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW;
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW;

function runFeedOutputsPath(runId: string, stateDir: string = pancodeStateDir()): string {
	return join(dirname(runFeedPath(runId, stateDir)), RUN_FEED_OUTPUTS_FILE);
}

/** The run directory and its parent must be real directories, never symlinks. */
function directoryIsPlain(path: string): boolean {
	try {
		const stat = lstatSync(path, { throwIfNoEntry: false });
		return stat === undefined || (stat.isDirectory() && !stat.isSymbolicLink());
	} catch {
		return false;
	}
}

// ---------------------------------------------------------------------------
// Structural validation (shared by extract and read)
// ---------------------------------------------------------------------------

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function parsePackedSpans(value: unknown): PackedInlineSpans | undefined {
	if (!Array.isArray(value)) return undefined;
	const out: number[] = [];
	for (const item of value) {
		if (!isFiniteNumber(item)) return undefined;
		out.push(item);
	}
	return out;
}

function parseStringArray(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const out: string[] = [];
	for (const item of value) {
		if (typeof item !== "string") return undefined;
		out.push(item);
	}
	return out;
}

function parseDiffSummary(value: unknown): DiffSummary | undefined {
	if (!isRecord(value)) return undefined;
	if (!isFiniteNumber(value.addedLines) || !isFiniteNumber(value.removedLines)) return undefined;
	return {
		addedLines: value.addedLines,
		removedLines: value.removedLines,
		...(isFiniteNumber(value.firstChangedLine) ? { firstChangedLine: value.firstChangedLine } : {}),
		...(isFiniteNumber(value.movedBlocks) ? { movedBlocks: value.movedBlocks } : {}),
		...(isFiniteNumber(value.reflowedParagraphs) ? { reflowedParagraphs: value.reflowedParagraphs } : {}),
		...(isFiniteNumber(value.changedParagraphs) ? { changedParagraphs: value.changedParagraphs } : {}),
		...(isFiniteNumber(value.addedKeys) ? { addedKeys: value.addedKeys } : {}),
		...(isFiniteNumber(value.removedKeys) ? { removedKeys: value.removedKeys } : {}),
		...(isFiniteNumber(value.changedKeys) ? { changedKeys: value.changedKeys } : {}),
		...(isFiniteNumber(value.movedKeys) ? { movedKeys: value.movedKeys } : {}),
		...(isFiniteNumber(value.addedRows) ? { addedRows: value.addedRows } : {}),
		...(isFiniteNumber(value.removedRows) ? { removedRows: value.removedRows } : {}),
		...(isFiniteNumber(value.changedRows) ? { changedRows: value.changedRows } : {}),
		...(isFiniteNumber(value.changedCells) ? { changedCells: value.changedCells } : {}),
		...(typeof value.binary === "boolean" ? { binary: value.binary } : {}),
		...(typeof value.skippedReason === "string" ? { skippedReason: value.skippedReason } : {}),
		...(typeof value.newFile === "boolean" ? { newFile: value.newFile } : {}),
	};
}

function parseDiffCodeRow(value: unknown): DiffCodeRow | undefined {
	if (!isRecord(value)) return undefined;
	if (typeof value.kind !== "string" || !DIFF_CODE_ROW_KINDS.has(value.kind)) return undefined;
	if (typeof value.text !== "string") return undefined;
	const spans = parsePackedSpans(value.spans);
	return {
		kind: value.kind as DiffCodeRowKind,
		text: value.text,
		...(isFiniteNumber(value.oldLine) ? { oldLine: value.oldLine } : {}),
		...(isFiniteNumber(value.newLine) ? { newLine: value.newLine } : {}),
		...(spans !== undefined ? { spans } : {}),
		...(isFiniteNumber(value.moveId) ? { moveId: value.moveId } : {}),
		...(typeof value.note === "string" ? { note: value.note } : {}),
		...(typeof value.lineCapped === "boolean" ? { lineCapped: value.lineCapped } : {}),
	};
}

function parseDiffCodeRows(value: unknown): DiffCodeRow[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const rows: DiffCodeRow[] = [];
	for (const item of value) {
		const row = parseDiffCodeRow(item);
		if (row === undefined) return undefined;
		rows.push(row);
	}
	return rows;
}

function parseDiffTableCellChange(value: unknown): DiffTableCellChange | undefined {
	if (!isRecord(value)) return undefined;
	if (!isFiniteNumber(value.col) || typeof value.before !== "string" || typeof value.after !== "string") {
		return undefined;
	}
	const beforeSpans = parsePackedSpans(value.beforeSpans);
	const afterSpans = parsePackedSpans(value.afterSpans);
	return {
		col: value.col,
		before: value.before,
		after: value.after,
		...(typeof value.header === "string" ? { header: value.header } : {}),
		...(beforeSpans !== undefined ? { beforeSpans } : {}),
		...(afterSpans !== undefined ? { afterSpans } : {}),
	};
}

function parseDiffTableRow(value: unknown): DiffTableRow | undefined {
	if (!isRecord(value)) return undefined;
	if (typeof value.kind !== "string" || !DIFF_TABLE_ROW_KINDS.has(value.kind)) return undefined;
	const cells = value.cells !== undefined ? parseStringArray(value.cells) : undefined;
	if (value.cells !== undefined && cells === undefined) return undefined;
	let changes: DiffTableCellChange[] | undefined;
	if (value.changes !== undefined) {
		if (!Array.isArray(value.changes)) return undefined;
		changes = [];
		for (const item of value.changes) {
			const parsed = parseDiffTableCellChange(item);
			if (parsed === undefined) return undefined;
			changes.push(parsed);
		}
	}
	return {
		kind: value.kind as DiffTableRowKind,
		...(isFiniteNumber(value.oldRow) ? { oldRow: value.oldRow } : {}),
		...(isFiniteNumber(value.newRow) ? { newRow: value.newRow } : {}),
		...(cells !== undefined ? { cells } : {}),
		...(changes !== undefined ? { changes } : {}),
		...(typeof value.note === "string" ? { note: value.note } : {}),
	};
}

function parseDiffTableRows(value: unknown): DiffTableRow[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const rows: DiffTableRow[] = [];
	for (const item of value) {
		const row = parseDiffTableRow(item);
		if (row === undefined) return undefined;
		rows.push(row);
	}
	return rows;
}

function parseDiffProseBlock(value: unknown): DiffProseBlock | undefined {
	if (!isRecord(value)) return undefined;
	if (typeof value.kind !== "string" || !DIFF_PROSE_BLOCK_KINDS.has(value.kind)) return undefined;
	if (typeof value.change !== "string" || !DIFF_PROSE_CHANGES.has(value.change)) return undefined;
	const beforeSpans = parsePackedSpans(value.beforeSpans);
	const afterSpans = parsePackedSpans(value.afterSpans);
	const codeRows = value.codeRows !== undefined ? parseDiffCodeRows(value.codeRows) : undefined;
	if (value.codeRows !== undefined && codeRows === undefined) return undefined;
	const tableHeaders = value.tableHeaders !== undefined ? parseStringArray(value.tableHeaders) : undefined;
	if (value.tableHeaders !== undefined && tableHeaders === undefined) return undefined;
	const tableRows = value.tableRows !== undefined ? parseDiffTableRows(value.tableRows) : undefined;
	if (value.tableRows !== undefined && tableRows === undefined) return undefined;
	return {
		kind: value.kind as DiffProseBlockKind,
		change: value.change as DiffProseBlock["change"],
		...(isFiniteNumber(value.oldLine) ? { oldLine: value.oldLine } : {}),
		...(isFiniteNumber(value.newLine) ? { newLine: value.newLine } : {}),
		...(typeof value.text === "string" ? { text: value.text } : {}),
		...(typeof value.before === "string" ? { before: value.before } : {}),
		...(typeof value.after === "string" ? { after: value.after } : {}),
		...(beforeSpans !== undefined ? { beforeSpans } : {}),
		...(afterSpans !== undefined ? { afterSpans } : {}),
		...(typeof value.language === "string" ? { language: value.language } : {}),
		...(codeRows !== undefined ? { codeRows } : {}),
		...(tableHeaders !== undefined ? { tableHeaders } : {}),
		...(tableRows !== undefined ? { tableRows } : {}),
		...(typeof value.note === "string" ? { note: value.note } : {}),
	};
}

function parseDiffStructuredEntry(value: unknown): DiffStructuredEntry | undefined {
	if (!isRecord(value)) return undefined;
	if (typeof value.kind !== "string" || !DIFF_STRUCTURED_ENTRY_KINDS.has(value.kind)) return undefined;
	if (typeof value.path !== "string") return undefined;
	const beforeSpans = parsePackedSpans(value.beforeSpans);
	const afterSpans = parsePackedSpans(value.afterSpans);
	return {
		kind: value.kind as DiffStructuredEntryKind,
		path: value.path,
		...(typeof value.fromPath === "string" ? { fromPath: value.fromPath } : {}),
		...(typeof value.before === "string" ? { before: value.before } : {}),
		...(typeof value.after === "string" ? { after: value.after } : {}),
		...(beforeSpans !== undefined ? { beforeSpans } : {}),
		...(afterSpans !== undefined ? { afterSpans } : {}),
	};
}

function parseDiffBody(value: unknown): DiffBody | undefined {
	if (!isRecord(value) || typeof value.kind !== "string") return undefined;
	switch (value.kind) {
		case "code": {
			const rows = parseDiffCodeRows(value.rows);
			if (rows === undefined) return undefined;
			return {
				kind: "code",
				rows,
				...(typeof value.language === "string" ? { language: value.language } : {}),
			};
		}
		case "prose": {
			if (!Array.isArray(value.blocks)) return undefined;
			const blocks: DiffProseBlock[] = [];
			for (const item of value.blocks) {
				const block = parseDiffProseBlock(item);
				if (block === undefined) return undefined;
				blocks.push(block);
			}
			return { kind: "prose", blocks };
		}
		case "structured": {
			if (typeof value.format !== "string" || !DIFF_STRUCTURED_FORMATS.has(value.format)) return undefined;
			if (!Array.isArray(value.entries)) return undefined;
			const entries: DiffStructuredEntry[] = [];
			for (const item of value.entries) {
				const entry = parseDiffStructuredEntry(item);
				if (entry === undefined) return undefined;
				entries.push(entry);
			}
			return { kind: "structured", format: value.format as "json" | "jsonc" | "yaml" | "toml", entries };
		}
		case "table": {
			if (typeof value.format !== "string" || !DIFF_TABLE_FORMATS.has(value.format)) return undefined;
			const headers = parseStringArray(value.headers);
			const rows = parseDiffTableRows(value.rows);
			if (headers === undefined || rows === undefined) return undefined;
			return { kind: "table", format: value.format as "csv" | "tsv" | "markdown", headers, rows };
		}
		case "fallback": {
			if (typeof value.reason !== "string" || !DIFF_FALLBACK_REASONS.has(value.reason)) return undefined;
			if (value.message !== undefined && typeof value.message !== "string") return undefined;
			const rows = value.rows !== undefined ? parseDiffCodeRows(value.rows) : undefined;
			if (value.rows !== undefined && rows === undefined) return undefined;
			return {
				kind: "fallback",
				reason: value.reason as DiffFallbackReason,
				...(typeof value.message === "string" ? { message: value.message } : {}),
				...(rows !== undefined ? { rows } : {}),
			};
		}
		default:
			return undefined;
	}
}

function parseDiffDocument(value: unknown): DiffDocument | undefined {
	if (!isRecord(value) || value.version !== 1) return undefined;
	if (typeof value.kind !== "string" || !DIFF_CONTENT_KINDS.has(value.kind)) return undefined;
	const summary = parseDiffSummary(value.summary);
	if (summary === undefined) return undefined;
	const body = parseDiffBody(value.body);
	if (body === undefined) return undefined;
	if (typeof value.truncated !== "boolean") return undefined;
	return {
		version: 1,
		kind: value.kind as DiffContentKind,
		summary,
		body,
		truncated: value.truncated,
		...(typeof value.filePath === "string" ? { filePath: value.filePath } : {}),
		...(typeof value.language === "string" ? { language: value.language } : {}),
		...(typeof value.truncationNote === "string" ? { truncationNote: value.truncationNote } : {}),
	};
}

function parseOutputPreview(value: unknown): WorkerCommandOutputPreview | undefined {
	if (!isRecord(value)) return undefined;
	if (typeof value.text !== "string") return undefined;
	if (typeof value.truncated !== "boolean") return undefined;
	if (!isFiniteNumber(value.totalBytes) || value.totalBytes < 0) return undefined;
	return {
		text: value.text,
		truncated: value.truncated,
		totalBytes: value.totalBytes,
		...(value.isError === true ? { isError: true } : {}),
	};
}

// ---------------------------------------------------------------------------
// Redaction (before truncation, #446) and size bounding
// ---------------------------------------------------------------------------

function redactCodeRow(row: DiffCodeRow): DiffCodeRow {
	const tally = createRedactionTally();
	const text = redactSecretsText(row.text, tally);
	const note = row.note !== undefined ? redactSecretsText(row.note, tally) : undefined;
	return {
		kind: row.kind,
		text,
		...(row.oldLine !== undefined ? { oldLine: row.oldLine } : {}),
		...(row.newLine !== undefined ? { newLine: row.newLine } : {}),
		...(tally.count === 0 && row.spans !== undefined ? { spans: [...row.spans] } : {}),
		...(row.moveId !== undefined ? { moveId: row.moveId } : {}),
		...(note !== undefined ? { note } : {}),
		...(row.lineCapped !== undefined ? { lineCapped: row.lineCapped } : {}),
	};
}

function redactTableCellChange(change: DiffTableCellChange): DiffTableCellChange {
	const tally = createRedactionTally();
	const header = change.header !== undefined ? redactSecretsText(change.header, tally) : undefined;
	const before = redactSecretsText(change.before, tally);
	const after = redactSecretsText(change.after, tally);
	return {
		col: change.col,
		before,
		after,
		...(header !== undefined ? { header } : {}),
		...(tally.count === 0 && change.beforeSpans !== undefined ? { beforeSpans: [...change.beforeSpans] } : {}),
		...(tally.count === 0 && change.afterSpans !== undefined ? { afterSpans: [...change.afterSpans] } : {}),
	};
}

function redactTableRow(row: DiffTableRow): DiffTableRow {
	const tally = createRedactionTally();
	const cells = row.cells?.map((cell) => redactSecretsText(cell, tally));
	const changes = row.changes?.map(redactTableCellChange);
	const note = row.note !== undefined ? redactSecretsText(row.note, tally) : undefined;
	return {
		kind: row.kind,
		...(row.oldRow !== undefined ? { oldRow: row.oldRow } : {}),
		...(row.newRow !== undefined ? { newRow: row.newRow } : {}),
		...(cells !== undefined ? { cells } : {}),
		...(changes !== undefined ? { changes } : {}),
		...(note !== undefined ? { note } : {}),
	};
}

function redactProseBlock(block: DiffProseBlock): DiffProseBlock {
	const tally = createRedactionTally();
	const text = block.text !== undefined ? redactSecretsText(block.text, tally) : undefined;
	const before = block.before !== undefined ? redactSecretsText(block.before, tally) : undefined;
	const after = block.after !== undefined ? redactSecretsText(block.after, tally) : undefined;
	const note = block.note !== undefined ? redactSecretsText(block.note, tally) : undefined;
	const language = block.language !== undefined ? redactSecretsText(block.language, tally) : undefined;
	const tableHeaders = block.tableHeaders?.map((h) => redactSecretsText(h, tally));
	const codeRows = block.codeRows?.map(redactCodeRow);
	const tableRows = block.tableRows?.map(redactTableRow);
	return {
		kind: block.kind,
		change: block.change,
		...(block.oldLine !== undefined ? { oldLine: block.oldLine } : {}),
		...(block.newLine !== undefined ? { newLine: block.newLine } : {}),
		...(text !== undefined ? { text } : {}),
		...(before !== undefined ? { before } : {}),
		...(after !== undefined ? { after } : {}),
		...(tally.count === 0 && block.beforeSpans !== undefined ? { beforeSpans: [...block.beforeSpans] } : {}),
		...(tally.count === 0 && block.afterSpans !== undefined ? { afterSpans: [...block.afterSpans] } : {}),
		...(language !== undefined ? { language } : {}),
		...(codeRows !== undefined ? { codeRows } : {}),
		...(tableHeaders !== undefined ? { tableHeaders } : {}),
		...(tableRows !== undefined ? { tableRows } : {}),
		...(note !== undefined ? { note } : {}),
	};
}

function redactStructuredEntry(entry: DiffStructuredEntry): DiffStructuredEntry {
	const tally = createRedactionTally();
	const path = redactSecretsText(entry.path, tally);
	const fromPath = entry.fromPath !== undefined ? redactSecretsText(entry.fromPath, tally) : undefined;
	const before = entry.before !== undefined ? redactSecretsText(entry.before, tally) : undefined;
	const after = entry.after !== undefined ? redactSecretsText(entry.after, tally) : undefined;
	return {
		kind: entry.kind,
		path,
		...(fromPath !== undefined ? { fromPath } : {}),
		...(before !== undefined ? { before } : {}),
		...(after !== undefined ? { after } : {}),
		...(tally.count === 0 && entry.beforeSpans !== undefined ? { beforeSpans: [...entry.beforeSpans] } : {}),
		...(tally.count === 0 && entry.afterSpans !== undefined ? { afterSpans: [...entry.afterSpans] } : {}),
	};
}

function redactDiffBody(body: DiffBody): DiffBody {
	const tally = createRedactionTally();
	switch (body.kind) {
		case "code":
			return {
				kind: "code",
				...(body.language !== undefined ? { language: redactSecretsText(body.language, tally) } : {}),
				rows: body.rows.map(redactCodeRow),
			};
		case "prose":
			return {
				kind: "prose",
				blocks: body.blocks.map(redactProseBlock),
			};
		case "structured":
			return {
				kind: "structured",
				format: body.format,
				entries: body.entries.map(redactStructuredEntry),
			};
		case "table":
			return {
				kind: "table",
				format: body.format,
				headers: body.headers.map((header) => redactSecretsText(header, tally)),
				rows: body.rows.map(redactTableRow),
			};
		case "fallback":
			return {
				kind: "fallback",
				reason: body.reason,
				...(body.message !== undefined ? { message: redactSecretsText(body.message, tally) } : {}),
				...(body.rows !== undefined ? { rows: body.rows.map(redactCodeRow) } : {}),
			};
	}
}

function redactDiffDocument(doc: DiffDocument): DiffDocument {
	const tally = createRedactionTally();
	const summary = redactSecretsDeep(doc.summary, tally);
	return {
		version: 1,
		kind: doc.kind,
		...(doc.filePath !== undefined ? { filePath: redactSecretsText(doc.filePath, tally) } : {}),
		...(doc.language !== undefined ? { language: redactSecretsText(doc.language, tally) } : {}),
		summary,
		body: redactDiffBody(doc.body),
		truncated: doc.truncated,
		...(doc.truncationNote !== undefined ? { truncationNote: redactSecretsText(doc.truncationNote, tally) } : {}),
	};
}

function sliceDiffBody(body: DiffBody, count: number): DiffBody {
	switch (body.kind) {
		case "code":
			return { ...body, rows: body.rows.slice(0, count) };
		case "prose":
			return { ...body, blocks: body.blocks.slice(0, count) };
		case "structured":
			return { ...body, entries: body.entries.slice(0, count) };
		case "table":
			return { ...body, rows: body.rows.slice(0, count) };
		case "fallback":
			return body.rows !== undefined ? { ...body, rows: body.rows.slice(0, count) } : body;
	}
}

function diffBodyItemCount(body: DiffBody): number {
	switch (body.kind) {
		case "code":
			return body.rows.length;
		case "prose":
			return body.blocks.length;
		case "structured":
			return body.entries.length;
		case "table":
			return body.rows.length;
		case "fallback":
			return body.rows?.length ?? 0;
	}
}

function boundDiffDocument(redacted: DiffDocument): DiffDocument {
	if (Buffer.byteLength(JSON.stringify(redacted), "utf8") <= FEED_DIFF_DOC_MAX_BYTES) {
		return redacted;
	}
	const total = diffBodyItemCount(redacted.body);
	if (total > 0) {
		let lo = 1;
		let hi = total - 1;
		let best = 0;
		while (lo <= hi) {
			const mid = Math.floor((lo + hi) / 2);
			const candidate: DiffDocument = {
				...redacted,
				body: sliceDiffBody(redacted.body, mid),
				truncated: true,
				truncationNote: "diff truncated for run feed",
			};
			if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= FEED_DIFF_DOC_MAX_BYTES) {
				best = mid;
				lo = mid + 1;
			} else {
				hi = mid - 1;
			}
		}
		if (best > 0) {
			return {
				...redacted,
				body: sliceDiffBody(redacted.body, best),
				truncated: true,
				truncationNote: "diff truncated for run feed",
			};
		}
	}
	const fallback: DiffDocument = {
		version: 1,
		kind: redacted.kind,
		...(redacted.filePath !== undefined ? { filePath: redacted.filePath } : {}),
		summary: redacted.summary,
		body: { kind: "fallback", reason: "too-large", message: "diff exceeded run feed size cap" },
		truncated: true,
	};
	if (Buffer.byteLength(JSON.stringify(fallback), "utf8") <= FEED_DIFF_DOC_MAX_BYTES) {
		return fallback;
	}
	const withoutPath: DiffDocument = {
		version: 1,
		kind: redacted.kind,
		summary: redacted.summary,
		body: { kind: "fallback", reason: "too-large", message: "diff exceeded run feed size cap" },
		truncated: true,
	};
	if (Buffer.byteLength(JSON.stringify(withoutPath), "utf8") <= FEED_DIFF_DOC_MAX_BYTES) {
		return withoutPath;
	}
	return {
		version: 1,
		kind: redacted.kind,
		summary: {
			addedLines: redacted.summary.addedLines,
			removedLines: redacted.summary.removedLines,
		},
		body: { kind: "fallback", reason: "too-large", message: "diff exceeded run feed size cap" },
		truncated: true,
	};
}

function boundOutputPreview(preview: WorkerCommandOutputPreview): WorkerCommandOutputPreview {
	const currentBytes = Buffer.byteLength(preview.text, "utf8");
	if (currentBytes <= FEED_OUTPUT_PREVIEW_MAX_BYTES) return preview;
	const text = `${utf8Prefix(preview.text, FEED_OUTPUT_PREVIEW_HEAD_BYTES)}${FEED_OUTPUT_PREVIEW_MARKER}${utf8Suffix(
		preview.text,
		FEED_OUTPUT_PREVIEW_TAIL_BYTES,
	)}`;
	return {
		...preview,
		text,
		truncated: true,
		totalBytes: Math.max(preview.totalBytes, currentBytes),
	};
}

function extractOutputPreview(
	result: Record<string, unknown> | undefined,
	isError: boolean,
): WorkerCommandOutputPreview | undefined {
	if (result === undefined || !Array.isArray(result.content)) return undefined;
	const parts: string[] = [];
	for (const block of result.content) {
		if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
		}
	}
	const joined = parts.join("\n");
	if (joined.length === 0) return undefined;
	// Redact BEFORE measuring or slicing so a boundary never splits a secret (#446).
	const redacted = redactSecretsText(joined, createRedactionTally());
	const totalBytes = Buffer.byteLength(redacted, "utf8");
	return boundOutputPreview({
		text: redacted,
		truncated: false,
		totalBytes,
		...(isError ? { isError: true } : {}),
	});
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Extract a bounded, redacted rich output entry from a `tool_execution_end` event, or null if none applies. */
export function extractRunFeedOutput(event: Record<string, unknown>, at: string): RunFeedOutputEntry | null {
	if (event.type !== "tool_execution_end") return null;
	const rawTool = typeof event.toolName === "string" ? event.toolName : "";
	const result = isRecord(event.result) ? event.result : undefined;
	const details = isRecord(result?.details) ? result.details : undefined;
	const effectiveTool = rawTool === "gateway" && typeof details?.capability === "string" ? details.capability : rawTool;
	const callId = typeof event.toolCallId === "string" && event.toolCallId.length > 0 ? event.toolCallId : undefined;

	let diffDoc: DiffDocument | undefined;
	if (DIFF_TOOLS.has(effectiveTool) && details?.diffDoc !== undefined) {
		const parsed = parseDiffDocument(details.diffDoc);
		if (parsed !== undefined) {
			diffDoc = boundDiffDocument(redactDiffDocument(parsed));
		}
	}

	let outputPreview: WorkerCommandOutputPreview | undefined;
	if (OUTPUT_TOOLS.has(effectiveTool)) {
		outputPreview = extractOutputPreview(result, event.isError === true);
	}

	if (diffDoc === undefined && outputPreview === undefined) return null;
	return {
		v: RUN_FEED_OUTPUTS_VERSION,
		at,
		tool: rawTool,
		...(callId !== undefined ? { callId } : {}),
		...(diffDoc !== undefined ? { diffDoc } : {}),
		...(outputPreview !== undefined ? { outputPreview } : {}),
	};
}

/** Append one rich output entry to `runs/<runId>/feed-outputs.jsonl`, enforcing the per-run cap. */
export function appendRunFeedOutput(runId: string, entry: RunFeedOutputEntry): void {
	if (!isSafeRunId(runId) || stateRootRemoved()) return;
	try {
		const stateDir = pancodeStateDir();
		const path = runFeedOutputsPath(runId, stateDir);
		const runsDir = join(stateDir, "runs");
		const runDir = dirname(path);
		if (!directoryIsPlain(runsDir) || !directoryIsPlain(runDir)) return;
		makeDirectorySync(runDir, 0o700);
		if (!directoryIsPlain(runsDir) || !directoryIsPlain(runDir)) return;

		const existing = lstatSync(path, { throwIfNoEntry: false });
		if (existing !== undefined) {
			if (!existing.isFile() || existing.isSymbolicLink()) return;
			if (existing.size >= RUN_FEED_OUTPUTS_CAP_BYTES) return;
		}

		const redactedEntry = redactSecretsDeep(entry, createRedactionTally());
		const boundedOutputPreview =
			redactedEntry.outputPreview !== undefined &&
			Buffer.byteLength(redactedEntry.outputPreview.text, "utf8") > FEED_OUTPUT_PREVIEW_MAX_BYTES
				? boundOutputPreview(redactedEntry.outputPreview)
				: redactedEntry.outputPreview;
		const boundedDiffDoc =
			redactedEntry.diffDoc !== undefined &&
			Buffer.byteLength(JSON.stringify(redactedEntry.diffDoc), "utf8") > FEED_DIFF_DOC_MAX_BYTES
				? boundDiffDocument(redactedEntry.diffDoc)
				: redactedEntry.diffDoc;
		const safeEntry: RunFeedOutputEntry = {
			...redactedEntry,
			...(boundedOutputPreview !== undefined ? { outputPreview: boundedOutputPreview } : {}),
			...(boundedDiffDoc !== undefined ? { diffDoc: boundedDiffDoc } : {}),
		};
		const line = `${JSON.stringify(safeEntry)}\n`;
		const lineBytes = Buffer.byteLength(line, "utf8");
		if ((existing?.size ?? 0) + lineBytes > RUN_FEED_OUTPUTS_CAP_BYTES) return;

		const fd = openSync(path, APPEND_FLAGS, 0o600);
		try {
			const buffer = Buffer.from(line, "utf8");
			let offset = 0;
			while (offset < buffer.byteLength) {
				offset += writeSync(fd, buffer, offset, buffer.byteLength - offset);
			}
		} finally {
			closeSync(fd);
		}
	} catch {
		// Display-only sidecar must never break a worker run.
	}
}

function parseRunFeedOutputLine(raw: string): RunFeedOutputEntry | null {
	if (raw.length === 0) return null;
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!isRecord(value) || value.v !== RUN_FEED_OUTPUTS_VERSION) return null;
	if (typeof value.at !== "string" || typeof value.tool !== "string") return null;
	const callId = typeof value.callId === "string" && value.callId.length > 0 ? value.callId : undefined;
	const diffDoc = value.diffDoc !== undefined ? parseDiffDocument(value.diffDoc) : undefined;
	const outputPreview = value.outputPreview !== undefined ? parseOutputPreview(value.outputPreview) : undefined;
	if (diffDoc === undefined && outputPreview === undefined) return null;
	return {
		v: RUN_FEED_OUTPUTS_VERSION,
		at: value.at,
		tool: value.tool,
		...(callId !== undefined ? { callId } : {}),
		...(diffDoc !== undefined ? { diffDoc } : {}),
		...(outputPreview !== undefined ? { outputPreview } : {}),
	};
}

/** Read the tail of a run's `feed-outputs.jsonl` sidecar, skipping malformed lines without throwing. */
export function readRunFeedOutputs(
	runId: string,
	opts?: { tailBytes?: number; stateDir?: string },
): { entries: RunFeedOutputEntry[]; headDropped: boolean } {
	if (!isSafeRunId(runId)) return { entries: [], headDropped: false };
	const path = runFeedOutputsPath(runId, opts?.stateDir);
	let handle: number;
	try {
		handle = openSync(path, READ_FLAGS);
	} catch {
		return { entries: [], headDropped: false };
	}
	let text: string;
	let headDropped: boolean;
	try {
		const stats = fstatSync(handle);
		if (!stats.isFile()) return { entries: [], headDropped: false };
		const tailBudget = Math.max(0, Math.floor(opts?.tailBytes ?? RUN_FEED_OUTPUTS_READ_TAIL_BYTES));
		const start = Math.max(0, stats.size - tailBudget);
		const chunk = Buffer.alloc(stats.size - start);
		const count = readSync(handle, chunk, 0, chunk.length, start);
		let bytes = chunk.subarray(0, count);
		headDropped = start > 0;
		if (headDropped) {
			const newline = bytes.indexOf(0x0a);
			bytes = bytes.subarray(newline < 0 ? bytes.length : newline + 1);
		}
		text = bytes.toString("utf8");
	} catch {
		return { entries: [], headDropped: false };
	} finally {
		closeSync(handle);
	}
	const entries: RunFeedOutputEntry[] = [];
	for (const raw of text.split("\n")) {
		const entry = parseRunFeedOutputLine(raw);
		if (entry !== null) entries.push(entry);
	}
	return { entries, headDropped };
}
