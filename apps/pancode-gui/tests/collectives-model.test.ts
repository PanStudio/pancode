// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	applyDeltaPage,
	BOARD_UNTRUSTED_LABEL,
	collectiveFormLabel,
	collectiveRightsLabels,
	collectiveStatusMeta,
	filterCollectives,
	isIsolationUnenforced,
	memberCapabilitiesSummary,
	summarizeCollective,
	summarizeSnapshot,
	taskStateLabel,
	taskStateTone,
	UNENFORCED_ISOLATION_LABEL,
} from "../client/chat/collectives-model.js";
import type { CollectivesSnapshot, ScopedCollective } from "../contracts/collectives.js";
import { routes } from "../contracts/routes.js";
import { harness, json } from "./harness/app.js";

function collective(overrides: Partial<ScopedCollective> = {}): ScopedCollective {
	return {
		id: "c1",
		ledger: "s1",
		status: "open",
		policy: {
			form: "peers",
			audience: "round",
			carry: "none",
			failure: "continue",
			settle: { kind: "all" },
			limits: { workers: 3, writers: 1 },
			origin: "dispatch",
			isolation: "unenforced",
		},
		opened: "2026-11-28T17:00:00.000Z",
		tasks: [
			{
				id: "t1",
				rev: 1,
				state: "running",
				def: { title: "Draft architecture", writes: [], dependsOn: [], brief: "a".repeat(64) },
				attempts: ["e1"],
			},
			{
				id: "t2",
				rev: 1,
				state: "done",
				def: { title: "Audit seams", writes: [], dependsOn: [], brief: "b".repeat(64) },
				attempts: ["e2"],
			},
		],
		members: [
			{
				id: "m1",
				live: true,
				attempts: ["e1"],
				join: {
					agent: "architect",
					role: "worker",
					run: "run-1",
					node: "local",
					route: { connection: "anthropic", model: "claude-sonnet" },
					capabilities: {
						hostFacts: true,
						readBoard: true,
						propose: true,
						peerData: true,
						directive: false,
						abort: true,
					},
				},
			},
		],
		attempts: [],
		board: {
			claims: [
				{
					id: "e3",
					at: "2026-11-28T17:00:02.000Z",
					author: { principal: "member", member: "m1" },
					scope: ["src/a.ts"],
					intent: "inspecting",
					active: true,
				},
			],
			findings: [],
			messages: [],
			reviews: [],
			proposals: [],
		},
		round: 2,
		barriers: [{ round: 1, present: ["m1"], missing: [] }],
		verdicts: [],
		directives: [],
		grants: [],
		stops: [],
		told: false,
		rights: { read: true, collect: true, control: true },
		...overrides,
	};
}

test("form labels, status/task tones, D15 isolation warning, and untrusted board label", () => {
	const c = collective();
	assert.equal(collectiveFormLabel(c.policy), "Council");
	assert.equal(collectiveFormLabel({ ...c.policy, form: "competitors", audience: "slot" }), "Competitors");
	assert.equal(collectiveFormLabel({ ...c.policy, form: "serialized", audience: "all" }), "Serialized");
	assert.equal(collectiveStatusMeta("open").tone, "running");
	assert.equal(collectiveStatusMeta("closed").tone, "neutral");
	assert.equal(collectiveStatusMeta("collected").tone, "success");
	assert.equal(taskStateTone("failed"), "fail");
	assert.equal(taskStateTone("running"), "running");
	assert.equal(taskStateLabel("cancelled"), "Canceled");
	assert.equal(taskStateLabel("running"), "Running");
	assert.equal(isIsolationUnenforced(c.policy), true);
	assert.ok(UNENFORCED_ISOLATION_LABEL.toLowerCase().includes("unenforced"));
	assert.ok(BOARD_UNTRUSTED_LABEL.toLowerCase().includes("untrusted"));
});

