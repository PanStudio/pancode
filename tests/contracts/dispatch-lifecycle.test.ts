// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert, { deepStrictEqual, match, ok, rejects, strictEqual, throws } from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path, { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { setThreadSettingsSource } from "../../src/core/settings-layers.js";
import { withStateFileLock } from "../../src/core/state-file-lock.js";
import { makeTelemetryRecord } from "../../src/core/telemetry/envelope.js";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import { newAttemptId, newCallId } from "../../src/core/telemetry/ids.js";
import type { DispatchCompletedPayload } from "../../src/core/telemetry/live-events.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { pancodeStateDir, resetXdgCache } from "../../src/core/xdg.js";
import {
	AgentLedger,
	assignSeat,
	closeCollective,
	foldLedger,
	hostLedger,
	joinSeat,
	openPeerCollective,
	readAgentLedgerFiles,
	readCollective,
	releaseHostLedger,
	workerPage,
} from "../../src/domains/agentives/index.js";
import type { AgentsContract } from "../../src/domains/agents/contract.js";
import type { DispatchContract, DispatchRequest } from "../../src/domains/dispatch/contract.js";
import {
	getDetachedBatch,
	listDetachedBatches,
	markDetachedBatchCollected,
	markDetachedBatchOwnerTold,
	registerDetachedBatch,
} from "../../src/domains/dispatch/detached-batches.js";
import {
	gateDecisionsDirectory,
	preparePendingGateDecisionRecovery,
	stagePendingGateOutput,
} from "../../src/domains/dispatch/gate-decisions.js";
import { declaredScopeIntent } from "../../src/domains/dispatch/intent.js";
import {
	type DetachedBatchNudgeView,
	finishedDetachedBatchIds,
	openDetachedBatchViews,
} from "../../src/domains/dispatch/nudges/dispatch-nudge.js";
import { recoverAbandonedRuns } from "../../src/domains/dispatch/orphan-recovery.js";
import { dispatchOwnership } from "../../src/domains/dispatch/ownership.js";
import { nextChainTarget } from "../../src/domains/dispatch/retry-route-plan.js";
import type { RouteObservation } from "../../src/domains/dispatch/route-policy.js";
import { emitSettledDispatchEvent } from "../../src/domains/dispatch/run-finish.js";
import { settleUnfinishedRun } from "../../src/domains/dispatch/run-settlement.js";
import { openRunTelemetry } from "../../src/domains/dispatch/run-telemetry.js";
import { openRunRegistry } from "../../src/domains/dispatch/state.js";
import {
	type SpawnedWorker,
	type SpawnedWorkerResult,
	spawnWorkerProcess,
	type WorkerSpec,
} from "../../src/domains/dispatch/worker-spawn.js";
import { resolveWriteRootRequest } from "../../src/domains/dispatch/write-root-requests.js";
import { buildDispatchMemorySection } from "../../src/domains/memory/dispatch-section.js";
import { memoryStorePath } from "../../src/domains/memory/store.js";
import type { MemoryRecord } from "../../src/domains/memory/types.js";
import type { ProvidersContract } from "../../src/domains/providers/index.js";
import litellm from "../../src/domains/providers/runtimes/protocol/litellm.js";
import { grantEffectDescriptor, grantEffectDigest } from "../../src/domains/safety/grant-effect.js";
import { createSessionBundle } from "../../src/domains/session/extension.js";
import { storeToolDetail } from "../../src/domains/session/tool-details.js";
import { callSettlementFromMessage } from "../../src/domains/telemetry/call-facts.js";
import { seedForkCallJournal } from "../../src/domains/telemetry/call-journal.js";
import { readSettledRun, readVerifiedRun, telemetryRunDirectory } from "../../src/domains/telemetry/index.js";
import { createEngineAgent } from "../../src/engine/agent.js";
import { CURRENT_SESSION_FORMAT_VERSION, cwdHash } from "../../src/engine/session.js";
import { stripTerminalSequences } from "../../src/engine/tui.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import {
	createDetachedBatchWake,
	DETACHED_BATCH_WAKE_ORIGIN,
	type DetachedBatchDecision,
	detachedBatchDecisions,
} from "../../src/interactive/detached-batch-wake.js";
import { planRouteSources, readDispatchPlan } from "../../src/interactive/dispatch-plan-summary.js";
import { createOverlayPermissionLifecycle } from "../../src/interactive/overlay-permission-lifecycle.js";
import { islandParts } from "../../src/interactive/permission-card-rows.js";
import { liveRecordPath, liveSessionsDir } from "../../src/lib/heartbeat/heartbeat.js";
import { type ChatSubmitOptions, createChatLoop } from "../../src/session-control/chat-loop.js";
import { createTurnControlRunner } from "../../src/session-control/turn-control-runner.js";
import { DispatchArtifactProvider } from "../../src/session-control/view-artifacts/dispatch-results.js";
import { verifyRunRecordReport } from "../../src/session-control/view-artifacts/run-verification.js";
import { registerAllTools } from "../../src/tools/bootstrap.js";
import { builtin } from "../../src/tools/builtin-tool-catalog.js";
import type { RegisteredDispatchToolDeps } from "../../src/tools/dispatch-call.js";
import { runWriterLimitedBatch } from "../../src/tools/dispatch-modes.js";
import { describeDispatchPlan, RESOLVED_DISPATCH_PLAN_ARGUMENT } from "../../src/tools/dispatch-plan.js";
import { loadVerifiedScoutSource } from "../../src/tools/dispatch-scout-admission.js";
import { createGatewayTool } from "../../src/tools/gateway/index.js";
import type { PermissionRequiredMeta } from "../../src/tools/registry/contract.js";
import { createRegistry } from "../../src/tools/registry.js";
import type { ToolResult, ToolSpec } from "../../src/tools/tool-spec.js";
import {
	isolateDispatchState,
	makeDispatchBundle,
	observedReadEvents,
	restoreDispatchState,
} from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { fixtureEnvelope } from "../harness/receipt.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

