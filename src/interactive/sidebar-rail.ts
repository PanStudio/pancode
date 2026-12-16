// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * PanTerm's Threads/Agents side rail (Sidebar C).
 *
 * Renders the operator's threads, their member sessions and one agents tree (this session's creation tree with each
 * worker run under the session that dispatched it, then every other session on the machine, dimmed) beside the
 * transcript from the navigation snapshot alone; rendering never opens a store. Each thread or agent is two rows: a
 * still one-cell mark and the bold title, then a quiet subtitle. Starts collapsed unless the caller says otherwise, and expand/collapse works through
 * the `»` and `«` controls and the `pancode.sidebar.toggle` keyboard action. Focused (keys spec row F), Up and Down
 * walk the same targets a click reaches, Enter runs the click's action and Esc backs out one layer. A right press on
 * a row opens its menu as a popup inside the rail; the pointer and the keyboard share one selection band.
 */

import { homedir } from "node:os";
import { terminalHost } from "../core/terminal-host.js";
import type { TurnSurfaceState } from "../core/views/surface-state.js";
import type { Component, TuiMode, TuiMouseEvent, TuiMouseEventResult } from "../engine/tui.js";
import { MouseRegion, matchesKey, truncateToWidth, visibleWidth } from "../engine/tui.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { createFolderRail, type FolderHit, type FolderRail } from "./folder-rail.js";
import type { FolderSourceFactory } from "./folder-rail-actions.js";
import type { FolderTree } from "./folder-rail-tree.js";
import {
	type HomeRailAction,
	type HomeRailSnapshot,
	type HomeRailSource,
	type HomeRailSourceFactory,
	type HomeRowMenuItem,
	homeEntryKey,
	homeEntrySubtitle,
	sameCanonicalDir,
} from "./home-rail-actions.js";
import type { RailFocusHint, RailFocusOwner } from "./keyboard-owner.js";
import type { SidebarActionResult, SidebarNavController } from "./sidebar-nav.js";
import {
	goalMark,
	goalSubtitle,
	type SidebarAgentItem,
	type SidebarGoalItem,
	type SidebarMenuAction,
	type SidebarMenuItem,
	type SidebarNavSnapshot,
} from "./sidebar-nav-model.js";
import { clipPlain, clipTail, railBand, railPopup, splitPlain } from "./sidebar-popup.js";
import { GLYPH, padAnsi, pancodeTheme, RAIL_GLYPH, RAIL_MARKS } from "./theme/index.js";
import { skinEpoch } from "./theme/tokens.js";

/** Width of the collapsed rail stub (toggle target + vertical border). */
const COLLAPSED_RAIL_WIDTH = 3;
/** Minimum expanded rail width when the terminal has room. */
const EXPANDED_RAIL_MIN_WIDTH = 18;
/** Maximum default expanded rail width; dragged widths may grow past it while keeping the main column floor (#46). */
const EXPANDED_RAIL_MAX_WIDTH = 28;
/** Minimum columns reserved for the main column before the rail may expand beside transcripts and boards (W3 floor). */
const MIN_EXPANDED_MAIN_COLUMN_WIDTH = 72;
/** Minimum terminal columns required to render the rail expanded without cramping the main column. */
const MIN_EXPANDED_RAIL_TERMINAL_WIDTH = EXPANDED_RAIL_MIN_WIDTH + MIN_EXPANDED_MAIN_COLUMN_WIDTH;
/** What expanding the rail reports when the terminal is too narrow for it. */
const RAIL_TOO_NARROW: SidebarActionResult = {
	kind: "workspace",
	outcome: {
		status: "blocked",
		reason: `Widen the terminal to at least ${MIN_EXPANDED_RAIL_TERMINAL_WIDTH} columns to expand the side rail.`,
	},
};
/** Minimum total columns required before the rail renders at all. */
export const MIN_SIDEBAR_RAIL_TERMINAL_WIDTH = 30;
/** The footer: a blank row, `new … menu`, the rule and `«`. */
const FOOTER_ROWS = 4;
/** Below this many rows the expanded rail drops its footer. */
const MIN_FOOTER_HEIGHT = 10;
/** The agents tree indents two columns a level up to this depth, so a deep row keeps room for its title. */
const MAX_AGENT_INDENT = 3;

/**
 * Whether this session draws the Projects/Fleet side rail: the fullscreen transcript in PanTerm. Plain terminals,
 * herdr and other multiplexers, editor terminals, and regular/inline mode never do.
 */
export function isSidebarRailEligible(
	mode: TuiMode,
	env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
	return mode === "fullscreen" && terminalHost(env).panterm !== null;
}

/** The PC Menu key as xterm (`CSI 29 ~`) and the kitty keyboard protocol report it. */
const MENU_KEYS: ReadonlySet<string> = new Set(["\x1b[29~", "\x1b[57363u"]);

type SidebarRailMenuTarget =
	| { readonly kind: "run" | "goal" | "member" | "agent" | "home"; readonly id: string }
	| { readonly kind: "rail" };

type RailAction = SidebarMenuAction | HomeRailAction;
type RailMenuItem = SidebarMenuItem | HomeRowMenuItem;

interface SidebarRailOptions {
	/** Initial visibility; defaults to collapsed (`false`) when omitted. */
	readonly initialExpanded?: boolean;
	/** Remembered expanded width in columns, or omitted to use the default width (#46). */
	readonly initialWidth?: number;
	/** Called when the operator finishes dragging the rail edge or resets to the default (`null`, #46). */
	readonly onWidthChosen?: (width: number | null) => void;
	/** Optional initial view; defaults to HOME in the home session (when available) and THREADS in a project session. */
	readonly initialView?: SidebarRailView;
	readonly getNav: () => SidebarNavController;
	/** True while the rail may accept mouse clicks or direct expand/collapse toggles (never over modals, search, or open leader menu). */
	readonly canInteract: () => boolean;
	/**
	 * True while committing the rail toggle from an active `Ctrl+G` leader selection is allowed.
	 * Retains all modal/search/overlay/arcade guards while permitting the in-flight leader commit
	 * before `leaderKeys` clears `pending`. Defaults to `canInteract`.
	 */
	readonly canToggleFromLeader?: () => boolean;
	/** Lightweight count of fleet runs needing operator attention while collapsed, avoiding disk/IPC work. */
	readonly getAttentionCount?: () => number;
	/** This process's own turn, which the current thread's mark follows as the thread header's does. */
	readonly turnState?: () => TurnSurfaceState;
	readonly getTerminalColumns?: () => number;
	readonly getViewportRows?: () => number;
	readonly requestRender: () => void;
	readonly onActionOutcome?: (outcome: SidebarActionResult) => void;
	readonly onError?: (message: string) => void;
	readonly onExpandedChange?: (expanded: boolean) => void;
	/** The rail took or gave back the keyboard, or its selection moved: what the footer names has changed. */
	readonly onFocusChange?: () => void;
	/** The HOME view source; when omitted, falls back to `folders.home`. Absent both, the rail omits HOME. */
	readonly home?: HomeRailSourceFactory;
	/**
	 * The FOLDERS view's tree and folder menu, built the first time the view shows so a session that never opens it
	 * reads no directory. `changed` repaints the rail when a listing lands. Absent: the rail shows THREADS only.
	 */
	readonly folders?: FolderSourceFactory;
}

type SidebarRailView = "home" | "threads" | "folders";

export interface SidebarRail extends RailFocusOwner {
	readonly component: Component;
	isExpanded(): boolean;
	setExpanded(expanded: boolean): void;
	activeView(): SidebarRailView;
	setView(view: SidebarRailView): void;
	toggle(options?: { readonly fromLeader?: boolean }): boolean;
	/** Currently visible width in columns (`0` when disposed or hidden at narrow terminal widths). */
	renderedWidth(): number;
	openMenu(): SidebarRailMenuTarget | null;
	closeMenu(): void;
	snapshot(): SidebarNavSnapshot | null;
	refresh(): Promise<SidebarNavSnapshot | null>;
	scheduleRefresh(history?: boolean): void;
	/** Show the rail on FOLDERS with `folder` selected; false when the rail has no FOLDERS view. */
	revealFolder(folder: string): boolean;
	/**
	 * Every raw terminal report: pointer motion past the rail's right edge ends its hover, since the layout offers the
	 * rail only the events inside it. A button press past that edge also closes the rail's menus and gives the keyboard
	 * back, so one click in the chat returns to the composer (#44).
	 */
	trackPointer(data: string): void;
	/**
	 * Capture the current focus epoch so an async opener can release this focus
	 * only if the rail has not been blurred, re-focused, or disposed since.
	 */
	captureFocusRelease(): (() => void) | null;
	dispose(): void;
}

type RailHitTarget =
	| { readonly kind: "toggle"; readonly y: number; readonly startX: number; readonly endX: number }
	| {
			readonly kind: "action";
			readonly y: number;
			readonly startX: number;
			readonly endX: number;
			readonly action: RailAction;
			/** A row of the open popup. */
			readonly menu?: true;
			/** Disabled popup entry note (`label: reason`), shown on the footer hint line. */
			readonly disabled?: string;
	  }
	| {
			readonly kind: "menu-trigger";
			readonly y: number;
			readonly startX: number;
			readonly endX: number;
			readonly target: SidebarRailMenuTarget;
	  }
	| {
			readonly kind: "row-context";
			readonly y: number;
			readonly startX: number;
			readonly endX: number;
			readonly target: SidebarRailMenuTarget;
	  }
	| {
			readonly kind: "view";
			readonly y: number;
			readonly startX: number;
			readonly endX: number;
			readonly view: SidebarRailView;
	  }
	| { readonly kind: "plus"; readonly y: number; readonly startX: number; readonly endX: number }
	| {
			readonly kind: "folder";
			readonly y: number;
			readonly startX: number;
			readonly endX: number;
			readonly hit: FolderHit;
	  };

/** A worker row's popup is keyed by its run, the same key the run inspector it carries uses. */
function agentTarget(agent: SidebarAgentItem): SidebarRailMenuTarget {
	return agent.runId !== undefined ? { kind: "run", id: agent.runId } : { kind: "agent", id: agent.address };
}

function sameMenuTarget(a: SidebarRailMenuTarget | null, b: SidebarRailMenuTarget): boolean {
	if (a === null || a.kind !== b.kind) return false;
	if (a.kind === "rail" || b.kind === "rail") return true;
	return a.id === b.id;
}

function menuTargetKey(target: SidebarRailMenuTarget | null): string {
	if (target === null) return "none";
	if (target.kind === "rail") return "rail";
	return `${target.kind}:${target.id}`;
}

function canExpandAtWidth(columns: number | undefined): boolean {
	return (
		columns === undefined || !Number.isFinite(columns) || columns <= 0 || columns >= MIN_EXPANDED_RAIL_TERMINAL_WIDTH
	);
}

function computeExpandedWidth(columns: number): number {
	const safeCols = Math.max(MIN_EXPANDED_RAIL_TERMINAL_WIDTH, Math.floor(columns));
	const preferred = Math.max(EXPANDED_RAIL_MIN_WIDTH, Math.min(EXPANDED_RAIL_MAX_WIDTH, Math.floor(safeCols * 0.25)));
	const maxAllowed = Math.max(COLLAPSED_RAIL_WIDTH, safeCols - MIN_EXPANDED_MAIN_COLUMN_WIDTH);
	return Math.min(preferred, maxAllowed);
}

