// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFileSync, statSync } from "node:fs";
import * as Diff from "diff";
import { capDiffLine, DIFF_TRUNCATION_MARKER } from "../core/views/diff-rows.js";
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

interface MatchedEdit {
	editIndex: number;
	matchIndex: number;
	matchLength: number;
	newText: string;
}

export interface AppliedEditsResult {
	baseContent: string;
	newContent: string;
}

export interface EditDiffResult {
	diff: string;
	firstChangedLine: number | undefined;
	/** Line counts of the whole change; the diff text itself is capped. */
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

interface FuzzyMatchResult {
	found: boolean;
	index: number;
	matchLength: number;
}

interface LineBounds {
	contentStart: number;
	contentEnd: number;
	terminatorEnd: number;
	text: string;
}

interface ResolvedMatch {
	found: boolean;
	index: number;
	matchLength: number;
	newText: string;
	occurrences: number;
	matchLines?: readonly number[];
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
	for (let i = 0; i < content.length; i += 1) {
		if (content[i] !== "\n") continue;
		lines.push({
			contentStart,
			contentEnd: i,
			terminatorEnd: i + 1,
			text: content.slice(contentStart, i),
		});
		contentStart = i + 1;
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

function cachedContentLines(content: string, cache: ContentMatchCache): LineBounds[] {
	cache.contentLines ??= splitLineBounds(content);
	return cache.contentLines;
}

function cachedFuzzyContent(content: string, cache: ContentMatchCache): string {
	cache.fuzzyContent ??= normalizeForFuzzyMatch(content);
	return cache.fuzzyContent;
}

function cachedFuzzyLines(fuzzyContent: string, cache: ContentMatchCache): LineBounds[] {
	cache.fuzzyLines ??= splitLineBounds(fuzzyContent);
	return cache.fuzzyLines;
}

function cachedStrippedContentLines(content: string, cache: ContentMatchCache): string[] {
	cache.strippedContentLines ??= cachedContentLines(content, cache).map((line) => stripLeadingWhitespace(line.text));
	return cache.strippedContentLines;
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
	match: FuzzyMatchResult,
	cache: ContentMatchCache,
): FuzzyMatchResult {
	const originalLines = cachedContentLines(content, cache);
	const fuzzyLines = cachedFuzzyLines(fuzzyContent, cache);
	const startLine = lineIndexAtOffset(fuzzyLines, match.index);
	const endLine = lineIndexAtOffset(fuzzyLines, match.index + match.matchLength - 1);
	const originalStartLine = originalLines[startLine];
	const originalEndLine = originalLines[endLine];
	const fuzzyStartLine = fuzzyLines[startLine];
	const fuzzyEndLine = fuzzyLines[endLine];
	if (!originalStartLine || !originalEndLine || !fuzzyStartLine || !fuzzyEndLine) {
		return { found: false, index: -1, matchLength: 0 };
	}
	const startOffset = match.index - fuzzyStartLine.contentStart;
	const endOffset = match.index + match.matchLength - fuzzyEndLine.contentStart;
	const originalStartOffset =
		startOffset === fuzzyStartLine.text.length
			? originalStartLine.text.length
			: originalOffsetForFuzzyLine(originalStartLine.text, fuzzyStartLine.text, startOffset);
	const originalEndOffset =
		endOffset > fuzzyEndLine.text.length
			? originalEndLine.terminatorEnd - originalEndLine.contentStart
			: originalOffsetForFuzzyLine(originalEndLine.text, fuzzyEndLine.text, endOffset);
	if (originalStartOffset === null || originalEndOffset === null) {
		return { found: false, index: -1, matchLength: 0 };
	}
	const originalStart = originalStartLine.contentStart + originalStartOffset;
	const coversWholeLines = startOffset === 0 && endOffset === fuzzyEndLine.text.length;
	const originalEnd = coversWholeLines ? originalEndLine.contentEnd : originalEndLine.contentStart + originalEndOffset;
	return { found: true, index: originalStart, matchLength: originalEnd - originalStart };
}

function leadingWhitespace(line: string): string {
	return /^[\t ]*/.exec(line)?.[0] ?? "";
}

function stripLeadingWhitespace(line: string): string {
	return line.slice(leadingWhitespace(line).length);
}

function logicalLinesForMatch(text: string): { lines: string[]; includeTrailingLineEnding: boolean } {
	const includeTrailingLineEnding = text.endsWith("\n");
	const body = includeTrailingLineEnding ? text.slice(0, -1) : text;
	return { lines: body.split("\n"), includeTrailingLineEnding };
}

function applyIndentDelta(text: string, oldIndent: string, matchedIndent: string): string {
	return text
		.split("\n")
		.map((line) => {
			if (line.trim().length === 0) return "";
			if (line.startsWith(oldIndent)) return `${matchedIndent}${line.slice(oldIndent.length)}`;
			return line;
		})
		.join("\n");
}

function findExactMatch(content: string, oldText: string, newText: string): ResolvedMatch {
	const indexes = findNonOverlappingOccurrences(content, oldText);
	if (indexes.length === 0) return { found: false, index: -1, matchLength: 0, newText, occurrences: 0 };
	return {
		found: true,
		index: indexes[0] ?? -1,
		matchLength: oldText.length,
		newText,
		occurrences: indexes.length,
		...(indexes.length > 1 ? { matchLines: linesAtIndexes(content, indexes) } : {}),
	};
}

function commonPrefixLength(a: string, b: string): number {
	const max = Math.min(a.length, b.length);
	let i = 0;
	while (i < max && a[i] === b[i]) i += 1;
	return i;
}

function commonSuffixLength(a: string, b: string, maxLength: number): number {
	const max = Math.min(a.length, b.length, maxLength);
	let i = 0;
	while (i < max && a[a.length - 1 - i] === b[b.length - 1 - i]) i += 1;
	return i;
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
	const prefix = commonPrefixLength(normalizedOld, normalizedNew);
	const suffix = commonSuffixLength(
		normalizedOld,
		normalizedNew,
		Math.min(normalizedOld.length, normalizedNew.length) - prefix,
	);
	return (
		trimmedOriginal.slice(0, prefix) +
		trimmedNew.slice(prefix, normalizedNew.length - suffix) +
		trimmedOriginal.slice(normalizedOld.length - suffix) +
		newLine.slice(trimmedNew.length)
	);
}

function spliceFuzzyNewText(matchedOriginal: string, oldText: string, newText: string): string {
	const originalHadTrailingNewline = matchedOriginal.endsWith("\n");
	const oldHadTrailingNewline = oldText.endsWith("\n");
	if (originalHadTrailingNewline !== oldHadTrailingNewline) return newText;
	const originalBody = originalHadTrailingNewline ? matchedOriginal.slice(0, -1) : matchedOriginal;
	const oldBody = oldHadTrailingNewline ? oldText.slice(0, -1) : oldText;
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
			...originalLines.slice(originalLines.length - suffixLines, originalLines.length),
		];
	}
	return resultLines.join("\n") + (newHadTrailingNewline ? "\n" : "");
}

function findFuzzyMatch(content: string, oldText: string, newText: string, cache: ContentMatchCache): ResolvedMatch {
	const fuzzyContent = cachedFuzzyContent(content, cache);
	const fuzzyOldText = normalizeForFuzzyMatch(oldText);
	const indexes = findNonOverlappingOccurrences(fuzzyContent, fuzzyOldText);
	if (indexes.length === 0) return { found: false, index: -1, matchLength: 0, newText, occurrences: 0 };
	const fuzzyMatch = { found: true, index: indexes[0] ?? -1, matchLength: fuzzyOldText.length };
	const originalMatch = originalSpanForFuzzyMatch(content, fuzzyContent, fuzzyMatch, cache);
	if (!originalMatch.found) return { found: false, index: -1, matchLength: 0, newText, occurrences: 0 };
	const matchedOriginal = content.slice(originalMatch.index, originalMatch.index + originalMatch.matchLength);
	return {
		found: true,
		index: originalMatch.index,
		matchLength: originalMatch.matchLength,
		newText: spliceFuzzyNewText(matchedOriginal, oldText, newText),
		occurrences: indexes.length,
		...(indexes.length > 1 ? { matchLines: linesAtIndexes(fuzzyContent, indexes) } : {}),
	};
}

function findIndentationRelaxedMatch(
	content: string,
	oldText: string,
	newText: string,
	cache: ContentMatchCache,
): ResolvedMatch {
	const oldSequence = logicalLinesForMatch(oldText);
	const oldComparableLines = oldSequence.lines.map(stripLeadingWhitespace);
	const contentLines = cachedContentLines(content, cache);
	const strippedLines = cachedStrippedContentLines(content, cache);
	const matches: { index: number; matchLength: number; matchedIndent: string }[] = [];
	const maxStart = contentLines.length - oldComparableLines.length;

	for (let startLine = 0; startLine <= maxStart; startLine += 1) {
		let matched = true;
		for (let offset = 0; offset < oldComparableLines.length; offset += 1) {
			if (strippedLines[startLine + offset] !== oldComparableLines[offset]) {
				matched = false;
				break;
			}
		}
		if (!matched) continue;

		const lastLine = contentLines[startLine + oldComparableLines.length - 1];
		if (!lastLine) continue;
		if (oldSequence.includeTrailingLineEnding && lastLine.terminatorEnd === lastLine.contentEnd) continue;
		const firstLine = contentLines[startLine];
		if (!firstLine) continue;
		const matchStart = firstLine.contentStart;
		const matchEnd = oldSequence.includeTrailingLineEnding ? lastLine.terminatorEnd : lastLine.contentEnd;
		matches.push({
			index: matchStart,
			matchLength: matchEnd - matchStart,
			matchedIndent: leadingWhitespace(firstLine.text),
		});
	}

	if (matches.length === 0) return { found: false, index: -1, matchLength: 0, newText, occurrences: 0 };
	const match = matches[0];
	if (!match) return { found: false, index: -1, matchLength: 0, newText, occurrences: 0 };
	const oldIndent = leadingWhitespace(oldSequence.lines[0] ?? "");
	const matchLines =
		matches.length > 1
			? linesAtIndexes(
					content,
					matches.map((m) => m.index),
				)
			: undefined;
	return {
		found: true,
		index: match.index,
		matchLength: match.matchLength,
		newText: applyIndentDelta(newText, oldIndent, match.matchedIndent),
		occurrences: matches.length,
		...(matchLines ? { matchLines } : {}),
	};
}

function resolveMatch(content: string, oldText: string, newText: string, cache: ContentMatchCache): ResolvedMatch {
	const exactMatch = findExactMatch(content, oldText, newText);
	if (exactMatch.found) return exactMatch;

	const fuzzyMatch = findFuzzyMatch(content, oldText, newText, cache);
	if (fuzzyMatch.found) return fuzzyMatch;

	return findIndentationRelaxedMatch(content, oldText, newText, cache);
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

function notFoundError(path: string, editIndex: number, totalEdits: number, content: string, oldText: string): Error {
	const hint = notFoundHint(content, oldText);
	if (totalEdits === 1) {
		return new Error(
			`Could not find the exact text in ${path}. The old text must match exactly including all whitespace and newlines.${hint}`,
		);
	}
	return new Error(
		`Could not find edits[${editIndex}] in ${path}. The oldText must match exactly including all whitespace and newlines.${hint}`,
	);
}

const MAX_DUPLICATE_LINES = 10;

function duplicateError(
	path: string,
	editIndex: number,
	totalEdits: number,
	occurrences: number,
	matchLines?: readonly number[],
): Error {
	const atLines =
		matchLines && matchLines.length > 0
			? ` at lines ${matchLines.slice(0, MAX_DUPLICATE_LINES).join(", ")}${matchLines.length > MAX_DUPLICATE_LINES ? " and more" : ""}`
			: "";
	if (totalEdits === 1) {
		return new Error(
			`Found ${occurrences} occurrences of the text in ${path}${atLines}. The text must be unique. Please provide more context to make it unique.`,
		);
	}
	return new Error(
		`Found ${occurrences} occurrences of edits[${editIndex}] in ${path}${atLines}. Each oldText must be unique. Please provide more context to make it unique.`,
	);
}

export function applyEditsToNormalizedContent(
	normalizedContent: string,
	edits: ReadonlyArray<Edit>,
	path: string,
): AppliedEditsResult {
	const normalizedEdits = edits.map((edit) => ({
		oldText: normalizeToLF(edit.oldText),
		newText: normalizeToLF(edit.newText),
	}));
	for (let i = 0; i < normalizedEdits.length; i += 1) {
		if ((normalizedEdits[i]?.oldText ?? "").length === 0) {
			throw new Error(
				normalizedEdits.length === 1
					? `oldText must not be empty in ${path}.`
					: `edits[${i}].oldText must not be empty in ${path}.`,
			);
		}
	}

	const baseContent = normalizedContent;
	const matchCache: ContentMatchCache = {};

	const matchedEdits: MatchedEdit[] = [];
	for (let i = 0; i < normalizedEdits.length; i += 1) {
		const edit = normalizedEdits[i];
		if (!edit) continue;
		const match = resolveMatch(baseContent, edit.oldText, edit.newText, matchCache);
		if (!match.found) throw notFoundError(path, i, normalizedEdits.length, baseContent, edit.oldText);
		if (match.occurrences > 1) throw duplicateError(path, i, normalizedEdits.length, match.occurrences, match.matchLines);
		matchedEdits.push({
			editIndex: i,
			matchIndex: match.index,
			matchLength: match.matchLength,
			newText: match.newText,
		});
	}

	matchedEdits.sort((a, b) => a.matchIndex - b.matchIndex);
	for (let i = 1; i < matchedEdits.length; i += 1) {
		const previous = matchedEdits[i - 1];
		const current = matchedEdits[i];
		if (!previous || !current) continue;
		if (previous.matchIndex + previous.matchLength > current.matchIndex) {
			throw new Error(
				`edits[${previous.editIndex}] and edits[${current.editIndex}] overlap in ${path}. Merge them into one edit or target disjoint regions.`,
			);
		}
	}

	const pieces: string[] = [];
	let cursor = 0;
	for (const edit of matchedEdits) {
		pieces.push(baseContent.slice(cursor, edit.matchIndex), edit.newText);
		cursor = edit.matchIndex + edit.matchLength;
	}
	pieces.push(baseContent.slice(cursor));
	const newContent = pieces.join("");
	if (baseContent === newContent) {
		throw new Error(
			normalizedEdits.length === 1
				? `No changes made to ${path}. The replacement produced identical content.`
				: `No changes made to ${path}. The replacements produced identical content.`,
		);
	}
	return { baseContent, newContent };
}

/** Marks arguments whose `edits` could not be read as the expected shape; `run` refuses them. */
export const UNREADABLE_EDITS = "unreadableEdits";

function parseEditEntry(value: unknown): Edit | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const record = value as Record<string, unknown>;
	const oldText = typeof record.oldText === "string" ? record.oldText : null;
	const newText = typeof record.newText === "string" ? record.newText : null;
	if (oldText === null || newText === null) return null;
	return { oldText, newText };
}

/** A value that is, or is a string that parses as JSON into, the exact entry shape. */
function readEditEntry(value: unknown): Edit | null {
	if (typeof value !== "string") return parseEditEntry(value);
	try {
		return parseEditEntry(JSON.parse(value) as unknown);
	} catch {
		return null;
	}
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
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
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
	// Removed lines carry their old number and every other line its number in the file as it now reads, so a
	// context line after an insertion continues the added lines' count instead of stepping back to its old one.
	let oldLineNum = 1;
	let newLineNum = 1;
	let lastWasChange = false;
	let firstChangedLine: number | undefined;
	let addedLines = 0;
	let removedLines = 0;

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
		const nextPartIsChange = Boolean(nextPart?.added || nextPart?.removed);
		const hasLeadingChange = lastWasChange;
		const hasTrailingChange = nextPartIsChange;
		if (hasLeadingChange && hasTrailingChange) {
			if (raw.length <= contextLines * 2) {
				for (const line of raw) {
					output.push(` ${String(newLineNum).padStart(lineNumWidth, " ")} ${line}`);
					oldLineNum += 1;
					newLineNum += 1;
				}
			} else {
				const leading = raw.slice(0, contextLines);
				const trailing = raw.slice(raw.length - contextLines);
				const skipped = raw.length - leading.length - trailing.length;
				for (const line of leading) {
					output.push(` ${String(newLineNum).padStart(lineNumWidth, " ")} ${line}`);
					oldLineNum += 1;
					newLineNum += 1;
				}
				output.push(` ${"".padStart(lineNumWidth, " ")} ...`);
				oldLineNum += skipped;
				newLineNum += skipped;
				for (const line of trailing) {
					output.push(` ${String(newLineNum).padStart(lineNumWidth, " ")} ${line}`);
					oldLineNum += 1;
					newLineNum += 1;
				}
			}
		} else if (hasLeadingChange) {
			const shown = raw.slice(0, contextLines);
			for (const line of shown) {
				output.push(` ${String(newLineNum).padStart(lineNumWidth, " ")} ${line}`);
				oldLineNum += 1;
				newLineNum += 1;
			}
			const skipped = raw.length - shown.length;
			if (skipped > 0) {
				output.push(` ${"".padStart(lineNumWidth, " ")} ...`);
				oldLineNum += skipped;
				newLineNum += skipped;
			}
		} else if (hasTrailingChange) {
			const skipped = Math.max(0, raw.length - contextLines);
			if (skipped > 0) {
				output.push(` ${"".padStart(lineNumWidth, " ")} ...`);
				oldLineNum += skipped;
				newLineNum += skipped;
			}
			for (const line of raw.slice(skipped)) {
				output.push(` ${String(newLineNum).padStart(lineNumWidth, " ")} ${line}`);
				oldLineNum += 1;
				newLineNum += 1;
			}
		} else {
			oldLineNum += raw.length;
			newLineNum += raw.length;
		}
		lastWasChange = false;
	}

	const diff = truncateUtf8(output.join("\n"), MAX_DIFF_BYTES, `\n${DIFF_TRUNCATION_MARKER}`);
	return { diff, firstChangedLine, addedLines, removedLines };
}
