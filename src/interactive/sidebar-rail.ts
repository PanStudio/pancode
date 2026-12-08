// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * Managed-window Projects/Fleet side rail (Sidebar C).
 *
 * Renders Projects and Fleet runs drawn by PanCode inside the Panos anchor while
 * leaving the host's process tab strip untouched. Starts collapsed by default in
 * eligible managed windows unless explicitly overridden by the caller, and
 * expand/collapse works through both a dedicated mouse control and the
 * `pancode.sidebar.toggle` keyboard action.
 */

import { detectEditorTerminal } from "../core/editor-terminal.js";
import { isLaunchedInPancodePaneHost } from "../core/pane-host-socket.js";
import { terminalHost } from "../core/terminal-host.js";
import {
	type Component,
	MouseRegion,
	type TuiMode,
	type TuiMouseEvent,
	truncateToWidth,
	visibleWidth,
} from "../engine/tui.js";
import type { SidebarActionResult, SidebarNavController } from "./sidebar-nav.js";
import type {
	SidebarMenuAction,
	SidebarMenuItem,
	SidebarNavSnapshot,
	SidebarProjectItem,
	SidebarRunItem,
} from "./sidebar-nav-model.js";
import { GLYPH, padAnsi, pancodeTheme } from "./theme/index.js";
import { skinEpoch } from "./theme/tokens.js";

/** Width of the collapsed rail stub (toggle target + vertical border). */
const COLLAPSED_RAIL_WIDTH = 3;
/** Minimum expanded rail width when the terminal has room. */
const EXPANDED_RAIL_MIN_WIDTH = 18;
/** Maximum expanded rail width so the main transcript keeps primary focus. */
const EXPANDED_RAIL_MAX_WIDTH = 28;
/** Minimum columns reserved for the main transcript/composer column. */
const MIN_MAIN_COLUMN_WIDTH = 20;
/** Minimum total columns required before the rail renders at all. */
const MIN_SIDEBAR_RAIL_TERMINAL_WIDTH = 30;

export interface ManagedWindowRailEligibilityInput {
	readonly mode: TuiMode;
	/** True when PanCode's bound pane host is active and reachable (false when panes are off). */
	readonly panesAvailable: boolean;
	readonly env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Whether this session runs inside a managed PanCode window eligible for the
 * PanCode-drawn Projects/Fleet side rail (PanTerm + PanCode's private pane host
 * in fullscreen mode). Plain terminals, personal herdr hosts, editor terminals,
 * SSH, tmux/zellij/screen, regular/inline mode, and panes-off sessions always
 * return false.
 */
export function isManagedWindowRailEligible(input: ManagedWindowRailEligibilityInput): boolean {
	if (input.mode !== "fullscreen") return false;
	if (!input.panesAvailable) return false;
	const env = input.env ?? process.env;
	if (env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT) return false;
	if (env.TMUX || env.ZELLIJ || env.STY) return false;
	if (detectEditorTerminal(env) !== null) return false;
	if (!isLaunchedInPancodePaneHost(env)) return false;
	const host = terminalHost(env);
	return host.panterm !== null && host.herdr !== null;
}

export type SidebarRailMenuTarget =
	| { readonly kind: "project"; readonly id: string }
	| { readonly kind: "run"; readonly id: string }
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
	/** Cheap fingerprint whose change schedules a snapshot refresh while the rail is expanded. */
	readonly getRefreshFingerprint?: () => string;
	readonly getTerminalColumns?: () => number;
	readonly getViewportRows?: () => number;
	readonly requestRender: () => void;
	readonly onActionOutcome?: (outcome: SidebarActionResult) => void;
	readonly onExpandedChange?: (expanded: boolean) => void;
}

export interface SidebarRail {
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
	  };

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

function computeExpandedWidth(columns: number): number {
	const safeCols = Math.max(MIN_SIDEBAR_RAIL_TERMINAL_WIDTH, Math.floor(columns));
	const preferred = Math.max(EXPANDED_RAIL_MIN_WIDTH, Math.min(EXPANDED_RAIL_MAX_WIDTH, Math.floor(safeCols * 0.25)));
	const maxAllowed = Math.max(COLLAPSED_RAIL_WIDTH, safeCols - MIN_MAIN_COLUMN_WIDTH);
	return Math.min(preferred, maxAllowed);
}

