// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared row shape, human-readable line formatting, mutation diffs and layout tree rendering for the `terminal` tool.
 *
 * `list` and every mutating action render from the same {@link SurfaceRow} shape so callers never need a follow-up
 * `list` call to confirm what changed.
 */
import { type SurfaceState, surfaceStateWords } from "../core/views/surface-state.js";
import type {
	PantermFloatRect,
	PantermLayoutNode,
	PantermPaneRect,
	PantermSplitDirection,
	PantermTabColor,
	PantermTabFold,
	PantermTabGrouping,
	PantermTabLayout,
	PantermWindowSurface,
} from "../lib/panterm/control-types.js";
import type { TerminalEntry, TerminalKind, TerminalSnapshot } from "./terminal-registry.js";
import {
	liveWindowFacts,
	type PaneSide,
	paneSides,
	type VisibleSurface,
	visibleSurface,
	type WindowMapFacts,
	windowMap,
} from "./window-map.js";

const MAX_CHANGED_LINES = 24;

interface SurfaceRow {
	readonly name: string;
	readonly kind: TerminalEntry["kind"];
	readonly title: string;
	readonly label?: string;
	readonly folder: string;
	readonly place?: PantermWindowSurface["place"];
	readonly order?: number;
	readonly launch?: TerminalKind;
	readonly owned: boolean;
	readonly self: boolean;
	readonly openedBy?: string;
	readonly tab?: string;
	readonly sameTab?: true;
	readonly side?: PaneSide;
	readonly focused?: true;
	readonly hidden?: true;
	readonly runs?: string;
	readonly state?: SurfaceState;
	readonly status?: SurfaceState;
	readonly mark?: SurfaceState;
	readonly exitCode?: number;
	readonly rect?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
	readonly float?: PantermFloatRect;
	readonly z?: number;
	readonly share?: number;
	readonly zoomed?: true;
	readonly color?: PantermTabColor | "custom";
	readonly pinned?: true;
	readonly group?: string;
	readonly grouping?: PantermTabGrouping;
	readonly folded?: true;
	readonly fold?: PantermTabFold;
}

interface RowCounts {
	readonly stripTabs: number;
	readonly panesByTab: ReadonlyMap<string, number>;
}

type NamedLayoutNode =
	| { readonly pane: string }
	| {
			readonly split: PantermSplitDirection;
			readonly ratio: number;
			readonly first: NamedLayoutNode;
			readonly second: NamedLayoutNode;
	  };

interface NamedTabLayout {
	readonly tiles: NamedLayoutNode;
	readonly floats?: ReadonlyArray<{ readonly pane: string; readonly rect: PantermFloatRect }>;
	readonly zoomed?: string;
}

function surfaceRow(entry: TerminalEntry, seen: VisibleSurface): SurfaceRow {
	return {
		name: entry.name,
		kind: entry.kind,
		title: seen.title,
		...(seen.label !== undefined ? { label: seen.label } : {}),
		folder: seen.folder,
		...(entry.place !== undefined ? { place: entry.place } : {}),
		...(entry.order !== undefined ? { order: entry.order } : {}),
		...(entry.launch !== null ? { launch: entry.launch } : {}),
		owned: entry.owned,
		self: entry.self,
		...(seen.openedBy !== null ? { openedBy: seen.openedBy } : {}),
		...(entry.tabName !== null ? { tab: entry.tabName } : {}),
		...(seen.sameTab ? { sameTab: true as const } : {}),
		...(seen.side !== null ? { side: seen.side } : {}),
		...(entry.focused ? { focused: true as const } : {}),
		...(seen.hidden ? { hidden: true as const } : {}),
		...(seen.runs !== null ? { runs: seen.runs } : {}),
		...(seen.state !== null ? { state: seen.state } : {}),
		...(entry.status !== undefined ? { status: entry.status } : {}),
		...(entry.mark !== undefined ? { mark: entry.mark } : {}),
		...(entry.exited !== undefined ? { exitCode: entry.exited.code } : {}),
		...(entry.rect !== undefined
			? { rect: { x: entry.rect.x, y: entry.rect.y, width: entry.rect.width, height: entry.rect.height } }
			: {}),
		...(entry.floatRect !== undefined ? { float: { ...entry.floatRect } } : {}),
		...(entry.z !== undefined && entry.z > 0 ? { z: entry.z } : {}),
		...(entry.share !== undefined ? { share: Math.round(entry.share) / 1000 } : {}),
		...(entry.zoomed === true ? { zoomed: true as const } : {}),
		...(entry.color !== undefined ? { color: entry.color } : {}),
		...(entry.pinned === true ? { pinned: true as const } : {}),
		...(seen.group !== undefined ? { group: seen.group } : {}),
		...(entry.grouping !== undefined ? { grouping: entry.grouping } : {}),
		...(entry.folded === true ? { folded: true as const } : {}),
		...(entry.fold !== undefined ? { fold: entry.fold } : {}),
	};
}

