// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The model picker's table: which columns a width carries, and the header, rows and selected-row continuation they
 * draw (#61).
 */

import { formatCount } from "../../core/format-time.js";
import type { PickerMatchField } from "../../core/views/model-picker.js";
import type { ConnectionHealthStatus } from "../../domains/providers/index.js";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../../engine/tui.js";
import type { PancodeToken, TableCell, TableColumn } from "../theme/index.js";
import { chip, fitIdentityLabel, GLYPH, padAnsi, pancodeTheme, tableRows } from "../theme/index.js";
import type { ModelRow } from "./model-selector-model.js";
import { getDistinctModelName } from "./model-selector-model.js";

const MODEL_MIN_WIDTH = 14;
/**
 * Every other column pair is separated by an explicit space. The model cell
 * instead relies on its own padding, so a label that fills the column exactly
 * butts straight against the ctx figure. The gutter is reserved inside the
 * model cell, which keeps the header and the rows on the same column stops.
 */
const MODEL_COL_GUTTER = 1;
const CONTEXT_COL_WIDTH = 7;
const PRICE_COL_WIDTH_NARROW = 10;
const PRICE_COL_WIDTH_WIDE = 14;
const PRICE_COL_WIDTH_MAX = 18;
const CAPS_COL_WIDTH = 4;
const DATA_COL_WIDTH_NARROW = 6;
const DATA_COL_WIDTH_WIDE = 22;
const DATA_COL_WIDTH_MAX = 24;
const CONNECTION_COL_WIDTH_NARROW = 8;
const CONNECTION_COL_WIDTH_WIDE = 12;
const CONNECTION_COL_WIDTH_MAX = 24;
const RUNTIME_COL_WIDTH_NARROW = 10;
const RUNTIME_COL_WIDTH_MEDIUM = 14;
const RUNTIME_COL_WIDTH_WIDE = 18;
const RUNTIME_COL_WIDTH_MAX = 28;
const SELECTED_PREFIX_WIDTH = 4;

/** Cells between table columns. */
const MODEL_TABLE_GAP = 2;

export interface ModelTableEntry {
	row: ModelRow;
	on?: PickerMatchField;
}

export function healthToken(status: ConnectionHealthStatus): PancodeToken {
	switch (status) {
		case "healthy":
			return "success";
		case "degraded":
			return "warning";
		case "down":
			return "error";
		default:
			return "annotation";
	}
}

interface ModelLayout {
	modelWidth: number;
	showPrice: boolean;
	showData: boolean;
	showConnection: boolean;
	showRuntime: boolean;
	priceWidth: number;
	dataWidth: number;
	connectionWidth: number;
	runtimeWidth: number;
}

/**
 * Which columns a width can carry (#61). The model id is the column the operator reads, so it is sized last from what
 * the other columns leave; at narrow widths runtime drops first, then connection, then the data class, then price.
 */
function modelLayout(
	width: number,
	content?: { model: number; price: number; data: number; connection: number; runtime: number },
): ModelLayout {
	const fixed = columnLayout(
		width,
		Math.min(content?.price ?? PRICE_COL_WIDTH_WIDE, width >= 100 ? PRICE_COL_WIDTH_WIDE : PRICE_COL_WIDTH_NARROW),
		Math.min(content?.data ?? DATA_COL_WIDTH_WIDE, width >= 100 ? DATA_COL_WIDTH_WIDE : DATA_COL_WIDTH_NARROW),
		width >= 92 ? CONNECTION_COL_WIDTH_WIDE : CONNECTION_COL_WIDTH_NARROW,
		width >= 96 ? RUNTIME_COL_WIDTH_WIDE : width >= 78 ? RUNTIME_COL_WIDTH_MEDIUM : RUNTIME_COL_WIDTH_NARROW,
	);
	if (content === undefined) return fixed;
	// A wide picker cut `offline-audit` to `offline-aud…` with forty idle cells in
	// the model column. When every id still fits whole, the optional columns take
	// the width their own text needs instead of a fixed stop.
	const fitted = columnLayout(
		width,
		Math.min(content.price, PRICE_COL_WIDTH_MAX),
		Math.min(content.data, DATA_COL_WIDTH_MAX),
		Math.min(content.connection, CONNECTION_COL_WIDTH_MAX),
		Math.min(content.runtime, RUNTIME_COL_WIDTH_MAX),
	);
	const idsWhole = fitted.modelWidth - MODEL_COL_GUTTER >= Math.max(MODEL_MIN_WIDTH, content.model);
	return fitted.showConnection && fitted.showRuntime && idsWhole ? fitted : fixed;
}

function columnLayout(
	width: number,
	priceWidth: number,
	dataWidth: number,
	connectionWidth: number,
	runtimeWidth: number,
): ModelLayout {
	let showPrice = true;
	let showData = true;
	let showConnection = true;
	let showRuntime = true;
	const modelWidthFor = (): number => {
		let fixed = SELECTED_PREFIX_WIDTH + MODEL_TABLE_GAP + CONTEXT_COL_WIDTH + MODEL_TABLE_GAP + CAPS_COL_WIDTH;
		if (showPrice) fixed += MODEL_TABLE_GAP + priceWidth;
		if (showData) fixed += MODEL_TABLE_GAP + dataWidth;
		if (showConnection) fixed += MODEL_TABLE_GAP + connectionWidth;
		if (showRuntime) fixed += MODEL_TABLE_GAP + runtimeWidth;
		return width - fixed;
	};
	let modelWidth = modelWidthFor();
	if (modelWidth < MODEL_MIN_WIDTH && showRuntime) {
		showRuntime = false;
		modelWidth = modelWidthFor();
	}
	if (modelWidth < MODEL_MIN_WIDTH && showConnection) {
		showConnection = false;
		modelWidth = modelWidthFor();
	}
	if (modelWidth < MODEL_MIN_WIDTH && showData) {
		showData = false;
		modelWidth = modelWidthFor();
	}
	if (modelWidth < MODEL_MIN_WIDTH && showPrice) {
		showPrice = false;
		modelWidth = modelWidthFor();
	}
	return {
		modelWidth: Math.max(1, modelWidth),
		showPrice,
		showData,
		showConnection,
		showRuntime,
		priceWidth,
		dataWidth,
		connectionWidth,
		runtimeWidth,
	};
}

// The active, favorite and recent marks keep one fixed column. Scoped and
// default remain words in the selected row's detail instead of run-origin marks.
function activeMark(row: ModelRow): string {
	const theme = pancodeTheme();
	if (row.mark === "active") return theme.fg("selectedOption", GLYPH.ok);
	if (row.mark === "favorite" || row.favorite) return theme.fg("annotation", GLYPH.favorite);
	if (row.mark === "recent") return theme.fg("annotation", GLYPH.recent);
	return " ";
}

function modelLabelParts(row: ModelRow): { id: string; distinctName?: string; plain: string } {
	const id = row.model.length > 0 ? row.model : "(no model ids)";
	const distinctName = row.model.length > 0 ? getDistinctModelName(row.model, row.label) : undefined;
	return distinctName ? { id, distinctName, plain: `${id} (${distinctName})` } : { id, plain: id };
}

function queryWordsOf(query: string): string[] {
	return query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
}

/** Paint `text` with every case-insensitive occurrence of `words` styled bold (#61). */
function paintWithMatches(
	text: string,
	words: ReadonlyArray<string>,
	paintNormal: (part: string) => string,
	paintBold: (part: string) => string,
): string {
	if (words.length === 0 || text.length === 0) return paintNormal(text);
	const lower = text.toLowerCase();
	const spans: Array<[number, number]> = [];
	for (const word of words) {
		let from = 0;
		while (from < lower.length) {
			const at = lower.indexOf(word, from);
			if (at < 0) break;
			spans.push([at, at + word.length]);
			from = at + word.length;
		}
	}
	if (spans.length === 0) return paintNormal(text);
	spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	const merged: Array<[number, number]> = [];
	for (const [start, end] of spans) {
		const prev = merged.at(-1);
		if (prev !== undefined && start <= prev[1]) prev[1] = Math.max(prev[1], end);
		else merged.push([start, end]);
	}
	let out = "";
	let cursor = 0;
	for (const [start, end] of merged) {
		if (start > cursor) out += paintNormal(text.slice(cursor, start));
		out += paintBold(text.slice(start, end));
		cursor = end;
	}
	if (cursor < text.length) out += paintNormal(text.slice(cursor));
	return out;
}

function formatModelCell(
	row: ModelRow,
	maxWidth: number,
	selected: boolean,
	theme: ReturnType<typeof pancodeTheme>,
	matchWords: ReadonlyArray<string>,
): string {
	const { id, distinctName } = modelLabelParts(row);
	const state = row.selectable ? "normal" : "disabled";
	const styleIdNormal = (text: string): string =>
		selected
			? theme.style("selectedOption", text, { bold: true, bg: "selectionBackground" })
			: theme.fg("menuOption", text, state);
	const styleIdBold = (text: string): string =>
		selected
			? theme.style("selectedOption", text, { bold: true, bg: "selectionBackground" })
			: theme.style("menuOption", text, { bold: true, state });
	const styleId = (text: string): string => paintWithMatches(text, matchWords, styleIdNormal, styleIdBold);
	if (!distinctName) return styleId(fitIdentityLabel(id, maxWidth));
	const idWidth = visibleWidth(id);
	const suffix = ` (${distinctName})`;
	const styleSuffixNormal = (text: string): string =>
		selected ? theme.style("annotation", text, { bg: "selectionBackground" }) : theme.fg("muted", text, state);
	const styleSuffixBold = (text: string): string =>
		selected
			? theme.style("annotation", text, { bold: true, bg: "selectionBackground" })
			: theme.style("menuOption", text, { bold: true, state });
	const styleSuffix = (text: string): string => paintWithMatches(text, matchWords, styleSuffixNormal, styleSuffixBold);
	if (idWidth + visibleWidth(suffix) <= maxWidth) return `${styleId(id)}${styleSuffix(suffix)}`;
	const nameRoom = maxWidth - idWidth - 3;
	if (nameRoom >= 2) {
		const clipped = truncateToWidth(distinctName, nameRoom, GLYPH.ellipsis);
		return `${styleId(id)}${styleSuffix(` (${clipped})`)}`;
	}
	return styleId(fitIdentityLabel(id, maxWidth));
}

function contextText(row: ModelRow): string {
	return row.contextWindow !== null && Number.isFinite(row.contextWindow) && row.contextWindow > 0
		? formatCount(row.contextWindow)
		: "?";
}

/** The ctx cell: a bare count under its header, `128k`, or `?` for unknown. */
function contextCell(row: ModelRow): string {
	const text = contextText(row);
	return pancodeTheme().fg(text === "?" ? "unknownValue" : "counter", text);
}

function priceText(row: ModelRow): string {
	if (row.price.length > 0) return row.price;
	switch (row.funding) {
		case "subscription":
			return "subscription";
		case "no charge":
			return "no charge";
		default:
			return "?";
	}
}

function priceCell(row: ModelRow): string {
	const text = priceText(row);
	const theme = pancodeTheme();
	if (text === "?") return theme.fg("unknownValue", text);
	if (row.price.length > 0) return theme.fg("counter", text);
	return theme.fg("annotation", text);
}

/** Three letters only: tools, vision (images) and reasoning (#61). */
function capabilityBadges(caps: ModelRow["caps"]): string {
	let badges = "";
	if (caps.tools) badges += "T";
	if (caps.images) badges += "V";
	if (caps.reasoning) badges += "R";
	return badges.length > 0 ? badges : "-";
}

/** The table for one job: the model, where it runs as the width allows, then why it suits the job or cannot do it. */
function jobTableLines(
	rows: ReadonlyArray<ModelRow>,
	selectedIndex: number,
	width: number,
	words: ReadonlyArray<string>,
): string[] {
	const theme = pancodeTheme();
	const modelWidth = Math.min(
		Math.max(MODEL_MIN_WIDTH, ...rows.map((row) => visibleWidth(modelLabelParts(row).plain))),
		Math.max(MODEL_MIN_WIDTH, Math.floor(width * 0.45) - SELECTED_PREFIX_WIDTH),
	);
	const modelColumn = SELECTED_PREFIX_WIDTH + modelWidth;
	return tableRows(
		theme,
		{
			header: true,
			gap: MODEL_TABLE_GAP,
			columns: [
				{ label: `${" ".repeat(SELECTED_PREFIX_WIDTH)}model`, min: modelColumn, max: modelColumn, priority: 5 },
				{ label: "connection", min: CONNECTION_COL_WIDTH_WIDE, max: CONNECTION_COL_WIDTH_MAX, priority: 3 },
				{ label: "ctx", align: "right", min: CONTEXT_COL_WIDTH, max: CONTEXT_COL_WIDTH, priority: 2 },
				{ label: "data", min: DATA_COL_WIDTH_NARROW, max: DATA_COL_WIDTH_MAX, priority: 1 },
				{ label: "for this job", min: 16, priority: 4, wrap: "cut" },
			],
			rows: rows.map((row, index) => {
				const selected = index === selectedIndex;
				const pointer = selected ? theme.style("selectedOption", GLYPH.cursor, { bg: "selectionBackground" }) : " ";
				return [
					`${pointer} ${activeMark(row)} ${formatModelCell(row, modelWidth, selected, theme, words)}`,
					theme.fg("modelIdentity", row.connection),
					contextCell(row),
					theme.fg("annotation", row.bucket),
					theme.fg(row.selectable ? "body" : "warning", row.fit ?? ""),
				];
			}),
		},
		width,
	);
}

/**
 * The model table: cursor and mark lead the model id in one cell, so the id starts on the same column as its header;
 * ctx, price, caps, data class, connection and runtime follow as the width allows (#61). The id keeps its tail when it
 * must shorten, because the suffix is what tells two builds apart.
 */
export function modelTableLines(
	entries: ReadonlyArray<ModelTableEntry>,
	selectedIndex: number,
	width: number,
	query = "",
): string[] {
	const theme = pancodeTheme();
	const rows = entries.map((entry) => entry.row);
	const words = queryWordsOf(query);
	if (rows.some((row) => row.fit !== undefined)) return jobTableLines(rows, selectedIndex, width, words);
	const longest = (values: ReadonlyArray<string>, header: string): number =>
		Math.max(header.length, ...values.map((value) => visibleWidth(value)));
	const layout = modelLayout(width, {
		model: longest(
			rows.map((row) => modelLabelParts(row).plain),
			"model",
		),
		price: longest(
			rows.map((row) => priceText(row)),
			"price",
		),
		data: longest(
			rows.map((row) => row.bucket),
			"data",
		),
		connection: longest(
			rows.map((row) => row.connection),
			"connection",
		),
		runtime: longest(
			rows.map((row) => row.runtime),
			"runtime",
		),
	});
	const modelColumnWidth = SELECTED_PREFIX_WIDTH + layout.modelWidth;
	const columns: TableColumn[] = [
		{ label: `${" ".repeat(SELECTED_PREFIX_WIDTH)}model`, min: modelColumnWidth, max: modelColumnWidth, priority: 10 },
		{ label: "ctx", align: "right", min: CONTEXT_COL_WIDTH, max: CONTEXT_COL_WIDTH, priority: 6 },
		...(layout.showPrice
			? [{ label: "price", min: layout.priceWidth, max: layout.priceWidth, priority: 4 } satisfies TableColumn]
			: []),
		{ label: "caps", min: CAPS_COL_WIDTH, max: CAPS_COL_WIDTH, priority: 5 },
		...(layout.showData
			? [{ label: "data", min: layout.dataWidth, max: layout.dataWidth, priority: 3 } satisfies TableColumn]
			: []),
		...(layout.showConnection
			? [
					{
						label: "connection",
						min: layout.connectionWidth,
						max: layout.connectionWidth,
						priority: 2,
					} satisfies TableColumn,
				]
			: []),
		...(layout.showRuntime
			? [{ label: "runtime", min: layout.runtimeWidth, max: layout.runtimeWidth, priority: 1 } satisfies TableColumn]
			: []),
	];
	const badges = rows.map((row) => capabilityBadges(row.caps));
	const table = entries.map((entry, index): Array<string | TableCell> => {
		const { row, on } = entry;
		const selected = index === selectedIndex;
		const pointer = selected ? theme.style("selectedOption", GLYPH.cursor, { bg: "selectionBackground" }) : " ";
		const matchWords = on === "model" || on === "name" ? words : [];
		const model = formatModelCell(row, Math.max(1, layout.modelWidth - MODEL_COL_GUTTER), selected, theme, matchWords);
		return [
			`${pointer} ${activeMark(row)} ${model}`,
			contextCell(row),
			...(layout.showPrice ? [priceCell(row)] : []),
			{ text: badges[index] ?? "-", tone: "muted" },
			...(layout.showData ? [theme.fg("annotation", row.bucket)] : []),
			...(layout.showConnection ? [theme.fg("modelIdentity", row.connection)] : []),
			...(layout.showRuntime ? [{ text: row.runtime, tone: "muted" } satisfies TableCell] : []),
		];
	});
	const lines = tableRows(theme, { columns, rows: table, header: true, gap: MODEL_TABLE_GAP }, width);
	const chosen = entries[selectedIndex];
	// Header and divider lead; no column wraps, so every row is one line after them.
	const at = 2 + selectedIndex;
	if (chosen === undefined || lines[at] === undefined) return lines;
	// The model column as the table drew it: its natural width, bounded by the layout's.
	const drawnModel = Math.min(
		modelColumnWidth,
		Math.max(visibleWidth(columns[0]?.label ?? ""), ...table.map((cells) => visibleWidth(String(cells[0] ?? "")))),
	);
	const drawnContext = Math.min(
		CONTEXT_COL_WIDTH,
		Math.max(visibleWidth("ctx"), ...table.map((cells) => visibleWidth(String(cells[1] ?? "")))),
	);
	const drawnPrice = layout.showPrice
		? Math.min(layout.priceWidth, Math.max(visibleWidth("price"), ...rows.map((row) => visibleWidth(priceText(row)))))
		: 0;
	const drawnCaps = Math.min(CAPS_COL_WIDTH, Math.max(visibleWidth("caps"), ...badges.map((b) => visibleWidth(b))));
	// The focused row rebuilt below keeps the column stops the table drew, which follow its content, not the maximums.
	const whole = selectedRowLines(
		chosen,
		layout,
		width,
		{
			model: drawnModel - SELECTED_PREFIX_WIDTH,
			context: drawnContext,
			price: drawnPrice,
			caps: drawnCaps,
		},
		words,
	);
	return whole === null ? lines : [...lines.slice(0, at), ...whole, ...lines.slice(at + 1)];
}

function alignRight(text: string, width: number): string {
	return `${" ".repeat(Math.max(0, width - visibleWidth(text)))}${text}`;
}

/**
 * The selected row with its model and connection printed whole, or null when the table's own row already does. The
 * picker is where the full route is always one key away (Alt+M), so the row the cursor is on never shortens the id
 * or loses the connection to a narrow column. It stays one row when it can, giving up runtime, data class and price;
 * ctx and caps keep their place beside the id. When the connection still does not fit beside them it moves to a
 * continuation row under the id, and an id wider than the row wraps rather than being cut (#61).
 */
function selectedRowLines(
	entry: ModelTableEntry,
	layout: ModelLayout,
	width: number,
	drawn: { model: number; context: number; price: number; caps: number },
	words: ReadonlyArray<string>,
): string[] | null {
	const { row, on } = entry;
	const theme = pancodeTheme();
	const { id, distinctName, plain } = modelLabelParts(row);
	const idRoom = Math.max(1, layout.modelWidth - MODEL_COL_GUTTER);
	const idFits = visibleWidth(plain) <= idRoom;
	const connectionFits = layout.showConnection && visibleWidth(row.connection) <= layout.connectionWidth;
	if (idFits && connectionFits) return null;
	const gap = " ".repeat(MODEL_TABLE_GAP);
	const lead = `${theme.style("selectedOption", GLYPH.cursor, { bg: "selectionBackground" })} ${activeMark(row)} `;
	const matchWords = on === "model" || on === "name" ? words : [];
	const styledId = theme.style("selectedOption", id, { bold: true, bg: "selectionBackground" });
	const styledSuffix = distinctName
		? paintWithMatches(
				` (${distinctName})`,
				matchWords,
				(part) => theme.style("annotation", part, { bg: "selectionBackground" }),
				(part) => theme.style("annotation", part, { bold: true, bg: "selectionBackground" }),
			)
		: "";
	const model = `${styledId}${styledSuffix}`;
	const connection = theme.fg("modelIdentity", row.connection);
	// While the id fits its column the row keeps the column stops; past it the cells follow the id at the gap.
	const modelCell = idFits ? padAnsi(model, drawn.model) : `${model}${" ".repeat(MODEL_COL_GUTTER)}`;
	const ctx = alignRight(contextCell(row), drawn.context);
	const price = layout.showPrice ? padAnsi(priceCell(row), drawn.price) : null;
	const caps = padAnsi(chip(theme, capabilityBadges(row.caps), "muted"), drawn.caps);
	const data = layout.showData ? padAnsi(theme.fg("annotation", row.bucket), layout.dataWidth) : null;
	const runtime = layout.showRuntime ? chip(theme, row.runtime, "muted") : null;
	const fit = (line: string): boolean => visibleWidth(line) <= width;
	const join = (cells: ReadonlyArray<string | null>): string =>
		cells
			.filter((cell): cell is string => cell !== null)
			.join(gap)
			.trimEnd();
	for (const line of [
		join([`${lead}${modelCell}`, ctx, price, caps, data, connection, runtime]),
		join([`${lead}${modelCell}`, ctx, price, caps, data, connection]),
		join([`${lead}${modelCell}`, ctx, price, caps, connection]),
		join([`${lead}${modelCell}`, ctx, caps, connection]),
	]) {
		if (fit(line)) return [line];
	}
	const indent = " ".repeat(SELECTED_PREFIX_WIDTH);
	const room = Math.max(1, width - SELECTED_PREFIX_WIDTH);
	const first = join([`${lead}${modelCell}`, ctx, price, caps]);
	const compactFirst = join([`${lead}${modelCell}`, ctx, caps]);
	const idLines = fit(first)
		? [first]
		: fit(compactFirst)
			? [compactFirst]
			: wrapTextWithAnsi(model, room).map((part, index) => `${index === 0 ? lead : indent}${part}`);
	return [...idLines, ...wrapTextWithAnsi(connection, room).map((part) => `${indent}${part}`)];
}
