// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Value } from "typebox/value";
import {
	boardDatasetWord,
	boardImageSource,
	boardTableView,
	drawableBoardDocument,
	turnFigures,
} from "../client/chat/board-views-model.js";
import { commandOptions, planCommand } from "../client/chat/command-model.js";
import { lostControlNotice } from "../client/chat/control-model.js";
import { boardTurnEpoch } from "../client/chat/pane-model.js";
import { catalogFacets, catalogKinds } from "../client/pages/hub-extension-model.js";
import {
	componentSentence,
	copyOperations,
	copyState,
	diskSentence,
	effectSentence,
	type HubPack,
	matchesHubPack,
	missingScopes,
	type Outcome,
	outcomeHeadline,
	type PlanStep,
	stepTitle,
} from "../client/pages/hub-plan.js";
import { activeWork } from "../client/shell/shell-model.js";
import { Problem } from "../contracts/common.js";
import { SessionControl } from "../contracts/control.js";
import { elicitationValueError } from "../contracts/elicitation.js";
import type { Event } from "../contracts/events.js";
import { INTERVIEW_META_KEY, InterviewRound } from "../contracts/interviews.js";
import { routes } from "../contracts/routes.js";
import { SessionOverviewItem } from "../contracts/session-overview.js";
import { applySessionDelta, emptySession } from "../contracts/session-projection.js";
import { SessionSnapshot, type TimelineItem } from "../contracts/sessions.js";
import type { CommandDescriptor } from "../contracts/steering.js";
import { Interviews } from "../server/acp/interviews.js";
import { projectSessionOverview, SessionWorkers } from "../server/acp/session-overview.js";
import { Supervisor } from "../server/acp/supervisor.js";
import { ClientRegistry, PRESENCE_MS } from "../server/services/clients.js";
import { EventHub } from "../server/services/event-hub.js";
import { SessionControls } from "../server/services/session-control.js";
import { AppFiles } from "../server/state/files.js";
import { readBoardImage } from "./harness/adapter.js";
import { harness, json } from "./harness/app.js";

describe("board-views", () => {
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
			columns: ["Model", "Score"],
			rows: [
				["M1", 9],
				["Total", 9],
			],
			highlight: 0,
			open: ["m1", null],
		});
		assert.deepEqual(
			table.rows.map((row) => [row.open, row.highlighted]),
			[
				["m1", true],
				[undefined, false],
			],
		);
		assert.equal(table.columns[1]?.numeric, true);
		assert.equal(boardDatasetWord("data", "d3d9bcd2da0"), "d3d9bcd2da0");
		assert.equal(boardDatasetWord("data", "f3d9bcd2da0"), null);
		assert.equal(boardDatasetWord("data", "d3"), null);
		assert.equal(boardDatasetWord("experiment", "d3d9bcd2da0"), null);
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
});

