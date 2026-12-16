// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * `/template [preset]` overlay: optional section-by-section prompt builder.
 *
 * Inside a section field, Enter inserts a newline so multi-line lists work
 * naturally. Tab / Shift+Tab cycles across the preset bar, every section, and
 * the `[ Insert into prompt ]` action button. Ctrl+S from anywhere (or
 * Enter/Space on the action button) formats non-empty sections as Markdown and
 * appends them to the composer unsent. Esc closes without touching the draft.
 */

import {
	type Component,
	Editor,
	isKeyRelease,
	matchesKey,
	type OverlayHandle,
	renderFakeCursor,
	type TUI,
	truncateToWidth,
} from "../../engine/tui.js";
import type { KeyboardOwner } from "../keyboard-owner.js";
import {
	buildResponsiveHint,
	FocusBox,
	fitRow,
	type RowBudgetedBody,
	showPancodeOverlayFrame,
} from "../overlay-frame.js";
import { editorTheme, GLYPH, pancodeTheme, rule } from "../theme/index.js";

const TEMPLATE_OVERLAY_TITLE = "Prompt template";
const EMPTY_INSERT_NOTICE = "Fill at least one section to insert.";
const CURSOR_CELL = renderFakeCursor(" ");
const CURSOR_PREFIX = CURSOR_CELL.slice(0, Math.max(0, CURSOR_CELL.indexOf(" ")));

type PromptTemplatePresetId = "task" | "bug" | "review";

interface PromptTemplatePreset {
	readonly id: PromptTemplatePresetId;
	readonly label: string;
	readonly sections: readonly string[];
}

const DEFAULT_TEMPLATE_PRESET: PromptTemplatePreset = {
	id: "task",
	label: "Task",
	sections: ["Goal", "Context", "Constraints", "Done when"],
};

const PROMPT_TEMPLATE_PRESETS: readonly PromptTemplatePreset[] = [
	DEFAULT_TEMPLATE_PRESET,
	{
		id: "bug",
		label: "Bug",
		sections: ["Problem", "Repro steps", "Expected vs actual", "Constraints"],
	},
	{
		id: "review",
		label: "Review",
		sections: ["Scope", "Focus areas", "Constraints", "Output format"],
	},
];

export interface OpenPromptTemplateOverlayOptions {
	preset?: string;
	rows: number;
	onInsert: (formatted: string) => void;
	onCancel: () => void;
}

function resolvePresetIndex(preset: string | undefined): number {
	const normalized = preset?.trim().toLowerCase();
	const index = PROMPT_TEMPLATE_PRESETS.findIndex((entry) => entry.id === normalized);
	return index >= 0 ? index : 0;
}

class SectionField extends Editor {
	caption = "";
	cursorRowOffset = 1;
	private visualRowIndex = 0;

	constructor(tui: TUI) {
		super(tui, editorTheme(pancodeTheme()), { paddingX: 0 });
		this.focused = false;
	}

	protected override renderTopBorder(width: number): string {
		const theme = pancodeTheme();
		const prefix = this.focused ? theme.fg("selectedOption", `${GLYPH.cursor} `) : "  ";
		const title = this.focused ? theme.fg("selectedOption", this.caption) : theme.fg("annotation", this.caption);
		return fitRow(`${prefix}${title}`, width);
	}

	protected override formatVisualLine(
		line: string,
		info: {
			logicalLine: number;
			chunkIndex: number;
			isContinuation: boolean;
			tight: boolean;
			paddingX: number;
		},
	): string {
		this.visualRowIndex += 1;
		if (this.focused) {
			const hasCursor =
				CURSOR_PREFIX.length > 0 ? line.includes(CURSOR_PREFIX) : info.logicalLine === this.getCursor().line;
			if (hasCursor) this.cursorRowOffset = this.visualRowIndex;
		}
		return line;
	}

	override render(width: number): string[] {
		this.cursorRowOffset = 1;
		this.visualRowIndex = 0;
		const lines = super.render(width);
		if (this.getText().length > 0) return lines;
		const row = lines[1];
		if (row === undefined) return lines;
		if (this.focused) {
			const at = row.indexOf(CURSOR_CELL);
			if (at < 0) return lines;
			const start = row.slice(0, at + CURSOR_CELL.length);
			const next = lines.slice();
			next[1] = `${start}${pancodeTheme().fg("inputPlaceholder", truncateToWidth("type here (Enter for newline)", Math.max(0, width - 1), "", false))}`;
			return next;
		}
		const next = lines.slice();
		next[1] = fitRow(pancodeTheme().fg("inputPlaceholder", "  (empty)"), width);
		return next;
	}

	protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
		if (hiddenLineCount <= 0) return "";
		return fitRow(pancodeTheme().fg("annotation", `${GLYPH.down} ${hiddenLineCount} more rows`), width);
	}
}

function formatTemplateSections(sections: readonly string[], values: readonly string[]): string | null {
	const blocks: string[] = [];
	for (let index = 0; index < sections.length; index++) {
		const title = sections[index];
		const body = (values[index] ?? "").trim();
		if (title && body.length > 0) {
			blocks.push(`## ${title}\n${body}`);
		}
	}
	return blocks.length > 0 ? blocks.join("\n\n") : null;
}

class PromptTemplateBody implements Component, KeyboardOwner, RowBudgetedBody {
	private presetIndex: number;
	/**
	 * Focus index:
	 * 0 = preset bar
	 * 1..sections.length = section fields
	 * sections.length + 1 = `[ Insert into prompt ]` action button
	 */
	private focusIndex = 1;
	private fields: SectionField[] = [];
	private readonly drafts = new Map<PromptTemplatePresetId, string[]>();
	private notice: string | null = null;
	private bodyRows = 0;
	private scrollOffset = 0;

	constructor(
		private readonly tui: TUI,
		initialPreset: string | undefined,
		private readonly fallbackBodyRows: number,
	) {
		this.presetIndex = resolvePresetIndex(initialPreset);
		this.rebuildFields();
		this.syncFocus();
	}

	setBodyRows(rows: number): void {
		this.bodyRows = Math.max(0, Math.floor(rows));
	}

	private effectiveBodyRows(): number {
		return Math.max(1, this.bodyRows > 0 ? this.bodyRows : this.fallbackBodyRows);
	}

	private currentPreset(): PromptTemplatePreset {
		return PROMPT_TEMPLATE_PRESETS[this.presetIndex] ?? DEFAULT_TEMPLATE_PRESET;
	}

	private totalFocusStops(): number {
		return this.fields.length + 2;
	}

	private saveCurrentDraft(): void {
		const preset = this.currentPreset();
		this.drafts.set(
			preset.id,
			this.fields.map((field) => field.getExpandedText()),
		);
	}

	private rebuildFields(): void {
		const preset = this.currentPreset();
		const saved = this.drafts.get(preset.id) ?? [];
		this.fields = preset.sections.map((title, index) => {
			const field = new SectionField(this.tui);
			field.caption = title;
			const value = saved[index];
			if (value && value.length > 0) field.setText(value);
			return field;
		});
	}

	private syncFocus(): void {
		const activeSection = this.activeSectionIndex();
		for (let index = 0; index < this.fields.length; index++) {
			const field = this.fields[index];
			if (field) field.focused = index === activeSection;
		}
	}

	isPresetBarFocused(): boolean {
		return this.focusIndex === 0;
	}

	isInsertButtonFocused(): boolean {
		return this.focusIndex === this.fields.length + 1;
	}

	activeSectionIndex(): number {
		const idx = this.focusIndex - 1;
		return idx >= 0 && idx < this.fields.length ? idx : -1;
	}

	activeField(): SectionField | null {
		const idx = this.activeSectionIndex();
		return idx >= 0 ? (this.fields[idx] ?? null) : null;
	}

	get keyboardScope(): "browse" | "edit" {
		return this.activeField() !== null ? "edit" : "browse";
	}

	undoInput(): boolean {
		const field = this.activeField();
		if (!field) return false;
		field.applyEdit("undo");
		return true;
	}

	moveFocus(delta: 1 | -1): void {
		const stops = this.totalFocusStops();
		this.focusIndex = (this.focusIndex + delta + stops) % stops;
		this.syncFocus();
	}

	stepFocusClamped(delta: 1 | -1): boolean {
		const next = Math.max(0, Math.min(this.totalFocusStops() - 1, this.focusIndex + delta));
		if (next === this.focusIndex) return false;
		this.focusIndex = next;
		this.syncFocus();
		return true;
	}

	switchPreset(delta: 1 | -1): void {
		this.saveCurrentDraft();
		const count = PROMPT_TEMPLATE_PRESETS.length;
		this.presetIndex = (this.presetIndex + delta + count) % count;
		this.notice = null;
		this.scrollOffset = 0;
		this.rebuildFields();
		if (this.focusIndex > this.fields.length + 1) this.focusIndex = 0;
		this.syncFocus();
	}

