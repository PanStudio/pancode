// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { extname, join } from "node:path";
import {
	type CsvHeaderOption,
	type CsvInspectResult,
	type CsvSelectResult,
	type CsvValidateResult,
	csvTable,
	detectCsvDelimiter,
	inspectCsv,
	selectCsv,
	validateCsv,
} from "./csv.js";
import {
	inspectJson,
	type JsonInspectResult,
	type JsonSelectResult,
	type JsonValidateResult,
	selectJson,
	validateJson,
} from "./json.js";
import {
	inspectJsonl,
	type JsonlInspectResult,
	type JsonlSelectResult,
	type JsonlValidateResult,
	selectJsonl,
	validateJsonl,
} from "./jsonl.js";
import type { RunnerOptions } from "./runner.js";
import type { ScientificRequest, ScientificResult } from "./scientific-shared.js";
import {
	DATA_FORMATS,
	type DataFormat,
	type DataRefusal,
	type DataViewFlags,
	isDataFormat,
	refusal,
	refusalFromError,
	statDataFile,
} from "./shared.js";
import type { SqliteInspectResult, SqliteReader, SqliteSelectResult } from "./sqlite-reader.js";
import {
	type TabularQueryOptions,
	type TabularSource,
	tabularOnlyOptions,
	tabularSelect,
	tabularStats,
} from "./tabular.js";
import { inspectXlsx, withXlsxRefusals, type XlsxInspectResult, xlsxTable } from "./xlsx.js";

/**
 * Public entry points for structured-data inspection, selection, and
 * validation over CSV/TSV, JSON, and JSON Lines files, HDF5, NetCDF, Parquet,
 * Zarr and ADIOS2 BP data, plus read-only inspection and selection over SQLite
 * databases through a reader the host supplies. Every function streams,
 * returns a JSON-serializable result whose `view` says whether it is exact or
 * sampled, and refuses with a typed reason instead of guessing at bytes it
 * cannot read as the declared format.
 */

export type { ReaderAsset, ResolveAsset, ResolveAssetOptions } from "./assets.js";
export { SCIENTIFIC_READERS } from "./assets.js";

export type {
	CsvColumnReport,
	CsvHeaderOption,
	CsvInspectResult,
	CsvIssue,
	CsvRaggedRow,
	CsvSelectResult,
	CsvValidateResult,
} from "./csv.js";
export type {
	JsonDuplicateKeyReport,
	JsonInspectResult,
	JsonPrecisionReport,
	JsonSampleMember,
	JsonSelectResult,
	JsonValidateResult,
} from "./json.js";
export type { JsonValueType } from "./json-stream-parser.js";
export { type JsonEventSink, type JsonScalarEvent, JsonStreamParser } from "./json-stream-parser.js";
export type {
	JsonLiteralPlaceholder,
	JsonSummaryPlaceholder,
	JsonTruncatedString,
	JsonValue,
} from "./json-value-builder.js";
export type {
	JsonlInspectResult,
	JsonlInvalidLine,
	JsonlSelectedRecord,
	JsonlSelectResult,
	JsonlValidateResult,
} from "./jsonl.js";
export type { ScientificResult } from "./scientific-shared.js";
export type {
	CellClass,
	ColumnType,
	DataFormat,
	DataRefusal,
	DataRefusalReason,
	DataViewFlags,
	PrecisionIssue,
	PrecisionKind,
} from "./shared.js";
export {
	cutView,
	DATA_FORMATS,
	exactView,
	isDataFormat,
	isDataRefusal,
	refusal,
	resolveMaxRows,
	SENTINEL_TOKENS,
	sampledView,
} from "./shared.js";
export type {
	SqliteColumn,
	SqliteInspectOptions,
	SqliteInspectResult,
	SqliteObject,
	SqliteReader,
	SqliteSelectOptions,
	SqliteSelectResult,
} from "./sqlite-reader.js";
export type { TabularQueryOptions } from "./tabular.js";
export {
	inspectXlsx,
	XLSX_MAX_BYTES,
	type XlsxColumnReport,
	type XlsxInspectOptions,
	type XlsxInspectResult,
} from "./xlsx.js";
/** The CSV and TSV reader alone: it needs no host runtime, so a profiler outside the data tool reads with it. */
export { detectCsvDelimiter, inspectCsv };

