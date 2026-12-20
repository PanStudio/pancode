// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { tierPolicy, tierRevision } from "../../../core/presentation-tier.js";
import {
	fuzzyFilter,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "../../../engine/tui.js";
import {
	emptyState,
	errorState,
	GLYPH,
	innerDivider,
	listGroupHeader,
	padAnsi,
	pancodeTheme,
	positionRow,
	selectionRow,
} from "../../theme/index.js";
import { skinEpoch } from "../../theme/tokens.js";
import type { ListOverlayItem, RenderedRow } from "../list-overlay-model.js";
import { groupedByBestMatch, NARROW_ROW_WIDTH } from "../list-overlay-model.js";
import { type DetailMemo, detailLines, padLine } from "./detail-pane.js";

/** The share of a row the lead column of a two-column list may take. */
const LEAD_COLUMN_SHARE = 0.4;
/** The focused row in full: a rule, then two rows of lead and text. */
const FOCUS_LINE_ROWS = 3;
/** A list shorter than this keeps every row for the cursor. */
const FOCUS_LINE_MIN_LIST_ROWS = 8;
/** Narrowest text column the focused row's text wraps in beside its lead. */
const FOCUS_LINE_MIN_TEXT = 24;

/** Fewest list rows a stacked detail pane may leave, and fewest rows it needs to be drawn at all. */
export const STACKED_LIST_MIN_ROWS = 3;
/** Most rows the standard tier's key facts of the selection take under a list with no pane. */
const SELECTION_FACT_ROWS = 4;

export interface FilterMemo {
	query: string;
	items: ReadonlyArray<ListOverlayItem>;
}

export interface SelectionReserve {
	key: string;
	rows: number;
}

interface ColumnMeasurement {
	readonly innerWidth: number;
	readonly tier: number;
	readonly epoch: number;
	readonly lead: number;
	readonly meta: number;
	cut: boolean | null;
}

export interface FrameColumnCache {
	lead: number | null;
	meta: number | null;
	cut: boolean | null;
}

export interface RowProjection {
	readonly source: ReadonlyArray<ListOverlayItem>;
	readonly itemsEpoch: number;
	readonly query: string;
	readonly rows: readonly RenderedRow[];
	readonly rowOfItem: Int32Array;
	readonly itemPrefix: Uint32Array;
	readonly hasDynamicCells: boolean;
	readonly hasDynamicMeta: boolean;
	columns: ColumnMeasurement | null;
}

/** The ListOverlayView members row filtering and list rendering read and write. */
export interface ListOverlayRowsState {
	readonly options: {
		readonly exactMatchesOnly?: boolean;
		readonly emptyMessage?: string | (() => string);
		readonly emptyRemedy?: string | (() => string);
		readonly emptyError?: () => string | undefined;
		readonly unit?: string;
	};
	readonly items: ReadonlyArray<ListOverlayItem>;
	readonly itemsEpoch: number;
	readonly filterText: string;
	readonly selectedIndex: number;
	filterMemo: FilterMemo | null;
	rowProjection: RowProjection | null;
	selectionReserve: SelectionReserve;
	listScrollOffset: number;
	listPage: number;
	detailMemo: DetailMemo | null;
	detailPaneVisible(): boolean;
}

export function filteredItems(
	ctx: Pick<ListOverlayRowsState, "filterText" | "items" | "filterMemo" | "options">,
): ReadonlyArray<ListOverlayItem> {
	const query = ctx.filterText.trim();
	if (query.length === 0) return ctx.items;
	if (ctx.filterMemo?.query === query) return ctx.filterMemo.items;
	const searchText = (item: ListOverlayItem): string =>
		item.searchGroup === false ? item.label : `${item.label} ${item.group ?? ""}`;
	const ranked = fuzzyFilter([...ctx.items], query, searchText);
	const words = query
		.toLowerCase()
		.split(/[\s/]+/u)
		.filter(Boolean);
	const exact = ctx.options.exactMatchesOnly
		? ranked.filter((item) => {
				const text = searchText(item).toLowerCase();
				return words.every((word) => text.includes(word));
			})
		: [];
	const items = groupedByBestMatch(exact.length > 0 ? exact : ranked);
	ctx.filterMemo = { query, items };
	return items;
}

/**
 * The lead column of a two-column list at this width: the widest lead among
 * the rows that have one, capped so the text column always keeps most of
 * the row. Measured over every filtered row, not the visible window, so the
 * column does not jump while the operator scrolls.
 */
function leadWidth(width: number, items: ReadonlyArray<ListOverlayItem>): number {
	const narrow = width <= NARROW_ROW_WIDTH;
	const cap = Math.max(8, Math.floor(width * LEAD_COLUMN_SHARE));
	let widest = 0;
	for (const item of items) {
		const cells = item.cells;
		if (!cells) continue;
		const full = visibleWidth(cells.lead);
		const short = cells.narrowLead === undefined ? full : visibleWidth(cells.narrowLead);
		widest = Math.max(widest, narrow || full > cap ? short : full);
	}
	return Math.min(widest, cap);
}

/**
 * The meta column of a two-column list: the widest meta among its rows, so
 * every row's text is cut at one edge and the metas read as a column. Like
 * the lead it is measured over every filtered row, so scrolling never moves it.
 */
function metaWidth(items: ReadonlyArray<ListOverlayItem>): number {
	let widest = 0;
	for (const item of items) {
		if (!item.cells) continue;
		const meta = item.meta;
		if (meta !== undefined) widest = Math.max(widest, visibleWidth(meta));
	}
	return widest;
}

/**
 * A row's label. A plain two-column row paints its lead in the option role
 * and its text in the description role; the focused row stays plain so the
 * selection rule paints it whole in the accent, which is how every other
 * list marks the cursor.
 */
function rowLabel(item: ListOverlayItem, focused: boolean, width: number, leadWidth: number): string {
	const cells = item.cells;
	if (!cells) return item.label;
	const theme = pancodeTheme();
	const narrow = width <= NARROW_ROW_WIDTH;
	// A lead the column would cut takes its short form at any width: a whole
	// `/run <agent> <task>` says more than `/run [--slot <slot>] […`.
	const lead =
		cells.narrowLead !== undefined && (narrow || visibleWidth(cells.lead) > leadWidth) ? cells.narrowLead : cells.lead;
	const fitted = padAnsi(truncateToWidth(lead, leadWidth, GLYPH.ellipsis, false), leadWidth);
	if (focused) return `${fitted}  ${cells.text}`;
	return `${theme.fg("menuOption", fitted)}  ${theme.fg("menuDescription", cells.text)}`;
}

/** Whether the width cuts the lead or the text of enough two-column rows to give the focused one its own line. */
function anyRowCut(width: number, items: ReadonlyArray<ListOverlayItem>, leadWidth: number): boolean {
	const room = width - 2;
	let rows = 0;
	let cut = 0;
	for (const item of items) {
		const cells = item.cells;
		if (!cells) continue;
		rows += 1;
		const lead = cells.narrowLead !== undefined && visibleWidth(cells.lead) > leadWidth ? cells.narrowLead : cells.lead;
		if (visibleWidth(lead) > leadWidth || leadWidth + 2 + visibleWidth(cells.text) > room) cut += 1;
	}
	// A width that cuts one row in a hundred keeps its rows for the list; the detail key reads that one.
	return cut > 0 && cut * 5 >= rows;
}

/**
 * The focused two-column row in full: its lead, then its whole text, wrapped under a quiet rule and held to
 * FOCUS_LINE_ROWS rows. A row the width did not cut is stated too, so the reserved rows never read as empty.
 */
function focusLineRows(width: number, focused: ListOverlayItem | undefined): string[] {
	const theme = pancodeTheme();
	const cells = focused?.cells;
	const rows: string[] = [padLine(`  ${innerDivider(theme, Math.max(1, width - 4))}`, width)];
	// The short lead is whole where it exists; the text is what the row cut, so it gets the rows.
	const lead = cells?.narrowLead ?? cells?.lead ?? "";
	const room = Math.max(1, width - 4);
	const textColumn = visibleWidth(lead) + 2;
	// The text wraps under its own column, as a table cell does; a lead too wide to leave the text a
	// readable column takes the first row alone and the text starts under it.
	let wrapped: string[] = [];
	if (cells && room - textColumn >= FOCUS_LINE_MIN_TEXT) {
		const text = wrapTextWithAnsi(theme.fg("menuDescription", cells.text), room - textColumn);
		wrapped = text.map((row, index) =>
			index === 0 ? `${theme.fg("menuOption", lead)}  ${row}` : `${" ".repeat(textColumn)}${row}`,
		);
	} else if (cells) {
		const fittedLead =
			visibleWidth(lead) <= room
				? theme.fg("menuOption", lead)
				: theme.fg("menuOption", truncateToWidth(lead, room, GLYPH.ellipsis, false));
		wrapped = [fittedLead, ...wrapTextWithAnsi(theme.fg("menuDescription", cells.text), room)];
	}
	for (let index = 0; index < FOCUS_LINE_ROWS - 1; index += 1) {
		const row = wrapped[index] ?? "";
		const cut = index === FOCUS_LINE_ROWS - 2 && wrapped.length > FOCUS_LINE_ROWS - 1;
		rows.push(
			padLine(
				`  ${cut ? truncateToWidth(row, Math.max(1, width - 4 - visibleWidth(GLYPH.ellipsis)), "", false) + GLYPH.ellipsis : row}`,
				width,
			),
		);
	}
	return rows;
}

/**
 * The selection as the tier states it under a list with no pane: one status row at compact, its key facts at
 * standard and detailed. A row with nothing to say about itself has no block.
 */
function selectionBlock(
	ctx: Pick<ListOverlayRowsState, "detailMemo">,
	width: number,
	item: ListOverlayItem | undefined,
): string[] {
	if (item === undefined) return [];
	const room = Math.max(1, width - 2);
	let rows: string[];
	if (tierPolicy().pickerDetail === "status") {
		const row = item.summary?.(room) ?? item.facts?.(room)[0] ?? derivedFacts(ctx, room, item)[0];
		rows = row === undefined ? [] : [row];
	} else {
		rows = (item.facts?.(room) ?? derivedFacts(ctx, room, item)).slice(0, SELECTION_FACT_ROWS);
	}
	return rows.map((row) => padLine(`  ${row}`, width));
}

/** The first detail rows after the title, which the list row already states. */
function derivedFacts(ctx: Pick<ListOverlayRowsState, "detailMemo">, width: number, item: ListOverlayItem): string[] {
	if (!item.detail) return [];
	const rows = detailLines(ctx, width, item).filter((line) => stripTerminalSequences(line).trim().length > 0);
	return (rows.length > 1 ? rows.slice(1) : rows).slice(0, SELECTION_FACT_ROWS);
}

/** The selection block padded to the rows this width and tier reserve, so the list window holds still. */
function reservedSelectionBlock(
	ctx: Pick<ListOverlayRowsState, "selectedIndex" | "itemsEpoch" | "filterText" | "selectionReserve" | "detailMemo">,
	width: number,
	items: ReadonlyArray<ListOverlayItem>,
): string[] {
	const rows = selectionBlock(ctx, width, items[ctx.selectedIndex]);
	const key = `${width}|${tierRevision()}|${ctx.itemsEpoch}|${ctx.filterText}`;
	if (ctx.selectionReserve.key !== key) ctx.selectionReserve = { key, rows: 0 };
	ctx.selectionReserve.rows = Math.max(ctx.selectionReserve.rows, rows.length);
	while (rows.length < ctx.selectionReserve.rows) rows.push(" ".repeat(width));
	return rows;
}

function hasAccessorProperty(obj: object, prop: string): boolean {
	let current: object | null = obj;
	while (current !== null && current !== Object.prototype) {
		const desc = Object.getOwnPropertyDescriptor(current, prop);
		if (desc !== undefined) return typeof desc.get === "function";
		current = Object.getPrototypeOf(current) as object | null;
	}
	return false;
}

/** Fallback row builder preserving legacy indexOf-last semantics when duplicate item references appear. */
function buildRowsWithDuplicateFallback(source: ReadonlyArray<ListOverlayItem>): RenderedRow[] {
	const uniqueGroups: string[] = [];
	const seenGroups = new Set<string>();
	const grouped = new Map<string | undefined, ListOverlayItem[]>();
	const indexOf = new Map<ListOverlayItem, number>();
	for (let index = 0; index < source.length; index += 1) {
		const item = source[index];
		if (item === undefined) continue;
		indexOf.set(item, index);
		const g = item.group;
		if (g && !seenGroups.has(g)) {
			seenGroups.add(g);
			uniqueGroups.push(g);
		}
		let bucket = grouped.get(g);
		if (bucket === undefined) {
			bucket = [];
			grouped.set(g, bucket);
		}
		bucket.push(item);
	}
	const renderedRows: RenderedRow[] = [];
	const ungrouped = grouped.get(undefined);
	if (ungrouped !== undefined) {
		for (const item of ungrouped) {
			renderedRows.push({ type: "item", item, itemIndex: indexOf.get(item) ?? -1 });
		}
	}
	for (const group of uniqueGroups) {
		const bucket = grouped.get(group);
		if (bucket !== undefined) {
			renderedRows.push({ type: "group", groupName: group });
			for (const item of bucket) {
				renderedRows.push({ type: "item", item, itemIndex: indexOf.get(item) ?? -1 });
			}
		}
	}
	return renderedRows;
}

/**
 * Grouped list rows, item-to-row lookup and selectable-row prefix counts for the current filtered list,
 * cached on the view until the filtered identity, items epoch or query changes.
 */
export function rowProjectionFor(
	ctx: Pick<ListOverlayRowsState, "filterText" | "itemsEpoch" | "rowProjection">,
	source: ReadonlyArray<ListOverlayItem>,
): RowProjection {
	const query = ctx.filterText.trim();
	const existing = ctx.rowProjection;
	if (
		existing !== null &&
		existing.source === source &&
		existing.itemsEpoch === ctx.itemsEpoch &&
		existing.query === query
	) {
		return existing;
	}
	const ungrouped: Array<{ item: ListOverlayItem; index: number }> = [];
	const grouped = new Map<string, Array<{ item: ListOverlayItem; index: number }>>();
	const seenItems = new Set<ListOverlayItem>();
	let hasDuplicates = false;
	let hasDynamicMeta = false;
	let hasDynamicCells = false;
	for (let index = 0; index < source.length; index += 1) {
		const item = source[index];
		if (item === undefined) continue;
		if (!hasDuplicates) {
			if (seenItems.has(item)) hasDuplicates = true;
			else seenItems.add(item);
		}
		if (!hasDynamicMeta && hasAccessorProperty(item, "meta")) hasDynamicMeta = true;
		if (!hasDynamicCells) {
			if (hasAccessorProperty(item, "cells")) {
				hasDynamicCells = true;
			} else if (item.cells !== undefined) {
				if (
					hasAccessorProperty(item.cells, "lead") ||
					hasAccessorProperty(item.cells, "narrowLead") ||
					hasAccessorProperty(item.cells, "text")
				) {
					hasDynamicCells = true;
				}
			}
		}
		const group = item.group;
		if (group === undefined) {
			ungrouped.push({ item, index });
		} else if (group.length > 0) {
			let bucket = grouped.get(group);
			if (bucket === undefined) {
				bucket = [];
				grouped.set(group, bucket);
			}
			bucket.push({ item, index });
		}
	}
	let rows: RenderedRow[];
	if (hasDuplicates) {
		rows = buildRowsWithDuplicateFallback(source);
	} else {
		rows = [];
		for (const entry of ungrouped) {
			rows.push({ type: "item", item: entry.item, itemIndex: entry.index });
		}
		for (const [groupName, bucket] of grouped) {
			rows.push({ type: "group", groupName });
			for (const entry of bucket) {
				rows.push({ type: "item", item: entry.item, itemIndex: entry.index });
			}
		}
	}
	const rowOfItem = new Int32Array(source.length);
	rowOfItem.fill(-1);
	const itemPrefix = new Uint32Array(rows.length + 1);
	let selectable = 0;
	for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
		itemPrefix[rowIndex] = selectable;
		const row = rows[rowIndex];
		if (row?.type === "item") {
			selectable += 1;
			const itemIndex = row.itemIndex;
			if (itemIndex !== undefined && itemIndex >= 0 && itemIndex < rowOfItem.length && rowOfItem[itemIndex] === -1) {
				rowOfItem[itemIndex] = rowIndex;
			}
		}
	}
	itemPrefix[rows.length] = selectable;
	const projection: RowProjection = {
		source,
		itemsEpoch: ctx.itemsEpoch,
		query,
		rows,
		rowOfItem,
		itemPrefix,
		hasDynamicCells,
		hasDynamicMeta,
		columns: null,
	};
	ctx.rowProjection = projection;
	return projection;
}

