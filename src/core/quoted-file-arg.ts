// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { sep } from "node:path";

/**
 * The path of a quoted `@"…"` reference, read from just after its opening quote to the closing one or the end of `input`.
 * A backslash escapes the next character, except on Windows: there it separates folders, and no name can hold a quote.
 */
export function quotedFileArg(
	input: string,
	start: number,
	quote: '"' | "'",
): { value: string; end: number; closed: boolean } {
	let value = "";
	for (let index = start; index < input.length; index += 1) {
		let character = input[index] ?? "";
		if (character === quote) return { value, end: index + 1, closed: true };
		if (character === "\\" && sep === "/" && index + 1 < input.length) {
			index += 1;
			character = input[index] ?? "";
		}
		value += character;
	}
	return { value, end: input.length, closed: false };
}
