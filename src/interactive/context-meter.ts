// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { asciiOnly } from "../core/terminal-preferences.js";
import type { ContextLedger, ContextLedgerCategory, ContextLedgerGroup } from "../domains/session/context-ledger.js";
import { visibleWidth } from "../engine/tui.js";
import type { PancodeTheme, PancodeToken } from "./theme/index.js";
import { GLYPH, pancodeTheme } from "./theme/index.js";

/**
 * Shared visual language for the context window. Both the `/context-view`
 * overlay and the footer dashboard render the same ledger through these
 * helpers so the meter, colors, and glyphs stay identical everywhere the
 * harness portrays how full the window is.
 */

/**
 * Color assigned to each category across every context rendering. Categories
 * never borrow a status color: a healthy window full of amber and red cells
 * reads as an alarm. Severity belongs to the percent label and the worker
 * context tokens below.
 */
const CONTEXT_CATEGORY_TOKEN: Readonly<Record<ContextLedgerCategory, PancodeToken>> = {
	system: "meterSystem",
	tools: "meterTools",
	toolResults: "meterResults",
	agents: "meterAgents",
	skills: "meterSkills",
	memory: "meterMemory",
	project: "meterProject",
	messages: "meterConversation",
	pending: "meterConversation",
	reserve: "meterReserve",
	free: "meterFree",
	streaming: "meterConversation",
};

/** The colour /context paints a category with; the context board draws its cells in the same one. */
export const contextCategoryToken = (category: ContextLedgerCategory): PancodeToken => CONTEXT_CATEGORY_TOKEN[category];

function contextCategoryGlyph(category: ContextLedgerCategory): string {
	const { filled, free } = contextBarGlyphs();
	// The autocompact reserve is held-back headroom, not consumed context; it
	// must stay glyph-distinct from both filled and free so a large reserve
	// never makes 85% and 97% bars look identical when color is unavailable.
	if (category === "reserve") return GLYPH.contextReserve;
	return category === "free" ? free : filled;
}

/** Both context meter renderers share the crisp full-block fill and quiet recessed track. */
export function contextBarGlyphs(): { filled: string; free: string } {
	return {
		filled: visibleWidth(GLYPH.barFull) === 1 ? GLYPH.barFull : "#",
		free: visibleWidth(GLYPH.meterEmpty) === 1 ? GLYPH.meterEmpty : "-",
	};
}

/** 1/8th-block glyph for a partial frontier cell (`1..7`), or full filled glyph in ASCII mode. */
export function subCellFrontierGlyph(eighth: number): string {
	const step = Math.max(1, Math.min(8, Math.floor(eighth)));
	if (asciiOnly()) return contextBarGlyphs().filled;
	return [...GLYPH.subBar][step - 1] ?? contextBarGlyphs().filled;
}

export interface AllocateMeterCellsOptions {
	/**
	 * When true, every non-empty content category claims at least one cell by
	 * borrowing from free space so small but real costs never vanish. Suited to
	 * the large overlay grid; leave false for the coarse footer bar.
	 */
	ensureVisible?: boolean;
}

/** Stable largest-remainder allocation for the compact bar and ledger grid. */
export function largestRemainderCells(values: readonly number[], denominator: number, totalCells: number): number[] {
	const cells = Math.max(0, Math.floor(totalCells));
	if (cells === 0 || denominator <= 0 || values.length === 0) return values.map(() => 0);
	const raw = values.map((value) => (value / denominator) * cells);
	const allocation = raw.map((value) => Math.floor(value));
	let remaining = cells - allocation.reduce((sum, value) => sum + value, 0);
	const order = raw
		.map((value, index) => ({ index, frac: value - Math.floor(value) }))
		.sort((a, b) => (Math.abs(b.frac - a.frac) > 1e-9 ? b.frac - a.frac : a.index - b.index));
	for (const { index } of order) {
		if (remaining <= 0) break;
		allocation[index] = (allocation[index] ?? 0) + 1;
		remaining -= 1;
	}
	return allocation;
}

