// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type {
	Component,
	ScrollViewScrollbar,
	TUI,
	TuiMode,
	TuiMouseEvent,
	TuiMouseEventResult,
} from "../engine/tui.js";
import { HStack, ScrollView, TuiAltScreen, truncateToWidth, VStack, visibleWidth } from "../engine/tui.js";
import { type BottomRegionManager, type BottomRegionSlot, createBottomRegionManager } from "./bottom-region.js";
import { afterCanvasImage, isGraphicsRow } from "./canvas-image-boundary.js";
import { resolveChatLinkAt } from "./chat-link.js";
import type { ChatPanelRegions } from "./chat-panel.js";
import { MIN_EDITOR_ROWS } from "./dock.js";
import { keptRows } from "./kept-rows.js";
import { GLYPH, padAnsi, pancodeTheme } from "./theme/index.js";
import { skinEpoch } from "./theme/tokens.js";
import type { TranscriptViewport } from "./transcript-runs.js";

/** A transcript that can hand over its rows as pieces it promises never to mutate. */
interface TranscriptComponent extends Component {
	renderRegions?(
		width: number,
		viewport?: TranscriptViewport,
		belowRows?: number,
		previewBudget?: number,
	): ChatPanelRegions;
}

interface LayoutParts {
	banner: Component;
	chat: TranscriptComponent;
	/**
	 * The header (`welcome-dashboard.ts`): above the transcript on the fullscreen screen, whose place it fills while it is
	 * the welcome, and the footer's first row on the regular screen, whose top is the terminal's scrollback.
	 */
	threadHeader?: Component & {
		isLaunchpadVisible?(): boolean;
		/** Told where the transcript stands; true when the header now says something else and needs a frame. */
		transcriptMoved?(view: TranscriptViewport): boolean;
	};
	/** A panel the fullscreen transcript shares its rows with on the right while it is shown. */
	transcriptSide?: TranscriptSide;
	/** An extension workspace's board band; empty unless a workspace places one there. */
	workspace?: Component;
	pending?: Component;
	activity?: Component;
	editor: Component;
	/** Ordered footer stack (one component or an array of stacked regions). */
	footer: Component | ReadonlyArray<Component>;
}

interface LayoutOptions {
	mode?: TuiMode;
	fullscreenScrollbar?: ScrollViewScrollbar;
	onTranscript?: (view: ScrollView) => void;
	onOpenLink?: (url: string) => void;
	requestContentRender?: () => void;
	/** Terminal height. With it the bottom-region manager keeps to the transcript's budget and folds on a short screen. */
	getTerminalRows?: () => number;
	/**
	 * Repaint the whole screen after this frame. The regular root asks for it when a docked surface shrinks under a
	 * transcript taller than the terminal: the main screen cannot scroll back down, so the rows it gave up would stay
	 * blank below the footer (FX-10).
	 */
	requestFullRedraw?: () => void;
}

/** A panel drawn beside the fullscreen transcript at the transcript viewport's height. */
export interface TranscriptSide {
	render(width: number, rows: number): string[];
	invalidate(): void;
	shown(): boolean;
	onShownChange(listener: () => void): void;
	handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
}

const FILL = { basis: 0, grow: 1, shrink: 1, minSize: 1 } as const;

/**
 * The transcript, beside `side` while it is shown. Hidden, the row holds the transcript alone: a split measures every
 * child's natural height, which for the transcript is all of its rows, so only a shown side pays for that.
 */
function transcriptRow(transcript: ScrollView, side: TranscriptSide | undefined): Component {
	if (!side) return transcript;
	const row = new VStack();
	const split = new HStack();
	split.addChild(transcript, { ...FILL, minSize: 20 });
	// The viewport's height from the last layout: toggling the side changes the transcript's width, never its rows.
	const panel: Component = {
		render: (width) => side.render(width, transcript.viewportHeight),
		invalidate: () => side.invalidate(),
		handleMouse: (event) => side.handleMouse?.(event),
	};
	split.addChild(panel, { basis: "auto", grow: 0, shrink: 0, minSize: 0 });
	// A measuring parent, the PanTerm rail's columns, reads this row's height through render(). HStack's own render
	// sizes every child at the full width first, a second layout of the whole transcript on every frame.
	split.render = (width) => {
		const right = panel.render(width);
		const leftWidth = Math.max(1, width - Math.max(0, ...right.map((line) => visibleWidth(line))));
		const left = transcript.render(leftWidth);
		return [
			...right.map((line, index) => `${padAnsi(left[index] ?? "", leftWidth)}${line}`),
			...left.slice(right.length),
		];
	};
	const place = (): void => {
		row.clear();
		row.addChild(side.shown() ? split : transcript, FILL);
	};
	place();
	side.onShownChange(place);
	return row;
}

