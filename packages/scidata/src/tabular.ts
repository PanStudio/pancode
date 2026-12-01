// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import {
	CELL_TEXT_CHARS,
	canonicalDecimal,
	capText,
	type DataViewFlags,
	DEFAULT_STATS_BYTES,
	float32Text,
	INSPECT_RESULT_BYTES,
	jsonBytes,
	MAX_NUMBER_LITERAL_CHARS,
	MAX_STATS_BYTES,
	numberLiteralPrecision,
	refuse,
	SELECT_VALUE_BYTES,
	SENTINEL_TOKENS,
	STATS_DEADLINE_MS,
} from "./shared.js";

/**
 * Column profiles, exact conditional counts, group-by aggregates and filtered row windows over a table, the same
 * for CSV, TSV, xlsx and Parquet. Each reader turns its cells into `Cell`s and streams rows through a
 * `TabularSource`; everything else lives here, so the four formats share one set of rules:
 *
 * - Text is classified the same way whatever format holds it: a number literal is a number (unless it has a
 *   leading zero, which marks an identifier), `true`/`false` are booleans, ISO 8601 is a date, the missing-value
 *   tokens are sentinels, anything else is text. Numbers key by value, so `17850.0` and `17850` are one key.
 * - Dates are detected, then declared: ISO 8601 is a date; a day/month column is a date only when some value
 *   settles which field is the day, or when the call passes `date_format`. Times are naive and read as UTC, so no
 *   figure depends on the host time zone, and every result names the date format it used per column.
 * - Sums, means and standard deviations come from exact decimal sums of each value's text, so a total does not
 *   drift with the order or the format the values were read in.
 * - A pass cut short by the byte cap or the deadline says so, and every figure is then marked partial.
 */

export type CellKind = "number" | "date" | "duration" | "text" | "boolean" | "sentinel";

export interface Cell {
	kind: CellKind;
	/** Canonical text: the shortest decimal for a number, `YYYY-MM-DD[ HH:MM:SS[.mmm]]` for a date. */
	key: string;
	/** Original cell text before normalization; string operators test this. */
	raw?: string;
	/** The date format the cell was read with. */
	format?: string;
}

export interface TabularQueryOptions {
	/** Profile: the columns to profile (default all). Select: the columns to return. */
	columns?: ReadonlyArray<string | number>;
	where?: Record<string, unknown>;
	groupBy?: ReadonlyArray<string>;
	aggregates?: ReadonlyArray<string>;
	orderBy?: string;
	offset?: number;
	limit?: number;
	/** One format for every day/month column, or a format per column. */
	dateFormat?: string | Record<string, string>;
	maxBytes?: number;
}

interface TabularLimits {
	maxBytes: number;
	/** `performance.now()` after which the pass stops. */
	deadline: number;
	/** 0 reads the header alone. */
	maxRows?: number;
	/** The sink is likely to stop within its first rows (date detection): read a small first step. */
	probe?: boolean;
}

interface TabularSink {
	/** Called once, before any row, with the column names; returns the column indexes each row then carries. */
	header(names: string[]): number[];
	/** One row's cells for those indexes; `raw` renders them as the source holds them. False stops the pass. */
	row(cells: ReadonlyArray<Cell | null>, raw: () => unknown[]): boolean;
}

export interface TabularScanEnd {
	/** Bytes the pass charged against maxBytes. */
	bytes: number;
	stoppedBy: "byte-cap" | "deadline" | null;
	notes: string[];
}

export interface TabularSource {
	scan(sink: TabularSink, limits: TabularLimits): Promise<TabularScanEnd>;
}

/** Distinct values tracked exactly per column or group before the count becomes an estimate. */
const DISTINCT_EXACT_CAP = 100_000;
/** Distinct values tracked exactly across one call before it is refused. */
const DISTINCT_BUDGET = 4_000_000;
export const GROUP_CAP = 100_000;
const DETECT_ROWS = 100_000;
const TOP_VALUES = 5;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 1000;
const COLUMNS_NAMED = 50;
const ISO_FORMAT = "ISO 8601";
const HLL_ESTIMATE_NOTE = "HyperLogLog estimate (standard error ~0.8%, up to ~2.5% error)";

const ORDERING: ReadonlyArray<string> = ["lt", "lte", "gt", "gte"];
const OPERATORS = ["eq", "ne", "in", "lt", "lte", "gt", "gte", "is_null", "starts_with", "contains"] as const;
type Operator = (typeof OPERATORS)[number];
const FUNCTIONS = ["count", "count_distinct", "sum", "mean", "min", "max"] as const;
type AggregateFunction = (typeof FUNCTIONS)[number];

// ---------------------------------------------------------------------------------------------------------------
// Cells

const PLAIN_INTEGER = /^-?(?:0|[1-9]\d{0,14})$/u;
const PLAIN_DECIMAL = /^[+-]?(?:\d+\.?\d*|\.\d+)$/u;
const NUMBER_LITERAL = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u;
const LEADING_ZERO = /^[+-]?0\d/u;
const BOOLEAN_TEXT = /^(?:true|false)$/iu;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})?)?$/u;
const MAX_EXPONENT = 400;

/** Numeric key for sum/mean/product: numeric cells, or plain (non-exponent, non-leading-zero) text. */
function numericKey(cell: Cell): string | null {
	if (cell.kind === "number") return cell.key;
	if (cell.kind !== "text") return null;
	const text = cell.key.trim();
	if (text.length === 0 || text.length > MAX_NUMBER_LITERAL_CHARS || LEADING_ZERO.test(text)) return null;
	return PLAIN_DECIMAL.test(text) ? numberKey(text) : null;
}

/** A number literal as an exact plain decimal: sign, digits, at most one point, no trailing fraction zeros. */
function exactDecimalText(text: string): string | null {
	const value = decimalOf(text);
	return value === null ? null : renderDecimal(value);
}

function numberKey(text: string): string | null {
	if (numberLiteralPrecision(text) === null) {
		const value = Number(text);
		return Object.is(value, -0) ? "0" : String(value);
	}
	return exactDecimalText(text);
}

/** A cell from source text, classified the same way for every format. */
export function textCell(text: string): Cell | null {
	if (text.length === 0) return null;
	const trimmed = text.trim();
	if (trimmed.length > 0) {
		if (PLAIN_INTEGER.test(trimmed)) return { kind: "number", key: trimmed === "-0" ? "0" : trimmed, raw: text };
		if (SENTINEL_TOKENS.has(trimmed)) return { kind: "sentinel", key: trimmed, raw: text };
		if (trimmed.length <= MAX_NUMBER_LITERAL_CHARS && NUMBER_LITERAL.test(trimmed) && !LEADING_ZERO.test(trimmed)) {
			const key = numberKey(trimmed);
			if (key !== null) return { kind: "number", key, raw: text };
		}
	}
	if (BOOLEAN_TEXT.test(text)) return { kind: "boolean", key: text.toLowerCase(), raw: text };
	const iso = isoDateKey(text);
	if (iso !== null) return { kind: "date", key: iso, raw: text, format: ISO_FORMAT };
	return { kind: "text", key: text, raw: text };
}

/** An exact decimal cell from an unscaled integer and decimal scale (Parquet DECIMAL). */
export function decimalCell(unscaled: bigint, scale: number): Cell {
	const text = renderDecimal({ c: unscaled, s: scale });
	return { kind: "number", key: numberKey(text) ?? text };
}

/** An exact decimal rendered for JSON: a number when IEEE 754 says it verbatim, else `{ $literal }`. */
export function decimalJson(unscaled: bigint, scale: number): number | { $literal: string } {
	const text = renderDecimal({ c: unscaled, s: scale });
	return numberJson(numberKey(text) ?? text);
}

/** A cell from a typed value (Parquet): numbers by their shortest text, `float32` at their own precision. */
export function valueCell(value: unknown, float32 = false): Cell | null {
	if (value === null || value === undefined) return null;
	if (typeof value === "number") {
		if (Number.isNaN(value)) return { kind: "sentinel", key: "NaN" };
		if (!Number.isFinite(value)) return { kind: "sentinel", key: value > 0 ? "Infinity" : "-Infinity" };
		const shown = float32 ? float32Text(value) : value;
		return { kind: "number", key: Object.is(shown, -0) ? "0" : String(shown) };
	}
	if (typeof value === "bigint") return { kind: "number", key: value.toString() };
	if (typeof value === "boolean") return { kind: "boolean", key: String(value) };
	if (typeof value === "string") return textCell(value);
	if (value instanceof Date) {
		const time = value.getTime();
		return Number.isNaN(time)
			? { kind: "text", key: "Invalid Date" }
			: { kind: "date", key: renderDate(time), format: "Parquet timestamp" };
	}
	if (value instanceof Uint8Array) return { kind: "text", key: Buffer.from(value).toString("hex") };
	return { kind: "text", key: JSON.stringify(value, (_, item) => (typeof item === "bigint" ? item.toString() : item)) };
}

