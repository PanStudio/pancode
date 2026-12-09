// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { routes } from "../contracts/routes.js";
import { ChildrenFile } from "../server/acp/children-file.js";
import { ownerIdentity, processBirthToken } from "../server/pancode/http-shims.js";
import { childRunning } from "../server/process-policy.js";
import { WorkspaceService } from "../server/services/workspaces.js";
import { AppFiles } from "../server/state/files.js";
import { json } from "./harness/app.js";
import { processServer } from "./harness/process-server.js";
import { scratchHome } from "./harness/scratch-home.js";

/**
 * Polls server state until it holds. No clock bounds it: three server boots and a reconcile on a loaded host
 * took past the old 30 s caps, and the gate's file bound catches state that never settles.
 */
async function until(check: () => Promise<boolean>) {
	while (!(await check())) await setTimeout(50);
}
async function open(server: Awaited<ReturnType<typeof processServer>>, path: string) {
	const workspace = await json(await server.post("/api/workspaces", { path }), routes.openWorkspace.response);
	const response = await server.post(`/api/workspaces/${workspace.id}/sessions`);
	assert.equal(response.status, 200);
	return json(response, routes.newSession.response);
}

/** Registers cleanups to run in LIFO order so servers/sleepers stop before their scratch home is deleted. */
function lifoCleanup(t: TestContext) {
	const stack: Array<() => unknown> = [];
	t.after(async () => {
		for (let i = stack.length - 1; i >= 0; i--) await stack[i]?.();
	});
	return (fn: () => unknown) => {
		stack.push(fn);
	};
}

