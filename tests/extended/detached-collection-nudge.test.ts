// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DispatchContract } from "../../src/domains/dispatch/contract.js";
import {
	claimsWorkerResults,
	createDetachedDispatchNudgeRegistration,
	finishedDetachedBatchIds,
	openDetachedBatchViews,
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
});

test("a detached batch that settles while the turn goes on is named once at the next tool boundary", () => {
	// The per-call read names its batches, so it never folds every ledger on the machine.
	const dispatch = {
		owner: () => ({ sessionId: "owner", cwd: "/workspace" }),
		getRun: () => fixtureEnvelope(),
		detached: {
			list: () => assert.fail("machine-wide scan"),
			get: (id: string) => ({
				id,
				sessionId: "owner",
				runs: [{ runId: "done" }],
				collectedAt: id === "open" ? null : "t",
			}),
		},
	} as unknown as DispatchContract;
	assert.deepEqual(
		openDetachedBatchViews(dispatch, ["open", "collected"]).map((view) => view.id),
		["open"],
	);
	let terminal = 0;
	const read: string[][] = [];
	const registration = createDetachedDispatchNudgeRegistration({
		getOpenBatches: (only) => {
			read.push([...(only ?? [])]);
			return read.at(-1)?.map((id) => ({ id, total: 2, terminal, terminalOutcomes: { succeeded: terminal } })) ?? [];
		},
	});
	const afterTool = (toolResultDetails?: Record<string, unknown>) =>
		registration.evaluate?.({ hook: "after_tool", ...(toolResultDetails ? { toolResultDetails } : {}) }) ?? [];
	assert.deepEqual(afterTool({ mode: "detached", batchId: "s1/c1" }), [], "still running");
	terminal = 2;
	const settled = afterTool();
	assert.equal(settled.length, 1);
	assert.match(
		settled[0]?.kind === "inject_reminder" ? settled[0].message : "",
		/Detached batch s1\/c1 finished \(2 run\(s\): 2 succeeded\)\..*monitor\(mode="collect", batch_id="s1\/c1"\) returns them\./u,
	);
	assert.deepEqual(afterTool(), [], "named once");
	assert.deepEqual(read, [["s1/c1"], ["s1/c1"], []]);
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
