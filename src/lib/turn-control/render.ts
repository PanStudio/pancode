// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The results as collect fitted them. Each batch already fits the batch result cap and leaves every run it cuts a
 * pointer to its answer; a second cut here dropped whole answers with no way back while telling the model not to
 * collect again.
 */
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
	const kept = [
		"[Collected elsewhere]",
		"A session forked from this one collected these detached batches this session dispatched, so they will not be collected here.",
		...lines,
	];
	while (kept.length > 0 && kept.join("\n").length > 4000) kept.pop();
	return kept.join("\n");
}
