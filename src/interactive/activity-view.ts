// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { dateLocal } from "../core/format-time.js";
import { visibleWidth } from "../engine/tui.js";
import type { PancodeToken } from "./theme/index.js";
import { GLYPH, padAnsi, pancodeTheme } from "./theme/index.js";

/**
 * The activity heatmap: one cell per day, one column per week, the way a
 * contribution graph reads. Intensity is quantile-free on purpose: four fixed
 * steps over the busiest day, so a quiet workspace does not paint its one
 * session as the brightest cell.
 */

export const ACTIVITY_SPAN_DAYS = 182;
/** The sparkline's span: one cell per week, the heatmap's 182 days. */
export const ACTIVITY_SPARK_WEEKS = 26;
const DAY_MS = 86_400_000;
const LEVEL_TOKENS: ReadonlyArray<PancodeToken> = ["meterFree", "activityLow", "activityMedium", "activityHigh"];
/** A cell's shape carries its level in every mode: a hue-only scale says nothing without colour or to a colorblind reader. */
const LEVEL_CELLS: ReadonlyArray<string> = [GLYPH.dot, GLYPH.barEmpty, GLYPH.contextReserve, GLYPH.barFull];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Local calendar day of `now` as UTC midnight ms, for DST-free calendar-day arithmetic honoring `process.env.TZ`. */
function localCalendarDayMs(now: number): number {
	const [year, month, day] = dateLocal(now).split("-").map(Number);
	return Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1);
}

/** `YYYY-MM-DD` for a UTC midnight calendar-day timestamp produced by `localCalendarDayMs`. */
function calendarDayKey(utcDayMs: number): string {
	return new Date(utcDayMs).toISOString().slice(0, 10);
}

export interface ActivitySource {
	/** ISO instants; each adds `weight` to its local day. */
	at: string | undefined;
	weight: number;
}

export function bucketActivity(sources: ReadonlyArray<ActivitySource>, now: number): Map<string, number> {
	const days = new Map<string, number>();
	const floor = now - ACTIVITY_SPAN_DAYS * DAY_MS;
	for (const source of sources) {
		if (!source.at) continue;
		const time = Date.parse(source.at);
		if (!Number.isFinite(time) || time < floor || time > now + DAY_MS) continue;
		const key = dateLocal(time);
		days.set(key, (days.get(key) ?? 0) + Math.max(1, source.weight));
	}
	return days;
}

function level(count: number, max: number): number {
	if (count <= 0 || max <= 0) return 0;
	return Math.min(3, Math.max(1, Math.ceil((count / max) * 3)));
}

/** The Monday that starts the local week holding `now`, as a UTC calendar-day timestamp. */
function weekStartCalendarMs(now: number): number {
	const todayMs = localCalendarDayMs(now);
	const weekday = (new Date(todayMs).getUTCDay() + 6) % 7;
	return todayMs - weekday * DAY_MS;
}

/**
 * Activity per Monday-first week, oldest first and ending on the week that holds `now`: the values of the one-row
 * sparkline that stands in for the heatmap below the detailed tier.
 */
export function weeklyActivity(days: ReadonlyMap<string, number>, now: number, weeks = ACTIVITY_SPARK_WEEKS): number[] {
	const count = Math.max(1, Math.floor(weeks));
	const first = weekStartCalendarMs(now) - (count - 1) * 7 * DAY_MS;
	return Array.from({ length: count }, (_, week) => {
		let sum = 0;
		for (let day = 0; day < 7; day += 1) sum += days.get(calendarDayKey(first + (week * 7 + day) * DAY_MS)) ?? 0;
		return sum;
	});
}

/** Monday-first week columns ending on the week that holds `now`. */
export function renderActivityHeatmap(
	days: ReadonlyMap<string, number>,
	now: number,
	contentWidth: number,
	caption = "",
): string[] {
	const theme = pancodeTheme();
	const levelCell = (index: number): string =>
		theme.fg(LEVEL_TOKENS[index] ?? "border", LEVEL_CELLS[index] ?? GLYPH.dot);
	const gutter = 4;
	const weeks = Math.max(4, Math.min(Math.ceil(ACTIVITY_SPAN_DAYS / 7), Math.floor((contentWidth - gutter) / 2)));
	const todayMs = localCalendarDayMs(now);
	const weekday = (new Date(todayMs).getUTCDay() + 6) % 7;
	const lastMonday = todayMs - weekday * DAY_MS;
	const firstMonday = lastMonday - (weeks - 1) * 7 * DAY_MS;
	const max = Math.max(0, ...days.values());

	// The current week's label may run one cell past the grid, where the row has room for it.
	const months = Array.from({ length: Math.min(weeks * 2 + 1, Math.max(0, contentWidth - gutter)) }, () => " ");
	let lastMonth = -1;
	for (let week = 0; week < weeks; week += 1) {
		const monday = new Date(firstMonday + week * 7 * DAY_MS);
		const month = monday.getUTCMonth();
		if (month === lastMonth) continue;
		lastMonth = month;
		// A label needs three cells; the first week is skipped when its month
		// began before the graph, so the row never opens on a partial month.
		if (week === 0 && monday.getUTCDate() > 7) continue;
		const label = MONTHS[month] ?? "";
		// A month the row cannot spell whole goes unlabelled: `No` reads as a word, not as November.
		if (week * 2 + label.length > months.length) continue;
		for (let index = 0; index < label.length; index += 1) months[week * 2 + index] = label[index] ?? " ";
	}
	const lines = [`${" ".repeat(gutter)}${theme.fg("body", months.join("").trimEnd())}`];
	const rowLabels = ["M", "", "W", "", "F", "", ""];
	for (let row = 0; row < 7; row += 1) {
		let cells = "";
		for (let week = 0; week < weeks; week += 1) {
			const dayMs = firstMonday + (week * 7 + row) * DAY_MS;
			if (dayMs > todayMs) {
				cells += "  ";
				continue;
			}
			const count = days.get(calendarDayKey(dayMs)) ?? 0;
			cells += `${levelCell(level(count, max))} `;
		}
		lines.push(`${padAnsi(theme.fg("body", rowLabels[row] ?? ""), gutter)}${cells.trimEnd()}`);
	}
	const legend = LEVEL_TOKENS.map((_, index) => levelCell(index)).join(" ");
	const legendRow = `${" ".repeat(gutter)}${theme.fg("body", "Less")} ${legend} ${theme.fg("body", "More")}`;
	// The caption's facts sit beside the legend while they fit and wrap whole below it, never cut (`80 sessions in t`).
	const facts = caption.length > 0 ? caption.split(` ${GLYPH.sep} `) : [];
	let row = legendRow;
	for (const fact of facts) {
		const joined = `${row} ${theme.fg("annotation", `${GLYPH.sep} ${fact}`)}`;
		if (visibleWidth(joined) <= contentWidth) row = joined;
		else {
			lines.push(row);
			row = `${" ".repeat(gutter)}${theme.fg("annotation", fact)}`;
		}
	}
	lines.push(row);
	return lines.map((line) => (visibleWidth(line) > contentWidth ? padAnsi(line, contentWidth) : line));
}