describe("dispatch heartbeat and finalization", () => {
	beforeEach(async () => isolateDispatchState());
	afterEach(() => restoreDispatchState());

	function controlledWorker() {
		let finish!: (result: SpawnedWorkerResult) => void;
		let aborts = 0;
		const promise = new Promise<SpawnedWorkerResult>((resolve) => {
			finish = resolve;
		});
		const worker: SpawnedWorker = {
			pid: null,
			promise,
			heartbeatAt: { current: Date.now(), monotonic: 0 },
			events: (async function* () {
				await promise;
				// A read-scoped worker that executed no tool seals failed (FX-19).
				yield { type: "pancode_tool_finish", payload: { tool: "read", outcome: "ok" } };
				yield {
					type: "message_end",
					message: {
						role: "assistant",
						stopReason: "stop",
						content: JSON.stringify({ confirmedFacts: [], missingEvidence: [], nextInspections: [] }),
					},
				};
			})(),
			abort() {
				aborts += 1;
				finish({ exitCode: null, signal: "SIGTERM" });
			},
		};
		return { worker, finish: () => finish({ exitCode: 0, signal: null }), aborts: () => aborts };
	}

	async function waitFor(predicate: () => boolean): Promise<void> {
		const deadline = Date.now() + 5_000;
		while (!predicate()) {
			ok(Date.now() < deadline, "dispatch did not reach the expected persistence boundary");
			await sleep(5);
		}
	}

	const request = {
		agentId: "scout",
		task: "Inspect the fixture input and report available evidence.",
		executionRole: "explorer" as const,
		requestOrigin: "internal" as const,
		resultContractOverride: { kind: "provenance-report" as const },
	};

	it("keeps parallel receipts sealed while heartbeat ticks during contended final persistence", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const stateDir = process.env.PANCODE_STATE_DIR;
		ok(stateDir);
		// Beside PanCode's state root, not in it: host checks run in the main-session
		// sandbox, which keeps PanCode's own directories read-only and the workspace writable.
		const project = join(dirname(stateDir), "project");
		mkdirSync(project, { recursive: true });
		writeFileSync(join(project, "input.txt"), "expected\n");
		execFileSync("git", ["init", "-q", "-b", "main", project]);
		const checkLog = join(project, "check-runs.log");
		// Git ignores the log, so the check's own write does not leave the checkout changed under its pass (#18).
		writeFileSync(join(project, ".gitignore"), "check-runs.log\n");
		const check = {
			check: "test",
			argv: [
				process.execPath,
				"-e",
				`const fs = require('node:fs'); require('node:assert/strict').equal(fs.readFileSync('input.txt', 'utf8'), 'expected\\n'); fs.appendFileSync(${JSON.stringify(checkLog)}, 'checked\\n');`,
			],
			cwd: project,
			timeoutMs: 5_000,
		};
		const intent = declaredScopeIntent({ readRoots: ["input.txt"] });
		ok(intent.ok);
		const workers = [controlledWorker(), controlledWorker()];
		let spawned = 0;
		let monotonic = 0;
		// These workers stream nothing until the batch returns, so a shared-prefix hold would wait out its cap.
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.fleet.staggerSharedPrefix = false;
		const bundle = makeDispatchBundle(dispatchStubContext({ settings }), {
			spawnWorker: () => {
				const controlled = workers[spawned++];
				ok(controlled);
				return controlled.worker;
			},
			heartbeatIntervalMs: 10,
			heartbeatSpec: { windowMs: 10, graceMs: 10 },
			monotonicNow: () => monotonic,
		});
		let releaseLock: (() => void) | undefined;
		let lock: Promise<void> | undefined;
		await bundle.extension.start();
		try {
			const batch = await bundle.contract.dispatchBatch(
				workers.map(() => ({ ...request, cwd: project, intent: intent.intent, resolvedVerification: [check] })),
			);
			strictEqual(spawned, 2);
			const runIds = bundle.contract.listRuns().map((run) => run.id);
			let locked = false;
			lock = withStateFileLock(join(stateDir, "runs.json"), async () => {
				locked = true;
				await new Promise<void>((resolve) => {
					releaseLock = resolve;
				});
			});
			await waitFor(() => locked);
			for (const worker of workers) worker.finish();
			await waitFor(() =>
				runIds.every((id) => readSettledRun(stateDir, id) !== null && bundle.contract.getRun(id)?.status === "completed"),
			);
			const statuses = [];
			for (const age of [0, 15, 25]) {
				monotonic = age;
				t.mock.timers.tick(10);
				statuses.push(runIds.map((id) => bundle.contract.getRun(id)?.status));
			}
			releaseLock?.();
			await lock;
			const receipts = await batch.finalPromise;
			for (const id of runIds) ok(readVerifiedRun(stateDir, id));
			strictEqual(readFileSync(checkLog, "utf8"), "checked\n", "batch check actually ran once");
			for (const receipt of receipts) {
				strictEqual(receipt.outcome, "succeeded");
				strictEqual(receipt.hostVerification?.status, "verified");
				strictEqual(receipt.hostVerification?.strategy, "batch-settled");
				const verification = verifyRunRecordReport(stateDir, receipt.runId);
				ok(verification.ok, JSON.stringify(verification));
			}
			deepStrictEqual(
				statuses,
				Array.from({ length: 3 }, () => ["completed", "completed"]),
			);
			deepStrictEqual(
				workers.map((worker) => worker.aborts()),
				[0, 0],
			);
			const owner = receipts.find((receipt) => receipt.hostVerification?.checks[0]?.evidenceRunId === undefined);
			ok(owner);
			const sibling = receipts.find((receipt) => receipt.runId !== owner.runId);
			strictEqual(sibling?.hostVerification?.checks[0]?.evidenceRunId, owner.runId);
		} finally {
			releaseLock?.();
			await lock;
			for (const worker of workers) worker.finish();
			await bundle.extension.stop?.();
		}
	});

	it("still marks an unfinished worker stale and terminates it when its heartbeat dies", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const controlled = controlledWorker();
		let monotonic = 0;
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.fleet.retry.maxRetries = 0;
		const bundle = makeDispatchBundle(dispatchStubContext({ settings }), {
			spawnWorker: () => controlled.worker,
			heartbeatIntervalMs: 10,
			heartbeatSpec: { windowMs: 10, graceMs: 10 },
			monotonicNow: () => monotonic,
		});
		await bundle.extension.start();
		try {
			const run = await bundle.contract.dispatch(request);
			monotonic = 15;
			t.mock.timers.tick(10);
			strictEqual(bundle.contract.getRun(run.runId)?.status, "stale");
			monotonic = 25;
			t.mock.timers.tick(10);
			strictEqual(controlled.aborts(), 1);
			const receipt = await run.finalPromise;
			strictEqual(receipt.outcome, "stalled");
			strictEqual(bundle.contract.getRun(run.runId)?.status, "dead");
		} finally {
			controlled.finish();
			await bundle.extension.stop?.();
		}
	});

	it("excludes a host suspend gap without mutating getter-only heartbeat stamps (prefix follower)", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const controlled = controlledWorker();
		let beatMonotonic = 0;
		let monotonic = 0;
		// Match startAfterPrefixHold's getter-only HeartbeatStamp, where assigning .monotonic throws TypeError.
		const getterHeartbeat = {
			get current() {
				return Date.now();
			},
			get monotonic() {
				return beatMonotonic;
			},
		};
		controlled.worker.heartbeatAt = getterHeartbeat;
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.fleet.retry.maxRetries = 0;
		const bundle = makeDispatchBundle(dispatchStubContext({ settings }), {
			spawnWorker: () => controlled.worker,
			heartbeatIntervalMs: 1_000,
			heartbeatSpec: { windowMs: 5_000, graceMs: 10_000 },
			monotonicNow: () => monotonic,
		});
		await bundle.extension.start();
		try {
			const run = await bundle.contract.dispatch(request);
			monotonic = 1_000;
			beatMonotonic = 1_000;
			t.mock.timers.tick(1_000);
			// Host sleeps 60 s (> 15 s dead window): board snapshot before the tick and the tick itself both keep the run alive.
			monotonic = 61_000;
			strictEqual(bundle.contract.snapshot().running[0]?.heartbeat, "alive");
			t.mock.timers.tick(1_000);
			strictEqual(bundle.contract.getRun(run.runId)?.status, "running");
			strictEqual(controlled.aborts(), 0);
			// Still silent after wake: transitions to stale and dead on schedule.
			monotonic = 67_000;
			t.mock.timers.tick(1_000);
			strictEqual(bundle.contract.getRun(run.runId)?.status, "stale");
			monotonic = 77_000;
			t.mock.timers.tick(1_000);
			strictEqual(controlled.aborts(), 1);
			const receipt = await run.finalPromise;
			strictEqual(receipt.outcome, "stalled");
		} finally {
			controlled.finish();
			await bundle.extension.stop?.();
		}
	});

	it("keeps a detached reconnecting remote worker alive through the stall watchdog and persists pid vouch to disk", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const stateDir = process.env.PANCODE_STATE_DIR;
		ok(stateDir);
		const controlled = controlledWorker();
		controlled.worker.pid = 999_999;
		let detached = true;
		controlled.worker.isDetached = () => detached;
		const fastReattached = controlledWorker();
		fastReattached.worker.pid = 999_998;
		fastReattached.worker.isDetached = () => false;
		const spawnedWorkers = [controlled.worker, fastReattached.worker];
		let nextWorker = 0;
		let monotonic = 0;
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.fleet.retry.maxRetries = 0;
		const bundle = makeDispatchBundle(dispatchStubContext({ settings }), {
			spawnWorker: () => {
				const worker = spawnedWorkers[nextWorker++];
				ok(worker);
				return worker;
			},
			heartbeatIntervalMs: 1_000,
			heartbeatSpec: { windowMs: 5_000, graceMs: 10_000 },
			monotonicNow: () => monotonic,
		});
		const diskPid = (runId: string): number | null => {
			try {
				const rows = JSON.parse(readFileSync(join(stateDir, "runs.json"), "utf8")) as Array<{
					id: string;
					pid: number | null;
				}>;
				return rows.find((row) => row.id === runId)?.pid ?? null;
			} catch {
				return null;
			}
		};
		await bundle.extension.start();
		try {
			const run = await bundle.contract.dispatch(request);
			monotonic = 1_000;
			t.mock.timers.tick(1_000);
			// Must persist pid: process.pid to runs.json after one tick so a sibling PanCode's startup recovery cannot reap it.
			await waitFor(() => diskPid(run.runId) === process.pid);
			for (let sec = 2; sec <= 30; sec += 1) {
				monotonic = sec * 1_000;
				t.mock.timers.tick(1_000);
			}
			strictEqual(bundle.contract.getRun(run.runId)?.status, "running");
			strictEqual(bundle.contract.snapshot().running[0]?.heartbeat, "alive");
			strictEqual(controlled.aborts(), 0);
			detached = false;
			controlled.finish();
			strictEqual((await run.finalPromise).outcome, "succeeded");

			// Reattach completes before the first tick (isDetached() already false with dead launch-ssh pid):
			// the watchdog must still vouch process.pid on disk so a sibling sees 0 abandoned runs while classifying heartbeats normally.
			fastReattached.worker.heartbeatAt = { current: Date.now(), monotonic };
			const fastRun = await bundle.contract.dispatch(request);
			monotonic += 1_000;
			t.mock.timers.tick(1_000);
			await waitFor(() => diskPid(fastRun.runId) === process.pid);
			strictEqual(recoverAbandonedRuns(openRunRegistry({ maxRuns: 10 })).abandoned, 0);
			strictEqual(bundle.contract.getRun(fastRun.runId)?.status, "running");
			monotonic += 6_000;
			t.mock.timers.tick(1_000);
			strictEqual(bundle.contract.getRun(fastRun.runId)?.status, "stale");
			fastReattached.finish();
			strictEqual((await fastRun.finalPromise).outcome, "succeeded");
		} finally {
			controlled.finish();
			fastReattached.finish();
			await bundle.extension.stop?.();
		}
	});

	it("never rewrites runs.json for a live worker's spend; a heartbeat transition does (FL-24)", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const stateDir = process.env.PANCODE_STATE_DIR;
		ok(stateDir);
		const queue: Array<"call" | "end"> = [];
		let wake: (() => void) | null = null;
		const push = (item: "call" | "end") => {
			queue.push(item);
			wake?.();
		};
		let monotonic = 0;
		const bundle = makeDispatchBundle(dispatchStubContext(), {
			spawnWorker: (spec: WorkerSpec): SpawnedWorker => {
				let settle!: (result: SpawnedWorkerResult) => void;
				const promise = new Promise<SpawnedWorkerResult>((resolve) => {
					settle = resolve;
				});
				return {
					pid: null,
					promise,
					heartbeatAt: { current: Date.now(), monotonic: 0 },
					abort: () => push("end"),
					events: (async function* () {
						for (let call = 0; ; call += 1) {
							while (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve));
							if (queue.shift() === "end") break;
							const context = spec.telemetryContext;
							ok(context);
							const callId = newCallId();
							const attemptId = newAttemptId();
							const message = {
								role: "assistant",
								stopReason: "toolUse",
								content: [],
								usage: { input: 1000, output: 100, totalTokens: 1100, cost: { total: 0.01 } },
							};
							const data = {
								...{ callId, attemptId, attempt: 0, roundKind: "normal" as const, toolChoice: "auto" as const },
								connection: {
									...{ connectionId: "fixture", runtimeId: "fixture", api: "fixture", requestedModel: "fixture" },
									reportedModel: { kind: "unknown" as const, reason: "not-observed" as const },
								},
								stages: { settle: 1 },
								...callSettlementFromMessage(message, "connection-rates"),
							};
							yield {
								type: "pancode_telemetry",
								record: {
									...makeTelemetryRecord(
										"call.settled",
										data,
										{ ...context, callId, attemptId },
										{
											t: new Date().toISOString(),
											mono: call,
										},
									),
									origin: { host: "local-worker", pid: 42, birthToken: "fixture", monoEpochWallMs: 0 },
								},
							};
						}
						// A provenance report carries the observed-evidence obligation (fleet design 4.8).
						for (const event of observedReadEvents()) yield event;
						const content = JSON.stringify({ confirmedFacts: [], missingEvidence: [], nextInspections: [] });
						yield { type: "message_end", message: { role: "assistant", stopReason: "stop", content } };
						settle({ exitCode: 0, signal: null });
					})(),
				};
			},
			heartbeatIntervalMs: 10,
			heartbeatSpec: { windowMs: 1_000, graceMs: 3_600_000 },
			monotonicNow: () => monotonic,
		});
		await bundle.extension.start();
		try {
			const run = await bundle.contract.dispatch(request);
			const ledgerFile = () => readFileSync(join(stateDir, "runs.json"), "utf8");
			const rowOnDisk = () =>
				(JSON.parse(ledgerFile()) as Array<{ id: string; status: string; spend: unknown }>).find(
					(row) => row.id === run.runId,
				);
			const spendIn = (rows: ReadonlyArray<{ id: string; spend: unknown }>) =>
				JSON.stringify(rows.find((row) => row.id === run.runId)?.spend ?? null);
			const onDisk = () => spendIn(JSON.parse(ledgerFile()));
			const inMemory = () => spendIn(bundle.contract.listRuns());
			const meterMoves = async (from: string) => {
				await waitFor(() => {
					t.mock.timers.tick(10);
					return inMemory() !== from;
				});
			};
			await waitFor(() => rowOnDisk()?.status === "running");
			const running = ledgerFile();
			const unspent = inMemory();
			push("call");
			await meterMoves(unspent);
			const spent = inMemory();
			push("call");
			await meterMoves(spent);
			// Long enough for any write a spend change started to land.
			for (let tick = 0; tick < 20; tick += 1) {
				t.mock.timers.tick(10);
				await sleep(10);
			}
			strictEqual(ledgerFile(), running, "spend changes stay in memory and the run's journal");
			monotonic = 5_000;
			t.mock.timers.tick(10);
			await waitFor(() => rowOnDisk()?.status === "stale");
			strictEqual(onDisk(), inMemory(), "the transition write carries the meter's spend along");
			push("end");
			strictEqual((await run.finalPromise).outcome, "succeeded");
		} finally {
			push("end");
			await bundle.extension.stop?.();
		}
	});

	it("preserves session, verification and flow restrictions on post-settle live events and avoids duplicate emission", async () => {
		const stateDir = process.env.PANCODE_STATE_DIR;
		ok(stateDir);
		const context = dispatchStubContext();
		const completed: DispatchCompletedPayload[] = [];
		const failed: unknown[] = [];
		context.bus.subscribe("run.completed", (payload) => {
			completed.push(payload);
		});
		context.bus.subscribe("run.failed", (payload) => {
			failed.push(payload);
		});

		const flowRestrictions = {
			version: 1 as const,
			restrictions: [
				{
					ruleId: "secret-rule",
					policyHash: "hash-1",
					sourceRef: "env:SECRET",
					recipients: ["local-only"],
				},
			],
		};
		const ledger = openRunRegistry({ maxRuns: 10 });
		const row = ledger.create({
			agentId: "scout",
			executionRole: "explorer",
			task: "check",
			connectionId: "t1",
			wireModelId: "m1",
			runtimeId: "r1",
			runtimeKind: "http",
			sessionId: "sess-42",
			cwd: process.cwd(),
		});
		const settled = settleUnfinishedRun(row, {
			terminal: { terminalReason: "completed" },
			outcome: "succeeded",
			detail: "done",
			endedAt: new Date().toISOString(),
			processExitCode: 0,
		});
		settled.facts.flowRestrictions = flowRestrictions;
		settled.facts.hostVerification = {
			status: "verified",
			strategy: "single",
			checks: 1,
			failed: 0,
			failedOnBase: 0,
			executed: 1,
			reused: 0,
			skipped: 0,
		};
		emitSettledDispatchEvent(
			{ context },
			{
				runId: row.id,
				req: { agentId: "scout", executionRole: "explorer", task: "check", ownerSessionId: "sess-42" },
				requestOrigin: "internal",
				connectionId: "t1",
				wireModelId: "m1",
				runtimeId: "r1",
				runtimeKind: "http",
				lineage: { parentRunId: null, rootRunId: row.id, depth: 0, attempt: 0 },
				hostRun: undefined,
			},
			settled.facts,
		);
		strictEqual(completed.length, 1);
		strictEqual(failed.length, 0);
		strictEqual(completed[0]?.sessionId, "sess-42");
		strictEqual(completed[0]?.hostVerification, "verified");
		deepStrictEqual(completed[0]?.flowRestrictions, flowRestrictions);

		// Throwing after run.completed is emitted must not emit a duplicate terminal event.
		const controlled = controlledWorker();
		let threwOnce = false;
		const ctx2 = dispatchStubContext();
		let runCompletedCount = 0;
		let runFailedCount = 0;
		ctx2.bus.subscribe("run.completed", () => {
			runCompletedCount += 1;
		});
		ctx2.bus.subscribe("run.failed", () => {
			runFailedCount += 1;
		});
		const bundle = makeDispatchBundle(ctx2, {
			spawnWorker: () => controlled.worker,
		});
		await bundle.extension.start();
		const originalEmit = ctx2.bus.emit.bind(ctx2.bus);
		ctx2.bus.emit = ((topic: Parameters<typeof ctx2.bus.emit>[0], payload: unknown, ...rest: unknown[]) => {
			originalEmit(topic, payload as never, ...(rest as []));
			if (topic === "run.completed" && !threwOnce) {
				threwOnce = true;
				throw new Error("subscriber failed after publish");
			}
		}) as typeof ctx2.bus.emit;
		try {
			const run = await bundle.contract.dispatch(request);
			controlled.finish();
			await rejects(run.finalPromise, /subscriber failed after publish/);
			strictEqual(runCompletedCount, 1);
			strictEqual(runFailedCount, 0);
			strictEqual(bundle.contract.getRun(run.runId)?.status, "completed");
			strictEqual(bundle.contract.getRun(run.runId)?.outcome, "succeeded");
		} finally {
			await bundle.extension.stop?.();
		}
	});

	it("startup recovery settles abandoned journals before persisting and restores canceled runs from their journals", async () => {
		const stateDir = process.env.PANCODE_STATE_DIR;
		ok(stateDir);
		const ledger = openRunRegistry({ maxRuns: 10 });
		// 1) Abandoned run with an open journal: start() must persist run.settled before returning.
		const abandoned = ledger.create({
			agentId: "scout",
			executionRole: "explorer",
			task: "abandoned run",
			connectionId: "t1",
			wireModelId: "m1",
			runtimeId: "r1",
			runtimeKind: "http",
			sessionId: null,
			cwd: process.cwd(),
		});
		ledger.update(abandoned.id, { status: "running", pid: 999_999 });
		const abandonedJournal = await openRunTelemetry(
			{ sessionId: null, runId: abandoned.id, agent: { role: "worker", id: abandoned.id } },
			telemetryRunDirectory(stateDir, abandoned.id),
		);
		abandonedJournal.feed({ kind: "open", runId: abandoned.id, agentId: "scout" }, 1_000_000);
		await abandonedJournal.close();

		// 2) Canceled run settled in its journal while its row still reads running.
		const canceled = ledger.create({
			agentId: "scout",
			executionRole: "explorer",
			task: "canceled run",
			connectionId: "t1",
			wireModelId: "m1",
			runtimeId: "r1",
			runtimeKind: "http",
			sessionId: null,
			cwd: process.cwd(),
		});
		ledger.update(canceled.id, { status: "running", pid: 999_998 });
		const canceledJournal = await openRunTelemetry(
			{ sessionId: null, runId: canceled.id, agent: { role: "worker", id: canceled.id } },
			telemetryRunDirectory(stateDir, canceled.id),
		);
		await canceledJournal.settle(
			settleUnfinishedRun(canceled, {
				terminal: { terminalReason: "cancelled_by_operator" },
				outcome: "canceled",
				detail: "canceled by operator",
				endedAt: new Date().toISOString(),
				processExitCode: null,
			}),
		);
		await canceledJournal.close();
		await ledger.persist();

		const bundle = makeDispatchBundle(dispatchStubContext());
		await bundle.extension.start();
		try {
			const abandonedSettled = readSettledRun(stateDir, abandoned.id);
			ok(abandonedSettled !== null, "abandoned run.settled landed before start() returned");
			strictEqual(abandonedSettled.settled.outcome, "stalled");
			strictEqual(bundle.contract.getRun(abandoned.id)?.status, "dead");
			strictEqual(bundle.contract.getRun(canceled.id)?.status, "interrupted");
			strictEqual(bundle.contract.getRun(canceled.id)?.outcome, "canceled");
		} finally {
			await bundle.extension.stop?.();
		}
	});
});

