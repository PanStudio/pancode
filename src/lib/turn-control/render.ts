// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Collect already fitted each result, including the pointers needed to recover anything it cut. */
export function renderCollectedBlock(rendered: string): string {
	return [
		"[Collected]",
		"These detached runs finished and PanCode collected them; their sealed run records are the durable record. Use these results for synthesis and do not call monitor to collect them again.",
		"",
		rendered,
	].join("\n");
}

/** One short line per batch; complete lines are kept within the cap. */
export function renderCollectedElsewhereBlock(lines: ReadonlyArray<string>): string {
	let block =
		"[Collected elsewhere]\nA session forked from this one collected these detached batches this session dispatched, so they will not be collected here.";
	for (const line of lines) {
		if (block.length + 1 + line.length > 4000) break;
		block += `\n${line}`;
	}
	return block;
}