	clearNotice(): void {
		this.notice = null;
	}

	setNotice(message: string): void {
		this.notice = message;
	}

	formatForInsert(): string | null {
		const preset = this.currentPreset();
		return formatTemplateSections(
			preset.sections,
			this.fields.map((field) => field.getExpandedText()),
		);
	}

	render(width: number): string[] {
		const theme = pancodeTheme();
		const contentWidth = Math.max(1, Math.floor(width));
		const formLines: string[] = [];
		let focusStart = 0;
		let focusEnd = 0;

		// Top preset bar
		const barPrefix = this.isPresetBarFocused() ? theme.fg("selectedOption", `${GLYPH.cursor} `) : "  ";
		const presetChips = PROMPT_TEMPLATE_PRESETS.map((preset, index) => {
			const active = index === this.presetIndex;
			if (active && this.isPresetBarFocused()) return theme.fg("selectedOption", `[${preset.label}]`);
			if (active) return theme.fg("inputText", `[${preset.label}]`);
			return theme.fg("annotation", ` ${preset.label} `);
		}).join(" ");
		formLines.push(
			truncateToWidth(
				`${barPrefix}${theme.fg("annotation", "Preset:")} ${presetChips}`,
				contentWidth,
				GLYPH.ellipsis,
				false,
			),
		);
		formLines.push(rule(theme, contentWidth));
		if (this.isPresetBarFocused()) {
			focusStart = 0;
			focusEnd = 0;
		}

		// Section fields
		const activeSection = this.activeSectionIndex();
		for (let index = 0; index < this.fields.length; index++) {
			const field = this.fields[index];
			if (!field) continue;
			const startRow = formLines.length;
			const renderedField = field.render(contentWidth);
			formLines.push(...renderedField);
			if (index === activeSection) {
				focusStart = startRow;
				focusEnd = Math.min(formLines.length - 1, startRow + field.cursorRowOffset);
			}
			if (index < this.fields.length - 1) formLines.push("");
		}

		formLines.push(rule(theme, contentWidth));

		// Action button
		const buttonRow = formLines.length;
		const buttonPrefix = this.isInsertButtonFocused() ? theme.fg("selectedOption", `${GLYPH.cursor} `) : "  ";
		const buttonText = this.isInsertButtonFocused()
			? theme.fg("selectedOption", "[ Insert into prompt ]")
			: theme.fg("inputText", "[ Insert into prompt ]");
		formLines.push(fitRow(`${buttonPrefix}${buttonText}`, contentWidth));
		if (this.isInsertButtonFocused()) {
			focusStart = buttonRow;
			focusEnd = buttonRow;
		}

		const budget = this.effectiveBodyRows();
		const noticeLine =
			this.notice !== null ? truncateToWidth(theme.fg("warning", this.notice), contentWidth, GLYPH.ellipsis, false) : null;
		const noticeRows = noticeLine !== null && budget >= 2 ? 1 : 0;
		const available = Math.max(1, budget - noticeRows);

		if (formLines.length <= available) {
			this.scrollOffset = 0;
			return noticeLine !== null && noticeRows > 0 ? [...formLines, noticeLine] : formLines;
		}

		const viewportRows = available > 1 ? available - 1 : 1;
		const maxScroll = Math.max(0, formLines.length - viewportRows);
		let offset = Math.max(0, Math.min(this.scrollOffset, maxScroll));
		if (focusEnd - focusStart + 1 <= viewportRows) {
			if (focusStart < offset) offset = focusStart;
			else if (focusEnd >= offset + viewportRows) offset = focusEnd - viewportRows + 1;
		} else {
			const minCursorOffset = viewportRows >= 2 ? focusStart + 1 : focusStart;
			if (focusEnd < offset + (viewportRows >= 2 ? 1 : 0)) {
				offset = Math.max(focusStart, focusEnd - (viewportRows >= 2 ? 1 : 0));
			} else if (focusEnd >= offset + viewportRows) {
				offset = focusEnd - viewportRows + 1;
			}
			if (offset < minCursorOffset && focusEnd < offset + viewportRows) {
				offset = focusStart;
			}
		}
		this.scrollOffset = Math.max(0, Math.min(offset, maxScroll));

		const visible = formLines.slice(this.scrollOffset, this.scrollOffset + viewportRows);
		if (activeSection >= 0 && focusStart < this.scrollOffset && viewportRows >= 2) {
			const captionRow = formLines[focusStart];
			if (captionRow !== undefined) visible[0] = captionRow;
		}

		const out = [...visible];
		if (available > 1) {
			const above = this.scrollOffset;
			const below = formLines.length - (this.scrollOffset + visible.length);
			let indicator = "";
			if (above > 0 && below > 0) {
				indicator = `${GLYPH.up} ${above} above ${GLYPH.sep} ${GLYPH.down} ${below} below`;
			} else if (below > 0) {
				indicator = `${GLYPH.down} ${below} more ${below === 1 ? "row" : "rows"}`;
			} else if (above > 0) {
				indicator = `${GLYPH.up} ${above} ${above === 1 ? "row" : "rows"} above`;
			}
			out.push(truncateToWidth(theme.fg("annotation", indicator), contentWidth, GLYPH.ellipsis, false));
		}
		if (noticeLine !== null && noticeRows > 0) {
			out.push(noticeLine);
		}
		return out;
	}

