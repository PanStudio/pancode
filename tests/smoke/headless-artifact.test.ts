// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, doesNotMatch, match, ok, strictEqual } from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { inspectRunEvidence } from "../../src/domains/evidence/index.js";
import { initializeScratchHome } from "../harness/headless-run.js";
import {
	closeServer,
	hasToolExchange,
	seedOpenAICompatToolOrchestrator,
	startOpenAICompatFixture,
} from "../harness/openai-compat-fixture.js";
import { readRunJournal } from "../harness/run-journal.js";
import { makeScratchHome } from "../harness/scratch-env.js";

const CLI = new URL("../../dist/cli/index.js", import.meta.url).pathname;

function hasTool(request: Record<string, unknown>, name: string): boolean {
	return (
		Array.isArray(request.tools) &&
		request.tools.some((tool) => (tool as { function?: { name?: string } })?.function?.name === name)
	);
}

function assertArtifact(stdout: string): void {
	const events = stdout
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
	// The wire names the capability a gateway call ran and marks it `via: "gateway"`.
	const results = events.filter((event) => event.type === "tool_execution_end" && event.toolName === "artifact");
	strictEqual(results.length, 1);
	strictEqual(results[0].via, "gateway");
	strictEqual(results[0].isError, false);
	strictEqual(results[0].result.details.capability, "artifact");
	strictEqual(results[0].result.terminate, undefined);
	const calls = events.filter((event) => event.type === "tool_execution_start" && event.toolName === "artifact");
	strictEqual(calls.length, 1);
	strictEqual(calls[0].toolCallId, results[0].toolCallId);
	strictEqual(calls[0].via, "gateway");
	strictEqual(calls[0].args.kind, "report");
}

function run(args: string[], cwd: string, env: NodeJS.ProcessEnv) {
	return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
		execFile(
			process.execPath,
			[CLI, ...args],
			{ cwd, env, timeout: 40_000, maxBuffer: 2_000_000 },
			(error, stdout, stderr) => {
				if (error && typeof error.code !== "number") {
					reject(error);
					return;
				}
				resolve({ code: typeof error?.code === "number" ? error.code : 0, stdout, stderr });
			},
		);
	});
}

for (const scenario of ["clean", "recovered", "terminal-error"] as const) {
	test(`built headless artifact: ${scenario}`, async () => {
		const scratch = makeScratchHome("pancode-headless-artifact-");
		const fixture = await startOpenAICompatFixture("Wrote report artifact.", {
			toolCall: (request) => {
				if (!hasToolExchange(request)) {
					return {
						name: "gateway",
						arguments: { op: "call", capability: "artifact", args: { kind: "report", content: "fixture report\n" } },
					};
				}
				const msgs = JSON.stringify(request.messages);
				if (msgs.includes("Wrote report artifact.") && !msgs.includes("completion declared")) {
					return { name: "finish", arguments: { state: "done" }, id: "call-pancode-finish" };
				}
				return null;
			},
			usage: {
				prompt_tokens: 17,
				completion_tokens: 5,
				total_tokens: 22,
				prompt_tokens_details: { cached_tokens: 10 },
				completion_tokens_details: { reasoning_tokens: 2 },
			},
			...(scenario === "clean"
				? {}
				: {
						initialErrors: {
							count: 1,
							status: scenario === "recovered" ? 503 : 401,
							message: "fixture provider unavailable",
						},
					}),
		});
		try {
			const env = {
				...process.env,
				...scratch.env,
				TMPDIR: scratch.dir,
				NODE_ENV: "test",
				PANCODE_TEST_OPENAI_KEY: "fixture-key",
			};
			const workspace = join(scratch.dir, "workspace");
			mkdirSync(workspace);
			initializeScratchHome(scratch.dir);
			seedOpenAICompatToolOrchestrator(join(scratch.dir, "config"), fixture.url, "yolo");
			const direct = await run(
				[
					"run",
					"--output-format",
					"stream-json",
					"--autonomy",
					"yolo",
					"Write a report artifact containing exactly: fixture report",
				],
				workspace,
				env,
			);
			const succeeded = scenario !== "terminal-error";
			strictEqual(direct.code === 0, succeeded, direct.stderr);
			doesNotMatch(direct.stderr, /auto-build failed|receipt write failed/u);
			if (succeeded) {
				strictEqual(readFileSync(join(workspace, ".pancode/artifacts/REPORT.md"), "utf8"), "fixture report\n");
				assertArtifact(direct.stdout);
				match(direct.stdout, /Wrote report artifact\./u);
			}
			if (scenario === "recovered") {
				match(direct.stdout, /"stopReason":"error"/u);
				match(direct.stdout, /"phase":"recovered"/u);
			}
			strictEqual(
				fixture.requests.filter((request) => request.stream !== false).length,
				scenario === "clean" ? 3 : scenario === "recovered" ? 4 : 1,
			);
			ok(
				fixture.requests
					.filter((request) => request.stream !== false)
					.every((request) => hasTool(request, "gateway") && !hasTool(request, "artifact")),
			);
			// The sealed receipt is the durable account of the ending: it must
			// authenticate against its ledger row and agree with the exit status.
			const journal = readRunJournal(join(scratch.dir, "state"));
			ok(journal);
			strictEqual(journal.envelopes.size, 1);
			const envelope = [...journal.envelopes.values()][0];
			ok(envelope);

			strictEqual(envelope.exitCode, direct.code);
			strictEqual(envelope.outcome, succeeded ? "succeeded" : "failed");
			if (scenario === "clean") {
				// The run's calls live in its session, so its evidence reads the usage its settlement folded, not a zero (bt-31).
				const evidence = await inspectRunEvidence(join(scratch.dir, "state"), envelope.id);
				deepStrictEqual(evidence.totals?.tokens.fact, {
					measured: 66,
					estimated: 0,
					unknownCount: 0,
					absentCount: 0,
					coverage: { measured: 1, estimated: 0, unknown: 0 },
				});
			}
		} finally {
			await closeServer(fixture.server);
			scratch.cleanup();
		}
	});
}