export function rowLine(row: SurfaceRow, counts?: RowCounts): string {
	const what = row.launch ?? row.kind;
	const titlePart = row.title.length > 0 ? ` ${JSON.stringify(row.title)}` : "";
	const labelPart = row.label !== undefined && row.label.length > 0 ? ` [${row.label}]` : "";
	const owner = row.self
		? "this PanCode"
		: row.owned
			? "opened by this session"
			: row.openedBy !== undefined
				? `opened by session ${row.openedBy}`
				: "not opened by this session";
	const orderFact = (() => {
		if (row.order === undefined) return null;
		if (row.kind === "tab" && !row.hidden && counts && counts.stripTabs > 0)
			return `tab ${row.order + 1} of ${counts.stripTabs}`;
		if (row.kind === "pane" && counts) {
			const tabTotal = counts.panesByTab.get(row.tab ?? "__self__");
			if (tabTotal !== undefined && tabTotal > 0) return `pane ${row.order + 1} of ${tabTotal}`;
		}
		return null;
	})();
	const floatFact =
		row.place === "float"
			? row.float !== undefined
				? `float${row.z !== undefined ? ` z${row.z}` : ""} ${row.float.x},${row.float.y} ${row.float.width}x${row.float.height}`
				: row.z !== undefined
					? `float z${row.z}`
					: "floating"
			: null;
	const groupFact =
		row.group !== undefined
			? `group ${row.group}${row.folded ? " (folded)" : row.fold === "manual" ? " (fold manual)" : ""}`
			: null;
	const facts = [
		row.kind,
		owner,
		...(row.runs !== undefined && !row.self ? [`runs ${row.runs}`] : []),
		...(row.state !== undefined ? [surfaceStateWords(row.state)] : []),
		...(row.exitCode !== undefined ? [`exited ${row.exitCode}`] : []),
		...(row.focused ? ["focused"] : []),
		...(row.hidden ? ["hidden"] : []),
		...(orderFact !== null ? [orderFact] : []),
		...(floatFact !== null ? [floatFact] : []),
		...(row.share !== undefined ? [`share ${row.share.toFixed(2)}`] : []),
		...(row.zoomed ? ["zoomed"] : []),
		...(row.color !== undefined && row.color !== "default" ? [row.color] : []),
		...(row.pinned ? ["pinned"] : []),
		...(groupFact !== null ? [groupFact] : []),
		...(row.mark !== undefined && row.mark !== "idle" ? [`mark ${row.mark}`] : []),
		...(row.side !== undefined
			? [row.side === "left" || row.side === "right" ? `${row.side} of your pane` : `${row.side} your pane`]
			: row.sameTab && !row.self
				? ["in your tab"]
				: []),
	];
	const cwd = row.folder.length > 0 ? ` in ${row.folder}` : "";
	return `${what} ${row.name}${titlePart}${labelPart} (${facts.join(", ")})${cwd}`;
}