/** An ordinary dock expands in flow; a page takes over the regular screen's existing viewport. */
interface DockAwareEditor extends Component {
	isDocked?(): boolean;
	isCanvasPage?(): boolean;
	canvasViewport?(): { previousViewportTop: number; previousLines: readonly string[] } | undefined;
	/** Rows of the last render that lie over the end of the chat instead of moving it, once it has `chatRows` rows. */
	coveredRows?(chatRows?: number): number;
	render(width: number, imageRows?: number): string[];
}

/**
 * The activity line stays next to the upper input rail, below any workspace and pending bands.
 */
function aboveEditorSlots(parts: LayoutParts): BottomRegionSlot[] {
	return [
		...(parts.workspace ? [{ id: "workspace", component: parts.workspace, priority: 1, foldable: false }] : []),
		...(parts.pending ? [{ id: "pending", component: parts.pending, priority: 0, foldable: false }] : []),
		...(parts.activity ? [{ id: "activity", component: parts.activity, priority: 0, foldable: false }] : []),
	];
}

function isFooterArray(footer: LayoutParts["footer"]): footer is ReadonlyArray<Component> {
	return Array.isArray(footer);
}

function footerStackOf(footer: LayoutParts["footer"]): ReadonlyArray<Component> {
	return isFooterArray(footer) ? footer : [footer];
}

function bottomRegionManagerOf(parts: LayoutParts, options: LayoutOptions, fullscreen = false): BottomRegionManager {
	return createBottomRegionManager({
		aboveEditor: aboveEditorSlots(parts),
		editor: parts.editor,
		footerStack: [...(parts.threadHeader && !fullscreen ? [parts.threadHeader] : []), ...footerStackOf(parts.footer)],
		...(options.getTerminalRows ? { getTerminalRows: options.getTerminalRows } : {}),
	});
}

interface FullscreenLayout {
	root: VStack;
	transcript: ScrollView;
}

/**
 * Write a transcript's pieces into `out` from `row`, skipping each piece `held` names at the same row: the buffer
 * still holds those rows. A piece new at a row it replaced skips the leading rows its producer vouches for. Returns
 * the row after the last piece and what the buffer holds now, by the row each piece starts at.
 */
function writePieces(
	pieces: readonly (readonly string[])[],
	start: number,
	held: ReadonlyMap<number, readonly string[]> | undefined,
	write: (rows: readonly string[], from: number, at: number) => void,
): { row: number; holds: Map<number, readonly string[]> } {
	const holds = new Map<number, readonly string[]>();
	let row = start;
	for (const piece of pieces) {
		const before = held?.get(row);
		holds.set(row, piece);
		if (before !== piece) write(piece, before === undefined ? 0 : keptRows(piece, before), row);
		row += piece.length;
	}
	return { row, holds };
}

/** One document array, and the transcript pieces it holds by the row each starts at. */
interface DocumentSlot {
	rows: string[];
	holds: Map<number, readonly string[]>;
}

/**
 * Fullscreen's scrollable document. A composer-only frame returns the same
 * array, and a frame whose content changed returns a different one. The arrays
 * come from a small pool and each remembers which transcript pieces it holds, so a
 * streamed token writes only the header and the pieces that changed instead of copying every
 * historical row into a new array, which at 24,000 rows was garbage enough for
 * a 12 to 15 ms p99. The last two arrays returned stay intact, which is what a
 * reader of the previous frame relies on: the current layout until the next one
 * replaces it, and `preserveTranscriptScroll` comparing before with after.
 */