// Issue #331 reported `[pancode:evidence] auto-build failed for run <id>:
// run ledger not found` on a healthy headless run under a fresh pinned state
// directory. A run is now assessed by its journal owner before its seal (#434),
// so this checks the sealed scope holds that assessment. It drives the shape without a model: the
// main agent dispatches one worker that reads a file and whose typed terminal report
// satisfies its result contract, then ends the turn with the artifact tool.
test("built headless artifact: a completed dispatch seals its assessment under a fresh pinned state dir", async () => {
	const scratch = makeScratchHome("pancode-headless-artifact-dispatch-");
	const report = JSON.stringify({
		summary: "worker done: nothing to change",
		completion: { state: "done", limitations: [], unverified: [] },
	});
	const fixture = await startOpenAICompatFixture(report, {
		// The worker's own conversation has no dispatch tool. It reads once, since a
		// worker that executes no tool leaves its obligation unmet, then gets the
		// typed artifact report with its completion (fleet design 4.3).
		toolCall: (request) => {
			if (!hasTool(request, "dispatch")) {
				return hasToolExchange(request) ? null : { name: "read", arguments: { path: "notes.md" } };
			}
			if (!hasToolExchange(request)) return { name: "dispatch", arguments: { task: "Say hello", agent: "wiki-writer" } };
			const msgs = JSON.stringify(request.messages);
			if (!msgs.includes("call-pancode-tool-2")) {
				return {
					name: "gateway",
					arguments: { op: "call", capability: "artifact", args: { kind: "report", content: "fixture report\n" } },
					id: "call-pancode-tool-2",
				};
			}
			const messages = Array.isArray(request.messages)
				? (request.messages as Array<{ role?: string; content?: unknown }>)
				: [];
			const parentReplied = messages.some(
				(message) => message.role === "assistant" && typeof message.content === "string" && message.content.length > 0,
			);
			if (parentReplied && !msgs.includes("call-pancode-finish")) {
				return { name: "finish", arguments: { state: "done" }, id: "call-pancode-finish" };
			}
			return null;
		},
	});
	try {
		const env = {
			...process.env,
			...scratch.env,
			TMPDIR: scratch.dir,
			NODE_ENV: "test",
			PANCODE_TEST_OPENAI_KEY: "fixture-key",
		};
		const workspace = join(scratch.dir, "workspace");
		mkdirSync(workspace);
		writeFileSync(join(workspace, "notes.md"), "nothing to change\n");
		initializeScratchHome(scratch.dir);
		seedOpenAICompatToolOrchestrator(join(scratch.dir, "config"), fixture.url, "yolo");
		// Pinned the way an outer harness pins it: an empty directory with no runs.json.
		const stateDir = mkdtempSync(join(scratch.dir, "pinned-state-"));
		const direct = await run(
			["run", "--output-format", "stream-json", "--autonomy", "yolo", "Dispatch a worker, then write a report artifact"],
			workspace,
			{ ...env, PANCODE_STATE_DIR: stateDir },
		);
		strictEqual(direct.code, 0, direct.stderr);
		doesNotMatch(direct.stderr, /auto-build failed|receipt write failed/u);
		match(direct.stdout, /"toolName":"dispatch"/u);
		assertArtifact(direct.stdout);
		strictEqual(readFileSync(join(workspace, ".pancode/artifacts/REPORT.md"), "utf8"), "fixture report\n");
		const streaming = fixture.requests.filter((request) => request.stream !== false);
		// Parent dispatch, worker read + reply, parent artifact call, parent closing reply + finish.
		strictEqual(streaming.length, 6);
		strictEqual(streaming.filter((request) => hasTool(request, "dispatch")).length, 4);
		ok(streaming.every((request) => !hasTool(request, "artifact")));
		ok(streaming.filter((request) => hasTool(request, "dispatch")).every((request) => hasTool(request, "gateway")));
		const journal = readRunJournal(stateDir);
		ok(journal);
		const dispatched = journal.runs.filter((receipt) => receipt.settled.agentId === "wiki-writer");
		strictEqual(dispatched.length, 1);
		strictEqual(dispatched[0]?.settled.outcome, "succeeded");
		strictEqual([...journal.envelopes.values()].filter((run) => run.agentId === "main-agent").length, 1);
		// The dispatched run sealed with its assessment, so its sealed scope is its evidence (#434).
		const evidence = await inspectRunEvidence(stateDir, dispatched[0]?.row.runId ?? "");
		strictEqual(evidence.integrity.state, "verified");
		ok(evidence.assessedAt !== null, JSON.stringify(evidence));
		strictEqual(evidence.settled?.outcome, "succeeded");
	} finally {
		await closeServer(fixture.server);
		scratch.cleanup();
	}
});
