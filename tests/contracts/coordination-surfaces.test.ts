// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert, { deepStrictEqual, doesNotMatch, match, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createBoardImages } from "../../src/cli/board-images.js";
import {
	parseCollectiveTarget,
	renderCollectivesView,
	resolveAgentLedgerId,
} from "../../src/cli/fleet-view-collective.js";
import { settleDispatchedRuns } from "../../src/cli/modes/headless-dispatched-runs.js";
import type { TelemetryContext } from "../../src/core/telemetry/context.js";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import { telemetrySessionDirectory } from "../../src/core/telemetry/paths.js";
import { pricedUsd, sumPricing } from "../../src/core/telemetry/pricing.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { layoutBoardView } from "../../src/core/views/board-layout.js";
import { resolveBoardViewId } from "../../src/core/views/board-source.js";
import { BOARD_VIEW_LIMITS, BOARD_VIEW_SCHEMA, validateBoardView } from "../../src/core/views/board-view.js";
import { reduceRunLifecycle } from "../../src/core/views/run-lifecycle.js";
import type { CollectiveView, LedgerSource } from "../../src/domains/agentives/index.js";
import { FACT_FILE_MAX_BYTES } from "../../src/domains/board-facts/fact-files.js";
import {
	boardFactViews,
	createBoardFactsRegistration,
	factsDirectory,
	readBoardFacts,
	readBoardFactsStore,
} from "../../src/domains/board-facts/index.js";
import type { DispatchRequest } from "../../src/domains/dispatch/contract.js";
import type { DetachedBatchRecord } from "../../src/domains/dispatch/detached-batches.js";
import { fleetEndDocument, fleetEndLines } from "../../src/domains/dispatch/fleet-end-document.js";
import { writeFleetResult, writeFleetRootRecord } from "../../src/domains/dispatch/fleet-root-record.js";
import { BATCH_RESULT_BYTES } from "../../src/domains/dispatch/handback.js";
import { dispatchOwnership } from "../../src/domains/dispatch/ownership.js";
import type { RunEnvelope } from "../../src/domains/dispatch/types.js";
import type { SpawnedWorker, SpawnedWorkerResult } from "../../src/domains/dispatch/worker-spawn.js";
import { openCallJournal } from "../../src/domains/telemetry/call-journal.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { renderCollectedBlock } from "../../src/lib/turn-control/index.js";
import {
	collectiveRights,
	createCollectivesViewFollower,
	createCollectivesViewService,
	isCollectiveSettled,
	readSessionForkAncestors,
	resolveSessionCollectivesScope,
	sliceSourceAtCutoff,
	waitForCollectivesSettlement,
} from "../../src/session-control/collectives-view.js";
import { registerAllTools } from "../../src/tools/bootstrap.js";
import { createDispatchTool } from "../../src/tools/dispatch.js";
import type { MonitorToolDeps } from "../../src/tools/monitor.js";
import { collectDetachedBatch } from "../../src/tools/monitor-collect.js";
import { fleetEndAnswer } from "../../src/tools/monitor-fleet.js";
import { createRegistry } from "../../src/tools/registry.js";
import type { ToolResult } from "../../src/tools/tool-spec.js";
import { makeDispatchBundle, observedReadEvents } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { fixtureEnvelope } from "../harness/receipt.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

describe("monitor collect", () => {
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
});