describe("kill-parent ownership and recovery", { concurrency: true }, () => {
	test("killed owner leaves its slow child alive; restart exposes unknown then closed and preserves session ledger bytes", async (t) => {
		const defer = lifoCleanup(t);
		const home = await scratchHome();
		defer(home.close);
		const state = join(home.path, "state"),
			ledger = join(state, "sessions");
		await mkdir(ledger, { recursive: true });
		const sentinel = join(ledger, "sentinel.jsonl"),
			bytes = '{"type":"sentinel","unchanged":true}\n';
		await writeFile(sentinel, bytes);
		const first = await processServer({ ...home.env, PANCODE_WEB_FIXTURE_SCENARIO: "slow" });
		defer(() => first.close("SIGKILL"));
		const session = await open(first, home.path);
		await first.post(`/api/sessions/${session.id}/turns`, { text: "Wait" });
		const files = new AppFiles(state),
			rows = (await files.read("children")) as { pid: number }[];
		const pid = rows[0]?.pid;
		assert.ok(pid);
		await first.close("SIGKILL");
		assert.equal(await childRunning(pid), true);
		const second = await processServer(home.env);
		defer(() => second.close());
		const recovering = await json(await second.request(`/api/sessions/${session.id}`), routes.session.response);
		assert.equal(recovering.state, "unknown");
		assert.equal(recovering.recoveredOrphan, true);
		await until(
			async () =>
				(await json(await second.request(`/api/sessions/${session.id}`), routes.session.response)).state === "closed",
		);
		assert.equal(await childRunning(pid), false);
		assert.deepEqual(await files.read("children"), []);
		assert.equal(await readFile(sentinel, "utf8"), bytes);
	});

	test("two live servers preserve each other's ownership and graceful shutdown removes only their own children", async (t) => {
		const defer = lifoCleanup(t);
		const home = await scratchHome();
		defer(home.close);
		const [first, second] = await Promise.all([processServer(home.env), processServer(home.env)]);
		defer(() => first.close());
		defer(() => second.close());
		await open(first, home.path);
		await open(second, home.path);
		const files = new AppFiles(join(home.path, "state")),
			rows = (await files.read("children")) as { pid: number; ownerPid: number }[];
		assert.equal(rows.length, 2);
		for (const row of rows) assert.equal(await childRunning(row.pid), true);
		const third = await processServer(home.env);
		await third.close();
		for (const row of rows) assert.equal(await childRunning(row.pid), true);
		await first.close();
		const surviving = rows.find((row) => row.ownerPid === second.pid);
		assert.ok(surviving);
		assert.equal(await childRunning(surviving.pid), true);
		assert.equal(((await files.read("children")) as unknown[]).length, 1);
		await second.close();
		assert.deepEqual(await files.read("children"), []);
	});

	test("pid reuse drops the stale row without signalling an unrelated live process", async (t) => {
		const defer = lifoCleanup(t);
		const home = await scratchHome();
		defer(home.close);
		const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
		defer(() => {
			sleeper.kill("SIGKILL");
		});
		assert.ok(sleeper.pid);
		const files = new AppFiles(join(home.path, "state"));
		const identity = ownerIdentity();
		await files.update("children", () => ({
			value: [
				{
					ownerId: "dead-server",
					ownerHost: identity.host,
					ownerPid: 999999999,
					ownerBirthToken: "old-owner",
					ownerPidNs: identity.pidNs,
					ownerBootId: identity.bootId,
					pid: sleeper.pid,
					birthToken: "different-birth-token",
					sessionId: "old-session",
					workspaceId: "old-workspace",
				},
			],
			result: undefined,
		}));
		const server = await processServer(home.env);
		defer(() => server.close());
		await until(async () => ((await files.read("children")) as unknown[]).length === 0);
		assert.equal(await childRunning(sleeper.pid), true);
	});

	test("foreign-host ownership rows are never judged dead or reaped", async (t) => {
		const home = await scratchHome();
		t.after(home.close);
		const children = new ChildrenFile(new AppFiles(join(home.path, "state")));
		const identity = ownerIdentity();
		const base = {
			ownerId: "remote-server",
			ownerPid: 999999999,
			ownerBirthToken: "old-owner",
			ownerPidNs: identity.pidNs,
			ownerBootId: identity.bootId,
			pid: process.pid,
			birthToken: "different-birth-token",
			sessionId: "remote-session",
			workspaceId: "remote-workspace",
		};
		assert.equal(children.orphan({ ...base, ownerHost: `${identity.host}.other` }), false);
		assert.equal(children.orphan({ ...base, ownerHost: identity.host }), true);
	});

	test("invalid 0.9.1 ownership rows refuse startup without signalling and name the file, pids, command and remedy", async (t) => {
		const defer = lifoCleanup(t);
		const home = await scratchHome();
		defer(home.close);
		const marker = "pancode-invalid-children-marker";
		const sleeper = spawn(process.execPath, ["-e", `/* ${marker} */ setInterval(() => {}, 1000)`], { stdio: "ignore" });
		defer(() => {
			sleeper.kill("SIGKILL");
		});
		assert.ok(sleeper.pid);
		const state = join(home.path, "state");
		const guiDir = join(state, "gui");
		await mkdir(guiDir, { recursive: true });
		const childrenPath = join(await realpath(guiDir), "children.json");
		await writeFile(
			childrenPath,
			JSON.stringify([
				{
					ownerId: "legacy-server",
					ownerPid: 999999999,
					ownerBirthToken: "old-owner",
					pid: sleeper.pid,
					birthToken: processBirthToken(sleeper.pid),
					sessionId: "legacy-session",
					workspaceId: "legacy-workspace",
				},
			]),
		);
		await assert.rejects(processServer(home.env), (error: unknown) => {
			const message = error instanceof Error ? error.message : String(error);
			assert.ok(message.includes(childrenPath), message);
			assert.ok(message.includes("no process was signalled"), message);
			assert.ok(message.includes(`pid ${sleeper.pid}`), message);
			assert.ok(message.includes("pid 999999999"), message);
			if (process.platform === "linux") assert.ok(message.includes(marker), message);
			assert.ok(message.includes(`delete ${childrenPath}`), message);
			assert.ok(message.includes("pancode acp"), message);
			return true;
		});
		assert.equal(await childRunning(sleeper.pid), true);

		// A mismatched birth token proves PID reuse: list the recorded pid, never the unrelated process's command.
		const children = new ChildrenFile(new AppFiles(state));
		await writeFile(
			childrenPath,
			JSON.stringify([
				{
					ownerId: "legacy-server",
					ownerPid: 999999999,
					ownerBirthToken: "old-owner",
					pid: sleeper.pid,
					birthToken: "mismatched-birth-token",
					sessionId: "legacy-session",
					workspaceId: "legacy-workspace",
				},
			]),
		);
		await assert.rejects(children.rows(), (error: unknown) => {
			const message = error instanceof Error ? error.message : String(error);
			assert.ok(message.includes(childrenPath), message);
			assert.ok(message.includes(`pid ${sleeper.pid}`), message);
			assert.equal(message.includes(marker), false, message);
			return true;
		});

		// Truncated JSON fails closed with the file path and remedy.
		await writeFile(childrenPath, "{not-json");
		await assert.rejects(children.rows(), (error: unknown) => {
			const message = error instanceof Error ? error.message : String(error);
			assert.ok(message.includes(childrenPath), message);
			assert.ok(message.includes("no process was signalled"), message);
			assert.ok(message.includes(`delete ${childrenPath}`), message);
			return true;
		});
		assert.equal(await childRunning(sleeper.pid), true);
	});

	test("invalid 0.9.1 bakery lock claim and workspaces state name the absolute file path and remedy", async (t) => {
		const defer = lifoCleanup(t);
		const home = await scratchHome();
		defer(home.close);
		const marker = "pancode-invalid-lock-marker";
		const sleeper = spawn(process.execPath, ["-e", `/* ${marker} */ setInterval(() => {}, 1000)`], { stdio: "ignore" });
		defer(() => {
			sleeper.kill("SIGKILL");
		});
		assert.ok(sleeper.pid);
		const state = join(home.path, "state");
		const locksDir = join(state, "gui", "children.locks");
		await mkdir(locksDir, { recursive: true });
		const lockPath = join(await realpath(locksDir), "11111111-1111-4111-8111-111111111111.json");
		await writeFile(
			lockPath,
			JSON.stringify({
				id: "11111111-1111-4111-8111-111111111111",
				pid: sleeper.pid,
				birth: processBirthToken(sleeper.pid),
				choosing: false,
				ticket: 1,
			}),
		);
		const files = new AppFiles(state);
		await assert.rejects(
			files.update("children", () => ({ value: [], result: undefined })),
			(error: unknown) => {
				const message = error instanceof Error ? error.message : String(error);
				assert.ok(message.includes(lockPath), message);
				assert.ok(message.includes(`pid ${sleeper.pid}`), message);
				if (process.platform === "linux") assert.ok(message.includes(marker), message);
				assert.ok(message.includes(`delete ${lockPath}`), message);
				return true;
			},
		);
		assert.equal(await childRunning(sleeper.pid), true);
		assert.ok((await stat(lockPath)).isFile());

		const workspacesPath = join(await realpath(join(state, "gui")), "workspaces.json");
		await writeFile(workspacesPath, JSON.stringify([{ bad: true }]));
		const workspaces = new WorkspaceService(files);
		await assert.rejects(workspaces.list(), (error: unknown) => {
			const message = error instanceof Error ? error.message : String(error);
			assert.ok(message.includes(workspacesPath), message);
			assert.ok(message.includes(`delete ${workspacesPath}`), message);
			return true;
		});
	});

	test("invalid records never expose argv for null or pid-* birth tokens and redact verified commands", async (t) => {
		const defer = lifoCleanup(t);
		const home = await scratchHome();
		defer(home.close);
		const secretShort = "sk-test-123";
		const secretLong = "sk-proj-1234567890abcdefghij";
		const sleeper = spawn(process.execPath, ["-e", `/* ${secretShort} ${secretLong} */ setInterval(() => {}, 1000)`], {
			stdio: "ignore",
		});
		defer(() => {
			sleeper.kill("SIGKILL");
		});
		assert.ok(sleeper.pid);
		const state = join(home.path, "state");
		const guiDir = join(state, "gui");
		await mkdir(guiDir, { recursive: true });
		const childrenPath = join(await realpath(guiDir), "children.json");
		const children = new ChildrenFile(new AppFiles(state));

		for (const birthToken of [null, `pid-${sleeper.pid}`]) {
			await writeFile(
				childrenPath,
				JSON.stringify([
					{
						ownerId: "legacy-server",
						ownerPid: 999999999,
						ownerBirthToken: null,
						pid: sleeper.pid,
						birthToken,
						sessionId: "legacy-session",
						workspaceId: "legacy-workspace",
					},
				]),
			);
			await assert.rejects(children.rows(), (error: unknown) => {
				const message = error instanceof Error ? error.message : String(error);
				assert.ok(message.includes(`pid ${sleeper.pid}`), message);
				assert.equal(message.includes(secretShort), false, message);
				assert.equal(message.includes(secretLong), false, message);
				assert.equal(message.includes("setInterval"), false, message);
				return true;
			});
		}

		await writeFile(
			childrenPath,
			JSON.stringify([
				{
					ownerId: "legacy-server",
					ownerPid: 999999999,
					ownerBirthToken: null,
					pid: sleeper.pid,
					birthToken: processBirthToken(sleeper.pid),
					sessionId: "legacy-session",
					workspaceId: "legacy-workspace",
				},
			]),
		);
		await assert.rejects(children.rows(), (error: unknown) => {
			const message = error instanceof Error ? error.message : String(error);
			assert.ok(message.includes(`pid ${sleeper.pid}`), message);
			assert.equal(message.includes(secretLong), false, message);
			if (process.platform === "linux") assert.ok(message.includes("[redacted"), message);
			return true;
		});
	});
});
