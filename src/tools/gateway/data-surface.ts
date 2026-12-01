// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { DATA_FORMATS } from "@pancode/scidata";
import { Type } from "typebox";
import { ToolNames } from "../../core/tool-names.js";
import { StringEnum } from "../../engine/ai.js";
import type { ToolSurface } from "../lazy-tool.js";
import { resolveToCwd } from "../path-utils.js";

/**
 * The `data` capability's immutable surface, kept apart from its streaming
 * implementation so the registry can attach the schema and defer the readers
 * until the first call.
 */

export const DATA_TOOL_NAME = ToolNames.Data;

export const DATA_OPS = ["inspect", "select", "validate", "stats"] as const;
export type DataOp = (typeof DATA_OPS)[number];

const DESCRIPTION =
	'Call via gateway(op="call", capability="data", args={op: "inspect"|"stats"|"select"|"validate", path: "<file>", ...}), e.g. args={op: "stats", path: "sales.csv", group_by: ["region"], aggregates: ["mean:amount", "max:amount"]}. ' +
	"Inspect, select, validate, or summarize a structured or scientific data file read-only, without loading it whole. " +
	"Text and SQLite: CSV/TSV (delimiter and header detection, per-column types, sentinels such as NA counted, never converted), JSON (document shape, RFC 6901 pointer selection), JSON Lines (record windows), xlsx workbooks (table names the sheet, default the first; inspect keeps date cells as Excel serials), and SQLite (op=inspect lists tables, views and columns, and with table adds a row count and sample; op=select takes one SELECT, WITH, VALUES or EXPLAIN statement in sql, or a table with optional columns). op=validate checks a text file against its format. " +
	'Tables (CSV, TSV, xlsx, Parquet) answer counts and aggregates exactly, so no script is needed for them. op=stats profiles columns (default all): count of present values, nulls (empty cells), sentinels (NA, N/A, n/a, #N/A, NaN, nan, null, NULL, None, <NA>, -, and xlsx error cells, counted apart as missing), distinct (exact up to 100000, then estimated and flagged), the top 5 values, min, max, mean, sum and population std for numbers, earliest and latest for dates. where filters rows first: an object keyed by column whose conditions all must hold, e.g. {"Country": "Greece", "Quantity": {"lt": 0}, "InvoiceNo": {"starts_with": "C"}, "CustomerID": {"is_null": true}}; operators eq, ne, in, lt, lte, gt, gte, is_null, starts_with, contains, a bare value means eq, and only is_null matches an empty cell. op=stats with aggregates (count, count:col, count_distinct:col, sum:col, mean:col, min:col, max:col; col may be A*B, the per-row product of two columns) and optional group_by returns one row per group sorted by order_by (an output name, leading - for descending; default -count), paged by offset and limit (default 50, max 1000), plus total over every matching row so the groups reconcile; without group_by it returns only total, e.g. aggregates ["count"] is the exact number of matching rows. op=select with where returns the matching rows, paged. Numbers compare and group by value (17850.0 equals 17850; 00123 stays text), except in a column that also holds text, where values key as text (15E02 is not 1500) while sum, mean and a number bound in lt, lte, gt or gte still read the plain numbers; sums are exact decimals. ISO 8601 text is a date; a day/month column such as 12/1/2010 is a date only when some value settles which field is the day, else stats reports it ambiguous and where or min/max on it is refused until date_format is given (one format, or one per column; tokens YYYY YY MM M DD D HH H mm ss, e.g. "D/M/YYYY H:mm"); xlsx date cells become ISO dates (view.converted); times are naive, read as UTC; dateFormats names the format used per column. A pass streams until max_bytes (default 256 MiB) or 60 s; complete false with stoppedBy means every figure covers only the rows scanned, and a select that stops at its limit reports rowsMatched null. ' +
	"Scientific: HDF5, NetCDF-4 (read as HDF5), classic NetCDF (CDF-1, CDF-2 and CDF-5), Parquet, Zarr v2 and v3 stores, and ADIOS2 BP4 and BP5 directories (path is the store or .bp directory). op=inspect reports the group and variable tree with dtype, shape, named dimensions, attributes with a cf block (units, long_name, standard_name, _FillValue, missing_value, scale_factor, add_offset, calendar, valid_min, valid_max, valid_range, coordinates), chunk shape and compression filters, and for Parquet the schema, row groups, per-column codecs and sizes, and footer statistics (min, max, null count) without scanning; variable narrows it to one variable or group. op=select reads a hyperslab of variable (start, count, stride; one entry per dimension; count omitted returns the first 200 elements, an explicit count above 2000 elements is refused) or a Parquet row window (offset, limit up to 1000, columns); values are raw as stored, with scale_factor and add_offset not applied. op=stats on an HDF5, NetCDF or Zarr variable gives min, max, argmin and argmax (absolute index of the first min and max, one entry per dimension), mean, population std, NaN, infinity, fill-value and missing-value counts over the same selection, streaming in slabs until max_bytes (default 256 MiB) or 60 s and saying when either cut it short; on Parquet it is the table op=stats above. Fill and missing values come from the _FillValue and missing_value attributes only. On-disk size per HDF5 dataset and Zarr array is not reported (classic NetCDF and Parquet sizes are). Zarr: inspect lists groups and arrays with dtype, shape, dimension names, chunks, codecs and fill_value; value reads decode chunks stored raw or with zlib, gzip or zstd (plus bytes, crc32c and identity transpose), read unwritten chunks as fill_value, and refuse blosc, lz4, sharding, filters and other codecs. ADIOS2: op=inspect only, from metadata: variables with type, global or local kind, shape, steps, block count, per-block min and max, per-step scalar values, and attributes; value reads are refused, as are BP3 files and big-endian output. These Zarr and ADIOS2 refusals name the run_script route (zarr; adios2 or bpls). The HDF5 reader (h5wasm 0.10.3) and Parquet reader (hyparquet 1.31.5) are downloaded once on first use from the npm registry, sha256-pinned and cached; offline, the refusal names the URL, the cache path and the run_script route (h5py, netCDF4 or pyarrow). Zarr, ADIOS2 and classic NetCDF need no download. " +
	"Every result carries view {exact, sampled, converted} and honest counts (rowCount null or complete false means the scan stopped early), and large integers or non-finite values are reported as $literal, never rounded. Refuses invalid UTF-8, binary, and unsupported formats with an actionable reason.";

