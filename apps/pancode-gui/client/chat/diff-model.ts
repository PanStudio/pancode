// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Diff parsing and bounding for the chat transcript. Pure: no React, no DOM,
 * no network, so `node:test` can exercise every branch.
 *
 * The producer is `generateDiffString()` in src/tools/edit-diff.ts and it does
 * NOT emit a git-style unified diff. It emits a line-numbered review format:
 *
 *     +  12 const added = true;
 *     -  12 const removed = true;
 *        13 const context = true;
 *           ...
 *
 * A marker column (`+`, `-`, or a space), a right-aligned line number padded to
 * the width of the largest line number in the file, one space, then the text.
 * An elided run of unchanged lines is a row whose number column is blank and
 * whose text is exactly `...`. There are no `@@` hunk headers and no `---`/`+++`
 * file headers, so a parser written against unified-diff syntax reads every row
 * as context and reports zero additions.
 *
 * A genuine unified diff is still parsed, because MCP and dynamic tools are free
 * to put one in `details.diff` and the chat must not silently mangle it.
 *
 * Two independent producers can truncate the string, and the card has to tell
 * the truth about which one did:
 *   1. the engine, at MAX_DIFF_BYTES = 32768, appending DIFF_TRUNCATION_MARKER;
 *   2. the ACP wire, at ACP_MAX_RAW_DIFF_BYTES = 28672, appending
 *      WIRE_TRUNCATION_SUFFIX.
 * The wire cap is the tighter of the two, so in practice the wire marker is the
 * one an operator sees on a large edit. The review grammar and both markers come
 * from src/core/views/diff-rows.ts, the module the producer and the terminal
 * renderer read too.
 */

import type { DiffBody, DiffContentKind, DiffDocument } from "../../../../src/core/views/diff-model.js";
import {
	DIFF_SKIPPED_NOTE,
	DIFF_TRUNCATION_MARKER,
	isCappedDiffLine,
	parseReviewDiffRow,
	WIRE_TRUNCATION_SUFFIX,
} from "../../../../src/core/views/diff-rows.js";
import { text } from "../api/narrow.js";

/** write.ts reports this on the result text, not in `details`. */
const NO_TRAILING_NEWLINE_NOTE = "no longer ends with a newline";
/**
 * src/tools/registry.ts:1277 words a parked call that was answered as
 * `<tool> blocked: <actionClass> was not approved`. Matching the producer's own
 * sentence is what separates "not approved" from "the tool broke", which a bare
 * `failed` status cannot say. The same sentence covers a denial at the prompt, a
 * turn cancelled while the approval waited, and an abort, so it proves that the
 * call was not approved and nothing about who declined it.
 */
const NOT_APPROVED_NOTE = "was not approved";
/**
 * src/domains/safety/denial.ts `denialLines` opens the account of a refused call with
 * `Refused by <layer>`: what a live run reads when the operator rejects the card or the
 * safety judge or PanCode's policy refuses it, none of which carries NOT_APPROVED_NOTE.
 */
const REFUSAL_ACCOUNT = /^Refused by (?:PanCode policy|operator approval|MCP server policy)\b/m;

/** Whether a call's result is the runtime's own refusal of it, so nothing ran. */
export function refusalResult(resultText: string | null | undefined): boolean {
	return typeof resultText === "string" && (resultText.includes(NOT_APPROVED_NOTE) || REFUSAL_ACCOUNT.test(resultText));
}

/** DOM bound. The wire is already capped; this stops a pathological row count. */
const MAX_RENDERED_DIFF_ROWS = 2_000;
/** A synthesized "proposed" block is local, so it needs its own bound. */
export const MAX_PROPOSED_ROWS = 400;

export type DiffRowKind = "add" | "del" | "ctx" | "elision" | "hunk";

export interface DiffRow {
	/**
	 * Render identity. A diff row carries no identity on the wire and the array
	 * is rebuilt whole whenever the payload changes, so ordinal position IS the
	 * identity. Assigning it here rather than in the component keeps the choice
	 * visible and stops a renderer inventing a less stable one.
	 */
	readonly id: string;
	readonly kind: DiffRowKind;
	readonly text: string;
	readonly oldLine: number | null;
	readonly newLine: number | null;
	/** True when the engine cut this single line at 500 characters. */
	readonly lineCapped: boolean;
}

