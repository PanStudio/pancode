// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Small helpers shared by the memory modules; each was copied file by file before. */

import type { RedactionTally } from "../../lib/secrets/redact.js";
import { createRedactionTally, redactSecretsPreservingMarkers } from "../../lib/secrets/redact.js";

export function hasExactKeys(value: Record<string, unknown>, keys: ReadonlyArray<string>): boolean {
	const actual = Object.keys(value).sort();
	const expected = [...keys].sort();
	return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

export function nonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

export function positiveInteger(value: number | undefined, fallback: number): number {
	return value !== undefined && Number.isInteger(value) && value > 0 ? value : fallback;
}

export function collapseWhitespace(value: string): string {
	return value.replace(/\s+/gu, " ").trim();
}

/** Free text redacted as every stored lesson is, with whitespace collapsed. */
export function redactedNoteText(text: string, tally: RedactionTally = createRedactionTally()): string {
	return collapseWhitespace(redactSecretsPreservingMarkers(text, tally));
}

/** Whitespace collapsed, then cut to `maxChars` with an ellipsis. */
export function shortText(value: string, maxChars: number): string {
	const normalized = collapseWhitespace(value);
	return normalized.length <= maxChars ? normalized : `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

/** Code-unit order, independent of locale: the order ids and digests are built from. */
export function compareCodeUnits(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

const WORD_CHARACTER = /[\p{L}\p{N}_]/u;

function codePointStartingAt(text: string, index: number): string {
	if (index < 0 || index >= text.length) return "";
	const cp = text.codePointAt(index);
	return cp === undefined ? "" : String.fromCodePoint(cp);
}

function codePointEndingBefore(text: string, index: number): string {
	if (index <= 0 || index > text.length) return "";
	const unit = text.charCodeAt(index - 1);
	if (index >= 2 && unit >= 0xdc00 && unit <= 0xdfff) {
		const prev = text.charCodeAt(index - 2);
		if (prev >= 0xd800 && prev <= 0xdbff) {
			const cp = text.codePointAt(index - 2);
			return cp === undefined ? "" : String.fromCodePoint(cp);
		}
	}
	return text[index - 1] ?? "";
}

/**
 * The text contains the phrase as whole words: a substring that starts or
 * ends inside a word (`port 80` within `port 8080`) states something else.
 */
export function statesWholeWords(text: string, phrase: string): boolean {
	if (phrase.length === 0) return false;
	const opensWord = WORD_CHARACTER.test(codePointStartingAt(phrase, 0));
	const closesWord = WORD_CHARACTER.test(codePointEndingBefore(phrase, phrase.length));
	for (let at = text.indexOf(phrase); at >= 0; at = text.indexOf(phrase, at + 1)) {
		const before = codePointEndingBefore(text, at);
		const after = codePointStartingAt(text, at + phrase.length);
		if ((!opensWord || !WORD_CHARACTER.test(before)) && (!closesWord || !WORD_CHARACTER.test(after))) return true;
	}
	return false;
}
