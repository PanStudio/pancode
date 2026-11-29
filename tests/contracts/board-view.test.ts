// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { BOARD_VIEW_LIMITS, BOARD_VIEW_SCHEMA, validateBoardView } from "../../src/core/views/board-view.js";

const valid = {
	schema: BOARD_VIEW_SCHEMA,
	title: "Course",
	subtitle: "checks per lab",
	updatedAt: "2026-11-29T21:40:00Z",
	sections: [
		{ kind: "status", title: "Labs", rows: [{ label: "D9", state: "fail", detail: "7/9", open: "d9" }] },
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
});
