// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { csvTable } from "../src/csv.js";
import { type ParquetLibrary, selectParquet, statsParquet } from "../src/parquet.js";
import { GROUP_CAP, type TabularSource, tabularSelect, tabularStats, textCell } from "../src/tabular.js";

/** A table held in memory, its cells classified as CSV text is. */
function table(header: string[], data: string[][]): TabularSource {
	return {
		async scan(sink, limits) {
			const needed = sink.header(header);
			let rows = 0;
			for (const row of data) {
				if (limits.maxRows !== undefined && rows >= limits.maxRows) break;
				rows += 1;
				const cells = needed.map((index) => textCell(row[index] ?? ""));
				if (!sink.row(cells, () => needed.map((index) => row[index] ?? null))) break;
			}
			return { bytes: 0, stoppedBy: null, notes: [] };
		},
	};
}

it("where operators compare numbers by value, keep identifiers as text and never match an empty cell", async () => {
	const source = table(
		["id", "v"],
		[
			["C1", "5"],
			["2", "-1"],
			["3", ""],
			["00123", "2.50"],
			["5", "NA"],
		],
	);
	const count = async (where: Record<string, unknown>): Promise<unknown> =>
		((await tabularStats(source, { where, aggregates: ["count"] })).total as Record<string, unknown>).count;
	deepStrictEqual(
		[
			await count({ id: { starts_with: "C" } }),
			await count({ v: { lt: 0 } }),
			await count({ v: null }),
			await count({ v: { is_null: false } }),
			await count({ v: { ne: 5 } }),
			await count({ v: { in: [5, "2.5"] } }),
			await count({ v: { gte: 2.5 } }),
			await count({ id: "00123" }),
			await count({ id: 123 }),
			await count({ id: { contains: "1" } }),
			await count({ v: "NA" }),
		],
		[1, 1, 1, 4, 3, 2, 2, 1, 0, 2, 1],
	);
	await rejects(tabularStats(source, { where: { v: { lessthan: 1 } } }), /unknown operator "lessthan"/u);
});

it("sums, products and means are exact decimals, so 0.1 ten times and 0.2 is 1.2", async () => {
	const data = [...Array.from({ length: 10 }, () => ["0.1", "3"]), ["0.2", "1e1"], ["x", "2"]];
	const result = await tabularStats(table(["a", "b"], data), {
		aggregates: ["sum:a", "sum:a*b", "mean:a", "max:a*b"],
	});
	deepStrictEqual(result.total, { "sum:a": 1.2, "sum:a*b": 5, "mean:a": 0.109090909090909, "max:a*b": 2 });
	ok((result.notes as string[]).includes("sum:a skipped 1 non-numeric cells"));
});

it("distinct counts turn into a flagged estimate past the exact cap, and group_by past its cap is refused", async () => {
	const many = Array.from({ length: 150_000 }, (_, index) => [`k${index}`, String(index % 2)]);
	const profile = await tabularStats(table(["key", "half"], many), { columns: ["key"] });
	const [key] = profile.columns as Array<Record<string, unknown>>;
	strictEqual(key?.distinctEstimated, true);
	strictEqual(key?.topEstimated, true);
	ok(Math.abs((key?.distinct as number) - 150_000) < 150_000 * 0.03, `estimate ${key?.distinct}`);
	const grouped = await tabularStats(table(["key", "half"], many), {
		groupBy: ["half"],
		aggregates: ["count_distinct:key"],
	});
	deepStrictEqual(grouped.rows, [
		[0, 75_000],
		[1, 75_000],
	]);
	ok(((grouped.total as Record<string, number>)["count_distinct:key"] as number) > 145_000);
	ok((grouped.notes as string[]).some((note) => note.includes("HyperLogLog estimate")));
	ok(
		(grouped.notes as string[]).some(
			(note) => note.includes("2.5% error") && note.includes("per-group counts") && !note.includes("about 1%"),
		),
	);
	const small = await tabularStats(table(["key", "half"], many.slice(0, 100)), {
		groupBy: ["half"],
		aggregates: ["count_distinct:key"],
	});
	strictEqual(
		(small.notes as string[]).some((note) => note.includes("HyperLogLog")),
		false,
	);
	const past = Array.from({ length: GROUP_CAP + 1 }, (_, index) => [`k${index}`, "0"]);
	await rejects(tabularStats(table(["key", "half"], past), { groupBy: ["key"] }), /more than 100000 groups/u);
});

