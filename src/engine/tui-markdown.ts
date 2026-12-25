// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The terminal engine's Markdown renderer, apart from ./tui.ts. Loading it evaluates the marked parser, its CJK
 * extension and the LaTeX tables; the instant shell's first frame draws no Markdown, so only the surfaces that do
 * import this module.
 */

import { Markdown as PiMarkdown } from "@earendil-works/pi-tui/dist/components/markdown.js";

export { renderLatex } from "@earendil-works/pi-tui/dist/latex.js";
// The same marked copy pi-tui's own barrel re-exports.
export { Marked } from "marked";

interface MarkdownToken {
	readonly type: string;
	readonly tokens?: readonly MarkdownToken[];
}

/** Pi's component with the one inner step a narrower column of words needs. */
type OpenMarkdown = Pick<PiMarkdown, keyof PiMarkdown> & {
	renderBlock(
		block: { width: number },
		token: MarkdownToken,
		next: string | undefined,
		width: number,
		room: number,
	): void;
};

/** Code, a table, or a diagram, which arrives as rows of code spans. */
function spansTheWidth({ type, tokens = [] }: MarkdownToken): boolean {
	if (type === "code" || type === "table") return true;
	return type === "paragraph" && tokens.length > 1 && tokens.every((t) => t.type === "codespan" || t.type === "br");
}

/** Pi sets a whole text in one width. Here words can keep to a narrower column while code, tables and diagrams do not. */
export class Markdown extends (PiMarkdown as unknown as new (
	...args: ConstructorParameters<typeof PiMarkdown>
) => OpenMarkdown) {
	/** Cells a row of words may take. A change needs a new render width to show. */
	proseWidth = Number.POSITIVE_INFINITY;

	override renderBlock(...[block, token, next, width, room]: Parameters<OpenMarkdown["renderBlock"]>): void {
		const cut = spansTheWidth(token) ? 0 : Math.max(0, width - this.proseWidth);
		super.renderBlock(block, token, next, width - cut, room - cut);
		block.width = width;
	}
}
