// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { join } from "node:path";
import type { PancodeSettings } from "../../core/config.js";
import { settingsPath } from "../../core/config.js";
import { tierPolicy, tierRevision } from "../../core/presentation-tier.js";
import { pancodeProjectRoot } from "../../core/project-root.js";
import type { SettingsAreaId as SettingsSectionId } from "../../core/settings-areas.js";
import { resolveSettingsArea, SETTINGS_AREAS as SETTINGS_SECTIONS } from "../../core/settings-areas.js";
import { settingControl, settingsPathForRow } from "../../core/settings-controls.js";
import { SETTINGS_COPY } from "../../core/settings-copy.js";
import type { SettingsShortcuts } from "../../core/settings-shortcuts.js";
import { listSettingsShortcuts, rememberChangedSetting, setSettingPinned } from "../../core/settings-shortcuts.js";
import type { NotificationLevel } from "../../core/views/notice-words.js";
import {
	applyConnectionCredentialPlan,
	type ConnectionDescriptor,
	getRuntimeRegistry,
	type ProvidersContract,
	planConnectionCredentialRemoval,
} from "../../domains/providers/index.js";
import type { Component, OverlayHandle, TUI } from "../../engine/tui.js";
import { getKeybindings, Input, isKeyRelease, matchesKey, truncateToWidth, visibleWidth } from "../../engine/tui.js";
import { type ConnectionWizardOptions, openConnectionWizard } from "../connection-wizard.js";
import { decisionRows, dockBodyRows, setDockGrowthFloor } from "../dock.js";
import { backOutOneLayer, type EscapeLayers, escapeHintEntry, innermostEscapeLayer } from "../escape-layers.js";
import { localKey } from "../keyboard-owner.js";
import {
	buildResponsiveHint,
	centeredWindow,
	fitRows,
	type GrowableBody,
	type HintEntry,
	isRowBudgeted,
	pageVerb,
	type RowBudgetedBody,
	showPancodeOverlayFrame,
} from "../overlay-frame.js";
import { editSettingsFile } from "../settings-file-edit.js";
import { barSep, collapseHomePath, emptyState, GLYPH, padAnsi, pancodeTheme, titleRow } from "../theme/index.js";
import { skinEpoch } from "../theme/tokens.js";
import {
	type BuildSettingItemsOptions,
	SECTION_LANE_WIDTH,
	SETTINGS_SECTION_DESCRIPTIONS,
	type SettingsCenterItem,
	type SettingsCenterLane,
	type SettingsCenterRowId,
	type SettingsCenterSection,
	type SettingsCenterSelection,
	ULTRAWIDE_LAYOUT_MIN_WIDTH,
	WIDE_LAYOUT_MIN_WIDTH,
} from "./settings-center-model.js";
import { createSettingsChangePlan, formatScopeConfirmTitle, type SettingsChangePlan } from "./settings-change-plan.js";
import { parseScopedModelSelection, TYPED_CHARACTER } from "./settings-editors.js";
import { valueProblem } from "./settings-item-rows.js";
import { buildSettingItems } from "./settings-items.js";
import {
	clippedSettingValue,
	effectTiming,
	formatSettingsValue,
	type InspectorContext,
	isModified,
	renderConnectionTable,
	renderDetailLane,
	renderInspector,
	renderLaneTitle,
	renderNarrowInspector,
	renderRowsPosition,
	renderSectionLane,
	renderSettingRow,
	type SectionLaneRow,
	type SettingValueOrigin,
	settingRowDemand,
	settingsLabelWidth,
	settingsPathLabel,
} from "./settings-presentation.js";
import {
	browsingPages,
	buildSettingsSections,
	isShortcutRow,
	placementOf,
	previewable,
	refreshSettingItemsInPlace,
	type SettingsRowPlacement,
	samePlacement,
} from "./settings-sections.js";
import { type ChoiceItem, ChoiceList, isSubmenuSurface, SubmenuWrapper } from "./settings-submenus.js";

export type { SettingsSectionId };

interface SettingsCenterOptions {
	getBodyHeight: () => number;
	/** Ceiling when an open submenu asks for more rows than `getBodyHeight` (defaults to `getBodyHeight`). */
	getMaxBodyHeight?: () => number;
	/** Live dock content width for computing submenu row requests before `render` runs. */
	getContentWidth?: () => number;
	/** Notify the dock when an open submenu asks for more than `getBodyHeight` rows (or `null` when it stops). */
	onWantBodyRows?: (rows: number | null) => void;
	prepareChange: (item: SettingsCenterItem, newValue: string) => SettingsChangePlan | null;
	onApply: (plan: SettingsChangePlan, scope: "session" | "project" | "global") => void;
	onCancel: () => void;
	onAddConnection?: () => void;
	/** "Connect by URL": Quick Connect in the docked wizard surface. */
	onConnectByUrl?: () => void;
	/** "Edit settings file": open the chosen settings file in the operator's editor. */
	onEditSettingsFile?: (file: "user" | "project") => void;
	/** "Check setup": close settings and run the doctor. */
	onCheckSetup?: () => void;
	requestRender?: () => void;
	/** Pins and recent changes to build the Recent & Pinned view from; absent means none yet. */
	shortcuts?: SettingsShortcuts;
	/** Persist a pin or unpin and return the resulting shortcuts; absent keeps the pin in memory only. */
	pinSetting?: (id: string, pinned: boolean) => SettingsShortcuts;
	/** Which layer set a row's effective value; absent leaves the origin column empty. */
	originFor?: (item: SettingsCenterItem) => SettingValueOrigin | null;
	/** The file that holds a value set by `origin`, for the detailed pane; absent or null names no file. */
	settingsFileFor?: (origin: SettingValueOrigin) => string | null;
}

/** The rows lane stops growing here; a label, a value and an origin need no more. */
const ROWS_LANE_MAX_WIDTH = 96;
const DETAIL_LANE_MIN_WIDTH = 28;
const DETAIL_LANE_MAX_WIDTH = 72;
/** The inspector strip under two lanes: a rule, up to two description rows and one of facts. */
const INSPECTOR_ROWS = 4;
/** List rows the strip may never take from the lanes above it. */
const MIN_LIST_ROWS = 6;

/** Group headers are context, never a stop for the cursor or a counted setting. */
function isSelectableRow(item: SettingsCenterItem | undefined): boolean {
	return item !== undefined && item.presentationKind !== "group-header";
}

/**
 * `9 settings`, or `3 connections` for the connections table, where the rows are not
 * settings. Under a filter the section holds only its matching rows, so the size
 * comes from the whole section and the matches are counted beside it: a search
 * for "Add a connection" used to say `0 connections` over a table that had two.
 */
function sectionCount(section: SettingsCenterSection, whole: SettingsCenterSection = section): string {
	const matches = section.items.filter(isSelectableRow).length;
	const filtered = whole !== section;
	const count = whole.items.filter(isSelectableRow).length;
	const noun = section.items.some((row) => row.id === "settings.more")
		? "entries"
		: count === 1
			? "setting"
			: "settings";
	return filtered ? `${matches} of ${count} ${noun}` : `${count} ${noun}`;
}

/** Where Esc on the scope card returns: the editor or the choice list the value came from. */
interface ScopeCardBack {
	verb: "back to edit" | "back to choices";
	short?: string;
	back: () => void;
}

/** Words a person adds to a phrase that a settings label rarely carries. */
const SETTINGS_FILTER_FILLER = new Set(["a", "an", "the", "to", "for", "of", "my", "new"]);

/** A filter query's terms, lowercased, without filler; a query of filler alone keeps its words. */
function settingsFilterTerms(query: string): string[] {
	const words = query
		.toLowerCase()
		.split(/\s+/u)
		.filter((word) => word.length > 0);
	const meaningful = words.filter((word) => !SETTINGS_FILTER_FILLER.has(word));
	return meaningful.length > 0 ? meaningful : words;
}

interface RowRequestingSubmenu {
	wantsRows(width: number): number | undefined;
}

function submenuWantedRows(component: Component | null, width: number): number | undefined {
	if (component === null) return undefined;
	const fn = (component as Partial<RowRequestingSubmenu>).wantsRows;
	return typeof fn === "function" ? fn.call(component, width) : undefined;
}