function resolveRailWidth(
	availableWidth: number,
	expanded: boolean,
	terminalColumns: number | undefined,
	chosen: number | null,
): number {
	const safeAvailable = Math.max(0, Math.floor(availableWidth));
	if (safeAvailable < COLLAPSED_RAIL_WIDTH) return 0;
	const hasTerminalCols = terminalColumns !== undefined && Number.isFinite(terminalColumns) && terminalColumns > 0;
	if (hasTerminalCols && terminalColumns < MIN_SIDEBAR_RAIL_TERMINAL_WIDTH) return 0;
	if (!expanded) return COLLAPSED_RAIL_WIDTH;
	if (chosen !== null && Number.isFinite(chosen)) {
		const cols = hasTerminalCols ? Math.floor(terminalColumns) : safeAvailable;
		if (cols < MIN_EXPANDED_RAIL_TERMINAL_WIDTH) return COLLAPSED_RAIL_WIDTH;
		const maxAllowed = cols - MIN_EXPANDED_MAIN_COLUMN_WIDTH;
		const clamped = Math.max(EXPANDED_RAIL_MIN_WIDTH, Math.min(Math.floor(chosen), maxAllowed));
		return Math.min(safeAvailable, clamped);
	}
	if (hasTerminalCols) {
		if (terminalColumns < MIN_EXPANDED_RAIL_TERMINAL_WIDTH) return COLLAPSED_RAIL_WIDTH;
		return Math.min(safeAvailable, Math.max(COLLAPSED_RAIL_WIDTH, computeExpandedWidth(terminalColumns)));
	}
	if (safeAvailable < EXPANDED_RAIL_MIN_WIDTH) return COLLAPSED_RAIL_WIDTH;
	if (safeAvailable <= EXPANDED_RAIL_MAX_WIDTH) return safeAvailable;
	if (safeAvailable < MIN_EXPANDED_RAIL_TERMINAL_WIDTH) return COLLAPSED_RAIL_WIDTH;
	return Math.min(safeAvailable, Math.max(COLLAPSED_RAIL_WIDTH, computeExpandedWidth(safeAvailable)));
}

/** One rail row: `content` fitted to the inner width, on the selection band when `banded`, then the border cell. */
function frameRow(content: string, innerWidth: number, border: string, banded = false): string {
	const clipped =
		visibleWidth(content) > innerWidth ? truncateToWidth(content, innerWidth, GLYPH.ellipsis, false) : content;
	return `${banded ? railBand(clipped, innerWidth) : padAnsi(clipped, innerWidth)}${border}`;
}

/** `left` with `right` flush against the row's end when both fit, else `left` alone. */
function withRight(left: string, right: string, innerWidth: number): string {
	const gap = innerWidth - visibleWidth(left) - visibleWidth(right);
	return gap >= 1 ? `${left}${" ".repeat(gap)}${right}` : left;
}

/** A four-cell bar for a known denominator. */
function meter(steps: { readonly done: number; readonly total: number }): string {
	const filled = Math.max(0, Math.min(4, Math.floor((4 * steps.done) / Math.max(1, steps.total))));
	return `${GLYPH.meterFull.repeat(filled)}${GLYPH.meterEmpty.repeat(4 - filled)}`;
}

/** Deterministic key for a rail action, avoiding per-row `JSON.stringify` allocations. */
function railActionKey(action: RailAction): string {
	switch (action.kind) {
		case "home-activate":
			return `ha:${action.key}`;
		case "home-menu":
			return `hm:${action.op}:${action.key}`;
		case "inspect-run":
			return `ir:${action.runId}`;
		case "resume-thread":
			return `rt:${action.sessionId}`;
		case "open-settings":
			return `os:${action.area ?? ""}`;
		case "open-goal":
			return `og:${action.threadId}`;
		case "toggle-goal":
			return `tg:${action.threadId}`;
		case "goal-filter":
			return `gf:${action.scope}`;
		case "goal-section":
			return `gs:${action.section}`;
		case "goal-edit":
			return `ge:${action.member.sessionId}:${action.member.threadId}:${action.edit}`;
		case "goal-move":
			return `gm:${action.member.sessionId}:${action.member.threadId}`;
		case "goal-continue":
			return `gc:${action.member.sessionId}:${action.member.threadId}`;
		case "goal-link":
			return `gl:${action.member.sessionId}:${action.member.threadId}:${action.link}`;
		case "goal-unlink":
			return `gu:${action.member.sessionId}:${action.member.threadId}:${action.link}`;
		case "stop-session":
			return `ss:${action.sessionId}`;
		case "agent":
			return `ag:${action.op}:${action.address}`;
	}
}

/** The selection key of a hit Up and Down can stop on, or null for one they pass over. */
function stopKey(hit: RailHitTarget): string | null {
	if (hit.kind === "toggle" || hit.kind === "plus") return hit.kind;
	if (hit.kind === "menu-trigger") return `menu:${menuTargetKey(hit.target)}`;
	return hit.kind === "action" ? railActionKey(hit.action) : null;
}

/** The stub: an amber `!n` on top while something waits on the operator, `»` at the bottom; any row expands. */
function renderCollapsedRail(
	width: number,
	height: number,
	attentionCount: number,
): { lines: string[]; hits: RailHitTarget[] } {
	const theme = pancodeTheme();
	const border = theme.fg("border", GLYPH.rail);
	const innerWidth = Math.max(1, width - 1);
	// A count past 9 reads `!+` in the stub's two cells.
	const waiting = attentionCount > 0 ? theme.fg("warning", `!${attentionCount > 9 ? "+" : attentionCount}`) : "";
	const lines: string[] = [];
	const hits: RailHitTarget[] = [];
	for (let y = 0; y < height; y += 1) {
		const mark = y === height - 1 ? theme.fg("commandHint", RAIL_GLYPH.expand) : y === 0 ? waiting : "";
		lines.push(frameRow(mark, innerWidth, border));
		hits.push({ kind: "toggle", y, startX: 0, endX: width });
	}
	return { lines, hits };
}

/** Row 0: clickable view switcher (`home | threads | folders` when all three exist), active view bold; then a blank row. */
function renderHeader(
	innerWidth: number,
	border: string,
	views: readonly SidebarRailView[],
	active: SidebarRailView,
	hovered: SidebarRailView | null,
	lines: string[],
	hits: RailHitTarget[],
): void {
	const theme = pancodeTheme();
	const paint = (id: SidebarRailView, text: string): string =>
		id === active
			? theme.style("sectionHeading", text, { bold: true })
			: id === hovered
				? theme.fg("commandHint", text)
				: theme.fg("annotation", text);
	if (views.length <= 1) {
		lines.push(frameRow(paint(active, active), innerWidth, border));
	} else if (views.length === 2 && views[0] === "threads" && views[1] === "folders") {
		hits.push({ kind: "view", y: 0, startX: 0, endX: "threads".length, view: "threads" });
		if (innerWidth - "threads".length - ("folders".length + 1) >= 1) {
			hits.push({ kind: "view", y: 0, startX: innerWidth - 1 - "folders".length, endX: innerWidth, view: "folders" });
		}
		lines.push(
			frameRow(withRight(paint("threads", "threads"), `${paint("folders", "folders")} `, innerWidth), innerWidth, border),
		);
	} else {
		const compact = innerWidth < 20;
		const sep = innerWidth >= 24 ? " | " : "|";
		const labelFor = (id: SidebarRailView): string =>
			!compact ? id : id === "home" ? "home" : id === "threads" ? "thrd" : "fldr";
		const parts: string[] = [];
		let x = 0;
		for (let i = 0; i < views.length; i += 1) {
			const id = views[i] as SidebarRailView;
			if (i > 0) {
				parts.push(theme.fg("border", sep));
				x += sep.length;
			}
			const text = labelFor(id);
			if (x < innerWidth)
				hits.push({ kind: "view", y: 0, startX: x, endX: Math.min(innerWidth, x + text.length), view: id });
			parts.push(paint(id, text));
			x += text.length;
		}
		lines.push(frameRow(parts.join(""), innerWidth, border));
	}
	lines.push(frameRow("", innerWidth, border));
}

/** A blank row, `new` and `menu`, the rule, and `«` bottom right; a control on the band when `band` names it. */
function renderFooter(
	innerWidth: number,
	border: string,
	band: string | null,
	lines: string[],
	hits: RailHitTarget[],
): void {
	const theme = pancodeTheme();
	const word = (key: string, text: string): string =>
		key === band
			? railBand(theme.style("selectedOption", text, { bold: true }), visibleWidth(text))
			: theme.fg("commandHint", text);
	lines.push(frameRow("", innerWidth, border));
	const y = lines.length;
	hits.push({ kind: "plus", y, startX: 0, endX: 4 });
	hits.push({ kind: "menu-trigger", y, startX: innerWidth - 5, endX: innerWidth, target: { kind: "rail" } });
	lines.push(frameRow(withRight(word("plus", "new"), `${word("menu:rail", "menu")} `, innerWidth), innerWidth, border));
	lines.push(`${theme.fg("border", GLYPH.rule.repeat(innerWidth))}${border}`);
	hits.push({ kind: "toggle", y: lines.length, startX: innerWidth - 3, endX: innerWidth });
	lines.push(frameRow(withRight("", `${word("toggle", RAIL_GLYPH.collapse)} `, innerWidth), innerWidth, border));
}

/**
 * A row's menu as a popup in the rail's own rows within `[minRow, limit)`. Placed inline below the row when it fits;
 * otherwise anchored to `limit` so the bottom border and entries stay visible instead of clipping off.
 */
function renderPopupRows(
	items: ReadonlyArray<RailMenuItem>,
	innerWidth: number,
	border: string,
	band: string | null,
	minRow: number,
	limit: number,
	lines: string[],
	hits: RailHitTarget[],
	anchorY?: number,
): void {
	const at = items.findIndex((item) => railActionKey(item.action) === band);
	const box = railPopup(items, at >= 0 ? at : items.findIndex((item) => item.enabled), innerWidth);
	const preferred = anchorY !== undefined ? anchorY + 1 : lines.length;
	const start = preferred + box.length <= limit ? preferred : Math.max(minRow, limit - box.length);
	const end = Math.min(limit, start + box.length);
	if (start < lines.length) {
		for (let i = hits.length - 1; i >= 0; i -= 1) {
			const hit = hits[i];
			if (hit && hit.y >= start && hit.y < end) hits.splice(i, 1);
		}
	}
	for (let row = 0; row < box.length; row += 1) {
		const y = start + row;
		if (y >= limit) return;
		const item = items[row - 1];
		if (row > 0 && item !== undefined)
			hits.push({
				kind: "action",
				y,
				startX: 0,
				endX: innerWidth,
				action: item.action,
				menu: true,
				...(!item.enabled ? { disabled: `${item.label}: ${item.disabledReason ?? "unavailable"}` } : {}),
			});
		lines[y] = `${box[row] as string}${border}`;
	}
}

/** What a frame of the expanded rail is drawn from. */
interface RailFrame {
	readonly width: number;
	readonly height: number;
	readonly snapshot: SidebarNavSnapshot | null;
	readonly openMenu: SidebarRailMenuTarget | null;
	/** The selection key drawn on the band. */
	readonly band: string | null;
	readonly views: readonly SidebarRailView[];
	readonly hoverView: SidebarRailView | null;
	/** Right-edge border tone: `accent` while hovered or dragging to resize (#46). */
	readonly edge: "border" | "accent";
}

interface ScrollableRenderResult {
	lines: string[];
	hits: RailHitTarget[];
	scrollTop: number;
	totalLines: number;
	bodyHeight: number;
	allBodyHits: RailHitTarget[];
}

interface ScrollableWindow {
	readonly headerRows: number;
	readonly hasFooter: boolean;
	readonly footerStart: number;
	readonly railRows: number;
	readonly bodyLimit: number;
	readonly bodyHeight: number;
	readonly clampedScroll: number;
	readonly visibleEnd: number;
}

function scrollableWindow(frame: RailFrame, totalLines: number, scrollTop: number): ScrollableWindow {
	const headerRows = 2;
	const hasFooter = frame.height >= MIN_FOOTER_HEIGHT;
	const footerStart = frame.height - (hasFooter ? FOOTER_ROWS : 0);
	const railRows = railMenuRows(frame);
	const bodyLimit = Math.max(headerRows, footerStart - railRows);
	const bodyHeight = Math.max(0, bodyLimit - headerRows);
	const clampedScroll = Math.max(0, Math.min(scrollTop, Math.max(0, totalLines - bodyHeight)));
	return {
		headerRows,
		hasFooter,
		footerStart,
		railRows,
		bodyLimit,
		bodyHeight,
		clampedScroll,
		visibleEnd: clampedScroll + bodyHeight,
	};
}

