// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Editor, type Input, renderFakeCursor, type TUI, truncateToWidth } from "../../../engine/tui.js";
import { fitRow } from "../../overlay-frame.js";
import { editorTheme, GLYPH, pancodeTheme } from "../../theme/index.js";

const CURSOR_CELL = renderFakeCursor(" ");

/** The typed answer box: a small editor whose chrome is a caption above and a key hint below. */
export class AnswerEditor extends Editor {
	caption = "";

	constructor(tui: TUI) {
		super(tui, editorTheme(pancodeTheme()), { paddingX: 0 });
		// The overlay forwards keys itself, so the engine never focuses this
		// editor; the flag is what draws the cursor.
		this.focused = true;
	}

	/** A long paste reads as a marker in the field; the answer and a kept draft are the text itself. */
	override getText(): string {
		return this.getExpandedText();
	}

	protected override renderTopBorder(width: number): string {
		const theme = pancodeTheme();
		return fitRow(theme.fg("annotation", this.caption), width);
	}

	override render(width: number): string[] {
		const lines = super.render(width);
		if (this.getText().length > 0) return lines;
		// The dock trims trailing blank rows and an empty field's row reads as blank,
		// which took the cursor with it, so the field keeps a visible placeholder.
		const row = lines[1];
		const at = row?.indexOf(CURSOR_CELL) ?? -1;
		if (row === undefined || at < 0) return lines;
		const start = row.slice(0, at + CURSOR_CELL.length);
		const next = lines.slice();
		next[1] = `${start}${pancodeTheme().fg("inputPlaceholder", truncateToWidth("type here", Math.max(0, width - 1), "", false))}`;
		return next;
	}

	protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
		if (hiddenLineCount <= 0) return "";
		return fitRow(pancodeTheme().fg("annotation", `${GLYPH.down} ${hiddenLineCount} more rows`), width);
	}
}

/** One shape over the two text controls, so the view never asks which it holds. */
export interface TextControl {
	render(width: number): string[];
	handleInput(data: string): void;
	applyEdit?(operation: "undo"): void;
	getText(): string;
	setText(text: string): void;
	invalidate(): void;
}

export class InputTextControl implements TextControl {
	constructor(
		private readonly input: Input,
		private readonly caption: string,
	) {}

	render(width: number): string[] {
		const theme = pancodeTheme();
		const rows = this.input
			.render(width)
			.map((line) =>
				fitRow(
					theme.base(
						"inputText",
						line.startsWith("> ") ? `${theme.fg("selectedOption", `${GLYPH.cursor} `)}${line.slice(2)}` : line,
					),
					width,
				),
			);
		return [fitRow(theme.fg("annotation", this.caption), width), ...rows];
	}

	applyEdit(operation: "undo"): void {
		this.input.applyEdit(operation);
	}
	handleInput(data: string): void {
		this.input.handleInput(data);
	}

	getText(): string {
		return this.input.getValue();
	}

	setText(text: string): void {
		this.input.setValue(text);
	}

	invalidate(): void {
		this.input.invalidate();
	}
}