export class SettingsCenter implements Component, RowBudgetedBody, GrowableBody {
	/** Rows the dock granted for this render pass, or 0 when rendered outside the dock frame. */
	private dockBodyRows = 0;
	/** The stack level that owns input; "detail" is implied by an open submenu. */
	private level: SettingsCenterLane = "rows";
	/**
	 * Whether the operator reached the rows from the section list. Settings opens on rows, and
	 * an Esc there closes the screen instead of revealing a section list nobody asked for.
	 */
	private rowsFromSections = false;
	/** The body's width at the last render: the rail's own room is narrower, and says nothing about the layout. */
	private renderedWidth = 0;
	private selectedSectionId: SettingsSectionId = SETTINGS_SECTIONS[0].id;
	private readonly rowIndexBySection = new Map<SettingsSectionId, number>();
	/** Semantic anchors survive rows being inserted, removed, or reordered during refresh. */
	private readonly rowIdBySection = new Map<SettingsSectionId, SettingsCenterRowId>();
	private submenuComponent: Component | null = null;
	/** Committed catalog filter; empty means unfiltered. */
	private filterQuery = "";
	/**
	 * Draft while the filter editor owns input; null when it is closed. The
	 * draft narrows the catalog live per keystroke, matching /model and /resume;
	 * Enter commits it and Esc restores the committed query.
	 */
	private filterDraft: string | null = null;
	private readonly filterInput = new Input();
	get keyboardScope(): "edit" | "review" {
		return this.filterDraft !== null ? "edit" : "review";
	}
	undoInput(): boolean {
		if (this.filterDraft === null) return false;
		this.filterInput.applyEdit("undo");
		this.filterDraft = this.filterInput.getValue();
		this.normalizeSelection();
		return true;
	}
	/** Local cycle preview for the selected row; committed on Enter. */
	private pendingValue: string | null = null;
	private stateEpoch = 0;
	private renderMemo: { key: string; lines: string[] } | null = null;

	private shortcuts: SettingsShortcuts;
	private readonly expanded = new Set<SettingsSectionId>();

	constructor(
		private readonly items: SettingsCenterItem[],
		private readonly options: SettingsCenterOptions,
	) {
		this.shortcuts = options.shortcuts ?? { pinned: [], recent: [] };
	}

	/** Adopt shortcuts changed outside the screen, such as a setting that was just saved. */
	setShortcuts(shortcuts: SettingsShortcuts): void {
		this.shortcuts = shortcuts;
		this.stateEpoch += 1;
		this.normalizeSelection();
	}

	private isPinned(item: SettingsCenterItem): boolean {
		return this.shortcuts.pinned.includes(item.id);
	}

	/** `*` pins or unpins the selected setting. The row keeps its identity, so the cursor follows it between groups. */
	private togglePin(): void {
		const item = this.selectedItem();
		if (!isShortcutRow(item)) return;
		const pinned = !this.isPinned(item);
		this.shortcuts = this.options.pinSetting?.(item.id, pinned) ?? {
			pinned: pinned ? [...this.shortcuts.pinned, item.id] : this.shortcuts.pinned.filter((id) => id !== item.id),
			recent: this.shortcuts.recent,
		};
		this.normalizeSelection();
		this.options.requestRender?.();
	}

	getSelection(): SettingsCenterSelection {
		const section = this.currentSection();
		const rowIndex = section ? this.rowIndex(section.id) : 0;
		const row = section?.items[rowIndex] ?? null;
		return {
			lane: this.level,
			depth: this.submenuComponent ? "detail" : this.level,
			section: section?.id ?? this.selectedSectionId,
			rowIndex,
			rowId: row?.id ?? null,
			submenuOpen: this.submenuComponent !== null,
			filter: this.filterQuery,
		};
	}

	setSelection(sectionName: SettingsSectionId, rowIndex: number, lane: SettingsCenterLane = "rows"): void {
		const sectionId = resolveSettingsArea(sectionName) ?? SETTINGS_SECTIONS[0].id;
		const full = this.wholeSections().find((entry) => entry.id === sectionId);
		const target = full?.items[rowIndex];
		if (
			full &&
			target &&
			target.presentationKind !== "group-header" &&
			!this.sections()
				.find((entry) => entry.id === sectionId)
				?.items.includes(target)
		)
			this.expanded.add(sectionId);
		this.selectedSectionId = sectionId;
		const section = this.currentSection();
		if (section) this.setRowIndex(section, target ? Math.max(0, section.items.indexOf(target)) : 0);
		this.level = lane;
		this.rowsFromSections = false;
		this.submenuComponent = null;
		this.pendingValue = null;
		this.stateEpoch += 1;
	}

	refreshItems(): void {
		this.stateEpoch += 1;
		this.normalizeSelection();
	}

	setBodyRows(rows: number): void {
		this.dockBodyRows = Math.max(0, Math.floor(rows));
	}

	/** Total body rows needed when an open submenu asks for more than the shared height. */
	wantsRows(width: number): number | undefined {
		const submenu = this.submenuComponent;
		if (submenu === null) return undefined;
		const safeWidth = Math.max(1, width);
		const narrow = safeWidth < WIDE_LAYOUT_MIN_WIDTH;
		const headRows =
			(narrow ? 1 : 0) +
			(this.filterDraft !== null ? this.filterEditorLines(safeWidth).length : this.filterQuery.length > 0 ? 1 : 0);
		const laneWidth = narrow
			? safeWidth
			: Math.max(1, safeWidth - this.laneWidths(safeWidth).left - this.laneWidths(safeWidth).separatorWidth);
		const requested = submenuWantedRows(submenu, laneWidth);
		if (requested === undefined || requested <= 0) return undefined;
		return Math.ceil(requested) + headRows;
	}

	/** Ask the dock for more than `dockBodyRows` while an open submenu needs extra rows. */
	wantsGrowth(): boolean {
		const width = this.options.getContentWidth?.() ?? (this.renderedWidth > 0 ? this.renderedWidth : 80);
		const wanted = this.wantsRows(width);
		const baseHeight = Math.max(1, this.options.getBodyHeight());
		if (wanted !== undefined && wanted > baseHeight) {
			this.options.onWantBodyRows?.(wanted);
			return true;
		}
		this.options.onWantBodyRows?.(null);
		return false;
	}

	render(width: number): string[] {
		// Category, filter, and submenu changes share one viewport. Only terminal size changes its height,
		// unless an open submenu asks for more rows to keep unclippable content whole.
		const baseHeight = Math.max(1, this.options.getBodyHeight());
		const wanted = this.wantsRows(width);
		const maxHeight = Math.max(baseHeight, this.options.getMaxBodyHeight?.() ?? baseHeight);
		const requestedHeight = wanted !== undefined ? Math.max(baseHeight, Math.min(maxHeight, wanted)) : baseHeight;
		const bodyHeight = this.dockBodyRows > 0 ? Math.min(this.dockBodyRows, requestedHeight) : requestedHeight;
		const cacheable = this.filterDraft === null && this.submenuComponent === null;
		const memoKey = cacheable ? `${width}|${bodyHeight}|${skinEpoch()}|${tierRevision()}|${this.stateEpoch}` : null;
		if (memoKey !== null && this.renderMemo?.key === memoKey) {
			this.renderedWidth = width;
			return this.renderMemo.lines;
		}
		this.normalizeSelection();
		this.renderedWidth = width;
		// An open submenu takes the two-lane work layout at every wide width.
		const lines =
			width < WIDE_LAYOUT_MIN_WIDTH
				? this.renderNarrow(width, bodyHeight)
				: width >= ULTRAWIDE_LAYOUT_MIN_WIDTH && !this.submenuComponent
					? this.renderUltraWide(width, bodyHeight)
					: this.renderWide(width, bodyHeight);
		const fitted = fitRows(lines, width, bodyHeight);
		this.renderMemo = memoKey !== null ? { key: memoKey, lines: fitted } : null;
		return fitted;
	}

	/**
	 * Settings is component-owned for Esc: the application router forwards it
	 * here instead of closing the overlay, so one press moves up exactly one
	 * level. Every physical encoding (raw, Kitty CSI-u, modifyOtherKeys) is
	 * recognized before any delegation, which is what lets the parent pop a
	 * submenu whose own cancel binding has been customized. Key releases are not
	 * presses and do nothing.
	 */
	handleInput(data: string): void {
		data = localKey(data);
		if (isKeyRelease(data)) return;
		this.stateEpoch += 1;
		if (matchesKey(data, "escape")) {
			backOutOneLayer(this.escapeLayers());
			return;
		}
		if (this.filterDraft !== null) {
			this.handleFilterKey(data);
			return;
		}
		if (this.submenuComponent) {
			this.submenuComponent.handleInput?.(data);
			return;
		}
		const kb = getKeybindings();
		if (data === "*" && this.level === "rows") {
			this.togglePin();
			return;
		}
		// Typing always filters: every printable character but Space and `*` starts the filter, in both lanes, so the
		// grammar's letter aliases are typed here. `/` opens the editor without typing itself. Each starts a fresh
		// draft, because typed text appended to a committed query read as `judgesettings` when someone typed /settings
		// with the screen still open. Esc restores the committed one.
		if (TYPED_CHARACTER.test(data) && data !== "*") {
			this.filterDraft = "";
			this.filterInput.setValue("");
			if (data !== "/") this.handleFilterKey(data);
			return;
		}
		// Sections are siblings and their rows one layer in: Tab moves between sections, Right or Enter goes in and Left
		// or Backspace comes out.
		const verb = pageVerb(data);
		if (verb === "next" || verb === "previous" || verb === "out") this.pendingValue = null;
		if (verb === "next" || verb === "previous") this.moveSection(verb === "next" ? 1 : -1);
		else if (verb === "out") this.level = "sections";
		else if (verb === "up" || verb === "down" || kb.matches(data, "tui.select.up") || kb.matches(data, "tui.select.down"))
			this.moveSelection(verb === "up" || kb.matches(data, "tui.select.up") ? -1 : 1);
		else if (verb === "toggle" && this.level === "rows") this.cyclePreview();
		else if (
			this.level === "sections" &&
			(verb === "in" || verb === "select" || kb.matches(data, "tui.select.confirm"))
		) {
			this.level = "rows";
			this.rowsFromSections = true;
		} else if (verb === "select" || kb.matches(data, "tui.select.confirm")) this.activateSelectedItem();
		else if (kb.matches(data, "tui.select.cancel")) backOutOneLayer(this.escapeLayers());
	}

