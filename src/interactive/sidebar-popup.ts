// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The side rail's selection band, plain-text clipper and right-click popup, shared by the THREADS and FOLDERS views
 * so a selected row, a hovered row and a highlighted menu entry read the same way in both.
 */
import { truncateToWidth, visibleWidth } from "../engine/tui.js";
import { GLYPH, padAnsi, pancodeTheme, SGR_RESET } from "./theme/index.js";

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Plain text clipped to `width` cells with one ellipsis and no injected resets, so wrapping styles keep the ellipsis. */
export function clipPlain(text: string, width: number): string {
	const safe = Math.max(1, width);
	if (visibleWidth(text) <= safe) return text;
	return truncateToWidth(text, safe, GLYPH.ellipsis, false).replaceAll(SGR_RESET, "");
}

/** Split plain text at `width` cells with no ellipsis, returning the first row and its remainder (#46). */
export function splitPlain(text: string, width: number): [head: string, rest: string] {
	const safe = Math.max(1, width);
	if (visibleWidth(text) <= safe) return [text, ""];
	const head = truncateToWidth(text, safe, "", false).replaceAll(SGR_RESET, "");
	return [head, text.slice(head.length)];
}

/** Plain text clipped from the start to `width` cells with a leading ellipsis so the tail reads whole (#46). */
export function clipTail(text: string, width: number): string {
	const safe = Math.max(1, width);
	if (visibleWidth(text) <= safe) return text;
	const ellipsisWidth = visibleWidth(GLYPH.ellipsis);
	const budget = safe - ellipsisWidth;
	if (budget <= 0) return clipPlain(GLYPH.ellipsis, safe);
	const segments = Array.from(GRAPHEME_SEGMENTER.segment(text), (part) => part.segment);
	let used = 0;
	let start = segments.length;
	for (let i = segments.length - 1; i >= 0; i -= 1) {
		const seg = segments[i];
		if (seg === undefined) continue;
		const segWidth = visibleWidth(seg);
		if (used + segWidth > budget) break;
		used += segWidth;
		start = i;
	}
	return `${GLYPH.ellipsis}${segments.slice(start).join("")}`;
}

/**
 * `line` padded to `width` cells on the selection band. Every span the theme paints ends in a full reset, so the band
 * opens again after each one.
 */
export function railBand(line: string, width: number): string {
	const open = pancodeTheme().bg("selectionBackground", "").replace(SGR_RESET, "");
	if (!open) return padAnsi(line, width);
	return `${open}${padAnsi(line, width).replaceAll(SGR_RESET, `${SGR_RESET}${open}`)}${SGR_RESET}`;
}

/** One popup entry; a disabled entry is drawn quiet even while the cursor sits on it. */
interface RailPopupEntry {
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
		const text = ` ${clipPlain(entry.label, Math.max(1, inner - 2))}`;
		const body =
			index === highlight
				? railBand(
						entry.enabled ? theme.style("selectedOption", text, { bold: true }) : theme.fg("annotation", text),
						inner,
					)
				: padAnsi(theme.fg(entry.enabled ? "body" : "annotation", text), inner);
		return `${edge(GLYPH.rail)}${body}${edge(GLYPH.rail)}`;
	});
	return [
		edge(`${GLYPH.roundTopLeft}${GLYPH.rule.repeat(inner)}${GLYPH.roundTopRight}`),
		...rows,
		edge(`${GLYPH.roundBottomLeft}${GLYPH.rule.repeat(inner)}${GLYPH.roundBottomRight}`),
	];
}
