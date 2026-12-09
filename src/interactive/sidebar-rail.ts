// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * PanTerm's Goals/Fleet side rail (Sidebar C).
 *
 * Renders the operator's goals, their member sessions and Fleet runs beside the transcript from the navigation
 * snapshot alone; rendering never opens a store. Icons are rail sprites: pixels where Kitty graphics reach the screen,
 * glyphs elsewhere. Starts collapsed unless the caller says otherwise, and expand/collapse works through a mouse
 * control and the `pancode.sidebar.toggle` keyboard action. Focused (keys spec row F), Up and Down walk the same
 * targets a click reaches, Enter runs the click's action and Esc backs out one layer.
 */

import { terminalHost } from "../core/terminal-host.js";
import { asciiOnly } from "../core/terminal-preferences.js";
import type { RailSprite } from "../domains/session/thread-contract.js";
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
import type {
	SidebarGoalItem,
	SidebarGoalSectionId,
	SidebarMenuAction,
	SidebarMenuItem,
	SidebarNavSnapshot,
	SidebarRunItem,
} from "./sidebar-nav-model.js";
import { GLYPH, padAnsi, pancodeTheme } from "./theme/index.js";
import { disposeRailSprites, railSprite } from "./theme/rail-sprites.js";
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
	| { readonly kind: "run" | "goal" | "member"; readonly id: string }
	| { readonly kind: "rail" };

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
	/** Discoverable keyboard label (e.g. "Alt+H" or "Ctrl+G H"), or null when unbound. */
	readonly getToggleKeyLabel?: () => string | null;
	/** Lightweight count of fleet runs needing operator attention while collapsed, avoiding disk/IPC work. */
	readonly getAttentionCount?: () => number;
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
			/** A row of the open inline menu. */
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

function frameRow(content: string, innerWidth: number, border: string): string {
	const clipped =
		visibleWidth(content) > innerWidth ? truncateToWidth(content, innerWidth, GLYPH.ellipsis, false) : content;
	return `${padAnsi(clipped, innerWidth)}${border}`;
}

/** Icon for the rail slot `placement`, stable across frames; padded with one trailing column beside text. */
function sprite(id: RailSprite, placement: string, pad = true): string {
	return railSprite(id, placement, asciiOnly(), pad);
}

/** `text` clipped to `width` cells, so a row is never cut through a sprite. */
function clip(text: string, width: number): string {
	return truncateToWidth(text, Math.max(1, width), GLYPH.ellipsis, false);
}

/** `left` with `right` flush against the row's end when both fit, else `left` alone. */
function withRight(left: string, right: string, innerWidth: number): string {
	const gap = innerWidth - visibleWidth(left) - visibleWidth(right);
	return gap >= 1 ? `${left}${" ".repeat(gap)}${right}` : left;
}

function runGlyph(run: SidebarRunItem): {
	glyph: string;
	tone: "warning" | "attention" | "success" | "error" | "annotation";
} {
	if (run.needsInput) return { glyph: GLYPH.warn, tone: "warning" };
	if (run.live) return { glyph: GLYPH.running, tone: "attention" };
	if (run.status === "completed") return { glyph: GLYPH.ok, tone: "success" };
	if (run.status === "failed" || run.status === "aborted" || run.status === "dead") {
		return { glyph: GLYPH.error, tone: "error" };
	}
	return { glyph: GLYPH.sep, tone: "annotation" };
}

function renderInlineMenuRows(
	items: ReadonlyArray<SidebarMenuItem>,
	innerWidth: number,
	border: string,
	startRow: number,
	maxRows: number,
	lines: string[],
	hits: RailHitTarget[],
): number {
	const theme = pancodeTheme();
	let row = startRow;
	for (const menuItem of items) {
		if (row >= maxRows) break;
		const prefix = `  ${GLYPH.subProcess} `;
		const labelWidth = Math.max(1, innerWidth - visibleWidth(prefix) - 1);
		const label = menuItem.enabled ? menuItem.label : `${menuItem.label} (${menuItem.disabledReason ?? "unavailable"})`;
		const text = truncateToWidth(label, labelWidth, GLYPH.ellipsis, false);
		const styled = `${theme.fg("annotation", prefix)}${theme.fg(menuItem.enabled ? "commandHint" : "annotation", text)}`;
		lines.push(frameRow(styled, innerWidth, border));
		if (menuItem.enabled)
			hits.push({ kind: "action", y: row, startX: 0, endX: innerWidth, action: menuItem.action, menu: true });
		row += 1;
	}
	return row;
}

/** A four-cell bar for a known denominator. */
function meter(steps: { readonly done: number; readonly total: number }): string {
	const filled = Math.max(0, Math.min(4, Math.floor((4 * steps.done) / Math.max(1, steps.total))));
	return `${GLYPH.meterFull.repeat(filled)}${GLYPH.meterEmpty.repeat(4 - filled)}`;
}

