// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The terminal engine's Markdown renderer, apart from ./tui.ts. Loading it evaluates the marked parser, its CJK
 * extension and the LaTeX tables; the instant shell's first frame draws no Markdown, so only the surfaces that do
 * import this module.
 */

export { Markdown } from "@earendil-works/pi-tui/dist/components/markdown.js";
export { renderLatex } from "@earendil-works/pi-tui/dist/latex.js";
// The same marked copy pi-tui's own barrel re-exports.
export { Marked } from "marked";