	invalidate(): void {
		this.renderMemo = null;
		this.submenuComponent?.invalidate?.();
	}

	/**
	 * One level up, at every width, by the shared Esc rule: cancel the filter
	 * editor, then the open submenu, then the filter, then the rows page, and
	 * only from the section list does Esc close Settings. A pending Space preview
	 * is part of the row context, so leaving rows discards it rather than costing
	 * an extra press. The rail reads its Esc word from this same list.
	 */
	private escapeLayers(): EscapeLayers {
		const submenu = this.submenuComponent;
		const done = (): void => {
			this.pendingValue = null;
			this.options.requestRender?.();
		};
		return [
			this.filterDraft !== null && {
				verb: "cancel filter",
				short: "cancel",
				back: () => {
					this.filterDraft = null;
					this.options.requestRender?.();
				},
			},
			isSubmenuSurface(submenu) &&
				submenu.escape !== null && {
					...submenu.escape,
					back: () => {
						submenu.escape?.back();
						done();
					},
				},
			submenu !== null && {
				verb: isSubmenuSurface(submenu) && submenu.editsText ? "back, keeps draft" : "back to list",
				short: isSubmenuSurface(submenu) && submenu.editsText ? "back" : "to list",
				back: () => {
					// A text editor hears its own Esc, which is what keeps the typed draft for the next visit.
					if (isSubmenuSurface(submenu) && submenu.editsText) submenu.handleInput?.("\x1b");
					this.submenuComponent = null;
					done();
				},
			},
			this.filterQuery.length > 0 && {
				verb: "clear filter",
				short: "clear filter",
				back: () => {
					this.filterQuery = "";
					this.normalizeSelection();
					done();
				},
			},
			this.level === "rows" &&
				this.rowsFromSections &&
				this.sections().length > 0 && {
					verb: "back to sections",
					short: "to sections",
					back: () => {
						this.level = "sections";
						done();
					},
				},
			{ verb: "close settings", short: "close", back: () => this.options.onCancel() },
		];
	}

	/** Where the next key goes, in the order `handleInput` routes it. */
	private keyOwner(): "filter" | "submenu" | SettingsCenterLane {
		if (this.filterDraft !== null) return "filter";
		if (this.submenuComponent) return "submenu";
		return this.level;
	}

	/** Enter applies the filter to a row even when the draft was opened from Sections. */
	private listLane(): SettingsCenterLane {
		return this.filterDraft !== null ? "rows" : this.level;
	}

	/**
	 * The rail for the lane that owns the keys. It used to list Space and the pin key in the
	 * section lane that ignores them, offer `open` on a read-only row where Enter does
	 * nothing, and lose Tab first at 108 columns, the one key that changes lanes.
	 */
	railHint(innerWidth: number): string {
		// The destination keeps its words on a narrow rail (`to sections`, never a bare `back`), and the
		// short spelling leaves a 40-column rail room for the key that opens the row.
		const esc: HintEntry = escapeHintEntry(this.escapeLayers()) ?? { key: "Esc", verb: "close settings" };
		const owner = this.keyOwner();
		if (owner === "submenu") {
			const keys = isSubmenuSurface(this.submenuComponent) ? this.submenuComponent.railKeys() : [];
			return buildResponsiveHint(keys, esc)(innerWidth);
		}
		if (owner === "filter") {
			return buildResponsiveHint([{ key: "Enter", verb: "apply filter", short: "apply" }], esc)(innerWidth);
		}
		const twoLanes = this.renderedWidth >= WIDE_LAYOUT_MIN_WIDTH;
		const filter: HintEntry = { key: "type", verb: "filter", critical: false };
		if (owner === "sections") {
			return buildResponsiveHint(
				[
					{ key: "Enter", verb: "open section", short: "open" },
					{ key: `${GLYPH.up}${GLYPH.down}`, verb: "section", critical: false },
					filter,
				],
				esc,
			)(innerWidth);
		}
		const item = this.selectedItem();
		const editable = item !== null && !item.readOnly;
		return buildResponsiveHint(
			[
				...(editable ? [{ key: "Enter", verb: "open" }] : []),
				{ key: GLYPH.left, verb: "to sections", short: "sections", critical: true },
				{ key: "Tab", verb: "next section", short: "section", critical: false },
				{ key: `${GLYPH.up}${GLYPH.down}`, verb: "select", critical: false },
				...(twoLanes && previewable(item) ? [{ key: "Space", verb: "preview", critical: false }] : []),
				...(twoLanes && isShortcutRow(item) ? [{ key: "*", verb: "pin", critical: false }] : []),
				filter,
			],
			esc,
		)(innerWidth);
	}

	private handleFilterKey(data: string): void {
		const draft = this.filterDraft ?? "";
		const kb = getKeybindings();
		if (kb.matches(data, "tui.select.confirm") || matchesKey(data, "enter")) {
			const query = draft.trim();
			this.filterDraft = null;
			// The screen's own command typed into its own filter means home, not a search for the word.
			if (query.toLowerCase() === "settings") {
				this.filterQuery = "";
				this.selectedSectionId = SETTINGS_SECTIONS[0].id;
			} else {
				this.filterQuery = query;
			}
			// Enter hands the keys to the results, so the cursor moving onto a row is the visible answer.
			if (this.level === "sections") this.rowsFromSections = true;
			this.level = "rows";
			this.normalizeSelection();
			this.options.requestRender?.();
			return;
		}
		this.filterInput.handleInput(data);
		this.filterDraft = this.filterInput.getValue();
		this.normalizeSelection();
		this.options.requestRender?.();
	}

	/** The query the catalog is narrowed by right now: the live draft while the
	 * filter editor is open, the committed query otherwise. */
	private effectiveFilterQuery(): string {
		return (this.filterDraft ?? this.filterQuery).trim();
	}

	/**
	 * The catalog the operator can currently reach. Group headers survive only as
	 * context for a matching row beneath them, never as results or stops, and a
	 * section with no matching row disappears from the list entirely.
	 */
	private sections(): SettingsCenterSection[] {
		const all = this.wholeSections();
		const query = this.effectiveFilterQuery();
		if (query.length === 0)
			return all.map((section) => {
				const page = this.pages.get(section);
				return this.expanded.has(section.id) ? (page?.full ?? section) : (page?.basic ?? section);
			});
		// Search reaches every setting at its home; the shortcut view would only repeat those rows.
		const cached = this.filtered;
		if (cached && cached.all === all && cached.epoch === this.stateEpoch && cached.query === query) return cached.results;
		const terms = settingsFilterTerms(query);
		const results = all
			.filter((section) => section.id !== "recent")
			.map((section) => ({ ...section, items: this.filterSectionItems(section.items, section.label, terms) }))
			.filter((section) => section.items.some(isSelectableRow));
		this.filtered = { all, epoch: this.stateEpoch, query, results };
		return results;
	}
	private filtered:
		| { all: SettingsCenterSection[]; epoch: number; query: string; results: SettingsCenterSection[] }
		| undefined;

	/**
	 * The unfiltered catalog, rebuilt only when a row's placement or the shortcuts change.
	 * Rows refresh in place, so the check reads their placement fields; labels and values
	 * reach the sections through the shared row objects.
	 */
	private wholeSections(): SettingsCenterSection[] {
		const built = this.built;
		if (built && built.shortcuts === this.shortcuts && samePlacement(built.rows, this.items)) return built.sections;
		this.built = {
			shortcuts: this.shortcuts,
			rows: this.items.map(placementOf),
			sections: buildSettingsSections(this.items, this.shortcuts),
		};
		for (const section of this.built.sections) this.pages.set(section, browsingPages(section));
		return this.built.sections;
	}
	private readonly pages = new WeakMap<
		SettingsCenterSection,
		{ basic: SettingsCenterSection; full: SettingsCenterSection }
	>();
	private built:
		| { shortcuts: SettingsShortcuts; rows: SettingsRowPlacement[]; sections: SettingsCenterSection[] }
		| undefined;

