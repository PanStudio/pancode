// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * `/preview` overlay: read-only Markdown preview of the current composer draft
 * (or explicit text). Never mutates the composer, so `#55` ghost suggestions,
 * paste provenance, and undo history stay intact.
 */

import { escapeTerminalControls } from "../../core/terminal-controls.js";
import {
	type Component,
	isKeyRelease,
	matchesKey,
	type OverlayHandle,
	stripTerminalSequences,
	type TUI,
	truncateToWidth,
	wrapTextWithAnsi,
} from "../../engine/tui.js";
import { Markdown } from "../../engine/tui-markdown.js";
import { redactUrlCredentials } from "../../lib/secrets/redaction.js";
import { buildResponsiveHint, FocusBox, type RowBudgetedBody, showPancodeOverlayFrame } from "../overlay-frame.js";
import { codeInk } from "../renderers/code-ink.js";
import { GLYPH, markdownTheme, pancodeTheme, rule } from "../theme/index.js";
import { skinEpoch } from "../theme/tokens.js";
import { scrollJump } from "./confirm-once.js";

const PREVIEW_OVERLAY_TITLE = "Prompt preview";
const EMPTY_DRAFT_NOTICE =
	"Composer draft is empty. Type a prompt, then open /preview or Ctrl+G → Preview draft as Markdown to inspect its structure.";

interface MarkdownHeading {
	readonly level: number;
	readonly title: string;
	readonly sourceLine: number;
}

interface MappedHeading extends MarkdownHeading {
	readonly renderedLine: number;
}

interface PreviewRenderCache {
	readonly width: number;
	readonly epoch: number;
	readonly sourceText: string;
	readonly lines: readonly string[];
	readonly headings: readonly MappedHeading[];
}

export interface OpenPromptPreviewOverlayOptions {
	text: string;
	/** Live terminal height, bounding the visible preview viewport. */
	rows: number;
	onClose: () => void;
}

