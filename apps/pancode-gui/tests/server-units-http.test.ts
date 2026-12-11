// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import assert, { deepEqual, equal } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Value } from "typebox/value";
import { previewView } from "../client/chat/file-preview-model.js";
import { readGateway } from "../client/chat/gateway-model.js";
import { presentTool, type ToolPresentation } from "../client/chat/tool-presentation.js";
import type { Event } from "../contracts/events.js";
import { Accepted } from "../contracts/operations.js";
import {
	ResearchCampaign,
	ResearchCampaigns,
	ResearchCliList,
	ResearchReport,
	type ResearchStartRequest,
} from "../contracts/research.js";
import { routes } from "../contracts/routes.js";
import { encodeMeter, SessionBuffer } from "../contracts/session-projection.js";
import { type SessionDelta, SessionDeltas } from "../contracts/sessions.js";
import { type CliCommand, commandPlan } from "../server/cli-commands.js";
import { CliCanceled, CliRunner } from "../server/services/cli-runner.js";
import { PREVIEW_MAX_BYTES, readFilePreview, withheldPath } from "../server/services/file-preview.js";
import { AppProblem } from "../server/services/problem.js";
import { SetupService } from "../server/services/setup.js";
import { harness, json, terminal } from "./harness/app.js";
import { scratchHome } from "./harness/scratch-home.js";

