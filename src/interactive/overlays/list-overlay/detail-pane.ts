// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { tierRevision } from "../../../core/presentation-tier.js";
import { Markdown, stripTerminalSequences, truncateToWidth, visibleWidth } from "../../../engine/tui.js";
import { GLYPH, markdownTheme, pancodeTheme, positionRow, wrapPaths } from "../../theme/index.js";
import { skinEpoch } from "../../theme/tokens.js";
import type { ListOverlayItem } from "../list-overlay-model.js";

export interface DetailMemo {
	item: ListOverlayItem;
	width: number;
	epoch: number;
	tier: number;
	lines: readonly string[];
}

/**
 * Live state view for list-overlay detail pane rendering. All four fields
 * (`detailMemo`, `detailScrollOffset`, `detailPage`, `detailHeadText`) are written
 * directly through to `ListOverlayView`.
 */
export interface ListOverlayDetailState {
	detailMemo: DetailMemo | null;
	detailScrollOffset: number;
	detailPage: number;
	detailHeadText: string;
}

export function padLine(line: string, targetWidth: number): string {
	const w = visibleWidth(line);
	if (w >= targetWidth) return truncateToWidth(line, targetWidth, GLYPH.ellipsis, true);
	return line + " ".repeat(targetWidth - w);
}

/** The pane's lines for an item at a width, memoized per item, width and skin. */
export function detailLines(
	ctx: Pick<ListOverlayDetailState, "detailMemo">,
	width: number,
	selectedItem: ListOverlayItem,
): readonly string[] {
	if (
		ctx.detailMemo &&
		ctx.detailMemo.item === selectedItem &&
		ctx.detailMemo.width === width &&
		ctx.detailMemo.epoch === skinEpoch() &&
		ctx.detailMemo.tier === tierRevision()
	) {
		return ctx.detailMemo.lines;
	}
	const detailLines = selectedItem.detail?.(width) ?? [];
	let lines: readonly string[];
	if (selectedItem.detailFormat === "rows") {
		// Rows laid out from the primitives already fit; only prose that was
		// handed over unwrapped folds here, at the pane's real width.
		lines = detailLines.flatMap((line) => (visibleWidth(line) <= width ? [line] : wrapPaths(line, Math.max(1, width))));
	} else {
		const md = new Markdown(detailLines.join("\n"), 0, 0, markdownTheme(pancodeTheme()));
		lines = md.render(width);
	}
	ctx.detailMemo = { item: selectedItem, width, epoch: skinEpoch(), tier: tierRevision(), lines };
	return lines;
}

/**
 * The pane at `height` rows: a pinned head when the item names one and the
 * rows leave room to scroll under it, a divider under that head, then the
 * window over the rest, then the position row while more remain. The
 * position row counts the rows under the divider, so an unscrolled pane
 * starts at 1, and its page is the page PgUp and PgDn move by, so no row is
 * ever skipped.
 */
export function renderDetail(
	ctx: ListOverlayDetailState,
	width: number,
	height: number,
	selectedItem: ListOverlayItem | undefined,
): string[] {
	ctx.detailHeadText = "";
	if (!selectedItem?.detail || height <= 0) {
		return [];
	}
	const all = detailLines(ctx, width, selectedItem);
	const fit = (line: string): string => {
		const w = visibleWidth(line);
		if (w >= width) return truncateToWidth(line, width, GLYPH.ellipsis, true);
		return line + " ".repeat(width - w);
	};
	if (all.length <= height) {
		ctx.detailScrollOffset = 0;
		ctx.detailPage = Math.max(1, height);
		return all.map(fit);
	}
	// A pinned head keeps the title, status and keys on screen; it gives way
	// when it would leave fewer than two rows to scroll, because a pane that
	// cannot move is worse than one whose keys scroll. A one-row pane has no
	// room for its position either and shows the row alone.
	const wanted =
		selectedItem.detailFormat === "rows" ? Math.max(0, Math.floor(selectedItem.detailHead?.(width) ?? 0)) : 0;
	// The divider under a pinned head takes the place of the blank row that opens the rest, when there is one,
	// so scrolled text never runs into the head's last sentence (tui-verify 2).
	const blankAfter = (index: number): boolean => stripTerminalSequences(all[index] ?? "").trim() === "";
	const dividerCost = blankAfter(wanted) ? 0 : 1;
	// The head stays pinned only while a third of the pane is left to scroll; a
	// tall head over a two-row window showed almost none of the detail.
	const head =
		height > 1 && wanted > 0 && height - wanted - dividerCost - 1 >= Math.max(2, Math.ceil(height / 3))
			? Math.min(wanted, all.length)
			: 0;
	const divider = head > 0 ? 1 : 0;
	const scrollable = all.slice(head > 0 && blankAfter(head) ? head + 1 : head);
	const below = height - head - divider;
	const withPosition = below >= 2;
	const page = withPosition ? below - 1 : Math.max(1, below);
	const maxScrollOffset = Math.max(0, scrollable.length - page);
	ctx.detailScrollOffset = Math.max(0, Math.min(ctx.detailScrollOffset, maxScrollOffset));
	ctx.detailPage = page;
	const headRows = all.slice(0, head).map(fit);
	ctx.detailHeadText = stripTerminalSequences(headRows.join("\n"));
	if (divider > 0) headRows.push(pancodeTheme().fg("divider", GLYPH.rule.repeat(Math.max(1, width))));
	const window = scrollable.slice(ctx.detailScrollOffset, ctx.detailScrollOffset + page).map(fit);
	if (!withPosition) return [...headRows, ...window];
	const position = padLine(
		positionRow(
			pancodeTheme(),
			{
				start: ctx.detailScrollOffset + 1,
				end: ctx.detailScrollOffset + window.length,
				total: scrollable.length,
				keys: ["PgUp/PgDn scroll"],
			},
			width,
		),
		width,
	);
	return [...headRows, ...window, position];
}
