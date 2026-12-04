// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Small helpers shared by the memory modules; each was copied file by file before. */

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

/** Whitespace collapsed, then cut to `maxChars` with an ellipsis. */
export function shortText(value: string, maxChars: number): string {
	const normalized = collapseWhitespace(value);
	return normalized.length <= maxChars ? normalized : `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

/** Code-unit order, independent of locale: the order ids and digests are built from. */
export function compareCodeUnits(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}
