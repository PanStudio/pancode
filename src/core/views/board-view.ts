// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The board view document, `pancode.board.view/v1`: the one shape every board view arrives in, whether a core
 * builder made it in process or a pack's command printed it. The board pane, `/view` and the GUI render this
 * document and nothing else, so it carries no terminal or React import.
 *
 * A document is refused whole with the first reason found, never half-rendered: a pack command's stdout crosses a
 * trust boundary, so every string is plain text with no control bytes and every list has a ceiling.
 */

export const BOARD_VIEW_SCHEMA = "pancode.board.view/v1";

export type BoardStatusState = "ok" | "fail" | "pending" | "skipped";
export const BOARD_STATUS_STATES: ReadonlyArray<BoardStatusState> = ["ok", "fail", "pending", "skipped"];

export interface BoardStatusRow {
	label: string;
	state: BoardStatusState;
	detail?: string;
	/**
	 * Opening this row shows the same view one level down: a pack view's command reruns with this word appended to
	 * its argv, a core view's builder gets it as its argument. A course overview row opens one lab's checks this way.
	 */
	open?: string;
}

export interface BoardKeyValueRow {
	key: string;
	value: string;
}

export type BoardTableCell = string | number | null;

export interface BoardImageOutput {
	cell: number;
	index: number;
}

export type BoardSection =
	| { kind: "status"; title?: string; rows: BoardStatusRow[] }
	| { kind: "keyValue"; title?: string; rows: BoardKeyValueRow[] }
	| {
			kind: "table";
			title?: string;
			columns: string[];
			rows: BoardTableCell[][];
			/** Index into `rows` of the one row the view marks (the best model, the current lab). */
			highlight?: number;
			/** One entry per row: the word that opens it one level down, as a status row's `open`, or null (a totals row). */
			open?: Array<string | null>;
	  }
	| {
			kind: "image";
			title?: string;
			/** Relative to the session's working directory, forward slashes, never leaving it. */
			path: string;
			alt: string;
			/** Set when `path` is a notebook: which image output of which cell (both 1-based) the figure is. */
			output?: BoardImageOutput;
	  }
	| { kind: "text"; title?: string; text: string };

export type BoardSectionKind = BoardSection["kind"];

export interface BoardViewDocument {
	schema: typeof BOARD_VIEW_SCHEMA;
	title: string;
	subtitle?: string;
	/** ISO 8601 time the facts behind the view were read. */
	updatedAt?: string;
	sections: BoardSection[];
}

/** Ceilings a valid document stays within; a command printing more is refused, not clipped. */
export const BOARD_VIEW_LIMITS = Object.freeze({
	documentBytes: 512 * 1024,
	sections: 40,
	titleChars: 120,
	subtitleChars: 240,
	sectionTitleChars: 120,
	statusRows: 500,
	labelChars: 200,
	detailChars: 400,
	openChars: 120,
	keyValueRows: 500,
	keyChars: 120,
	valueChars: 2000,
	columns: 16,
	columnChars: 80,
	tableRows: 1000,
	cellChars: 400,
	pathChars: 400,
	altChars: 400,
	textChars: 16_000,
});

export type BoardViewValidation = { ok: true; document: BoardViewDocument } | { ok: false; reason: string };

// C0, DEL, C1 and Unicode line separators; a text section admits only the newline.
// biome-ignore lint/suspicious/noControlCharactersInRegex: Reject terminal controls at the document boundary.
const CONTROL = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/u;
// biome-ignore lint/suspicious/noControlCharactersInRegex: Same set without the newline.
const CONTROL_EXCEPT_NEWLINE = /[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029]/u;
/** An `open` word is appended to a command's argv, so it stays one plain token. */
const OPEN_WORD = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/u;

class Refusal extends Error {}

function refuse(at: string, message: string): never {
	throw new Refusal(`${at} ${message}`);
}

function record(value: unknown, at: string, allowed: ReadonlyArray<string>): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) refuse(at, "must be an object");
	const fields = value as Record<string, unknown>;
	for (const key of Object.keys(fields)) if (!allowed.includes(key)) refuse(at, `has unknown key '${key}'`);
	return fields;
}

