// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual } from "node:assert/strict";
import { it } from "node:test";
import { type TabularSource, tabularSelect, tabularStats, textCell } from "../src/tabular.js";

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

it("ordering operators keep or drop the boundary row exactly, in counts and in selected rows", async () => {
	const source = table(
		["id", "v"],
		[
			["a", "1"],
			["b", "2"],
			["c", "3"],
		],
	);
	const count = async (where: Record<string, unknown>): Promise<unknown> =>
		((await tabularStats(source, { where, aggregates: ["count"] })).total as Record<string, unknown>).count;
	deepStrictEqual(
		[
			await count({ v: { lt: 2 } }),
			await count({ v: { lte: 2 } }),
			await count({ v: { gt: 2 } }),
			await count({ v: { gte: 2 } }),
		],
		[1, 2, 1, 2],
	);
	const ids = async (where: Record<string, unknown>) => (await tabularSelect(source, { where, columns: ["id"] })).rows;
	deepStrictEqual([await ids({ v: { lt: 2 } }), await ids({ v: { lte: 2 } })], [[["a"]], [["a"], ["b"]]]);
});
