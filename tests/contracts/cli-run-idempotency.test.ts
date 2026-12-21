// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** `run --idempotency-key` through the built CLI, against a provider that counts what it is asked (#106). */
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isAnswerDelivered } from "@pancode/sdk/run-result";
import { processIsZombie } from "../../src/core/process-identity.js";
import { runCli } from "../harness/headless-run.js";
import { closeServer, readRequestBody } from "../harness/openai-compat-fixture.js";
import { makeScratchHome } from "../harness/scratch-env.js";

const CLI = fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url));
const home = makeScratchHome("pancode-run-keyed-", { writeSettings: false });
const workspace = join(home.dir, "repo");
const store = join(realpathSync(home.dir), "state", "keyed-runs");
const env = { ...process.env, ...home.env, NODE_ENV: "test", NO_COLOR: "1", PANCODE_TEST_OPENAI_KEY: "fixture-key" };

/** Every completion asked for, as the task word its prompt carries, and the gates that hold a task's answers. */
const asked: string[] = [];
const gates = new Map<string, Promise<void>>();
const count = (task: string): number => asked.filter((entry) => entry === task).length;

function hold(task: string): () => void {
	let release!: () => void;
	gates.set(task, new Promise<void>((resolve) => (release = resolve)));
	return release;
}

const provider = createServer(async (req, res) => {
	if (req.method !== "POST") {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ object: "list", data: [{ id: "mock-model" }] }));
		return;
	}
	const body = await readRequestBody(req);
	// The prompt can mention the workspace's other sessions, and the task itself comes last.
	const task = [...body.matchAll(/do (task-[a-z-]+)/gu)].at(-1)?.[1] ?? "";
	asked.push(task);
	await gates.get(task);
	const callsTool = task === "task-tool" && !body.includes('"role":"tool"');
	const delta = callsTool
		? {
				tool_calls: [
					{ index: 0, id: "call-1", type: "function", function: { name: "read", arguments: '{"path":"notes.txt"}' } },
				],
			}
		: { content: `answer to ${task}` };
	res.writeHead(200, { "content-type": "text/event-stream" });
	for (const [part, finish] of [
		[delta, null],
		[{}, callsTool ? "tool_calls" : "stop"],
	] as const)
		res.write(
			`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "mock-model", choices: [{ index: 0, delta: part, finish_reason: finish }] })}\n\n`,
		);
	res.end("data: [DONE]\n\n");
});

const args = (key: string, task: string, ...flags: string[]): string[] => [
	...["--no-context-files", "--no-skills", "--no-mcp", "run", "--output-format", "json", "--no-delegate"],
	...["--max-requests", "3", "--idempotency-key", key, ...flags, `do ${task}`],
];
const start = (key: string, task: string, ...flags: string[]) =>
	runCli(args(key, task, ...flags), { env, cwd: workspace });
const lookup = (flag: string, value: string) => runCli(["run", flag, value], { env, cwd: workspace });

