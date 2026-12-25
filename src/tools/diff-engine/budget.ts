// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Secret redaction, size guards, inline-span budgeting, and UTF-8 byte-budget
 * enforcement for `DiffDocument`.
 */

import * as Diff from "diff";
import {
	type DiffBody,
	type DiffCodeRow,
	type DiffDocument,
	type DiffProseBlock,
	type DiffStructuredEntry,
	type DiffTableRow,
	encodeInlineSpans,
	type InlineSpan,
	type PackedInlineSpans,
} from "../../core/views/diff-model.js";
import { DIFF_TRUNCATION_MARKER } from "../../core/views/diff-rows.js";
import { redactCommandOutputSecrets } from "../../lib/secrets/redact.js";
import { redactUrlCredentials } from "../../lib/secrets/redaction.js";

/** Maximum input size per side (1 MiB). Inputs larger than this are skipped. */
export const MAX_DIFF_INPUT_BYTES = 1_048_576;
/** Single-line byte threshold (64 KiB) that triggers the fast-path code diff. */
export const MAX_SINGLE_LINE_FAST_PATH_BYTES = 65_536;
/** Maximum serialized UTF-8 size of a `DiffDocument` (18 KiB). */
export const MAX_DIFF_DOC_BYTES = 18_432;
/** Maximum total packed span numbers (`start, end, kind` triples) per `DiffDocument`. */
export const MAX_DIFF_DOC_SPAN_NUMBERS = 600;

const PEM_REDACTED_MARKER = "[redacted:pem]";
const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY|PRIVATE KEY BLOCK)-----/u;
const PEM_END_RE = /-----END [A-Z0-9 ]*(?:PRIVATE KEY|PRIVATE KEY BLOCK)-----/u;
const SINGLE_LINE_PEM_RE =
	/-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY|PRIVATE KEY BLOCK)-----.*?-----END [A-Z0-9 ]*(?:PRIVATE KEY|PRIVATE KEY BLOCK)-----/gu;
const PEM_BODY_LINE_RE = /^(?:(?=[A-Za-z0-9+/=]{4,}$)[A-Za-z0-9+/]+={0,2}|(?:Proc-Type|DEK-Info):.*)$/u;

/**
 * Line-count-preserving multi-line PEM private key scrubber.
 * Replaces every line inside a `-----BEGIN ... PRIVATE KEY-----` ... `-----END ... PRIVATE KEY-----`
 * block (or, when unclosed, following base64/armor-header lines up to the first blank or non-base64
 * line) with `[redacted:pem]` while keeping the exact same number of `\n` newlines so line numbers
 * never shift.
 */
export function redactMultilinePemBlocks(text: string): string {
	if (!text.includes("PRIVATE KEY")) return text;
	const lines = text.split("\n");
	const out = [...lines];
	let mutated = false;

	let i = 0;
	while (i < lines.length) {
		const line = lines[i] ?? "";
		if (!PEM_BEGIN_RE.test(line)) {
			// An END whose BEGIN is gone: the body is the full lines above it, of which only the last may be short.
			if (PEM_END_RE.test(line)) {
				for (let k = i - 1; k >= 0 && PEM_BODY_LINE_RE.test((lines[k] ?? "").trim()); k -= 1) {
					if (out[k] === PEM_REDACTED_MARKER || (k < i - 1 && (lines[k] ?? "").trim().length < 32)) break;
					out[k] = PEM_REDACTED_MARKER;
					mutated = true;
				}
			}
			i += 1;
			continue;
		}

		// Handle single-line BEGIN...END without breaking surrounding syntax (e.g. JSON strings).
		if (PEM_END_RE.test(line)) {
			const replaced = line.replace(SINGLE_LINE_PEM_RE, PEM_REDACTED_MARKER);
			if (replaced !== line && !PEM_BEGIN_RE.test(replaced)) {
				out[i] = replaced;
				mutated = true;
				i += 1;
				continue;
			}
		}

		// Search forward for the matching END line (stopping if another BEGIN starts first).
		let endIdx = -1;
		for (let j = i + 1; j < lines.length; j += 1) {
			const candidate = lines[j] ?? "";
			if (PEM_END_RE.test(candidate)) {
				endIdx = j;
				break;
			}
			if (PEM_BEGIN_RE.test(candidate)) {
				break;
			}
		}

		mutated = true;
		if (endIdx !== -1) {
			for (let k = i; k <= endIdx; k += 1) {
				out[k] = PEM_REDACTED_MARKER;
			}
			i = endIdx + 1;
		} else {
			// Unclosed BEGIN: scrub BEGIN line and following base64/header lines up to first blank/non-base64 line.
			out[i] = PEM_REDACTED_MARKER;
			let j = i + 1;
			while (j < lines.length) {
				const trimmed = (lines[j] ?? "").trim();
				if (trimmed.length === 0 || PEM_BEGIN_RE.test(trimmed)) break;
				if (!PEM_BODY_LINE_RE.test(trimmed)) break;
				out[j] = PEM_REDACTED_MARKER;
				j += 1;
			}
			i = j;
		}
	}

	return mutated ? out.join("\n") : text;
}

