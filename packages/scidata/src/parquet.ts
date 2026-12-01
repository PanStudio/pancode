// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { brotliDecompressSync, gunzipSync, zstdDecompressSync } from "node:zlib";
import {
	type EncodedValue,
	encodeValue,
	INSPECT_RESULT_BYTES,
	jsonBytes,
	refuse,
	type ScientificRequest,
	type ScientificResult,
	SELECT_VALUE_BYTES,
	viewFor,
} from "./scientific-shared.js";
import {
	type Cell,
	decimalCell,
	decimalJson,
	type TabularQueryOptions,
	type TabularScanEnd,
	type TabularSource,
	tabularQueryColumns,
	tabularSelect,
	tabularStats,
	valueCell,
} from "./tabular.js";

/**
 * Parquet through hyparquet. The footer is read first and alone, so inspect
 * costs the footer's bytes whatever the file size; select and stats read only
 * the column chunks of the row groups their window touches. Snappy is built
 * into hyparquet; GZIP, ZSTD and BROTLI pages decompress through node:zlib.
 * LZ4 pages are refused with the codec named.
 */

interface ColumnStatistics {
	min_value?: unknown;
	max_value?: unknown;
	min?: unknown;
	max?: unknown;
	null_count?: bigint | number;
	distinct_count?: bigint | number;
	is_min_value_exact?: boolean;
	is_max_value_exact?: boolean;
}

interface ColumnMeta {
	type: string;
	path_in_schema: string[];
	codec: string;
	encodings: string[];
	num_values: bigint | number;
	total_compressed_size: bigint | number;
	total_uncompressed_size: bigint | number;
	statistics?: ColumnStatistics;
}

interface RowGroup {
	num_rows: bigint | number;
	total_byte_size: bigint | number;
	total_compressed_size?: bigint | number;
	columns: Array<{ meta_data?: ColumnMeta }>;
}

interface SchemaElement {
	name: string;
	type?: string;
	repetition_type?: string;
	num_children?: number;
	converted_type?: string;
	logical_type?: { type: string; [key: string]: unknown };
	type_length?: number;
	precision?: number;
	scale?: number;
}

interface FileMetaData {
	version: number;
	num_rows: bigint | number;
	created_by?: string;
	schema: SchemaElement[];
	row_groups: RowGroup[];
	key_value_metadata?: Array<{ key: string; value?: string }>;
}

type AsyncBuffer = { byteLength: number };

type Decompressor = (input: Uint8Array, outputLength: number) => Uint8Array;

export interface ParquetLibrary {
	asyncBufferFromFile(path: string): Promise<AsyncBuffer>;
	parquetMetadataAsync(file: AsyncBuffer): Promise<FileMetaData>;
	parquetReadObjects(options: {
		file: AsyncBuffer;
		metadata: FileMetaData;
		columns?: string[];
		rowStart: number;
		rowEnd: number;
		compressors: Record<string, Decompressor>;
	}): Promise<Array<Record<string, unknown>>>;
}

const COMPRESSORS: Record<string, Decompressor> = {
	GZIP: (input) => new Uint8Array(gunzipSync(input)),
	ZSTD: (input) => new Uint8Array(zstdDecompressSync(input)),
	BROTLI: (input) => new Uint8Array(brotliDecompressSync(input)),
};
const SUPPORTED_CODECS = new Set(["UNCOMPRESSED", "SNAPPY", "GZIP", "ZSTD", "BROTLI"]);

const DEFAULT_SELECT_ROWS = 50;
const MAX_SELECT_ROWS = 1000;
const ROW_GROUPS_LISTED = 50;
const COLUMNS_LISTED = 200;
const KEY_VALUE_CHARS = 256;

function n(value: bigint | number | undefined): number {
	return value === undefined ? 0 : Number(value);
}

function errorText(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	return text.length > 500 ? `${text.slice(0, 500)}…` : text;
}

async function open(lib: ParquetLibrary, path: string): Promise<{ file: AsyncBuffer; metadata: FileMetaData }> {
	const file = await lib.asyncBufferFromFile(path);
	try {
		return { file, metadata: await lib.parquetMetadataAsync(file) };
	} catch (error) {
		refuse("read-error", `cannot read the Parquet footer of ${path}: ${errorText(error)}`);
	}
}