function withIds(rows: readonly DiffRow[]): DiffRow[] {
	return rows.map((entry, index) => ({ ...entry, id: `r${index}` }));
}

export type DiffFormat = "pancode" | "unified" | "unparsed";

export interface ParsedDiff {
	readonly format: DiffFormat;
	readonly rows: readonly DiffRow[];
	readonly adds: number;
	readonly dels: number;
	/** Runs of unchanged lines the producer elided, as a row count of `...` markers. */
	readonly elisions: number;
	/** True when either producer cut the string short. Never claim completeness. */
	readonly truncated: boolean;
	/** Plain sentence naming which producer cut it, or null. */
	readonly truncationNote: string | null;
	/** True when the payload carried a "\ No newline at end of file" marker. */
	readonly noNewlineAtEof: boolean;
	/** True when rows were dropped by MAX_RENDERED_DIFF_ROWS rather than by a producer. */
	readonly rowsDropped: number;
	/** A proposal built from a whole-file write: every row is the new text, so it has no removals to count. */
	readonly wholeFile?: boolean;
	/** A whole-file write whose path holds no file now: it creates one. */
	readonly newFile?: boolean;
}

/**
 * What a whole-file write would replace, as the workspace read it before the write: its comparison with the
 * proposal (`baseline-diff.ts`), `null` when no file is there, or undefined when it was not read or cannot be compared (a binary, a
 * cut-short preview, a file too large to compare here).
 */
export type ProposalBaseline = ParsedDiff | null | undefined;

/** The workspace path a whole-file write proposes to replace, or null for any other call. */
export function wholeFileWritePath(input: Record<string, unknown> | undefined): string | null {
	if (input === undefined || (Array.isArray(input.edits) && input.edits.length > 0)) return null;
	return typeof input.content === "string" ? text(input.path) : null;
}

const EMPTY: ParsedDiff = {
	format: "pancode",
	rows: [],
	adds: 0,
	dels: 0,
	elisions: 0,
	truncated: false,
	truncationNote: null,
	noNewlineAtEof: false,
	rowsDropped: 0,
};

/** A payload is treated as binary when it carries a NUL or a lone control byte. */
function looksBinary(source: string): boolean {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: detecting control bytes is the point.
	return /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(source);
}

interface Truncation {
	readonly body: string;
	readonly truncated: boolean;
	readonly note: string | null;
}

function stripTruncation(source: string): Truncation {
	// The wire cap runs last, so its marker is the outermost one when both fired.
	if (source.endsWith(WIRE_TRUNCATION_SUFFIX)) {
		const body = source.slice(0, -WIRE_TRUNCATION_SUFFIX.length);
		return {
			body,
			truncated: true,
			note: "The wire capped this diff at 28 KiB. Lines below the cut were never sent, so this is not the whole change.",
		};
	}
	const pancode = source.indexOf(DIFF_TRUNCATION_MARKER);
	if (pancode >= 0) {
		return {
			body: source.slice(0, pancode),
			truncated: true,
			note: "PanCode capped this diff at 32 KiB. Lines below the cut are not shown, so this is not the whole change.",
		};
	}
	return { body: source, truncated: false, note: null };
}

const UNIFIED_HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function isPancodeFormat(lines: readonly string[]): boolean {
	let numbered = 0;
	for (const line of lines) {
		if (UNIFIED_HUNK.test(line)) return false;
		if (/\d/.test(parseReviewDiffRow(line)?.numberField ?? "")) numbered += 1;
	}
	return numbered > 0;
}

function row(kind: DiffRowKind, text: string, oldLine: number | null, newLine: number | null): DiffRow {
	return { id: "", kind, text, oldLine, newLine, lineCapped: isCappedDiffLine(text) };
}

function parsePancodeRows(lines: readonly string[]): DiffRow[] {
	const rows: DiffRow[] = [];
	for (const line of lines) {
		const match = parseReviewDiffRow(line);
		if (match === null) {
			// A stray line the producer appended (a note, a blank tail). Carry it as
			// context so nothing is silently swallowed.
			if (line.length > 0) rows.push(row("ctx", line, null, null));
			continue;
		}
		const { sign: marker, text } = match;
		const parsed = match.numberField.trim();
		const lineNumber = parsed.length === 0 ? null : Number(parsed);
		if (lineNumber === null) {
			rows.push(row("elision", text, null, null));
			continue;
		}
		if (marker === "+") rows.push(row("add", text, null, lineNumber));
		else if (marker === "-") rows.push(row("del", text, lineNumber, null));
		else rows.push(row("ctx", text, lineNumber, lineNumber));
	}
	return rows;
}