describe("dispatch memory scope", () => {
	function repoRecord(id: string, repo: string, lesson: string): MemoryRecord {
		return {
			id,
			scope: "repo",
			key: `lesson-${id}`,
			lesson,
			evidenceRefs: ["run:synthetic"],
			appliesWhen: [],
			avoidWhen: [],
			confidence: 0.9,
			createdAt: "2026-09-21T00:00:00.000Z",
			approved: true,
			approval: { by: "operator", at: "2026-01-01T00:00:00.000Z" },
			repository: { kind: "canonical-path", key: repo },
		};
	}

	test("a worker dispatched into another checkout carries that checkout's memory, not the host's", (t) => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-dispatch-scope-")));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const host = join(root, "host");
		const other = join(root, "other");
		mkdirSync(host);
		mkdirSync(other);
		mkdirSync(join(root, "memory"));
		writeFileSync(
			memoryStorePath(root),
			JSON.stringify({
				version: 2,
				records: [
					repoRecord("mem-00000000000000b1", host, "HOST-ONLY lesson about the host checkout."),
					repoRecord("mem-00000000000000b2", other, "OTHER-ONLY lesson about the other checkout."),
				],
			}),
		);
		const build = (workerCwd?: string) =>
			buildDispatchMemorySection({
				dataDir: root,
				cwd: host,
				...(workerCwd !== undefined ? { workerCwd } : {}),
				settings: DEFAULT_SETTINGS,
				route: { agentId: "worker", wants: "balanced" },
			});
		const local = build();
		ok(local.includes("HOST-ONLY") && !local.includes("OTHER-ONLY"), local);
		for (const workerCwd of [other, "../other"]) {
			const remote = build(workerCwd);
			ok(remote.includes("OTHER-ONLY"), remote);
			ok(!remote.includes("HOST-ONLY"), `host memory leaked into a worker in ${workerCwd}`);
		}
	});
});

