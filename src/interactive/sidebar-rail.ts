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

import { terminalHost } from "../core/terminal-host.js";
import {
	type Component,
	MouseRegion,
	matchesKey,
	type TuiMode,
	type TuiMouseEvent,
	truncateToWidth,
	visibleWidth,
} from "../engine/tui.js";
import { createFolderRail, type FolderHit, type FolderMenuItem, type FolderRail } from "./folder-rail.js";
import type { FolderNode, FolderTree } from "./folder-rail-tree.js";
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
import { clipPlain, railBand, railPopup } from "./sidebar-popup.js";
import type { RailMark } from "./theme/glyphs.js";
import { GLYPH, padAnsi, pancodeTheme, RAIL_GLYPH, RAIL_MARKS } from "./theme/index.js";
import { skinEpoch } from "./theme/tokens.js";

/** Width of the collapsed rail stub (toggle target + vertical border). */
const COLLAPSED_RAIL_WIDTH = 3;
/** Minimum expanded rail width when the terminal has room. */
const EXPANDED_RAIL_MIN_WIDTH = 18;
/** Maximum expanded rail width so the main transcript keeps primary focus. */
const EXPANDED_RAIL_MAX_WIDTH = 28;
/** Minimum columns reserved for the main column before the rail may expand beside transcripts and boards (W3 floor). */
const MIN_EXPANDED_MAIN_COLUMN_WIDTH = 72;
/** Minimum terminal columns required to render the rail expanded without cramping the main column. */
const MIN_EXPANDED_RAIL_TERMINAL_WIDTH = EXPANDED_RAIL_MIN_WIDTH + MIN_EXPANDED_MAIN_COLUMN_WIDTH;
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

export type SidebarRailMenuTarget =
	| { readonly kind: "run" | "goal" | "member" | "agent"; readonly id: string }
	| { readonly kind: "rail" };

type TurnState = "waiting" | "live" | "idle";

export interface SidebarRailOptions {
	/** Initial visibility; defaults to collapsed (`false`) when omitted. */
	readonly initialExpanded?: boolean;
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
	readonly turnState?: () => TurnState;
	readonly getTerminalColumns?: () => number;
	readonly getViewportRows?: () => number;
	readonly requestRender: () => void;
	readonly onActionOutcome?: (outcome: SidebarActionResult) => void;
	readonly onError?: (message: string) => void;
	readonly onExpandedChange?: (expanded: boolean) => void;
	/** The rail took or gave back the keyboard, or its selection moved: what the footer names has changed. */
	readonly onFocusChange?: () => void;
	/**
	 * The FOLDERS view's tree and folder menu, built the first time the view shows so a session that never opens it
	 * reads no directory. `changed` repaints the rail when a listing lands. Absent: the rail shows THREADS only.
	 */
	readonly folders?: (changed: () => void) => {
		readonly tree: FolderTree;
		readonly menu: (node: FolderNode) => FolderMenuItem[];
		readonly readLinked: () => readonly string[];
	};
}

export type SidebarRailView = "threads" | "folders";

export interface SidebarRail extends RailFocusOwner {
	readonly component: Component;
	isExpanded(): boolean;
	setExpanded(expanded: boolean): void;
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
	 * rail only the events inside it.
	 */
	trackPointer(data: string): void;
	dispose(): void;
}

