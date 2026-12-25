// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import * as Diff from "diff";
import { CODE_EXTENSION } from "../core/test-paths.js";
import { isRecord } from "../core/type-guards.js";
import type { DiffDocument } from "../core/views/diff-model.js";
import { capDiffLine, DIFF_TRUNCATION_MARKER } from "../core/views/diff-rows.js";
import { redactCommandOutputSecrets } from "../lib/secrets/redact.js";
import { redactSecretString } from "../lib/secrets/redaction.js";
import { hasBinaryNul, redactMultilinePemBlocks } from "./diff-engine/budget.js";
import { holdsSecretName } from "./diff-engine/structured.js";
import { generateDiffDocument } from "./diff-engine.js";
import { truncateUtf8 } from "./truncate-utf8.js";

export interface Edit {
	oldText: string;
	newText: string;
}

/**
 * MUTATE size posture for `details.diff`: the diff is a bounded review surface,
 * not an offloadable OBSERVE payload. A single changed-or-context line is capped
 * in width so a multi-megabyte line (e.g. a change adjacent to a 21MB minified
 * line) cannot make the diff larger than the file, and the whole diff carries a
 * byte backstop for pathological multi-line changes. Line accounting
 * (`firstChangedLine`, elision counts) is unaffected because only the rendered
 * text is capped, never the line count.
 */
const MAX_DIFF_BYTES = 32_768;
const FUZZY_GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export interface EditDiffResult {
	diff: string;
	firstChangedLine: number | undefined;
	/** Line counts of the whole change; the diff text itself is capped. */
	addedLines: number;
	removedLines: number;
}

/** One changed region with its context lines, as plain text for a client that draws its own diff (ACP `diff`). */
export interface TextHunk {
	oldText: string;
	newText: string;
}

export interface EditDiffDocumentResult {
	diffDoc: DiffDocument;
	/** Every changed region; empty for a binary or huge change or one near a keyed secret, which keeps its text answer only. */
	textHunks: TextHunk[];
	firstChangedLine: number | undefined;
	addedLines: number;
	removedLines: number;
}

export function normalizeToLF(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function restoreLineEndings(text: string, ending: "\r\n" | "\n"): string {
	return ending === "\r\n" ? text.replace(/\n/g, "\r\n") : text;
}

export function stripBom(content: string): { bom: string; text: string } {
	return content.startsWith("\uFEFF") ? { bom: "\uFEFF", text: content.slice(1) } : { bom: "", text: content };
}

function normalizeFuzzyCharacters(text: string): string {
	return text
		.normalize("NFKC")
		.replace(/[\u2018\u2019\u201A\u201B]/g, "'")
		.replace(/[\u201C\u201D\u201E\u201F]/g, '"')
		.replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
		.replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");
}

function normalizeForFuzzyMatch(text: string): string {
	return normalizeFuzzyCharacters(text)
		.split("\n")
		.map((line) => line.trimEnd())
		.join("\n");
}

interface LineBounds {
	contentStart: number;
	contentEnd: number;
	terminatorEnd: number;
	text: string;
}

interface ResolvedMatch {
	index: number;
	matchLength: number;
	newText: string;
	/** 1-based line of every occurrence; more than one refuses the edit. */
	lines: readonly number[];
}

function linesAtIndexes(content: string, indexes: ReadonlyArray<number>): number[] {
	const lines: number[] = [];
	let pos = 0;
	let line = 1;
	for (const index of indexes) {
		for (let nl = content.indexOf("\n", pos); nl !== -1 && nl < index; nl = content.indexOf("\n", nl + 1)) {
			line += 1;
		}
		pos = index;
		lines.push(line);
	}
	return lines;
}

function findNonOverlappingOccurrences(content: string, text: string): number[] {
	if (text.length === 0) return [];
	const indexes: number[] = [];
	let fromIndex = 0;
	for (;;) {
		const index = content.indexOf(text, fromIndex);
		if (index === -1) break;
		indexes.push(index);
		fromIndex = index + text.length;
	}
	return indexes;
}

function splitLineBounds(content: string): LineBounds[] {
	const lines: LineBounds[] = [];
	let contentStart = 0;
	for (let nl = content.indexOf("\n"); nl !== -1; nl = content.indexOf("\n", contentStart)) {
		lines.push({ contentStart, contentEnd: nl, terminatorEnd: nl + 1, text: content.slice(contentStart, nl) });
		contentStart = nl + 1;
	}
	lines.push({
		contentStart,
		contentEnd: content.length,
		terminatorEnd: content.length,
		text: content.slice(contentStart),
	});
	return lines;
}

function lineIndexAtOffset(lines: ReadonlyArray<LineBounds>, offset: number): number {
	let lo = 0;
	let hi = lines.length - 1;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		const line = lines[mid];
		if (line && offset < line.terminatorEnd) hi = mid;
		else lo = mid + 1;
	}
	return Math.max(0, hi);
}

