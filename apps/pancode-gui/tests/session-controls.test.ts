// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { Value } from "typebox/value";
import { lostControlNotice } from "../client/chat/control-model.js";
import { Problem } from "../contracts/common.js";
import { SessionControl } from "../contracts/control.js";
import type { Event } from "../contracts/events.js";
import { routes } from "../contracts/routes.js";
import { SessionSnapshot } from "../contracts/sessions.js";
import { harness, json } from "./harness/app.js";

async function until(check: () => boolean) {
	for (let i = 0; i < 6000; i++) {
		if (check()) return;
		await setTimeout(10);
	}
	throw new Error("Session control did not settle.");
}

test("permission allows once, restores pending snapshot, and rejects unoffered, stale/duplicate conflicting decisions", {
	timeout: 15000,
}, async (t) => {
	const h = await harness({}, { lanes: false, scenario: "permission" });
	t.after(h.close);
	const workspace = await h.workspaces.open(h.home.path);
	const session = await h.supervisor.open(workspace.id);
	const events: Event[] = [];
	t.after(h.hub.connect(undefined, (event) => events.push(event)));
	h.supervisor.startTurn(session.id, "Write the fixture");
	await until(() => h.supervisor.get(session.id).permissions.length === 1);
	const snapshot = await json(await h.request(`/api/sessions/${session.id}`), routes.session.response),
		permission = snapshot.permissions[0];
	assert.ok(permission);
	assert.equal(permission.status, "pending");
	assert.ok(snapshot.timeline.some((item) => item.toolCallId === permission.toolCallId));
	const path = `/api/sessions/${session.id}/permissions/${permission.id}`;
	// The agent offered only allow and reject: a session approval it never offered is refused and the ask stays open.
	assert.equal((await h.post(path, { decision: "allow-session-scope" })).status, 409);
	assert.equal((await h.post(path, { decision: "allow-once" }, "answer")).status, 200);
	assert.equal((await h.post(path, { decision: "allow-once" }, "answer")).status, 200);
	assert.equal((await h.post(path, { decision: "reject" }, "answer")).status, 409);
	assert.equal((await h.post(path, { decision: "allow-once" })).status, 409);
	await until(() => h.supervisor.get(session.id).turns.at(-1)?.status === "succeeded");
	assert.match(await readFile(join(h.home.path, "acp.jsonl"), "utf8"), /"toolExecuted":true/);
	assert.equal(events.filter((event) => event.type === "permission.requested").length, 1);
	assert.equal(events.filter((event) => event.type === "permission.resolved").length, 1);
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
});
