// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * One sheet of an Excel workbook (.xlsx), read the way the CSV reader reads a delimited file: a header when the
 * first row looks like names, a few sample rows, and per column a type and its blank count. Shared strings, inline
 * strings, numbers, booleans and error values are read as text; inspect keeps a number whose cell format is a date
 * as the serial day number Excel stores, and its column says so (`dateSerial`), so nothing invents a calendar
 * there. As a table (stats and select) the same serials become ISO dates, honouring date1904 and Excel's
 * nonexistent 1900-02-29, and the result says it converted them.
 *
 * A workbook is a zip of XML parts, and neither has a reader in Node. This module reads the central directory
 * (zip64 included), inflates the small parts under a byte ceiling, and streams the shared strings and the sheet
 * through the inflater element by element, so a sheet of any size is read in bounded memory. It refuses what it does
 * not understand (encryption, other compression) instead of guessing: the file comes from the user's workspace.
 */

import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { createInflateRaw } from "node:zlib";
import { type CsvHeaderOption, headerLooksLikeNames, numericHeaderNote } from "./csv.js";
import {
	type CellClass,
	type ColumnType,
	capText,
	classifyCell,
	type DataRefusal,
	DataRefusalError,
	type DataViewFlags,
	emptyCellHistogram,
	exactView,
	inferColumnType,
	refusalFromError,
	refuse,
	resolveMaxRows,
	sampledView,
	statDataFile,
} from "./shared.js";
import {
	excelSerialCell,
	type Cell as TableCell,
	type TabularScanEnd,
	type TabularSource,
	textCell,
	valueCell,
} from "./tabular.js";

/** The largest workbook a caller that reads whole workbooks in its own process (the board profile) should open. */
export const XLSX_MAX_BYTES = 8 * 1024 * 1024;
/** The most the shared strings inflate to before the workbook is refused. */
const MEMBER_MAX_BYTES = 64 * 1024 * 1024;
/** The most the workbook, its relationships and its styles inflate to, read up to there: they only name parts and formats. */
const PART_MAX_BYTES = 8 * 1024 * 1024;
/** The largest zip central directory read. */
const DIRECTORY_MAX_BYTES = 16 * 1024 * 1024;
/** Columns tracked per row, as the CSV reader caps its own. */
const COLUMN_TRACK_CAP = 1_000;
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
	view: DataViewFlags;
	/** The sheet read: the one named, else the workbook's first. */
	sheet: string;
	sheets: string[];
	header: string[] | null;
	columns: XlsxColumnReport[];
	/** Data rows read, header excluded. */
	rowsScanned: number;
	/** Data rows in the sheet; null when the read stopped at maxRows. */
	rowCount: number | null;
	/** First data rows as text, each cell capped; a missing cell is null. */
	sample: Array<Array<string | null>>;
	notes: string[];
}

export interface XlsxInspectOptions {
	/** The sheet to read; the workbook's first when omitted. */
	sheet?: string;
	header?: CsvHeaderOption;
	/** Rows read before the view becomes sampled; null reads the whole sheet. */
	maxRows?: number | null;
	sampleRows?: number;
	signal?: AbortSignal | undefined;
}

interface ZipMember {
	method: number;
	flags: number;
	compressedSize: number;
	localOffset: number;
}

function fail(message: string): never {
	refuse("unsupported-format", message);
}

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const U32_MAX = 0xffffffff;

async function readRange(path: string, position: number, length: number): Promise<Buffer> {
	const handle = await open(path, "r");
	try {
		const buffer = Buffer.alloc(length);
		const { bytesRead } = await handle.read(buffer, 0, length, position);
		return buffer.subarray(0, bytesRead);
	} finally {
		await handle.close();
	}
}