interface ContentMatchCache {
	fuzzyContent?: string;
	contentLines?: LineBounds[];
	fuzzyLines?: LineBounds[];
	strippedContentLines?: string[];
}

function originalOffsetForFuzzyLine(line: string, fuzzyLine: string, offset: number): number | null {
	const segments = FUZZY_GRAPHEME_SEGMENTER.segment(line);
	let normalized = "";
	let originalOffset: number | null = offset === 0 ? 0 : null;
	for (const { segment, index } of segments) {
		normalized += normalizeFuzzyCharacters(segment);
		if (normalized.length === offset) {
			if (originalOffset !== null) return null;
			originalOffset = index + segment.length;
		}
	}
	return normalized.trimEnd() === fuzzyLine ? originalOffset : null;
}

// Map offsets exactly, never widening substring matches to whole lines: in audit finding 1,
// replacing a widened span with newText alone deleted the rest of the line.
function originalSpanForFuzzyMatch(
	content: string,
	fuzzyContent: string,
	matchIndex: number,
	matchLength: number,
	cache: ContentMatchCache,
): { index: number; matchLength: number } | null {
	cache.contentLines ??= splitLineBounds(content);
	cache.fuzzyLines ??= splitLineBounds(fuzzyContent);
	const originalLines = cache.contentLines;
	const fuzzyLines = cache.fuzzyLines;
	const startLine = lineIndexAtOffset(fuzzyLines, matchIndex);
	const endLine = lineIndexAtOffset(fuzzyLines, matchIndex + matchLength - 1);
	const originalStartLine = originalLines[startLine];
	const originalEndLine = originalLines[endLine];
	const fuzzyStartLine = fuzzyLines[startLine];
	const fuzzyEndLine = fuzzyLines[endLine];
	if (!originalStartLine || !originalEndLine || !fuzzyStartLine || !fuzzyEndLine) return null;
	const startOffset = matchIndex - fuzzyStartLine.contentStart;
	const endOffset = matchIndex + matchLength - fuzzyEndLine.contentStart;
	const originalStartOffset =
		startOffset === fuzzyStartLine.text.length
			? originalStartLine.text.length
			: originalOffsetForFuzzyLine(originalStartLine.text, fuzzyStartLine.text, startOffset);
	const originalEndOffset =
		endOffset > fuzzyEndLine.text.length
			? originalEndLine.terminatorEnd - originalEndLine.contentStart
			: originalOffsetForFuzzyLine(originalEndLine.text, fuzzyEndLine.text, endOffset);
	if (originalStartOffset === null || originalEndOffset === null) return null;
	const originalStart = originalStartLine.contentStart + originalStartOffset;
	const coversWholeLines = startOffset === 0 && endOffset === fuzzyEndLine.text.length;
	const originalEnd = coversWholeLines ? originalEndLine.contentEnd : originalEndLine.contentStart + originalEndOffset;
	return { index: originalStart, matchLength: originalEnd - originalStart };
}

function leadingWhitespace(line: string): string {
	return /^[\t ]*/.exec(line)?.[0] ?? "";
}

function stripLeadingWhitespace(line: string): string {
	return line.slice(leadingWhitespace(line).length);
}

function findExactMatch(content: string, oldText: string, newText: string): ResolvedMatch | null {
	const indexes = findNonOverlappingOccurrences(content, oldText);
	const first = indexes[0];
	if (first === undefined) return null;
	return { index: first, matchLength: oldText.length, newText, lines: linesAtIndexes(content, indexes) };
}