describe("dispatch plan preview", () => {
	test("the plan-card task preview keeps line breaks and tabs, and still neutralizes other control characters", () => {
		const view = describeDispatchPlan({
			tasks: [{ agent: "scout", task: "Survey the soil\nthen report\twith\u001b[31m colour" }],
		});
		const line = view.text.split("\n").find((row) => row.includes("task_preview="));
		ok(line, "the plan has a task line");
		ok(line.includes("task_preview="), "the preview stays on its one plan line");
		const summary = readDispatchPlan(view.text);
		ok(summary, "the card reads the plan");
		strictEqual(summary.members[0]?.task, "Survey the soil\nthen report with?[31m colour");
		deepStrictEqual(summary.members[0]?.task?.split("\n").length, 2, "the parsed task carries a real line break");
		const rows = islandParts(
			{
				requestId: "plan-preview",
				tool: ToolNames.Dispatch,
				actionClass: "dispatch",
				axis: { kind: "autonomy", level: "default" },
				origin: { kind: "main" },
				reason: "dispatch",
				artifact: { kind: "dispatch-plan", text: view.text },
			},
			120,
			"",
			true,
			true,
			false,
		).body.map(stripTerminalSequences);
		ok(
			rows.some((row) => row.includes("scout") && row.includes("Survey the soil then report with?[31m colour")),
			rows.join("\n"),
		);
	});

	test("a resolved parallel plan's card rows name each task's agent, not its task slot", () => {
		const summary = readDispatchPlan(
			[
				"dispatch plan: topology=parallel tasks=2",
				'    1. role=task#1 agent=scout connection=openai-codex model=gpt-6-luna host=local task_preview="List the exports"',
				"      route: connection named in the call",
				'    2. role=task#2 agent=coder connection=openai-codex model=gpt-6-luna host=local task_preview="Add a test"',
				"      route: connection named in the call",
			].join("\n"),
		);
		ok(summary, "the card reads the plan");
		deepStrictEqual(
			summary.members.map((member) => member.label ?? member.agent),
			["scout", "coder"],
		);
		strictEqual(planRouteSources(summary).shared, "connection named in the call");
	});

	test("the card's inspect lists the arguments the model sent, not the plan the harness attached", async () => {
		const registry = createRegistry({ safety: createWorkerSafety({ cwd: process.cwd() }), autonomy: () => "default" });
		registry.register({
			name: ToolNames.Dispatch,
			description: "stub dispatch",
			parameters: {} as ToolSpec["parameters"],
			baseActionClass: "dispatch",
			run: async () => ({ kind: "ok", output: "dispatched" }),
		});
		const invocations: Array<() => unknown> = [];
		createOverlayPermissionLifecycle({
			toolRegistry: registry,
			bus: createTelemetryHub(),
			dispatch: {},
			getAutonomy: () => "default",
			getOverlayState: () => "closed",
			openPermissionOverlay: (_view, _inspect, invocation) => {
				if (invocation !== undefined) invocations.push(invocation);
				return true;
			},
			closeOverlay: () => {},
			appendNotice: () => {},
			applyApprovalState: () => {},
			requestRender: () => {},
			stopActiveTurn: () => {},
		});
		const parks: PermissionRequiredMeta[] = [];
		registry.onPermissionRequired((_call, _decision, meta) => parks.push(meta));
		const tasks = [
			{ agent: "scout", task: "List the exports" },
			{ agent: "coder", task: "Add a test" },
		];
		const pending = registry.invoke({
			tool: ToolNames.Dispatch,
			args: { mode: "parallel", tasks, [RESOLVED_DISPATCH_PLAN_ARGUMENT]: { version: 1 } },
		});
		while (parks.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
		deepStrictEqual(invocations[0]?.(), { mode: "parallel", tasks });
		registry.cancelParkedCall(parks[0]?.requestId ?? "", "denied", { denied: true });
		strictEqual((await pending).kind, "blocked");
	});
});

describe("dispatch session ownership across sessions", () => {
	/**
	 * Two PanCode sessions on one machine share one state dir. Each is modelled here
	 * as its own dispatch bundle over the same isolated state root, which is
	 * exactly what two processes are: separate in-memory ledgers over one
	 * runs.json, agentives/, receipts/, and gate journal. The only stand-in is
	 * the worker process.
	 */

	function controlledWorker() {
		let resolve!: (value: SpawnedWorkerResult) => void;
		const done = new Promise<SpawnedWorkerResult>((yes) => {
			resolve = yes;
		});
		let aborts = 0;
		let refusedTool: string | null = null;
		const worker: SpawnedWorker = {
			pid: null,
			promise: done,
			heartbeatAt: { current: Date.now(), monotonic: performance.now() },
			abort() {
				aborts += 1;
				resolve({ exitCode: null, signal: "SIGTERM" });
			},
			send() {
				return true;
			},
			events: (async function* () {
				const outcome = await done;
				if (refusedTool !== null) {
					const payload = { tool: refusedTool, toolCallId: "refused-1" };
					yield { type: "pancode_tool_start", payload };
					yield { type: "pancode_tool_finish", payload: { ...payload, outcome: "blocked" } };
				}
				// A provenance report owes observed evidence, so a run that succeeds reads once first.
				if (outcome.exitCode === 0) for (const event of observedReadEvents()) yield event;
				if (outcome.exitCode === 0)
					yield {
						type: "message_end",
						message: {
							role: "assistant",
							stopReason: "stop",
							content: JSON.stringify({ confirmedFacts: [], missingEvidence: [], nextInspections: [] }),
						},
					};
			})(),
		};
		return {
			worker,
			aborts: () => aborts,
			finish: () => resolve({ exitCode: 0, signal: null }),
			/** Finish cleanly after one call the worker tried was kept from running. */
			finishRefused: (tool: string) => {
				refusedTool = tool;
				resolve({ exitCode: 0, signal: null });
			},
		};
	}

	interface SessionFixture {
		contract: DispatchContract;
		workers: ReturnType<typeof controlledWorker>[];
		request: DispatchRequest;
		call(tool: string, args: Record<string, unknown>): Promise<ToolResult>;
		stop(): Promise<void>;
	}

	async function openSession(
		scratch: IsolatedPancodeEnv,
		sessionId: string,
		projectDir: string,
		parentSessionId: string | null = null,
	): Promise<SessionFixture> {
		const workers: ReturnType<typeof controlledWorker>[] = [];
		const bundle = makeDispatchBundle(dispatchStubContext(), {
			getSessionId: () => sessionId,
			getSessionParentId: () => parentSessionId,
			spawnWorker: () => {
				const worker = controlledWorker();
				workers.push(worker);
				return worker.worker;
			},
		});
		await bundle.extension.start();
		const registry = createRegistry({ safety: createWorkerSafety({ cwd: scratch.dir }) });
		registerAllTools(registry, { mcpCapabilities: false, dispatch: bundle.contract });
		return {
			contract: bundle.contract,
			workers,
			request: {
				agentId: "scout",
				executionRole: "explorer",
				task: "Inspect isolated fixture evidence.",
				cwd: projectDir,
				requestOrigin: "internal",
				resultContractOverride: { kind: "provenance-report" },
			},
			async call(tool, args) {
				const verdict = await registry.invoke({ tool, args }, { sessionId });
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

	async function callAs(
		contract: DispatchContract,
		sessionId: string,
		tool: string,
		args: Record<string, unknown>,
	): Promise<ToolResult> {
		const registry = createRegistry({ safety: createWorkerSafety({ cwd: process.cwd() }) });
		registerAllTools(registry, { mcpCapabilities: false, dispatch: contract });
		const verdict = await registry.invoke({ tool, args }, { sessionId });
		if (verdict.kind !== "ok") throw new Error(`${tool} was not admitted: ${JSON.stringify(verdict)}`);
		return verdict.result;
	}

	function errorMessage(result: ToolResult): string {
		if (result.kind !== "error") throw new Error(`expected error, got ${JSON.stringify(result)}`);
		return result.message;
	}

	/** A finished run in session A, persisted before session B opens its ledger. */
	async function finishedRunInA(scratch: IsolatedPancodeEnv, projectA: string) {
		const a = await openSession(scratch, "session-a", projectA);
		const handle = await a.contract.dispatch(a.request);
		a.workers[0]?.finish();
		const receipt = await handle.finalPromise;
		return { a, runId: handle.runId, receipt };
	}

	describe("dispatch session ownership", () => {
		let scratch: IsolatedPancodeEnv;
		let projectA: string;
		beforeEach(async () => {
			scratch = await isolatePancodeEnv("pancode-session-ownership-");
			// Outside process.cwd(), so session B (which runs in process.cwd()) is in
			// another project from session A's runs.
			projectA = join(scratch.dir, "project-a");
			mkdirSync(projectA, { recursive: true });
		});
		afterEach(() => scratch.restore());

		it("stamps the dispatching session on the run row and its sealed receipt", async () => {
			const { a, runId, receipt } = await finishedRunInA(scratch, projectA);
			try {
				strictEqual(receipt.sessionId, "session-a");
				strictEqual(a.contract.getRun(runId)?.sessionId, "session-a");
				deepStrictEqual(a.contract.owner?.(), { sessionId: "session-a", cwd: process.cwd() });
				const read = okResult(await a.call(ToolNames.Monitor, { mode: "record", run_id: runId }));
				strictEqual((read.details?.runIntegrity as { state: string }).state, "verified", "the stamp is inside the seal");
			} finally {
				await a.stop();
			}
		});

		it("keeps another session's detached batch out of the nudge and refuses to collect it", async () => {
			const { a, runId } = await finishedRunInA(scratch, projectA);
			await a.contract.detached?.register({
				batchId: "batch-a",
				runs: [{ runId, assignmentId: runId, agentId: "scout" }],
				sessionId: "session-a",
				cwd: projectA,
			});
			const b = await openSession(scratch, "session-b", process.cwd());
			try {
				deepStrictEqual(openDetachedBatchViews(b.contract), [], "session B is never nudged about A's batch");
				deepStrictEqual(
					openDetachedBatchViews(a.contract).map((view) => [view.id, view.terminal, view.total]),
					[["batch-a", 1, 1]],
				);

				match(
					errorMessage(await b.call(ToolNames.Monitor, { mode: "collect", batch_id: "batch-a" })),
					/batch 'batch-a' belongs to another session/,
				);
				strictEqual(getDetachedBatch("batch-a")?.collectedAt, null, "a refused collect leaves the batch open");

				const collected = okResult(await a.call(ToolNames.Monitor, { mode: "collect", batch_id: "batch-a" }));
				strictEqual(collected.details?.collected, true);
			} finally {
				await b.stop();
				await a.stop();
			}
		});

		it("lets a fork collect its parent's uncollected batch once but never cancel the parent's live run", async () => {
			const parent = await openSession(scratch, "session-p", projectA);
			const handle = await parent.contract.dispatch(parent.request);
			await parent.contract.detached?.register({
				batchId: "batch-p",
				runs: [{ runId: handle.runId, assignmentId: handle.runId, agentId: "scout" }],
				sessionId: "session-p",
				cwd: projectA,
			});
			const fork = await openSession(scratch, "session-f", process.cwd(), "session-p");
			const stranger = await openSession(scratch, "session-x", process.cwd());
			try {
				match(
					errorMessage(await fork.call(ToolNames.Steer, { run_id: handle.runId, action: "cancel" })),
					/belongs to session session-p, which this session was forked from;/,
				);
				strictEqual(parent.workers[0]?.aborts(), 0, "the fork never touched the parent's live worker");
				parent.workers[0]?.finish();
				await handle.finalPromise;

				deepStrictEqual(
					openDetachedBatchViews(fork.contract).map((view) => [view.id, view.terminal, view.total]),
					[["batch-p", 1, 1]],
				);
				deepStrictEqual(openDetachedBatchViews(stranger.contract), [], "a non-ancestor is never nudged");
				match(
					errorMessage(await stranger.call(ToolNames.Monitor, { mode: "collect", batch_id: "batch-p" })),
					/batch 'batch-p' belongs to another session/,
				);

				strictEqual(
					okResult(await fork.call(ToolNames.Monitor, { mode: "collect", batch_id: "batch-p" })).details?.collected,
					true,
				);
				deepStrictEqual(openDetachedBatchViews(parent.contract), [], "the first collect silences every nudge");
				deepStrictEqual(openDetachedBatchViews(fork.contract), []);
				// The parent's next turn is told once who collected its batch and how each run ended.
				const parentTurns = createTurnControlRunner({
					dispatch: parent.contract,
					getTurnConstraints: () => undefined,
					finishedDetachedBatchIds: () => finishedDetachedBatchIds(parent.contract),
					emitNotice: () => {},
				});
				const turn = () => parentTurns.run({ userTurnId: "turn-p", signal: new AbortController().signal });
				const notice = await turn();
				match(
					notice.block ?? "",
					new RegExp(
						`^\\[Collected elsewhere\\][^]*batch batch-p was collected by session session-f: run ${handle.runId} \\(scout\\) succeeded\\. It is settled, not running in the background`,
					),
				);
				await notice.acknowledge?.();
				strictEqual((await turn()).block, null, "the parent is told once after committing the notice");
				match(
					okResult(await parent.call(ToolNames.Monitor, { mode: "collect", batch_id: "batch-p" })).output,
					/batch batch-p \(already collected by session session-f\)/,
				);
				match(
					errorMessage(await fork.call(ToolNames.Monitor, { mode: "collect", batch_id: "batch-p" })),
					/batch 'batch-p' was already collected/,
				);
			} finally {
				await stranger.stop();
				await fork.stop();
				await parent.stop();
			}
		});

		it("a fork adopts its parent's pending worker asks like a collect, and the parent no longer holds them (bt-11)", async () => {
			let session: { id: string; parent: string | null } = { id: "session-p", parent: null };
			// Main mode routes a main-routed run's asks through the grant broker (judge mode denies them with no judge here).
			const settings = structuredClone(DEFAULT_SETTINGS);
			settings.fleet.permissions.mode = "main";
			const context = dispatchStubContext({ settings });
			let plainAsked = false;
			const forwarded: Array<{ requestId: unknown; sessionId: unknown }> = [];
			context.bus.subscribe("approval.requested", (payload) => {
				if (payload.requestId === "ask-p") plainAsked = true;
				if (payload.escalation === true && payload.requestId !== "ask-p")
					forwarded.push({ requestId: payload.requestId, sessionId: payload.sessionId });
			});
			const effect = grantEffectDescriptor("bash", { command: "touch out.txt" });
			const sent: unknown[] = [];
			const grantSent: unknown[] = [];
			let finish!: (value: SpawnedWorkerResult) => void;
			const done = new Promise<SpawnedWorkerResult>((resolve) => {
				finish = resolve;
			});
			const bundle = makeDispatchBundle(context, {
				getSessionId: () => session.id,
				getSessionParentId: () => session.parent,
				// An attended TUI: the main agent's approval below yolo goes to the operator's card.
				workerPermissionResponder: true,
				spawnWorker: (spec, opts) => {
					const grant = spec.escalation?.grant;
					return {
						pid: null,
						promise: done,
						heartbeatAt: { current: Date.now(), monotonic: performance.now() },
						abort: () => finish({ exitCode: null, signal: "SIGTERM" }),
						send: (value) => {
							(grant === undefined ? sent : grantSent).push(value);
							return true;
						},
						events: (async function* () {
							if (grant === undefined) {
								yield {
									type: "pancode_permission_escalated",
									payload: { requestId: "ask-p", tool: "bash", summary: "touch out.txt", timeoutMs: 120_000 },
								};
							} else {
								opts?.onGrantRequest?.({
									requestId: "grant-p",
									attemptToken: grant.attemptToken,
									attempt: grant.attempt,
									tool: "bash",
									actionClass: "execute",
									authority: "main",
									argDigest: grantEffectDigest(effect),
									effect,
									summary: "bash requires execute confirmation",
									reasons: [],
									timeoutMs: 120_000,
								});
							}
							await done;
						})(),
					};
				},
			});
			await bundle.extension.start();
			const { contract } = bundle;
			const handle = await contract.dispatch({
				agentId: "scout",
				executionRole: "explorer",
				task: "Inspect isolated fixture evidence.",
				cwd: projectA,
				requestOrigin: "internal",
				resultContractOverride: { kind: "provenance-report" },
			});
			const brokered = await contract.dispatch({
				agentId: "coder",
				executionRole: "builder",
				task: "Touch out.txt.",
				cwd: projectA,
				requestOrigin: "agent",
				mainGrantRoute: { kind: "yield" },
			});
			const pendingGrants = (sessionId: string) =>
				contract.grants?.list({ sessionId, pendingOnly: true }).map((view) => view.runId) ?? [];
			try {
				for (let i = 0; i < 400 && !(plainAsked && pendingGrants("session-p").length > 0); i++) {
					await new Promise((resolve) => setTimeout(resolve, 25));
				}
				deepStrictEqual(pendingGrants("session-p"), [brokered.runId]);
				strictEqual(
					contract.workerPermissionRefusal?.(handle.runId, "ask-p"),
					null,
					"the dispatching session holds its ask",
				);
				// /fork in the same process: the parent is parked, so nobody else can ever answer its asks.
				context.bus.emit("session.parked", { sessionId: "session-p", reason: "fork", at: Date.now() });
				session = { id: "session-f", parent: "session-p" };
				context.bus.emit("session.created", { sessionId: "session-f", cwdHash: "fixture", at: Date.now() });
				deepStrictEqual(
					pendingGrants("session-f"),
					[brokered.runId],
					"the fork adopts the brokered ask, not a revoked one",
				);
				deepStrictEqual(pendingGrants("session-p"), []);
				deepStrictEqual(grantSent, [], "the fork's open denied nothing");
				strictEqual(contract.workerPermissionRefusal?.(handle.runId, "ask-p"), null, "the fork adopts the orphaned ask");
				session = { id: "session-p", parent: null };
				const refusal = contract.workerPermissionRefusal?.(handle.runId, "ask-p") ?? "";
				match(
					refusal,
					/^the ask is held by session session-f \(run '[^']+'\); only that session can answer it\. \/resume session-f to answer it$/,
				);
				throws(() => contract.resolveWorkerPermission?.(handle.runId, "ask-p", "approve"), /held by session session-f/);
				session = { id: "session-x", parent: null };
				match(
					contract.workerPermissionRefusal?.(handle.runId, "ask-p") ?? "",
					/held by session session-f/,
					"a stranger never adopts",
				);
				session = { id: "session-f", parent: "session-p" };
				contract.resolveWorkerPermission?.(handle.runId, "ask-p", "approve");
				deepStrictEqual(sent, [{ type: "permission_decision", requestId: "ask-p", decision: "approve" }]);
				// Answering the adopted brokered ask is the ask's, not steering the run (live wave 32): the fork's agent
				// approves through steer, and below yolo that puts the card in front of the fork's operator.
				const grantId = contract.grants?.list({ sessionId: "session-f", pendingOnly: true })[0]?.requestId ?? "";
				const approving = callAs(contract, "session-f", ToolNames.Steer, {
					run_id: brokered.runId,
					action: "approve",
					request_id: grantId,
				});
				for (let i = 0; i < 200 && forwarded.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
				deepStrictEqual(forwarded, [{ requestId: grantId, sessionId: "session-f" }], "the fork's card opens");
				strictEqual(contract.workerPermissionRefusal?.(brokered.runId, grantId), null);
				contract.resolveWorkerPermission?.(brokered.runId, grantId, "approve");
				match(okResult(await approving).output, new RegExp(`^the operator approved request ${grantId}`));
				match(
					errorMessage(
						await callAs(contract, "session-f", ToolNames.Steer, { run_id: brokered.runId, action: "guide", message: "x" }),
					),
					/belongs to session session-p, which this session was forked from;/,
					"answering the ask does not let the fork steer the run",
				);
				match(
					errorMessage(await callAs(contract, "session-f", ToolNames.Steer, { run_id: handle.runId, action: "cancel" })),
					/belongs to session session-p, which this session was forked from;/,
					"adopting the ask does not adopt the run",
				);
			} finally {
				finish({ exitCode: 0, signal: null });
				await Promise.allSettled([handle.finalPromise, brokered.finalPromise]);
				await bundle.extension.stop?.();
			}
		});

		it("a fork collects its grandparent's batch when the session between them was deleted (FL-14)", async () => {
			const parent = await openSession(scratch, "session-p", projectA);
			const handle = await parent.contract.dispatch(parent.request);
			await parent.contract.detached?.register({
				batchId: "batch-g",
				runs: [{ runId: handle.runId, assignmentId: handle.runId, agentId: "scout" }],
				sessionId: "session-p",
				cwd: projectA,
			});
			// session-m was forked from session-p, then deleted: no meta.json, only its telemetry journal is left.
			seedForkCallJournal(pancodeStateDir(), "session-m", {
				parentSessionId: "session-p",
				parentCwdHash: "fixture",
				parentTurnId: "turn-p",
				parentTurnAt: new Date().toISOString(),
			});
			const fork = await openSession(scratch, "session-f", process.cwd(), "session-m");
			try {
				parent.workers[0]?.finish();
				await handle.finalPromise;
				okResult(await fork.call(ToolNames.Monitor, { mode: "collect", batch_id: "batch-g" }));
			} finally {
				await fork.stop();
				await parent.stop();
			}
		});

		it("tells the dispatching session that a run a fork collected had a call refused", async () => {
			const parent = await openSession(scratch, "session-p", projectA);
			const handle = await parent.contract.dispatch(parent.request);
			await parent.contract.detached?.register({
				batchId: "batch-r",
				runs: [{ runId: handle.runId, assignmentId: handle.runId, agentId: "scout" }],
				sessionId: "session-p",
				cwd: projectA,
			});
			const fork = await openSession(scratch, "session-f", process.cwd(), "session-p");
			try {
				parent.workers[0]?.finishRefused(ToolNames.Read);
				await handle.finalPromise;
				okResult(await fork.call(ToolNames.Monitor, { mode: "collect", batch_id: "batch-r" }));
				const parentTurns = createTurnControlRunner({
					dispatch: parent.contract,
					getTurnConstraints: () => undefined,
					finishedDetachedBatchIds: () => finishedDetachedBatchIds(parent.contract),
					emitNotice: () => {},
				});
				match(
					(await parentTurns.run({ userTurnId: "turn-p", signal: new AbortController().signal })).block ?? "",
					new RegExp(
						`batch batch-r was collected by session session-f: run ${handle.runId} \\(scout\\) succeeded · 2 tool calls · 1 call refused\\. It is settled`,
					),
				);
			} finally {
				await fork.stop();
				await parent.stop();
			}
		});

		it("lists only this session's runs and refuses to inspect or collect another project's", async () => {
			const { a, runId } = await finishedRunInA(scratch, projectA);
			const b = await openSession(scratch, "session-b", process.cwd());
			try {
				const listed = okResult(await b.call(ToolNames.Monitor, { mode: "list" }));
				strictEqual(listed.output, "No dispatched runs recorded for this session.");
				const own = okResult(await a.call(ToolNames.Monitor, { mode: "list" }));
				deepStrictEqual(own.details?.runs, [{ runId, agentId: "scout", state: "succeeded" }]);

				for (const mode of ["status", "record", "tools", "peek", "wait"]) {
					match(
						errorMessage(await b.call(ToolNames.Monitor, { mode, run_id: runId, timeout_ms: 5 })),
						new RegExp(`run '${runId}' belongs to another project`),
						mode,
					);
				}
				match(
					errorMessage(await b.call(ToolNames.Monitor, { mode: "collect", run_ids: [runId] })),
					new RegExp(`run '${runId}' belongs to another session`),
				);
			} finally {
				await b.stop();
				await a.stop();
			}
		});

		it("lets a sibling session in the same project read a run but not act on it", async () => {
			const { a, runId } = await finishedRunInA(scratch, process.cwd());
			const sibling = await openSession(scratch, "session-sibling", process.cwd());
			try {
				okResult(await sibling.call(ToolNames.Monitor, { mode: "status", run_id: runId }));
				okResult(await sibling.call(ToolNames.Monitor, { mode: "record", run_id: runId }));
				strictEqual(
					okResult(await sibling.call(ToolNames.Monitor, { mode: "list" })).output,
					"No dispatched runs recorded for this session.",
				);
				match(
					errorMessage(await sibling.call(ToolNames.Monitor, { mode: "collect", run_ids: [runId] })),
					/belongs to another session/,
				);
			} finally {
				await sibling.stop();
				await a.stop();
			}
		});

		it("refuses to cancel or guide another session's live run", async () => {
			const a = await openSession(scratch, "session-a", projectA);
			const handle = await a.contract.dispatch(a.request);
			const b = await openSession(scratch, "session-b", process.cwd());
			try {
				match(
					errorMessage(await b.call(ToolNames.Steer, { run_id: handle.runId, action: "cancel" })),
					/belongs to session session-a;/,
				);
				match(
					errorMessage(await b.call(ToolNames.Steer, { run_id: handle.runId, action: "guide", message: "stop" })),
					/belongs to session session-a;/,
				);
				strictEqual(a.workers[0]?.aborts(), 0, "A's worker was never touched");
				okResult(await a.call(ToolNames.Steer, { run_id: handle.runId, action: "cancel" }));
				strictEqual(a.workers[0]?.aborts(), 1);
				await handle.finalPromise;
			} finally {
				await b.stop();
				await a.stop();
			}
		});

		it("refuses to continue another session's Scout run", async () => {
			const { a, runId, receipt } = await finishedRunInA(scratch, projectA);
			const b = await openSession(scratch, "session-b", process.cwd());
			try {
				throws(
					() =>
						loadVerifiedScoutSource({
							ref: { runId, runDigest: receipt.digest },
							dispatch: b.contract,
							agentSpecs: [],
						}),
					/Scout source run '.+' belongs to another session/,
				);
			} finally {
				await b.stop();
				await a.stop();
			}
		});

		it("recovers only gate records whose decider run this session owns", async () => {
			const { a, runId } = await finishedRunInA(scratch, projectA);
			const b = await openSession(scratch, "session-b", process.cwd());
			try {
				const subject = { runId, digest: "0".repeat(64) };
				stagePendingGateOutput({
					telemetry: { sessionId: "session-a", agent: { role: "main", id: "session-a" } },
					group: "review-a",
					topology: "review",
					cycle: 1,
					subjects: [subject],
					deciderRunId: runId,
					finalOutput: "{}",
				});
				stagePendingGateOutput({
					telemetry: { sessionId: "session-a", agent: { role: "main", id: "session-a" } },
					group: "review-unknown",
					topology: "review",
					cycle: 1,
					subjects: [{ runId: "not-in-any-ledger", digest: "1".repeat(64) }],
					deciderRunId: "not-in-any-ledger",
					finalOutput: "{}",
				});
				const ownsFor = (contract: DispatchContract) => {
					const ownership = dispatchOwnership(contract.owner?.() ?? { sessionId: null, cwd: process.cwd() });
					return (id: string) => {
						const run = contract.getRun(id);
						return run === null ? null : ownership.ownsRun(run);
					};
				};
				deepStrictEqual(preparePendingGateDecisionRecovery(undefined, { ownsRun: ownsFor(b.contract) }), {
					ready: [],
					unresolved: [],
				});
				deepStrictEqual(
					preparePendingGateDecisionRecovery(undefined, { ownsRun: ownsFor(a.contract) }).unresolved.map(
						(handle) => handle.record.kind === "output" && handle.record.group,
					),
					["review-a"],
				);

				// A journal file another project's run wrote, damaged: it names its
				// decider, so it is that project's problem and not B's.
				writeFileSync(
					join(gateDecisionsDirectory(), "pending", "damaged.json"),
					JSON.stringify({ version: 1, kind: "output", id: "damaged", deciderRunId: runId }),
				);
				deepStrictEqual(preparePendingGateDecisionRecovery(undefined, { ownsRun: ownsFor(b.contract) }).unresolved, []);
				throws(
					() => preparePendingGateDecisionRecovery(undefined, { ownsRun: ownsFor(a.contract) }),
					/pending gate decision journal is untrustworthy/,
				);
				// A record nothing can attribute still fails closed everywhere.
				writeFileSync(join(gateDecisionsDirectory(), "pending", "unreadable.json"), "{not json");
				throws(
					() => preparePendingGateDecisionRecovery(undefined, { ownsRun: ownsFor(b.contract) }),
					/pending gate decision journal is untrustworthy/,
				);
			} finally {
				await b.stop();
				await a.stop();
			}
		});
	});

	describe("dispatch ownership rules", () => {
		let scratch: IsolatedPancodeEnv;
		beforeEach(async () => {
			scratch = await isolatePancodeEnv("pancode-ownership-rules-");
		});
		afterEach(() => scratch.restore());

		it("gives a stamped row to its session and a legacy row to its project", () => {
			const project = join(scratch.dir, "project");
			mkdirSync(join(project, "sub"), { recursive: true });
			mkdirSync(`${project}-sibling`, { recursive: true });
			const ownership = dispatchOwnership({ sessionId: "s", cwd: project });
			ok(ownership.ownsRun({ sessionId: "s", cwd: "/anywhere" }));
			ok(!ownership.ownsRun({ sessionId: "t", cwd: project }));
			ok(ownership.seesRun({ sessionId: "t", cwd: project }), "a sibling session's run in this project is readable");
			ok(ownership.ownsRun({ sessionId: null, cwd: join(project, "sub") }), "a legacy row belongs to its project");
			ok(!ownership.ownsRun({ sessionId: null, cwd: `${project}-sibling` }), "a path prefix is not containment");
			ok(!ownership.ownsRun({ sessionId: null, cwd: "" }), "an unrecorded cwd belongs to no project");
			ok(!ownership.ownsBatch({ sessionId: null }), "a legacy batch without a cwd belongs to no one");
			ok(ownership.ownsBatch({ sessionId: null, cwd: project }));
			ok(!ownership.ownsBatch({ sessionId: "t", cwd: project }));
		});

		it("lists /views dispatch rows from this session and this project only", async () => {
			const project = join(scratch.dir, "project");
			mkdirSync(project, { recursive: true });
			const row = (id: string, sessionId: string | null, cwd: string) => ({ ...fixtureEnvelope(id), sessionId, cwd });
			writeFileSync(
				join(pancodeStateDir(), "runs.json"),
				JSON.stringify([
					row("own", "s", "/elsewhere"),
					row("sibling", "t", project),
					row("legacy", null, project),
					row("foreign", "t", "/other-project"),
					// A fork's /views lists its ancestors' runs as monitor does, through a deleted parent too (FL-14).
					row("parent", "m", "/parent-project"),
					row("grandparent", "g", "/grand-project"),
				]),
			);
			seedForkCallJournal(pancodeStateDir(), "m", {
				parentSessionId: "g",
				parentCwdHash: "fixture",
				parentTurnId: "turn-g",
				parentTurnAt: "2026-09-22T00:00:00Z",
			});
			const provider = new DispatchArtifactProvider({
				stateDir: pancodeStateDir(),
				sessionMeta: {
					id: "s",
					cwd: project,
					cwdHash: "fixture",
					createdAt: "2026-09-23T00:00:00Z",
					endedAt: null,
					model: null,
					connection: null,
					pancodeVersion: "0.5.4",
					piMonoVersion: "fixture",
					platform: "linux",
					nodeVersion: process.version,
					sessionFormatVersion: CURRENT_SESSION_FORMAT_VERSION,
					parentSessionId: "m",
				},
			});
			deepStrictEqual((await provider.list()).map((artifact) => artifact.id).sort(), [
				"grandparent",
				"legacy",
				"own",
				"parent",
				"sibling",
			]);
		});
	});
});

describe("dispatch write-root requests", () => {
	const ASK = { scope: "the fix needs a regression test", reason: "write-root", paths: ["tests/a.test.ts"] };

	/** A coder whose first attempt asks for `tests/a.test.ts` and changes nothing; later attempts finish clean. */
	function writeRootFleet() {
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.safety.sandbox = "off";
		const context = dispatchStubContext({ settings });
		const specs: WorkerSpec[] = [];
		const bundle = makeDispatchBundle(context, {
			heartbeatIntervalMs: 3_600_000,
			spawnWorker: (spec) => {
				specs.push(spec);
				const asking = specs.length === 1;
				const worker: SpawnedWorker = {
					pid: null,
					promise: Promise.resolve({ exitCode: 0, signal: null }),
					heartbeatAt: { current: Date.now(), monotonic: performance.now() },
					abort: () => {},
					send: () => true,
					events: (async function* () {
						if (asking) {
							yield { type: "tool_execution_start", toolCallId: "c1", toolName: "limitation", args: ASK };
							yield {
								type: "tool_execution_end",
								toolCallId: "c1",
								toolName: "limitation",
								isError: false,
								result: { content: [{ type: "text", text: "limitation recorded" }] },
							};
						}
						yield {
							type: "message_end",
							message: {
								role: "assistant",
								stopReason: "stop",
								content: JSON.stringify({
									completion: { state: "done", limitations: [], unverified: [] },
									mutatedPaths: [],
									validations: [],
									summary: asking ? "stopped: tests/a.test.ts is outside my write roots" : "nothing left to change",
								}),
							},
						};
					})(),
				};
				return worker;
			},
		});
		return { bundle, specs };
	}

	async function waitFor(check: () => boolean): Promise<void> {
		for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 25));
	}

	describe("a worker's request for wider write roots", () => {
		let scratch: IsolatedPancodeEnv;
		beforeEach(async () => {
			scratch = await isolatePancodeEnv("pancode-write-root-request-");
		});
		afterEach(() => scratch.restore());

		function coderRequest(routable: boolean): DispatchRequest {
			const scope = declaredScopeIntent({ writeRoots: ["src/"] });
			ok(scope.ok);
			return {
				agentId: "coder",
				executionRole: "builder",
				task: "Fix the parser in src/parse.ts.",
				cwd: scratch.dir,
				intent: scope.intent,
				...(routable ? { ownerSessionId: "s1", mainGrantRoute: { kind: "yield" as const } } : {}),
			};
		}

		it("parks for the main agent and, approved, continues the same assignment with the wider roots", async () => {
			const fleet = writeRootFleet();
			await fleet.bundle.extension.start();
			try {
				const grants = fleet.bundle.contract.grants;
				ok(grants !== undefined);
				const announced: string[] = [];
				const unsubscribe = grants.onPending((view) => announced.push(view.tool));
				const first = await fleet.bundle.contract.dispatch(coderRequest(true));
				await waitFor(() => grants.list({ pendingOnly: true }).length > 0);
				unsubscribe();
				deepStrictEqual(announced, ["write_roots"], "a parked request is pushed, not only listed");
				const [pending] = grants.list({ pendingOnly: true });
				strictEqual(pending?.tool, "write_roots");
				strictEqual(pending?.approvalAuthority, "main");
				match(pending?.summary ?? "", /tests\/a\.test\.ts/u);
				strictEqual(fleet.bundle.contract.assignments?.get(first.runId)?.status, "running");

				const outcome = await grants.decideAsMain({
					requestId: pending.requestId,
					runId: pending.runId,
					decision: "approve",
					sessionId: "s1",
					autonomy: "yolo",
				});
				ok(outcome.ok, outcome.message);
				await fleet.bundle.contract.assignments?.get(first.runId)?.terminal;
				strictEqual(fleet.specs.length, 2);
				ok(
					fleet.specs[1]?.envelope.write.roots.includes(join(scratch.dir, "tests/a.test.ts")),
					"the new attempt may write the path",
				);
				match(JSON.stringify(fleet.specs[1]), /widened your write roots to include tests\/a\.test\.ts/u);
				const assignment = fleet.bundle.contract.assignments?.get(first.runId);
				strictEqual(assignment?.attempts.length, 2);
				match(assignment?.attempts[1]?.retryReason ?? "", /write roots widened to tests\/a\.test\.ts/u);
				strictEqual(grants.get(pending.requestId)?.state, "completed");
			} finally {
				await fleet.bundle.extension.stop?.();
			}
		});

		it("settles the assignment as not done when the request is denied", async () => {
			const fleet = writeRootFleet();
			await fleet.bundle.extension.start();
			try {
				const grants = fleet.bundle.contract.grants;
				ok(grants !== undefined);
				const first = await fleet.bundle.contract.dispatch(coderRequest(true));
				await waitFor(() => grants.list({ pendingOnly: true }).length > 0);
				const [pending] = grants.list({ pendingOnly: true });
				ok(pending !== undefined);
				await grants.decideAsMain({
					requestId: pending.requestId,
					runId: pending.runId,
					decision: "deny",
					sessionId: "s1",
					autonomy: "yolo",
				});
				await fleet.bundle.contract.assignments?.get(first.runId)?.terminal;
				const assignment = fleet.bundle.contract.assignments?.get(first.runId);
				strictEqual(assignment?.status, "failed");
				match(assignment?.outcomeDetail ?? "", /write roots tests\/a\.test\.ts was denied by the main agent/u);
				strictEqual(fleet.specs.length, 1);
			} finally {
				await fleet.bundle.extension.stop?.();
			}
		});

		it("cancels a parked request and its assignment when the session drains", async () => {
			const fleet = writeRootFleet();
			await fleet.bundle.extension.start();
			try {
				const grants = fleet.bundle.contract.grants;
				ok(grants !== undefined);
				const first = await fleet.bundle.contract.dispatch(coderRequest(true));
				await waitFor(() => grants.list({ pendingOnly: true }).length > 0);
				const [pending] = grants.list({ pendingOnly: true });
				ok(pending !== undefined);
				await fleet.bundle.contract.drain();
				await fleet.bundle.contract.assignments?.get(first.runId)?.terminal;
				strictEqual(grants.get(pending.requestId)?.state, "canceled");
				strictEqual(fleet.bundle.contract.assignments?.get(first.runId)?.status, "canceled");
				strictEqual(fleet.specs.length, 1);
			} finally {
				await fleet.bundle.extension.stop?.();
			}
		});

		it("names the re-dispatch when nobody can answer the request", async () => {
			const fleet = writeRootFleet();
			await fleet.bundle.extension.start();
			try {
				const first = await fleet.bundle.contract.dispatch(coderRequest(false));
				const receipt = await first.finalPromise;
				strictEqual(receipt.outcomeCode, "worker_not_done");
				match(receipt.outcomeDetail ?? "", /re-dispatch with intent\.write_roots including tests\/a\.test\.ts/u);
				strictEqual(fleet.bundle.contract.grants?.list({ pendingOnly: true }).length, 0);
			} finally {
				await fleet.bundle.extension.stop?.();
			}
		});
	});

	describe("resolveWriteRootRequest", () => {
		const scope = declaredScopeIntent({ writeRoots: ["src/"] });
		ok(scope.ok);
		const req = { cwd: "/repo", intent: scope.intent, task: "t" };

		it("keeps uncovered paths inside the run cwd and refuses the rest", () => {
			deepStrictEqual(resolveWriteRootRequest(req, { scope: "s", paths: ["/repo/tests/a.ts", "src/b.ts"] }), {
				ok: true,
				request: { scope: "s", paths: ["tests/a.ts"] },
			});
			const outside = resolveWriteRootRequest(req, { scope: "s", paths: ["../other/x.ts"] });
			ok(!outside.ok && /cannot be a write root/u.test(outside.reason));
			const covered = resolveWriteRootRequest(req, { scope: "s", paths: ["src/b.ts"] });
			ok(!covered.ok && /already cover/u.test(covered.reason));
			const unscoped = resolveWriteRootRequest({ cwd: "/repo", task: "t" }, { scope: "s", paths: ["tests/a.ts"] });
			ok(!unscoped.ok && /nothing to widen/u.test(unscoped.reason));
		});
	});
});

describe("detached batch wake", () => {
	function harness() {
		const world = {
			batches: [] as DetachedBatchNudgeView[],
			decisions: [] as DetachedBatchDecision[],
			streaming: false,
			operatorIdle: true,
		};
		const submits: Array<{ text: string; options: ChatSubmitOptions | undefined }> = [];
		const shown: string[] = [];
		let tick: (() => void) | null = null;
		const wake = createDetachedBatchWake({
			openBatches: () => world.batches,
			pendingDecisions: () => world.decisions,
			chat: {
				submit: async (text, options) => {
					submits.push({ text, options });
					options?.onAdmitted?.();
				},
				isStreaming: () => world.streaming,
				turnPreparation: () =>
					({ phase: "idle" }) as ReturnType<Parameters<typeof createDetachedBatchWake>[0]["chat"]["turnPreparation"]>,
				queuedMessages: () => ({ steer: [], followUp: [] }) as never,
				getSessionId: () => "session",
			},
			operatorIdle: () => world.operatorIdle,
			showTurn: (text) => shown.push(text),
			setInterval: (callback) => {
				tick = callback;
				return 1;
			},
			clearInterval: () => {
				tick = null;
			},
		});
		const settle = () => new Promise((resolve) => setImmediate(resolve));
		return { world, submits, shown, wake, settle, tick: () => tick?.(), polling: () => tick !== null };
	}

	test("a detached batch that settles after the turn wakes the idle agent once, after the operator's draft and the running turn", async () => {
		const h = harness();
		h.world.batches = [
			{ id: "batch-a", total: 2, terminal: 1 },
			{ id: "stale", total: 1, terminal: 1 },
		];
		h.wake.poke();
		assert.equal(h.submits.length, 0, "a batch that was already finished when first seen never wakes the session");
		assert.equal(h.polling(), true, "a running batch keeps the wake looking");

		h.world.batches = [
			{ id: "batch-a", total: 2, terminal: 2 },
			{ id: "stale", total: 1, terminal: 1 },
		];
		h.world.operatorIdle = false;
		h.wake.poke();
		h.world.operatorIdle = true;
		h.world.streaming = true;
		h.tick();
		assert.equal(h.submits.length, 0, "it waits behind the operator's draft and an in-flight turn");

		h.world.streaming = false;
		h.tick();
		await h.settle();
		assert.equal(h.submits.length, 1);
		const [wakeTurn] = h.submits;
		assert.match(wakeTurn?.text ?? "", /batch batch-a: 2\/2 run\(s\) finished/);
		assert.doesNotMatch(wakeTurn?.text ?? "", /stale/);
		assert.equal(wakeTurn?.options?.origin, DETACHED_BATCH_WAKE_ORIGIN);
		assert.deepEqual(h.shown, [wakeTurn?.text]);
		assert.equal(h.polling(), false, "nothing left to watch");

		h.wake.poke();
		await h.settle();
		assert.equal(h.submits.length, 1, "a settled batch wakes the session once");
	});

	test("a worker in a running detached batch waiting on the main agent's decision wakes it once per request", async () => {
		const h = harness();
		h.world.batches = [{ id: "batch-b", total: 1, terminal: 0 }];
		h.wake.poke();
		const decision = { id: "permission:req-1", batchId: "batch-b", lines: ["permission request req-1 from run r1"] };
		h.world.decisions = [decision];
		h.tick();
		await h.settle();
		assert.equal(h.submits.length, 1);
		assert.match(h.submits[0]?.text ?? "", /waiting for your decision[\s\S]*permission request req-1/);
		h.tick();
		await h.settle();
		assert.equal(h.submits.length, 1, "the same request does not wake the session again");

		const dispatch = {
			owner: () => ({ sessionId: "owner", cwd: "/workspace" }),
			detached: {
				list: () => [
					{ id: "owned", sessionId: "owner", runs: [{ runId: "r1", assignmentId: "r1", agentId: "scout" }] },
					{ id: "foreign", sessionId: "other", runs: [{ runId: "r2", assignmentId: "r2", agentId: "scout" }] },
				],
			},
			grants: {
				list: () =>
					["r1", "r2"].map((runId) => ({
						requestId: `req-${runId}`,
						runId,
						rootRunId: runId,
						agentId: "scout",
						attempt: 1,
						summary: "write src/a.ts",
						approvalAuthority: "main",
						state: "pending",
						deadlineAt: new Date(Date.now() + 60_000).toISOString(),
					})),
			},
		} as unknown as DispatchContract;
		assert.deepEqual(
			detachedBatchDecisions(dispatch).map((entry) => [entry.id, entry.batchId]),
			[["permission:req-r1", "owned"]],
		);
	});

	test("a worker's pending request for wider write roots wakes the idle agent once with the steer call that answers it", async () => {
		const pending = [
			{
				requestId: "req-w1",
				runId: "r1-attempt",
				rootRunId: "r1",
				agentId: "coder",
				attempt: 1,
				tool: "write_roots",
				summary: "widen write roots to docs/guide",
				target: "docs/guide",
				approvalAuthority: "main",
				state: "pending",
				deadlineAt: new Date(Date.now() + 60_000).toISOString(),
			},
		];
		const dispatch = {
			owner: () => ({ sessionId: "owner", cwd: "/workspace" }),
			detached: {
				list: () => [{ id: "batch-w", sessionId: "owner", runs: [{ runId: "r1", assignmentId: "a1", agentId: "coder" }] }],
			},
			grants: { list: () => pending },
		} as unknown as DispatchContract;
		const h = harness();
		h.world.batches = [{ id: "batch-w", total: 1, terminal: 0 }];
		h.wake.poke();
		h.world.decisions = detachedBatchDecisions(dispatch);
		assert.deepEqual(
			h.world.decisions.map((entry) => [entry.id, entry.batchId]),
			[["write-root:req-w1", "batch-w"]],
		);
		h.tick();
		await h.settle();
		h.tick();
		await h.settle();
		assert.equal(h.submits.length, 1, "the request wakes the session once");
		const text = h.submits[0]?.text ?? "";
		assert.match(text, /widen write roots to docs\/guide/);
		assert.match(text, /steer\(run_id="r1-attempt", action="approve" or "deny", request_id="req-w1"\)/);
		assert.match(text, /continues this assignment as a new attempt with the wider write roots/);
	});
});

describe("detached batches ledger", () => {
	const tempDirs: string[] = [];

	/** A one-run detached batch on `owner`'s ledger whose collective is already closed. */
	async function closedDetachedBatch(owner: string, runId: string, cwd: string) {
		const col = await openPeerCollective({
			ledger: owner,
			origin: "dispatch detached batch",
			tasks: [{ title: "work", brief: "do work" }],
		});
		const batchId = `${col.ledger}/${col.collective}`;
		await registerDetachedBatch({
			batchId,
			collective: { ledger: col.ledger, collective: col.collective },
			runs: [{ runId, assignmentId: runId, agentId: "scout" }],
			sessionId: owner,
			cwd,
		});
		await closeCollective(col.ledger, col.collective);
		return { col, batchId };
	}

	function withTempState(): { stateDir: string; restore: () => void } {
		const dir = mkdtempSync(join(tmpdir(), "pancode-d2-batches-"));
		tempDirs.push(dir);
		const prevState = process.env.PANCODE_STATE_DIR;
		const prevXdg = process.env.XDG_STATE_HOME;
		process.env.PANCODE_STATE_DIR = dir;
		delete process.env.XDG_STATE_HOME;
		resetXdgCache();
		return {
			stateDir: dir,
			restore: () => {
				if (prevState === undefined) delete process.env.PANCODE_STATE_DIR;
				else process.env.PANCODE_STATE_DIR = prevState;
				if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
				else process.env.XDG_STATE_HOME = prevXdg;
				resetXdgCache();
			},
		};
	}

	afterEach(() => {
		while (tempDirs.length > 0) {
			const dir = tempDirs.pop();
			if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
		}
	});

	describe("D2 detached batches on the agent ledger", () => {
		it("persists detached batches strictly in agentives/ (never batches.json) and hides collective.detach from workers", async () => {
			const env = withTempState();
			try {
				const attached = await openPeerCollective({
					ledger: "sess-a",
					origin: "dispatch parallel",
					tasks: [{ title: "attached", brief: "attached task" }],
				});
				const detached = await openPeerCollective({
					ledger: "sess-a",
					origin: "dispatch detached batch",
					tasks: [
						{ title: "one", brief: "task 1" },
						{ title: "two", brief: "task 2" },
					],
				});
				const ledger = await hostLedger(detached.ledger);
				const seat = assignSeat(ledger, {
					id: detached.ledger,
					collective: detached.collective,
					task: detached.tasks[0] ?? "t1",
				});
				joinSeat(ledger, detached.collective, {
					member: seat.member,
					attempt: seat.attempt,
					run: "run-1",
					agent: "scout",
					role: "worker",
					host: "local",
					route: { connection: "openai-codex", model: "gpt-6-luna" },
					capabilities: {
						hostFacts: true,
						readBoard: false,
						propose: false,
						peerData: false,
						directive: false,
						abort: true,
					},
				});

				const batchId = `${detached.ledger}/${detached.collective}`;
				const registered = await registerDetachedBatch({
					batchId,
					collective: { ledger: detached.ledger, collective: detached.collective },
					runs: [
						{ runId: "run-1", assignmentId: "run-1", agentId: "scout" },
						{ runId: "run-2", assignmentId: "run-2", agentId: "scout" },
					],
					sessionId: "sess-a",
					cwd: "/repo/ws",
				});

				strictEqual(existsSync(join(env.stateDir, "batches.json")), false);
				strictEqual(registered.id, batchId);
				deepStrictEqual(registered.board, { ledger: "sess-a", collective: detached.collective });

				// Only the detached collective is listed; the attached sibling collective is excluded.
				const openList = listDetachedBatches();
				strictEqual(openList.length, 1);
				strictEqual(openList[0]?.id, batchId);
				strictEqual(attached.collective !== detached.collective, true);

				// Worker audience must never see collective.detach (which carries coord session/cwd metadata).
				const scan = readAgentLedgerFiles("sess-a");
				strictEqual(scan.damage, null);
				ok(scan.entries.some((e) => e.body.kind === "collective.detach" && e.aud === "coord"));
				const page = workerPage(scan, { role: "member", collective: detached.collective, member: seat.member }, 0);
				strictEqual(
					page.entries.some((e) => e.body.kind === "collective.detach"),
					false,
				);

				await closeCollective(attached.ledger, attached.collective);
				await closeCollective(detached.ledger, detached.collective);

				// Projects identically from disk after writers are closed.
				const fromDisk = getDetachedBatch(batchId);
				ok(fromDisk !== null);
				deepStrictEqual(fromDisk.runs, registered.runs);
				strictEqual(fromDisk.sessionId, "sess-a");
				strictEqual(fromDisk.cwd, "/repo/ws");
				strictEqual(fromDisk.collectedAt, null);
			} finally {
				env.restore();
			}
		});

		it("enforces first-collector-wins, retries across cross-process fence, and tells the owner at most once", async () => {
			const env = withTempState();
			try {
				const { col, batchId } = await closedDetachedBatch("owner-1", "r1", "/repo/ws");

				// Hold an open host writer, then let a second independent writer (simulating another process)
				// open the same ledger and collect first as fork-1.
				await hostLedger("owner-1");
				const otherProcess = await AgentLedger.open({ ledger: "owner-1", owned: () => true });
				otherProcess.record({ collective: col.collective, body: { kind: "collective.collect", session: "fork-1" } });
				await otherProcess.flush();
				await otherProcess.close();

				// Now fork-2 tries to collect through this process's stale writer: must survive the fence and
				// preserve fork-1 as the winning collector without overwriting.
				const loser = await markDetachedBatchCollected(batchId, "fork-2");
				ok(loser !== null);
				strictEqual(loser.collectedBy, "fork-1");
				strictEqual(loser.ownerToldAt, undefined);

				// Default open list omits collected batches; includeCollected returns it.
				strictEqual(listDetachedBatches().length, 0);
				strictEqual(listDetachedBatches({ includeCollected: true }).length, 1);

				// Owner is told once; repeating markDetachedBatchOwnerTold writes zero extra entries.
				await markDetachedBatchOwnerTold(batchId);
				const told1 = getDetachedBatch(batchId);
				ok(told1?.ownerToldAt !== undefined);
				const entriesAfterFirstTell = readAgentLedgerFiles("owner-1").entries.length;

				await markDetachedBatchOwnerTold(batchId);
				const told2 = getDetachedBatch(batchId);
				strictEqual(told2?.ownerToldAt, told1.ownerToldAt);
				strictEqual(readAgentLedgerFiles("owner-1").entries.length, entriesAfterFirstTell);

				const view = foldLedger(readAgentLedgerFiles("owner-1").entries).collectives[0];
				strictEqual(view?.status, "told");
				strictEqual(view?.collectedBy, "fork-1");
				strictEqual(view?.told, true);
			} finally {
				env.restore();
			}
		});

		it("marks owner told when the owner explicitly re-collects a fork-collected batch, and supports sessionless collect", async () => {
			const env = withTempState();
			try {
				const { batchId } = await closedDetachedBatch("owner-2", "r2", "/repo/ws");

				const forkCollect = await markDetachedBatchCollected(batchId, "fork-a");
				strictEqual(forkCollect?.collectedBy, "fork-a");
				strictEqual(forkCollect?.ownerToldAt, undefined);

				// Owner re-reads the batch before any automatic reminder fires: keeps fork-a as collector and marks told.
				const ownerReread = await markDetachedBatchCollected(batchId, "owner-2");
				strictEqual(ownerReread?.collectedBy, "fork-a");
				ok(ownerReread?.ownerToldAt !== undefined);

				// Sessionless batch collected by a sessionless process projects collectedAt without collectedBy.
				const anon = await registerDetachedBatch({
					batchId: "batch-anon",
					runs: [{ runId: "r3", assignmentId: "r3", agentId: "scout" }],
					sessionId: null,
					cwd: "/repo/ws",
				});
				const anonCollected = await markDetachedBatchCollected(anon.id, null);
				ok(anonCollected?.collectedAt !== undefined);
				strictEqual(anonCollected.collectedBy, undefined);
				strictEqual(listDetachedBatches().length, 0);
			} finally {
				env.restore();
			}
		});

		it("isolates hostLedger registry keys across distinct state directories with the same ledger id", async () => {
			const env1 = withTempState();
			try {
				await registerDetachedBatch({
					batchId: "batch-dir-1",
					runs: [{ runId: "r-a", assignmentId: "r-a", agentId: "scout" }],
					sessionId: "shared-id",
					cwd: "/repo/one",
				});
				ok(getDetachedBatch("batch-dir-1") !== undefined);
			} finally {
				env1.restore();
			}

			const env2 = withTempState();
			try {
				strictEqual(getDetachedBatch("batch-dir-1"), null);
				await registerDetachedBatch({
					batchId: "batch-dir-2",
					runs: [{ runId: "r-b", assignmentId: "r-b", agentId: "scout" }],
					sessionId: "shared-id",
					cwd: "/repo/two",
				});
				ok(getDetachedBatch("batch-dir-2") !== null);
				await releaseHostLedger("shared-id");
			} finally {
				env2.restore();
			}
		});

		it("leaves a live owner's ledger unfenced when another process collects its batch", async () => {
			const env = withTempState();
			try {
				const { batchId } = await closedDetachedBatch("owner-1", "r1", env.stateDir);
				// This process owns session owner-1 and still runs another dispatch on its ledger.
				const live = await openPeerCollective({
					ledger: "owner-1",
					origin: "dispatch parallel",
					tasks: [{ title: "live", brief: "still running" }],
				});
				const now = new Date().toISOString();
				mkdirSync(liveSessionsDir(), { recursive: true });
				writeFileSync(
					liveRecordPath("owner-1"),
					`${JSON.stringify({ schema: 1, id: "owner-1", cwd: env.stateDir, cwdHash: cwdHash(env.stateDir), host: hostname(), pid: process.pid, birth: null, startedAt: now, at: now, surface: "run", version: "0.0.0", user: "u" })}\n`,
				);

				const module = new URL("../../src/domains/dispatch/detached-batches.ts", import.meta.url).href;
				const script = `const { markDetachedBatchCollected } = await import(${JSON.stringify(module)});
					process.stdout.write(JSON.stringify(await markDetachedBatchCollected(${JSON.stringify(batchId)}, "fork-1")));`;
				const { stdout } = await promisify(execFile)(
					process.execPath,
					["--import", "tsx", "--input-type=module", "-e", script],
					{ env: process.env },
				);
				await closeCollective(live.ledger, live.collective);
				strictEqual(JSON.parse(stdout), null);
				const views = foldLedger(readAgentLedgerFiles("owner-1").entries).collectives;
				ok(views.find((view) => view.id === live.collective)?.close !== undefined);
				strictEqual(getDetachedBatch(batchId)?.collectedAt, null);
			} finally {
				env.restore();
			}
		});
	});
});

describe("detail ledger resume", () => {
	let env: IsolatedPancodeEnv;
	let previousCwd: string;
	beforeEach(async () => {
		env = await isolatePancodeEnv("detail-ledger-resume-");
		previousCwd = process.cwd();
		const project = path.join(env.dir, "project");
		mkdirSync(project);
		process.chdir(project);
	});
	afterEach(() => {
		process.chdir(previousCwd);
		env.restore();
	});

	it("resuming a session whose detail store holds entries makes detail reachable behind the gateway (WTF-P 0.8.3 C3)", async () => {
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.chat.prewarm = false;
		const context = dispatchStubContext({ settings });
		const session = createSessionBundle(context).contract;
		const safety = context.getContract("safety");
		ok(safety);
		// A session with no extensions now: no runtime tool, so nothing registered the detail capability.
		const registry = createRegistry({ safety, autonomy: () => "default" });
		registry.register(builtin(createGatewayTool({ registry }), { path: "src/tools/gateway/index.ts", scope: "core" }));
		const loop = createChatLoop({
			getSettings: () => settings,
			providers: context.getContract("providers") as ProvidersContract,
			knownConnections: () => new Set(),
			session,
			toolRegistry: registry,
			bus: context.bus,
			createAgent: createEngineAgent,
		});
		try {
			// The earlier run stored an extension result's full output, and its transcript carries the ref.
			const withDetails = session.create({ cwd: process.cwd() }).id;
			const detail = "the whole outline, as the extension returned it before it was removed";
			const ref = storeToolDetail(withDetails, detail);
			const plain = session.create({ cwd: process.cwd() }).id;

			// A session whose store holds nothing gains no capability.
			loop.resetForSession(null, []);
			strictEqual(session.current()?.id, plain);
			strictEqual(registry.get(ToolNames.Detail), undefined, "a session with no stored detail registers nothing");

			session.resume(withDetails);
			loop.resetForSession(null, []);
			const detailTool = registry.get(ToolNames.Detail);
			strictEqual(detailTool?.placement, "gateway", "behind the gateway, so the session's tool schema set is unchanged");
			strictEqual(detailTool?.metadata?.startupPrompt, false, "and no startup prompt entry");
			const verdict = await registry.invoke(
				{ tool: ToolNames.Gateway, args: { op: "call", capability: ToolNames.Detail, args: { ref } } },
				{ sessionId: withDetails },
			);
			ok(verdict.kind === "ok" && verdict.result.kind === "ok", JSON.stringify(verdict));
			ok(verdict.result.output.endsWith(detail), verdict.result.output);

			// Switching back keeps the one registration; a later switch never replaces it.
			session.resume(plain);
			loop.resetForSession(null, []);
			strictEqual(registry.get(ToolNames.Detail), detailTool);
		} finally {
			loop.dispose();
			await loop.whenSettled();
			await session.close();
		}
	});
});

describe("runWriterLimitedBatch (DSP-3)", () => {
	beforeEach(async () => isolateDispatchState());
	afterEach(() => restoreDispatchState());

	it("handles a reader rejecting while a writer runs without an unhandled rejection and closes the board after all settle", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown): void => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		let finishSlowReader!: (receipt: { runId: string }) => void;
		let finishWriter!: (receipt: { runId: string }) => void;
		let writerStarted!: () => void;
		let slowReaderStarted!: () => void;
		const writerRunning = new Promise<void>((resolve) => {
			writerStarted = resolve;
		});
		const slowReaderRunning = new Promise<void>((resolve) => {
			slowReaderStarted = resolve;
		});
		let boardRef: { id: string; collective: string } | undefined;
		const deps = {
			getAgentSpecs: () => [
				{ id: "scout", capabilityClass: "read-only" },
				{ id: "coder", capabilityClass: "workspace-edit" },
			],
			dispatch: {
				dispatch: async (request: DispatchRequest) => {
					if (request.ledger !== undefined) {
						boardRef = { id: request.ledger.id, collective: request.ledger.collective };
					}
					if (request.task === "fail-reader") throw new Error("reader boom");
					if (request.task === "slow-reader") {
						slowReaderStarted();
						return {
							runId: "run-slow-reader",
							events: (async function* () {})(),
							promise: new Promise<{ runId: string }>((resolve) => {
								finishSlowReader = resolve;
							}),
						};
					}
					writerStarted();
					return {
						runId: "run-writer",
						events: (async function* () {})(),
						promise: new Promise<{ runId: string }>((resolve) => {
							finishWriter = resolve;
						}),
					};
				},
				getRun: () => undefined,
				listRuns: () => [],
				abort: () => {},
			},
			runEvents: {
				registerSingle: (handle: { runId: string; promise: Promise<{ runId: string }> }) => ({
					runId: handle.runId,
					completion: handle.promise.then((receipt) => ({
						receipt,
						summary: { count: 0, lastAssistantText: "", terminalAttemptRunId: handle.runId },
					})),
				}),
			},
		} as unknown as RegisteredDispatchToolDeps;
		const requests: DispatchRequest[] = [
			{ agentId: "scout", executionRole: "explorer", task: "fail-reader" },
			{ agentId: "scout", executionRole: "explorer", task: "slow-reader" },
			{ agentId: "coder", executionRole: "builder", task: "run-writer" },
		];
		try {
			const batchPromise = runWriterLimitedBatch(deps, requests, undefined, undefined, "sess-dsp3");
			await Promise.all([writerRunning, slowReaderRunning]);
			await new Promise<void>((resolve) => setImmediate(resolve));
			strictEqual(unhandled.length, 0, "reader rejection while writer runs must not be unhandled");

			finishWriter({ runId: "run-writer" });
			await new Promise<void>((resolve) => setImmediate(resolve));
			ok(boardRef !== undefined, "writer-limited batch opens a peer ledger");
			strictEqual(
				readCollective(boardRef.id, boardRef.collective)?.close,
				undefined,
				"board stays open until remaining readers settle",
			);

			finishSlowReader({ runId: "run-slow-reader" });
			await rejects(batchPromise, /reader boom/u);
			strictEqual(unhandled.length, 0, "no unhandled rejections after batch settles");
			ok(
				readCollective(boardRef.id, boardRef.collective)?.close !== undefined,
				"board closes after all readers and writers settle",
			);
		} finally {
			finishWriter?.({ runId: "run-writer" });
			finishSlowReader?.({ runId: "run-slow-reader" });
			process.off("unhandledRejection", onUnhandled);
		}
	});
});

it("a retry after a session switch keeps the owning session's goal roots; a request another session owns gets none", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pancode-owner-roots-")));
	const rootsOf: Record<string, string[]> = { A: [join(cwd, "a-extra")], B: [join(cwd, "b-extra")] };
	let current = "A";
	setThreadSettingsSource(() => ({ path: join(cwd, "t.json"), config: {}, roots: rootsOf[current] ?? [] }));
	t.after(() => setThreadSettingsSource(null));
	const readable: string[][] = [];
	// The stub worker settles without a report; keep the connection from cooling between the three dispatches.
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.fleet.retry.maxRetries = 0;
	settings.fleet.retry.breakerThreshold = 100;
	const bundle = makeDispatchBundle(dispatchStubContext({ settings }), {
		getSessionId: () => current,
		getSessionOrigin: () => ({ id: current, cwdHash: "h" }),
		spawnWorker: (spec) => {
			readable.push([...(spec.sandbox?.readableRoots ?? [])]);
			return {
				pid: null,
				promise: Promise.resolve({ exitCode: 0, signal: null }),
				heartbeatAt: { current: Date.now(), monotonic: performance.now() },
				abort: () => {},
				send: () => true,
				events: (async function* () {})(),
			};
		},
	});
	await bundle.extension.start();
	t.after(() => bundle.extension.stop?.());
	const run = async (req: Partial<DispatchRequest>) => {
		const handle = await bundle.contract.dispatch({
			agentId: "scout",
			executionRole: "explorer",
			task: "Inspect isolated fixture evidence.",
			cwd,
			requestOrigin: "internal",
			resultContractOverride: { kind: "provenance-report" },
			...req,
		});
		await handle.finalPromise.catch(() => {});
		return readable.at(-1) ?? [];
	};
	ok((await run({})).includes(join(cwd, "a-extra")));
	current = "B";
	// A retry re-enters with the request it was first admitted under, stamped with its owner and that owner's roots.
	const retried = await run({ ownerSessionId: "A", ownerThreadRoots: [join(cwd, "a-extra")] });
	deepStrictEqual([retried.includes(join(cwd, "a-extra")), retried.includes(join(cwd, "b-extra"))], [true, false]);
	const foreign = await run({ ownerSessionId: "A" });
	deepStrictEqual([foreign.includes(join(cwd, "a-extra")), foreign.includes(join(cwd, "b-extra"))], [false, false]);
});

