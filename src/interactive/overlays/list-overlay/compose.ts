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
import { filteredItems, type ListOverlayRowsState, renderList, rowsLayoutFor, STACKED_LIST_MIN_ROWS } from "./rows.js";

/** Fewest rows a stacked detail pane needs to be drawn at all. */
const STACKED_DETAIL_MIN_ROWS = 2;

export interface RenderMemo {
	key: string;
	lines: string[];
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
			return [
				padLine(
					theme.fg(
						"selectedOption",
						`${GLYPH.cursor} ${active.label} ${ctx.tabCounts.get(active.id) ?? 0} ${GLYPH.sep} ${position}/${tabs.length} ${GLYPH.leftRight}`,
					),
					width,
				),
			];
		}
	}
	return [padLine(full, width)];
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
	// Frame memo: identical inputs return the identical array, which lets the
	// overlay frame's childLines identity cache short-circuit the whole frame.
	const memoKey = [
		skinEpoch(),
		tierRevision(),
		width,
		ctx.viewportRows,
		ctx.railRoom,
		ctx.filterText,
		ctx.selectedIndex,
		ctx.isFilterFocused,
		ctx.showDetail,
		ctx.paneDismissed,
		ctx.takeoverAllowed,
		ctx.listScrollOffset,
		ctx.detailScrollOffset,
		ctx.inputEpoch,
		ctx.itemsEpoch,
		ctx.activeTabId,
		status,
	].join("|");
	if (ctx.renderMemo?.key === memoKey) return ctx.renderMemo.lines;
	const theme = pancodeTheme();

	let tabRows = renderTabBar(ctx, width);
	let statusRows = status !== undefined ? [padLine(status, width)] : [];
	let filterRows: string[] = [];
	if (ctx.options.filterable) {
		ctx.input.focused = ctx.isFilterFocused;
		filterRows = ctx.input.render(width).map((line) => theme.base("searchQuery", line));
		if (ctx.filterText.length === 0 && width > 6) {
			// The prompt and its cursor at their own width, so the words follow the cursor instead of the padding.
			const prompt = ctx.input.render(3).map((line) => theme.base("searchQuery", line))[0] ?? "";
			const placeholder = ctx.options.filterPlaceholder ?? "type to filter";
			filterRows = [truncateToWidth(`${prompt} ${theme.fg("annotation", placeholder)}`, width, GLYPH.ellipsis, false)];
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
	const rowsLayout = rowsLayoutFor(ctx, filtered);
	const renderedRows = rowsLayout.renderedRows;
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
				const listLines = renderList(ctx, listWidth, avail, filtered, rowsLayout);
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
				const listShare = Math.max(listFloor, Math.min(renderedRows.length, Math.floor((avail - 1) / 2)));
				const detailCeiling = avail - 1 - listShare;
				if (detailCeiling >= STACKED_DETAIL_MIN_ROWS) {
					const detailLines = renderDetail(ctx, width, detailCeiling, selectedItem);
					const listMaxLines = Math.max(listFloor, avail - 1 - detailLines.length);
					lines.push(...renderList(ctx, width, listMaxLines, filtered, rowsLayout));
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
			lines.push(...renderList(ctx, width, avail, filtered, rowsLayout, true));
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
		const firstKeys = cap(droppedKeys(ctx, entries, esc, chromeText));
		const first = layout(firstKeys);
		if (first.headText.length === 0) return { chrome, final: first, overflow };
		overflow = 0;
		const nextKeys = cap(droppedKeys(ctx, entries, esc, `${chromeText}\n${first.headText}`));
		if (nextKeys.length === firstKeys.length && nextKeys.every((line, i) => line === firstKeys[i])) {
			return { chrome, final: first, overflow };
		}
		return { chrome, final: layout(nextKeys), overflow };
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
		shed();
		const next = compose(assumeDrawn);
		if (better(next, composed)) composed = next;
		else restore();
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

	ctx.renderMemo = { key: memoKey, lines };
	return lines;
}