function spliceChangedLine(originalLine: string, oldLine: string, newLine: string): string {
	const normalizedOld = normalizeForFuzzyMatch(oldLine);
	const normalizedNew = normalizeForFuzzyMatch(newLine);
	const trimmedOriginal = originalLine.trimEnd();
	const trimmedNew = newLine.trimEnd();
	const oneToOne =
		trimmedOriginal.length === normalizedOld.length &&
		oldLine.trimEnd().length === normalizedOld.length &&
		trimmedNew.length === normalizedNew.length;
	if (!oneToOne) return newLine;
	const minLen = Math.min(normalizedOld.length, normalizedNew.length);
	let prefix = 0;
	while (prefix < minLen && normalizedOld[prefix] === normalizedNew[prefix]) prefix += 1;
	let suffix = 0;
	while (
		suffix < minLen - prefix &&
		normalizedOld[normalizedOld.length - 1 - suffix] === normalizedNew[normalizedNew.length - 1 - suffix]
	) {
		suffix += 1;
	}
	return (
		trimmedOriginal.slice(0, prefix) +
		trimmedNew.slice(prefix, normalizedNew.length - suffix) +
		trimmedOriginal.slice(normalizedOld.length - suffix) +
		newLine.slice(trimmedNew.length)
	);
}

function spliceFuzzyNewText(matchedOriginal: string, oldText: string, newText: string): string {
	const hadTrailingNewline = matchedOriginal.endsWith("\n");
	if (hadTrailingNewline !== oldText.endsWith("\n")) return newText;
	const originalBody = hadTrailingNewline ? matchedOriginal.slice(0, -1) : matchedOriginal;
	const oldBody = hadTrailingNewline ? oldText.slice(0, -1) : oldText;
	if (normalizeForFuzzyMatch(originalBody) !== normalizeForFuzzyMatch(oldBody)) return newText;

	const newHadTrailingNewline = newText.endsWith("\n");
	const newBody = newHadTrailingNewline ? newText.slice(0, -1) : newText;
	const originalLines = originalBody.split("\n");
	const oldLines = oldBody.split("\n");
	const newLines = newBody.split("\n");
	if (originalLines.length !== oldLines.length) return newText;

	let resultLines: string[];
	if (oldLines.length === newLines.length) {
		resultLines = oldLines.map((oldLine, i) => {
			const originalLine = originalLines[i] ?? oldLine;
			const newLine = newLines[i] ?? oldLine;
			if (normalizeForFuzzyMatch(oldLine) === normalizeForFuzzyMatch(newLine)) return originalLine;
			return spliceChangedLine(originalLine, oldLine, newLine);
		});
	} else {
		const maxPairs = Math.min(oldLines.length, newLines.length);
		let prefixLines = 0;
		while (
			prefixLines < maxPairs &&
			normalizeForFuzzyMatch(oldLines[prefixLines] ?? "") === normalizeForFuzzyMatch(newLines[prefixLines] ?? "")
		) {
			prefixLines += 1;
		}
		let suffixLines = 0;
		while (
			suffixLines < maxPairs - prefixLines &&
			normalizeForFuzzyMatch(oldLines[oldLines.length - 1 - suffixLines] ?? "") ===
				normalizeForFuzzyMatch(newLines[newLines.length - 1 - suffixLines] ?? "")
		) {
			suffixLines += 1;
		}
		resultLines = [
			...originalLines.slice(0, prefixLines),
			...newLines.slice(prefixLines, newLines.length - suffixLines),
			...originalLines.slice(originalLines.length - suffixLines),
		];
	}
	return resultLines.join("\n") + (newHadTrailingNewline ? "\n" : "");
}