export function rowsOf(
	snapshot: TerminalSnapshot,
	sessionId: string | null,
	runState: WindowMapFacts["runState"],
	layout?: ReadonlyArray<PantermPaneRect>,
): { readonly rows: SurfaceRow[]; readonly counts: RowCounts } {
	const rects =
		layout ??
		snapshot.entries.flatMap((entry) => (entry.place === "tile" && entry.rect !== undefined ? [entry.rect] : []));
	const self = snapshot.entries.find((entry) => entry.self);
	const tabPanes = new Set(snapshot.entries.filter((entry) => entry.tabId === self?.tabId).map((entry) => entry.id));
	const asking = { sessionId, tabId: self?.tabId ?? null, sides: paneSides(self?.id ?? null, tabPanes, rects) };
	const panesByTab = new Map<string, number>();
	let stripTabs = 0;
	let hasSelfTab = false;
	for (const entry of snapshot.entries) {
		if (entry.kind === "tab" && !entry.hidden) stripTabs += 1;
		if (entry.self) hasSelfTab = true;
		if (entry.kind === "pane") {
			const key = entry.tabName ?? "__self__";
			panesByTab.set(key, (panesByTab.get(key) ?? 0) + 1);
		} else if (entry.kind === "tab" && entry.paneId !== null) {
			panesByTab.set(entry.name, (panesByTab.get(entry.name) ?? 0) + 1);
		}
	}
	if (hasSelfTab) stripTabs += 1;
	const rows = windowMap(snapshot, sessionId, liveWindowFacts(runState)).map((surface) =>
		surfaceRow(surface.entry, visibleSurface(surface, asking)),
	);
	return { rows, counts: { stripTabs, panesByTab } };
}

export function changedRows(
	before: ReadonlyArray<SurfaceRow>,
	after: ReadonlyArray<SurfaceRow>,
	targetNames: ReadonlyArray<string> = [],
): { readonly changed: SurfaceRow[]; readonly removed: string[] } {
	const beforeJson = new Map(before.map((row) => [row.name.toLowerCase(), JSON.stringify(row)]));
	const afterNames = new Set(after.map((row) => row.name.toLowerCase()));
	const targets = new Set(targetNames.map((name) => name.toLowerCase()));
	const changed: SurfaceRow[] = [];
	for (const row of after) {
		const key = row.name.toLowerCase();
		if (targets.has(key) || beforeJson.get(key) !== JSON.stringify(row)) changed.push(row);
	}
	const removed = before.filter((row) => !afterNames.has(row.name.toLowerCase())).map((row) => row.name);
	return { changed, removed };
}

export function formatChangedLines(changed: ReadonlyArray<SurfaceRow>, counts?: RowCounts): string[] {
	const shown = changed.slice(0, MAX_CHANGED_LINES).map((row) => `- ${rowLine(row, counts)}`);
	if (changed.length > MAX_CHANGED_LINES) shown.push(`... and ${changed.length - MAX_CHANGED_LINES} more`);
	return shown;
}

export function namedTabLayout(layout: PantermTabLayout, snapshot: TerminalSnapshot): NamedTabLayout {
	const nameOf = (paneId: string): string =>
		snapshot.entries.find((entry) => entry.paneId === paneId || entry.id === paneId)?.name ?? paneId;
	const convertNode = (node: PantermLayoutNode): NamedLayoutNode =>
		"pane" in node
			? { pane: nameOf(node.pane) }
			: {
					split: node.split,
					ratio: Math.round(node.ratio) / 1000,
					first: convertNode(node.first),
					second: convertNode(node.second),
				};
	return {
		tiles: convertNode(layout.tiles),
		...(layout.floats.length > 0
			? { floats: layout.floats.map((float) => ({ pane: nameOf(float.pane), rect: { ...float.rect } })) }
			: {}),
		...(layout.zoomed !== null ? { zoomed: nameOf(layout.zoomed) } : {}),
	};
}

export function formatLayoutTree(layout: NamedTabLayout): string {
	const lines: string[] = [];
	const walk = (node: NamedLayoutNode, indent: string): void => {
		if ("pane" in node) {
			lines.push(`${indent}pane ${node.pane}`);
			return;
		}
		lines.push(`${indent}split ${node.split} (ratio ${node.ratio.toFixed(2)})`);
		walk(node.first, `${indent}  `);
		walk(node.second, `${indent}  `);
	};
	walk(layout.tiles, "");
	if (layout.floats !== undefined && layout.floats.length > 0) {
		lines.push("floats:");
		for (let index = 0; index < layout.floats.length; index += 1) {
			const float = layout.floats[index];
			if (!float) continue;
			const { x, y, width, height } = float.rect;
			lines.push(`  z${index + 1} ${float.pane} ${x},${y} ${width}x${height}`);
		}
	}
	if (layout.zoomed !== undefined) lines.push(`zoomed: ${layout.zoomed}`);
	return lines.join("\n");
}