/**
 * Allocate `totalCells` across the meter groups proportionally to the context
 * window via largest-remainder. With `ensureVisible`, guarantee one cell per
 * non-empty content category by borrowing from free space.
 */
function allocateMeterCells(
	meter: ReadonlyArray<ContextLedgerGroup>,
	contextWindow: number,
	totalCells: number,
	options: AllocateMeterCellsOptions = {},
): Array<{ category: ContextLedgerCategory; cells: number }> {
	const cells = Math.max(0, Math.floor(totalCells));
	if (cells === 0 || contextWindow <= 0 || meter.length === 0) return [];

	const allocation = largestRemainderCells(
		meter.map((group) => group.tokens),
		contextWindow,
		cells,
	);

	if (options.ensureVisible) {
		const freeIndex = meter.findIndex((group) => group.category === "free");
		for (let i = 0; i < meter.length; i += 1) {
			const group = meter[i];
			if (!group || group.category === "free" || group.category === "reserve") continue;
			if (group.tokens > 0 && (allocation[i] ?? 0) === 0) {
				if (freeIndex >= 0 && (allocation[freeIndex] ?? 0) > 0) {
					allocation[i] = 1;
					allocation[freeIndex] = (allocation[freeIndex] ?? 0) - 1;
				} else {
					// Borrow 1 cell from the largest content category that holds > 1 cell so no nonzero category vanishes.
					let donor = -1;
					let donorCells = 1;
					for (let j = 0; j < allocation.length; j += 1) {
						const count = allocation[j] ?? 0;
						if (count > donorCells) {
							donorCells = count;
							donor = j;
						}
					}
					if (donor >= 0) {
						allocation[i] = 1;
						allocation[donor] = donorCells - 1;
					}
				}
			}
		}
	}

	return meter.map((group, index) => ({ category: group.category, cells: allocation[index] ?? 0 }));
}

/** Color a contiguous run of identical cells, collapsing same-color spans. */
function paintCells(theme: PancodeTheme, cells: ReadonlyArray<ContextLedgerCategory>): string {
	let out = "";
	let runToken: PancodeToken | null = null;
	let runText = "";
	const flush = (): void => {
		if (runText.length > 0 && runToken) out += theme.fg(runToken, runText);
		runText = "";
	};
	for (const category of cells) {
		const token = CONTEXT_CATEGORY_TOKEN[category];
		if (token !== runToken) {
			flush();
			runToken = token;
		}
		runText += contextCategoryGlyph(category);
	}
	flush();
	return out;
}

function flattenAllocation(
	allocation: ReadonlyArray<{ category: ContextLedgerCategory; cells: number }>,
	totalCells: number,
): ContextLedgerCategory[] {
	const flat: ContextLedgerCategory[] = [];
	for (const { category, cells } of allocation) {
		for (let i = 0; i < cells; i += 1) flat.push(category);
	}
	while (flat.length < totalCells) flat.push("free");
	return flat.slice(0, totalCells);
}

/**
 * Allocate `totalCells` across nonzero content segments proportionally via
 * largest-remainder against `totalTokens` (from `ledger.usedTokens`, never
 * re-summed in the UI), guaranteeing at least 1 visible cell for every nonzero
 * segment whenever `totalCells >= nonzeroCount`.
 */