	/**
	 * The area and group names are searchable too, so "delegation" finds what lives under Agents & Delegation. Each
	 * term matches on its own, in any order and any field, and filler words are not required: "Add connection" found
	 * nothing while "Add a connection" found the wizard (B04).
	 */
	private filterSectionItems(
		items: readonly SettingsCenterItem[],
		sectionLabel: string,
		terms: readonly string[],
	): SettingsCenterItem[] {
		const kept: SettingsCenterItem[] = [];
		let pendingHeader: SettingsCenterItem | null = null;
		let groupLabel = "";
		for (const item of items) {
			if (!isSelectableRow(item)) {
				pendingHeader = item;
				groupLabel = item.label;
				continue;
			}
			const context = `${sectionLabel} ${groupLabel}`;
			const haystack = [item.label ?? "", item.configPath ?? "", item.description ?? "", item.currentValue ?? "", context]
				.join("\n")
				.toLowerCase();
			if (!terms.every((term) => haystack.includes(term))) continue;
			if (pendingHeader) {
				kept.push(pendingHeader);
				pendingHeader = null;
			}
			kept.push(item);
		}
		return kept;
	}

	/** The section's size, measured on the whole section when a filter has narrowed it. */
	private sectionCount(section: SettingsCenterSection): string {
		if (this.effectiveFilterQuery().length === 0) return sectionCount(section);
		const whole = this.wholeSections().find((entry) => entry.id === section.id);
		return sectionCount(section, whole ?? section);
	}

	private currentSection(): SettingsCenterSection | null {
		const sections = this.sections();
		return sections.find((section) => section.id === this.selectedSectionId) ?? sections[0] ?? null;
	}

	private rowIndex(sectionId: SettingsSectionId): number {
		const section = this.sections().find((entry) => entry.id === sectionId);
		if (!section) return 0;
		const rowId = this.rowIdBySection.get(sectionId);
		const identityIndex = rowId ? section.items.findIndex((item) => item.id === rowId) : -1;
		if (identityIndex >= 0 && isSelectableRow(section.items[identityIndex])) return identityIndex;
		return this.selectableRowIndex(section, this.rowIndexBySection.get(sectionId) ?? 0);
	}

	private selectableRowIndex(section: SettingsCenterSection, rowIndex: number): number {
		if (section.items.length === 0) return 0;
		const clamped = Math.max(0, Math.min(rowIndex, section.items.length - 1));
		if (isSelectableRow(section.items[clamped])) return clamped;
		for (let distance = 1; distance < section.items.length; distance += 1) {
			const after = clamped + distance;
			if (isSelectableRow(section.items[after])) return after;
			const before = clamped - distance;
			if (isSelectableRow(section.items[before])) return before;
		}
		return 0;
	}

	private setRowIndex(section: SettingsCenterSection, rowIndex: number): void {
		const next = this.selectableRowIndex(section, rowIndex);
		this.rowIndexBySection.set(section.id, next);
		const item = section.items[next];
		if (item && isSelectableRow(item)) this.rowIdBySection.set(section.id, item.id);
	}

	private normalizeSelection(): void {
		const sections = this.sections();
		// A committed filter that hides everything leaves nowhere to drill into, so
		// the stack sits at its top level and one Esc closes Settings from the
		// empty state. A live draft narrows per keystroke and may pass through the
		// empty state on its way to a match, so it must not disturb the level:
		// Esc's first press cancels the draft and lands back where editing began.
		if (sections.length === 0) {
			if (this.filterDraft === null) this.level = "sections";
			return;
		}
		if (!sections.some((section) => section.id === this.selectedSectionId)) {
			this.selectedSectionId = sections[0]?.id ?? this.selectedSectionId;
		}
		for (const section of sections) {
			this.setRowIndex(section, this.rowIndex(section.id));
		}
	}

	private selectedItem(): SettingsCenterItem | null {
		const section = this.currentSection();
		if (!section) return null;
		return section.items[this.rowIndex(section.id)] ?? null;
	}

	private moveSelection(delta: -1 | 1): void {
		this.pendingValue = null;
		if (this.level === "sections") {
			this.moveSection(delta);
			return;
		}
		// Rows are the section's own rows at every width. Flattening the catalog
		// on narrow terminals meant an operator scrolling Retry fell into Terminal
		// with nothing in the frame saying they had left the section they opened.
		const section = this.currentSection();
		if (!section) return;
		const selectable = section.items
			.map((item, index) => (isSelectableRow(item) ? index : -1))
			.filter((index) => index >= 0);
		if (selectable.length === 0) return;
		const current = selectable.indexOf(this.rowIndex(section.id));
		const next = selectable[(Math.max(0, current) + delta + selectable.length) % selectable.length];
		if (next !== undefined) this.setRowIndex(section, next);
	}

	private moveSection(delta: -1 | 1): void {
		const sections = this.sections();
		if (sections.length === 0) return;
		const current = Math.max(
			0,
			sections.findIndex((section) => section.id === this.selectedSectionId),
		);
		const next = sections[(current + delta + sections.length) % sections.length];
		if (next) this.selectedSectionId = next.id;
		this.normalizeSelection();
	}

	/** Space cycles a local preview of an enum/bool row without committing. */
	private cyclePreview(): void {
		const item = this.selectedItem();
		if (!previewable(item)) return;
		const base = this.pendingValue ?? item.currentValue;
		const currentIndex = item.values.indexOf(base);
		const nextIndex = (currentIndex + 1) % item.values.length;
		this.pendingValue = item.values[nextIndex] ?? base;
	}

	private activateSelectedItem(): void {
		const item = this.selectedItem();
		if (!item || item.readOnly) return;
		if (item.id === "settings.more") {
			const section = this.currentSection();
			if (!section) return;
			if (section.id === "recent") {
				this.selectedSectionId = "models";
				this.level = "sections";
				return;
			}
			const closing = this.expanded.delete(section.id);
			if (!closing) this.expanded.add(section.id);
			const next = this.currentSection();
			if (next)
				this.setRowIndex(
					next,
					next.items.findIndex((row) =>
						closing ? row.id === item.id : isSelectableRow(row) && !section.items.includes(row),
					),
				);
			this.pendingValue = null;
			return;
		}
		if (item.id === "connections.add-cta") {
			this.options.onAddConnection?.();
			return;
		}
		if (item.id === "connections.url-cta") {
			this.options.onConnectByUrl?.();
			return;
		}
		if (item.id === "maintenance.diagnostics") {
			this.options.onCheckSetup?.();
			return;
		}
		if (item.id === "maintenance.editor") {
			const list = new ChoiceList([
				{ value: "user", label: "Your settings file", description: "Applies to every session." },
				{ value: "project", label: "This project's settings file", description: ".pancode/settings.yaml" },
			]);
			list.onSelect = (choice) => {
				this.submenuComponent = null;
				this.options.onEditSettingsFile?.(choice.value === "project" ? "project" : "user");
				this.options.requestRender?.();
			};
			list.onCancel = () => this.closeSubmenu();
			this.submenuComponent = new SubmenuWrapper(item.label, list, [{ key: "Enter", verb: "open" }], "Which file?");
			return;
		}
		if (item.submenu) {
			this.openValueEditor(item, item.editValue ?? item.currentValue);
			return;
		}
		if (item.values && item.values.length > 0) {
			const theme = pancodeTheme();
			const selectedValue = this.pendingValue ?? item.currentValue;
			const choices: ChoiceItem[] = item.values.map((value) => {
				const meaning = item.valueHelp?.[value];
				return {
					value,
					label: formatSettingsValue(item.configPath, value),
					...(value === item.currentValue ? { mark: theme.fg("selectedOption", GLYPH.ok) } : {}),
					...(meaning ? { description: meaning } : {}),
				};
			});
			const list = new ChoiceList(choices);
			list.setSelectedIndex(Math.max(0, item.values.indexOf(selectedValue)));
			list.onSelect = (choice) =>
				this.prepareScopeConfirm(item, choice.value, {
					verb: "back to choices",
					short: "choices",
					back: () => {
						this.pendingValue = choice.value;
						this.activateSelectedItem();
					},
				});
			list.onCancel = () => this.closeSubmenu();
			const timing = effectTiming(item);
			this.submenuComponent = new SubmenuWrapper(
				item.label,
				list,
				[{ key: "Enter", verb: "choose" }],
				`Now ${formatSettingsValue(item.configPath, item.currentValue)}${timing === null ? "" : ` ${GLYPH.sep} a change applies ${timing}`}`,
			);
		}
	}

	private closeSubmenu(): void {
		this.submenuComponent = null;
		this.options.requestRender?.();
	}

	/** The item's own editor, opened on `value`; what it submits goes to the scope card, and Esc there comes back here. */
	private openValueEditor(item: SettingsCenterItem, value: string): void {
		const submenu = item.submenu;
		if (!submenu) return;
		const editor = submenu(value, (selectedValue) => {
			this.submenuComponent = null;
			if (selectedValue !== undefined) {
				const text = isSubmenuSurface(editor) && editor.editsText;
				this.prepareScopeConfirm(item, selectedValue, {
					verb: text ? "back to edit" : "back to choices",
					short: text ? "edit" : "choices",
					back: () => {
						this.submenuComponent = editor;
					},
				});
			}
			this.options.requestRender?.();
		});
		this.submenuComponent = editor;
	}