function transcriptDocument(
	banner: Component,
	chat: TranscriptComponent,
	view: () => TranscriptScrollView | undefined,
	onOpenLink?: (url: string) => void,
): Component {
	let pressedLink: { url: string; screenX: number; screenY: number; moved: boolean } | null = null;
	let suppressNextClick = false;
	let source: unknown;
	let header: string[] = [];
	let lines: string[] = [];
	let renderedSkinEpoch = skinEpoch();
	const pool: DocumentSlot[] = Array.from({ length: 3 }, () => ({ rows: [], holds: new Map() }));
	let turn = 0;
	const compose = (slot: DocumentSlot, regions: ChatPanelRegions | undefined, whole: readonly string[]): string[] => {
		const out = slot.rows;
		let row = 0;
		const write = (from: readonly string[]): void => {
			for (const line of from) out[row++] = line;
		};
		write(header);
		if ((regions?.rows ?? whole.length) === 0) {
			slot.holds = new Map();
		} else {
			out[row++] = "";
			if (regions !== undefined) {
				// Only the panel promises arrays it never mutates; any other chat is copied every time. The slot last
				// held a frame three frames back, so a piece rendered since is written whole.
				const written = writePieces(regions.pieces, row, slot.holds, (rows, _kept, at) => {
					for (let index = 0; index < rows.length; index += 1) out[at + index] = rows[index] as string;
				});
				row = written.row;
				slot.holds = written.holds;
			} else {
				slot.holds = new Map();
				write(whole);
			}
			out[row++] = "";
		}
		out.length = row;
		return out;
	};
	return {
		render(width: number): string[] {
			if (renderedSkinEpoch !== skinEpoch()) {
				renderedSkinEpoch = skinEpoch();
				source = undefined;
				banner.invalidate();
				chat.invalidate();
			}
			const nextHeader = banner.render(width);
			const regions = chat.renderRegions?.(width, view()?.transcriptViewport());
			const nextSource = regions ?? chat.render(width);
			const headerRows = header.length;
			const fresh = nextSource !== source;
			// Compare the small header by value: components may return fresh arrays
			// or mutate their old array. Own the snapshot used for this comparison.
			if (
				nextSource !== source ||
				nextHeader.length !== header.length ||
				nextHeader.some((row, index) => row !== header[index])
			) {
				source = nextSource;
				header = nextHeader.slice();
				turn = (turn + 1) % pool.length;
				lines = compose(pool[turn] as DocumentSlot, regions, regions === undefined ? (nextSource as string[]) : []);
				// History re-laid out around the viewport: the rows it showed moved by the shift, and by the banner's change.
				if (fresh && regions?.shift !== undefined) view()?.holdRows(regions.shift + header.length - headerRows);
			}
			return lines;
		},
		handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
			if (!onOpenLink) return undefined;
			const { screenX, screenY } = event;
			if (event.type === "press") {
				pressedLink = null;
				suppressNextClick = false;
				if (event.button !== "left" || !event.ctrl || event.alt || event.shift) return undefined;
				const url = resolveChatLinkAt(lines, event.y, event.x, event.width);
				if (url === null) return undefined;
				pressedLink = { url, screenX, screenY, moved: false };
			} else if (event.type === "drag" && pressedLink) {
				if (screenX !== pressedLink.screenX || screenY !== pressedLink.screenY) pressedLink.moved = true;
			} else if (event.type === "release" && pressedLink) {
				// Ctrl may be up by release. Use the press target and consume pi-tui's following click (#92).
				const pending = pressedLink;
				pressedLink = null;
				if (!pending.moved && screenX === pending.screenX && screenY === pending.screenY) {
					suppressNextClick = true;
					onOpenLink(pending.url);
				}
			} else if (event.type === "click" && suppressNextClick) {
				suppressNextClick = false;
			} else {
				return undefined;
			}
			return { handled: true, render: false };
		},
		invalidate(): void {
			source = undefined;
			banner.invalidate();
			chat.invalidate();
		},
	};
}

/**
 * The fullscreen transcript keeps its last column for the scrollbar whenever
 * one can appear. pi-tui reserves the column only for an `always` bar, so the
 * `auto` bar, which shows while the operator scrolls, painted over the last
 * cell of every row it passed: a table's right border, a word's last letter.
 * Reserving it costs one column and never reflows when the bar comes and goes.
 */
class TranscriptScrollView extends ScrollView {
	requestContentRender: (() => void) | undefined;
	/** Rows at the view's lower end the composer draws over, once the content has this many. */
	coveredRows: (contentHeight: number) => number = () => 0;
	/** Whether the header has other words for the rows now in view; it is drawn before they are placed. */
	headerMoved: (view: TranscriptViewport) => boolean = () => false;
	private covered = 0;
	/** The operator scrolled, so nothing lies over the content until the composer is back at rest. */
	private reached = false;
	private requestRender: () => void = () => {};
	/** The content width the layout asked for last, and the width and height of the content last laid out. */
	private askedWidth: number | undefined;
	private laidWidth: number | undefined;
	private laidHeight = 0;
	/** How far the document says the rows this view showed moved, for the layout about to happen. */
	private heldShift: number | undefined;