/** Shared scrollable frame assembly for HOME and THREADS: header, visible body slice, row popup, rail menu, and footer. */
function finishScrollableRail(
	frame: RailFrame,
	view: "home" | "threads",
	win: ScrollableWindow,
	totalLines: number,
	visibleLines: readonly (string | undefined)[],
	bodyHits: RailHitTarget[],
	openRowPopup: { readonly anchorVirtualY: number; readonly items: ReadonlyArray<RailMenuItem> } | null,
): ScrollableRenderResult {
	const border = pancodeTheme().fg(frame.edge, GLYPH.rail);
	const innerWidth = Math.max(1, frame.width - 1);
	const lines: string[] = [];
	const hits: RailHitTarget[] = [];
	renderHeader(innerWidth, border, frame.views, view, frame.hoverView, lines, hits);
	const emptyRow = frameRow("", innerWidth, border);
	for (let i = 0; i < win.bodyHeight; i += 1) {
		lines.push(visibleLines[i] ?? emptyRow);
	}
	for (const hit of bodyHits) {
		const visibleY = hit.y - win.clampedScroll;
		if (visibleY >= 0 && visibleY < win.bodyHeight) hits.push({ ...hit, y: win.headerRows + visibleY });
	}
	if (openRowPopup !== null) {
		const visibleAnchor = Math.max(
			win.headerRows,
			Math.min(win.bodyLimit - 1, win.headerRows + openRowPopup.anchorVirtualY - win.clampedScroll),
		);
		renderPopupRows(
			openRowPopup.items,
			innerWidth,
			border,
			frame.band,
			win.headerRows,
			win.bodyLimit,
			lines,
			hits,
			visibleAnchor,
		);
	}
	if (win.railRows > 0) {
		renderPopupRows(
			frame.snapshot?.appActions ?? [],
			innerWidth,
			border,
			frame.band,
			win.headerRows,
			win.footerStart,
			lines,
			hits,
			win.footerStart - win.railRows - 1,
		);
	}
	if (win.hasFooter) renderFooter(innerWidth, border, frame.band, lines, hits);
	return {
		lines: lines.slice(0, frame.height),
		hits,
		scrollTop: win.clampedScroll,
		totalLines,
		bodyHeight: win.bodyHeight,
		allBodyHits: bodyHits,
	};
}

/** The rail menu's popup rows above the footer, while it is open and has entries. */
function railMenuRows(frame: RailFrame): number {
	const entries = frame.openMenu?.kind === "rail" ? (frame.snapshot?.appActions.length ?? 0) : 0;
	return entries > 0 ? entries + 2 : 0;
}

/** The HOME view: Recent projects / Projects, Resume a session, and Start over the shared scrollable rail machinery. */
function renderHomeRail(
	frame: RailFrame & { readonly scrollTop: number },
	homeSnap: HomeRailSnapshot | null,
	source: HomeRailSource,
): ScrollableRenderResult {
	const theme = pancodeTheme();
	const border = theme.fg(frame.edge, GLYPH.rail);
	const innerWidth = Math.max(1, frame.width - 1);
	const textWidth = Math.max(1, innerWidth - 2);
	const bodyHits: RailHitTarget[] = [];
	if (homeSnap === null) {
		const win = scrollableWindow(frame, 1, frame.scrollTop);
		const visible =
			win.clampedScroll === 0 && win.bodyHeight > 0
				? [frameRow(theme.fg("annotation", `Loading${GLYPH.ellipsis}`), innerWidth, border, false)]
				: [];
		return finishScrollableRail(frame, "home", win, 1, visible, bodyHits, null);
	}
	let totalLines = 0;
	for (let s = 0; s < homeSnap.sections.length; s += 1) {
		if (s > 0) totalLines += 1;
		totalLines += 1 + (homeSnap.sections[s]?.entries.length ?? 0) * 2;
	}
	const win = scrollableWindow(frame, totalLines, frame.scrollTop);
	const visibleLines: (string | undefined)[] = new Array(win.bodyHeight);
	let openRowPopup: { anchorVirtualY: number; items: ReadonlyArray<RailMenuItem> } | null = null;
	let y = 0;
	const paintAt = (rowY: number, content: string, banded: boolean): void => {
		if (rowY >= win.clampedScroll && rowY < win.visibleEnd) {
			visibleLines[rowY - win.clampedScroll] = frameRow(content, innerWidth, border, banded);
		}
	};
	const now = Date.now();
	let flat = 0;
	for (let s = 0; s < homeSnap.sections.length; s += 1) {
		const section = homeSnap.sections[s] as (typeof homeSnap.sections)[number];
		if (s > 0) y += 1;
		if (y >= win.clampedScroll && y < win.visibleEnd) {
			paintAt(y, theme.style("sectionHeading", clipPlain(section.title, innerWidth), { bold: true }), false);
		}
		y += 1;
		for (const entry of section.entries) {
			const key = homeEntryKey(entry);
			const action: HomeRailAction = { kind: "home-activate", key };
			const target: SidebarRailMenuTarget = { kind: "home", id: key };
			const row0 = y;
			const row1 = y + 1;
			y += 2;
			bodyHits.push(
				{ kind: "action", startX: 0, endX: innerWidth, y: row0, action },
				{ kind: "action", startX: 0, endX: innerWidth, y: row1, action },
			);
			const inWindow = row1 >= win.clampedScroll && row0 < win.visibleEnd;
			const isOpenMenu = sameMenuTarget(frame.openMenu, target);
			if (inWindow || isOpenMenu) {
				const items = source.menu(entry, homeSnap);
				if (items.length > 0) {
					bodyHits.push(
						{ kind: "row-context", startX: 0, endX: innerWidth, y: row0, target },
						{ kind: "row-context", startX: 0, endX: innerWidth, y: row1, target },
					);
					if (isOpenMenu) openRowPopup = { anchorVirtualY: row1, items };
				}
			}
			if (inWindow) {
				const banded = frame.openMenu === null && frame.band === railActionKey(action);
				const mark =
					entry.kind === "resume" && entry.liveState !== undefined
						? `${RAIL_MARKS[entry.liveState === "running" ? "working" : entry.liveState].glyph} `
						: "";
				const fullLabel = `${mark}${sanitizeCallTargetText(entry.label)}`;
				// On the selection band, spill a clipped two-row title onto its subtitle row instead of clipping (#46).
				const spilled = banded && visibleWidth(fullLabel) > textWidth ? splitPlain(fullLabel, textWidth) : null;
				const titleTone = banded ? "selectedOption" : "body";
				if (row0 >= win.clampedScroll && row0 < win.visibleEnd) {
					const digit = flat < 9 ? `${flat + 1} ` : "  ";
					const label = spilled !== null ? spilled[0] : clipPlain(fullLabel, textWidth);
					paintAt(row0, `${theme.fg("annotation", digit)}${theme.style(titleTone, label, { bold: true })}`, banded);
				}
				if (row1 >= win.clampedScroll && row1 < win.visibleEnd) {
					const second =
						spilled !== null
							? theme.style(titleTone, clipPlain(spilled[1], textWidth), { bold: true })
							: theme.fg("annotation", clipPlain(homeEntrySubtitle(entry, homeSnap, now, textWidth), textWidth));
					paintAt(row1, `  ${second}`, banded);
				}
			}
			flat += 1;
		}
	}
	return finishScrollableRail(frame, "home", win, totalLines, visibleLines, bodyHits, openRowPopup);
}

/** The FOLDERS view between the header and the footer. */
function renderFoldersRail(
	frame: RailFrame,
	folders: FolderRail,
	focused: boolean,
): { lines: string[]; hits: RailHitTarget[] } {
	const border = pancodeTheme().fg(frame.edge, GLYPH.rail);
	const innerWidth = Math.max(1, frame.width - 1);
	const lines: string[] = [];
	const hits: RailHitTarget[] = [];
	renderHeader(innerWidth, border, frame.views, "folders", frame.hoverView, lines, hits);
	const headerRows = lines.length;
	const hasFooter = frame.height >= MIN_FOOTER_HEIGHT;
	const footerStart = frame.height - (hasFooter ? FOOTER_ROWS : 0);
	const popupRows = railMenuRows(frame);
	const bodyRows = Math.max(0, footerStart - headerRows - popupRows);
	const body = folders.render(innerWidth, bodyRows, focused && frame.openMenu === null);
	for (const line of body.lines) lines.push(`${line}${border}`);
	for (const hit of body.hits) hits.push({ kind: "folder", y: headerRows + hit.y, startX: 0, endX: innerWidth, hit });
	if (popupRows > 0) {
		const items = frame.snapshot?.appActions ?? [];
		renderPopupRows(items, innerWidth, border, frame.band, headerRows, footerStart, lines, hits);
	}
	if (hasFooter) renderFooter(innerWidth, border, frame.band, lines, hits);
	return { lines: lines.slice(0, frame.height), hits };
}

function goalHasFacts(goal: SidebarGoalItem): boolean {
	return (
		goal.folderCount > 1 ||
		Boolean(goal.progress) ||
		(Boolean(goal.row.steps) && goal.progress !== null) ||
		goal.row.activeRuns > 0 ||
		goal.row.completedRuns > 0
	);
}