function text(value: unknown, at: string, max: number, options: { empty?: boolean; multiline?: boolean } = {}): string {
	if (typeof value !== "string") refuse(at, "must be a string");
	if (!options.empty && value.trim().length === 0) refuse(at, "must not be empty");
	if (value.length > max) refuse(at, `is longer than ${max} characters`);
	if ((options.multiline ? CONTROL_EXCEPT_NEWLINE : CONTROL).test(value)) refuse(at, "holds a control character");
	return value;
}

function optionalText(value: unknown, at: string, max: number): string | undefined {
	return value === undefined ? undefined : text(value, at, max);
}

function list(value: unknown, at: string, max: number): unknown[] {
	if (!Array.isArray(value)) refuse(at, "must be an array");
	if (value.length > max) refuse(at, `holds more than ${max} entries`);
	return value;
}

function relativePath(value: unknown, at: string): string {
	const path = text(value, at, BOARD_VIEW_LIMITS.pathChars);
	if (path.includes("\\") || path.startsWith("/") || /^[A-Za-z]:/u.test(path))
		refuse(at, "must be a project-relative path with forward slashes");
	if (path.split("/").some((part) => part === ".." || part === "")) refuse(at, "must stay inside the project");
	return path;
}

function openWord(value: unknown, at: string): string {
	const word = text(value, at, BOARD_VIEW_LIMITS.openChars);
	if (!OPEN_WORD.test(word)) refuse(at, "must be one word of letters, digits, '.', '_', ':' or '-'");
	return word;
}

function statusRow(value: unknown, at: string): BoardStatusRow {
	const raw = record(value, at, ["label", "state", "detail", "open"]);
	const state = raw.state;
	if (typeof state !== "string" || !(BOARD_STATUS_STATES as ReadonlyArray<string>).includes(state))
		refuse(`${at}.state`, `must be one of ${BOARD_STATUS_STATES.join(", ")}`);
	const detail = optionalText(raw.detail, `${at}.detail`, BOARD_VIEW_LIMITS.detailChars);
	const open = raw.open === undefined ? undefined : openWord(raw.open, `${at}.open`);
	return {
		label: text(raw.label, `${at}.label`, BOARD_VIEW_LIMITS.labelChars),
		state: state as BoardStatusState,
		...(detail !== undefined ? { detail } : {}),
		...(open !== undefined ? { open } : {}),
	};
}

function cell(value: unknown, at: string): BoardTableCell {
	if (value === null) return null;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) refuse(at, "must be a finite number");
		return value;
	}
	return text(value, at, BOARD_VIEW_LIMITS.cellChars, { empty: true });
}