describe("acp-tolerance", () => {
	/**
	 * Forward compatibility and resilience.
	 *
	 * An unrecognized kind is a newer engine talking to an older app: the frame is
	 * logged and dropped, and the turn it arrived in still settles. A malformed
	 * frame of a kind this app DOES handle is skipped too, but the task is told
	 * once, because continuing past it must not be silent. An engine process that
	 * ends on its own parks the task so it resumes from the saved session.
	 */
	async function until(check: () => boolean) {
		for (let index = 0; index < 6000; index += 1) {
			if (check()) return;
			await setTimeout(10);
		}
		throw new Error("The session never settled.");
	}

	test("an unrecognized sessionUpdate kind is dropped, and the turn it arrived in still completes", {
		timeout: 15000,
	}, async (t) => {
		const h = await harness({}, { scenario: "tool", lanes: false });
		t.after(h.close);
		const workspace = await h.workspaces.open(h.home.path),
			session = await h.supervisor.open(workspace.id);
		h.supervisor.startTurn(session.id, "Read the fixture");
		await until(() => h.supervisor.get(session.id).turns.at(-1)?.status !== "running");
		const snapshot = h.supervisor.get(session.id),
			turn = snapshot.turns.at(-1);
		// The child sent `future_unknown_kind` between the thought and the tool call.
		assert.equal(turn?.status, "succeeded");
		assert.equal(turn?.stopReason, "end_turn");
		assert.equal(turn?.problem, null);
		assert.equal(snapshot.state, "open");
		// Dropped means dropped: no phantom row, and the frames on either side of it
		// still projected, so the drop did not cost the turn any real content.
		const read = snapshot.timeline.find((item) => item.kind === "tool" && item.toolCallId === "read-1");
		// The frame's `name` is the tool's identity; the title is display words and the updates keep both.
		assert.equal(read?.toolName, "read");
		assert.equal(read?.title, "Read README");
		assert.deepEqual(
			snapshot.timeline.filter((item) => item.turnId === turn?.id).map((item) => item.kind),
			["user", "thought", "tool", "text"],
		);
		assert.equal(
			snapshot.timeline
				.filter((item) => item.kind === "text")
				.map((item) => item.text)
				.join(""),
			"Hello from PanCode.",
		);
		// The session survived, so it still takes a second turn on the same child.
		h.supervisor.startTurn(session.id, "Again");
		await until(() => h.supervisor.get(session.id).turns.length === 2);
		await until(() => h.supervisor.get(session.id).turns.at(-1)?.status !== "running");
		assert.equal(h.supervisor.get(session.id).turns.at(-1)?.status, "succeeded");
	});

	test("a malformed frame of a kind this app does handle is skipped, the turn completes and the task is told", {
		timeout: 15000,
	}, async (t) => {
		const h = await harness({}, { scenario: "malformed-update", lanes: false });
		t.after(h.close);
		const workspace = await h.workspaces.open(h.home.path),
			session = await h.supervisor.open(workspace.id);
		h.supervisor.startTurn(session.id, "Read the fixture");
		await until(() => h.supervisor.get(session.id).turns.at(-1)?.status !== "running");
		const snapshot = h.supervisor.get(session.id);
		assert.equal(snapshot.turns.at(-1)?.status, "succeeded");
		assert.equal(snapshot.state, "open");
		assert.deepEqual(
			snapshot.telemetry?.notices?.filter((notice) => notice.startsWith("PanCode sent an update")),
			["PanCode sent an update this window could not read; it was skipped. (non-text chunk)"],
		);
	});

	test("an engine process that ends on its own fails the turn, parks the task and says so", {
		timeout: 15000,
	}, async (t) => {
		const h = await harness({}, { scenario: "crash", lanes: false });
		t.after(h.close);
		const workspace = await h.workspaces.open(h.home.path),
			session = await h.supervisor.open(workspace.id);
		h.supervisor.startTurn(session.id, "Read the fixture");
		await until(() => h.supervisor.get(session.id).state === "parked");
		const snapshot = h.supervisor.get(session.id),
			turn = snapshot.turns.at(-1);
		assert.equal(turn?.status, "failed");
		assert.equal(turn?.problem?.detail, "The PanCode engine process for this session ended unexpectedly.");
		assert.ok(snapshot.telemetry?.notices?.some((notice) => notice.startsWith("The engine process ended unexpectedly.")));
	});

	test("a content-less running tool update keeps the last partial output", { timeout: 15000 }, async (t) => {
		const h = await harness({}, { scenario: "tool-progress-no-content", lanes: false });
		t.after(h.close);
		const workspace = await h.workspaces.open(h.home.path);
		const session = await h.supervisor.open(workspace.id);
		const partials: Array<string | undefined> = [];
		t.after(
			h.hub.connect(undefined, (event) => {
				if (event.type !== "turn.tool") return;
				const item = event.payload.item;
				if (item.status === "in_progress") partials.push(item.partialOutput);
			}),
		);
		h.supervisor.startTurn(session.id, "Read the fixture");
		await until(() => h.supervisor.get(session.id).turns.at(-1)?.status !== "running");
		assert.deepEqual(partials.slice(-2), ["partial output", "partial output"]);
	});

	test("a tool result's images land on item.images, bounded and allow-listed, and their bytes stay out of rawOutput", {
		timeout: 15000,
	}, async (t) => {
		const h = await harness({}, { scenario: "tool-images", lanes: false });
		t.after(h.close);
		const workspace = await h.workspaces.open(h.home.path);
		const session = await h.supervisor.open(workspace.id);
		h.supervisor.startTurn(session.id, "Take a screenshot");
		await until(() => h.supervisor.get(session.id).turns.at(-1)?.status !== "running");
		const tools = h.supervisor.get(session.id).timeline.filter((item) => item.kind === "tool");
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
		const content = tools.find((item) => item.toolCallId === "shot-1");
		// The SVG, the oversize block and the non-base64 one are dropped; only a local file link is kept.
		assert.deepEqual(content?.images, [{ mimeType: "image/png", data: png }]);
		assert.deepEqual(content?.imageLinks, [{ path: "/work/shots/shot.png", name: "shot.png" }]);
		// Without the strip the megabyte block would turn the record into a 32 KiB snippet.
		assert.equal(content?.rawOutput?.truncated, undefined);
		const blocks = content?.rawOutput?.content as Array<{ content: unknown }>;
		assert.deepEqual(
			blocks.slice(1, 5).map((block) => block.content),
			["image/png", "image/svg+xml", "image/png", "image/jpeg"].map((mimeType) => ({
				type: "image",
				mimeType,
				omitted: true,
			})),
		);
		const result = tools.find((item) => item.toolCallId === "shot-2");
		assert.deepEqual(result?.images, [{ mimeType: "image/webp", data: png }]);
		assert.equal(result?.imageLinks, undefined);
		assert.deepEqual(result?.rawOutput, {
			result: {
				content: [
					{ type: "text", text: "captured" },
					{ type: "image", mimeType: "image/webp", omitted: true },
				],
			},
			isError: false,
		});
		assert.ok(!JSON.stringify(tools.map((item) => item.rawOutput)).includes(png));
	});
});