function renderCollapsedRail(
	width: number,
	height: number,
	attentionCount: number,
): { lines: string[]; hits: RailHitTarget[] } {
	const theme = pancodeTheme();
	const border = theme.fg("border", GLYPH.rail);
	const innerWidth = Math.max(1, width - 1);
	const lines: string[] = [];
	const marks: readonly RailSprite[] = ["expand", "folder", "goal", attentionCount > 0 ? "input" : "steps"];
	for (let y = 0; y < height; y += 1) {
		const mark = marks[y];
		lines.push(frameRow(mark === undefined ? "" : sprite(mark, `stub:${y}`, false), innerWidth, border));
	}
	const hits: RailHitTarget[] = [];
	for (let y = 0; y < height; y += 1) {
		hits.push({ kind: "toggle", y, startX: 0, endX: width });
	}
	return { lines, hits };
}

/**
 * Row 0: the collapse control, the THREADS | FOLDERS switch, `+` for the selected folder's menu (or a new thread in
 * this folder on THREADS), and the toggle key when it fits.
 */
function renderHeader(
	innerWidth: number,
	border: string,
	view: SidebarRailView | null,
	toggleKeyLabel: string | null,
	lines: string[],
	hits: RailHitTarget[],
): void {
	const theme = pancodeTheme();
	const collapse = sprite("collapse", "header");
	let x = visibleWidth(collapse);
	const keyText = toggleKeyLabel?.trim() ?? "";
	if (view === null) {
		const title = `${collapse}${theme.style("sectionHeading", "Threads", { bold: true })}`;
		lines.push(
			frameRow(
				keyText.length > 0 ? withRight(title, `${theme.fg("keyboardHint", keyText)} `, innerWidth) : title,
				innerWidth,
				border,
			),
		);
		hits.push({ kind: "toggle", y: 0, startX: 0, endX: innerWidth });
		return;
	}
	hits.push({ kind: "toggle", y: 0, startX: 0, endX: x });
	const sep = innerWidth >= 24 ? ` ${GLYPH.rail} ` : GLYPH.rail;
	let text = collapse;
	for (const [name, id] of [
		["THREADS", "threads"],
		["FOLDERS", "folders"],
	] as const) {
		if (id === "folders") {
			text += theme.fg("border", sep);
			x += visibleWidth(sep);
		}
		text += id === view ? theme.style("sectionHeading", name, { bold: true }) : theme.fg("annotation", name);
		hits.push({ kind: "view", y: 0, startX: x, endX: x + name.length, view: id });
		x += name.length;
	}
	const plus = innerWidth - x >= 3;
	const key = keyText.length > 0 && innerWidth - x - (plus ? 3 : 0) >= keyText.length + 2;
	const right = `${key ? `${theme.fg("keyboardHint", keyText)} ` : ""}${plus ? `${theme.fg("commandHint", "+")} ` : ""}`;
	if (plus) hits.push({ kind: "plus", y: 0, startX: innerWidth - 2, endX: innerWidth });
	lines.push(frameRow(right ? withRight(text, right, innerWidth) : text, innerWidth, border));
}

/** The bottom rule and the Settings row. */
function renderFooter(
	innerWidth: number,
	border: string,
	railMenuItems: ReadonlyArray<SidebarMenuItem>,
	lines: string[],
	hits: RailHitTarget[],
): void {
	const theme = pancodeTheme();
	lines.push(`${theme.fg("border", GLYPH.rule.repeat(innerWidth))}${border}`);
	const settingsItem = railMenuItems[0];
	const settingsLabel = settingsItem?.label ?? DEFAULT_SETTINGS_LABEL;
	const settingsText =
		settingsItem?.enabled === false ? theme.fg("annotation", settingsLabel) : theme.fg("commandHint", settingsLabel);
	hits.push({
		kind: "action",
		y: lines.length,
		startX: 0,
		endX: innerWidth,
		action: settingsItem?.action ?? { kind: "open-settings" },
	});
	lines.push(frameRow(` ${settingsText}`, innerWidth, border));
}

const DEFAULT_SETTINGS_LABEL = `Settings${GLYPH.ellipsis}`;

function railMenuItemsOf(snapshot: SidebarNavSnapshot | null): ReadonlyArray<SidebarMenuItem> {
	return (
		snapshot?.appActions ?? [
			{ id: "open-settings", label: DEFAULT_SETTINGS_LABEL, enabled: true, action: { kind: "open-settings" } as const },
		]
	);
}