/** A start whose pipes the test closes itself; `parent` is a command line that runs it instead of this process. */
function launch(key: string, task: string, parent: string[] = []): ChildProcess {
	const [command = "", ...rest] = [...parent, process.execPath, CLI, ...args(key, task)];
	return spawn(command, rest, {
		cwd: workspace,
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
}

function acceptance(stderr: string): { handle: string; repeated: boolean } {
	const line = stderr.split("\n").find((entry) => entry.startsWith('{"type":"run_accepted"'));
	ok(line !== undefined, `no run_accepted line in: ${stderr}`);
	return JSON.parse(line) as { handle: string; repeated: boolean };
}

async function acceptedHandle(child: ChildProcess): Promise<string> {
	let stderr = "";
	for await (const chunk of child.stderr ?? []) {
		stderr += String(chunk);
		if (stderr.includes("run_accepted") && stderr.endsWith("\n")) break;
	}
	return acceptance(stderr).handle;
}

function hangUp(child: ChildProcess): void {
	child.stdout?.destroy();
	child.stderr?.destroy();
}

async function untilAsked(task: string): Promise<void> {
	while (count(task) === 0) await once(provider, "request");
}

describe("run --idempotency-key", { concurrency: 7 }, () => {
	before(async () => {
		await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
		mkdirSync(workspace, { recursive: true });
		writeFileSync(join(workspace, "notes.txt"), "a note\n");
		mkdirSync(join(home.dir, "config"), { recursive: true });
		writeFileSync(
			join(home.dir, "config", "settings.yaml"),
			[
				"version: 2",
				"connections:",
				`  - { id: fake, runtime: openai-compat, url: 'http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1', defaultModel: mock-model, auth: { apiKeyEnvVar: PANCODE_TEST_OPENAI_KEY } }`,
				"routes: { main: 'fake/mock-model:off' }",
				"integrations: { hub: { index: '' } }",
				"",
			].join("\n"),
		);
	});
	after(async () => {
		await closeServer(provider);
		home.cleanup();
	});

	test("a run that calls a tool finishes after its caller hangs up, and the key returns its result", async () => {
		const release = hold("task-tool");
		const child = launch("tool", "task-tool");
		const handle = await acceptedHandle(child);
		await untilAsked("task-tool");
		hangUp(child);

		const running = await start("tool", "task-tool");
		strictEqual(running.code, 75, running.stderr);
		deepStrictEqual(acceptance(running.stderr), { ...acceptance(running.stderr), handle, repeated: true });
		strictEqual(JSON.parse(running.stdout).state, "running");
		strictEqual((await lookup("--result", `handle:${handle}`)).code, 75);

		release();
		strictEqual((await once(child, "exit"))[0], 0);
		const result = await lookup("--result", `handle:${handle}`);
		strictEqual(result.code, 0, result.stderr);
		const runEnd = JSON.parse(result.stdout);
		strictEqual(runEnd.type, "run_end");
		strictEqual(runEnd.tools.calls, 1);
		strictEqual(isAnswerDelivered(runEnd), true);

		const spent = count("task-tool");
		ok(spent >= 2, "a tool call needs a second request, which the key does not limit");
		const again = await start("tool", "task-tool");
		strictEqual(again.code, 0);
		strictEqual(again.stdout, result.stdout);
		strictEqual(acceptance(again.stderr).handle, handle);
		strictEqual(count("task-tool"), spent);
	});

	test("a caller that hangs up before the acknowledgement gets the handle by starting again", async () => {
		const child = launch("unacknowledged", "task-unacknowledged");
		hangUp(child);
		strictEqual((await once(child, "exit"))[0], 0);
		const again = await start("unacknowledged", "task-unacknowledged");
		strictEqual(again.code, 0, again.stderr);
		strictEqual(JSON.parse(again.stdout).result.text, "answer to task-unacknowledged");
		const { handle, repeated } = acceptance(again.stderr);
		strictEqual(repeated, true);
		strictEqual((await lookup("--result", `handle:${handle}`)).stdout, again.stdout);
		strictEqual(count("task-unacknowledged"), 1);
	});

	test("simultaneous starts run once, and a different request under the key conflicts", async () => {
		const release = hold("task-pair");
		const both = Promise.all([start("pair", "task-pair"), start("pair", "task-pair")]);
		await untilAsked("task-pair");
		release();
		const [first, second] = await both;
		deepStrictEqual([acceptance(first.stderr).repeated, acceptance(second.stderr).repeated].sort(), [false, true]);
		const { handle } = acceptance(first.stderr);
		strictEqual(acceptance(second.stderr).handle, handle);
		strictEqual(count("task-pair"), 1);

		const winner = acceptance(first.stderr).repeated ? second : first;
		strictEqual((await start("pair", "task-pair")).stdout, winner.stdout, "the stored line is the line that was printed");

		const status = await lookup("--status", "key:pair");
		strictEqual(status.code, 0);
		strictEqual(JSON.parse(status.stdout).outcome, "succeeded");
		for (const conflict of [await start("pair", "task-other"), await start("pair", "task-pair", "--read-only")]) {
			strictEqual(conflict.code, 2);
			strictEqual(JSON.parse(conflict.stdout).outcomeDetail, "idempotency_conflict");
			ok(!`${conflict.stdout}${conflict.stderr}${status.stdout}`.includes(handle), "a key alone never shows the handle");
		}
		strictEqual(count("task-other"), 0);
		const secret = await lookup("--result", `handle:${handle.slice(0, 33)}${"0".repeat(32)}`);
		strictEqual(secret.code, 1);
		strictEqual(JSON.parse(secret.stdout).state, "not_found");
		strictEqual((await lookup("--result", "key:pair")).code, 2);
	});

	test("a stopped run and one whose process died are reported and never run again", async (t) => {
		hold("task-stopped");
		hold("task-died");
		const stopped = launch("stopped", "task-stopped");
		// Where /proc can tell, the dead run stays a zombie: its parent becomes a sleep that never reaps it.
		const unreaped = process.platform === "linux";
		const died = launch("died", "task-died", unreaped ? ["sh", "-c", '"$@" & exec sleep 300', "sh"] : []);
		t.after(() => died.kill("SIGKILL"));
		const diedHandle = await acceptedHandle(died);
		await Promise.all([untilAsked("task-stopped"), untilAsked("task-died")]);
		stopped.kill("SIGTERM");
		const claim = readFileSync(join(store, `${diedHandle.slice(0, 32)}.json`), "utf8");
		const { pid } = (JSON.parse(claim) as { owner: { pid: number } }).owner;
		process.kill(pid, "SIGKILL");
		if (unreaped) while (!processIsZombie(pid)) await sleep(20);
		await Promise.all([once(stopped, "exit"), unreaped ? undefined : once(died, "exit")]);

		const stoppedAgain = await start("stopped", "task-stopped");
		strictEqual(stoppedAgain.code, 143, stoppedAgain.stderr);
		strictEqual(JSON.parse(stoppedAgain.stdout).outcome, "canceled");

		const diedAgain = await start("died", "task-died");
		strictEqual(diedAgain.code, 1);
		strictEqual(JSON.parse(diedAgain.stdout).state, "died");
		strictEqual((await lookup("--result", `handle:${diedHandle}`)).stdout, diedAgain.stdout);
		strictEqual(count("task-stopped"), 1);
		strictEqual(count("task-died"), 1);
	});

	test("a timed-out run is reported as timed out and never run again", async () => {
		hold("task-timeout");
		const timedOut = await start("timeout", "task-timeout", "--timeout", "8s");
		strictEqual(timedOut.code, 124, timedOut.stderr);
		const again = await start("timeout", "task-timeout", "--timeout", "8s");
		strictEqual(again.code, 124);
		strictEqual(again.stdout, timedOut.stdout);
		strictEqual(JSON.parse(again.stdout).outcome, "timed_out");
		strictEqual(acceptance(again.stderr).repeated, true);
	});

	test("past its retention a key is forgotten and starts a new run", async () => {
		const first = await start("forgotten", "task-forgotten", "--idempotency-ttl", "1ms");
		strictEqual(first.code, 0, first.stderr);
		strictEqual((await lookup("--status", "key:forgotten")).code, 1);
		const second = await start("forgotten", "task-forgotten");
		strictEqual(acceptance(second.stderr).repeated, false);
		strictEqual(count("task-forgotten"), 2);
		strictEqual((await lookup("--result", `handle:${acceptance(first.stderr).handle}`)).code, 1);
	});

	test("a lookup creates nothing, the files are owner-only, and misuse is refused", async () => {
		const empty = makeScratchHome("pancode-run-keyed-empty-", { writeSettings: false });
		try {
			const missing = await runCli(["run", "--status", "key:nothing"], { env: { ...env, ...empty.env }, cwd: workspace });
			strictEqual(missing.code, 1);
			strictEqual(JSON.parse(missing.stdout).state, "not_found");
			deepStrictEqual(readdirSync(empty.dir), []);
		} finally {
			empty.cleanup();
		}
		const text = await runCli(["run", "--idempotency-key", "text", "do task-text"], { env, cwd: workspace });
		strictEqual(text.code, 2);
		match(text.stderr, /--output-format json/u);

		mkdirSync(store, { recursive: true, mode: 0o700 });
		const damaged = ['{"handle":', "null"].map((text, index) => {
			const file = join(store, `${createHash("sha256").update(`damaged-${index}`).digest("hex").slice(0, 32)}.json`);
			writeFileSync(file, text, { mode: 0o600 });
			return { key: `damaged-${index}`, file, text };
		});
		strictEqual((await start("modes", "task-modes")).code, 0, "another key's damaged claim stops nothing");
		for (const { key, file, text } of damaged) {
			const refused = await start(key, "task-damaged");
			strictEqual(refused.code, 2, refused.stderr);
			ok(refused.stderr.includes(file), refused.stderr);
			strictEqual(readFileSync(file, "utf8"), text);
		}
		strictEqual(count("task-damaged"), 0);
		strictEqual(statSync(store).mode & 0o777, 0o700);
		for (const name of readdirSync(store)) {
			// Another case may be storing or claiming at this moment, so a listed temporary file can be gone.
			const stat = statSync(join(store, name), { throwIfNoEntry: false });
			if (stat !== undefined) strictEqual(stat.mode & 0o777, 0o600, name);
		}
	});
});