export interface ScidataOptions extends RunnerOptions {
	/** Reads SQLite databases; without one a SQLite request is refused as `reader-unavailable`. */
	sqlite?: SqliteReader | undefined;
}

const EXTENSION_FORMATS: Readonly<Record<string, DataFormat>> = {
	".csv": "csv",
	".tsv": "tsv",
	".tab": "tsv",
	".json": "json",
	".jsonl": "jsonl",
	".ndjson": "jsonl",
	".sqlite": "sqlite",
	".sqlite3": "sqlite",
	".db": "sqlite",
	".db3": "sqlite",
	".h5": "hdf5",
	".hdf5": "hdf5",
	".hdf": "hdf5",
	".he5": "hdf5",
	".nc": "netcdf",
	".nc4": "netcdf",
	".netcdf": "netcdf",
	".cdf": "netcdf",
	".parquet": "parquet",
	".parq": "parquet",
	".pq": "parquet",
	".zarr": "zarr",
	".bp": "adios2",
	".xlsx": "xlsx",
};

// The SQLite header string, kept here so detection never loads the reader.
const SQLITE_MAGIC = "SQLite format 3\0";
const HDF5_MAGIC = Buffer.from([0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a]);
/** HDF5 allows a user block before the superblock, so its signature may sit at 0, 512, 1024, 2048, ... */
const HDF5_SIGNATURE_OFFSETS = [0, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536];

type ScientificFormat = "hdf5" | "netcdf" | "parquet" | "zarr" | "adios2";

function isScientificFormat(format: DataFormat): format is ScientificFormat {
	return format === "hdf5" || format === "netcdf" || format === "parquet" || format === "zarr" || format === "adios2";
}

/** The format a directory holds: a Zarr store or node, or an ADIOS2 BP4/BP5 directory; null for anything else. */
function directoryFormat(path: string): "zarr" | "adios2" | null {
	if (["zarr.json", ".zgroup", ".zarray"].some((name) => existsSync(join(path, name)))) return "zarr";
	if (existsSync(join(path, "md.idx")) && existsSync(join(path, "md.0"))) return "adios2";
	return null;
}

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/**
 * statDataFile, except that a directory passes when it is a Zarr store or an
 * ADIOS2 BP directory: both formats are directories of files, not one file.
 */
export function statDataPath(path: string): { size: number } | DataRefusal {
	if (isDirectory(path)) {
		if (directoryFormat(path) !== null) return { size: 0 };
		return refusal(
			"not-a-file",
			`${path} is a directory; the data tool reads a directory only as a Zarr store (zarr.json, .zgroup or .zarray) or an ADIOS2 BP4/BP5 directory (md.idx and md.0)`,
			{ path },
		);
	}
	return statDataFile(path);
}
type ScientificContainer = ScientificRequest["container"];

async function readPrefix(path: string, length: number, position: number): Promise<Buffer> {
	const handle = await open(path, "r");
	try {
		const buffer = Buffer.alloc(length);
		const { bytesRead } = await handle.read(buffer, 0, length, position);
		return buffer.subarray(0, bytesRead);
	} finally {
		await handle.close();
	}
}

async function hasHdf5Signature(path: string): Promise<boolean> {
	for (const offset of HDF5_SIGNATURE_OFFSETS) {
		const bytes = await readPrefix(path, HDF5_MAGIC.length, offset);
		if (bytes.length < HDF5_MAGIC.length) return false;
		if (bytes.equals(HDF5_MAGIC)) return true;
	}
	return false;
}

/**
 * The container a scientific file really is, from its signature: NetCDF-4 is
 * HDF5 underneath and goes to the HDF5 reader, classic NetCDF (CDF 1, 2 or 5)
 * to the native one. A file whose bytes match none is refused, whatever its
 * extension says.
 */