describe("cli-runner", () => {
	const fixture = fileURLToPath(new URL("./fixtures/cli-command-child.mjs", import.meta.url));

	test("setup shutdown waits for starting children and refuses subsequent starts", async () => {
		const h = await scratchHome();
		const setup = new SetupService(
			{
				call: async () => {
					throw new Error("shutdown does not read settings");
				},
			},
			{
				...h.env,
				PANCODE_WEB_CLI: fixture,
				PANCODE_WEB_COMMAND_SCENARIO: "slow",
			},
		);
		let settled = false;
		const pending = setup.start({}, "first").finally(() => {
			settled = true;
		});
		const rejected = assert.rejects(pending, /stopping/);
		try {
			await setup.close();
			assert.equal(settled, true);
			await rejected;
			assert.equal(setup.busy, false);
			await assert.rejects(setup.start({}, "second"), /stopping/);
		} finally {
			await pending.catch(() => {});
			await setup.close();
			await h.close();
		}
	});

	test("CLI runner: closed command table, exact argv, canonical cwd and prose outcomes", async () => {
		for (const input of [
			[],
			["connections", "--json"],
			{ kind: "shell", text: "echo hi" },
			{ kind: "routing.models", extra: "--online" },
			{ kind: "connections.use", id: "--help" },
			{ kind: "connections.remove", id: "a;echo bad" },
			{ kind: "trust.approve", surface: "settings", hash: "a".repeat(63) },
			{ kind: "trust.preview", surface: "../x" },
			{ kind: "memory.decide", id: "--help", decision: "approve" },
		])
			assert.throws(() => commandPlan(input), AppProblem);
		assert.deepEqual(commandPlan({ kind: "trust.preview", surface: "settings" }), {
			argv: ["config", "trust", "settings", "--json"],
			output: "json",
		});
		assert.deepEqual(commandPlan({ kind: "trust.approve", surface: "settings", hash: "a".repeat(64) }), {
			argv: ["config", "trust", "settings", "--hash", "a".repeat(64)],
			output: "exit",
		});
		const h = await scratchHome(),
			log = join(h.path, "commands.jsonl");
		const runner = new CliRunner({ ...h.env, PANCODE_WEB_CLI: fixture, PANCODE_WEB_COMMAND_LOG: log });
		try {
			const commands: { command: CliCommand; argv: string[] }[] = [
				{ command: { kind: "connections.use", id: "local-1" }, argv: ["connections", "use", "local-1"] },
				{ command: { kind: "connections.remove", id: "local-1" }, argv: ["connections", "remove", "local-1"] },
				{ command: { kind: "routing.models" }, argv: ["models", "--json", "--offline"] },
				{ command: { kind: "memory.list" }, argv: ["memory", "list", "--json"] },
				{
					command: { kind: "memory.decide", id: "mem-0123456789abcdef", decision: "reject" },
					argv: ["memory", "reject", "mem-0123456789abcdef"],
				},
			];
			for (const { command, argv } of commands) {
				const value = await runner.run(command, h.path);
				assert.deepEqual(value, commandPlan(command).output === "json" ? { argv } : { exitCode: 0 });
			}
			const records = (await readFile(log, "utf8"))
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			assert.deepEqual(
				records.map((row) => row.argv),
				commands.map((row) => row.argv),
			);
			assert.ok(records.every((row) => row.cwd === h.path));
			await assert.rejects(runner.run({ kind: "routing.models" }, "."), AppProblem);
		} finally {
			await runner.close();
			await h.close();
		}
	});

	test("CLI runner: output/time bounds, strict decoding and sanitized exit errors", async () => {
		const h = await scratchHome();
		try {
			for (const scenario of ["stdout-limit", "stderr-limit", "utf8", "json", "fail", "ignore-term"]) {
				const runner = new CliRunner(
					{ ...h.env, PANCODE_WEB_CLI: fixture, PANCODE_WEB_COMMAND_SCENARIO: scenario },
					scenario === "ignore-term" ? 150 : 10_000,
				);
				try {
					await assert.rejects(runner.run({ kind: "routing.models" }, h.path), (error) => {
						assert.ok(error instanceof AppProblem);
						assert.equal(error.problem.code, "operation_failed");
						assert.ok(!JSON.stringify(error.problem).includes("fixture-private-stderr-content"));
						if (scenario === "fail") assert.match(error.problem.detail, /exit code 7/);
						return true;
					});
				} finally {
					await runner.close();
				}
			}
		} finally {
			await h.close();
		}
	});

	test("CLI runner: cancellation observes SIGTERM, reaps the child, and closes admitted jobs", async () => {
		const h = await scratchHome(),
			log = join(h.path, "commands.jsonl");
		const runner = new CliRunner({
			...h.env,
			PANCODE_WEB_CLI: fixture,
			PANCODE_WEB_COMMAND_LOG: log,
			PANCODE_WEB_COMMAND_SCENARIO: "slow",
		});
		try {
			const controller = new AbortController();
			const pending = runner.run({ kind: "routing.models" }, h.path, controller.signal);
			const rejected = assert.rejects(pending, CliCanceled);
			let pid = 0;
			for (let i = 0; i < 6000; i++) {
				const line = await readFile(log, "utf8").catch(() => "");
				if (line) {
					pid = JSON.parse(line.split("\n")[0] ?? "{}").pid;
					break;
				}
				await setTimeout(10);
			}
			assert.ok(pid);
			controller.abort();
			await rejected;
			assert.ok((await readFile(log, "utf8")).includes("SIGTERM"));
			assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
			const jobs = Array.from({ length: 4 }, () => runner.run({ kind: "routing.models" }, h.path));
			const results = Promise.allSettled(jobs);
			await assert.rejects(runner.run({ kind: "routing.models" }, h.path), /too many commands or is stopping/);
			await runner.close();
			assert.ok((await results).every((row) => row.status === "rejected"));
			assert.equal(runner.activeCount, 0);
		} finally {
			await runner.close();
			await h.close();
		}
	});

	test("usage bridge admits only canonical cwd arguments and rejects malformed JSON", async () => {
		const h = await scratchHome();
		const runner = new CliRunner({
			...h.env,
			PANCODE_WEB_CLI: fixture,
			PANCODE_WEB_COMMAND_SCENARIO: "json",
		});
		try {
			assert.throws(() => commandPlan({ kind: "usage.report", repo: "/foreign" }, h.path), AppProblem);
			assert.equal(commandPlan({ kind: "usage.report" }, h.path).output, "json");
			assert.deepEqual(commandPlan({ kind: "usage.report" }, h.path).argv, [
				"usage",
				"report",
				"--repo",
				h.path,
				"--days",
				"30",
				"--json",
			]);
			await assert.rejects(runner.run({ kind: "usage.report" }, h.path), /invalid UTF-8 or JSON/);
			assert.equal(runner.activeCount, 0);
		} finally {
			await runner.close();
			await h.close();
		}
	});
});

