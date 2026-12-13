// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The model picker's table: which columns a width carries, and the header, rows and selected-row continuation they
 * draw.
 */

import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../../engine/tui.js";
import type { TableCell, TableColumn } from "../theme/index.js";
import { chip, fitIdentityLabel, GLYPH, padAnsi, pancodeTheme, tableRows } from "../theme/index.js";
import type { ModelRow } from "./model-selector-model.js";
import { getDistinctModelName, RESIDENCY_TONES } from "./model-selector-model.js";

const MODEL_MIN_WIDTH = 14;
/**
 * Every other column pair is separated by an explicit space. The model cell
 * instead relies on its own padding, so a label that fills the column exactly
 * butts straight against the ctx figure. The gutter is reserved inside the
 * model cell, which keeps the header and the rows on the same column stops.
 */
const MODEL_COL_GUTTER = 1;
const CONTEXT_COL_WIDTH = 7;
const CAPS_COL_WIDTH = 5;
const STATE_COL_WIDTH = 8;
const DATA_COL_WIDTH_NARROW = 6;
const DATA_COL_WIDTH_WIDE = 22;
const DATA_COL_WIDTH_MAX = 24;
const CONNECTION_COL_WIDTH_NARROW = 8;
const CONNECTION_COL_WIDTH_WIDE = 12;
const RUNTIME_COL_WIDTH_NARROW = 10;
const RUNTIME_COL_WIDTH_MEDIUM = 14;
const RUNTIME_COL_WIDTH_WIDE = 18;
const CONNECTION_COL_WIDTH_MAX = 24;
const RUNTIME_COL_WIDTH_MAX = 28;
const SELECTED_PREFIX_WIDTH = 4;

interface ModelLayout {
	modelWidth: number;
	showState: boolean;
	showData: boolean;
	showConnection: boolean;
	showRuntime: boolean;
	dataWidth: number;
	connectionWidth: number;
	runtimeWidth: number;
}

/** Cells between table columns. */
const MODEL_TABLE_GAP = 2;

/**
 * Which columns a width can carry. The model id is the column the operator
 * reads, so it is sized last from what the fixed columns leave, and runtime,
 * data, then connection, drop whole when it would fall under `MODEL_MIN_WIDTH`.
 */
function modelLayout(
	width: number,
	hasState: boolean,
	content?: { model: number; data: number; connection: number; runtime: number },
): ModelLayout {
	const fixed = columnLayout(
		width,
		hasState,
		Math.min(content?.data ?? DATA_COL_WIDTH_WIDE, width >= 100 ? DATA_COL_WIDTH_WIDE : DATA_COL_WIDTH_NARROW),
		width >= 92 ? CONNECTION_COL_WIDTH_WIDE : CONNECTION_COL_WIDTH_NARROW,
		width >= 96 ? RUNTIME_COL_WIDTH_WIDE : width >= 78 ? RUNTIME_COL_WIDTH_MEDIUM : RUNTIME_COL_WIDTH_NARROW,
	);
	if (content === undefined) return fixed;
	// A wide picker cut `offline-audit` to `offline-aud…` with forty idle cells in
	// the model column. When every id still fits whole, the connection and runtime
	// columns take the width their own names need instead of a fixed stop.
	const fitted = columnLayout(
		width,
		hasState,
		Math.min(content.data, DATA_COL_WIDTH_MAX),
		Math.min(content.connection, CONNECTION_COL_WIDTH_MAX),
		Math.min(content.runtime, RUNTIME_COL_WIDTH_MAX),
	);
	const idsWhole = fitted.modelWidth - MODEL_COL_GUTTER >= Math.max(MODEL_MIN_WIDTH, content.model);
	return fitted.showConnection && fitted.showRuntime && idsWhole ? fitted : fixed;
}

