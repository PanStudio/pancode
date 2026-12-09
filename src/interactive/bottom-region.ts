// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Neutral bottom-region layout manager.
 *
 * Manages ordered TUI chrome regions (above-editor rails, editor, and footer stack) under a
 * row budget that always preserves the transcript floor. Every above-editor region memoizes
 * its own render, so allocation is memoized by `(width, terminalRows, skinEpoch, editorRows,
 * footerRows)` and the identity of each region's rows: per-keystroke and idle renders do no
 * extra work.
 */

import type { Component } from "../engine/tui.js";
import { truncateToWidth } from "../engine/tui.js";
import { GLYPH, pancodeTheme } from "./theme/index.js";
import { skinEpoch } from "./theme/tokens.js";

/** Under this many terminal rows, foldable regions yield all rows so the transcript keeps its floor. */
const REGIONS_FOLD_ROWS = 30;

function regionsFolded(terminalRows: number): boolean {
	return terminalRows < REGIONS_FOLD_ROWS;
}

/** Rows the transcript keeps regardless of chrome height: a third of the terminal, or up to six on a short one. */
function transcriptFloor(terminalRows: number): number {
	const rows = Math.max(0, Math.floor(terminalRows));
	return regionsFolded(rows) ? Math.min(6, Math.ceil(rows / 4)) : Math.ceil(rows / 3);
}

/** A region that offers whole variants of itself, largest first; the budget grants the first that fits. */
interface VariantRegion extends Component {
	renderVariants(width: number): string[][];
}

interface RegionRows {
	lines: readonly string[];
	/** Whole variants, largest first. A region that offers them is granted one whole or none, never a cut. */
	variants?: ReadonlyArray<readonly string[]>;
	/** Lower keeps its rows first when the budget is short. */
	priority: number;
	/** Gives up every row while the terminal is folded. */
	foldable?: boolean;
}

export interface BottomRegionSlot {
	readonly id: string;
	/** Memoizes its own render: the same rows come back as the same array, which guards the budget cache. */
	readonly component: Component;
	readonly priority: number;
	readonly foldable: boolean;
}

/** Rows left above the editor once the transcript floor, the editor and the footer are served. */
function aboveEditorRoom(terminalRows: number, editorRows: number, footerRows: number): number {
	const rows = Math.max(0, Math.floor(terminalRows));
	return Math.max(0, rows - transcriptFloor(rows) - editorRows - footerRows);
}

/**
 * Each region's rows within `room`, in the order given. Regions are served by priority. A region with variants gets
 * the first one that fits whole. A region of plain lines that does not fit whole keeps its head and ends on a row
 * saying how many it holds back, so a cut never reads as the whole list.
 */
function fitRegionRows(regions: ReadonlyArray<RegionRows>, room: number, folded: boolean, width: number): string[][] {
	const granted: string[][] = regions.map(() => []);
	let left = Math.max(0, Math.floor(room));
	const order = regions
		.map((region, index) => ({ region, index }))
		.sort((a, b) => a.region.priority - b.region.priority);
	for (const { region, index } of order) {
		if (folded && region.foldable === true) continue;
		if (region.variants !== undefined) {
			const fits = region.variants.find((variant) => variant.length <= left);
			if (fits !== undefined) {
				granted[index] = [...fits];
				left -= fits.length;
			}
			continue;
		}
		const lines = region.lines;
		if (lines.length <= left) {
			granted[index] = [...lines];
			left -= lines.length;
			continue;
		}
		if (left === 0) continue;
		const kept = lines.slice(0, left - 1);
		const held = lines.length - kept.length;
		const marker = pancodeTheme().fg("annotation", `  ${GLYPH.ellipsis} ${held} more ${held === 1 ? "row" : "rows"}`);
		granted[index] = [...kept, truncateToWidth(marker, Math.max(1, width), GLYPH.ellipsis, false)];
		left = 0;
	}
	return granted;
}

interface RenderedRegion {
	readonly lines: readonly string[];
	readonly variants?: ReadonlyArray<readonly string[]>;
}

function renderRegion(component: Component, width: number): RenderedRegion {
	const variants = (component as Partial<VariantRegion>).renderVariants?.(width);
	return variants === undefined ? { lines: component.render(width) } : { lines: variants[0] ?? [], variants };
}

export interface BottomRegionSpec {
	readonly aboveEditor: ReadonlyArray<BottomRegionSlot>;
	readonly editor: Component;
	readonly footerStack: ReadonlyArray<Component>;
	readonly getTerminalRows?: () => number;
}