function findFuzzyMatch(
	content: string,
	oldText: string,
	newText: string,
	cache: ContentMatchCache,
): ResolvedMatch | null {
	cache.fuzzyContent ??= normalizeForFuzzyMatch(content);
	const fuzzyContent = cache.fuzzyContent;
	const fuzzyOldText = normalizeForFuzzyMatch(oldText);
	const indexes = findNonOverlappingOccurrences(fuzzyContent, fuzzyOldText);
	const first = indexes[0];
	if (first === undefined) return null;
	const originalMatch = originalSpanForFuzzyMatch(content, fuzzyContent, first, fuzzyOldText.length, cache);
	if (originalMatch === null) return null;
	const matchedOriginal = content.slice(originalMatch.index, originalMatch.index + originalMatch.matchLength);
	return {
		index: originalMatch.index,
		matchLength: originalMatch.matchLength,
		newText: spliceFuzzyNewText(matchedOriginal, oldText, newText),
		lines: linesAtIndexes(fuzzyContent, indexes),
	};
}

function findIndentationRelaxedMatch(
	content: string,
	oldText: string,
	newText: string,
	cache: ContentMatchCache,
): ResolvedMatch | null {
	const includeTrailingLineEnding = oldText.endsWith("\n");
	const oldLines = (includeTrailingLineEnding ? oldText.slice(0, -1) : oldText).split("\n");
	const oldComparableLines = oldLines.map(stripLeadingWhitespace);
	cache.contentLines ??= splitLineBounds(content);
	const contentLines = cache.contentLines;
	cache.strippedContentLines ??= contentLines.map((line) => stripLeadingWhitespace(line.text));
	const strippedLines = cache.strippedContentLines;
	const lastOffset = oldComparableLines.length - 1;
	const startLines: number[] = [];
	for (let startLine = 0; startLine + lastOffset < contentLines.length; startLine += 1) {
		if (!oldComparableLines.every((line, offset) => strippedLines[startLine + offset] === line)) continue;
		const lastLine = contentLines[startLine + lastOffset];
		// A match that must end with a line ending cannot end on the final, unterminated line.
		if (!includeTrailingLineEnding || lastLine?.terminatorEnd !== lastLine?.contentEnd) startLines.push(startLine);
	}

	const start = startLines[0];
	const firstLine = start === undefined ? undefined : contentLines[start];
	const lastLine = start === undefined ? undefined : contentLines[start + lastOffset];
	if (!firstLine || !lastLine) return null;
	const matchEnd = includeTrailingLineEnding ? lastLine.terminatorEnd : lastLine.contentEnd;
	const oldIndent = leadingWhitespace(oldLines[0] ?? "");
	const matchedIndent = leadingWhitespace(firstLine.text);
	return {
		index: firstLine.contentStart,
		matchLength: matchEnd - firstLine.contentStart,
		newText: newText
			.split("\n")
			.map((line) => {
				if (line.trim().length === 0) return "";
				return line.startsWith(oldIndent) ? `${matchedIndent}${line.slice(oldIndent.length)}` : line;
			})
			.join("\n"),
		// Every start is a line start, so its 1-based line is the start index plus one.
		lines: startLines.map((line) => line + 1),
	};
}

function resolveMatch(
	content: string,
	oldText: string,
	newText: string,
	cache: ContentMatchCache,
): ResolvedMatch | null {
	return (
		findExactMatch(content, oldText, newText) ??
		findFuzzyMatch(content, oldText, newText, cache) ??
		findIndentationRelaxedMatch(content, oldText, newText, cache)
	);
}

function clipCodePoints(text: string, max = 80): string {
	if (text.length <= max) return text;
	const points = Array.from(text.slice(0, max * 2 + 2));
	return points.length > max ? `${points.slice(0, max - 3).join("")}...` : text;
}

