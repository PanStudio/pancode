// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type EscapeLayers, escapeHintEntry } from "../../escape-layers.js";
import { FILTER_HINT, fitHintEntryList, type HintEntry, type OverlayEscVerb } from "../../overlay-frame.js";
import { chipRows, GLYPH, keyCap, pancodeTheme } from "../../theme/index.js";
import { confirmOnceRail } from "../confirm-once.js";
import type { ListOverlayItem, ListOverlayTab } from "../list-overlay-model.js";
import { padLine } from "./detail-pane.js";
import { type FilterMemo, filteredItems } from "./rows.js";

/** The one key the body never repeats: a pane that overflows names it on its own position row. */
const PANE_REMINDERS = new Set(["PgUp/PgDn"]);
/** Keys the chrome may already show by their glyph alone: the compact tab bar ends in ←→. */
const NAVIGATION_KEYS = new Set<string>([GLYPH.leftRight, GLYPH.upDown]);

/** The ListOverlayView members footer hints and overflow key rows read and write. */
export interface ListOverlayHintState {
	readonly options: {
		readonly explicitSearch?: boolean;
		readonly filterable?: boolean;
		readonly exactMatchesOnly?: boolean;
		readonly globalHints?: ReadonlyArray<HintEntry>;
		readonly confirmGlobal?: Record<string, { verb: string; label: string }>;
		readonly confirmActions?: Record<
			string,
			{ verb: string; label: (item: ListOverlayItem) => string; applies?: (item: ListOverlayItem) => boolean }
		>;
		readonly onSelect?: (item: ListOverlayItem) => void;
		readonly hints?: ReadonlyArray<HintEntry> | ((selected: ListOverlayItem | undefined) => ReadonlyArray<HintEntry>);
		readonly leadWithHints?: boolean;
	};
	readonly items: ReadonlyArray<ListOverlayItem>;
	readonly filterText: string;
	filterMemo: FilterMemo | null;
	readonly selectedIndex: number;
	readonly isFilterFocused: boolean;
	readonly armedGlobal: string | null;
	readonly armedAction: { key: string; id: string } | null;
	readonly detailPaneDrawn: boolean;
	readonly detailPaneSplit: boolean;
	readonly detailTakeover: boolean;
	readonly railRoom: number;
	activeTab(): ListOverlayTab | undefined;
	escapeLayers(): EscapeLayers;
	escapeVerb(): OverlayEscVerb;
}

/**
 * The tab entry a tabbed footer carries. The verb names the active tab and
 * how many rows it holds, so the count a reader sees is the count of the tab
 * they are on rather than of the overlay as a whole.
 */
function tabHintEntry(ctx: Pick<ListOverlayHintState, "activeTab" | "items">): HintEntry | null {
	const tab = ctx.activeTab();
	if (tab === undefined) return null;
	// The rows on screen, not the tab bar's count, which a drilled-in tab keeps at its catalog's size.
	const count = ctx.items.length;
	const countLabel = tab.countLabel?.(count) ?? `${count} ${tab.label.toLowerCase()}`;
	// The tab bar itself is on screen at every width, naming ←→ when it is
	// narrow, so the footer entry is a reminder that gives way before a row's keys.
	return { key: GLYPH.leftRight, verb: `tab ${GLYPH.sep} ${countLabel}`, short: "tab" };
}