export interface BottomRegionManager {
	/** Render all components in the ordered footer stack. */
	renderFooterStack(width: number): readonly string[];
	/** Render and budget all above-editor regions for the given frame geometry. */
	budgetAboveEditor(width: number, editorRows: number, footerRows: number): ReadonlyArray<readonly string[]>;
	/** Slot component for fullscreen `VStack`, preserving child input/mouse handlers and single-pass allocation. */
	createFullscreenSlot(index: number): Component;
	invalidate(): void;
}

interface AboveEditorCache {
	readonly key: string | null;
	readonly rendered: ReadonlyArray<readonly string[]>;
	readonly granted: ReadonlyArray<readonly string[]>;
}

export function createBottomRegionManager(spec: BottomRegionSpec): BottomRegionManager {
	const emptyGranted: ReadonlyArray<readonly string[]> = spec.aboveEditor.map(() => []);
	let aboveCache: AboveEditorCache | null = null;
	let fullscreenGranted: Array<readonly string[] | null> = [];
	let fullscreenWidth = -1;

	const renderFooterStack = (width: number): readonly string[] => {
		if (spec.footerStack.length === 1) return spec.footerStack[0]?.render(width) ?? [];
		const out: string[] = [];
		for (const part of spec.footerStack) out.push(...part.render(width));
		return out;
	};

	const budgetWithGeometry = (
		width: number,
		fixedRows: () => { editorRows: number; footerRows: number },
		geometryKey?: string,
	): ReadonlyArray<readonly string[]> => {
		if (spec.aboveEditor.length === 0) return emptyGranted;
		const rendered = spec.aboveEditor.map((slot) => renderRegion(slot.component, width));
		if (rendered.every((region) => region.lines.length === 0)) return emptyGranted;
		const terminalRows = spec.getTerminalRows?.();
		const key = geometryKey === undefined ? null : `${width}|${terminalRows ?? -1}|${skinEpoch()}|${geometryKey}`;
		if (
			aboveCache !== null &&
			key !== null &&
			aboveCache.key === key &&
			rendered.every((region, index) => aboveCache?.rendered[index] === region.lines)
		) {
			return aboveCache.granted;
		}
		let granted: ReadonlyArray<readonly string[]>;
		if (terminalRows === undefined) {
			granted = rendered.map((region) => region.lines);
		} else {
			const { editorRows, footerRows } = fixedRows();
			granted = fitRegionRows(
				spec.aboveEditor.map((slot, index) => ({
					priority: slot.priority,
					foldable: slot.foldable,
					...(rendered[index] ?? { lines: [] }),
				})),
				aboveEditorRoom(terminalRows, editorRows, footerRows),
				regionsFolded(terminalRows),
				width,
			);
		}
		if (key !== null) aboveCache = { key, rendered: rendered.map((region) => region.lines), granted };
		return granted;
	};

	const budgetAboveEditor = (width: number, editorRows: number, footerRows: number): ReadonlyArray<readonly string[]> =>
		budgetWithGeometry(width, () => ({ editorRows, footerRows }), `${editorRows}|${footerRows}`);

	const takeFullscreen = (index: number, width: number): string[] => {
		if (fullscreenGranted[index] == null || fullscreenWidth !== width) {
			const granted = budgetWithGeometry(width, () => ({
				editorRows: spec.editor.render(width).length,
				footerRows: renderFooterStack(width).length,
			}));
			fullscreenGranted = [...granted];
			fullscreenWidth = width;
		}
		const lines = fullscreenGranted[index] ?? [];
		fullscreenGranted[index] = null;
		return [...lines];
	};

	const invalidate = (): void => {
		aboveCache = null;
		fullscreenGranted = [];
		fullscreenWidth = -1;
		for (const slot of spec.aboveEditor) slot.component.invalidate();
		spec.editor.invalidate();
		for (const part of spec.footerStack) part.invalidate();
	};

	return {
		renderFooterStack,
		budgetAboveEditor,
		createFullscreenSlot(index: number): Component {
			const inner = spec.aboveEditor[index]?.component;
			const slot: Component = {
				render: (width) => takeFullscreen(index, width),
				invalidate: () => {
					aboveCache = null;
					fullscreenGranted = [];
					inner?.invalidate();
				},
			};
			if (inner?.handleInput) slot.handleInput = (data) => inner.handleInput?.(data);
			if (inner?.handleMouse) slot.handleMouse = (event) => inner.handleMouse?.(event);
			return slot;
		},
		invalidate,
	};
}