/** The THREADS view: scrollable threads, then the agents tree, the rail menu's popup when open, and the footer. */
function renderExpandedRail(
	frame: RailFrame & { readonly loading: boolean; readonly turn: TurnSurfaceState; readonly scrollTop: number },
): ScrollableRenderResult {
	const { snapshot, openMenu, band } = frame;
	const theme = pancodeTheme();
	const border = theme.fg(frame.edge, GLYPH.rail);
	const innerWidth = Math.max(1, frame.width - 1);
	const textWidth = Math.max(1, innerWidth - 3);
	const goals = snapshot?.goals ?? [];
	const agents = snapshot?.agents ?? [];

	let totalLines = snapshot === null && frame.loading ? 1 : 0;
	for (const goal of goals) {
		totalLines += 2;
		if (!goal.expanded) continue;
		if (goalHasFacts(goal)) totalLines += 1;
		for (const member of goal.members) totalLines += member.usage ? 2 : 1;
	}
	if (agents.length > 0) totalLines += 2 + agents.length * 2;

	const win = scrollableWindow(frame, totalLines, frame.scrollTop);
	const visibleLines: (string | undefined)[] = new Array(win.bodyHeight);
	const bodyHits: RailHitTarget[] = [];
	let openRowPopup: { anchorVirtualY: number; items: ReadonlyArray<RailMenuItem> } | null = null;
	let y = 0;
	const inView = (rowY: number): boolean => rowY >= win.clampedScroll && rowY < win.visibleEnd;
	const paintAt = (rowY: number, content: string, banded: boolean): void => {
		if (inView(rowY)) visibleLines[rowY - win.clampedScroll] = frameRow(content, innerWidth, border, banded);
	};
	const on = (action: RailAction): boolean => openMenu === null && band === railActionKey(action);
	const whole = { startX: 0, endX: innerWidth } as const;

	if (snapshot === null && frame.loading) {
		paintAt(y, theme.fg("annotation", `Loading${GLYPH.ellipsis}`), false);
		y += 1;
	}

	for (const goal of goals) {
		const target: SidebarRailMenuTarget = { kind: "goal", id: goal.row.id };
		const row0 = y;
		const row1 = y + 1;
		y += 2;
		bodyHits.push(
			{ kind: "action", ...whole, y: row0, action: goal.primaryAction },
			{ kind: "row-context", ...whole, y: row0, target },
			{ kind: "action", ...whole, y: row1, action: goal.primaryAction },
			{ kind: "row-context", ...whole, y: row1, target },
		);
		if (sameMenuTarget(openMenu, target)) openRowPopup = { anchorVirtualY: row1, items: goal.menu };
		if (row1 >= win.clampedScroll && row0 < win.visibleEnd) {
			const mark = goal.row.current ? goalMark(goal.row, frame.turn) : goal.mark;
			const { glyph, tone } = RAIL_MARKS[mark];
			const banded = on(goal.primaryAction);
			const quiet = goal.row.state === "Settled" || goal.row.state === "Archived";
			const titleTone = quiet ? "secondaryDescription" : "body";
			// On the selection band, spill a clipped thread title onto row 1 in the title's style (#46).
			const spilled = banded && visibleWidth(goal.label) > textWidth ? splitPlain(goal.label, textWidth) : null;
			if (inView(row0)) {
				const title = theme.style(titleTone, spilled !== null ? spilled[0] : clipPlain(goal.label, textWidth), {
					bold: true,
				});
				paintAt(row0, `${theme.fg(tone, glyph)} ${title}`, banded);
			}
			if (inView(row1)) {
				const second =
					spilled !== null
						? theme.style(titleTone, clipPlain(spilled[1], textWidth), { bold: true })
						: theme.fg("annotation", clipPlain(goalSubtitle(goal, mark), textWidth));
				paintAt(row1, `  ${second}`, banded);
			}
		}
		if (!goal.expanded) continue;
		if (goalHasFacts(goal)) {
			const factY = y++;
			bodyHits.push({ kind: "action", ...whole, y: factY, action: goal.toggleAction });
			if (inView(factY)) {
				const facts = [
					goal.folderCount > 1 ? `${goal.folderCount} folders` : "",
					goal.row.steps && goal.progress !== null ? meter(goal.row.steps) : "",
					goal.progress ?? "",
					goal.row.activeRuns > 0 ? `${goal.row.activeRuns} running` : "",
					goal.row.completedRuns > 0 ? `${goal.row.completedRuns} done` : "",
				].filter((fact) => fact.length > 0);
				paintAt(factY, `  ${theme.fg("attention", clipPlain(facts.join(" "), textWidth))}`, on(goal.toggleAction));
			}
		}
		for (const member of goal.members) {
			const memberTarget: SidebarRailMenuTarget = { kind: "member", id: member.sessionId };
			const memberY = y++;
			bodyHits.push(
				{ kind: "action", ...whole, y: memberY, action: member.action },
				{ kind: "row-context", ...whole, y: memberY, target: memberTarget },
			);
			if (sameMenuTarget(openMenu, memberTarget)) openRowPopup = { anchorVirtualY: memberY, items: member.menu };
			if (inView(memberY)) {
				const banded = on(member.action);
				const marker = theme.fg(
					member.current ? "selectedOption" : "annotation",
					member.current ? GLYPH.running : GLYPH.sep,
				);
				const rawText = member.folder ? `${member.label} ${GLYPH.sep} ${member.folder}` : member.label;
				const memberWidth = Math.max(1, textWidth - 2);
				// One-row entry: reveal a clipped session name tail on the band before the folder tail (#46).
				const text = banded
					? clipTail(visibleWidth(member.label) > memberWidth ? member.label : rawText, memberWidth)
					: clipPlain(rawText, memberWidth);
				paintAt(memberY, `  ${marker} ${theme.fg(member.current ? "body" : "secondaryDescription", text)}`, banded);
			}
			if (member.usage) {
				const usageY = y++;
				if (inView(usageY)) paintAt(usageY, `    ${theme.fg("annotation", clipPlain(member.usage, textWidth - 2))}`, false);
			}
		}
	}

	// Agents: one tree; the count is the live and waiting agents of this session's own, never itself or a stranger.
	if (agents.length > 0) {
		y += 1; // blank separator row
		const headY = y++;
		if (inView(headY)) {
			let live = 0;
			let waiting = 0;
			for (const agent of agents) {
				if (!agent.reachable || agent.self === true) continue;
				if (agent.mark === "waiting") waiting += 1;
				else if (agent.mark === "working") live += 1;
			}
			const total = waiting + live;
			const count = total > 0 ? `${theme.fg(waiting > 0 ? "warning" : "annotation", String(total))} ` : "";
			paintAt(headY, withRight(theme.style("sectionHeading", "agents", { bold: true }), count, innerWidth), false);
		}
		for (const agent of agents) {
			const target = agentTarget(agent);
			const action = agent.primaryAction;
			const row0 = y;
			const row1 = y + 1;
			y += 2;
			if (action !== undefined) {
				bodyHits.push({ kind: "action", ...whole, y: row0, action });
				bodyHits.push({ kind: "action", ...whole, y: row1, action });
			}
			if (agent.menu.length > 0) {
				bodyHits.push({ kind: "row-context", ...whole, y: row0, target });
				bodyHits.push({ kind: "row-context", ...whole, y: row1, target });
			}
			if (sameMenuTarget(openMenu, target)) openRowPopup = { anchorVirtualY: row1, items: agent.menu };
			if (row1 >= win.clampedScroll && row0 < win.visibleEnd) {
				const indent = "  ".repeat(Math.min(agent.depth, MAX_AGENT_INDENT));
				const width = Math.max(1, textWidth - indent.length);
				const banded = action !== undefined && on(action);
				// This session's own mark comes from this process's turn, as the current thread's does.
				const markKey = agent.self === true ? frame.turn : agent.mark;
				const paintTitle = (text: string): string =>
					agent.reachable
						? theme.style(markKey === "done" ? "secondaryDescription" : "body", text, { bold: true })
						: theme.fg("annotation", text);
				// On the selection band, spill a clipped agent label onto row 1 in the title's style (#46).
				const spilled = banded && visibleWidth(agent.label) > width ? splitPlain(agent.label, width) : null;
				if (inView(row0)) {
					const { glyph, tone } = RAIL_MARKS[markKey];
					const label = spilled !== null ? spilled[0] : clipPlain(agent.label, width);
					const mark = theme.fg(agent.reachable ? tone : "annotation", glyph);
					paintAt(row0, `${indent}${mark} ${paintTitle(label)}`, banded);
				}
				if (inView(row1)) {
					const second =
						spilled !== null
							? paintTitle(clipPlain(spilled[1], width))
							: theme.fg("annotation", clipPlain(agent.subtitle, width));
					paintAt(row1, `${indent}  ${second}`, banded);
				}
			}
		}
	}

	return finishScrollableRail(frame, "threads", win, totalLines, visibleLines, bodyHits, openRowPopup);
}

/** One keyboard stop: a target a click reaches, keyed by what it does so a refresh keeps the selection. */
interface FocusStop {
	readonly key: string;
	readonly y: number;
	readonly hit: RailHitTarget;
}

/**
 * The targets Up and Down walk, top to bottom: each row's action, then the footer's controls, or only the open popup's
 * entries while one is open. A second row with the same effect (a subtitle) is part of its row's stop.
 */
function focusStops(hits: readonly RailHitTarget[], menuOpen: boolean): FocusStop[] {
	const stops: FocusStop[] = [];
	const seen = new Set<string>();
	const ordered = [...hits].sort((a, b) => a.y - b.y || a.startX - b.startX);
	for (const hit of ordered) {
		const key = stopKey(hit);
		if (key === null || seen.has(key) || (hit.kind === "action" && hit.menu === true) !== menuOpen) continue;
		seen.add(key);
		stops.push({ key, y: hit.y, hit });
	}
	return stops;
}

/** The stop under the pointer at (`x`, `y`), by key, or null over a row Up and Down pass over. */
function stopAt(hits: readonly RailHitTarget[], menuOpen: boolean, x: number, y: number): string | null {
	for (const hit of hits) {
		if (hit.y !== y || x < hit.startX || x >= hit.endX) continue;
		if ((hit.kind === "action" && hit.menu === true) !== menuOpen) continue;
		const key = stopKey(hit);
		if (key !== null) return key;
	}
	return null;
}

/** Actions that change only what the rail shows, so the rail keeps the keyboard after Enter. */
const RAIL_LOCAL_ACTIONS: ReadonlySet<RailAction["kind"]> = new Set(["toggle-goal", "goal-filter", "goal-section"]);

/** Enter's word per action; an agent row's is its verb. */
const ENTER_WORDS: Record<Exclude<SidebarMenuAction["kind"], "agent">, string> = {
	"inspect-run": "inspect",
	"resume-thread": "resume",
	"open-settings": "open",
	"open-goal": "open",
	"toggle-goal": "fold/unfold",
	"goal-filter": "filter",
	"goal-section": "show/hide",
	"goal-edit": "choose",
	"goal-move": "choose",
	"goal-continue": "choose",
	"goal-link": "choose",
	"goal-unlink": "choose",
	"stop-session": "stop",
};

/** The footer's words for the HOME or THREADS view's selected row. */
function threadsHint(
	view: "home" | "threads",
	stop: FocusStop | undefined,
	openMenu: SidebarRailMenuTarget | null,
	contextTargetFor: (stop: FocusStop | undefined) => SidebarRailMenuTarget | null,
	nextViewLabel: string | null,
	homeSnap: HomeRailSnapshot | null,
): RailFocusHint {
	const hit = stop?.hit;
	const actionEnter = (action: RailAction): string => {
		if (action.kind === "home-menu") return "choose";
		if (action.kind === "home-activate") {
			const entry = homeSnap?.entries.get(action.key);
			if (entry?.kind === "resume") {
				return entry.liveState !== undefined && homeSnap?.hasTabControl === true ? "focus" : "resume";
			}
			return entry?.kind === "new-project" ? "create" : "open";
		}
		return action.kind === "agent" ? action.op : ENTER_WORDS[action.kind];
	};
	const disabled = hit?.kind === "action" ? hit.disabled : undefined;
	const enter =
		hit === undefined || disabled !== undefined
			? null
			: hit.kind === "toggle"
				? "hide"
				: hit.kind === "plus"
					? "new"
					: hit.kind === "menu-trigger"
						? "menu"
						: hit.kind === "action"
							? hit.menu === true
								? "choose"
								: actionEnter(hit.action)
							: null;
	const extra: string[] = [];
	if (disabled !== undefined) extra.push(disabled);
	if (view === "home" && openMenu === null) extra.push("1-9 quick");
	if (openMenu === null && contextTargetFor(stop) !== null) {
		extra.push("m menu");
		if (hit?.kind === "action" && hit.action.kind === "open-goal") extra.push("Space details");
	}
	if (nextViewLabel !== null && openMenu === null) extra.push(`Tab ${nextViewLabel}`);
	return {
		owner: view === "home" ? "Home rail" : "Threads rail",
		enter,
		escBack: openMenu !== null,
		...(extra.length > 0 ? { extra } : {}),
	};
}

/** The rail's state a pointer event reads, and what it may do, at the moment of the event. */
interface RailMouseContext {
	live(): boolean;
	readonly width: number;
	readonly height: number;
	readonly hits: readonly RailHitTarget[];
	/** The rail is drawn as its collapsed stub. */
	readonly collapsed: boolean;
	/** The FOLDERS view while it shows, else null. */
	readonly folders: FolderRail | null;
	readonly menuOpen: boolean;
	/** True while the operator is dragging the right edge to resize (#46). */
	readonly resizing: boolean;
	resizeStart(): void;
	resizeTo(width: number): boolean;
	resizeEnd(): void;
	resizeReset(): void;
	toggle(): void;
	setView(view: SidebarRailView): void;
	plus(): void;
	focus(): void;
	/** A right press: the rail takes the keyboard and opens `target`'s popup, or closes it when it is open. */
	contextMenu(target: SidebarRailMenuTarget, y: number): void;
	/** Pointer over stop `key`, folder `folder`, header `view`, or right `edge`; true when anything changed. */
	hover(key: string | null, folder: FolderHit | null, view: SidebarRailView | null, edge: boolean): boolean;
	/** Wheel: scroll the active view `delta` lines; true when viewport moved. */
	scroll(delta: number): boolean;
	trigger(action: RailAction): void;
	closeMenu(): void;
}

/**
 * A pointer event over the rail: the stub expands it; motion moves the band; wheel scrolls any expanded view; the
 * header switches view; the footer starts a project/thread, opens the rail menu or collapses; a folder row selects,
 * toggles at its chevron or on a double click; a HOME or THREADS row runs its action; a right press opens the row's
 * popup, or the rail menu off a row.
 */
