// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The board's layout model: a view document at a width becomes rows of role-tagged spans. The board pane and `/view`
 * paint the roles with their own theme; neither decides layout. Cell measurement comes from the caller, so this
 * module stays free of terminal code and every surface measures the way it draws.
 */

import type { SemanticRole } from "../theme-roles.js";
import type {
	BoardImageOutput,
	BoardSection,
	BoardStatusState,
	BoardTableCell,
	BoardViewDocument,
} from "./board-view.js";

export interface BoardSpan {
	text: string;
	role: SemanticRole;
}

export interface BoardRow {
	spans: BoardSpan[];
	/** Set on the first row of a status or table row that drills down; the cursor stops only on these. */
	open?: string;
	/**
	 * Set on the first row of an image section's caption, so a surface that draws pictures can put one there;
	 * `captionRows` is how many rows, this one included, the caption takes and a drawn picture replaces.
	 */
	image?: { path: string; output?: BoardImageOutput; captionRows: number };
}

export interface BoardGlyphs {
	ok: string;
	fail: string;
	pending: string;
	skipped: string;
	/** Marks a row that opens one level down. */
	opens: string;
	/** Marks a table's highlighted row. */
	highlight: string;
	image: string;
	rule: string;
	ellipsis: string;
}

export interface BoardTextMeasure {
	/** Terminal cells the plain text takes. */
	cells(text: string): number;
	/** The text cut to at most `cells`, ending a cut with the ellipsis. */
	fit(text: string, cells: number): string;
	/** The text broken into lines of at most `cells`. */
	wrap(text: string, cells: number): string[];
}

export interface BoardLayoutOptions {
	width: number;
	measure: BoardTextMeasure;
	glyphs: BoardGlyphs;
	/** For "updated" wording; tests pin it. */
	now?: Date;
}

const STATE_ROLE: Readonly<Record<BoardStatusState, SemanticRole>> = {
	ok: "success",
	fail: "error",
	pending: "activity",
	skipped: "metadata",
};

/** Widest a table column grows before its cells are cut. */
const COLUMN_MAX_CELLS = 40;
/** Narrowest a table column shrinks to before columns are dropped instead. */
const COLUMN_MIN_CELLS = 4;
/** Under this width a key/value row stacks the value under its key. */
const KEY_VALUE_SIDE_BY_SIDE = 30;

const span = (text: string, role: SemanticRole): BoardSpan => ({ text, role });

function pad(measure: BoardTextMeasure, text: string, cells: number, right = false): string {
	const fitted = measure.fit(text, cells);
	const room = " ".repeat(Math.max(0, cells - measure.cells(fitted)));
	return right ? `${room}${fitted}` : `${fitted}${room}`;
}

function cellText(cell: BoardTableCell): string {
	if (cell === null) return "";
	if (typeof cell === "number") return Number.isInteger(cell) ? String(cell) : String(Number(cell.toPrecision(6)));
	return cell;
}

/** "updated 14:05" today, with the date otherwise; local time, as the TUI's clocks read. */
function boardUpdatedWords(iso: string, now: Date = new Date()): string {
	const at = new Date(iso);
	const two = (value: number): string => String(value).padStart(2, "0");
	const clock = `${two(at.getHours())}:${two(at.getMinutes())}`;
	const sameDay =
		at.getFullYear() === now.getFullYear() && at.getMonth() === now.getMonth() && at.getDate() === now.getDate();
	return sameDay
		? `updated ${clock}`
		: `updated ${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${clock}`;
}

