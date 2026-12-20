// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { tierPolicy } from "../../core/presentation-tier.js";
import { type Component, Input, matchesKey, type OverlayHandle, type TUI } from "../../engine/tui.js";
import type { DockSizeTier } from "../dock.js";
import { backOutOneLayer, type EscapeLayers, escapeHintEntry, innermostEscapeLayer } from "../escape-layers.js";
import { localKey } from "../keyboard-owner.js";
import {
	buildHint,
	fitHintEntries,
	type HintEntry,
	type OverlayEscVerb,
	pageVerb,
	showPancodeOverlayFrame,
} from "../overlay-frame.js";
import { GLYPH } from "../theme/index.js";
import { type RenderMemo, render as renderListOverlay } from "./list-overlay/compose.js";
import type { DetailMemo } from "./list-overlay/detail-pane.js";
import { hintEntries } from "./list-overlay/hints.js";
import { type FilterMemo, filteredItems, type RowProjection, type SelectionReserve } from "./list-overlay/rows.js";
import type { ListOverlayItem, ListOverlayTab } from "./list-overlay-model.js";

export interface ListOverlayOptions {
	title: string;
	/** Allow long lists to use the full body budget; maps to `size: "full"`. */
	fullScreen?: boolean;
	/** Unified size tier (`full` / `half` / `small`); overrides `fullScreen` when provided. */
	size?: DockSizeTier;
	/**
	 * A reference the operator reads through rather than a menu they pick from:
	 * on a tall terminal the dock gives it up to half the screen instead of the
	 * height every menu shares.
	 */
	tall?: boolean;
	items: ReadonlyArray<ListOverlayItem>;
	/**
	 * Tabs, drawn as a bar above the filter row and switched with ←/→, which is
	 * the key vocabulary the Settings Center already uses to move between
	 * sections. Omitted leaves the overlay untabbed and every tab code path
	 * inert.
	 */
	tabs?: ReadonlyArray<ListOverlayTab>;
	/** Tab the overlay opens on; defaults to the first. */
	activeTabId?: string;
	/** Notified after ←/→ changes the active tab. */
	onTabChange?: (tabId: string) => void;
	/** Enables the type-to-filter input row. */
	filterable?: boolean;
	/** What the empty filter row says it searches; a bare `>` said nothing. Defaults to `type to filter`. */
	filterPlaceholder?: string;
	/** Start in the list; / enters search, whose letters and arrows belong to the input. */
	explicitSearch?: boolean;
	/** Persistent, width-aware scope/mode text, including when the selected tab is empty. */
	status?: (width: number) => string | undefined;
	/** Actions that do not require a selected row, such as scope or view mode. */
	globalActions?: Record<string, () => void>;
	globalHints?: ReadonlyArray<HintEntry>;
	/** Global keys that ask once (E-21): the first press arms and shows the rail, the same key again runs it. */
	confirmGlobal?: Record<string, { verb: string; label: string }>;
	/** Row keys that ask once on the row they act on; `applies` limits it to the rows the key changes. */
	confirmActions?: Record<
		string,
		{ verb: string; label: (item: ListOverlayItem) => string; applies?: (item: ListOverlayItem) => boolean }
	>;
	/**
	 * An inner level Esc leaves before it closes the overlay, such as a package's
	 * member list. `active` is asked by the footer so the key it advertises is the
	 * key the operator gets; `back` is called only when Esc actually fires.
	 */
	onBack?: { active: () => boolean; back: () => void };
	/** Pre-applied filter text. */
	initialFilter?: string;
	/**
	 * When some row holds every search word as written, show only those. Reference
	 * lists want this: a letter-by-letter match of `Alt` across a sentence is noise
	 * beside the rows that actually say Alt.
	 */
	exactMatchesOnly?: boolean;
	/**
	 * E-13 pick list: a printable key typed while the selection has focus goes back to the filter instead of
	 * acting as `j`/`k` movement. Help sets it; lists with letter actions leave it off.
	 */
	typingRefocusesFilter?: boolean;
	/**
	 * Extra hint entries beyond movement/filter/Esc (builder appends Esc). A
	 * function is asked per frame and is handed the selected row, so a footer can
	 * advertise the keys that row actually offers rather than a fixed set.
	 */
	hints?: ReadonlyArray<HintEntry> | ((selected: ListOverlayItem | undefined) => ReadonlyArray<HintEntry>);
	/** The row's own keys lead the rail, for a list whose whole point is its commit verb. */
	leadWithHints?: boolean;
	/** Custom message when list is empty; a function is asked per frame. */
	emptyMessage?: string | (() => string);
	/** What would fill the list, or the key that does, under the empty message. */
	emptyRemedy?: string | (() => string);
	/** A read that failed, asked per frame; drawn as the error state in place of the empty message while it returns text. */
	emptyError?: () => string | undefined;
	/** Noun for the rows in the position line; `rows` by default. */
	unit?: string;
	/** Layout mode: stack (detail below list) or split (detail to the right). */
	layout?: "stack" | "split";
	/** Primary action; omitted means Enter toggles the detail pane. */
	onSelect?: (item: ListOverlayItem) => void;
	/** Secondary keyed actions, e.g. { i: install }. */
	actions?: Record<string, (item: ListOverlayItem) => void>;
	onClose: () => void;
	/** What the last Esc does, in the rail's words, for a list opened over another surface that it returns to. */
	closeVerb?: { verb: string; short?: string };
}

