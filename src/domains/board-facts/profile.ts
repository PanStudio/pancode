// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type Stats, statSync } from "node:fs";
import { extname } from "node:path";
import { inspectCsv } from "@pancode/scidata";
import type { DatasetProfile } from "./types.js";

/** Rows the profiler parses before `rows` becomes a lower bound. */
const PROFILE_MAX_ROWS = 200_000;
/** Time one profile may take; past it the file reads as not profiled. */
const PROFILE_MAX_MS = 2000;

export type ProfileOutcome =
	| { profile: DatasetProfile; bytes: number; note?: string }
	| { bytes?: number; note: string };

/**
 * A delimited text file's rows, columns, column types and null counts (empty cells plus missing-value sentinels such
 * as `NA`), read by the data tool's CSV reader within PROFILE_MAX_ROWS rows and PROFILE_MAX_MS. Other formats are
 * left to the analysis code's own facts and report their size only.
 */
export async function profileDataset(path: string): Promise<ProfileOutcome> {
	let stat: Stats;
	try {
		stat = statSync(path);
	} catch {
		return { note: "missing" };
	}
	if (!stat.isFile()) return { note: "not a file" };
	const extension = extname(path).toLowerCase();
	if (extension !== ".csv" && extension !== ".tsv")
		return { bytes: stat.size, note: `${extension.slice(1)}: profiled by its own facts only` };
	const signal = AbortSignal.timeout(PROFILE_MAX_MS);
	const result = await inspectCsv(path, {
		format: extension === ".tsv" ? "tsv" : "csv",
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