function columnLayout(
	width: number,
	hasState: boolean,
	dataWidth: number,
	connectionWidth: number,
	runtimeWidth: number,
): ModelLayout {
	let showConnection = width >= 58;
	let showData = width >= 72;
	let showRuntime = width >= 68;
	let showState = hasState;
	const modelWidthFor = (): number => {
		let fixed = SELECTED_PREFIX_WIDTH + MODEL_TABLE_GAP + CONTEXT_COL_WIDTH + MODEL_TABLE_GAP + CAPS_COL_WIDTH;
		if (showState) fixed += MODEL_TABLE_GAP + STATE_COL_WIDTH;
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
	if (modelWidth < MODEL_MIN_WIDTH && showData) {
		showData = false;
		modelWidth = modelWidthFor();
	}
	// Whether the pick will wait on a load outlasts which connection serves it only once the id itself is at stake.
	if (modelWidth < MODEL_MIN_WIDTH && showConnection) {
		showConnection = false;
		modelWidth = modelWidthFor();
	}
	if (modelWidth < MODEL_MIN_WIDTH && showState) {
		showState = false;
		modelWidth = modelWidthFor();
	}
	return {
		modelWidth: Math.max(1, modelWidth),
		showState,
		showData,
		showConnection,
		showRuntime,
		dataWidth,
		connectionWidth,
		runtimeWidth,
	};
}

// The active, favorite and recent marks keep one fixed column. Scoped and
// default remain words in the selected row's detail instead of run-origin marks.
function activeMark(row: ModelRow): string {
	const theme = pancodeTheme();
	if (row.active) return theme.fg("selectedOption", GLYPH.ok);
	if (row.favorite) return theme.fg("annotation", GLYPH.favorite);
	if (row.recent) return theme.fg("annotation", GLYPH.recent);
	return " ";
}

function modelLabelParts(row: ModelRow): { id: string; distinctName?: string; plain: string } {
	const id = row.model.length > 0 ? row.model : "(no model ids)";
	const distinctName = row.model.length > 0 ? getDistinctModelName(row.model, row.displayName) : undefined;
	return distinctName ? { id, distinctName, plain: `${id} (${distinctName})` } : { id, plain: id };
}

function formatModelCell(
	row: ModelRow,
	maxWidth: number,
	selected: boolean,
	theme: ReturnType<typeof pancodeTheme>,
): string {
	const { id, distinctName } = modelLabelParts(row);
	const styleId = (text: string): string =>
		selected
			? theme.style("selectedOption", text, { bold: true, bg: "selectionBackground" })
			: theme.fg("menuOption", text, row.selectable ? "normal" : "disabled");
	if (!distinctName) return styleId(fitIdentityLabel(id, maxWidth));
	const idWidth = visibleWidth(id);
	const suffix = ` (${distinctName})`;
	const styleSuffix = (text: string): string =>
		selected
			? theme.style("annotation", text, { bg: "selectionBackground" })
			: theme.fg("muted", text, row.selectable ? "normal" : "disabled");
	if (idWidth + visibleWidth(suffix) <= maxWidth) return `${styleId(id)}${styleSuffix(suffix)}`;
	const nameRoom = maxWidth - idWidth - 3;
	if (nameRoom >= 2) {
		const clipped = truncateToWidth(distinctName, nameRoom, GLYPH.ellipsis);
		return `${styleId(id)}${styleSuffix(` (${clipped})`)}`;
	}
	return styleId(fitIdentityLabel(id, maxWidth));
}

/**
 * The model table: cursor and mark lead the model id in one cell, so the id
 * starts on the same column as its header; context and capabilities follow,
 * then the connection and runtime the width allows. The id keeps its tail when it
 * must shorten, because the suffix is what tells two builds apart.
 */
export function modelTableLines(rows: ReadonlyArray<ModelRow>, selectedIndex: number, width: number): string[] {
	const theme = pancodeTheme();
	const longest = (values: ReadonlyArray<string>, header: string): number =>
		Math.max(header.length, ...values.map((value) => visibleWidth(value)));
	const layout = modelLayout(
		width,
		rows.some((row) => row.residency != null),
		{
			model: longest(
				rows.map((row) => modelLabelParts(row).plain),
				"model",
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
				rows.map((row) => row.runtimeShortName),
				"runtime",
			),
		},
	);
	const modelColumnWidth = SELECTED_PREFIX_WIDTH + layout.modelWidth;
	const columns: TableColumn[] = [
		{ label: `${" ".repeat(SELECTED_PREFIX_WIDTH)}model`, min: modelColumnWidth, max: modelColumnWidth, priority: 10 },
		{ label: "ctx", align: "right", min: CONTEXT_COL_WIDTH, max: CONTEXT_COL_WIDTH, priority: 4 },
		{ label: "caps", min: CAPS_COL_WIDTH, max: CAPS_COL_WIDTH, priority: 3 },
		...(layout.showState
			? [{ label: "state", min: STATE_COL_WIDTH, max: STATE_COL_WIDTH, priority: 3 } satisfies TableColumn]
			: []),
		...(layout.showData
			? [{ label: "data", min: layout.dataWidth, max: layout.dataWidth, priority: 2 } satisfies TableColumn]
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
	const table = rows.map((row, index): Array<string | TableCell> => {
		const selected = index === selectedIndex;
		const pointer = selected ? theme.style("selectedOption", GLYPH.cursor, { bg: "selectionBackground" }) : " ";
		const model = formatModelCell(row, Math.max(1, layout.modelWidth - MODEL_COL_GUTTER), selected, theme);
		return [
			`${pointer} ${activeMark(row)} ${model}`,
			contextCell(row),
			{ text: row.badges, tone: "muted" },
			...(layout.showState ? [residencyCell(row)] : []),
			...(layout.showData ? [theme.fg("annotation", row.bucket)] : []),
			...(layout.showConnection ? [theme.fg("modelIdentity", row.connection)] : []),
			...(layout.showRuntime ? [{ text: row.runtimeShortName, tone: "muted" } satisfies TableCell] : []),
		];
	});
	const lines = tableRows(theme, { columns, rows: table, header: true, gap: MODEL_TABLE_GAP }, width);
	const chosen = rows[selectedIndex];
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
	const drawnCaps = Math.min(
		CAPS_COL_WIDTH,
		Math.max(visibleWidth("caps"), ...rows.map((row) => visibleWidth(row.badges))),
	);
	// The focused row rebuilt below keeps the column stops the table drew, which follow its content, not the maximums.
	const whole = selectedRowLines(chosen, layout, width, {
		model: drawnModel - SELECTED_PREFIX_WIDTH,
		context: drawnContext,
		caps: drawnCaps,
	});
	return whole === null ? lines : [...lines.slice(0, at), ...whole, ...lines.slice(at + 1)];
}

/** The ctx cell: a bare count under its header, `128k`, or `?` for unknown. */
function contextCell(row: ModelRow): string {
	return pancodeTheme().fg(
		row.context === "-" || row.context === "?" || row.context === "?ctx" ? "unknownValue" : "counter",
		row.context.replace(/ctx$/u, ""),
	);
}

function residencyCell(row: ModelRow): string {
	return row.residency ? pancodeTheme().fg(RESIDENCY_TONES[row.residency], row.residency) : "";
}

function alignRight(text: string, width: number): string {
	return `${" ".repeat(Math.max(0, width - visibleWidth(text)))}${text}`;
}

/**
 * The selected row with its model and connection printed whole, or null when the table's own row already does. The
 * picker is where the full route is always one key away (Alt+M), so the row the cursor is on never shortens the id
 * or loses the connection to a narrow column. It stays one row when it can, giving up runtime and then residency (the
 * status row under the table names the route and its health); ctx and caps keep their place beside the id. When the
 * connection still does not fit beside them it moves to a continuation row under the id, and an id wider than the row
 * wraps rather than being cut.
 */
function selectedRowLines(
	row: ModelRow,
	layout: ModelLayout,
	width: number,
	drawn: { model: number; context: number; caps: number },
): string[] | null {
	const theme = pancodeTheme();
	const { id, distinctName, plain } = modelLabelParts(row);
	const idRoom = Math.max(1, layout.modelWidth - MODEL_COL_GUTTER);
	const idFits = visibleWidth(plain) <= idRoom;
	const connectionFits = layout.showConnection && visibleWidth(row.connection) <= layout.connectionWidth;
	if (idFits && connectionFits) return null;
	const gap = " ".repeat(MODEL_TABLE_GAP);
	const lead = `${theme.style("selectedOption", GLYPH.cursor, { bg: "selectionBackground" })} ${activeMark(row)} `;
	const model = distinctName
		? `${theme.style("selectedOption", id, { bold: true, bg: "selectionBackground" })}${theme.style("annotation", ` (${distinctName})`, { bg: "selectionBackground" })}`
		: theme.style("selectedOption", id, { bold: true, bg: "selectionBackground" });
	const connection = theme.fg("modelIdentity", row.connection);
	// While the id fits its column the row keeps the column stops; past it the cells follow the id at the gap.
	const modelCell = idFits ? padAnsi(model, drawn.model) : `${model}${" ".repeat(MODEL_COL_GUTTER)}`;
	const facts = [alignRight(contextCell(row), drawn.context), padAnsi(chip(theme, row.badges, "muted"), drawn.caps)];
	const state = layout.showState ? padAnsi(residencyCell(row), STATE_COL_WIDTH) : null;
	const data = layout.showData ? padAnsi(theme.fg("annotation", row.bucket), layout.dataWidth) : null;
	const runtime = layout.showRuntime ? chip(theme, row.runtimeShortName, "muted") : null;
	const fit = (line: string): boolean => visibleWidth(line) <= width;
	const join = (cells: ReadonlyArray<string | null>): string =>
		cells
			.filter((cell): cell is string => cell !== null)
			.join(gap)
			.trimEnd();
	for (const line of [
		join([`${lead}${modelCell}`, ...facts, state, data, connection, runtime]),
		join([`${lead}${modelCell}`, ...facts, state, data, connection]),
		join([`${lead}${modelCell}`, ...facts, state, connection]),
		join([`${lead}${modelCell}`, ...facts, connection]),
	]) {
		if (fit(line)) return [line];
	}
	const indent = " ".repeat(SELECTED_PREFIX_WIDTH);
	const room = Math.max(1, width - SELECTED_PREFIX_WIDTH);
	const first = join([`${lead}${modelCell}`, ...facts]);
	const idLines = fit(first)
		? [first]
		: wrapTextWithAnsi(model, room).map((part, index) => `${index === 0 ? lead : indent}${part}`);
	return [...idLines, ...wrapTextWithAnsi(connection, room).map((part) => `${indent}${part}`)];
}