export class ListOverlayView implements Component {
	/** A confirmGlobal key pressed once and waiting for its second press. */
	armedGlobal: string | null = null;
	/** A confirmActions key pressed once on a row and waiting for its second press there. */
	armedAction: { key: string; id: string } | null = null;
	viewportRows = 24;
	selectedIndex = 0;
	/** Id of the currently selected row, tracked independently so in-place array mutation before setItems still re-anchors on it. */
	private selectedItemId: string | undefined = undefined;
	filterText = "";
	isFilterFocused = false;
	showDetail = false;
	/** The operator put away the pane the detailed tier draws by default; the detail key brings it back. */
	paneDismissed = false;
	/**
	 * Rows the selection block holds at this width and tier: the most any selection asked for, so moving the cursor
	 * never resizes the list window. Reset when the width, the tier or the rows change.
	 */
	selectionReserve: SelectionReserve = { key: "", rows: 0 };
	/**
	 * Whether the pane may take the whole body over. An opener that shows the
	 * pane by default gets it only when it stacks under the list; the takeover,
	 * which hides every row and the cursor, is for an operator who pressed the
	 * detail key and can press it again.
	 */
	takeoverAllowed = false;
	/** The pane has the body to itself, so the detail key is the way back to the rows. */
	detailTakeover = false;
	listScrollOffset = 0;
	detailScrollOffset = 0;
	/**
	 * Whether the last frame actually drew a detail pane.
	 *
	 * The split pane is gated on the render width and the stacked one on
	 * showDetail, and `getHint` is handed neither. The frame renders the child
	 * before it fits the footer, so the last frame is the one the hint describes.
	 * It starts on the router's own belief in `detailPaneVisible`, which is what
	 * the scroll keys would do before any render has corrected it.
	 */
	detailPaneDrawn: boolean;
	/** Whether the pane on screen is the split one, which Tab cannot put away. */
	detailPaneSplit = false;
	/**
	 * A detail key pressed since the last frame. Two presses that land before
	 * a repaint each inverted the pane the last frame drew, so the second was
	 * a no-op and the pane stayed where the first press put it.
	 */
	detailKeyPending = false;
	/** Cells the rail under this list has for keys, or zero while the composer has not said. */
	railRoom = 0;
	/** Rows one PgUp or PgDn moves the selection by while no pane takes those keys. */
	listPage = 1;
	/** Lines one PgUp or PgDn moves the pane by: the rows it shows, never a fixed count. */
	detailPage = 1;
	/** Rendered rows of the pinned head the last frame drew, for the key row to check against. */
	detailHeadText = "";
	readonly input: Input;
	/**
	 * The live item set. Separate from `options.items` because a surface backed by
	 * data that changes under the operator (the memory bank refreshes once a
	 * second) replaces its rows without rebuilding the view, which is what keeps
	 * the selection and the detail scroll where they were left.
	 */
	items: ReadonlyArray<ListOverlayItem>;
	/** Bumped by setItems; part of the render memo key so replaced rows never serve a stale frame. */
	itemsEpoch = 0;
	/**
	 * Filter memo: the item set is fixed at construction, so the fuzzy pass is a
	 * pure function of the query. Re-scoring every item per frame defeated the
	 * overlay frame's identity cache, since each frame returned a fresh array.
	 */
	filterMemo: FilterMemo | null = null;
	/** Grouped rows and column widths for the current filtered list, rebuilt only when rows or query change. */
	rowProjection: RowProjection | null = null;
	/** Detail pane memo: one Markdown render per (item, width), not per frame. */
	detailMemo: DetailMemo | null = null;
	/** Rendered-frame memo keyed on every render input, for frame-cache identity. */
	renderMemo: RenderMemo | null = null;
	/** Bumped by invalidate() to force a repaint without clearing renderMemo's prior-frame sentinel. */
	paintEpoch = 0;
	/** Bumped on every keystroke routed into the filter input; part of the memo key. */
	inputEpoch = 0;
	/** Active tab id, or the empty string on an untabbed overlay. */
	activeTabId = "";
	/** Row count per tab id, refreshed whenever the tab set is rebuilt. */
	tabCounts = new Map<string, number>();

