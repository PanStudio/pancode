// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The side rail's HOME view: renders the shared home entries model (Recent projects / Projects, Resume a session,
 * Start) inside the 18-28 column rail without blocking any frame. Supports mouse click, hover highlight, wheel
 * scrolling, right-click row menus, arrow/j/k navigation, Enter, and digits 1-9.
 */
import { relative } from "../core/format-time.js";
import type { HomeEntry, HomeSection } from "../domains/session/home-entries.js";
import { displayProjectPath } from "../domains/session/recent-projects.js";
import { matchesKey, visibleWidth } from "../engine/tui.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { type HomeRailSource, type HomeRowMenuItem, sameCanonicalDir } from "./home-rail-actions.js";
import { clipPlain, railBand, railPopup } from "./sidebar-popup.js";
import { GLYPH, padAnsi, pancodeTheme } from "./theme/index.js";

/** The PC Menu key as xterm (`CSI 29 ~`) and the kitty keyboard protocol report it. */
const MENU_KEYS: ReadonlySet<string> = new Set(["\x1b[29~", "\x1b[57363u"]);

export type HomeHit =
	| { readonly kind: "entry"; readonly y: number; readonly key: string; readonly entry: HomeEntry }
	| { readonly kind: "menu"; readonly y: number; readonly index: number };

export interface HomeRail {
	render(width: number, rows: number, focused: boolean): { lines: string[]; hits: HomeHit[] };
	handleKey(data: string): boolean;
	press(hit: HomeHit): void;
	/** Right press: returns true when the entry opened its own menu, false when the caller should open the rail menu. */
	context(hit: HomeHit): boolean;
	hover(hit: HomeHit | null): boolean;
	/** Wheel: scroll the viewport `delta` rows. True when scroll moved. */
	scroll(delta: number): boolean;
	openMenu(): boolean;
	closeMenu(): boolean;
	menuOpen(): boolean;
	/** Refresh sections on the next event-loop turn without blocking a frame. */
	scheduleRefresh(): void;
	/** Refresh sections asynchronously and resolve once updated. */
	refresh(): Promise<void>;
	newProject(): void;
	hint(nextViewLabel: string | null): { enter: string | null; extra: string[] };
	dispose(): void;
}

function entryKey(entry: HomeEntry): string {
	switch (entry.kind) {
		case "project":
			return `project:${entry.dir}`;
		case "resume":
			return `resume:${entry.id}`;
		case "open-folder":
			return "open-folder";
		case "new-project":
			return "new-project";
		case "start-here":
			return `start-here:${entry.dir}`;
	}
}

function entrySubtitle(
	entry: HomeEntry,
	hasTabControl: boolean,
	cwd: string,
	home: string,
	now: number,
	maxWidth: number,
): string {
	if (entry.kind === "project") {
		const display = sanitizeCallTargetText(entry.display);
		if (!hasTabControl) return `no tab ${GLYPH.sep} ${display}`;
		const age = entry.lastActivityAt !== null ? relative(entry.lastActivityAt, now) : null;
		if (age !== null && age !== GLYPH.none) {
			const full = `${display} ${GLYPH.sep} ${age}`;
			if (visibleWidth(full) <= maxWidth) return full;
		}
		if (entry.hint) {
			const full = `${display} ${GLYPH.sep} ${sanitizeCallTargetText(entry.hint)}`;
			if (visibleWidth(full) <= maxWidth) return full;
		}
		return display;
	}
	if (entry.kind === "resume") {
		const project = sanitizeCallTargetText(entry.project);
		if (!hasTabControl) {
			return sameCanonicalDir(entry.dir, cwd) ? `opens here ${GLYPH.sep} ${project}` : `no tab ${GLYPH.sep} ${project}`;
		}
		const age = entry.lastActivityAt !== null ? relative(entry.lastActivityAt, now) : null;
		if (age !== null && age !== GLYPH.none) {
			const full = `${project} ${GLYPH.sep} ${age}`;
			if (visibleWidth(full) <= maxWidth) return full;
		}
		return project;
	}
	if (entry.kind === "open-folder") {
		return hasTabControl ? "pick a folder" : "no tab ctl";
	}
	if (entry.kind === "new-project") {
		return hasTabControl ? "create a folder" : "no tab ctl";
	}
	const where = sameCanonicalDir(entry.dir, home)
		? "your home folder"
		: sanitizeCallTargetText(displayProjectPath(entry.dir, home));
	return hasTabControl ? where : `here ${GLYPH.sep} ${where}`;
}