it("a measured route entry reorders which target runs once six labeled outcomes accrue (faux worker)", {
	timeout: 90_000,
}, async (t) => {
	const env = await isolatePancodeEnv("pancode-measured-route-faux-");
	const workerEntry = fileURLToPath(new URL("../../dist/worker/entry.js", import.meta.url));
	const passingVerdict = JSON.stringify({
		verdict: "pass",
		checks: [{ name: "check", passed: true, evidence: "ok" }],
	});
	const failingVerdict = JSON.stringify({
		verdict: "fail",
		checks: [{ name: "check", passed: false, evidence: "failed" }],
	});
	t.after(() => env.restore());
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.fleet.retry.maxRetries = 0;
	settings.fleet.retry.breakerThreshold = 100;
	settings.connections = [{ id: "fixture", runtime: "litellm", url: "http://127.0.0.1:9", defaultModel: "model-a" }];
	settings.routes.scout = { to: ["fixture/model-a", "fixture/model-b"], order: "measured" };
	const bundle = makeDispatchBundle(dispatchStubContext({ settings, runtime: litellm }), {
		spawnWorker: (spec, options) => spawnWorkerProcess(process.execPath, [workerEntry], spec, options),
	});
	await bundle.extension.start();
	t.after(() => bundle.extension.stop?.());

	process.env.PANCODE_WORKER_FAUX = "1";
	const dispatchScout = async (route?: string) => {
		const handle = await bundle.contract.dispatch({
			agentId: "scout",
			executionRole: "explorer",
			task: "Inspect workspace root.",
			cwd: env.dir,
			requestOrigin: "internal",
			resultContractOverride: { kind: "review-verdict" },
			...(route !== undefined ? { route } : {}),
		});
		return await handle.finalPromise;
	};

	// Before history accrues, the listed order runs model-a first and records unmeasured reasons.
	process.env.PANCODE_WORKER_FAUX_TEXT = failingVerdict;
	const first = await dispatchScout();
	strictEqual(first.wireModelId, "model-a");
	strictEqual(first.routeResolution?.order, "measured");
	match(first.routeResolution?.reasons[0] ?? "", /^0 of 6 labels, keeps its place$/);
	for (let i = 1; i < 6; i += 1) {
		const receipt = await dispatchScout();
		strictEqual(receipt.wireModelId, "model-a");
	}

	// Accrue six passing labeled outcomes on model-b under the same (role, connection, model, thinking, host) key.
	process.env.PANCODE_WORKER_FAUX_TEXT = passingVerdict;
	for (let i = 0; i < 6; i += 1) {
		const receipt = await dispatchScout("fixture/model-b");
		strictEqual(receipt.wireModelId, "model-b");
		strictEqual(receipt.outcome, "succeeded", receipt.outcomeDetail ?? receipt.outcome);
	}

	// With six passing labels on model-b and six failing labels on model-a, measured ordering switches scout to model-b.
	const reordered = await dispatchScout();
	strictEqual(reordered.wireModelId, "model-b");
	strictEqual(reordered.routeResolution?.order, "measured");
	strictEqual(reordered.routeResolution?.target.model, "model-b");
	match(reordered.routeResolution?.reasons[0] ?? "", /^q 0\.\d{2}, .*, 6 labels$/);
	match(reordered.routeResolution?.reasons[1] ?? "", /^q 0\.00, below floor, 6 labels$/);
});