/** The FOLDERS view between the header rule and the footer. */
function renderFoldersRail(
	width: number,
	height: number,
	folders: FolderRail,
	focused: boolean,
	snapshot: SidebarNavSnapshot | null,
	toggleKeyLabel: string | null,
): { lines: string[]; hits: RailHitTarget[] } {
	const theme = pancodeTheme();
	const border = theme.fg("border", GLYPH.rail);
	const innerWidth = Math.max(1, width - 1);
	const lines: string[] = [];
	const hits: RailHitTarget[] = [];
	renderHeader(innerWidth, border, "folders", toggleKeyLabel, lines, hits);
	if (height <= 1) return { lines, hits };
	lines.push(`${theme.fg("border", GLYPH.rule.repeat(innerWidth))}${border}`);
	const hasFooter = height >= 5;
	const body = folders.render(innerWidth, Math.max(0, height - lines.length - (hasFooter ? 2 : 0)), focused);
	const top = lines.length;
	for (const line of body.lines) lines.push(`${line}${border}`);
	for (const hit of body.hits) hits.push({ kind: "folder", y: top + hit.y, startX: 0, endX: innerWidth, hit });
	if (hasFooter) renderFooter(innerWidth, border, railMenuItemsOf(snapshot), lines, hits);
	return { lines, hits };
}

