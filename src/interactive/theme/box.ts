// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { terminalBackground } from "../../core/terminal-background.js";
import { hexRgb } from "../../core/theme-sgr.js";
import { leadingCopyMark, rgbColor, styleText } from "../../engine/tui.js";
import { GLYPH } from "./glyphs.js";
import type { PancodeTheme } from "./tokens.js";

type Paint = (text: string) => string;
/** The input box's three colours: its two rules, the mark before the text, and the words of an empty box. */
export interface BoxInk {
	readonly line: Paint;
	readonly mark: Paint;
	readonly dim: Paint;
}

const inkOf = (line: string, mark: string, dim: string): BoxInk => {
	const paint =
		(hex: string, bold = false): Paint =>
		(text) =>
			styleText(text, { fg: rgbColor(...hexRgb(hex)), ...(bold ? { bold } : {}) }, "truecolor");
	return { line: paint(line), mark: paint(mark, true), dim: paint(dim) };
};
/** The drawing's own colours. The palette would lift the rule and the quiet words to its reading floors. */
export const BOX_INK = {
	dark: inkOf("#30373b", "#07e4b4", "#858d92"),
	light: inkOf("#cfd3d1", "#00755b", "#6f777b"),
} as const;

export function boxInk(theme: PancodeTheme): BoxInk {
	const ground = terminalBackground();
	if (theme.truecolor && ground !== null) return BOX_INK[ground];
	return {
		line: (text) => theme.fg("divider", text),
		mark: (text) => theme.style("composerRail", text, { bold: true }),
		dim: (text) => theme.fg("annotation", text),
	};
}

/** The input box: its rows between two thin rules. The first two cells of a row are free, and the mark stands in the first row's. */
export function drawBox(rows: readonly string[], width: number, ink: BoxInk): string[] {
	const rule = ink.line(GLYPH.rule.repeat(width));
	const [first = "", ...rest] = rows;
	const lead = leadingCopyMark(first)?.length ?? 0;
	return [rule, `${first.slice(0, lead)}${ink.mark(GLYPH.user)} ${first.slice(lead + 2)}`, ...rest, rule];
}