	private prepareScopeConfirm(item: SettingsCenterItem, value: string, back?: ScopeCardBack): void {
		let plan: SettingsChangePlan | null;
		try {
			plan = this.options.prepareChange(item, value);
		} catch (error) {
			this.showChangeError(item, value, error);
			return;
		}
		if (!plan) {
			this.pendingValue = null;
			this.closeSubmenu();
			return;
		}
		this.openScopeConfirm(plan, back);
	}

	private showChangeError(item: SettingsCenterItem, value: string, error: unknown): void {
		const list = new ChoiceList([
			{ value: "edit", label: "Edit the value", description: "Reopen the editor with what you entered" },
			{ value: "cancel", label: "Cancel", description: "Keep the current value" },
		]);
		list.onSelect = (choice) => {
			this.submenuComponent = null;
			if (choice.value === "edit") {
				if (item.submenu) this.openValueEditor(item, value);
				else this.activateSelectedItem();
			}
			this.options.requestRender?.();
		};
		list.onCancel = () => this.closeSubmenu();
		const wrapper = new SubmenuWrapper("Change not saved", list, [{ key: "Enter", verb: "choose" }]);
		wrapper.setProblem(valueProblem(error));
		this.submenuComponent = wrapper;
		this.options.requestRender?.();
	}

	/** Hold one immutable plan while the operator chooses its destination. */
	private openScopeConfirm(plan: SettingsChangePlan, back?: ScopeCardBack): void {
		const options: ChoiceItem[] = [
			...(plan.sessionCapable
				? [
						{
							value: "session",
							label: "Just this session",
							description: "Try it without changing your saved settings.",
						},
					]
				: []),
			{
				value: "project",
				label: "Save for this project",
				description: "Use it the next time you open this project, too.",
			},
			{
				value: "global",
				label: "Save as my default",
				description: "Use it in every project unless that project has its own setting.",
			},
			{ value: "cancel", label: "Cancel", description: "Nothing changes" },
		];
		const list = new ChoiceList(options);
		const finish = (chosen: "session" | "project" | "global" | "cancel"): void => {
			try {
				if (chosen === "session" || chosen === "project" || chosen === "global") this.options.onApply(plan, chosen);
			} catch (error) {
				const item = this.items.find((entry) => entry.id === plan.rowId);
				if (item) this.showChangeError(item, plan.selectedValue, error);
				return;
			}
			this.pendingValue = null;
			this.closeSubmenu();
		};
		list.onSelect = (opt) => finish(opt.value as "session" | "project" | "global" | "cancel");
		list.onCancel = () => finish("cancel");
		const title = (width: number): string => formatScopeConfirmTitle(plan, width);
		const connectionRemovalPreflight = (() => {
			if (!plan.rowId.startsWith("connections.") || plan.selectedValue !== "remove") return "";
			const paths = (prefix: string): string[] =>
				plan.leaves.filter((leaf) => leaf.path.startsWith(prefix)).map((leaf) => settingsPathLabel(leaf.path));
			const routes = paths("routes");
			const routeSets = plan.leaves
				.filter((leaf) => leaf.path.startsWith("routeSets."))
				.map((leaf) => leaf.path.slice("routeSets.".length).split(".")[0] ?? "routeSet");
			const describe = (label: string, affected: readonly string[]): string =>
				`Affected ${label}: ${affected.length > 0 ? affected.join(", ") : "none"}`;
			return `${describe("routes", routes)} ${GLYPH.sep} ${describe("route sets", routeSets)} ${GLYPH.sep} `;
		})();
		const affected = [...new Set(plan.leaves.map((leaf) => settingsPathLabel(leaf.path)))];
		const note = `${connectionRemovalPreflight}${affected.length > 1 ? `Affects ${affected.join(", ")} ${GLYPH.sep} ` : ""}${plan.impact}`;
		const card = new SubmenuWrapper(title, list, [{ key: "Enter", verb: "choose" }], note);
		// Esc backs out one layer, to the value being reviewed; only the Cancel row ends the change.
		if (back !== undefined) card.escape = back;
		this.submenuComponent = card;
	}

	private displayValueFor(item: SettingsCenterItem, selected: boolean): { value: string; pending: boolean } {
		if (selected && this.pendingValue !== null && this.pendingValue !== item.currentValue) {
			return { value: this.pendingValue, pending: true };
		}
		return { value: item.currentValue, pending: false };
	}

	/** The source column (`user`, `default`) is evidence for the value; compact shows the label and value alone. */
	private sourceColumn(): boolean {
		return tierPolicy().pickerDetail !== "status";
	}

	/**
	 * The label column a section's rows share at `width`. The rows and the inspector both read it, so they agree on
	 * whether a value was cut. Rows are measured at their current value, so a preview never shifts the column.
	 */
	private labelWidthFor(section: SettingsCenterSection, width: number): number {
		const theme = pancodeTheme();
		const sourceColumn = this.sourceColumn();
		return settingsLabelWidth(section.items, {
			width,
			demand: (item) =>
				settingRowDemand(theme, item, {
					selected: false,
					displayValue: item.currentValue,
					pending: false,
					pinned: false,
					origin: sourceColumn ? this.originFor(item) : null,
				}),
		});
	}

	private originFor(item: SettingsCenterItem): SettingValueOrigin | null {
		if (item.presentationKind !== "setting" || item.readOnly) return null;
		return this.options.originFor?.(item) ?? null;
	}

	/**
	 * What the inspector strip and the detail lane describe: the section, or
	 * the row under the cursor. `rowsWidth` is the lane the rows were drawn in,
	 * so the context knows whether that lane cut the focused value.
	 */
	private inspectorContext(rowsWidth: number): InspectorContext | null {
		const sections = this.sections();
		const section = this.currentSection();
		if (!section) return null;
		const item = this.level === "rows" ? this.selectedItem() : null;
		const selectable = section.items.filter(isSelectableRow);
		const home =
			item !== null && section.id === "recent" ? SETTINGS_SECTIONS.find((area) => area.id === item.section) : undefined;
		const origin = item === null ? null : this.originFor(item);
		const display = item === null ? null : this.displayValueFor(item, true);
		const fullValue =
			item === null || display === null
				? null
				: clippedSettingValue(pancodeTheme(), item, rowsWidth, this.labelWidthFor(section, rowsWidth), {
						selected: true,
						displayValue: display.value,
						pending: display.pending,
						pinned: this.isPinned(item),
						origin,
					});
		const detail = tierPolicy().pickerDetail;
		const file = detail === "pane" && origin !== null ? (this.options.settingsFileFor?.(origin) ?? null) : null;
		return {
			sectionLabel: section.label,
			sectionDescription: SETTINGS_SECTION_DESCRIPTIONS[section.id],
			position: `section ${sections.findIndex((entry) => entry.id === section.id) + 1} of ${sections.length}`,
			counts: { label: this.sectionCount(section), changed: selectable.filter((entry) => isModified(entry)).length },
			item,
			...(fullValue === null ? {} : { fullValue }),
			...(display?.pending ? { previewValue: display.value } : {}),
			origin,
			pinned: item !== null && this.isPinned(item),
			pinnable: isShortcutRow(item),
			rowKeysLive: this.keyOwner() === "rows",
			...(home ? { homeLabel: home.label } : {}),
			detail,
			...(file === null ? {} : { file }),
		};
	}

	private laneWidths(width: number): { left: number; separator: string; separatorWidth: number } {
		return {
			left: Math.min(SECTION_LANE_WIDTH, Math.max(16, Math.floor(width * 0.3))),
			separator: barSep(pancodeTheme()),
			separatorWidth: visibleWidth(` ${GLYPH.rail} `),
		};
	}

	private joinLanes(
		lanes: ReadonlyArray<{ lines: ReadonlyArray<string>; width: number }>,
		height: number,
		separator: string,
	): string[] {
		return Array.from({ length: height }, (_, index) =>
			lanes.map((lane) => padAnsi(lane.lines[index] ?? "", lane.width, GLYPH.ellipsis)).join(separator),
		);
	}

