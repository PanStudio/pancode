// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pure view state for the web model picker, matching the terminal picker's short/all toggle, filter, row thinking
 * control and Enter selection over the shared `PickerRow` list (#61).
 */

import { dataClassWord } from "../../../../src/core/views/data-class-words.js";
import type { PickerMark, PickerMatch, PickerRow } from "../../../../src/core/views/model-picker.js";
import { filterPickerRows } from "../../../../src/core/views/model-picker.js";
import type { ThinkingLevel } from "../../../../src/core/views/thinking-levels.js";
import { THINKING_LEVELS } from "../../../../src/core/views/thinking-levels.js";
import type { SetConfigOption } from "../../contracts/session-config.js";
import type { RouteDraft } from "./route-picker-model.js";
import { conversationChanges } from "./route-picker-model.js";

export type ModelListView = "short" | "all";

export interface ModelListState {
	readonly view: ModelListView;
	readonly query: string;
	readonly selectedValue: string | null;
	/** Chosen thinking level per row `value`, adjusted with Left/Right on the highlighted row. */
	readonly thinkingByValue: Readonly<Record<string, ThinkingLevel>>;
}

export interface ModelListPick {
	readonly connection: string;
	readonly model: string;
	readonly thinkingLevel?: ThinkingLevel;
}

const THINKING_SET: ReadonlySet<string> = new Set(THINKING_LEVELS);

export function asThinkingLevel(value: string | null | undefined): ThinkingLevel | undefined {
	return value !== undefined && value !== null && THINKING_SET.has(value) ? (value as ThinkingLevel) : undefined;
}

/** Rows in the active view: `short` shows favourites, recents, active and defaults; `all` shows every row (#61). */
export function rowsForView(rows: readonly PickerRow[], view: ModelListView): readonly PickerRow[] {
	if (view === "all") return rows;
	const short = rows.filter((row) => row.short);
	return short.length > 0 ? short : rows;
}

/** True when Tab expands rows hidden from the short list (#61). */
export function hasExtraRows(rows: readonly PickerRow[]): boolean {
	return rows.some((row) => !row.short);
}

/** Filtered matches for the current view and query, preserving `filterPickerRows` order (#61). */
export function visibleModelMatches(rows: readonly PickerRow[], state: ModelListState): PickerMatch[] {
	return filterPickerRows(rowsForView(rows, state.view), state.query);
}

/** Initial state on picker open: short list, empty query, active model highlighted (#61). */
export function initialModelListState(rows: readonly PickerRow[], activeThinking?: ThinkingLevel): ModelListState {
	const scoped = rowsForView(rows, "short");
	const active = scoped.find((row) => row.mark === "active") ?? rows.find((row) => row.mark === "active");
	const first = active ?? scoped[0] ?? null;
	const thinkingByValue: Record<string, ThinkingLevel> = {};
	if (active !== undefined && activeThinking !== undefined && active.thinkingLevels.includes(activeThinking)) {
		thinkingByValue[active.value] = activeThinking;
	}
	return {
		view: "short",
		query: "",
		selectedValue: first?.value ?? null,
		thinkingByValue,
	};
}

function keepOrFirst(matches: readonly PickerMatch[], current: string | null): string | null {
	if (current !== null && matches.some((match) => match.row.value === current)) return current;
	return matches[0]?.row.value ?? null;
}

/** Update the filter query, keeping the selected row when it still matches (#61). */
export function setModelListQuery(state: ModelListState, rows: readonly PickerRow[], query: string): ModelListState {
	const next: ModelListState = { ...state, query };
	const matches = visibleModelMatches(rows, next);
	return { ...next, selectedValue: keepOrFirst(matches, state.selectedValue) };
}

/** Toggle short/all view on Tab, keeping the query and selected row when still present (#61). */
export function toggleModelListView(state: ModelListState, rows: readonly PickerRow[]): ModelListState {
	const view: ModelListView = state.view === "short" ? "all" : "short";
	const next: ModelListState = { ...state, view };
	const matches = visibleModelMatches(rows, next);
	return { ...next, selectedValue: keepOrFirst(matches, state.selectedValue) };
}

/** Move highlight by one row up or down within the visible matches (#61). */
export function moveModelListSelection(
	state: ModelListState,
	rows: readonly PickerRow[],
	delta: -1 | 1,
): ModelListState {
	const matches = visibleModelMatches(rows, state);
	if (matches.length === 0) return state;
	const index = matches.findIndex((match) => match.row.value === state.selectedValue);
	const nextIndex =
		index < 0 ? (delta > 0 ? 0 : matches.length - 1) : Math.max(0, Math.min(matches.length - 1, index + delta));
	const target = matches[nextIndex];
	return target ? { ...state, selectedValue: target.row.value } : state;
}

/** Highlight one row by its `value` on pointer click (#61). */
export function selectModelListRow(state: ModelListState, value: string): ModelListState {
	return state.selectedValue === value ? state : { ...state, selectedValue: value };
}

function defaultThinkingForRow(row: PickerRow, activeThinking?: ThinkingLevel): ThinkingLevel | undefined {
	const levels = row.thinkingLevels;
	if (levels.length === 0) return undefined;
	if (activeThinking !== undefined && levels.includes(activeThinking)) return activeThinking;
	if (activeThinking !== undefined && activeThinking !== "off") {
		const targetRank = THINKING_LEVELS.indexOf(activeThinking);
		let best = levels[0];
		for (const level of levels) {
			if (THINKING_LEVELS.indexOf(level) <= targetRank) best = level;
		}
		return best;
	}
	return levels.includes("off") ? "off" : levels[0];
}

/** Effective thinking level shown on a row, or undefined when the model has no thinking control (#61). */
export function chosenThinkingLevel(
	row: PickerRow,
	state: ModelListState,
	activeThinking?: ThinkingLevel,
): ThinkingLevel | undefined {
	if (row.thinkingLevels.length === 0) return undefined;
	const stored = state.thinkingByValue[row.value];
	if (stored !== undefined && row.thinkingLevels.includes(stored)) return stored;
	return defaultThinkingForRow(row, activeThinking);
}

/** Step the selected row's thinking level with Left/Right (#61). */
export function stepSelectedThinking(
	state: ModelListState,
	rows: readonly PickerRow[],
	delta: -1 | 1,
	activeThinking?: ThinkingLevel,
): ModelListState {
	const row = selectedModelRow(rows, state);
	if (row === null || row.thinkingLevels.length <= 1) return state;
	const current = chosenThinkingLevel(row, state, activeThinking);
	const index = current !== undefined ? row.thinkingLevels.indexOf(current) : 0;
	const bounded = Math.max(0, Math.min(row.thinkingLevels.length - 1, (index < 0 ? 0 : index) + delta));
	const nextLevel = row.thinkingLevels[bounded];
	if (nextLevel === undefined || nextLevel === current) return state;
	return {
		...state,
		thinkingByValue: { ...state.thinkingByValue, [row.value]: nextLevel },
	};
}

/** Currently highlighted row within the visible matches, or null when nothing matches (#61). */
export function selectedModelRow(rows: readonly PickerRow[], state: ModelListState): PickerRow | null {
	if (state.selectedValue === null) return null;
	const matches = visibleModelMatches(rows, state);
	return matches.find((match) => match.row.value === state.selectedValue)?.row ?? null;
}

/** Build the `{ connection, model, thinkingLevel? }` payload on Enter or Apply (#61). */
export function pickSelectedModel(
	state: ModelListState,
	rows: readonly PickerRow[],
	activeThinking?: ThinkingLevel,
): ModelListPick | null {
	const row = selectedModelRow(rows, state);
	if (row === null || !row.selectable || row.model === "") return null;
	const thinkingLevel = chosenThinkingLevel(row, state, activeThinking);
	return {
		connection: row.connection,
		model: row.model,
		...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
	};
}

/**
 * Config changes for a picker selection. When switching connection or model onto a row that offers more than one
 * thinking level, always send the displayed `thinkingLevel` so ACP replaces any stale requested level that had clamped
 * to the previous model's effective level (#61).
 */
export function modelListChanges(
	draft: RouteDraft,
	reported: RouteDraft,
	thinkingLevels?: readonly string[],
): SetConfigOption[] {
	const changes = conversationChanges(draft, reported, thinkingLevels);
	const routeChanged =
		draft.connection !== reported.connection || (draft.model !== "" && draft.model !== reported.model);
	if (
		routeChanged &&
		draft.thinking !== "" &&
		thinkingLevels !== undefined &&
		thinkingLevels.length > 1 &&
		thinkingLevels.includes(draft.thinking) &&
		!changes.some((change) => change.configId === "thinkingLevel")
	) {
		changes.push({ configId: "thinkingLevel", value: draft.thinking });
	}
	return changes;
}

/** Display badge for a row's short-list mark, or null for rows outside the short list (#61). */
export function pickerMarkLabel(mark: PickerMark | null): string | null {
	switch (mark) {
		case "active":
			return "active";
		case "favorite":
			return "favourite";
		case "recent":
			return "recent";
		case "default":
			return "default";
		case null:
			return null;
	}
}

/** Formatted rate per million tokens, or the funding word when there are no per-token rates (#61). */
export function pickerPriceText(row: PickerRow): string {
	return row.price !== "" ? row.price : row.funding;
}

/** Compact context window size, or null when unknown (#61). */
export function formatPickerContext(windowSize: number | null): string | null {
	if (windowSize === null || !Number.isFinite(windowSize) || windowSize <= 0) return null;
	if (windowSize >= 1_000_000) {
		const millions = windowSize / 1_000_000;
		return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
	}
	if (windowSize >= 1_000) return `${Math.round(windowSize / 1_000)}k`;
	return String(Math.round(windowSize));
}

/** Compact T/V/R capability letters for tools, images and reasoning (#61). */
export function pickerCapsText(caps: PickerRow["caps"]): string {
	const letters: string[] = [];
	if (caps.tools) letters.push("T");
	if (caps.images) letters.push("V");
	if (caps.reasoning) letters.push("R");
	return letters.join("");
}

/** Human-readable data-class label shared with the terminal (#50, #61). */
export function pickerDataClassText(row: PickerRow): string {
	return dataClassWord(row.dataClass);
}
