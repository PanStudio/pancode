// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The first sheet of an Excel workbook (.xlsx), read the way the CSV reader reads a delimited file: a header when
 * the first row looks like names, a few sample rows, and per column a type and its blank count. Shared strings,
 * inline strings, numbers, booleans and error values are read as text; a number whose cell format is a date stays
 * the serial day number Excel stores, and its column says so (`dateSerial`), so nothing invents a calendar.
 *
 * A workbook is a zip of XML parts, and neither has a reader in Node. This module reads only the members it needs
 * from the central directory, inflates each under a byte ceiling, and refuses what it does not understand
 * (encryption, zip64, other compression) instead of guessing: the file comes from the user's workspace, not a pin.
 */

import { readFile } from "node:fs/promises";
import { createInflateRaw } from "node:zlib";
import { headerLooksLikeNames } from "./csv.js";
import {
	type CellClass,
	type ColumnType,
	classifyCell,
	type DataRefusal,
	emptyCellHistogram,
	inferColumnType,
	refusal,
	refusalFromError,
	statDataFile,
} from "./shared.js";

/** The largest workbook file this reader opens. */
export const XLSX_MAX_BYTES = 8 * 1024 * 1024;
/** The most the sheet or the shared strings inflate to; a sheet past it is read up to there, shared strings are refused. */
const MEMBER_MAX_BYTES = 64 * 1024 * 1024;
/** The most the workbook, its relationships and its styles inflate to, read up to there: they only name parts and formats. */
const PART_MAX_BYTES = 8 * 1024 * 1024;
/** Columns tracked per row, as the CSV reader caps its own. */
const COLUMN_TRACK_CAP = 1_000;
const SAMPLE_TEXT_CAP = 512;
const DEFAULT_SAMPLE_ROWS = 10;
const DEFAULT_MAX_ROWS = 100_000;

export interface XlsxColumnReport {
	index: number;
	name: string;
	inferredType: ColumnType;
	/** Missing cells and empty strings. */
	empty: number;
	/** Missing-value tokens seen in text cells, by token. */
	sentinels: Record<string, number>;
	/** The column's dates are Excel serial day numbers (days since 1899-12-30), as stored. */
	dateSerial: boolean;
}

export interface XlsxInspectResult {
	ok: true;
	format: "xlsx";
	path: string;
	bytes: number;
	/** The sheet read: the workbook's first. */
	sheet: string;
	sheets: string[];
	header: string[] | null;
	columns: XlsxColumnReport[];
	/** Data rows read, header excluded. */
	rowsScanned: number;
	/** Data rows in the sheet; null when the read stopped at maxRows or at the member ceiling. */
	rowCount: number | null;
	/** First data rows as text, each cell capped; a missing cell is null. */
	sample: Array<Array<string | null>>;
	notes: string[];
}

export interface XlsxInspectOptions {
	maxRows?: number;
	sampleRows?: number;
	signal?: AbortSignal | undefined;
}

interface ZipMember {
	method: number;
	flags: number;
	compressedSize: number;
	localOffset: number;
}

class XlsxRefusal extends Error {}

function fail(message: string): never {
	throw new XlsxRefusal(message);
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

/** The central directory's members by name; only stored and deflated, unencrypted, non-zip64 members are kept. */
function zipMembers(buffer: Buffer): Map<string, ZipMember> {
	let eocd = -1;
	for (let at = buffer.length - 22; at >= Math.max(0, buffer.length - 22 - 0xffff); at -= 1)
		if (buffer.readUInt32LE(at) === EOCD_SIGNATURE) {
			eocd = at;
			break;
		}
	if (eocd < 0) fail("not an xlsx workbook: no zip directory");
	const count = buffer.readUInt16LE(eocd + 10);
	let cursor = buffer.readUInt32LE(eocd + 16);
	const members = new Map<string, ZipMember>();
	for (let index = 0; index < count; index += 1) {
		if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CENTRAL_SIGNATURE)
			fail("the workbook's zip directory is malformed");
		const nameLength = buffer.readUInt16LE(cursor + 28);
		const name = buffer.toString("utf8", cursor + 46, cursor + 46 + nameLength);
		const member = {
			flags: buffer.readUInt16LE(cursor + 8),
			method: buffer.readUInt16LE(cursor + 10),
			compressedSize: buffer.readUInt32LE(cursor + 20),
			localOffset: buffer.readUInt32LE(cursor + 42),
		};
		members.set(name, member);
		cursor += 46 + nameLength + buffer.readUInt16LE(cursor + 30) + buffer.readUInt16LE(cursor + 32);
	}
	return members;
}

