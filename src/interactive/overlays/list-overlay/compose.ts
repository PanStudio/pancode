// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { tierPolicy, tierRevision } from "../../../core/presentation-tier.js";
import { type Input, stripTerminalSequences, truncateToWidth, visibleWidth } from "../../../engine/tui.js";
import type { HintEntry } from "../../overlay-frame.js";
import { dotSep, fitUnits, fitUnitsKept, GLYPH, keyCap, pancodeTheme, rule } from "../../theme/index.js";
import { skinEpoch } from "../../theme/tokens.js";
import type { ListOverlayTab } from "../list-overlay-model.js";
import { type ListOverlayDetailState, padLine, renderDetail } from "./detail-pane.js";
import { droppedKeys, hintEntries, keyRows, type ListOverlayHintState } from "./hints.js";
import {
	type FrameColumnCache,
	filteredItems,
	type ListOverlayRowsState,
	renderList,
	rowProjectionFor,
	STACKED_LIST_MIN_ROWS,
} from "./rows.js";

/** Fewest rows a stacked detail pane needs to be drawn at all. */
const STACKED_DETAIL_MIN_ROWS = 2;

export interface RenderMemo {
	key: string;
	lines: string[];
	readonly dynamic: boolean;
	readonly state: LayoutSnapshot | null;
}

/** The ListOverlayView members frame composition reads and writes. */
interface ListOverlayComposeState extends ListOverlayDetailState, ListOverlayRowsState, ListOverlayHintState {
	readonly options: ListOverlayRowsState["options"] &
		ListOverlayHintState["options"] & {
			readonly tabs?: ReadonlyArray<ListOverlayTab>;
			readonly layout?: "stack" | "split";
			readonly status?: (width: number) => string | undefined;
			readonly filterPlaceholder?: string;
		};
	readonly viewportRows: number;
	readonly showDetail: boolean;
	readonly paneDismissed: boolean;
	readonly takeoverAllowed: boolean;
	readonly paintEpoch: number;
	readonly inputEpoch: number;
	readonly activeTabId: string;
	readonly tabCounts: ReadonlyMap<string, number>;
	readonly input: Input;
	detailKeyPending: boolean;
	detailPaneDrawn: boolean;
	detailPaneSplit: boolean;
	detailTakeover: boolean;
	renderMemo: RenderMemo | null;
	selectIndex(index: number): void;
}

function fitCompactActiveTab(label: string, count: number, position: number, total: number, width: number): string {
	const safeWidth = Math.max(1, width);
	const lead = `${GLYPH.cursor} `;
	const countText = String(count);
	const posText = `${position}/${total}`;
	const full = `${lead}${label} ${countText} ${GLYPH.sep} ${posText} ${GLYPH.leftRight}`;
	if (visibleWidth(full) <= safeWidth) return full;
	const labelWidth = visibleWidth(label);
	const ellipsisWidth = visibleWidth(GLYPH.ellipsis);
	const ellipsis = ellipsisWidth <= safeWidth ? GLYPH.ellipsis : "";
	const minLabel = labelWidth === 0 ? 0 : Math.min(labelWidth, ellipsisWidth + 1);
	const leadWidth = visibleWidth(lead);
	const suffixes = [
		` ${countText} ${GLYPH.sep} ${posText} ${GLYPH.leftRight}`,
		` ${countText} ${GLYPH.sep} ${posText}`,
		` ${countText} ${posText}`,
		` ${posText}`,
	];
	for (const suffix of suffixes) {
		const fixedWidth = leadWidth + visibleWidth(suffix);
		const room = safeWidth - fixedWidth;
		if (room >= minLabel) {
			const fitted = labelWidth <= room ? label : truncateToWidth(label, room, ellipsis, false);
			return `${lead}${fitted}${suffix}`;
		}
	}
	const minimal = `${lead}${posText}`;
	return visibleWidth(minimal) <= safeWidth ? minimal : truncateToWidth(minimal, safeWidth, ellipsis, false);
}