export function hintEntries(ctx: ListOverlayHintState): { entries: HintEntry[]; esc: OverlayEscVerb } {
	if (ctx.options.explicitSearch && ctx.isFilterFocused) {
		return {
			entries: [{ key: "Enter", verb: "back to list", critical: true }],
			esc: ctx.escapeVerb(),
		};
	}
	const tabEntry = tabHintEntry(ctx);
	// A list with no rows has no row to select, invoke, or act on. Offering
	// those keys anyway is the same lie the empty state exists to stop telling.
	// A tab key is the exception: on an empty tab it is the way to a full one.
	if (ctx.items.length === 0)
		return { entries: [...(tabEntry ? [tabEntry] : []), ...(ctx.options.globalHints ?? [])], esc: ctx.escapeVerb() };

	const hintEntries: HintEntry[] = [];
	const armed = ctx.armedGlobal !== null ? ctx.options.confirmGlobal?.[ctx.armedGlobal] : undefined;
	if (ctx.armedGlobal !== null && armed !== undefined)
		return { entries: confirmOnceRail(ctx.armedGlobal, armed.verb, armed.label), esc: ctx.escapeVerb() };
	const armedRow = ctx.armedAction;
	const armedAsk = armedRow !== null ? ctx.options.confirmActions?.[armedRow.key] : undefined;
	const armedItem = armedRow !== null ? ctx.items.find((item) => item.id === armedRow.id) : undefined;
	if (armedRow !== null && armedAsk !== undefined && armedItem !== undefined)
		return { entries: confirmOnceRail(armedRow.key, armedAsk.verb, armedAsk.label(armedItem)), esc: ctx.escapeVerb() };
	if (tabEntry) hintEntries.push(tabEntry);
	hintEntries.push({ key: GLYPH.upDown, verb: "select" });
	// Navigation before actions, which is the order a narrowing footer drops in:
	// droppable entries go left to right, so the last one written is the last one
	// standing. Scrolling a pane is reachable only once the pane is on screen, and
	// it is the widest entry, so it goes with the arrows: at 120 columns it used
	// to outlive every global key and leave n, b and s off the rail.
	// The selected row decides: a list mixing rows advertised Tab on a row where the press does nothing.
	const hasDetail = !!filteredItems(ctx)[ctx.selectedIndex]?.detail;
	if (hasDetail && ctx.detailPaneDrawn) hintEntries.push({ key: "PgUp/PgDn", verb: "scroll detail" });
	if (ctx.options.filterable) {
		hintEntries.push(ctx.options.explicitSearch ? { key: "/", verb: "filter", critical: true } : FILTER_HINT);
	}
	hintEntries.push(...(ctx.options.globalHints ?? []));

	// Below the split threshold the footer used to advertise the scroll keys,
	// which did nothing, and drop `Enter/Tab detail`, which was the way in.
	// While no pane is on screen this key is the only way to a row's facts,
	// so a narrow footer keeps it; once a stacked pane is drawn it is a
	// toggle. The split pane is always drawn beside the list, so there the
	// key does nothing and is not advertised. While the pane has the body
	// to itself it is the way back to the rows, so it goes after the row's
	// own keys, which the pane names, and is the last key a rail lets go.
	const detailKey: HintEntry | null =
		hasDetail && !ctx.detailPaneSplit
			? {
					key: ctx.options.onSelect ? "Tab" : "Enter/Tab",
					verb: ctx.detailPaneDrawn ? "hide detail" : "detail",
					short: ctx.detailPaneDrawn ? "list" : "detail",
					critical: !ctx.detailPaneDrawn || ctx.detailTakeover,
				}
			: null;
	if (detailKey && !ctx.detailTakeover) hintEntries.push(detailKey);

	const hints =
		typeof ctx.options.hints === "function"
			? ctx.options.hints(filteredItems(ctx)[ctx.selectedIndex])
			: ctx.options.hints;
	// A row's own keys are named in its detail pane; while no pane is drawn
	// the footer is the only place they appear, so they outlive the
	// navigation reminders there.
	if (hints) {
		const rowKeys = hints.map((hint) => (ctx.detailPaneDrawn ? hint : { ...hint, critical: hint.critical ?? true }));
		if (ctx.options.leadWithHints) hintEntries.unshift(...rowKeys);
		else hintEntries.push(...rowKeys);
	}
	if (detailKey && ctx.detailTakeover) hintEntries.push(detailKey);

	// The footer follows clearFilterOrClose(). With a filter typed, Esc does
	// not close, and saying it does sent operators out of an overlay they were
	// still in and back in again to find out.
	return { entries: hintEntries, esc: ctx.escapeVerb() };
}

/**
 * The entries the rail drops that nothing else on screen names: the arrow
 * reminder is left out because the pane's own position row names it, and a
 * key already drawn in the chrome (the status row's b, s and n, the compact
 * tab bar's ←→) or in the pinned pane head is not repeated. Shedding a
 * chrome row therefore brings the key it carried into the body.
 */
export function droppedKeys(
	ctx: Pick<ListOverlayHintState, "railRoom" | "escapeLayers">,
	entries: ReadonlyArray<HintEntry>,
	esc: OverlayEscVerb,
	shownText: string,
): HintEntry[] {
	if (ctx.railRoom <= 0) return [];
	const all: HintEntry[] = [...entries, escapeHintEntry(ctx.escapeLayers()) ?? { key: "Esc", verb: esc }];
	const { kept } = fitHintEntryList(all, ctx.railRoom);
	const shown = (entry: HintEntry): boolean =>
		shownText.includes(`[${entry.key}]`) || (NAVIGATION_KEYS.has(entry.key) && shownText.includes(entry.key));
	return all.filter((entry) => !kept.includes(entry) && !PANE_REMINDERS.has(entry.key) && !shown(entry));
}

/** Dropped keys as key caps with their verbs, wrapped so none is lost. */
export function keyRows(width: number, dropped: ReadonlyArray<HintEntry>): string[] {
	if (dropped.length === 0) return [];
	const theme = pancodeTheme();
	const rows = (label: (entry: HintEntry) => string): string[] =>
		chipRows(
			theme,
			dropped.map((entry) => `${keyCap(theme, entry.key)} ${theme.fg("menuDescription", label(entry))}`),
			width,
		).map((row) => padLine(row, width));
	const full = rows((entry) => entry.verb);
	if (full.length <= 1) return full;
	// More than one row of keys: the short verbs, the way the rail shortens
	// its labels before it drops any, so the pane and the list keep their rows.
	return rows((entry) => entry.short ?? entry.verb);
}