function statusRows(section: Extract<BoardSection, { kind: "status" }>, options: BoardLayoutOptions): BoardRow[] {
	const { width, measure, glyphs } = options;
	const rows: BoardRow[] = [];
	for (const row of section.rows) {
		const lead = `${glyphs[row.state]} `;
		const indent = " ".repeat(Math.min(measure.cells(lead), Math.max(0, width - 1)));
		const opens = row.open === undefined ? "" : ` ${glyphs.opens}`;
		// A label wraps rather than being cut: at 40 columns a check's name is the part the reader needs.
		const labels = measure.wrap(row.label, Math.max(1, width - measure.cells(lead) - measure.cells(opens)));
		const detail = row.detail ?? "";
		labels.forEach((line, index) => {
			const last = index === labels.length - 1;
			const spans: BoardSpan[] = [
				index === 0 ? span(lead, STATE_ROLE[row.state]) : span(indent, "body"),
				span(line, "body"),
			];
			if (last && opens.length > 0) spans.push(span(opens, "commandHint"));
			const used = spans.reduce((sum, part) => sum + measure.cells(part.text), 0);
			const inline = last && detail.length > 0 && used + 2 + measure.cells(detail) <= width;
			if (inline) spans.push(span(`  ${detail}`, "annotation"));
			rows.push({ spans, ...(index === 0 && row.open !== undefined ? { open: row.open } : {}) });
			if (last && detail.length > 0 && !inline)
				for (const text of measure.wrap(detail, Math.max(1, width - indent.length)))
					rows.push({ spans: [span(indent, "annotation"), span(text, "annotation")] });
		});
	}
	return rows;
}

function keyValueRows(section: Extract<BoardSection, { kind: "keyValue" }>, options: BoardLayoutOptions): BoardRow[] {
	const { width, measure } = options;
	const rows: BoardRow[] = [];
	if (width < KEY_VALUE_SIDE_BY_SIDE) {
		for (const row of section.rows) {
			rows.push({ spans: [span(measure.fit(row.key, width), "fieldName")] });
			for (const line of measure.wrap(row.value, Math.max(1, width - 2)))
				rows.push({ spans: [span("  ", "fieldValue"), span(line, "fieldValue")] });
		}
		return rows;
	}
	const keyCells = Math.min(Math.max(0, ...section.rows.map((row) => measure.cells(row.key))), Math.floor(width * 0.4));
	const valueCells = Math.max(1, width - keyCells - 2);
	for (const row of section.rows) {
		const lines = row.value.length === 0 ? [""] : measure.wrap(row.value, valueCells);
		lines.forEach((line, index) => {
			const key = index === 0 ? pad(measure, row.key, keyCells) : " ".repeat(keyCells);
			rows.push({ spans: [span(key, "fieldName"), span("  ", "fieldValue"), span(line, "fieldValue")] });
		});
	}
	return rows;
}

function tableRows(section: Extract<BoardSection, { kind: "table" }>, options: BoardLayoutOptions): BoardRow[] {
	const { width, measure, glyphs } = options;
	const cells = section.rows.map((row) => row.map(cellText));
	const marker = section.highlight === undefined ? 0 : measure.cells(glyphs.highlight) + 1;
	const opens = section.open?.some((word) => word !== null) === true;
	const trailing = opens ? measure.cells(glyphs.opens) + 1 : 0;
	const natural = section.columns.map((column, index) =>
		Math.min(COLUMN_MAX_CELLS, Math.max(measure.cells(column), ...cells.map((row) => measure.cells(row[index] ?? "")))),
	);
	let shown = natural.length;
	let widths = [...natural];
	const total = (list: number[]): number => list.reduce((sum, cells) => sum + cells, 0) + (list.length - 1) * 2;
	for (;;) {
		widths = natural.slice(0, shown);
		const room = width - marker - trailing;
		while (total(widths) > room) {
			const widest = widths.indexOf(Math.max(...widths));
			if ((widths[widest] ?? 0) <= COLUMN_MIN_CELLS) break;
			widths[widest] = (widths[widest] ?? 0) - 1;
		}
		if (total(widths) <= room || shown === 1) break;
		shown -= 1;
	}
	const numeric = section.columns.map(
		(_, index) =>
			section.rows.some((row) => typeof row[index] === "number") &&
			section.rows.every((row) => row[index] === null || typeof row[index] === "number"),
	);
	const line = (values: string[], role: (index: number) => SemanticRole, lead: string): BoardSpan[] => {
		const spans: BoardSpan[] = marker > 0 ? [span(pad(measure, lead, marker), "selectedOption")] : [];
		widths.forEach((cells, index) => {
			if (index > 0) spans.push(span("  ", "body"));
			spans.push(span(pad(measure, values[index] ?? "", cells, numeric[index]), role(index)));
		});
		return spans;
	};
	const rows: BoardRow[] = [
		{ spans: line(section.columns, () => "legend", "") },
		{ spans: [span(glyphs.rule.repeat(Math.max(1, Math.min(width, total(widths) + marker))), "divider")] },
	];
	cells.forEach((values, index) => {
		const marked = index === section.highlight;
		const open = section.open?.[index] ?? null;
		const spans = line(
			values,
			(column) => (marked ? "selectedOption" : numeric[column] ? "metricValue" : "body"),
			marked ? glyphs.highlight : "",
		);
		if (open !== null) spans.push(span(` ${glyphs.opens}`, "commandHint"));
		rows.push({ spans, ...(open !== null ? { open } : {}) });
	});
	if (shown < section.columns.length) {
		const hidden = section.columns.length - shown;
		rows.push({
			spans: [
				span(measure.fit(`${hidden} more ${hidden === 1 ? "column" : "columns"} past the pane's width`, width), "metadata"),
			],
		});
	}
	return rows;
}