	invalidate(): void {
		for (const field of this.fields) field.invalidate();
	}
}

export function openPromptTemplateOverlay(tui: TUI, options: OpenPromptTemplateOverlayOptions): OverlayHandle {
	const fallbackBodyRows = Math.max(3, Math.min(16, options.rows - 10));
	const body = new PromptTemplateBody(tui, options.preset, fallbackBodyRows);

	const tryInsert = (): void => {
		const formatted = body.formatForInsert();
		if (formatted === null) {
			body.setNotice(EMPTY_INSERT_NOTICE);
			tui.requestRender();
			return;
		}
		options.onInsert(formatted);
	};

	const focus = new FocusBox(body, {
		onInput: (data: string): void => {
			if (isKeyRelease(data)) return;
			if (matchesKey(data, "escape")) {
				options.onCancel();
				return;
			}
			if (matchesKey(data, "ctrl+s")) {
				tryInsert();
				return;
			}
			if (matchesKey(data, "shift+tab")) {
				body.moveFocus(-1);
				tui.requestRender();
				return;
			}
			if (matchesKey(data, "tab")) {
				body.moveFocus(1);
				tui.requestRender();
				return;
			}

			if (body.isPresetBarFocused()) {
				if (matchesKey(data, "left")) {
					body.switchPreset(-1);
					tui.requestRender();
					return;
				}
				if (matchesKey(data, "right")) {
					body.switchPreset(1);
					tui.requestRender();
					return;
				}
				if (matchesKey(data, "down") || matchesKey(data, "enter")) {
					body.stepFocusClamped(1);
					tui.requestRender();
				}
				return;
			}

			if (body.isInsertButtonFocused()) {
				if (matchesKey(data, "enter") || data === " ") {
					tryInsert();
					return;
				}
				if (matchesKey(data, "up")) {
					body.stepFocusClamped(-1);
					tui.requestRender();
				}
				return;
			}

			const field = body.activeField();
			if (!field) return;

			// Enter inside a section field always inserts a newline so multi-line
			// bullet lists work naturally and never prematurely submit.
			if (
				matchesKey(data, "enter") ||
				matchesKey(data, "shift+enter") ||
				matchesKey(data, "alt+enter") ||
				matchesKey(data, "ctrl+j")
			) {
				body.clearNotice();
				field.insertTextAtCursor("\n");
				tui.requestRender();
				return;
			}

			if (matchesKey(data, "up")) {
				const before = field.getCursor();
				field.handleInput(data);
				const after = field.getCursor();
				if (before.line === after.line && before.col === after.col) {
					body.stepFocusClamped(-1);
				}
				tui.requestRender();
				return;
			}

			if (matchesKey(data, "down")) {
				const before = field.getCursor();
				field.handleInput(data);
				const after = field.getCursor();
				if (before.line === after.line && before.col === after.col) {
					body.stepFocusClamped(1);
				}
				tui.requestRender();
				return;
			}

			body.clearNotice();
			field.handleInput(data);
			tui.requestRender();
		},
	});

	return showPancodeOverlayFrame(tui, focus, {
		markerId: "prompt-template",
		size: "half",
		title: TEMPLATE_OVERLAY_TITLE,
		footerHint: (innerWidth) =>
			buildResponsiveHint(
				[
					{ key: "Tab / Shift+Tab", verb: "move focus", short: "focus" },
					{ key: "Enter", verb: body.isInsertButtonFocused() ? "insert" : "newline" },
					{ key: "Ctrl+S", verb: "insert into prompt", short: "insert" },
				],
				{ key: "Esc", verb: "cancel" },
			)(innerWidth),
	});
}
