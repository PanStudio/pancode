// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Stats } from "node:fs";
import { open, stat as statFile } from "node:fs/promises";
import { extname } from "node:path";
import { detectCsvDelimiter, inspectCsv, inspectXlsx, XLSX_MAX_BYTES } from "@pancode/scidata";
import type { DatasetProfile } from "./types.js";

/** Rows the profiler parses before `rows` becomes a lower bound. */
const PROFILE_MAX_ROWS = 200_000;
/** Time one profile may take; past it the file reads as not profiled. */
const PROFILE_MAX_MS = 2000;
/** Bytes parsed per step, so no step holds the session's event loop for more than a few milliseconds. */
const PROFILE_STEP_BYTES = 16 * 1024;

/**
 * The delimiter a CSV file uses, judged from its first step of text. Passing it to the reader skips the 64 KiB sample
 * the reader would otherwise hold back and parse in one go.
 */
async function csvDelimiter(path: string, size: number): Promise<string> {
	const handle = await open(path, "r");
	try {
		const head = Buffer.alloc(Math.min(size, PROFILE_STEP_BYTES));
		const { bytesRead } = await handle.read(head, 0, head.length, 0);
		return detectCsvDelimiter(head.subarray(0, bytesRead).toString("utf8"), bytesRead === size).delimiter;
	} finally {
		await handle.close();
	}
}

export type ProfileOutcome =
	| { profile: DatasetProfile; bytes: number; note?: string }
	| { bytes?: number; note: string };

/** An Excel workbook's first sheet, read by the same reader the desktop preview uses; dates stay serial numbers. */
async function profileWorkbook(path: string, stat: Stats): Promise<ProfileOutcome> {
	if (stat.size > XLSX_MAX_BYTES)
		return { bytes: stat.size, note: `xlsx over ${XLSX_MAX_BYTES / (1024 * 1024)} MiB: profiled by its own facts only` };
	const signal = AbortSignal.timeout(PROFILE_MAX_MS);
	const result = await inspectXlsx(path, { maxRows: PROFILE_MAX_ROWS, sampleRows: 0, signal });
	if (!result.ok) return { bytes: stat.size, note: signal.aborted ? "profile timed out" : result.message.slice(0, 120) };
	const rowsExact = result.rowCount !== null;
	return {
		bytes: stat.size,
		profile: {
			rows: result.rowCount ?? result.rowsScanned,
			rowsExact,
			columns: result.columns.map((column) => ({
				name: column.name,
				type: column.dateSerial ? "date (Excel serial)" : column.inferredType,
				nulls: column.empty + Object.values(column.sentinels).reduce((sum, value) => sum + value, 0),
			})),
			size: stat.size,
			mtimeMs: stat.mtimeMs,
		},
		...(rowsExact ? {} : { note: `first ${PROFILE_MAX_ROWS.toLocaleString("en-US")} rows` }),
	};
}

/**
 * A delimited text file's rows, columns, column types and null counts (empty cells plus missing-value sentinels such
 * as `NA`), read by the data tool's CSV reader within PROFILE_MAX_ROWS rows and PROFILE_MAX_MS; an .xlsx workbook's first
 * sheet the same way. Other formats are left to the analysis code's own facts and report their size only.
 */
export async function profileDataset(path: string): Promise<ProfileOutcome> {
	let stat: Stats;
	try {
		stat = await statFile(path);
	} catch {
		return { note: "missing" };
	}
	if (!stat.isFile()) return { note: "not a file" };
	const extension = extname(path).toLowerCase();
	if (extension === ".xlsx") return profileWorkbook(path, stat);
	if (extension !== ".csv" && extension !== ".tsv")
		return { bytes: stat.size, note: `${extension.slice(1)}: profiled by its own facts only` };
	const signal = AbortSignal.timeout(PROFILE_MAX_MS);
	const result = await inspectCsv(path, {
		format: extension === ".tsv" ? "tsv" : "csv",
		...(extension === ".csv" ? { delimiter: await csvDelimiter(path, stat.size) } : {}),
		highWaterMark: PROFILE_STEP_BYTES,
		maxRows: PROFILE_MAX_ROWS,
		sampleRows: 0,
		signal,
	});
	if (!result.ok) return { bytes: stat.size, note: signal.aborted ? "profile timed out" : result.message.slice(0, 120) };
	const rowsExact = result.rowCount !== null;
	return {
		bytes: stat.size,
		profile: {
			rows: result.rowCount ?? result.rowsScanned,
			rowsExact,
			columns: result.columns.map((column) => ({
				name: column.name,
				type: column.inferredType,
				nulls: column.empty + Object.values(column.sentinels).reduce((sum, value) => sum + value, 0),
			})),
			size: stat.size,
			mtimeMs: stat.mtimeMs,
		},
		...(rowsExact ? {} : { note: `first ${PROFILE_MAX_ROWS.toLocaleString("en-US")} rows` }),
	};
}