function renderExpandedRail(
	width: number,
	height: number,
	snapshot: SidebarNavSnapshot | null,
	loading: boolean,
	openMenu: SidebarRailMenuTarget | null,
	toggleKeyLabel: string | null,
	withFolders: boolean,
): { lines: string[]; hits: RailHitTarget[] } {
	const theme = pancodeTheme();
	const border = theme.fg("border", GLYPH.rail);
	const innerWidth = Math.max(1, width - 1);
	const rule = theme.fg("border", GLYPH.rule.repeat(innerWidth));
	const lines: string[] = [];
	const hits: RailHitTarget[] = [];

	renderHeader(innerWidth, border, withFolders ? "threads" : null, toggleKeyLabel, lines, hits);

	if (height <= 1) return { lines, hits };

	// Reserve the bottom two rows for rule + Settings… whenever height permits.
	const hasFooter = height >= 4;
	const footerRows = hasFooter ? 2 : 0;
	const bodyLimit = Math.max(1, height - footerRows);

	if (lines.length < bodyLimit) {
		lines.push(`${rule}${border}`);
	}

	const pushSectionHeading = (title: string, suffix?: string): void => {
		if (lines.length >= bodyLimit) return;
		const head = theme.style("sectionHeading", title, { bold: true });
		const tail = suffix ? ` ${suffix}` : "";
		lines.push(frameRow(` ${head}${tail}`, innerWidth, border));
	};

	const runs = snapshot?.runs ?? [];
	const reservedFleetRows =
		runs.length > 0
			? Math.min(Math.max(4, 1 + runs.length * 2), Math.max(4, Math.floor((bodyLimit - lines.length) / 2)))
			: 2;
	const goalLimit = Math.min(bodyLimit, Math.max(lines.length + 1, bodyLimit - reservedFleetRows));
	const push = (content: string, ...rowHits: readonly RowHit[]): boolean => {
		if (lines.length >= goalLimit) return false;
		for (const hit of rowHits) hits.push({ ...hit, y: lines.length });
		lines.push(frameRow(content, innerWidth, border));
		return true;
	};
	const whole = { startX: 0, endX: innerWidth } as const;

	// Folder filter: the current folder or All folders, view-local.
	const filter = snapshot?.goalFilter;
	if (filter) {
		const icon = sprite(filter.scope === "all" ? "filter" : "folder", "folder");
		const other = theme.fg("commandHint", filter.scope === "all" ? "[folder]" : "[all]");
		const left = `${icon}${theme.fg("secondaryDescription", clip(filter.label, innerWidth - visibleWidth(icon) - visibleWidth(other) - 2))}`;
		push(withRight(left, `${other} `, innerWidth), { kind: "action", ...whole, action: filter.toggle });
	}

	const goals = snapshot?.goals ?? [];
	const primaryGoals = goals.filter((goal) => goal.row.current || goal.section === undefined);
	if (snapshot === null && loading) push(`  ${theme.fg("annotation", `Loading${GLYPH.ellipsis}`)}`);
	else if (primaryGoals.length === 0) push(`  ${theme.fg("annotation", "No goals yet")}`);
	for (const goal of primaryGoals) {
		if (!renderGoal(goal)) break;
	}
	const sectionMeta = (
		section: SidebarGoalSectionId,
		shown: boolean,
	): { readonly label: string; readonly icon: RailSprite } => {
		if (section === "sessions") return { label: "Sessions", icon: shown ? "collapse" : "expand" };
		if (section === "settled") return { label: "Settled", icon: "check" };
		return { label: "Archived", icon: "archive" };
	};
	for (const section of snapshot?.goalSections ?? []) {
		if (section.count === 0) continue;
		const { label: heading, icon } = sectionMeta(section.section, section.shown);
		const label = `${heading} (${section.count})`;
		const text = theme.fg(section.shown ? "selectedOption" : "annotation", label);
		const placed = push(`${sprite(icon, `section:${section.section}`)}${text}`, {
			kind: "action",
			...whole,
			action: section.action,
		});
		if (!placed) break;
		if (section.shown) {
			for (const goal of goals) {
				if (goal.row.current || goal.section !== section.section) continue;
				if (!renderGoal(goal)) break;
			}
		}
	}

	function renderGoal(goal: SidebarGoalItem): boolean {
		const id = goal.row.id;
		const target: SidebarRailMenuTarget = { kind: "goal", id };
		const goalIcon = sprite(goal.sprite, `goal:${id}`);
		// The thread header above the transcript is the one place the current goal is named (product spec §4).
		const label = clip(
			goal.row.current ? "This thread" : goal.label,
			Math.max(1, innerWidth - visibleWidth(goalIcon) - 1),
		);
		const styledLabel = goal.row.current
			? theme.style("selectedOption", label, { bg: "selectionBackground" })
			: theme.fg(goal.row.state === "Settled" || goal.row.state === "Archived" ? "secondaryDescription" : "body", label);
		const head = `${goalIcon}${styledLabel}`;
		const placed = push(
			head,
			{ kind: "action", ...whole, action: goal.primaryAction },
			{ kind: "row-context", ...whole, target },
		);
		if (!placed) return false;
		if (sameMenuTarget(openMenu, target))
			renderInlineMenuRows(goal.menu, innerWidth, border, lines.length, goalLimit, lines, hits);
		// Non-current collapsed goals stay strictly one row; state reads from the row sprite.
		const showSubRows = goal.row.current || goal.expanded;
		if (showSubRows) {
			const tone = goal.row.state === "Needs you" ? "warning" : "annotation";
			const toggleIcon = sprite(goal.expanded ? "collapse" : "expand", `toggle:${id}`);
			push(`  ${toggleIcon}${theme.fg(tone, clip(goal.detail, innerWidth - 2 - visibleWidth(toggleIcon)))}`, {
				kind: "action",
				...whole,
				action: goal.toggleAction,
			});
			const facts = [
				goal.folderCount > 1 ? `${goal.folderCount} folders` : "",
				goal.row.steps && goal.progress !== null ? meter(goal.row.steps) : "",
				goal.progress ?? "",
				goal.row.activeRuns > 0 ? `${goal.row.activeRuns} running` : "",
				goal.expanded && goal.row.completedRuns > 0 ? `${goal.row.completedRuns} done` : "",
			].filter((fact) => fact.length > 0);
			if (facts.length > 0) {
				const stepsIcon = sprite("steps", `steps:${id}`);
				push(`  ${stepsIcon}${theme.fg("attention", clip(facts.join(" "), innerWidth - 2 - visibleWidth(stepsIcon)))}`, {
					kind: "action",
					...whole,
					action: goal.toggleAction,
				});
			}
		}
		if (goal.row.current && !goal.expanded && snapshot?.currentUsage) {
			push(`    ${theme.fg("annotation", clip(snapshot.currentUsage, innerWidth - 4))}`);
		}
		for (const member of goal.expanded ? goal.members : []) {
			const memberTarget: SidebarRailMenuTarget = { kind: "member", id: member.sessionId };
			const marker = theme.fg(
				member.current ? "selectedOption" : "annotation",
				member.current ? GLYPH.running : GLYPH.sep,
			);
			const text = clip(member.folder ? `${member.label} ${GLYPH.sep} ${member.folder}` : member.label, innerWidth - 6);
			push(
				`    ${marker} ${theme.fg(member.current ? "body" : "secondaryDescription", text)}`,
				{ kind: "action", ...whole, action: member.action },
				{ kind: "row-context", ...whole, target: memberTarget },
			);
			if (sameMenuTarget(openMenu, memberTarget)) {
				renderInlineMenuRows(member.menu, innerWidth, border, lines.length, goalLimit, lines, hits);
			}
			if (member.usage) push(`      ${theme.fg("annotation", clip(member.usage, innerWidth - 6))}`);
		}
		return lines.length < goalLimit;
	}

	// Fleet section (worker runs only — never process tabs).
	const attentionCount = snapshot?.needsInputCount ?? runs.filter((run) => run.needsInput).length;
	const activeCount = snapshot?.runningCount ?? runs.filter((run) => run.live).length;
	let fleetSuffix: string | undefined;
	if (attentionCount > 0) {
		fleetSuffix = theme.fg("warning", `${attentionCount}!`);
	} else if (activeCount > 0) {
		fleetSuffix = theme.fg("attention", `${activeCount}`);
	}
	pushSectionHeading(`${GLYPH.workerAgent} Fleet`, fleetSuffix);
	if (runs.length === 0) {
		if (lines.length < bodyLimit) {
			lines.push(frameRow(`  ${theme.fg("annotation", "No live runs")}`, innerWidth, border));
		}
	} else {
		for (const run of runs) {
			if (lines.length >= bodyLimit) break;
			const rowY = lines.length;
			const marker = runGlyph(run);
			const prefix = ` ${theme.fg(marker.tone, marker.glyph)} `;
			const prefixWidth = 3;
			const textBudget = Math.max(1, innerWidth - prefixWidth - 1);
			const clippedLabel = truncateToWidth(run.label, textBudget, GLYPH.ellipsis, false);
			const labelStyled = run.needsInput
				? theme.fg("warning", clippedLabel)
				: run.live
					? theme.fg("body", clippedLabel)
					: theme.fg("secondaryDescription", clippedLabel);
			lines.push(frameRow(`${prefix}${labelStyled}`, innerWidth, border));
			const target: SidebarRailMenuTarget = { kind: "run", id: run.runId };
			hits.push({
				kind: "action",
				y: rowY,
				startX: 0,
				endX: innerWidth,
				action: run.primaryAction,
			});
			hits.push({ kind: "row-context", y: rowY, startX: 0, endX: innerWidth, target });
			if (sameMenuTarget(openMenu, target) && lines.length < bodyLimit) {
				renderInlineMenuRows(run.menu, innerWidth, border, lines.length, bodyLimit, lines, hits);
			}
			if (lines.length < bodyLimit) {
				const progress = run.steps ? `${meter(run.steps)} ${run.steps.done}/${run.steps.total} ` : "";
				hits.push({ kind: "action", y: lines.length, startX: 0, endX: innerWidth, action: run.primaryAction });
				hits.push({ kind: "row-context", y: lines.length, startX: 0, endX: innerWidth, target });
				lines.push(frameRow(`   ${theme.fg(marker.tone, progress + run.detail)}`, innerWidth, border));
			}
		}
	}

	// Rail contextual menu when right-clicked on empty rail background.
	const railMenuItems = railMenuItemsOf(snapshot);
	if (openMenu?.kind === "rail" && lines.length < bodyLimit) {
		renderInlineMenuRows(railMenuItems, innerWidth, border, lines.length, bodyLimit, lines, hits);
	}

	// Pad remaining body rows so the vertical border runs cleanly to the bottom.
	while (lines.length < bodyLimit) {
		lines.push(frameRow("", innerWidth, border));
	}

	if (hasFooter) renderFooter(innerWidth, border, railMenuItems, lines, hits);

	return { lines, hits };
}