async function scientificContainer(path: string, format: DataFormat): Promise<ScientificContainer | DataRefusal> {
	if (format === "zarr" || format === "adios2") {
		if (!isDirectory(path) || directoryFormat(path) !== format) {
			const wanted =
				format === "zarr"
					? "a Zarr store is a directory holding zarr.json (v3) or .zgroup/.zarray (v2)"
					: "an ADIOS2 BP4 or BP5 output is a directory holding md.idx and md.0; single-file BP3 is not read here, use run_script with the adios2 Python package or bpls";
			return refusal("unsupported-format", `${path} is not read as ${format}: ${wanted}`, { path });
		}
		if (format === "zarr") return "zarr";
		const version = (await readPrefix(join(path, "md.idx"), 1, 37))[0];
		if (version === 4) return "bp4";
		if (version === 5) return "bp5";
		return refusal(
			"unsupported-format",
			`${path}/md.idx declares BP version ${version ?? "none"}; BP4 and BP5 are read here. Use run_script with the adios2 Python package or bpls`,
			{ path },
		);
	}
	const head = await readPrefix(path, 4, 0);
	if (format === "parquet") {
		if (head.toString("latin1") === "PAR1") return "parquet";
		return refusal("unsupported-format", `${path} does not start with the Parquet signature PAR1`, { path });
	}
	if (head.length === 4 && head.toString("latin1", 0, 3) === "CDF") {
		if ([1, 2, 5].includes(head[3] as number)) return "netcdf3";
		return refusal("unsupported-format", `${path} has CDF version byte ${head[3]}; classic NetCDF is version 1, 2 or 5`, {
			path,
		});
	}
	if (await hasHdf5Signature(path)) return "hdf5";
	return refusal(
		"unsupported-format",
		`${path} is neither HDF5 (NetCDF-4) nor classic NetCDF: it has no HDF5 signature and does not start with CDF`,
		{ path },
	);
}

async function runScientificOp(
	runtime: ScidataOptions,
	op: ScientificRequest["op"],
	path: string,
	format: DataFormat,
	request: Omit<ScientificRequest, "op" | "container" | "path">,
	signal: AbortSignal | undefined,
	onProgress?: ((values: number) => void) | undefined,
): Promise<ScientificResult | DataRefusal> {
	const container = await scientificContainer(path, format);
	if (typeof container !== "string") return container;
	return (await import("./runner.js")).runScientific({ op, container, path, ...request }, runtime, signal, onProgress);
}

/** The scientific request fields an options object carries, without undefined members. */
function scientificFields(options: ScientificOptions): Omit<ScientificRequest, "op" | "container" | "path"> {
	return {
		...(options.variable !== undefined ? { variable: options.variable } : {}),
		...(options.start !== undefined ? { start: options.start } : {}),
		...(options.count !== undefined ? { count: options.count } : {}),
		...(options.stride !== undefined ? { stride: options.stride } : {}),
		...(options.offset !== undefined ? { offset: options.offset } : {}),
		...(options.limit !== undefined ? { limit: options.limit } : {}),
		...(options.columns !== undefined ? { columns: options.columns.map(String) } : {}),
		...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
	};
}

export interface ScientificOptions {
	/** HDF5/NetCDF/Zarr: variable or group path; ADIOS2: variable name; Parquet stats: column. */
	variable?: string;
	/** HDF5/NetCDF hyperslab, one entry per dimension. */
	start?: number[];
	count?: number[];
	stride?: number[];
	offset?: number;
	limit?: number;
	columns?: ReadonlyArray<string | number>;
	/** stats: raw bytes read before the pass stops. */
	maxBytes?: number;
}

const SNIFF_BYTES = 4096;

/**
 * Resolve the format of a data file: the explicit argument wins, then the
 * extension, then a bounded look at the first bytes. Null means the file is
 * not recognizably one of the supported formats; callers refuse with
 * `unsupported-format` rather than reading it as something it is not.
 */
export async function detectDataFormat(path: string, explicit?: string | null): Promise<DataFormat | null> {
	if (explicit !== undefined && explicit !== null) {
		const normalized = explicit.trim().toLowerCase();
		return isDataFormat(normalized) ? normalized : null;
	}
	if (isDirectory(path)) return directoryFormat(path);
	const byExtension = EXTENSION_FORMATS[extname(path).toLowerCase()];
	if (byExtension !== undefined) return byExtension;
	let text: string;
	try {
		const head = await readPrefix(path, 8, 0);
		if (head.equals(HDF5_MAGIC)) return "hdf5";
		if (head.length >= 4 && head.toString("latin1", 0, 3) === "CDF" && [1, 2, 5].includes(head[3] as number))
			return "netcdf";
		if (head.length >= 4 && head.toString("latin1", 0, 4) === "PAR1") return "parquet";
		const handle = await open(path, "r");
		try {
			const buffer = Buffer.alloc(SNIFF_BYTES);
			const { bytesRead } = await handle.read(buffer, 0, SNIFF_BYTES, 0);
			text = buffer.subarray(0, bytesRead).toString("utf8");
		} finally {
			await handle.close();
		}
	} catch {
		return null;
	}
	if (text.startsWith(SQLITE_MAGIC)) return "sqlite";
	if (text.startsWith("﻿")) text = text.slice(1);
	const trimmed = text.trimStart();
	if (trimmed.length === 0) return null;
	const first = trimmed[0];
	if (first === "[" || first === "{") {
		// One JSON document per line reads as JSONL when a second line also opens a value.
		const lines = trimmed.split(/\r?\n/u).filter((line) => line.trim().length > 0);
		const second = lines[1]?.trimStart()[0];
		if (lines.length > 1 && (second === "{" || second === "[") && (lines[0] ?? "").trimEnd().endsWith("}")) {
			return "jsonl";
		}
		return "json";
	}
	const firstLine = trimmed.split(/\r?\n/u)[0] ?? "";
	if (firstLine.includes("\t")) return "tsv";
	if (firstLine.includes(",") || firstLine.includes(";") || firstLine.includes("|")) return "csv";
	return null;
}