/** Maximum Myers edit length for word-level inline span diffs. */
const MAX_WORD_DIFF_EDIT_LENGTH = 1_000;

/** Canonical diff redaction: URL credentials first, then command-output secret shapes. */
function redactDiffOutput(value: string): string {
	return redactCommandOutputSecrets(redactUrlCredentials(value));
}

export interface RedactedText {
	readonly text: string;
	readonly mutated: boolean;
}

/** Redact one line/cell and report whether redaction mutated the text. */
export function redactLinePreserving(value: string): RedactedText {
	const redacted = redactDiffOutput(value);
	return {
		text: redacted,
		mutated: redacted !== value || redacted.includes(PEM_REDACTED_MARKER),
	};
}

/** True when `text` contains a NUL byte, indicating binary content. */
export function hasBinaryNul(text: string): boolean {
	return text.indexOf("\0") !== -1;
}

/**
 * True when any single line in `text` exceeds `MAX_SINGLE_LINE_FAST_PATH_BYTES`
 * UTF-8 bytes, scanned in O(N) without splitting the whole file into an array.
 */
export function exceedsSingleLineFastPath(text: string): boolean {
	let start = 0;
	while (start <= text.length) {
		const nl = text.indexOf("\n", start);
		const end = nl === -1 ? text.length : nl;
		const len = end - start;
		if (len > MAX_SINGLE_LINE_FAST_PATH_BYTES) return true;
		if (len * 3 > MAX_SINGLE_LINE_FAST_PATH_BYTES) {
			if (Buffer.byteLength(text.slice(start, end), "utf8") > MAX_SINGLE_LINE_FAST_PATH_BYTES) {
				return true;
			}
		}
		if (nl === -1) break;
		start = nl + 1;
	}
	return false;
}

export interface SpanBudget {
	remaining: number;
}

export function createSpanBudget(maxNumbers = MAX_DIFF_DOC_SPAN_NUMBERS): SpanBudget {
	return { remaining: maxNumbers };
}

/**
 * Compute word-level inline spans between two already-redacted strings within `budget`.
 * Caller must skip calling this when redaction mutated either string.
 */
