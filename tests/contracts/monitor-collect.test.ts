// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DetachedBatchRecord } from "../../src/domains/dispatch/detached-batches.js";
import { dispatchOwnership } from "../../src/domains/dispatch/ownership.js";
import { renderCollectedBlock } from "../../src/lib/turn-control/index.js";
import type { MonitorToolDeps } from "../../src/tools/monitor.js";
import { collectDetachedBatch } from "../../src/tools/monitor-collect.js";
import { fixtureEnvelope } from "../harness/receipt.js";

test("auto-collect carries the fitted batch, including each cut run's recovery pointer", async () => {
	const ids = ["1jphsp9dq9tp", "2ijsusq71urw", "1pb4m5323cg0"];
	const record: DetachedBatchRecord = {
		id: "batch-three",
		runs: ids.map((id) => ({ runId: id, assignmentId: id, agentId: "coder" })),
		sessionId: "owner",
		createdAt: "fixture",
		collectedAt: null,
	};
	// The combined detail overflows collect's cap, and one run alone exceeds the old turn-block cap.
	const runs = ids.map((id) => ({
		...fixtureEnvelope(id),
		sessionId: "owner",
		outcome: "failed" as const,
		exitCode: 1,
		outcomeDetail: `tool cap reached ${"x".repeat(13_000)}`,
	}));
	const dispatch = {
		owner: () => ({ sessionId: "owner", cwd: "/workspace" }),
		getRun: (id: string) => runs.find((run) => run.id === id) ?? null,
		listRuns: () => runs,
		detached: {
			get: (id: string) => (id === record.id ? record : null),
			async markCollected() {
				record.collectedAt = "collected";
				return record;
			},
		},
	} as unknown as MonitorToolDeps["dispatch"];
	const outcome = await collectDetachedBatch(
		{ dispatch },
		record.id,
		dispatchOwnership({ sessionId: "owner", cwd: "/workspace" }),
	);
	assert.equal(outcome.kind, "ok");
	if (outcome.kind !== "ok") return;
	assert.ok(outcome.output.length > 4000);
	assert.match(outcome.output, /monitor\(mode="record", run_id=/u);
	const block = renderCollectedBlock(outcome.output);
	for (const id of ids) assert.match(block, new RegExp(id, "u"), `collected block omits run ${id}`);
	assert.ok(block.endsWith(outcome.output), "the collected block cut the result collect had already fitted");
});