function allocateUsedBarCells(
	segments: ReadonlyArray<{ readonly category: ContextLedgerCategory; readonly tokens: number }>,
	totalTokens: number,
	totalCells: number,
): Array<{ readonly category: ContextLedgerCategory; readonly cells: number }> {
	const width = Math.max(0, Math.floor(totalCells));
	const nonzero = segments.filter((segment) => segment.tokens > 0);
	if (width === 0 || nonzero.length === 0 || totalTokens <= 0) return [];
	const counts = largestRemainderCells(
		nonzero.map((segment) => segment.tokens),
		totalTokens,
		width,
	);
	if (width >= nonzero.length) {
		for (let i = 0; i < nonzero.length; i += 1) {
			if ((counts[i] ?? 0) > 0) continue;
			let donor = -1;
			let donorCells = 1;
			for (let j = 0; j < counts.length; j += 1) {
				const c = counts[j] ?? 0;
				if (c > donorCells) {
					donorCells = c;
					donor = j;
				}
			}
			if (donor >= 0) {
				counts[i] = 1;
				counts[donor] = donorCells - 1;
			}
		}
	}
	return nonzero.map((segment, index) => ({ category: segment.category, cells: counts[index] ?? 0 }));
}

/** Render one contiguous stacked bar of used tokens, in segment order, with >= 1 cell per nonzero category. */
export function renderUsedContextBar(
	segments: ReadonlyArray<{ readonly category: ContextLedgerCategory; readonly tokens: number }>,
	totalTokens: number,
	cells: number,
	theme: PancodeTheme = pancodeTheme(),
): string {
	const width = Math.max(0, Math.floor(cells));
	if (width === 0) return "";
	const allocation = allocateUsedBarCells(segments, totalTokens, width);
	if (allocation.length === 0) return theme.fg("meterFree", contextBarGlyphs().free.repeat(width));
	const flat: ContextLedgerCategory[] = [];
	for (const { category, cells: count } of allocation) {
		for (let i = 0; i < count; i += 1) flat.push(category);
	}
	return paintCells(theme, flat.slice(0, width));
}

/** A single-line proportional meter bar with 1/8th-block frontier precision on the rightmost filled category. */
export function renderContextMeterBar(
	ledger: ContextLedger,
	cells: number,
	theme: PancodeTheme = pancodeTheme(),
): string {
	const width = Math.max(0, Math.floor(cells));
	if (width === 0) return "";
	const { free } = contextBarGlyphs();
	if (ledger.contextWindow <= 0) {
		return theme.fg("meterFree", free.repeat(width));
	}
	const contentGroups = ledger.meter.filter((group) => group.category !== "free" && group.category !== "reserve");
	const reservePct = Math.max(0, ledger.meter.find((group) => group.category === "reserve")?.percent ?? 0);
	const reserveCells = reservePct > 0 ? Math.min(width, Math.max(0, Math.round((reservePct / 100) * width))) : 0;
	const contentRoom = Math.max(0, width - reserveCells);
	const weights = contentGroups.map((group) => Math.max(0, group.percent ?? 0));
	const contentPct = weights.reduce((sum, value) => sum + value, 0);
	const totalEighths =
		contentPct > 0 && contentRoom > 0
			? Math.min(contentRoom * 8, Math.max(1, Math.round((contentPct / 100) * width * 8)))
			: 0;
	const fullCells = Math.floor(totalEighths / 8);
	const frontierEighth = totalEighths % 8;
	const allocation = fullCells > 0 && contentPct > 0 ? largestRemainderCells(weights, contentPct, fullCells) : [];
	const painted: ContextLedgerCategory[] = [];
	for (let index = 0; index < contentGroups.length; index += 1) {
		const group = contentGroups[index];
		const count = allocation[index] ?? 0;
		if (!group || count <= 0) continue;
		for (let step = 0; step < count; step += 1) painted.push(group.category);
	}
	let frontierPart = "";
	if (frontierEighth > 0 && painted.length < contentRoom) {
		// Attribute the partial frontier to the rightmost non-empty category (or the largest if under 1 full cell).
		let frontierCategory: ContextLedgerCategory | null = painted.at(-1) ?? null;
		if (frontierCategory === null) {
			let best = -1;
			for (const group of contentGroups) {
				const pct = group.percent ?? 0;
				if (pct > best) {
					best = pct;
					frontierCategory = group.category;
				}
			}
		}
		if (frontierCategory !== null) {
			frontierPart = theme.fg(CONTEXT_CATEGORY_TOKEN[frontierCategory], subCellFrontierGlyph(frontierEighth));
		}
	}
	const usedCells = painted.length + (frontierPart.length > 0 ? 1 : 0);
	const freeCells = Math.max(0, width - usedCells - reserveCells);
	const reservePart =
		reserveCells > 0 ? theme.fg(CONTEXT_CATEGORY_TOKEN.reserve, GLYPH.contextReserve.repeat(reserveCells)) : "";
	const freePart = freeCells > 0 ? theme.fg("meterFree", free.repeat(freeCells)) : "";
	return `${paintCells(theme, painted)}${frontierPart}${reservePart}${freePart}`;
}

