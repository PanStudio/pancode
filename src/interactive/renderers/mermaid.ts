// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { createRequire } from "node:module";
import type { Span } from "grok-mermaid";
import { MARKER } from "../../core/glyphs.js";
import type { Tokens } from "../../engine/tui.js";
import { Marked } from "../../engine/tui-markdown.js";
import type { PancodeTheme } from "../theme/index.js";
import { MERMAID_LINE_ART } from "../theme/line-art.js";

const markdownParser = new Marked();

type MermaidModule = typeof import("grok-mermaid");
type MermaidArt = ReturnType<MermaidModule["render"]>;

const require = createRequire(import.meta.url);

/** Loaded at the first diagram, since most sessions never draw one. */
function render(source: string): MermaidArt {
	return (require("grok-mermaid") as MermaidModule).render(source);
}

// Only a diagram that would bury the transcript falls back on height. The old
// limit of about two rows per source line rejected every top-to-bottom chain
// past four or five nodes, since each node draws about five rows.
const MAX_DIAGRAM_ROWS = 120;
const MAX_CACHED_LAYOUTS = 16;
/** Retained UTF-16 code units, excluding object/array overhead. */
const MAX_CACHED_TEXT = 131_072;

function isMermaid(token: Tokens.Generic): token is Tokens.Code {
	return token.type === "code" && token.lang?.trim().split(/\s+/, 1)[0]?.toLowerCase() === "mermaid";
}

function codeSpan(line: string): string {
	const content = line || MARKER.emptyCodeSpan;
	const longestBacktickRun = Math.max(0, ...Array.from(content.matchAll(/`+/g), (match) => match[0].length));
	const fence = "`".repeat(longestBacktickRun + 1);
	const padding = content.startsWith("`") || content.endsWith("`") ? " " : "";
	return `${fence}${padding}${content}${padding}${fence}`;
}

function lineArt(text: string): string {
	const art = MERMAID_LINE_ART;
	return art === null ? text : Array.from(text, (c) => art.get(c) ?? c).join("");
}

function styleSpan(span: Span, theme: PancodeTheme): string {
	switch (span.cls) {
		case "border":
			return theme.fg("border", lineArt(span.text));
		case "text":
			return theme.fg("body", span.text);
		case "edge":
			return theme.fg("guidance", lineArt(span.text));
		case "edgeLabel":
			return theme.fg("body", span.text);
		case "title":
			return theme.style("sectionHeading", span.text, { bold: true });
		case "none":
			return span.text;
	}
}

/**
 * Render top-level Mermaid fences through pi-tui's Markdown transform hook.
 * The token-to-code-span strategy follows pi-coding-agent 0.84 so Markdown
 * preserves every box-drawing row and its significant whitespace.
 */
export function createMermaidMarkdownTransform(
	theme: PancodeTheme,
): (markdown: string, availableWidth: number, lexed?: readonly Tokens.Generic[]) => string {
	// A finished diagram is still in the Markdown source on every later text
	// delta. Reuse its layout while continuing to apply the current theme below.
	// Bound both the entry count and retained source/art size: partial diagrams
	// and arbitrary model output must not turn this into a session-sized cache.
	const layouts = new Map<string, { art: MermaidArt; size: number }>();
	let retained = 0;
	const layout = (source: string, width: number): MermaidArt => {
		const key = `${width}:${source}`;
		const cached = layouts.get(key);
		if (cached !== undefined) {
			layouts.delete(key);
			layouts.set(key, cached);
			return cached.art;
		}
		let art = render(source);
		if (art && art.width > width) {
			const stacked = source.replace(/^(\s*(?:flowchart|graph)\s+)LR\b/, "$1TD");
			if (stacked !== source) art = render(stacked);
		}
		const size =
			key.length +
			(art?.styled.reduce((sum, row) => sum + row.reduce((n, span) => n + span.text.length, 0), 0) ?? 0) +
			(art?.plain.reduce((sum, row) => sum + row.length, 0) ?? 0) +
			(art?.warnings.reduce((sum, warning) => sum + warning.length, 0) ?? 0);
		if (size <= MAX_CACHED_TEXT) {
			layouts.set(key, { art, size });
			retained += size;
			while (layouts.size > MAX_CACHED_LAYOUTS || retained > MAX_CACHED_TEXT) {
				const oldest = layouts.entries().next().value;
				if (oldest === undefined) break;
				retained -= oldest[1].size;
				layouts.delete(oldest[0]);
			}
		}
		return art;
	};
	// `lexed` lets a caller that already lexed exactly this text spare a second pass over a long reply.
	return (markdown, availableWidth, lexed) =>
		(lexed ?? markdownParser.lexer(markdown))
			.map((token) => {
				if (!isMermaid(token)) return token.raw;
				const art = layout(token.text, availableWidth);
				const fallback = !art
					? "could not be drawn"
					: art.width > availableWidth
						? `is ${art.width} columns wide and the terminal fits ${availableWidth}`
						: art.styled.length > MAX_DIAGRAM_ROWS
							? `is ${art.styled.length} rows tall, over the ${MAX_DIAGRAM_ROWS}-row limit`
							: null;
				if (!art || fallback !== null) {
					// Say why only once the fence is closed, so a diagram still streaming in
					// does not flash a note on every frame.
					if (!/\n[ \t]*(?:`{3,}|~{3,})[ \t]*\n*$/.test(token.raw)) return token.raw;
					// The reason comes first, so the source below it reads as the fallback it is.
					return `${theme.fg("metadata", `Mermaid diagram shown as source: it ${fallback}.`)}\n\n${token.raw.replace(/\n*$/, "")}\n\n`;
				}
				const lines = art.styled.map((row) => row.map((span) => styleSpan(span, theme)).join(""));
				return `${lines.map(codeSpan).join("  \n")}\n`;
			})
			.join("");
}