	/** Where this view sits over the transcript, which the document lays out first after a layout change. */
	transcriptViewport(): TranscriptViewport {
		if (this.viewportHeight === 0) return { fromEnd: 0, rows: 0 };
		// The document closes on one blank row after the transcript.
		const fromEnd = this.isFollowingEnd ? 0 : this.laidHeight - this.scrollTop - this.viewportHeight - 1;
		return { fromEnd: Math.max(0, fromEnd), rows: this.viewportHeight };
	}

	private headerChanged(): boolean {
		const { viewportHeight: rows } = this;
		return rows > 0 && this.headerMoved({ fromEnd: this.laidHeight - this.scrollTop - rows - 1, rows });
	}

	/** The document re-laid out its content around this view: the rows it showed moved by `shift`. */
	holdRows(shift: number): void {
		this.heldShift = shift;
	}

	dropHeldRows(): void {
		this.heldShift = undefined;
	}

	/** The rows under the composer are the operator's to scroll to, from the row in view on. */
	private reach(): void {
		if (this.covered === 0) return;
		this.covered = 0;
		this.reached = true;
		super.scrollTo(this.scrollTop, { disableFollow: true });
		super.updateLayout(this.laidHeight, this.viewportHeight, this.requestRender);
	}

	override scrollBy(lines: number): number {
		if (lines !== 0) this.reach();
		return super.scrollBy(lines);
	}

	override scrollTo(scrollTop: number, options?: Parameters<ScrollView["scrollTo"]>[1]): void {
		this.reach();
		super.scrollTo(scrollTop, options);
	}

	override scrollToEnd(): void {
		this.reach();
		super.scrollToEnd();
	}

	override getContentWidth(width: number): number {
		const contentWidth = this.scrollbar !== "hidden" && width > 1 ? width - 1 : width;
		this.askedWidth = contentWidth;
		return contentWidth;
	}

	/**
	 * A width change re-wraps every row above a scrolled-up reader, so the same
	 * row index lands tens of paragraphs away. The top moves by the same share of
	 * the content instead, which keeps the reader near their place and brings it
	 * back when the width does. A view that follows the end keeps following. A document that re-laid out its content
	 * around the view says how far the rows it showed moved, and the view moves by exactly that instead.
	 *
	 * A reader the operator scrolled up stays detached when the content under them shrinks to their row: pi-tui
	 * clamps the top to the new end and starts following again, so a folded tool call or a taller dock snapped the
	 * reader to the live stream. Only the operator returns the view to the end: a scroll down to it, End, the latest
	 * marker, or a new prompt.
	 */
	override updateLayout(contentHeight: number, viewportHeight: number, requestRender: () => void): void {
		const covers = this.coveredRows(contentHeight);
		this.reached = this.reached && covers > 0;
		this.covered = this.reached ? 0 : covers;
		const top = this.scrollTop;
		const wasFollowing = this.isFollowingEnd;
		const held = this.heldShift;
		this.heldShift = undefined;
		const reflowed =
			held === undefined &&
			this.laidWidth !== undefined &&
			this.askedWidth !== this.laidWidth &&
			!wasFollowing &&
			this.laidHeight > 0 &&
			top > 0;
		const laidHeight = this.laidHeight;
		// Scroll frames reuse the dock and the header. Only crossing the live edge changes the composer rail and only another
		// turn the header, so promote that same frame to a content render before the viewport reuses its rows.
		// The covered rows count as neither content nor viewport, so the top row is the one it would be at rest.
		this.requestRender = () => {
			const stale = this.isFollowingEnd !== wasFollowing || this.headerChanged();
			if (stale && this.requestContentRender) this.requestContentRender();
			else requestRender();
		};
		super.updateLayout(Math.max(0, contentHeight - this.covered), viewportHeight, this.requestRender);
		this.laidWidth = this.askedWidth;
		this.laidHeight = contentHeight;
		if (held !== undefined && held !== 0 && !wasFollowing) super.scrollTo(top + held, { disableFollow: true });
		if (reflowed) super.scrollTo(Math.round((top * contentHeight) / laidHeight), { disableFollow: true });
		// The clamp above re-engaged following; hold the reader where the clamp left them, at the end but detached.
		if (!wasFollowing && this.isFollowingEnd) super.scrollTo(this.scrollTop, { disableFollow: true });
		if (this.headerChanged()) this.requestContentRender?.();
	}
}