function resolveColumns(
	projection: RowProjection,
	innerWidth: number,
	frameColumns: Map<number, FrameColumnCache> | undefined,
): { lead: number; metaColumn: number; isCut: () => boolean } {
	const items = projection.source;
	const tier = tierRevision();
	const epoch = skinEpoch();
	const dynamicMeta = projection.hasDynamicMeta || projection.hasDynamicCells;
	let cols = projection.columns;
	if (cols === null || cols.innerWidth !== innerWidth || cols.tier !== tier || cols.epoch !== epoch) {
		cols = {
			innerWidth,
			tier,
			epoch,
			lead: projection.hasDynamicCells ? -1 : leadWidth(innerWidth, items),
			meta: dynamicMeta ? -1 : metaWidth(items),
			cut: null,
		};
		projection.columns = cols;
	}
	if (!dynamicMeta) {
		const settled = cols;
		return {
			lead: settled.lead,
			metaColumn: settled.meta,
			isCut: () => {
				if (settled.cut === null) settled.cut = anyRowCut(innerWidth, items, settled.lead);
				return settled.cut;
			},
		};
	}
	let frameEntry = frameColumns?.get(innerWidth);
	if (frameEntry === undefined) {
		frameEntry = { lead: null, meta: null, cut: null };
		frameColumns?.set(innerWidth, frameEntry);
	}
	let lead: number;
	if (projection.hasDynamicCells) {
		if (frameEntry.lead === null) frameEntry.lead = leadWidth(innerWidth, items);
		lead = frameEntry.lead;
	} else {
		lead = cols.lead;
	}
	if (frameEntry.meta === null) frameEntry.meta = metaWidth(items);
	const metaColumn = frameEntry.meta;
	const settled = cols;
	const frameBox = frameEntry;
	return {
		lead,
		metaColumn,
		isCut: () => {
			if (projection.hasDynamicCells) {
				if (frameBox.cut === null) frameBox.cut = anyRowCut(innerWidth, items, lead);
				return frameBox.cut;
			}
			if (settled.cut === null) settled.cut = anyRowCut(innerWidth, items, lead);
			return settled.cut;
		},
	};
}