function unsupported(path: string, explicit: string | null | undefined): DataRefusal {
	const named = explicit === undefined || explicit === null ? "" : ` (${JSON.stringify(explicit)})`;
	return refusal(
		"unsupported-format",
		`${path} is not a supported structured-data format${named}; supported formats are ${DATA_FORMATS.join(", ")}. Pass format explicitly for a file with an unusual extension, or use run_script with a library for other binary formats.`,
		{ path, supported: DATA_FORMATS },
	);
}

export interface InspectDataOptions extends Pick<ScientificOptions, "variable"> {
	/** Detected from the extension or content when omitted. */
	format?: string | null;
	/** CSV/TSV delimiter override (one character or \t). */
	delimiter?: string;
	/** CSV/TSV header handling: "auto" (default), true, or false. */
	header?: CsvHeaderOption;
	/** SQLite: the table to count and sample; xlsx: the sheet. */
	table?: string;
	/** Rows (CSV, JSONL, SQLite table) or top-level elements/members (JSON) kept as the sample; default 10, max 1000. */
	sampleRows?: number;
	/** Rows scanned before the view becomes sampled; default 100000, null for unbounded. */
	maxRows?: number | null;
	signal?: AbortSignal | undefined;
}

export type InspectDataResult =
	| CsvInspectResult
	| XlsxInspectResult
	| JsonInspectResult
	| JsonlInspectResult
	| SqliteInspectResult
	| ScientificResult;

function sqliteUnavailable(path: string): DataRefusal {
	return refusal(
		"reader-unavailable",
		`${path} is a SQLite database, and this host supplied no SQLite reader; open it with the sqlite3 command line or a SQLite library instead`,
		{ path },
	);
}

async function inspectData(
	runtime: ScidataOptions,
	path: string,
	options: InspectDataOptions = {},
): Promise<InspectDataResult | DataRefusal> {
	const stat = statDataPath(path);
	if ("ok" in stat) return stat;
	const format = await detectDataFormat(path, options.format);
	if (format === null) return unsupported(path, options.format);
	if (isScientificFormat(format)) {
		return runScientificOp(runtime, "inspect", path, format, scientificFields(options), options.signal);
	}
	if (options.variable !== undefined) {
		return refusal("invalid-argument", "variable applies to HDF5, NetCDF, Zarr, ADIOS2 and Parquet data", { path });
	}
	const shared = {
		...(options.sampleRows !== undefined ? { sampleRows: options.sampleRows } : {}),
		...(options.maxRows !== undefined ? { maxRows: options.maxRows } : {}),
		signal: options.signal,
	};
	try {
		switch (format) {
			case "csv":
			case "tsv":
				return await inspectCsv(path, {
					...shared,
					format,
					...(options.delimiter !== undefined ? { delimiter: options.delimiter } : {}),
					...(options.header !== undefined ? { header: options.header } : {}),
				});
			case "json":
				return await inspectJson(path, shared);
			case "jsonl":
				return await inspectJsonl(path, shared);
			case "xlsx":
				return await inspectXlsx(path, {
					...shared,
					...(options.table !== undefined ? { sheet: options.table } : {}),
					...(options.header !== undefined ? { header: options.header } : {}),
				});
			case "sqlite":
				if (runtime.sqlite === undefined) return sqliteUnavailable(path);
				return await runtime.sqlite.inspect(path, stat.size, {
					...shared,
					...(options.table !== undefined ? { table: options.table } : {}),
				});
		}
	} catch (error) {
		return refusalFromError(error, path, options.signal);
	}
}

