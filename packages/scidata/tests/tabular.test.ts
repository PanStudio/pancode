// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert/strict";
import { it } from "node:test";
import { GROUP_CAP, type TabularSource, tabularStats, textCell } from "../src/tabular.js";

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
	const past = Array.from({ length: GROUP_CAP + 1 }, (_, index) => [`k${index}`, "0"]);
	await rejects(tabularStats(table(["key", "half"], past), { groupBy: ["key"] }), /more than 100000 groups/u);
});
