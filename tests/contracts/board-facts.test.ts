// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The board's facts: `pancode.board.fact/v1` files analysis code writes in the project's facts directory under PanCode's
 * state directory, and the collector
 * that records the figures and datasets a turn produced.
 */
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { validateBoardView } from "../../src/core/views/board-view.js";
import { FACT_FILE_MAX_BYTES } from "../../src/domains/board-facts/fact-files.js";
import {
	boardFactViews,
	createBoardFactsRegistration,
	factsDirectory,
	readBoardFacts,
	readBoardFactsStore,
} from "../../src/domains/board-facts/index.js";

let root = "";
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "board-facts-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const fact = (body: Record<string, unknown>): string =>
	JSON.stringify({ schema: "pancode.board.fact/v1", at: new Date().toISOString(), ...body });

test("fact files: valid records are kept, invalid ones counted, and a changed source marks a fact stale", async () => {
	const dir = factsDirectory(root);
	ok(!dir.startsWith(root), "facts live in the state directory, not the project");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(root, "model.py"), "print(1)\n");
	writeFileSync(
		join(dir, "dataset-orders.json"),
		fact({
			kind: "dataset",
			id: "orders",
			dataset: { name: "orders", path: "orders.csv", rows: 3, grain: { keys: ["Order ID"], holds: false, duplicates: 1 } },
		}),
	);
	writeFileSync(
		join(dir, "experiment-ridge.json"),
		fact({
			kind: "experiment",
			id: "ridge",
			at: "2026-01-01T00:00:00Z",
			source: "model.py",
			experiment: {
				model: "Ridge",
				target: "Profit",
				features: ["Sales"],
				split: "80/20, random_state=42",
				metric: { name: "MAE", value: 12.5, better: "lower" },
				baseline: { name: "mean", value: 20 },
			},
		}),
	);
	writeFileSync(join(dir, "wrong-schema.json"), JSON.stringify({ schema: "other/v1", kind: "dataset", id: "x" }));
	writeFileSync(join(dir, "malformed.json"), "{");
	writeFileSync(
		join(dir, "too-large.json"),
		fact({ kind: "dataset", id: "big", dataset: { name: "x".repeat(FACT_FILE_MAX_BYTES) } }),
	);

	const read = await readBoardFacts(dir, root);
	strictEqual(read.ignored, 3);
	deepStrictEqual(read.facts.map((entry) => [entry.kind, entry.id, entry.stale]).sort(), [
		["dataset", "orders", false],
		["experiment", "ridge", true],
	]);
	const experiment = read.facts.find((entry) => entry.kind === "experiment");
	deepStrictEqual(experiment?.kind === "experiment" ? experiment.experiment.leakage : null, []);
});

test("collector: a turn's figures name the script or notebook cell that made them, and turns keep counting", async () => {
	const store = join(root, "store.json");
	// The session's board opened before this turn: its store exists, so the collector records.
	writeFileSync(store, JSON.stringify({ version: 1, turns: 0, figures: [], datasets: [] }));
	const workspace = join(root, "project");
	mkdirSync(join(workspace, "scripts"), { recursive: true });
	mkdirSync(join(workspace, "data"));
	// The script builds its data path from the project root, as analysis notebooks do.
	writeFileSync(
		join(workspace, "scripts", "plot.py"),
		'ROOT = Path(__file__).parents[1]\npd.read_csv(ROOT / "data" / "orders.csv").plot().figure.savefig("figure.png")\n',
	);
	writeFileSync(join(workspace, "data", "orders.csv"), "Order ID,Sales\nA,1.5\nB,NA\n");
	// A fixed clock and set file times decide which command a write belongs to, never the time a test happens to take.
	const base = Date.now();
	let clock = base;
	const at = (offset: number) => new Date(base + offset);
	const stored: string[] = [];
	const registration = createBoardFactsRegistration({
		cwd: () => workspace,
		storeFile: () => store,
		now: () => clock,
		onStored: (sessionId) => stored.push(sessionId),
	});
	const tool = (toolName: string, toolArgs: Record<string, unknown>, actionClass = "execute", userTurnId = "u1") =>
		registration.evaluate({
			hook: "after_tool",
			sessionId: "s1",
			toolName,
			toolArgs,
			metadata: { resultKind: "ok", actionClass, userTurnId },
		});

	// The TUI's first turn starts before its session exists; the session's first hook adopts the running turn.
	registration.evaluate({ hook: "turn_start", metadata: { userTurnId: "u1" } });
	writeFileSync(join(workspace, "figure.png"), "png");
	utimesSync(join(workspace, "figure.png"), at(100), at(100));
	const notebook = {
		cells: [
			{ cell_type: "markdown", source: "# Lab" },
			{
				cell_type: "code",
				id: "chart",
				source: ["ax = df.plot()\n"],
				outputs: [{ output_type: "display_data", data: { "image/png": "iVBORw0KGgo=", "text/plain": "<Figure>" } }],
			},
		],
		metadata: {},
		nbformat: 4,
		nbformat_minor: 5,
	};
	writeFileSync(join(workspace, "lab.ipynb"), JSON.stringify(notebook));
	utimesSync(join(workspace, "lab.ipynb"), at(5000), at(5000));
	// One parallel batch: both commands return together, the notebook's first, so only what each ran tells them apart.
	clock = base + 6000;
	tool("bash", { command: "uv run jupyter nbconvert --to notebook --execute --inplace lab.ipynb" });
	tool("bash", { command: "uv run python scripts/plot.py" });
	// An MCP call's datasets: the host files its server's declared path arguments name (resolved where the server
	// runs, here data/), else a read-class call's arguments that end in a dataset extension; only files that exist.
	for (const name of ["budget.xlsx", "plan.csv"]) {
		writeFileSync(join(workspace, "data", name), "x");
		utimesSync(join(workspace, "data", name), at(-60_000), at(-60_000));
	}
	const hostFiles = ["budget.xlsx", "missing.xlsx"].map((name) => ({
		access: "read",
		path: join(workspace, "data", name),
	}));
	registration.evaluate({
		hook: "after_tool",
		sessionId: "s1",
		toolName: "mcp_excel__read_range",
		toolArgs: { path: "budget.xlsx" },
		metadata: { resultKind: "ok", actionClass: "read", userTurnId: "u1", hostFiles: JSON.stringify(hostFiles) },
	});
	tool("mcp_files__load", { file: "data/plan.csv" }, "read");
	registration.evaluate({ hook: "turn_end", sessionId: "s1", metadata: { userTurnId: "u1" } });
	registration.evaluate({
		hook: "turn_start",
		sessionId: "s1",
		metadata: { userTurnId: "u1", requestContinuation: true },
	});
	registration.evaluate({ hook: "turn_end", sessionId: "s1", metadata: { userTurnId: "u1" } });
	registration.evaluate({ hook: "turn_start", sessionId: "s1", metadata: { userTurnId: "u2" } });
	writeFileSync(join(workspace, "dispatched.png"), "png");
	utimesSync(join(workspace, "dispatched.png"), at(7000), at(7000));
	clock = base + 8000;
	tool("dispatch", { agent: "data-analyst", task: "plot" }, "dispatch", "u2");
	registration.evaluate({ hook: "turn_end", sessionId: "s1", metadata: { userTurnId: "u2" } });
	await registration.whenIdle();

	const facts = readBoardFactsStore(store);
	strictEqual(facts.turns, 2);
	const byPath = new Map(facts.figures.map((figure) => [figure.path, figure]));
	strictEqual(byPath.get("figure.png")?.madeBy, "scripts/plot.py");
	strictEqual(byPath.get("dispatched.png")?.turn, 2);
	deepStrictEqual(byPath.get("lab.ipynb")?.cell, { number: 2, id: "chart", output: 1, mimeType: "image/png" });
	strictEqual(byPath.get("lab.ipynb")?.madeBy, "lab.ipynb");
	deepStrictEqual(
		facts.datasets.flatMap((dataset) => (dataset.path === "data/orders.csv" ? [] : [[dataset.path, dataset.touches]])),
		[
			["data/budget.xlsx", ["read"]],
			["data/plan.csv", ["read"]],
		],
	);
	const orders = facts.datasets.find((dataset) => dataset.path === "data/orders.csv");
	ok(orders?.touches.includes("read"));
	ok(stored.length > 0 && stored.every((sessionId) => sessionId === "s1"));
	deepStrictEqual(orders?.profile?.columns, [
		{ name: "Order ID", type: "string", nulls: 0 },
		{ name: "Sales", type: "float", nulls: 1 },
	]);
});