/** One keyboard stop: a target a click reaches, keyed by what it does so a refresh keeps the selection. */
interface FocusStop {
	readonly key: string;
	readonly y: number;
	readonly hit: RailHitTarget;
}

/**
 * The rows Up and Down walk, top to bottom: the header toggle, each row's action and its menu trigger, or only the
 * open menu's rows while one is open. A second hit with the same effect (a run's detail line) is decoration.
 */
function focusStops(hits: readonly RailHitTarget[], menuOpen: boolean): FocusStop[] {
	const stops: FocusStop[] = [];
	const seen = new Set<string>();
	const ordered = [...hits].sort((a, b) => a.y - b.y || a.startX - b.startX);
	for (const hit of ordered) {
		if (hit.kind === "row-context" || hit.kind === "view" || hit.kind === "plus" || hit.kind === "folder") continue;
		if (hit.kind === "toggle" && hit.y !== 0) continue;
		if ((hit.kind === "action" && hit.menu === true) !== menuOpen) continue;
		const key =
			hit.kind === "toggle"
				? "toggle"
				: hit.kind === "menu-trigger"
					? `menu:${menuTargetKey(hit.target)}`
					: JSON.stringify(hit.action);
		if (seen.has(key)) continue;
		seen.add(key);
		stops.push({ key, y: hit.y, hit });
	}
	return stops;
}

/** Actions that change only what the rail shows, so the rail keeps the keyboard after Enter. */
const RAIL_LOCAL_ACTIONS: ReadonlySet<SidebarMenuAction["kind"]> = new Set([
	"toggle-goal",
	"goal-filter",
	"goal-section",
]);