/** A member's text, inflated up to `ceiling` bytes; `truncated` when it holds more. */
async function memberText(
	buffer: Buffer,
	member: ZipMember,
	name: string,
	ceiling: number,
): Promise<{ text: string; truncated: boolean }> {
	if (member.flags & 0x1) fail(`${name} is encrypted`);
	if (member.compressedSize === 0xffffffff || member.localOffset === 0xffffffff) fail(`${name} needs zip64`);
	const at = member.localOffset;
	if (at + 30 > buffer.length || buffer.readUInt32LE(at) !== LOCAL_SIGNATURE) fail(`${name} has a malformed header`);
	const start = at + 30 + buffer.readUInt16LE(at + 26) + buffer.readUInt16LE(at + 28);
	const data = buffer.subarray(start, start + member.compressedSize);
	if (data.length !== member.compressedSize) fail(`${name} runs past the end of the file`);
	if (member.method === 0) {
		const truncated = data.length > ceiling;
		return { text: data.subarray(0, ceiling).toString("utf8"), truncated };
	}
	if (member.method !== 8) fail(`${name} uses zip compression method ${member.method}`);
	const { bytes, truncated } = await new Promise<{ bytes: Buffer; truncated: boolean }>((resolve, reject) => {
		const inflate = createInflateRaw();
		const chunks: Buffer[] = [];
		let size = 0;
		let settled = false;
		inflate.on("data", (chunk: Buffer) => {
			if (settled) return;
			if (size + chunk.length >= ceiling) {
				chunks.push(chunk.subarray(0, ceiling - size));
				settled = true;
				inflate.destroy();
				resolve({ bytes: Buffer.concat(chunks), truncated: true });
				return;
			}
			chunks.push(chunk);
			size += chunk.length;
		});
		inflate.on("end", () => {
			if (settled) return;
			settled = true;
			resolve({ bytes: Buffer.concat(chunks), truncated: false });
		});
		inflate.on("error", (error) => {
			if (settled) return;
			settled = true;
			reject(new XlsxRefusal(`${name} does not inflate: ${error.message}`));
		});
		inflate.end(data);
	});
	return { text: bytes.toString("utf8"), truncated };
}

const ENTITY = /&(?:#x([0-9a-fA-F]{1,6})|#(\d{1,7})|(lt|gt|amp|quot|apos));/gu;
const NAMED: Readonly<Record<string, string>> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
/** OOXML escapes a character XML cannot carry as `_xHHHH_`. */
const OOXML_ESCAPE = /_x([0-9A-Fa-f]{4})_/gu;

function unescapeXml(text: string): string {
	return text
		.replace(ENTITY, (_, hex: string | undefined, decimal: string | undefined, name: string | undefined) => {
			if (name !== undefined) return NAMED[name] ?? "";
			const code = hex !== undefined ? Number.parseInt(hex, 16) : Number(decimal);
			return code <= 0x10ffff ? String.fromCodePoint(code) : "";
		})
		.replace(OOXML_ESCAPE, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

const attributePatterns = new Map<string, RegExp>();

function attribute(tag: string, name: string): string | undefined {
	let pattern = attributePatterns.get(name);
	if (pattern === undefined) {
		pattern = new RegExp(`\\s${name}="([^"]*)"`, "u");
		attributePatterns.set(name, pattern);
	}
	const match = pattern.exec(tag);
	return match?.[1] === undefined ? undefined : unescapeXml(match[1]);
}

interface XmlElement {
	attributes: string;
	/** Undefined for a self-closing tag. */
	body: string | undefined;
	start: number;
	end: number;
}

/**
 * Each `name` element in document order, namespace prefix allowed. The workbook is untrusted, so the scan stays
 * linear: attributes stop at the next `<`, and each closing tag is searched once from its opening tag. Backtracking
 * patterns over the same input held the event loop for seconds on a kilobyte of unclosed tags.
 */
function* elements(xml: string, name: string): Generator<XmlElement> {
	const open = new RegExp(`<(?:\\w+:)?${name}\\b([^<>]*?)(/?)>`, "gu");
	const close = new RegExp(`</(?:\\w+:)?${name}>`, "gu");
	// Once a tag is left unclosed no later one can close, but later self-closing tags still count.
	let unclosed = false;
	for (let tag = open.exec(xml); tag !== null; tag = open.exec(xml)) {
		const attributes = tag[1] ?? "";
		if (tag[2] === "/") {
			yield { attributes, body: undefined, start: tag.index, end: open.lastIndex };
			continue;
		}
		if (unclosed) continue;
		close.lastIndex = open.lastIndex;
		const end = close.exec(xml);
		if (end === null) {
			unclosed = true;
			continue;
		}
		yield { attributes, body: xml.slice(open.lastIndex, end.index), start: tag.index, end: close.lastIndex };
		open.lastIndex = close.lastIndex;
	}
}

/** The body of the first `name` element that has one. */
function firstBody(xml: string, name: string): string | undefined {
	for (const element of elements(xml, name)) if (element.body !== undefined) return element.body;
	return undefined;
}

/** The text of a rich or plain string item: its `<t>` runs, phonetic guides left out. */
function itemText(xml: string): string {
	let runs = "";
	let from = 0;
	for (const guide of elements(xml, "rPh")) {
		runs += xml.slice(from, guide.start);
		from = guide.end;
	}
	runs += xml.slice(from);
	let text = "";
	for (const run of elements(runs, "t")) text += run.body ?? "";
	return unescapeXml(text);
}

/** Built-in number formats that show a date or a time. */
const DATE_FORMAT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 30, 36, 45, 46, 47, 50, 57]);

/** Whether a custom number format shows a date or time: a d, m, y, h or s outside quotes, escapes and colours. */
function isDateFormat(code: string): boolean {
	const bare = code
		.replace(/"[^"]*"/gu, "")
		.replace(/\\./gu, "")
		.replace(/\[(?!h\]|m\]|s\])[^[\]]*\]/giu, "");
	return /[dmyhs]/iu.test(bare) && !/^general$/iu.test(bare.trim());
}

