// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { GLYPH } from "./theme/glyphs.js";
import {
	hasTruecolorMotionPalette,
	paintBrandRamp,
	paintHorizontalBrandRampRow,
	paintWelcomeSweep,
} from "./theme/motion.js";
import { type PancodeTheme, skinEpoch } from "./theme/tokens.js";

/** A font written with `#` for a filled cell, drawn in the mode's full block. */
function inked(font: Record<string, readonly string[]>): Record<string, readonly string[]> {
	return Object.fromEntries(
		Object.entries(font).map(([letter, rows]) => [letter, rows.map((row) => row.replaceAll("#", GLYPH.barFull))]),
	);
}

/**
 * Five-row solid block lettering: two-cell stems, one-cell counters, no shading. `#` is a filled cell. The A of PAN is
 * drawn turned over, the for-all sign of the mark, with its bar in the upper half.
 */
const LETTERS: Record<string, readonly string[]> = inked({
	P: ["#### ", "## ##", "#### ", "##   ", "##   "],
	A: ["## ##", "#####", "## ##", "## ##", " ### "],
	N: ["##  #", "### #", "## ##", "##  #", "##  #"],
	C: [" ####", "##   ", "##   ", "##   ", " ####"],
	O: [" ### ", "## ##", "## ##", "## ##", " ### "],
	D: ["#### ", "## ##", "## ##", "## ##", "#### "],
	E: ["#####", "##   ", "#### ", "##   ", "#####"],
});

const WIDE_LETTERS: Record<string, readonly string[]> = inked({
	P: ["###### ", "##   ##", "###### ", "##     ", "##     "],
	A: ["##    ##", "########", "##    ##", "##    ##", " ###### "],
	N: ["###   ##", "####  ##", "## ## ##", "##  ####", "##   ###"],
	C: [" ######", "##     ", "##     ", "##     ", " ######"],
	O: [" ###### ", "##    ##", "##    ##", "##    ##", " ###### "],
	D: ["###### ", "##   ##", "##   ##", "##   ##", "###### "],
	E: ["#######", "##     ", "#####  ", "##     ", "#######"],
});
function stacked(font: Record<string, readonly string[]>): string[] {
	const word = (text: string) =>
		Array.from({ length: 5 }, (_, row) => [...text].map((letter) => font[letter]?.[row] ?? "").join(" "));
	const pan = word("PAN");
	const code = word("CODE");
	const width = Math.max(pan[0]?.length ?? 0, code[0]?.length ?? 0);
	const centre = (line: string) => line.padStart(line.length + Math.floor((width - line.length) / 2)).padEnd(width);
	return [...pan.map(centre), " ".repeat(width), ...code.map(centre)];
}

export const WELCOME_WORDMARK = stacked(LETTERS);
export const WELCOME_WORDMARK_WIDE = stacked(WIDE_LETTERS);
/** Rows of the stacked wordmark that spell PAN; a blank row and CODE follow. */
const STACKED_PAN_ROWS = 5;
const BAND_GAP = "   ";
/** Cells of PAN on the one band, before the gap and CODE. */
const BAND_PAN_WIDTH = [..."PAN"].map((letter) => LETTERS[letter]?.[0] ?? "").join(" ").length;
/** The compact letters on one band, PAN then CODE, for panels too narrow to set the art beside the details. */
const WELCOME_WORDMARK_ROW: readonly string[] = Array.from({ length: 5 }, (_, row) =>
	["PAN", "CODE"].map((text) => [...text].map((letter) => LETTERS[letter]?.[row] ?? "").join(" ")).join(BAND_GAP),
);

/** Plain cell width of the compact one-band wordmark. */
export const WELCOME_WORDMARK_ROW_WIDTH = WELCOME_WORDMARK_ROW[0]?.length ?? 0;

let cachedStaticRow: { theme: PancodeTheme; epoch: number; lines: string[] } | null = null;
let cachedStaticStacked: {
	theme: PancodeTheme;
	epoch: number;
	template: readonly string[];
	lines: string[];
} | null = null;

/** The one-band mark runs from green PAN at left to azure CODE at right; below truecolor the two words are two flat tones. */
export function paintWelcomeRowWordmark(theme: PancodeTheme, sweepProgress?: number): string[] {
	if (theme.depth === "none") return [...WELCOME_WORDMARK_ROW];
	if (sweepProgress !== undefined) {
		const swept = paintWelcomeSweep(theme, WELCOME_WORDMARK_ROW, sweepProgress, true);
		if (swept !== null) return swept;
	}
	const epoch = skinEpoch();
	if (cachedStaticRow !== null && cachedStaticRow.theme === theme && cachedStaticRow.epoch === epoch) {
		return cachedStaticRow.lines;
	}
	const painted = !hasTruecolorMotionPalette(theme)
		? WELCOME_WORDMARK_ROW.map(
				(line) =>
					`${theme.fg("wordmark", line.slice(0, BAND_PAN_WIDTH))}${BAND_GAP}${theme.fg("wordmarkCode", line.slice(BAND_PAN_WIDTH + BAND_GAP.length))}`,
			)
		: WELCOME_WORDMARK_ROW.map((line) => paintHorizontalBrandRampRow(theme, line));
	cachedStaticRow = { theme, epoch, lines: painted };
	return painted;
}

/** One vertical green-to-azure ramp: PAN above, CODE below. Below truecolor the two words are two flat tones. */
export function paintWelcomeWordmark(lines: readonly string[], theme: PancodeTheme, sweepProgress?: number): string[] {
	if (theme.depth === "none") return [...lines];
	if (lines === WELCOME_WORDMARK_ROW) return paintWelcomeRowWordmark(theme, sweepProgress);
	if (sweepProgress !== undefined) {
		const swept = paintWelcomeSweep(theme, lines, sweepProgress, false);
		if (swept !== null) return swept;
	}
	const epoch = skinEpoch();
	if (
		cachedStaticStacked !== null &&
		cachedStaticStacked.theme === theme &&
		cachedStaticStacked.epoch === epoch &&
		cachedStaticStacked.template === lines
	) {
		return cachedStaticStacked.lines;
	}
	const truecolorRamp = hasTruecolorMotionPalette(theme);
	const painted = lines.map((line, row) => {
		if (line.trim() === "") return line;
		if (!truecolorRamp) return theme.fg(row < STACKED_PAN_ROWS ? "wordmark" : "wordmarkCode", line);
		return paintBrandRamp(theme, line, row / Math.max(1, lines.length - 1));
	});
	cachedStaticStacked = { theme, epoch, template: lines, lines: painted };
	return painted;
}