	constructor(
		readonly options: ListOverlayOptions,
		private readonly onChange: () => void,
	) {
		this.isFilterFocused = !!options.filterable && !options.explicitSearch;
		this.filterText = options.initialFilter ?? "";
		this.items = options.items;
		this.detailPaneDrawn = options.layout === "split" && tierPolicy().pickerDetail !== "status";
		this.input = new Input();
		if (options.initialFilter) {
			this.input.setValue(options.initialFilter);
		}
		this.selectedItemId = filteredItems(this)[this.selectedIndex]?.id;
		const tabs = options.tabs;
		if (tabs && tabs.length > 0) {
			const requested = tabs.find((tab) => tab.id === options.activeTabId);
			this.activeTabId = (requested ?? tabs[0])?.id ?? "";
			this.refreshTabs();
		}
	}

	/** The tab the overlay is on, or undefined when it is untabbed. */
	activeTab(): ListOverlayTab | undefined {
		return this.options.tabs?.find((tab) => tab.id === this.activeTabId);
	}

	/**
	 * Rebuild every tab's rows, adopt the active tab's, and record each count.
	 *
	 * Every tab is rebuilt rather than only the active one because the tab bar
	 * states each tab's count, and an install performed on one tab can satisfy a
	 * requirement another tab reports. A stale count there is the same lie a
	 * stale row is.
	 */
	refreshTabs(): void {
		const tabs = this.options.tabs;
		if (!tabs || tabs.length === 0) return;
		const counts = new Map<string, number>();
		let activeItems: ReadonlyArray<ListOverlayItem> = [];
		for (const tab of tabs) {
			const rows = tab.items();
			counts.set(tab.id, tab.count?.(rows) ?? rows.length);
			if (tab.id === this.activeTabId) activeItems = rows;
		}
		this.tabCounts = counts;
		this.setItems(activeItems);
	}

	/**
	 * Move the cursor onto a row by id, reporting whether that row is here.
	 *
	 * A command that names one package opens the browser on it rather than at the
	 * top of a list the operator then has to search. A miss is reported instead of
	 * silently landing on row zero, because "not found" and "found, first" are
	 * different answers.
	 */
	selectById(id: string): boolean {
		const index = filteredItems(this).findIndex((item) => item.id === id);
		if (index === -1) return false;
		this.selectIndex(index);
		this.renderMemo = null;
		return true;
	}

	/**
	 * Drop a typed filter and leave search focus, for a caller that replaces its
	 * rows with a different set: a filter typed to reach an agent's inventory
	 * hid every row of the adoption plan that took the inventory's place.
	 */
	clearFilter(): void {
		if (this.filterText.length === 0 && !this.isFilterFocused) return;
		this.filterText = "";
		this.input.setValue("");
		this.isFilterFocused = false;
		this.inputEpoch += 1;
		this.selectIndex(0);
		this.renderMemo = null;
	}

	/** Show or hide the stacked detail pane, for callers that bind their own key to it. */
	/**
	 * The detail key: it opens a pane when none is on screen and hides the one
	 * that is, judged by what was drawn rather than what was wanted, so a pane
	 * the opener asked for but the rows could not hold never makes the first
	 * press a no-op. From here on the pane may take the body over.
	 */
	private toggleDetailByKey(): void {
		// With no pane to change the press changes nothing: a no-match filter or an
		// empty tab has no row to describe, and the split pane is always drawn.
		// Flipping the request here would surface later as a pane that moved on its own.
		if (!filteredItems(this)[this.selectedIndex]?.detail || this.detailPaneSplit) {
			this.onChange();
			return;
		}
		this.takeoverAllowed = true;
		// Before the first frame nothing has been drawn yet, and after a press the
		// frame has not caught up with, the request is what the key inverts.
		this.showDetail = this.renderMemo && !this.detailKeyPending ? !this.detailPaneDrawn : !this.showDetail;
		this.paneDismissed = !this.showDetail;
		this.detailKeyPending = true;
		this.onChange();
	}

