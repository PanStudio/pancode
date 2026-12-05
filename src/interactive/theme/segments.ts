// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { motionEnabled } from "../../core/terminal-preferences.js";
import { GLYPH } from "./glyphs.js";
import { rule } from "./rules.js";
import type { PancodeTheme } from "./tokens.js";

/**
 * Presentational primitives for the welcome/footer dashboards. These keep raw
 * ANSI inside the theme module: every colored separator, chip, and section tag
 * is produced here so interactive render code only ever composes already-styled
 * strings. Helpers are pure and width-agnostic; callers fit/truncate with the
 * engine helpers after composition.
 */

/**
 * The half blocks frame a green tile: an explicit badge fill where available, otherwise inverse wordmark ink.
 * ASCII and no-colour marks stay a single wordmark span.
 */
export function brandMark(theme: PancodeTheme): string {
	const [left, initial, right] = [...GLYPH.brand];
	if (left !== "▐" || initial === undefined || right === undefined || theme.depth === "none")
		return theme.fg("wordmark", GLYPH.brand);
	const tile = { fg: "onSelection", bg: "selectionBadge", bold: true } as const;
	const center = theme.sgr(tile).open.includes("48;")
		? theme.paint(initial, tile)
		: theme.style("wordmark", initial, { bold: true, inverse: true });
	return `${theme.fg("wordmark", left)}${center}${theme.fg("wordmark", right)}`;
}

/**
 * Keeps the PanCode mark permanently solid in truecolor (where the phase shimmer owns live motion);
 * below truecolor, falls back to the 4-step bracket cycle when motion is enabled.
 */
export function activityMark(theme: PancodeTheme, tick: number): string {
	if (!motionEnabled() || theme.truecolor || tick % 4 === 2) return brandMark(theme);
	const edge = tick % 4 === 0 ? " " : GLYPH.dot;
	return theme.fg("wordmark", `${edge}${GLYPH.brand.charAt(1)}${edge}`);
}

/** The name as live text: Pan in the brand green, Code in the secondary azure, as the wordmark sets it. */
export function wordmarkName(theme: PancodeTheme): string {
	return `${theme.style("wordmark", "Pan", { bold: true })}${theme.style("wordmarkCode", "Code", { bold: true })}`;
}

/** Quiet structural middot used to separate chips inside a single section. */
export function dotSep(theme: PancodeTheme): string {
	return theme.fg("separator", ` ${GLYPH.sep} `);
}

/** Frame-colored vertical bar used to separate sections on one row. */
export function barSep(theme: PancodeTheme): string {
	return theme.fg("border", ` ${GLYPH.rail} `);
}

/** Machine sections use the stronger harness-heading role. */
export function screenTitle(theme: PancodeTheme, label: string): string {
	return theme.style("heading", label, { bold: true });
}

/** A list-group heading on the section-rule form: `running (1) ─────`, the label bold and a light rule to the edge. */
export function listGroupHeader(theme: PancodeTheme, label: string, width: number): string {
	return rule(theme, width, { left: label, leftToken: "groupHeading" });
}