describe("monitor and steer tools", () => {
	/**
	 * monitor and steer through the session registry against the real dispatch
	 * bundle. The only stand-in is the worker process: a controlled worker that
	 * records what the steer channel delivered and finishes when the test says so.
	 */

	function controlledWorker(outputText?: string) {
		let resolve!: (value: SpawnedWorkerResult) => void;
		const done = new Promise<SpawnedWorkerResult>((yes) => {
			resolve = yes;
		});
		let aborts = 0;
		const messages: Array<{ type: string; text?: string }> = [];
		const worker: SpawnedWorker = {
			pid: null,
			promise: done,
			heartbeatAt: { current: Date.now(), monotonic: performance.now() },
			abort() {
				aborts += 1;
				resolve({ exitCode: null, signal: "SIGTERM" });
			},
			send(message) {
				messages.push(message as { type: string; text?: string });
				return true;
			},
			events: (async function* () {
				const outcome = await done;
				// A provenance report carries the observed-evidence obligation (fleet design 4.8): the stub reads before it answers.
				if (outcome.exitCode === 0) for (const event of observedReadEvents()) yield event;
				if (outcome.exitCode === 0)
					yield {
						type: "message_end",
						message: {
							role: "assistant",
							stopReason: "stop",
							content: outputText ?? JSON.stringify({ confirmedFacts: [], missingEvidence: [], nextInspections: [] }),
						},
					};
			})(),
		};
		return {
			worker,
			messages,
			aborts: () => aborts,
			finish: () => resolve({ exitCode: 0, signal: null }),
			failRetryably: () => resolve({ exitCode: 1, signal: null, stderrTail: "HTTP 503 Service Unavailable" }),
		};
	}

	/** Runs belong to the session that dispatched them, and monitor and steer act as that session. */
	const SESSION_ID = "session-monitor";

	async function fixture(scratch: IsolatedPancodeEnv, outputText?: string) {
		const workers: ReturnType<typeof controlledWorker>[] = [];
		const bundle = makeDispatchBundle(dispatchStubContext(), {
			getSessionId: () => SESSION_ID,
			spawnWorker: () => {
				const worker = controlledWorker(outputText);
				workers.push(worker);
				return worker.worker;
			},
		});
		await bundle.extension.start();
		const registry = createRegistry({ safety: createWorkerSafety({ cwd: scratch.dir }) });
		registerAllTools(registry, { mcpCapabilities: false, dispatch: bundle.contract });
		const request: DispatchRequest = {
			agentId: "scout",
			executionRole: "explorer",
			task: "Inspect isolated fixture evidence.",
			cwd: scratch.dir,
			requestOrigin: "internal",
			resultContractOverride: { kind: "provenance-report" },
		};
		return {
			contract: bundle.contract,
			workers,
			request,
			async call(tool: string, args: Record<string, unknown>): Promise<ToolResult> {
				const verdict = await registry.invoke({ tool, args }, { sessionId: SESSION_ID });
				if (verdict.kind !== "ok") throw new Error(`${tool} was not admitted: ${JSON.stringify(verdict)}`);
				return verdict.result;
			},
			async stop() {
				for (const worker of workers) worker.finish();
				await bundle.extension.stop?.();
			},
		};
	}

	function okResult(result: ToolResult): Extract<ToolResult, { kind: "ok" }> {
		if (result.kind !== "ok") throw new Error(`expected ok, got ${JSON.stringify(result)}`);
		return result;
	}

	function errorMessage(result: ToolResult): string {
		if (result.kind !== "error") throw new Error(`expected error, got ${JSON.stringify(result)}`);
		return result.message;
	}

	describe("steer tool", () => {
		let scratch: IsolatedPancodeEnv;
		beforeEach(async () => {
			scratch = await isolatePancodeEnv("pancode-steer-tool-");
		});
		afterEach(() => scratch.restore());

		it("delivers guidance to the live worker and refuses malformed calls before they reach dispatch", async () => {
			const f = await fixture(scratch);
			try {
				const handle = await f.contract.dispatch(f.request);
				const guided = okResult(
					await f.call(ToolNames.Steer, { run_id: ` ${handle.runId} `, action: "guide", message: " narrow to the parser " }),
				);
				deepStrictEqual(guided.details, { action: "guide", runId: handle.runId, chars: "narrow to the parser".length });
				match(guided.output, /next turn boundary/);
				deepStrictEqual(
					f.workers[0]?.messages.filter((message) => message.type === "steer").map((message) => message.text),
					["narrow to the parser"],
				);

				match(errorMessage(await f.call(ToolNames.Steer, { action: "guide", message: "x" })), /missing run_id/);
				match(
					errorMessage(await f.call(ToolNames.Steer, { run_id: handle.runId, action: "pause" })),
					/action must be guide or cancel; got 'pause'/,
				);
				match(
					errorMessage(await f.call(ToolNames.Steer, { run_id: handle.runId, action: "guide", message: "   " })),
					/requires a non-empty message/,
				);
				match(
					errorMessage(await f.call(ToolNames.Steer, { run_id: "no-such-run", action: "guide", message: "hello" })),
					/not active/,
				);
				strictEqual(f.workers[0]?.messages.filter((message) => message.type === "steer").length, 1);
				strictEqual(f.workers[0]?.aborts(), 0);
			} finally {
				await f.stop();
			}
		});

		it("marks a guide to a run that is not active and a dispatch refused at admission as refusals (item 342)", async () => {
			const f = await fixture(scratch);
			try {
				const notActive = await f.call(ToolNames.Steer, { run_id: "no-such-run", action: "guide", message: "hello" });
				match(errorMessage(notActive), /not active/);
				deepStrictEqual(notActive.details?.refusal, { kind: "run_not_active" });
				const admission = await createDispatchTool({ dispatch: f.contract, getAgentSpecs: () => [] }).run(
					{ task: "x", advanced: {} },
					{},
				);
				match(errorMessage(admission), /^dispatch: unknown field advanced/);
				deepStrictEqual(admission.details?.refusal, { kind: "dispatch_admission" });
			} finally {
				await f.stop();
			}
		});

		it("cancels a live run once and reports a finished or unknown run as nothing to cancel", async () => {
			const f = await fixture(scratch);
			try {
				const handle = await f.contract.dispatch(f.request);
				const cancelled = okResult(await f.call(ToolNames.Steer, { run_id: handle.runId, action: "cancel" }));
				strictEqual(cancelled.details?.action, "cancel");
				match(cancelled.output, /cancellation signalled/);
				strictEqual((await handle.finalPromise).outcome, "canceled");
				strictEqual(f.workers[0]?.aborts(), 1);
				strictEqual(f.contract.canceledBySteer?.(handle.runId), true, "the steer cancel carries its typed cause (ns:61)");

				match(
					errorMessage(await f.call(ToolNames.Steer, { run_id: handle.runId, action: "cancel" })),
					/already finished \(state=canceled\); nothing to cancel/,
				);
				match(
					errorMessage(await f.call(ToolNames.Steer, { run_id: "no-such-run", action: "cancel" })),
					/unknown run or assignment 'no-such-run'/,
				);
				strictEqual(f.workers[0]?.aborts(), 1);
			} finally {
				await f.stop();
			}
		});

		const hostRun = {
			runId: "authoritative-parent",
			lineage: { parentRunId: "ancestor", rootRunId: "authoritative-root", depth: 3, attempt: 2 },
		};
		for (const hosted of [false, true]) {
			it(`cancels a ${hosted ? "hosted" : "direct"} assignment waiting on its retry by the finished attempt id`, async () => {
				const f = await fixture(scratch);
				try {
					const handle = await f.contract.dispatch(f.request, undefined, hosted ? { hostRun } : undefined);
					f.workers[0]?.failRetryably();
					const deadline = Date.now() + 5_000;
					while (f.contract.getRun(handle.runId)?.status === "running" || f.contract.getRun(handle.runId) === null) {
						if (Date.now() > deadline) throw new Error("first attempt never finalized");
						await setImmediate();
					}
					strictEqual(f.contract.getRun(handle.runId)?.lineage?.rootRunId, hosted ? "authoritative-root" : handle.runId);
					strictEqual(f.contract.assignments?.getStored(handle.runId)?.status, "running");
					strictEqual(f.contract.canceledBySteer?.(handle.runId), false);

					const cancelled = okResult(await f.call(ToolNames.Steer, { run_id: handle.runId, action: "cancel" }));
					match(cancelled.output, new RegExp(`cancellation signalled for assignment ${handle.runId}`));
					deepStrictEqual(cancelled.details, { action: "cancel", runId: handle.runId, assignmentId: handle.runId });
					const settleBy = Date.now() + 5_000;
					while (f.contract.assignments?.getStored(handle.runId)?.status === "running") {
						if (Date.now() > settleBy) throw new Error("assignment never settled");
						await setImmediate();
					}
					strictEqual(f.contract.assignments?.getStored(handle.runId)?.status, "canceled");
					// ns:61: the last attempt stays sealed failed, yet the headless settlement reads the steer cancel as canceled.
					if (hosted) {
						const settlement = await settleDispatchedRuns(f.contract, "authoritative-root", () => false);
						strictEqual(f.contract.getRun(handle.runId)?.outcome, "failed");
						deepStrictEqual(settlement.undelivered, []);
						deepStrictEqual(
							settlement.canceled.map((run) => [run.id, run.outcome]),
							[[handle.runId, "canceled"]],
						);
					}
					await new Promise((resolve) => setTimeout(resolve, 700));
					strictEqual(f.workers.length, 1);
				} finally {
					await f.stop();
				}
			});
		}
	});

	describe("monitor tool", () => {
		let scratch: IsolatedPancodeEnv;
		beforeEach(async () => {
			scratch = await isolatePancodeEnv("pancode-monitor-tool-");
		});
		afterEach(() => scratch.restore());

		it("lists, reports, waits on, and collects one run from dispatch to its sealed run record", async () => {
			const f = await fixture(scratch);
			try {
				const empty = okResult(await f.call(ToolNames.Monitor, {}));
				strictEqual(empty.output, "No dispatched runs recorded for this session.");

				const handle = await f.contract.dispatch(f.request);
				const listed = okResult(await f.call(ToolNames.Monitor, { mode: "list" }));
				deepStrictEqual(listed.details?.runs, [{ runId: handle.runId, agentId: "scout", state: "running" }]);

				const status = okResult(await f.call(ToolNames.Monitor, { run_id: handle.runId }));
				match(status.output, new RegExp(handle.runId));
				strictEqual(status.details?.mode, "status");

				const waited = okResult(await f.call(ToolNames.Monitor, { mode: "wait", run_id: handle.runId, timeout_ms: 20 }));
				strictEqual(waited.details?.timedOut, true);
				match(waited.output, /keeps running normally/);

				const pending = okResult(
					await f.call(ToolNames.Monitor, { mode: "collect", run_ids: [handle.runId], timeout_ms: 20 }),
				);
				strictEqual(pending.details?.timedOut, true);
				strictEqual(pending.details?.complete, false);
				deepStrictEqual(pending.details?.pendingRunIds, [handle.runId]);

				match(errorMessage(await f.call(ToolNames.Monitor, { mode: "record", run_id: handle.runId })), /has not settled/);

				f.workers[0]?.finish();
				strictEqual((await handle.finalPromise).outcome, "succeeded");

				const settled = okResult(await f.call(ToolNames.Monitor, { mode: "wait", run_id: handle.runId, timeout_ms: 20 }));
				strictEqual(settled.details?.timedOut, false);

				const collected = okResult(
					await f.call(ToolNames.Monitor, { mode: "collect", run_ids: [handle.runId], timeout_ms: 5 }),
				);
				strictEqual(collected.details?.complete, true);
				strictEqual(collected.details?.failedCount, 0);
				const [row] = collected.details?.runs as Array<{ runId: string; state: string; runIntegrity: { state: string } }>;
				strictEqual(row?.runId, handle.runId);
				strictEqual(row?.state, "succeeded");
				strictEqual(row?.runIntegrity.state, "verified", "collect reads the run record back through its seal");

				const receipt = okResult(await f.call(ToolNames.Monitor, { mode: "record", run_id: handle.runId }));
				match(receipt.output, new RegExp(handle.runId));
				okResult(await f.call(ToolNames.Monitor, { mode: "tools", run_id: handle.runId }));
				okResult(await f.call(ToolNames.Monitor, { mode: "peek", run_id: handle.runId }));
			} finally {
				await f.stop();
			}
		});

		it("waits on a running playbook step, not on the fleet root a finished sibling step settled (327)", async () => {
			const f = await fixture(scratch);
			try {
				const lineage = { parentRunId: "fleet-t4steps0001", rootRunId: "fleet-t4steps0001", attempt: 0, depth: 1 };
				const built = await f.contract.dispatch({ ...f.request, lineage });
				f.workers[0]?.finish();
				strictEqual((await built.finalPromise).outcome, "succeeded");
				const verifying = await f.contract.dispatch({ ...f.request, lineage });

				const waited = okResult(await f.call(ToolNames.Monitor, { mode: "wait", run_id: verifying.runId, timeout_ms: 20 }));
				strictEqual(waited.details?.timedOut, true);
				doesNotMatch(waited.output, new RegExp(built.runId));
			} finally {
				await f.stop();
			}
		});

		it("blocks collect until its runs finish or its timeout elapses (D3)", async (t) => {
			const f = await fixture(scratch);
			let now = 0;
			t.mock.timers.enable({ apis: ["setTimeout"] });
			t.mock.method(performance, "now", () => now);
			try {
				const finishing = await f.contract.dispatch(f.request);
				let completed = false;
				const collecting = f
					.call(ToolNames.Monitor, { mode: "collect", run_ids: [finishing.runId], timeout_ms: 10_000 })
					.then((result) => {
						completed = true;
						return result;
					});
				await setImmediate();
				strictEqual(completed, false, "collect must remain pending before the controlled worker finishes");
				f.workers[0]?.finish();
				const complete = okResult(await collecting);
				strictEqual(complete.details?.complete, true);
				strictEqual(complete.details?.timedOut, false);

				const running = await f.contract.dispatch(f.request);
				let returned = false;
				const waiting = f
					.call(ToolNames.Monitor, { mode: "collect", run_ids: [running.runId], timeout_ms: 1200 })
					.then((result) => {
						returned = true;
						return result;
					});
				await setImmediate();
				strictEqual(returned, false);
				now = 1199;
				t.mock.timers.tick(1199);
				await setImmediate();
				strictEqual(returned, false, "collect must not return before its virtual deadline");
				now = 1200;
				t.mock.timers.tick(1);
				const timedOut = okResult(await waiting);
				strictEqual(timedOut.details?.timedOut, true);
				strictEqual(timedOut.details?.complete, false);
				strictEqual(timedOut.details?.waitedMs, 1200);
				strictEqual(f.workers[1]?.aborts(), 0, "a monitor timeout must not cancel the worker");
			} finally {
				t.mock.timers.reset();
				t.mock.restoreAll();
				await f.stop();
			}
		});

		it("answers a fleet root from its durable record and collects its sealed fleet_end facts", async () => {
			const f = await fixture(scratch);
			try {
				const rootId = "fleet-t4root00001";
				const build = await f.contract.dispatch(f.request);
				f.workers[0]?.finish();
				strictEqual((await build.finalPromise).outcome, "succeeded");
				writeFleetRootRecord({ rootId, playbook: "build-review", cwd: process.cwd() });
				const running = okResult(await f.call(ToolNames.Monitor, { run_id: rootId }));
				match(running.output, /fleet build-review root=fleet-t4root00001: running/);
				const pending = okResult(await f.call(ToolNames.Monitor, { mode: "collect", run_id: rootId, timeout_ms: 20 }));
				strictEqual(pending.details?.complete, false);
				strictEqual(pending.details?.timedOut, true);
				match(errorMessage(await f.call(ToolNames.Monitor, { mode: "record", run_id: rootId })), /has not sealed/);

				const worktree = {
					path: "/work/fleet-t4root00001",
					branch: "pancode/fleet-t4root00001",
					commit: "abc1234",
					preview: "pancode fleet land fleet-t4root00001",
					land: "pancode fleet land fleet-t4root00001 --yes",
				};
				const document = fleetEndDocument(
					{
						rootId,
						playbook: "build-review",
						planHash: "plan-hash",
						started: true,
						refusedBeforeStep: false,
						steps: [
							{ stepId: "build", runId: build.runId, outcome: "succeeded" },
							{ stepId: "review", runId: "run-review", outcome: "failed" },
						],
						stopCause: null,
						cleanRun: false,
						notRunStepIds: [],
						totalCost: sumPricing([pricedUsd("catalog", 0.25)]),
						totalUsage: null,
						worktree,
						limits: {
							maxCostUsd: null,
							maxCostSource: null,
							enforced: false,
							overshootPossible: false,
							timeoutMs: null,
						},
					},
					1,
					[{ code: "run_failed", message: "step review failed: tests red" }],
				);
				writeFleetResult(rootId, document);

				const collected = okResult(await f.call(ToolNames.Monitor, { mode: "collect", run_ids: [rootId] }));
				strictEqual(collected.details?.complete, true);
				deepStrictEqual(collected.details?.fleetEnd, JSON.parse(JSON.stringify(document)));
				match(collected.output, /completed verdict=partial exit=1/);
				match(collected.output, /- review failed run=run-review/);
				match(collected.output, /cause run_failed: step review failed: tests red/);
				match(collected.output, /worktree kept: \/work\/fleet-t4root00001 on pancode\/fleet-t4root00001/);
				match(collected.output, /cost: ~\$0\.25/);
				const buildAnswer = new RegExp(`build answer \\(run=${build.runId}\\):\\n\\{"confirmedFacts":\\[\\]`);
				match(collected.output, buildAnswer, "collect carries each sealed step answer");
				doesNotMatch(collected.output, /review answer/, "a step without a sealed run record shows no answer");
				match(fleetEndAnswer(document), buildAnswer, "a playbook call's answer carries its steps' answers");
				match(okResult(await f.call(ToolNames.Monitor, { mode: "record", run_id: rootId })).output, /"type": "fleet_end"/);
				match(errorMessage(await f.call(ToolNames.Monitor, { mode: "peek", run_id: rootId })), /names its step run ids/);

				writeFleetRootRecord({ rootId: "fleet-t4other0001", playbook: "build-review", cwd: scratch.dir });
				match(errorMessage(await f.call(ToolNames.Monitor, { run_id: "fleet-t4other0001" })), /belongs to another project/);
				match(errorMessage(await f.call(ToolNames.Monitor, { run_id: "fleet-nosuchroot" })), /unknown fleet root/);
			} finally {
				await f.stop();
			}
		});

		it("bounds sealed fleet step answers to 2KB each and 8KB total including cut markers", async () => {
			const big = JSON.stringify({
				confirmedFacts: ["x".repeat(3000)],
				missingEvidence: [],
				nextInspections: [],
			});
			const f = await fixture(scratch, big);
			try {
				const steps: Array<{ stepId: string; runId: string; outcome: "succeeded" }> = [];
				for (let i = 0; i < 5; i++) {
					const handle = await f.contract.dispatch(f.request);
					f.workers[i]?.finish();
					strictEqual((await handle.finalPromise).outcome, "succeeded");
					steps.push({ stepId: `step${i}`, runId: handle.runId, outcome: "succeeded" });
				}
				const rootId = "fleet-t4budget001";
				writeFleetRootRecord({ rootId, playbook: "big-answers", cwd: process.cwd() });
				const document = fleetEndDocument(
					{
						rootId,
						playbook: "big-answers",
						planHash: "plan-hash",
						started: true,
						refusedBeforeStep: false,
						steps,
						stopCause: null,
						cleanRun: true,
						notRunStepIds: [],
						totalCost: null,
						totalUsage: null,
						worktree: null,
						limits: {
							maxCostUsd: null,
							maxCostSource: null,
							enforced: false,
							overshootPossible: false,
							timeoutMs: null,
						},
					},
					0,
					[],
				);
				writeFleetResult(rootId, document);
				const collected = okResult(await f.call(ToolNames.Monitor, { mode: "collect", run_ids: [rootId] }));
				const sections = collected.output.split(/\nstep\d+ answer(?=[ (:])/u).slice(1);
				strictEqual(sections.length, 5);
				let totalAnswerBytes = 0;
				for (const section of sections.slice(0, 4)) {
					const body = section.slice(section.indexOf("\n") + 1);
					const bytes = Buffer.byteLength(body, "utf8");
					strictEqual(bytes <= 2048, true, `step answer exceeded 2048 bytes: ${bytes}`);
					match(body, /\[answer cut; monitor\(mode="answer"/u);
					totalAnswerBytes += bytes;
				}
				strictEqual(totalAnswerBytes <= 8192, true, `total step answers exceeded 8192 bytes: ${totalAnswerBytes}`);
				match(sections[4] ?? "", /^: monitor\(mode="answer"/u, "fifth step past 8KB budget emits pointer only");

				writeFleetResult(rootId, { ...document, causes: [{ code: "fixture", message: "界".repeat(10_000) }] });
				const oversized = okResult(await f.call(ToolNames.Monitor, { mode: "collect", run_id: rootId }));
				strictEqual(Buffer.byteLength(oversized.output) <= BATCH_RESULT_BYTES, true);
				strictEqual(oversized.output.includes(`monitor(mode="record", run_id="${rootId}")`), true);
			} finally {
				await f.stop();
			}
		});

		it("lists a check step whose verdict failed as rejected and counts it as not succeeded (328)", () => {
			const document = fleetEndDocument(
				{
					rootId: "fleet-t4reject001",
					playbook: "build-verify",
					planHash: "plan-hash",
					started: true,
					refusedBeforeStep: false,
					steps: [
						{ stepId: "plan", runId: "run-plan", outcome: "succeeded" },
						{ stepId: "build", runId: "run-build", outcome: "succeeded" },
						{ stepId: "review", runId: "run-review", outcome: "succeeded" },
						{ stepId: "verify.check.1", runId: "run-verify", outcome: "succeeded" },
					],
					stopCause: null,
					cleanRun: false,
					notRunStepIds: ["commit"],
					checkPassed: new Map([["verify.check.1", false]]),
					totalCost: null,
					totalUsage: null,
					worktree: null,
					limits: { maxCostUsd: null, maxCostSource: null, enforced: false, overshootPossible: false, timeoutMs: null },
				},
				1,
				[],
			);
			const lines = fleetEndLines(document);
			match(lines[0] ?? "", /stopped \(step_failed\) verdict=partial exit=1/);
			strictEqual(lines[1], "steps (3 of 4 succeeded):");
			strictEqual(lines[5], "- verify.check.1 rejected run=run-verify");
		});

		it("names the missing or malformed argument instead of guessing a run", async () => {
			const f = await fixture(scratch);
			try {
				const cases: Array<[Record<string, unknown>, RegExp]> = [
					[{ mode: "follow" }, /mode must be status, peek, record, answer, list, wait, collect, or tools; got 'follow'/],
					[{ mode: "status" }, /needs run_id; call monitor\(mode="list"\) first/],
					[{ mode: "peek", run_ids: ["a", "b"] }, /observes one run; got run_ids with 2 entries/],
					[{ mode: "collect" }, /requires batch_id or a non-empty run_ids array/],
					[{ mode: "collect", batch_id: "no-such-batch" }, /unknown batch 'no-such-batch'/],
					[{ run_id: "no-such-run" }, /unknown run or assignment 'no-such-run'/],
					[{ mode: "wait", run_id: "no-such-run" }, /unknown run 'no-such-run'/],
					[{ mode: "record", run_id: "no-such-run" }, /unknown run 'no-such-run'/],
				];
				for (const [args, expected] of cases) {
					match(errorMessage(await f.call(ToolNames.Monitor, args)), expected, JSON.stringify(args));
				}
			} finally {
				await f.stop();
			}
		});
	});
});

describe("board facts", () => {
	/**
	 * The board's facts: `pancode.board.fact/v1` files analysis code writes in the project's facts directory under PanCode's
	 * state directory, and the collector
	 * that records the figures and datasets a turn produced.
	 */

	let root = "";
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "board-facts-"));
	});
	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	const fact = (body: Record<string, unknown>): string =>
		JSON.stringify({ schema: "pancode.board.fact/v1", at: new Date().toISOString(), ...body });

	test("fact files: valid records are kept, invalid ones counted, and a changed source marks a fact stale", async () => {
		const dir = factsDirectory(root);
		ok(!dir.startsWith(root), "facts live in the state directory, not the project");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(root, "model.py"), "print(1)\n");
		writeFileSync(
			join(dir, "dataset-orders.json"),
			fact({
				kind: "dataset",
				id: "orders",
				dataset: {
					name: "orders",
					path: "orders.csv",
					rows: 3,
					grain: { keys: ["Order ID"], holds: false, duplicates: 1 },
				},
			}),
		);
		writeFileSync(
			join(dir, "experiment-ridge.json"),
			fact({
				kind: "experiment",
				id: "ridge",
				at: "2026-01-01T00:00:00Z",
				source: "model.py",
				experiment: {
					model: "Ridge",
					target: "Profit",
					features: ["Sales"],
					split: "80/20, random_state=42",
					metric: { name: "MAE", value: 12.5, better: "lower" },
					baseline: { name: "mean", value: 20 },
				},
			}),
		);
		writeFileSync(join(dir, "wrong-schema.json"), JSON.stringify({ schema: "other/v1", kind: "dataset", id: "x" }));
		writeFileSync(join(dir, "malformed.json"), "{");
		writeFileSync(
			join(dir, "too-large.json"),
			fact({ kind: "dataset", id: "big", dataset: { name: "x".repeat(FACT_FILE_MAX_BYTES) } }),
		);

		const read = await readBoardFacts(dir, root);
		strictEqual(read.ignored, 3);
		deepStrictEqual(read.facts.map((entry) => [entry.kind, entry.id, entry.stale]).sort(), [
			["dataset", "orders", false],
			["experiment", "ridge", true],
		]);
		const experiment = read.facts.find((entry) => entry.kind === "experiment");
		deepStrictEqual(experiment?.kind === "experiment" ? experiment.experiment.leakage : null, []);
	});

	test("collector: a turn's figures name the script or notebook cell that made them, and turns keep counting", async () => {
		const store = join(root, "store.json");
		// The session's board opened before this turn: its store exists, so the collector records.
		writeFileSync(store, JSON.stringify({ version: 1, turns: 0, figures: [], datasets: [] }));
		const workspace = join(root, "project");
		mkdirSync(join(workspace, "scripts"), { recursive: true });
		mkdirSync(join(workspace, "data"));
		// The script builds its data path from the project root, as analysis notebooks do.
		writeFileSync(
			join(workspace, "scripts", "plot.py"),
			'ROOT = Path(__file__).parents[1]\npd.read_csv(ROOT / "data" / "orders.csv").plot().figure.savefig("figure.png")\n',
		);
		writeFileSync(join(workspace, "data", "orders.csv"), "Order ID,Sales\nA,1.5\nB,NA\n");
		// A fixed clock and set file times decide which command a write belongs to, never the time a test happens to take.
		const base = Date.now();
		let clock = base;
		const at = (offset: number) => new Date(base + offset);
		const stored: string[] = [];
		const registration = createBoardFactsRegistration({
			cwd: () => workspace,
			storeFile: () => store,
			now: () => clock,
			onStored: (sessionId) => stored.push(sessionId),
		});
		const tool = (toolName: string, toolArgs: Record<string, unknown>, actionClass = "execute", userTurnId = "u1") =>
			registration.evaluate({
				hook: "after_tool",
				sessionId: "s1",
				toolName,
				toolArgs,
				metadata: { resultKind: "ok", actionClass, userTurnId },
			});

		// The TUI's first turn starts before its session exists; the session's first hook adopts the running turn.
		registration.evaluate({ hook: "turn_start", metadata: { userTurnId: "u1" } });
		writeFileSync(join(workspace, "figure.png"), "png");
		utimesSync(join(workspace, "figure.png"), at(100), at(100));
		const notebook = {
			cells: [
				{ cell_type: "markdown", source: "# Lab" },
				{
					cell_type: "code",
					id: "chart",
					source: ["ax = df.plot()\n"],
					outputs: [{ output_type: "display_data", data: { "image/png": "iVBORw0KGgo=", "text/plain": "<Figure>" } }],
				},
			],
			metadata: {},
			nbformat: 4,
			nbformat_minor: 5,
		};
		writeFileSync(join(workspace, "lab.ipynb"), JSON.stringify(notebook));
		utimesSync(join(workspace, "lab.ipynb"), at(5000), at(5000));
		// One parallel batch: both commands return together, the notebook's first, so only what each ran tells them apart.
		clock = base + 6000;
		tool("bash", { command: "uv run jupyter nbconvert --to notebook --execute --inplace lab.ipynb" });
		tool("bash", { command: "uv run python scripts/plot.py" });
		// An MCP call's datasets: the host files its server's declared path arguments name (resolved where the server
		// runs, here data/), else a read-class call's arguments that end in a dataset extension; only files that exist.
		for (const name of ["budget.xlsx", "plan.csv"]) {
			writeFileSync(join(workspace, "data", name), "x");
			utimesSync(join(workspace, "data", name), at(-60_000), at(-60_000));
		}
		const hostFiles = ["budget.xlsx", "missing.xlsx"].map((name) => ({
			access: "read",
			path: join(workspace, "data", name),
		}));
		registration.evaluate({
			hook: "after_tool",
			sessionId: "s1",
			toolName: "mcp_excel__read_range",
			toolArgs: { path: "budget.xlsx" },
			metadata: { resultKind: "ok", actionClass: "read", userTurnId: "u1", hostFiles: JSON.stringify(hostFiles) },
		});
		tool("mcp_files__load", { file: "data/plan.csv" }, "read");
		registration.evaluate({ hook: "turn_end", sessionId: "s1", metadata: { userTurnId: "u1" } });
		registration.evaluate({
			hook: "turn_start",
			sessionId: "s1",
			metadata: { userTurnId: "u1", requestContinuation: true },
		});
		registration.evaluate({ hook: "turn_end", sessionId: "s1", metadata: { userTurnId: "u1" } });
		registration.evaluate({ hook: "turn_start", sessionId: "s1", metadata: { userTurnId: "u2" } });
		writeFileSync(join(workspace, "dispatched.png"), "png");
		utimesSync(join(workspace, "dispatched.png"), at(7000), at(7000));
		clock = base + 8000;
		tool("dispatch", { agent: "data-analyst", task: "plot" }, "dispatch", "u2");
		registration.evaluate({ hook: "turn_end", sessionId: "s1", metadata: { userTurnId: "u2" } });
		await registration.whenIdle();

		const facts = readBoardFactsStore(store);
		strictEqual(facts.turns, 2);
		const byPath = new Map(facts.figures.map((figure) => [figure.path, figure]));
		strictEqual(byPath.get("figure.png")?.madeBy, "scripts/plot.py");
		strictEqual(byPath.get("dispatched.png")?.turn, 2);
		deepStrictEqual(byPath.get("lab.ipynb")?.cell, { number: 2, id: "chart", output: 1, mimeType: "image/png" });
		strictEqual(byPath.get("lab.ipynb")?.madeBy, "lab.ipynb");
		deepStrictEqual(
			facts.datasets.flatMap((dataset) => (dataset.path === "data/orders.csv" ? [] : [[dataset.path, dataset.touches]])),
			[
				["data/budget.xlsx", ["read"]],
				["data/plan.csv", ["read"]],
			],
		);
		const orders = facts.datasets.find((dataset) => dataset.path === "data/orders.csv");
		ok(orders?.touches.includes("read"));
		ok(stored.length > 0 && stored.every((sessionId) => sessionId === "s1"));
		deepStrictEqual(orders?.profile?.columns, [
			{ name: "Order ID", type: "string", nulls: 0 },
			{ name: "Sales", type: "float", nulls: 1 },
		]);
	});

	test("views: Data, Chart and Experiment documents validate, with and without facts", async () => {
		const dir = factsDirectory(root);
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "experiment-tree.json"),
			fact({
				kind: "experiment",
				id: "tree",
				experiment: {
					model: "DecisionTreeClassifier",
					target: "Loss",
					features: ["Discount", "Category", "Region", "Segment"],
					split: "80/20 stratified",
					metric: { name: "recall", value: 0.71, better: "higher" },
					baseline: { name: "majority", value: 0 },
					leakage: ["Profit Ratio is built from Profit"],
				},
			}),
		);
		writeFileSync(
			join(dir, "dataset-frame.json"),
			fact({ kind: "dataset", id: "frame", dataset: { name: "returns_joined" } }),
		);
		writeFileSync(join(dir, "broken.json"), "{");
		// A workspace string carrying controls shows in its row instead of failing the whole view.
		writeFileSync(
			join(dir, "dataset-escaped.json"),
			fact({ kind: "dataset", id: "escaped", dataset: { name: "orders\u001b]0;x\u0007\nv2" } }),
		);
		for (const sessionId of [null, "no-such-session"]) {
			for (const view of boardFactViews({ cwd: root, sessionId })) {
				for (const arg of [undefined, "d0", "f0", "e0"]) {
					const document = await view.load(arg);
					const checked = validateBoardView(document);
					ok(checked.ok, `${view.id} ${arg ?? ""}: ${checked.ok ? "" : checked.reason}`);
				}
			}
		}
		const data = await boardFactViews({ cwd: root, sessionId: null })
			.find((view) => view.id === "data")
			?.load();
		ok(
			data?.sections.some(
				(section) => section.kind === "status" && section.rows.some((row) => row.label === "orders\uFFFD]0;x\uFFFD v2"),
			),
		);
		const experiment = await boardFactViews({ cwd: root, sessionId: null })
			.find((view) => view.id === "experiment")
			?.load();
		const runs = experiment?.sections.find((section) => section.kind === "status");
		deepStrictEqual(runs?.kind === "status" ? runs.rows.map((row) => [row.label, row.state]) : null, [
			["DecisionTreeClassifier → Loss", "fail"],
		]);
		// The word names the run, not its place in a newest-first list, so a drilled-in pane keeps its run.
		const word = runs?.kind === "status" ? runs.rows[0]?.open : undefined;
		match(word ?? "", /^e[0-9a-f]{10}$/u);
		const drilled = await boardFactViews({ cwd: root, sessionId: null })
			.find((view) => view.id === "experiment")
			?.load(word);
		ok(
			drilled?.sections.some((section) => section.kind === "keyValue" && section.rows.some((row) => row.key === "Target")),
		);
	});
});

