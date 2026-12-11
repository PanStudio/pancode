// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { stopSisterRepositoryRefreshes } from "../../src/domains/context/sister-repository.js";
import type { DispatchRequest } from "../../src/domains/dispatch/contract.js";
import { preservesPartialResult, taskWorktreeCommitMessage } from "../../src/domains/dispatch/merge-gate.js";
import type { RunResult } from "../../src/domains/dispatch/types.js";
import type { SpawnedWorker, SpawnedWorkerResult } from "../../src/domains/dispatch/worker-spawn.js";
import type { AskUserQuestion } from "../../src/tools/ask-user.js";
import { isolateDispatchState, makeDispatchBundle, restoreDispatchState } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";

beforeEach(async () => isolateDispatchState());
afterEach(async () => {
	await stopSisterRepositoryRefreshes();
	restoreDispatchState();
});

/** A committed checkout beside the isolated state root, with an extension package a worker may try to test. */
function project(): string {
	const stateDir = process.env.PANCODE_STATE_DIR;
	ok(stateDir);
	const root = join(dirname(stateDir), "project");
	mkdirSync(join(root, "pkg"), { recursive: true });
	writeFileSync(join(root, "input.txt"), "base\n");
	writeFileSync(join(root, "pkg", "package.json"), "{}\n");
	const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
	git("init", "-q", "-b", "main");
	git("config", "user.email", "fixture@example.invalid");
	git("config", "user.name", "Fixture");
	git("add", "-A");
	git("commit", "-qm", "fixture");
	return realpathSync(root);
}

/** The task worktree git registered for this checkout, other than the checkout itself. */
function taskWorktreeOf(root: string): string | undefined {
	return execFileSync("git", ["-C", root, "worktree", "list", "--porcelain"], { encoding: "utf8" })
		.split("\n")
		.filter((line) => line.startsWith("worktree "))
		.map((line) => line.slice("worktree ".length))
		.find((path) => realpathSync(path) !== root);
}

function toolCall(id: string, toolName: string, args: Record<string, unknown>, blockedBy?: string) {
	return [
		{ type: "tool_execution_start", toolCallId: id, toolName, args },
		{
			type: "tool_execution_end",
			toolCallId: id,
			toolName,
			isError: blockedBy !== undefined,
			result: { content: [{ type: "text", text: blockedBy ?? "ok" }] },
		},
		{
			type: "pancode_tool_finish",
			payload: {
				tool: toolName,
				toolCallId: id,
				outcome: blockedBy !== undefined ? "blocked" : "ok",
				...(blockedBy !== undefined ? { ruleId: blockedBy } : {}),
				durationMs: 1,
			},
		},
	];
}

/** Settle one coder dispatch whose stub worker edits input.txt in its task worktree and reports done. */
async function settleWorktreeCoder(input: {
	root: string;
	request?: Partial<DispatchRequest>;
	events?: ReadonlyArray<Record<string, unknown>>;
	settings?: typeof DEFAULT_SETTINGS;
	asked?: AskUserQuestion[][];
}): Promise<RunResult> {
	let finish!: (result: SpawnedWorkerResult) => void;
	const done = new Promise<SpawnedWorkerResult>((resolve) => {
		finish = resolve;
	});
	const report = {
		completion: { state: "done", limitations: [], unverified: [] },
		mutatedPaths: ["input.txt"],
		validations: [],
	};
	const worker: SpawnedWorker = {
		pid: null,
		promise: done,
		heartbeatAt: { current: Date.now(), monotonic: 0 },
		events: (async function* () {
			await done;
			yield* toolCall("edit-1", "edit", { path: "input.txt", edits: [] });
			yield* input.events ?? [];
			yield {
				type: "message_end",
				message: { role: "assistant", stopReason: "stop", content: JSON.stringify(report) },
			};
		})(),
		abort() {
			finish({ exitCode: null, signal: "SIGTERM" });
		},
	};
	const settings = input.settings ?? structuredClone(DEFAULT_SETTINGS);
	settings.fleet.retry.maxRetries = 0;
	const asked = input.asked;
	const bundle = makeDispatchBundle(dispatchStubContext({ settings }), {
		spawnWorker: () => worker,
		...(asked !== undefined
			? {
					operatorAsk: {
						available: () => true,
						ask: async (questions: ReadonlyArray<AskUserQuestion>) => {
							asked.push([...questions]);
							return { answers: [], cancelled: true as const };
						},
					},
				}
			: {}),
	});
	await bundle.extension.start();
	try {
		const handle = await bundle.contract.dispatch({
			agentId: "coder",
			task: "Edit input.txt.",
			executionRole: "builder",
			requestOrigin: "internal",
			resultContractOverride: { kind: "mutation-report" },
			cwd: input.root,
			worktree: true,
			...input.request,
		});
		const worktree = taskWorktreeOf(input.root);
		ok(worktree !== undefined, "the dispatch cut a task worktree");
		writeFileSync(join(worktree, "input.txt"), "worker\n");
		finish({ exitCode: 0, signal: null });
		return await handle.finalPromise;
	} finally {
		finish({ exitCode: 0, signal: null });
		await bundle.extension.stop?.();
	}
}

it("commits a timed-out, capped or unfinished worktree run as partial work, prefixing its message", () => {
	strictEqual(preservesPartialResult(null, true, "timed_out"), true);
	strictEqual(preservesPartialResult("worker_tool_call_cap_exhausted", true), true);
	strictEqual(preservesPartialResult("worker_partial_work", true, "failed"), true);
	strictEqual(preservesPartialResult(null, false, "timed_out"), false, "no task worktree, nothing to preserve");
	strictEqual(preservesPartialResult("worker_failed", true, "failed"), false);
	strictEqual(
		taskWorktreeCommitMessage({ task: "Fix tabs.", partial: true, commitMessage: " fix(parser): keep tabs " }),
		"partial: fix(parser): keep tabs",
	);
	strictEqual(taskWorktreeCommitMessage({ task: "\n  Fix tabs.\nThen spaces.", partial: true }), "partial: Fix tabs.");
	strictEqual(
		taskWorktreeCommitMessage({ task: "Fix tabs.", partial: false, commitMessage: "fix(parser): keep tabs" }),
		"fix(parser): keep tabs",
	);
});

it("puts a finished worktree task to the attended operator on a Land card instead of merging it onto the checkout", async () => {
	const root = project();
	const asked: AskUserQuestion[][] = [];
	const receipt = await settleWorktreeCoder({ root, asked, request: { apply: "merge" } });
	strictEqual(receipt.outcome, "succeeded", receipt.outcomeDetail ?? undefined);
	strictEqual(asked.length, 1, "one Land card");
	strictEqual(readFileSync(join(root, "input.txt"), "utf8"), "base\n", "the operator's checkout is untouched");
	strictEqual(receipt.worktree?.applied === true, false, JSON.stringify(receipt.worktree));
});

it("records a refused package check as unrun for want of a sandbox when host checks run bare", async () => {
	const root = project();
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.safety.sandbox = "off";
	const receipt = await settleWorktreeCoder({
		root,
		settings,
		request: { apply: "preserve" },
		events: toolCall("check-1", "bash", { command: "pancode extensions test pkg" }, "hub-confirm"),
	});
	deepStrictEqual(receipt.refusedPackageChecks, [
		{ command: "pancode extensions test pkg", status: "unattended", reason: "no_sandbox" },
	]);
});
