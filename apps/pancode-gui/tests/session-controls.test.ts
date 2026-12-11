// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import type { Event } from "../contracts/events.js";
import { routes } from "../contracts/routes.js";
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
