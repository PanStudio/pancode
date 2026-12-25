// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Byte bounds and safe-string helpers shared by every ACP server module.
 * Each one caps or refuses client and stored text before it crosses the wire.
 */

import { isRecord } from "../core/type-guards.js";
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
} from "../core/views/diff-model.js";
import { WIRE_TRUNCATION_SUFFIX as ACP_TRUNCATION_SUFFIX } from "../core/views/diff-rows.js";
import { redactAllSecrets, redactCommandOutputSecrets } from "../lib/secrets/redact.js";
import { redactToolArgs, redactUrlCredentials } from "../lib/secrets/redaction.js";
import { hideEchoedSecrets, hideFileSecrets } from "../tools/diff-engine/keyed-secrets.js";
import { AcpRequestError } from "./errors.js";
import { ACP_MAX_RAW_DIFF_BYTES, ACP_MAX_RAW_RECORD_BYTES, ACP_MAX_STRING_BYTES } from "./types.js";
import { hasControlCharacters, utf8Bytes } from "./wire-text.js";

const ACP_TRUNCATION_SUFFIX_BYTES = Buffer.byteLength(ACP_TRUNCATION_SUFFIX, "utf8");

/** Depth past which `boundRawRecord` stops walking and elides the subtree. */
const ACP_MAX_RAW_RECORD_DEPTH = 8;

/**
 * Node budget for `boundRawOutput` when `diffDoc` payloads are present, leaving
 * headroom under `boundAcpSessionUpdate`'s `maxNodes = 2_000` (shared with
 * `content` and `rawInput`) so transport never slices a `DiffDocument` mid-object.
 */
const ACP_MAX_RAW_OUTPUT_NODES = 1_400;

const DIFF_DOC_TRUNCATION_NOTE = "Diff truncated to fit wire budget.";

const DIFF_CONTENT_KINDS = new Set<DiffContentKind>([
	"code",
	"prose",
	"structured",
	"table",
	"binary",
	"empty",
	"text",
]);
const DIFF_BODY_KINDS = new Set<DiffBody["kind"]>(["code", "prose", "structured", "table", "fallback"]);
const DIFF_CODE_ROW_KINDS = new Set<DiffCodeRowKind>(["context", "add", "del", "elision", "moved-out", "moved-in"]);
const DIFF_TABLE_ROW_KINDS = new Set<DiffTableRowKind>(["context", "add", "del", "change", "elision"]);
const DIFF_PROSE_BLOCK_KINDS = new Set<DiffProseBlockKind>([
	"heading",
	"paragraph",
	"reflow-only",
	"code-fence",
	"table",
	"context",
	"elision",
]);
const DIFF_PROSE_CHANGES = new Set<DiffProseBlock["change"]>(["unchanged", "add", "del", "change", "reflow-only"]);
const DIFF_STRUCTURED_KINDS = new Set<DiffStructuredEntryKind>(["add", "del", "change", "move"]);
const DIFF_STRUCTURED_FORMATS = new Set<"json" | "jsonc" | "yaml" | "toml">(["json", "jsonc", "yaml", "toml"]);
const DIFF_TABLE_FORMATS = new Set<"csv" | "tsv" | "markdown">(["csv", "tsv", "markdown"]);
const DIFF_FALLBACK_REASONS = new Set<DiffFallbackReason>(["binary", "too-large", "empty", "text"]);

/**
 * The longest prefix of `value` that fits `maxBytes` UTF-8 bytes without
 * splitting a code point. `Buffer.write` stops before a partial sequence, so a
 * surrogate pair is either wholly inside the prefix or wholly outside it and no
 * cut can produce a lone surrogate the peer decodes as a replacement character.
 */
function sliceToBytes(value: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
	const buffer = Buffer.allocUnsafe(maxBytes);
	const written = buffer.write(value, 0, maxBytes, "utf8");
	return buffer.toString("utf8", 0, written);
}

/** Display text for the wire: control characters become spaces, then the result is cut to `maxBytes` with an ellipsis. */
export function boundedText(text: string, maxBytes: number): string {
	let safe = "";
	for (const character of text) {
		const code = character.codePointAt(0) ?? 0;
		safe += code <= 0x1f || code === 0x7f ? " " : character;
	}
	if (Buffer.byteLength(safe, "utf8") <= maxBytes) return safe;
	let cut = safe.slice(0, maxBytes);
	while (Buffer.byteLength(cut, "utf8") > maxBytes - 3) cut = cut.slice(0, -1);
	return `${cut}…`;
}

/** Bounds one string to `maxBytes` UTF-8 bytes, marker included in the budget. */
export function boundString(value: string, maxBytes: number): string {
	if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
	// The marker is part of what goes on the wire, so it is reserved inside the
	// cap rather than appended past it.
	const budget = maxBytes - ACP_TRUNCATION_SUFFIX_BYTES;
	if (budget <= 0) return sliceToBytes(value, maxBytes);
	return `${sliceToBytes(value, budget)}${ACP_TRUNCATION_SUFFIX}`;
}