describe("chat-commands", () => {
	const command: CommandDescriptor = {
		name: "run",
		summary: "Run a fleet agent",
		usage: "/run [flags] <agent> <task>",
		group: "Work",
		args: {
			flags: [
				{ name: "--connection", takesValue: true },
				{ name: "--share" },
				{ name: "--require", takesValue: true, repeatable: true },
			],
			positionals: [
				{ name: "agent", required: true },
				{ name: "task", required: true, rest: true },
			],
		},
	};

	test("catalog is the only source of offered commands", () => {
		assert.deepEqual(commandOptions(undefined), []);
		assert.deepEqual(commandOptions({ version: 1, commands: [command] }), [command]);
	});

	test("plans bounded argv from flags, repeated values and final task text", () => {
		assert.deepEqual(
			planCommand(command, {
				"flag:--connection": "local",
				"flag:--share": true,
				"flag:--require": "code\njson",
				"pos:0": "reviewer",
				"pos:1": "Review this project",
			}),
			{
				plan: {
					request: {
						command: "run",
						argv: [
							"--connection",
							"local",
							"--share",
							"--require",
							"code",
							"--require",
							"json",
							"reviewer",
							"Review this project",
						],
					},
					description: "/run --connection local --share --require code --require json reviewer Review this project",
				},
			},
		);
	});

	test("only a catalogued subcommand can run; values are checked against the selected grammar", () => {
		const hub: CommandDescriptor = {
			name: "context",
			summary: "Manage context",
			usage: "/context",
			group: "Session",
			requiresSubcommand: true,
			args: {
				subcommands: {
					compact: { positionals: [{ name: "instructions", required: false, rest: true }] },
					reset: { flags: [{ name: "--yes" }] },
				},
			},
		};
		assert.match(planCommand(hub, {}).error ?? "", /Choose/);
		assert.match(planCommand(hub, { subcommand: "import" }).error ?? "", /Choose/);
		assert.deepEqual(planCommand(hub, { subcommand: "compact", "pos:0": "Summarize the code" }).plan?.request, {
			command: "context",
			argv: ["compact", "Summarize the code"],
		});
		assert.deepEqual(planCommand(hub, { subcommand: "reset", "flag:--yes": true }).plan?.request, {
			command: "context",
			argv: ["reset", "--yes"],
		});
	});

	test("rejects malformed tokens before a command can reach the ACP bridge", () => {
		for (const value of ["with spaces", "quoted'", "--unexpected", "line\nbreak", "🤖".repeat(1100)]) {
			assert.ok(planCommand(command, { "pos:0": value, "pos:1": "Do work" }).error, value.slice(0, 40));
		}
		assert.match(planCommand(command, { "pos:0": "worker" }).error ?? "", /required/);
		assert.ok(planCommand(command, { "flag:--connection": "two words", "pos:0": "worker", "pos:1": "Do work" }).error);
		assert.ok(planCommand(command, { "pos:0": "worker", "pos:1": "Do\nwork" }).error);
		assert.ok(planCommand(command, { "pos:0": "worker", "pos:1": "--force" }).error);
	});

	test("enum values and optional positional ordering cannot be bypassed", () => {
		const enumCommand: CommandDescriptor = {
			name: "doctor",
			summary: "Check",
			usage: "/doctor",
			group: "Inspect",
			args: {
				positionals: [
					{ name: "depth", required: false, values: ["deep"] },
					{ name: "scope", required: false },
				],
			},
		};
		assert.ok(planCommand(enumCommand, { "pos:0": "unsafe" }).error);
		assert.ok(planCommand(enumCommand, { "pos:1": "later" }).error);
		assert.deepEqual(planCommand(enumCommand, { "pos:0": "deep" }).plan?.request, { command: "doctor", argv: ["deep"] });
	});
});