function parseUnifiedRows(lines: readonly string[]): { rows: DiffRow[]; noNewline: boolean } {
	const rows: DiffRow[] = [];
	let oldLine = 0;
	let newLine = 0;
	let noNewline = false;
	for (const line of lines) {
		const hunk = UNIFIED_HUNK.exec(line);
		if (hunk !== null) {
			oldLine = Number(hunk[1]);
			newLine = Number(hunk[2]);
			rows.push(row("hunk", line, oldLine, newLine));
			continue;
		}
		if (line.startsWith("---") || line.startsWith("+++") || line.startsWith("diff ") || line.startsWith("index "))
			continue;
		if (line.startsWith("\\")) {
			noNewline = true;
			continue;
		}
		if (line.startsWith("+")) {
			rows.push(row("add", line.slice(1), null, newLine));
			newLine += 1;
			continue;
		}
		if (line.startsWith("-")) {
			rows.push(row("del", line.slice(1), oldLine, null));
			oldLine += 1;
			continue;
		}
		rows.push(row("ctx", line.startsWith(" ") ? line.slice(1) : line, oldLine, newLine));
		oldLine += 1;
		newLine += 1;
	}
	return { rows, noNewline };
}

function tally(rows: readonly DiffRow[]) {
	let adds = 0;
	let dels = 0;
	let elisions = 0;
	for (const entry of rows) {
		if (entry.kind === "add") adds += 1;
		else if (entry.kind === "del") dels += 1;
		else if (entry.kind === "elision") elisions += 1;
	}
	return { adds, dels, elisions };
}

/**
 * Parse a diff payload from either producer. Never throws: an unrecognizable
 * payload comes back as `format: "unparsed"` with the raw text in one row, and
 * the card says so rather than drawing a convincing but wrong diff.
 */
export function parseDiff(source: string): ParsedDiff {
	if (source.length === 0) return EMPTY;
	const cut = stripTruncation(source);
	if (looksBinary(cut.body))
		return {
			...EMPTY,
			format: "unparsed",
			rows: withIds([row("ctx", cut.body, null, null)]),
			truncated: cut.truncated,
			truncationNote: cut.note,
		};
	const lines = cut.body.split("\n");
	// A trailing newline in the payload produces one empty tail element that is
	// not a row of the diff.
	if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	if (lines.length === 0) return { ...EMPTY, truncated: cut.truncated, truncationNote: cut.note };

	const pancode = isPancodeFormat(lines);
	const parsed = pancode ? { rows: parsePancodeRows(lines), noNewline: false } : parseUnifiedRows(lines);
	let format: DiffFormat = pancode ? "pancode" : "unified";
	if (!pancode && !lines.some((line) => UNIFIED_HUNK.test(line))) {
		// Neither shape. Keep the text visible but refuse to label it a diff.
		format = "unparsed";
	}
	const bounded = withIds(parsed.rows.slice(0, MAX_RENDERED_DIFF_ROWS));
	const counts = tally(bounded);
	return {
		format,
		rows: bounded,
		...counts,
		truncated: cut.truncated,
		truncationNote: cut.note,
		noNewlineAtEof: parsed.noNewline,
		rowsDropped: parsed.rows.length - bounded.length,
	};
}

/** How the diff panel got its content. Drives the card's label, never its layout. */
export type DiffProvenance = "applied" | "proposed" | "rejected" | "unverified" | "skipped" | "unchanged" | "absent";

export interface DiffPanel {
	readonly provenance: DiffProvenance;
	/** Short label above the block: "Applied", "Proposed · not yet applied", … */
	readonly label: string;
	readonly diff: ParsedDiff | null;
	/** Structured DiffDocument from `details.diffDoc`, when the tool emitted one. */
	readonly doc?: DiffDocument | null;
	/** A sentence to show instead of, or beside, the block. Never model prose. */
	readonly note: string | null;
	readonly firstChangedLine: number | null;
	readonly path: string | null;
}

