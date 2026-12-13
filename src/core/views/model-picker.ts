// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The model picker's rows as every surface sees them (terminal picker, ACP `_pancode/models/list`, the web app), their
 * one fixed order and the filter over them (#61). Pure and browser-safe: imports no Node builtin, so the GUI client
 * imports it directly. The providers domain builds the rows (`buildPickerRows`); this module only orders and filters.
 */

import type { DataClassFact } from "../data-class.js";
import type { ThinkingLevel } from "./thinking-levels.js";

/** Why a row is in the short list, strongest first; null for a row only the full list shows. */
export type PickerMark = "active" | "favorite" | "recent" | "default";

/** How a route is paid for. A free route reads "no charge", never "local": price says nothing about where data goes (#50). */
export type PickerFunding = "subscription" | "rates" | "no charge" | "unpriced";

export interface PickerRow {
	/** `connection/model`, or the bare connection id for a connection with no model to choose. */
	value: string;
	connection: string;
	/** Wire model id; empty for a connection with no model. */
	model: string;
	/** Display name when it adds words the model id does not carry. */
	label?: string;
	/** Short runtime name (`LM Studio`, `Anthropic`). */
	runtime: string;
	mark: PickerMark | null;
	/** Position inside its mark: favourites in settings order, recents newest first; 0 for active and default. */
	rank: number;
	/** In the short list (favourites, recents, active, each connection's default). */
	short: boolean;
	/** True on every row of the connection the active route uses, so the full list puts that connection first. */
	connectionActive: boolean;
	/** Rates per million tokens rendered by `renderRatesPerMillion`, or empty when there are none to show. */
	price: string;
	funding: PickerFunding;
	dataClass: DataClassFact;
	contextWindow: number | null;
	caps: { tools: boolean; images: boolean; reasoning: boolean };
	/** Levels this model accepts, weakest first; empty when it has no thinking control. */
	thinkingLevels: ThinkingLevel[];
	selectable: boolean;
	/** Why the row cannot be chosen, when `selectable` is false. */
	refusal?: string;
}

/** Which of a row's fields a filter matched, so a surface can say why the row is there. */
export type PickerMatchField = "model" | "name" | "connection" | "runtime";

export interface PickerMatch {
	row: PickerRow;
	on: PickerMatchField;
}

const MARK_ORDER: Record<PickerMark, number> = { active: 0, favorite: 1, recent: 2, default: 3 };

function connectionOrder(rows: ReadonlyArray<PickerRow>): Map<string, number> {
	const ids = [...new Set(rows.map((row) => row.connection))];
	const active = new Set(rows.filter((row) => row.connectionActive).map((row) => row.connection));
	ids.sort((a, b) => (active.has(a) ? 0 : 1) - (active.has(b) ? 0 : 1) || a.localeCompare(b));
	return new Map(ids.map((id, index) => [id, index]));
}

/**
 * One fixed order with no health in it (#61). The short list comes first: the active model, favourites in settings
 * order, recents newest first, then each connection's default model. Every other row follows, grouped by connection
 * (the active connection first, the rest by id) and in the order the builder gave them inside a connection. Each row
 * appears once, so the short view is `rows.filter((row) => row.short)` and the full view is the whole result.
 */
export function orderPickerRows(rows: ReadonlyArray<PickerRow>): PickerRow[] {
	const byConnection = connectionOrder(rows);
	const indexed = rows.map((row, index) => ({ row, index }));
	const short = indexed.filter(({ row }) => row.short && row.mark !== null);
	const rest = indexed.filter(({ row }) => !(row.short && row.mark !== null));
	short.sort(
		(a, b) =>
			MARK_ORDER[a.row.mark ?? "default"] - MARK_ORDER[b.row.mark ?? "default"] ||
			a.row.rank - b.row.rank ||
			(byConnection.get(a.row.connection) ?? 0) - (byConnection.get(b.row.connection) ?? 0) ||
			a.index - b.index,
	);
	rest.sort(
		(a, b) =>
			(byConnection.get(a.row.connection) ?? 0) - (byConnection.get(b.row.connection) ?? 0) || a.index - b.index,
	);
	return [...short, ...rest].map(({ row }) => row);
}

const FIELD_ORDER: ReadonlyArray<PickerMatchField> = ["model", "name", "connection", "runtime"];

function fieldText(row: PickerRow, field: PickerMatchField): string {
	switch (field) {
		case "model":
			return row.model.toLowerCase();
		case "name":
			return (row.label ?? "").toLowerCase();
		case "connection":
			return row.connection.toLowerCase();
		case "runtime":
			return row.runtime.toLowerCase();
	}
}

function startsAWord(text: string, word: string): boolean {
	return text.startsWith(word) || text.split(/[/\s:_.-]+/u).some((part) => part.startsWith(word));
}

/**
 * Rows a query names, in the order given, prefix matches first (#61). Every word of the query must appear in one of
 * four fields: model id, display name, connection, runtime. `on` is the first of those fields holding every word, or
 * else the field holding the first word, so a surface can show why the row matched.
 */
export function filterPickerRows(rows: ReadonlyArray<PickerRow>, query: string): PickerMatch[] {
	const words = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
	if (words.length === 0) return rows.map((row) => ({ row, on: "model" }));
	const prefix: PickerMatch[] = [];
	const contains: PickerMatch[] = [];
	for (const row of rows) {
		const texts = FIELD_ORDER.map((field) => ({ field, text: fieldText(row, field) }));
		if (!words.every((word) => texts.some(({ text }) => text.includes(word)))) continue;
		const first = words[0] ?? "";
		const whole = texts.find(({ text }) => words.every((word) => text.includes(word)));
		const hit = whole ?? texts.find(({ text }) => text.includes(first));
		if (hit === undefined) continue;
		(startsAWord(hit.text, first) ? prefix : contains).push({ row, on: hit.field });
	}
	return [...prefix, ...contains];
}
