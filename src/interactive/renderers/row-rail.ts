// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** The metric rail: a row's words on the left and its measured facts flush to the right edge. */
import { truncateToWidth, visibleWidth } from "../../engine/tui.js";
import { GLYPH } from "../theme/index.js";

/** Blank columns that always separate a row's words from its rail. */
const RAIL_GUTTER = 2;

/**
 * `left`, at least two blank columns, then `right` flush to `width`. When both do not fit, `left` is cut with an
 * ellipsis, never below `leftFloor` columns (or its own width, when shorter); below that floor it returns null and the
 * caller drops the rail or packs the row instead. `right` is never cut. Cuts go through `truncateToWidth`, which never
 * splits an SGR sequence, and the row never exceeds `width`. An empty `right` cuts `left` to `width` unpadded under
 * the same left floor.
 */
export function fitMetricRow(left: string, right: string, width: number, leftFloor = 12): string | null {
	const room = Math.max(0, width);
	const leftWidth = visibleWidth(left);
	const floor = Math.min(leftFloor, leftWidth);
	const rightWidth = visibleWidth(right);
	if (rightWidth === 0) {
		if (room < floor) return null;
		const shown = leftWidth <= room ? left : truncateToWidth(left, room, GLYPH.ellipsis);
		return visibleWidth(shown) < floor ? null : shown;
	}
	const leftRoom = room - RAIL_GUTTER - rightWidth;
	if (leftRoom < floor) return null;
	const shown = leftWidth <= leftRoom ? left : truncateToWidth(left, leftRoom, GLYPH.ellipsis);
	// A cut through double-width cells can land short of `leftRoom`; the floor is on what is shown, not the budget.
	const shownWidth = visibleWidth(shown);
	if (shownWidth < floor) return null;
	const pad = room - shownWidth - rightWidth;
	return pad < RAIL_GUTTER ? null : `${shown}${" ".repeat(pad)}${right}`;
}