interface LeafColumn {
	path: string;
	element: SchemaElement;
	/** Index into each row group's `columns`. */
	index: number;
}

/** Leaf columns in footer order, which is the order of every row group's column chunks. */
function leafColumns(schema: ReadonlyArray<SchemaElement>): LeafColumn[] {
	const leaves: LeafColumn[] = [];
	let cursor = 1;
	const visit = (prefix: string[]): void => {
		const element = schema[cursor];
		if (element === undefined) return;
		cursor += 1;
		const path = [...prefix, element.name];
		const children = element.num_children ?? 0;
		if (children === 0) leaves.push({ path: path.join("."), element, index: leaves.length });
		for (let child = 0; child < children; child += 1) visit(path);
	};
	const rootChildren = schema[0]?.num_children ?? 0;
	for (let child = 0; child < rootChildren; child += 1) visit([]);
	return leaves;
}

function topLevelFields(schema: ReadonlyArray<SchemaElement>): string[] {
	const names: string[] = [];
	let cursor = 1;
	const skip = (): void => {
		const element = schema[cursor];
		cursor += 1;
		for (let child = 0; child < (element?.num_children ?? 0); child += 1) skip();
	};
	for (let child = 0; child < (schema[0]?.num_children ?? 0); child += 1) {
		const element = schema[cursor];
		if (element !== undefined) names.push(element.name);
		skip();
	}
	return names;
}

function decimalScale(element: SchemaElement): number | null {
	if (element.logical_type?.type === "DECIMAL") {
		const scale = element.logical_type.scale;
		return typeof scale === "number" ? scale : (element.scale ?? 0);
	}
	if (element.converted_type === "DECIMAL") return element.scale ?? 0;
	return null;
}

function unscaledDecimal(value: unknown): bigint | null {
	if (typeof value === "bigint") return value;
	if (typeof value === "number" && Number.isInteger(value)) return BigInt(value);
	if (!(value instanceof Uint8Array)) return null;
	if (value.length === 0) return 0n;
	let result = 0n;
	for (const byte of value) result = (result << 8n) | BigInt(byte);
	if (((value[0] as number) & 0x80) !== 0) result -= 1n << BigInt(value.length * 8);
	return result;
}

type ParquetTimeUnit = "MILLIS" | "MICROS" | "NANOS";

type ParquetFieldCodec =
	| { kind: "leaf"; scale?: number; unit?: ParquetTimeUnit }
	| { kind: "list"; element: ParquetFieldCodec }
	| { kind: "map"; value: ParquetFieldCodec }
	| { kind: "struct"; fields: Map<string, ParquetFieldCodec> };

interface SchemaNode {
	element: SchemaElement;
	children: SchemaNode[];
}

function isListGroup(node: SchemaNode): boolean {
	if (node.element.converted_type !== "LIST" || node.children.length !== 1) return false;
	const first = node.children[0];
	return first !== undefined && first.element.repetition_type === "REPEATED" && first.children.length <= 1;
}

function mapValueChild(node: SchemaNode): SchemaNode | null {
	if (node.element.converted_type !== "MAP" || node.children.length !== 1) return null;
	const first = node.children[0];
	if (first === undefined || first.element.repetition_type !== "REPEATED" || first.children.length !== 2) return null;
	const key = first.children.find((child) => child.element.name === "key");
	const value = first.children.find((child) => child.element.name === "value");
	if (key === undefined || value === undefined) return null;
	if (key.element.repetition_type === "REPEATED" || value.element.repetition_type === "REPEATED") return null;
	return value;
}

/**
 * DECIMAL/TIME codecs across top-level, struct, LIST, MAP and REPEATED paths, plus the exact
 * schema elements whose DECIMAL conversion must be disabled so hyparquet hands back raw unscaled
 * integers or bytes.
 */