test("D16 rights labels distinguish full, inherited collect-only, and read-only collectives", () => {
	assert.deepEqual(collectiveRightsLabels({ read: true, collect: true, control: true }), ["Read", "Collect", "Control"]);
	assert.deepEqual(collectiveRightsLabels({ read: true, collect: true, control: false }), ["Read", "Collect"]);
	assert.deepEqual(collectiveRightsLabels({ read: true, collect: false, control: false }), ["Read only"]);
});

test("member capability summary reflects honest per-seat runtime capabilities", () => {
	const c = collective();
	const join = c.members[0]?.join;
	assert.ok(join);
	assert.deepEqual(memberCapabilitiesSummary(join.capabilities), [
		"hostFacts",
		"readBoard",
		"propose",
		"peerData",
		"abort",
	]);
});

test("summarizeCollective and summarizeSnapshot aggregate counts without summing telemetry quantities", () => {
	const c = collective();
	const summary = summarizeCollective(c);
	assert.equal(summary.formLabel, "Council");
	assert.equal(summary.liveMembers, 1);
	assert.equal(summary.totalMembers, 1);
	assert.equal(summary.doneTasks, 1);
	assert.equal(summary.totalTasks, 2);
	assert.equal(summary.boardCounts.total, 1);
	assert.equal(summary.isolationWarning, true);

	const snap: CollectivesSnapshot = {
		ledger: "s1",
		cursor: { ledger: "s1", epoch: 1, seq: 3 },
		audience: "operator",
		collectives: [c],
		damage: { s1: "chain damaged" },
	};
	const totals = summarizeSnapshot(snap);
	assert.equal(totals.totalCount, 1);
	assert.equal(totals.activeCount, 1);
	assert.equal(totals.items[0]?.liveMembers, 1);
	assert.deepEqual(totals.damageEntries, [{ ledger: "s1", reason: "chain damaged" }]);
});

test("applyDeltaPage advances cursor or requests resync explicitly", () => {
	const cursor = { ledger: "s1", epoch: 1, seq: 2 };
	const advanced = applyDeltaPage(cursor, {
		resync: false,
		ledger: "s1",
		cursor: { ledger: "s1", epoch: 1, seq: 5 },
		entries: [],
		more: true,
	});
	assert.equal(advanced.needsResync, false);
	assert.equal(advanced.cursor.seq, 5);
	assert.equal(advanced.more, true);

	const resync = applyDeltaPage(cursor, {
		resync: true,
		ledger: "s1",
		reason: "barrier opened",
	});
	assert.equal(resync.needsResync, true);
	assert.equal(resync.resyncReason, "barrier opened");
	assert.equal(resync.cursor.seq, 2);
});

test("filterCollectives filters by active/finished status and search text", () => {
	const open = collective({ id: "c1", status: "open" });
	const closed = collective({
		id: "c2",
		status: "closed",
		policy: { ...collective().policy, form: "competitors", audience: "slot" },
	});
	assert.deepEqual(
		filterCollectives([open, closed], "", "active").map((item) => item.id),
		["c1"],
	);
	assert.deepEqual(
		filterCollectives([open, closed], "", "finished").map((item) => item.id),
		["c2"],
	);
	assert.deepEqual(
		filterCollectives([open, closed], "competitors", "").map((item) => item.id),
		["c2"],
	);
});

test("GUI HTTP collectives routes serve read-only cold snapshots, deltas, and fleet listings", async (t) => {
	const h = await harness();
	t.after(h.close);

	const fleet = await json(await h.request("/api/fleet/collectives"), routes.fleetCollectives.response);
	assert.deepEqual(fleet.items, []);

	const snap = await json(await h.request("/api/sessions/session-cold/collectives"), routes.sessionCollectives.response);
	assert.equal(snap.ledger, "session-cold");
	assert.equal(snap.audience, "operator");
	assert.deepEqual(snap.collectives, []);

	const deltas = await json(
		await h.post("/api/sessions/session-cold/collectives/deltas", {
			cursor: snap.cursor,
		}),
		routes.sessionCollectivesDeltas.response,
	);
	assert.equal(deltas.resync, false);
	assert.equal(deltas.ledger, "session-cold");
	assert.deepEqual(deltas.entries, []);
	assert.equal(deltas.more, false);
});
