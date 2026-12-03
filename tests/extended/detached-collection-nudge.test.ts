// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DispatchContract } from "../../src/domains/dispatch/contract.js";
import type { FleetRunUncollected } from "../../src/domains/dispatch/fleet-run-launcher.js";
import {
	claimsWorkerResults,
	createDetachedDispatchNudgeRegistration,
	finishedDetachedBatchIds,
	openDetachedBatchViews,
	uncollectedFleetRootViews,
} from "../../src/domains/dispatch/nudges/dispatch-nudge.js";
import { fixtureEnvelope } from "../harness/receipt.js";

test("finished detached batches retain ownership filtering and request continuation without reminder text", () => {
	const dispatch = {
		owner: () => ({ sessionId: "owner", cwd: "/workspace" }),
		getRun: () => fixtureEnvelope(),
		detached: {
			list: () => [
				{ id: "owned", sessionId: "owner", runs: [{ runId: "done" }] },
				{ id: "foreign", sessionId: "other", runs: [{ runId: "done" }] },
			],
		},
	} as unknown as DispatchContract;
	assert.deepEqual(finishedDetachedBatchIds(dispatch), ["owned"]);
	const registration = createDetachedDispatchNudgeRegistration({
		getOpenBatches: () => [{ id: "owned", total: 1, terminal: 1 }],
	});
	const effects = registration.evaluate?.({
		hook: "turn_end",
		metadata: { stopReason: "stop", activeCapabilityNames: "monitor" },
	});
	assert.deepEqual(
		effects?.map((effect) => effect.kind),
		["request_continuation"],
	);
	// A headless run ends with the reply, so a batch still running carries the turn on once to wait for it; a session
	// that lives on collects it in a later turn and is asked nothing.
	const stillRunning = (endsWithTurn: boolean) => {
		const hook = createDetachedDispatchNudgeRegistration({
			getOpenBatches: () => [{ id: "slow", total: 2, terminal: 1 }],
			endsWithTurn,
		});
		const end = () =>
			hook.evaluate?.({
				hook: "turn_end",
				metadata: { stopReason: "stop", activeCapabilityNames: "monitor", userTurnId: "u1" },
			}) ?? [];
		return [end(), end()].map((round) => round.map((effect) => ("message" in effect ? effect.message : effect.kind)));
	};
	assert.deepEqual(stillRunning(false), [[], []]);
	const [asked, again] = stillRunning(true);
	assert.match(
		asked?.[0] ?? "",
		/this run ends with your reply\. Wait for them now with monitor\(mode="wait", batch_id="slow"\)/,
	);
	assert.deepEqual(again, []);
});

test("the tool-boundary notice names a settled batch once, never a collected one, and reads nothing unwatched", () => {
	// A deferred contract's owner() throws before its engine loads, so `touched` counts every reach into dispatch.
	const ended = new Set<string>();
	const collected = new Set<string>();
	let touched = 0;
	const dispatch = {
		owner: () => {
			touched += 1;
			return { sessionId: "owner", cwd: "/workspace" };
		},
		getRun: (id: string) => ({ ...fixtureEnvelope(id), ...(ended.has(id) ? {} : { endedAt: null, status: "running" }) }),
		detached: {
			list: () => assert.fail("machine-wide scan"),
			get: (id: string) => {
				touched += 1;
				return { id, sessionId: "owner", runs: [{ runId: `${id}-run` }], collectedAt: collected.has(id) ? "t" : null };
			},
		},
	} as unknown as DispatchContract;
	const roots: FleetRunUncollected[] = [];
	const registration = createDetachedDispatchNudgeRegistration({
		getOpenBatches: (only) => [
			...openDetachedBatchViews(dispatch, only),
			...uncollectedFleetRootViews({ uncollected: () => roots }),
		],
	});
	const afterTool = (batchId?: string) =>
		(
			registration.evaluate?.({
				hook: "after_tool",
				...(batchId ? { toolResultDetails: { mode: "detached", batchId } } : {}),
			}) ?? []
		).map((effect) => (effect.kind === "inject_reminder" ? effect.message : effect.kind));
	assert.deepEqual(afterTool(), []);
	assert.equal(touched, 0, "nothing watched reads nothing");
	assert.deepEqual(afterTool("s1/c1"), [], "still running");
	assert.deepEqual(afterTool("s1/c2"), []);
	collected.add("s1/c2");
	for (const run of ["s1/c1-run", "s1/c2-run"]) ended.add(run);
	roots.push({ rootId: "fleet-r1", name: "build-review", sealed: true });
	const named = afterTool();
	assert.equal(named.length, 2, "the batch collected before it settled is never named");
	assert.match(
		named[0] ?? "",
		/^\[PanCode\] Detached batch s1\/c1 finished \(1 run\(s\): 1 succeeded\)\..*monitor\(mode="collect", batch_id="s1\/c1"\) returns them\.$/u,
	);
	assert.match(named[1] ?? "", /fleet-r1 finished \(1 run\(s\)\)\..*run_id="fleet-r1"/u);
	touched = 0;
	assert.deepEqual(afterTool(), [], "named once");
	assert.equal(touched, 0, "a named or collected batch is no longer read");
});

test("worker result claims need a definite worker and a result, not an explanation of dispatch", () => {
	assert.equal(claimsWorkerResults("The scout found three issues in src/a.ts."), true);
	assert.equal(claimsWorkerResults("## Scout Shadow Report\nfindings follow"), true);
	assert.equal(
		claimsWorkerResults(
			"A worker returns a receipt when it has completed; the coordinator reads the worker summary then.",
		),
		false,
	);
	assert.equal(claimsWorkerResults("When the worker has completed, results arrive through monitor."), false);
	assert.equal(claimsWorkerResults("Workers report findings to the coordinator."), false);
});
