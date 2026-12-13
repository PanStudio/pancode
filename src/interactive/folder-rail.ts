// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The side rail's FOLDERS view (product spec §3): a navigator over the folders PanCode can work in, never a file
 * viewer. It draws the lazily listed tree, owns its selection, scroll and folder menu, and hands menu entries to the
 * caller's actions. Keys are rail-local: Up/Down move, Right expands or enters, Left collapses or climbs, Enter
 * toggles, `.` shows dot-folders, Menu, Shift+F10 or `m` opens the menu.
 */
import { matchesKey, truncateToWidth, visibleWidth } from "../engine/tui.js";
import type { FolderNode, FolderTree } from "./folder-rail-tree.js";
import { clipPlain, clipTail, railBand, railPopup } from "./sidebar-popup.js";
import { GLYPH, RAIL_GLYPH as MARK, padAnsi, pancodeTheme } from "./theme/index.js";

/** The PC Menu key as xterm (`CSI 29 ~`) and the kitty keyboard protocol report it. */
const MENU_KEYS: ReadonlySet<string> = new Set(["\x1b[29~", "\x1b[57363u"]);

export interface FolderMenuItem {
	readonly key: string;
	readonly label: string;
	/** Why the entry cannot run on this folder, or absent when it can. */
	readonly blocked?: string;
	run(): void;
}

export type FolderHit =
	| { readonly kind: "row"; readonly y: number; readonly path: string; readonly chevronEnd: number }
	| { readonly kind: "menu"; readonly y: number; readonly index: number };

export interface FolderRail {
	/** Body rows of the view, at most `rows` of them, and where a click lands. */
	render(width: number, rows: number, focused: boolean): { lines: string[]; hits: FolderHit[] };
	handleKey(data: string): boolean;
	/** Left press: a row selects (its chevron toggles), a menu row runs. */
	press(hit: FolderHit, x: number): void;
	/** Right press: select the row and open its menu. */
	context(hit: FolderHit): void;
	doubleClick(hit: FolderHit, x: number): void;
	/** The pointer over `hit`, or off the view: a row takes the selection, a menu row the highlight. True on a change. */
	hover(hit: FolderHit | null): boolean;
	/** Wheel: move the selection `delta` rows. */
	scroll(delta: number): void;
	openMenu(): boolean;
	closeMenu(): boolean;
	menuOpen(): boolean;
	/** Show `folder` selected, expanding its ancestors; false outside every root. */
	reveal(folder: string): Promise<boolean>;
	hint(nextViewLabel?: string): { enter: string | null; extra: string[] };
}

