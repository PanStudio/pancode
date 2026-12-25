// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The `↓ latest` marker on the composer rail of a scrolled-up fullscreen transcript. The first frame follows the
 * live edge and never shows it, so the editor loads this module after boot and it stays out of the Stage 0 closure.
 */
import { TuiAltScreen, visibleWidth } from "../engine/tui.js";
import { dockFooterRows, MIN_EDITOR_ROWS } from "./dock.js";
import { OVERLAY_RULE_BARE, OVERLAY_RULE_CHROME } from "./pancode-editor-model.js";
import { GLYPH, type PancodeTheme } from "./theme/index.js";

const LATEST = `${GLYPH.down} latest`;
const LATEST_CELLS = visibleWidth(LATEST);

/** Whether the fullscreen transcript is scrolled away from its live edge. */
export function scrolledBack(host: object): boolean {
	return host instanceof TuiAltScreen && !host.isFollowingOutput;
}

/** The composer's top-rail marker, or nothing when the protected left label and the mode label leave no room. */
export function composerLatest(theme: PancodeTheme, width: number, reserved: number, modeLabel: string): string {
	const mode = modeLabel ? visibleWidth(modeLabel) + 3 : 0;
	return reserved + LATEST_CELLS + OVERLAY_RULE_CHROME + mode <= width ? theme.fg("guidance", LATEST) : "";
}

/** A dock rail's right label with the marker after its decision and key hints, or null when the rail has no room. */
export function withDockLatest(theme: PancodeTheme, width: number, left: string, right: string): string | null {
	const label = [right, theme.fg("guidance", LATEST)].filter(Boolean).join(theme.fg("separator", ` ${GLYPH.sep} `));
	return visibleWidth(left) + visibleWidth(label) + (left ? OVERLAY_RULE_CHROME : OVERLAY_RULE_BARE) > width
		? null
		: label;
}

/** A right label ends one space and one rule cell before the edge. */
export function onLatestColumn(x: number, width: number): boolean {
	return x >= width - 2 - LATEST_CELLS && x < width - 2;
}

/** Whether a 0-based screen cell is the marker on the editor's `row`; the modal pointer gate sees screen coordinates. */
export function latestAtScreen(
	host: { terminal: { columns: number; rows: number } },
	editorRows: number,
	row: number,
	x: number,
	y: number,
): boolean {
	const { columns, rows } = host.terminal;
	const top = rows - dockFooterRows(host) - Math.max(MIN_EDITOR_ROWS, editorRows);
	return y === top + row && onLatestColumn(x, columns);
}

/** Return a fullscreen transcript to its live edge. */
export function returnToLatest(host: object): boolean {
	if (!(host instanceof TuiAltScreen)) return false;
	host.scrollToBottom();
	return true;
}