type RailHitTarget =
	| { readonly kind: "toggle"; readonly y: number; readonly startX: number; readonly endX: number }
	| {
			readonly kind: "action";
			readonly y: number;
			readonly startX: number;
			readonly endX: number;
			readonly action: SidebarMenuAction;
			/** A row of the open popup. */
			readonly menu?: true;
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

/** A hit target before the row it lands on is known. */
type RowHit = { [K in RailHitTarget["kind"]]: Omit<Extract<RailHitTarget, { kind: K }>, "y"> }[RailHitTarget["kind"]];

/** This session's own mark in the agents tree, from this process's turn as the current thread's is. */
function turnMark(turn: TurnState): RailMark {
	return turn === "waiting" ? "needs" : turn === "live" ? "live" : "idle";
}

/** A worker row keeps the run's popup identity, so the popup a right press opened survives the merge of the two lists. */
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

function resolveRailWidth(availableWidth: number, expanded: boolean, terminalColumns: number | undefined): number {
	const safeAvailable = Math.max(0, Math.floor(availableWidth));
	if (safeAvailable < COLLAPSED_RAIL_WIDTH) return 0;
	const hasTerminalCols = terminalColumns !== undefined && Number.isFinite(terminalColumns) && terminalColumns > 0;
	if (hasTerminalCols && terminalColumns < MIN_SIDEBAR_RAIL_TERMINAL_WIDTH) return 0;
	if (!expanded) return COLLAPSED_RAIL_WIDTH;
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

/** The selection key of a hit Up and Down can stop on, or null for one they pass over. */
function stopKey(hit: RailHitTarget): string | null {
	if (hit.kind === "toggle" || hit.kind === "plus") return hit.kind;
	if (hit.kind === "menu-trigger") return `menu:${menuTargetKey(hit.target)}`;
	return hit.kind === "action" ? JSON.stringify(hit.action) : null;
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

/** Row 0: `threads` with `folders` flush right, the shown view bright; then a blank row. */
function renderHeader(
	innerWidth: number,
	border: string,
	view: SidebarRailView | null,
	lines: string[],
	hits: RailHitTarget[],
): void {
	const theme = pancodeTheme();
	const word = (id: SidebarRailView): string =>
		id === view || view === null ? theme.style("sectionHeading", id, { bold: true }) : theme.fg("annotation", id);
	if (view === null) lines.push(frameRow(word("threads"), innerWidth, border));
	else {
		hits.push({ kind: "view", y: 0, startX: 0, endX: "threads".length, view: "threads" });
		if (innerWidth - "threads".length - ("folders".length + 1) >= 1) {
			hits.push({ kind: "view", y: 0, startX: innerWidth - 1 - "folders".length, endX: innerWidth, view: "folders" });
		}
		lines.push(frameRow(withRight(word("threads"), `${word("folders")} `, innerWidth), innerWidth, border));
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
	items: ReadonlyArray<SidebarMenuItem>,
	innerWidth: number,
	border: string,
	band: string | null,
	minRow: number,
	limit: number,
	lines: string[],
	hits: RailHitTarget[],
): void {
	const at = items.findIndex((item) => item.enabled && JSON.stringify(item.action) === band);
	const entries = items.map((item) => ({
		label: item.enabled ? item.label : `${item.label} (${item.disabledReason ?? "unavailable"})`,
		enabled: item.enabled,
	}));
	const box = railPopup(entries, at >= 0 ? at : items.findIndex((item) => item.enabled), innerWidth);
	const start = lines.length + box.length <= limit ? lines.length : Math.max(minRow, limit - box.length);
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
		if (row > 0 && item?.enabled)
			hits.push({ kind: "action", y, startX: 0, endX: innerWidth, action: item.action, menu: true });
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
}

/** The rail menu's popup rows above the footer, while it is open and has entries. */
function railMenuRows(frame: RailFrame): number {
	const entries = frame.openMenu?.kind === "rail" ? (frame.snapshot?.appActions.length ?? 0) : 0;
	return entries > 0 ? entries + 2 : 0;
}

/** The FOLDERS view between the header and the footer. */
function renderFoldersRail(
	frame: RailFrame,
	folders: FolderRail,
	focused: boolean,
): { lines: string[]; hits: RailHitTarget[] } {
	const border = pancodeTheme().fg("border", GLYPH.rail);
	const innerWidth = Math.max(1, frame.width - 1);
	const lines: string[] = [];
	const hits: RailHitTarget[] = [];
	renderHeader(innerWidth, border, "folders", lines, hits);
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

/** The THREADS view: threads, then the agents tree, the rail menu's popup when open, and the footer. */
function renderExpandedRail(
	frame: RailFrame & { readonly loading: boolean; readonly withFolders: boolean; readonly turn: TurnState },
): { lines: string[]; hits: RailHitTarget[] } {
	const { snapshot, openMenu, band } = frame;
	const theme = pancodeTheme();
	const border = theme.fg("border", GLYPH.rail);
	const innerWidth = Math.max(1, frame.width - 1);
	const textWidth = Math.max(1, innerWidth - 3);
	const lines: string[] = [];
	const hits: RailHitTarget[] = [];
	renderHeader(innerWidth, border, frame.withFolders ? "threads" : null, lines, hits);
	const headerRows = lines.length;
	const hasFooter = frame.height >= MIN_FOOTER_HEIGHT;
	const footerStart = frame.height - (hasFooter ? FOOTER_ROWS : 0);
	const railRows = railMenuRows(frame);
	const bodyLimit = Math.max(headerRows, footerStart - railRows);
	const agents = snapshot?.agents ?? [];
	// The agents keep room for their heading and a few rows however many threads there are.
	const share = Math.floor((bodyLimit - headerRows) / 2);
	const reserve = agents.length > 0 ? Math.min(2 + agents.length * 2, Math.max(4, share)) : 0;
	const goalLimit = Math.min(bodyLimit, Math.max(headerRows + 2, bodyLimit - reserve));
	const push = (limit: number, content: string, banded: boolean, ...rowHits: readonly RowHit[]): boolean => {
		if (lines.length >= limit) return false;
		for (const hit of rowHits) hits.push({ ...hit, y: lines.length });
		lines.push(frameRow(content, innerWidth, border, banded));
		return true;
	};
	const on = (action: SidebarMenuAction): boolean => openMenu === null && band === JSON.stringify(action);
	const whole = { startX: 0, endX: innerWidth } as const;
	/** A thread or agent: its mark and bold title, then its quiet subtitle, one band and one set of targets. */
	const pair = (
		limit: number,
		mark: string,
		title: string,
		subtitle: string,
		banded: boolean,
		indent: string,
		...rowHits: RowHit[]
	) => {
		if (lines.length + 2 > limit) return false;
		push(limit, `${indent}${mark} ${title}`, banded, ...rowHits);
		push(
			limit,
			`${indent}  ${theme.fg("annotation", clipPlain(subtitle, textWidth - indent.length))}`,
			banded,
			...rowHits,
		);
		return true;
	};

	if (snapshot === null && frame.loading) push(goalLimit, theme.fg("annotation", `Loading${GLYPH.ellipsis}`), false);
	for (const goal of snapshot?.goals ?? []) {
		if (!renderGoal(goal) || lines.length >= goalLimit) break;
	}

	function renderGoal(goal: SidebarGoalItem): boolean {
		const target: SidebarRailMenuTarget = { kind: "goal", id: goal.row.id };
		const mark = goal.row.current ? goalMark(goal.row, frame.turn) : goal.mark;
		const { glyph, tone } = RAIL_MARKS[mark];
		const quiet = goal.row.state === "Settled" || goal.row.state === "Archived";
		const title = theme.style(quiet ? "secondaryDescription" : "body", clipPlain(goal.label, textWidth), {
			bold: true,
		});
		const placed = pair(
			goalLimit,
			theme.fg(tone, glyph),
			title,
			goalSubtitle(goal, mark),
			on(goal.primaryAction),
			"",
			{ kind: "action", ...whole, action: goal.primaryAction },
			{ kind: "row-context", ...whole, target },
		);
		if (!placed) return false;
		if (sameMenuTarget(openMenu, target))
			renderPopupRows(goal.menu, innerWidth, border, band, headerRows, bodyLimit, lines, hits);
		if (!goal.expanded) return true;
		const facts = [
			goal.folderCount > 1 ? `${goal.folderCount} folders` : "",
			goal.row.steps && goal.progress !== null ? meter(goal.row.steps) : "",
			goal.progress ?? "",
			goal.row.activeRuns > 0 ? `${goal.row.activeRuns} running` : "",
			goal.row.completedRuns > 0 ? `${goal.row.completedRuns} done` : "",
		].filter((fact) => fact.length > 0);
		if (facts.length > 0) {
			push(goalLimit, `  ${theme.fg("attention", clipPlain(facts.join(" "), textWidth))}`, on(goal.toggleAction), {
				kind: "action",
				...whole,
				action: goal.toggleAction,
			});
		}
		for (const member of goal.members) {
			const memberTarget: SidebarRailMenuTarget = { kind: "member", id: member.sessionId };
			const marker = theme.fg(
				member.current ? "selectedOption" : "annotation",
				member.current ? GLYPH.running : GLYPH.sep,
			);
			const text = clipPlain(
				member.folder ? `${member.label} ${GLYPH.sep} ${member.folder}` : member.label,
				textWidth - 2,
			);
			push(
				goalLimit,
				`  ${marker} ${theme.fg(member.current ? "body" : "secondaryDescription", text)}`,
				on(member.action),
				{ kind: "action", ...whole, action: member.action },
				{ kind: "row-context", ...whole, target: memberTarget },
			);
			if (sameMenuTarget(openMenu, memberTarget))
				renderPopupRows(member.menu, innerWidth, border, band, headerRows, bodyLimit, lines, hits);
			if (member.usage) push(goalLimit, `    ${theme.fg("annotation", clipPlain(member.usage, textWidth - 2))}`, false);
		}
		return true;
	}

	/** A blank row, then `word` with the live count flush right, amber while one of them waits on the operator. */
	const heading = (limit: number, word: string, live: number, waiting: boolean): void => {
		push(limit, "", false);
		const count = live > 0 ? `${theme.fg(waiting ? "warning" : "annotation", String(live))} ` : "";
		push(limit, withRight(theme.style("sectionHeading", word, { bold: true }), count, innerWidth), false);
	};
	/** An agent's row pair, indented under its creator, then its popup while open; false once it no longer fits. */
	const agentRows = (agent: SidebarAgentItem): boolean => {
		const indent = "  ".repeat(Math.min(agent.depth, MAX_AGENT_INDENT));
		const width = Math.max(1, textWidth - indent.length);
		const markKey = agent.self === true ? turnMark(frame.turn) : agent.mark;
		const { glyph, tone } = RAIL_MARKS[markKey];
		const label = clipPlain(agent.label, width);
		const title = agent.reachable
			? theme.style(markKey === "settled" ? "secondaryDescription" : "body", label, { bold: true })
			: theme.fg("annotation", label);
		const mark = theme.fg(agent.reachable ? tone : "annotation", glyph);
		const target = agentTarget(agent);
		const action = agent.primaryAction;
		const context: RowHit[] = agent.menu.length > 0 ? [{ kind: "row-context", ...whole, target }] : [];
		const placed = pair(
			bodyLimit,
			mark,
			title,
			agent.subtitle,
			on(action),
			indent,
			{ kind: "action", ...whole, action },
			...context,
		);
		if (placed && sameMenuTarget(openMenu, target))
			renderPopupRows(agent.menu, innerWidth, border, band, headerRows, bodyLimit, lines, hits);
		return placed;
	};

	// Agents: one tree; the count is the live and waiting agents of this session's own, never itself or a stranger.
	if (agents.length > 0 && lines.length + 4 <= bodyLimit) {
		const counted = agents.filter((agent) => agent.reachable && agent.self !== true);
		const waiting = counted.filter((agent) => agent.mark === "needs").length;
		heading(bodyLimit, "agents", waiting + counted.filter((agent) => agent.mark === "live").length, waiting > 0);
		for (const agent of agents) if (!agentRows(agent)) break;
	}

	while (lines.length < bodyLimit) lines.push(frameRow("", innerWidth, border));
	if (railRows > 0)
		renderPopupRows(snapshot?.appActions ?? [], innerWidth, border, band, headerRows, footerStart, lines, hits);
	if (hasFooter) renderFooter(innerWidth, border, band, lines, hits);
	return { lines: lines.slice(0, frame.height), hits };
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
const RAIL_LOCAL_ACTIONS: ReadonlySet<SidebarMenuAction["kind"]> = new Set([
	"toggle-goal",
	"goal-filter",
	"goal-section",
]);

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
};

/** The footer's words for the THREADS view's selected row. */
function threadsHint(
	stop: FocusStop | undefined,
	openMenu: SidebarRailMenuTarget | null,
	contextTargetFor: (stop: FocusStop | undefined) => SidebarRailMenuTarget | null,
	withFolders: boolean,
): RailFocusHint {
	const hit = stop?.hit;
	const enter =
		hit === undefined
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
								: hit.action.kind === "agent"
									? hit.action.op
									: ENTER_WORDS[hit.action.kind]
							: null;
	const extra: string[] = [];
	if (openMenu === null && contextTargetFor(stop) !== null) {
		extra.push("m menu");
		if (hit?.kind === "action" && hit.action.kind === "open-goal") extra.push("Space details");
	}
	if (withFolders && openMenu === null) extra.push("Tab folders");
	return { owner: "Threads rail", enter, escBack: openMenu !== null, ...(extra.length > 0 ? { extra } : {}) };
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
	toggle(): void;
	setView(view: SidebarRailView): void;
	plus(): void;
	focus(): void;
	/** A right press: the rail takes the keyboard and opens `target`'s popup, or closes it when it is open. */
	contextMenu(target: SidebarRailMenuTarget, y: number): void;
	/** The pointer over stop `key` or folder `folder`, null when off them; true when the band moved. */
	hover(key: string | null, folder: FolderHit | null): boolean;
	trigger(action: SidebarMenuAction): void;
	closeMenu(): void;
}

/**
 * A pointer event over the rail: the stub expands it; motion moves the band; the header switches view; the footer
 * starts a thread, opens the rail menu or collapses; a folder row selects, toggles at its chevron or on a double
 * click; a THREADS row runs its action; a right press opens the row's popup, or the rail menu off a row.
 */
function railMouse(event: TuiMouseEvent, ctx: RailMouseContext): { handled: true; render: boolean } | undefined {
	if (event.shift || event.ctrl || event.alt) return undefined;
	if (event.x < 0 || event.x >= ctx.width || event.y < 0 || event.y >= ctx.height) return undefined;
	if (!ctx.live()) return undefined;
	const at = <K extends RailHitTarget["kind"]>(kind: K): Extract<RailHitTarget, { kind: K }> | undefined =>
		ctx.hits.find(
			(hit): hit is Extract<RailHitTarget, { kind: K }> =>
				hit.kind === kind && hit.y === event.y && event.x >= hit.startX && event.x < hit.endX,
		);
	const done = { handled: true, render: true } as const;
	const folderHit = at("folder");
	if (event.type === "move") {
		if (ctx.collapsed) return { handled: true, render: false };
		const key = folderHit && !ctx.menuOpen ? null : stopAt(ctx.hits, ctx.menuOpen, event.x, event.y);
		return { handled: true, render: ctx.hover(key, ctx.menuOpen ? null : (folderHit?.hit ?? null)) };
	}
	if (event.type === "wheel") {
		ctx.folders?.scroll(Math.sign(event.wheelDelta ?? 0) * 3);
		return ctx.folders ? done : undefined;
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
		return { handled: true, render: event.button === "left" };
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
	const viewHit = at("view");
	const menuHit = at("menu-trigger");
	const actionHit = at("action");
	if (viewHit) ctx.setView(viewHit.view);
	else if (at("plus")) ctx.plus();
	else if (at("toggle")) ctx.toggle();
	else if (menuHit) ctx.contextMenu(menuHit.target, event.y);
	else if (ctx.menuOpen) {
		if (actionHit?.menu === true) ctx.trigger(actionHit.action);
		else ctx.closeMenu();
	} else if (folderHit && ctx.folders) {
		ctx.focus();
		ctx.folders.press(folderHit.hit, event.x);
	} else if (actionHit) ctx.trigger(actionHit.action);
	else if (ctx.folders?.closeMenu() !== true) return { handled: true, render: false };
	return done;
}

/** Whether the row a popup belongs to is still in `snap`. */
function menuTargetPresent(snap: SidebarNavSnapshot, target: SidebarRailMenuTarget): boolean {
	if (target.kind === "rail") return true;
	if (target.kind === "run") return snap.agents.some((agent) => agent.runId === target.id);
	if (target.kind === "agent") return snap.agents.some((agent) => agent.address === target.id);
	return snap.goals.some((goal) =>
		target.kind === "goal" ? goal.row.id === target.id : goal.members.some((member) => member.sessionId === target.id),
	);
}

/** What the THREADS view's keys reach while the rail holds the keyboard. */
interface ThreadsKeyContext {
	readonly menuOpen: boolean;
	readonly withFolders: boolean;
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
	trigger(action: SidebarMenuAction): void;
	requestRender(): void;
}

/**
 * A key on THREADS: `+` starts a thread, Esc closes the popup or gives the keyboard back, Up and Down walk the stops,
 * Left closes the popup or folds the thread, `m` or Right opens the row's popup, Space folds and Enter activates.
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
	const delta = matchesKey(data, "up") ? -1 : matchesKey(data, "down") ? 1 : 0;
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
	} else if (data === "m" || matchesKey(data, "right")) {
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
const SGR_MOUSE = new RegExp(`${ESC}\\[<\\d+;(\\d+);\\d+[Mm]`, "gu");

/** True when `data` ends with an SGR pointer report outside `width` cells, or a focus-out report. */
function pointerLeftRail(data: string, width: number): boolean {
	if (data.includes(FOCUS_OUT)) return true;
	let lastColumn: number | null = null;
	for (const match of data.matchAll(SGR_MOUSE)) lastColumn = Number(match[1]);
	return lastColumn !== null && lastColumn > width;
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
	readonly viewportRows: number;
	readonly revision: number;
	readonly openMenu: SidebarRailMenuTarget | null;
	readonly view: SidebarRailView;
	readonly focused: boolean;
	readonly loading: boolean;
	readonly narrowCollapsed: boolean;
	readonly hasSnapshot: boolean;
	readonly cached: RailCacheEntry | null;
	attentionCount(): number;
	turnState(): TurnState;
	band(): string | null;
	keyedStops(): boolean;
	resolveSelection(): boolean;
	draw(width: number, height: number, turn: TurnState, shown: string | null): { lines: string[]; hits: RailHitTarget[] };
	onHide(): void;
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
	const targetWidth = resolveRailWidth(input.width, input.expanded, input.terminalColumns);
	if (targetWidth <= 0) {
		input.onHide();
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
		`${targetWidth}|${height}|${effectiveExpanded ? 1 : 0}|${input.revision}|${skinEpoch()}|${attentionCount}|${menuTargetKey(input.openMenu)}|${input.view}|${input.focused ? 1 : 0}|${turn}|${shown}`;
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

/**
 * Create the managed-window Threads/Fleet side rail controller and MouseRegion component.
 * Defaults to collapsed (`false`) unless the caller explicitly passes `initialExpanded`.
 */
export function createSidebarRail(options: SidebarRailOptions): SidebarRail {
	let expanded = options.initialExpanded ?? false;
	let view: SidebarRailView = "threads";
	let folders: { view: FolderRail; tree: FolderTree; readLinked: () => readonly string[] } | null = null;
	let currentSnapshot: SidebarNavSnapshot | null = null;
	let openMenuTarget: SidebarRailMenuTarget | null = null;
	let focused = false;
	/** The selected stop's key, and its index for choosing a neighbour when that row disappears. */
	let selectedKey: string | null = null;
	let selectedIndex = 0;
	/** The stop under the pointer, which the band shows until the pointer leaves or a key moves the selection. */
	let hoverKey: string | null = null;
	/** The trigger a keyboard-opened menu returns the selection to when it closes. */
	let menuReturnKey: string | null = null;
	let loading = false;
	let disposed = false;
	/** True while the user wants the rail expanded but the viewport is too narrow to show it. */
	let narrowCollapsed = false;
	let refreshSeq = 0;
	let revision = 0;
	let pendingRefresh: NodeJS.Immediate | undefined;
	let historyDirty = true;
	let hitTargets: RailHitTarget[] = [];
	let renderedWidth = 0;
	let renderedHeight = 0;
	let cached: RailCacheEntry | null = null;

	/** The layout stops drawing the rail below this width without rendering it again (`layout.ts`). */
	const drawable = (): boolean => {
		const cols = options.getTerminalColumns?.();
		return !disposed && (cols === undefined || cols >= MIN_SIDEBAR_RAIL_TERMINAL_WIDTH);
	};

	/** True when the terminal has enough columns to show an expanded rail without clipping the main column. */
	const canExpand = (): boolean => drawable() && canExpandAtWidth(options.getTerminalColumns?.());

	const bump = (): void => {
		revision += 1;
		cached = null;
	};

	const repaint = (): void => {
		bump();
		options.requestRender();
	};

	/** The FOLDERS view, built on first use; its linked roots are re-read each time it is asked for afresh. */
	const foldersView = (rereadLinked: boolean): FolderRail | null => {
		if (options.folders === undefined) return null;
		if (folders === null) {
			const made = options.folders(repaint);
			folders = {
				tree: made.tree,
				readLinked: made.readLinked,
				view: createFolderRail({ tree: made.tree, menu: made.menu, requestRender: repaint }),
			};
		} else if (rereadLinked) folders.tree.setLinked(folders.readLinked());
		return folders.view;
	};

	const setView = (next: SidebarRailView): void => {
		if (next === "folders" && foldersView(true) === null) return;
		view = next;
		setMenu(null);
		hoverKey = null;
		folders?.view.hover(null);
		folders?.view.closeMenu();
		options.onFocusChange?.();
		repaint();
	};

	/** Show `folder` on FOLDERS, selected; with `menu`, open its folder menu once it is listed. */
	const revealFolder = (folder: string, menu = false): boolean => {
		const rail = foldersView(true);
		if (rail === null || disposed) return false;
		setExpanded(true);
		if (view !== "folders") setView("folders");
		// Asked to show a folder, the rail takes the keyboard so the selection is drawn and arrows start from it.
		if (canFocus()) setFocused(true);
		void rail.reveal(folder).then((found) => {
			if (found && menu) rail.openMenu();
		});
		return true;
	};

	/** `new`: the folder menu of the selected folder, or on THREADS of this session's folder. */
	const plus = (): void => {
		setMenu(null);
		if (view === "folders" && folders !== null) {
			if (canFocus()) setFocused(true);
			if (!folders.view.menuOpen()) folders.view.openMenu();
			return;
		}
		revealFolder(currentSnapshot?.currentCwd ?? process.cwd(), true);
	};

	/** Every way a menu opens or closes; a closing menu hands the selection back to its trigger. */
	const setMenu = (next: SidebarRailMenuTarget | null): void => {
		openMenuTarget = next;
		if (next === null && menuReturnKey !== null) {
			selectedKey = menuReturnKey;
			menuReturnKey = null;
		}
	};

	const setFocused = (next: boolean): void => {
		if (focused === next) return;
		focused = next;
		menuReturnKey = null;
		options.onFocusChange?.();
		options.requestRender();
	};

	const refresh = async (history = true): Promise<SidebarNavSnapshot | null> => {
		if (disposed) return null;
		const seq = ++refreshSeq;
		loading = true;
		try {
			const snap = await options.getNav().readSnapshot(history);
			if (disposed || seq !== refreshSeq) return null;
			currentSnapshot = snap;
			loading = false;
			if (openMenuTarget !== null && !menuTargetPresent(snap, openMenuTarget)) setMenu(null);
			bump();
			options.requestRender();
			return snap;
		} catch (error) {
			if (disposed || seq !== refreshSeq) return null;
			options.onError?.(`Could not refresh sidebar: ${error instanceof Error ? error.message : String(error)}`);
			loading = false;
			bump();
			options.requestRender();
			return currentSnapshot;
		}
	};

	const scheduleRefresh = (history = false): void => {
		if (!expanded || !canExpand() || disposed) return;
		historyDirty ||= history;
		if (pendingRefresh) return;
		pendingRefresh = setImmediate(() => {
			pendingRefresh = undefined;
			if (!expanded || !canExpand() || disposed) return;
			const readHistory = historyDirty;
			historyDirty = false;
			void refresh(readHistory);
		});
	};

	const cancelPending = (): void => {
		clearImmediate(pendingRefresh);
		pendingRefresh = undefined;
	};

	const setExpanded = (next: boolean): void => {
		if (disposed || expanded === next) return;
		expanded = next;
		narrowCollapsed = false;
		setMenu(null);
		hoverKey = null;
		folders?.view.hover(null);
		if (!next) setFocused(false);
		bump();
		const active = expanded && canExpand();
		options.onExpandedChange?.(active);
		if (active) scheduleRefresh(true);
		else {
			cancelPending();
			refreshSeq++;
		}
		options.requestRender();
	};

	const toggle = (toggleOptions?: { readonly fromLeader?: boolean }): boolean => {
		if (disposed) return false;
		const allowed =
			toggleOptions?.fromLeader === true && options.canToggleFromLeader !== undefined
				? options.canToggleFromLeader()
				: options.canInteract();
		if (!allowed) return false;
		if (!canExpand()) {
			options.onActionOutcome?.({
				kind: "workspace",
				outcome: {
					status: "blocked",
					reason: `Widen the terminal to at least ${MIN_EXPANDED_RAIL_TERMINAL_WIDTH} columns to expand the side rail.`,
				},
			});
			return false;
		}
		setExpanded(!expanded);
		return true;
	};

	const toggleMenu = (target: SidebarRailMenuTarget): boolean => {
		if (disposed || !expanded || !canExpand() || !options.canInteract()) return false;
		setMenu(sameMenuTarget(openMenuTarget, target) ? null : target);
		bump();
		options.requestRender();
		return true;
	};

	/** Open `target`'s popup with its first entry selected; Esc or a choice returns the selection to `returnKey`. */
	const openMenuFrom = (target: SidebarRailMenuTarget, returnKey: string | null): void => {
		const opening = !sameMenuTarget(openMenuTarget, target);
		if (opening) {
			folders?.view.closeMenu();
			folders?.view.hover(null);
		}
		if (toggleMenu(target) && opening) {
			menuReturnKey = returnKey;
			selectedKey = null;
			selectedIndex = 0;
			hoverKey = null;
		}
	};

	const closeMenu = (): void => {
		if (openMenuTarget === null) return;
		setMenu(null);
		bump();
		options.requestRender();
	};

	const triggerAction = async (action: SidebarMenuAction): Promise<void> => {
		if (disposed || !options.canInteract()) return;
		setMenu(null);
		hoverKey = null;
		folders?.view.hover(null);
		// A destination takes the keyboard with it; a fold, filter or section change stays on the rail.
		if (!RAIL_LOCAL_ACTIONS.has(action.kind)) setFocused(false);
		bump();
		options.requestRender();
		try {
			const outcome = await options.getNav().runAction(action);
			if (disposed) return;
			options.onActionOutcome?.(outcome);
		} catch (error) {
			if (!disposed) options.onError?.(`Sidebar action failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	};

	if (expanded && canExpand()) scheduleRefresh(true);

	const stops = (): FocusStop[] => focusStops(hitTargets, openMenuTarget !== null);

	/** Keep the selection on a drawn stop: the same key, else the stop now at its index. True when it moved. */
	const resolveSelection = (): boolean => {
		const current = stops();
		const index = current.findIndex((stop) => stop.key === selectedKey);
		const stop = index >= 0 ? current[index] : current[Math.max(0, Math.min(selectedIndex, current.length - 1))];
		if (stop === undefined) return false;
		selectedIndex = current.indexOf(stop);
		if (stop.key === selectedKey) return false;
		selectedKey = stop.key;
		return true;
	};

	/** The rail's own stops take the keys: THREADS while focused, or a popup open over either view. */
	const keyedStops = (): boolean => openMenuTarget !== null || (focused && view === "threads");

	/**
	 * What the band shows: the stop under the pointer; else the keyboard's selection while the stops take the keys;
	 * else, on THREADS, the current thread, so it stays marked without a `This thread` row.
	 */
	const band = (): string | null => {
		if (hoverKey !== null) return hoverKey;
		if (keyedStops()) return selectedKey;
		const current = view === "threads" ? currentSnapshot?.goals.find((goal) => goal.row.current) : undefined;
		return current ? JSON.stringify(current.primaryAction) : null;
	};

	const selectedStop = (): FocusStop | undefined => stops().find((stop) => stop.key === selectedKey);

	const contextTargetFor = (stop: FocusStop | undefined): SidebarRailMenuTarget | null => {
		if (stop === undefined || openMenuTarget !== null) return null;
		const hit = hitTargets.find((candidate) => candidate.kind === "row-context" && candidate.y === stop.y);
		return hit?.kind === "row-context" ? hit.target : null;
	};

	const activate = (stop: FocusStop): void => {
		const hit = stop.hit;
		if (hit.kind === "toggle") toggle();
		else if (hit.kind === "plus") plus();
		else if (hit.kind === "menu-trigger") openMenuFrom(hit.target, stop.key);
		else if (hit.kind === "action") void triggerAction(hit.action);
	};

	const canFocus = (): boolean =>
		canExpand() && (options.canToggleFromLeader ?? options.canInteract)() && renderedWidth > 0;

	const isFocused = (): boolean => {
		// Losing the pane or narrow-collapsing gives the keyboard back for good: a later grow restores the rail, not its focus.
		if (focused && !canExpand()) {
			focused = false;
			menuReturnKey = null;
		}
		return focused && expanded && canExpand();
	};

	/** The rail menu or a popup open over FOLDERS takes the THREADS keys; otherwise FOLDERS keys go to its view. */
	const folderKeys = (): FolderRail | null =>
		view === "folders" && openMenuTarget === null ? (folders?.view ?? null) : null;

	const focusHint = (): RailFocusHint => {
		const rail = folderKeys();
		return rail !== null
			? { owner: "Folders rail", escBack: rail.menuOpen(), ...rail.hint() }
			: threadsHint(selectedStop(), openMenuTarget, contextTargetFor, options.folders !== undefined);
	};

	const handleFocusKey = (data: string): boolean => {
		if (!isFocused()) return false;
		// A key moves the selection, so the band leaves the pointer's row and follows the keyboard.
		hoverKey = null;
		const handled = routeFocusKey(data);
		// The footer refreshed before this key landed; it has to read the selection the key left.
		if (handled) options.onFocusChange?.();
		return handled;
	};

	const routeFocusKey = (data: string): boolean => {
		if (matchesKey(data, "tab") && options.folders !== undefined) {
			setView(view === "threads" ? "folders" : "threads");
			return true;
		}
		const rail = folderKeys();
		if (rail !== null) {
			if (matchesKey(data, "escape") && !rail.closeMenu()) setFocused(false);
			else if (matchesKey(data, "escape")) return true;
			else return rail.handleKey(data);
			return true;
		}
		return threadsKey(data, {
			menuOpen: openMenuTarget !== null,
			withFolders: options.folders !== undefined,
			stops,
			selected: selectedStop,
			select: (stop) => {
				selectedKey = stop.key;
				const index = stops().findIndex((candidate) => candidate.key === stop.key);
				if (index >= 0) selectedIndex = index;
			},
			contextTarget: contextTargetFor,
			expanded: (threadId) => currentSnapshot?.goals.find((item) => item.row.id === threadId)?.expanded === true,
			openMenu: openMenuFrom,
			closeMenu,
			blur: () => setFocused(false),
			plus,
			activate,
			trigger: (action) => void triggerAction(action),
			requestRender: options.requestRender,
		});
	};

	/** Draw the expanded rail on `band`. */
	const draw = (width: number, height: number, turn: TurnState, shown: string | null) => {
		const frame = { width, height, snapshot: currentSnapshot, openMenu: openMenuTarget, band: shown };
		const folderView = view === "folders" ? foldersView(false) : null;
		return folderView !== null
			? renderFoldersRail(frame, folderView, focused)
			: renderExpandedRail({ ...frame, loading, withFolders: options.folders !== undefined, turn });
	};

	const noteNarrowCollapse = (): void => {
		if (!expanded || narrowCollapsed) return;
		narrowCollapsed = true;
		cancelPending();
		options.onExpandedChange?.(false);
	};

	const inner: Component = {
		render(width: number): string[] {
			const result = renderRailFrame({
				width,
				expanded,
				terminalColumns: options.getTerminalColumns?.(),
				viewportRows: options.getViewportRows?.() ?? 24,
				revision,
				openMenu: openMenuTarget,
				view,
				focused,
				loading,
				narrowCollapsed,
				hasSnapshot: currentSnapshot !== null,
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
				onHide: noteNarrowCollapse,
				onNarrowCollapse: noteNarrowCollapse,
				onClearNarrow: () => {
					narrowCollapsed = false;
				},
				onNeedsRefresh: () => scheduleRefresh(true),
				onDropFocus: () => queueMicrotask(() => setFocused(false)),
				onCloseMenu: () => setMenu(null),
			});
			hitTargets = result.hits;
			renderedWidth = result.width;
			renderedHeight = result.height;
			cached = result.cached;
			return result.lines;
		},
		invalidate(): void {
			cached = null;
		},
	};

	const hover = (key: string | null, folder: FolderHit | null): boolean => {
		const folderMoved = folders?.view.hover(folder) === true;
		if (key === hoverKey && !folderMoved) return false;
		hoverKey = key;
		// The pointer and the keyboard share one selection, so arrows continue from the row the pointer left.
		if (key !== null && keyedStops()) {
			selectedKey = key;
			const index = stops().findIndex((candidate) => candidate.key === key);
			if (index >= 0) selectedIndex = index;
		}
		bump();
		return true;
	};

	const handleMouse = (event: TuiMouseEvent) =>
		railMouse(event, {
			live: () => !disposed && options.canInteract(),
			width: renderedWidth,
			height: renderedHeight,
			hits: hitTargets,
			collapsed: !expanded || !canExpand() || renderedWidth < EXPANDED_RAIL_MIN_WIDTH,
			folders: view === "folders" ? (folders?.view ?? null) : null,
			menuOpen: openMenuTarget !== null,
			toggle: () => void toggle(),
			setView,
			plus,
			focus: () => canFocus() && setFocused(true),
			contextMenu: (target, y) => {
				if (canFocus()) setFocused(true);
				const row = hitTargets.find(
					(hit) => hit.y === y && (hit.kind === "menu-trigger" || (hit.kind === "action" && hit.menu !== true)),
				);
				openMenuFrom(target, row ? stopKey(row) : selectedKey);
			},
			hover,
			trigger: (action) => void triggerAction(action),
			closeMenu,
		});

	const component = new MouseRegion(inner, handleMouse);

	return {
		component,
		isExpanded: () => expanded && canExpand(),
		setExpanded,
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
		handleFocusKey,
		focusHint,
		snapshot: () => currentSnapshot,
		refresh,
		scheduleRefresh,
		revealFolder: (folder) => revealFolder(folder),
		trackPointer(data: string): void {
			if (disposed || !pointerLeftRail(data, renderedWidth)) return;
			if (hover(null, null)) options.requestRender();
		},
		dispose(): void {
			disposed = true;
			focused = false;
			refreshSeq += 1;
			clearImmediate(pendingRefresh);
			openMenuTarget = null;
			cached = null;
			hitTargets = [];
		},
	};
}