/** For each cell style index, whether it formats a number as a date. */
function dateStyles(styles: string | null): boolean[] {
	if (styles === null) return [];
	const custom = new Map<number, string>();
	for (const format of elements(styles, "numFmt")) {
		const id = Number(attribute(format.attributes, "numFmtId"));
		const code = attribute(format.attributes, "formatCode");
		if (Number.isInteger(id) && code !== undefined) custom.set(id, code);
	}
	return [...elements(firstBody(styles, "cellXfs") ?? "", "xf")].map((xf) => {
		const id = Number(attribute(xf.attributes, "numFmtId") ?? "0");
		const code = custom.get(id);
		return code !== undefined ? isDateFormat(code) : DATE_FORMAT_IDS.has(id);
	});
}

/** 0-based column of a cell reference such as `AB12`; null when it names none. */
function columnOf(reference: string | undefined): number | null {
	const letters = reference === undefined ? null : /^([A-Z]{1,3})\d*$/u.exec(reference)?.[1];
	if (letters == null) return null;
	let column = 0;
	for (const letter of letters) column = column * 26 + (letter.charCodeAt(0) - 64);
	return column - 1;
}

/** A path inside the package named by a relationship target, relative to `xl/` unless it starts with `/`. */
function packagePath(target: string): string {
	const parts: string[] = [];
	for (const part of (target.startsWith("/") ? target.slice(1) : `xl/${target}`).split("/")) {
		if (part === "..") parts.pop();
		else if (part !== "." && part !== "") parts.push(part);
	}
	return parts.join("/");
}

interface Cell {
	text: string;
	cls: CellClass;
	dateSerial: boolean;
}

function cellOf(attributes: string, body: string, shared: readonly string[], dates: readonly boolean[]): Cell {
	const type = attribute(attributes, "t") ?? "n";
	const value = firstBody(body, "v");
	switch (type) {
		case "s": {
			const text = shared[Number(value)] ?? "";
			return { text, cls: classifyText(text), dateSerial: false };
		}
		case "inlineStr": {
			const text = itemText(firstBody(body, "is") ?? "");
			return { text, cls: classifyText(text), dateSerial: false };
		}
		case "str":
		case "e": {
			const text = unescapeXml(value ?? "");
			return { text, cls: type === "e" || text.length > 0 ? classifyText(text) : "empty", dateSerial: false };
		}
		case "b":
			return value === undefined
				? { text: "", cls: "empty", dateSerial: false }
				: { text: value === "1" ? "TRUE" : "FALSE", cls: "boolean", dateSerial: false };
		case "d":
			return { text: unescapeXml(value ?? ""), cls: value ? "date" : "empty", dateSerial: false };
		default: {
			if (value === undefined || value.length === 0) return { text: "", cls: "empty", dateSerial: false };
			const text = value.trim();
			if (dates[Number(attribute(attributes, "s") ?? "0")] === true) return { text, cls: "date", dateSerial: true };
			return { text, cls: /^[+-]?\d+$/u.test(text) ? "integer" : "float", dateSerial: false };
		}
	}
}