it("a retry walks the re-measured chain and skips every target the request already tried", () => {
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.connections = ["A", "B", "C"].map((id) => ({ id, runtime: "openai", defaultModel: "gpt-4o" }));
	const chain = ["A/gpt-4o", "B/gpt-4o", "C/gpt-4o"];
	const context = dispatchStubContext({ settings });
	const scope = {
		agents: context.getContract("agents") as AgentsContract,
		providers: context.getContract("providers") as ProvidersContract,
		getEffectiveSettings: () => settings,
		connectionCooldownReason: () => null,
	};
	const sample = (cost: number, failed = false): RouteObservation => ({
		qualityLabel: failed ? "unmeasured" : "pass",
		reliability: failed ? "failure" : "success",
		firstPass: true,
		completedCostUsd: cost,
		completedEndToEndMs: 1000,
		cacheRead: null,
		queueWaitMs: null,
	});
	const passes = (cost: number) => Array.from({ length: 6 }, () => sample(cost));
	const next = (running: string, req: Partial<DispatchRequest>, samplesFor?: typeof failing) =>
		nextChainTarget(
			{ ...scope, ...(samplesFor !== undefined ? { samplesFor } : {}) },
			{ agentId: "scout", connectionId: running, wireModelId: "gpt-4o", host: null },
			{ agentId: "scout", executionRole: "explorer", task: "t", ...req },
			{ excludedParts: ["connection"] },
		)?.connection;

	// A led the chain at admission (cheapest); its failures since then move it last, behind where a forward-only walk looks.
	const failing = (key: { connection: string }) =>
		key.connection === "A" ? [...passes(0.01), ...Array.from({ length: 4 }, () => sample(0, true))] : passes(1);
	settings.routes.scout = { to: chain, order: "measured" };
	strictEqual(next("A", { routeFree: true }, failing), "B");

	settings.routes.scout = chain;
	const lineage = { parentRunId: "r1", rootRunId: "r0", attempt: 2, depth: 0 };
	const tried = [{ connection: "A", model: "gpt-4o" }];
	strictEqual(next("B", { connection: "B", model: "gpt-4o", lineage, routeTried: tried }), "C");
});