/** Encode a signed integer as big-endian two's complement bytes (Parquet DECIMAL). */
function decimalBytes(value: bigint, width: number): Uint8Array {
	let encoded = value < 0n ? value + (1n << BigInt(width * 8)) : value;
	const out = new Uint8Array(width);
	for (let index = width - 1; index >= 0; index -= 1) {
		out[index] = Number(encoded & 0xffn);
		encoded >>= 8n;
	}
	return out;
}

it("decodes Parquet DECIMAL values from unscaled bytes and scale without floating-point drift", async () => {
	const rows = [
		{ dec2: decimalBytes(110n, 4), dec: decimalBytes(123456789012345678901234567890n, 16) },
		{ dec2: decimalBytes(220n, 4), dec: decimalBytes(1n, 16) },
		{ dec2: decimalBytes(330n, 4), dec: decimalBytes(-15000000000n, 16) },
	];
	const lib: ParquetLibrary = {
		asyncBufferFromFile: async () => ({ byteLength: 64 }),
		parquetMetadataAsync: async () => ({
			version: 2,
			num_rows: rows.length,
			schema: [
				{ name: "schema", num_children: 2 },
				{
					name: "dec2",
					type: "FIXED_LEN_BYTE_ARRAY",
					type_length: 4,
					converted_type: "DECIMAL",
					logical_type: { type: "DECIMAL", precision: 9, scale: 2 },
					precision: 9,
					scale: 2,
				},
				{
					name: "dec",
					type: "FIXED_LEN_BYTE_ARRAY",
					type_length: 16,
					converted_type: "DECIMAL",
					logical_type: { type: "DECIMAL", precision: 38, scale: 10 },
					precision: 38,
					scale: 10,
				},
			],
			row_groups: [
				{
					num_rows: rows.length,
					total_byte_size: 64,
					columns: [
						{
							meta_data: {
								type: "FIXED_LEN_BYTE_ARRAY",
								path_in_schema: ["dec2"],
								codec: "UNCOMPRESSED",
								encodings: ["PLAIN"],
								num_values: rows.length,
								total_compressed_size: 12,
								total_uncompressed_size: 12,
							},
						},
						{
							meta_data: {
								type: "FIXED_LEN_BYTE_ARRAY",
								path_in_schema: ["dec"],
								codec: "UNCOMPRESSED",
								encodings: ["PLAIN"],
								num_values: rows.length,
								total_compressed_size: 48,
								total_uncompressed_size: 48,
							},
						},
					],
				},
			],
		}),
		parquetReadObjects: async ({ rowStart, rowEnd }) => rows.slice(rowStart, rowEnd),
	};
	const sums = await statsParquet(lib, {
		op: "stats",
		container: "parquet",
		path: "edge.parquet",
		tabular: { aggregates: ["sum:dec2", "sum:dec", "max:dec2"] },
	});
	deepStrictEqual(sums.total, {
		"sum:dec2": 6.6,
		"sum:dec": { $literal: "12345678901234567888.6234567891" },
		"max:dec2": 3.3,
	});
	const eq = await statsParquet(lib, {
		op: "stats",
		container: "parquet",
		path: "edge.parquet",
		tabular: { where: { dec2: 3.3 }, aggregates: ["count"] },
	});
	deepStrictEqual(eq.total, { count: 1 });
});

it("string operators contains and starts_with match original cell text before date, number and boolean normalization", async () => {
	const source = table(
		["when", "price", "flag"],
		[
			["13/1/2011", "5.0", "TRUE"],
			["1/2/2011", "5.50", "true"],
			["12/12/2011", "+3", "False"],
		],
	);
	const count = async (where: Record<string, unknown>): Promise<unknown> =>
		((await tabularStats(source, { where, aggregates: ["count"] })).total as Record<string, unknown>).count;
	deepStrictEqual(
		[
			await count({ when: { contains: "/2011" } }),
			await count({ price: { contains: ".0" } }),
			await count({ flag: { starts_with: "T" } }),
		],
		[3, 1, 1],
	);
});