	toggleDetail(): void {
		this.showDetail = !this.showDetail;
		this.paneDismissed = !this.showDetail;
		this.renderMemo = null;
	}

	/**
	 * Put the pane on screen for the selected row, taking the body over when
	 * the rows leave no room to stack it. A request to see a row's facts never
	 * hides facts already on screen, which a blind toggle did when the opener
	 * had the pane up already.
	 */
	openDetail(): void {
		this.takeoverAllowed = true;
		this.showDetail = true;
		this.paneDismissed = false;
		this.detailKeyPending = true;
		this.renderMemo = null;
	}

	/** Switch tabs and rebuild. A tab id this overlay does not carry is ignored. */
	setActiveTab(tabId: string): void {
		const tabs = this.options.tabs;
		if (!tabs?.some((tab) => tab.id === tabId)) return;
		this.activeTabId = tabId;
		this.refreshTabs();
		// After the rows, not before: setItems re-anchors the cursor on the id it
		// was on, and on a tab switch that id belongs to a list the operator has
		// left. A new tab starts at its first row.
		this.selectIndex(0);
		this.listScrollOffset = 0;
		this.renderMemo = null;
	}

	/**
	 * The frame title. A tabbed overlay names the tab it is on, so the border
	 * and the rows below it describe the same thing.
	 */
	title(): string {
		const tab = this.activeTab();
		return tab === undefined ? this.options.title : `${this.options.title} ${GLYPH.sep} ${tab.label}`;
	}

	private stepTab(delta: number): boolean {
		const tabs = this.options.tabs;
		if (!tabs || tabs.length === 0) return false;
		const current = tabs.findIndex((tab) => tab.id === this.activeTabId);
		const next = tabs[((((current === -1 ? 0 : current) + delta) % tabs.length) + tabs.length) % tabs.length];
		if (!next || next.id === this.activeTabId) return false;
		// The owner is told first: it keeps its own view state keyed on the tab, and
		// rebuilding the rows before it knew which tab they were for built one tab's
		// rows against the previous tab's subjects.
		this.options.onTabChange?.(next.id);
		this.setActiveTab(next.id);
		this.onChange();
		return true;
	}

	/**
	 * Replace the rows, keeping the operator's place.
	 *
	 * Selection is re-anchored on the selected row's id rather than its index,
	 * because a refresh that prepends a row would otherwise slide the cursor onto
	 * a different entry. The detail scroll survives only while the same id stays
	 * selected; on any other row it is a position in a document that is gone.
	 */
	setItems(items: ReadonlyArray<ListOverlayItem>): void {
		const selectedId = this.selectedItemId;
		this.items = items;
		this.itemsEpoch += 1;
		this.filterMemo = null;
		this.rowProjection = null;
		this.detailMemo = null;
		this.renderMemo = null;
		const nextFiltered = filteredItems(this);
		const nextIndex = selectedId === undefined ? -1 : nextFiltered.findIndex((item) => item.id === selectedId);
		if (nextIndex === -1) {
			this.selectIndex(Math.max(0, Math.min(this.selectedIndex, nextFiltered.length - 1)));
			return;
		}
		this.selectedIndex = nextIndex;
		this.selectedItemId = nextFiltered[nextIndex]?.id;
	}

	selectIndex(index: number): void {
		this.selectedIndex = index;
		this.detailScrollOffset = 0;
		this.selectedItemId = filteredItems(this)[index]?.id;
	}

