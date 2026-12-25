// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { TUI, TuiMouseEvent, TuiMouseEventResult } from "../engine/tui.js";
import { FIRST_LIGHT_ROWS } from "./theme/first-light.js";
import type { StoneAsk } from "./theme/stone.js";

/**
 * The dock: the composer's own slot, where every modal surface now lives.
 *
 * A picker, a settings inspector or a permission card used to float over the
 * transcript through the engine's overlay compositor, anchored at the center
 * or a corner, covering whatever was there and stealing the rows from mouse
 * selection. The engine still keeps one overlay per frame so focus and input
 * routing are unchanged, but that overlay paints nothing: the frame registers
 * here and the composer draws it in normal flow between its rails, the way a
 * slash autocomplete already draws. The transcript stays where it was, keeps
 * its scrollback, and stays selectable.
 */

/** What the composer knows and a title may use: the columns the rail has and who is asking. */
export interface DockTitleContext {
	room: number;
	actor: string;
}

export interface DockFrame {
	/** Body rows fitted to `bodyRows`, each exactly `contentWidth` wide. */
	renderDockBody(contentWidth: number, bodyRows: number): string[];
	dockTitle(context?: DockTitleContext): string;
	dockHint(width: number): string | undefined;
	dockTone(): import("./theme/index.js").PancodeToken | undefined;
	/** A decision needs the operator's answer, rather than an ordinary open menu. */
	dockAwaitingInput?(): boolean;
	/** That decision for the footer: who wants what, and the keys that answer it now. */
	dockAsk?(): StoneAsk | null;
	/** The body asked for more than the shared height, such as a run detail the operator opened; it takes up to `dockGrowthRows`. */
	dockWantsGrowth?(): boolean;
	/** Cells the rail has for this frame's keys; told before the body renders so the body can carry what the rail drops. */
	setRailRoom?(cells: number): void;
	/** Body rows currently displayed on screen (may be smaller than target `bodyRows` during canvas opening animation). */
	setDisplayedBodyRows?(rows: number): void;
	/** Forward a translated pointer event inside the docked body to a mouse-aware child. */
	handleDockMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
	invalidate(): void;
}

/** Unified dock size tier from the TUI layout table (#56). */
export type DockSizeTier = "full" | "half" | "small";

export interface DockEntry {
	frame: DockFrame;
	hidden: boolean;
	order: number;
	/**
	 * Keep the composer's draft editable inside the same rails, beneath the body.
	 * The permission card does, because a steer typed while a call is parked is
	 * what the CONFIRM rail exists for.
	 */
	keepComposer: boolean;
	/**
	 * The surface sizes itself to its content between the compact floor and
	 * `dockGrowthRows`, instead of always taking `dockBodyRows`. Opt-in, so no
	 * other menu changes height.
	 */
	adaptive?: boolean;
	/** Unified size tier (`full` / `half` / `small`) when declared by the opener. */
	size?: DockSizeTier;
	/** The most body rows this surface has needed in its current layout, which is the height it keeps. */
	rowsUsed?: number;
	/** The width, row budget and tier `rowsUsed` was measured in; a change starts the count again. */
	rowsUsedLayout?: string;
	/** An approval owns the editor: the rails take the attention tone until it resolves. */
	approval?: boolean;
	/** The body states the run's lifecycle itself, so no live-work line joins it (the interview). */
	ownsStatus?: boolean;
	/** Stable surface marker id when mounted through `showPancodeOverlayFrame`. */
	markerId?: string;
	/** A page uses the whole editor viewport even when its contents are short. */
	canvas?: boolean;
	/** A decision island draws its own frame and its own wait, so the dock adds no rule above it. */
	island?: boolean;
}

/** The input box at rest: one line between two rules. */
export const MIN_EDITOR_ROWS = 3;
/** The footer's rows until the operator opens it. */
export const FOOTER_ROWS = 3;
/** The most lines of a draft the composer shows; a longer one scrolls inside them. */
export const MAX_DRAFT_ROWS = 6;