it("date filters parse valid dates alongside stray text with a note and refuse undetected two-digit year columns", async () => {
	const junk = table(
		["when", "v"],
		[
			["1/2/2011", "1"],
			["TBD", "2"],
			["13/2/2011", "3"],
			["5/3/2011", "4"],
		],
	);
	const res = await tabularStats(junk, { where: { when: { gte: "2011-01-01" } }, aggregates: ["count"] });
	deepStrictEqual(res.total, { count: 3 });
	ok((res.notes as string[]).some((note) => note.includes("1 value(s) did not parse")));
	const yy = table(
		["when", "v"],
		[
			["01-02-11", "1"],
			["13-02-11", "2"],
		],
	);
	await rejects(
		tabularStats(yy, { where: { when: { gte: "2011-01-01" } }, aggregates: ["count"] }),
		/two-digit-year|date_format/u,
	);
});

it("tabularSelect that stops early at limit marks complete false, exact false and rowsMatched null", async () => {
	const data = Array.from({ length: 20 }, (_, index) => [`row-${index}`, String(index < 12 ? -1 : 1)]);
	const early = await tabularSelect(table(["id", "qty"], data), { where: { qty: { lt: 0 } }, limit: 5 });
	strictEqual(early.complete, false);
	deepStrictEqual(early.view, { exact: false, sampled: true, converted: false });
	strictEqual(early.rowsMatched, null);
	strictEqual(early.hasMore, true);
	strictEqual(early.returned, 5);
	const full = await tabularSelect(table(["id", "qty"], data), { where: { qty: { lt: 0 } }, limit: 20 });
	strictEqual(full.complete, true);
	deepStrictEqual(full.view, { exact: true, sampled: false, converted: false });
	strictEqual(full.rowsMatched, 12);
	strictEqual(full.hasMore, false);
});

it("treats common missing-value markers as missing in counts, distinct, top and sums with a note", async () => {
	const nas = table(
		["v"],
		[
			["1"],
			[""],
			["NA"],
			["N/A"],
			["n/a"],
			["#N/A"],
			["NaN"],
			["nan"],
			["null"],
			["NULL"],
			["None"],
			["<NA>"],
			["#DIV/0!"],
			["2"],
		],
	);
	const agg = await tabularStats(nas, { aggregates: ["count:v", "count_distinct:v", "sum:v"] });
	deepStrictEqual(agg.total, { "count:v": 3, "count_distinct:v": 3, "sum:v": 3 });
	ok((agg.notes as string[]).some((note) => note.includes("count:v treated 10 missing-value marker(s) as missing")));
	const prof = await tabularStats(nas, {});
	const [col] = prof.columns as Array<Record<string, unknown>>;
	strictEqual(col?.count, 3);
	strictEqual(col?.distinct, 3);
	strictEqual(col?.type, "text");
	ok((prof.notes as string[]).some((note) => note.includes("10 missing-value marker(s)")));
});

it("keeps columns with any non-numeric value as text so exponent IDs are never coerced while numeric columns equate 17850 and 17850.0", async () => {
	const codes = table(
		["code", "cust", "qty"],
		[
			["84029E", "17850", "1"],
			["15E02", "17850.0", "1"],
			["1500", "17850", "1"],
			["2E10", "", "1"],
			["20000000000", "17850.0", "1"],
			["A1", "17850", "1"],
		],
	);
	const agg = await tabularStats(codes, { aggregates: ["count_distinct:code", "count_distinct:cust"] });
	deepStrictEqual(agg.total, { "count_distinct:code": 6, "count_distinct:cust": 1 });
	const sel = await tabularSelect(codes, { where: { code: "1500" }, columns: ["code", "qty"] });
	deepStrictEqual(sel.rows, [["1500", "1"]]);
});

it("trims surrounding whitespace before numeric parsing so padded numbers sum cleanly", async () => {
	const padded = table(["price"], [["1.50"], ["2.25"], ["0.10"], ["0.20"], ["5.0"], [" 3 "]]);
	const res = await tabularStats(padded, { aggregates: ["sum:price"] });
	deepStrictEqual(res.total, { "sum:price": 12.05 });
	deepStrictEqual(res.notes, []);
});