function numberArg(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim().length > 0) {
		const parsed = Number(value);
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	return undefined;
}

/** An integer list from an array, a JSON array string, or a comma-separated string. */
function integerListArg(value: unknown): number[] | undefined {
	let items: unknown = value;
	if (typeof value === "string") {
		const text = value.trim().replace(/^\[|\]$/gu, "");
		if (text.length === 0) return undefined;
		items = text.split(",").map((part) => part.trim());
	}
	if (typeof items === "number") items = [items];
	if (!Array.isArray(items) || items.length === 0) return undefined;
	const out: number[] = [];
	for (const item of items) {
		const parsed = numberArg(item);
		if (parsed === undefined) return undefined;
		out.push(parsed);
	}
	return out;
}

export function headerArg(value: unknown): "auto" | boolean | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value === "boolean") return value;
	if (value === "auto") return "auto";
	if (value === "true") return true;
	if (value === "false") return false;
	return undefined;
}

/** A JSON object or array given as a string, parsed; anything else, malformed JSON included, is left for the reader to refuse. */
function jsonArg(value: unknown): unknown {
	if (typeof value !== "string" || !/^\s*[[{]/u.test(value)) return value;
	try {
		return JSON.parse(value) as unknown;
	} catch {
		// A filter that does not parse must fail as a refusal, never turn into an unfiltered count.
		return value;
	}
}

const AGGREGATE_PART = /^(?:count|count_distinct|sum|mean|min|max)(?::|$)/u;

/** A list of names: an array, a JSON array string, or one name; aggregates also split "count,sum:Sales". */
function namesArg(value: unknown, aggregates = false): unknown {
	const parsed = jsonArg(value);
	if (typeof parsed !== "string") return parsed;
	if (aggregates) {
		const parts = parsed.split(",").map((part) => part.trim());
		if (parts.length > 1 && parts.every((part) => AGGREGATE_PART.test(part))) return parts;
	}
	return [parsed];
}

function columnsArg(value: unknown): Array<string | number> | undefined {
	if (typeof value === "string") {
		const parts = value
			.split(",")
			.map((part) => part.trim())
			.filter((part) => part.length > 0);
		return parts.length > 0 ? parts : undefined;
	}
	if (!Array.isArray(value)) return undefined;
	const out: Array<string | number> = [];
	for (const entry of value) {
		if (typeof entry === "string" || (typeof entry === "number" && Number.isFinite(entry))) out.push(entry);
	}
	return out.length > 0 ? out : undefined;
}

/**
 * Accept the weak-model argument shapes without teaching every reader about
 * them: numbers as strings, `columns` as a comma-separated string, `header`
 * as "true"/"false", `file`/`file_path` for `path`, `sheet` for `table`,
 * and `where`, `group_by`, `aggregates` and `date_format` as JSON strings.
 */
export function prepareDataArguments(args: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = { ...args };
	if (typeof out.path !== "string") {
		const alias = out.file ?? out.file_path ?? out.filePath;
		if (typeof alias === "string") out.path = alias;
	}
	if (typeof out.path === "string") out.path = out.path.trim();
	for (const key of ["start", "count", "stride"] as const) {
		const parsed = integerListArg(out[key]);
		if (parsed !== undefined) out[key] = parsed;
		else if (out[key] !== undefined) delete out[key];
	}
	if (typeof out.variable !== "string") {
		const alias = out.dataset ?? out.column;
		if (typeof alias === "string") out.variable = alias;
	}
	for (const [alias, key] of [
		["sheet", "table"],
		["groupBy", "group_by"],
		["orderBy", "order_by"],
		["dateFormat", "date_format"],
	] as const) {
		if (out[key] === undefined && out[alias] !== undefined) out[key] = out[alias];
	}
	if (out.where !== undefined) out.where = jsonArg(out.where);
	if (out.date_format !== undefined) out.date_format = jsonArg(out.date_format);
	if (out.group_by !== undefined) out.group_by = namesArg(out.group_by);
	if (out.aggregates !== undefined) out.aggregates = namesArg(out.aggregates, true);
	for (const key of ["sample_rows", "offset", "limit", "max_bytes"] as const) {
		const parsed = numberArg(out[key]);
		if (parsed !== undefined) out[key] = parsed;
		else if (out[key] !== undefined) delete out[key];
	}
	if (out.max_rows !== undefined && out.max_rows !== null) {
		const parsed = numberArg(out.max_rows);
		if (parsed !== undefined) out.max_rows = parsed;
		else delete out.max_rows;
	}
	const header = headerArg(out.header);
	if (header !== undefined) out.header = header;
	else if (out.header !== undefined) delete out.header;
	const columns = columnsArg(out.columns);
	if (columns !== undefined) out.columns = columns;
	else if (out.columns !== undefined) delete out.columns;
	return out;
}

/** Freeze the reader's normalized target before path policy admission. */
export function prepareDataAdmissionArguments(
	args: Record<string, unknown>,
	cwd = process.cwd(),
): Record<string, unknown> {
	const prepared = prepareDataArguments(args);
	if (typeof prepared.path === "string" && prepared.path.length > 0) prepared.path = resolveToCwd(prepared.path, cwd);
	return prepared;
}

export const dataToolSurface: ToolSurface = {
	name: DATA_TOOL_NAME,
	description: DESCRIPTION,
	parameters: Type.Object({
		op: StringEnum(DATA_OPS, { description: "inspect, select, validate, or stats." }),
		path: Type.String({
			description: "Data file, Zarr store or ADIOS2 .bp directory, relative to the workspace root or absolute.",
		}),
		format: Type.Optional(
			StringEnum(DATA_FORMATS, {
				description:
					"Format when the extension or content does not say: csv, tsv, json, jsonl, sqlite, hdf5, netcdf, parquet, zarr, adios2, xlsx.",
			}),
		),
		delimiter: Type.Optional(Type.String({ description: "CSV/TSV: one delimiter character (or \\t)." })),
		header: Type.Optional(
			Type.Union([Type.Boolean(), Type.Literal("auto")], {
				description: 'CSV/TSV and xlsx: "auto" (default) detects a header row; true or false forces it.',
			}),
		),
		sample_rows: Type.Optional(
			Type.Number({ description: "inspect: rows or top-level members kept as the sample (default 10, max 1000)." }),
		),
		max_rows: Type.Optional(
			Type.Union([Type.Number(), Type.Null()], {
				description:
					"inspect and validate: rows scanned before the view becomes sampled or the verdict partial (default 100000; null scans the whole file).",
			}),
		),
		offset: Type.Optional(
			Type.Number({
				description:
					"select: 0-based first row (of the matching rows with where), record, or array element; stats with group_by: first group.",
			}),
		),
		limit: Type.Optional(
			Type.Number({
				description:
					"select: rows returned (default 50, max 1000); stats with group_by: groups returned (default 50, max 1000).",
			}),
		),
		columns: Type.Optional(
			Type.Array(Type.Union([Type.String(), Type.Number()]), {
				description:
					"select on a table (CSV/TSV, xlsx, Parquet): names or 0-based indices to return; stats on a table: the columns to profile (default all); SQLite with table: column names.",
			}),
		),
		pointer: Type.Optional(
			Type.String({ description: 'select, JSON: RFC 6901 pointer to the value to return; "" is the whole document.' }),
		),
		sql: Type.Optional(
			Type.String({
				description:
					"select, SQLite: one read-only SELECT, WITH, VALUES or EXPLAIN statement, stopped after 30 s; offset and limit window its rows.",
			}),
		),
		variable: Type.Optional(
			Type.String({
				description:
					"HDF5/NetCDF/Zarr: variable or group path (inspect narrows to it; select and stats read it). ADIOS2: variable name (inspect only). Table stats: one column to profile.",
			}),
		),
		start: Type.Optional(
			Type.Array(Type.Number(), {
				description: "HDF5/NetCDF/Zarr select and stats: 0-based first index per dimension (default 0).",
			}),
		),
		count: Type.Optional(
			Type.Array(Type.Number(), {
				description: "HDF5/NetCDF/Zarr select and stats: elements per dimension (default: the rest of the dimension).",
			}),
		),
		stride: Type.Optional(
			Type.Array(Type.Number(), { description: "HDF5/NetCDF/Zarr select and stats: step per dimension (default 1)." }),
		),
		max_bytes: Type.Optional(
			Type.Number({
				description:
					"stats, and select with where: bytes read before the pass stops and reports itself incomplete (default 268435456, max 8 GiB); xlsx counts the inflated sheet, Parquet the decoded columns.",
			}),
		),
		table: Type.Optional(
			Type.String({
				description:
					"SQLite: inspect counts and samples this table; select reads it instead of sql. xlsx: the sheet (default the first).",
			}),
		),
		where: Type.Optional(
			Type.Record(Type.String(), Type.Unknown(), {
				description:
					'Tables, stats and select: rows where every condition holds. Keys are columns; a value is a bare value (eq), an array (in), null (is_null), or an object of operators: eq, ne, in, lt, lte, gt, gte, is_null, starts_with, contains. Example {"Quantity": {"lt": 0}, "InvoiceNo": {"starts_with": "C"}}.',
			}),
		),
		group_by: Type.Optional(
			Type.Array(Type.String(), { description: "Tables, stats: key columns; one result row per distinct key." }),
		),
		aggregates: Type.Optional(
			Type.Array(Type.String(), {
				description:
					'Tables, stats: count, count:col (present values), count_distinct:col, sum:col, mean:col, min:col, max:col; col may be A*B. Default ["count"] with group_by. Each name is also its output column.',
			}),
		),
		order_by: Type.Optional(
			Type.String({
				description: 'Tables, stats with group_by: an output column, "-" prefix for descending (default "-count").',
			}),
		),
		date_format: Type.Optional(
			Type.Union([Type.String(), Type.Record(Type.String(), Type.String())], {
				description:
					'Tables: how to read day/month date text, for every column or per column ({"Order Date": "D/M/YYYY"}). Tokens YYYY YY MM M DD D HH H mm ss; other characters literal.',
			}),
		),
	}),
	baseActionClass: "read",
	executionMode: "parallel",
	prepareArguments: prepareDataArguments,
	prepareAdmissionArguments: prepareDataAdmissionArguments,
};