function buildFullscreenLayout(parts: LayoutParts, options: LayoutOptions = {}): FullscreenLayout {
	let transcript: TranscriptScrollView | undefined;
	const document = transcriptDocument(parts.banner, parts.chat, () => transcript, options.onOpenLink);
	const theme = pancodeTheme();
	transcript = new TranscriptScrollView(document, {
		follow: "end",
		primary: true,
		overscroll: "chain",
		scrollbar: options.fullscreenScrollbar ?? "auto",
		scrollbarTrackStyle: (text) => theme.fg("border", text),
		scrollbarThumbStyle: () => theme.fg("scrollMarker", GLYPH.barFull),
	});
	transcript.requestContentRender = options.requestContentRender;
	transcript.coveredRows = (rows) => (parts.editor as DockAwareEditor).coveredRows?.(rows) ?? 0;
	transcript.headerMoved = (view) => parts.threadHeader?.transcriptMoved?.(view) === true;
	options.onTranscript?.(transcript);
	const slots = aboveEditorSlots(parts);
	const manager = bottomRegionManagerOf(parts, options, true);
	const root = new VStack();
	const row = transcriptRow(transcript, parts.transcriptSide);
	// The welcome stands where the transcript will; what grows from below, a menu or a draft, covers its last rows.
	const welcome = (): boolean => parts.threadHeader?.isLaunchpadVisible?.() === true;
	const atRest = (): boolean => !welcome();
	if (parts.threadHeader) {
		root.addChild(parts.threadHeader, { ...FILL, visible: welcome });
		root.addChild(parts.threadHeader, { shrink: 0, visible: atRest });
	}
	root.addChild(row, { ...FILL, visible: atRest });
	// The rows under the transcript are the root's own children: a stack of their own was laid out once to be measured
	// and once to be drawn, on every frame.
	for (const [index, slot] of slots.entries()) {
		root.addChild(options.getTerminalRows ? manager.createFullscreenSlot(index) : slot.component, { minSize: 0 });
	}
	root.addChild(parts.editor, { minSize: MIN_EDITOR_ROWS });
	for (const part of footerStackOf(parts.footer)) root.addChild(part, { minSize: 1 });
	return { root, transcript };
}

/**
 * Regular-mode root. The terminal renderer copies whatever the root returns
 * before it normalizes rows in place, so the root is the one place the
 * transcript is copied: the stack is built in a single pass with the
 * transcript's blank rows inline, instead of a separating wrapper and a
 * container each copying every row again.
 */
class RegularRoot implements Component {
	/**
	 * Rewritten in place every frame. The renderer copies the root's rows before
	 * normalizing them, so nothing holds this array across frames. Rows are
	 * written by index and the array is trimmed at the end, so its backing store
	 * survives from frame to frame instead of regrowing from empty.
	 * Relies on `InstrumentedTuiMainScreen.render` bypassing `Container.renderChildLines` (`src/engine/instrumented-tui.ts`).
	 */
	private readonly out: string[] = [];
	/**
	 * The transcript pieces the buffer holds, by the row each starts at, with the width their rows were checked to fit
	 * (`Infinity` once a row was cut to fit, so a wider frame writes it whole again). A piece the panel hands back at
	 * the same row is still in place, and at that width or a wider one it still fits, so a frame writes only the pieces
	 * that changed; a layout change that kept history as it was writes only the rows it re-laid out.
	 */
	private heldPieces: ReadonlyMap<number, { rows: readonly string[]; fitsAt: number }> | undefined;
	private renderedSkinEpoch = skinEpoch();
	/** The width the buffer's rows were measured against: at that width, a row already in place is known to fit. */
	private heldWidth = -1;
	/** Counts `render` calls, so a renderer can tell `keptRowCount` is about the call after the one it saw. */
	renderCount = 0;
	/** How many leading rows the last `render` left as the very strings the render before it returned. */
	keptRowCount = 0;
	/** Set for the exit frame: the composer, rails and footer go so the exit summary follows the transcript. */
	private dockReleased = false;
	/** The painted frame's height minus the full transcript height (may be negative under a canvas). */
	private bottomRows = 0;
	private totalRows = 0;
	private docked = false;
	/** A page may cover the viewport, never the transcript rows already in native scrollback. */
	private canvas: { anchor: number; imageRows: number; top: number; rows: string[] } | undefined;