describe("file-preview", () => {
	async function workspace() {
		const base = await mkdtemp(join(tmpdir(), "file-preview-"));
		const root = join(base, "root");
		await mkdir(join(root, "src", ".terraform"), { recursive: true });
		await writeFile(join(root, "src", "a.ts"), "one\ntwo\n");
		await writeFile(join(root, ".env"), "TOKEN=x\n");
		await mkdir(join(root, ".aws"));
		await writeFile(join(root, ".aws", "credentials"), "[default]\n");
		await writeFile(join(root, "src", "server.pem"), "key\n");
		await writeFile(join(root, "src", ".terraform", "state"), "s\n");
		await writeFile(join(root, "blob.bin"), Buffer.from([1, 0, 2]));
		await writeFile(join(base, "outside.txt"), "private\n");
		await symlink(join(base, "outside.txt"), join(root, "escape.txt"));
		await symlink(join(root, ".env"), join(root, "innocent.txt"));
		return { base, root, close: () => rm(base, { recursive: true, force: true }) };
	}

	test("a preview reads workspace text and refuses traversal, secrets, links out and binaries", async (t) => {
		const w = await workspace();
		t.after(w.close);
		assert.deepEqual(await readFilePreview(w.root, "src/a.ts"), {
			status: "text",
			path: "src/a.ts",
			text: "one\ntwo\n",
			size: 8,
			truncated: false,
		});
		assert.equal((await readFilePreview(w.root, "./src//a.ts")).status, "text");
		assert.equal((await readFilePreview(w.root, join(w.root, "src", "a.ts"))).status, "text");
		for (const input of ["../outside.txt", "src/../../outside.txt", "~/x", "/etc/passwd", join(w.base, "outside.txt")])
			assert.equal((await readFilePreview(w.root, input)).status, "outside", input);
		assert.equal((await readFilePreview(w.root, "escape.txt")).status, "outside");
		for (const input of [
			".env",
			"src/server.pem",
			"src/.terraform/state",
			"innocent.txt",
			".git/config",
			".aws/credentials",
		])
			assert.equal((await readFilePreview(w.root, input)).status, "withheld", input);
		assert.equal((await readFilePreview(w.root, "blob.bin")).status, "binary");
		assert.equal((await readFilePreview(w.root, "src")).status, "not-a-file");
		assert.equal((await readFilePreview(w.root, "nope.ts")).status, "missing");
		const refused = await readFilePreview(w.root, ".env");
		assert.ok(!("text" in refused));
	});

	test("a long file previews its start up to the last whole line", async (t) => {
		const w = await workspace();
		t.after(w.close);
		const line = `${"x".repeat(99)}\n`;
		await writeFile(join(w.root, "long.txt"), line.repeat(Math.ceil(PREVIEW_MAX_BYTES / line.length) + 10));
		const preview = await readFilePreview(w.root, "long.txt");
		assert.equal(preview.status, "text");
		if (preview.status !== "text") return;
		assert.equal(preview.truncated, true);
		assert.ok(preview.text.length <= PREVIEW_MAX_BYTES);
		assert.ok(preview.text.endsWith("\n"));
		assert.ok(preview.size > preview.text.length);
	});

	test("withheld names match the secret list at any depth", () => {
		assert.equal(withheldPath("a/b/.env.production"), true);
		assert.equal(withheldPath("deploy/prod-credentials.json"), true);
		assert.equal(withheldPath(".vercel/project.json"), true);
		assert.equal(withheldPath("src/env.ts"), false);
		assert.equal(withheldPath("docs/keys.md"), false);
	});

	test("the workspace file route answers a preview over HTTP", { timeout: 20000 }, async (t) => {
		const h = await harness();
		t.after(h.close);
		await writeFile(join(h.home.path, "notes.md"), "# hi\n");
		await writeFile(join(h.home.path, ".env"), "SECRET=1\n");
		const opened = await json(await h.post("/api/workspaces", { path: h.home.path }), routes.openWorkspace.response);
		const read = (path: string) =>
			h.request(`/api/workspaces/${opened.id}/file?path=${encodeURIComponent(path)}`).then((response) => {
				assert.equal(response.status, 200);
				return json(response, routes.workspaceFile.response);
			});
		assert.deepEqual(await read("notes.md"), {
			status: "text",
			path: "notes.md",
			text: "# hi\n",
			size: 5,
			truncated: false,
		});
		assert.equal((await read(".env")).status, "withheld");
		assert.equal((await read("../x")).status, "outside");
	});

	test("a preview view centres a long file on the named line and says what it leaves out", () => {
		const text = Array.from({ length: 50 }, (_, index) => `line ${index + 1}`).join("\n");
		const preview = { status: "text", path: "a.ts", text: `${text}\n`, size: 400, truncated: false } as const;
		const whole = previewView(preview, 7);
		equal(whole.lines.length, 50);
		equal(whole.focus, 7);
		deepEqual(
			whole.lines.filter((line) => line.focus).map((line) => line.text),
			["line 7"],
		);
		deepEqual(whole.notes, []);
		const windowed = previewView(preview, 40, 12);
		deepEqual([windowed.lines[0]?.number, windowed.lines.at(-1)?.number], [36, 47]);
		deepEqual(windowed.notes, ["Showing lines 36 to 47 of 50."]);
		deepEqual(previewView(preview, 49, 12).lines.at(-1)?.number, 50);
		deepEqual(previewView(preview, 80).notes, ["The file has 50 lines, so line 80 is not in it now."]);
		deepEqual(previewView({ ...preview, truncated: true, size: 9_000 }, 80).notes, [
			"Line 80 is past the first 50 lines this preview reads.",
			"The file is 9,000 bytes; the preview stops at the first 50 lines.",
		]);
	});
});