function resolveRailWidth(availableWidth: number, expanded: boolean, terminalColumns: number | undefined): number {
	const safeAvailable = Math.max(0, Math.floor(availableWidth));
	if (safeAvailable < COLLAPSED_RAIL_WIDTH) return 0;
	if (!expanded) return COLLAPSED_RAIL_WIDTH;
	const basisColumns =
		terminalColumns !== undefined && Number.isFinite(terminalColumns) && terminalColumns > 0
			? terminalColumns
			: safeAvailable > EXPANDED_RAIL_MAX_WIDTH
				? safeAvailable
				: EXPANDED_RAIL_MAX_WIDTH;
	const desired =
		terminalColumns !== undefined && Number.isFinite(terminalColumns) && terminalColumns > 0
			? computeExpandedWidth(basisColumns)
			: safeAvailable <= EXPANDED_RAIL_MAX_WIDTH
				? safeAvailable
				: computeExpandedWidth(safeAvailable);
	return Math.min(safeAvailable, Math.max(COLLAPSED_RAIL_WIDTH, desired));
}

function frameRow(content: string, innerWidth: number, border: string): string {
	const clipped =
		visibleWidth(content) > innerWidth ? truncateToWidth(content, innerWidth, GLYPH.ellipsis, false) : content;
	return `${padAnsi(clipped, innerWidth)}${border}`;
}

function projectGlyph(item: SidebarProjectItem): {
	glyph: string;
	tone: "selectedOption" | "attention" | "annotation";
} {
	if (item.current) return { glyph: GLYPH.running, tone: "selectedOption" };
	if (item.openTab !== null) return { glyph: GLYPH.hollow, tone: "attention" };
	return { glyph: GLYPH.sep, tone: "annotation" };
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
		const text = truncateToWidth(menuItem.label, labelWidth, GLYPH.ellipsis, false);
		const styled = menuItem.enabled
			? `${theme.fg("annotation", prefix)}${theme.fg("commandHint", text)}`
			: `${theme.fg("annotation", prefix)}${theme.fg("annotation", text)}`;
		lines.push(frameRow(styled, innerWidth, border));
		hits.push({
			kind: "action",
			y: row,
			startX: 0,
			endX: innerWidth,
			action: menuItem.action,
		});
		row += 1;
	}
	return row;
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
	const expandGlyph = theme.fg("commandHint", GLYPH.submenu);
	const attentionGlyph = attentionCount > 0 ? theme.fg("warning", GLYPH.warn) : "";
	for (let y = 0; y < height; y += 1) {
		if (y === 0) {
			lines.push(frameRow(` ${expandGlyph}`, innerWidth, border));
		} else if (y === 1 && attentionGlyph.length > 0) {
			lines.push(frameRow(` ${attentionGlyph}`, innerWidth, border));
		} else {
			lines.push(frameRow("", innerWidth, border));
		}
	}
	const hits: RailHitTarget[] = [];
	for (let y = 0; y < height; y += 1) {
		hits.push({ kind: "toggle", y, startX: 0, endX: width });
	}
	return { lines, hits };
}