const ENTER_WORDS: Record<SidebarMenuAction["kind"], string> = {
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

/** The rail row `y` with its border cell turned into a pointer, so the selection reads without color. */
function markRow(lines: readonly string[], y: number): string[] {
	const theme = pancodeTheme();
	const border = theme.fg("border", GLYPH.rail);
	const line = lines[y];
	if (line === undefined || !line.endsWith(border)) return [...lines];
	const marked = [...lines];
	marked[y] = `${line.slice(0, -border.length)}${theme.paint(GLYPH.left, { fg: "selectedOption", bold: true })}`;
	return marked;
}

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
				: hit.kind === "menu-trigger"
					? "actions"
					: hit.kind === "action"
						? hit.menu === true
							? "choose"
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
	toggleMenu(target: SidebarRailMenuTarget): void;
	trigger(action: SidebarMenuAction): void;
	closeMenu(): void;
}

/**
 * A pointer event over the rail: the stub expands it; the header switches view, collapses or opens `+`; a folder row
 * selects, toggles at its chevron or on a double click, and opens its menu on a right press; a THREADS row runs its
 * action or opens its menu.
 */
function railMouse(event: TuiMouseEvent, ctx: RailMouseContext): { handled: true; render: boolean } | undefined {
	if (event.shift || event.ctrl || event.alt) return undefined;
	if (event.type !== "wheel" && event.button !== "left" && event.button !== "right") return undefined;
	if (event.x < 0 || event.x >= ctx.width || event.y < 0 || event.y >= ctx.height) return undefined;
	if (!ctx.live()) return undefined;
	const at = <K extends RailHitTarget["kind"]>(kind: K): Extract<RailHitTarget, { kind: K }> | undefined =>
		ctx.hits.find(
			(hit): hit is Extract<RailHitTarget, { kind: K }> =>
				hit.kind === kind && hit.y === event.y && event.x >= hit.startX && event.x < hit.endX,
		);
	const done = { handled: true, render: true } as const;
	if (event.type === "wheel") {
		ctx.folders?.scroll(Math.sign(event.wheelDelta ?? 0) * 3);
		return ctx.folders ? done : undefined;
	}
	const folderHit = at("folder");
	if (event.type === "click" && (event.clickCount ?? 1) >= 2 && event.button === "left" && folderHit) {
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
	const viewHit = at("view");
	if (viewHit) ctx.setView(viewHit.view);
	else if (at("plus")) ctx.plus();
	else if (ctx.folders !== null) {
		if (folderHit) {
			// Picking a folder with the mouse hands the rail the keyboard, so arrows keep walking from there.
			ctx.focus();
			if (event.button === "right") ctx.folders.context(folderHit.hit);
			else ctx.folders.press(folderHit.hit, event.x);
		} else if (at("toggle")) ctx.toggle();
		else if (event.button === "right" || ctx.folders.menuOpen()) ctx.folders.closeMenu();
		else {
			const action = at("action");
			if (!action) return { handled: true, render: false };
			ctx.trigger(action.action);
		}
	} else if (event.button === "right") {
		ctx.toggleMenu(at("row-context")?.target ?? { kind: "rail" });
	} else {
		const toggleHit = at("toggle");
		const menuHit = at("menu-trigger");
		const actionHit = at("action");
		if (toggleHit) ctx.toggle();
		else if (menuHit) ctx.toggleMenu(menuHit.target);
		else if (actionHit) ctx.trigger(actionHit.action);
		else if (ctx.menuOpen) ctx.closeMenu();
		else return { handled: true, render: false };
	}
	return done;
}

/**
 * Create the managed-window Projects/Fleet side rail controller and MouseRegion component.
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
	/** The trigger a keyboard-opened menu returns the selection to when it closes. */
	let menuReturnKey: string | null = null;
	let loading = false;
	let disposed = false;
	let refreshSeq = 0;
	let revision = 0;
	let pendingRefresh: NodeJS.Immediate | undefined;
	let historyDirty = true;
	let hitTargets: RailHitTarget[] = [];
	let renderedWidth = 0;
	let renderedHeight = 0;
	let cached: {
		key: string;
		lines: string[];
		hits: RailHitTarget[];
		width: number;
		height: number;
	} | null = null;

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

	/** `+`: the folder menu of the selected folder, or on THREADS of this session's folder. */
	const plus = (): void => {
		if (view === "folders" && folders !== null) {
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

	const reconcileOpenMenu = (snap: SidebarNavSnapshot): void => {
		const target = openMenuTarget;
		if (target === null || target.kind === "rail") return;
		const present =
			target.kind === "run"
				? snap.runs.some((run) => run.runId === target.id)
				: snap.goals.some((goal) =>
						target.kind === "goal"
							? goal.row.id === target.id
							: goal.members.some((member) => member.sessionId === target.id),
					);
		if (!present) setMenu(null);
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
			reconcileOpenMenu(snap);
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
		if (!expanded || disposed) return;
		historyDirty ||= history;
		if (pendingRefresh) return;
		pendingRefresh = setImmediate(() => {
			pendingRefresh = undefined;
			if (!expanded || disposed) return;
			const readHistory = historyDirty;
			historyDirty = false;
			void refresh(readHistory);
		});
	};

	const setExpanded = (next: boolean): void => {
		if (disposed || expanded === next) return;
		expanded = next;
		setMenu(null);
		if (!next) setFocused(false);
		bump();
		options.onExpandedChange?.(expanded);
		if (expanded) scheduleRefresh(true);
		else refreshSeq++;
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

	const closeMenu = (): void => {
		if (openMenuTarget === null) return;
		setMenu(null);
		bump();
		options.requestRender();
	};

	const triggerAction = async (action: SidebarMenuAction): Promise<void> => {
		if (disposed || !options.canInteract()) return;
		setMenu(null);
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

	if (expanded) scheduleRefresh(true);

	const stops = (): FocusStop[] => focusStops(hitTargets, openMenuTarget !== null);

	/** Resolve the selection against the frame being drawn: the same key, else the stop now at its index. */
	const withSelection = (lines: string[], effectiveExpanded: boolean): string[] => {
		if (!focused || !effectiveExpanded || view === "folders") return lines;
		const current = stops();
		const index = current.findIndex((stop) => stop.key === selectedKey);
		const stop = index >= 0 ? current[index] : current[Math.min(selectedIndex, current.length - 1)];
		if (stop === undefined) return lines;
		selectedKey = stop.key;
		selectedIndex = current.indexOf(stop);
		return markRow(lines, stop.y);
	};

	const selectedStop = (): FocusStop | undefined => stops().find((stop) => stop.key === selectedKey);

	const contextTargetFor = (stop: FocusStop | undefined): SidebarRailMenuTarget | null => {
		if (stop === undefined || openMenuTarget !== null) return null;
		const hit = hitTargets.find((candidate) => candidate.kind === "row-context" && candidate.y === stop.y);
		return hit?.kind === "row-context" ? hit.target : null;
	};

	const activate = (stop: FocusStop): void => {
		const hit = stop.hit;
		if (hit.kind === "toggle") {
			toggle();
			return;
		}
		if (hit.kind === "menu-trigger") {
			const opening = !sameMenuTarget(openMenuTarget, hit.target);
			if (toggleMenu(hit.target) && opening) {
				menuReturnKey = stop.key;
				selectedKey = null;
				selectedIndex = 0;
			}
			return;
		}
		if (hit.kind !== "action") return;
		// A destination takes the keyboard with it; a fold, filter or section change stays on the rail.
		if (!RAIL_LOCAL_ACTIONS.has(hit.action.kind)) setFocused(false);
		void triggerAction(hit.action);
	};

	/** The layout stops drawing the rail below this width without rendering it again (`layout.ts`). */
	const drawable = (): boolean => {
		const cols = options.getTerminalColumns?.();
		return !disposed && (cols === undefined || cols >= MIN_SIDEBAR_RAIL_TERMINAL_WIDTH);
	};

	/** True when the terminal has enough columns to show an expanded rail without clipping the main column. */
	const canExpand = (): boolean => drawable() && canExpandAtWidth(options.getTerminalColumns?.());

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

	const focusHint = (): RailFocusHint =>
		view === "folders" && folders !== null
			? { owner: "Folders rail", escBack: folders.view.menuOpen(), ...folders.view.hint() }
			: threadsHint(selectedStop(), openMenuTarget, contextTargetFor, options.folders !== undefined);

	const handleFocusKey = (data: string): boolean => {
		if (!isFocused()) return false;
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
		if (view === "folders" && folders !== null) {
			if (matchesKey(data, "escape") && !folders.view.closeMenu()) setFocused(false);
			else if (matchesKey(data, "escape")) return true;
			else return folders.view.handleKey(data);
			return true;
		}
		if (data === "+" && openMenuTarget === null && options.folders !== undefined) {
			plus();
			return true;
		}
		if (matchesKey(data, "escape")) {
			if (openMenuTarget !== null) closeMenu();
			else setFocused(false);
			return true;
		}
		const delta = matchesKey(data, "up") ? -1 : matchesKey(data, "down") ? 1 : 0;
		if (delta !== 0) {
			const current = stops();
			const index = Math.max(
				0,
				current.findIndex((stop) => stop.key === selectedKey),
			);
			// The ends hold: Up on the first row stays on the rail (no return trip on a held key).
			const next = current[Math.min(current.length - 1, Math.max(0, index + delta))];
			if (next !== undefined) {
				selectedKey = next.key;
				selectedIndex = current.indexOf(next);
			}
			options.requestRender();
			return true;
		}
		if (matchesKey(data, "left")) {
			if (openMenuTarget !== null) {
				closeMenu();
				return true;
			}
			const stop = selectedStop();
			if (
				stop?.hit.kind === "action" &&
				(stop.hit.action.kind === "open-goal" || stop.hit.action.kind === "toggle-goal")
			) {
				const threadId = stop.hit.action.threadId;
				const goal = currentSnapshot?.goals.find((item) => item.row.id === threadId);
				if (goal?.expanded) {
					void triggerAction({ kind: "toggle-goal", threadId });
					return true;
				}
			}
			return false;
		}
		if (openMenuTarget === null && (data === "m" || matchesKey(data, "right"))) {
			const stop = selectedStop();
			const target = contextTargetFor(stop);
			if (target !== null && stop !== undefined) {
				if (toggleMenu(target)) {
					menuReturnKey = stop.key;
					selectedKey = null;
					selectedIndex = 0;
				}
				options.requestRender();
				return true;
			}
			return false;
		}
		if (openMenuTarget === null && (data === " " || matchesKey(data, "space"))) {
			const stop = selectedStop();
			if (stop?.hit.kind === "action" && stop.hit.action.kind === "open-goal") {
				void triggerAction({ kind: "toggle-goal", threadId: stop.hit.action.threadId });
				options.requestRender();
				return true;
			}
			return false;
		}
		if (matchesKey(data, "enter")) {
			// Enter acts on the stop drawn in the last frame, by key, never on whatever row now sits at its index.
			const stop = selectedStop();
			if (stop !== undefined) activate(stop);
			options.requestRender();
			return true;
		}
		return false;
	};

	const inner: Component = {
		render(width: number): string[] {
			const targetWidth = resolveRailWidth(width, expanded, options.getTerminalColumns?.());
			if (targetWidth <= 0) {
				hitTargets = [];
				renderedWidth = 0;
				renderedHeight = 0;
				// A rail the layout no longer draws cannot hold the keyboard; the composer gets it back, no key sent.
				if (focused) queueMicrotask(() => setFocused(false));
				return [];
			}
			const effectiveExpanded = expanded && targetWidth >= EXPANDED_RAIL_MIN_WIDTH;
			if (!effectiveExpanded) {
				if (openMenuTarget !== null) setMenu(null);
				if (focused) queueMicrotask(() => setFocused(false));
			} else if (currentSnapshot === null && !loading) {
				scheduleRefresh(true);
			}
			const height = Math.max(1, Math.floor(options.getViewportRows?.() ?? 24));
			const attentionCount = !effectiveExpanded ? Math.max(0, Math.floor(options.getAttentionCount?.() ?? 0)) : 0;
			const keyLabel = effectiveExpanded ? (options.getToggleKeyLabel?.() ?? "") : "";
			const folderView = effectiveExpanded && view === "folders" ? foldersView(false) : null;
			const key = `${targetWidth}|${height}|${effectiveExpanded ? 1 : 0}|${revision}|${skinEpoch()}|${attentionCount}|${menuTargetKey(openMenuTarget)}|${keyLabel}|${view}|${focused ? 1 : 0}`;
			if (cached !== null && cached.key === key) {
				hitTargets = cached.hits;
				renderedWidth = cached.width;
				renderedHeight = cached.height;
				return withSelection(cached.lines, effectiveExpanded);
			}
			const rendered =
				folderView !== null
					? renderFoldersRail(targetWidth, height, folderView, focused, currentSnapshot, keyLabel || null)
					: effectiveExpanded
						? renderExpandedRail(
								targetWidth,
								height,
								currentSnapshot,
								loading,
								openMenuTarget,
								keyLabel || null,
								options.folders !== undefined,
							)
						: renderCollapsedRail(targetWidth, height, attentionCount);
			hitTargets = rendered.hits;
			renderedWidth = targetWidth;
			renderedHeight = height;
			cached = {
				key,
				lines: rendered.lines,
				hits: rendered.hits,
				width: targetWidth,
				height,
			};
			return withSelection(rendered.lines, effectiveExpanded);
		},
		invalidate(): void {
			cached = null;
		},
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
			toggleMenu: (target) => void toggleMenu(target),
			trigger: (action) => void triggerAction(action),
			closeMenu,
		});

	const component = new MouseRegion(inner, handleMouse);

	return {
		component,
		isExpanded: () => expanded,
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
		dispose(): void {
			disposed = true;
			focused = false;
			refreshSeq += 1;
			clearImmediate(pendingRefresh);
			openMenuTarget = null;
			cached = null;
			hitTargets = [];
			disposeRailSprites();
		},
	};
}