/** A multi-row meter grid for the overlay. Returns `rows` colored lines. */
export function renderContextMeterGrid(
	ledger: ContextLedger,
	cols: number,
	rows: number,
	theme: PancodeTheme = pancodeTheme(),
): string[] {
	const columns = Math.max(1, Math.floor(cols));
	const rowCount = Math.max(1, Math.floor(rows));
	if (ledger.contextWindow <= 0) {
		return [theme.fg("meterFree", contextCategoryGlyph("free").repeat(columns))];
	}
	const totalCells = columns * rowCount;
	const allocation = allocateMeterCells(ledger.meter, ledger.contextWindow, totalCells, { ensureVisible: true });
	const flat = flattenAllocation(allocation, totalCells);
	const lines: string[] = [];
	for (let row = 0; row < rowCount; row += 1) {
		lines.push(paintCells(theme, flat.slice(row * columns, row * columns + columns)));
	}
	return lines;
}

/**
 * Evicted tokens live outside the window: the working-set projection removed
 * them from what the model sees, so they are not a meter category and must
 * not claim cells or a legend row. One line after the legend names them.
 */
export function renderEvictedTokensLine(evictedTokens: number, theme: PancodeTheme = pancodeTheme()): string {
	const tokens = Math.round(Math.max(0, evictedTokens)).toLocaleString("en-US");
	// The count is a value, so a reading role: `NO_COLOR` dims the glyph and not the figure.
	return `${theme.fg("annotation", GLYPH.contextReserve)} ${theme.fg("body", "evicted (outside window)")} ${theme.fg("counter", `${tokens} tokens`)}`;
}

/** A small colored swatch for a category, for inline legends. */
export function contextCategorySwatch(category: ContextLedgerCategory, theme: PancodeTheme = pancodeTheme()): string {
	return theme.fg(CONTEXT_CATEGORY_TOKEN[category], contextCategoryGlyph(category));
}

// ---------------------------------------------------------------------------
// Per-worker context meter (fleet visibility)
//
// Workers report usage on their message_end events; the last assistant
// message's input + cacheRead + output approximates the worker's current
// context occupancy. Fleet surfaces (dispatch board cards, /fleet rows)
// render it as a percentage of the model's context window with the shared
// thresholds below, so "how full is that worker" reads identically to how
// the footer portrays the main agent's window.
// ---------------------------------------------------------------------------

type WorkerContextSeverity = "healthy" | "warn" | "critical";

const WORKER_CONTEXT_WARN_PCT = 80;
const WORKER_CONTEXT_CRITICAL_PCT = 95;

function workerContextSeverity(pct: number): WorkerContextSeverity {
	if (pct >= WORKER_CONTEXT_CRITICAL_PCT) return "critical";
	if (pct >= WORKER_CONTEXT_WARN_PCT) return "warn";
	return "healthy";
}

function workerContextToken(severity: WorkerContextSeverity): PancodeToken {
	if (severity === "critical") return "error";
	if (severity === "warn") return "warning";
	return "counter";
}

/** Shared percentage semantics; unknown usage remains neutral on every surface. */
export function contextPercentRole(percent: number | null): PancodeToken {
	return percent === null || !Number.isFinite(percent)
		? "unknownValue"
		: workerContextToken(workerContextSeverity(percent));
}