	/**
	 * Three lanes at 120 columns and up: sections, the rows, and the row's full
	 * explanation. The rows lane stops growing at `ROWS_LANE_MAX_WIDTH`, because
	 * a label, a value and an origin do not need a hundred cells between them,
	 * and the detail lane takes the room instead, up to a readable measure.
	 */
	private renderUltraWide(width: number, bodyHeight: number): string[] {
		const head = this.filterEditorLines(width);
		const bodyRows = Math.max(1, bodyHeight - head.length);
		if (this.sections().length === 0) return [...head, ...this.emptyFilterLines(width, bodyRows)];
		const { left: leftWidth, separator, separatorWidth } = this.laneWidths(width);
		const left = this.renderSectionLane(leftWidth, bodyRows);
		const rest = Math.max(2, width - leftWidth - separatorWidth * 2);
		let detailWidth = Math.max(DETAIL_LANE_MIN_WIDTH, Math.min(DETAIL_LANE_MAX_WIDTH, Math.floor(rest * 0.4)));
		let centerWidth = Math.max(1, rest - detailWidth);
		if (centerWidth > ROWS_LANE_MAX_WIDTH) {
			detailWidth = Math.min(DETAIL_LANE_MAX_WIDTH, rest - ROWS_LANE_MAX_WIDTH);
			centerWidth = ROWS_LANE_MAX_WIDTH;
		}
		const center = this.renderRowsLane(centerWidth, bodyRows);
		const context = this.inspectorContext(centerWidth);
		const right = context
			? renderDetailLane(pancodeTheme(), context, detailWidth, bodyRows)
			: fitRows([], detailWidth, bodyRows);
		return [
			...head,
			...this.joinLanes(
				[
					{ lines: left, width: leftWidth },
					{ lines: center, width: centerWidth },
					{ lines: right, width: detailWidth },
				],
				bodyRows,
				separator,
			),
		];
	}

	/** The one-line filter editor, shown at every width while it owns input, or what a committed filter is hiding. */
	private filterEditorLines(width: number): string[] {
		if (this.filterDraft === null) {
			if (this.filterQuery.length === 0) return [];
			const matches = this.sections().reduce((count, section) => count + section.items.filter(isSelectableRow).length, 0);
			// `Esc clears` only while the filter is the next thing Esc backs out of; under an open edit or scope card Esc means that layer.
			const escClears = innermostEscapeLayer(this.escapeLayers())?.verb === "clear filter";
			const text = `filter ${GLYPH.quoteOpen}${this.filterQuery}${GLYPH.quoteClose} ${GLYPH.sep} ${matches} ${matches === 1 ? "match" : "matches"}${escClears ? ` ${GLYPH.sep} Esc clears` : ""} ${GLYPH.sep} / starts over`;
			return [truncateToWidth(pancodeTheme().fg("searchQuery", text), width, GLYPH.ellipsis, false)];
		}
		// The editor draws its own caret, so the row stops faking one with `_`.
		this.filterInput.focused = true;
		const theme = pancodeTheme();
		const title = `${GLYPH.laneOwner} Filter `;
		const room = Math.max(1, width - visibleWidth(title));
		return this.filterInput
			.render(room)
			.map((line) => `${theme.style("selectedOption", title, { bold: true })}${theme.base("searchQuery", line)}`);
	}

	private emptyFilterLines(width: number, height: number): string[] {
		return fitRows(
			emptyState(
				pancodeTheme(),
				`No settings match ${GLYPH.quoteOpen}${this.effectiveFilterQuery()}${GLYPH.quoteClose}`,
				width,
				{
					remedy: `Try a shorter word, like "model" or "alerts". Clear the filter to browse by section.`,
				},
			),
			width,
			height,
		);
	}

	/**
	 * Two lanes from 72 columns: sections and rows, with the inspector strip
	 * under both. The strip takes at most four rows and never more than the list
	 * can spare, so an 80-column terminal shows ten settings where the old
	 * footer left room for four.
	 */
	private renderWide(width: number, bodyHeight: number): string[] {
		const head = this.filterEditorLines(width);
		const available = Math.max(1, bodyHeight - head.length);
		if (this.sections().length === 0) return [...head, ...this.emptyFilterLines(width, available)];
		const { left: leftWidth, separator, separatorWidth } = this.laneWidths(width);
		const rightWidth = Math.max(1, width - leftWidth - separatorWidth);
		if (this.submenuComponent) {
			return [
				...head,
				...this.joinLanes(
					[
						{ lines: this.renderSectionLane(leftWidth, available), width: leftWidth },
						{ lines: this.renderWorkLane(rightWidth, available), width: rightWidth },
					],
					available,
					separator,
				),
			];
		}
		const context = this.inspectorContext(rightWidth);
		// The detailed strip adds one row for the file and the scope a change may be saved to.
		const rows = INSPECTOR_ROWS + (context?.detail === "pane" ? 1 : 0);
		const budget = Math.min(rows, Math.max(0, available - MIN_LIST_ROWS));
		const inspector = context ? renderInspector(pancodeTheme(), context, width, budget) : [];
		const contentHeight = Math.max(1, available - inspector.length);
		return [
			...head,
			...this.joinLanes(
				[
					{ lines: this.renderSectionLane(leftWidth, contentHeight), width: leftWidth },
					{ lines: this.renderRowsLane(rightWidth, contentHeight), width: rightWidth },
				],
				contentHeight,
				separator,
			),
			...inspector,
		];
	}

	private renderSectionLane(width: number, height: number): string[] {
		const theme = pancodeTheme();
		const rows = this.sectionCatalogRows();
		// The lane has room only for `◇1` beside a label, so the word that says what it counts sits above it (F13).
		const anyChanged = !this.effectiveFilterQuery().length && rows.some((row) => row.badge !== undefined);
		const owner = this.keyOwner();
		const header = renderLaneTitle(theme, {
			label: "Sections",
			active: owner === "sections",
			width,
			...(owner === "rows" ? { reachedBy: GLYPH.left } : {}),
			...(anyChanged ? { meta: theme.fg("changedValue", `${GLYPH.scoped} changed`) } : {}),
		});
		const selectedLine = Math.max(
			0,
			rows.findIndex((row) => row.sectionId === this.selectedSectionId),
		);
		const slots = Math.max(1, height - 1);
		if (rows.length <= slots) {
			return fitRows([header, ...renderSectionLane(theme, rows, width)], width, height);
		}
		// A cut list says what it hid and whether a hidden section carries a change,
		// because at 80x24 the last section and its changed mark fell off unannounced.
		const [start, end] = centeredWindow(rows.length, selectedLine, Math.max(1, slots - 2));
		const marker = (glyph: string, hidden: typeof rows): string => {
			const changed = hidden.some((row) => row.badge !== undefined) && !this.effectiveFilterQuery().length;
			return theme.fg(
				"positionCount",
				`  ${glyph} ${hidden.length} more${changed ? ` ${GLYPH.sep} ${GLYPH.scoped} changed` : ""}`,
			);
		};
		const above = rows.slice(0, start);
		const below = rows.slice(end);
		return fitRows(
			[
				header,
				...(above.length > 0 ? [marker(GLYPH.up, above)] : []),
				...renderSectionLane(theme, rows.slice(start, end), width),
				...(below.length > 0 ? [marker(GLYPH.down, below)] : []),
			],
			width,
			height,
		);
	}

	/**
	 * The section catalog, shared by the wide lane and the narrow sections page.
	 * The current section stays highlighted whichever lane holds the cursor, so
	 * the rows on the right always say which section they belong to.
	 */
	private sectionCatalogRows(wordedBadge = false): Array<SectionLaneRow & { sectionId: SettingsSectionId }> {
		const theme = pancodeTheme();
		const filtering = this.effectiveFilterQuery().length > 0;
		return this.sections().map((section) => {
			const selected = section.id === this.selectedSectionId;
			const matchCount = section.items.filter(isSelectableRow).length;
			const modifiedCount = section.items.filter((item) => isModified(item)).length;
			const badge = filtering
				? theme.fg("positionCount", `${matchCount}`)
				: modifiedCount > 0 && section.id !== "recent"
					? theme.fg("changedValue", `${GLYPH.scoped}${modifiedCount}${wordedBadge ? " changed" : ""}`)
					: undefined;
			return {
				sectionId: section.id,
				label: section.label,
				current: selected,
				focused: selected && this.keyOwner() === "sections",
				...(badge === undefined ? {} : { badge }),
			};
		});
	}

	private renderWorkLane(width: number, height: number): string[] {
		const submenu = this.submenuComponent;
		if (!submenu) return fitRows([], width, height);
		if (isRowBudgeted(submenu)) submenu.setBodyRows(height);
		return fitRows(submenu.render(width), width, height);
	}

	private renderRowsLane(width: number, height: number): string[] {
		const theme = pancodeTheme();
		const section = this.currentSection();
		if (!section) return fitRows([], width, height);
		const changed = section.items.filter((item) => isModified(item)).length;
		const meta = changed > 0 ? `${GLYPH.scoped} ${changed} changed` : this.sectionCount(section);
		const owner = this.keyOwner();
		const title = renderLaneTitle(theme, {
			label: section.label,
			active: owner === "rows",
			width,
			meta,
			...(owner === "sections" ? { reachedBy: GLYPH.right } : {}),
		});
		return fitRows(
			[title, ...this.renderRowsBody(section, width, Math.max(1, height - 1), this.listLane() === "rows")],
			width,
			height,
		);
	}

