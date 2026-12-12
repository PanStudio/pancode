// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { Problem } from "../contracts/common.js";
import type { Event } from "../contracts/events.js";
import { routes } from "../contracts/routes.js";
import { acpProblem } from "../server/acp/client.js";
import { AcpProtocolError } from "../server/pancode/http-shims.js";
import { harness, json } from "./harness/app.js";
import { seedHistory } from "./harness/history-fixture.js";

test("ACP problems explain missing credentials and failed turns without forwarding upstream prose", () => {
	const failure = (code: unknown, reason?: unknown) =>
		acpProblem(
			new AcpProtocolError("private-provider-secret", {
				message: "private-provider-secret",
				data: { _meta: { "pancode/error": { code, reason } } },
			}),
		).problem;
	const missing = failure("prompt_not_admitted", "authentication-required");
	assert.equal(missing.code, "upstream_acp");
	assert.match(missing.detail, /credentials.*selected connection/);
	assert.match(missing.detail, /pancode auth login/);
	assert.match(missing.detail, /close and reopen/);
	assert.match(failure("turn_failed").detail, /session's trace/);
	// A screened `/name` line is explained in the app's own words; the agent's sentence is not forwarded.
	assert.match(failure("unknown_command").detail, /not a command or a loaded prompt template.*nothing was sent/);
	assert.match(failure("command_unavailable").detail, /command list/);
	for (const problem of [
		failure("unknown_command"),
		failure("command_unavailable"),
		missing,
		failure("turn_failed"),
		failure("prompt_not_admitted", "private-provider-secret"),
		failure("private-provider-secret"),
	])
		assert.doesNotMatch(JSON.stringify(problem), /private-provider-secret/);
});

/**
 * Waits for a state the test drives toward. The bound is past every test's own timeout, so a slow host fails on the
 * test's budget and a stuck one never leaves this loop running after its test.
 */
async function waitUntil(check: () => boolean | Promise<boolean>) {
	const deadline = Date.now() + 30_000;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error("Timed out waiting for a turn.");
		await setTimeout(25);
	}
}

describe("session HTTP controls and streaming", { concurrency: 4 }, () => {
	test("workspace and session routes stream one complete turn with recorded usage and cost and command idempotency", {
		timeout: 20000,
	}, async (t) => {
		const h = await harness({}, { lanes: false });
		t.after(h.close);
		const events: Event[] = [],
			disconnect = h.hub.connect(undefined, (event) => events.push(event));
		t.after(disconnect);
		const workspace = await json(await h.post("/api/workspaces", { path: h.home.path }), routes.openWorkspace.response);
		const response = await h.post(`/api/workspaces/${workspace.id}/sessions`, {}, "new-session");
		assert.equal(response.status, 200);
		const session = await json(response, routes.newSession.response);
		const same = await json(
			await h.post(`/api/workspaces/${workspace.id}/sessions`, {}, "new-session"),
			routes.newSession.response,
		);
		assert.equal(session.id, same.id);
		const accepted = await json(
			await h.post(`/api/sessions/${session.id}/turns`, { text: "Hello" }, "prompt"),
			routes.turn.response,
		);
		const repeated = await json(
			await h.post(`/api/sessions/${session.id}/turns`, { text: "Hello" }, "prompt"),
			routes.turn.response,
		);
		assert.equal(accepted.turnId, repeated.turnId);
		assert.equal((await h.post(`/api/sessions/${session.id}/turns`, { text: "Different" }, "prompt")).status, 409);
		assert.equal((await h.post(`/api/sessions/${session.id}/turns`, { text: " " })).status, 422);
		await waitUntil(() => h.supervisor.get(session.id).turns.at(-1)?.status === "succeeded");
		const snapshotResponse = await h.request(`/api/sessions/${session.id}`),
			snapshot = await json(snapshotResponse, routes.session.response);
		assert.equal(Number(snapshotResponse.headers.get("X-Pancode-Revision")), snapshot.revision);
		assert.equal(
			snapshot.timeline
				.filter((item) => item.kind === "text")
				.map((item) => item.text)
				.join(""),
			"Hello from PanCode.",
		);
		const usage = snapshot.turns.at(-1)?.usage;
		assert.equal(usage?.quantities?.total.display, "50");
		assert.equal(usage?.quantities?.usd.display, "not measured");
		const turnEvents = events.filter((event) => event.type.startsWith("turn."));
		assert.equal(turnEvents[0]?.type, "turn.started");
		assert.equal(turnEvents.at(-1)?.type, "turn.finished");
		assert.deepEqual(
			turnEvents.filter((event) => event.type === "turn.text").map((event) => event.payload.text),
			["Hello ", "from ", "PanCode."],
		);
		assert.equal(turnEvents.filter((event) => event.type === "turn.finished").length, 1);
		const finished = events.find((event) => event.type === "turn.finished");
		// Session spend is the read model's; neither the snapshot nor the turn event folds one (#434).
		assert.equal(finished && "costDisplay" in finished.payload, false);
		assert.equal("costDisplay" in snapshot, false);
		await h.post(`/api/sessions/${session.id}/close`);
		assert.deepEqual(await h.files.read("children"), []);
	});

	test("permission rejection never executes and remote session admission codes remain upstream_acp problems", {
		timeout: 20000,
	}, async (t) => {
		const h = await harness({}, { scenario: "permission", lanes: false });
		t.after(h.close);
		const workspace = await h.workspaces.open(h.home.path),
			session = await h.supervisor.open(workspace.id);
		h.supervisor.startTurn(session.id, "Write a file");
		await waitUntil(() => h.supervisor.get(session.id).permissions.length > 0);
		const permission = h.supervisor.get(session.id).permissions[0];
		assert.ok(permission);
		assert.equal(
			(await h.post(`/api/sessions/${session.id}/permissions/${permission.id}`, { decision: "reject" })).status,
			200,
		);
		await waitUntil(() => h.supervisor.get(session.id).turns.at(-1)?.status === "succeeded");
		const state = h.supervisor.get(session.id);
		assert.ok(state.timeline.some((item) => item.kind === "notice" && item.text.includes("Permission rejected")));
		const log = await readFile(join(h.home.path, "acp.jsonl"), "utf8");
		assert.match(log, /"toolExecuted":false/);
		for (const code of ["session_limit", "session_cwd_mismatch"]) {
			const other = await harness({}, { scenario: code, lanes: false });
			try {
				const workspace = await other.workspaces.open(other.home.path);
				const response = await other.post(`/api/workspaces/${workspace.id}/sessions`);
				assert.equal(response.status, 409);
				const problem = await json(response, Problem);
				assert.equal(problem.code, "upstream_acp");
				assert.match(problem.detail, new RegExp(code));
			} finally {
				await other.close();
			}
		}
	});
});