function railMouse(event: TuiMouseEvent, ctx: RailMouseContext): TuiMouseEventResult | undefined {
	// Captured resize drags cross the rail's edge and must finish even with modifiers held (#46).
	let endedStaleResize = false;
	if (ctx.resizing) {
		if (event.type === "drag") return { handled: true, render: ctx.resizeTo(event.x + 1) };
		if (event.type === "release") {
			ctx.resizeEnd();
			return { handled: true, render: true };
		}
		if (event.type === "move" || event.type === "press") {
			ctx.resizeEnd();
			endedStaleResize = true;
		}
	}
	if (event.shift || event.ctrl || event.alt) return undefined;
	if (event.x < 0 || event.x >= ctx.width || event.y < 0 || event.y >= ctx.height) return undefined;
	if (!ctx.live()) return undefined;
	const done = { handled: true, render: true } as const;
	if (!ctx.collapsed && event.x === ctx.width - 1) {
		if (event.type === "move") {
			return { handled: true, render: ctx.hover(null, null, null, true) || endedStaleResize };
		}
		if (event.type === "press" && event.button === "left") {
			ctx.resizeStart();
			return { handled: true, capture: true, render: true };
		}
		if (event.type === "click" && (event.clickCount ?? 1) >= 2 && event.button === "left") {
			ctx.resizeReset();
			return done;
		}
	}
	const at = <K extends RailHitTarget["kind"]>(kind: K): Extract<RailHitTarget, { kind: K }> | undefined =>
		ctx.hits.find(
			(hit): hit is Extract<RailHitTarget, { kind: K }> =>
				hit.kind === kind && hit.y === event.y && event.x >= hit.startX && event.x < hit.endX,
		);
	const folderHit = at("folder");
	const viewHit = at("view");
	if (event.type === "move") {
		if (ctx.collapsed) return { handled: true, render: endedStaleResize };
		const key = folderHit && !ctx.menuOpen ? null : stopAt(ctx.hits, ctx.menuOpen, event.x, event.y);
		return {
			handled: true,
			render:
				ctx.hover(key, ctx.menuOpen ? null : (folderHit?.hit ?? null), viewHit?.view ?? null, false) || endedStaleResize,
		};
	}
	if (event.type === "wheel") {
		if (ctx.collapsed) return undefined;
		const delta = Math.sign(event.wheelDelta ?? 0) * 3;
		return { handled: true, render: delta !== 0 && ctx.scroll(delta) };
	}
	if (event.button !== "left" && event.button !== "right") return undefined;
	if (event.type === "click" && (event.clickCount ?? 1) >= 2 && event.button === "left" && folderHit && !ctx.menuOpen) {
		ctx.folders?.doubleClick(folderHit.hit, event.x);
		return done;
	}
	if (event.type === "release" || event.type === "click") return { handled: true, render: false };
	if (event.type !== "press") return undefined;
	if (ctx.collapsed) {
		if (event.button === "left") ctx.toggle();
		// Swallow right-click on the collapsed PanCode rail stub so no foreign host menu leaks.
		return { handled: true, render: event.button === "left" || endedStaleResize };
	}
	if (event.button === "right") {
		// Picking a folder with the mouse hands the rail the keyboard, so arrows keep walking from there.
		if (folderHit && ctx.folders) {
			ctx.closeMenu();
			ctx.focus();
			ctx.folders.context(folderHit.hit);
		} else ctx.contextMenu(at("row-context")?.target ?? { kind: "rail" }, event.y);
		return done;
	}
	const menuHit = at("menu-trigger");
	const actionHit = at("action");
	if (viewHit) ctx.setView(viewHit.view);
	else if (at("plus")) ctx.plus();
	else if (at("toggle")) ctx.toggle();
	else if (menuHit) ctx.contextMenu(menuHit.target, event.y);
	else if (ctx.menuOpen) {
		if (actionHit?.menu !== true) ctx.closeMenu();
		else if (actionHit.disabled === undefined) ctx.trigger(actionHit.action);
	} else if (folderHit && ctx.folders) {
		ctx.focus();
		ctx.folders.press(folderHit.hit, event.x);
	} else if (actionHit) ctx.trigger(actionHit.action);
	else if (ctx.folders?.closeMenu() !== true) return { handled: true, render: endedStaleResize };
	return done;
}

/** Whether the row a popup belongs to is still in `snap` or `homeSnap`. */
function menuTargetPresent(
	snap: SidebarNavSnapshot,
	target: SidebarRailMenuTarget,
	homeSnap: HomeRailSnapshot | null,
): boolean {
	if (target.kind === "rail") return true;
	if (target.kind === "home") return homeSnap?.entries.has(target.id) === true;
	if (target.kind === "run") return snap.agents.some((agent) => agent.runId === target.id);
	if (target.kind === "agent") return snap.agents.some((agent) => agent.address === target.id);
	return snap.goals.some((goal) =>
		target.kind === "goal" ? goal.row.id === target.id : goal.members.some((member) => member.sessionId === target.id),
	);
}

/** What the HOME and THREADS views' keys reach while the rail holds the keyboard. */
interface ThreadsKeyContext {
	readonly menuOpen: boolean;
	readonly withFolders: boolean;
	readonly pageStep: number;
	readonly homeOrder: readonly string[] | null;
	stops(): FocusStop[];
	selected(): FocusStop | undefined;
	select(stop: FocusStop): void;
	contextTarget(stop: FocusStop | undefined): SidebarRailMenuTarget | null;
	expanded(threadId: string): boolean;
	openMenu(target: SidebarRailMenuTarget, returnKey: string): void;
	closeMenu(): void;
	blur(): void;
	plus(): void;
	activate(stop: FocusStop): void;
	trigger(action: RailAction): void;
	requestRender(): void;
}

/**
 * A key on HOME or THREADS: `+` starts a project/thread, Esc closes the popup or gives the keyboard back, Up/Down/j/k
 * and PageUp/PageDown walk the stops, digits 1-9 quick-open on HOME, Left closes the popup or folds the thread,
 * `m`/Menu/Shift+F10/Right opens the row's popup, Space folds and Enter activates.
 */
function threadsKey(data: string, ctx: ThreadsKeyContext): boolean {
	if (data === "+" && !ctx.menuOpen && ctx.withFolders) {
		ctx.plus();
		return true;
	}
	if (matchesKey(data, "escape")) {
		if (ctx.menuOpen) ctx.closeMenu();
		else ctx.blur();
		return true;
	}
	if (!ctx.menuOpen && ctx.homeOrder !== null && /^[1-9]$/u.test(data)) {
		const key = ctx.homeOrder[Number(data) - 1];
		if (key === undefined) return false;
		const action: HomeRailAction = { kind: "home-activate", key };
		const match = ctx.stops().find((candidate) => candidate.key === railActionKey(action));
		if (match !== undefined) ctx.select(match);
		ctx.trigger(action);
		return true;
	}
	const delta =
		matchesKey(data, "up") || data === "k"
			? -1
			: matchesKey(data, "down") || data === "j"
				? 1
				: matchesKey(data, "pageUp")
					? -ctx.pageStep
					: matchesKey(data, "pageDown")
						? ctx.pageStep
						: 0;
	const stop = ctx.selected();
	if (delta !== 0) {
		const current = ctx.stops();
		const index = Math.max(
			0,
			current.findIndex((candidate) => candidate.key === stop?.key),
		);
		// The ends hold: Up on the first row stays on the rail (no return trip on a held key).
		const next = current[Math.min(current.length - 1, Math.max(0, index + delta))];
		if (next !== undefined) ctx.select(next);
		ctx.requestRender();
		return true;
	}
	const threadId =
		stop?.hit.kind === "action" && (stop.hit.action.kind === "open-goal" || stop.hit.action.kind === "toggle-goal")
			? stop.hit.action.threadId
			: null;
	if (matchesKey(data, "left")) {
		if (ctx.menuOpen) ctx.closeMenu();
		else if (threadId !== null && ctx.expanded(threadId)) ctx.trigger({ kind: "toggle-goal", threadId });
		else return false;
		return true;
	}
	if (ctx.menuOpen) {
		if (!matchesKey(data, "enter")) return false;
	} else if (data === "m" || MENU_KEYS.has(data) || matchesKey(data, "shift+f10") || matchesKey(data, "right")) {
		const target = ctx.contextTarget(stop);
		if (target === null || stop === undefined) return false;
		ctx.openMenu(target, stop.key);
		ctx.requestRender();
		return true;
	} else if (data === " " || matchesKey(data, "space")) {
		if (stop?.hit.kind !== "action" || stop.hit.action.kind !== "open-goal") return false;
		ctx.trigger({ kind: "toggle-goal", threadId: stop.hit.action.threadId });
		ctx.requestRender();
		return true;
	}
	if (!matchesKey(data, "enter")) return false;
	// Enter acts on the stop drawn in the last frame, by key, never on whatever row now sits at its index.
	if (stop !== undefined) ctx.activate(stop);
	ctx.requestRender();
	return true;
}

const ESC = String.fromCharCode(27);
const FOCUS_OUT = `${ESC}[O`;
const PASTE_START = `${ESC}[200~`;
const SGR_MOUSE = new RegExp(`${ESC}\\[<(\\d+);(\\d+);\\d+([Mm])`, "gu");

/** Whether `data` holds a focus-out report or an SGR mouse release report (never pasted text). */
function endsResizeGesture(data: string): boolean {
	if (data.startsWith(PASTE_START)) return false;
	if (data.includes(FOCUS_OUT)) return true;
	for (const match of data.matchAll(SGR_MOUSE)) {
		if (match[3] === "m") return true;
	}
	return false;
}

/**
 * `pressed` when `data` holds a button press past `width` cells: the wheel, motion and a release never count (#44).
 * Otherwise `moved` when it ends with a pointer report past `width` cells or holds a focus-out report. Pasted text
 * is never a report, whatever bytes it carries.
 */
function pointerOutsideRail(data: string, width: number): "moved" | "pressed" | null {
	if (data.startsWith(PASTE_START)) return null;
	let lastColumn: number | null = null;
	for (const match of data.matchAll(SGR_MOUSE)) {
		lastColumn = Number(match[2]);
		if (match[3] === "M" && (Number(match[1]) & 96) === 0 && lastColumn > width) return "pressed";
	}
	return data.includes(FOCUS_OUT) || (lastColumn !== null && lastColumn > width) ? "moved" : null;
}

interface RailCacheEntry {
	key: string;
	lines: string[];
	hits: RailHitTarget[];
	width: number;
	height: number;
}

interface RailRenderInput {
	readonly width: number;
	readonly expanded: boolean;
	readonly terminalColumns: number | undefined;
	readonly chosenWidth: number | null;
	readonly edge: "border" | "accent";
	readonly viewportRows: number;
	readonly revision: number;
	readonly openMenu: SidebarRailMenuTarget | null;
	readonly view: SidebarRailView;
	readonly hoverView: SidebarRailView | null;
	readonly scrollTop: number;
	readonly focused: boolean;
	readonly loading: boolean;
	readonly narrowCollapsed: boolean;
	readonly hasSnapshot: boolean;
	readonly cached: RailCacheEntry | null;
	attentionCount(): number;
	turnState(): TurnSurfaceState;
	band(): string | null;
	keyedStops(): boolean;
	resolveSelection(): boolean;
	draw(
		width: number,
		height: number,
		turn: TurnSurfaceState,
		shown: string | null,
	): { lines: string[]; hits: RailHitTarget[] };
	onNarrowCollapse(): void;
	onClearNarrow(): void;
	onNeedsRefresh(): void;
	onDropFocus(): void;
	onCloseMenu(): void;
}

