// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Renderer for BranchSummary session entries.
 *
 * A branchSummary entry is produced when a fork inherits a compacted parent
 * context: the new session opens with a single summary block standing in for
 * the parent lineage. Showing that block up front is what tells a forked
 * session's chat panel "you inherited this context" without replaying the
 * pre-fork transcript verbatim.
 *
 * The renderer is pure: `(entry, width) -> string[]`. It mirrors the segment
 * output shape the existing chat-panel render loop emits so a later slice can
 * feed the lines through the transcript unchanged. No pi-agent-core or
 * session-writer imports; tests construct a synthetic entry and assert on the
 * rendered lines directly.
 */

import type { BranchSummaryEntry } from "../../domains/session/entries.js";
import { type MarkdownTheme, wrapTextWithAnsi } from "../../engine/tui.js";
import { Markdown } from "../../engine/tui-markdown.js";
import { markdownTheme, pancodeTheme, screenTitle } from "../theme/index.js";
import { createMermaidMarkdownTransform } from "./mermaid.js";

const LABEL = "branch summary";
const BODY_INDENT = "  ";

const theme = pancodeTheme();
const BRANCH_SUMMARY_THEME: MarkdownTheme = markdownTheme(theme);
const summaryMermaidTransform = createMermaidMarkdownTransform(theme);
const SUMMARY_MARKDOWN_OPTIONS = {
	transform: (source: string, width: number) =>
		/mermaid/iu.test(source) ? summaryMermaidTransform(source, width) : source,
} as const;

export function renderSummaryMarkdown(
	markdown: string,
	width: number,
	mdTheme: MarkdownTheme = BRANCH_SUMMARY_THEME,
): string[] {
	return [...new Markdown(markdown, 0, 0, mdTheme, undefined, SUMMARY_MARKDOWN_OPTIONS).render(Math.max(1, width))];
}

export interface RenderBranchSummaryOptions {
	/** Override the default markdown theme. Falls back to the branch-summary theme above. */
	theme?: MarkdownTheme;
	/** Drop the `[branch summary]` header line. Useful when the label is drawn by the caller. */
	hideLabel?: boolean;
}

/**
 * One-line banner that announces a branch summary without the body. The
 * replay path can use it as a placeholder when the full block is rendered
 * lazily (future `Ctrl+O`-style expand).
 */
function renderBranchSummaryHeader(entry: BranchSummaryEntry, width: number): string[] {
	const label = screenTitle(theme, `[${LABEL}]`);
	const meta = theme.fg("toolMetadata", `from turn ${entry.fromTurnId}`);
	return wrapTextWithAnsi(`${label} ${meta}`, width);
}

/**
 * Render a BranchSummary entry as a framed, indented block the chat panel
 * can splice into its transcript. Returns `[]` when the entry has no summary
 * text so empty entries do not punch a blank block into the chat.
 *
 * Layout:
 *   [branch summary] from turn <fromTurnId>
 *     <markdown body line 1>
 *     <markdown body line 2>
 *     ...
 *
 * The leading label and the two-space body indent give the block a visible
 * left edge without drawing box characters; box-drawing would collide with
 * pi-tui's Markdown left pad and drift under wraps. `width` is the usable
 * chat-pane width; the body is rendered at `width - BODY_INDENT.length` so
 * the indent never forces a line past the pane edge.
 */
export function renderBranchSummaryEntry(
	entry: BranchSummaryEntry,
	width: number,
	options: RenderBranchSummaryOptions = {},
): string[] {
	const summary = entry.summary.trim();
	if (summary.length === 0) return [];

	const out: string[] = [];
	if (!options.hideLabel) {
		out.push(...renderBranchSummaryHeader(entry, width));
	}

	const bodyWidth = Math.max(1, width - BODY_INDENT.length);
	const mdTheme = options.theme ?? BRANCH_SUMMARY_THEME;
	for (const line of renderSummaryMarkdown(summary, bodyWidth, mdTheme)) {
		// Markdown right-pads each line to `bodyWidth` so background colors
		// extend edge-to-edge. Trim the trailing pad before applying the
		// indent so the visible width stays within the pane.
		const trimmed = line.replace(/ +$/, "");
		out.push(`${BODY_INDENT}${trimmed}`);
	}
	return out;
}