export function renderList(
	ctx: ListOverlayRowsState,
	width: number,
	listMaxLines: number,
	filteredItems: ReadonlyArray<ListOverlayItem>,
	projection: RowProjection,
	focusLine = false,
	frameColumns?: Map<number, FrameColumnCache>,
): string[] {
	const lines: string[] = [];
	const allItems = ctx.items;

	if (filteredItems.length === 0) {
		// A list with nothing in it and a filter that matched nothing are
		// different states. Only the first one is the caller's empty state, and
		// it wraps rather than truncating so a remedy survives a narrow pane.
		const empty = typeof ctx.options.emptyMessage === "function" ? ctx.options.emptyMessage() : ctx.options.emptyMessage;
		const remedy = typeof ctx.options.emptyRemedy === "function" ? ctx.options.emptyRemedy() : ctx.options.emptyRemedy;
		const noMatch = allItems.length > 0;
		const error = noMatch ? undefined : ctx.options.emptyError?.();
		const text = noMatch ? "No matches found" : (empty ?? "No matches found");
		// A read that failed is not an empty hub. It says what failed, and
		// the remedy beneath it is the key that reads again.
		const rows =
			error !== undefined
				? errorState(pancodeTheme(), error, Math.max(1, width - 2), { detail: remedy ?? "" })
				: emptyState(pancodeTheme(), text, Math.max(1, width - 2), {
						remedy: noMatch ? "Esc clears the filter" : (remedy ?? ""),
					});
		// Keys sit below these rows and the frame cuts from the bottom, so the
		// message gives up its tail before a key goes off screen.
		const kept = rows.slice(0, Math.max(1, listMaxLines));
		for (const [index, wrapped] of kept.entries()) {
			const cut = index === kept.length - 1 && kept.length < rows.length;
			lines.push(padLine(`  ${wrapped}${cut ? ` ${GLYPH.ellipsis}` : ""}`, width));
		}
	} else {
		const renderedRows = projection.rows;
		const innerWidth = width - 2;
		const { lead, metaColumn, isCut } = resolveColumns(projection, innerWidth, frameColumns);
		// With no detail pane, a two-column row the width cuts is stated whole under the list for the focused
		// row. The rows are reserved whenever any row is cut, so moving the cursor never resizes the window.
		let focus =
			focusLine && listMaxLines >= FOCUS_LINE_MIN_LIST_ROWS && isCut()
				? focusLineRows(width, filteredItems[ctx.selectedIndex])
				: [];
		// With no pane the tier states the selection under the list, whether or not the width cut its text: the focus
		// line restates the row, the block says what the row leaves out.
		const block = focusLine ? reservedSelectionBlock(ctx, width, filteredItems) : [];
		const windowFor = (blockRows: number): { scrollRows: number; itemRows: number } => {
			const room = listMaxLines - focus.length - blockRows;
			const scroll = renderedRows.length > room && listMaxLines > 1 ? 1 : 0;
			return { scrollRows: scroll, itemRows: room - scroll };
		};
		// Before the list falls under the rows a cursor needs, the focus line gives way, then the block, last row first.
		const listFloor = Math.min(STACKED_LIST_MIN_ROWS, renderedRows.length);
		if (focus.length > 0 && windowFor(block.length).itemRows < listFloor) focus = [];
		let blockRows = block.length;
		while (blockRows > 0 && windowFor(blockRows).itemRows < listFloor) blockRows -= 1;
		const scrollRows = windowFor(blockRows).scrollRows;
		const itemRows = Math.max(1, windowFor(blockRows).itemRows);
		const selectedRowIndex = projection.rowOfItem[ctx.selectedIndex] ?? -1;

		if (selectedRowIndex !== -1) {
			if (selectedRowIndex < ctx.listScrollOffset) {
				ctx.listScrollOffset = selectedRowIndex;
			} else if (selectedRowIndex >= ctx.listScrollOffset + itemRows) {
				ctx.listScrollOffset = selectedRowIndex - itemRows + 1;
			}
		}

		ctx.listScrollOffset = Math.max(0, Math.min(ctx.listScrollOffset, renderedRows.length - itemRows));
		ctx.listPage = Math.max(1, itemRows);

		const lo = ctx.listScrollOffset;
		const hi = Math.min(renderedRows.length, lo + itemRows);

		for (let rowIndex = lo; rowIndex < hi; rowIndex += 1) {
			const row = renderedRows[rowIndex];
			if (row === undefined) continue;
			if (row.type === "group") {
				lines.push(padLine(listGroupHeader(pancodeTheme(), row.groupName ?? "", width), width));
			} else {
				const item = row.item;
				if (!item) {
					continue;
				}
				const isSelected = row.itemIndex === ctx.selectedIndex;
				// Read once: a row's meta may be a getter that composes its chips.
				const meta = item.meta;
				// The name comes first at every width. Metadata used to take whatever
				// it wanted, so at 48 columns a row of origin, scope and state left
				// the package name as a single ellipsis: a list of rows nobody could
				// identify. `selectionRow` keeps the label at least half the row and
				// compacts the metadata into what is left, for every list alike.
				lines.push(
					...selectionRow(pancodeTheme(), {
						focused: isSelected,
						label: rowLabel(item, isSelected, innerWidth, lead),
						...(meta !== undefined && meta.length > 0 ? { meta } : {}),
						...(item.cells !== undefined && metaColumn > 0 ? { metaWidth: metaColumn } : {}),
						width,
					}),
				);
			}
		}

		lines.push(...focus);
		if (scrollRows > 0) {
			// The position counts the rows a reader can select; a group header slides
			// with the window but is not one of them. The unit says what the rows are.
			const prefix = projection.itemPrefix;
			const before = prefix[lo] ?? 0;
			const shown = (prefix[hi] ?? before) - before;
			const total = prefix[renderedRows.length] ?? 0;
			const start = Math.min(before + 1, total);
			lines.push(
				padLine(
					positionRow(
						pancodeTheme(),
						{
							start,
							end: Math.max(start, before + shown),
							total,
							...(ctx.options.unit !== undefined ? { unit: ctx.options.unit } : {}),
							...(ctx.detailPaneVisible() ? {} : { keys: ["PgUp/PgDn page"] }),
						},
						width,
					),
					width,
				),
			);
		}
		lines.push(...block.slice(0, blockRows));
	}

	return lines;
}