describe("gateway-acp", () => {
	async function until(check: () => boolean): Promise<void> {
		for (let index = 0; index < 6000; index++) {
			if (check()) return;
			await setTimeout(10);
		}
		throw new Error("The ACP chain fixture never settled.");
	}

	for (const scenario of ["gateway-chain", "gateway-chain-failed", "unrelated-chain"]) {
		test(`ACP normalization and presentation: ${scenario}`, { timeout: 15000 }, async (t) => {
			const h = await harness({}, { scenario });
			t.after(h.close);
			const workspace = await h.workspaces.open(h.home.path);
			const session = await h.supervisor.open(workspace.id);
			const running: ToolPresentation[] = [];
			t.after(
				h.hub.connect(undefined, (event) => {
					if (event.type === "turn.tool" && event.payload.item.status === "in_progress") {
						running.push(presentTool(event.payload.item));
					}
				}),
			);
			h.supervisor.startTurn(session.id, "Inspect the chain fixture");
			await until(() => h.supervisor.get(session.id).turns.at(-1)?.status !== "running");
			const item = h.supervisor.get(session.id).timeline.find((entry) => entry.toolCallId === "chain-1");
			assert.ok(item);
			assert.equal(item.toolKind, "other");
			assert.equal(running.length, 2, "both start and content-only progress are presented");
			const card = presentTool(item);
			if (scenario === "unrelated-chain") {
				assert.equal(readGateway(item).steps, null);
				assert.notEqual(card.body, "chain");
				for (const frame of running) assert.equal(frame.steps.length, 0);
				return;
			}
			assert.equal(item.title, "gateway chain(grep, read, ls)");
			for (const frame of running) {
				assert.equal(frame.body, "chain");
				assert.equal(frame.headline, "3 steps · grep, read, ls");
				assert.deepEqual(
					frame.steps.map((step) => step.status),
					["planned", "planned", "planned"],
				);
			}
			assert.equal(card.body, "chain");
			assert.equal(card.failed, scenario === "gateway-chain-failed");
			assert.deepEqual(
				card.steps.map((step) => [step.name, step.status]),
				[
					["grep", "done"],
					["read", scenario === "gateway-chain-failed" ? "failed" : "done"],
					["ls", scenario === "gateway-chain-failed" ? "not run" : "done"],
				],
			);
		});
	}

	test("gateway-like titles and arguments alone do not identify an unrelated tool", () => {
		for (const title of ["mcp_fixture__chain", "gateway-chain", "gateway chainish(grep)", "gatewayOther"]) {
			const reading = readGateway({
				title,
				rawInput: { op: "chain", steps: [{ id: "a", capability: "grep", args: {} }] },
			});
			assert.equal(reading.steps, null, title);
		}
		assert.equal(readGateway({ title: "gateway chain(grep)", rawInput: { op: "other", steps: [] } }).steps, null);
	});
});