/** The tab bar: every tab with its count, the active one in the accent token. */
function renderTabBar(
	ctx: Pick<ListOverlayComposeState, "options" | "tabCounts" | "activeTabId" | "activeTab">,
	width: number,
): string[] {
	const tabs = ctx.options.tabs;
	if (!tabs || tabs.length === 0) return [];
	const theme = pancodeTheme();
	const parts = tabs.map((tab) => {
		const text = `${tab.label} ${ctx.tabCounts.get(tab.id) ?? 0}`;
		return tab.id === ctx.activeTabId
			? theme.style("selectedOption", `${GLYPH.cursor} ${text}`, { bold: true })
			: theme.fg("menuOption", `  ${text}`);
	});
	const full = parts.join(theme.fg("border", ` ${GLYPH.rail} `));
	if (visibleWidth(full) > width) {
		const active = ctx.activeTab();
		if (active) {
			const position = tabs.findIndex((tab) => tab.id === active.id) + 1;
			const compact = fitCompactActiveTab(active.label, ctx.tabCounts.get(active.id) ?? 0, position, tabs.length, width);
			return [padLine(theme.fg("selectedOption", compact), width)];
		}
	}
	return [padLine(full, width)];
}

interface LayoutSnapshot {
	readonly listScrollOffset: number;
	readonly listPage: number;
	readonly detailScrollOffset: number;
	readonly detailPage: number;
	readonly detailHeadText: string;
	readonly detailPaneDrawn: boolean;
	readonly detailPaneSplit: boolean;
	readonly detailTakeover: boolean;
	readonly selectionReserveKey: string;
	readonly selectionReserveRows: number;
}

function captureLayoutState(ctx: ListOverlayComposeState): LayoutSnapshot {
	return {
		listScrollOffset: ctx.listScrollOffset,
		listPage: ctx.listPage,
		detailScrollOffset: ctx.detailScrollOffset,
		detailPage: ctx.detailPage,
		detailHeadText: ctx.detailHeadText,
		detailPaneDrawn: ctx.detailPaneDrawn,
		detailPaneSplit: ctx.detailPaneSplit,
		detailTakeover: ctx.detailTakeover,
		selectionReserveKey: ctx.selectionReserve.key,
		selectionReserveRows: ctx.selectionReserve.rows,
	};
}

function restoreLayoutState(ctx: ListOverlayComposeState, snap: LayoutSnapshot): void {
	ctx.listScrollOffset = snap.listScrollOffset;
	ctx.listPage = snap.listPage;
	ctx.detailScrollOffset = snap.detailScrollOffset;
	ctx.detailPage = snap.detailPage;
	ctx.detailHeadText = snap.detailHeadText;
	ctx.detailPaneDrawn = snap.detailPaneDrawn;
	ctx.detailPaneSplit = snap.detailPaneSplit;
	ctx.detailTakeover = snap.detailTakeover;
	ctx.selectionReserve = { key: snap.selectionReserveKey, rows: snap.selectionReserveRows };
}

function layoutStatesEqual(a: LayoutSnapshot, b: LayoutSnapshot): boolean {
	return (
		a.listScrollOffset === b.listScrollOffset &&
		a.listPage === b.listPage &&
		a.detailScrollOffset === b.detailScrollOffset &&
		a.detailPage === b.detailPage &&
		a.detailHeadText === b.detailHeadText &&
		a.detailPaneDrawn === b.detailPaneDrawn &&
		a.detailPaneSplit === b.detailPaneSplit &&
		a.detailTakeover === b.detailTakeover &&
		a.selectionReserveKey === b.selectionReserveKey &&
		a.selectionReserveRows === b.selectionReserveRows
	);
}

function linesEqual(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i += 1) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