function section(value: unknown, at: string): BoardSection {
	const kind = (value as { kind?: unknown } | null)?.kind;
	const title = (raw: Record<string, unknown>): { title?: string } => {
		const named = optionalText(raw.title, `${at}.title`, BOARD_VIEW_LIMITS.sectionTitleChars);
		return named === undefined ? {} : { title: named };
	};
	switch (kind) {
		case "status": {
			const raw = record(value, at, ["kind", "title", "rows"]);
			const rows = list(raw.rows, `${at}.rows`, BOARD_VIEW_LIMITS.statusRows);
			return { kind, ...title(raw), rows: rows.map((row, index) => statusRow(row, `${at}.rows[${index}]`)) };
		}
		case "keyValue": {
			const raw = record(value, at, ["kind", "title", "rows"]);
			const rows = list(raw.rows, `${at}.rows`, BOARD_VIEW_LIMITS.keyValueRows).map((row, index) => {
				const pair = record(row, `${at}.rows[${index}]`, ["key", "value"]);
				return {
					key: text(pair.key, `${at}.rows[${index}].key`, BOARD_VIEW_LIMITS.keyChars),
					value: text(pair.value, `${at}.rows[${index}].value`, BOARD_VIEW_LIMITS.valueChars, { empty: true }),
				};
			});
			return { kind, ...title(raw), rows };
		}
		case "table": {
			const raw = record(value, at, ["kind", "title", "columns", "rows", "highlight", "open"]);
			const columns = list(raw.columns, `${at}.columns`, BOARD_VIEW_LIMITS.columns).map((column, index) =>
				text(column, `${at}.columns[${index}]`, BOARD_VIEW_LIMITS.columnChars),
			);
			if (columns.length === 0) refuse(`${at}.columns`, "must name at least one column");
			const rows = list(raw.rows, `${at}.rows`, BOARD_VIEW_LIMITS.tableRows).map((row, index) => {
				const cells = list(row, `${at}.rows[${index}]`, columns.length);
				if (cells.length !== columns.length) refuse(`${at}.rows[${index}]`, `must hold ${columns.length} cells`);
				return cells.map((entry, column) => cell(entry, `${at}.rows[${index}][${column}]`));
			});
			const highlight = raw.highlight;
			if (
				highlight !== undefined &&
				(typeof highlight !== "number" || !Number.isInteger(highlight) || highlight < 0 || highlight >= rows.length)
			)
				refuse(`${at}.highlight`, "must be the index of one of its rows");
			let open: Array<string | null> | undefined;
			if (raw.open !== undefined) {
				const words = list(raw.open, `${at}.open`, BOARD_VIEW_LIMITS.tableRows);
				if (words.length !== rows.length) refuse(`${at}.open`, `must hold one entry per row (${rows.length})`);
				open = words.map((word, index) => (word === null ? null : openWord(word, `${at}.open[${index}]`)));
			}
			return {
				kind,
				...title(raw),
				columns,
				rows,
				...(highlight !== undefined ? { highlight } : {}),
				...(open !== undefined ? { open } : {}),
			};
		}
		case "image": {
			const raw = record(value, at, ["kind", "title", "path", "alt", "output"]);
			let output: BoardImageOutput | undefined;
			if (raw.output !== undefined) {
				const locator = record(raw.output, `${at}.output`, ["cell", "index"]);
				for (const key of ["cell", "index"] as const) {
					const number = locator[key];
					if (typeof number !== "number" || !Number.isInteger(number) || number < 1 || number > 100_000)
						refuse(`${at}.output.${key}`, "must be a whole number from 1");
				}
				output = { cell: locator.cell as number, index: locator.index as number };
			}
			return {
				kind,
				...title(raw),
				path: relativePath(raw.path, `${at}.path`),
				alt: text(raw.alt, `${at}.alt`, BOARD_VIEW_LIMITS.altChars),
				...(output !== undefined ? { output } : {}),
			};
		}
		case "text": {
			const raw = record(value, at, ["kind", "title", "text"]);
			return {
				kind,
				...title(raw),
				text: text(raw.text, `${at}.text`, BOARD_VIEW_LIMITS.textChars, { multiline: true }),
			};
		}
		default:
			refuse(`${at}.kind`, "must be one of status, keyValue, table, image, text");
	}
}

/** Validate a parsed value as a board view document; the reason names the first offending field. */
export function validateBoardView(value: unknown): BoardViewValidation {
	try {
		const raw = record(value, "document", ["schema", "title", "subtitle", "updatedAt", "sections"]);
		if (raw.schema !== BOARD_VIEW_SCHEMA) refuse("document.schema", `must be "${BOARD_VIEW_SCHEMA}"`);
		const subtitle = optionalText(raw.subtitle, "document.subtitle", BOARD_VIEW_LIMITS.subtitleChars);
		const updatedAt = optionalText(raw.updatedAt, "document.updatedAt", 40);
		if (updatedAt !== undefined && (!ISO_TIME.test(updatedAt) || Number.isNaN(Date.parse(updatedAt))))
			refuse("document.updatedAt", "must be an ISO 8601 time with a zone");
		const sections = list(raw.sections, "document.sections", BOARD_VIEW_LIMITS.sections);
		return {
			ok: true,
			document: {
				schema: BOARD_VIEW_SCHEMA,
				title: text(raw.title, "document.title", BOARD_VIEW_LIMITS.titleChars),
				...(subtitle !== undefined ? { subtitle } : {}),
				...(updatedAt !== undefined ? { updatedAt } : {}),
				sections: sections.map((entry, index) => section(entry, `document.sections[${index}]`)),
			},
		};
	} catch (error) {
		if (error instanceof Refusal) return { ok: false, reason: error.message };
		throw error;
	}
}

/** Parse and validate the text a command printed or a file holds. */
export function parseBoardView(source: string): BoardViewValidation {
	if (new TextEncoder().encode(source).length > BOARD_VIEW_LIMITS.documentBytes)
		return { ok: false, reason: `document is larger than ${BOARD_VIEW_LIMITS.documentBytes} bytes` };
	let value: unknown;
	try {
		value = JSON.parse(source);
	} catch (error) {
		return { ok: false, reason: `document is not JSON: ${error instanceof Error ? error.message : String(error)}` };
	}
	return validateBoardView(value);
}
