// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, doesNotMatch, notStrictEqual, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { mainAgent } from "../../src/core/telemetry/context.js";
import { newCallId } from "../../src/core/telemetry/ids.js";
import { telemetrySessionDirectory } from "../../src/core/telemetry/paths.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import { runHostVerification } from "../../src/domains/dispatch/host-verification.js";
import { readRunLanding, recordRunLanding } from "../../src/domains/dispatch/run-directory-records.js";
import { openRunRegistry } from "../../src/domains/dispatch/state.js";
import { readTaskOutcome } from "../../src/domains/dispatch/task-outcome.js";
import type { RunResultDraft } from "../../src/domains/dispatch/types.js";
import { openCallJournal } from "../../src/domains/telemetry/call-journal.js";
import { executeTaskLand, planTaskLand } from "../../src/tools/task-land.js";
import { applyTaskWorktree, createTaskWorktree, settleTaskWorktree } from "../../src/tools/task-worktree.js";
import { fixtureEnvelope, fixtureReceiptDraft } from "../harness/receipt.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";
import { writeSettledRun } from "../harness/settled-run.js";

let env: IsolatedPancodeEnv;
beforeEach(async () => {
	env = await isolatePancodeEnv("landing-receipt-");
	process.env.GIT_CONFIG_GLOBAL = "/dev/null";
	process.env.GIT_CONFIG_NOSYSTEM = "1";
});
afterEach(() => env.restore());

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function repository(): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-landing-")));
	execFileSync("git", ["init", "-q", "-b", "main", root]);
	git(root, "config", "user.name", "t");
	git(root, "config", "user.email", "t@t");
	writeFileSync(join(root, "a.txt"), "one\n");
	git(root, "add", "a.txt");
	git(root, "commit", "-qm", "init");
	return root;
}

test("a landing's receipt names the full source, before and after commits and says when nothing changed (#105)", async () => {
	const root = repository();
	const base = git(root, "rev-parse", "HEAD");
	const idle = await createTaskWorktree(root, "run-idle");
	const nothing = await applyTaskWorktree({ worktree: idle, apply: "merge", authoredPaths: null });
	strictEqual(nothing.applied, true);
	deepStrictEqual(nothing.landing, {
		version: 1,
		source: base,
		before: base,
		after: base,
		tree: git(root, "rev-parse", "HEAD^{tree}"),
		changed: false,
	});

	const merged = await createTaskWorktree(root, "run-merged");
	writeFileSync(join(merged.path, "a.txt"), "two\n");
	const applied = await applyTaskWorktree({ worktree: merged, apply: "merge", authoredPaths: null });
	deepStrictEqual(applied.landing, {
		version: 1,
		source: applied.commit,
		before: base,
		after: git(root, "rev-parse", "HEAD"),
		tree: git(root, "rev-parse", "HEAD^{tree}"),
		changed: true,
	});

	// The other merge path: a kept branch landed after its run sealed, over a destination that moved on.
	const kept = await createTaskWorktree(root, "run-kept");
	writeFileSync(join(kept.path, "b.txt"), "b\n");
	await applyTaskWorktree({ worktree: kept, apply: "preserve", authoredPaths: null });
	settleTaskWorktree(kept);
	const source = git(kept.path, "rev-parse", "HEAD");
	writeFileSync(join(root, "c.txt"), "c\n");
	git(root, "add", "c.txt");
	git(root, "commit", "-qm", "moved on");
	const before = git(root, "rev-parse", "HEAD");
	const land = async () => executeTaskLand(planTaskLand({ root, ref: "run-kept", mode: "merge" }), { keep: true });
	const { landing } = await land();
	deepStrictEqual(landing, {
		version: 1,
		source,
		before,
		after: git(root, "rev-parse", "HEAD"),
		tree: git(root, "rev-parse", "HEAD^{tree}"),
		changed: true,
	});
	recordRunLanding("run-kept", landing);
	const again = (await land()).landing;
	strictEqual(again?.changed, false);
	recordRunLanding("run-kept", again);
	deepStrictEqual(readRunLanding(pancodeStateDir(), "run-kept"), landing);
});

const PROMPT = "PROMPT-TEXT rename the widget";

/** A ledger row for `id`, following `after` when it is a retry, and its sealed result. */
async function settle(id: string, after: string | null, result: Partial<RunResultDraft>): Promise<void> {
	const { agentId, executionRole, connectionId, wireModelId, runtimeId, runtimeKind, cwd } = fixtureEnvelope(id);
	const row = { id, agentId, executionRole, connectionId, wireModelId, runtimeId, runtimeKind, cwd };
	const ledger = openRunRegistry();
	ledger.create({ ...row, task: PROMPT, sessionId: null });
	ledger.update(id, {
		lineage: { parentRunId: after, rootRunId: after ?? id, attempt: after === null ? 0 : 1, depth: 0 },
	});
	await ledger.persist();
	await writeSettledRun(pancodeStateDir(), {
		...fixtureReceiptDraft(fixtureEnvelope(id)),
		task: PROMPT,
		output: { state: "final", text: "ANSWER-TEXT done", bytes: 16, truncated: false },
		...result,
	});
}

