// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Says of each line, asked in order, whether it belongs to a fenced block; an unfinished one runs to the end. */
export function fenceTracker(): (line: string) => boolean {
	let fence: string | undefined;
	return (line) => {
		const marker = /^[ \t]*(`{3,}|~{3,})(.*)$/u.exec(line);
		if (fence !== undefined) {
			if (marker?.[1]?.startsWith(fence) && !marker[2]?.trim()) fence = undefined;
			return true;
		}
		fence = marker?.[1];
		return fence !== undefined;
	};
}

/** Fenced examples (including an unfinished fence) are not instructions from the operator. */
export function requestProse(text: string): string {
	if (!text.includes("```") && !text.includes("~~~")) return text;
	const fenced = fenceTracker();
	return text
		.split(/\r?\n/u)
		.filter((line) => !fenced(line))
		.join("\n");
}