export interface SelectDataOptions
	extends Pick<ScientificOptions, "variable" | "start" | "count" | "stride" | "maxBytes">,
		Pick<TabularQueryOptions, "where" | "dateFormat"> {
	format?: string | null;
	delimiter?: string;
	header?: CsvHeaderOption;
	/** CSV, JSONL, and JSON array windows: 0-based first row. */
	offset?: number;
	/** Rows returned; default 50, max 1000. */
	limit?: number;
	/** CSV/TSV: header names or 0-based indices to project. */
	columns?: ReadonlyArray<string | number>;
	/** JSON: RFC 6901 pointer to the value to return; "" is the whole document. */
	pointer?: string;
	/** SQLite: one read-only SELECT, WITH, VALUES or EXPLAIN statement. */
	sql?: string;
	/** SQLite: a table to select from instead of sql; xlsx: the sheet. */
	table?: string;
	signal?: AbortSignal | undefined;
}

/** A tabular.ts result over a text table or a workbook; Parquet's travels as a ScientificResult. */
export type TabularResult = Record<string, unknown> & {
	ok: true;
	format: "csv" | "tsv" | "xlsx";
	path: string;
	/** File size. */
	bytes: number;
	view: DataViewFlags;
};

export type SelectDataResult =
	| CsvSelectResult
	| TabularResult
	| JsonSelectResult
	| JsonlSelectResult
	| SqliteSelectResult
	| ScientificResult;

async function selectData(
	runtime: ScidataOptions,
	path: string,
	options: SelectDataOptions = {},
): Promise<SelectDataResult | DataRefusal> {
	const stat = statDataPath(path);
	if ("ok" in stat) return stat;
	const format = await detectDataFormat(path, options.format);
	if (format === null) return unsupported(path, options.format);
	const query = tabularQuery(options);
	const tableOnly = tabularOnlyOptions(options);
	const statsOnly = tableOnly.filter((name) => name === "group_by" || name === "aggregates" || name === "order_by");
	if (statsOnly.length > 0) {
		return refusal(
			"invalid-argument",
			`${statsOnly.join(", ")} ${statsOnly.length === 1 ? "belongs" : "belong"} to op=stats; op=select takes where`,
			{ path },
		);
	}
	if (format === "parquet" && options.where !== undefined) {
		return runScientificOp(
			runtime,
			"select",
			path,
			format,
			{ ...scientificFields(options), tabular: query },
			options.signal,
		);
	}
	if (tableOnly.length > 0 && !isTableFormat(format)) return notATable(path, tableOnly);
	if (isScientificFormat(format)) {
		return runScientificOp(runtime, "select", path, format, scientificFields(options), options.signal);
	}
	const window = {
		...(options.offset !== undefined ? { offset: options.offset } : {}),
		...(options.limit !== undefined ? { limit: options.limit } : {}),
		signal: options.signal,
	};
	try {
		switch (format) {
			case "csv":
			case "tsv":
				if (options.where !== undefined) {
					const table = csvTable(path, textTableOptions(format, options));
					return "ok" in table ? table : tableResult(format, path, stat.size, await tabularSelect(table, query));
				}
				return await selectCsv(path, {
					...window,
					format,
					...(options.delimiter !== undefined ? { delimiter: options.delimiter } : {}),
					...(options.header !== undefined ? { header: options.header } : {}),
					...(options.columns !== undefined ? { columns: options.columns } : {}),
				});
			case "xlsx":
				return await workbookPass(path, stat.size, options, (table) => tabularSelect(table, query));
			case "json":
				if (options.columns !== undefined) {
					return refusal("invalid-argument", "columns applies to CSV/TSV; use pointer for a JSON document", { path });
				}
				return await selectJson(path, {
					...window,
					...(options.pointer !== undefined ? { pointer: options.pointer } : {}),
				});
			case "jsonl":
				if (options.pointer !== undefined) {
					return refusal(
						"invalid-argument",
						"pointer applies to a JSON document; JSONL selects records by offset and limit",
						{
							path,
						},
					);
				}
				return await selectJsonl(path, window);
			case "sqlite":
				if (options.pointer !== undefined) {
					return refusal("invalid-argument", "pointer applies to a JSON document; SQLite selects with sql or table", {
						path,
					});
				}
				if (runtime.sqlite === undefined) return sqliteUnavailable(path);
				return await runtime.sqlite.select(path, stat.size, {
					...window,
					...(options.sql !== undefined ? { sql: options.sql } : {}),
					...(options.table !== undefined ? { table: options.table } : {}),
					...(options.columns !== undefined ? { columns: options.columns } : {}),
				});
		}
	} catch (error) {
		return refusalFromError(error, path, options.signal);
	}
}