it("formats Parquet TIME columns as readable times for MILLIS, MICROS and NANOS units", async () => {
	const rows = [
		{ t_ms: 30_600_500, t_us: 30_600_000_000n, t_ns: 30_600_000_000_123n },
		{ t_ms: 86_399_000, t_us: 86_399_000_000n, t_ns: 86_399_000_000_000n },
	];
	const lib: ParquetLibrary = {
		asyncBufferFromFile: async () => ({ byteLength: 64 }),
		parquetMetadataAsync: async () => ({
			version: 2,
			num_rows: rows.length,
			schema: [
				{ name: "schema", num_children: 3 },
				{ name: "t_ms", type: "INT32", converted_type: "TIME_MILLIS" },
				{ name: "t_us", type: "INT64", logical_type: { type: "TIME", isAdjustedToUTC: false, unit: "MICROS" } },
				{ name: "t_ns", type: "INT64", logical_type: { type: "TIME", isAdjustedToUTC: false, unit: "NANOS" } },
			],
			row_groups: [
				{
					num_rows: rows.length,
					total_byte_size: 40,
					columns: [
						{
							meta_data: {
								type: "INT32",
								path_in_schema: ["t_ms"],
								codec: "UNCOMPRESSED",
								encodings: ["PLAIN"],
								num_values: 2,
								total_compressed_size: 8,
								total_uncompressed_size: 8,
							},
						},
						{
							meta_data: {
								type: "INT64",
								path_in_schema: ["t_us"],
								codec: "UNCOMPRESSED",
								encodings: ["PLAIN"],
								num_values: 2,
								total_compressed_size: 16,
								total_uncompressed_size: 16,
							},
						},
						{
							meta_data: {
								type: "INT64",
								path_in_schema: ["t_ns"],
								codec: "UNCOMPRESSED",
								encodings: ["PLAIN"],
								num_values: 2,
								total_compressed_size: 16,
								total_uncompressed_size: 16,
							},
						},
					],
				},
			],
		}),
		parquetReadObjects: async ({ rowStart, rowEnd }) => rows.slice(rowStart, rowEnd),
	};
	const res = await statsParquet(lib, {
		op: "stats",
		container: "parquet",
		path: "times.parquet",
		tabular: { aggregates: ["min:t_ms", "min:t_us", "min:t_ns", "max:t_us"] },
	});
	deepStrictEqual(res.total, {
		"min:t_ms": "08:30:00.5",
		"min:t_us": "08:30:00",
		"min:t_ns": "08:30:00.000000123",
		"max:t_us": "23:59:59",
	});
});

it("skips nested Parquet columns on default profile and where-select with a note and refuses explicit nested references", async () => {
	const rows = [
		{ v: 1n, lst: [1, 2] },
		{ v: 2n, lst: [3] },
	];
	const lib: ParquetLibrary = {
		asyncBufferFromFile: async () => ({ byteLength: 64 }),
		parquetMetadataAsync: async () => ({
			version: 2,
			num_rows: rows.length,
			schema: [
				{ name: "schema", num_children: 2 },
				{ name: "lst", num_children: 1, logical_type: { type: "LIST" } },
				{ name: "list", num_children: 1 },
				{ name: "element", type: "INT64" },
				{ name: "v", type: "INT64" },
			],
			row_groups: [
				{
					num_rows: rows.length,
					total_byte_size: 32,
					columns: [
						{
							meta_data: {
								type: "INT64",
								path_in_schema: ["lst", "list", "element"],
								codec: "UNCOMPRESSED",
								encodings: ["PLAIN"],
								num_values: 3,
								total_compressed_size: 24,
								total_uncompressed_size: 24,
							},
						},
						{
							meta_data: {
								type: "INT64",
								path_in_schema: ["v"],
								codec: "UNCOMPRESSED",
								encodings: ["PLAIN"],
								num_values: 2,
								total_compressed_size: 16,
								total_uncompressed_size: 16,
							},
						},
					],
				},
			],
		}),
		parquetReadObjects: async ({ rowStart, rowEnd }) => rows.slice(rowStart, rowEnd),
	};
	const prof = await statsParquet(lib, { op: "stats", container: "parquet", path: "nested.parquet" });
	deepStrictEqual(
		(prof.columns as Array<Record<string, unknown>>).map((column) => column.name),
		["v"],
	);
	ok((prof.notes as string[]).some((note) => note.includes("skipped nested") && note.includes("lst")));
	const sel = await selectParquet(lib, {
		op: "select",
		container: "parquet",
		path: "nested.parquet",
		tabular: { where: { v: 1 } },
	});
	deepStrictEqual(sel.rows, [[1]]);
	ok((sel.notes as string[]).some((note) => note.includes("lst")));
	await rejects(
		statsParquet(lib, { op: "stats", container: "parquet", path: "nested.parquet", tabular: { columns: ["lst"] } }),
		/nested column; pick top-level columns/u,
	);
});

