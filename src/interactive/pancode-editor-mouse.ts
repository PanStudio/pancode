// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type TuiMouseEvent, type TuiMouseEventResult, visibleWidth } from "../engine/tui.js";

const DOUBLE_CLICK_INTERVAL_MS = 500;
const DRAG_AUTOSCROLL_INTERVAL_MS = 80;

// Matches TuiAltScreen's TERMINAL_WORD_SELECTION_JOINERS so double-clicking a path or URL
// in the composer selects the exact same span as in the fullscreen transcript.
const TERMINAL_WORD_SELECTION_JOINERS = new Set(["/", "-", "+", "\\", "~", "_", ".", ":"]);
const RIGHT_CLICK_PASTING_TERMINALS = new Set(["vscode", "tabby"]);
const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });

interface EditorPos {
	line: number;
	col: number;
}

interface EditorRange {
	start: EditorPos;
	end: EditorPos;
}

interface VisualLineEntry {
	logicalLine: number;
	startCol: number;
	length: number;
}

/** Narrow typed bridge for pi-tui `Editor` runtime fields used by mouse selection. */
export interface EditorSelectionBridge {
	state: {
		lines: string[];
		cursorLine: number;
		cursorCol: number;
	};
	selectionAnchor: EditorPos | null;
	scrollOffset: number;
	userScrolled: boolean;
	lastAction: string | null;
	getVisualLayout(width: number): { rows: readonly VisualLineEntry[] };
	setCursorCol(col: number): void;
	exitHistoryBrowsing(): void;
	segment(
		text: string,
		granularity: "grapheme" | "word",
	): Iterable<{ segment: string; index: number; isWordLike?: boolean }>;
}

export interface EditorMouseClipboardHooks {
	copy?: (text: string) => void;
	paste?: () => Promise<string | null>;
}

interface EditorMouseHost {
	bridge(): EditorSelectionBridge;
	getPaddingX(): number;
	getViewportMetrics(): { visibleLineCount: number; overflowing: boolean };
	scrollBy(delta: number): boolean;
	hasSelection(): boolean;
	getSelection(): EditorRange | null;
	getSelectedText(): string;
	getRevision(): number;
	pasteFromMouse(text: string): void;
	invalidateSurface(): void;
	requestRender(): void;
}

type SelectionGranularity = "character" | "word" | "line";

interface LastClickRecord {
	timestamp: number;
	count: number;
	line: number;
	col: number;
	wordStart?: number;
	wordEnd?: number;
}

function terminalPastesOnRightClick(): boolean {
	const termProgram = process.env.TERM_PROGRAM?.toLowerCase();
	return termProgram !== undefined && RIGHT_CLICK_PASTING_TERMINALS.has(termProgram);
}

function posEqual(a: EditorPos | null, b: EditorPos | null): boolean {
	if (a === null || b === null) return a === b;
	return a.line === b.line && a.col === b.col;
}

function cloneRange(range: EditorRange | null): EditorRange | null {
	if (range === null) return null;
	return { start: { ...range.start }, end: { ...range.end } };
}

function rangeEqual(a: EditorRange | null, b: EditorRange | null): boolean {
	if (a === null || b === null) return a === b;
	return posEqual(a.start, b.start) && posEqual(a.end, b.end);
}

function posBefore(a: EditorPos, b: EditorPos): boolean {
	return a.line < b.line || (a.line === b.line && a.col < b.col);
}