function notFoundHint(content: string, oldText: string): string {
	const oldLines = oldText
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	const wanted = new Set(oldLines);
	if (wanted.size === 0) return "";
	let minLen = Number.POSITIVE_INFINITY;
	for (const line of wanted) if (line.length < minLen) minLen = line.length;
	const found = new Map<string, { end: number; lineNo: number }>();
	for (let start = 0, lineNo = 1; start <= content.length; lineNo += 1) {
		const nl = content.indexOf("\n", start);
		const end = nl === -1 ? content.length : nl;
		if (end - start >= minLen) {
			const trimmed = content.slice(start, end).trim();
			if (wanted.has(trimmed) && !found.has(trimmed)) {
				found.set(trimmed, { end, lineNo });
				if (found.size === wanted.size) break;
			}
		}
		if (nl === -1) break;
		start = nl + 1;
	}
	const missIdx = oldLines.findIndex((line) => !found.has(line));
	if (missIdx === -1) return "";
	let closest = "";
	const prev = missIdx > 0 ? found.get(oldLines[missIdx - 1] ?? "") : undefined;
	for (let nl = prev?.end ?? content.length, lineNo = prev?.lineNo ?? 0; nl < content.length; ) {
		const start = nl + 1;
		lineNo += 1;
		nl = content.indexOf("\n", start);
		const trimmed = content.slice(start, nl === -1 ? content.length : nl).trim();
		if (trimmed.length > 0) {
			closest = ` (closest: line ${lineNo}: ${JSON.stringify(clipCodePoints(trimmed))})`;
			break;
		}
		if (nl === -1) break;
	}
	return ` First missing line: ${JSON.stringify(clipCodePoints(oldLines[missIdx] ?? ""))}${closest}.`;
}

const MAX_DUPLICATE_LINES = 10;

export function applyEditsToNormalizedContent(
	normalizedContent: string,
	edits: ReadonlyArray<Edit>,
	path: string,
): { baseContent: string; newContent: string } {
	const normalizedEdits = edits.map((edit, i) => {
		const oldText = normalizeToLF(edit.oldText);
		if (oldText.length === 0) {
			throw new Error(
				edits.length === 1 ? `oldText must not be empty in ${path}.` : `edits[${i}].oldText must not be empty in ${path}.`,
			);
		}
		return { oldText, newText: normalizeToLF(edit.newText) };
	});

	const matchCache: ContentMatchCache = {};
	const matchedEdits: { editIndex: number; matchIndex: number; matchLength: number; newText: string }[] = [];
	for (const [i, edit] of normalizedEdits.entries()) {
		const match = resolveMatch(normalizedContent, edit.oldText, edit.newText, matchCache);
		if (!match) {
			const hint = notFoundHint(normalizedContent, edit.oldText);
			throw new Error(
				normalizedEdits.length === 1
					? `Could not find the exact text in ${path}. The old text must match exactly including all whitespace and newlines.${hint}`
					: `Could not find edits[${i}] in ${path}. The oldText must match exactly including all whitespace and newlines.${hint}`,
			);
		}
		const { lines } = match;
		if (lines.length > 1) {
			const atLines = `${lines.slice(0, MAX_DUPLICATE_LINES).join(", ")}${lines.length > MAX_DUPLICATE_LINES ? " and more" : ""}`;
			throw new Error(
				normalizedEdits.length === 1
					? `Found ${lines.length} occurrences of the text in ${path} at lines ${atLines}. The text must be unique. Please provide more context to make it unique.`
					: `Found ${lines.length} occurrences of edits[${i}] in ${path} at lines ${atLines}. Each oldText must be unique. Please provide more context to make it unique.`,
			);
		}
		matchedEdits.push({
			editIndex: i,
			matchIndex: match.index,
			matchLength: match.matchLength,
			newText: match.newText,
		});
	}

	matchedEdits.sort((a, b) => a.matchIndex - b.matchIndex);
	const pieces: string[] = [];
	let cursor = 0;
	let previous: (typeof matchedEdits)[number] | undefined;
	for (const edit of matchedEdits) {
		if (previous && edit.matchIndex < cursor) {
			throw new Error(
				`edits[${previous.editIndex}] and edits[${edit.editIndex}] overlap in ${path}. Merge them into one edit or target disjoint regions.`,
			);
		}
		pieces.push(normalizedContent.slice(cursor, edit.matchIndex), edit.newText);
		cursor = edit.matchIndex + edit.matchLength;
		previous = edit;
	}
	pieces.push(normalizedContent.slice(cursor));
	const newContent = pieces.join("");
	if (normalizedContent === newContent) {
		throw new Error(
			normalizedEdits.length === 1
				? `No changes made to ${path}. The replacement produced identical content.`
				: `No changes made to ${path}. The replacements produced identical content.`,
		);
	}
	return { baseContent: normalizedContent, newContent };
}

/** Marks arguments whose `edits` could not be read as the expected shape; `run` refuses them. */
export const UNREADABLE_EDITS = "unreadableEdits";