/**
 * Splits one delta into wire-sized chunks. Nothing is dropped and no code point
 * is split: the pieces concatenate back to the input, so a client that appends
 * chunks in order reconstructs the model's text exactly.
 */
export function chunkText(text: string, maxBytes: number): string[] {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return [text];
	const chunks: string[] = [];
	let rest = text;
	while (rest.length > 0) {
		const chunk = sliceToBytes(rest, maxBytes);
		// One code point wider than the whole bound cannot be split further, so it
		// travels oversized rather than being dropped or mangled.
		if (chunk.length === 0) {
			chunks.push(rest);
			break;
		}
		chunks.push(chunk);
		rest = rest.slice(chunk.length);
	}
	return chunks;
}

/**
 * The string cap for the value sitting at `key` inside a record sitting at
 * `parentKey`. Everything gets {@link ACP_MAX_STRING_BYTES}; the single
 * exception is the rendered diff an `edit` or `write` result carries, which the
 * engine has already capped for exactly this purpose. The match is on the whole
 * two-segment path and not on the key alone, so a tool that happens to report a
 * top-level `diff` string does not widen itself into the exception.
 */
function rawStringBytes(key: string | undefined, parentKey: string | undefined): number {
	return key === "diff" && parentKey === "details" ? ACP_MAX_RAW_DIFF_BYTES : ACP_MAX_STRING_BYTES;
}

function boundRawValue(
	value: unknown,
	depth: number,
	key?: string,
	parentKey?: string,
	scrub: (text: string) => string = redactUrlCredentials,
): unknown {
	// Redacted ahead of its bound, which could otherwise cut a password into a piece no pattern recognizes (#446).
	if (typeof value === "string") return boundString(scrub(value), rawStringBytes(key, parentKey));
	if (Array.isArray(value)) {
		if (depth >= ACP_MAX_RAW_RECORD_DEPTH) return "[depth]";
		// A member inherits no path: `details.diff` names one string, not a list
		// of them, and a thousand-entry array of wide strings is the payload the
		// record cap exists to stop.
		return value.map((entry) => boundRawValue(entry, depth + 1, undefined, undefined, scrub));
	}
	if (isRecord(value)) {
		if (depth >= ACP_MAX_RAW_RECORD_DEPTH) return "[depth]";
		const bounded: Record<string, unknown> = {};
		for (const [entryKey, entry] of Object.entries(value)) {
			bounded[redactUrlCredentials(entryKey)] = boundRawValue(entry, depth + 1, entryKey, key, scrub);
		}
		return bounded;
	}
	return value;
}

/**
 * The record's serialized UTF-8 size before any bounding, or null when it does
 * not serialize at all (a cycle, a BigInt, a throwing `toJSON`). This is the
 * figure `{truncated:true,bytes}` reports: the size a client is told about is
 * the payload the engine actually produced, not the size of the shortened copy
 * this process built and then decided not to send.
 */
function originalRawRecordBytes(value: unknown): number | null {
	try {
		const serialized = JSON.stringify(value);
		return serialized === undefined ? null : Buffer.byteLength(serialized, "utf8");
	} catch {
		return null;
	}
}

/**
 * Bounds one `rawInput`/`rawOutput` record for the wire (CONTRACT C001 §3).
 * Strings are capped first, then the whole record: a payload that is still over
 * the record cap after per-string bounding is thousands of small fields, and
 * the honest thing to send is the fact that it was elided plus its size.
 */
function boundRawRecord(
	value: unknown,
	scrub: (text: string) => string = redactUrlCredentials,
	original = value,
): Record<string, unknown> {
	const bounded = isRecord(value)
		? (boundRawValue(value, 0, undefined, undefined, scrub) as Record<string, unknown>)
		: {};
	let serialized: string | undefined;
	try {
		serialized = JSON.stringify(bounded);
	} catch {
		serialized = undefined;
	}
	// Nothing about this record can be measured, so the elision carries whatever
	// size the original could still report and 0 when it could not report one.
	if (serialized === undefined) return { truncated: true, bytes: originalRawRecordBytes(original) ?? 0 };
	const boundedBytes = Buffer.byteLength(serialized, "utf8");
	if (boundedBytes <= ACP_MAX_RAW_RECORD_BYTES) return bounded;
	// The bounded size is the fallback: an unserializable original has no size of
	// its own, and reporting the copy's is closer than reporting nothing.
	return { truncated: true, bytes: originalRawRecordBytes(original) ?? boundedBytes };
}