export function computeWordSpans(
	before: string,
	after: string,
	budget: SpanBudget,
	maxChars = 500,
): { beforeSpans?: PackedInlineSpans; afterSpans?: PackedInlineSpans } {
	if (budget.remaining < 3 || before === after || before.length > maxChars || after.length > maxChars) {
		return {};
	}
	const parts = Diff.diffWordsWithSpace(before, after, { maxEditLength: MAX_WORD_DIFF_EDIT_LENGTH });
	if (parts === undefined) {
		return {};
	}
	const beforeList: InlineSpan[] = [];
	const afterList: InlineSpan[] = [];
	let beforeOffset = 0;
	let afterOffset = 0;
	for (const part of parts) {
		const len = part.value.length;
		if (part.removed) {
			if (len > 0) beforeList.push({ start: beforeOffset, end: beforeOffset + len, kind: "del" });
			beforeOffset += len;
		} else if (part.added) {
			if (len > 0) afterList.push({ start: afterOffset, end: afterOffset + len, kind: "add" });
			afterOffset += len;
		} else {
			beforeOffset += len;
			afterOffset += len;
		}
	}

	let beforePacked = encodeInlineSpans(beforeList);
	let afterPacked = encodeInlineSpans(afterList);
	const total = beforePacked.length + afterPacked.length;
	if (total === 0) return {};
	if (total > budget.remaining) {
		// Fit as many complete triples as remain in the budget, splitting evenly if both sides exist.
		const half = Math.floor(budget.remaining / 6) * 3;
		if (beforePacked.length > 0 && afterPacked.length > 0) {
			beforePacked = beforePacked.slice(0, Math.min(beforePacked.length, half));
			const rest = Math.floor((budget.remaining - beforePacked.length) / 3) * 3;
			afterPacked = afterPacked.slice(0, Math.min(afterPacked.length, rest));
		} else if (beforePacked.length > 0) {
			beforePacked = beforePacked.slice(0, Math.floor(budget.remaining / 3) * 3);
		} else {
			afterPacked = afterPacked.slice(0, Math.floor(budget.remaining / 3) * 3);
		}
	}
	budget.remaining = Math.max(0, budget.remaining - beforePacked.length - afterPacked.length);
	return {
		...(beforePacked.length > 0 ? { beforeSpans: beforePacked } : {}),
		...(afterPacked.length > 0 ? { afterSpans: afterPacked } : {}),
	};
}

function serializedBytes(doc: DiffDocument): number {
	return Buffer.byteLength(JSON.stringify(doc), "utf8");
}

function stripCodeRowSpans(rows: readonly DiffCodeRow[]): DiffCodeRow[] {
	return rows.map(({ spans: _spans, ...rest }) => rest);
}

function stripTableRowSpans(rows: readonly DiffTableRow[]): DiffTableRow[] {
	return rows.map((row) => {
		if (row.changes === undefined) return row;
		return {
			...row,
			changes: row.changes.map(({ beforeSpans: _b, afterSpans: _a, ...rest }) => rest),
		};
	});
}

function stripProseBlockSpans(blocks: readonly DiffProseBlock[]): DiffProseBlock[] {
	return blocks.map(({ beforeSpans: _b, afterSpans: _a, codeRows, tableRows, ...rest }) => ({
		...rest,
		...(codeRows !== undefined ? { codeRows: stripCodeRowSpans(codeRows) } : {}),
		...(tableRows !== undefined ? { tableRows: stripTableRowSpans(tableRows) } : {}),
	}));
}

function stripStructuredSpans(entries: readonly DiffStructuredEntry[]): DiffStructuredEntry[] {
	return entries.map(({ beforeSpans: _b, afterSpans: _a, ...rest }) => rest);
}

function stripBodySpans(body: DiffBody): DiffBody {
	switch (body.kind) {
		case "code":
			return { ...body, rows: stripCodeRowSpans(body.rows) };
		case "table":
			return { ...body, rows: stripTableRowSpans(body.rows) };
		case "prose":
			return { ...body, blocks: stripProseBlockSpans(body.blocks) };
		case "structured":
			return { ...body, entries: stripStructuredSpans(body.entries) };
		case "fallback":
			return body.rows !== undefined ? { ...body, rows: stripCodeRowSpans(body.rows) } : body;
	}
}

function bodyItemCount(body: DiffBody): number {
	switch (body.kind) {
		case "code":
			return body.rows.length;
		case "table":
			return body.rows.length;
		case "prose":
			return body.blocks.length;
		case "structured":
			return body.entries.length;
		case "fallback":
			return body.rows?.length ?? 0;
	}
}