test("views: Data, Chart and Experiment documents validate, with and without facts", async () => {
	const dir = factsDirectory(root);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "experiment-tree.json"),
		fact({
			kind: "experiment",
			id: "tree",
			experiment: {
				model: "DecisionTreeClassifier",
				target: "Loss",
				features: ["Discount", "Category", "Region", "Segment"],
				split: "80/20 stratified",
				metric: { name: "recall", value: 0.71, better: "higher" },
				baseline: { name: "majority", value: 0 },
				leakage: ["Profit Ratio is built from Profit"],
			},
		}),
	);
	writeFileSync(
		join(dir, "dataset-frame.json"),
		fact({ kind: "dataset", id: "frame", dataset: { name: "returns_joined" } }),
	);
	writeFileSync(join(dir, "broken.json"), "{");
	// A workspace string carrying controls shows in its row instead of failing the whole view.
	writeFileSync(
		join(dir, "dataset-escaped.json"),
		fact({ kind: "dataset", id: "escaped", dataset: { name: "orders\u001b]0;x\u0007\nv2" } }),
	);
	for (const sessionId of [null, "no-such-session"]) {
		for (const view of boardFactViews({ cwd: root, sessionId })) {
			for (const arg of [undefined, "d0", "f0", "e0"]) {
				const document = await view.load(arg);
				const checked = validateBoardView(document);
				ok(checked.ok, `${view.id} ${arg ?? ""}: ${checked.ok ? "" : checked.reason}`);
			}
		}
	}
	const data = await boardFactViews({ cwd: root, sessionId: null })
		.find((view) => view.id === "data")
		?.load();
	ok(
		data?.sections.some(
			(section) => section.kind === "status" && section.rows.some((row) => row.label === "orders\uFFFD]0;x\uFFFD v2"),
		),
	);
	const experiment = await boardFactViews({ cwd: root, sessionId: null })
		.find((view) => view.id === "experiment")
		?.load();
	const runs = experiment?.sections.find((section) => section.kind === "status");
	deepStrictEqual(runs?.kind === "status" ? runs.rows.map((row) => [row.label, row.state]) : null, [
		["DecisionTreeClassifier → Loss", "fail"],
	]);
	// The word names the run, not its place in a newest-first list, so a drilled-in pane keeps its run.
	const word = runs?.kind === "status" ? runs.rows[0]?.open : undefined;
	match(word ?? "", /^e[0-9a-f]{10}$/u);
	const drilled = await boardFactViews({ cwd: root, sessionId: null })
		.find((view) => view.id === "experiment")
		?.load(word);
	ok(
		drilled?.sections.some((section) => section.kind === "keyValue" && section.rows.some((row) => row.key === "Target")),
	);
});