/** A value that is, or is a string that parses as JSON into, the exact entry shape. */
function readEditEntry(value: unknown): Edit | null {
	let raw: unknown = value;
	if (typeof raw === "string") {
		try {
			raw = JSON.parse(raw);
		} catch {
			return null;
		}
	}
	if (!isRecord(raw) || typeof raw.oldText !== "string" || typeof raw.newText !== "string") return null;
	return { oldText: raw.oldText, newText: raw.newText };
}

/**
 * Normalize the argument shapes edit still sees in the wild:
 *  - `edits`, or one of its entries, sent as a string that parses as JSON into
 *    the exact expected shape (Opus 4.6, GLM-5.1) -> the parsed value.
 *  - a single top-level `{oldText, newText}` -> appended to `edits[]` instead
 *    of erroring the turn.
 * Any other `edits` is never guessed at: Haiku sends `"[{\"oldText\">text"`
 * with `newText` beside it, which has no lossless reading, and a bare schema
 * error ("edits.0: expected object, got string") names no shape, so the same
 * call came back 7 to 8 times in a 12-task run. Such arguments pass the schema
 * with an empty list and a marker, and `run` refuses them with the shape and an
 * example (maintainer 2026-11-22).
 * Pure and idempotent: shared by `editTool` and safety admission (`writeEditTrustGrant`).
 */
export function prepareEditArguments(args: Record<string, unknown>): Record<string, unknown> {
	if (!isRecord(args)) return args;
	const next: Record<string, unknown> = { ...args };
	if (next[UNREADABLE_EDITS] === true) return next;
	for (const key of ["edits", "cells"] as const) {
		if (typeof next[key] !== "string") continue;
		try {
			next[key] = JSON.parse(next[key]) as unknown;
		} catch {
			// Not JSON: refused below with the shape, never repaired.
		}
	}
	if (next.edits !== undefined) {
		const entries = Array.isArray(next.edits) ? next.edits.map(readEditEntry) : null;
		if (entries === null || entries.some((entry) => entry === null)) {
			const { oldText: _oldText, newText: _newText, ...rest } = next;
			return { ...rest, edits: [], [UNREADABLE_EDITS]: true };
		}
		next.edits = entries;
	}
	if (typeof next.oldText === "string" && typeof next.newText === "string") {
		const edits = Array.isArray(next.edits) ? [...next.edits] : [];
		edits.push({ oldText: next.oldText, newText: next.newText });
		const { oldText: _oldText, newText: _newText, ...rest } = next;
		return { ...rest, edits };
	}
	return next;
}

const LARGE_EDIT_EXACT_THRESHOLD_BYTES = 1024 * 1024;
export const MAX_PROJECTED_EDIT_BYTES = 32 * 1024 * 1024;

/** Large edits keep original endings and slice only the matched regions. */
export function applyLargeExactEdits(content: string, edits: ReadonlyArray<Edit>, ending: "\n" | "\r\n"): string {
	const matches = edits
		.map((edit, editIndex) => {
			const oldText = restoreLineEndings(normalizeToLF(edit.oldText), ending);
			if (!oldText) throw new Error(`edits[${editIndex}].oldText must not be empty`);
			const index = content.indexOf(oldText);
			if (index < 0)
				throw new Error("Files above 1 MiB require exact matches; fuzzy matching is skipped to bound allocation");
			if (content.indexOf(oldText, index + oldText.length) >= 0)
				throw new Error("The text must be unique; provide more context");
			return { index, length: oldText.length, replacement: restoreLineEndings(normalizeToLF(edit.newText), ending) };
		})
		.sort((a, b) => a.index - b.index);
	const pieces: string[] = [];
	let cursor = 0;
	for (const entry of matches) {
		if (entry.index < cursor) throw new Error("Edits overlap; target disjoint regions");
		pieces.push(content.slice(cursor, entry.index), entry.replacement);
		cursor = entry.index + entry.length;
	}
	pieces.push(content.slice(cursor));
	const result = pieces.join("");
	if (result === content) throw new Error("No changes made; replacements produced identical content");
	return result;
}