/** Extract ATX headings (`#`..`######`), ignoring lines inside fenced code blocks. */
function extractMarkdownHeadings(source: string): MarkdownHeading[] {
	const headings: MarkdownHeading[] = [];
	const lines = source.split(/\r?\n/u);
	let fenceChar: "`" | "~" | null = null;
	let fenceLen = 0;

	for (let index = 0; index < lines.length; index++) {
		const line = lines[index] ?? "";
		const fenceMatch = /^\s{0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
		if (fenceMatch) {
			const marker = fenceMatch[1] ?? "";
			const tail = (fenceMatch[2] ?? "").trim();
			const ch = marker[0] as "`" | "~";
			if (fenceChar === null) {
				fenceChar = ch;
				fenceLen = marker.length;
				continue;
			}
			if (ch === fenceChar && marker.length >= fenceLen && tail.length === 0) {
				fenceChar = null;
				fenceLen = 0;
				continue;
			}
		}
		if (fenceChar !== null) continue;

		const headingMatch = /^\s{0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/u.exec(line);
		if (!headingMatch) continue;
		const hashes = headingMatch[1] ?? "#";
		const title = (headingMatch[2] ?? "").trim();
		if (title.length > 0) {
			headings.push({ level: hashes.length, title, sourceLine: index });
		}
	}
	return headings;
}

function normalizeForMatch(text: string): string {
	return text
		.replace(/[`*_~]/gu, "")
		.replace(/\s+/gu, " ")
		.trim()
		.toLowerCase();
}

function mapHeadingsToRenderedLines(
	headings: readonly MarkdownHeading[],
	totalSourceLines: number,
	renderedLines: readonly string[],
): MappedHeading[] {
	if (headings.length === 0 || renderedLines.length === 0) return [];
	const plainLines = renderedLines.map((line) => normalizeForMatch(stripTerminalSequences(line)));
	const mapped: MappedHeading[] = [];
	let searchFrom = 0;
	const sourceDenom = Math.max(1, totalSourceLines);

	for (const heading of headings) {
		const needle = normalizeForMatch(heading.title);
		let matched = -1;
		if (needle.length > 0) {
			for (let idx = searchFrom; idx < plainLines.length; idx++) {
				const candidate = plainLines[idx] ?? "";
				if (candidate.length > 0 && (candidate === needle || candidate.includes(needle))) {
					matched = idx;
					break;
				}
			}
		}
		const renderedLine =
			matched >= 0
				? matched
				: Math.min(
						renderedLines.length - 1,
						Math.max(searchFrom, Math.floor((heading.sourceLine / sourceDenom) * renderedLines.length)),
					);
		mapped.push({ ...heading, renderedLine });
		searchFrom = Math.min(renderedLines.length - 1, renderedLine + 1);
	}
	return mapped;
}

function currentHeadingIndex(headings: readonly MappedHeading[], scroll: number): number {
	let active = 0;
	for (let index = 0; index < headings.length; index++) {
		const entry = headings[index];
		if (entry && entry.renderedLine <= scroll) active = index;
		else break;
	}
	return active;
}

class PromptPreviewBody implements Component, RowBudgetedBody {
	private cache: PreviewRenderCache | null = null;
	private scroll = 0;
	private lastWidth = 80;
	private bodyRows = 0;
	private readonly sourceText: string;
	private readonly isEmpty: boolean;
	private readonly rawHeadings: readonly MarkdownHeading[];
	private readonly totalSourceLines: number;

	constructor(
		text: string,
		private readonly fallbackBodyRows: number,
	) {
		this.sourceText = text;
		this.isEmpty = text.trim().length === 0;
		this.rawHeadings = this.isEmpty ? [] : extractMarkdownHeadings(text);
		this.totalSourceLines = text.split(/\r?\n/u).length;
	}

	setBodyRows(rows: number): void {
		this.bodyRows = Math.max(0, Math.floor(rows));
	}

	private effectiveBodyRows(): number {
		return Math.max(1, this.bodyRows > 0 ? this.bodyRows : this.fallbackBodyRows);
	}

	private viewportLayout(rendered: PreviewRenderCache): {
		budget: number;
		headerRows: number;
		viewportLines: number;
		maxScroll: number;
	} {
		const budget = this.effectiveBodyRows();
		const hasHeadings = rendered.headings.length > 0;
		const headerRows = hasHeadings ? (budget >= 3 ? 2 : budget === 2 ? 1 : 0) : 0;
		const available = Math.max(1, budget - headerRows);
		if (rendered.lines.length <= available) {
			return { budget, headerRows, viewportLines: available, maxScroll: 0 };
		}
		const viewportLines = available > 1 ? available - 1 : 1;
		const maxScroll = Math.max(0, rendered.lines.length - viewportLines);
		return { budget, headerRows, viewportLines, maxScroll };
	}

	private ensureRendered(width: number): PreviewRenderCache {
		const contentWidth = Math.max(1, Math.floor(width));
		this.lastWidth = contentWidth;
		const epoch = skinEpoch();
		if (
			this.cache !== null &&
			this.cache.width === contentWidth &&
			this.cache.epoch === epoch &&
			this.cache.sourceText === this.sourceText
		) {
			return this.cache;
		}
		const theme = markdownTheme(pancodeTheme(), (code, lang) => codeInk(lang, code.split("\n")));
		const sanitized = redactUrlCredentials(escapeTerminalControls(this.sourceText)).trim();
		const lines = new Markdown(sanitized, 0, 0, theme).render(contentWidth).map((line) => line.trimEnd());
		const headings = mapHeadingsToRenderedLines(this.rawHeadings, this.totalSourceLines, lines);
		this.cache = { width: contentWidth, epoch, sourceText: this.sourceText, lines, headings };
		return this.cache;
	}

	getScroll(): number {
		return this.scroll;
	}

	hasHeadings(): boolean {
		return this.rawHeadings.length > 0;
	}

	maxScroll(): number {
		if (this.isEmpty) return 0;
		const rendered = this.ensureRendered(this.lastWidth);
		return this.viewportLayout(rendered).maxScroll;
	}

	setScroll(next: number): boolean {
		const clamped = Math.max(0, Math.min(this.maxScroll(), next));
		if (clamped === this.scroll) return false;
		this.scroll = clamped;
		return true;
	}

	jumpHeading(direction: 1 | -1): boolean {
		if (this.isEmpty) return false;
		const rendered = this.ensureRendered(this.lastWidth);
		if (rendered.headings.length === 0) return false;
		const max = this.maxScroll();
		let target: MappedHeading | undefined;
		if (direction === 1) {
			target = rendered.headings.find((entry) => entry.renderedLine > this.scroll) ?? rendered.headings[0];
		} else {
			for (let idx = rendered.headings.length - 1; idx >= 0; idx--) {
				const candidate = rendered.headings[idx];
				if (candidate && candidate.renderedLine < this.scroll) {
					target = candidate;
					break;
				}
			}
			target ??= rendered.headings[rendered.headings.length - 1];
		}
		if (!target) return false;
		return this.setScroll(Math.min(max, target.renderedLine));
	}

	render(width: number): string[] {
		const theme = pancodeTheme();
		const contentWidth = Math.max(1, Math.floor(width));
		if (this.isEmpty) {
			return wrapTextWithAnsi(theme.fg("annotation", EMPTY_DRAFT_NOTICE), contentWidth);
		}
		const rendered = this.ensureRendered(contentWidth);
		const out: string[] = [];
		const { budget, headerRows, viewportLines, maxScroll } = this.viewportLayout(rendered);
		if (this.scroll > maxScroll) this.scroll = maxScroll;

		if (headerRows >= 1) {
			const idx = currentHeadingIndex(rendered.headings, this.scroll);
			const heading = rendered.headings[idx];
			const indicator = `Heading ${idx + 1}/${rendered.headings.length}${heading ? ` ${GLYPH.sep} ${heading.title}` : ""}`;
			out.push(truncateToWidth(theme.fg("annotation", indicator), contentWidth, GLYPH.ellipsis, false));
		}
		if (headerRows >= 2) {
			out.push(rule(theme, contentWidth));
		}

		const window = rendered.lines.slice(this.scroll, this.scroll + viewportLines);
		out.push(...window);
		const below = rendered.lines.length - (this.scroll + window.length);
		if (below > 0 && out.length < budget) {
			out.push(theme.fg("annotation", `${GLYPH.down} ${below} more ${below === 1 ? "line" : "lines"}`));
		}
		return out;
	}

	invalidate(): void {
		this.cache = null;
	}
}

export function openPromptPreviewOverlay(tui: TUI, options: OpenPromptPreviewOverlayOptions): OverlayHandle {
	const fallbackBodyRows = Math.max(3, Math.min(16, options.rows - 10));
	const body = new PromptPreviewBody(options.text, fallbackBodyRows);
	const isEmpty = options.text.trim().length === 0;

	const focus = new FocusBox(body, {
		onInput: (data: string): void => {
			if (isKeyRelease(data)) return;
			if (matchesKey(data, "escape") || matchesKey(data, "enter") || data === "q" || data === "e") {
				options.onClose();
				return;
			}
			if (isEmpty) return;

			if (data === "n") {
				if (body.jumpHeading(1)) tui.requestRender();
				return;
			}
			if (data === "p") {
				if (body.jumpHeading(-1)) tui.requestRender();
				return;
			}
			if (data === "g") {
				if (body.setScroll(0)) tui.requestRender();
				return;
			}
			if (data === "G") {
				if (body.setScroll(body.maxScroll())) tui.requestRender();
				return;
			}
			const jump = scrollJump(data, body.getScroll(), body.maxScroll());
			if (jump !== null) {
				if (body.setScroll(jump)) tui.requestRender();
				return;
			}
			if (matchesKey(data, "up") || data === "k") {
				if (body.setScroll(body.getScroll() - 1)) tui.requestRender();
				return;
			}
			if (matchesKey(data, "down") || data === "j") {
				if (body.setScroll(body.getScroll() + 1)) tui.requestRender();
			}
		},
	});

	return showPancodeOverlayFrame(tui, focus, {
		markerId: "prompt-preview",
		size: "half",
		title: PREVIEW_OVERLAY_TITLE,
		footerHint: (innerWidth) =>
			buildResponsiveHint(
				isEmpty
					? []
					: [
							{ key: `${GLYPH.upDown} j/k`, verb: "scroll", short: "scroll" },
							{ key: "PgUp/PgDn", verb: "page" },
							...(body.hasHeadings() ? [{ key: "n/p", verb: "heading" }] : []),
						],
				{ key: "Esc / q / Enter", verb: "return to editor", short: "close" },
			)(innerWidth),
	});
}