/** Render one rail frame, reusing the cached output when layout, snapshot, focus and band all agree. */
function renderRailFrame(input: RailRenderInput): {
	lines: string[];
	hits: RailHitTarget[];
	width: number;
	height: number;
	cached: RailCacheEntry | null;
} {
	const targetWidth = resolveRailWidth(input.width, input.expanded, input.terminalColumns, input.chosenWidth);
	if (targetWidth <= 0) {
		input.onNarrowCollapse();
		if (input.focused) input.onDropFocus();
		return { lines: [], hits: [], width: 0, height: 0, cached: input.cached };
	}
	const effectiveExpanded = input.expanded && targetWidth >= EXPANDED_RAIL_MIN_WIDTH;
	if (!effectiveExpanded) {
		if (input.openMenu !== null) input.onCloseMenu();
		input.onNarrowCollapse();
		if (input.focused) input.onDropFocus();
	} else {
		const needsRefresh = (!input.hasSnapshot || input.narrowCollapsed) && !input.loading;
		input.onClearNarrow();
		if (needsRefresh) input.onNeedsRefresh();
	}
	const height = Math.max(1, Math.floor(input.viewportRows));
	const attentionCount = !effectiveExpanded ? Math.max(0, Math.floor(input.attentionCount())) : 0;
	const turn = effectiveExpanded ? input.turnState() : "idle";
	const frameKey = (shown: string | null) =>
		`${targetWidth}|${height}|${effectiveExpanded ? 1 : 0}|${input.revision}|${skinEpoch()}|${attentionCount}|${menuTargetKey(input.openMenu)}|${input.view}|${input.hoverView ?? ""}|${input.edge}|${input.scrollTop}|${input.focused ? 1 : 0}|${turn}|${shown}`;
	let shown = effectiveExpanded ? input.band() : null;
	if (input.cached !== null && input.cached.key === frameKey(shown)) {
		return {
			lines: input.cached.lines,
			hits: input.cached.hits,
			width: input.cached.width,
			height: input.cached.height,
			cached: input.cached,
		};
	}
	let rendered = effectiveExpanded
		? input.draw(targetWidth, height, turn, shown)
		: renderCollapsedRail(targetWidth, height, attentionCount);
	// The selection is kept against this frame's stops; when that moves the band, the frame is drawn once more.
	if (effectiveExpanded && input.keyedStops() && input.resolveSelection() && input.band() !== shown) {
		shown = input.band();
		rendered = input.draw(targetWidth, height, turn, shown);
	}
	const nextCache: RailCacheEntry = { key: frameKey(shown), ...rendered, width: targetWidth, height };
	return { lines: rendered.lines, hits: rendered.hits, width: targetWidth, height, cached: nextCache };
}

/** Read the current workspace folder safely even while `getNav()` closes over a later-initialized controller. */
function readNavCwd(getNav: () => SidebarNavController, fallback: string | undefined): string {
	try {
		return getNav().getCwd?.() ?? fallback ?? process.cwd();
	} catch {
		// `getNav()` may close over a controller constructed immediately after `createSidebarRail`.
		return fallback ?? process.cwd();
	}
}

/** Resolve a rail-level view switch key (`Tab`, `Shift+Tab`, `h`, `t`, `f`), or null when `data` is not one. */
function viewSwitchKey(
	data: string,
	views: readonly SidebarRailView[],
	current: SidebarRailView,
): SidebarRailView | null {
	if (views.length <= 1) return null;
	if (matchesKey(data, "tab")) return views[(views.indexOf(current) + 1) % views.length] ?? null;
	if (matchesKey(data, "shift+tab")) return views[(views.indexOf(current) - 1 + views.length) % views.length] ?? null;
	if (data === "h" && views.includes("home")) return "home";
	if (data === "t" && views.includes("threads")) return "threads";
	if (data === "f" && views.includes("folders")) return "folders";
	return null;
}

/** Keep `stop`'s body lines inside `[scrollTop, scrollTop + bodyHeight)` (including the top heading for row 0). */
function scrollToStop(
	stop: FocusStop,
	bodyHits: readonly RailHitTarget[],
	scrollTop: number,
	bodyHeight: number,
): number {
	if (stop.hit.kind === "plus" || stop.hit.kind === "menu-trigger" || stop.hit.kind === "toggle") return scrollTop;
	const matching = bodyHits.filter((hit) => stopKey(hit) === stop.key);
	if (matching.length === 0) return scrollTop;
	const firstY = Math.min(...matching.map((hit) => hit.y));
	const lastY = Math.max(...matching.map((hit) => hit.y));
	if (firstY <= 1) return 0;
	if (firstY < scrollTop) return firstY;
	if (lastY >= scrollTop + bodyHeight) return Math.max(0, lastY - bodyHeight + 1);
	return scrollTop;
}

/** Route a focused rail key across view switches, FOLDERS, and the shared HOME/THREADS key handler. */
function routeRailFocusKey(
	data: string,
	ctx: ThreadsKeyContext & {
		readonly views: readonly SidebarRailView[];
		readonly view: SidebarRailView;
		readonly setView: (next: SidebarRailView) => void;
		readonly folders: FolderRail | null;
	},
): boolean {
	if (!ctx.menuOpen && ctx.folders?.menuOpen() !== true) {
		const switched = viewSwitchKey(data, ctx.views, ctx.view);
		if (switched !== null) {
			ctx.setView(switched);
			return true;
		}
	}
	if (ctx.folders !== null) {
		if (matchesKey(data, "escape") && !ctx.folders.closeMenu()) ctx.blur();
		else if (!matchesKey(data, "escape")) return ctx.folders.handleKey(data);
		return true;
	}
	return threadsKey(data, ctx);
}

/** Snapshot refresh and lazy HOME/FOLDERS data sources for one side rail instance. */
function createRailData(deps: {
	readonly options: SidebarRailOptions;
	readonly homeFactory: HomeRailSourceFactory | undefined;
	readonly isDisposed: () => boolean;
	readonly isActive: () => boolean;
	readonly getView: () => SidebarRailView;
	readonly onSnapshot: (snap: SidebarNavSnapshot, homeSnap: HomeRailSnapshot | null) => void;
	readonly onBlur: () => void;
	readonly repaint: () => void;
}) {
	let currentSnapshot: SidebarNavSnapshot | null = null;
	let homeSource: HomeRailSource | null = null;
	let homeSnap: HomeRailSnapshot | null = null;
	let folders: { view: FolderRail; tree: FolderTree; readLinked: () => readonly string[] } | null = null;
	let loading = false;
	let refreshSeq = 0;
	let pendingRefresh: NodeJS.Immediate | undefined;
	let historyDirty = true;

	const ensureHomeSource = (): HomeRailSource | null => {
		if (deps.homeFactory === undefined) return null;
		homeSource ??= deps.homeFactory({
			getCwd: () => readNavCwd(deps.options.getNav, currentSnapshot?.currentCwd),
			getCurrentSessionId: () => deps.options.getNav().getCurrentSessionId?.() ?? null,
			openHere: async (sessionId) => {
				const outcome = await deps.options.getNav().runAction({ kind: "resume-thread", sessionId });
				if (!deps.isDisposed()) deps.options.onActionOutcome?.(outcome);
			},
			onRefresh: () => scheduleRefresh(true),
			onBlur: deps.onBlur,
		});
		return homeSource;
	};

	const foldersView = (rereadLinked: boolean): FolderRail | null => {
		if (deps.options.folders === undefined) return null;
		if (folders === null) {
			const made = deps.options.folders(deps.repaint);
			folders = {
				tree: made.tree,
				readLinked: made.readLinked,
				view: createFolderRail({ tree: made.tree, menu: made.menu, requestRender: deps.repaint }),
			};
		} else if (rereadLinked) folders.tree.setLinked(folders.readLinked());
		return folders.view;
	};

	const refresh = async (history = true): Promise<SidebarNavSnapshot | null> => {
		if (deps.isDisposed()) return null;
		const seq = ++refreshSeq;
		loading = true;
		try {
			const snap = await deps.options.getNav().readSnapshot(history);
			if (deps.isDisposed() || seq !== refreshSeq) return null;
			currentSnapshot = snap;
			if (history && (homeSnap !== null || deps.getView() === "home")) {
				const source = ensureHomeSource();
				if (source !== null) {
					try {
						homeSnap = source.readSnapshot();
					} catch {
						// Keep the last HOME snapshot when a transient filesystem error occurs.
					}
				}
			}
			loading = false;
			deps.onSnapshot(snap, homeSnap);
			deps.repaint();
			return snap;
		} catch (error) {
			if (deps.isDisposed() || seq !== refreshSeq) return null;
			deps.options.onError?.(`Could not refresh sidebar: ${error instanceof Error ? error.message : String(error)}`);
			loading = false;
			deps.repaint();
			return currentSnapshot;
		}
	};

	const scheduleRefresh = (history = false): void => {
		if (!deps.isActive() || deps.isDisposed()) return;
		historyDirty ||= history;
		if (pendingRefresh) return;
		pendingRefresh = setImmediate(() => {
			pendingRefresh = undefined;
			if (!deps.isActive() || deps.isDisposed()) return;
			const readHistory = historyDirty;
			historyDirty = false;
			void refresh(readHistory);
		});
	};

	const cancelPending = (bumpSeq = false): void => {
		clearImmediate(pendingRefresh);
		pendingRefresh = undefined;
		if (bumpSeq) refreshSeq += 1;
	};

	return {
		snapshot: () => currentSnapshot,
		homeSnap: () => homeSnap,
		isLoading: () => loading,
		folders: () => folders?.view ?? null,
		ensureHomeSource,
		foldersView,
		refresh,
		scheduleRefresh,
		cancelPending,
	};
}

/** Resolve a HOME row's context menu target lazily so off-screen HOME entries skip `source.menu()`. */
function homeContextTarget(
	stop: FocusStop,
	snap: HomeRailSnapshot | null,
	source: HomeRailSource | null,
): SidebarRailMenuTarget | null {
	if (stop.hit.kind !== "action" || stop.hit.action.kind !== "home-activate") return null;
	const entry = snap?.entries.get(stop.hit.action.key);
	return snap && entry && source && source.menu(entry, snap).length > 0
		? { kind: "home", id: stop.hit.action.key }
		: null;
}

/** Draw the active expanded rail view (folders, home, or threads) and return its rendered frame plus updated scroll state. */
function drawExpandedRail(input: {
	readonly frame: RailFrame;
	readonly view: SidebarRailView;
	readonly focused: boolean;
	readonly turn: TurnSurfaceState;
	readonly scrollTop: Record<"home" | "threads", number>;
	readonly data: ReturnType<typeof createRailData>;
}): {
	lines: string[];
	hits: RailHitTarget[];
	body?: { totalLines: number; bodyHeight: number; allBodyHits: RailHitTarget[] };
} {
	const folderView = input.view === "folders" ? input.data.foldersView(false) : null;
	if (folderView !== null) return renderFoldersRail(input.frame, folderView, input.focused);
	const homeSrc = input.view === "home" ? input.data.ensureHomeSource() : null;
	const result =
		homeSrc !== null
			? renderHomeRail({ ...input.frame, scrollTop: input.scrollTop.home }, input.data.homeSnap(), homeSrc)
			: renderExpandedRail({
					...input.frame,
					loading: input.data.isLoading(),
					turn: input.turn,
					scrollTop: input.scrollTop.threads,
				});
	input.scrollTop[homeSrc !== null ? "home" : "threads"] = result.scrollTop;
	return {
		lines: result.lines,
		hits: result.hits,
		body: { totalLines: result.totalLines, bodyHeight: result.bodyHeight, allBodyHits: result.allBodyHits },
	};
}

/** Keep selection on a drawn stop: same key, first enabled popup entry, or its index. */
function resolveNextStop(
	current: readonly FocusStop[],
	menuOpen: boolean,
	selectedKey: string | null,
	selectedIndex: number,
): { readonly stop: FocusStop; readonly index: number } | null {
	let next = selectedKey !== null ? current.findIndex((stop) => stop.key === selectedKey) : -1;
	if (next < 0 && menuOpen && selectedKey === null) {
		next = current.findIndex((stop) => stop.hit.kind !== "action" || stop.hit.disabled === undefined);
	} else if (next < 0) {
		next = Math.min(selectedIndex, current.length - 1);
	}
	next = Math.max(0, next);
	const stop = current[next];
	return stop !== undefined ? { stop, index: next } : null;
}