/**
 * Project `edits` onto an existing UTF-8 file on disk, returning the resulting LF-normalized text or null when the
 * file is absent/unreadable/too large or any replacement fails to match. Files over 1 MiB reuse `applyLargeExactEdits`
 * so safety gates project >1 MiB edits identically to the edit tool (item 223).
 */
export function projectEditedFileContent(
	filePath: string,
	edits: ReadonlyArray<Edit>,
	displayPath = filePath,
): string | null {
	if (edits.length === 0) return null;
	try {
		const size = statSync(filePath).size;
		if (size > MAX_PROJECTED_EDIT_BYTES) return null;
		const normalized = normalizeToLF(stripBom(readFileSync(filePath, "utf8")).text);
		return size <= LARGE_EDIT_EXACT_THRESHOLD_BYTES
			? applyEditsToNormalizedContent(normalized, edits, displayPath).newContent
			: applyLargeExactEdits(normalized, edits, "\n");
	} catch {
		return null;
	}
}

function lineCount(content: string): number {
	let lines = 1;
	for (let i = 0; i < content.length; i += 1) {
		if (content.charCodeAt(i) === 10) lines += 1;
	}
	return lines;
}

export function generateDiffString(oldContent: string, newContent: string, contextLines = 4): EditDiffResult {
	const parts = Diff.diffLines(oldContent, newContent);
	const output: string[] = [];
	const lineNumWidth = String(Math.max(lineCount(oldContent), lineCount(newContent))).length;
	const ellipsis = ` ${" ".repeat(lineNumWidth)} ...`;
	// Removed lines carry their old number and every other line its number in the file as it now reads, so a
	// context line after an insertion continues the added lines' count instead of stepping back to its old one.
	let oldLineNum = 1;
	let newLineNum = 1;
	let lastWasChange = false;
	let firstChangedLine: number | undefined;
	let addedLines = 0;
	let removedLines = 0;
	const pushContext = (lines: ReadonlyArray<string>): void => {
		for (const line of lines) {
			output.push(` ${String(newLineNum).padStart(lineNumWidth, " ")} ${line}`);
			oldLineNum += 1;
			newLineNum += 1;
		}
	};

	for (let i = 0; i < parts.length; i += 1) {
		const part = parts[i];
		if (!part) continue;
		let raw = part.value.split("\n");
		if (raw[raw.length - 1] === "") raw.pop();
		// Cap each line's width up front; array length (and thus every downstream
		// count/slice) is preserved, so only the rendered text shrinks.
		raw = raw.map(capDiffLine);

		if (part.added || part.removed) {
			firstChangedLine ??= newLineNum;
			if (part.added) addedLines += raw.length;
			else removedLines += raw.length;
			for (const line of raw) {
				if (part.added) {
					output.push(`+${String(newLineNum).padStart(lineNumWidth, " ")} ${line}`);
					newLineNum += 1;
				} else {
					output.push(`-${String(oldLineNum).padStart(lineNumWidth, " ")} ${line}`);
					oldLineNum += 1;
				}
			}
			lastWasChange = true;
			continue;
		}

		const nextPart = parts[i + 1];
		const nextIsChange = Boolean(nextPart?.added || nextPart?.removed);
		if (!lastWasChange && !nextIsChange) {
			oldLineNum += raw.length;
			newLineNum += raw.length;
		} else {
			const leading = lastWasChange ? Math.min(raw.length, contextLines) : 0;
			const trailing = nextIsChange ? Math.min(raw.length - leading, contextLines) : 0;
			const skipped = raw.length - leading - trailing;
			if (leading > 0) pushContext(raw.slice(0, leading));
			if (skipped > 0) {
				output.push(ellipsis);
				oldLineNum += skipped;
				newLineNum += skipped;
			}
			if (trailing > 0) pushContext(raw.slice(raw.length - trailing));
		}
		lastWasChange = false;
	}

	const diff = truncateUtf8(output.join("\n"), MAX_DIFF_BYTES, `\n${DIFF_TRUNCATION_MARKER}`);
	return { diff, firstChangedLine, addedLines, removedLines };
}

