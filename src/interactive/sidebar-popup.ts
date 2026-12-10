// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The side rail's selection band and its right-click popup, shared by the THREADS and FOLDERS views so a selected
 * row, a hovered row and a highlighted menu entry read the same way in both.
 */
import { truncateToWidth } from "../engine/tui.js";
import { GLYPH, padAnsi, pancodeTheme, SGR_RESET } from "./theme/index.js";

/**
 * `line` padded to `width` cells on the selection band. Every span the theme paints ends in a full reset, so the band
 * opens again after each one; without colour the band is reverse video, so the selection still reads.
 */
export function railBand(line: string, width: number): string {
	const theme = pancodeTheme();
	const open =
		theme.bg("selectionBackground", "").replace(SGR_RESET, "") || theme.paint(" ", { inverse: true }).split(" ")[0];
	if (!open) return padAnsi(line, width);
	return `${open}${padAnsi(line, width).replaceAll(SGR_RESET, `${SGR_RESET}${open}`)}${SGR_RESET}`;
}

/** One popup entry; a disabled entry is drawn quiet and never takes the highlight. */
export interface RailPopupEntry {
	readonly label: string;
	readonly enabled: boolean;
}

/**
 * A popup `width` cells wide in the accent tone: a top edge, one row per entry with `highlight` on the band, a bottom
 * edge. The caller places it inside the rail's own rows; entry `i` is row `i + 1`.
 */
export function railPopup(entries: readonly RailPopupEntry[], highlight: number, width: number): string[] {
	const theme = pancodeTheme();
	const edge = (text: string): string => theme.fg("accent", text);
	const inner = Math.max(1, width - 2);
	const rows = entries.map((entry, index) => {
		const text = ` ${truncateToWidth(entry.label, Math.max(1, inner - 2), GLYPH.ellipsis, false)}`;
		const body =
			index === highlight && entry.enabled
				? railBand(theme.style("selectedOption", text, { bold: true }), inner)
				: padAnsi(theme.fg(entry.enabled ? "body" : "annotation", text), inner);
		return `${edge(GLYPH.rail)}${body}${edge(GLYPH.rail)}`;
	});
	return [
		edge(`${GLYPH.roundTopLeft}${GLYPH.rule.repeat(inner)}${GLYPH.roundTopRight}`),
		...rows,
		edge(`${GLYPH.roundBottomLeft}${GLYPH.rule.repeat(inner)}${GLYPH.roundBottomRight}`),
	];
}