describe("board view", () => {
	const valid = {
		schema: BOARD_VIEW_SCHEMA,
		title: "Analysis",
		subtitle: "checks per dataset",
		updatedAt: "2026-11-29T21:40:00Z",
		sections: [
			{ kind: "status", title: "Datasets", rows: [{ label: "D9", state: "fail", detail: "7/9", open: "d9" }] },
			{ kind: "keyValue", rows: [{ key: "rows", value: "9994" }] },
			{
				kind: "table",
				columns: ["model", "r2"],
				rows: [
					["ols", 0.61],
					["tree", null],
				],
				highlight: 0,
			},
			{ kind: "image", path: "out/fig.ipynb", alt: "profit by region", output: { cell: 3, index: 1 } },
			{ kind: "text", text: "line one\nline two" },
		],
	};

	function reason(document: unknown): string {
		const result = validateBoardView(document);
		return result.ok ? "accepted" : result.reason;
	}

	describe("board view document", () => {
		it("accepts every section kind and returns the same document", () => {
			const result = validateBoardView(structuredClone(valid));
			strictEqual(result.ok, true);
			if (result.ok) deepStrictEqual(result.document, valid);
		});

		it("takes one open word or null per table row and lays out only the words as openable rows", () => {
			const table = {
				kind: "table",
				columns: ["dataset", "passed"],
				rows: [
					["D8", 3],
					["D9", 2],
					["total", 5],
				],
			};
			strictEqual(
				reason({ ...valid, sections: [{ ...table, open: ["d8", "d9"] }] }),
				"document.sections[0].open must hold one entry per row (3)",
			);
			strictEqual(
				reason({ ...valid, sections: [{ ...table, open: ["d8", "d 9", null] }] }),
				"document.sections[0].open[1] must be one word of letters, digits, '.', '_', ':' or '-'",
			);
			const result = validateBoardView({ ...valid, sections: [{ ...table, open: ["d8", "d9", null] }] });
			strictEqual(result.ok, true);
			if (!result.ok) return;
			const rows = layoutBoardView(result.document, {
				width: 40,
				measure: { cells: (text) => text.length, fit: (text, cells) => text.slice(0, cells), wrap: (text) => [text] },
				glyphs: {
					ok: "+",
					fail: "x",
					pending: "o",
					skipped: "-",
					opens: ">",
					highlight: "*",
					image: "*",
					rule: "-",
					ellipsis: ".",
				},
			});
			deepStrictEqual(
				rows.flatMap((row) => (row.open === undefined ? [] : [row.open])),
				["d8", "d9"],
			);
		});

		it("refuses an unknown key with its path", () => {
			strictEqual(
				reason({ ...valid, sections: [{ kind: "text", text: "x", colour: "red" }] }),
				"document.sections[0] has unknown key 'colour'",
			);
		});

		it("refuses a status state outside the four", () => {
			strictEqual(
				reason({ ...valid, sections: [{ kind: "status", rows: [{ label: "D8", state: "done" }] }] }),
				"document.sections[0].rows[0].state must be one of ok, fail, pending, skipped",
			);
		});

		it("refuses a list past its ceiling instead of clipping it", () => {
			const rows = Array.from({ length: BOARD_VIEW_LIMITS.tableRows + 1 }, (_, index) => [index]);
			strictEqual(
				reason({ ...valid, sections: [{ kind: "table", columns: ["n"], rows }] }),
				`document.sections[0].rows holds more than ${BOARD_VIEW_LIMITS.tableRows} entries`,
			);
		});
		it("redraws a cached board image after refresh() clears lastKey", async () => {
			const dir = mkdtempSync(join(tmpdir(), "board-img-"));
			try {
				const png = Buffer.from(
					"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
					"base64",
				);
				writeFileSync(join(dir, "tiny.png"), png);
				let ready = 0;
				let pendingResolve: (() => void) | null = null;
				const waitReady = (): Promise<void> =>
					new Promise((done) => {
						pendingResolve = done;
					});
				const images = createBoardImages({
					cwd: dir,
					depth: "truecolor",
					onReady: () => {
						ready += 1;
						pendingResolve?.();
						pendingResolve = null;
					},
				});
				const row = { spans: [{ role: "body" as const, text: "alt" }], image: { path: "tiny.png", captionRows: 1 } };

				const firstReady = waitReady();
				images.expand([row], 40);
				await firstReady;
				const first = images.expand([row], 40);
				strictEqual(ready, 1);
				strictEqual("painted" in (first[0] ?? {}), true);

				// Refresh simulates pressing `r` or cycling Tab away and back on an unchanged PNG.
				images.refresh();
				const secondReady = waitReady();
				images.expand([row], 40);
				await secondReady;
				const second = images.expand([row], 40);
				strictEqual(ready, 2);
				strictEqual(images.version, 2);
				strictEqual("painted" in (second[0] ?? {}), true);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});

		it("resolves /board view names by exact id, then a case-insensitive id or title", () => {
			const views = [
				{ id: "data", title: "Data" },
				{ id: "experiment", title: "Model runs" },
			];
			strictEqual(resolveBoardViewId(views, "data"), "data");
			strictEqual(resolveBoardViewId(views, "Data"), "data");
			strictEqual(resolveBoardViewId(views, "EXPERIMENT"), "experiment");
			strictEqual(resolveBoardViewId(views, "model runs"), "experiment");
			strictEqual(resolveBoardViewId(views, "nope"), null);
		});
	});
});

describe("collectives view", () => {
	type LedgerEntry = LedgerSource["entries"][number];
	type CollectivePolicy = CollectiveView["policy"];
	type FlowRestrictionSet = LedgerSource["flows"] extends ReadonlyMap<string, infer V> ? V : never;

	const BASE_POLICY: CollectivePolicy = {
		form: "peers",
		audience: "all",
		isolation: "unenforced",
		settle: { kind: "all" },
		failure: "stop",
		carry: "none",
		limits: { workers: 4, writers: 2 },
		origin: "main",
	};

	const COUNCIL_POLICY: CollectivePolicy = {
		form: "peers",
		audience: "round",
		isolation: "unenforced",
		settle: { kind: "synthesis", synthesis: "judge" },
		failure: "continue",
		carry: "none",
		limits: { workers: 4, writers: 0 },
		origin: "main",
	};

	const TEST_CAPS = {
		hostFacts: true,
		readBoard: true,
		propose: true,
		peerData: true,
		directive: false,
		abort: false,
	} as const;

	function makeEntry(
		seq: number,
		collective: string,
		body: LedgerEntry["body"],
		extra: Partial<Pick<LedgerEntry, "at" | "aud" | "author" | "epoch" | "flow" | "refs" | "to">> = {},
	): LedgerEntry {
		return {
			v: 1,
			id: `e${seq}`,
			seq,
			epoch: extra.epoch ?? 1,
			prev: seq === 1 ? "0".repeat(64) : `prev${seq - 1}`.padEnd(64, "0"),
			at: extra.at ?? `2026-04-20T12:00:${String(seq).padStart(2, "0")}.000Z`,
			collective,
			author: extra.author ?? { principal: "host" },
			aud: extra.aud ?? "all",
			body,
			...(extra.flow !== undefined ? { flow: extra.flow } : {}),
			...(extra.refs !== undefined ? { refs: extra.refs } : {}),
			...(extra.to !== undefined ? { to: extra.to } : {}),
		};
	}

	const TEST_WRITER = { pancodeVersion: "0.0.0-test", piVersion: "0.0.0-test" };

	async function writeForkRecord(
		stateDir: string,
		sessionId: string,
		parentSessionId: string,
		parentTurnAt: string,
	): Promise<void> {
		const context: TelemetryContext = { sessionId, agent: { role: "main", id: sessionId } };
		const journal = await openCallJournal({
			directory: telemetrySessionDirectory(stateDir, sessionId),
			context,
			writer: TEST_WRITER,
		});
		journal.enqueue({
			kind: "session.forked",
			ctx: context,
			wallMs: Date.now(),
			mono: performance.now(),
			data: {
				parentSessionId,
				parentCwdHash: "0".repeat(16),
				parentTurnId: "turn-1",
				parentTurnAt,
			},
		});
		await journal.flush();
		await journal.close();
	}

	function makeSource(
		ledger: string,
		entries: LedgerEntry[],
		options: { epoch?: number; flows?: ReadonlyMap<string, FlowRestrictionSet> } = {},
	): LedgerSource {
		return {
			ledger,
			epoch: options.epoch ?? 1,
			entries,
			flows: options.flows ?? new Map(),
		};
	}

	function makeRunEnvelope(id: string, rootRunId: string, terminal: boolean): RunEnvelope {
		return {
			id,
			agentId: "worker-a",
			task: "do work",
			state: terminal ? "settled" : "running",
			startedAt: "2026-04-20T12:00:01.000Z",
			...(terminal ? { endedAt: "2026-04-20T12:00:05.000Z", outcome: "succeeded" } : {}),
			lineage: { parentRunId: rootRunId, rootRunId, depth: 1, attempt: 0 },
		} as unknown as RunEnvelope;
	}

	test("snapshot, paged deltas, run lifecycle join, and epoch-change resync over CollectivesViewService", () => {
		let current = makeSource("sess-1", [
			makeEntry(1, "c1", { kind: "collective.open", ...BASE_POLICY }),
			makeEntry(2, "c1", { kind: "task.assign", member: "m1", attempt: "a1" }),
			makeEntry(3, "c1", {
				kind: "member.join",
				member: "m1",
				attempt: "a1",
				agent: "coder",
				role: "builder",
				run: "run-1",
				host: "local",
				route: { connection: "default", model: "test-model" },
				capabilities: TEST_CAPS,
			}),
			makeEntry(
				4,
				"c1",
				{ kind: "finding", claim: "found bug", path: "src/a.ts", line: 12 },
				{
					author: { principal: "member", member: "m1", run: "run-1" },
				},
			),
			makeEntry(5, "c1", { kind: "directive", target: "m1", sequence: 1, bytes: 42, hash: "1".repeat(64) }),
			makeEntry(6, "c1", {
				kind: "grant",
				request: "g1",
				member: "m1",
				tool: "shell",
				actionClass: "exec",
				state: "pending",
			}),
		]);

		const lifecycle = reduceRunLifecycle(
			reduceRunLifecycle(undefined, { kind: "started", runId: "run-1", outcome: null }),
			{ kind: "ended", runId: "run-1", outcome: "succeeded" },
		);

		const service = createCollectivesViewService({
			liveSource: () => current,
			runLifecycle: (runId) => (runId === "run-1" ? lifecycle : undefined),
		});

		const scope = { ledger: "sess-1", reader: { role: "coord" as const } };
		const snap = service.snapshot(scope);
		strictEqual(snap.ledger, "sess-1");
		deepStrictEqual(snap.cursor, { ledger: "sess-1", epoch: 1, seq: 6 });
		strictEqual(snap.collectives.length, 1);
		const c1 = snap.collectives[0];
		ok(c1 !== undefined);
		strictEqual(c1.id, "c1");
		strictEqual(c1.status, "open");
		deepStrictEqual(c1.rights, { read: true, collect: true, control: true });
		strictEqual(c1.inheritedFrom, undefined);
		strictEqual(c1.runLifecycles?.["run-1"]?.view, "done");
		strictEqual(c1.directives.length, 1);
		strictEqual(c1.directives[0]?.bytes, 42);
		strictEqual("text" in (c1.directives[0] as object), false);
		strictEqual(c1.grants.length, 1);
		strictEqual("args" in (c1.grants[0] as object), false);

		// Paged deltas from seq 1 with a tight byte cap to force paging
		const page1 = service.deltas(scope, { ledger: "sess-1", epoch: 1, seq: 1 }, 500);
		strictEqual(page1.resync, false);
		ok(page1.entries.length > 0);
		strictEqual(page1.more, true);
		strictEqual("prev" in (page1.entries[0] as object), false);
		strictEqual("flow" in (page1.entries[0] as object), false);

		const page2 = service.deltas(scope, page1.cursor);
		strictEqual(page2.resync, false);
		strictEqual(page2.more, false);
		deepStrictEqual(page2.cursor, { ledger: "sess-1", epoch: 1, seq: 6 });

		// Epoch bump (resume / compaction) triggers resync
		current = makeSource(
			"sess-1",
			[
				...current.entries,
				makeEntry(7, "c1", { kind: "collective.close", outcome: "succeeded", manifest: "a".repeat(64) }),
			],
			{ epoch: 2 },
		);
		const resync = service.deltas(scope, page2.cursor);
		strictEqual(resync.resync, true);
		const refreshed = service.snapshot(scope);
		deepStrictEqual(refreshed.cursor, { ledger: "sess-1", epoch: 2, seq: 7 });
		const closedC1 = refreshed.collectives[0];
		ok(closedC1 !== undefined);
		strictEqual(closedC1.status, "closed");
		strictEqual(isCollectiveSettled(closedC1), true);
	});

	test("audience round barrier and flow restriction fail-closed filtering", () => {
		const digest = "f".repeat(64);
		const flowSet: FlowRestrictionSet = {
			version: 1,
			restrictions: [{ ruleId: "secret-rule", policyHash: "2".repeat(64), sourceRef: ".env", recipients: ["main"] }],
		};
		const source = makeSource(
			"sess-council",
			[
				makeEntry(1, "c1", { kind: "collective.open", ...COUNCIL_POLICY }),
				makeEntry(
					2,
					"c1",
					{ kind: "finding", claim: "m1 secret round-0 finding" },
					{ author: { principal: "member", member: "m1" }, aud: "round:1:m1", flow: digest },
				),
				makeEntry(
					3,
					"c1",
					{ kind: "finding", claim: "m1 public round-0 finding" },
					{ author: { principal: "member", member: "m1" }, aud: "round:1:m1" },
				),
			],
			{ flows: new Map([[digest, flowSet]]) },
		);

		const service = createCollectivesViewService({ liveSource: () => source });

		// Peer m2 before round.barrier cannot see m1's round-0 finding OR restricted entry
		const m2Before = service.snapshot({
			ledger: "sess-council",
			reader: { role: "member", collective: "c1", member: "m2" },
		});
		strictEqual(m2Before.collectives[0]?.board.findings.length, 0);
		deepStrictEqual(m2Before.collectives[0]?.rights, { read: true, collect: false, control: false });

		// Coord without flowAdmits sees public finding, NOT flow-restricted finding (fail-closed)
		const coordRestricted = service.snapshot({
			ledger: "sess-council",
			reader: { role: "coord" },
		});
		strictEqual(coordRestricted.collectives[0]?.board.findings.length, 1);
		strictEqual(coordRestricted.collectives[0]?.board.findings[0]?.claim, "m1 public round-0 finding");

		// Coord with admitting flowAdmits sees both findings; restricted delta carries restricted:true and no flow field
		const coordAdmitted = service.deltas(
			{
				ledger: "sess-council",
				reader: { role: "coord", flowAdmits: () => true },
			},
			{ ledger: "sess-council", epoch: 1, seq: 1 },
		);
		strictEqual(coordAdmitted.resync, false);
		strictEqual(coordAdmitted.entries.length, 2);
		strictEqual(coordAdmitted.entries[0]?.restricted, true);
		strictEqual("flow" in (coordAdmitted.entries[0] as object), false);
	});

	test("D16 fork cutoffs, ancestor inheritance, and read/collect/control rights", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pancode-v1-fork-"));
		try {
			// Record a two-hop fork: grand -> parent (cutoff T10) -> child (cutoff T05)
			await writeForkRecord(dir, "sess-parent", "sess-grand", "2026-04-20T12:00:10.000Z");
			await writeForkRecord(dir, "sess-child", "sess-parent", "2026-04-20T12:00:05.000Z");

			const ancestors = readSessionForkAncestors(dir, "sess-child");
			deepStrictEqual(ancestors, [
				{ ledger: "sess-grand", cutoffAt: "2026-04-20T12:00:05.000Z", parentTurnId: "turn-1" },
				{ ledger: "sess-parent", cutoffAt: "2026-04-20T12:00:05.000Z", parentTurnId: "turn-1" },
			]);

			const parentEntries = [
				makeEntry(1, "c1", { kind: "collective.open", ...BASE_POLICY }, { at: "2026-04-20T12:00:01.000Z" }),
				makeEntry(2, "c1", { kind: "finding", claim: "before fork" }, { at: "2026-04-20T12:00:04.000Z" }),
				makeEntry(3, "c1", { kind: "finding", claim: "after fork" }, { at: "2026-04-20T12:00:09.000Z" }),
			];
			const sliced = sliceSourceAtCutoff(makeSource("sess-parent", parentEntries), {
				cutoffAt: "2026-04-20T12:00:05.000Z",
			});
			strictEqual(sliced.entries.length, 2);
			strictEqual(sliced.entries[1]?.seq, 2);

			const sources = new Map<string, LedgerSource>([
				["sess-parent", makeSource("sess-parent", parentEntries)],
				["sess-grand", makeSource("sess-grand", [])],
				[
					"sess-child",
					makeSource("sess-child", [
						makeEntry(1, "c2", { kind: "collective.open", ...BASE_POLICY }, { at: "2026-04-20T12:00:06.000Z" }),
					]),
				],
			]);

			const scope = resolveSessionCollectivesScope(dir, "sess-child", { role: "coord" });
			const service = createCollectivesViewService({
				liveSource: (ledger) => sources.get(ledger) ?? makeSource(ledger, []),
			});
			const snap = service.snapshot(scope);
			strictEqual(snap.collectives.length, 2);

			const own = snap.collectives.find((c) => c.id === "c2");
			const inherited = snap.collectives.find((c) => c.id === "c1");
			ok(own !== undefined && inherited !== undefined);
			strictEqual(own.inheritedFrom, undefined);
			deepStrictEqual(own.rights, { read: true, collect: true, control: true });

			deepStrictEqual(inherited.inheritedFrom, {
				ledger: "sess-parent",
				cutoffAt: "2026-04-20T12:00:05.000Z",
				parentTurnId: "turn-1",
			});
			deepStrictEqual(inherited.rights, { read: true, collect: true, control: false });
			strictEqual(inherited.board.findings.length, 1);
			strictEqual(inherited.board.findings[0]?.claim, "before fork");

			// Once collected, inherited collective drops collect right too
			const collectedRights = collectiveRights({ collectedBy: "sess-child" }, { role: "coord" }, true);
			deepStrictEqual(collectedRights, { read: true, collect: false, control: false });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("follower coalesces ledger.appended events and headless wait resolves without polling (R34)", async () => {
		const hub = createTelemetryHub();
		let entries: LedgerEntry[] = [makeEntry(1, "c1", { kind: "collective.open", ...BASE_POLICY })];
		const ancestorSource = makeSource("sess-ancestor", [
			// Unsettled ancestor collective must NOT block the forked session's headless wait!
			makeEntry(1, "c99", { kind: "collective.open", ...BASE_POLICY }),
		]);
		const service = createCollectivesViewService({
			hub,
			liveSource: (ledger) => (ledger === "sess-ancestor" ? ancestorSource : makeSource("sess-live", entries)),
		});
		const scope = {
			ledger: "sess-live",
			reader: { role: "coord" as const },
			inherited: [{ ledger: "sess-ancestor" }],
		};

		const updates: string[] = [];
		let resolveFollowerUpdate: (() => void) | null = null;
		const followerUpdated = new Promise<void>((resolve) => {
			resolveFollowerUpdate = resolve;
		});
		const follower = createCollectivesViewFollower(service, scope, {
			coalesceMs: 10,
			onUpdate: (u) => {
				updates.push(`${u.kind}:${u.snapshot.cursor.seq}`);
				if (u.snapshot.cursor.seq >= 2) resolveFollowerUpdate?.();
			},
		});

		let runTerminal = false;
		const rootRunId = "run-root";
		const dispatch = {
			listRuns: () => [makeRunEnvelope("run-child-1", rootRunId, runTerminal)],
		};
		const runListeners = new Set<(runId: string) => void>();

		const startMs = Date.now();
		const settlementPromise = settleDispatchedRuns(dispatch, rootRunId, () => false, {
			collectives: {
				service,
				scope,
				subscribeRunEnd: (listener) => {
					runListeners.add(listener);
					return () => runListeners.delete(listener);
				},
			},
		});

		// Emit collective close + ledger.appended + run end after 25ms (well below the old 500ms poll!)
		setTimeout(() => {
			entries = [
				...entries,
				makeEntry(2, "c1", { kind: "collective.close", outcome: "succeeded", manifest: "b".repeat(64) }),
			];
			hub.emit("ledger.appended", { ledger: "sess-live", seq: 2 });
			runTerminal = true;
			for (const listener of runListeners) listener("run-child-1");
		}, 25);

		const settlement = await settlementPromise;
		const elapsedMs = Date.now() - startMs;
		await followerUpdated;
		follower.stop();

		strictEqual(settlement.live.length, 0);
		strictEqual(settlement.undelivered.length, 0);
		strictEqual(settlement.collectives?.length, 1);
		strictEqual(settlement.collectives?.[0]?.id, "c1");
		strictEqual(settlement.collectives?.[0]?.status, "closed");
		ok(elapsedMs < 350, `expected event-driven settlement well under 500ms poll, took ${elapsedMs}ms`);
		ok(updates.includes("deltas:2"));

		// Shutdown wakes waitForCollectivesSettlement immediately even when an owned collective stays open
		const openService = createCollectivesViewService({
			liveSource: () => makeSource("sess-open", [makeEntry(1, "c1", { kind: "collective.open", ...BASE_POLICY })]),
		});
		let shuttingDown = false;
		const shutdownListeners = new Set<() => void>();
		const waitPromise = waitForCollectivesSettlement(
			openService,
			{ ledger: "sess-open", reader: { role: "coord" } },
			{
				isShuttingDown: () => shuttingDown,
				onShutdown: (listener) => {
					shutdownListeners.add(listener);
					return () => shutdownListeners.delete(listener);
				},
			},
		);
		setTimeout(() => {
			shuttingDown = true;
			for (const listener of shutdownListeners) listener();
		}, 15);
		const waitResult = await waitPromise;
		strictEqual(waitResult.settled, false);
		strictEqual(waitResult.interrupted, true);
	});

	test("CLI collective target parsing, ledger resolution, disk damage warning, and sanitized rendering", () => {
		deepStrictEqual(parseCollectiveTarget("sess-abc:c3"), { ledgerInput: "sess-abc", collectiveId: "c3" });
		deepStrictEqual(parseCollectiveTarget("sess-abc:not-a-collective"), { ledgerInput: "sess-abc:not-a-collective" });
		deepStrictEqual(parseCollectiveTarget("fleet-1234"), { ledgerInput: "fleet-1234" });

		const root = mkdtempSync(join(tmpdir(), "pancode-v1-ledgers-"));
		try {
			mkdirSync(join(root, "sess-alpha-1"));
			mkdirSync(join(root, "sess-beta-2"));
			deepStrictEqual(resolveAgentLedgerId("sess-alpha", root), { ledgerId: "sess-alpha-1" });
			deepStrictEqual(resolveAgentLedgerId("sess-", root), { candidates: ["sess-alpha-1", "sess-beta-2"] });

			// Interior corrupt line on disk surfaces fail-closed INTEGRITY WARNING without throwing
			const badDir = join(root, "sess-damaged");
			mkdirSync(badDir);
			writeFileSync(join(badDir, "000001.seg"), '{"corrupt":true}\n{"also":"after"}\n', "utf8");
			const diskService = createCollectivesViewService({ root });
			const diskSnap = diskService.snapshot({ ledger: "sess-damaged", reader: { role: "coord" } });
			ok(diskSnap.damage?.["sess-damaged"] !== undefined);
			const damageRendered = renderCollectivesView(diskSnap, { width: 100 }).join("\n");
			match(damageRendered, /INTEGRITY WARNING \(sess-damaged\)/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}

		const esc = String.fromCharCode(27);
		const source = makeSource("sess-render", [
			makeEntry(1, "c1", { kind: "collective.open", ...BASE_POLICY }),
			makeEntry(
				2,
				"c1",
				{ kind: "finding", claim: `evil ${esc}[31mred${esc}[0m finding` },
				{ author: { principal: "member", member: "m1" } },
			),
			makeEntry(3, "c1", { kind: "directive", target: "m1", sequence: 1, bytes: 18, hash: "3".repeat(64) }),
			makeEntry(4, "c1", {
				kind: "grant",
				request: "g1",
				member: "m1",
				tool: "edit",
				actionClass: "write",
				state: "pending",
			}),
		]);
		const service = createCollectivesViewService({ liveSource: () => source });
		const snap = service.snapshot({ ledger: "sess-render", reader: { role: "coord" } });
		const rendered = renderCollectivesView(snap, { width: 100 }).join("\n");

		match(rendered, /isolation unenforced/);
		match(rendered, /board \(untrusted peer data; PanCode has not verified it\)/);
		match(rendered, /evil red finding/);
		strictEqual(rendered.includes(`${esc}[`), false);
		match(rendered, /directives \(1\):/);
		match(rendered, /grants \(1\):/);

		const mixedCaps = makeSource("sess-caps", [
			makeEntry(1, "c1", { kind: "collective.open", ...BASE_POLICY }),
			makeEntry(2, "c1", {
				kind: "member.join",
				member: "m1",
				attempt: "a1",
				agent: "coder",
				role: "builder",
				run: "r1",
				host: "local",
				route: { connection: "claude-sdk", model: "claude-sonnet-4-6" },
				capabilities: { hostFacts: true, readBoard: true, propose: true, peerData: false, directive: true, abort: true },
			}),
			makeEntry(3, "c1", {
				kind: "member.join",
				member: "m2",
				attempt: "a2",
				agent: "coder",
				role: "builder",
				run: "r2",
				host: "local",
				route: { connection: "codex-cli", model: "gpt-6-luna" },
				capabilities: { hostFacts: true, readBoard: false, propose: false, peerData: false, directive: false, abort: true },
			}),
			makeEntry(4, "c1", {
				kind: "member.join",
				member: "m3",
				attempt: "a3",
				agent: "antigravity",
				role: "builder",
				run: "r3",
				host: "local",
				route: { connection: "antigravity", model: "gemini-3.8-pro" },
				capabilities: { hostFacts: true, readBoard: false, propose: false, peerData: false, directive: true, abort: true },
			}),
		]);
		const capsSnap = createCollectivesViewService({ liveSource: () => mixedCaps }).snapshot({
			ledger: "sess-caps",
			reader: { role: "coord" },
		});
		const capsRendered = renderCollectivesView(capsSnap, { width: 120 }).join("\n");
		match(capsRendered, /caps: hostFacts=yes readBoard=yes propose=yes peerData=no directive=yes abort=yes/);
		match(capsRendered, /caps: hostFacts=yes readBoard=no propose=no peerData=no directive=no abort=yes/);
		match(capsRendered, /caps: hostFacts=yes readBoard=no propose=no peerData=no directive=yes abort=yes/);
	});

	test("resolveSessionCollectivesScope normalizes non-ledger-safe session ids and follower keeps snapshot cursor in sync on invisible deltas", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pancode-v1-norm-"));
		try {
			await writeForkRecord(dir, "_child-2", "_parent-1", "2026-04-20T12:00:05.000Z");
			const scope = resolveSessionCollectivesScope(dir, "_child-2", { role: "coord" });
			strictEqual(scope.ledger, "g-_child-2");
			strictEqual(scope.inherited?.length, 1);
			strictEqual(scope.inherited?.[0]?.ledger, "g-_parent-1");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}

		const entries: LedgerEntry[] = [makeEntry(1, "c1", { kind: "collective.open", ...BASE_POLICY })];
		const service = createCollectivesViewService({
			liveSource: () => makeSource("sess-invisible", entries),
		});
		let updates = 0;
		const follower = createCollectivesViewFollower(
			service,
			{ ledger: "sess-invisible", reader: { role: "member", collective: "c1", member: "m1" } },
			{
				coalesceMs: 0,
				onUpdate: () => {
					updates += 1;
				},
			},
		);
		try {
			strictEqual(follower.cursor().seq, 1);
			strictEqual(follower.snapshot().cursor.seq, 1);
			// Append a coord-only entry (invisible to member m1), advancing seq to 2.
			entries.push(
				makeEntry(
					2,
					"c1",
					{ kind: "directive", target: "m2", sequence: 1, bytes: 12, hash: "4".repeat(64) },
					{ author: { principal: "operator" }, aud: "coord" },
				),
			);
			strictEqual(follower.pull(), true);
			strictEqual(updates, 0);
			strictEqual(follower.cursor().seq, 2);
			strictEqual(follower.snapshot().cursor.seq, 2);
		} finally {
			follower.stop();
		}
	});
});