	/** The chat rows the last frame wrote the composer over; they go back before the next frame, whose pieces count on them. */
	private under: { at: number; rows: string[] } | undefined;

	private readonly bottomRegion: BottomRegionManager;

	constructor(
		private readonly parts: LayoutParts,
		private readonly options: LayoutOptions,
	) {
		this.bottomRegion = bottomRegionManagerOf(parts, options);
	}

	render(width: number): string[] {
		if (this.renderedSkinEpoch !== skinEpoch()) {
			this.renderedSkinEpoch = skinEpoch();
			this.invalidate();
		}
		const out = this.out;
		const previousLength = out.length;
		this.renderCount += 1;
		let row = 0;
		// The first row this frame wrote a string other than the one already there.
		// A settled turn hands back a new prefix array of the same rows, and measuring every one of them again cost a
		// long session tens of milliseconds a turn. A row already in place at the same width was measured when it was
		// written; a new width measures every row, since one that fit the old width may not fit this one.
		const sameWidth = width === this.heldWidth;
		const under = this.under;
		this.under = undefined;
		for (const [index, line] of (under?.rows ?? []).entries()) out[(under?.at ?? 0) + index] = line;
		let firstChanged = sameWidth ? (under?.at ?? -1) : 0;
		this.heldWidth = width;
		let cut = false;
		const put = (raw: string): void => {
			if (sameWidth && out[row] === raw) {
				row += 1;
				return;
			}
			// The main-screen renderer throws on an overwide row; one component's bug clips instead.
			const overwide = visibleWidth(raw) > width;
			if (overwide) cut = true;
			const line = overwide ? truncateToWidth(raw, width, GLYPH.ellipsis) : raw;
			if (out[row] !== line) {
				if (firstChanged < 0 || row < firstChanged) firstChanged = row;
				out[row] = line;
			}
			row += 1;
		};
		const write = (lines: readonly string[], from = 0): void => {
			for (let index = from; index < lines.length; index += 1) put(lines[index] as string);
		};
		const editor = this.parts.editor as DockAwareEditor;
		const docked = !this.dockReleased && editor.isDocked?.() === true;
		const height = docked && editor.isCanvasPage?.() ? this.options.getTerminalRows?.() : undefined;
		if (height !== undefined && this.canvas === undefined) {
			// Use the last *painted* image. Pi considers its old reservation as well as the next frame's.
			const painted = editor.canvasViewport?.();
			const origin = painted?.previousViewportTop ?? Math.max(0, this.totalRows - height);
			const anchor = afterCanvasImage(painted?.previousLines ?? out, origin);
			this.canvas = { anchor, imageRows: anchor - origin, top: anchor, rows: [] };
		}
		// Premeasure bottom regions once so the transcript sees this frame's actual below-row count and preview budget.
		let aboveLines: ReadonlyArray<readonly string[]> = [];
		let editorRows: readonly string[] = [];
		let footerRows: readonly string[] = [];
		let currentBottomRows = 0;
		let covered = 0;
		if (!this.dockReleased) {
			// The footer publishes its height to the editor. A growing live band must not push a page into scrollback
			// for one frame before its body learns the new budget.
			const pageFooter = height === undefined ? undefined : this.bottomRegion.renderFooterStack(width);
			editorRows = editor.render(width, height === undefined ? 0 : this.canvas?.imageRows);
			footerRows = pageFooter ?? this.bottomRegion.renderFooterStack(width);
			aboveLines = this.bottomRegion.budgetAboveEditor(width, editorRows.length, footerRows.length);
			covered = editor.coveredRows?.() ?? 0;
			for (const lines of aboveLines) currentBottomRows += lines.length;
			currentBottomRows += editorRows.length + footerRows.length;
		}
		const belowRows = this.dockReleased ? 0 : currentBottomRows - covered + 1;
		const terminalRows = this.options.getTerminalRows?.();
		const previewBudget = this.dockReleased
			? 0
			: terminalRows !== undefined
				? Math.min(
						Math.floor(terminalRows / 3),
						Math.max(0, terminalRows - (height !== undefined ? (this.canvas?.imageRows ?? 0) : 0) - belowRows - 2),
					)
				: undefined;
		write(this.parts.banner.render(width));
		const regions = this.parts.chat.renderRegions?.(width, undefined, belowRows, previewBudget);
		let holds: Map<number, { rows: readonly string[]; fitsAt: number }> | undefined;
		if (regions !== undefined) {
			if (regions.rows > 0) {
				put("");
				holds = new Map();
				for (const piece of regions.pieces) {
					const at = row;
					const before = this.heldPieces?.get(at);
					if (before?.rows === piece && (sameWidth || width >= before.fitsAt)) {
						holds.set(at, before);
						row += piece.length;
						continue;
					}
					// A streaming reply's piece writes only the rows after those its panel vouches for, which are in place.
					const kept = sameWidth && before !== undefined ? keptRows(piece, before.rows) : 0;
					cut = kept > 0 && before?.fitsAt === Number.POSITIVE_INFINITY;
					row += kept;
					write(piece, kept);
					holds.set(at, { rows: piece, fitsAt: cut ? Number.POSITIVE_INFINITY : width });
				}
				put("");
			}
		} else {
			const chat = this.parts.chat.render(width);
			if (chat.length > 0) {
				put("");
				write(chat);
				put("");
			}
		}
		// A page that ends above the terminal's last row still has room below; only what does not fit there covers the chat.
		covered = Math.min(
			this.dockReleased ? 0 : (editor.coveredRows?.(row) ?? 0),
			Math.max(0, row + currentBottomRows - (terminalRows ?? 0)),
		);
		if (covered > 0) {
			row = Math.max(0, row - covered);
			this.under = { at: row, rows: out.slice(row, row + covered) };
		}
		const bottomStart = row;
		// The blank row after the chat is the first below it; what covers the chat takes that one first.
		const seen = { fromEnd: covered - 1, rows: (terminalRows ?? 0) - currentBottomRows };
		if (seen.rows > 0 && this.parts.threadHeader?.transcriptMoved?.(seen)) this.options.requestContentRender?.();
		if (!this.dockReleased) {
			for (const lines of aboveLines) write(lines);
			write(editorRows);
			write(footerRows);
		}
		this.heldPieces = holds;
		out.length = row;
		this.keptRowCount = Math.min(firstChanged < 0 ? row : firstChanged, previousLength);
		if (height !== undefined && this.canvas) return this.renderCanvas(this.canvas, bottomStart, height);
		if (this.canvas !== undefined) {
			// The covered rows still live in `out`, not in the frame Pi diffed. Reveal those rows on this frame.
			this.keptRowCount = Math.min(this.keptRowCount, this.canvas.top);
			this.canvas = undefined;
			this.bottomRows = row - bottomStart;
			this.totalRows = row;
			this.docked = docked;
		} else {
			this.noteBottomShrink(sameWidth, docked, row - bottomStart, row);
		}
		return out;
	}

