// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Admission and validation for the eleven window-arrangement actions of the `terminal` tool:
 * `reorder`, `group`, `fold`, `pin`, `color`, `mark`, `stack`, `zoom`, `swap`, `layout`, and `next-waiting`.
 *
 * Resolves every surface name to its live PanTerm entry/id at admission time so the operator approves exact targets
 * and the tool body never looks up names a second time.
 */
import type { SurfaceState } from "../core/views/surface-state.js";
import type {
	PantermFloatOrder,
	PantermFloatRect,
	PantermLayoutNode,
	PantermTabColor,
	PantermTabGrouping,
	PantermTabLayout,
	PantermTabMoveHow,
	PantermTabStatus,
} from "../lib/panterm/control-types.js";
import type { TerminalEntry, TerminalSnapshot } from "./terminal-registry.js";

export const ARRANGE_ACTIONS = [
	"reorder",
	"group",
	"fold",
	"pin",
	"color",
	"mark",
	"stack",
	"zoom",
	"swap",
	"layout",
	"next-waiting",
] as const;
export type ArrangeAction = (typeof ARRANGE_ACTIONS)[number];

export const TAB_COLOR_VALUES = ["default", "red", "orange", "yellow", "green", "blue", "purple"] as const;
export const MARK_STATUS_VALUES = ["idle", "working", "waiting", "done", "failed"] as const;
export const POSITION_VALUES = ["first", "last", "before", "after", "front", "back", "up", "down"] as const;

export type ArrangeOp =
	| { readonly action: "reorder"; readonly entry: TerminalEntry; readonly how: PantermTabMoveHow; readonly ref?: string }
	| { readonly action: "group"; readonly entry: TerminalEntry; readonly mode: PantermTabGrouping; readonly key?: string }
	| { readonly action: "fold"; readonly entry: TerminalEntry; readonly on: boolean }
	| { readonly action: "pin"; readonly entry: TerminalEntry; readonly on: boolean }
	| { readonly action: "color"; readonly entry: TerminalEntry; readonly color: PantermTabColor }
	| { readonly action: "mark"; readonly entry: TerminalEntry; readonly status: PantermTabStatus }
	| { readonly action: "stack"; readonly entry: TerminalEntry; readonly to: PantermFloatOrder }
	| { readonly action: "zoom"; readonly entry: TerminalEntry; readonly on: boolean }
	| { readonly action: "swap"; readonly a: TerminalEntry; readonly b: TerminalEntry }
	| { readonly action: "layout-read"; readonly entry: TerminalEntry }
	| { readonly action: "layout-apply"; readonly entry: TerminalEntry; readonly layout: PantermTabLayout }
	| { readonly action: "next-waiting" };

type ArrangeAdmission =
	| { readonly kind: "refused"; readonly message: string }
	| {
			readonly kind: "arrange";
			readonly op: ArrangeOp;
			readonly entries: ReadonlyArray<TerminalEntry>;
			readonly asks: ReadonlyArray<string>;
	  };

interface ArrangeHelpers {
	describe(entry: TerminalEntry): string;
	notOwned(entry: TerminalEntry): string;
	tabRunsSession(entry: TerminalEntry, snapshot: TerminalSnapshot, paneOnly?: boolean): boolean;
}

const CONTROL_CHAR_RE = /\p{Cc}/u;
const GROUP_KEY_MAX = 64;
const LAYOUT_MAX_DEPTH = 8;

function refused(message: string): ArrangeAdmission {
	return { kind: "refused", message };
}