	/**
	 * One section's rows, windowed to `height` around the cursor row, with a
	 * position line in place of the last row whenever rows are hidden. Rows are
	 * the section's own rows at every width. Flattening the catalog on narrow
	 * terminals meant an operator scrolling Retry fell into Terminal with
	 * nothing in the frame saying they had left the section they opened.
	 */
	private renderRowsBody(
		section: SettingsCenterSection,
		width: number,
		height: number,
		cursorVisible: boolean,
	): string[] {
		const theme = pancodeTheme();
		const selected = this.rowIndex(section.id);
		const labelWidth = this.labelWidthFor(section, width);
		const selectedId = cursorVisible ? (section.items[selected]?.id ?? null) : null;
		const sourceColumn = this.sourceColumn();
		const lines: string[] = [];
		const starts: number[] = [];
		// Models opens with the connections table; the rest of the area renders as setting rows.
		const tableItems = section.items.filter((item) => item.id === "connections" || item.connectionConsole !== undefined);
		const table =
			tableItems.length > 0 ? renderConnectionTable(theme, tableItems, selectedId, width, labelWidth) : undefined;
		section.items.forEach((item, index) => {
			starts.push(lines.length);
			const tableIndex = table ? tableItems.indexOf(item) : -1;
			if (table && tableIndex >= 0) {
				const from = table.starts[tableIndex] ?? table.lines.length;
				const to = table.starts[tableIndex + 1] ?? table.lines.length;
				lines.push(...table.lines.slice(from, to));
				return;
			}
			const isSelected = index === selected && cursorVisible;
			// A pending Space preview belongs to the row it was made on, so the filter keeps it hidden.
			const display = this.displayValueFor(item, isSelected && this.filterDraft === null);
			lines.push(
				renderSettingRow(theme, item, width, labelWidth, {
					selected: isSelected,
					displayValue: display.value,
					pending: display.pending,
					pinned: this.isPinned(item),
					origin: sourceColumn ? this.originFor(item) : null,
				}),
			);
		});
		if (lines.length <= height) return lines;
		const visible = Math.max(1, height - 1);
		const [start] = centeredWindow(lines.length, starts[selected] ?? 0, visible);
		const window = lines.slice(start, start + visible);
		// The count is of the rows a cursor can land on, the same thing the section's
		// title counts: lines would add the group headings, so a title of 12 settings
		// sat over `1–10 of 13 rows`.
		const ordinals = section.items.flatMap((item, index) =>
			isSelectableRow(item) && item.id !== "connections" ? [starts[index] ?? 0] : [],
		);
		const shown = ordinals.flatMap((line, ordinal) =>
			line >= start && line < start + window.length ? [ordinal + 1] : [],
		);
		return [
			...window,
			renderRowsPosition(
				theme,
				{
					start: shown[0] ?? 0,
					end: shown.at(-1) ?? 0,
					total: ordinals.length,
					unit: section.items.some((row) => row.id === "settings.more") ? "entries" : "settings",
				},
				width,
			),
		];
	}

	/**
	 * The narrow stack: one page at a time under a breadcrumb. The flattened
	 * catalog it replaces rendered every section and every row into one scroll,
	 * so a 40-column terminal showed six sections' worth of context and no way to
	 * tell which one owned the cursor.
	 */
	private renderNarrow(width: number, bodyHeight: number): string[] {
		const head = [this.breadcrumbLine(width), ...this.filterEditorLines(width)];
		const available = Math.max(1, bodyHeight - head.length);
		if (this.sections().length === 0) return [...head, ...this.emptyFilterLines(width, available)];
		if (this.submenuComponent) return [...head, ...this.renderWorkLane(width, available)];
		// Prose is the first thing a short terminal can spare. Sixteen body rows
		// keep two inspector rows, ten keep one, and anything shorter gives every
		// row to the list; the description stays reachable at wider widths.
		const budget = bodyHeight >= 16 ? 2 : bodyHeight >= 10 ? 1 : 0;
		const context = this.inspectorContext(width);
		const inspector = context ? renderNarrowInspector(pancodeTheme(), context, width, budget) : [];
		const listHeight = Math.max(1, available - inspector.length);
		const list =
			this.listLane() === "sections" ? this.renderSectionsPage(width, listHeight) : this.renderRowsPage(width, listHeight);
		return [...head, ...list, ...inspector];
	}

	private breadcrumbLine(width: number): string {
		const theme = pancodeTheme();
		const sections = this.sections();
		const section = this.currentSection();
		const trail: string[] = ["Settings"];
		if (this.listLane() === "sections" && !this.submenuComponent) trail.push("Sections");
		else if (section) trail.push(section.label);
		if (this.submenuComponent) {
			const item = this.selectedItem();
			if (item) trail.push(item.label);
		}
		const query = this.filterQuery.trim();
		// The page's own size, in the words its position row uses. A bare `1/12` here
		// was the section's index and read as a count of the settings below it.
		const meta =
			query.length > 0
				? `/${query}`
				: this.listLane() === "sections" && !this.submenuComponent
					? `${sections.length} sections`
					: section && !this.submenuComponent
						? this.sectionCount(section)
						: "";
		return titleRow(theme, trail.join(` ${GLYPH.crumb} `), width, meta.length > 0 ? { meta } : {});
	}

	private renderSectionsPage(width: number, height: number): string[] {
		const rows = this.sectionCatalogRows(true);
		const selectedLine = Math.max(
			0,
			rows.findIndex((row) => row.sectionId === this.selectedSectionId),
		);
		if (rows.length <= height) return fitRows(renderSectionLane(pancodeTheme(), rows, width), width, height);
		// A list longer than its rows says how much is below it, the way the rows page does.
		const [start, end] = centeredWindow(rows.length, selectedLine, Math.max(1, height - 1));
		return fitRows(
			[
				...renderSectionLane(pancodeTheme(), rows.slice(start, end), width),
				renderRowsPosition(pancodeTheme(), { start: start + 1, end, total: rows.length, unit: "sections" }, width),
			],
			width,
			height,
		);
	}

	private renderRowsPage(width: number, height: number): string[] {
		const section = this.currentSection();
		if (!section) return fitRows([], width, height);
		return fitRows(this.renderRowsBody(section, width, height, this.listLane() === "rows"), width, height);
	}
}

export interface OpenSettingsOverlayDeps {
	getSettings: () => Readonly<PancodeSettings>;
	providers?: ProvidersContract;
	writeSettings: (next: PancodeSettings, previous?: PancodeSettings) => void;
	/**
	 * Scoped commit for a single edit. When present, the overlay routes session
	 * and global saves through it; when absent it falls back to writeSettings
	 * (every edit goes global). It returns false when a
	 * gate held the change instead of applying it (the yolo acceptance card).
	 */
	commitSetting?: (id: string, next: PancodeSettings, scope: "session" | "project" | "global") => unknown;
	/**
	 * Atomic scoped commit for a multi-leaf edit. When present and no leaf is
	 * yolo-gated, the overlay commits all leaves in one write so a failure on a
	 * later leaf never leaves an earlier leaf persisted.
	 */
	commitSettings?: (
		ids: ReadonlyArray<string>,
		next: PancodeSettings,
		scope: "session" | "project" | "global",
	) => unknown;
	notice?: (level: NotificationLevel, text: string, key?: string) => void;
	onClose: () => void;
	/** Open focused on this section (deep link from `/settings <section>`). */
	section?: SettingsSectionId;
	/** Optional semantic row anchor for command deep links. */
	rowId?: SettingsCenterRowId;
	getFleetHosts?: BuildSettingItemsOptions["getFleetHosts"];
	getRouteBreakers?: BuildSettingItemsOptions["getRouteBreakers"];
	connectConnection?: BuildSettingItemsOptions["connectConnection"];
	getInteropProposals?: BuildSettingItemsOptions["getInteropProposals"];
	/**
	 * Which layer set the effective value at a settings path: a session
	 * override, a project or user file, or the built-in default. Absent leaves
	 * the origin column and the inspector's "from" fact empty.
	 */
	settingOrigin?: (path: string) => SettingValueOrigin;
	/** "Check setup": the host closes settings and runs the doctor. */
	checkSetup?: () => void;
	/** Hands the terminal to an external editor; defaults to stopping and restarting this TUI. */
	suspendTerminal?: <T>(run: () => T) => T;
}

function formatSettingChangeNotice(id: string, value: string, scope: "session" | "project" | "global"): string {
	const scopedRefs = id === "chat.modelPicker.cycleSet" ? parseScopedModelSelection(value) : null;
	const path = settingsPathForRow(id);
	// The notice reads the value the way the row does (`$7.50`, `On`), not as it was typed.
	const displayValue = scopedRefs
		? scopedRefs.length > 0
			? scopedRefs.join(", ")
			: "(empty)"
		: formatSettingsValue(path, value);
	const label = settingControl(path)?.label ?? SETTINGS_COPY[id as keyof typeof SETTINGS_COPY]?.label ?? path;
	return `${label} set to ${displayValue} (${scope === "global" ? "saved globally" : scope === "project" ? "saved for this project" : "this session"})`;
}