export interface ValidateDataOptions {
	format?: string | null;
	delimiter?: string;
	header?: CsvHeaderOption;
	/** Rows checked before the verdict becomes partial; default 100000, null for the whole file. */
	maxRows?: number | null;
	signal?: AbortSignal | undefined;
}

export type ValidateDataResult = CsvValidateResult | JsonValidateResult | JsonlValidateResult;

async function validateData(
	path: string,
	options: ValidateDataOptions = {},
): Promise<ValidateDataResult | DataRefusal> {
	const stat = statDataPath(path);
	if ("ok" in stat) return stat;
	const format = await detectDataFormat(path, options.format);
	if (format === null) return unsupported(path, options.format);
	const shared = {
		...(options.maxRows !== undefined ? { maxRows: options.maxRows } : {}),
		signal: options.signal,
	};
	try {
		switch (format) {
			case "csv":
			case "tsv":
				return await validateCsv(path, {
					...shared,
					format,
					...(options.delimiter !== undefined ? { delimiter: options.delimiter } : {}),
					...(options.header !== undefined ? { header: options.header } : {}),
				});
			case "json":
				return await validateJson(path, shared);
			case "jsonl":
				return await validateJsonl(path, shared);
			case "sqlite":
			case "hdf5":
			case "netcdf":
			case "parquet":
			case "zarr":
			case "adios2":
			case "xlsx":
				return refusal(
					"invalid-argument",
					`validate covers text formats; use op=inspect on a ${format === "sqlite" ? "SQLite database" : `${format} file`} instead`,
					{ path },
				);
		}
	} catch (error) {
		return refusalFromError(error, path, options.signal);
	}
}

export interface StatsDataOptions extends ScientificOptions, TabularQueryOptions {
	format?: string | null;
	/** CSV/TSV delimiter and header handling, as for inspect; header applies to xlsx too. */
	delimiter?: string;
	header?: CsvHeaderOption;
	/** xlsx: the sheet. */
	table?: string;
	signal?: AbortSignal | undefined;
	/** Called with the count of values the pass has taken in so far, as each block is read. */
	onProgress?: ((values: number) => void) | undefined;
}

export type StatsDataResult = ScientificResult | TabularResult;

/**
 * op=stats. On a table (CSV, TSV, xlsx, Parquet) a column profile, or with group_by or aggregates the grouped rows
 * and their grand total, through tabular.ts. On an HDF5, NetCDF or Zarr variable, summary statistics over a
 * hyperslab. Either way the pass streams under a byte cap and a deadline and says when one cut it short.
 */
async function statsData(
	runtime: ScidataOptions,
	path: string,
	options: StatsDataOptions = {},
): Promise<StatsDataResult | DataRefusal> {
	const stat = statDataPath(path);
	if ("ok" in stat) return stat;
	const format = await detectDataFormat(path, options.format);
	if (format === null) return unsupported(path, options.format);
	const query: TabularQueryOptions = {
		...tabularQuery(options),
		...(options.columns === undefined && options.variable !== undefined && isTableFormat(format)
			? { columns: [options.variable] }
			: {}),
	};
	try {
		switch (format) {
			case "csv":
			case "tsv": {
				const table = csvTable(path, textTableOptions(format, options));
				return "ok" in table ? table : tableResult(format, path, stat.size, await tabularStats(table, query));
			}
			case "xlsx":
				return await workbookPass(path, stat.size, options, (table) => tabularStats(table, query));
			case "parquet":
				return await runScientificOp(runtime, "stats", path, format, { tabular: query }, options.signal);
			case "json":
			case "jsonl":
			case "sqlite":
				return refusal(
					"invalid-argument",
					`stats covers CSV, TSV, xlsx and Parquet tables and HDF5, NetCDF, Zarr and ADIOS2 variables; for ${format === "sqlite" ? "SQLite use op=select with sql (COUNT, GROUP BY)" : `${format} use op=inspect`}`,
					{ path },
				);
		}
		const tableOnly = tabularOnlyOptions(options);
		if (tableOnly.length > 0) return notATable(path, tableOnly);
		return await runScientificOp(
			runtime,
			"stats",
			path,
			format,
			scientificFields(options),
			options.signal,
			options.onProgress,
		);
	} catch (error) {
		return refusalFromError(error, path, options.signal);
	}
}

