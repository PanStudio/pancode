// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { doesNotMatch, match, notStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { stripTerminalSequences } from "../../src/engine/tui.js";
import { renderBranchSummaryEntry } from "../../src/interactive/renderers/branch-summary.js";
import { createMermaidMarkdownTransform } from "../../src/interactive/renderers/mermaid.js";
import { createPancodeTheme } from "../../src/interactive/theme/tokens.js";
import { ViewOverlayView } from "../../src/interactive/view/view-overlay.js";

const diagram = "```mermaid\nflowchart LR\nA[Prompt] --> B[Model] --> C[Tool]\n```\n\n";

test("reusing a diagram layout preserves output as prose grows and the terminal resizes", () => {
	const theme = createPancodeTheme({ color: false });
	const transform = createMermaidMarkdownTransform(theme);
	for (const width of [120, 40, 12, 120]) {
		for (const suffix of ["", "More words", "More words\n\nAnother paragraph."]) {
			strictEqual(transform(diagram + suffix, width), createMermaidMarkdownTransform(theme)(diagram + suffix, width));
		}
	}
	const edited = diagram.replace("Tool", "Result");
	notStrictEqual(transform(edited, 120), transform(diagram, 120));
	strictEqual(transform(edited, 120), createMermaidMarkdownTransform(theme)(edited, 120));
});

test("cached geometry still paints with the current theme", () => {
	const base = createPancodeTheme({ color: false });
	let palette = "first";
	const theme = { ...base, fg: (token: string, text: string) => `${palette}:${token}:${text}` };
	const transform = createMermaidMarkdownTransform(theme);
	const initial = transform(diagram, 120);
	palette = "second";
	const changed = transform(diagram, 120);
	notStrictEqual(changed, initial);
	strictEqual(changed, createMermaidMarkdownTransform(theme)(diagram, 120));
});

test("cached failed layouts only explain fallback when the fence closes", () => {
	const transform = createMermaidMarkdownTransform(createPancodeTheme({ color: false }));
	const open = "```mermaid\nnot a supported diagram\n";
	strictEqual(transform(open, 80), open);
	match(transform(`${open}\`\`\`\n`, 80), /Mermaid diagram shown as source: it could not be drawn/u);
	strictEqual(transform(open, 80), open);
});

test("evicting older layouts preserves the result when they are revisited", () => {
	const theme = createPancodeTheme({ color: false });
	const transform = createMermaidMarkdownTransform(theme);
	const first = transform(diagram, 120);
	for (let index = 0; index < 24; index++) transform(diagram.replace("Prompt", `Prompt ${index}`), 120);
	strictEqual(transform(diagram, 120), first);
});

test("mermaid diagrams render in expanded branch and compaction summaries (C226)", async () => {
	const branchLines = renderBranchSummaryEntry(
		{
			kind: "branchSummary",
			turnId: "b1",
			parentTurnId: "t1",
			timestamp: "2026-10-01T00:00:00Z",
			fromTurnId: "t1",
			summary: `Architecture overview:\n\n${diagram}`,
		},
		100,
	);
	const branchPlain = branchLines.map(stripTerminalSequences).join("\n");
	match(branchPlain, /[┌╭]/u, "branch summary should draw a Mermaid diagram box");
	doesNotMatch(branchPlain, /flowchart LR/u, "branch summary should not dump raw Mermaid source");

	const view = new ViewOverlayView({
		providers: [
			{
				category: "compaction",
				list: async () => [
					{
						id: "compaction:c1",
						category: "compaction",
						title: "Compaction · auto",
						timestamp: Date.parse("2026-10-01T00:00:00Z"),
						load: async () => ({
							format: "markdown" as const,
							lines: ["# Compaction Summary", "", "## Summary", "", diagram.trim()],
						}),
					},
				],
			},
		],
		onClose() {},
		getBodyHeight: () => 24,
	});
	view.refresh();
	// Trigger initial artifact load + async markdown layout.
	await new Promise((resolve) => setTimeout(resolve, 25));
	view.render(110);
	await new Promise((resolve) => setTimeout(resolve, 25));
	const compactionPlain = view.render(110).map(stripTerminalSequences).join("\n");
	match(compactionPlain, /[┌╭]/u, "compaction summary should draw a Mermaid diagram box");
	doesNotMatch(compactionPlain, /flowchart LR/u, "compaction summary should not dump raw Mermaid source");
});