const VALID_DIFF_KINDS = new Set<DiffContentKind>(["code", "prose", "structured", "table", "binary", "empty", "text"]);
const VALID_BODY_KINDS = new Set<DiffBody["kind"]>(["code", "prose", "structured", "table", "fallback"]);

/** Type guard for a wire-safe `DiffDocument` carried on `details.diffDoc`. */
export function isDiffDocument(value: unknown): value is DiffDocument {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const doc = value as Record<string, unknown>;
	if (doc.version !== 1) return false;
	if (typeof doc.kind !== "string" || !VALID_DIFF_KINDS.has(doc.kind as DiffContentKind)) return false;
	if (typeof doc.summary !== "object" || doc.summary === null || Array.isArray(doc.summary)) return false;
	const summary = doc.summary as Record<string, unknown>;
	if (
		typeof summary.addedLines !== "number" ||
		!Number.isFinite(summary.addedLines) ||
		typeof summary.removedLines !== "number" ||
		!Number.isFinite(summary.removedLines)
	) {
		return false;
	}
	if (typeof doc.body !== "object" || doc.body === null || Array.isArray(doc.body)) return false;
	const body = doc.body as Record<string, unknown>;
	if (typeof body.kind !== "string" || !VALID_BODY_KINDS.has(body.kind as DiffBody["kind"])) return false;
	if (body.kind === "code" && !Array.isArray(body.rows)) return false;
	if (body.kind === "prose" && !Array.isArray(body.blocks)) return false;
	if (body.kind === "structured" && !Array.isArray(body.entries)) return false;
	if (body.kind === "table" && (!Array.isArray(body.headers) || !Array.isArray(body.rows))) return false;
	if (body.kind === "fallback" && typeof body.reason !== "string") return false;
	return typeof doc.truncated === "boolean";
}

const PROVENANCE_LABEL: Readonly<Record<DiffProvenance, string>> = {
	applied: "Applied",
	proposed: "Proposed · not yet applied",
	rejected: "Not applied · refused",
	unverified: "Application unverified · the call did not complete",
	skipped: "No diff available",
	unchanged: "No textual change",
	absent: "No diff available",
};

/**
 * Split into lines, keeping one line more than the render budget so the caller
 * can still tell that it overflowed. Slicing exactly to the budget here would
 * make the block indistinguishable from a proposal that happened to fit.
 */
function lines(value: string, limit: number): string[] {
	const split = value.split("\n");
	if (split.length > 0 && split[split.length - 1] === "") split.pop();
	return split.slice(0, limit + 1);
}

/**
 * Synthesize a reviewable block from the tool's ARGUMENTS, for the window
 * between the permission request and the applied result. Every row is local;
 * nothing here claims the change happened.
 */
export function synthesizeProposedDiff(
	input: Record<string, unknown> | undefined,
	baseline?: ProposalBaseline,
): ParsedDiff | null {
	if (input === undefined) return null;
	// A comparison with the file now (`baseline-diff.ts`) is already the whole proposal.
	if (baseline) return baseline;
	const rows: DiffRow[] = [];
	const edits = input.edits;
	let dropped = false;
	if (Array.isArray(edits) && edits.length > 0) {
		for (const entry of edits) {
			if (typeof entry !== "object" || entry === null) continue;
			if (rows.length >= MAX_PROPOSED_ROWS) {
				dropped = true;
				break;
			}
			const record = entry as Record<string, unknown>;
			const oldText = text(record.oldText);
			const newText = text(record.newText);
			if (rows.length > 0) rows.push(row("elision", "...", null, null));
			if (oldText !== null) for (const line of lines(oldText, MAX_PROPOSED_ROWS)) rows.push(row("del", line, null, null));
			if (newText !== null) for (const line of lines(newText, MAX_PROPOSED_ROWS)) rows.push(row("add", line, null, null));
		}
	} else {
		const content = text(input.content);
		if (content === null) return null;
		let number = 1;
		for (const line of lines(content, MAX_PROPOSED_ROWS)) {
			rows.push(row("add", line, null, number));
			number += 1;
		}
	}
	if (rows.length === 0) return null;
	const bounded = withIds(rows.slice(0, MAX_PROPOSED_ROWS));
	const truncated = dropped || rows.length > bounded.length;
	return {
		format: "pancode",
		rows: bounded,
		...tally(bounded),
		truncated,
		truncationNote: truncated ? `This preview stops at ${MAX_PROPOSED_ROWS} lines. The proposal itself is longer.` : null,
		noNewlineAtEof: false,
		rowsDropped: rows.length - bounded.length,
		...(Array.isArray(edits) && edits.length > 0
			? {}
			: { wholeFile: true, ...(baseline === null ? { newFile: true } : {}) }),
	};
}