/** An Excel serial day number as a date cell; serial 60 is Excel's 1900-02-29, which never existed. */
export function excelSerialCell(text: string, date1904: boolean): Cell | null {
	const serial = Number(text);
	if (!Number.isFinite(serial)) return textCell(text);
	if (!date1904 && Math.floor(serial) === 60) return { kind: "text", key: "1900-02-29" };
	const epoch = date1904 ? Date.UTC(1904, 0, 1) : serial < 60 ? Date.UTC(1899, 11, 31) : Date.UTC(1899, 11, 30);
	const time = epoch + Math.round(serial * 86_400_000);
	return { kind: "date", key: renderDate(time), format: date1904 ? "Excel serial (1904)" : "Excel serial (1900)" };
}

const pad = (value: number, width = 2): string => String(value).padStart(width, "0");

/** `YYYY-MM-DD` at midnight, else `YYYY-MM-DD HH:MM:SS`, with milliseconds only when present. */
function renderDate(time: number): string {
	const date = new Date(time);
	const day = `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
	const hours = date.getUTCHours();
	const minutes = date.getUTCMinutes();
	const seconds = date.getUTCSeconds();
	const millis = date.getUTCMilliseconds();
	if (hours === 0 && minutes === 0 && seconds === 0 && millis === 0) return day;
	return `${day} ${pad(hours)}:${pad(minutes)}:${pad(seconds)}${millis > 0 ? `.${pad(millis, 3)}` : ""}`;
}

/** The UTC time of calendar fields, or null when they name no real instant (2023-02-30, 25:00). */
function calendarTime(
	year: number,
	month: number,
	day: number,
	hour = 0,
	minute = 0,
	second = 0,
	millis = 0,
): number | null {
	if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return null;
	const time = Date.UTC(year, month - 1, day, hour, minute, second, millis);
	const date = new Date(time);
	if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
	return time;
}

function isoDateKey(text: string): string | null {
	const match = ISO_DATE.exec(text);
	if (match === null) return null;
	const millis = match[7] === undefined ? 0 : Math.round(Number(`0.${match[7]}`) * 1000);
	const time = calendarTime(
		Number(match[1]),
		Number(match[2]),
		Number(match[3]),
		Number(match[4] ?? 0),
		Number(match[5] ?? 0),
		Number(match[6] ?? 0),
		millis,
	);
	if (time === null) return null;
	const zone = match[8];
	if (zone === undefined || zone === "Z") return renderDate(time);
	const offset = /^([+-])(\d{2}):?(\d{2})$/u.exec(zone);
	if (offset === null || Number(offset[2]) > 23 || Number(offset[3]) > 59) return null;
	const minutes = (Number(offset[2]) * 60 + Number(offset[3])) * (offset[1] === "-" ? -1 : 1);
	return renderDate(time - minutes * 60_000);
}

// ---------------------------------------------------------------------------------------------------------------
// Dates: declared formats and day/month detection

const DATE_FORMAT_TOKENS = ["YYYY", "YY", "MM", "M", "DD", "D", "HH", "H", "mm", "ss"] as const;
type DateParser = (text: string) => string | null;

/** A parser for a `date_format` such as `D/M/YYYY H:mm`; tokens YYYY YY MM M DD D HH H mm ss, other text literal. */
function compileDateFormat(format: string, where: string): DateParser {
	const order: string[] = [];
	let pattern = "";
	let at = 0;
	const tokens = /YYYY|YY|MM|M|DD|D|HH|H|mm|ss/gu;
	for (let match = tokens.exec(format); match !== null; match = tokens.exec(format)) {
		pattern += format.slice(at, match.index).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
		const token = match[0];
		pattern +=
			token === "YYYY" ? "(\\d{4})" : token === "YY" || token === "mm" || token === "ss" ? "(\\d{2})" : "(\\d{1,2})";
		order.push(token[0] === "Y" ? "Y" : token);
		at = tokens.lastIndex;
	}
	pattern += format.slice(at).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
	const has = (token: string): boolean => order.some((item) => item === token || item === token + token);
	if (!order.includes("Y") || !has("M") || !has("D")) {
		refuse(
			"invalid-argument",
			`${where} "${format}" needs a year, a month and a day; tokens are ${DATE_FORMAT_TOKENS.join(" ")}, for example "D/M/YYYY H:mm"`,
		);
	}
	const shortYear = /YY(?!YY)/u.test(format) && !format.includes("YYYY");
	const regex = new RegExp(`^${pattern}$`, "u");
	return (text) => {
		const match = regex.exec(text);
		if (match === null) return null;
		const parts: Record<string, number> = {};
		order.forEach((token, index) => {
			parts[token.length === 2 && token !== "YY" && token !== "mm" && token !== "ss" ? (token[0] ?? token) : token] =
				Number(match[index + 1]);
		});
		let year = parts.Y ?? 0;
		if (shortYear) year += year < 69 ? 2000 : 1900;
		const time = calendarTime(year, parts.M ?? 0, parts.D ?? 0, parts.H ?? 0, parts.mm ?? 0, parts.ss ?? 0);
		return time === null ? null : renderDate(time);
	};
}

const DAY_MONTH = /^(\d{1,2})([/.-])(\d{1,2})\2(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/u;
const YEAR_FIRST = /^(\d{4})([/.])(\d{1,2})\2(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/u;
const TWO_DIGIT_DATE = /^(\d{1,2})([/.-])(\d{1,2})\2(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/u;
/** Consecutive non-date rows with zero date matches before stopping date detection for a column. */
const NON_DATE_STOP = 32;

type FieldOrder = "MDY" | "DMY" | "YMD";

function orderedDateParser(order: FieldOrder): DateParser {
	return (text) => {
		const match = (order === "YMD" ? YEAR_FIRST : DAY_MONTH).exec(text);
		if (match === null) return null;
		const [first, second, third] = [Number(match[1]), Number(match[3]), Number(match[4])];
		const [year, month, day] =
			order === "YMD" ? [first, second, third] : order === "MDY" ? [third, first, second] : [third, second, first];
		const time = calendarTime(year, month, day, Number(match[5] ?? 0), Number(match[6] ?? 0), Number(match[7] ?? 0));
		return time === null ? null : renderDate(time);
	};
}

function orderLabel(order: FieldOrder, sample: string): string {
	const match = (order === "YMD" ? YEAR_FIRST : DAY_MONTH).exec(sample);
	const separator = match?.[2] ?? "/";
	const day =
		order === "YMD"
			? `YYYY${separator}M${separator}D`
			: order === "MDY"
				? `M${separator}D${separator}YYYY`
				: `D${separator}M${separator}YYYY`;
	if (match?.[5] === undefined) return day;
	return `${day} H:mm${match[7] !== undefined ? ":ss" : ""}`;
}

/** What one column's text says about its dates and whether it is entirely numeric, from the cells seen so far. */
class DateDetector {
	settled = false;
	sample: string | null = null;
	firstSample: string | null = null;
	twoDigitSample: string | null = null;
	sawDate = false;
	sawPresent = false;
	hasNonNumeric = false;
	hasTextNumber = false;
	matched = 0;
	unmatched = 0;
	private dmy = false;
	private mdy = false;
	private ymd = false;

	feed(cell: Cell | null): void {
		if (cell === null || cell.kind === "sentinel") return;
		this.sawPresent = true;
		this.firstSample ??= cell.raw ?? cell.key;
		if (cell.kind === "number") {
			if (cell.raw !== undefined) this.hasTextNumber = true;
		} else {
			this.hasNonNumeric = true;
		}
		if (this.settled) return;
		if (cell.kind === "date") {
			this.sawDate = true;
			this.settled = true;
			return;
		}
		if (cell.kind !== "text") {
			this.unmatched += 1;
			if (this.matched === 0 && this.unmatched >= NON_DATE_STOP && this.twoDigitSample === null) this.settled = true;
			return;
		}
		if (YEAR_FIRST.test(cell.key)) {
			this.sample ??= cell.key;
			this.matched += 1;
			this.ymd = true;
			if (this.order !== null && this.matched > this.unmatched) this.settled = true;
			return;
		}
		const match = DAY_MONTH.exec(cell.key);
		if (match === null) {
			this.unmatched += 1;
			if (this.twoDigitSample === null && TWO_DIGIT_DATE.test(cell.key)) this.twoDigitSample = cell.key;
			if (this.matched === 0 && this.unmatched >= NON_DATE_STOP && this.twoDigitSample === null) this.settled = true;
			return;
		}
		const first = Number(match[1]);
		const second = Number(match[3]);
		if (first > 12 && second > 12) {
			this.unmatched += 1;
			return;
		}
		this.sample ??= cell.key;
		this.matched += 1;
		if (first > 12) this.dmy = true;
		else if (second > 12) this.mdy = true;
		if (this.order !== null && this.matched > this.unmatched) this.settled = true;
	}

	needsMore(rows: number): boolean {
		if (!this.settled && (this.sample !== null || rows < DETECT_ROWS)) return true;
		// Whether the column is text is settled only by a non-number or its end, so a late text value still counts.
		return !this.hasNonNumeric && this.hasTextNumber;
	}

	get conflicting(): boolean {
		return (this.dmy && this.mdy) || (this.ymd && (this.dmy || this.mdy));
	}

	get order(): FieldOrder | null {
		if (this.matched === 0 || this.matched < this.unmatched || this.conflicting) return null;
		if (this.ymd) return "YMD";
		if (this.dmy) return "DMY";
		if (this.mdy) return "MDY";
		return null;
	}

	/** A day/month column no value has settled. */
	get ambiguous(): boolean {
		return (
			!this.sawDate &&
			this.matched > 0 &&
			this.matched >= this.unmatched &&
			!this.dmy &&
			!this.mdy &&
			!this.ymd &&
			this.sample !== null
		);
	}
}

interface ColumnDates {
	parse: DateParser;
	label: string;
}

// ---------------------------------------------------------------------------------------------------------------
// Exact decimals

interface Decimal {
	/** value = c / 10^s */
	c: bigint;
	s: number;
}

const ZERO: Decimal = { c: 0n, s: 0 };
const POWERS: bigint[] = [1n];

function pow10(exponent: number): bigint {
	while (POWERS.length <= exponent) POWERS.push((POWERS.at(-1) as bigint) * 10n);
	return POWERS[exponent] as bigint;
}

/** A decimal literal exactly, through the shared canonical form; null past MAX_EXPONENT, so no scaling can stall. */
function decimalOf(text: string): Decimal | null {
	const canonical = canonicalDecimal(text);
	if (canonical === null) return null;
	if (canonical === "0") return ZERO;
	const at = canonical.indexOf("e");
	const exponent = Number(canonical.slice(at + 1));
	if (Math.abs(exponent) > MAX_EXPONENT) return null;
	const c = BigInt(canonical.slice(0, at));
	return exponent >= 0 ? { c: c * pow10(exponent), s: 0 } : { c, s: -exponent };
}

/** The decimal of a number cell's key, which always parses. */
const keyDecimal = (key: string): Decimal => decimalOf(key) ?? ZERO;

function align(a: Decimal, b: Decimal): [bigint, bigint, number] {
	if (a.s === b.s) return [a.c, b.c, a.s];
	return a.s > b.s ? [a.c, b.c * pow10(a.s - b.s), a.s] : [a.c * pow10(b.s - a.s), b.c, b.s];
}

function addDecimal(a: Decimal, b: Decimal): Decimal {
	const [x, y, s] = align(a, b);
	return { c: x + y, s };
}

function multiplyDecimal(a: Decimal, b: Decimal): Decimal {
	return { c: a.c * b.c, s: a.s + b.s };
}

function compareDecimal(a: Decimal, b: Decimal): number {
	const [x, y] = align(a, b);
	return x < y ? -1 : x > y ? 1 : 0;
}

/** Plain decimal text of c / 10^s, trailing fraction zeros dropped. */
function renderDecimal(value: Decimal): string {
	let scale = value.s;
	let digits = (value.c < 0n ? -value.c : value.c).toString();
	if (scale < 0) {
		digits += "0".repeat(-scale);
		scale = 0;
	}
	if (scale > 0) {
		digits = digits.padStart(scale + 1, "0");
		const whole = digits.slice(0, digits.length - scale);
		const fraction = digits.slice(digits.length - scale).replace(/0+$/u, "");
		digits = fraction.length > 0 ? `${whole}.${fraction}` : whole;
	}
	digits = digits.replace(/^0+(?=\d)/u, "");
	return value.c < 0n && /[1-9]/u.test(digits) ? `-${digits}` : digits;
}

/** A number for JSON when it says exactly the key, else the key as a `$literal`. */
function numberJson(key: string): number | { $literal: string } {
	const value = Number(key);
	return Number.isFinite(value) && String(value) === key ? value : { $literal: key };
}

function ratio(numerator: Decimal, denominator: bigint): number {
	// Twenty extra digits keep the quotient exact well past a double's precision.
	const scaled = (numerator.c * pow10(20)) / denominator;
	return Number(scaled) / 10 ** (numerator.s + 20);
}

const rounded = (value: number): number => (Number.isFinite(value) ? Number(value.toPrecision(15)) : value);

// ---------------------------------------------------------------------------------------------------------------
// Distinct counts: exact up to a cap, then a HyperLogLog estimate

function hash32(text: string, seed: number): number {
	let hash = seed ^ text.length;
	for (let index = 0; index < text.length; index += 1) {
		hash = Math.imul(hash ^ text.charCodeAt(index), 0x5bd1e995);
		hash ^= hash >>> 15;
	}
	hash ^= hash >>> 13;
	hash = Math.imul(hash, 0xc2b2ae35);
	hash ^= hash >>> 16;
	return hash >>> 0;
}

const HLL_BITS = 14;
const HLL_SIZE = 1 << HLL_BITS;

class HyperLogLog {
	private readonly registers = new Uint8Array(HLL_SIZE);

	add(key: string): void {
		const index = hash32(key, 0x9747b28c) >>> (32 - HLL_BITS);
		const rank = Math.clz32(hash32(key, 0x2545f491)) + 1;
		if (rank > (this.registers[index] as number)) this.registers[index] = rank;
	}

	estimate(): number {
		let sum = 0;
		let zeros = 0;
		for (const register of this.registers) {
			sum += 2 ** -register;
			if (register === 0) zeros += 1;
		}
		const raw = ((0.7213 / (1 + 1.079 / HLL_SIZE)) * HLL_SIZE * HLL_SIZE) / sum;
		return Math.round(raw <= 2.5 * HLL_SIZE && zeros > 0 ? HLL_SIZE * Math.log(HLL_SIZE / zeros) : raw);
	}
}

interface Budget {
	entries: number;
}

/** Counts of each value, exact up to DISTINCT_EXACT_CAP values; past it the distinct count is a HyperLogLog estimate. */
class ValueCounts {
	readonly counts = new Map<string, { cell: Cell; count: number }>();
	private sketch: HyperLogLog | null = null;

	constructor(
		private readonly budget: Budget,
		private readonly keepCounts: boolean,
	) {}

	add(cell: Cell): void {
		const held = this.counts.get(cell.key);
		if (held !== undefined) held.count += 1;
		else if (this.sketch === null) {
			this.counts.set(cell.key, { cell, count: 1 });
			this.budget.entries += 1;
			if (this.budget.entries > DISTINCT_BUDGET) {
				refuse(
					"selection-too-large",
					`distinct counts would track more than ${DISTINCT_BUDGET} values in one call; profile fewer columns, group by fewer columns, or narrow with where`,
				);
			}
			if (this.counts.size > DISTINCT_EXACT_CAP) this.overflow();
			return;
		}
		this.sketch?.add(cell.key);
	}

	private overflow(): void {
		this.sketch = new HyperLogLog();
		for (const key of this.counts.keys()) this.sketch.add(key);
		if (!this.keepCounts) {
			this.budget.entries -= this.counts.size;
			this.counts.clear();
		}
	}

	get estimated(): boolean {
		return this.sketch !== null;
	}

	get distinct(): number {
		return this.sketch === null ? this.counts.size : Math.max(this.counts.size, this.sketch.estimate());
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Ordering and rendering

const KIND_RANK: Record<CellKind, number> = { number: 0, date: 1, duration: 2, boolean: 3, text: 4, sentinel: 5 };
const DURATION = /^(-?)(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/u;

/** Seconds of a `H:MM:SS[.fff]` duration key, or null when the text is not one. */
function durationSeconds(key: string): number | null {
	const match = DURATION.exec(key);
	if (match === null) return null;
	const seconds = Number(match[2]) * 3600 + Number(match[3]) * 60 + Number(match[4]);
	return match[1] === "-" ? -seconds : seconds;
}

function compareCells(a: Cell | null, b: Cell | null): number {
	if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
	if (a.kind !== b.kind) return KIND_RANK[a.kind] - KIND_RANK[b.kind];
	if (a.kind === "number") {
		const difference = Number(a.key) - Number(b.key);
		if (difference !== 0) return difference;
		return a.key === b.key ? 0 : compareDecimal(keyDecimal(a.key), keyDecimal(b.key));
	}
	if (a.kind === "duration") {
		const difference = (durationSeconds(a.key) ?? 0) - (durationSeconds(b.key) ?? 0);
		if (difference !== 0) return difference;
	}
	return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

function renderCell(cell: Cell | null): unknown {
	if (cell === null) return null;
	if (cell.kind === "number") return numberJson(cell.key);
	if (cell.kind === "boolean") return cell.key === "true";
	return capText(cell.key, CELL_TEXT_CHARS).text;
}

// ---------------------------------------------------------------------------------------------------------------
// The plan: columns, where, dates

interface Condition {
	op: Operator;
	/** The value as given, normalized once the column's date format is known. */
	given: unknown;
	cell: Cell | null;
	set?: Set<string>;
}

interface Clause {
	column: string;
	conditions: Condition[];
	slot: number;
}

function parseWhere(where: Record<string, unknown> | undefined): Array<{ column: string; conditions: Condition[] }> {
	if (where === undefined) return [];
	if (typeof where !== "object" || where === null || Array.isArray(where)) {
		refuse(
			"invalid-argument",
			'where must be an object keyed by column, for example {"Country": "Greece", "Quantity": {"lt": 0}}',
		);
	}
	return Object.entries(where).map(([column, spec]) => {
		const conditions: Condition[] = [];
		const add = (op: string, given: unknown): void => {
			if (!(OPERATORS as ReadonlyArray<string>).includes(op)) {
				refuse("invalid-argument", `where.${column}: unknown operator "${op}"; operators are ${OPERATORS.join(", ")}`);
			}
			const label = `where.${column}.${op}`;
			if (op === "in" && (!Array.isArray(given) || given.length === 0))
				refuse("invalid-argument", `${label} must be a non-empty array`);
			if (op === "is_null" && typeof given !== "boolean") refuse("invalid-argument", `${label} takes true or false`);
			if ((op === "starts_with" || op === "contains") && typeof given !== "string")
				refuse("invalid-argument", `${label} takes a string`);
			if (["lt", "lte", "gt", "gte"].includes(op) && typeof given !== "number" && typeof given !== "string") {
				refuse("invalid-argument", `${label} needs a number or a string (a date is an ISO 8601 string)`);
			}
			if ((op === "eq" || op === "ne") && given !== null && typeof given === "object") {
				refuse("invalid-argument", `${label} takes one number, string or boolean`);
			}
			conditions.push({ op: op as Operator, given, cell: null });
		};
		if (spec === null) add("is_null", true);
		else if (Array.isArray(spec)) add("in", spec);
		else if (typeof spec === "object") {
			const entries = Object.entries(spec as Record<string, unknown>);
			if (entries.length === 0)
				refuse("invalid-argument", `where.${column} names no operator; operators are ${OPERATORS.join(", ")}`);
			for (const [op, given] of entries) add(op, given);
		} else add("eq", spec);
		return { column, conditions };
	});
}

interface Aggregate {
	name: string;
	fn: AggregateFunction;
	column?: string;
	/** For `fn:A*B`: the second factor, multiplied exactly per row. */
	times?: string;
	slot: number;
	timesSlot: number;
}

function parseAggregates(specs: ReadonlyArray<string> | undefined): Array<Omit<Aggregate, "slot" | "timesSlot">> {
	return (specs ?? []).map((spec, index) => {
		if (typeof spec !== "string") refuse("invalid-argument", `aggregates[${index}] must be a string such as "sum:Sales"`);
		const at = spec.indexOf(":");
		const fn = (at < 0 ? spec : spec.slice(0, at)).trim();
		const column = at < 0 ? undefined : spec.slice(at + 1);
		if (!(FUNCTIONS as ReadonlyArray<string>).includes(fn)) {
			refuse(
				"invalid-argument",
				`aggregates[${index}] "${spec}": unknown function "${fn}"; functions are ${FUNCTIONS.join(", ")}`,
			);
		}
		if (fn !== "count" && (column === undefined || column.length === 0))
			refuse("invalid-argument", `${fn} needs a column ("${fn}:Sales")`);
		return { name: spec, fn: fn as AggregateFunction, ...(column !== undefined && column.length > 0 ? { column } : {}) };
	});
}

class Plan {
	readonly needed: number[] = [];
	private readonly slots = new Map<number, number>();
	readonly names: string[];
	readonly clauses: Clause[] = [];
	readonly dates = new Map<number, ColumnDates>();
	readonly textColumns = new Set<number>();
	readonly detectors = new Map<number, DateDetector>();
	readonly formatsUsed = new Map<string, Set<string>>();
	readonly unparsedDates = new Map<string, number>();
	/** Columns whose values an aggregate orders, refused while their dates are ambiguous. */
	readonly ordered: Array<[number, string]> = [];
	/** Slot to column name, for the date formats used. */
	readonly slotNames: string[] = [];

	constructor(
		names: string[],
		readonly options: TabularQueryOptions,
		where: Array<{ column: string; conditions: Condition[] }>,
	) {
		this.names = names;
		for (const clause of where) this.clauses.push({ ...clause, slot: this.slot(clause.column) });
		const formats = options.dateFormat;
		if (typeof formats === "object" && formats !== null) {
			for (const [column, format] of Object.entries(formats)) {
				const index = this.index(column);
				this.dates.set(index, { parse: compileDateFormat(format, `date_format.${column}`), label: format });
			}
		}
	}

	/** A column's index by name, or by 0-based index for a number. */
	index(column: string | number): number {
		if (typeof column === "number") {
			if (Number.isInteger(column) && column >= 0 && column < this.names.length) return column;
			refuse("unknown-column", `column index ${column} is out of range; the table has ${this.names.length} columns`);
		}
		const index = this.names.indexOf(column);
		if (index >= 0) return index;
		const shown = this.names
			.slice(0, COLUMNS_NAMED)
			.map((name) => JSON.stringify(name))
			.join(", ");
		refuse(
			"unknown-column",
			`unknown column "${column}"; columns are ${shown}${this.names.length > COLUMNS_NAMED ? `, and ${this.names.length - COLUMNS_NAMED} more` : ""}`,
		);
	}

	has(column: string): boolean {
		return this.names.includes(column);
	}

	/** The slot a column's cell takes in each row, adding the column to the needed set. */
	slot(column: string | number): number {
		const index = this.index(column);
		const held = this.slots.get(index);
		if (held !== undefined) return held;
		const slot = this.needed.length;
		this.needed.push(index);
		this.slots.set(index, slot);
		this.slotNames.push(this.names[index] as string);
		const formats = this.options.dateFormat;
		if (typeof formats === "string" && !this.dates.has(index)) {
			this.dates.set(index, { parse: compileDateFormat(formats, "date_format"), label: formats });
		}
		return slot;
	}

	/** Columns whose day/month dates are still unknown, after the declared formats. */
	undetected(): number[] {
		return this.needed.filter((index) => !this.dates.has(index));
	}

	/** Turn a text cell into a date when its column reads dates, or keep text-sourced numbers as text in non-numeric columns. */
	cell(slot: number, cell: Cell | null): Cell | null {
		const index = this.needed[slot] as number;
		const dates = this.dates.get(index);
		if (cell !== null && dates !== undefined && cell.kind !== "date" && cell.kind !== "sentinel") {
			const key = cell.kind === "text" ? dates.parse(cell.key) : null;
			if (key !== null) cell = { kind: "date", key, raw: cell.raw ?? cell.key, format: dates.label };
			else {
				const name = this.slotNames[slot] as string;
				this.unparsedDates.set(name, (this.unparsedDates.get(name) ?? 0) + 1);
			}
		} else if (cell !== null && cell.kind === "number" && cell.raw !== undefined && this.textColumns.has(index)) {
			cell = { kind: "text", key: cell.raw, raw: cell.raw };
		}
		if (cell !== null && cell.kind === "date") this.noteFormat(slot, cell.format ?? ISO_FORMAT);
		return cell;
	}

	dateNotes(): string[] {
		const out: string[] = [];
		for (const [name, count] of this.unparsedDates) {
			// A column the format never matched is not a date column; one declared format covers every column.
			if (!this.formatsUsed.has(name)) continue;
			const label = this.dates.get(this.index(name))?.label ?? "date";
			out.push(`${name}: ${count} value(s) did not parse as ${label}`);
		}
		return out;
	}

	private noteFormat(slot: number, format: string): void {
		const name = this.slotNames[slot] as string;
		let held = this.formatsUsed.get(name);
		if (held === undefined) {
			held = new Set();
			this.formatsUsed.set(name, held);
		}
		held.add(format);
	}

	adoptDetection(): void {
		for (const [index, detector] of this.detectors) {
			if (detector.order !== null && detector.sample !== null) {
				this.dates.set(index, {
					parse: orderedDateParser(detector.order),
					label: orderLabel(detector.order, detector.sample),
				});
			} else if (detector.hasNonNumeric) {
				this.textColumns.add(index);
			}
		}
	}

	ambiguous(index: number): string | null {
		const detector = this.detectors.get(index);
		if (detector === undefined || !detector.ambiguous || detector.sample === null) return null;
		return `${orderLabel("MDY", detector.sample)} or ${orderLabel("DMY", detector.sample)}`;
	}

	/** Normalize the where values now that every column's date format is settled. */
	resolveWhere(): void {
		for (const clause of this.clauses) {
			const index = this.needed[clause.slot] as number;
			for (const condition of clause.conditions) {
				const toCell = (given: unknown): Cell | null => {
					if (typeof given === "number") return valueCell(given);
					if (typeof given === "boolean") return { kind: "boolean", key: String(given) };
					if (typeof given !== "string") return null;
					const cell = textCell(given);
					if (cell?.kind === "number" && this.textColumns.has(index) && !ORDERING.includes(condition.op)) {
						return { kind: "text", key: given, raw: given };
					}
					const dates = this.dates.get(index);
					if (cell?.kind === "text" && dates !== undefined) {
						const key = dates.parse(given);
						if (key !== null) return { kind: "date", key, format: dates.label };
					}
					return cell;
				};
				if (condition.op === "in") {
					condition.set = new Set(
						(condition.given as unknown[])
							.map(toCell)
							.filter((cell) => cell !== null)
							.map((cell) => cell.key),
					);
				} else if (condition.op !== "is_null" && condition.op !== "starts_with" && condition.op !== "contains") {
					condition.cell = toCell(condition.given);
					if (condition.cell?.kind === "boolean" && ["lt", "lte", "gt", "gte"].includes(condition.op)) {
						refuse("invalid-argument", `where.${clause.column}.${condition.op} cannot order booleans`);
					}
					if (condition.cell?.kind === "date" && ["lt", "lte", "gt", "gte", "eq", "ne"].includes(condition.op)) {
						this.refuseAmbiguous(index, `where.${clause.column} compares dates`);
						this.refuseUndetectedDate(index, `where.${clause.column} compares dates`, ORDERING.includes(condition.op));
					}
				}
			}
		}
	}

	refuseUndetectedDate(index: number, what: string, ordering: boolean): void {
		if (this.dates.has(index)) return;
		const detector = this.detectors.get(index);
		if (detector === undefined || detector.sawDate || !detector.sawPresent) return;
		// Equality on a column with no date-like text matches its ISO cells by key; only ordering needs dates.
		if (!ordering && detector.matched === 0 && detector.twoDigitSample === null) return;
		const name = this.names[index] as string;
		if (detector.twoDigitSample !== null) {
			refuse(
				"invalid-argument",
				`${what}, but ${JSON.stringify(name)} holds two-digit-year values such as ${JSON.stringify(detector.twoDigitSample)} whose order is ambiguous; pass date_format (tokens ${DATE_FORMAT_TOKENS.join(" ")}), for example {"${name}": "DD-MM-YY"} or {"${name}": "MM-DD-YY"}`,
			);
		}
		if (detector.conflicting) {
			refuse(
				"invalid-argument",
				`${what}, but ${JSON.stringify(name)} mixes conflicting date orders; pass date_format (tokens ${DATE_FORMAT_TOKENS.join(" ")})`,
			);
		}
		refuse(
			"invalid-argument",
			`${what}, but ${JSON.stringify(name)} was not detected as a date column (sample ${JSON.stringify(detector.firstSample)}); pass date_format (tokens ${DATE_FORMAT_TOKENS.join(" ")}) if its values are dates`,
		);
	}

	refuseAmbiguous(index: number, what: string): void {
		const ambiguous = this.ambiguous(index);
		if (ambiguous === null) return;
		const [firstOrder, secondOrder] = ambiguous.split(" or ");
		const name = this.names[index] as string;
		refuse(
			"invalid-argument",
			`${what}, but ${JSON.stringify(name)} holds dates that read as ${ambiguous}; no value settles which field is the day. Pass date_format (tokens ${DATE_FORMAT_TOKENS.join(" ")}), for example {"${name}": "${firstOrder}"} or {"${name}": "${secondOrder}"}`,
		);
	}

	matches(cells: ReadonlyArray<Cell | null>): boolean {
		for (const clause of this.clauses) {
			const cell = cells[clause.slot] ?? null;
			for (const condition of clause.conditions) if (!test(condition, cell)) return false;
		}
		return true;
	}

	/** The date formats used per column, for the result. */
	dateFormats(): Record<string, string[]> | undefined {
		if (this.formatsUsed.size === 0) return undefined;
		const out: Record<string, string[]> = {};
		for (const [name, formats] of this.formatsUsed) out[name] = [...formats];
		return out;
	}

	whereEcho(): Record<string, unknown> | undefined {
		return this.options.where;
	}
}

function test(condition: Condition, cell: Cell | null): boolean {
	if (condition.op === "is_null") return (cell === null) === condition.given;
	if (cell === null) return false;
	switch (condition.op) {
		case "eq":
			return condition.cell !== null && cell.key === condition.cell.key;
		case "ne":
			return condition.cell === null || cell.key !== condition.cell.key;
		case "in":
			return condition.set?.has(cell.key) === true;
		case "starts_with":
			return (cell.raw ?? cell.key).startsWith(condition.given as string);
		case "contains":
			return (cell.raw ?? cell.key).includes(condition.given as string);
		default: {
			const bound = condition.cell;
			if (bound === null) return false;
			// A text column keeps its numbers as text; a number bound still orders the cells that read as numbers.
			const key = bound.kind === "number" && cell.kind === "text" ? numericKey(cell) : null;
			const value: Cell = key === null ? cell : { kind: "number", key };
			// A duration bound arrives as text such as "10:00:00".
			const target: Cell =
				value.kind === "duration" && bound.kind === "text" && DURATION.test(bound.key)
					? { kind: "duration", key: bound.key }
					: bound;
			if (value.kind !== target.kind) return false;
			const order = compareCells(value, target);
			if (condition.op === "lt") return order < 0;
			if (condition.op === "lte") return order <= 0;
			if (condition.op === "gt") return order > 0;
			return order >= 0;
		}
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Running a pass

interface PassOutcome {
	end: TabularScanEnd;
	rowsScanned: number;
	rowsMatched: number;
}

function limitsFor(options: TabularQueryOptions): TabularLimits {
	const maxBytes = Math.min(MAX_STATS_BYTES, Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_STATS_BYTES)));
	return { maxBytes, deadline: performance.now() + STATS_DEADLINE_MS };
}

/**
 * Settle the day/month columns: when a needed column holds text that could be dates and no format was declared,
 * read those columns until a value settles which field is the day. A column with no day/month text in its first
 * DETECT_ROWS rows is not a date column; one that holds such text is read to its end if no value settles it, so a
 * deciding value late in the file still counts. A column of numbers read from text is read until a value that is not
 * a number makes it a text column, or to its end.
 */
async function detectDates(source: TabularSource, plan: Plan, limits: TabularLimits): Promise<void> {
	const columns = plan.undetected();
	if (columns.length === 0) return;
	for (const index of columns) plan.detectors.set(index, new DateDetector());
	let rows = 0;
	await source.scan(
		{
			header: () => columns,
			row: (cells) => {
				rows += 1;
				let open = false;
				cells.forEach((cell, slot) => {
					const detector = plan.detectors.get(columns[slot] as number) as DateDetector;
					detector.feed(cell);
					if (detector.needsMore(rows)) open = true;
				});
				return open;
			},
		},
		{ ...limits, probe: true },
	);
	plan.adoptDetection();
}

/** Learn the header, build the plan, settle dates, then run the main pass over the matching rows. */
async function runPass(
	source: TabularSource,
	options: TabularQueryOptions,
	declare: (plan: Plan) => void,
	visit: (cells: Array<Cell | null>, raw: () => unknown[]) => boolean,
): Promise<{ plan: Plan; outcome: PassOutcome }> {
	const where = parseWhere(options.where);
	const limits = limitsFor(options);
	let names: string[] | null = null;
	await source.scan(
		{
			header: (header) => {
				names = header;
				return [];
			},
			row: () => false,
		},
		{ ...limits, maxRows: 0 },
	);
	const plan = new Plan(names ?? [], options, where);
	declare(plan);
	await detectDates(source, plan, limitsFor(options));
	plan.resolveWhere();
	for (const [index, what] of plan.ordered) plan.refuseAmbiguous(index, what);
	let rowsScanned = 0;
	let rowsMatched = 0;
	const end = await source.scan(
		{
			header: () => plan.needed,
			row: (cells, raw) => {
				rowsScanned += 1;
				const resolved = cells.map((cell, slot) => plan.cell(slot, cell));
				if (!plan.matches(resolved)) return true;
				rowsMatched += 1;
				return visit(resolved, raw);
			},
		},
		limits,
	);
	return { plan, outcome: { end, rowsScanned, rowsMatched } };
}

function passFields(outcome: PassOutcome, maxBytes: number): Record<string, unknown> {
	const { end } = outcome;
	const complete = end.stoppedBy === null;
	return {
		view: { exact: complete, sampled: !complete, converted: false } satisfies DataViewFlags,
		complete,
		...(end.stoppedBy !== null
			? {
					stoppedBy: end.stoppedBy,
					partial:
						end.stoppedBy === "byte-cap"
							? `the pass stopped at the ${maxBytes}-byte cap after ${outcome.rowsScanned} rows; every figure covers only those rows. Raise max_bytes (up to ${MAX_STATS_BYTES})`
							: `the pass stopped after ${STATS_DEADLINE_MS / 1000} s at ${outcome.rowsScanned} rows; every figure covers only those rows`,
				}
			: {}),
		bytesScanned: end.bytes,
		rowsScanned: outcome.rowsScanned,
		rowsMatched: outcome.rowsMatched,
	};
}

// ---------------------------------------------------------------------------------------------------------------
// Profile

class NumberSummary {
	n = 0n;
	sum: Decimal = ZERO;
	squares: Decimal = ZERO;
	min: Cell | null = null;
	max: Cell | null = null;

	add(cell: Cell): void {
		const value = keyDecimal(cell.key);
		this.n += 1n;
		this.sum = addDecimal(this.sum, value);
		this.squares = addDecimal(this.squares, multiplyDecimal(value, value));
		if (this.min === null || compareCells(cell, this.min) < 0) this.min = cell;
		if (this.max === null || compareCells(cell, this.max) > 0) this.max = cell;
	}

	report(): Record<string, unknown> {
		const n = this.n;
		// Population variance from exact sums: (n * sum of squares - sum^2) / n^2.
		const [squares, sumSquared, scale] = align(this.squares, multiplyDecimal(this.sum, this.sum));
		const variance = ratio({ c: n * squares - sumSquared, s: scale }, n * n);
		return {
			min: renderCell(this.min),
			max: renderCell(this.max),
			mean: rounded(ratio(this.sum, n)),
			sum: numberJson(renderDecimal(this.sum)),
			std: rounded(Math.sqrt(Math.max(0, variance))),
		};
	}
}

class ColumnProfile {
	count = 0;
	nulls = 0;
	readonly sentinels = new Map<string, number>();
	readonly kinds: Record<Exclude<CellKind, "sentinel">, number> = {
		number: 0,
		date: 0,
		duration: 0,
		text: 0,
		boolean: 0,
	};
	readonly values: ValueCounts;
	readonly numbers = new NumberSummary();
	earliest: Cell | null = null;
	latest: Cell | null = null;

	constructor(
		readonly name: string,
		budget: Budget,
	) {
		this.values = new ValueCounts(budget, true);
	}

	add(cell: Cell | null): void {
		if (cell === null) {
			this.nulls += 1;
			return;
		}
		if (cell.kind === "sentinel") {
			this.sentinels.set(cell.key, (this.sentinels.get(cell.key) ?? 0) + 1);
			return;
		}
		this.count += 1;
		this.kinds[cell.kind] += 1;
		this.values.add(cell);
		if (cell.kind === "number") this.numbers.add(cell);
		else if (cell.kind === "date") {
			if (this.earliest === null || cell.key < this.earliest.key) this.earliest = cell;
			if (this.latest === null || cell.key > this.latest.key) this.latest = cell;
		}
	}

	report(topValues: number, ambiguous: string | null): Record<string, unknown> {
		const present = Object.entries(this.kinds).filter(([, count]) => count > 0);
		const type = present.length === 0 ? "empty" : present.length === 1 ? (present[0]?.[0] as string) : "mixed";
		const top = topEntries([...this.values.counts.values()], topValues);
		return {
			name: this.name,
			type,
			count: this.count,
			nulls: this.nulls,
			...(this.sentinels.size > 0 ? { sentinels: Object.fromEntries(this.sentinels) } : {}),
			...(type === "mixed" ? { kinds: Object.fromEntries(present) } : {}),
			distinct: this.values.distinct,
			...(this.values.estimated ? { distinctEstimated: true } : {}),
			...(topValues > 0 ? { top: top.map((entry) => ({ value: renderCell(entry.cell), count: entry.count })) } : {}),
			...(this.values.estimated && topValues > 0 ? { topEstimated: true } : {}),
			...(this.kinds.number > 0 ? this.numbers.report() : {}),
			...(this.earliest !== null ? { earliest: this.earliest.key, latest: this.latest?.key } : {}),
			...(ambiguous !== null ? { dates: `ambiguous: ${ambiguous}; pass date_format to read them as dates` } : {}),
		};
	}
}

/** The most frequent values, ties by value ascending, without sorting every value. */
function topEntries(
	entries: ReadonlyArray<{ cell: Cell; count: number }>,
	n: number,
): Array<{ cell: Cell; count: number }> {
	const before = (a: { cell: Cell; count: number }, b: { cell: Cell; count: number }): boolean =>
		a.count > b.count || (a.count === b.count && compareCells(a.cell, b.cell) < 0);
	const top: Array<{ cell: Cell; count: number }> = [];
	for (const entry of entries) {
		if (top.length === n && !before(entry, top[n - 1] as { cell: Cell; count: number })) continue;
		let at = top.length;
		while (at > 0 && before(entry, top[at - 1] as { cell: Cell; count: number })) at -= 1;
		top.splice(at, 0, entry);
		if (top.length > n) top.pop();
	}
	return top;
}

async function profile(source: TabularSource, options: TabularQueryOptions): Promise<Record<string, unknown>> {
	const budget: Budget = { entries: 0 };
	let profiles: ColumnProfile[] = [];
	let slots: number[] = [];
	const { plan, outcome } = await runPass(
		source,
		options,
		(plan) => {
			const columns = options.columns ?? plan.names.map((_, index) => index);
			slots = columns.map((column) => plan.slot(column));
			profiles = slots.map((slot) => new ColumnProfile(plan.slotNames[slot] as string, budget));
		},
		(cells) => {
			slots.forEach((slot, index) => {
				(profiles[index] as ColumnProfile).add(cells[slot] ?? null);
			});
			return true;
		},
	);
	const limits = limitsFor(options);
	const estimatedColumns = profiles.filter((column) => column.values.estimated).map((column) => column.name);
	const totalSentinels = profiles.reduce(
		(sum, column) => sum + [...column.sentinels.values()].reduce((colSum, count) => colSum + count, 0),
		0,
	);
	const build = (topValues: number, columnCount: number): Record<string, unknown> => ({
		mode: "profile",
		...passFields(outcome, limits.maxBytes),
		...(plan.whereEcho() !== undefined ? { where: plan.whereEcho() } : {}),
		columns: profiles
			.slice(0, columnCount)
			.map((column, index) => column.report(topValues, plan.ambiguous(plan.needed[slots[index] as number] as number))),
		...(plan.dateFormats() !== undefined ? { dateFormats: plan.dateFormats() } : {}),
		stdDefinition: "population (ddof=0)",
		notes: [
			"count is present values; nulls are empty cells; sentinels (NA, NaN, ...) are counted apart and left out of distinct, top and the numbers",
			...(estimatedColumns.length > 0
				? [`${estimatedColumns.join(", ")}: past ${DISTINCT_EXACT_CAP} distinct values the count is a ${HLL_ESTIMATE_NOTE}`]
				: []),
			...(totalSentinels > 0 ? [`${totalSentinels} missing-value marker(s) were treated as missing`] : []),
			...(topValues < TOP_VALUES ? [`top values were cut to ${topValues} per column to fit the result`] : []),
			...(columnCount < profiles.length
				? [`${profiles.length - columnCount} columns are not listed to fit the result; pass columns`]
				: []),
			...plan.dateNotes(),
			...outcome.end.notes,
		],
	});
	let topValues = TOP_VALUES;
	let columnCount = profiles.length;
	let result = build(topValues, columnCount);
	while (jsonBytes(result) > INSPECT_RESULT_BYTES && topValues > 0) {
		topValues = topValues > 1 ? Math.floor(topValues / 2) : 0;
		result = build(topValues, columnCount);
	}
	while (jsonBytes(result) > INSPECT_RESULT_BYTES && columnCount > 1) {
		columnCount = Math.max(1, Math.floor(columnCount * 0.75));
		result = build(topValues, columnCount);
	}
	return result;
}

// ---------------------------------------------------------------------------------------------------------------
// Aggregates

interface Accumulator {
	add(cells: ReadonlyArray<Cell | null>): void;
	value(): Cell | null;
	/** Present cells this aggregate could not use (text in a sum). */
	skipped: number;
	/** Missing-value marker cells (sentinels) treated as missing by this aggregate. */
	missing: number;
	estimated: boolean;
}

/**
 * The value an aggregate reads from a row: its column's present cell, or for `A*B` the exact product of two
 * numbers. Null means missing (an empty cell, a sentinel, or a missing factor); undefined means present but
 * unusable (text in a product).
 */
function operand(
	aggregate: Aggregate,
	onMissing: () => void,
): (cells: ReadonlyArray<Cell | null>) => Cell | null | undefined {
	const { slot, timesSlot } = aggregate;
	const present = (cell: Cell | null | undefined): Cell | null => {
		if (cell == null) return null;
		if (cell.kind === "sentinel") {
			onMissing();
			return null;
		}
		return cell;
	};
	if (timesSlot < 0) return (cells) => present(cells[slot]);
	return (cells) => {
		const first = present(cells[slot]);
		const second = present(cells[timesSlot]);
		if (first === null || second === null) return null;
		const a = numericKey(first);
		const b = numericKey(second);
		if (a === null || b === null) return undefined;
		return { kind: "number", key: renderDecimal(multiplyDecimal(keyDecimal(a), keyDecimal(b))) };
	};
}

function accumulator(aggregate: Aggregate, budget: Budget): Accumulator {
	const { fn } = aggregate;
	const acc: Accumulator = { add: () => undefined, value: () => null, skipped: 0, missing: 0, estimated: false };
	if (fn === "count" && aggregate.column === undefined) {
		let count = 0;
		acc.add = () => {
			count += 1;
		};
		acc.value = () => ({ kind: "number", key: String(count) });
		return acc;
	}
	const read = operand(aggregate, () => {
		acc.missing += 1;
	});
	if (fn === "count") {
		let count = 0;
		acc.add = (cells) => {
			if (read(cells) != null) count += 1;
		};
		acc.value = () => ({ kind: "number", key: String(count) });
	} else if (fn === "count_distinct") {
		const values = new ValueCounts(budget, false);
		acc.add = (cells) => {
			const cell = read(cells);
			if (cell != null) values.add(cell);
		};
		acc.value = () => {
			acc.estimated = values.estimated;
			return { kind: "number", key: String(values.distinct) };
		};
	} else if (fn === "sum" || fn === "mean") {
		let sum = ZERO;
		let n = 0n;
		acc.add = (cells) => {
			const cell = read(cells);
			if (cell === null) return;
			const key = cell === undefined ? null : numericKey(cell);
			if (key === null) {
				acc.skipped += 1;
				return;
			}
			sum = addDecimal(sum, keyDecimal(key));
			n += 1n;
		};
		acc.value = () => {
			if (fn === "sum") return { kind: "number", key: renderDecimal(sum) };
			return n === 0n ? null : valueCell(rounded(ratio(sum, n)));
		};
	} else {
		let best: Cell | null = null;
		acc.add = (cells) => {
			const cell = read(cells);
			if (cell === null) return;
			if (cell === undefined) {
				acc.skipped += 1;
				return;
			}
			// Numbers win over dates, dates over text: an extreme is taken within the column's leading kind.
			if (best === null || KIND_RANK[cell.kind] < KIND_RANK[best.kind]) best = cell;
			else if (cell.kind === best.kind) {
				const order = compareCells(cell, best);
				if (fn === "min" ? order < 0 : order > 0) best = cell;
			}
		};
		acc.value = () => best;
	}
	return acc;
}

interface Group {
	keys: Array<Cell | null>;
	accumulators: Accumulator[];
	values?: Array<Cell | null>;
}

function splitProductColumn(column: string, has: (name: string) => boolean): [string, string] | null {
	if (has(column) || !column.includes("*")) return null;
	for (let at = column.indexOf("*"); at >= 0; at = column.indexOf("*", at + 1)) {
		const left = column.slice(0, at);
		const right = column.slice(at + 1);
		if (has(left) && has(right)) return [left, right];
	}
	return null;
}

/**
 * Column names explicitly referenced by a table query, parsed with the engine's own `where` and
 * `aggregates` parsers and product-column split rule.
 */
export function tabularQueryColumns(options: TabularQueryOptions, knownColumns?: ReadonlyArray<string>): string[] {
	const names: string[] = [];
	for (const column of options.columns ?? []) if (typeof column === "string") names.push(column);
	for (const clause of parseWhere(options.where)) names.push(clause.column);
	for (const column of options.groupBy ?? []) names.push(column);
	const known = knownColumns === undefined ? null : new Set(knownColumns);
	for (const spec of parseAggregates(options.aggregates)) {
		if (spec.column === undefined) continue;
		const product = known !== null ? splitProductColumn(spec.column, (name) => known.has(name)) : null;
		if (product !== null) names.push(product[0], product[1]);
		else {
			names.push(spec.column);
			if (known === null && spec.column.includes("*")) {
				names.push(...spec.column.split("*").filter((part) => part.length > 0));
			}
		}
	}
	if (typeof options.dateFormat === "object" && options.dateFormat !== null)
		names.push(...Object.keys(options.dateFormat));
	return names;
}

function resolveAggregates(plan: Plan, specs: ReturnType<typeof parseAggregates>): Aggregate[] {
	return specs.map((spec) => {
		let column = spec.column;
		let times: string | undefined;
		if (column !== undefined) {
			const product = splitProductColumn(column, (name) => plan.has(name));
			if (product !== null) [column, times] = product;
		}
		return {
			...spec,
			...(column !== undefined ? { column } : {}),
			...(times !== undefined ? { times } : {}),
			slot: column === undefined ? -1 : plan.slot(column),
			timesSlot: times === undefined ? -1 : plan.slot(times),
		};
	});
}

async function aggregate(source: TabularSource, options: TabularQueryOptions): Promise<Record<string, unknown>> {
	const groupBy = [...(options.groupBy ?? [])];
	const specs = parseAggregates(options.aggregates?.length ? options.aggregates : ["count"]);
	const budget: Budget = { entries: 0 };
	const offset = Math.max(0, Math.floor(options.offset ?? 0));
	const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(options.limit ?? DEFAULT_LIMIT)));
	let aggregates: Aggregate[] = [];
	let keySlots: number[] = [];
	const groups = new Map<string, Group>();
	let total: Accumulator[] = [];
	const names = [...groupBy, ...specs.map((spec) => spec.name)];
	const orderBy = options.orderBy ?? (specs.some((spec) => spec.name === "count") ? "-count" : `-${specs[0]?.name}`);
	const descending = orderBy.startsWith("-");
	const orderName = descending ? orderBy.slice(1) : orderBy;
	const orderAt = names.indexOf(orderName);
	if (groupBy.length > 0 && orderAt < 0) {
		refuse(
			"invalid-argument",
			`order_by "${orderBy}" names neither a group_by column nor an aggregate; use one of ${names.map((name) => JSON.stringify(name)).join(", ")}, with a leading - for descending`,
		);
	}
	const { plan, outcome } = await runPass(
		source,
		options,
		(plan) => {
			keySlots = groupBy.map((column) => plan.slot(column));
			aggregates = resolveAggregates(plan, specs);
			for (const spec of aggregates) {
				if ((spec.fn === "min" || spec.fn === "max") && spec.timesSlot < 0) {
					plan.ordered.push([plan.needed[spec.slot] as number, `${spec.name} orders dates`]);
				}
			}
			total = aggregates.map((spec) => accumulator(spec, budget));
		},
		(cells) => {
			for (const acc of total) acc.add(cells);
			if (keySlots.length === 0) return true;
			const keys = keySlots.map((slot) => cells[slot] ?? null);
			const id = keys.map((cell) => (cell === null ? "\u0000" : cell.key)).join("\u0001");
			let group = groups.get(id);
			if (group === undefined) {
				if (groups.size >= GROUP_CAP) {
					refuse(
						"selection-too-large",
						`group_by produced more than ${GROUP_CAP} groups; group by fewer columns or narrow with where`,
					);
				}
				group = { keys, accumulators: aggregates.map((spec) => accumulator(spec, budget)) };
				groups.set(id, group);
			}
			for (const acc of group.accumulators) acc.add(cells);
			return true;
		},
	);
	const limits = limitsFor(options);
	const totalValues = total.map((acc) => acc.value());
	const totalEstimated = new Set<string>();
	const groupEstimated = new Set<string>();
	const skipped = new Map<string, number>();
	const missing = new Map<string, number>();
	total.forEach((acc, index) => {
		const name = aggregates[index]?.name as string;
		if (acc.estimated) totalEstimated.add(name);
		if (acc.missing > 0) missing.set(name, acc.missing);
		if (acc.skipped > 0) skipped.set(name, acc.skipped);
	});
	const head: Record<string, unknown> = {
		mode: "aggregate",
		...passFields(outcome, limits.maxBytes),
		...(plan.whereEcho() !== undefined ? { where: plan.whereEcho() } : {}),
	};
	const totalRecord = Object.fromEntries(
		aggregates.map((spec, index) => [spec.name, renderCell(totalValues[index] ?? null)]),
	);
	const estimateNotes = (): string[] => {
		if (keySlots.length === 0) {
			return totalEstimated.size > 0
				? [
						`${[...totalEstimated].join(", ")}: past ${DISTINCT_EXACT_CAP} distinct values the count is a ${HLL_ESTIMATE_NOTE}`,
					]
				: [];
		}
		const onlyTotal = [...totalEstimated].filter((name) => !groupEstimated.has(name));
		const withGroups = [...groupEstimated];
		return [
			...(onlyTotal.length > 0
				? [
						`${onlyTotal.join(", ")}: total past ${DISTINCT_EXACT_CAP} distinct values is a ${HLL_ESTIMATE_NOTE}; per-group counts at or below ${DISTINCT_EXACT_CAP} are exact`,
					]
				: []),
			...(withGroups.length > 0
				? [
						`${withGroups.join(", ")}: values past ${DISTINCT_EXACT_CAP} distinct are a ${HLL_ESTIMATE_NOTE}; counts at or below ${DISTINCT_EXACT_CAP} are exact`,
					]
				: []),
		];
	};
	const tail = (shown: number): Record<string, unknown> => ({
		...(plan.dateFormats() !== undefined ? { dateFormats: plan.dateFormats() } : {}),
		notes: [
			...estimateNotes(),
			...[...missing].map(([name, count]) => `${name} treated ${count} missing-value marker(s) as missing`),
			...[...skipped].map(([name, count]) => `${name} skipped ${count} non-numeric cells`),
			...(shown < limit && offset + shown < groups.size
				? [`rows were cut to ${shown} to fit the result; continue at offset ${offset + shown}`]
				: []),
			...plan.dateNotes(),
			...outcome.end.notes,
		],
	});
	if (keySlots.length === 0)
		return { ...head, aggregates: aggregates.map((spec) => spec.name), total: totalRecord, ...tail(0) };
	const ordered = [...groups.values()];
	for (const group of ordered) {
		group.values = [...group.keys, ...group.accumulators.map((acc) => acc.value())];
		group.accumulators.forEach((acc, index) => {
			if (acc.estimated) groupEstimated.add(aggregates[index]?.name as string);
		});
	}
	ordered.sort((a, b) => {
		const left = a.values?.[orderAt] ?? null;
		const right = b.values?.[orderAt] ?? null;
		if (left === null || right === null) {
			if (left !== right) return left === null ? 1 : -1;
		} else {
			const order = compareCells(left, right);
			if (order !== 0) return descending ? -order : order;
		}
		for (let index = 0; index < keySlots.length; index += 1) {
			const tie = compareCells(a.keys[index] ?? null, b.keys[index] ?? null);
			if (tie !== 0) return tie;
		}
		return 0;
	});
	const window = ordered.slice(offset, offset + limit).map((group) => (group.values ?? []).map(renderCell));
	const build = (shown: number): Record<string, unknown> => ({
		...head,
		groupBy,
		aggregates: aggregates.map((spec) => spec.name),
		orderBy,
		groupCount: groups.size,
		offset,
		limit,
		returned: shown,
		hasMore: offset + shown < groups.size,
		...(offset + shown < groups.size ? { nextOffset: offset + shown } : {}),
		columns: names,
		rows: window.slice(0, shown),
		total: totalRecord,
		...tail(shown),
	});
	let shown = window.length;
	let result = build(shown);
	while (jsonBytes(result) > SELECT_VALUE_BYTES && shown > 1) {
		shown = Math.max(1, Math.floor(shown / 2));
		result = build(shown);
	}
	return result;
}

/** op=stats on a table: a column profile, or with group_by or aggregates the aggregate rows and their grand total. */
export async function tabularStats(
	source: TabularSource,
	options: TabularQueryOptions,
): Promise<Record<string, unknown>> {
	if (options.groupBy?.length || options.aggregates?.length) return aggregate(source, options);
	if (options.orderBy !== undefined)
		refuse("invalid-argument", "order_by orders group_by rows; pass group_by or aggregates with it");
	return profile(source, options);
}

/** op=select with where: the matching rows as the source holds them, windowed by offset and limit. */
export async function tabularSelect(
	source: TabularSource,
	options: TabularQueryOptions,
): Promise<Record<string, unknown>> {
	const offset = Math.max(0, Math.floor(options.offset ?? 0));
	const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(options.limit ?? DEFAULT_LIMIT)));
	let projection: number[] = [];
	const rows: unknown[][] = [];
	let hasMore = false;
	let matched = 0;
	const { plan, outcome } = await runPass(
		source,
		options,
		(plan) => {
			projection = (options.columns ?? plan.names.map((_, index) => index)).map((column) => plan.slot(column));
		},
		(_cells, raw) => {
			matched += 1;
			if (matched <= offset) return true;
			if (rows.length >= limit) {
				hasMore = true;
				return false;
			}
			const values = raw();
			rows.push(projection.map((slot) => values[slot] ?? null));
			return true;
		},
	);
	const stoppedEarly = hasMore || outcome.end.stoppedBy !== null;
	const fields = passFields(outcome, limitsFor(options).maxBytes);
	let shown = rows.length;
	const build = (): Record<string, unknown> => {
		const byteCut = shown < rows.length;
		const more = stoppedEarly || byteCut;
		return {
			...fields,
			complete: !stoppedEarly,
			view: {
				exact: !stoppedEarly && !byteCut,
				sampled: stoppedEarly,
				converted: false,
			} satisfies DataViewFlags,
			rowsMatched: stoppedEarly ? null : outcome.rowsMatched,
			where: plan.whereEcho(),
			header: projection.map((slot) => plan.slotNames[slot]),
			offset,
			limit,
			returned: shown,
			hasMore: more,
			...(more ? { nextOffset: offset + shown } : {}),
			rows: rows.slice(0, shown),
			...(plan.dateFormats() !== undefined ? { dateFormats: plan.dateFormats() } : {}),
			notes: [
				...(hasMore && outcome.end.stoppedBy === null
					? [
							`stopped early after ${shown} matching row(s) (limit ${limit}); rowsMatched is null, so use op=stats with aggregates ["count"] for the exact match count`,
						]
					: []),
				...(byteCut ? [`rows were cut to ${shown} to fit the result; continue at offset ${offset + shown}`] : []),
				...plan.dateNotes(),
				...outcome.end.notes,
			],
		};
	};
	let result = build();
	while (jsonBytes(result) > SELECT_VALUE_BYTES && shown > 1) {
		shown = Math.max(1, Math.floor(shown / 2));
		result = build();
	}
	return result;
}

/** The options that only a table reads; their presence on another format is refused. */
export function tabularOnlyOptions(options: TabularQueryOptions): string[] {
	return [
		...(options.where !== undefined ? ["where"] : []),
		...(options.groupBy?.length ? ["group_by"] : []),
		...(options.aggregates?.length ? ["aggregates"] : []),
		...(options.orderBy !== undefined ? ["order_by"] : []),
		...(options.dateFormat !== undefined ? ["date_format"] : []),
	];
}