	/**
	 * Run the action bound to a key, if one is bound. Reports whether the key was
	 * claimed, so a list with rows swallows its own action keys either way rather
	 * than letting one fall through to the filter.
	 */
	private runAction(data: string, filteredItems: ReadonlyArray<ListOverlayItem>): boolean {
		const global = this.options.globalActions?.[data];
		const confirm = this.options.confirmGlobal?.[data];
		if (global && confirm && this.armedGlobal !== data) {
			this.armedGlobal = data;
			this.onChange();
			return true;
		}
		this.armedGlobal = null;
		if (global) {
			global();
			this.onChange();
			return true;
		}
		const action = this.options.actions?.[data];
		if (!action) return false;
		const selectedItem = filteredItems[this.selectedIndex];
		const ask = this.options.confirmActions?.[data];
		const armed = this.armedAction;
		this.armedAction = null;
		if (selectedItem && ask && (ask.applies?.(selectedItem) ?? true)) {
			if (armed?.key !== data || armed.id !== selectedItem.id) {
				this.armedAction = { key: data, id: selectedItem.id };
				this.onChange();
				return true;
			}
		}
		if (selectedItem) action(selectedItem);
		return true;
	}

	/**
	 * Esc by the shared rule: a nonempty filter clears first, explicit search then
	 * returns to the list, an inner level is left before the overlay is (drilling
	 * into a package's members and pressing Esc returns to the packages, not out of
	 * the hub with the category, mode and scope the operator set), and only
	 * then does Esc close. The footer reads its Esc word from the same list.
	 */
	escapeLayers(): EscapeLayers {
		const onBack = this.options.onBack;
		return [
			// A pane the operator opened with the detail key is a layer: Esc puts it
			// away and leaves the rows, where it used to close the whole overlay from
			// inside a view the operator had only opened to read. A pane an opener
			// shows by default, or the split pane beside the list, is part of the list.
			this.takeoverAllowed &&
				this.detailPaneDrawn &&
				!this.detailPaneSplit && {
					verb: "back to list",
					short: "back",
					back: () => {
						this.showDetail = false;
						this.paneDismissed = true;
						this.detailKeyPending = true;
						this.onChange();
					},
				},
			this.filterText.length > 0 && {
				verb: "clear filter",
				back: () => {
					this.filterText = "";
					this.input.setValue("");
					this.selectIndex(0);
					this.onChange();
				},
			},
			this.options.explicitSearch === true &&
				this.isFilterFocused && {
					verb: "back to list",
					short: "back",
					back: () => {
						this.isFilterFocused = false;
						this.onChange();
					},
				},
			onBack?.active() === true && {
				verb: "back",
				back: () => {
					onBack.back();
					this.onChange();
				},
			},
			{
				verb: this.options.closeVerb?.verb ?? "close",
				...(this.options.closeVerb?.short !== undefined ? { short: this.options.closeVerb.short } : {}),
				back: () => this.options.onClose(),
			},
		];
	}

	private clearFilterOrClose(): void {
		backOutOneLayer(this.escapeLayers());
	}

	/** The verb Esc carries right now, read from the layers the key backs out of. */
	escapeVerb(): OverlayEscVerb {
		return (innermostEscapeLayer(this.escapeLayers())?.verb ?? "close") as OverlayEscVerb;
	}

	/**
	 * The footer, fitted to the rail it is drawn on. With a width the entries
	 * narrow by the shared rule, so a key a surface marked critical outlives the
	 * conveniences; without one the full hint is returned for callers that fit
	 * it themselves.
	 */
	getHint(innerWidth?: number): string {
		const { entries, esc } = hintEntries(this);
		if (innerWidth === undefined) return buildHint(entries, esc);
		return fitHintEntries(
			[...entries, escapeHintEntry(this.escapeLayers()) ?? { key: "Esc", verb: esc }],
			innerWidth - 3,
		);
	}

	setBodyRows(rows: number): void {
		if (rows > 0) this.setViewportRows(rows + 2);
	}

	/** The rail's room for keys; every entry it would drop is drawn in the body instead. */
	setRailRoom(cells: number): void {
		this.railRoom = Math.max(0, Math.floor(cells));
	}

	/** The dock asks this before it sizes the body; only a `tall` reference grows. */
	wantsGrowth(): boolean {
		return this.options.tall === true;
	}

	/** Called by the mounted overlay's visibility callback before each render. */
	setViewportRows(rows: number): void {
		this.viewportRows = Math.max(1, Math.floor(rows));
	}

	render(width: number): string[] {
		return renderListOverlay(this, width);
	}

	detailPaneVisible(): boolean {
		return this.detailPaneDrawn;
	}