/** Drag-resize state for the expanded side rail (#46); keeps the chosen width intact across narrow clamps. */
function createRailResize(deps: {
	readonly options: SidebarRailOptions;
	readonly bump: () => void;
	readonly clearEdgeHover: () => void;
}) {
	let chosenWidth: number | null = deps.options.initialWidth ?? null;
	let resizing = false;
	let startWidth = 0;
	let startChosen: number | null = null;
	let moved = false;
	let lastAvailable = 0;

	const clamp = (target: number, fallbackWidth: number): number => {
		const cols = deps.options.getTerminalColumns?.() ?? (lastAvailable > 0 ? lastAvailable : undefined);
		const maxAllowed =
			cols !== undefined && Number.isFinite(cols) && cols >= MIN_EXPANDED_RAIL_TERMINAL_WIDTH
				? Math.floor(cols) - MIN_EXPANDED_MAIN_COLUMN_WIDTH
				: Math.max(EXPANDED_RAIL_MIN_WIDTH, fallbackWidth);
		return Math.max(EXPANDED_RAIL_MIN_WIDTH, Math.min(Math.floor(target), maxAllowed));
	};

	return {
		chosen: (): number | null => chosenWidth,
		isResizing: (): boolean => resizing,
		noteAvailable(width: number): void {
			lastAvailable = width;
		},
		start(currentWidth: number): void {
			resizing = true;
			startWidth = currentWidth;
			startChosen = chosenWidth;
			moved = false;
		},
		to(targetWidth: number, currentWidth: number): boolean {
			const next = clamp(targetWidth, currentWidth);
			if (Math.floor(targetWidth) !== next) deps.clearEdgeHover();
			const before = chosenWidth !== null ? clamp(chosenWidth, currentWidth) : currentWidth;
			if (next === before) return false;
			chosenWidth = next;
			moved = true;
			deps.bump();
			return true;
		},
		end(): void {
			resizing = false;
			if (moved && chosenWidth !== null && chosenWidth !== startWidth) {
				deps.options.onWidthChosen?.(chosenWidth);
			} else if (moved) {
				// Returning to the starting width before release leaves the prior chosen value untouched (#46).
				chosenWidth = startChosen;
			}
			moved = false;
		},
		reset(): void {
			resizing = false;
			moved = false;
			deps.clearEdgeHover();
			chosenWidth = null;
			deps.bump();
			deps.options.onWidthChosen?.(null);
		},
		cancel(): void {
			resizing = false;
			moved = false;
		},
	};
}

/** Hover, wheel scroll and mouse dispatch state for one side rail instance. */
function createRailPointer(deps: {
	readonly data: ReturnType<typeof createRailData>;
	readonly resize: ReturnType<typeof createRailResize>;
	readonly options: SidebarRailOptions;
	readonly state: () => {
		readonly disposed: boolean;
		readonly expanded: boolean;
		readonly canExpand: boolean;
		readonly focused: boolean;
		readonly view: SidebarRailView;
		readonly openMenu: SidebarRailMenuTarget | null;
		readonly renderedWidth: number;
		readonly renderedHeight: number;
		readonly hitTargets: readonly RailHitTarget[];
		readonly bodyTotalLines: number;
		readonly bodyHeight: number;
		readonly scrollTop: Record<"home" | "threads", number>;
		readonly keyedStops: boolean;
	};
	readonly stops: () => FocusStop[];
	readonly onHoverSelect: (key: string, index: number) => void;
	readonly toggle: () => void;
	readonly setView: (view: SidebarRailView) => void;
	readonly plus: () => void;
	readonly focus: () => void;
	readonly blur: () => void;
	readonly contextMenu: (target: SidebarRailMenuTarget, y: number) => void;
	readonly trigger: (action: RailAction) => void;
	readonly closeMenu: () => void;
	readonly bump: () => void;
}) {
	let hoverKey: string | null = null;
	let hoverView: SidebarRailView | null = null;
	let hoverEdge = false;

	const hover = (
		key: string | null,
		folder: FolderHit | null,
		nextHoverView: SidebarRailView | null,
		edge: boolean,
	): boolean => {
		const folderMoved = deps.data.folders()?.hover(folder) === true;
		if (key === hoverKey && nextHoverView === hoverView && edge === hoverEdge && !folderMoved) return false;
		hoverKey = key;
		hoverView = nextHoverView;
		hoverEdge = edge;
		const st = deps.state();
		// The pointer and the keyboard share one selection, so arrows continue from the row the pointer left.
		if (key !== null && st.keyedStops) {
			const index = deps.stops().findIndex((candidate) => candidate.key === key);
			deps.onHoverSelect(key, index);
		}
		if (st.focused) deps.options.onFocusChange?.();
		deps.bump();
		return true;
	};

	const scrollView = (delta: number): boolean => {
		const st = deps.state();
		if (st.openMenu !== null) return false;
		if (st.view === "folders") {
			const folders = deps.data.folders();
			folders?.scroll(delta);
			return folders !== null;
		}
		const maxTop = Math.max(0, st.bodyTotalLines - st.bodyHeight);
		const nextTop = Math.max(0, Math.min(maxTop, st.scrollTop[st.view] + delta));
		if (nextTop === st.scrollTop[st.view]) return false;
		st.scrollTop[st.view] = nextTop;
		deps.bump();
		return true;
	};

	return {
		hoverKey: (): string | null => hoverKey,
		hoverView: (): SidebarRailView | null => hoverView,
		edgeTone: (): "border" | "accent" => (hoverEdge || deps.resize.isResizing() ? "accent" : "border"),
		clearEdge(): void {
			hoverEdge = false;
		},
		clearHoverKey(): void {
			hoverKey = null;
		},
		clearHoverKeys(): void {
			hoverKey = null;
			hoverView = null;
			hoverEdge = false;
		},
		clearHover(): void {
			hoverKey = null;
			hoverView = null;
			hoverEdge = false;
			deps.data.folders()?.hover(null);
		},
		handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
			const st = deps.state();
			return railMouse(event, {
				live: () => !st.disposed && deps.options.canInteract(),
				width: st.renderedWidth,
				height: st.renderedHeight,
				hits: st.hitTargets,
				collapsed: !st.expanded || !st.canExpand || st.renderedWidth < EXPANDED_RAIL_MIN_WIDTH,
				folders: st.view === "folders" ? deps.data.folders() : null,
				menuOpen: st.openMenu !== null,
				resizing: deps.resize.isResizing(),
				resizeStart: () => deps.resize.start(st.renderedWidth),
				resizeTo: (width) => deps.resize.to(width, st.renderedWidth),
				resizeEnd: () => deps.resize.end(),
				resizeReset: () => deps.resize.reset(),
				toggle: deps.toggle,
				setView: deps.setView,
				plus: deps.plus,
				focus: deps.focus,
				contextMenu: deps.contextMenu,
				hover,
				scroll: scrollView,
				trigger: deps.trigger,
				closeMenu: deps.closeMenu,
			});
		},
		trackPointer(input: string): void {
			const st = deps.state();
			if (st.disposed) return;
			let changed = false;
			if (deps.resize.isResizing() && endsResizeGesture(input)) {
				deps.resize.end();
				changed = true;
			}
			const outside = pointerOutsideRail(input, st.renderedWidth);
			if (outside !== null && hover(null, null, null, false)) changed = true;
			if (changed) deps.options.requestRender();
			if (outside === "pressed") deps.blur();
		},
	};
}

/**
 * Create the managed-window Home/Threads/Folders side rail controller and MouseRegion component.
 * Defaults to collapsed (`false`) unless the caller explicitly passes `initialExpanded`.
 */
