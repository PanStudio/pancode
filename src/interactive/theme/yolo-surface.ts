// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { GLYPH } from "../../core/glyphs.js";
import { extractAnsiCode, visibleWidth } from "../../engine/tui.js";
import { padAnsi } from "./rules.js";
import { type PancodeTheme, type SemanticRole, SGR_RESET } from "./tokens.js";

/** A static composer surface; cached rows preserve inline colors and explicit backgrounds. */
export function createComposerSurfacePainter(
	theme: PancodeTheme,
	width: number,
	baseRole: SemanticRole = "inputText",
): (line: string) => string {
	const rows = new Map<string, string>();
	return (line: string): string => {
		const cached = rows.get(line);
		if (cached !== undefined) return cached;
		const painted = theme.base(baseRole, padAnsi(line, width));
		if (rows.size >= 64) rows.clear();
		rows.set(line, painted);
		return painted;
	};
}

function resetsBackground(code: string): boolean {
	if (code === SGR_RESET || code === "\u001b[m" || code === "\u001b[49m") return true;
	if (!code.startsWith("\u001b[") || !code.endsWith("m")) return false;
	// Extended colour arguments are skipped: the badge's black `38;2;0;0;0` once read as a reset, and the surface
	// then painted its own background over the badge's green.
	const values = code.slice(2, -1).split(";").map(Number);
	let reset = false;
	for (let index = 0; index < values.length; index += 1) {
		const value = values[index];
		if (value === 0 || value === 49) reset = true;
		else if (value === 38 || value === 48 || value === 58) {
			if (value === 48) reset = false;
			index += values[index + 1] === 2 ? 4 : values[index + 1] === 5 ? 2 : 0;
		} else if (value !== undefined && ((value >= 40 && value <= 47) || (value >= 100 && value <= 107))) reset = false;
	}
	return reset;
}

/**
 * Wrap `theme` so every foreground span painted inside a `raisedSurface` region declares
 * `bg: "raisedSurface"`, engaging `tokens.ts`'s `overOwned` contrast lift on light themes
 * for borders, separators, dividers, and empty meter cells.
 */
export function onRaisedTheme(theme: PancodeTheme): PancodeTheme {
	return {
		...theme,
		fg: (token, text, state) =>
			theme.paint(text, { fg: token, bg: "raisedSurface", ...(state === undefined ? {} : { state }) }),
		style: (token, text, mods = {}) => theme.paint(text, { ...mods, fg: token, bg: "raisedSurface" }),
	};
}

/** Paint a `raisedSurface` span of exact `width` cells (no extra side margin), preserving inline foregrounds. */
export function paintRaisedSurfaceSpan(theme: PancodeTheme, line: string, width: number, ellipsis = ""): string {
	const safeWidth = Math.max(1, Math.floor(width));
	const fitted = padAnsi(line, safeWidth, ellipsis);
	const bg = theme.bg("raisedSurface", "").replace(SGR_RESET, "");
	if (!bg) return fitted;
	let out = bg;
	for (let index = 0; index < fitted.length; ) {
		const ansi = extractAnsiCode(fitted, index);
		if (ansi) {
			out += ansi.code;
			if (resetsBackground(ansi.code)) out += bg;
			index += ansi.length;
			continue;
		}
		const next = fitted.indexOf("\u001b", index + 1);
		const end = next < 0 ? fitted.length : next;
		out += fitted.slice(index, end);
		index = end;
	}
	return `${out}${SGR_RESET}`;
}

/** Paint a full-width `raisedSurface` bar with 1-cell side padding, preserving inline foreground colors across resets. */
export function paintRaisedSurfaceRow(theme: PancodeTheme, inner: string, width: number, ellipsis = ""): string {
	const safeWidth = Math.max(1, Math.floor(width));
	const padded = safeWidth >= 4 ? ` ${padAnsi(inner, safeWidth - 2, ellipsis)} ` : padAnsi(inner, safeWidth, ellipsis);
	return paintRaisedSurfaceSpan(theme, padded, safeWidth, ellipsis);
}

/** Cells the text of an edge row keeps from each side of the screen: the grid of the chat's own text. */
const EDGE_PAD = 2;

/** The cells an edge row of `width` has for its text. */
export function edgeRoom(width: number): number {
	return Math.max(1, width >= 12 ? width - EDGE_PAD * 2 : width);
}

/**
 * A row of PanCode's own: `left`, then `right` at the row's end, on the surface that says this is not the conversation.
 * The right end yields whole when both do not fit. A terminal without that surface (16 colours, no colour) gets a line
 * through the gap instead, unless the row above already drew it.
 */
export function edgeRow(theme: PancodeTheme, left: string, right: string, width: number, line = true): string {
	const room = edgeRoom(width);
	const used = visibleWidth(left) + (right ? visibleWidth(right) + 1 : 0);
	const shown = right && used < room ? right : "";
	const gap = Math.max(0, room - visibleWidth(left) - visibleWidth(shown));
	const ruled = line && gap > 2 && theme.bg("raisedSurface", "").replace(SGR_RESET, "") === "";
	const start = left ? 1 : 0;
	const end = shown ? 1 : 0;
	const fill = ruled
		? `${" ".repeat(start)}${theme.fg("divider", GLYPH.rule.repeat(gap - start - end))}${" ".repeat(end)}`
		: " ".repeat(gap);
	const pad = room < width ? " ".repeat(EDGE_PAD) : "";
	return paintRaisedSurfaceSpan(theme, `${pad}${left}${fill}${shown}${pad}`, Math.max(1, width), GLYPH.ellipsis);
}