function parquetFieldCodecs(schema: ReadonlyArray<SchemaElement>): {
	fields: Map<string, ParquetFieldCodec>;
	rawDecimals: Set<SchemaElement>;
} {
	const fields = new Map<string, ParquetFieldCodec>();
	const rawDecimals = new Set<SchemaElement>();
	let cursor = 1;
	const readNode = (): SchemaNode | null => {
		const element = schema[cursor];
		if (element === undefined) return null;
		cursor += 1;
		const children: SchemaNode[] = [];
		const count = element.num_children ?? 0;
		for (let i = 0; i < count; i += 1) {
			const child = readNode();
			if (child !== null) children.push(child);
		}
		return { element, children };
	};
	const wrapRepeated = (element: SchemaElement, codec: ParquetFieldCodec): ParquetFieldCodec =>
		element.repetition_type === "REPEATED" ? { kind: "list", element: codec } : codec;
	const buildCodec = (node: SchemaNode): ParquetFieldCodec | null => {
		if (node.children.length === 0) {
			const scale = decimalScale(node.element);
			const unit = timeUnit(node.element);
			if (scale !== null) rawDecimals.add(node.element);
			if (scale === null && unit === null) return null;
			return wrapRepeated(node.element, {
				kind: "leaf",
				...(scale !== null ? { scale } : {}),
				...(unit !== null ? { unit } : {}),
			});
		}
		if (node.element.logical_type?.type === "VARIANT") return null;
		if (isListGroup(node)) {
			const first = node.children[0];
			if (first === undefined) return null;
			if (first.children.length === 0) return buildCodec(first);
			const element = first.children[0];
			const inner = element === undefined ? null : buildCodec(element);
			return inner === null ? null : wrapRepeated(node.element, { kind: "list", element: inner });
		}
		const mapValue = mapValueChild(node);
		if (mapValue !== null) {
			const valueCodec = buildCodec(mapValue);
			return valueCodec === null ? null : wrapRepeated(node.element, { kind: "map", value: valueCodec });
		}
		const childCodecs = new Map<string, ParquetFieldCodec>();
		for (const child of node.children) {
			const codec = buildCodec(child);
			if (codec !== null) childCodecs.set(child.element.name, codec);
		}
		return childCodecs.size > 0 ? wrapRepeated(node.element, { kind: "struct", fields: childCodecs }) : null;
	};
	const rootChildren = schema[0]?.num_children ?? 0;
	for (let child = 0; child < rootChildren; child += 1) {
		const node = readNode();
		if (node === null) continue;
		const codec = buildCodec(node);
		if (codec !== null) fields.set(node.element.name, codec);
	}
	return { fields, rawDecimals };
}

/** Clone schema with DECIMAL conversion disabled on top-level and nested (struct, LIST, MAP, REPEATED) decimals so hyparquet hands back raw unscaled integers/bytes. */
function rawDecimalMetadata(
	metadata: FileMetaData,
	raw: ReadonlySet<SchemaElement> = parquetFieldCodecs(metadata.schema).rawDecimals,
): FileMetaData {
	if (raw.size === 0) return metadata;
	return {
		...metadata,
		schema: metadata.schema.map((element) => {
			if (!raw.has(element)) return element;
			const { converted_type: _ct, logical_type: _lt, ...rest } = element;
			return element.type === "BYTE_ARRAY" ? { ...rest, logical_type: { type: "VARIANT" } } : rest;
		}),
	};
}

function timeUnit(element: SchemaElement): ParquetTimeUnit | null {
	if (element.logical_type?.type === "TIME") {
		const unit = element.logical_type.unit;
		if (unit === "MILLIS" || unit === "MICROS" || unit === "NANOS") return unit;
	}
	if (element.converted_type === "TIME_MILLIS") return "MILLIS";
	if (element.converted_type === "TIME_MICROS") return "MICROS";
	return null;
}