export interface SettingsOverlayHandle extends OverlayHandle {
	/**
	 * Re-derive every row from the live effective settings. Called after each
	 * committed edit and on config change events while the overlay is open, so
	 * dependent rows never go stale.
	 */
	refreshRows(): void;
}

/**
 * The file each settings layer reads, home collapsed, resolved once per
 * origin while the overlay is open: the project lookup walks the directory
 * tree, and a render must not.
 */
function settingsFileResolver(cwd: string): (origin: SettingValueOrigin) => string | null {
	const files = new Map<SettingValueOrigin, string | null>();
	const resolveFile = (origin: SettingValueOrigin): string | null => {
		if (origin === "user") return settingsPath();
		if (origin !== "project" && origin !== "project.local") return null;
		const name = origin === "project" ? "settings.yaml" : "settings.local.yaml";
		return join(pancodeProjectRoot(cwd, "settings.yaml", "settings.local.yaml"), ".pancode", name);
	};
	return (origin) => {
		if (!files.has(origin)) {
			const file = resolveFile(origin);
			files.set(origin, file === null ? null : collapseHomePath(file));
		}
		return files.get(origin) ?? null;
	};
}

export function openSettingsOverlay(tui: TUI, deps: OpenSettingsOverlayDeps): SettingsOverlayHandle {
	let wizard: OverlayHandle | null = null;
	const launchWizard = (connectionId?: string, byUrl = false): void => {
		const connection = connectionId
			? deps.getSettings().connections.find((entry) => entry.id === connectionId)
			: undefined;
		if (connectionId && !connection) return;
		wizard?.hide();
		const options: ConnectionWizardOptions = connection
			? { mode: "edit", connection: structuredClone(connection) }
			: byUrl
				? { mode: "url" }
				: { mode: "add" };
		wizard = openConnectionWizard(tui, options, () => {
			wizard = null;
			refreshRows();
			// A connection just added reads `? unknown` until probed, which the wizard already showed was reachable.
			void deps.providers?.probeAllLive().then(refreshRows, () => {
				// The health cell stays unknown, which is what a failed probe of the probe itself means.
			});
		});
	};
	// A connection removed from user settings takes the key it owned, as `pancode connections remove` does;
	// after it is gone no command can name that key.
	const removedConnectionCredential = (plan: SettingsChangePlan): string | null => {
		const auth = deps.providers?.auth;
		if (!auth || !plan.rowId.startsWith("connections.") || plan.selectedValue !== "remove") return null;
		const connectionId = plan.rowId.slice("connections.".length);
		const removed = plan.original.connections.find((connection) => connection.id === connectionId);
		const remaining = deps.getSettings().connections;
		if (!removed || remaining.some((connection) => connection.id === connectionId)) return null;
		return applyConnectionCredentialPlan(
			planConnectionCredentialRemoval(removed as ConnectionDescriptor, remaining, getRuntimeRegistry().list()),
			{
				isStored: (key) => auth.getStored(key) !== null,
				remove: (key) => auth.remove(key),
				damageReason: () => auth.damageReason(),
			},
		);
	};
	const connectionOperations = new Map<string, { operation: "connect" | "probe"; token: object }>();
	const buildOptions: BuildSettingItemsOptions = {
		getSettings: deps.getSettings,
		onFleetSettingsChanged: (saved) => {
			const next = structuredClone(deps.getSettings()) as PancodeSettings;
			next.fleet.hosts = saved.fleet.hosts;
			if (deps.commitSetting) deps.commitSetting("fleet.hosts", next, "global");
			else deps.writeSettings(next);
		},
		editConnection: (connectionId) => launchWizard(connectionId),
		requestRefresh: () => refreshRows(),
		getConnectionOperation: (connectionId) => {
			const keyboardOwningOperation = connectionOperations.entries().next().value;
			return keyboardOwningOperation?.[0] === connectionId ? keyboardOwningOperation[1].operation : null;
		},
		onConnectionOperationChange: (connectionId, operation, operationToken) => {
			if (operation) connectionOperations.set(connectionId, { operation, token: operationToken });
			else if (connectionOperations.get(connectionId)?.token === operationToken) connectionOperations.delete(connectionId);
		},
	};
	if (deps.providers) buildOptions.providers = deps.providers;
	if (deps.getFleetHosts) buildOptions.getFleetHosts = deps.getFleetHosts;
	if (deps.getRouteBreakers) buildOptions.getRouteBreakers = deps.getRouteBreakers;
	if (deps.connectConnection) buildOptions.connectConnection = deps.connectConnection;
	if (deps.getInteropProposals) buildOptions.getInteropProposals = deps.getInteropProposals;
	const items = buildSettingItems(deps.getSettings(), buildOptions);
	const center = new SettingsCenter(items, {
		getBodyHeight: () => dockBodyRows(tui),
		getMaxBodyHeight: () => decisionRows(tui),
		getContentWidth: () => Math.max(1, (tui.terminal?.columns ?? 80) - 4),
		onWantBodyRows: (rows) => setDockGrowthFloor(tui, "settings", rows),
		prepareChange: (item, value) =>
			createSettingsChangePlan(deps.getSettings(), item, value, Boolean(deps.commitSetting)),
		shortcuts: listSettingsShortcuts(),
		pinSetting: setSettingPinned,
		...(deps.settingOrigin ? { originFor: (item) => deps.settingOrigin?.(item.configPath) ?? null } : {}),
		settingsFileFor: settingsFileResolver(process.cwd()),
		onApply: (plan, scope) => {
			const hasYoloGatedLeaf = plan.leaves.some(
				(leaf) => leaf.path === "safety.autonomy" || leaf.path === "safety.yoloConfinement",
			);
			if (plan.leaves.length > 1 && deps.commitSettings && !hasYoloGatedLeaf) {
				if (
					deps.commitSettings(
						plan.leaves.map((leaf) => leaf.path),
						plan.proposed as PancodeSettings,
						scope,
					) === false
				) {
					refreshRows();
					return;
				}
			} else if (deps.commitSetting) {
				let held = false;
				for (const leaf of plan.leaves) {
					if (deps.commitSetting(leaf.path, plan.proposed as PancodeSettings, scope) === false) held = true;
				}
				// A held change (turning yolo on waits for its acceptance card, which
				// reports the outcome) is not announced as set (#407).
				if (held) {
					refreshRows();
					return;
				}
			} else deps.writeSettings(plan.proposed as PancodeSettings, plan.original as PancodeSettings);
			// Only a committed edit counts: a canceled or refused one never reaches this line.
			if (isShortcutRow(items.find((entry) => entry.id === plan.rowId)))
				center.setShortcuts(rememberChangedSetting(plan.rowId));
			const credential = scope === "global" ? removedConnectionCredential(plan) : null;
			deps.notice?.(
				"success",
				`${formatSettingChangeNotice(plan.rowId, plan.selectedValue, scope)}${credential ? `; ${credential}` : ""}`,
				`settings:${plan.rowId}`,
			);
			refreshRows();
		},
		onAddConnection: () => launchWizard(),
		onConnectByUrl: () => launchWizard(undefined, true),
		onEditSettingsFile: (file) => {
			editSettingsFile(file, {
				cwd: process.cwd(),
				suspendTerminal:
					deps.suspendTerminal ??
					(<T>(run: () => T): T => {
						try {
							tui.stop();
							return run();
						} finally {
							tui.start();
							tui.requestRender(true);
						}
					}),
				notice: (level, text) => deps.notice?.(level, text, "settings:file"),
			});
			refreshRows();
		},
		...(deps.checkSetup ? { onCheckSetup: deps.checkSetup } : {}),
		onCancel: () => deps.onClose(),
		requestRender: () => tui.requestRender(),
	});
	if (deps.section) {
		const sectionItems =
			buildSettingsSections(items).find((section) => section.id === resolveSettingsArea(deps.section ?? ""))?.items ?? [];
		const rowIndex = deps.rowId ? sectionItems.findIndex((item) => item.id === deps.rowId) : -1;
		center.setSelection(deps.section, rowIndex >= 0 ? rowIndex : 0);
	}
	const refreshRows = (): void => {
		refreshSettingItemsInPlace(items, buildSettingItems(deps.getSettings(), buildOptions));
		center.refreshItems();
		tui.requestRender();
	};
	const handle = showPancodeOverlayFrame(tui, center, {
		// A capturing overlay must own every horizontal cell. Leaving even a
		// two-column compositor margin exposes arbitrary transcript and footer
		// fragments beside the frame, where they read as modal content.
		markerId: "settings",
		size: "full",
		title: "Settings",
		// A submenu's keys and where Esc lands from it both ride this rail.
		footerHint: (innerWidth) => center.railHint(innerWidth),
	});
	return {
		...handle,
		refreshRows,
		hide() {
			setDockGrowthFloor(tui, "settings", null);
			wizard?.hide();
			wizard = null;
			handle.hide();
		},
	};
}