function isTableFormat(format: DataFormat): boolean {
	return format === "csv" || format === "tsv" || format === "xlsx" || format === "parquet";
}

function notATable(path: string, names: string[]): DataRefusal {
	return refusal(
		"invalid-argument",
		`${names.join(", ")} ${names.length === 1 ? "applies" : "apply"} to CSV, TSV, xlsx and Parquet tables`,
		{ path },
	);
}

/** The table query an options object carries, without undefined members. */
function tabularQuery(options: TabularQueryOptions): TabularQueryOptions {
	return {
		...(options.columns !== undefined ? { columns: options.columns } : {}),
		...(options.where !== undefined ? { where: options.where } : {}),
		...(options.groupBy !== undefined ? { groupBy: options.groupBy } : {}),
		...(options.aggregates !== undefined ? { aggregates: options.aggregates } : {}),
		...(options.orderBy !== undefined ? { orderBy: options.orderBy } : {}),
		...(options.offset !== undefined ? { offset: options.offset } : {}),
		...(options.limit !== undefined ? { limit: options.limit } : {}),
		...(options.dateFormat !== undefined ? { dateFormat: options.dateFormat } : {}),
		...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
	};
}

function textTableOptions(
	format: "csv" | "tsv",
	options: { delimiter?: string; header?: CsvHeaderOption; signal?: AbortSignal | undefined },
): Parameters<typeof csvTable>[1] {
	return {
		format,
		...(options.delimiter !== undefined ? { delimiter: options.delimiter } : {}),
		...(options.header !== undefined ? { header: options.header } : {}),
		signal: options.signal,
	};
}

function tableResult(
	format: TabularResult["format"],
	path: string,
	bytes: number,
	result: Record<string, unknown>,
): TabularResult {
	return { ok: true, format, path, bytes, ...result, view: result.view as DataViewFlags };
}

/** A pass over one sheet; the view says when Excel serials were turned into dates. */
async function workbookPass(
	path: string,
	size: number,
	options: { table?: string; header?: CsvHeaderOption; signal?: AbortSignal | undefined },
	run: (table: TabularSource) => Promise<Record<string, unknown>>,
): Promise<TabularResult | DataRefusal> {
	const table = xlsxTable(path, size, {
		...(options.table !== undefined ? { sheet: options.table } : {}),
		...(options.header !== undefined ? { header: options.header } : {}),
		signal: options.signal,
	});
	return withXlsxRefusals(path, options.signal, async () => {
		const result = tableResult("xlsx", path, size, await run(table));
		return { ...result, sheet: table.sheet, view: { ...result.view, converted: table.converted } };
	});
}

/** The four data operations, bound to one host's cache, asset resolver, SQLite reader and worker. */
export interface Scidata {
	inspectData(path: string, options?: InspectDataOptions): Promise<InspectDataResult | DataRefusal>;
	selectData(path: string, options?: SelectDataOptions): Promise<SelectDataResult | DataRefusal>;
	validateData(path: string, options?: ValidateDataOptions): Promise<ValidateDataResult | DataRefusal>;
	statsData(path: string, options?: StatsDataOptions): Promise<StatsDataResult | DataRefusal>;
}

/**
 * The readers for one host. `cacheDir` holds the pinned HDF5 and Parquet
 * reader packages, fetched on first use by `resolveAsset` and accepted only
 * when their sha256 matches the pin.
 * Scientific reads run in a worker thread with a hard timeout, honour the
 * caller's AbortSignal, and keep the worker's stdout off the host's streams.
 */
export function createScidata(options: ScidataOptions): Scidata {
	return {
		inspectData: (path, readOptions) => inspectData(options, path, readOptions),
		selectData: (path, readOptions) => selectData(options, path, readOptions),
		validateData: (path, readOptions) => validateData(path, readOptions),
		statsData: (path, readOptions) => statsData(options, path, readOptions),
	};
}