export interface DiffInputs {
	readonly rawInput: Record<string, unknown> | undefined;
	/** `rawOutput.result` once unwrapped, or undefined when the call has not settled. */
	readonly result: Record<string, unknown> | undefined;
	/** The result's text, whether it came from `output` or an error `message`. */
	readonly resultText: string | null;
	readonly status: string;
	readonly isError: boolean;
	/** The operator's answer to this call's approval, when the session still holds it. */
	readonly decision?: string | undefined;
	/** The file a whole-file write replaces, as read before it lands. */
	readonly baseline?: ProposalBaseline;
}

/**
 * Decide what the diff panel shows for one edit/write/artifact call. The whole
 * decision lives here so the component is a switch over `provenance`.
 */
export function diffPanel(inputs: DiffInputs): DiffPanel {
	const details =
		typeof inputs.result?.details === "object" && inputs.result.details !== null
			? (inputs.result.details as Record<string, unknown>)
			: undefined;
	const rawDoc = details !== undefined && isDiffDocument(details.diffDoc) ? details.diffDoc : null;
	const path = text(inputs.rawInput?.path) ?? rawDoc?.filePath ?? null;
	const raw = details === undefined ? null : text(details.diff);
	const firstChangedLine =
		typeof details?.firstChangedLine === "number" && Number.isInteger(details.firstChangedLine)
			? details.firstChangedLine
			: rawDoc?.summary.firstChangedLine !== undefined && Number.isInteger(rawDoc.summary.firstChangedLine)
				? rawDoc.summary.firstChangedLine
				: null;
	// Only a COMPLETED call has earned the right to say there is nothing to show.
	// A refused or failed write produced no diff precisely because it never ran,
	// and suppressing the proposal there erases the evidence of what the operator
	// just turned down: the card would read "No diff available" under the very
	// change they refused, with the arguments surviving only inside the closed
	// raw disclosure.
	const completed = inputs.status === "completed";
	// A bare `failed` or `cancelled` status proves neither an operator rejection
	// nor zero bytes written. Only the producer's own refusal sentence earns
	// "not approved"; everything else stays neutral about what reached disk.
	const refused = refusalResult(inputs.resultText);
	const settled = inputs.status === "failed" || inputs.status === "cancelled" || inputs.status === "unknown";

	if (rawDoc !== null) {
		const parsed = raw !== null ? parseDiff(raw) : null;
		if (rawDoc.body.kind === "fallback" && rawDoc.body.reason === "too-large") {
			return {
				provenance: "skipped",
				label: PROVENANCE_LABEL.skipped,
				diff: parsed,
				doc: rawDoc,
				note:
					rawDoc.body.message ??
					rawDoc.summary.skippedReason ??
					"The file is larger than 1 MiB, so PanCode did not render a diff. The change itself still happened.",
				firstChangedLine,
				path,
			};
		}
		if (
			rawDoc.kind === "empty" &&
			rawDoc.summary.addedLines === 0 &&
			rawDoc.summary.removedLines === 0 &&
			rawDoc.summary.newFile !== true
		) {
			return {
				provenance: "unchanged",
				label: PROVENANCE_LABEL.unchanged,
				diff: parsed,
				doc: rawDoc,
				note: "The tool reported success and produced an empty diff, so the file's text is unchanged.",
				firstChangedLine,
				path,
			};
		}
		return {
			provenance: "applied",
			label: PROVENANCE_LABEL.applied,
			diff: parsed,
			doc: rawDoc,
			note: null,
			firstChangedLine,
			path,
		};
	}

	if (raw !== null) {
		const parsed = parseDiff(raw);
		const noNewline = parsed.noNewlineAtEof || (inputs.resultText?.includes(NO_TRAILING_NEWLINE_NOTE) ?? false);
		const diff = noNewline === parsed.noNewlineAtEof ? parsed : { ...parsed, noNewlineAtEof: true };
		if (diff.rows.length === 0)
			return {
				provenance: "unchanged",
				label: PROVENANCE_LABEL.unchanged,
				diff,
				note: "The tool reported success and produced an empty diff, so the file's text is unchanged.",
				firstChangedLine,
				path,
			};
		return {
			provenance: "applied",
			label: PROVENANCE_LABEL.applied,
			diff,
			note:
				diff.format === "unparsed"
					? "PanCode returned a diff this view could not parse. The raw bytes are in the disclosure below."
					: null,
			firstChangedLine,
			path,
		};
	}

	if (inputs.resultText?.includes(DIFF_SKIPPED_NOTE) === true)
		return {
			provenance: "skipped",
			label: PROVENANCE_LABEL.skipped,
			diff: null,
			note: "The file is larger than 1 MiB, so PanCode did not render a diff. The change itself still happened.",
			firstChangedLine,
			path,
		};

	const proposed = completed ? null : synthesizeProposedDiff(inputs.rawInput, inputs.baseline);
	if (proposed !== null) {
		const provenance: DiffProvenance = refused ? "rejected" : settled ? "unverified" : "proposed";
		const note =
			provenance === "rejected"
				? "Nothing was written. This is the change PanCode asked to make."
				: provenance === "unverified"
					? `${inputs.status === "unknown" ? "No terminal result was reported" : "The call did not complete"}, so this view cannot confirm whether any of it reached the file. This is the change PanCode asked to make.`
					: "Built from the tool's arguments in this browser. Nothing has been written yet.";
		const label =
			provenance === "unverified" && inputs.status === "unknown"
				? "Application unverified · no terminal result"
				: provenance === "rejected" && inputs.decision === "rejected"
					? "Not applied · denied"
					: PROVENANCE_LABEL[provenance];
		return { provenance, label, diff: proposed, note, firstChangedLine, path };
	}

	return {
		provenance: "absent",
		label: PROVENANCE_LABEL.absent,
		diff: null,
		note: inputs.isError ? null : "This call reported no diff.",
		firstChangedLine,
		path,
	};
}