it("limits rows read and marks partial when max_bytes stops a single-row-group Parquet scan", async () => {
	const totalRows = 50_000;
	let maxBatch = 0;
	const lib: ParquetLibrary = {
		asyncBufferFromFile: async () => ({ byteLength: 500_000 }),
		parquetMetadataAsync: async () => ({
			version: 2,
			num_rows: totalRows,
			schema: [
				{ name: "schema", num_children: 1 },
				{ name: "country", type: "BYTE_ARRAY", logical_type: { type: "STRING" } },
			],
			row_groups: [
				{
					num_rows: totalRows,
					total_byte_size: 20_000,
					columns: [
						{
							meta_data: {
								type: "BYTE_ARRAY",
								path_in_schema: ["country"],
								codec: "SNAPPY",
								encodings: ["RLE_DICTIONARY"],
								num_values: totalRows,
								total_compressed_size: 10_000,
								total_uncompressed_size: 15_000,
							},
						},
					],
				},
			],
		}),
		parquetReadObjects: async ({ rowStart, rowEnd }) => {
			maxBatch = Math.max(maxBatch, rowEnd - rowStart);
			return Array.from({ length: rowEnd - rowStart }, () => ({ country: "United Kingdom" }));
		},
	};
	const cut = await statsParquet(lib, {
		op: "stats",
		container: "parquet",
		path: "retail.parquet",
		tabular: { maxBytes: 100_000 },
	});
	strictEqual(cut.complete, false);
	strictEqual(cut.stoppedBy, "byte-cap");
	deepStrictEqual(cut.view, { exact: false, sampled: true, converted: false });
	ok((cut.rowsScanned as number) > 0 && (cut.rowsScanned as number) < totalRows);
	ok(maxBatch <= 32_768, `maxBatch ${maxBatch}`);
});

it("sorts null group aggregates last in both directions and counts skipped non-numeric cells once", async () => {
	const src = table(
		["g", "v"],
		[
			["a", "5"],
			["b", "x"],
			["c", "9"],
		],
	);
	const desc = await tabularStats(src, { groupBy: ["g"], aggregates: ["mean:v"], orderBy: "-mean:v" });
	deepStrictEqual(desc.rows, [
		["c", 9],
		["a", 5],
		["b", null],
	]);
	deepStrictEqual(desc.notes, ["mean:v skipped 1 non-numeric cells"]);
	const asc = await tabularStats(src, { groupBy: ["g"], aggregates: ["mean:v"], orderBy: "mean:v" });
	deepStrictEqual(asc.rows, [
		["a", 5],
		["c", 9],
		["b", null],
	]);
});

it("notes when an all-numeric first row is read as data under auto header detection", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "tabular-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "numhead.csv");
	writeFileSync(path, "2019,2020\n1,2\n3,4\n");
	const autoTable = csvTable(path);
	if ("ok" in autoTable) throw new Error(autoTable.message);
	const auto = await tabularStats(autoTable, { aggregates: ["count"] });
	deepStrictEqual(auto.total, { count: 3 });
	ok((auto.notes as string[]).some((note) => note.includes("all numeric") && note.includes("header: true")));
	const explicitTable = csvTable(path, { header: true });
	if ("ok" in explicitTable) throw new Error(explicitTable.message);
	const explicit = await tabularStats(explicitTable, { aggregates: ["count"] });
	deepStrictEqual(explicit.total, { count: 2 });
	deepStrictEqual(explicit.notes, []);
});

it("ambiguous-date refusal shows both month-first and day-first date_format examples neutrally", async () => {
	const ambig = table(
		["when", "v"],
		[
			["1/2/2011", "1"],
			["2/3/2011", "2"],
		],
	);
	await rejects(
		tabularStats(ambig, { where: { when: { gte: "2011-01-01" } }, aggregates: ["count"] }),
		/\{"when": "M\/D\/YYYY"\} or \{"when": "D\/M\/YYYY"\}/u,
	);
});

it("a number bound still orders the numbers of a column that holds text", async () => {
	const mixed = table(["inv"], [["536365"], ["C536379"], ["536500"], ["15E02"]]);
	const res = await tabularStats(mixed, { where: { inv: { lt: 536400 } }, aggregates: ["count"] });
	deepStrictEqual(res.total, { count: 1 });
});