/** Output scrub for tool results and diffs: URL credentials first, then command-output secret patterns. */
function redactDiffOutput(value: string): string {
	return redactCommandOutputSecrets(redactUrlCredentials(hideEchoedSecrets(value)));
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function boundDiffString(value: string, scrub: (text: string) => string): { text: string; changed: boolean } {
	const scrubbed = scrub(value);
	const bounded = boundString(scrubbed, ACP_MAX_STRING_BYTES);
	return { text: bounded, changed: bounded !== value };
}

function boundPackedSpans(value: unknown): PackedInlineSpans | undefined {
	if (!Array.isArray(value) || value.length < 3) return undefined;
	const out: number[] = [];
	for (let i = 0; i + 2 < value.length; i += 3) {
		const start = value[i];
		const end = value[i + 1];
		const code = value[i + 2];
		if (
			typeof start !== "number" ||
			typeof end !== "number" ||
			typeof code !== "number" ||
			!Number.isFinite(start) ||
			!Number.isFinite(end) ||
			!Number.isFinite(code) ||
			start < 0 ||
			end <= start ||
			(code !== 0 && code !== 1 && code !== 2)
		) {
			continue;
		}
		out.push(Math.trunc(start), Math.trunc(end), code);
	}
	return out.length > 0 ? out : undefined;
}

function boundDiffSummary(raw: Record<string, unknown>, scrub: (text: string) => string): DiffSummary {
	const addedLines = finiteNumber(raw.addedLines) ?? 0;
	const removedLines = finiteNumber(raw.removedLines) ?? 0;
	const firstChangedLine = finiteNumber(raw.firstChangedLine);
	const movedBlocks = finiteNumber(raw.movedBlocks);
	const reflowedParagraphs = finiteNumber(raw.reflowedParagraphs);
	const changedParagraphs = finiteNumber(raw.changedParagraphs);
	const addedKeys = finiteNumber(raw.addedKeys);
	const removedKeys = finiteNumber(raw.removedKeys);
	const changedKeys = finiteNumber(raw.changedKeys);
	const movedKeys = finiteNumber(raw.movedKeys);
	const addedRows = finiteNumber(raw.addedRows);
	const removedRows = finiteNumber(raw.removedRows);
	const changedRows = finiteNumber(raw.changedRows);
	const changedCells = finiteNumber(raw.changedCells);
	const skippedReason =
		typeof raw.skippedReason === "string" ? boundDiffString(raw.skippedReason, scrub).text : undefined;
	return {
		addedLines,
		removedLines,
		...(firstChangedLine !== undefined ? { firstChangedLine } : {}),
		...(movedBlocks !== undefined ? { movedBlocks } : {}),
		...(reflowedParagraphs !== undefined ? { reflowedParagraphs } : {}),
		...(changedParagraphs !== undefined ? { changedParagraphs } : {}),
		...(addedKeys !== undefined ? { addedKeys } : {}),
		...(removedKeys !== undefined ? { removedKeys } : {}),
		...(changedKeys !== undefined ? { changedKeys } : {}),
		...(movedKeys !== undefined ? { movedKeys } : {}),
		...(addedRows !== undefined ? { addedRows } : {}),
		...(removedRows !== undefined ? { removedRows } : {}),
		...(changedRows !== undefined ? { changedRows } : {}),
		...(changedCells !== undefined ? { changedCells } : {}),
		...(typeof raw.binary === "boolean" ? { binary: raw.binary } : {}),
		...(skippedReason !== undefined ? { skippedReason } : {}),
		...(typeof raw.newFile === "boolean" ? { newFile: raw.newFile } : {}),
	};
}

function boundDiffCodeRow(raw: unknown, scrub: (text: string) => string): DiffCodeRow | null {
	if (!isRecord(raw) || typeof raw.kind !== "string" || !DIFF_CODE_ROW_KINDS.has(raw.kind as DiffCodeRowKind)) {
		return null;
	}
	if (typeof raw.text !== "string") return null;
	const textResult = boundDiffString(raw.text, scrub);
	const spans = textResult.changed ? undefined : boundPackedSpans(raw.spans);
	const oldLine = finiteNumber(raw.oldLine);
	const newLine = finiteNumber(raw.newLine);
	const moveId = finiteNumber(raw.moveId);
	const note = typeof raw.note === "string" ? boundDiffString(raw.note, scrub).text : undefined;
	return {
		kind: raw.kind as DiffCodeRowKind,
		...(oldLine !== undefined ? { oldLine } : {}),
		...(newLine !== undefined ? { newLine } : {}),
		text: textResult.text,
		...(spans !== undefined ? { spans } : {}),
		...(moveId !== undefined ? { moveId } : {}),
		...(note !== undefined ? { note } : {}),
		...(typeof raw.lineCapped === "boolean" ? { lineCapped: raw.lineCapped } : {}),
	};
}

function boundDiffTableCellChange(raw: unknown, scrub: (text: string) => string): DiffTableCellChange | null {
	if (!isRecord(raw)) return null;
	const col = finiteNumber(raw.col);
	if (col === undefined || typeof raw.before !== "string" || typeof raw.after !== "string") return null;
	const beforeResult = boundDiffString(raw.before, scrub);
	const afterResult = boundDiffString(raw.after, scrub);
	const beforeSpans = beforeResult.changed ? undefined : boundPackedSpans(raw.beforeSpans);
	const afterSpans = afterResult.changed ? undefined : boundPackedSpans(raw.afterSpans);
	const header = typeof raw.header === "string" ? boundDiffString(raw.header, scrub).text : undefined;
	return {
		col,
		...(header !== undefined ? { header } : {}),
		before: beforeResult.text,
		after: afterResult.text,
		...(beforeSpans !== undefined ? { beforeSpans } : {}),
		...(afterSpans !== undefined ? { afterSpans } : {}),
	};
}

function boundDiffTableRow(raw: unknown, scrub: (text: string) => string): DiffTableRow | null {
	if (!isRecord(raw) || typeof raw.kind !== "string" || !DIFF_TABLE_ROW_KINDS.has(raw.kind as DiffTableRowKind)) {
		return null;
	}
	const oldRow = finiteNumber(raw.oldRow);
	const newRow = finiteNumber(raw.newRow);
	const cells = Array.isArray(raw.cells)
		? raw.cells.filter((c): c is string => typeof c === "string").map((c) => boundDiffString(c, scrub).text)
		: undefined;
	const changes = Array.isArray(raw.changes)
		? raw.changes.map((c) => boundDiffTableCellChange(c, scrub)).filter((c): c is DiffTableCellChange => c !== null)
		: undefined;
	const note = typeof raw.note === "string" ? boundDiffString(raw.note, scrub).text : undefined;
	return {
		kind: raw.kind as DiffTableRowKind,
		...(oldRow !== undefined ? { oldRow } : {}),
		...(newRow !== undefined ? { newRow } : {}),
		...(cells !== undefined ? { cells } : {}),
		...(changes !== undefined ? { changes } : {}),
		...(note !== undefined ? { note } : {}),
	};
}

function boundDiffProseBlock(raw: unknown, scrub: (text: string) => string): DiffProseBlock | null {
	if (
		!isRecord(raw) ||
		typeof raw.kind !== "string" ||
		!DIFF_PROSE_BLOCK_KINDS.has(raw.kind as DiffProseBlockKind) ||
		typeof raw.change !== "string" ||
		!DIFF_PROSE_CHANGES.has(raw.change as DiffProseBlock["change"])
	) {
		return null;
	}
	const oldLine = finiteNumber(raw.oldLine);
	const newLine = finiteNumber(raw.newLine);
	const textVal = typeof raw.text === "string" ? boundDiffString(raw.text, scrub).text : undefined;
	const beforeResult = typeof raw.before === "string" ? boundDiffString(raw.before, scrub) : undefined;
	const afterResult = typeof raw.after === "string" ? boundDiffString(raw.after, scrub) : undefined;
	const beforeSpans =
		beforeResult !== undefined && !beforeResult.changed ? boundPackedSpans(raw.beforeSpans) : undefined;
	const afterSpans = afterResult !== undefined && !afterResult.changed ? boundPackedSpans(raw.afterSpans) : undefined;
	const language = typeof raw.language === "string" ? boundDiffString(raw.language, scrub).text : undefined;
	const codeRows = Array.isArray(raw.codeRows)
		? raw.codeRows.map((r) => boundDiffCodeRow(r, scrub)).filter((r): r is DiffCodeRow => r !== null)
		: undefined;
	const tableHeaders = Array.isArray(raw.tableHeaders)
		? raw.tableHeaders.filter((h): h is string => typeof h === "string").map((h) => boundDiffString(h, scrub).text)
		: undefined;
	const tableRows = Array.isArray(raw.tableRows)
		? raw.tableRows.map((r) => boundDiffTableRow(r, scrub)).filter((r): r is DiffTableRow => r !== null)
		: undefined;
	const note = typeof raw.note === "string" ? boundDiffString(raw.note, scrub).text : undefined;
	return {
		kind: raw.kind as DiffProseBlockKind,
		change: raw.change as DiffProseBlock["change"],
		...(oldLine !== undefined ? { oldLine } : {}),
		...(newLine !== undefined ? { newLine } : {}),
		...(textVal !== undefined ? { text: textVal } : {}),
		...(beforeResult !== undefined ? { before: beforeResult.text } : {}),
		...(afterResult !== undefined ? { after: afterResult.text } : {}),
		...(beforeSpans !== undefined ? { beforeSpans } : {}),
		...(afterSpans !== undefined ? { afterSpans } : {}),
		...(language !== undefined ? { language } : {}),
		...(codeRows !== undefined ? { codeRows } : {}),
		...(tableHeaders !== undefined ? { tableHeaders } : {}),
		...(tableRows !== undefined ? { tableRows } : {}),
		...(note !== undefined ? { note } : {}),
	};
}

function boundDiffStructuredEntry(raw: unknown, scrub: (text: string) => string): DiffStructuredEntry | null {
	if (
		!isRecord(raw) ||
		typeof raw.kind !== "string" ||
		!DIFF_STRUCTURED_KINDS.has(raw.kind as DiffStructuredEntryKind) ||
		typeof raw.path !== "string"
	) {
		return null;
	}
	const pathVal = boundDiffString(raw.path, scrub).text;
	const fromPath = typeof raw.fromPath === "string" ? boundDiffString(raw.fromPath, scrub).text : undefined;
	const beforeResult = typeof raw.before === "string" ? boundDiffString(raw.before, scrub) : undefined;
	const afterResult = typeof raw.after === "string" ? boundDiffString(raw.after, scrub) : undefined;
	const beforeSpans =
		beforeResult !== undefined && !beforeResult.changed ? boundPackedSpans(raw.beforeSpans) : undefined;
	const afterSpans = afterResult !== undefined && !afterResult.changed ? boundPackedSpans(raw.afterSpans) : undefined;
	return {
		kind: raw.kind as DiffStructuredEntryKind,
		path: pathVal,
		...(fromPath !== undefined ? { fromPath } : {}),
		...(beforeResult !== undefined ? { before: beforeResult.text } : {}),
		...(afterResult !== undefined ? { after: afterResult.text } : {}),
		...(beforeSpans !== undefined ? { beforeSpans } : {}),
		...(afterSpans !== undefined ? { afterSpans } : {}),
	};
}

function boundDiffBody(raw: Record<string, unknown>, scrub: (text: string) => string): DiffBody | null {
	switch (raw.kind) {
		case "code": {
			if (!Array.isArray(raw.rows)) return null;
			const language = typeof raw.language === "string" ? boundDiffString(raw.language, scrub).text : undefined;
			const rows = raw.rows.map((r) => boundDiffCodeRow(r, scrub)).filter((r): r is DiffCodeRow => r !== null);
			return { kind: "code", ...(language !== undefined ? { language } : {}), rows };
		}
		case "prose": {
			if (!Array.isArray(raw.blocks)) return null;
			const blocks = raw.blocks.map((b) => boundDiffProseBlock(b, scrub)).filter((b): b is DiffProseBlock => b !== null);
			return { kind: "prose", blocks };
		}
		case "structured": {
			if (
				typeof raw.format !== "string" ||
				!DIFF_STRUCTURED_FORMATS.has(raw.format as "json" | "jsonc" | "yaml" | "toml") ||
				!Array.isArray(raw.entries)
			) {
				return null;
			}
			const entries = raw.entries
				.map((e) => boundDiffStructuredEntry(e, scrub))
				.filter((e): e is DiffStructuredEntry => e !== null);
			return { kind: "structured", format: raw.format as "json" | "jsonc" | "yaml" | "toml", entries };
		}
		case "table": {
			if (
				typeof raw.format !== "string" ||
				!DIFF_TABLE_FORMATS.has(raw.format as "csv" | "tsv" | "markdown") ||
				!Array.isArray(raw.headers) ||
				!Array.isArray(raw.rows)
			) {
				return null;
			}
			const headers = raw.headers
				.filter((h): h is string => typeof h === "string")
				.map((h) => boundDiffString(h, scrub).text);
			const rows = raw.rows.map((r) => boundDiffTableRow(r, scrub)).filter((r): r is DiffTableRow => r !== null);
			return { kind: "table", format: raw.format as "csv" | "tsv" | "markdown", headers, rows };
		}
		case "fallback": {
			if (typeof raw.reason !== "string" || !DIFF_FALLBACK_REASONS.has(raw.reason as DiffFallbackReason)) {
				return null;
			}
			const message = typeof raw.message === "string" ? boundDiffString(raw.message, scrub).text : undefined;
			const rows = Array.isArray(raw.rows)
				? raw.rows.map((r) => boundDiffCodeRow(r, scrub)).filter((r): r is DiffCodeRow => r !== null)
				: undefined;
			return {
				kind: "fallback",
				reason: raw.reason as DiffFallbackReason,
				...(message !== undefined ? { message } : {}),
				...(rows !== undefined ? { rows } : {}),
			};
		}
		default:
			return null;
	}
}

function isDiffDocumentCandidate(value: unknown): value is Record<string, unknown> {
	if (!isRecord(value)) return false;
	if (value.version !== 1) return false;
	if (typeof value.kind !== "string" || !DIFF_CONTENT_KINDS.has(value.kind as DiffContentKind)) return false;
	if (!isRecord(value.summary) || !isRecord(value.body)) return false;
	return typeof value.body.kind === "string" && DIFF_BODY_KINDS.has(value.body.kind as DiffBody["kind"]);
}

function boundDiffDocument(value: Record<string, unknown>, scrub: (text: string) => string): DiffDocument | null {
	if (!isRecord(value.summary) || !isRecord(value.body)) return null;
	const body = boundDiffBody(value.body, scrub);
	if (body === null) return null;
	const filePath = typeof value.filePath === "string" ? boundDiffString(value.filePath, scrub).text : undefined;
	const language = typeof value.language === "string" ? boundDiffString(value.language, scrub).text : undefined;
	const truncationNote =
		typeof value.truncationNote === "string" ? boundDiffString(value.truncationNote, scrub).text : undefined;
	return {
		version: 1,
		kind: value.kind as DiffContentKind,
		...(filePath !== undefined ? { filePath } : {}),
		...(language !== undefined ? { language } : {}),
		summary: boundDiffSummary(value.summary, scrub),
		body,
		truncated: value.truncated === true,
		...(truncationNote !== undefined ? { truncationNote } : {}),
	};
}

interface DiffDocSlot {
	readonly container: Record<string, unknown>;
	doc: DiffDocument;
}

function countJsonNodes(value: unknown): number {
	if (value === null || typeof value !== "object") return 1;
	if (Array.isArray(value)) {
		let total = 1;
		for (const item of value) total += countJsonNodes(item);
		return total;
	}
	let total = 1;
	for (const entry of Object.values(value)) {
		if (entry !== undefined) total += countJsonNodes(entry);
	}
	return total;
}

function stripSpansFromCodeRows(rows: readonly DiffCodeRow[]): { rows: DiffCodeRow[]; stripped: boolean } {
	let stripped = false;
	const next = rows.map((row) => {
		if (row.spans === undefined) return row;
		stripped = true;
		const { spans: _omit, ...rest } = row;
		return rest;
	});
	return { rows: next, stripped };
}

function stripSpansFromTableRows(rows: readonly DiffTableRow[]): { rows: DiffTableRow[]; stripped: boolean } {
	let stripped = false;
	const next = rows.map((row) => {
		if (row.changes === undefined) return row;
		let rowChanged = false;
		const nextChanges = row.changes.map((c) => {
			if (c.beforeSpans === undefined && c.afterSpans === undefined) return c;
			stripped = true;
			rowChanged = true;
			const { beforeSpans: _b, afterSpans: _a, ...rest } = c;
			return rest;
		});
		return rowChanged ? { ...row, changes: nextChanges } : row;
	});
	return { rows: next, stripped };
}

function stripDiffDocSpans(doc: DiffDocument): { doc: DiffDocument; stripped: boolean } {
	const body = doc.body;
	switch (body.kind) {
		case "code": {
			const res = stripSpansFromCodeRows(body.rows);
			return res.stripped
				? { doc: { ...doc, body: { ...body, rows: res.rows } }, stripped: true }
				: { doc, stripped: false };
		}
		case "fallback": {
			if (body.rows === undefined) return { doc, stripped: false };
			const res = stripSpansFromCodeRows(body.rows);
			return res.stripped
				? { doc: { ...doc, body: { ...body, rows: res.rows } }, stripped: true }
				: { doc, stripped: false };
		}
		case "table": {
			const res = stripSpansFromTableRows(body.rows);
			return res.stripped
				? { doc: { ...doc, body: { ...body, rows: res.rows } }, stripped: true }
				: { doc, stripped: false };
		}
		case "structured": {
			let stripped = false;
			const entries = body.entries.map((entry) => {
				if (entry.beforeSpans === undefined && entry.afterSpans === undefined) return entry;
				stripped = true;
				const { beforeSpans: _b, afterSpans: _a, ...rest } = entry;
				return rest;
			});
			return stripped ? { doc: { ...doc, body: { ...body, entries } }, stripped: true } : { doc, stripped: false };
		}
		case "prose": {
			let stripped = false;
			const blocks = body.blocks.map((block) => {
				let changed = false;
				let next: DiffProseBlock = block;
				if (block.beforeSpans !== undefined || block.afterSpans !== undefined) {
					const { beforeSpans: _b, afterSpans: _a, ...rest } = block;
					next = rest;
					changed = true;
					stripped = true;
				}
				if (next.codeRows !== undefined) {
					const cr = stripSpansFromCodeRows(next.codeRows);
					if (cr.stripped) {
						next = { ...next, codeRows: cr.rows };
						changed = true;
						stripped = true;
					}
				}
				if (next.tableRows !== undefined) {
					const tr = stripSpansFromTableRows(next.tableRows);
					if (tr.stripped) {
						next = { ...next, tableRows: tr.rows };
						changed = true;
						stripped = true;
					}
				}
				return changed ? next : block;
			});
			return stripped ? { doc: { ...doc, body: { ...body, blocks } }, stripped: true } : { doc, stripped: false };
		}
	}
}

function diffDocBodyLength(doc: DiffDocument): number {
	switch (doc.body.kind) {
		case "code":
			return doc.body.rows.length;
		case "prose":
			if (doc.body.blocks.length === 1) {
				const only = doc.body.blocks[0];
				if (only?.codeRows !== undefined && only.codeRows.length > 0) return only.codeRows.length;
				if (only?.tableRows !== undefined && only.tableRows.length > 0) return only.tableRows.length;
			}
			return doc.body.blocks.length;
		case "structured":
			return doc.body.entries.length;
		case "table":
			return doc.body.rows.length;
		case "fallback":
			return doc.body.rows?.length ?? 0;
	}
}

function shedDiffDocTail(doc: DiffDocument, fraction: number): DiffDocument {
	const markTruncated = (body: DiffBody): DiffDocument => ({
		...doc,
		body,
		truncated: true,
		truncationNote: doc.truncationNote ?? DIFF_DOC_TRUNCATION_NOTE,
	});
	const keepCount = (len: number): number => {
		if (len <= 0) return 0;
		const drop = Math.max(1, Math.ceil(len * fraction));
		return Math.max(0, len - drop);
	};
	switch (doc.body.kind) {
		case "code":
			return markTruncated({ ...doc.body, rows: doc.body.rows.slice(0, keepCount(doc.body.rows.length)) });
		case "structured":
			return markTruncated({ ...doc.body, entries: doc.body.entries.slice(0, keepCount(doc.body.entries.length)) });
		case "table":
			return markTruncated({ ...doc.body, rows: doc.body.rows.slice(0, keepCount(doc.body.rows.length)) });
		case "fallback": {
			const rows = doc.body.rows ?? [];
			return markTruncated({ ...doc.body, rows: rows.slice(0, keepCount(rows.length)) });
		}
		case "prose": {
			if (doc.body.blocks.length === 1) {
				const only = doc.body.blocks[0];
				if (only !== undefined && only.codeRows !== undefined && only.codeRows.length > 0) {
					const nextRows = only.codeRows.slice(0, keepCount(only.codeRows.length));
					return markTruncated({ ...doc.body, blocks: [{ ...only, codeRows: nextRows }] });
				}
				if (only !== undefined && only.tableRows !== undefined && only.tableRows.length > 0) {
					const nextRows = only.tableRows.slice(0, keepCount(only.tableRows.length));
					return markTruncated({ ...doc.body, blocks: [{ ...only, tableRows: nextRows }] });
				}
			}
			return markTruncated({ ...doc.body, blocks: doc.body.blocks.slice(0, keepCount(doc.body.blocks.length)) });
		}
	}
}

function boundRawOutputDetails(
	details: Record<string, unknown>,
	depth: number,
	allowChainResults: boolean,
	slots: DiffDocSlot[],
): Record<string, unknown> {
	const bounded: Record<string, unknown> = {};
	for (const [entryKey, entry] of Object.entries(details)) {
		// Sent once, as the update's `diff` content.
		if (entryKey === "textHunks") continue;
		const safeKey = redactUrlCredentials(entryKey);
		if (entryKey === "diffDoc" && isDiffDocumentCandidate(entry)) {
			const doc = boundDiffDocument(entry, redactDiffOutput);
			if (doc !== null) {
				bounded[safeKey] = doc;
				slots.push({ container: bounded, doc });
				continue;
			}
		}
		if (allowChainResults && entryKey === "chainResults" && Array.isArray(entry)) {
			bounded[safeKey] = entry.map((step) => boundChainStep(step, depth + 1, slots));
			continue;
		}
		bounded[safeKey] = boundRawValue(entry, depth + 1, entryKey, "details", redactDiffOutput);
	}
	return bounded;
}

function boundChainStep(step: unknown, depth: number, slots: DiffDocSlot[]): unknown {
	if (!isRecord(step)) return boundRawValue(step, depth, undefined, undefined, redactDiffOutput);
	const bounded: Record<string, unknown> = {};
	for (const [entryKey, entry] of Object.entries(step)) {
		const safeKey = redactUrlCredentials(entryKey);
		if (entryKey === "result" && isRecord(entry)) {
			const stepResult: Record<string, unknown> = {};
			for (const [resKey, resVal] of Object.entries(entry)) {
				const safeResKey = redactUrlCredentials(resKey);
				if (resKey === "details" && isRecord(resVal)) {
					stepResult[safeResKey] = boundRawOutputDetails(resVal, depth + 2, false, slots);
				} else {
					stepResult[safeResKey] = boundRawValue(resVal, depth + 2, resKey, "result", redactDiffOutput);
				}
			}
			bounded[safeKey] = stepResult;
		} else {
			const safe = hideFileSecrets(entry, ACP_MAX_STRING_BYTES);
			bounded[safeKey] = boundRawValue(safe, depth + 1, entryKey, undefined, redactDiffOutput);
		}
	}
	return bounded;
}

/**
 * Bounds one `rawOutput` record for live and replayed ACP tool updates.
 * Applies `redactDiffOutput` (`redactCommandOutputSecrets(redactUrlCredentials(v))`),
 * preserves schema-validated `DiffDocument` payloads at the two native paths
 * (`result.details.diffDoc` and `result.details.chainResults[i].result.details.diffDoc`)
 * without depth elisions, and sheds tail rows/spans cleanly when byte or node
 * budgets are exceeded so summaries and valid shapes survive transport.
 */
export function boundRawOutput(value: unknown): Record<string, unknown> {
	if (!isRecord(value)) return {};
	const slots: DiffDocSlot[] = [];
	const bounded: Record<string, unknown> = {};
	for (const [entryKey, entry] of Object.entries(value)) {
		const safeKey = redactUrlCredentials(entryKey);
		if (entryKey === "result" && isRecord(entry)) {
			const boundedResult: Record<string, unknown> = {};
			for (const [resKey, resVal] of Object.entries(entry)) {
				const safeResKey = redactUrlCredentials(resKey);
				if (resKey === "details" && isRecord(resVal)) {
					boundedResult[safeResKey] = boundRawOutputDetails(resVal, 2, true, slots);
				} else {
					boundedResult[safeResKey] = boundRawValue(resVal, 2, resKey, "result", redactDiffOutput);
				}
			}
			bounded[safeKey] = boundedResult;
		} else {
			bounded[safeKey] = boundRawValue(entry, 1, entryKey, undefined, redactDiffOutput);
		}
	}

	const measureBytes = (): number | null => {
		try {
			const serialized = JSON.stringify(bounded);
			return serialized === undefined ? null : Buffer.byteLength(serialized, "utf8");
		} catch {
			return null;
		}
	};

	if (slots.length > 0) {
		if (countJsonNodes(bounded) > ACP_MAX_RAW_OUTPUT_NODES) {
			for (const slot of slots) {
				const res = stripDiffDocSpans(slot.doc);
				if (res.stripped) {
					slot.doc = res.doc;
					slot.container.diffDoc = res.doc;
				}
			}
		}

		let bytes = measureBytes();
		if (bytes === null) return { truncated: true, bytes: originalRawRecordBytes(value) ?? 0 };
		let nodes = countJsonNodes(bounded);
		while (bytes > ACP_MAX_RAW_RECORD_BYTES || nodes > ACP_MAX_RAW_OUTPUT_NODES) {
			let largest: DiffDocSlot | null = null;
			let largestLen = 0;
			for (const slot of slots) {
				const len = diffDocBodyLength(slot.doc);
				if (len > largestLen) {
					largestLen = len;
					largest = slot;
				}
			}
			if (largest === null || largestLen === 0) break;
			const overBytes = bytes > ACP_MAX_RAW_RECORD_BYTES * 1.5;
			const overNodes = nodes > ACP_MAX_RAW_OUTPUT_NODES * 1.5;
			const fraction = overBytes || overNodes ? 0.5 : 0.25;
			largest.doc = shedDiffDocTail(largest.doc, fraction);
			largest.container.diffDoc = largest.doc;
			const nextBytes = measureBytes();
			if (nextBytes === null) return { truncated: true, bytes: originalRawRecordBytes(value) ?? 0 };
			bytes = nextBytes;
			nodes = countJsonNodes(bounded);
		}

		if (bytes <= ACP_MAX_RAW_RECORD_BYTES) return bounded;
		return { truncated: true, bytes: originalRawRecordBytes(value) ?? bytes };
	}

	const bytes = measureBytes();
	if (bytes === null) return { truncated: true, bytes: originalRawRecordBytes(value) ?? 0 };
	if (bytes <= ACP_MAX_RAW_RECORD_BYTES) return bounded;
	return { truncated: true, bytes: originalRawRecordBytes(value) ?? bytes };
}

/** The title's scrub for one string: the call's own credentials, in any shape the title would hide (M-53). */
export function redactCallText(value: string): string {
	return redactAllSecrets(value);
}

/**
 * A call's `rawInput`, projected for display as the title is: a secret-named argument or environment block blanked and
 * every string scrubbed with the title's rule before its bound, and the text of a file as in its diff. The `tool_call` card and the permission ask send this one
 * record, so a credential the title hides never rides beside it (M-53). Execution keeps the original arguments.
 */
export function boundRawInput(args: unknown): Record<string, unknown> {
	return boundRawRecord(redactToolArgs(hideFileSecrets(args, ACP_MAX_STRING_BYTES)), redactCallText, args);
}

export function requireBoundedClientString(
	value: unknown,
	name: string,
	maxBytes: number,
	options: { allowEmpty?: boolean } = {},
): string {
	if (typeof value !== "string" || (!options.allowEmpty && value.length === 0)) {
		throw new AcpRequestError(-32602, `${name} is required`, { code: "invalid_params" });
	}
	if (utf8Bytes(value) > maxBytes || hasControlCharacters(value)) {
		throw new AcpRequestError(-32602, `${name} is invalid`, { code: "invalid_params" });
	}
	return value;
}

export function safeStoredString(value: unknown, maxBytes: number, fallback = ""): string {
	if (typeof value !== "string") return fallback;
	let safe = "";
	for (const character of value) {
		const codePoint = character.codePointAt(0);
		safe += codePoint !== undefined && (codePoint <= 0x1f || codePoint === 0x7f) ? " " : character;
	}
	// Everything stored that reaches a client passes here, and redacted ahead of its bound, which could cut a password's scheme off (#446).
	return boundString(redactUrlCredentials(safe), maxBytes);
}

export function safeStoredIdentifier(value: unknown, maxBytes: number): string | null {
	if (typeof value !== "string" || value.length === 0 || hasControlCharacters(value) || utf8Bytes(value) > maxBytes) {
		return null;
	}
	return value;
}

/**
 * A selected route cannot be represented as null merely to satisfy the wire
 * bound: null means genuinely unselected in W001. Refuse the affected method
 * instead, with the fixed internal-error envelope, until the operator repairs
 * the local configuration.
 */
export function safeConfiguredIdentifier(value: unknown, maxBytes: number): string | null {
	if (value === null || value === undefined) return null;
	const safe = safeStoredIdentifier(value, maxBytes);
	if (safe === null) {
		throw new AcpRequestError(-32603, "configured route cannot be represented safely", { code: "internal_error" });
	}
	return safe;
}

export function safeIso(value: unknown): string {
	if (typeof value === "string" && !hasControlCharacters(value)) {
		const timestamp = Date.parse(value);
		if (Number.isFinite(timestamp)) return new Date(timestamp).toISOString();
	}
	return new Date(0).toISOString();
}
