// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * Top 1-row panel navigation bar (`headerStrip`) for PanCode's internal panels.
 *
 * Stage-0 safe: imports zero domain modules. Wraps its single rendered row in
 * `MouseRegion` (via `src/engine/tui.ts`) so clicking a tab switches directly.
 */

import { type Component, MouseRegion, truncateToWidth, visibleWidth } from "../engine/tui.js";
import { PANEL_TABS, type PanelId } from "./panel-router.js";
import { collapseHomePath, fitPathLabel, GLYPH, pancodeTheme } from "./theme/index.js";
import { skinEpoch } from "./theme/tokens.js";

interface PanelBarSnapshot {
	readonly active: PanelId;
	readonly agentsRunning?: number;
	readonly agentsNeedsInput?: number;
	readonly tasksOpen?: number;
	readonly cwd?: string;
	readonly branch?: string | null;
}

interface PanelBarOptions {
	snapshot: () => PanelBarSnapshot;
	/** Fullscreen mode wires mouse clicks; regular mode renders a keyboard-only strip without mouse capture. */
	interactive?: boolean;
	onSelect?: (panel: PanelId) => void;
	canSelect?: () => boolean;
}

interface TabHitRegion {
	readonly id: PanelId;
	readonly startX: number;
	readonly endX: number;
}

function formatAgentsBadge(running: number, needsInput: number): string {
	if (running <= 0 && needsInput <= 0) return "";
	const theme = pancodeTheme();
	const parts: string[] = [];
	if (running > 0) parts.push(theme.fg("attention", String(running)));
	if (needsInput > 0) parts.push(theme.fg("warning", `${needsInput}?`));
	const joined = parts.join(theme.fg("separator", GLYPH.sep));
	return `${theme.fg("annotation", " (")}${joined}${theme.fg("annotation", ")")}`;
}

function formatTasksBadge(openCount: number): string {
	if (openCount <= 0) return "";
	const theme = pancodeTheme();
	return `${theme.fg("annotation", " (")}${theme.fg("attention", String(openCount))}${theme.fg("annotation", ")")}`;
}

function formatRightContext(cwd: string | undefined, branch: string | null | undefined, available: number): string {
	if (available <= 0) return "";
	const theme = pancodeTheme();
	const branchText = branch && branch.trim().length > 0 ? `[${branch.trim()}]` : "";
	const branchWidth = branchText.length > 0 ? visibleWidth(branchText) : 0;
	const styledBranch = branchText.length > 0 ? theme.fg("branch", branchText) : "";
	const shortCwd = cwd ? collapseHomePath(cwd) : "";
	if (shortCwd.length > 0 && branchWidth > 0) {
		const pathBudget = available - branchWidth - 1;
		if (pathBudget >= 6) {
			return `${theme.fg("workspacePath", fitPathLabel(shortCwd, pathBudget))} ${styledBranch}`;
		}
		if (branchWidth <= available) return styledBranch;
		return "";
	}
	if (shortCwd.length > 0 && available >= 6) {
		return theme.fg("workspacePath", fitPathLabel(shortCwd, available));
	}
	if (branchWidth > 0 && branchWidth <= available) return styledBranch;
	return "";
}