describe("research-http", () => {
	const fixture = fileURLToPath(new URL("./fixtures/research-cli-child.mjs", import.meta.url));
	const captured = (name: string): unknown =>
		JSON.parse(readFileSync(new URL(`./fixtures/research/${name}.json`, import.meta.url), "utf8"));
	const request: ResearchStartRequest = {
		check: "bench",
		metric: "wall_ms",
		direction: "min",
		maxIterations: 1,
		minImprovement: 0.05,
		trials: 3,
		gates: ["correct"],
		scope: ["stats.py"],
		maxWallMinutes: 10,
		allowUnpriced: true,
		goal: "make stats.py faster",
		connection: "node-a",
		model: "node-a/qwen3.8-27b-iq4r-v4",
	};

	test("research contracts accept real CLI output and admit only a fixed start argv", () => {
		const list = captured("list");
		assert.ok(Value.Check(ResearchCliList, list), [...Value.Errors(ResearchCliList, list)][0]?.message);
		assert.ok(Value.Check(ResearchReport, captured("report")));
		for (const view of (list as { campaigns: unknown[] }).campaigns) assert.ok(Value.Check(ResearchCampaign, view));
		assert.ok(!Value.Check(ResearchCampaign, { ...(list as { campaigns: object[] }).campaigns[0], extra: true }));
		assert.deepEqual(commandPlan({ kind: "research.start", request }).argv, [
			"research",
			"start",
			"--json",
			"--check",
			"bench",
			"--metric",
			"wall_ms",
			"--direction",
			"min",
			"--max-iterations",
			"1",
			"--min-improvement",
			"0.05",
			"--trials",
			"3",
			"--gate",
			"correct",
			"--scope",
			"stats.py",
			"--max-wall-minutes",
			"10",
			"--allow-unpriced",
			"--goal",
			"make stats.py faster",
			"--connection",
			"node-a",
			"--model",
			"node-a/qwen3.8-27b-iq4r-v4",
		]);
		for (const bad of [
			{ ...request, goal: "--help" },
			{ ...request, goal: "-x" },
			{ ...request, goal: "two\nlines" },
			{ ...request, scope: ["--keep"] },
			{ ...request, gates: ["a;b"] },
			{ ...request, autonomy: "yolo" },
			{ ...request, keep: true },
			{ ...request, direction: "up" },
			{ ...request, maxIterations: 0 },
			{ ...request, trials: 1 },
		])
			assert.throws(() => commandPlan({ kind: "research.start", request: bad }), AppProblem);
		assert.throws(() => commandPlan({ kind: "research.status", id: "--json" }), AppProblem);
		assert.deepEqual(commandPlan({ kind: "research.report", id: "r20261108-123902-22f8" }).argv, [
			"research",
			"report",
			"r20261108-123902-22f8",
			"--json",
		]);
	});

	test("research routes list, read and regrade campaigns, and run a start as a cancellable operation", async () => {
		const logs = await mkdtemp(join(tmpdir(), "pancode-research-cli-"));
		const log = join(logs, "commands.jsonl");
		const h = await harness({}, { env: { PANCODE_WEB_CLI: fixture, PANCODE_WEB_COMMAND_LOG: log } });
		try {
			const workspace = await h.workspaces.open(h.home.path);
			const base = `/api/workspaces/${workspace.id}/research/campaigns`;
			const list = await json(await h.request(base), ResearchCampaigns);
			assert.deepEqual(
				list.campaigns.map((row) => row.id),
				["r20261108-123902-22f8", "r20261108-123812-bacf", "r20261108-120921-31df", "r20261108-120739-d20d"],
			);
			assert.deepEqual(list.campaigns[0], {
				id: "r20261108-123902-22f8",
				createdAt: "2026-11-08T12:39:02.939Z",
				state: "stopped",
				objective: { check: "bench", metric: "wall_ms", direction: "min" },
				stop: "stopped",
				iterations: 2,
				ratchets: 1,
			});
			const view = await json(await h.request(`${base}/r20261108-123902-22f8`), ResearchCampaign);
			assert.equal(view.iterations[0]?.outcome, "ratcheted");
			assert.deepEqual(view.display?.costs, ["unknown", "unknown"]);
			assert.match(view.display?.spend ?? "", /; 2 runs had unknown spend$/);
			assert.equal((await h.request(`${base}/r20990101-000000-0000`)).status, 404);
			assert.equal((await h.request(`${base}/not-a-campaign`)).status, 422);
			const report = await h.request(`${base}/r20261108-123902-22f8/report`);
			assert.equal(report.status, 200);
			const regraded = await json(report, ResearchReport);
			assert.equal(regraded.agrees, false);
			assert.equal(regraded.display?.costs.length, regraded.iterations.length);

			for (const bad of [
				{ ...request, goal: "--help" },
				{ ...request, autonomy: "yolo" },
				{ ...request, scope: ["-x"] },
			])
				assert.equal((await h.post(base, bad)).status, 422);

			const doneKey = crypto.randomUUID();
			const done = await h.post(base, request, doneKey);
			assert.equal(done.status, 202);
			const doneId = (await json(done, Accepted)).operationId;
			const finished = await terminal(h.operations, doneId, 10_000);
			assert.equal(finished.status, "succeeded");
			assert.ok(finished.status === "succeeded" && "id" in finished.result);
			assert.equal(finished.result.id, "r20261108-120739-d20d");
			assert.ok(finished.progress.some((row) => row.message === "pancode research: r20261108-123902-22f8: A/A unchanged"));

			const absent = await json(await h.post(base, { ...request, goal: "pack absent" }), Accepted);
			const refused = await terminal(h.operations, absent.operationId, 10_000);
			assert.ok(refused.status === "failed");
			assert.equal(refused.problem.code, "unsupported");
			assert.match(refused.problem.detail, /pancode hub install extension:research/);

			// Replaying a settled start returns its terminal operation and must not lock the workspace again.
			assert.equal((await json(await h.post(base, request, doneKey), Accepted)).operationId, doneId);
			assert.equal((await json(await h.request(base), ResearchCampaigns)).runningOperationId, undefined);
			const waitKey = crypto.randomUUID();
			const waiting = await h.post(base, { ...request, goal: "wait for a stop" }, waitKey);
			const { operationId } = await json(waiting, Accepted);
			// One campaign per workspace: a second start conflicts until the first settles, its own replay does not.
			const second = await h.post(base, request);
			assert.equal(second.status, 409);
			assert.match(((await second.json()) as { detail: string }).detail, /already running in this workspace/);
			assert.equal(
				(await json(await h.post(base, { ...request, goal: "wait for a stop" }, waitKey), Accepted)).operationId,
				operationId,
			);
			// A page opened later learns the running operation from the list and can follow and stop it.
			assert.equal((await json(await h.request(base), ResearchCampaigns)).runningOperationId, operationId);
			for (let i = 0; i < 200 && !h.operations.get(operationId).progress.some((row) => /opened at/.test(row.message)); i++)
				await setTimeout(20);
			assert.equal((await h.post(`/api/operations/${operationId}/cancel`)).status, 200);
			assert.equal((await terminal(h.operations, operationId, 10_000)).status, "cancelled");
			assert.equal(
				(await json(await h.post(base, { ...request, goal: "wait for a stop" }, waitKey), Accepted)).operationId,
				operationId,
			);
			assert.equal((await json(await h.request(base), ResearchCampaigns)).runningOperationId, undefined);

			const closing = await json(await h.post(base, { ...request, goal: "wait for a stop" }), Accepted);
			for (
				let i = 0;
				i < 200 && !h.operations.get(closing.operationId).progress.some((row) => /opened at/.test(row.message));
				i++
			)
				await setTimeout(20);
			await h.research.close();
			assert.equal((await h.post(base, request)).status, 503);

			const records = (await readFile(log, "utf8"))
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as { kind: string; argv?: string[]; pid: number });
			const starts = records.filter((row) => row.kind === "start" && row.argv?.[1] === "start");
			assert.equal(starts.length, 4);
			assert.deepEqual(starts[0]?.argv, commandPlan({ kind: "research.start", request }).argv);
			const stopped = records.filter((row) => row.kind === "SIGTERM").map((row) => row.pid);
			assert.deepEqual(stopped, [starts[2]?.pid, starts[3]?.pid]);
			for (const pid of stopped) assert.throws(() => process.kill(pid, 0));
		} finally {
			await h.close();
			await rm(logs, { recursive: true, force: true });
		}
	});
});