	/**
	 * Keep native scrollback in place and show the real transcript tail that fits above the page. Appending the whole
	 * page after the transcript would scroll nearly a screenful away. On close the main screen can neither bring it
	 * back nor safely repaint above its previous viewport top: Pi would clear scrollback and replay the transcript.
	 * A separate frame leaves the transcript pieces in `out` intact, even as new output arrives behind the page.
	 */
	private renderCanvas(canvas: NonNullable<RegularRoot["canvas"]>, bottomStart: number, height: number): string[] {
		const out = this.out;
		const room = Math.max(0, height - canvas.imageRows - (out.length - bottomStart));
		const tail = Math.max(0, bottomStart - room);
		const top = Math.min(canvas.anchor, tail);
		// A resize can leave less transcript. Never let a later frame vouch for rows this page replaced.
		this.keptRowCount = Math.min(this.keptRowCount, top, canvas.top);
		for (let i = canvas.rows.length === 0 ? 0 : this.keptRowCount; i < top; i++) canvas.rows[i] = out[i] as string;
		let row = top;
		// A tool row often has blank separators on both sides. Keep its preceding conversation line rather
		// than spending the first row of the transcript sliver on the gap between them.
		const suffix = tail > top ? Math.min(bottomStart, afterCanvasImage(out, tail)) : tail;
		for (let i = tail; i < suffix; i++) canvas.rows[row++] = "";
		const leadingGap =
			room > 1 && tail > top && suffix === tail && out[tail] === "" && !isGraphicsRow(out[tail - 1] ?? "");
		if (leadingGap) canvas.rows[row++] = out[tail - 1] as string;
		for (let i = suffix + (leadingGap ? 1 : 0); i < out.length; i++) canvas.rows[row++] = out[i] as string;
		canvas.rows.length = row;
		canvas.top = top;
		this.bottomRows = row - bottomStart;
		this.totalRows = row;
		return canvas.rows;
	}