function formatParquetTime(value: unknown, unit: ParquetTimeUnit): string | null {
	if (typeof value !== "bigint" && (typeof value !== "number" || !Number.isFinite(value))) return null;
	const raw = typeof value === "bigint" ? value : BigInt(Math.trunc(value));
	const divisor = unit === "MILLIS" ? 1_000n : unit === "MICROS" ? 1_000_000n : 1_000_000_000n;
	const width = unit === "MILLIS" ? 3 : unit === "MICROS" ? 6 : 9;
	const sign = raw < 0n ? "-" : "";
	const abs = raw < 0n ? -raw : raw;
	const totalSeconds = abs / divisor;
	const frac = abs % divisor;
	const seconds = Number(totalSeconds % 60n);
	const totalMinutes = totalSeconds / 60n;
	const minutes = Number(totalMinutes % 60n);
	const hours = totalMinutes / 60n;
	const base = `${sign}${hours.toString().padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
	if (frac === 0n) return base;
	return `${base}.${frac.toString().padStart(width, "0").replace(/0+$/u, "")}`;
}

function encodeParquetValue(
	value: unknown,
	scale: number | null | undefined,
	unit: ParquetTimeUnit | null | undefined,
	float32 = false,
): EncodedValue {
	if (scale !== null && scale !== undefined) {
		const unscaled = unscaledDecimal(value);
		if (unscaled !== null) return decimalJson(unscaled, scale);
	}
	if (unit !== null && unit !== undefined) {
		const formatted = formatParquetTime(value, unit);
		if (formatted !== null) return formatted;
	}
	return encodeValue(value, float32);
}

function encodeParquetField(value: unknown, codec: ParquetFieldCodec | undefined): EncodedValue {
	if (codec === undefined) return encodeValue(value);
	if (codec.kind === "leaf") return encodeParquetValue(value, codec.scale, codec.unit);
	if (codec.kind === "list") {
		return Array.isArray(value) ? value.map((entry) => encodeParquetField(entry, codec.element)) : encodeValue(value);
	}
	if (
		value === null ||
		value === undefined ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		value instanceof Uint8Array ||
		value instanceof Date
	) {
		return encodeValue(value);
	}
	const out: Record<string, EncodedValue> = {};
	for (const [key, entry] of Object.entries(value)) {
		out[key] = encodeParquetField(entry, codec.kind === "map" ? codec.value : codec.fields.get(key));
	}
	return out;
}

function logicalType(element: SchemaElement): string | undefined {
	const logical = element.logical_type;
	if (logical !== undefined) {
		const { type, ...rest } = logical;
		const detail = Object.entries(rest)
			.filter(([, value]) => value !== undefined)
			.map(([key, value]) => `${key}=${typeof value === "object" ? JSON.stringify(value) : String(value)}`);
		return detail.length > 0 ? `${type}(${detail.join(", ")})` : type;
	}
	return element.converted_type;
}

function comparable(value: unknown): number | bigint | string | null {
	if (typeof value === "number" || typeof value === "bigint" || typeof value === "string") return value;
	if (value instanceof Date) return value.getTime();
	return null;
}

/** Column statistics folded across row groups: exact extrema and null count when every row group carries them. */
function foldStatistics(leaf: LeafColumn, rowGroups: ReadonlyArray<RowGroup>): Record<string, unknown> {
	let min: unknown;
	let max: unknown;
	let nullCount = 0;
	let withStats = 0;
	let withNulls = 0;
	let legacy = false;
	let inexact = false;
	let foldable = true;
	for (const group of rowGroups) {
		const stats = group.columns[leaf.index]?.meta_data?.statistics;
		if (stats === undefined) continue;
		withStats += 1;
		if (stats.null_count !== undefined) {
			withNulls += 1;
			nullCount += n(stats.null_count);
		}
		let low = stats.min_value;
		let high = stats.max_value;
		if (low === undefined && high === undefined && (stats.min !== undefined || stats.max !== undefined)) {
			low = stats.min;
			high = stats.max;
			legacy = true;
		}
		if (stats.is_min_value_exact === false || stats.is_max_value_exact === false) inexact = true;
		if (low !== undefined) {
			const key = comparable(low);
			if (key === null) foldable = false;
			else if (min === undefined || key < (comparable(min) as typeof key)) min = low;
		}
		if (high !== undefined) {
			const key = comparable(high);
			if (key === null) foldable = false;
			else if (max === undefined || key > (comparable(max) as typeof key)) max = high;
		}
	}
	const out: Record<string, unknown> = { rowGroupsWithStatistics: withStats, rowGroups: rowGroups.length };
	if (withStats === 0) return out;
	if (foldable) {
		if (min !== undefined) out.min = encodeValue(min);
		if (max !== undefined) out.max = encodeValue(max);
		if (withStats < rowGroups.length && (min !== undefined || max !== undefined)) {
			out.extremaCover = "only the row groups that carry statistics";
		}
	} else out.extrema = "not comparable across row groups (binary values); select rows to see them";
	if (withNulls === rowGroups.length) out.nullCount = nullCount;
	else if (withNulls > 0) out.nullCountAtLeast = nullCount;
	if (legacy)
		out.legacyMinMax = "from the deprecated min/max fields, whose order may be wrong for unsigned or string columns";
	if (inexact) out.inexact = "a writer marked some min or max values as truncated bounds rather than exact values";
	return out;
}

function sumOver(
	rowGroups: ReadonlyArray<RowGroup>,
	index: number,
	field: "total_compressed_size" | "total_uncompressed_size",
): number {
	return rowGroups.reduce((total, group) => total + n(group.columns[index]?.meta_data?.[field]), 0);
}

function codecsOf(rowGroups: ReadonlyArray<RowGroup>, index: number): string[] {
	return [
		...new Set(
			rowGroups
				.map((group) => group.columns[index]?.meta_data?.codec)
				.filter((codec): codec is string => codec !== undefined),
		),
	];
}

function refuseUnsupportedCodecs(metadata: FileMetaData, leaves: ReadonlyArray<LeafColumn>, path: string): void {
	for (const leaf of leaves) {
		for (const codec of codecsOf(metadata.row_groups, leaf.index)) {
			if (!SUPPORTED_CODECS.has(codec)) {
				refuse(
					"unsupported-format",
					`column ${leaf.path} in ${path} is compressed with ${codec}, which this reader does not decode (it decodes ${[...SUPPORTED_CODECS].join(", ")}); use run_script with pyarrow`,
				);
			}
		}
	}
}

export async function inspectParquet(lib: ParquetLibrary, request: ScientificRequest): Promise<ScientificResult> {
	const { file, metadata } = await open(lib, request.path);
	const leaves = leafColumns(metadata.schema);
	const groups = metadata.row_groups;
	const describe = (leaf: LeafColumn, withStats: boolean): Record<string, unknown> => {
		const entry: Record<string, unknown> = {
			name: leaf.path,
			physicalType: leaf.element.type ?? "group",
			...(logicalType(leaf.element) !== undefined ? { logicalType: logicalType(leaf.element) } : {}),
			repetition: leaf.element.repetition_type ?? "REQUIRED",
			codecs: codecsOf(groups, leaf.index),
			compressedBytes: sumOver(groups, leaf.index, "total_compressed_size"),
			uncompressedBytes: sumOver(groups, leaf.index, "total_uncompressed_size"),
		};
		if (leaf.element.type_length !== undefined) entry.typeLength = leaf.element.type_length;
		if (withStats) entry.statistics = foldStatistics(leaf, groups);
		return entry;
	};
	const keyValues: Record<string, EncodedValue> = {};
	for (const pair of metadata.key_value_metadata ?? []) {
		const value = pair.value ?? null;
		keyValues[pair.key] =
			value !== null && value.length > KEY_VALUE_CHARS
				? { $truncated: "string", length: value.length, text: value.slice(0, KEY_VALUE_CHARS) }
				: value;
	}
	const build = (columnCount: number, withStats: boolean): ScientificResult => {
		const cut = columnCount < leaves.length || groups.length > ROW_GROUPS_LISTED || !withStats;
		return {
			format: "parquet",
			view: viewFor(true, cut),
			path: request.path,
			fileBytes: file.byteLength,
			rows: n(metadata.num_rows),
			formatVersion: metadata.version,
			...(metadata.created_by !== undefined ? { createdBy: metadata.created_by } : {}),
			columnCount: leaves.length,
			columns: leaves.slice(0, columnCount).map((leaf) => describe(leaf, withStats)),
			rowGroupCount: groups.length,
			rowGroups: groups.slice(0, ROW_GROUPS_LISTED).map((group, index) => ({
				index,
				rows: n(group.num_rows),
				compressedBytes: group.columns.reduce((total, column) => total + n(column.meta_data?.total_compressed_size), 0),
				uncompressedBytes: n(group.total_byte_size),
			})),
			...(Object.keys(keyValues).length > 0 ? { keyValueMetadata: keyValues } : {}),
			notes: [
				"statistics come from the footer as the writer recorded them; nothing was scanned",
				...(columnCount < leaves.length ? [`${leaves.length - columnCount} columns are not listed to fit the result`] : []),
				...(groups.length > ROW_GROUPS_LISTED ? [`only the first ${ROW_GROUPS_LISTED} row groups are listed`] : []),
				...(!withStats ? ["column statistics were dropped to fit the result; use op=stats on one column"] : []),
			],
		};
	};
	let columnCount = Math.min(leaves.length, COLUMNS_LISTED);
	let result = build(columnCount, true);
	if (jsonBytes(result) > INSPECT_RESULT_BYTES) result = build(columnCount, false);
	while (jsonBytes(result) > INSPECT_RESULT_BYTES && columnCount > 1) {
		columnCount = Math.max(1, Math.floor(columnCount * 0.75));
		result = build(columnCount, false);
	}
	return result;
}

function windowArgs(
	request: ScientificRequest,
	rows: number,
	defaultLimit: number,
	maxLimit: number,
): { offset: number; limit: number } {
	const offset = request.offset ?? 0;
	if (!Number.isInteger(offset) || offset < 0)
		refuse("invalid-argument", `offset must be a non-negative integer; got ${offset}`);
	if (offset > rows) refuse("invalid-argument", `offset ${offset} is past the last row (the file has ${rows} rows)`);
	const limit = request.limit ?? defaultLimit;
	if (!Number.isInteger(limit) || limit < 1)
		refuse("invalid-argument", `limit must be a positive integer; got ${limit}`);
	return { offset, limit: Math.min(limit, maxLimit) };
}

export async function selectParquet(lib: ParquetLibrary, request: ScientificRequest): Promise<ScientificResult> {
	if (request.tabular?.where !== undefined) {
		const query: TabularQueryOptions = {
			...request.tabular,
			...(request.columns !== undefined ? { columns: request.columns } : {}),
			...(request.offset !== undefined ? { offset: request.offset } : {}),
			...(request.limit !== undefined ? { limit: request.limit } : {}),
		};
		const result = await tabularSelect(parquetTable(lib, request.path, query), query);
		return { format: "parquet", path: request.path, ...result, view: result.view as ScientificResult["view"] };
	}
	const { file, metadata } = await open(lib, request.path);
	const rows = n(metadata.num_rows);
	const fields = topLevelFields(metadata.schema);
	const columns = request.columns;
	if (columns !== undefined) {
		const unknown = columns.filter((column) => !fields.includes(column));
		if (unknown.length > 0) {
			refuse(
				"unknown-column",
				`no column ${unknown.map((name) => JSON.stringify(name)).join(", ")} in ${request.path}; columns are ${fields.slice(0, 50).join(", ")}`,
			);
		}
	}
	const leaves = leafColumns(metadata.schema).filter(
		(leaf) => columns === undefined || columns.includes(leaf.path.split(".")[0] as string),
	);
	refuseUnsupportedCodecs(metadata, leaves, request.path);
	const { fields: fieldCodecs, rawDecimals } = parquetFieldCodecs(metadata.schema);
	const readMetadata = rawDecimalMetadata(metadata, rawDecimals);
	const requestedLimit = request.limit ?? DEFAULT_SELECT_ROWS;
	const { offset, limit } = windowArgs(request, rows, DEFAULT_SELECT_ROWS, MAX_SELECT_ROWS);
	const end = Math.min(rows, offset + limit);
	let objects: Array<Record<string, unknown>>;
	try {
		objects = await lib.parquetReadObjects({
			file,
			metadata: readMetadata,
			...(columns !== undefined ? { columns } : {}),
			rowStart: offset,
			rowEnd: end,
			compressors: COMPRESSORS,
		});
	} catch (error) {
		refuse("read-error", `cannot read rows ${offset} to ${end} of ${request.path}: ${errorText(error)}`);
	}
	let encoded = objects.map((row) => {
		if (fieldCodecs.size === 0) return encodeValue(row) as Record<string, EncodedValue>;
		const out: Record<string, EncodedValue> = {};
		for (const [key, value] of Object.entries(row)) {
			out[key] = encodeParquetField(value, fieldCodecs.get(key));
		}
		return out;
	});
	let byteCut = false;
	while (encoded.length > 1 && jsonBytes(encoded) > SELECT_VALUE_BYTES) {
		encoded = encoded.slice(0, Math.max(1, Math.floor(encoded.length / 2)));
		byteCut = true;
	}
	if (jsonBytes(encoded) > SELECT_VALUE_BYTES) {
		refuse(
			"selection-too-large",
			`row ${offset} alone renders past ${SELECT_VALUE_BYTES / 1024} KiB; select fewer columns`,
		);
	}
	const returned = encoded.length;
	const hasMore = offset + returned < rows;
	const limitCut = requestedLimit > MAX_SELECT_ROWS;
	return {
		format: "parquet",
		view: viewFor(true, byteCut),
		path: request.path,
		columns: columns ?? fields,
		offset,
		limit,
		returned,
		total: rows,
		hasMore,
		...(byteCut || limitCut
			? {
					truncated: {
						reason: byteCut ? "byte-cap" : "row-cap",
						note: byteCut
							? `the rows render past ${SELECT_VALUE_BYTES / 1024} KiB, so ${returned} of the ${end - offset} requested rows are returned; continue at offset ${offset + returned} or select fewer columns`
							: `limit ${requestedLimit} is above the ${MAX_SELECT_ROWS}-row cap; ${MAX_SELECT_ROWS} rows were read`,
					},
				}
			: {}),
		rows: encoded,
	};
}

/** Rows read first when the sink is likely to stop early (date detection), before larger batches. */
const PROBE_ROWS = 1024;
/** Maximum rows requested per hyparquet batch so a large single-row-group file never buffers whole-file objects. */
const BATCH_ROWS = 32_768;

function decodedValueBytes(value: unknown): number {
	if (typeof value === "string") return value.length;
	if (value instanceof Uint8Array) return value.byteLength;
	if (typeof value === "number" || typeof value === "bigint" || value instanceof Date) return 8;
	if (value === null || value === undefined || typeof value === "boolean") return 1;
	return 16;
}

/**
 * The file as a table for tabular.ts. Only the columns the query names are read, one row group per call so no
 * page is decompressed twice, and each row group is charged the decoded size of those columns against max_bytes
 * before it is read. INT64 values stay bigint, FLOAT values print at float32 precision, NaN is a sentinel and an
 * empty string is null, as an empty CSV cell is. Nested columns are skipped with a note unless named explicitly.
 */
function parquetTable(lib: ParquetLibrary, path: string, query: TabularQueryOptions = {}): TabularSource {
	let opened: Promise<{ file: AsyncBuffer; metadata: FileMetaData }> | null = null;
	return {
		async scan(sink, limits) {
			opened ??= open(lib, path);
			const { file, metadata } = await opened;
			const fields = topLevelFields(metadata.schema);
			const leaves = leafColumns(metadata.schema);
			const leafByPath = new Map(leaves.map((leaf) => [leaf.path, leaf]));
			const flatFields = fields.filter((field) => leafByPath.has(field));
			const nestedFields = fields.filter((field) => !leafByPath.has(field));
			if (nestedFields.length > 0) {
				const nestedSet = new Set(nestedFields);
				for (const name of tabularQueryColumns(query, fields)) {
					const top = name.split(".")[0] as string;
					if (nestedSet.has(name) || nestedSet.has(top)) {
						refuse(
							"invalid-argument",
							`${name} is a nested column; pick top-level columns${flatFields.length > 0 ? ` (${flatFields.slice(0, 50).join(", ")})` : ""}`,
						);
					}
				}
				if (flatFields.length === 0) {
					refuse(
						"invalid-argument",
						`every column in ${path} is nested (${nestedFields.slice(0, 50).join(", ")}); pick top-level columns or use op=select without where`,
					);
				}
			}
			const indexes = sink.header(flatFields);
			const columns = indexes.map((index) => flatFields[index] as string);
			const projected = columns.map((column) => leafByPath.get(column) as LeafColumn);
			refuseUnsupportedCodecs(metadata, projected, path);
			const readMetadata = rawDecimalMetadata(metadata);
			const float32 = projected.map((leaf) => leaf.element.type === "FLOAT");
			const scales = projected.map((leaf) => decimalScale(leaf.element));
			const times = projected.map((leaf) => timeUnit(leaf.element));
			const toCell = (value: unknown, slot: number): Cell | null => {
				const scale = scales[slot];
				if (scale !== null && scale !== undefined) {
					const unscaled = unscaledDecimal(value);
					return unscaled === null ? valueCell(value) : decimalCell(unscaled, scale);
				}
				const unit = times[slot];
				if (unit !== null && unit !== undefined) {
					const formatted = formatParquetTime(value, unit);
					return formatted === null ? valueCell(value) : { kind: "text", key: formatted };
				}
				return valueCell(value, float32[slot]);
			};
			const toRaw = (value: unknown, slot: number): EncodedValue =>
				encodeParquetValue(value, scales[slot], times[slot], float32[slot]);
			const maxRows = limits.maxRows ?? Number.POSITIVE_INFINITY;
			let bytes = 0;
			let rows = 0;
			let stoppedBy: TabularScanEnd["stoppedBy"] = null;
			let groupStart = 0;
			let first = true;
			outer: for (const group of metadata.row_groups) {
				const groupRows = n(group.num_rows);
				const groupEnd = groupStart + groupRows;
				const groupBytes =
					projected.length > 0
						? projected.reduce((total, leaf) => total + n(group.columns[leaf.index]?.meta_data?.total_uncompressed_size), 0)
						: n(group.total_byte_size);
				const pageBytesPerRow = groupBytes / Math.max(1, groupRows);
				const minRowBytes = Math.max(pageBytesPerRow, columns.length > 0 ? columns.length * 4 : 8, 1);
				for (let from = groupStart; from < groupEnd; ) {
					if (rows >= maxRows) break outer;
					if (performance.now() > limits.deadline) {
						stoppedBy = "deadline";
						break outer;
					}
					const remaining = limits.maxBytes - bytes;
					if (remaining <= 0) {
						stoppedBy = "byte-cap";
						break outer;
					}
					const step =
						limits.probe && first ? PROBE_ROWS : Math.min(BATCH_ROWS, Math.max(1, Math.ceil(remaining / minRowBytes)));
					const to = Math.min(groupEnd, from + step);
					first = false;
					if (columns.length === 0) {
						for (let index = from; index < to; index += 1) {
							if (rows >= maxRows) break outer;
							bytes += minRowBytes;
							if (bytes > limits.maxBytes) {
								stoppedBy = "byte-cap";
								break outer;
							}
							rows += 1;
							if (!sink.row([], () => [])) break outer;
						}
					} else {
						let objects: Array<Record<string, unknown>>;
						try {
							objects = await lib.parquetReadObjects({
								file,
								metadata: readMetadata,
								columns,
								rowStart: from,
								rowEnd: to,
								compressors: COMPRESSORS,
							});
						} catch (error) {
							refuse("read-error", `cannot read rows ${from} to ${to} of ${path}: ${errorText(error)}`);
						}
						for (const object of objects) {
							if (rows >= maxRows) break outer;
							let decoded = 0;
							for (const column of columns) decoded += decodedValueBytes(object[column]);
							bytes += Math.max(pageBytesPerRow, decoded);
							if (bytes > limits.maxBytes) {
								stoppedBy = "byte-cap";
								break outer;
							}
							rows += 1;
							const cells = columns.map((column, slot) => toCell(object[column], slot));
							if (!sink.row(cells, () => columns.map((column, slot) => toRaw(object[column], slot)))) break outer;
						}
					}
					from = to;
				}
				groupStart = groupEnd;
			}
			const notes =
				nestedFields.length > 0 && query.columns === undefined && !query.groupBy?.length && !query.aggregates?.length
					? [`skipped nested column(s): ${nestedFields.join(", ")}`]
					: [];
			return { bytes: Math.round(bytes), stoppedBy, notes };
		},
	};
}

/** Profile or aggregate the file through tabular.ts; `variable` names one column to profile. */
export async function statsParquet(lib: ParquetLibrary, request: ScientificRequest): Promise<ScientificResult> {
	const base = request.tabular ?? {};
	const query: TabularQueryOptions = {
		...base,
		...(base.columns === undefined && request.variable !== undefined ? { columns: [request.variable] } : {}),
	};
	const result = await tabularStats(parquetTable(lib, request.path, query), query);
	return { format: "parquet", path: request.path, ...result, view: result.view as ScientificResult["view"] };
}
