// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createBoardImages } from "../../src/cli/board-images.js";
import { layoutBoardView } from "../../src/core/views/board-layout.js";
import { resolveBoardViewId } from "../../src/core/views/board-source.js";
import { BOARD_VIEW_LIMITS, BOARD_VIEW_SCHEMA, validateBoardView } from "../../src/core/views/board-view.js";

const valid = {
	schema: BOARD_VIEW_SCHEMA,
	title: "Analysis",
	subtitle: "checks per dataset",
	updatedAt: "2026-11-29T21:40:00Z",
	sections: [
		{ kind: "status", title: "Datasets", rows: [{ label: "D9", state: "fail", detail: "7/9", open: "d9" }] },
		{ kind: "keyValue", rows: [{ key: "rows", value: "9994" }] },
		{
			kind: "table",
			columns: ["model", "r2"],
			rows: [
				["ols", 0.61],
				["tree", null],
			],
			highlight: 0,
		},
		{ kind: "image", path: "out/fig.ipynb", alt: "profit by region", output: { cell: 3, index: 1 } },
		{ kind: "text", text: "line one\nline two" },
	],
};

function reason(document: unknown): string {
	const result = validateBoardView(document);
	return result.ok ? "accepted" : result.reason;
}

describe("board view document", () => {
	it("accepts every section kind and returns the same document", () => {
		const result = validateBoardView(structuredClone(valid));
		strictEqual(result.ok, true);
		if (result.ok) deepStrictEqual(result.document, valid);
	});

	it("takes one open word or null per table row and lays out only the words as openable rows", () => {
		const table = {
			kind: "table",
			columns: ["dataset", "passed"],
			rows: [
				["D8", 3],
				["D9", 2],
				["total", 5],
			],
		};
		strictEqual(
			reason({ ...valid, sections: [{ ...table, open: ["d8", "d9"] }] }),
			"document.sections[0].open must hold one entry per row (3)",
		);
		strictEqual(
			reason({ ...valid, sections: [{ ...table, open: ["d8", "d 9", null] }] }),
			"document.sections[0].open[1] must be one word of letters, digits, '.', '_', ':' or '-'",
		);
		const result = validateBoardView({ ...valid, sections: [{ ...table, open: ["d8", "d9", null] }] });
		strictEqual(result.ok, true);
		if (!result.ok) return;
		const rows = layoutBoardView(result.document, {
			width: 40,
			measure: { cells: (text) => text.length, fit: (text, cells) => text.slice(0, cells), wrap: (text) => [text] },
			glyphs: {
				ok: "+",
				fail: "x",
				pending: "o",
				skipped: "-",
				opens: ">",
				highlight: "*",
				image: "*",
				rule: "-",
				ellipsis: ".",
			},
		});
		deepStrictEqual(
			rows.flatMap((row) => (row.open === undefined ? [] : [row.open])),
			["d8", "d9"],
		);
	});

	it("refuses an unknown key with its path", () => {
		strictEqual(
			reason({ ...valid, sections: [{ kind: "text", text: "x", colour: "red" }] }),
			"document.sections[0] has unknown key 'colour'",
		);
	});

	it("refuses a status state outside the four", () => {
		strictEqual(
			reason({ ...valid, sections: [{ kind: "status", rows: [{ label: "D8", state: "done" }] }] }),
			"document.sections[0].rows[0].state must be one of ok, fail, pending, skipped",
		);
	});

	it("refuses a list past its ceiling instead of clipping it", () => {
		const rows = Array.from({ length: BOARD_VIEW_LIMITS.tableRows + 1 }, (_, index) => [index]);
		strictEqual(
			reason({ ...valid, sections: [{ kind: "table", columns: ["n"], rows }] }),
			`document.sections[0].rows holds more than ${BOARD_VIEW_LIMITS.tableRows} entries`,
		);
	});
	it("redraws a cached board image after refresh() clears lastKey", async () => {
		const dir = mkdtempSync(join(tmpdir(), "board-img-"));
		try {
			const png = Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
				"base64",
			);
			writeFileSync(join(dir, "tiny.png"), png);
			let ready = 0;
			let pendingResolve: (() => void) | null = null;
			const waitReady = (): Promise<void> =>
				new Promise((done) => {
					pendingResolve = done;
				});
			const images = createBoardImages({
				cwd: dir,
				depth: "truecolor",
				onReady: () => {
					ready += 1;
					pendingResolve?.();
					pendingResolve = null;
				},
			});
			const row = { spans: [{ role: "body" as const, text: "alt" }], image: { path: "tiny.png", captionRows: 1 } };

			const firstReady = waitReady();
			images.expand([row], 40);
			await firstReady;
			const first = images.expand([row], 40);
			strictEqual(ready, 1);
			strictEqual("painted" in (first[0] ?? {}), true);

			// Refresh simulates pressing `r` or cycling Tab away and back on an unchanged PNG.
			images.refresh();
			const secondReady = waitReady();
			images.expand([row], 40);
			await secondReady;
			const second = images.expand([row], 40);
			strictEqual(ready, 2);
			strictEqual(images.version, 2);
			strictEqual("painted" in (second[0] ?? {}), true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("resolves /board view names by exact id, unambiguous short id or title, and names the candidates of an ambiguous one", () => {
		const views = [
			{ id: "data", title: "Data" },
			{ id: "plugin:analysis-pack/checks", title: "Checks" },
			{ id: "plugin:a/summary", title: "Summary" },
			{ id: "plugin:b/summary", title: "Summary" },
		];
		deepStrictEqual(resolveBoardViewId(views, "plugin:analysis-pack/checks"), {
			id: "plugin:analysis-pack/checks",
		});
		deepStrictEqual(resolveBoardViewId(views, "checks"), { id: "plugin:analysis-pack/checks" });
		deepStrictEqual(resolveBoardViewId(views, "Checks"), { id: "plugin:analysis-pack/checks" });
		deepStrictEqual(resolveBoardViewId(views, "Data"), { id: "data" });
		deepStrictEqual(resolveBoardViewId(views, "summary"), { ambiguous: ["plugin:a/summary", "plugin:b/summary"] });
		strictEqual(resolveBoardViewId(views, "nope"), null);
		deepStrictEqual(resolveBoardViewId(views, "plugin:a/summary"), { id: "plugin:a/summary" });
	});
});