/** A zip64 extended-information field's values, read in the order the spec lists them for the saturated fields. */
function zip64Values(extra: Buffer, wanted: number): number[] {
	for (let at = 0; at + 4 <= extra.length; ) {
		const id = extra.readUInt16LE(at);
		const size = extra.readUInt16LE(at + 2);
		if (id === 0x0001) {
			const values: number[] = [];
			for (let field = 0; field < wanted && at + 4 + field * 8 + 8 <= extra.length; field += 1) {
				values.push(Number(extra.readBigUInt64LE(at + 4 + field * 8)));
			}
			return values;
		}
		at += 4 + size;
	}
	return [];
}

/** The central directory's members by name, zip64 included. */
async function zipMembers(path: string, size: number): Promise<Map<string, ZipMember>> {
	const tailLength = Math.min(size, 22 + 0xffff + 20);
	const tail = await readRange(path, size - tailLength, tailLength);
	let eocd = -1;
	for (let at = tail.length - 22; at >= 0; at -= 1)
		if (tail.readUInt32LE(at) === EOCD_SIGNATURE) {
			eocd = at;
			break;
		}
	if (eocd < 0) fail("not an xlsx workbook: no zip directory");
	let count = tail.readUInt16LE(eocd + 10);
	let directorySize = tail.readUInt32LE(eocd + 12);
	let directoryOffset = tail.readUInt32LE(eocd + 16);
	if (count === 0xffff || directorySize === U32_MAX || directoryOffset === U32_MAX) {
		const locator = eocd - 20;
		if (locator < 0 || tail.readUInt32LE(locator) !== ZIP64_LOCATOR_SIGNATURE)
			fail("the workbook's zip64 directory has no locator");
		const record = await readRange(path, Number(tail.readBigUInt64LE(locator + 8)), 56);
		if (record.length < 56 || record.readUInt32LE(0) !== ZIP64_EOCD_SIGNATURE)
			fail("the workbook's zip64 directory is malformed");
		count = Number(record.readBigUInt64LE(32));
		directorySize = Number(record.readBigUInt64LE(40));
		directoryOffset = Number(record.readBigUInt64LE(48));
	}
	if (directorySize > DIRECTORY_MAX_BYTES) fail("the workbook's zip directory is too large");
	const directory = await readRange(path, directoryOffset, directorySize);
	const members = new Map<string, ZipMember>();
	let cursor = 0;
	for (let index = 0; index < count; index += 1) {
		if (cursor + 46 > directory.length || directory.readUInt32LE(cursor) !== CENTRAL_SIGNATURE)
			fail("the workbook's zip directory is malformed");
		const nameLength = directory.readUInt16LE(cursor + 28);
		const extraLength = directory.readUInt16LE(cursor + 30);
		const name = directory.toString("utf8", cursor + 46, cursor + 46 + nameLength);
		const sizes = [
			directory.readUInt32LE(cursor + 24),
			directory.readUInt32LE(cursor + 20),
			directory.readUInt32LE(cursor + 42),
		];
		const saturated = sizes.filter((value) => value === U32_MAX).length;
		if (saturated > 0) {
			const wide = zip64Values(
				directory.subarray(cursor + 46 + nameLength, cursor + 46 + nameLength + extraLength),
				saturated,
			);
			let next = 0;
			for (let field = 0; field < sizes.length; field += 1) {
				if (sizes[field] !== U32_MAX) continue;
				const value = wide[next];
				next += 1;
				if (value === undefined) fail(`${name} needs zip64 sizes its directory entry does not carry`);
				sizes[field] = value;
			}
		}
		members.set(name, {
			flags: directory.readUInt16LE(cursor + 8),
			method: directory.readUInt16LE(cursor + 10),
			compressedSize: sizes[1] as number,
			localOffset: sizes[2] as number,
		});
		cursor += 46 + nameLength + extraLength + directory.readUInt16LE(cursor + 32);
	}
	return members;
}