export function createSidebarRail(options: SidebarRailOptions): SidebarRail {
	const homeFactory = options.home ?? options.folders?.home;
	const views: SidebarRailView[] = [
		...(homeFactory !== undefined ? (["home"] as const) : []),
		"threads",
		...(options.folders !== undefined ? (["folders"] as const) : []),
	];
	let expanded = options.initialExpanded ?? false;
	let view: SidebarRailView =
		options.initialView !== undefined && views.includes(options.initialView)
			? options.initialView
			: homeFactory !== undefined && sameCanonicalDir(readNavCwd(options.getNav, undefined), homedir())
				? "home"
				: "threads";
	let openMenuTarget: SidebarRailMenuTarget | null = null;
	let focused = false;
	let focusEpoch = 0;
	/** The selected stop's key, and its index for choosing a neighbour when that row disappears. */
	let selectedKey: string | null = null;
	let selectedIndex = 0;
	const scrollTop: Record<"home" | "threads", number> = { home: 0, threads: 0 };
	let bodyTotalLines = 0;
	let bodyHeight = 10;
	let bodyHits: RailHitTarget[] = [];
	/** The trigger a keyboard-opened menu returns the selection to when it closes. */
	let menuReturnKey: string | null = null;
	let disposed = false;
	/** True while the user wants the rail expanded but the viewport is too narrow to show it. */
	let narrowCollapsed = false;
	let revision = 0;
	let hitTargets: RailHitTarget[] = [];
	let renderedWidth = 0;
	let renderedHeight = 0;
	let cached: RailCacheEntry | null = null;

	const drawable = (): boolean => {
		const cols = options.getTerminalColumns?.();
		return !disposed && (cols === undefined || cols >= MIN_SIDEBAR_RAIL_TERMINAL_WIDTH);
	};
	const canExpand = (): boolean => drawable() && canExpandAtWidth(options.getTerminalColumns?.());
	const bump = (): void => {
		revision += 1;
		cached = null;
	};
	const repaint = (): void => {
		bump();
		options.requestRender();
	};

	const setMenu = (next: SidebarRailMenuTarget | null): void => {
		openMenuTarget = next;
		if (next === null && menuReturnKey !== null) {
			selectedKey = menuReturnKey;
			menuReturnKey = null;
		}
	};

	const setFocused = (next: boolean): void => {
		const closedRailMenu = !next && openMenuTarget !== null;
		if (!next) {
			openMenuTarget = null;
			menuReturnKey = null;
		}
		const closedFolderMenu = !next && data.folders()?.closeMenu() === true;
		if (next) focusEpoch += 1;
		if (focused === next) {
			if (closedRailMenu) repaint();
			return;
		}
		focused = next;
		if (!next) focusEpoch += 1;
		menuReturnKey = null;
		options.onFocusChange?.();
		if (closedRailMenu) repaint();
		else if (!closedFolderMenu) options.requestRender();
	};

	const data = createRailData({
		options,
		homeFactory,
		isDisposed: () => disposed,
		isActive: () => expanded && canExpand(),
		getView: () => view,
		onSnapshot: (snap, nextHomeSnap) => {
			if (openMenuTarget !== null && !menuTargetPresent(snap, openMenuTarget, nextHomeSnap)) setMenu(null);
		},
		onBlur: () => setFocused(false),
		repaint,
	});

	const resize = createRailResize({ options, bump, clearEdgeHover: () => pointer.clearEdge() });

	const setView = (next: SidebarRailView): void => {
		if (!views.includes(next)) return;
		if (next === "home" && data.ensureHomeSource() === null) return;
		if (next === "folders" && data.foldersView(true) === null) return;
		view = next;
		setMenu(null);
		selectedKey = null;
		selectedIndex = 0;
		pointer.clearHover();
		data.folders()?.closeMenu();
		if (next === "home") data.scheduleRefresh(true);
		options.onFocusChange?.();
		repaint();
	};

	const revealFolder = (folder: string, menu = false): boolean => {
		const rail = data.foldersView(true);
		if (rail === null || disposed) return false;
		setExpanded(true);
		if (view !== "folders") setView("folders");
		if (canFocus()) setFocused(true);
		void rail.reveal(folder).then((found) => {
			if (found && menu) rail.openMenu();
		});
		return true;
	};

	const plus = (): void => {
		setMenu(null);
		if (view === "home") {
			void data.ensureHomeSource()?.newProject();
			return;
		}
		const folders = data.folders();
		if (view === "folders" && folders !== null) {
			if (canFocus()) setFocused(true);
			if (!folders.menuOpen()) folders.openMenu();
			return;
		}
		revealFolder(data.snapshot()?.currentCwd ?? process.cwd(), true);
	};

	const setExpanded = (next: boolean): void => {
		if (disposed || expanded === next) return;
		expanded = next;
		narrowCollapsed = false;
		setMenu(null);
		pointer.clearHover();
		if (!next) {
			resize.cancel();
			setFocused(false);
		}
		const active = expanded && canExpand();
		options.onExpandedChange?.(active);
		if (active) data.scheduleRefresh(true);
		else data.cancelPending(true);
		repaint();
	};

	const toggle = (toggleOptions?: { readonly fromLeader?: boolean }): boolean => {
		const allowed =
			toggleOptions?.fromLeader === true && options.canToggleFromLeader !== undefined
				? options.canToggleFromLeader()
				: options.canInteract();
		if (disposed || !allowed) return false;
		if (!canExpand()) {
			options.onActionOutcome?.(RAIL_TOO_NARROW);
			return false;
		}
		setExpanded(!expanded);
		return true;
	};

	const openMenuFrom = (target: SidebarRailMenuTarget, returnKey: string | null): void => {
		if (disposed || !expanded || !canExpand() || !options.canInteract()) return;
		const opening = !sameMenuTarget(openMenuTarget, target);
		if (opening) {
			data.folders()?.closeMenu();
			data.folders()?.hover(null);
			menuReturnKey = returnKey;
			selectedKey = null;
			selectedIndex = 0;
			pointer.clearHoverKey();
		}
		setMenu(opening ? target : null);
		repaint();
	};

	const closeMenu = (): void => {
		if (openMenuTarget === null) return;
		setMenu(null);
		repaint();
	};

	const triggerAction = async (action: RailAction): Promise<void> => {
		if (disposed || !options.canInteract()) return;
		setMenu(null);
		pointer.clearHover();
		// A destination takes the keyboard with it; a fold, filter or section change stays on the rail.
		if (!RAIL_LOCAL_ACTIONS.has(action.kind)) setFocused(false);
		repaint();
		try {
			if (action.kind === "home-activate" || action.kind === "home-menu") {
				await data.ensureHomeSource()?.run(action, data.homeSnap());
				return;
			}
			const outcome = await options.getNav().runAction(action);
			if (disposed) return;
			options.onActionOutcome?.(outcome);
		} catch (error) {
			if (!disposed) options.onError?.(`Sidebar action failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	};

	if (expanded && canExpand()) data.scheduleRefresh(true);

	const stops = (): FocusStop[] => {
		if (openMenuTarget !== null || view === "folders") return focusStops(hitTargets, openMenuTarget !== null);
		const footerHits = hitTargets.filter(
			(hit) => hit.kind === "plus" || hit.kind === "menu-trigger" || hit.kind === "toggle",
		);
		return [...focusStops(bodyHits, false), ...focusStops(footerHits, false)];
	};

	/** Keep selection on a drawn stop: same key, first enabled popup entry, or its index. True when it moved. */
	const resolveSelection = (): boolean => {
		const picked = resolveNextStop(stops(), openMenuTarget !== null, selectedKey, selectedIndex);
		if (picked === null) return false;
		selectedIndex = picked.index;
		if (picked.stop.key === selectedKey) return false;
		selectedKey = picked.stop.key;
		return true;
	};

	/** The rail's own stops take the keys: HOME or THREADS while focused, or a popup open over any view. */
	const keyedStops = (): boolean => openMenuTarget !== null || (focused && view !== "folders");

	/**
	 * What the band shows: the stop under the pointer; else the keyboard's selection while the stops take the keys;
	 * else, on THREADS, the current thread, so it stays marked without a `This thread` row.
	 */
	const band = (): string | null => {
		const hovered = pointer.hoverKey();
		if (hovered !== null) return hovered;
		if (keyedStops()) return selectedKey;
		const current = view === "threads" ? data.snapshot()?.goals.find((goal) => goal.row.current) : undefined;
		return current ? railActionKey(current.primaryAction) : null;
	};

	const selectedStop = (): FocusStop | undefined => stops().find((stop) => stop.key === selectedKey);

	const contextTargetFor = (stop: FocusStop | undefined): SidebarRailMenuTarget | null => {
		if (stop === undefined || openMenuTarget !== null) return null;
		if (view === "home") return homeContextTarget(stop, data.homeSnap(), data.ensureHomeSource());
		const source = view === "folders" ? hitTargets : bodyHits;
		const hit = source.find((candidate) => candidate.kind === "row-context" && candidate.y === stop.y);
		return hit?.kind === "row-context" ? hit.target : null;
	};

	const activate = (stop: FocusStop): void => {
		const hit = stop.hit;
		if (hit.kind === "toggle") toggle();
		else if (hit.kind === "plus") plus();
		else if (hit.kind === "menu-trigger") openMenuFrom(hit.target, stop.key);
		else if (hit.kind === "action" && hit.disabled === undefined) void triggerAction(hit.action);
	};

	const canFocus = (): boolean =>
		canExpand() && (options.canToggleFromLeader ?? options.canInteract)() && renderedWidth > 0;

	const isFocused = (): boolean => {
		// Losing the pane or narrow-collapsing gives the keyboard back for good: a later grow restores the rail, not its focus.
		if (focused && !canExpand()) {
			focused = false;
			focusEpoch += 1;
			openMenuTarget = null;
			menuReturnKey = null;
			data.folders()?.closeMenu();
		}
		return focused && expanded && canExpand();
	};

	const nextViewLabel = (): string | null =>
		views.length <= 1 ? null : (views[(views.indexOf(view) + 1) % views.length] ?? null);

	/** The rail menu or a popup open over FOLDERS takes the rail's keys; otherwise FOLDERS keys go to its view. */
	const folderKeys = (): FolderRail | null => (view === "folders" && openMenuTarget === null ? data.folders() : null);

	const focusHint = (): RailFocusHint => {
		const rail = folderKeys();
		if (rail !== null)
			return { owner: "Folders rail", escBack: rail.menuOpen(), ...rail.hint(nextViewLabel() ?? "threads") };
		return threadsHint(
			view === "home" ? "home" : "threads",
			selectedStop(),
			openMenuTarget,
			contextTargetFor,
			nextViewLabel(),
			data.homeSnap(),
		);
	};

	const selectStop = (stop: FocusStop): void => {
		selectedKey = stop.key;
		const index = stops().findIndex((candidate) => candidate.key === stop.key);
		if (index >= 0) selectedIndex = index;
		if (view === "folders") return;
		const nextTop = scrollToStop(stop, bodyHits, scrollTop[view], bodyHeight);
		if (nextTop !== scrollTop[view]) {
			scrollTop[view] = nextTop;
			bump();
		}
	};

	const handleFocusKey = (input: string): boolean => {
		if (!isFocused()) return false;
		pointer.clearHoverKeys();
		const handled = routeRailFocusKey(input, {
			views,
			view,
			setView,
			folders: folderKeys(),
			menuOpen: openMenuTarget !== null,
			withFolders: options.folders !== undefined,
			pageStep: Math.max(1, Math.floor(bodyHeight / 2)),
			homeOrder: view === "home" ? (data.homeSnap()?.order ?? []) : null,
			stops,
			selected: selectedStop,
			select: selectStop,
			contextTarget: contextTargetFor,
			expanded: (threadId) => data.snapshot()?.goals.find((item) => item.row.id === threadId)?.expanded === true,
			openMenu: openMenuFrom,
			closeMenu,
			blur: () => setFocused(false),
			plus,
			activate,
			trigger: (action) => void triggerAction(action),
			requestRender: options.requestRender,
		});
		if (handled) options.onFocusChange?.();
		return handled;
	};

	const pointer = createRailPointer({
		data,
		resize,
		options,
		state: () => ({
			disposed,
			expanded,
			canExpand: canExpand(),
			focused,
			view,
			openMenu: openMenuTarget,
			renderedWidth,
			renderedHeight,
			hitTargets,
			bodyTotalLines,
			bodyHeight,
			scrollTop,
			keyedStops: keyedStops(),
		}),
		stops,
		onHoverSelect: (key, index) => {
			selectedKey = key;
			if (index >= 0) selectedIndex = index;
		},
		toggle: () => void toggle(),
		setView,
		plus,
		focus: () => {
			if (canFocus()) setFocused(true);
		},
		blur: () => setFocused(false),
		contextMenu: (target, y) => {
			if (canFocus()) setFocused(true);
			const row = hitTargets.find(
				(hit) => hit.y === y && (hit.kind === "menu-trigger" || (hit.kind === "action" && hit.menu !== true)),
			);
			openMenuFrom(target, row ? stopKey(row) : selectedKey);
		},
		trigger: (action) => void triggerAction(action),
		closeMenu,
		bump,
	});

	/** Draw the expanded rail on `band`. */
	const draw = (width: number, height: number, turn: TurnSurfaceState, shown: string | null) => {
		const frame: RailFrame = {
			width,
			height,
			snapshot: data.snapshot(),
			openMenu: openMenuTarget,
			band: shown,
			views,
			hoverView: pointer.hoverView(),
			edge: pointer.edgeTone(),
		};
		const rendered = drawExpandedRail({ frame, view, focused, turn, scrollTop, data });
		if (rendered.body) ({ totalLines: bodyTotalLines, bodyHeight, allBodyHits: bodyHits } = rendered.body);
		return { lines: rendered.lines, hits: rendered.hits };
	};

	const noteNarrowCollapse = (): void => {
		if (!expanded || narrowCollapsed) return;
		narrowCollapsed = true;
		resize.cancel();
		data.cancelPending();
		options.onExpandedChange?.(false);
	};

	const inner: Component = {
		render(width: number): string[] {
			resize.noteAvailable(width);
			const result = renderRailFrame({
				width,
				expanded,
				terminalColumns: options.getTerminalColumns?.(),
				chosenWidth: resize.chosen(),
				edge: pointer.edgeTone(),
				viewportRows: options.getViewportRows?.() ?? 24,
				revision,
				openMenu: openMenuTarget,
				view,
				hoverView: pointer.hoverView(),
				scrollTop: view === "folders" ? 0 : scrollTop[view],
				focused,
				loading: data.isLoading(),
				narrowCollapsed,
				hasSnapshot: view === "home" ? data.homeSnap() !== null : data.snapshot() !== null,
				cached,
				attentionCount: () => options.getAttentionCount?.() ?? 0,
				turnState: () => options.turnState?.() ?? "idle",
				band,
				keyedStops,
				resolveSelection,
				draw: (w, h, t, shown) => {
					const rendered = draw(w, h, t, shown);
					hitTargets = rendered.hits;
					return rendered;
				},
				onNarrowCollapse: noteNarrowCollapse,
				onClearNarrow: () => (narrowCollapsed = false),
				onNeedsRefresh: () => data.scheduleRefresh(true),
				onDropFocus: () => queueMicrotask(() => setFocused(false)),
				onCloseMenu: () => setMenu(null),
			});
			({ hits: hitTargets, width: renderedWidth, height: renderedHeight, cached } = result);
			return result.lines;
		},
		invalidate: () => (cached = null),
	};

	return {
		component: new MouseRegion(inner, pointer.handleMouse),
		isExpanded: () => expanded && canExpand(),
		setExpanded,
		activeView: () => view,
		setView,
		toggle,
		renderedWidth: () => (drawable() ? renderedWidth : 0),
		openMenu: () => openMenuTarget,
		closeMenu,
		isFocused,
		canFocus,
		focus(): boolean {
			if (!canFocus()) return false;
			setExpanded(true);
			setFocused(true);
			return true;
		},
		blur: () => setFocused(false),
		captureFocusRelease(): (() => void) | null {
			if (!isFocused()) return null;
			const capturedEpoch = focusEpoch;
			return () => {
				if (!disposed && focusEpoch === capturedEpoch && isFocused()) setFocused(false);
			};
		},
		handleFocusKey,
		focusHint,
		snapshot: data.snapshot,
		refresh: data.refresh,
		scheduleRefresh: data.scheduleRefresh,
		revealFolder: (folder) => revealFolder(folder),
		trackPointer: pointer.trackPointer,
		dispose(): void {
			disposed = true;
			focused = false;
			focusEpoch += 1;
			resize.cancel();
			pointer.clearHoverKeys();
			data.cancelPending(true);
			openMenuTarget = null;
			cached = null;
			hitTargets = [];
		},
	};
}
