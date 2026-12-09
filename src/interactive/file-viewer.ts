// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The `@` picker's read-only viewer: the highlighted file's text, paged inside the composer dock. It reads a bounded
 * prefix of the file once per selection, refuses binaries in one line, and paints only the rows in view with the
 * transcript's code ink.
 */

import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { countNoun } from "../core/views/count-words.js";
import { formatSize } from "../core/views/tool-words.js";
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "../engine/tui.js";
import { type CodeInkCarry, type CodeInkLexer, codeInkLangForPath, codeInkLexer } from "./renderers/code-ink.js";
import { GLYPH, type PancodeTheme, padAnsi } from "./theme/index.js";

/** The most of one file the viewer reads; a larger file shows this much and says so. */
const VIEW_BYTES = 512 * 1024;
/** A folder lists at most this many entries. */
const VIEW_ENTRIES = 2_000;
/** A minified line is cut here before it is painted, so one line never costs more than its row. */
const VIEW_LINE_CHARS = 1_000;
/** A NUL in the first bytes marks a binary, the same test the row preview uses. */
const BINARY_PROBE_BYTES = 8 * 1024;

export interface FileView {
	absolutePath: string;
	/** What the header says after the path: size and line count, or why nothing is shown. */
	summary: string;
	lines: string[];
	lexer: CodeInkLexer | null;
	/** `carries[i]` is the lexer state before line `i`, filled as far as the viewer has scrolled. */
	carries: CodeInkCarry[];
}

function plainLine(line: string): string {
	const text = stripTerminalSequences(line)
		.replaceAll("\t", "    ")
		.replace(/\p{Cc}/gu, " ");
	return text.length > VIEW_LINE_CHARS ? `${text.slice(0, VIEW_LINE_CHARS)}${GLYPH.ellipsis}` : text;
}

function view(absolutePath: string, summary: string, lines: string[], lexer: CodeInkLexer | null = null): FileView {
	return { absolutePath, summary, lines, lexer, carries: lexer ? [lexer.start] : [] };
}

/** Read what the viewer shows for one path. Synchronous and bounded: it runs once when the selection changes. */
export function loadFileView(absolutePath: string): FileView {
	try {
		const facts = statSync(absolutePath);
		if (facts.isDirectory()) {
			const entries = readdirSync(absolutePath, { withFileTypes: true })
				.filter((entry) => entry.name !== ".git")
				.map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
				.sort((a, b) => Number(!a.endsWith("/")) - Number(!b.endsWith("/")) || a.localeCompare(b));
			const shown = entries.slice(0, VIEW_ENTRIES).map(plainLine);
			const more = entries.length > shown.length ? ` ${GLYPH.sep} first ${shown.length}` : "";
			return view(absolutePath, `folder ${GLYPH.sep} ${countNoun(entries.length, "entry", "entries")}${more}`, shown);
		}
		const fd = openSync(absolutePath, "r");
		let bytes: Buffer;
		try {
			const buffer = Buffer.alloc(Math.min(VIEW_BYTES, facts.size));
			bytes = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0));
		} finally {
			closeSync(fd);
		}
		const size = formatSize(facts.size);
		if (bytes.subarray(0, BINARY_PROBE_BYTES).includes(0))
			return view(absolutePath, `binary file, ${size}, not shown`, []);
		const lines = bytes.toString("utf8").split(/\r?\n/u);
		const partial = facts.size > bytes.length;
		// A cut file's last line is incomplete; a whole file's trailing newline is not a line.
		if (partial || lines.at(-1) === "") lines.pop();
		const extent = `${partial ? "first " : ""}${countNoun(lines.length, "line")}`;
		return view(
			absolutePath,
			`${size} ${GLYPH.sep} ${extent}`,
			lines.map(plainLine),
			codeInkLexer(codeInkLangForPath(absolutePath)),
		);
	} catch (error) {
		// A row listed before its file was removed is common in a busy tree; the errno text named the absolute path twice.
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return view(absolutePath, "no longer on disk", []);
		return view(absolutePath, `not readable: ${error instanceof Error ? error.message : String(error)}`, []);
	}
}

/** The first line a page may start at, so the last page is full. */
export function lastFileViewTop(file: FileView, bodyRows: number): number {
	return Math.max(0, file.lines.length - bodyRows);
}

/** A header row naming the file and the lines in view, then `rows - 1` numbered, inked lines from `top`. */
export function renderFileView(
	file: FileView,
	label: string,
	top: number,
	rows: number,
	width: number,
	theme: PancodeTheme,
): string[] {
	const bodyRows = Math.max(0, rows - 1);
	const end = Math.min(file.lines.length, top + bodyRows);
	const position = file.lines.length > bodyRows ? ` ${GLYPH.sep} ${top + 1}-${end}` : "";
	const header = `${theme.style("selectedOption", label, { bold: true })}${theme.fg("annotation", ` ${GLYPH.sep} ${file.summary}${position}`)}`;
	const out = [padAnsi(truncateToWidth(header, width, GLYPH.ellipsis, false), width)];
	const slice = file.lines.slice(top, end);
	let inked = slice;
	if (file.lexer !== null) {
		for (let index = file.carries.length; index <= top; index++)
			file.carries.push(file.lexer.advance(file.lines[index - 1] ?? "", file.carries[index - 1] ?? file.lexer.start));
		inked = file.lexer.ink(slice, file.carries[top] ?? file.lexer.start);
	}
	const gutter = String(end).length;
	for (const [index, line] of inked.entries()) {
		const number = theme.fg("positionCount", `${String(top + index + 1).padStart(gutter)} `);
		const room = Math.max(1, width - gutter - 1);
		const body = visibleWidth(line) > room ? truncateToWidth(line, room, GLYPH.ellipsis, false) : line;
		out.push(padAnsi(`${number}${body}`, width));
	}
	while (out.length < rows) out.push(" ".repeat(width));
	return out;
}