describe("stream-load", () => {
	async function stream(response: Response) {
		const reader = response.body?.getReader();
		assert.ok(reader);
		let pending = "";
		const queue: Event[] = [],
			decoder = new TextDecoder();
		return {
			close: () => reader.cancel(),
			next: async (): Promise<Event> => {
				while (!queue.length) {
					const chunk = await reader.read();
					if (chunk.done) throw new Error("SSE ended before the terminal event.");
					pending += decoder.decode(chunk.value, { stream: true });
					let end = pending.indexOf("\n\n");
					while (end >= 0) {
						const frame = pending.slice(0, end);
						pending = pending.slice(end + 2);
						const data = frame.split("\n").find((line) => line.startsWith("data: "));
						if (data) queue.push(JSON.parse(data.slice(6)) as Event);
						end = pending.indexOf("\n\n");
					}
				}
				return queue.shift() as Event;
			},
		};
	}
	test("E2/E4: 1400-event turn reconnects over HTTP without lost/reordered text and keeps memory bounded", {
		timeout: 30000,
	}, async (t) => {
		const h = await harness({}, { scenario: "loop", env: { NODE_ENV: "test" } });
		t.after(h.close);
		const workspace = await h.workspaces.open(h.home.path),
			session = await h.supervisor.open(workspace.id);
		// Worker construction starts asynchronous module loading. Establish readiness
		// before measuring turn growth so CPU speed cannot move startup into the sample.
		await Promise.all([h.reads.call("runtime.info", {}), h.ops.call("runtime.info", {})]);
		const buffer = new SessionBuffer();
		buffer.snapshot(session);
		const before = process.memoryUsage();
		let peakRss = before.rss,
			peakHeap = before.heapUsed;
		const sample = globalThis.setInterval(() => {
			const current = process.memoryUsage();
			peakRss = Math.max(peakRss, current.rss);
			peakHeap = Math.max(peakHeap, current.heapUsed);
		}, 20);
		t.after(() => clearInterval(sample));
		const sequences: number[] = [],
			text: string[] = [];
		let connection = await stream(await h.request("/api/events"));
		t.after(() => connection.close());
		assert.equal((await connection.next()).type, "hello");
		const encodedBefore = encodeMeter.bytes;
		h.supervisor.startTurn(session.id, "Stream 1400 chunks");
		let reconnected = false;
		while (true) {
			const event = await connection.next();
			if (event.type === "hello") continue;
			assert.notEqual(event.type, "resync", "The mid-turn cursor must remain replayable.");
			sequences.push(event.seq);
			if (Object.hasOwn(SessionDeltas, event.type)) buffer.event(event as SessionDelta);
			if (event.type === "turn.text") text.push(event.payload.text);
			if (!reconnected && text.length === 350) {
				reconnected = true;
				await connection.close();
				await setTimeout(500);
				connection = await stream(
					await h.request("/api/events", { headers: { "Last-Event-ID": `${event.epoch}:${event.seq}` } }),
				);
			}
			if (event.type === "turn.finished") break;
		}
		assert.equal(text.length, 1400);
		assert.deepEqual(
			text,
			Array.from({ length: 1400 }, (_, index) => `${index} `),
		);
		assert.deepEqual(
			sequences,
			Array.from({ length: 1402 }, (_, index) => session.revision + index + 1),
		);
		assert.deepEqual(buffer.value, h.supervisor.get(session.id));
		assert.equal(buffer.hasGap, false);
		// Nothing was evicted: the ring still holds what opening the session published and every turn event.
		assert.equal(h.hub.size, session.revision + 1402);
		assert.ok(h.hub.byteSize < 8 * 1024 * 1024);
		// Server and client projections both run in this process. Recompute-from-scratch accounting encoded the whole
		// timeline on each of the 1,400 deltas on both sides, which is tens of megabytes; incremental accounting is linear.
		const encoded = encodeMeter.bytes - encodedBefore;
		assert.ok(encoded < 2 * 1024 * 1024, `Projection encoded ${encoded} bytes across ${text.length} deltas.`);
		const final = process.memoryUsage();
		peakRss = Math.max(peakRss, final.rss);
		peakHeap = Math.max(peakHeap, final.heapUsed);
		// Budgets are fixed before measurement: 128 MiB RSS growth / 64 MiB heap growth,
		// including resident workers, reader, and client projection after startup.
		t.diagnostic(
			`E2/E4 ${JSON.stringify({ eventCount: sequences.length, turnTextReplayable: true, ringEntries: h.hub.size, ringBytes: h.hub.byteSize, beforeRss: before.rss, peakRss, beforeHeap: before.heapUsed, peakHeap, snapshotBytes: Buffer.byteLength(JSON.stringify(buffer.value)), projectionEncodedBytes: encoded, projectionEncodeCalls: encodeMeter.calls })}`,
		);
		assert.ok(peakRss - before.rss < 128 * 1024 * 1024, `Streaming RSS grew by ${peakRss - before.rss} bytes.`);
		assert.ok(
			peakHeap - before.heapUsed < 64 * 1024 * 1024,
			`Streaming heap grew by ${peakHeap - before.heapUsed} bytes.`,
		);
	});
});