function textArg(args: Record<string, unknown>, key: string): string | undefined {
	const value = args[key];
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function boolArg(args: Record<string, unknown>, key: string, defaultValue: boolean): boolean | string {
	const value = args[key];
	if (value === undefined) return defaultValue;
	return typeof value === "boolean" ? value : `${key} is true or false`;
}

/** Validate a float rectangle `{x, y, width, height}` in thousandths (0..1000). */
export function parseFloatRectArg(raw: unknown): PantermFloatRect | string | undefined {
	if (raw === undefined) return undefined;
	if (raw === null || typeof raw !== "object" || Array.isArray(raw))
		return "rect is an object with integer x, y, width, height (thousandths, 0..1000)";
	const record = raw as Record<string, unknown>;
	const { x, y, width, height } = record;
	if (
		typeof x !== "number" ||
		typeof y !== "number" ||
		typeof width !== "number" ||
		typeof height !== "number" ||
		!Number.isInteger(x) ||
		!Number.isInteger(y) ||
		!Number.isInteger(width) ||
		!Number.isInteger(height)
	)
		return "rect x, y, width and height must be integers";
	if (x < 0 || y < 0 || width <= 0 || height <= 0 || x + width > 1000 || y + height > 1000)
		return "rect must have positive width and height and fit within 0..1000";
	return { x, y, width, height };
}

function tabAsk(verb: string, entry: TerminalEntry, helpers: ArrangeHelpers): string[] {
	if (entry.self) return [`${verb} this PanCode's own tab`];
	if (!entry.owned) return [`${verb} ${helpers.describe(entry)}, ${helpers.notOwned(entry)}`];
	if (entry.hasForeignPanes)
		return [`${verb} ${helpers.describe(entry)}, which also holds surfaces this session did not open`];
	return [];
}

function parseLayoutApply(raw: unknown, tabId: string, snapshot: TerminalSnapshot): PantermTabLayout | string {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return "layout must be an object";
	const obj = raw as Record<string, unknown>;
	const tabPaneIds = new Set(
		snapshot.entries
			.filter((entry) => entry.tabId === tabId && entry.paneId !== null)
			.map((entry) => entry.paneId as string),
	);
	if (tabPaneIds.size === 0) return "the tab has no panes to arrange";
	const seen = new Set<string>();
	const tiled = new Set<string>();

	const resolvePane = (name: unknown): string | string[] => {
		if (typeof name !== "string" || name.trim().length === 0) return ["layout pane name must be a non-empty string"];
		const found = snapshot.find(name);
		if (!found || found.paneId === null) return [`unknown pane '${name}' in layout`];
		if (found.tabId !== tabId) return [`pane '${name}' is not in this tab`];
		if (seen.has(found.paneId)) return [`pane '${name}' appears more than once in layout`];
		seen.add(found.paneId);
		return found.paneId;
	};

	const parseNode = (node: unknown, depth: number): PantermLayoutNode | string => {
		if (depth > LAYOUT_MAX_DEPTH) return `a tab's panes cannot be split more than ${LAYOUT_MAX_DEPTH} levels deep`;
		if (node === null || typeof node !== "object" || Array.isArray(node)) return "invalid layout node";
		const rec = node as Record<string, unknown>;
		if ("pane" in rec) {
			const id = resolvePane(rec.pane);
			if (Array.isArray(id)) return id[0] as string;
			tiled.add(id);
			return { pane: id };
		}
		const { split, ratio, first, second } = rec;
		if (split !== "right" && split !== "down") return "layout split direction must be 'right' or 'down'";
		if (typeof ratio !== "number" || !Number.isFinite(ratio) || ratio < 0.1 || ratio > 0.9)
			return "layout split ratio must be a number from 0.1 to 0.9";
		const left = parseNode(first, depth + 1);
		if (typeof left === "string") return left;
		const right = parseNode(second, depth + 1);
		if (typeof right === "string") return right;
		return { split, ratio: Math.round(ratio * 1000), first: left, second: right };
	};

	const tiles = parseNode(obj.tiles, 0);
	if (typeof tiles === "string") return tiles;

	const floats: Array<{ readonly pane: string; readonly rect: PantermFloatRect }> = [];
	if (obj.floats !== undefined) {
		if (!Array.isArray(obj.floats)) return "layout floats must be an array";
		for (const item of obj.floats) {
			if (item === null || typeof item !== "object" || Array.isArray(item)) return "invalid float entry in layout";
			const rec = item as Record<string, unknown>;
			const id = resolvePane(rec.pane);
			if (Array.isArray(id)) return id[0] as string;
			const rect = parseFloatRectArg(rec.rect);
			if (rect === undefined) return "layout float entry requires rect";
			if (typeof rect === "string") return rect;
			floats.push({ pane: id, rect });
		}
	}

	for (const paneId of tabPaneIds) {
		if (!seen.has(paneId)) {
			const missing = snapshot.entries.find((e) => e.paneId === paneId)?.name ?? paneId;
			return `layout leaves out pane '${missing}'`;
		}
	}

	let zoomed: string | null = null;
	if (obj.zoomed !== undefined && obj.zoomed !== null) {
		if (typeof obj.zoomed !== "string" || obj.zoomed.trim().length === 0) return "layout zoomed must be a pane name";
		const target = snapshot.find(obj.zoomed);
		if (!target || target.paneId === null || target.tabId !== tabId)
			return `layout zoomed pane '${obj.zoomed}' is not in this tab`;
		if (!tiled.has(target.paneId)) return "a float cannot be zoomed";
		zoomed = target.paneId;
	}
	return { zoomed, floats, tiles };
}

export function planArrange(
	action: ArrangeAction,
	entry: TerminalEntry | undefined,
	args: Record<string, unknown>,
	snapshot: TerminalSnapshot,
	helpers: ArrangeHelpers,
): ArrangeAdmission {
	if (action === "next-waiting") {
		if (args.name !== undefined) return refused("action=next-waiting takes no name");
		const waiting = snapshot.entries.filter((e) => e.status === "waiting");
		if (waiting.length === 0) return refused("no pane needs input");
		const asks = waiting.some((e) => !e.owned)
			? ["focus the next pane waiting for input, which may be one this session did not open"]
			: [];
		return { kind: "arrange", op: { action: "next-waiting" }, entries: [], asks };
	}

	if (entry === undefined) return refused(`action=${action} needs name; action=list shows the names`);

	if (action === "reorder") {
		if (entry.kind !== "tab" && !entry.self) return refused(`${entry.name} is a pane; reorder names a tab`);
		if (entry.hidden) return refused(`${entry.name} is hidden; show it first`);
		const hasIndex = args.index !== undefined;
		const pos = textArg(args, "position");
		if (hasIndex === (pos !== undefined)) return refused("action=reorder needs either index or position");
		let how: PantermTabMoveHow;
		let ref: string | undefined;
		if (hasIndex) {
			if (typeof args.index !== "number" || !Number.isInteger(args.index) || args.index < 0)
				return refused("index must be a non-negative integer");
			how = "index";
			ref = String(args.index);
		} else {
			if (pos !== "first" && pos !== "last" && pos !== "before" && pos !== "after")
				return refused("reorder position is first, last, before or after");
			how = pos;
			if (pos === "before" || pos === "after") {
				const nearName = textArg(args, "near");
				if (nearName === undefined) return refused(`reorder position=${pos} needs near`);
				const near = snapshot.find(nearName);
				if (near === undefined) return refused(`no surface is named '${nearName}'; action=list shows the names`);
				if ((near.kind !== "tab" && !near.self) || near.hidden)
					return refused("reorder near must name a visible strip tab");
				if (near.tabId === entry.tabId) return refused("a tab cannot move relative to itself");
				ref = near.tabId;
			}
		}
		return {
			kind: "arrange",
			op: { action: "reorder", entry, how, ...(ref !== undefined ? { ref } : {}) },
			entries: [entry],
			asks: tabAsk("reorder", entry, helpers),
		};
	}

	if (action === "group") {
		if (entry.kind !== "tab" && !entry.self) return refused(`${entry.name} is a pane; group names a tab`);
		if (entry.pinned) return refused("unpin the tab before grouping it");
		const group = textArg(args, "group");
		if (group === undefined) return refused("action=group needs group (a key, auto, or none)");
		let mode: PantermTabGrouping;
		let key: string | undefined;
		if (group === "auto" || group === "none") mode = group;
		else {
			if (group.length > GROUP_KEY_MAX || CONTROL_CHAR_RE.test(group))
				return refused(`group key must be 1-${GROUP_KEY_MAX} printable characters`);
			mode = "set";
			key = group;
		}
		return {
			kind: "arrange",
			op: { action: "group", entry, mode, ...(key !== undefined ? { key } : {}) },
			entries: [entry],
			asks: tabAsk("group", entry, helpers),
		};
	}

	if (action === "fold") {
		if (entry.kind !== "tab" && !entry.self) return refused(`${entry.name} is a pane; fold names a tab`);
		if (!entry.group) return refused("the tab has no group");
		const on = boolArg(args, "on", true);
		if (typeof on === "string") return refused(on);
		const groupTabs = snapshot.entries.filter((e) => (e.kind === "tab" || e.self) && e.group === entry.group);
		const foreign = groupTabs.some((e) => !e.owned || e.hasForeignPanes || e.self);
		const asks = foreign
			? [`${on ? "fold" : "unfold"} group ${JSON.stringify(entry.group)}, which includes tabs this session did not open`]
			: [];
		return { kind: "arrange", op: { action: "fold", entry, on }, entries: [entry], asks };
	}

	if (action === "pin") {
		if (entry.kind !== "tab" && !entry.self) return refused(`${entry.name} is a pane; pin names a tab`);
		const on = boolArg(args, "on", true);
		if (typeof on === "string") return refused(on);
		if (on && entry.hidden) return refused("show the tab before pinning it");
		return {
			kind: "arrange",
			op: { action: "pin", entry, on },
			entries: [entry],
			asks: tabAsk(on ? "pin" : "unpin", entry, helpers),
		};
	}

	if (action === "color") {
		if (entry.kind !== "tab" && !entry.self) return refused(`${entry.name} is a pane; color names a tab`);
		const color = textArg(args, "color");
		if (color === undefined || !(TAB_COLOR_VALUES as ReadonlyArray<string>).includes(color))
			return refused(`action=color needs color, one of ${TAB_COLOR_VALUES.join(", ")}`);
		return {
			kind: "arrange",
			op: { action: "color", entry, color: color as PantermTabColor },
			entries: [entry],
			asks: tabAsk(`colour ${color} on`, entry, helpers),
		};
	}

	if (action === "mark") {
		if (entry.self) return refused("a PanCode session sets its own mark");
		const status = textArg(args, "status");
		if (status === undefined || !(MARK_STATUS_VALUES as ReadonlyArray<string>).includes(status))
			return refused(`action=mark needs status, one of ${MARK_STATUS_VALUES.join(", ")}`);
		if (entry.exited) return refused(`'${entry.name}' exited with code ${entry.exited.code}; it cannot be marked`);
		if (helpers.tabRunsSession(entry, snapshot, entry.kind === "pane"))
			return refused("a PanCode session sets its own mark");
		const asks =
			entry.kind === "tab"
				? tabAsk("mark", entry, helpers)
				: entry.owned
					? []
					: [`mark ${helpers.describe(entry)}, ${helpers.notOwned(entry)}`];
		return {
			kind: "arrange",
			op: { action: "mark", entry, status: status as SurfaceState },
			entries: [entry],
			asks,
		};
	}

	if (action === "stack") {
		if (entry.self) return refused("self is not a floating pane");
		if (entry.paneId === null || entry.place !== "float") return refused(`'${entry.name}' is not a floating pane`);
		const hasIndex = args.index !== undefined;
		const pos = textArg(args, "position");
		if (hasIndex === (pos !== undefined)) return refused("action=stack needs either position or index");
		let to: PantermFloatOrder;
		if (hasIndex) {
			if (typeof args.index !== "number" || !Number.isInteger(args.index) || args.index < 1)
				return refused("stack index must be a positive integer (1 is the back)");
			to = args.index;
		} else {
			if (pos !== "front" && pos !== "back" && pos !== "up" && pos !== "down")
				return refused("stack position is front, back, up or down");
			to = pos;
		}
		const asks = entry.owned ? [] : [`reorder float ${helpers.describe(entry)}, ${helpers.notOwned(entry)}`];
		return { kind: "arrange", op: { action: "stack", entry, to }, entries: [entry], asks };
	}

	if (action === "zoom") {
		if (entry.paneId === null) return refused(`'${entry.name}' is a tab of several panes; name one of its panes`);
		if (entry.place === "float") return refused("a float cannot be zoomed");
		if (entry.hidden) return refused("show the tab before zooming a pane");
		const on = boolArg(args, "on", true);
		if (typeof on === "string") return refused(on);
		const siblings = snapshot.entries.filter((e) => e.tabId === entry.tabId);
		const tabHasForeign = siblings.some((e) => !e.self && (!e.owned || e.hasForeignPanes));
		const asks: string[] = [];
		if (entry.self) {
			if (tabHasForeign)
				asks.push(`${on ? "zoom" : "unzoom"} self in a tab that holds surfaces this session did not open`);
		} else if (!entry.owned) {
			asks.push(`${on ? "zoom" : "unzoom"} ${helpers.describe(entry)}, ${helpers.notOwned(entry)}`);
		} else if (tabHasForeign) {
			asks.push(
				`${on ? "zoom" : "unzoom"} ${helpers.describe(entry)} in a tab that holds surfaces this session did not open`,
			);
		}
		return { kind: "arrange", op: { action: "zoom", entry, on }, entries: [entry], asks };
	}

	if (action === "swap") {
		if (entry.self) return refused("self cannot be swapped");
		if (entry.paneId === null) return refused(`'${entry.name}' is a tab of several panes; name one of its panes`);
		if (entry.hidden) return refused("show the tab before swapping its pane");
		const nearName = textArg(args, "near");
		if (nearName === undefined) return refused("action=swap needs near, the other pane");
		const other = snapshot.find(nearName);
		if (other === undefined) return refused(`no surface is named '${nearName}'; action=list shows the names`);
		if (other.self) return refused("self cannot be swapped");
		if (other.paneId === null) return refused(`'${other.name}' is a tab of several panes; name one of its panes`);
		if (other.hidden) return refused("show the tab before swapping its pane");
		if (other.paneId === entry.paneId) return refused("cannot swap a pane with itself");
		const asks: string[] = [];
		if (!entry.owned) asks.push(`swap ${helpers.describe(entry)}, ${helpers.notOwned(entry)}`);
		if (!other.owned) asks.push(`swap ${helpers.describe(other)}, ${helpers.notOwned(other)}`);
		if (entry.tabId !== other.tabId) {
			for (const pane of [entry, other]) {
				const tab = snapshot.entries.find((e) => e.kind === "tab" && e.tabId === pane.tabId);
				if (tab !== undefined) {
					if (tab.id === pane.id && !pane.owned) continue;
					if (!tab.owned || tab.hasForeignPanes) {
						const who = tab.owned ? "which also holds surfaces this session did not open" : helpers.notOwned(tab);
						asks.push(`swap across ${helpers.describe(tab)}, ${who}`);
					}
				} else {
					const hasForeign = snapshot.entries.some((e) => e.tabId === pane.tabId && !e.self && !e.owned);
					if (hasForeign)
						asks.push(
							`swap ${helpers.describe(pane)} across this PanCode's tab, which holds surfaces this session did not open`,
						);
				}
			}
		}
		return { kind: "arrange", op: { action: "swap", a: entry, b: other }, entries: [entry, other], asks };
	}

	// action === "layout"
	if (args.layout === undefined) {
		return { kind: "arrange", op: { action: "layout-read", entry }, entries: [entry], asks: [] };
	}
	if (entry.hidden) return refused("show the tab before applying a layout");
	const parsed = parseLayoutApply(args.layout, entry.tabId, snapshot);
	if (typeof parsed === "string") return refused(parsed);
	const tabEntries = snapshot.entries.filter((e) => e.tabId === entry.tabId);
	const foreignOrSelf = tabEntries.some((e) => e.self || !e.owned || e.hasForeignPanes);
	const asks = foreignOrSelf
		? [`apply a layout to ${entry.self ? "this PanCode's own tab" : helpers.describe(entry)}`]
		: [];
	return { kind: "arrange", op: { action: "layout-apply", entry, layout: parsed }, entries: [entry], asks };
}