	get keyboardScope(): "edit" | "browse" {
		return this.isFilterFocused ? "edit" : "browse";
	}
	undoInput(): boolean {
		if (!this.isFilterFocused) return false;
		this.input.applyEdit("undo");
		this.filterText = this.input.getValue();
		this.inputEpoch += 1;
		this.selectIndex(0);
		this.onChange();
		return true;
	}
	handleInput(data: string): void {
		data = localKey(data);
		if (this.armedGlobal !== null && data !== this.armedGlobal) {
			this.armedGlobal = null;
			this.onChange();
		}
		if (this.armedAction !== null && data !== this.armedAction.key) {
			this.armedAction = null;
			this.onChange();
		}
		if (matchesKey(data, "escape")) {
			this.clearFilterOrClose();
			return;
		}
		if (this.options.filterable && this.options.explicitSearch && !this.isFilterFocused && data === "/") {
			this.isFilterFocused = true;
			this.onChange();
			return;
		}
		// Explicit search owns its cursor arrows. Otherwise ←/→ switch tabs,
		// matching the Settings Center's section navigation.
		if (this.options.tabs && this.options.tabs.length > 0 && !(this.options.explicitSearch && this.isFilterFocused)) {
			if (matchesKey(data, "left")) {
				this.stepTab(-1);
				return;
			}
			if (matchesKey(data, "right")) {
				this.stepTab(1);
				return;
			}
		}

		// PgDn / Ctrl+D and PgUp / Ctrl+U scroll the detail pane, but only while one is visible; otherwise the keys fall
		// through untouched. The keys are matched logically so CSI-u encodings page too, and a focused filter keeps
		// Ctrl+U/D as its own edit keys (keys spec row B).
		if (this.detailPaneVisible() && !(this.options.explicitSearch && this.isFilterFocused)) {
			const verb = pageVerb(data, this.isFilterFocused);
			if (verb === "pageDown" || verb === "pageUp") {
				this.detailScrollOffset = Math.max(
					0,
					this.detailScrollOffset + (verb === "pageDown" ? this.detailPage : -this.detailPage),
				);
				this.onChange();
				return;
			}
		}

		const filtered = filteredItems(this);

		// With no pane on screen the page keys move the selection through the list.
		if (matchesKey(data, "pageUp") || matchesKey(data, "pageDown")) {
			if (filtered.length > 0 && !this.detailPaneVisible() && !(this.options.explicitSearch && this.isFilterFocused)) {
				const next = this.selectedIndex + (matchesKey(data, "pageDown") ? this.listPage : -this.listPage);
				this.selectIndex(Math.max(0, Math.min(next, filtered.length - 1)));
				this.isFilterFocused = false;
				this.onChange();
			}
			return;
		}

		if (this.isFilterFocused) {
			if (matchesKey(data, "up")) {
				if (filtered.length > 0) {
					this.selectIndex(this.selectedIndex === 0 ? filtered.length - 1 : this.selectedIndex - 1);
				}
				this.isFilterFocused = false;
				this.onChange();
				return;
			}
			if (matchesKey(data, "down")) {
				if (filtered.length > 0) {
					this.selectIndex(this.selectedIndex === filtered.length - 1 ? 0 : this.selectedIndex + 1);
				}
				this.isFilterFocused = false;
				this.onChange();
				return;
			}
			if (this.handleCommonSelectionKey(data, filtered, true)) return;

			this.inputEpoch += 1;
			this.input.handleInput(data);
			const next = this.input.getValue();
			if (next !== this.filterText) {
				this.filterText = next;
				this.selectIndex(0);
			}
			this.onChange();
		} else {
			if (this.options.typingRefocusesFilter && this.options.filterable && /^[\p{L}\p{N}\p{P}\p{S} ]$/u.test(data)) {
				this.focusFilterAndInput(data);
				return;
			}
			if (matchesKey(data, "up") || data === "k") {
				if (filtered.length > 0) {
					this.selectIndex(this.selectedIndex === 0 ? filtered.length - 1 : this.selectedIndex - 1);
				}
				this.onChange();
				return;
			}
			if (matchesKey(data, "down") || data === "j") {
				if (filtered.length > 0) {
					this.selectIndex(this.selectedIndex === filtered.length - 1 ? 0 : this.selectedIndex + 1);
				}
				this.onChange();
				return;
			}
			if (this.handleCommonSelectionKey(data, filtered, false)) return;

			if (this.runAction(data, filtered)) return;

			if (this.options.filterable && !this.options.explicitSearch && matchesKey(data, "backspace")) {
				this.focusFilterAndInput(data);
				return;
			}

			if (this.options.filterable && !this.options.explicitSearch && data.length === 1 && !matchesKey(data, "space")) {
				this.focusFilterAndInput(data);
				return;
			}
		}
	}