describe("chat-interview", async () => {
	(globalThis as { React?: typeof React }).React = React;
	register(
		`data:text/javascript,${encodeURIComponent('export async function load(url, context, next) { return url.endsWith(".css") ? { format: "module", source: "", shortCircuit: true } : next(url, context); }')}`,
	);
	const { InterviewHeading, ReviewedAnswer } = await import("../client/chat/Interview.js");

	const questions = [{ question: "Which partition?", options: [{ label: "gpu" }, { label: "cpu" }] }];

	function parkedRound(meta?: Record<string, unknown>): InterviewRound {
		let round: InterviewRound | null = null;
		const interviews = new Interviews((next) => {
			round = next;
		});
		void interviews.request("s1", "t1", {
			sessionId: "s1",
			interviewId: "i1",
			questions,
			...(meta ? { _meta: meta } : {}),
		});
		assert.ok(round, "the request parks a round");
		assert.ok(Value.Check(InterviewRound, round), "the parked round meets the public round contract");
		return round;
	}

	test("an interview round is operator_only only when the runtime's interview metadata says so", () => {
		assert.equal(parkedRound({ [INTERVIEW_META_KEY]: { version: 1, operatorOnly: true } }).operatorOnly, true);
		for (const meta of [
			undefined,
			{ [INTERVIEW_META_KEY]: { version: 1, operatorOnly: false } },
			{ [INTERVIEW_META_KEY]: { version: 1, operatorOnly: "true" } },
			{ [INTERVIEW_META_KEY]: null },
			{ other: { operatorOnly: true } },
		])
			assert.equal("operatorOnly" in parkedRound(meta), false, JSON.stringify(meta));
	});

	test("the interview dialog labels an operator_only round and leaves an ordinary one unlabelled", () => {
		const round = parkedRound();
		const render = (value: InterviewRound) =>
			renderToStaticMarkup(React.createElement(InterviewHeading, { round: value, titleId: "t" }));
		const marked = render({ ...round, operatorOnly: true });
		assert.match(marked, /class="interview-dialog__operator-only"/);
		assert.match(marked, /Operator only/);
		assert.doesNotMatch(render(round), /Operator only|interview-dialog__operator-only/);
	});

	test("the review page draws a question's markdown as the question page did, not its raw backticks", () => {
		const html = renderToStaticMarkup(
			React.createElement(ReviewedAnswer, {
				question: {
					header: "Outside workspace",
					question: "Should I write `hello` to `/tmp/x/note.txt`?",
					options: [{ label: "Yes" }],
				},
				at: 0,
				answer: { selected: [0], text: "" },
				busy: false,
				onEdit: () => {},
			}),
		);
		assert.match(html, /<code[^>]*>hello<\/code>/);
		assert.doesNotMatch(html, /`/);
		assert.match(html, /interview-dialog__chosen">Yes</);
	});

	test("elicitation value validation rejects impossible date-time and whitespace-padded uri values", () => {
		const when = { key: "when", label: "When", kind: "string", required: true, format: "date-time" } as const;
		for (const bad of ["2026-07-28T25:00:00Z", "2026-07-28T24:00:00Z", "2026-07-28 09:30:00+25:00"])
			assert.notEqual(elicitationValueError(when, bad), null, bad);
		for (const good of ["2026-07-28T12:00:00Z", "2026-07-28 09:30:00+02:30"])
			assert.equal(elicitationValueError(when, good), null, good);
		assert.notEqual(
			elicitationValueError(
				{ key: "link", label: "Link", kind: "string", required: true, format: "uri" },
				" https://example.com",
			),
			null,
		);
		assert.equal(
			elicitationValueError(
				{ key: "link", label: "Link", kind: "string", required: true, format: "uri" },
				"https://example.com/ok",
			),
			null,
		);
	});
});

describe("hub-plan", () => {
	const pkg = (over: Partial<HubPack> = {}): HubPack => ({
		ref: "plugin:bundle",
		kind: "plugin",
		name: "bundle",
		description: "A bundle of recipes.",
		sourceUrl: "plugins/bundle",
		origin: { kind: "bundled", catalog: "registry.yaml" },
		catalogOrigin: "catalog",
		copies: [],
		...over,
	});
	const step = (over: Partial<PlanStep> = {}): PlanStep => ({
		operation: "install",
		identity: { ref: "skill:demo", kind: "skill", name: "demo", scope: "user" },
		destination: "/config/plugins/demo",
		dependencies: { requires: [], missing: [], inactive: [] },
		dependents: { newlyBroken: [], preexisting: [] },
		fallbackNote: "this copy becomes the effective copy",
		recovery: "nothing to recover; the destination is empty",
		...over,
	});
	const outcome = (over: Partial<Outcome> = {}): Outcome => ({
		status: "committed",
		operation: "install",
		identity: { ref: "skill:demo", kind: "skill", name: "demo", scope: "user" },
		diagnostics: [],
		...over,
	});

	test("a catalog search finds the package that provides a recipe, and scopes are offered only where no copy exists", () => {
		const bundle = pkg({ provides: [{ kind: "skill", name: "paper-cards" }] });
		assert.equal(matchesHubPack(bundle, "  PAPER-cards "), true);
		assert.equal(matchesHubPack(bundle, "plugin:bundle"), true);
		assert.equal(matchesHubPack(bundle, "absent"), false);
		assert.equal(
			matchesHubPack(pkg({ requires: ["skill:base"], sourceUrl: "registry/source/package" }), "skill:base"),
			true,
		);
		assert.equal(matchesHubPack(pkg({ sourceUrl: "registry/source/package" }), "source/package"), true);
		assert.equal(matchesHubPack(pkg({ copies: [{ scope: "project", state: "disabled" }] }), "disabled"), true);
		assert.deepEqual(missingScopes(bundle), ["user", "project"]);
		assert.deepEqual(missingScopes(pkg({ copies: [{ scope: "user", state: "loadable" }] })), ["project"]);
	});

	test("copy states map to a closed label set and never offer an operation the state makes meaningless", () => {
		assert.deepEqual(copyState("loadable"), { label: "Active", tone: "success" });
		assert.equal(copyState("incompatible").label, "Needs another PanCode version", "the terminal hub's words");
		assert.equal(copyState("damaged").tone, "fail");
		assert.deepEqual(copyState("novel"), { label: "novel", tone: "unverified" });
		assert.deepEqual(copyOperations("disabled"), ["enable", "update", "remove"]);
		assert.ok(!copyOperations("loadable").includes("enable"));
		assert.ok(!copyOperations("damaged").includes("disable"));
	});

	test("a plan step says what changes, where, and which copy is in effect afterwards", () => {
		assert.equal(stepTitle(step()), "Install skill:demo into your user packs");
		assert.equal(
			stepTitle(
				step({ operation: "remove", identity: { ref: "skill:demo", kind: "skill", name: "demo", scope: "project" } }),
			),
			"Remove skill:demo in this project's packs",
		);
		assert.equal(
			effectSentence(step({ effectiveAfter: { scope: "project", loadable: false, state: "disabled" } })),
			"This copy becomes the effective copy. Afterwards the project copy is the one in effect, and it is disabled.",
		);
		assert.equal(
			effectSentence(step({ fallbackNote: "no other copy exists; the package will be absent" })),
			"No other copy exists; the package will be absent.",
		);
	});

	test("disk, recipe admission and the headline stay separate facts", () => {
		const verified = {
			evidence: "pre-refresh" as const,
			tree: "present" as const,
			record: "recorded" as const,
			resources: [
				{ kind: "skill", name: "a", available: true },
				{ kind: "skill", name: "b", available: false, reason: "untrusted" },
			],
			effective: { scope: "user" as const, loadable: true },
		};
		assert.equal(
			diskSentence(outcome({ verification: verified })),
			"The files are on disk and the install record matches.",
		);
		assert.equal(
			diskSentence(outcome({ verification: { ...verified, tree: "changed" } })),
			"Files on disk: changed. Install record: recorded.",
		);
		assert.equal(diskSentence(outcome()), "Nothing was read back from disk.");
		assert.equal(
			componentSentence(outcome({ verification: verified })),
			"1 of 2 components admitted. Held back: b (untrusted).",
		);
		assert.equal(componentSentence(outcome({ operation: "remove" })), "Its components are no longer offered.");
		assert.deepEqual(outcomeHeadline(outcome()), { text: "Installed skill:demo in your user packs", tone: "success" });
		assert.equal(outcomeHeadline(outcome({ error: { code: "verification", message: "m", next: "n" } })).tone, "warn");
		assert.equal(outcomeHeadline(outcome({ status: "failed" })).text, "Could not install skill:demo in your user packs");
		assert.equal(outcomeHeadline(outcome({ status: "unattempted" })).tone, "unverified");
	});

	test("catalog facets label each pack kind consistently with the TUI hub", () => {
		const packs = [
			pkg({ ref: "plugin:a", kind: "plugin", name: "a" }),
			pkg({ ref: "skill:b", kind: "skill", name: "b" }),
			pkg({ ref: "extension:c", kind: "extension", name: "c" }),
		];
		assert.deepEqual(catalogFacets(packs, catalogKinds(packs)), [
			{ name: "all", label: "All kinds", count: 3 },
			{ name: "skill", label: "Skills", count: 1 },
			{ name: "plugin", label: "Plugins", count: 1 },
			{ name: "extension", label: "Extensions", count: 1 },
		]);
	});
});

describe("readouts", () => {
	// The `readouts` fixture's frames (tests/fixtures/acp-fixture-child.mjs).
	const SKILLS = { names: ["review"], display: "skill review" };
	const YOLO = {
		level: "yolo",
		confinement: "contained",
		osSandbox: true,
		label: "YOLO · contained",
		tone: "warning",
		window: { display: "3/600 calls", tone: "neutral", halted: false },
	};
	const TURN_END = { autonomy: YOLO, throughput: null, skills: SKILLS, retry: null };

	async function readoutsTurn(scenario: string, env: NodeJS.ProcessEnv = {}) {
		const h = await harness({}, { scenario, env, lanes: false });
		const events: Event[] = [];
		const disconnect = h.hub.connect(undefined, (event) => events.push(event));
		const workspace = await json(await h.post("/api/workspaces", { path: h.home.path }), routes.openWorkspace.response);
		const session = await json(
			await h.post(`/api/workspaces/${workspace.id}/sessions`, {}, "new-session"),
			routes.newSession.response,
		);
		const capabilities = await json(
			await h.request(`/api/sessions/${session.id}/capabilities`),
			routes.sessionCapabilities.response,
		);
		await h.post(`/api/sessions/${session.id}/turns`, { text: "Write the notes" }, "prompt");
		const settled = () => h.supervisor.get(session.id).turns.at(-1)?.status;
		for (let i = 0; i < 400 && (settled() ?? "running") === "running"; i++) await setTimeout(10);
		const snapshot = await json(await h.request(`/api/sessions/${session.id}`), routes.session.response);
		return {
			h,
			events,
			capabilities,
			snapshot,
			close: async () => {
				disconnect();
				await h.close();
			},
		};
	}

	const readoutDeltas = (events: readonly Event[]) =>
		events.flatMap((event) =>
			event.type === "session.telemetry" && event.payload.telemetry.readouts ? [event.payload.telemetry.readouts] : [],
		);

	test("the GUI asks for readouts, and the session carries the engine's frames as sent", {
		timeout: 20_000,
	}, async (t) => {
		const run = await readoutsTurn("readouts");
		t.after(run.close);
		const initialize = (await readFile(join(run.h.home.path, "acp.jsonl"), "utf8"))
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line))
			.find((entry) => entry.method === "initialize");
		assert.deepEqual(initialize?.params?.clientCapabilities?._meta?.["pancode/readouts"], { version: 1 });
		assert.deepEqual(run.capabilities.readouts, {
			version: 1,
			notification: "_pancode/session/readouts",
			minIntervalMs: 250,
			admission: "pancode/admission",
		});
		assert.equal(run.snapshot.turns.at(-1)?.status, "succeeded");
		assert.deepEqual(run.snapshot.telemetry?.readouts, TURN_END);
		const deltas = readoutDeltas(run.events);
		assert.deepEqual(
			deltas[0],
			{ autonomy: null, throughput: null, skills: SKILLS, retry: null },
			"the open frame lands",
		);
		assert.ok(
			deltas.some((readouts) => readouts.throughput?.display === "42 tok/s"),
			"the turn's rate reached the stream",
		);
	});

	test("a frame of another shape, version or older sequence changes nothing, and the turn completes", {
		timeout: 20_000,
	}, async (t) => {
		const run = await readoutsTurn("readouts", { PANCODE_WEB_FIXTURE_READOUTS_BAD: "1" });
		t.after(run.close);
		assert.equal(run.snapshot.turns.at(-1)?.status, "succeeded");
		assert.deepEqual(run.snapshot.telemetry?.readouts, TURN_END);
		assert.ok(
			readoutDeltas(run.events).every((readouts) => readouts.skills?.display !== "skill stray"),
			"no dropped frame was published",
		);
	});

	test("a call shows the judge's hold while it is judged and loses it once admitted", { timeout: 20_000 }, async (t) => {
		const run = await readoutsTurn("readouts");
		t.after(run.close);
		const states = run.events.flatMap((event) =>
			event.type === "turn.tool" && event.payload.item.toolCallId === "write-1"
				? [[event.payload.item.status, event.payload.item.admission] as const]
				: [],
		);
		assert.deepEqual(states, [
			["in_progress", undefined],
			["in_progress", "waiting for the safety judge"],
			["in_progress", undefined],
			["completed", undefined],
		]);
		const settled = run.snapshot.timeline.find((item) => item.toolCallId === "write-1");
		assert.equal(settled?.status, "completed");
		assert.equal(settled && "admission" in settled, false);
	});

	test("the window's projection takes the judge's hold off a call once it is admitted", () => {
		const call: TimelineItem = {
			id: "turn:tool:write-1",
			turnId: "turn",
			sequence: 0,
			kind: "tool",
			text: "Write notes.md",
			status: "in_progress",
			origin: "live",
			title: "Write notes.md",
			toolCallId: "write-1",
			partialOutput: "half",
		};
		let snapshot = emptySession("session", "workspace");
		const tool = (item: TimelineItem) =>
			(snapshot = applySessionDelta(snapshot, {
				type: "turn.tool",
				payload: { resource: "session", revision: snapshot.revision + 1, item },
			}));
		const row = () => {
			const found = snapshot.timeline.find((item) => item.id === call.id);
			assert.ok(found);
			return found;
		};
		tool({ ...call, admission: "waiting for the safety judge" });
		assert.equal(row().admission, "waiting for the safety judge");
		const { partialOutput: _partial, ...admitted } = call;
		tool(admitted);
		assert.equal("admission" in row(), false, "admitted, the call is running and no longer held");
		assert.equal(row().partialOutput, "half", "an omitted partial output is still kept");
		tool({ ...admitted, status: "completed" });
		assert.equal("admission" in row(), false);
	});

	test("an engine without readouts leaves no readouts key on the session", { timeout: 20_000 }, async (t) => {
		const run = await readoutsTurn("text");
		t.after(run.close);
		assert.equal(run.snapshot.turns.at(-1)?.status, "succeeded");
		assert.equal("readouts" in run.capabilities, false);
		assert.equal(run.snapshot.telemetry !== undefined && "readouts" in run.snapshot.telemetry, false);
		assert.deepEqual(readoutDeltas(run.events), []);
	});
});

describe("session-control", () => {
	test("one window drives a session; another views it until it takes control, and the first is told", async (t) => {
		const h = await harness();
		t.after(h.close);
		const seen: Event[] = [];
		t.after(h.hub.connect(undefined, (event) => seen.push(event)));
		const workspace = await h.workspaces.open(h.home.path);
		const a = await h.client("Window A");
		const b = await h.client("Window B");
		const session = await json(await a.post(`/api/workspaces/${workspace.id}/sessions`), SessionSnapshot);
		const control = `/api/sessions/${session.id}/control`;
		const autonomy = `/api/sessions/${session.id}/autonomy`;

		// The creator holds it; the second window sees who does.
		const asA = await json(await a.request(control), SessionControl);
		assert.deepEqual(asA.controller, { clientId: a.clientId, label: "Window A" });
		const asB = await json(await b.request(control), SessionControl);
		assert.deepEqual(asB, {
			sessionId: session.id,
			controller: asA.controller,
			you: { clientId: b.clientId, label: "Window B" },
		});

		// A viewer's change is refused, naming the holder; its reads and sightings still work.
		const refused = await b.post(autonomy, { level: "yolo" });
		assert.equal(refused.status, 409);
		const problem = (await refused.json()) as Problem;
		assert.ok(Value.Check(Problem, problem));
		assert.deepEqual(problem.control, { sessionId: session.id, controller: asA.controller });
		assert.match(problem.detail, /Window A controls this session/);
		assert.equal((await b.post(`/api/sessions/${session.id}/close`)).status, 409);
		assert.equal((await b.request(autonomy)).status, 200);
		assert.equal((await b.post(`/api/sessions/${session.id}/view`)).status, 200);
		assert.equal((await a.post(autonomy, { level: "default" })).status, 200);

		// The explicit take-over moves control, and the event names who lost it.
		const taken = await json(await b.post(control), SessionControl);
		assert.equal(taken.controller?.clientId, b.clientId);
		const moved = seen.filter((event) => event.type === "session.control").at(-1);
		assert.ok(moved?.type === "session.control");
		assert.deepEqual(moved.payload, {
			resource: session.id,
			controller: { clientId: b.clientId, label: "Window B" },
			previous: { clientId: a.clientId, label: "Window A" },
		});
		assert.ok(lostControlNotice(moved.payload, a.clientId));
		assert.equal(lostControlNotice(moved.payload, b.clientId), null);
		assert.equal((await a.post(autonomy, { level: "yolo" })).status, 409);
		assert.equal((await b.post(autonomy, { level: "default" })).status, 200);

		// Closing releases it.
		assert.equal((await b.post(`/api/sessions/${session.id}/close`)).status, 200);
		const released = seen.filter((event) => event.type === "session.control").at(-1);
		assert.ok(released?.type === "session.control");
		assert.equal(released.payload.controller, null);

		// A session this server does not hold has no control to read or take.
		assert.equal((await a.request("/api/sessions/no-such-session/control")).status, 404);
		assert.equal((await a.post("/api/sessions/no-such-session/control")).status, 404);
	});

	test("a window that signs out stops working at once and hands its tasks on", async (t) => {
		const h = await harness();
		t.after(h.close);
		const seen: Event[] = [];
		t.after(h.hub.connect(undefined, (event) => seen.push(event)));
		const workspace = await h.workspaces.open(h.home.path);
		const a = await h.client("Window A");
		const b = await h.client("Window B");
		const session = await json(await a.post(`/api/workspaces/${workspace.id}/sessions`), SessionSnapshot);
		const autonomy = `/api/sessions/${session.id}/autonomy`;
		assert.equal((await b.post(autonomy, { level: "yolo" })).status, 409);
		const ticket = async () => ((await (await a.post("/api/events/ticket")).json()) as { ticket: string }).ticket;
		const stream = await h.app.request(`http://127.0.0.1:4317/api/events?ticket=${await ticket()}`);
		assert.equal(stream.status, 200);
		const unspent = await ticket();

		assert.equal((await a.post("/api/auth/revoke")).status, 200);
		// The open stream ends from the server's side rather than carrying events to a signed-out window.
		const reader = stream.body?.getReader();
		assert.ok(reader);
		t.after(() => reader.cancel());
		const ended = (async () => {
			for (;;) if ((await reader.read()).done) return true;
		})();
		assert.equal(await Promise.race([ended, setTimeout(5_000, false)]), true, "the revoked client's stream stayed open");
		assert.equal((await a.request("/api/meta")).status, 401);
		for (const path of ["/api/auth/rotate", "/api/auth/revoke", "/api/events/ticket"])
			assert.equal((await a.post(path)).status, 401, path);
		assert.equal((await h.app.request(`http://127.0.0.1:4317/api/events?ticket=${unspent}`)).status, 401);
		// Its task is free at once, and the viewer is told so instead of waiting out the holder's presence.
		const released = seen.filter((event) => event.type === "session.control").at(-1);
		assert.ok(released?.type === "session.control");
		assert.deepEqual(released.payload, {
			resource: session.id,
			controller: null,
			previous: { clientId: a.clientId, label: "Window A" },
		});
		assert.equal((await b.post(autonomy, { level: "yolo" })).status, 200);
		assert.equal((await b.request("/api/meta")).status, 200);
	});

	test("a holder that went away is claimed by the next window to act, never by one that only opened it", () => {
		let now = 1_000_000;
		const clients = new ClientRegistry(() => now);
		const events: Event[] = [];
		const hub = new EventHub();
		hub.connect(undefined, (event) => events.push(event));
		const controls = new SessionControls(clients, hub);
		const a = clients.open("Window A");
		const b = clients.open("Window B");
		controls.admit("s1", a.clientId);
		assert.throws(() => controls.admit("s1", b.clientId), /Window A controls this session/);
		controls.claimIfFree("s1", b.clientId);
		assert.equal(controls.controller("s1")?.clientId, a.clientId);
		// A's tab keeps its stream open, so it stays present however long it is idle.
		const record = clients.authenticate(a.credential);
		assert.ok(record);
		const release = clients.stream(record);
		now += PRESENCE_MS * 4;
		clients.authenticate(b.credential);
		assert.throws(() => controls.admit("s1", b.clientId));
		// The tab closes: once its presence lapses, the next request claims the session.
		release();
		now += PRESENCE_MS;
		clients.authenticate(b.credential);
		assert.equal(controls.controller("s1"), null);
		controls.admit("s1", b.clientId);
		assert.equal(controls.controller("s1")?.clientId, b.clientId);
		const claimed = events.filter((event) => event.type === "session.control").at(-1);
		assert.ok(claimed?.type === "session.control");
		// A holder that went away is not told it lost anything.
		assert.deepEqual(claimed.payload, {
			resource: "s1",
			controller: { clientId: b.clientId, label: "Window B" },
			previous: null,
		});
		// Acting again as the holder publishes nothing new.
		const count = events.length;
		controls.admit("s1", b.clientId);
		assert.equal(events.length, count);
	});

	test("an unconfirmed stop keeps the session, and a second stop forces the turn and parks the task", {
		timeout: 20000,
	}, async (t) => {
		const h = await harness({}, { lanes: false });
		// The agent never answers `session/cancel`; a short injected wait stands in for the ten-second one.
		const supervisor = new Supervisor(
			h.workspaces,
			new AppFiles(join(h.home.path, "stop-state")),
			h.hub,
			{
				...h.home.env,
				PANCODE_WEB_CLI: fileURLToPath(new URL("./fixtures/acp-fixture-child.mjs", import.meta.url)),
				PANCODE_WEB_FIXTURE_SCENARIO: "cancel-unanswered",
				PANCODE_WEB_FIXTURE_LOG: join(h.home.path, "stop.jsonl"),
				// The fixture looks for its own row in the children file of this supervisor's state directory.
				PANCODE_STATE_DIR: join(h.home.path, "stop-state"),
			},
			4,
			undefined,
			undefined,
			undefined,
			50,
		);
		t.after(async () => {
			await supervisor.shutdown();
			await h.close();
		});
		const workspace = await h.workspaces.open(h.home.path),
			session = await supervisor.open(workspace.id);
		const { turnId } = supervisor.startTurn(session.id, "Work until stopped");
		await assert.rejects(supervisor.cancel(session.id, turnId), (error: unknown) => {
			const problem = (error as { problem?: Problem }).problem;
			return (
				problem?.code === "upstream_acp" &&
				problem.detail ===
					"PanCode has not confirmed the stop yet. The turn may still end on its own; ask again to force it."
			);
		});
		assert.equal(supervisor.get(session.id).state, "open");
		assert.equal(supervisor.get(session.id).turns.at(-1)?.status, "running");
		await supervisor.cancel(session.id, turnId);
		const snapshot = supervisor.get(session.id),
			turn = snapshot.turns.at(-1);
		assert.equal(turn?.status, "failed");
		assert.equal(turn?.problem?.detail, "The turn was stopped by force because PanCode did not confirm the stop.");
		assert.equal(snapshot.state, "parked");
	});
});

describe("session-overview", () => {
	function snapshot(state: SessionSnapshot["state"]): SessionSnapshot {
		return {
			id: "session-1",
			workspaceId: "workspace-1",
			state,
			revision: 3,
			timeline: [],
			timelineTruncated: false,
			turns: [],
			recoveredOrphan: false,
			label: null,
			permissions: [],
			fleet: [],
			health: [],
		};
	}

	test("the live worker set names each run the engine still holds, with its agent, and drops it when it settles", () => {
		const workers = new SessionWorkers();
		workers.observe({ type: "fleet.enqueued", payload: { runId: "r1", agentId: "scout", host: null } });
		assert.deepEqual(workers.summary().runs, [{ runId: "r1", agentId: "scout", state: "queued", host: null }]);
		workers.observe({ type: "fleet.started", payload: { runId: "r1", agentId: "scout" } });
		assert.deepEqual(workers.summary().runs, [{ runId: "r1", agentId: "scout", state: "active", host: null }]);
		workers.observe({ type: "fleet.completed", payload: { runId: "r1", agentId: "scout", outcome: "succeeded" } });
		assert.deepEqual(workers.summary().runs, []);
		// A straggling progress or start frame for the ended run does not list it as live again.
		workers.observe({ type: "fleet.progress", payload: { runId: "r1", agentId: "scout", progressCount: 3 } });
		workers.observe({ type: "fleet.started", payload: { runId: "r1", agentId: "scout" } });
		assert.deepEqual(workers.summary().runs, []);
		assert.equal(workers.hasWork, false);
	});

	test("an active run is listed before a queued one, and a run that never named its agent says so", () => {
		const workers = new SessionWorkers();
		workers.observe({ type: "fleet.enqueued", payload: { runId: "waiting", host: "node-a" } });
		workers.observe({ type: "fleet.started", payload: { runId: "working", agentId: "builder" } });
		assert.deepEqual(workers.summary().runs, [
			{ runId: "working", agentId: "builder", state: "active", host: null },
			{ runId: "waiting", agentId: null, state: "queued", host: "node-a" },
		]);
	});

	test("the overview carries the held session's live runs and none for a session no agent holds", () => {
		const workers = new SessionWorkers();
		workers.observe({ type: "fleet.started", payload: { runId: "r1", agentId: "scout" } });
		const open = projectSessionOverview(snapshot("open"), 0, undefined, workers.summary());
		assert.ok(Value.Check(SessionOverviewItem, open));
		assert.deepEqual(open.runs, [{ runId: "r1", agentId: "scout", state: "active", host: null }]);
		assert.equal(open.activeWorkers, 1);
		const parked = projectSessionOverview(snapshot("parked"), 0, undefined, workers.summary());
		assert.ok(Value.Check(SessionOverviewItem, parked));
		assert.deepEqual(parked.runs, []);
		assert.deepEqual(projectSessionOverview(snapshot("open")).runs, []);
	});

	test("a task waiting on the operator's answer counts as active work beside approvals", () => {
		const work = activeWork(
			(["question", "approval", "working", "queued", "ready"] as const).map((activity) => ({ activity })),
		);
		assert.deepEqual(
			work.items.map((item) => item.state),
			["question", "approval", "working", "waiting"],
		);
		assert.deepEqual([work.working, work.queued, work.approval], [1, 1, 1]);
	});
});