export function render(ctx: ListOverlayComposeState, width: number): string[] {
	// Any frame has caught up with the presses, a memoized one too.
	ctx.detailKeyPending = false;
	const filtered = filteredItems(ctx);
	const status = ctx.options.status?.(width);

	if (ctx.selectedIndex >= filtered.length) {
		ctx.selectIndex(Math.max(0, filtered.length - 1));
	}

	const selectedItem = filtered[ctx.selectedIndex];
	const hasDetail = !!selectedItem?.detail;
	// The tier decides how much of the selection shows beside the list: compact keeps the list and its status row,
	// standard draws the side pane where it fits, and detailed also stacks the pane when the side one does not fit.
	const pickerDetail = tierPolicy().pickerDetail;
	const isSplit = ctx.options.layout === "split" && width >= 90 && pickerDetail !== "status";
	const paneByTier = pickerDetail === "pane" && !ctx.paneDismissed;
	const currentSkinEpoch = skinEpoch();
	const currentTierRevision = tierRevision();
	const buildMemoKey = (listScroll: number, detailScroll: number): string =>
		[
			currentSkinEpoch,
			currentTierRevision,
			width,
			ctx.viewportRows,
			ctx.railRoom,
			ctx.filterText,
			ctx.selectedIndex,
			ctx.isFilterFocused,
			ctx.showDetail,
			ctx.paneDismissed,
			ctx.takeoverAllowed,
			listScroll,
			detailScroll,
			ctx.paintEpoch,
			ctx.inputEpoch,
			ctx.itemsEpoch,
			ctx.activeTabId,
			status,
		].join("|");
	const initialListScroll = ctx.listScrollOffset;
	const initialDetailScroll = ctx.detailScrollOffset;
	const initialReserveKey = ctx.selectionReserve.key;
	const initialReserveRows = ctx.selectionReserve.rows;
	// Frame memo: identical inputs return the identical array, which lets the
	// overlay frame's childLines identity cache short-circuit the whole frame.
	// Projections with getter-backed meta/cells bypass the early shortcut so
	// live values are re-read every frame, reusing prevMemo.lines by identity
	// only when the recomposed output and scalar state are unchanged.
	const memoKey = buildMemoKey(initialListScroll, initialDetailScroll);
	const prevMemo = ctx.renderMemo;
	if (
		prevMemo !== null &&
		prevMemo.key === memoKey &&
		!prevMemo.dynamic &&
		!(ctx.rowProjection?.hasDynamicMeta || ctx.rowProjection?.hasDynamicCells)
	) {
		return prevMemo.lines;
	}
	const theme = pancodeTheme();

	let tabRows = renderTabBar(ctx, width);
	let statusRows = status !== undefined ? [padLine(status, width)] : [];
	let filterRows: string[] = [];
	if (ctx.options.filterable) {
		ctx.input.focused = ctx.isFilterFocused;
		if (ctx.options.explicitSearch === true && !ctx.isFilterFocused) {
			// Until "/" opens the search a letter is a command of the list, so the line has no caret to type at.
			const line =
				ctx.filterText.length === 0
					? theme.fg("annotation", "  press / to search")
					: theme.base("searchQuery", `> ${ctx.filterText}`);
			filterRows = [truncateToWidth(line, width, GLYPH.ellipsis, false)];
		} else if (ctx.filterText.length === 0 && width > 6) {
			// The prompt and its cursor at their own width, so the words follow the cursor instead of the padding.
			const prompt = ctx.input.render(3).map((line) => theme.base("searchQuery", line))[0] ?? "";
			const placeholder = ctx.options.filterPlaceholder ?? "type to filter";
			filterRows = [truncateToWidth(`${prompt} ${theme.fg("annotation", placeholder)}`, width, GLYPH.ellipsis, false)];
		} else {
			filterRows = ctx.input.render(width).map((line) => theme.base("searchQuery", line));
		}
	}
	// The dock's rows are the budget. When they would leave no row for the
	// cursor, the chrome gives way: an empty, unfocused filter first, then the
	// tab bar, whose tab the title already names, then the status row.
	const bodyRows = Math.max(1, ctx.viewportRows - 2);
	const chromeRows = (): number => tabRows.length + statusRows.length + filterRows.length;
	const filterSheddable = (): boolean => filterRows.length > 0 && ctx.filterText.length === 0 && !ctx.isFilterFocused;
	// A short dock spends no row on an empty, unfocused search line; "/" still opens it.
	if ((bodyRows < 10 || bodyRows - chromeRows() < 1) && filterSheddable()) filterRows = [];
	if (bodyRows - chromeRows() < 1) tabRows = [];
	if (bodyRows - chromeRows() < 1) statusRows = [];

	// Every list is docked now and the dock's rows are the budget, so a list
	// fills them rather than stopping at the twelve rows a floating box kept.
	const projection = rowProjectionFor(ctx, filtered);
	const isDynamic = projection.hasDynamicCells || projection.hasDynamicMeta;
	const frameColumns = isDynamic ? new Map<number, FrameColumnCache>() : undefined;
	const paneWanted = hasDetail && (isSplit || ctx.showDetail || paneByTier);

	interface Layout {
		lines: string[];
		headText: string;
		drawn: boolean;
		/** The pane took the body over; no list row is on screen. */
		takeover: boolean;
		/** Rows the pane got, position row included; 0 when it is not drawn. */
		paneRows: number;
	}
	interface Composition {
		chrome: string[];
		final: Layout;
		/** Keys the cap left no room for; they sit behind the dim marker, or nowhere when no row was spared. */
		overflow: number;
	}
	// One composition of the body under one chrome and one assumption about
	// whether the pane is drawn. The hints read that assumption, so the key
	// rows and the Tab verb describe the frame they sit in.
	const compose = (assumeDrawn: boolean): Composition => {
		const chrome = [...tabRows, ...statusRows, ...filterRows];
		const chromeText = stripTerminalSequences(chrome.join("\n"));
		const availableRows = Math.max(1, bodyRows - chrome.length);
		ctx.detailPaneDrawn = assumeDrawn;
		ctx.detailPaneSplit = isSplit && hasDetail && assumeDrawn;
		const { entries, esc } = hintEntries(ctx);
		let overflow = 0;

		const layout = (keyLines: ReadonlyArray<string>): Layout => {
			const avail = Math.max(1, availableRows - keyLines.length);
			const lines: string[] = [];
			if (isSplit && hasDetail) {
				// A space either side of the divider, so a right-aligned row state and the
				// pane's first word never touch the rule between them.
				const detailWidth = Math.max(32, Math.floor(width * 0.45)) - 1;
				const listWidth = width - detailWidth - 3;
				const listLines = renderList(ctx, listWidth, avail, filtered, projection, false, frameColumns);
				const detailLines = renderDetail(ctx, detailWidth, avail, selectedItem);
				const rows = Math.min(avail, Math.max(listLines.length, detailLines.length));
				const separator = theme.fg("border", GLYPH.rail);
				for (let i = 0; i < rows; i++) {
					lines.push(`${listLines[i] ?? " ".repeat(listWidth)} ${separator} ${detailLines[i] ?? " ".repeat(detailWidth)}`);
				}
				lines.push(...keyLines);
				return { lines, headText: ctx.detailHeadText, drawn: true, takeover: false, paneRows: rows };
			}
			if (paneWanted) {
				// A stacked pane takes at most half the rows, or more when the list is
				// shorter than its half, and only what its own lines need; the list
				// keeps three rows so the cursor can move. When even two pane rows
				// cannot be stacked under three list rows, the pane takes the body
				// over instead, titled by the row it describes, so the detail key is
				// never dead while two rows exist, and Tab brings the list back.
				const listFloor = Math.min(STACKED_LIST_MIN_ROWS, avail);
				const listShare = Math.max(listFloor, Math.min(projection.rows.length, Math.floor((avail - 1) / 2)));
				const detailCeiling = avail - 1 - listShare;
				if (detailCeiling >= STACKED_DETAIL_MIN_ROWS) {
					const detailLines = renderDetail(ctx, width, detailCeiling, selectedItem);
					const listMaxLines = Math.max(listFloor, avail - 1 - detailLines.length);
					lines.push(...renderList(ctx, width, listMaxLines, filtered, projection, false, frameColumns));
					lines.push(...keyLines);
					lines.push(rule(theme, width));
					lines.push(...detailLines);
					return {
						lines,
						headText: ctx.detailHeadText,
						drawn: true,
						takeover: false,
						paneRows: detailLines.length,
					};
				}
				if (avail >= STACKED_DETAIL_MIN_ROWS && ctx.takeoverAllowed) {
					lines.push(...keyLines);
					const detailLines = renderDetail(ctx, width, avail, selectedItem);
					lines.push(...detailLines);
					return { lines, headText: ctx.detailHeadText, drawn: true, takeover: true, paneRows: detailLines.length };
				}
			}
			ctx.detailHeadText = "";
			lines.push(...renderList(ctx, width, avail, filtered, projection, true, frameColumns));
			lines.push(...keyLines);
			return { lines, headText: "", drawn: false, takeover: false, paneRows: 0 };
		};

		// The key rows depend on what the pinned pane head shows, and the pane's
		// height on how many key rows there are; one pass with every dropped key
		// finds the head, the second lays out with the keys the head leaves. Keys
		// leave the cursor its row, or a wanted pane its two, and take at most half
		// of eight rows or more and a third of fewer; past that, the rows they do get are whole
		// and the last one is fitted, with the dim marker for what it still holds.
		// The overflow counts keys, not rows: shedding a chrome row that moved
		// one key into the rows and bought a row for three others read as no
		// gain by rows, and the frame kept a tab bar over every key it hid.
		const cap = (dropped: ReadonlyArray<HintEntry>): string[] => {
			const rows = keyRows(width, dropped);
			// A pane that may take the body over keeps its two rows from the keys; a
			// pane that only stacks is already behind the list's three.
			const reserve = paneWanted && !isSplit && ctx.takeoverAllowed ? STACKED_DETAIL_MIN_ROWS : 1;
			// Under eight rows the keys take a third: four rows of legend over a single item at 40x15 left a
			// list nobody could scan, and the keys past the marker still work and are listed in /help.
			const most =
				availableRows >= 8
					? Math.floor(availableRows / 2)
					: Math.max(0, Math.min(Math.max(1, Math.floor(availableRows / 3)), availableRows - reserve));
			if (rows.length <= most) return rows;
			overflow = dropped.length;
			// No row to spare: the keys the rail dropped are off screen.
			if (most < 1 || dropped.length === 0) return [];
			const separator = dotSep(theme);
			let rest = dropped.map(
				(entry) => `${keyCap(theme, entry.key)} ${theme.fg("menuDescription", entry.short ?? entry.verb)}`,
			);
			const kept: string[] = [];
			while (kept.length < most - 1 && rest.length > 0) {
				let take = rest.length;
				while (take > 1 && visibleWidth(rest.slice(0, take).join(separator)) > width) take -= 1;
				kept.push(padLine(rest.slice(0, take).join(separator), width));
				rest = rest.slice(take);
				overflow -= take;
			}
			if (rest.length > 0) {
				kept.push(padLine(fitUnits(theme, "", rest, width), width));
				overflow -= fitUnitsKept(theme, "", rest, width);
			}
			return kept;
		};
		ctx.listScrollOffset = initialListScroll;
		ctx.detailScrollOffset = initialDetailScroll;
		ctx.selectionReserve = { key: initialReserveKey, rows: initialReserveRows };
		const first = layout(cap(droppedKeys(ctx, entries, esc, chromeText)));
		ctx.listScrollOffset = initialListScroll;
		ctx.detailScrollOffset = initialDetailScroll;
		ctx.selectionReserve = { key: initialReserveKey, rows: initialReserveRows };
		overflow = 0;
		const final = layout(cap(droppedKeys(ctx, entries, esc, `${chromeText}\n${first.headText}`)));
		return { chrome, final, overflow };
	};

	// The chrome gives way a second time when it would buy the operator a
	// key or the pane: an empty, unfocused filter row is shed when the key
	// rows are cut or a stacked pane is down to a row or two of facts, since
	// `/` is in the keys and a pane that pages one row at a time reads
	// nothing; the tab bar, whose ←→ then moves into the keys, goes next for
	// the same reasons, and the status row last, when the pane still cannot
	// get its two rows or a key is still behind the marker, since its own
	// keys then move into the rows. A row is shed only if the frame without
	// it is better: fewer keys behind the marker, a pane that now draws, or
	// a thin pane that grew. Otherwise it stays, because what it said is not
	// elsewhere.
	let composed = compose(paneWanted);
	const thin = (): boolean =>
		paneWanted && (!composed.final.drawn || composed.final.paneRows < STACKED_DETAIL_MIN_ROWS + 2);
	const wantsRoom = (): boolean => composed.overflow > 0 || thin();
	const better = (next: Composition, prev: Composition): boolean =>
		next.overflow < prev.overflow ||
		(paneWanted && !prev.final.drawn && next.final.drawn) ||
		(paneWanted &&
			prev.final.drawn &&
			prev.final.paneRows < STACKED_DETAIL_MIN_ROWS + 2 &&
			next.final.paneRows > prev.final.paneRows &&
			next.overflow <= prev.overflow);
	const tryShed = (assumeDrawn: boolean, shed: () => void, restore: () => void): void => {
		const accepted = captureLayoutState(ctx);
		shed();
		const next = compose(assumeDrawn);
		if (better(next, composed)) composed = next;
		else {
			restore();
			restoreLayoutState(ctx, accepted);
		}
	};
	const shedForRoom = (assumeDrawn: boolean): void => {
		if (wantsRoom() && filterSheddable()) {
			const kept = filterRows;
			tryShed(
				assumeDrawn,
				() => {
					filterRows = [];
				},
				() => {
					filterRows = kept;
				},
			);
		}
		if (wantsRoom() && tabRows.length > 0) {
			const kept = tabRows;
			tryShed(
				assumeDrawn,
				() => {
					tabRows = [];
				},
				() => {
					tabRows = kept;
				},
			);
		}
		if (((paneWanted && !isSplit && !composed.final.drawn) || composed.overflow > 0) && statusRows.length > 0) {
			const kept = statusRows;
			tryShed(
				assumeDrawn,
				() => {
					statusRows = [];
				},
				() => {
					statusRows = kept;
				},
			);
		}
	};
	// The hints assumed the pane state; when the layout decided otherwise the
	// frame is composed again under the real one, so the Tab verb and the key
	// rows never describe a pane that is not there, and the key that brings
	// the rows back outranks the rest while the pane has the body to itself.
	const settle = (): void => {
		for (
			let pass = 0;
			pass < 2 && (composed.final.drawn !== ctx.detailPaneDrawn || composed.final.takeover !== ctx.detailTakeover);
			pass += 1
		) {
			ctx.detailTakeover = composed.final.takeover;
			composed = compose(composed.final.drawn);
		}
	};
	shedForRoom(paneWanted);
	settle();
	// The settled state changes which keys the rail keeps: without a pane a
	// row's own keys outrank the navigation reminders, so the body gets a
	// different set, and one that needs a row the first pass never asked
	// for ended behind the dim marker. The chrome is offered once more
	// under the hints the frame will actually carry.
	shedForRoom(composed.final.drawn);
	settle();
	ctx.detailTakeover = composed.final.takeover;
	ctx.detailPaneDrawn = composed.final.drawn;
	ctx.detailPaneSplit = composed.final.drawn && isSplit;
	const lines = [...composed.chrome, ...composed.final.lines];

	const finalMemoKey =
		ctx.listScrollOffset === initialListScroll && ctx.detailScrollOffset === initialDetailScroll
			? memoKey
			: buildMemoKey(ctx.listScrollOffset, ctx.detailScrollOffset);
	if (isDynamic) {
		const finalState = captureLayoutState(ctx);
		const resultLines =
			prevMemo !== null &&
			prevMemo.key === finalMemoKey &&
			prevMemo.state !== null &&
			layoutStatesEqual(prevMemo.state, finalState) &&
			linesEqual(prevMemo.lines, lines)
				? prevMemo.lines
				: lines;
		ctx.renderMemo = { key: finalMemoKey, lines: resultLines, dynamic: true, state: finalState };
		return resultLines;
	}
	ctx.renderMemo = { key: finalMemoKey, lines, dynamic: false, state: null };
	return lines;
}