function sliceBody(body: DiffBody, count: number): DiffBody {
	switch (body.kind) {
		case "code":
			return {
				...body,
				rows: [...body.rows.slice(0, count), { kind: "elision", text: "...", note: DIFF_TRUNCATION_MARKER }],
			};
		case "table":
			return {
				...body,
				rows: [...body.rows.slice(0, count), { kind: "elision", note: DIFF_TRUNCATION_MARKER }],
			};
		case "prose":
			return {
				...body,
				blocks: [
					...body.blocks.slice(0, count),
					{ kind: "elision", change: "unchanged", text: "...", note: DIFF_TRUNCATION_MARKER },
				],
			};
		case "structured":
			return {
				...body,
				entries: body.entries.slice(0, count),
			};
		case "fallback":
			return body.rows !== undefined
				? {
						...body,
						rows: [...body.rows.slice(0, count), { kind: "elision", text: "...", note: DIFF_TRUNCATION_MARKER }],
					}
				: body;
	}
}

function emptyBody(body: DiffBody): DiffBody {
	switch (body.kind) {
		case "code":
			return { ...body, rows: [] };
		case "table":
			return { ...body, rows: [] };
		case "prose":
			return { ...body, blocks: [] };
		case "structured":
			return { ...body, entries: [] };
		case "fallback":
			return body.rows !== undefined ? { ...body, rows: [] } : body;
	}
}

/**
 * Enforce the serialized UTF-8 byte budget (`MAX_DIFF_DOC_BYTES`, 18 KiB) on `doc`.
 * Keeps `doc.summary` intact and sets truthful `truncated: true` and `truncationNote`
 * whenever body content is trimmed.
 */
export function enforceDiffDocumentBudget(doc: DiffDocument, maxBytes = MAX_DIFF_DOC_BYTES): DiffDocument {
	if (serializedBytes(doc) <= maxBytes) return doc;

	const note = doc.truncationNote ?? DIFF_TRUNCATION_MARKER;
	const totalItems = bodyItemCount(doc.body);

	const fitBody = (sourceBody: DiffBody): DiffDocument | null => {
		let lo = 0;
		let hi = totalItems;
		let best: DiffDocument | null = null;
		while (lo <= hi) {
			const mid = (lo + hi) >>> 1;
			const candidate: DiffDocument = {
				...doc,
				body: mid === totalItems ? sourceBody : sliceBody(sourceBody, mid),
				truncated: true,
				truncationNote: note,
			};
			if (serializedBytes(candidate) <= maxBytes) {
				best = candidate;
				lo = mid + 1;
			} else {
				hi = mid - 1;
			}
		}
		return best;
	};

	const withSpans = fitBody(doc.body);
	if (withSpans !== null && bodyItemCount(withSpans.body) > 1) return withSpans;

	const withoutSpans = fitBody(stripBodySpans(doc.body));
	if (withoutSpans !== null) return withoutSpans;

	const emptyDoc: DiffDocument = {
		...doc,
		body: emptyBody(doc.body),
		truncated: true,
		truncationNote: note,
	};
	if (serializedBytes(emptyDoc) <= maxBytes) return emptyDoc;

	if (emptyDoc.body.kind === "table" && emptyDoc.body.headers.length > 0) {
		let lo = 0;
		let hi = emptyDoc.body.headers.length;
		let best: DiffDocument | null = null;
		while (lo <= hi) {
			const mid = (lo + hi) >>> 1;
			const candidate: DiffDocument = {
				...emptyDoc,
				body: {
					...emptyDoc.body,
					headers: emptyDoc.body.headers.slice(0, mid),
				},
			};
			if (serializedBytes(candidate) <= maxBytes) {
				best = candidate;
				lo = mid + 1;
			} else {
				hi = mid - 1;
			}
		}
		if (best !== null) return best;
		return {
			...emptyDoc,
			body: { ...emptyDoc.body, headers: [] },
		};
	}

	return emptyDoc;
}