/** Every open menu shares this body height while the terminal has room. */
export const DOCK_BODY_ROWS_MAX = 16;
/** The header, the row under it, and a dock's own band and keys, beside the live footer. */
const DOCK_RESERVED_ROWS = FIRST_LIGHT_ROWS + 3;
const DOCK_BODY_ROWS_MIN = 3;
const DEFAULT_TERMINAL_ROWS = 24;
/** Height breakpoint thresholds matching the unified TUI layout table (#56). */
export const DOCK_H3_ROWS = 30;
export const DOCK_H2_ROWS = 20;
const DOCK_HALF_H2_MAX = 12;
const DOCK_SMALL_H3_MAX = 10;
const DOCK_SMALL_H2_MAX = 6;

const registries = new WeakMap<object, DockEntry[]>();
const footerHeights = new WeakMap<object, number>();
const growthFloors = new WeakMap<object, { markerId: string; rows: number }>();
let orderCounter = 0;

function entriesFor(tui: object): DockEntry[] {
	let entries = registries.get(tui);
	if (!entries) {
		entries = [];
		registries.set(tui, entries);
	}
	return entries;
}

export function dockMount(
	tui: object,
	frame: DockFrame,
	keepComposer: boolean,
	adaptive = false,
	approval = false,
	ownsStatus = false,
	markerId?: string,
	island = false,
	canvas = false,
	size?: DockSizeTier,
): DockEntry {
	const entry: DockEntry = {
		frame,
		hidden: false,
		order: ++orderCounter,
		keepComposer,
		...(adaptive ? { adaptive } : {}),
		...(approval ? { approval } : {}),
		...(ownsStatus ? { ownsStatus } : {}),
		...(markerId ? { markerId } : {}),
		...(island ? { island } : {}),
		...(canvas ? { canvas } : {}),
		...(size !== undefined ? { size } : {}),
	};
	entriesFor(tui).push(entry);
	return entry;
}

export function dockRaise(tui: object, entry: DockEntry): void {
	if (entriesFor(tui).includes(entry)) entry.order = ++orderCounter;
}

export function dockUnmount(tui: object, entry: DockEntry): void {
	const entries = entriesFor(tui);
	const index = entries.indexOf(entry);
	if (index !== -1) entries.splice(index, 1);
	if (entry.markerId !== undefined && growthFloors.get(tui)?.markerId === entry.markerId) {
		growthFloors.delete(tui);
	}
}

/**
 * Raise the growth ceiling for the active `markerId` dock entry (for example, a
 * settings submenu showing a QR code that cannot be clipped), up to `decisionRows`.
 */
export function setDockGrowthFloor(tui: object, markerId: string, rows: number | null): void {
	if (rows === null || !Number.isFinite(rows) || rows <= 0) {
		if (growthFloors.get(tui)?.markerId === markerId) growthFloors.delete(tui);
		return;
	}
	growthFloors.set(tui, { markerId, rows: Math.ceil(rows) });
}

/** The frame the composer draws: the most recently shown or raised one that is not hidden. */
export function dockTop(tui: object): DockEntry | null {
	const entries = registries.get(tui);
	if (!entries || entries.length === 0) return null;
	let top: DockEntry | null = null;
	for (const entry of entries) {
		if (entry.hidden) continue;
		if (top === null || entry.order > top.order) top = entry;
	}
	return top;
}

function terminalRows(tui: object): number {
	const rows = (tui as Partial<Pick<TUI, "terminal">>).terminal?.rows;
	return typeof rows === "number" && Number.isFinite(rows) && rows > 0 ? Math.floor(rows) : DEFAULT_TERMINAL_ROWS;
}

/** A page fills the remaining space, down to one body row on a short terminal. */
export function dockCanvasRows(tui: object): number {
	return Math.max(1, terminalRows(tui) - DOCK_RESERVED_ROWS - dockFooterRows(tui));
}

/** Body rows the dock draws on this terminal. */
export function dockBodyRows(tui: object): number {
	return Math.max(DOCK_BODY_ROWS_MIN, Math.min(DOCK_BODY_ROWS_MAX, dockCanvasRows(tui)));
}