export function createFolderRail(deps: {
	tree: FolderTree;
	menu: (node: FolderNode) => FolderMenuItem[];
	requestRender: () => void;
}): FolderRail {
	const { tree } = deps;
	let showHidden = false;
	let selectedPath: string | null = null;
	let selectedIndex = 0;
	let top = 0;
	let menu: { path: string; items: FolderMenuItem[]; index: number } | null = null;
	/** Body height of the last frame, so keys page and keep the selection in view between frames. */
	let lastRows = 10;
	/** The pointer is over the view, so the selection is drawn on the band without the keyboard. */
	let hovering = false;

	const rows = (): FolderNode[] => tree.visible(showHidden);

	const current = (): { list: FolderNode[]; index: number } => {
		const list = rows();
		let index = list.findIndex((node) => node.path === selectedPath);
		if (index < 0) index = Math.max(0, Math.min(selectedIndex, list.length - 1));
		return { list, index };
	};

	const select = (node: FolderNode | undefined, list = rows()): void => {
		if (!node) return;
		selectedPath = node.path;
		selectedIndex = Math.max(0, list.indexOf(node));
		if (menu && menu.path !== node.path) menu = null;
		deps.requestRender();
	};

	const selected = (): FolderNode | undefined => {
		const { list, index } = current();
		return list[index];
	};

	const openMenu = (): boolean => {
		const node = selected();
		if (!node) return false;
		const items = deps.menu(node);
		const first = items.findIndex((item) => item.blocked === undefined);
		menu = { path: node.path, items, index: first >= 0 ? first : 0 };
		deps.requestRender();
		return true;
	};

	const closeMenu = (): boolean => {
		if (menu === null) return false;
		menu = null;
		deps.requestRender();
		return true;
	};

	const runItem = (item: FolderMenuItem | undefined): void => {
		if (!item || item.blocked !== undefined) return;
		menu = null;
		deps.requestRender();
		item.run();
	};

	const toggle = (node: FolderNode): void => {
		if (node.root === "home") return;
		tree.toggle(node);
	};

	const menuKey = (data: string): boolean => {
		if (!menu) return false;
		if (matchesKey(data, "escape") || matchesKey(data, "left")) return closeMenu();
		const delta = matchesKey(data, "up") || data === "k" ? -1 : matchesKey(data, "down") || data === "j" ? 1 : 0;
		if (delta !== 0) {
			menu.index = Math.max(0, Math.min(menu.items.length - 1, menu.index + delta));
			deps.requestRender();
			return true;
		}
		if (matchesKey(data, "enter")) {
			runItem(menu.items[menu.index]);
			return true;
		}
		const shortcut = matchesKey(data, "delete") ? "Del" : data;
		const item = menu.items.find((entry) => entry.key === shortcut);
		if (item) {
			runItem(item);
			return true;
		}
		// Every other key stays with the open menu.
		return true;
	};

	const handleKey = (data: string): boolean => {
		if (menu) return menuKey(data);
		if (MENU_KEYS.has(data) || matchesKey(data, "shift+f10") || data === "m" || data === "+") return openMenu();
		if (data === ".") {
			showHidden = !showHidden;
			deps.requestRender();
			return true;
		}
		const { list, index } = current();
		const node = list[index];
		const step =
			matchesKey(data, "up") || data === "k"
				? -1
				: matchesKey(data, "down") || data === "j"
					? 1
					: matchesKey(data, "pageUp")
						? -lastRows
						: matchesKey(data, "pageDown")
							? lastRows
							: 0;
		if (step !== 0) {
			select(list[Math.max(0, Math.min(list.length - 1, index + step))], list);
			return true;
		}
		if (!node) return false;
		if (matchesKey(data, "right")) {
			if (!node.expanded) void tree.expand(node);
			else select(list[index + 1]?.parent === node ? list[index + 1] : node, list);
			return true;
		}
		if (matchesKey(data, "left")) {
			if (node.expanded && node.root !== "home") tree.collapse(node);
			else if (node.parent) select(node.parent, list);
			return true;
		}
		if (matchesKey(data, "enter")) {
			toggle(node);
			return true;
		}
		return false;
	};

	const nodeOf = (hit: FolderHit): FolderNode | undefined =>
		hit.kind === "row" ? rows().find((node) => node.path === hit.path) : undefined;

	/** A row's text, styled by role, and placed on the shared selection band when `highlight`. */
	const rowText = (node: FolderNode, width: number, highlight: boolean): { text: string; chevronEnd: number } => {
		const theme = pancodeTheme();
		if (node.root === "home") {
			const line = theme.style("sectionHeading", "~", { bold: true });
			return { text: highlight ? railBand(line, width) : padAnsi(line, width), chevronEnd: 0 };
		}
		const head = `${" ".repeat(node.depth * 2)}${node.root === "linked" ? MARK.link : node.expanded ? MARK.open : MARK.closed} `;
		const right =
			node.branch !== null ? `${MARK.branch} ${node.branch}` : node.root === "linked" ? `${MARK.to} ${node.path}` : "";
		const nameWidth = Math.max(1, width - visibleWidth(head));
		const fullName = `${node.name}/`;
		// On the selection band, show the hidden tail of a clipped folder name without changing row count (#46).
		const name = highlight ? clipTail(fullName, nameWidth) : clipPlain(fullName, nameWidth);
		const gap = width - visibleWidth(head) - visibleWidth(name) - visibleWidth(right);
		const tone = node.ignored ? "annotation" : node.hidden ? "secondaryDescription" : "body";
		const tail =
			gap >= 2 && right
				? `${" ".repeat(gap - 1)}${theme.fg(node.branch !== null ? "commandHint" : "annotation", right)} `
				: "";
		const line = `${theme.fg("annotation", head)}${theme.fg(tone, name)}${tail}`;
		return {
			text: highlight ? railBand(line, width) : padAnsi(line, width),
			chevronEnd: visibleWidth(head),
		};
	};

	const render = (width: number, height: number, focused: boolean): { lines: string[]; hits: FolderHit[] } => {
		const theme = pancodeTheme();
		lastRows = Math.max(1, height);
		const { list, index } = current();
		const selectedNode = list[index];
		if (selectedNode) {
			selectedPath = selectedNode.path;
			selectedIndex = index;
		}
		if (menu && menu.path !== selectedPath) menu = null;
		const fit = (text: string): string =>
			padAnsi(visibleWidth(text) > width ? truncateToWidth(text, width, GLYPH.ellipsis, false) : text, width);
		const hasEmptyNote = (node: FolderNode): boolean =>
			node.expanded &&
			!node.loading &&
			node.children !== null &&
			!node.children.some((child) => showHidden || !child.hidden);
		const itemRows = (node: FolderNode): number => 1 + (hasEmptyNote(node) ? 1 : 0) + (node.loading ? 1 : 0);

		// Keep the selected row and its open menu inside the window by walking back from `index`
		// rather than re-drawing the viewport for every skipped row.
		top = Math.max(0, Math.min(top, index));
		let used = 1 + (menu ? menu.items.length + 2 : 0);
		let minTop = index;
		while (minTop > top) {
			const prev = list[minTop - 1];
			if (prev === undefined) break;
			const prevRows = itemRows(prev);
			if (used + prevRows > height) break;
			used += prevRows;
			minTop -= 1;
		}
		if (minTop > top) top = minTop;

		const lines: string[] = [];
		const hits: FolderHit[] = [];
		for (let i = top; i < list.length && lines.length < height; i += 1) {
			const node = list[i] as FolderNode;
			const isSelected = i === index;
			const { text, chevronEnd } = rowText(node, width, !menu && isSelected && (focused || hovering));
			lines.push(text);
			hits.push({ kind: "row", y: lines.length - 1, path: node.path, chevronEnd });
			if (isSelected && menu) {
				const maxLabel = Math.max(1, width - 4);
				const align = menu.items.every((item) => visibleWidth(`${item.key.padEnd(3)} ${item.label}`) <= maxLabel);
				const entries = menu.items.map((item) => ({
					label: `${align ? item.key.padEnd(3) : item.key} ${item.label}`,
					enabled: item.blocked === undefined,
				}));
				for (const [row, line] of railPopup(entries, menu.index, width).entries()) {
					if (row > 0 && row <= entries.length) hits.push({ kind: "menu", y: lines.length, index: row - 1 });
					lines.push(line);
				}
			}
			if (hasEmptyNote(node)) {
				const pad = " ".repeat((node.root === "home" ? 0 : node.depth + 1) * 2 + 2);
				const why = node.error !== null ? "unreadable" : node.children?.length ? "dot-folders only" : "no folders";
				lines.push(fit(theme.fg("annotation", `${pad}${why}`)));
			}
			if (node.loading) lines.push(fit(theme.fg("annotation", `  Loading${GLYPH.ellipsis}`)));
		}
		const visibleLines = lines.slice(0, height);
		const visibleHits = hits.filter((hit) => hit.y < height);
		while (visibleLines.length < height) visibleLines.push(" ".repeat(width));
		return { lines: visibleLines, hits: visibleHits };
	};

	return {
		render,
		handleKey,
		press(hit, x) {
			if (hit.kind === "menu") {
				runItem(menu?.items[hit.index]);
				return;
			}
			const node = nodeOf(hit);
			if (!node) return;
			select(node);
			if (x < hit.chevronEnd) toggle(node);
		},
		context(hit) {
			const node = nodeOf(hit);
			if (!node) return;
			select(node);
			openMenu();
		},
		hover(hit) {
			const before = `${hovering}|${selectedPath}|${menu?.index}`;
			hovering = hit !== null;
			if (hit?.kind === "menu" && menu) menu.index = hit.index;
			else if (hit?.kind === "row" && !menu) {
				const list = rows();
				const node = list.find((candidate) => candidate.path === hit.path);
				if (node) {
					selectedPath = node.path;
					selectedIndex = list.indexOf(node);
				}
			}
			return before !== `${hovering}|${selectedPath}|${menu?.index}`;
		},
		doubleClick(hit, x) {
			const node = nodeOf(hit);
			// The first press on a chevron already toggled; only the name toggles on a double click.
			if (node && hit.kind === "row" && x >= hit.chevronEnd) toggle(node);
		},
		scroll(delta) {
			// The wheel walks the selection, so the window follows it the same way the arrows do.
			if (menu) return;
			const { list, index } = current();
			select(list[Math.max(0, Math.min(list.length - 1, index + delta))], list);
		},
		openMenu,
		closeMenu,
		menuOpen: () => menu !== null,
		async reveal(folder) {
			const node = await tree.reveal(folder);
			if (!node) return false;
			select(node);
			return true;
		},
		hint(nextViewLabel = "threads") {
			if (menu) {
				const item = menu.items[menu.index];
				return item?.blocked !== undefined
					? { enter: null, extra: [`${item.label}: ${item.blocked}`] }
					: { enter: "choose", extra: [] };
			}
			const node = selected();
			return {
				enter: node && node.root !== "home" ? (node.expanded ? "collapse" : "expand") : null,
				extra: [`Tab ${nextViewLabel}`, "m menu", `. ${showHidden ? "hide" : "show"} dot-folders`],
			};
		},
	};
}