	/**
	 * A docked menu or card that gives rows back under a transcript taller than the terminal leaves them blank below
	 * the footer, because the main screen only redraws what changed and cannot scroll the transcript back down. A
	 * draft or a transcript that shrinks is left alone: only a surface opening, closing or changing height asks for the
	 * full repaint, so typing never pays for one.
	 */
	private noteBottomShrink(sameWidth: boolean, docked: boolean, bottomRows: number, totalRows: number): void {
		const shrank = bottomRows < this.bottomRows && totalRows < this.totalRows;
		const scrolled = this.totalRows > (this.options.getTerminalRows?.() ?? Number.POSITIVE_INFINITY);
		if (sameWidth && shrank && scrolled && (docked || this.docked)) this.options.requestFullRedraw?.();
		this.bottomRows = bottomRows;
		this.totalRows = totalRows;
		this.docked = docked;
	}

	releaseDock(): void {
		this.dockReleased = true;
	}

	invalidate(): void {
		this.heldWidth = -1;
		this.heldPieces = undefined;
		this.parts.banner.invalidate();
		this.parts.chat.invalidate();
		this.bottomRegion.invalidate();
	}
}

export function buildLayout(parts: LayoutParts, options: LayoutOptions = {}): Component {
	if (options.mode === "fullscreen") return buildFullscreenLayout(parts, options).root;
	return new RegularRoot(parts, options);
}

/**
 * Drop the regular screen's dock from the next frame. The main screen leaves its
 * last frame in scrollback, so without this the exit summary printed after it
 * sits below a dead composer, footer and double-tap hint. Fullscreen leaves the
 * alternate screen on exit and keeps its root; returns whether the root changed.
 */
export function releaseRegularDock(root: Component): boolean {
	if (!(root instanceof RegularRoot)) return false;
	root.releaseDock();
	return true;
}

/**
 * Bring a fullscreen transcript back to its live edge and follow new output
 * again. A submission is the operator asking for what comes next, so a view
 * they scrolled up to read earlier output returns to where the new turn
 * writes. The regular screen has no viewport to move, and new output alone
 * never moves one the operator scrolled.
 */
export function returnToLiveEdge(tui: TUI): void {
	if (tui instanceof TuiAltScreen) tui.scrollToBottom();
}

/**
 * Page the fullscreen transcript by a screenful, for an owner of the keyboard (a card, a
 * question box) that has no scrolling of its own to do. False on the regular screen, which
 * has no viewport, so the caller keeps its ordinary handling of the key.
 */
export function scrollTranscriptPage(tui: TUI, direction: -1 | 1): boolean {
	if (!(tui instanceof TuiAltScreen)) return false;
	tui.scrollBy(direction * Math.max(1, tui.terminal.rows - 3));
	return true;
}

/** Keep the nearest surviving text at the viewport when a preset changes row counts. */
export function preserveTranscriptScroll(view: ScrollView | undefined, width: number, mutation: () => void): void {
	if (!view || view.isFollowingEnd) {
		mutation();
		return;
	}
	// This places the view itself; a shift the re-laid document reports would move it a second time.
	try {
		keepTextInView(view, width, mutation);
	} finally {
		if (view instanceof TranscriptScrollView) view.dropHeldRows();
	}
}

function keepTextInView(view: ScrollView, width: number, mutation: () => void): void {
	const top = view.scrollTop;
	const before = view.render(width);
	mutation();
	const after = view.render(width);
	for (let row = top; row < Math.min(before.length, top + view.viewportHeight); row++) {
		const anchor = before[row];
		if (!anchor?.trim()) continue;
		let match = -1;
		for (let index = 0; index < after.length; index++) {
			if (after[index] === anchor && (match < 0 || Math.abs(index - row) < Math.abs(match - row))) match = index;
		}
		if (match >= 0) {
			view.updateLayout(after.length, view.viewportHeight, () => {});
			view.scrollTo(Math.max(0, match - (row - top)), { disableFollow: true });
			return;
		}
	}
	view.scrollTo(top, { disableFollow: true });
}