export function formatDiffFilePath(cwd: string, targetPath: string): string {
	const resolvedCwd = resolve(cwd);
	const resolvedTarget = resolve(resolvedCwd, targetPath);
	const rel = relative(resolvedCwd, resolvedTarget);
	if (rel.length === 0 || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
		return resolvedTarget;
	}
	return sep === "\\" ? rel.replace(/\\/gu, "/") : rel;
}

/** The most UTF-8 bytes one change's hunks may take as JSON, and the most changed lines they are computed for. */
const MAX_TEXT_HUNK_BYTES = 64 * 1024;
const MAX_TEXT_HUNK_EDITS = 2_000;

/** Files whose secret names are mostly variables and words. Every other file, `.env` and `.tfvars` included, is data. */
const CODE_OR_PROSE = new RegExp(
	`${CODE_EXTENSION.source}|\\.(?:[ch]pp|h|css|scss|html?|vue|svelte|sql|lua|bash|zsh|mdx?|markdown|rst|adoc|tex)$`,
	"u",
);
/** A name given a value that stays open past its line, which the line rules of the scrub cannot follow. */
const OPEN_VALUE = /(?<![\w.-])([\w.-]+)["']?\s*[:=]\s*(?:\w{0,2}(?:"""|''')|(["'`])(?:(?!\2).)*$)/gmu;

/**
 * Whether plain text could show a value the diff engine hides by its key. Data names its secrets in ways only a parser
 * follows (a block scalar, a list, a key above the region), so one secret name anywhere in it is enough.
 */
function mayShowKeyedSecret(text: string, filePath = ""): boolean {
	if (!CODE_OR_PROSE.test(filePath)) return holdsSecretName(text);
	return holdsSecretName(Array.from(text.matchAll(OPEN_VALUE), (match) => match[1]).join("\n"));
}

/** The changed regions, scrubbed as a call's arguments are, or none when a keyed secret could show ({@link mayShowKeyedSecret}). */
function textHunksOf(before: string, after: string, filePath?: string): TextHunk[] {
	if (hasBinaryNul(before) || hasBinaryNul(after)) return [];
	const [old = "", next = ""] = [before, after].map((text) => redactMultilinePemBlocks(normalizeToLF(text)));
	if (mayShowKeyedSecret(old, filePath) || mayShowKeyedSecret(next, filePath)) return [];
	const patch = Diff.structuredPatch("", "", old, next, "", "", { context: 3, maxEditLength: MAX_TEXT_HUNK_EDITS });
	const cut = (text: string) => {
		const lines = text.split(/(?<=\n)/u);
		return (start: number, count: number): string => {
			if (count === 0) return "";
			// The line above joins the scrub, for a name there whose value opens the region.
			const from = Math.max(start - 2, 0);
			const scrubbed = redactCommandOutputSecrets(redactSecretString(lines.slice(from, start - 1 + count).join("")));
			return scrubbed.slice(start - 1 > from ? scrubbed.indexOf("\n") + 1 : 0);
		};
	};
	const [oldLines, newLines] = [cut(old), cut(next)];
	const hunks = (patch?.hunks ?? []).flatMap((hunk) => {
		const oldText = oldLines(hunk.oldStart, hunk.oldLines);
		const newText = newLines(hunk.newStart, hunk.newLines);
		// The scrub hid the only change.
		return oldText === newText ? [] : [{ oldText, newText }];
	});
	return Buffer.byteLength(JSON.stringify(hunks), "utf8") > MAX_TEXT_HUNK_BYTES ? [] : hunks;
}

export function generateEditDiffDocument(
	before: string,
	after: string,
	opts?: { filePath?: string; language?: string; newFile?: boolean },
): EditDiffDocumentResult {
	const diffDoc = generateDiffDocument({
		before,
		after,
		...(opts?.filePath !== undefined ? { filePath: opts.filePath } : {}),
		...(opts?.language !== undefined ? { language: opts.language } : {}),
		...(opts?.newFile !== undefined ? { newFile: opts.newFile } : {}),
	});
	return {
		diffDoc,
		textHunks: textHunksOf(before, after, opts?.filePath),
		firstChangedLine: diffDoc.summary.firstChangedLine,
		addedLines: diffDoc.summary.addedLines,
		removedLines: diffDoc.summary.removedLines,
	};
}