/** Where a member's data starts, after its local header. */
async function dataStart(path: string, member: ZipMember, name: string): Promise<number> {
	if (member.flags & 0x1) fail(`${name} is encrypted`);
	if (member.method !== 0 && member.method !== 8) fail(`${name} uses zip compression method ${member.method}`);
	const local = await readRange(path, member.localOffset, 30);
	if (local.length < 30 || local.readUInt32LE(0) !== LOCAL_SIGNATURE) fail(`${name} has a malformed header`);
	return member.localOffset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
}

/** A member's text as it inflates, chunk by chunk; `onBytes` is charged each chunk's inflated size. */
async function* memberChunks(
	path: string,
	member: ZipMember,
	name: string,
	onBytes?: (bytes: number) => void,
): AsyncGenerator<string> {
	const start = await dataStart(path, member, name);
	if (member.compressedSize === 0) return;
	const raw = createReadStream(path, { start, end: start + member.compressedSize - 1 });
	const inflate = member.method === 8 ? createInflateRaw() : null;
	if (inflate !== null) {
		raw.on("error", (error) => inflate.destroy(error));
		raw.pipe(inflate);
	}
	const decoder = new StringDecoder("utf8");
	try {
		for await (const chunk of inflate ?? raw) {
			const bytes = chunk as Buffer;
			onBytes?.(bytes.length);
			const text = decoder.write(bytes);
			if (text.length > 0) yield text;
		}
		const rest = decoder.end();
		if (rest.length > 0) yield rest;
	} catch (error) {
		if (error instanceof DataRefusalError) throw error;
		fail(`${name} does not inflate: ${error instanceof Error ? error.message : String(error)}`);
	} finally {
		inflate?.destroy();
		raw.destroy();
	}
}

/** A small part's whole text, up to `ceiling` inflated bytes. */
async function memberText(path: string, member: ZipMember, name: string, ceiling: number): Promise<string> {
	let text = "";
	let size = 0;
	for await (const chunk of memberChunks(path, member, name, (bytes) => (size += bytes))) {
		text += chunk;
		if (size >= ceiling) break;
	}
	return text;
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

/** Built-in number formats that show a date/time versus an elapsed duration. */
const DATE_FORMAT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 30, 36, 50, 57]);
const DURATION_FORMAT_IDS = new Set([45, 46, 47]);

type StyleKind = "date" | "duration" | null;

/** Whether a custom number format shows an elapsed duration (`[h]`, `[mm]`, `[ss]`) or a date/time. */
function formatKind(code: string): StyleKind {
	const unquoted = code.replace(/"[^"]*"/gu, "").replace(/\\./gu, "");
	if (/\[(?:h+|m+|s+)\]/iu.test(unquoted)) return "duration";
	const bare = unquoted.replace(/\[[^[\]]*\]/gu, "");
	return /[dmyhs]/iu.test(bare) && !/^general$/iu.test(bare.trim()) ? "date" : null;
}

/** For each cell style index, whether it formats a number as a date or as an elapsed duration. */
function styleKinds(styles: string | null): StyleKind[] {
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
		if (code !== undefined) return formatKind(code);
		if (DURATION_FORMAT_IDS.has(id)) return "duration";
		return DATE_FORMAT_IDS.has(id) ? "date" : null;
	});
}

