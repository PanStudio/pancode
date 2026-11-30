// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	boardDatasetWord,
	boardImageSource,
	boardTableView,
	drawableBoardDocument,
	turnFigures,
} from "../client/chat/board-views-model.js";
import { boardTurnEpoch } from "../client/chat/pane-model.js";
import type { SessionSnapshot } from "../contracts/sessions.js";
import { readBoardImage } from "./harness/adapter.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const SVG = '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';

test("a board image resolves only inside the workspace and takes its type from its bytes", async (t) => {
	const base = await mkdtemp(join(tmpdir(), "board-image-"));
	t.after(() => rm(base, { recursive: true, force: true }));
	const root = join(base, "root");
	await mkdir(join(root, "out", "dir.png"), { recursive: true });
	await writeFile(join(root, "out", "chart.png"), PNG);
	await writeFile(join(root, "out", "fig.svg"), SVG);
	await writeFile(join(root, "out", "fake.png"), "not an image");
	await writeFile(join(root, "notes.txt"), "text");
	await mkdir(join(root, ".terraform"));
	await writeFile(join(root, ".terraform", "chart.png"), PNG);
	await writeFile(join(base, "private.png"), PNG);
	await symlink(join(base, "private.png"), join(root, "out", "escape.png"));
	await writeFile(
		join(root, "analysis.ipynb"),
		JSON.stringify({
			cells: [
				{ cell_type: "markdown", source: [] },
				{ cell_type: "code", source: [], outputs: [{ data: { "image/png": PNG.toString("base64") } }] },
			],
		}),
	);
	const session = { cwd: root, sessionId: "s1" };
	const read = (path: string, output?: { cell: number; index: number }) =>
		readBoardImage(session, { path, ...(output ? { cell: output.cell, index: output.index } : {}) });

	const chart = await read("out/chart.png");
	assert.equal(chart.status, "image");
	assert.equal(chart.status === "image" && chart.mimeType, "image/png");
	assert.equal(chart.status === "image" && Buffer.from(chart.data, "base64").equals(PNG), true);
	const svg = await read("out/fig.svg");
	assert.equal(svg.status === "image" && svg.mimeType, "image/svg+xml");
	const notebook = await read("analysis.ipynb", { cell: 2, index: 1 });
	assert.equal(notebook.status === "image" && notebook.mimeType, "image/png");

	for (const path of ["../private.png", "/etc/passwd", "C:/x.png", "out\\chart.png", "out/../../private.png"])
		assert.equal((await read(path)).status, "outside", path);
	assert.equal((await read("out/escape.png")).status, "outside");
	assert.equal((await read(".terraform/chart.png")).status, "withheld");
	assert.equal((await read("out/missing.png")).status, "missing");
	assert.equal((await read("out/dir.png")).status, "not-a-file");
	assert.equal((await read("out/fake.png")).status, "unsupported");
	assert.equal((await read("notes.txt")).status, "unsupported");
	assert.equal((await read("analysis.ipynb")).status, "unsupported");
	assert.equal((await read("analysis.ipynb", { cell: 1, index: 1 })).status, "missing");
});

test("the panel model draws only valid documents, drills into datasets and pins figures to their turn", () => {
	const refused = drawableBoardDocument("Data", {
		schema: "pancode.board.view/v1",
		title: "Data\u001b[31m",
		sections: [],
	});
	assert.equal(refused.title, "Data");
	assert.equal(refused.sections[0]?.kind === "status" && refused.sections[0].rows[0]?.state, "fail");
	const table = boardTableView({
		kind: "table",
		columns: ["Lab", "Score"],
		rows: [
			["L1", 9],
			["Total", 9],
		],
		highlight: 0,
		open: ["l1", null],
	});
	assert.deepEqual(
		table.rows.map((row) => [row.open, row.highlighted]),
		[
			["l1", true],
			[undefined, false],
		],
	);
	assert.equal(table.columns[1]?.numeric, true);
	assert.equal(boardDatasetWord("data", "d3d9bcd2da0"), "d3d9bcd2da0");
	assert.equal(boardDatasetWord("data", "f3d9bcd2da0"), null);
	assert.equal(boardDatasetWord("data", "d3"), null);
	assert.equal(boardDatasetWord("plugin:analytics-classroom/lab", "d3d9bcd2da0"), null);
	assert.equal(
		boardImageSource({ status: "image", path: "a.svg", mimeType: "image/svg+xml", data: "PHN2Zz4=", bytes: 5 }),
		"data:image/svg+xml;base64,PHN2Zz4=",
	);
	assert.equal(
		boardImageSource({ status: "image", path: "a.png", mimeType: "image/png", data: "not base64!", bytes: 1 }),
		null,
	);

	const figures = [
		{ path: "late.png", at: "2026-11-29T10:10:00.000Z" },
		{ path: "in.png", at: "2026-11-29T10:01:00.000Z" },
		{ path: "early.png", at: "2026-11-29T09:00:00.000Z" },
	];
	const turn = {
		startedAt: "2026-11-29T10:00:00.000Z",
		finishedAt: "2026-11-29T10:02:00.000Z",
		status: "succeeded" as const,
	};
	assert.deepEqual(
		turnFigures(figures, turn).map((figure) => figure.path),
		["in.png"],
	);
	assert.deepEqual(turnFigures(figures, { ...turn, startedAt: null }), []);
	assert.deepEqual(turnFigures(figures, { ...turn, status: "running" }), []);

	const tool = (turnId: string, toolKind: string) =>
		({ kind: "tool", turnId, toolKind }) as SessionSnapshot["timeline"][number];
	const turns = [
		{ id: "t1", status: "succeeded" },
		{ id: "t2", status: "succeeded" },
		{ id: "t3", status: "running" },
	] as SessionSnapshot["turns"];
	assert.equal(boardTurnEpoch({ turns, timeline: [tool("t1", "read"), tool("t2", "execute"), tool("t3", "edit")] }), 1);
});
