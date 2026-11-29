// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { boardGlyphs } from "../core/board-glyphs.js";
import { layoutBoardView } from "../core/views/board-layout.js";
import type { BoardViewDocument } from "../core/views/board-view.js";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../engine/tui.js";
import { GLYPH, pancodeTheme } from "./theme/index.js";

/** A board document painted with the TUI theme at `width`: `/view`'s board preview, the same layout the dock draws. */
export function renderBoardDocument(document: BoardViewDocument, width: number): string[] {
	const theme = pancodeTheme();
	return layoutBoardView(document, {
		width,
		glyphs: boardGlyphs(),
		measure: {
			cells: (text) => visibleWidth(text),
			fit: (text, cells) => (cells <= 0 ? "" : truncateToWidth(text, cells, GLYPH.ellipsis)),
			wrap: (text, cells) => wrapTextWithAnsi(text, Math.max(1, cells)),
		},
	}).map((row) => row.spans.map((span) => theme.fg(span.role, span.text)).join(""));
}