/** A text cell's class: empty, a missing-value token, or a string, never re-read as a number. */
function classifyText(text: string): CellClass {
	if (text.length === 0) return "empty";
	return classifyCell(text) === "sentinel" ? "sentinel" : "string";
}

/** Cells and shared strings handled between yields, so a large sheet never holds the caller's event loop for long. */
const STEP_CELLS = 20_000;
const STEP_STRINGS = 5_000;

async function breathe(signal: AbortSignal | undefined): Promise<void> {
	await new Promise<void>((resolve) => setImmediate(resolve));
	signal?.throwIfAborted();
}

const cap = (text: string): string => (text.length <= SAMPLE_TEXT_CAP ? text : `${text.slice(0, SAMPLE_TEXT_CAP)}…`);

async function readWorkbook(path: string, options: XlsxInspectOptions): Promise<XlsxInspectResult | DataRefusal> {
	const stat = statDataFile(path);
	if ("ok" in stat) return stat;
	if (stat.size > XLSX_MAX_BYTES)
		return refusal("selection-too-large", `the workbook is larger than ${XLSX_MAX_BYTES / (1024 * 1024)} MiB`, {
			path,
		});
	const buffer = await readFile(path);
	const members = zipMembers(buffer);
	const text = async (name: string, ceiling = PART_MAX_BYTES): Promise<{ text: string; truncated: boolean } | null> => {
		const member = members.get(name);
		return member === undefined ? null : memberText(buffer, member, name, ceiling);
	};
	const workbook = await text("xl/workbook.xml");
	if (workbook === null) fail("not an xlsx workbook: no xl/workbook.xml");
	const sheets = [...elements(workbook.text, "sheet")].map((sheet) => ({
		name: attribute(sheet.attributes, "name") ?? "",
		id: attribute(sheet.attributes, "r:id"),
	}));
	const first = sheets[0];
	if (first === undefined) fail("the workbook holds no sheet");
	const rels = (await text("xl/_rels/workbook.xml.rels"))?.text ?? "";
	const relationships = [...elements(rels, "Relationship")].map((relationship) => ({
		id: attribute(relationship.attributes, "Id"),
		type: attribute(relationship.attributes, "Type") ?? "",
		target: attribute(relationship.attributes, "Target") ?? "",
	}));
	const sheetTarget = relationships.find((relationship) => relationship.id === first.id)?.target;
	const sheetPath = sheetTarget === undefined ? "xl/worksheets/sheet1.xml" : packagePath(sheetTarget);
	const sharedTarget = relationships.find((relationship) => relationship.type.endsWith("/sharedStrings"))?.target;
	const stylesTarget = relationships.find((relationship) => relationship.type.endsWith("/styles"))?.target;
	const sharedXml = await text(
		sharedTarget === undefined ? "xl/sharedStrings.xml" : packagePath(sharedTarget),
		MEMBER_MAX_BYTES,
	);
	if (sharedXml?.truncated) fail(`the shared strings inflate past ${MEMBER_MAX_BYTES / (1024 * 1024)} MiB`);
	const shared: string[] = [];
	for (const item of elements(sharedXml?.text ?? "", "si")) {
		if (shared.length % STEP_STRINGS === 0) await breathe(options.signal);
		shared.push(itemText(item.body ?? ""));
	}
	const dates = dateStyles(
		(await text(stylesTarget === undefined ? "xl/styles.xml" : packagePath(stylesTarget)))?.text ?? null,
	);
	const sheet = await text(sheetPath, MEMBER_MAX_BYTES);
	if (sheet === null) fail(`the workbook names ${sheetPath} for its first sheet, which it does not hold`);
	// A cut sheet is read up to its last whole row; a cut opening tag left at the end matches no row.
	const data = sheet.truncated ? sheet.text.slice(0, sheet.text.lastIndexOf("row>") + "row>".length) : sheet.text;

	const maxRows = Math.max(1, Math.floor(options.maxRows ?? DEFAULT_MAX_ROWS));
	const sampleRows = Math.max(0, Math.floor(options.sampleRows ?? DEFAULT_SAMPLE_ROWS));
	const histograms: Array<Record<CellClass, number>> = [];
	const sentinels: Array<Record<string, number>> = [];
	const serials: boolean[] = [];
	const sample: Array<Array<string | null>> = [];
	let header: string[] | null = null;
	let width = 0;
	let rowsScanned = 0;
	let stopped = false;
	let expected = 1;
	const notes: string[] = [];
	const record = (cells: Array<Cell | undefined>): void => {
		width = Math.min(COLUMN_TRACK_CAP, Math.max(width, cells.length));
		for (let column = 0; column < width; column += 1) {
			const cell = cells[column];
			const histogram = histograms[column] ?? emptyCellHistogram();
			histograms[column] = histogram;
			const cls = cell?.cls ?? "empty";
			histogram[cls] += 1;
			if (cls === "sentinel" && cell !== undefined) {
				const held = sentinels[column] ?? {};
				sentinels[column] = held;
				held[cell.text] = (held[cell.text] ?? 0) + 1;
			}
			if (cell?.dateSerial) serials[column] = true;
		}
		if (sample.length < sampleRows)
			sample.push(cells.slice(0, COLUMN_TRACK_CAP).map((cell) => (cell === undefined ? null : cap(cell.text))));
		rowsScanned += 1;
	};
	let work = 0;
	/** Whether a step of cells has been handled since the last yield, counting `units` more. */
	const due = (units: number): boolean => {
		work += units;
		if (work < STEP_CELLS) return false;
		work = 0;
		return true;
	};
	let headerRead = false;
	for (const row of elements(data, "row")) {
		if (due(width + 1)) await breathe(options.signal);
		const number = Number(attribute(row.attributes, "r") ?? expected);
		const cells: Array<Cell | undefined> = [];
		let next = 0;
		for (const cell of elements(row.body ?? "", "c")) {
			if (due(1)) await breathe(options.signal);
			const column = columnOf(attribute(cell.attributes, "r")) ?? next;
			next = column + 1;
			if (column >= COLUMN_TRACK_CAP) continue;
			cells[column] = cellOf(cell.attributes, cell.body ?? "", shared, dates);
		}
		if (!headerRead) {
			headerRead = true;
			// The sheet starts where its first row is; rows above it are not blank data.
			expected = number;
			const names = Array.from(cells, (cell) => cell?.text.trim() ?? "");
			if (headerLooksLikeNames(names)) {
				header = names;
				width = names.length;
				expected = number + 1;
				continue;
			}
		}
		// Rows the sheet leaves out between two it holds are blank rows.
		for (let gap = expected; gap < number && rowsScanned < maxRows; gap += 1) {
			record([]);
			if (due(width)) await breathe(options.signal);
		}
		expected = number + 1;
		if (rowsScanned >= maxRows) {
			stopped = true;
			break;
		}
		record(cells);
	}
	if (sheet.truncated) notes.push(`the sheet inflates past ${MEMBER_MAX_BYTES / (1024 * 1024)} MiB; read up to there`);
	if (serials.some(Boolean)) notes.push("date columns hold Excel serial day numbers (days since 1899-12-30)");
	const columns: XlsxColumnReport[] = Array.from({ length: Math.max(width, header?.length ?? 0) }, (_, index) => {
		const histogram = histograms[index] ?? emptyCellHistogram();
		// A column that first appears below the top was blank in every row read before it.
		const filled = Object.entries(histogram).reduce((sum, [cls, count]) => (cls === "empty" ? sum : sum + count), 0);
		histogram.empty = rowsScanned - filled;
		return {
			index,
			name: header?.[index] || `column_${index + 1}`,
			inferredType: inferColumnType(histogram),
			empty: histogram.empty,
			sentinels: sentinels[index] ?? {},
			dateSerial: serials[index] === true,
		};
	});
	return {
		ok: true,
		format: "xlsx",
		path,
		bytes: stat.size,
		sheet: first.name,
		sheets: sheets.map((entry) => entry.name),
		header,
		columns,
		rowsScanned,
		rowCount: stopped || sheet.truncated ? null : rowsScanned,
		sample,
		notes,
	};
}

/** The first sheet of an .xlsx workbook: header, sample rows, and each column's type and blanks, within bounds. */
export async function inspectXlsx(
	path: string,
	options: XlsxInspectOptions = {},
): Promise<XlsxInspectResult | DataRefusal> {
	try {
		return await readWorkbook(path, options);
	} catch (error) {
		if (error instanceof XlsxRefusal) return refusal("unsupported-format", error.message, { path });
		return refusalFromError(error, path, options.signal);
	}
}
