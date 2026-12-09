// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { GLYPH } from "./glyphs.js";
import type { BoardGlyphs } from "./views/board-layout.js";

/** The board's marks from the shared glyph table, so ASCII mode reads the same in the pane and in `/views`. */
export function boardGlyphs(): BoardGlyphs {
	return {
		ok: GLYPH.ok,
		fail: GLYPH.error,
		pending: GLYPH.hollow,
		skipped: GLYPH.none,
		opens: GLYPH.submenu,
		highlight: GLYPH.active,
		image: GLYPH.bullet,
		rule: GLYPH.rule,
		ellipsis: GLYPH.ellipsis,
	};
}