function selectWordWithJoiners(lineText: string, line: number, col: number): EditorRange | undefined {
	const segments: Array<{ start: number; end: number; selectable: boolean; joiner: boolean }> = [];
	for (const seg of wordSegmenter.segment(lineText)) {
		const start = seg.index;
		const end = start + seg.segment.length;
		const joiner = TERMINAL_WORD_SELECTION_JOINERS.has(seg.segment);
		segments.push({ start, end, selectable: seg.isWordLike === true || joiner, joiner });
	}
	const clickedIndex = segments.findIndex((seg) => col >= seg.start && col < seg.end);
	if (clickedIndex < 0) return undefined;
	const clicked = segments[clickedIndex];
	if (clicked === undefined) return undefined;
	const canJoin = (left: (typeof segments)[number], right: (typeof segments)[number]): boolean =>
		left.selectable && right.selectable && (left.joiner || right.joiner);
	let start = clicked.start;
	let end = clicked.end;
	for (let i = clickedIndex; i > 0; i -= 1) {
		const left = segments[i - 1];
		const right = segments[i];
		if (left === undefined || right === undefined || !canJoin(left, right)) break;
		start = left.start;
	}
	for (let i = clickedIndex; i < segments.length - 1; i += 1) {
		const left = segments[i];
		const right = segments[i + 1];
		if (left === undefined || right === undefined || !canJoin(left, right)) break;
		end = right.end;
	}
	return { start: { line, col: start }, end: { line, col: end } };
}

function selectLogicalLine(bridge: EditorSelectionBridge, line: number): EditorRange {
	const lineText = bridge.state.lines[line] ?? "";
	return { start: { line, col: 0 }, end: { line, col: lineText.length } };
}

function mapPointToEditorPos(
	bridge: EditorSelectionBridge,
	paddingXRaw: number,
	visibleLineCount: number,
	event: Pick<TuiMouseEvent, "x" | "y" | "width">,
): EditorPos {
	const maxPadding = Math.max(0, Math.floor((event.width - 1) / 2));
	const paddingX = Math.min(paddingXRaw, maxPadding);
	const contentWidth = Math.max(1, event.width - 2 * paddingX);
	const layoutWidth = Math.max(1, contentWidth - (paddingX > 0 ? 0 : 1));
	const visualLines = bridge.getVisualLayout(layoutWidth).rows;
	if (visualLines.length === 0) return { line: 0, col: 0 };
	const rowInBody = Math.max(0, Math.min(Math.max(1, visibleLineCount) - 1, event.y - 1));
	const visualIndex = Math.max(0, Math.min(visualLines.length - 1, bridge.scrollOffset + rowInBody));
	const vl = visualLines[visualIndex];
	if (vl === undefined) return { line: 0, col: 0 };
	const logicalLine = bridge.state.lines[vl.logicalLine] ?? "";
	const chunk = logicalLine.slice(vl.startCol, vl.startCol + vl.length);
	const targetVisualCol = Math.max(0, event.x - paddingX);
	let visualCol = 0;
	for (const seg of bridge.segment(chunk, "grapheme")) {
		const w = visibleWidth(seg.segment);
		if (targetVisualCol < visualCol + w) {
			return { line: vl.logicalLine, col: vl.startCol + seg.index };
		}
		visualCol += w;
	}
	return { line: vl.logicalLine, col: vl.startCol + vl.length };
}

export class EditorMouseController {
	private hooks: EditorMouseClipboardHooks = {};
	private captured = false;
	private granularity: SelectionGranularity = "character";
	private dragAnchor: EditorPos | null = null;
	private initialRange: EditorRange | null = null;
	private lastClick: LastClickRecord | null = null;
	private pasteRequestSeq = 0;
	private autoScrollTimer: ReturnType<typeof setInterval> | null = null;
	private lastDragEvent: Pick<TuiMouseEvent, "x" | "y" | "width"> | null = null;

	constructor(private readonly host: EditorMouseHost) {}

	setClipboardHooks(hooks: EditorMouseClipboardHooks): void {
		this.hooks = hooks;
	}

	isCaptured(): boolean {
		return this.captured;
	}

	cancelPendingPaste(): void {
		this.pasteRequestSeq += 1;
	}

	cancelCapture(): void {
		this.stopAutoScroll();
		this.captured = false;
		this.dragAnchor = null;
		this.initialRange = null;
		this.granularity = "character";
		this.lastDragEvent = null;
	}

	onFocusLost(): void {
		this.cancelPendingPaste();
		this.cancelCapture();
	}