it("nextChainTarget fails over to the sole healthy fallback when the failed target goes unreachable", () => {
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.connections = ["A", "B"].map((id) => ({ id, runtime: "openai", defaultModel: "gpt-4o" }));
	const context = dispatchStubContext({ settings });
	const baseProviders = context.getContract("providers") as ProvidersContract;
	const providers: ProvidersContract = {
		...baseProviders,
		list: () =>
			baseProviders
				.list()
				.map((entry) =>
					entry.connection.id === "A"
						? { ...entry, available: false, health: { ...entry.health, status: "down" as const } }
						: entry,
				),
	};
	const scope = {
		agents: context.getContract("agents") as AgentsContract,
		providers,
		getEffectiveSettings: () => settings,
		connectionCooldownReason: () => null,
	};
	const failover = nextChainTarget(
		scope,
		{ agentId: "scout", connectionId: "A", wireModelId: "gpt-4o", host: null },
		{ agentId: "scout", executionRole: "explorer", task: "t", route: ["A/gpt-4o", "B/gpt-4o"] },
	);
	strictEqual(failover?.connection, "B");
	strictEqual(failover?.model, "gpt-4o");
	const exhausted = nextChainTarget(
		scope,
		{ agentId: "scout", connectionId: "B", wireModelId: "gpt-4o", host: null },
		{ agentId: "scout", executionRole: "explorer", task: "t", route: ["B/gpt-4o"] },
	);
	strictEqual(exhausted, null);
});