/** Rows an adaptive surface keeps when its content is small, so one or two options never leave a tall empty dock. */
const DOCK_COMPACT_ROWS = 6;

/**
 * Body rows a docked decision (an approval) may spend: every row the two rails, the footer and a sliver of transcript
 * leave, with no shared ceiling, so a long plan never pushes the choices out of the window (7.4).
 */
export function decisionRows(tui: object): number {
	return Math.max(DOCK_BODY_ROWS_MIN, dockCanvasRows(tui));
}

function resolveRowBudget(source: object | number): { rows: number; canvas: number } {
	if (typeof source === "number") {
		const rows = Number.isFinite(source) && source > 0 ? Math.floor(source) : DEFAULT_TERMINAL_ROWS;
		return { rows, canvas: Math.max(1, rows - DOCK_RESERVED_ROWS - 2) };
	}
	return { rows: terminalRows(source), canvas: dockCanvasRows(source) };
}

/**
 * Maximum body rows for a unified dock size tier (`full` / `half` / `small`) at
 * the terminal's current height breakpoint (`H3 >= 30`, `H2 = 20-29`, `H1 < 20`).
 */
export function dockTierRows(source: object | number, size: DockSizeTier): number {
	const { rows, canvas } = resolveRowBudget(source);
	if (size === "full") return canvas;
	if (rows < DOCK_H2_ROWS) return Math.max(DOCK_BODY_ROWS_MIN, canvas);
	if (size === "half") {
		return rows >= DOCK_H3_ROWS
			? Math.min(canvas, Math.max(DOCK_BODY_ROWS_MAX, Math.floor(rows * 0.5)))
			: Math.min(DOCK_HALF_H2_MAX, canvas);
	}
	return rows >= DOCK_H3_ROWS
		? Math.min(DOCK_SMALL_H3_MAX, Math.floor(rows * 0.35), canvas)
		: Math.min(DOCK_SMALL_H2_MAX, canvas);
}

/**
 * The most rows an adaptive surface may take: half the terminal when that is
 * more than the shared budget, never more than the terminal can hold, and never
 * less than what every other menu already gets. A decision the operator has to
 * read before answering (`fill`, the interview) takes every row the rails, the
 * footer and a sliver of transcript leave, so its question is not read three
 * lines at a time in a quarter-screen pane under an auto-pick timer.
 */
export function dockGrowthRows(tui: object, fill = false): number {
	const top = dockTop(tui);
	const available = decisionRows(tui);
	if (fill) return Math.max(dockBodyRows(tui), available);
	const floor = growthFloors.get(tui);
	const extra = floor && top?.markerId === floor.markerId ? Math.min(floor.rows, available) : 0;
	if (top?.size !== undefined) {
		return Math.max(dockTierRows(tui, top.size), extra);
	}
	const rows = terminalRows(tui);
	const shared = dockBodyRows(tui);
	const half = Math.min(Math.floor(rows / 2), available);
	return Math.max(shared, half, extra);
}

/** An adaptive body's height for `wanted` content rows. */
export function dockAdaptiveRows(tui: object, wanted: number, fill = false): number {
	const ceiling = dockGrowthRows(tui, fill);
	const minFloor = dockTop(tui)?.size === "small" ? DOCK_BODY_ROWS_MIN : DOCK_COMPACT_ROWS;
	return Math.max(Math.min(minFloor, ceiling), Math.min(ceiling, Math.floor(wanted)));
}

/** Height of the footer below the editor. */
export function dockFooterRows(tui: object): number {
	return footerHeights.get(tui) ?? 2;
}

export function setDockFooterRows(tui: object, rows: number): boolean {
	const height = Math.max(0, Math.floor(rows));
	if (footerHeights.get(tui) === height) return false;
	footerHeights.set(tui, height);
	return true;
}

/**
 * The terminal height a body that lays itself out from the screen should use:
 * the dock's rows plus the two rails, so a body that subtracts its frame rows
 * lands exactly on the dock budget.
 */
export function dockViewportRows(tui: object): number {
	return dockBodyRows(tui) + 2;
}