export function createPanelBar(options: PanelBarOptions): Component {
	const interactive = options.interactive !== false;
	let hitRegions: TabHitRegion[] = [];
	let cached: { key: string; lines: string[]; hits: TabHitRegion[] } | null = null;

	const renderRow = (width: number): string[] => {
		const safeWidth = Math.max(1, Math.floor(width));
		const snap = options.snapshot();
		const running = Math.max(0, Math.floor(snap.agentsRunning ?? 0));
		const needsInput = Math.max(0, Math.floor(snap.agentsNeedsInput ?? 0));
		const tasksOpen = Math.max(0, Math.floor(snap.tasksOpen ?? 0));
		const cwd = snap.cwd ?? "";
		const branch = snap.branch ?? "";
		const key = `${safeWidth}|${interactive ? 1 : 0}|${skinEpoch()}|${snap.active}|${running}|${needsInput}|${tasksOpen}|${cwd}|${branch}`;
		if (cached !== null && cached.key === key) {
			hitRegions = cached.hits;
			return cached.lines;
		}

		const theme = pancodeTheme();
		const badges: Partial<Record<PanelId, string>> = {
			agents: formatAgentsBadge(running, needsInput),
			tasks: formatTasksBadge(tasksOpen),
		};
		const buildTabs = (includeBadges: boolean) =>
			PANEL_TABS.map((tab) => {
				const isActive = tab.id === snap.active;
				const base = interactive ? tab.label : `${tab.index}:${tab.label}`;
				const label = isActive
					? theme.style("selectedOption", `[${tab.label}]`, { bg: "selectionBackground" })
					: theme.fg("annotation", base);
				const badge = includeBadges ? (badges[tab.id] ?? "") : "";
				const text = `${label}${badge}`;
				return { id: tab.id, text, width: visibleWidth(text) };
			});

		const measureTabs = (tabs: ReadonlyArray<{ width: number }>, gapWidth: number): number =>
			tabs.reduce((sum, tab) => sum + tab.width, 0) + Math.max(0, tabs.length - 1) * gapWidth;

		const tabsWithBadges = buildTabs(true);
		const tabsPlain = buildTabs(false);
		// Drop right context, wordmark/prefix, and badges before clipping any tab label.
		const useBadges = 1 + measureTabs(tabsWithBadges, 1) <= safeWidth;
		const renderedTabs = useBadges ? tabsWithBadges : tabsPlain;
		const wideTabsWidth = measureTabs(renderedTabs, 2);
		const tightTabsWidth = measureTabs(renderedTabs, 1);

		const prefixText = interactive ? GLYPH.brand : "Alt+1-5";
		const prefixWidth = visibleWidth(prefixText);
		const showPrefix = 1 + prefixWidth + 2 + tightTabsWidth <= safeWidth;
		const prefixLead = showPrefix ? 1 + prefixWidth + 2 : 1;
		const gap = prefixLead + wideTabsWidth <= safeWidth ? "  " : " ";

		const rawHits: TabHitRegion[] = [];
		let left = " ";
		let cursorX = 1;
		if (showPrefix) {
			left += `${theme.fg(interactive ? "wordmark" : "keyboardHint", prefixText)}  `;
			cursorX += prefixWidth + 2;
		}
		for (let index = 0; index < renderedTabs.length; index += 1) {
			const tab = renderedTabs[index];
			if (!tab) continue;
			if (index > 0) {
				left += gap;
				cursorX += gap.length;
			}
			const startX = cursorX;
			left += tab.text;
			cursorX += tab.width;
			if (interactive && startX < safeWidth) {
				rawHits.push({ id: tab.id, startX, endX: Math.min(safeWidth, cursorX) });
			}
		}

		let line: string;
		const rightAvailable = safeWidth - cursorX - 3;
		const right = formatRightContext(snap.cwd, snap.branch, rightAvailable);
		if (right.length > 0) {
			const rightWidth = visibleWidth(right);
			const pad = Math.max(2, safeWidth - cursorX - rightWidth - 1);
			line = `${left}${" ".repeat(pad)}${right}`;
		} else {
			line = left;
		}
		let hits = rawHits;
		if (visibleWidth(line) > safeWidth) {
			line = truncateToWidth(line, safeWidth, GLYPH.ellipsis, false);
			// The truncation ellipsis is never a clickable target.
			const maxClickableX = Math.max(0, safeWidth - visibleWidth(GLYPH.ellipsis));
			hits = rawHits
				.map((region) => ({ ...region, endX: Math.min(region.endX, maxClickableX) }))
				.filter((region) => region.endX > region.startX);
		}
		const lines = [line];
		hitRegions = hits;
		cached = { key, lines, hits };
		return lines;
	};

	const inner: Component = {
		render: renderRow,
		invalidate(): void {
			cached = null;
		},
	};

	if (!interactive) return inner;

	return new MouseRegion(inner, (event) => {
		if (event.y !== 0 || event.button !== "left" || event.shift || event.ctrl || event.alt) return undefined;
		const hit = hitRegions.find((region) => event.x >= region.startX && event.x < region.endX);
		if (!hit) return undefined;
		if (options.canSelect && !options.canSelect()) return undefined;
		if (event.type === "press") {
			options.onSelect?.(hit.id);
			return { handled: true, render: true };
		}
		if (event.type === "release" || event.type === "click") {
			return { handled: true, render: false };
		}
		return undefined;
	});
}