export function createHomeRail(deps: {
	readonly source: HomeRailSource;
	readonly requestRender: () => void;
	readonly onActivate?: () => void;
	readonly now?: () => number;
}): HomeRail {
	const { source } = deps;
	let sections: readonly HomeSection[] | null = null;
	let selectedKey: string | null = null;
	let selectedIndex = 0;
	let hoverKey: string | null = null;
	let scrollTop = 0;
	let lastRows = 10;
	let lastTotalLines = 0;
	let menu: { entryKey: string; items: readonly HomeRowMenuItem[]; index: number } | null = null;
	let pendingRefresh: NodeJS.Immediate | undefined;
	let disposed = false;

	const flatEntries = (): HomeEntry[] => {
		if (sections === null) return [];
		const list: HomeEntry[] = [];
		for (const section of sections) list.push(...section.entries);
		return list;
	};

	const currentSelection = (): { list: HomeEntry[]; index: number } => {
		const list = flatEntries();
		if (list.length === 0) return { list, index: 0 };
		let index = selectedKey !== null ? list.findIndex((item) => entryKey(item) === selectedKey) : -1;
		if (index < 0) index = Math.max(0, Math.min(selectedIndex, list.length - 1));
		return { list, index };
	};

	const selectedEntry = (): HomeEntry | undefined => {
		const { list, index } = currentSelection();
		return list[index];
	};

	/** Row index in the virtual line buffer where entry `targetIndex` begins. */
	const entryLineBounds = (targetIndex: number): { start: number; end: number } | null => {
		if (sections === null) return null;
		let line = 0;
		let flat = 0;
		for (let s = 0; s < sections.length; s += 1) {
			const section = sections[s] as HomeSection;
			if (s > 0) line += 1;
			line += 1; // section heading
			for (let e = 0; e < section.entries.length; e += 1) {
				if (flat === targetIndex) return { start: line, end: line + 2 };
				line += 2;
				flat += 1;
			}
		}
		return null;
	};

	const ensureVisible = (targetIndex: number): void => {
		const bounds = entryLineBounds(targetIndex);
		if (bounds === null) return;
		if (bounds.start < scrollTop) {
			scrollTop = targetIndex === 0 ? 0 : bounds.start;
		} else if (bounds.end > scrollTop + lastRows) {
			scrollTop = Math.max(0, bounds.end - lastRows);
		}
	};

	const selectAt = (index: number, list = flatEntries()): void => {
		if (list.length === 0) return;
		const clamped = Math.max(0, Math.min(list.length - 1, index));
		const item = list[clamped];
		if (!item) return;
		selectedKey = entryKey(item);
		selectedIndex = clamped;
		if (menu !== null && menu.entryKey !== selectedKey) menu = null;
		ensureVisible(clamped);
		deps.requestRender();
	};

	const applySections = (next: readonly HomeSection[]): void => {
		sections = next;
		const list = flatEntries();
		if (menu !== null && !list.some((item) => entryKey(item) === menu?.entryKey)) menu = null;
		if (list.length > 0) {
			const index = selectedKey !== null ? list.findIndex((item) => entryKey(item) === selectedKey) : -1;
			const nextIndex = index >= 0 ? index : Math.max(0, Math.min(selectedIndex, list.length - 1));
			selectedIndex = nextIndex;
			selectedKey = entryKey(list[nextIndex] as HomeEntry);
		} else {
			selectedIndex = 0;
			selectedKey = null;
		}
		deps.requestRender();
	};

	const scheduleRefresh = (): void => {
		if (disposed || pendingRefresh !== undefined) return;
		pendingRefresh = setImmediate(() => {
			pendingRefresh = undefined;
			if (disposed) return;
			try {
				applySections(source.readSections());
			} catch {
				// Keep the last snapshot when a transient filesystem error occurs.
				deps.requestRender();
			}
		});
	};

	const refresh = (): Promise<void> =>
		new Promise<void>((resolve) => {
			if (disposed) {
				resolve();
				return;
			}
			clearImmediate(pendingRefresh);
			pendingRefresh = undefined;
			setImmediate(() => {
				if (!disposed) {
					try {
						applySections(source.readSections());
					} catch {
						// Keep the last snapshot when a transient filesystem error occurs.
						deps.requestRender();
					}
				}
				resolve();
			});
		});

	const activateEntry = (entry: HomeEntry): void => {
		menu = null;
		hoverKey = null;
		deps.onActivate?.();
		deps.requestRender();
		void source.activate(entry);
	};

	const openMenuFor = (entry: HomeEntry | undefined): boolean => {
		if (entry === undefined) return false;
		const items = source.menu(entry);
		if (items.length === 0) return false;
		const first = items.findIndex((item) => item.enabled);
		menu = { entryKey: entryKey(entry), items, index: first >= 0 ? first : 0 };
		deps.requestRender();
		return true;
	};

	const closeMenu = (): boolean => {
		if (menu === null) return false;
		menu = null;
		deps.requestRender();
		return true;
	};

	const runMenuItem = (item: HomeRowMenuItem | undefined): void => {
		if (item === undefined || !item.enabled) return;
		menu = null;
		hoverKey = null;
		deps.onActivate?.();
		deps.requestRender();
		item.run();
	};

	const handleMenuKey = (data: string): boolean => {
		if (menu === null) return false;
		if (matchesKey(data, "escape") || matchesKey(data, "left")) return closeMenu();
		const delta = matchesKey(data, "up") || data === "k" ? -1 : matchesKey(data, "down") || data === "j" ? 1 : 0;
		if (delta !== 0) {
			menu.index = Math.max(0, Math.min(menu.items.length - 1, menu.index + delta));
			deps.requestRender();
			return true;
		}
		if (matchesKey(data, "enter")) {
			runMenuItem(menu.items[menu.index]);
			return true;
		}
		return true;
	};

	const handleKey = (data: string): boolean => {
		hoverKey = null;
		if (menu !== null) return handleMenuKey(data);
		if (/^[1-9]$/u.test(data)) {
			const list = flatEntries();
			const target = list[Number(data) - 1];
			if (target === undefined) return false;
			selectAt(Number(data) - 1, list);
			activateEntry(target);
			return true;
		}
		if (MENU_KEYS.has(data) || matchesKey(data, "shift+f10") || data === "m" || matchesKey(data, "right")) {
			return openMenuFor(selectedEntry());
		}
		const { list, index } = currentSelection();
		const step =
			matchesKey(data, "up") || data === "k"
				? -1
				: matchesKey(data, "down") || data === "j"
					? 1
					: matchesKey(data, "pageUp")
						? -Math.max(1, Math.floor(lastRows / 2))
						: matchesKey(data, "pageDown")
							? Math.max(1, Math.floor(lastRows / 2))
							: 0;
		if (step !== 0) {
			selectAt(index + step, list);
			return true;
		}
		if (matchesKey(data, "enter")) {
			const item = list[index];
			if (item !== undefined) activateEntry(item);
			return true;
		}
		return false;
	};

	const render = (width: number, height: number, focused: boolean): { lines: string[]; hits: HomeHit[] } => {
		const theme = pancodeTheme();
		lastRows = Math.max(1, height);
		if (sections === null) {
			lastTotalLines = 1;
			const lines = [padAnsi(theme.fg("annotation", clipPlain(`Loading${GLYPH.ellipsis}`, width)), width)];
			while (lines.length < height) lines.push(" ".repeat(width));
			return { lines: lines.slice(0, height), hits: [] };
		}

		const { list, index } = currentSelection();
		if (list[index] !== undefined) {
			selectedIndex = index;
			selectedKey = entryKey(list[index] as HomeEntry);
		}
		if (menu !== null && !list.some((item) => entryKey(item) === menu?.entryKey)) menu = null;

		const tabs = source.hasTabControl();
		const cwd = source.cwd();
		const home = source.home();
		const now = deps.now?.() ?? Date.now();
		const textWidth = Math.max(1, width - 2);
		const activeBandKey = menu === null ? (hoverKey ?? (focused ? selectedKey : null)) : null;

		const virtualLines: string[] = [];
		const virtualHits: HomeHit[] = [];
		let flat = 0;

		for (let s = 0; s < sections.length; s += 1) {
			const section = sections[s] as HomeSection;
			if (s > 0) virtualLines.push(" ".repeat(width));
			const heading = theme.style("sectionHeading", clipPlain(section.title, width), { bold: true });
			virtualLines.push(padAnsi(heading, width));

			for (const entry of section.entries) {
				const key = entryKey(entry);
				const banded = key === activeBandKey;
				const digit = flat < 9 ? `${flat + 1} ` : "  ";
				const label = clipPlain(sanitizeCallTargetText(entry.label), textWidth);
				const title = `${theme.fg("annotation", digit)}${theme.style(banded ? "selectedOption" : "body", label, { bold: true })}`;
				const sub = `  ${theme.fg("annotation", clipPlain(entrySubtitle(entry, tabs, cwd, home, now, textWidth), textWidth))}`;
				const y1 = virtualLines.length;
				virtualLines.push(banded ? railBand(title, width) : padAnsi(title, width));
				virtualHits.push({ kind: "entry", y: y1, key, entry });
				const y2 = virtualLines.length;
				virtualLines.push(banded ? railBand(sub, width) : padAnsi(sub, width));
				virtualHits.push({ kind: "entry", y: y2, key, entry });
				flat += 1;
			}
		}

		lastTotalLines = virtualLines.length;
		const maxScroll = Math.max(0, virtualLines.length - height);
		scrollTop = Math.max(0, Math.min(scrollTop, maxScroll));

		const lines = virtualLines.slice(scrollTop, scrollTop + height);
		const hits: HomeHit[] = [];
		for (const hit of virtualHits) {
			const visibleY = hit.y - scrollTop;
			if (visibleY >= 0 && visibleY < height) hits.push({ ...hit, y: visibleY });
		}
		while (lines.length < height) lines.push(" ".repeat(width));

		if (menu !== null) {
			const anchorRow = hits.reduce(
				(last, hit) => (hit.kind === "entry" && hit.key === menu?.entryKey ? Math.max(last, hit.y) : last),
				-1,
			);
			const entries = menu.items.map((item) => ({
				label: item.enabled ? item.label : `${item.label} (${item.disabledReason ?? "unavailable"})`,
				enabled: item.enabled,
			}));
			const box = railPopup(entries, menu.index, width);
			const preferredStart = anchorRow >= 0 ? anchorRow + 1 : 0;
			const start = preferredStart + box.length <= height ? preferredStart : Math.max(0, height - box.length);
			const end = Math.min(height, start + box.length);
			for (let i = hits.length - 1; i >= 0; i -= 1) {
				const hit = hits[i];
				if (hit !== undefined && hit.y >= start && hit.y < end) hits.splice(i, 1);
			}
			for (let row = 0; row < box.length; row += 1) {
				const y = start + row;
				if (y >= height) break;
				const item = menu.items[row - 1];
				if (row > 0 && item !== undefined && item.enabled) hits.push({ kind: "menu", y, index: row - 1 });
				lines[y] = box[row] as string;
			}
		}

		// Guard against any line shorter or wider than `width` (keeps border alignment exact).
		const fitted = lines.slice(0, height).map((line) => (visibleWidth(line) === width ? line : padAnsi(line, width)));
		return { lines: fitted, hits };
	};

	return {
		render,
		handleKey,
		press(hit) {
			if (hit.kind === "menu") {
				runMenuItem(menu?.items[hit.index]);
				return;
			}
			if (menu !== null) {
				closeMenu();
				return;
			}
			const list = flatEntries();
			const idx = list.findIndex((item) => entryKey(item) === hit.key);
			if (idx >= 0) selectAt(idx, list);
			activateEntry(hit.entry);
		},
		context(hit) {
			if (hit.kind !== "entry") return false;
			const list = flatEntries();
			const idx = list.findIndex((item) => entryKey(item) === hit.key);
			if (idx >= 0) selectAt(idx, list);
			return openMenuFor(hit.entry);
		},
		hover(hit) {
			if (menu !== null) {
				if (hit?.kind === "menu" && hit.index !== menu.index) {
					menu.index = hit.index;
					return true;
				}
				return false;
			}
			const nextKey = hit?.kind === "entry" ? hit.key : null;
			if (nextKey === hoverKey) return false;
			hoverKey = nextKey;
			if (nextKey !== null) {
				const list = flatEntries();
				const idx = list.findIndex((item) => entryKey(item) === nextKey);
				if (idx >= 0) {
					selectedKey = nextKey;
					selectedIndex = idx;
				}
			}
			return true;
		},
		scroll(delta) {
			if (menu !== null) return false;
			const maxScroll = Math.max(0, lastTotalLines - lastRows);
			const nextTop = Math.max(0, Math.min(maxScroll, scrollTop + delta));
			if (nextTop === scrollTop) return false;
			scrollTop = nextTop;
			return true;
		},
		openMenu: () => openMenuFor(selectedEntry()),
		closeMenu,
		menuOpen: () => menu !== null,
		scheduleRefresh,
		refresh,
		newProject() {
			menu = null;
			hoverKey = null;
			void source.newProject();
		},
		hint(nextViewLabel) {
			if (menu !== null) {
				const item = menu.items[menu.index];
				return item !== undefined && !item.enabled
					? { enter: null, extra: [`${item.label}: ${item.disabledReason ?? "unavailable"}`] }
					: { enter: "choose", extra: [] };
			}
			const entry = selectedEntry();
			const enter =
				entry === undefined ? null : entry.kind === "resume" ? "resume" : entry.kind === "new-project" ? "create" : "open";
			const extra: string[] = ["1-9 quick"];
			if (entry !== undefined && source.menu(entry).length > 0) extra.push("m menu");
			if (nextViewLabel !== null) extra.push(`Tab ${nextViewLabel}`);
			return { enter, extra };
		},
		dispose() {
			disposed = true;
			clearImmediate(pendingRefresh);
			pendingRefresh = undefined;
			menu = null;
		},
	};
}