/** An image section's caption, wrapped; its first row carries the picture's address for a surface that draws one. */
function captionRows(
	section: Extract<BoardSection, { kind: "image" }>,
	width: number,
	options: BoardLayoutOptions,
): BoardRow[] {
	const { measure, glyphs } = options;
	const lines = measure.wrap(section.alt, Math.max(1, width - 2));
	return lines.map((line, index) => ({
		spans: [span(index === 0 ? `${glyphs.image} ` : "  ", "artifactAction"), span(line, "body")],
		...(index === 0
			? {
					image: {
						path: section.path,
						...(section.output !== undefined ? { output: section.output } : {}),
						captionRows: lines.length,
					},
				}
			: {}),
	}));
}

function sectionRows(section: BoardSection, options: BoardLayoutOptions): BoardRow[] {
	const { width, measure } = options;
	switch (section.kind) {
		case "status":
			return statusRows(section, options);
		case "keyValue":
			return keyValueRows(section, options);
		case "table":
			return tableRows(section, options);
		case "image":
			return [
				...captionRows(section, width, options),
				...measure
					.wrap(
						section.output === undefined
							? section.path
							: `${section.path} cell ${section.output.cell} output ${section.output.index}`,
						Math.max(1, width - 2),
					)
					.map((line) => ({ spans: [span("  ", "workspacePath"), span(line, "workspacePath")] })),
			];
		case "text":
			return section.text
				.split("\n")
				.flatMap((paragraph) => (paragraph.length === 0 ? [""] : measure.wrap(paragraph, width)))
				.map((line) => ({ spans: [span(line, "body")] }));
	}
}

/** The whole document at `width`: its title block, then each section under its title, a blank row between. */
export function layoutBoardView(document: BoardViewDocument, options: BoardLayoutOptions): BoardRow[] {
	const width = Math.max(1, options.width);
	const sized = { ...options, width };
	const { measure } = options;
	const rows: BoardRow[] = measure.wrap(document.title, width).map((line) => ({ spans: [span(line, "heading")] }));
	if (document.subtitle !== undefined)
		for (const line of measure.wrap(document.subtitle, width)) rows.push({ spans: [span(line, "secondaryDescription")] });
	if (document.updatedAt !== undefined)
		rows.push({ spans: [span(measure.fit(boardUpdatedWords(document.updatedAt, options.now), width), "metadata")] });
	for (const section of document.sections) {
		rows.push({ spans: [] });
		if (section.title !== undefined)
			for (const line of measure.wrap(section.title, width)) rows.push({ spans: [span(line, "sectionHeading")] });
		rows.push(...sectionRows(section, sized));
	}
	return rows;
}