/** Format an Excel elapsed duration (fractional days) as `H:MM:SS[.fff]`. */
function formatExcelDuration(text: string): string {
	const days = Number(text);
	if (!Number.isFinite(days)) return text;
	const sign = days < 0 ? "-" : "";
	const totalMillis = Math.round(Math.abs(days) * 86_400_000);
	const millis = totalMillis % 1000;
	const totalSeconds = Math.floor(totalMillis / 1000);
	const seconds = totalSeconds % 60;
	const totalMinutes = Math.floor(totalSeconds / 60);
	const minutes = totalMinutes % 60;
	const hours = Math.floor(totalMinutes / 60);
	const base = `${sign}${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
	return millis > 0 ? `${base}.${String(millis).padStart(3, "0").replace(/0+$/u, "")}` : base;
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
	durationSerial?: boolean;
	error?: boolean;
}

function cellOf(attributes: string, body: string, shared: readonly string[], styles: readonly StyleKind[]): Cell {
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
		case "str": {
			const text = unescapeXml(value ?? "");
			return { text, cls: text.length > 0 ? classifyText(text) : "empty", dateSerial: false };
		}
		case "e": {
			const text = unescapeXml(value ?? "");
			return {
				text,
				cls: text.length > 0 ? "sentinel" : "empty",
				dateSerial: false,
				...(text.length > 0 ? { error: true } : {}),
			};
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
			const kind = styles[Number(attribute(attributes, "s") ?? "0")] ?? null;
			if (kind === "date") return { text, cls: "date", dateSerial: true };
			if (kind === "duration") return { text, cls: "string", dateSerial: false, durationSerial: true };
			return { text, cls: /^[+-]?\d+$/u.test(text) ? "integer" : "float", dateSerial: false };
		}
	}
}

/** A text cell's class: empty, a missing-value token, or a string, never re-read as a number. */
function classifyText(text: string): CellClass {
	if (text.length === 0) return "empty";
	return classifyCell(text) === "sentinel" ? "sentinel" : "string";
}

/** Cells handled between yields, so a large sheet never holds the caller's event loop for long. */
const STEP_CELLS = 20_000;

async function breathe(signal: AbortSignal | undefined): Promise<void> {
	await new Promise<void>((resolve) => setImmediate(resolve));
	signal?.throwIfAborted();
}

/** Index just past the last closing tag of `name` (namespace prefix allowed), or -1. */
function lastClose(buffer: string, name: string): number {
	const tail = `${name}>`;
	for (let at = buffer.lastIndexOf(tail); at > 0; at = buffer.lastIndexOf(tail, at - 1)) {
		const lt = buffer.lastIndexOf("<", at);
		if (lt >= 0 && buffer[lt + 1] === "/" && /^(?:\w+:)?$/u.test(buffer.slice(lt + 2, at))) return at + tail.length;
	}
	return -1;
}

/** Each `name` element of a streamed part, read up to its last whole element per chunk. */
async function* streamElements(chunks: AsyncIterable<string>, name: string): AsyncGenerator<XmlElement> {
	let buffer = "";
	for await (const text of chunks) {
		buffer += text;
		const cut = lastClose(buffer, name);
		if (cut > 0) {
			const segment = buffer.slice(0, cut);
			buffer = buffer.slice(cut);
			yield* elements(segment, name);
		} else if (buffer.length > MEMBER_MAX_BYTES)
			fail(`a <${name}> element runs past ${MEMBER_MAX_BYTES / (1024 * 1024)} MiB`);
	}
	yield* elements(buffer, name);
}

interface Workbook {
	path: string;
	members: Map<string, ZipMember>;
	sheets: string[];
	sheet: string;
	sheetPath: string;
	shared: string[];
	styles: StyleKind[];
	date1904: boolean;
}

/** The workbook's parts: sheet names, the chosen sheet's member, shared strings, date styles and date system. */
async function loadWorkbook(
	path: string,
	size: number,
	sheetName: string | undefined,
	signal: AbortSignal | undefined,
): Promise<Workbook> {
	const members = await zipMembers(path, size);
	const text = async (name: string): Promise<string | null> => {
		const member = members.get(name);
		return member === undefined ? null : memberText(path, member, name, PART_MAX_BYTES);
	};
	const workbook = await text("xl/workbook.xml");
	if (workbook === null) fail("not an xlsx workbook: no xl/workbook.xml");
	const sheets = [...elements(workbook, "sheet")].map((sheet) => ({
		name: attribute(sheet.attributes, "name") ?? "",
		id: attribute(sheet.attributes, "r:id"),
	}));
	if (sheets.length === 0) fail("the workbook holds no sheet");
	const chosen = sheetName === undefined ? sheets[0] : sheets.find((sheet) => sheet.name === sheetName);
	if (chosen === undefined) {
		refuse(
			"unknown-table",
			`no sheet ${JSON.stringify(sheetName)}; sheets are ${sheets.map((sheet) => JSON.stringify(sheet.name)).join(", ")}`,
		);
	}
	const properties = [...elements(workbook, "workbookPr")][0]?.attributes ?? "";
	const date1904 = ["1", "true"].includes(attribute(properties, "date1904") ?? "");
	const rels = (await text("xl/_rels/workbook.xml.rels")) ?? "";
	const relationships = [...elements(rels, "Relationship")].map((relationship) => ({
		id: attribute(relationship.attributes, "Id"),
		type: attribute(relationship.attributes, "Type") ?? "",
		target: attribute(relationship.attributes, "Target") ?? "",
	}));
	const sheetTarget = relationships.find((relationship) => relationship.id === chosen.id)?.target;
	const index = sheets.indexOf(chosen);
	const sheetPath = sheetTarget === undefined ? `xl/worksheets/sheet${index + 1}.xml` : packagePath(sheetTarget);
	if (!members.has(sheetPath))
		fail(`the workbook names ${sheetPath} for sheet ${JSON.stringify(chosen.name)}, which it does not hold`);
	const sharedTarget = relationships.find((relationship) => relationship.type.endsWith("/sharedStrings"))?.target;
	const stylesTarget = relationships.find((relationship) => relationship.type.endsWith("/styles"))?.target;
	const sharedPath = sharedTarget === undefined ? "xl/sharedStrings.xml" : packagePath(sharedTarget);
	const sharedMember = members.get(sharedPath);
	const shared: string[] = [];
	if (sharedMember !== undefined) {
		let size = 0;
		const chunks = memberChunks(path, sharedMember, sharedPath, (bytes) => {
			size += bytes;
			if (size > MEMBER_MAX_BYTES) fail(`the shared strings inflate past ${MEMBER_MAX_BYTES / (1024 * 1024)} MiB`);
		});
		for await (const item of streamElements(chunks, "si")) {
			if (shared.length % 5_000 === 0) await breathe(signal);
			shared.push(itemText(item.body ?? ""));
		}
	}
	const styles = styleKinds(await text(stylesTarget === undefined ? "xl/styles.xml" : packagePath(stylesTarget)));
	return {
		path,
		members,
		sheets: sheets.map((sheet) => sheet.name),
		sheet: chosen.name,
		sheetPath,
		shared,
		styles,
		date1904,
	};
}

/** The sheet's rows as it inflates; `onBytes` is charged the inflated bytes. */
async function* sheetRows(
	book: Workbook,
	signal: AbortSignal | undefined,
	onBytes?: (bytes: number) => void,
): AsyncGenerator<Array<Cell | undefined>> {
	let work = 0;
	const member = book.members.get(book.sheetPath) as ZipMember;
	for await (const row of streamElements(memberChunks(book.path, member, book.sheetPath, onBytes), "row")) {
		const cells: Array<Cell | undefined> = [];
		let next = 0;
		for (const cell of elements(row.body ?? "", "c")) {
			work += 1;
			if (work >= STEP_CELLS) {
				work = 0;
				await breathe(signal);
			}
			const column = columnOf(attribute(cell.attributes, "r")) ?? next;
			next = column + 1;
			if (column >= COLUMN_TRACK_CAP) continue;
			cells[column] = cellOf(cell.attributes, cell.body ?? "", book.shared, book.styles);
		}
		work += 1;
		yield cells;
	}
}

/**
 * Header and empty-row filtering shared by inspect and the table: rows whose cells are all empty are skipped
 * anywhere in the sheet, and the first non-empty row is the header when the option says so (or, under auto, when
 * it looks like names).
 */
class SheetLayout {
	header: string[] | null = null;
	note: string | null = null;
	private started = false;

	constructor(private readonly option: CsvHeaderOption) {}

	/** Null for all-empty rows and the header row; else the row's cells. */
	take(cells: Array<Cell | undefined>): Array<Cell | undefined> | null {
		if (!cells.some((cell) => cell !== undefined && cell.cls !== "empty")) return null;
		if (!this.started) {
			this.started = true;
			const names = Array.from(cells, (cell) => cell?.text.trim() ?? "");
			if (this.option === true || (this.option === "auto" && headerLooksLikeNames(names))) {
				this.header = names;
				return null;
			}
			if (this.option === "auto") this.note = numericHeaderNote(names);
		}
		return cells;
	}
}

async function inspectWorkbook(path: string, options: XlsxInspectOptions): Promise<XlsxInspectResult | DataRefusal> {
	const stat = statDataFile(path);
	if ("ok" in stat) return stat;
	const book = await loadWorkbook(path, stat.size, options.sheet, options.signal);
	const maxRows = resolveMaxRows(options.maxRows, DEFAULT_MAX_ROWS);
	const sampleRows = Math.max(0, Math.floor(options.sampleRows ?? DEFAULT_SAMPLE_ROWS));
	const histograms: Array<Record<CellClass, number>> = [];
	const sentinels: Array<Record<string, number>> = [];
	const serials: boolean[] = [];
	const sample: Array<Array<string | null>> = [];
	const layout = new SheetLayout(options.header ?? "auto");
	let width = 0;
	let rowsScanned = 0;
	let errorCells = 0;
	let stopped = false;
	for await (const row of sheetRows(book, options.signal)) {
		const cells = layout.take(row);
		if (cells === null) {
			width = Math.max(width, layout.header?.length ?? 0);
			continue;
		}
		if (rowsScanned >= maxRows) {
			stopped = true;
			break;
		}
		width = Math.min(COLUMN_TRACK_CAP, Math.max(width, cells.length));
		for (let column = 0; column < width; column += 1) {
			const cell = cells[column];
			const histogram = histograms[column] ?? emptyCellHistogram();
			histograms[column] = histogram;
			const cls = cell?.cls ?? "empty";
			histogram[cls] += 1;
			if (cell?.error) errorCells += 1;
			if (cls === "sentinel" && cell !== undefined) {
				const held = sentinels[column] ?? {};
				sentinels[column] = held;
				held[cell.text] = (held[cell.text] ?? 0) + 1;
			}
			if (cell?.dateSerial) serials[column] = true;
		}
		if (sample.length < sampleRows)
			sample.push(cells.slice(0, COLUMN_TRACK_CAP).map((cell) => (cell === undefined ? null : capText(cell.text).text)));
		rowsScanned += 1;
	}
	const header = layout.header;
	const notes: string[] = [];
	if (serials.some(Boolean)) notes.push("date columns hold Excel serial day numbers (days since 1899-12-30)");
	if (errorCells > 0) notes.push(`skipped ${errorCells} xlsx error cell(s) as missing`);
	if (layout.note !== null) notes.push(layout.note);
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
		view: stopped ? sampledView() : exactView(),
		sheet: book.sheet,
		sheets: book.sheets,
		header,
		columns,
		rowsScanned,
		rowCount: stopped ? null : rowsScanned,
		sample,
		notes,
	};
}

/** One sheet of an .xlsx workbook: header, sample rows, and each column's type and blanks, within bounds. */
export async function inspectXlsx(
	path: string,
	options: XlsxInspectOptions = {},
): Promise<XlsxInspectResult | DataRefusal> {
	try {
		return await inspectWorkbook(path, options);
	} catch (error) {
		return refusalFromError(error, path, options.signal);
	}
}

interface XlsxTableOptions {
	sheet?: string;
	header?: CsvHeaderOption;
	signal?: AbortSignal | undefined;
}

interface XlsxTable extends TabularSource {
	/** The sheet read, once a pass has loaded the workbook. */
	readonly sheet: string | null;
	/** Whether a pass turned an Excel serial into an ISO date. */
	readonly converted: boolean;
}

/**
 * One sheet as a table for tabular.ts: numeric cells as numbers, text cells classified as CSV text is, date-styled
 * serials as ISO dates. The workbook's parts are read once; each pass streams the sheet again.
 */
export function xlsxTable(path: string, size: number, options: XlsxTableOptions = {}): XlsxTable {
	let loaded: Promise<Workbook> | null = null;
	let sheet: string | null = null;
	let converted = false;
	const value = (cell: Cell | undefined, book: Workbook): TableCell | null => {
		if (cell === undefined || cell.cls === "empty" || cell.error) return null;
		if (cell.durationSerial) {
			converted = true;
			return { kind: "duration", key: formatExcelDuration(cell.text) };
		}
		if (cell.dateSerial) {
			converted = true;
			return excelSerialCell(cell.text, book.date1904);
		}
		// A typed number is a number in any column; only text carries `raw` into the text-column rule.
		if (cell.cls === "integer" || cell.cls === "float") return valueCell(Number(cell.text));
		if (cell.cls === "boolean") return { kind: "boolean", key: cell.text === "TRUE" ? "true" : "false", raw: cell.text };
		return textCell(cell.text);
	};
	const raw = (cell: Cell | undefined, book: Workbook): unknown => {
		if (cell === undefined || cell.cls === "empty" || cell.error) return null;
		if (cell.durationSerial) return formatExcelDuration(cell.text);
		if (cell.dateSerial) return excelSerialCell(cell.text, book.date1904)?.key ?? cell.text;
		if (cell.cls === "integer" || cell.cls === "float")
			return valueCell(Number(cell.text)) === null ? cell.text : Number(cell.text);
		if (cell.cls === "boolean") return cell.text === "TRUE";
		return cell.text;
	};
	return {
		get sheet() {
			return sheet;
		},
		get converted() {
			return converted;
		},
		async scan(sink, limits) {
			loaded ??= loadWorkbook(path, size, options.sheet, options.signal);
			const book = await loaded;
			sheet = book.sheet;
			const layout = new SheetLayout(options.header ?? "auto");
			let needed: number[] | null = null;
			let bytes = 0;
			let rows = 0;
			let errorCells = 0;
			let stoppedBy: TabularScanEnd["stoppedBy"] = null;
			const announce = (width: number): number[] => {
				needed ??= sink.header(layout.header ?? Array.from({ length: width }, (_, index) => `column_${index + 1}`));
				return needed;
			};
			const visit = (cells: Array<Cell | undefined>): boolean => {
				const indexes = announce(cells.length);
				if (limits.maxRows !== undefined && rows >= limits.maxRows) return false;
				if (bytes > limits.maxBytes) stoppedBy = "byte-cap";
				else if ((rows & 1023) === 0 && performance.now() > limits.deadline) stoppedBy = "deadline";
				if (stoppedBy !== null) return false;
				rows += 1;
				const rowCells: Array<TableCell | null> = new Array(indexes.length);
				for (let slot = 0; slot < indexes.length; slot += 1) {
					const cell = cells[indexes[slot] as number];
					if (cell?.error) errorCells += 1;
					rowCells[slot] = value(cell, book);
				}
				return sink.row(rowCells, () => indexes.map((index) => raw(cells[index], book)));
			};
			for await (const row of sheetRows(book, options.signal, (inflated) => (bytes += inflated))) {
				const cells = layout.take(row);
				if (cells === null) continue;
				if (!visit(cells)) break;
			}
			announce(0);
			const notes: string[] = [];
			if (errorCells > 0) notes.push(`skipped ${errorCells} xlsx error cell(s) as missing`);
			if (layout.note !== null) notes.push(layout.note);
			return { bytes, stoppedBy, notes };
		},
	};
}