/**
 * `+12 −3` for the header strip, with the real minus sign. A diff cut short is partial, so it states no count rather
 * than a low one, as the terminal's folded row does.
 */
export function diffCounts(diff: ParsedDiff): string | null {
	if (diff.truncated || diff.rowsDropped > 0) return null;
	// A whole-file proposal not compared with the file now cannot know what it removes, so it claims no "−0".
	if (diff.wholeFile === true) return `+${diff.adds} · ${diff.newFile === true ? "new file" : "replaces file"}`;
	return `+${diff.adds} −${diff.dels}`;
}

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
	return `${count} ${count === 1 ? singular : plural}`;
}

function semanticDigestParts(doc: DiffDocument): string[] {
	const s = doc.summary;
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

/** Semantic summary string for a `DiffDocument` (used in card digests and diff headers). */
export function diffDocCounts(doc: DiffDocument): string | null {
	const s = doc.summary;
	let headline: string;
	if (s.newFile === true) {
		if (s.binary) {
			headline = "new file · binary file";
		} else if (s.skippedReason !== undefined) {
			headline = `new file · ${s.skippedReason}`;
		} else if (doc.kind === "empty" && s.addedLines === 0 && s.removedLines === 0) {
			headline = "new file (empty)";
		} else {
			const parts = semanticDigestParts(doc);
			headline =
				parts.length > 0
					? `new file · ${parts.join(", ")} (+${s.addedLines})`
					: `new file · +${pluralize(s.addedLines, "line")}`;
		}
	} else if (s.binary) {
		headline = "Binary file differs";
	} else if (s.skippedReason !== undefined) {
		headline = s.skippedReason;
	} else if (doc.kind === "empty" && s.addedLines === 0 && s.removedLines === 0) {
		headline = "No changes";
	} else {
		const parts = semanticDigestParts(doc);
		const lineStat = `+${s.addedLines} -${s.removedLines}`;
		headline = parts.length > 0 ? `${parts.join(", ")} (${lineStat})` : `${lineStat} lines`;
	}
	const trimmed = headline.trim();
	return trimmed.length > 0 ? trimmed : null;
}

export type { DiffDocument };