	private handleCommonSelectionKey(
		data: string,
		filtered: ReadonlyArray<ListOverlayItem>,
		fromFilter: boolean,
	): boolean {
		if (matchesKey(data, "enter") || data === "\n") {
			if (fromFilter && this.options.explicitSearch) {
				this.isFilterFocused = false;
				this.onChange();
				return true;
			}
			if (this.options.onSelect) {
				const selectedItem = filtered[this.selectedIndex];
				if (selectedItem) {
					this.options.onSelect(selectedItem);
				}
			} else {
				this.toggleDetailByKey();
			}
			return true;
		}
		if (matchesKey(data, "tab")) {
			this.toggleDetailByKey();
			return true;
		}
		if (matchesKey(data, "esc")) {
			this.clearFilterOrClose();
			return true;
		}
		return false;
	}

	private focusFilterAndInput(data: string): void {
		this.isFilterFocused = true;
		this.inputEpoch += 1;
		this.input.handleInput(data);
		this.filterText = this.input.getValue();
		this.selectIndex(0);
		this.onChange();
	}

	invalidate(): void {
		this.rowProjection = null;
		this.detailMemo = null;
		this.paintEpoch += 1;
		this.input.invalidate();
	}
}

export interface ListOverlayHandle extends OverlayHandle {
	/**
	 * Replace the rows and repaint. The view memoizes its whole frame on a row-set
	 * epoch only this bumps, so a caller that mutates the array it handed in draws
	 * the frame from before its own change until some other key moves the memo key.
	 */
	setItems(items: ReadonlyArray<ListOverlayItem>): void;
	/**
	 * Rebuild every tab's rows in place, keeping the active tab and the
	 * operator's place in it. Inert on an untabbed overlay.
	 */
	refreshTabs(): void;
	/** Switch tabs programmatically. An id this overlay does not carry is ignored. */
	setActiveTab(tabId: string): void;
	/** The active tab's id, or the empty string on an untabbed overlay. */
	activeTabId(): string;
	/** Move the cursor onto a row by id; false when this view has no such row. */
	selectById(id: string): boolean;
	/** Show or hide the stacked detail pane. */
	toggleDetail(): void;
	/** Put the pane on screen for the selected row; a no-op while it is already there. */
	openDetail(): void;
	/** Drop a typed filter and leave search focus. */
	clearFilter(): void;
}

/**
 * The marker id rides on the opener rather than on `ListOverlayOptions` because
 * it belongs to the mounted modal, not to the view: the view renders the same
 * rows whether it is a modal or a body inside something else. It is named by
 * the surface rather than derived from `title`, because a tabbed overlay's
 * rendered title names the active tab while the modal holding the keyboard has
 * not changed hands.
 */
export function openListOverlay(tui: TUI, options: ListOverlayOptions & { markerId: string }): ListOverlayHandle {
	const view = new ListOverlayView(options, () => tui.requestRender());
	const size: DockSizeTier = options.size ?? (options.fullScreen ? "full" : "half");
	const handle = showPancodeOverlayFrame(tui, view, {
		size,
		visible: (_width: number, rows: number) => {
			view.setViewportRows(rows);
			return true;
		},
		markerId: options.markerId,
		// A function, not the string: on a tabbed overlay the title names the tab
		// and must be re-read after every switch.
		title: () => view.title(),
		footerHint: (innerWidth) => view.getHint(innerWidth),
	});
	return Object.assign(handle, {
		setItems(items: ReadonlyArray<ListOverlayItem>): void {
			view.setItems(items);
			tui.requestRender();
		},
		refreshTabs(): void {
			view.refreshTabs();
			tui.requestRender();
		},
		setActiveTab(tabId: string): void {
			view.setActiveTab(tabId);
			tui.requestRender();
		},
		activeTabId(): string {
			return view.activeTab()?.id ?? "";
		},
		selectById(id: string): boolean {
			const found = view.selectById(id);
			if (found) tui.requestRender();
			return found;
		},
		toggleDetail(): void {
			view.toggleDetail();
			tui.requestRender();
		},
		openDetail(): void {
			view.openDetail();
			tui.requestRender();
		},
		clearFilter(): void {
			view.clearFilter();
			tui.requestRender();
		},
	});
}