test("a failed attempt and the one that landed are one outcome, and only a check of the landed tree speaks for it (#105)", async () => {
	const root = repository();
	const worktree = await createTaskWorktree(root, "run-first");
	const verify = async (runId: string, check: string) => {
		const verification = await runHostVerification({
			runId,
			workerSuccessful: true,
			request: {
				resolvedVerification: [{ check, argv: ["true"], cwd: worktree.path, timeoutMs: 30_000, kind: "command" }],
				taskWorktree: worktree,
			},
		});
		if (verification === undefined) throw new Error("the check did not run");
		return verification;
	};
	writeFileSync(join(worktree.path, "a.txt"), "two\n");
	await settle("run-first", null, {
		outcome: "failed",
		exitCode: 1,
		hostVerification: await verify("run-first", "early"),
	});
	// The retry edits on in the same worktree, adding a file, so the early pass judged another tree.
	writeFileSync(join(worktree.path, "new.txt"), "new\n");
	const hostVerification = await verify("run-second", "final");
	const landed = await applyTaskWorktree({ worktree, apply: "merge", authoredPaths: null });
	await settle("run-second", "run-first", { worktree: landed, hostVerification });

	const outcome = await readTaskOutcome(pancodeStateDir(), "run-first");
	deepStrictEqual(await readTaskOutcome(pancodeStateDir(), "run-second"), outcome, "any attempt names the same task");
	strictEqual(outcome.taskId, "run-first");
	strictEqual(outcome.attemptCoverage, "complete");
	deepStrictEqual(
		outcome.attempts.map(({ runId, outcome: ended, compactions }) => [runId, ended, compactions]),
		[
			["run-first", "failed", "unknown"],
			["run-second", "succeeded", "unknown"],
		],
	);
	deepStrictEqual(
		[outcome.delivery, outcome.completion, outcome.review],
		["final", "succeeded", "unknown"],
		"an unreviewed run that finished is not a reviewed one",
	);
	deepStrictEqual(outcome.landing, {
		state: "landed",
		evidence: "sealed",
		receipt: landed.landing,
		checked: "passed",
	});
	deepStrictEqual(
		outcome.checks.map(({ check, result, landedTree }) => [check, result, landedTree]),
		[
			["early", "passed", false],
			["final", "passed", true],
		],
	);
	notStrictEqual(outcome.checks[0]?.tested.tree, "unknown");
	doesNotMatch(JSON.stringify(outcome), new RegExp(`PROMPT-TEXT|ANSWER-TEXT|${root}`, "u"));
});

test("an advisory reply earns no change, and an older run's landing and checks read unknown (#105)", async () => {
	const nothing = { cwd: "/workspace", changedPaths: [], attribution: "observed-delta" as const };
	await settle("run-advice", null, { executionRole: "explorer", checkoutChanges: nothing });
	const advice = await readTaskOutcome(pancodeStateDir(), "run-advice");
	deepStrictEqual([advice.delivery, advice.completion], ["final", "succeeded"]);
	deepStrictEqual(advice.landing, { state: "none", evidence: "unknown", receipt: null, checked: "unknown" });

	// Settled before receipts and tested trees existed, and no longer in the ledger.
	const id = "run-older";
	await writeSettledRun(pancodeStateDir(), {
		...fixtureReceiptDraft(fixtureEnvelope(id)),
		worktree: {
			path: "/w",
			branch: "pancode/task/run-older",
			base: "b",
			diffHash: null,
			changedPaths: ["a.txt"],
			apply: "merge",
			applied: true,
			detail: "merged abc1234 onto main",
		},
	});
	const older = await readTaskOutcome(pancodeStateDir(), id);
	strictEqual(older.attemptCoverage, "unknown");
	deepStrictEqual(older.landing, { state: "unknown", evidence: "unknown", receipt: null, checked: "unknown" });
});

test("a main-agent run counts the compactions its session committed while it ran, and a worker's are unknown (#105)", async () => {
	const ctx = { sessionId: "session-1", agent: mainAgent("session-1") };
	const writer = await openCallJournal({
		directory: telemetrySessionDirectory(pancodeStateDir(), "session-1"),
		context: ctx,
		writer: { pancodeVersion: "test", piVersion: "test" },
	});
	const [wall, mono] = [Date.now(), performance.now()];
	const settled = (outcome: "committed" | "failed", afterMs: number) =>
		writer.enqueue({
			kind: "compaction.settled",
			data: { callIds: [newCallId()], outcome, checkpointTurnId: outcome === "committed" ? "turn-1" : null },
			ctx,
			wallMs: wall + afterMs,
			mono: mono + afterMs,
		});
	settled("committed", 1_000);
	settled("failed", 2_000);
	settled("committed", 60_000);
	await writer.close();
	const during = { startedAt: new Date(wall).toISOString(), endedAt: new Date(wall + 5_000).toISOString() };
	await settle("run-main", null, { agentId: "main-agent", ...during });
	await settle("run-worker", null, during);
	const compactions = async (id: string) =>
		(await readTaskOutcome(pancodeStateDir(), id)).attempts.map((attempt) => attempt.compactions);
	deepStrictEqual([await compactions("run-main"), await compactions("run-worker")], [[1], ["unknown"]]);
});