describe("saved session history over shared reads lane", () => {
	let h: Awaited<ReturnType<typeof harness>>;

	before(async () => {
		h = await harness({}, { lanes: "reads", autoClose: false });
	});

	after(async () => {
		await h.close();
	});

	async function bucketFor(project: string) {
		const ledger = join(h.home.path, "state", "sessions");
		const entries = await readdir(ledger);
		for (const entry of entries) {
			const metaPath = join(ledger, entry, "seeded-1", "meta.json");
			try {
				const meta = JSON.parse(await readFile(metaPath, "utf8")) as { cwd?: string };
				if (meta.cwd === project) return { ledger, bucket: entry };
			} catch {
				/* other project's bucket */
			}
		}
		throw new Error(`No seeded session bucket found for ${project}`);
	}

	test("saved tasks come from the ledger with no engine started, and a resume starts only its own", {
		timeout: 30000,
	}, async (t) => {
		await mkdir(join(h.home.path, "field-notes"));
		await mkdir(join(h.home.path, "elsewhere"));
		const project = await realpath(join(h.home.path, "field-notes")),
			elsewhere = await realpath(join(h.home.path, "elsewhere"));
		await seedHistory(h.home.path, project);
		const { ledger, bucket } = await bucketFor(project);
		t.after(() => rm(join(ledger, bucket), { recursive: true, force: true }));
		const seeded = join(ledger, bucket, "seeded-1");
		const meta = JSON.parse(await readFile(join(seeded, "meta.json"), "utf8")) as Record<string, unknown>,
			transcript = (await readFile(join(seeded, "current.jsonl"), "utf8")).trim().split("\n");
		// Two records in the project's own ledger directory that the engine's session/list would not return.
		const extra = async (id: string, fields: Record<string, unknown>, lines: string[]) => {
			await mkdir(join(ledger, bucket, id));
			await writeFile(join(ledger, bucket, id, "meta.json"), JSON.stringify({ ...meta, id, ...fields }));
			await writeFile(join(ledger, bucket, id, "current.jsonl"), `${lines.join("\n").replaceAll("seeded-1", id)}\n`);
		};
		await extra("elsewhere-1", { cwd: elsewhere, name: "Another project's task" }, transcript);
		await extra("unanswered-1", { name: "A task the model never answered" }, transcript.slice(0, 2));
		const controls = t.mock.method(h.supervisor, "workspaceControl");
		const workspace = await json(await h.post("/api/workspaces", { path: project }), routes.openWorkspace.response);
		const history = await json(
			await h.request(`/api/workspaces/${workspace.id}/sessions`),
			routes.sessionHistory.response,
		);
		assert.deepEqual(
			history.map((row) => [row.id, row.name ?? row.firstMessagePreview]),
			[
				["seeded-1", "Survey the sensor calibration notes"],
				["seeded-2", "Why does the reduction step drop the last sample of every run? Look at reduce.py and the tests."],
				["seeded-3", "Draft the methods section figures"],
			],
		);
		assert.ok(history.every((row) => row.workspaceId === workspace.id));
		assert.equal(history[2]?.endedAt, null);
		assert.equal(controls.mock.callCount(), 0);
		assert.deepEqual(await h.files.read("children"), []);
		const loaded = await h.post("/api/sessions/seeded-1/load", { workspaceId: workspace.id });
		assert.equal(loaded.status, 200, await loaded.clone().text());
		const session = await json(loaded, routes.loadSession.response);
		assert.equal(controls.mock.callCount(), 0);
		assert.equal(((await h.files.read("children")) as unknown[]).length, 1);
		await h.post(`/api/sessions/${session.id}/close`);
		// An id the ledger does not hold asks the engine once before it is refused.
		const missing = await h.post("/api/sessions/perf-history/load", { workspaceId: workspace.id });
		assert.equal(missing.status, 404);
		assert.equal(controls.mock.callCount(), 1);
	});
});