	dispose(): void {
		this.cancelPendingPaste();
		this.cancelCapture();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "press" && event.button === "right") {
			return this.handleRightPress();
		}
		if (event.type === "press" && event.button === "left") {
			return this.handleLeftPress(event);
		}
		if (event.type === "drag" && this.captured) {
			return this.handleLeftDrag(event);
		}
		if (event.type === "release" && this.captured) {
			return this.handleLeftRelease();
		}
		return undefined;
	}

	private nextClickCount(pos: EditorPos, word: EditorRange | undefined): number {
		const now = Date.now();
		const previous = this.lastClick;
		const samePosition =
			previous !== null &&
			now - previous.timestamp <= DOUBLE_CLICK_INTERVAL_MS &&
			previous.line === pos.line &&
			(previous.col === pos.col ||
				(word !== undefined && previous.wordStart === word.start.col && previous.wordEnd === word.end.col));
		const count = samePosition ? (previous.count % 3) + 1 : 1;
		this.lastClick = {
			timestamp: now,
			count,
			line: pos.line,
			col: pos.col,
			...(word !== undefined ? { wordStart: word.start.col, wordEnd: word.end.col } : {}),
		};
		return count;
	}

	private handleLeftPress(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const metrics = this.host.getViewportMetrics();
		if (event.y < 1 || event.y > metrics.visibleLineCount) return undefined;
		const bridge = this.host.bridge();
		const pos = mapPointToEditorPos(bridge, this.host.getPaddingX(), metrics.visibleLineCount, event);
		const lineText = bridge.state.lines[pos.line] ?? "";
		const word = selectWordWithJoiners(lineText, pos.line, pos.col);
		const clickCount = this.nextClickCount(pos, word);

		bridge.lastAction = null;
		bridge.exitHistoryBrowsing();

		if (clickCount === 2 && word !== undefined && word.end.col > word.start.col) {
			this.granularity = "word";
			this.initialRange = word;
			this.dragAnchor = { ...word.start };
			bridge.selectionAnchor = { ...word.start };
			bridge.state.cursorLine = word.end.line;
			bridge.setCursorCol(word.end.col);
		} else if (clickCount === 3) {
			const lineRange = selectLogicalLine(bridge, pos.line);
			this.granularity = "line";
			this.initialRange = lineRange;
			this.dragAnchor = { ...lineRange.start };
			bridge.state.cursorLine = lineRange.end.line;
			bridge.setCursorCol(lineRange.end.col);
			bridge.selectionAnchor = posEqual(lineRange.start, lineRange.end) ? null : { ...lineRange.start };
		} else {
			this.granularity = "character";
			this.initialRange = null;
			this.dragAnchor = { ...pos };
			bridge.state.cursorLine = pos.line;
			bridge.setCursorCol(pos.col);
			bridge.selectionAnchor = null;
		}

		if (
			bridge.selectionAnchor !== null &&
			bridge.selectionAnchor.line === bridge.state.cursorLine &&
			bridge.selectionAnchor.col === bridge.state.cursorCol
		) {
			bridge.selectionAnchor = null;
		}

		this.stopAutoScroll();
		this.lastDragEvent = null;
		this.captured = true;
		this.host.invalidateSurface();
		return { handled: true, focus: true, capture: true, render: true };
	}

	private startAutoScroll(): void {
		if (this.autoScrollTimer !== null) return;
		this.autoScrollTimer = setInterval(() => {
			this.tickAutoScroll();
		}, DRAG_AUTOSCROLL_INTERVAL_MS);
		this.autoScrollTimer.unref();
	}

	private stopAutoScroll(): void {
		if (this.autoScrollTimer === null) return;
		clearInterval(this.autoScrollTimer);
		this.autoScrollTimer = null;
	}

	private tickAutoScroll(): void {
		if (!this.captured || this.lastDragEvent === null) {
			this.stopAutoScroll();
			return;
		}
		const metrics = this.host.getViewportMetrics();
		const direction = this.lastDragEvent.y < 1 ? -1 : this.lastDragEvent.y > metrics.visibleLineCount ? 1 : 0;
		if (direction === 0) {
			this.stopAutoScroll();
			return;
		}
		if (this.applyDragStep(this.lastDragEvent, metrics, direction)) {
			this.host.requestRender();
		}
	}

	private applyDragStep(
		event: Pick<TuiMouseEvent, "x" | "y" | "width">,
		metrics: { visibleLineCount: number; overflowing: boolean },
		direction: -1 | 0 | 1,
	): boolean {
		const bridge = this.host.bridge();
		const prevAnchor = bridge.selectionAnchor ? { ...bridge.selectionAnchor } : null;
		const prevCursor: EditorPos = { line: bridge.state.cursorLine, col: bridge.state.cursorCol };

		const scrolled = direction !== 0 ? this.host.scrollBy(direction) : false;

		const pos = mapPointToEditorPos(bridge, this.host.getPaddingX(), metrics.visibleLineCount, event);
		if (this.granularity === "character" || this.initialRange === null) {
			const anchor = this.dragAnchor ?? pos;
			bridge.state.cursorLine = pos.line;
			bridge.setCursorCol(pos.col);
			bridge.selectionAnchor = posEqual(anchor, pos) ? null : { ...anchor };
		} else {
			const lineText = bridge.state.lines[pos.line] ?? "";
			const targetRange =
				this.granularity === "word"
					? (selectWordWithJoiners(lineText, pos.line, pos.col) ?? { start: pos, end: pos })
					: selectLogicalLine(bridge, pos.line);
			const initial = this.initialRange;
			if (posBefore(targetRange.start, initial.start)) {
				bridge.selectionAnchor = { ...initial.end };
				bridge.state.cursorLine = targetRange.start.line;
				bridge.setCursorCol(targetRange.start.col);
			} else {
				bridge.selectionAnchor = { ...initial.start };
				bridge.state.cursorLine = targetRange.end.line;
				bridge.setCursorCol(targetRange.end.col);
			}
			if (
				bridge.selectionAnchor !== null &&
				bridge.selectionAnchor.line === bridge.state.cursorLine &&
				bridge.selectionAnchor.col === bridge.state.cursorCol
			) {
				bridge.selectionAnchor = null;
			}
		}

		if (scrolled) bridge.userScrolled = true;

		const nextCursor: EditorPos = { line: bridge.state.cursorLine, col: bridge.state.cursorCol };
		const changed = scrolled || !posEqual(prevAnchor, bridge.selectionAnchor) || !posEqual(prevCursor, nextCursor);
		if (changed) {
			this.lastClick = null;
			this.host.invalidateSurface();
		}
		return changed;
	}

	private handleLeftDrag(event: TuiMouseEvent): TuiMouseEventResult {
		const metrics = this.host.getViewportMetrics();
		this.lastDragEvent = { x: event.x, y: event.y, width: event.width };
		const direction = event.y < 1 ? -1 : event.y > metrics.visibleLineCount ? 1 : 0;
		const changed = this.applyDragStep(event, metrics, direction);
		if (direction !== 0) {
			this.startAutoScroll();
		} else {
			this.stopAutoScroll();
		}
		return { handled: true, render: changed };
	}

	private handleLeftRelease(): TuiMouseEventResult {
		this.cancelCapture();
		if (this.host.hasSelection() && this.hooks.copy !== undefined) {
			const selected = this.host.getSelectedText();
			if (selected.length > 0) this.hooks.copy(selected);
		}
		return { handled: true, render: false };
	}

	private handleRightPress(): TuiMouseEventResult {
		this.cancelPendingPaste();
		if (terminalPastesOnRightClick() || this.hooks.paste === undefined) {
			return { handled: true, focus: true, render: false };
		}
		const requestSeq = this.pasteRequestSeq;
		const revisionAtStart = this.host.getRevision();
		const selectionAtStart = cloneRange(this.host.getSelection());
		void this.hooks
			.paste()
			.then((text) => {
				if (text === null || text.length === 0) return;
				if (requestSeq !== this.pasteRequestSeq) return;
				if (this.host.getRevision() !== revisionAtStart) return;
				if (!rangeEqual(this.host.getSelection(), selectionAtStart)) return;
				this.host.pasteFromMouse(text);
			})
			.catch(() => {});
		return { handled: true, focus: true, render: false };
	}
}