function renderExpandedRail(
	width: number,
	height: number,
	snapshot: SidebarNavSnapshot | null,
	loading: boolean,
	openMenu: SidebarRailMenuTarget | null,
	toggleKeyLabel: string | null,
): { lines: string[]; hits: RailHitTarget[] } {
	const theme = pancodeTheme();
	const border = theme.fg("border", GLYPH.rail);
	const innerWidth = Math.max(1, width - 1);
	const rule = theme.fg("border", GLYPH.rule.repeat(innerWidth));
	const lines: string[] = [];
	const hits: RailHitTarget[] = [];

	// Row 0: collapse mouse control + title + discoverable key hint.
	const togglePrefix = `${GLYPH.left} Home`;
	const styledToggle = `${theme.fg("commandHint", GLYPH.left)} ${theme.style("sectionHeading", "Home", { bold: true })}`;
	const keyText = toggleKeyLabel && toggleKeyLabel.trim().length > 0 ? toggleKeyLabel.trim() : null;
	let headerContent = ` ${styledToggle}`;
	if (keyText !== null) {
		const roomForKey = innerWidth - (1 + visibleWidth(togglePrefix)) - visibleWidth(keyText) - 2;
		if (roomForKey >= 1) {
			headerContent = ` ${styledToggle}${" ".repeat(roomForKey)}${theme.fg("keyboardHint", keyText)} `;
		}
	}
	lines.push(frameRow(headerContent, innerWidth, border));
	hits.push({ kind: "toggle", y: 0, startX: 0, endX: innerWidth });

	if (height <= 1) return { lines, hits };

	// Reserve the bottom two rows for rule + Settings… whenever height permits.
	const hasFooter = height >= 4;
	const footerRows = hasFooter ? 2 : 0;
	const bodyLimit = Math.max(1, height - footerRows);

	if (lines.length < bodyLimit) {
		lines.push(`${rule}${border}`);
	}

	const showMenuAffordance = innerWidth >= 14;
	const menuTriggerWidth = showMenuAffordance ? 2 : 0;

	const pushSectionHeading = (title: string, suffix?: string): void => {
		if (lines.length >= bodyLimit) return;
		const head = theme.style("sectionHeading", title, { bold: true });
		const tail = suffix ? ` ${suffix}` : "";
		lines.push(frameRow(` ${head}${tail}`, innerWidth, border));
	};

	const projects = snapshot?.projects ?? [];
	const runs = snapshot?.runs ?? [];

	// Projects section.
	const projectSuffix = snapshot !== null && !snapshot.panesAvailable ? theme.fg("annotation", "(no tabs)") : undefined;
	pushSectionHeading("Projects", projectSuffix);
	if (snapshot === null && loading) {
		if (lines.length < bodyLimit) {
			lines.push(frameRow(`  ${theme.fg("annotation", `Loading${GLYPH.ellipsis}`)}`, innerWidth, border));
		}
	} else if (projects.length === 0) {
		if (lines.length < bodyLimit) {
			lines.push(frameRow(`  ${theme.fg("annotation", "No recent projects")}`, innerWidth, border));
		}
	} else {
		// Budget project rows so the Fleet section still gets visible rows on compact screens.
		const reservedForFleet =
			runs.length > 0 ? Math.min(runs.length + 2, Math.max(3, Math.floor((bodyLimit - 2) / 2))) : 2;
		const projectRowCap = Math.max(1, bodyLimit - lines.length - reservedForFleet);
		let renderedProjects = 0;
		for (const item of projects) {
			if (lines.length >= bodyLimit || renderedProjects >= projectRowCap) break;
			const rowY = lines.length;
			const marker = projectGlyph(item);
			const prefix = ` ${theme.fg(marker.tone, marker.glyph)} `;
			const prefixWidth = 3;
			const textBudget = Math.max(1, innerWidth - prefixWidth - menuTriggerWidth - 1);
			const clippedLabel = truncateToWidth(item.label, textBudget, GLYPH.ellipsis, false);
			const labelStyled = item.current
				? theme.style("selectedOption", clippedLabel, { bg: "selectionBackground" })
				: item.openTab !== null
					? theme.fg("body", clippedLabel)
					: theme.fg("secondaryDescription", clippedLabel);
			let rowContent = `${prefix}${labelStyled}`;
			if (showMenuAffordance) {
				const used = prefixWidth + visibleWidth(clippedLabel);
				const pad = Math.max(1, innerWidth - used - menuTriggerWidth);
				rowContent = `${rowContent}${" ".repeat(pad)}${theme.fg("annotation", `${GLYPH.ellipsis} `)}`;
			}
			lines.push(frameRow(rowContent, innerWidth, border));
			const target: SidebarRailMenuTarget = { kind: "project", id: item.dir };
			const triggerStartX = showMenuAffordance ? Math.max(1, innerWidth - menuTriggerWidth) : innerWidth;
			hits.push({
				kind: "action",
				y: rowY,
				startX: 0,
				endX: triggerStartX,
				action: item.primaryAction,
			});
			if (showMenuAffordance) {
				hits.push({
					kind: "menu-trigger",
					y: rowY,
					startX: triggerStartX,
					endX: innerWidth,
					target,
				});
			}
			hits.push({ kind: "row-context", y: rowY, startX: 0, endX: innerWidth, target });
			renderedProjects += 1;
			if (sameMenuTarget(openMenu, target) && lines.length < bodyLimit) {
				renderInlineMenuRows(item.menu, innerWidth, border, lines.length, bodyLimit, lines, hits);
			}
		}
	}

	// Blank spacer before Fleet when room allows.
	if (lines.length + 2 < bodyLimit) {
		lines.push(frameRow("", innerWidth, border));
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
	pushSectionHeading("Fleet", fleetSuffix);
	if (runs.length === 0) {
		if (lines.length < bodyLimit) {
			lines.push(frameRow(`  ${theme.fg("annotation", "No fleet runs")}`, innerWidth, border));
		}
	} else {
		for (const run of runs) {
			if (lines.length >= bodyLimit) break;
			const rowY = lines.length;
			const marker = runGlyph(run);
			const prefix = ` ${theme.fg(marker.tone, marker.glyph)} `;
			const prefixWidth = 3;
			const textBudget = Math.max(1, innerWidth - prefixWidth - menuTriggerWidth - 1);
			const clippedLabel = truncateToWidth(run.label, textBudget, GLYPH.ellipsis, false);
			const labelStyled = run.needsInput
				? theme.fg("warning", clippedLabel)
				: run.live
					? theme.fg("body", clippedLabel)
					: theme.fg("secondaryDescription", clippedLabel);
			let rowContent = `${prefix}${labelStyled}`;
			if (showMenuAffordance) {
				const used = prefixWidth + visibleWidth(clippedLabel);
				const pad = Math.max(1, innerWidth - used - menuTriggerWidth);
				rowContent = `${rowContent}${" ".repeat(pad)}${theme.fg("annotation", `${GLYPH.ellipsis} `)}`;
			}
			lines.push(frameRow(rowContent, innerWidth, border));
			const target: SidebarRailMenuTarget = { kind: "run", id: run.runId };
			const triggerStartX = showMenuAffordance ? Math.max(1, innerWidth - menuTriggerWidth) : innerWidth;
			hits.push({
				kind: "action",
				y: rowY,
				startX: 0,
				endX: triggerStartX,
				action: run.primaryAction,
			});
			if (showMenuAffordance) {
				hits.push({
					kind: "menu-trigger",
					y: rowY,
					startX: triggerStartX,
					endX: innerWidth,
					target,
				});
			}
			hits.push({ kind: "row-context", y: rowY, startX: 0, endX: innerWidth, target });
			if (sameMenuTarget(openMenu, target) && lines.length < bodyLimit) {
				renderInlineMenuRows(run.menu, innerWidth, border, lines.length, bodyLimit, lines, hits);
			}
		}
	}

	// Rail contextual menu when right-clicked on empty rail background.
	const defaultSettingsLabel = `Settings${GLYPH.ellipsis}`;
	const railMenuItems = snapshot?.appActions ?? [
		{
			id: "open-settings",
			label: defaultSettingsLabel,
			enabled: true,
			action: { kind: "open-settings" } as const,
		},
	];
	if (openMenu?.kind === "rail" && lines.length < bodyLimit) {
		renderInlineMenuRows(railMenuItems, innerWidth, border, lines.length, bodyLimit, lines, hits);
	}

	// Pad remaining body rows so the vertical border runs cleanly to the bottom.
	while (lines.length < bodyLimit) {
		lines.push(frameRow("", innerWidth, border));
	}

	if (hasFooter) {
		lines.push(`${rule}${border}`);
		const settingsRowY = lines.length;
		const settingsItem = railMenuItems[0];
		const settingsLabel = settingsItem?.label ?? defaultSettingsLabel;
		const settingsAction: SidebarMenuAction = settingsItem?.action ?? { kind: "open-settings" };
		const settingsText =
			settingsItem?.enabled === false ? theme.fg("annotation", settingsLabel) : theme.fg("commandHint", settingsLabel);
		lines.push(frameRow(` ${settingsText}`, innerWidth, border));
		hits.push({
			kind: "action",
			y: settingsRowY,
			startX: 0,
			endX: innerWidth,
			action: settingsAction,
		});
	}

	return { lines, hits };
}

/**
 * Create the managed-window Projects/Fleet side rail controller and MouseRegion component.
 * Defaults to collapsed (`false`) unless the caller explicitly passes `initialExpanded`.
 */
export function createSidebarRail(options: SidebarRailOptions): SidebarRail {
	let expanded = options.initialExpanded ?? false;
	let currentSnapshot: SidebarNavSnapshot | null = null;
	let openMenuTarget: SidebarRailMenuTarget | null = null;
	let loading = false;
	let disposed = false;
	let refreshSeq = 0;
	let revision = 0;
	let lastFingerprint: string | null = null;
	let scheduledFingerprint: string | null = null;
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

	const reconcileOpenMenu = (snap: SidebarNavSnapshot): void => {
		const target = openMenuTarget;
		if (target === null || target.kind === "rail") return;
		if (target.kind === "project") {
			if (!snap.projects.some((project) => project.dir === target.id)) openMenuTarget = null;
			return;
		}
		if (!snap.runs.some((run) => run.runId === target.id)) openMenuTarget = null;
	};

	const refresh = async (): Promise<SidebarNavSnapshot | null> => {
		if (disposed) return null;
		const seq = ++refreshSeq;
		loading = true;
		bump();
		options.requestRender();
		try {
			const snap = await options.getNav().readSnapshot();
			if (disposed || seq !== refreshSeq) return null;
			currentSnapshot = snap;
			loading = false;
			reconcileOpenMenu(snap);
			bump();
			options.requestRender();
			return snap;
		} catch {
			// Refresh failures leave the last known snapshot intact rather than crashing the TUI frame.
			if (disposed || seq !== refreshSeq) return null;
			loading = false;
			bump();
			options.requestRender();
			return currentSnapshot;
		}
	};

	const setExpanded = (next: boolean): void => {
		if (disposed || expanded === next) return;
		expanded = next;
		openMenuTarget = null;
		bump();
		options.onExpandedChange?.(expanded);
		if (expanded) {
			lastFingerprint = options.getRefreshFingerprint?.() ?? null;
			scheduledFingerprint = lastFingerprint;
			void refresh();
		} else {
			options.requestRender();
		}
	};

	const toggle = (toggleOptions?: { readonly fromLeader?: boolean }): boolean => {
		if (disposed) return false;
		const allowed =
			toggleOptions?.fromLeader === true && options.canToggleFromLeader !== undefined
				? options.canToggleFromLeader()
				: options.canInteract();
		if (!allowed) return false;
		setExpanded(!expanded);
		return true;
	};

	const toggleMenu = (target: SidebarRailMenuTarget): boolean => {
		if (disposed || !expanded || !options.canInteract()) return false;
		openMenuTarget = sameMenuTarget(openMenuTarget, target) ? null : target;
		bump();
		options.requestRender();
		return true;
	};

	const closeMenu = (): void => {
		if (openMenuTarget === null) return;
		openMenuTarget = null;
		bump();
		options.requestRender();
	};

	const triggerAction = async (action: SidebarMenuAction): Promise<void> => {
		if (disposed || !options.canInteract()) return;
		openMenuTarget = null;
		bump();
		options.requestRender();
		try {
			const outcome = await options.getNav().runAction(action);
			if (disposed) return;
			options.onActionOutcome?.(outcome);
			if (expanded) await refresh();
			else options.requestRender();
		} catch {
			// Action execution errors are non-fatal to the TUI loop.
			if (!disposed) options.requestRender();
		}
	};

	const maybeScheduleRefresh = (): void => {
		if (disposed || !expanded) return;
		const fp = options.getRefreshFingerprint?.() ?? "";
		if (currentSnapshot === null && !loading && scheduledFingerprint === null) {
			scheduledFingerprint = fp;
			lastFingerprint = fp;
			queueMicrotask(() => {
				if (!disposed && expanded) void refresh();
			});
			return;
		}
		if (lastFingerprint !== fp && scheduledFingerprint !== fp) {
			scheduledFingerprint = fp;
			lastFingerprint = fp;
			queueMicrotask(() => {
				if (!disposed && expanded) void refresh();
			});
		}
	};

	const inner: Component = {
		render(width: number): string[] {
			maybeScheduleRefresh();
			const targetWidth = resolveRailWidth(width, expanded, options.getTerminalColumns?.());
			if (targetWidth <= 0) {
				hitTargets = [];
				renderedWidth = 0;
				renderedHeight = 0;
				return [];
			}
			const height = Math.max(1, Math.floor(options.getViewportRows?.() ?? 24));
			const attentionCount = !expanded ? Math.max(0, Math.floor(options.getAttentionCount?.() ?? 0)) : 0;
			const keyLabel = expanded ? (options.getToggleKeyLabel?.() ?? "") : "";
			const key = `${targetWidth}|${height}|${expanded ? 1 : 0}|${revision}|${skinEpoch()}|${attentionCount}|${menuTargetKey(openMenuTarget)}|${keyLabel}`;
			if (cached !== null && cached.key === key) {
				hitTargets = cached.hits;
				renderedWidth = cached.width;
				renderedHeight = cached.height;
				return cached.lines;
			}
			const rendered = expanded
				? renderExpandedRail(targetWidth, height, currentSnapshot, loading, openMenuTarget, keyLabel || null)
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
			return rendered.lines;
		},
		invalidate(): void {
			cached = null;
		},
	};

	const handleMouse = (event: TuiMouseEvent) => {
		if (disposed) return undefined;
		if (event.shift || event.ctrl || event.alt) return undefined;
		if (event.button !== "left" && event.button !== "right") return undefined;
		if (event.x < 0 || event.x >= renderedWidth || event.y < 0 || event.y >= renderedHeight) return undefined;
		if (!options.canInteract()) return undefined;

		if (event.type === "release" || event.type === "click") {
			return { handled: true, render: false };
		}
		if (event.type !== "press") return undefined;

		if (!expanded) {
			if (event.button === "left") {
				toggle();
				return { handled: true, render: true };
			}
			// Swallow right-click on the collapsed PanCode rail stub so no foreign host menu leaks.
			return { handled: true, render: false };
		}

		if (event.button === "right") {
			const contextHit = hitTargets.find(
				(hit) => hit.kind === "row-context" && hit.y === event.y && event.x >= hit.startX && event.x < hit.endX,
			);
			toggleMenu(contextHit?.kind === "row-context" ? contextHit.target : { kind: "rail" });
			return { handled: true, render: true };
		}

		// Left-click inside expanded rail: toggle control, inline menu trigger, row action, or dismiss open menu.
		const toggleHit = hitTargets.find(
			(hit) => hit.kind === "toggle" && hit.y === event.y && event.x >= hit.startX && event.x < hit.endX,
		);
		if (toggleHit) {
			toggle();
			return { handled: true, render: true };
		}
		const menuHit = hitTargets.find(
			(hit) => hit.kind === "menu-trigger" && hit.y === event.y && event.x >= hit.startX && event.x < hit.endX,
		);
		if (menuHit && menuHit.kind === "menu-trigger") {
			toggleMenu(menuHit.target);
			return { handled: true, render: true };
		}
		const actionHit = hitTargets.find(
			(hit) => hit.kind === "action" && hit.y === event.y && event.x >= hit.startX && event.x < hit.endX,
		);
		if (actionHit && actionHit.kind === "action") {
			void triggerAction(actionHit.action);
			return { handled: true, render: true };
		}
		if (openMenuTarget !== null) {
			closeMenu();
			return { handled: true, render: true };
		}
		return { handled: true, render: false };
	};

	const component = new MouseRegion(inner, handleMouse);

	return {
		component,
		isExpanded: () => expanded,
		setExpanded,
		toggle,
		renderedWidth(): number {
			if (disposed) return 0;
			const cols = options.getTerminalColumns?.();
			if (cols !== undefined && cols < MIN_SIDEBAR_RAIL_TERMINAL_WIDTH) return 0;
			return renderedWidth;
		},
		openMenu: () => openMenuTarget,
		closeMenu,
		snapshot: () => currentSnapshot,
		refresh,
		dispose(): void {
			disposed = true;
			refreshSeq += 1;
			openMenuTarget = null;
			cached = null;
			hitTargets = [];
		},
	};
}
