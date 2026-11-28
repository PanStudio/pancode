// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	AgentLedger,
	AgentLedgerError,
	assignSeat,
	checkGraphEdit,
	foldLedger,
	heldLedger,
	hostLedger,
	pendingCollectiveDecisions,
	pendingGraphProposals,
	readLedgerSource,
	refuseGraphProposal,
	renderLedgerBoard,
	unsettledCloseBlockers,
	visibleEntries,
	writesWiden,
} from "../../src/domains/agentives/index.js";
import { discoverAgentRecipes } from "../../src/domains/agents/registry.js";
import { normalizeAgentSpec } from "../../src/domains/agents/spec.js";
import type { DispatchContract } from "../../src/domains/dispatch/contract.js";
import { compileExecutionPlan, type ExecutionPlanAgentStep } from "../../src/domains/dispatch/execution-plan.js";
import {
	type ExecutionSchedulerAdapter,
	type ExecutionStepResult,
	executePlan,
} from "../../src/domains/dispatch/execution-scheduler.js";
import {
	createLiveCollectiveRegistry,
	type LiveCollectiveHandle,
} from "../../src/domains/dispatch/live-collectives.js";
import { loadSkills } from "../../src/domains/hub/skills/loader.js";
import { createDispatchTool } from "../../src/tools/dispatch.js";
import { createSteerTool } from "../../src/tools/steer.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);
const DIGEST_C = "c".repeat(64);

function must<T>(value: T | undefined | null, label = "value"): T {
	assert.ok(value !== undefined && value !== null, `expected ${label} to be defined`);
	return value;
}

function makeStep(
	id: string,
	overrides: Partial<Omit<ExecutionPlanAgentStep, "id" | "kind">> = {},
): ExecutionPlanAgentStep {
	return {
		id,
		kind: "agent",
		agentId: "scout",
		executionRole: "explorer",
		scope: "readonly",
		expectedResultContract: "scout-report",
		requestedAuthority: "read-only",
		approvedAuthority: "read-only",
		dependencies: [],
		writes: [],
		task: `task ${id}`,
		...overrides,
	};
}

function openBody(audience: "all" | "slot" = "all") {
	return {
		kind: "collective.open" as const,
		form: audience === "slot" ? ("competitors" as const) : ("peers" as const),
		audience,
		carry: "none" as const,
		failure: "stop" as const,
		settle: { kind: "all" as const },
		limits: { workers: 3, writers: 2 },
		origin: "r3:test",
		isolation: "unenforced" as const,
	};
}

function reviseBody(partial: {
	add?: Array<{ task: string; def: { title: string; dependsOn: string[]; writes: string[]; brief: string } }>;
	revise?: Array<{
		task: string;
		base: number;
		def: { title: string; dependsOn: string[]; writes: string[]; brief: string };
		onRunning?: "refuse" | "restart";
	}>;
	rewire?: Array<{ task: string; base: number; dependsOn: string[] }>;
	cancel?: string[];
}) {
	return {
		kind: "graph.revise" as const,
		add: partial.add ?? [],
		revise: (partial.revise ?? []).map((item) => ({ ...item, onRunning: item.onRunning ?? ("refuse" as const) })),
		rewire: partial.rewire ?? [],
		cancel: partial.cancel ?? [],
	};
}

function joinBody(member: string, attempt: string, run: string, agent = "coder") {
	return {
		kind: "member.join" as const,
		member,
		attempt,
		agent,
		role: "worker",
		run,
		node: "local",
		route: { connection: "default", model: "test-model" },
		capabilities: {
			hostFacts: true,
			readBoard: true,
			propose: true,
			peerData: true,
			directive: false,
			abort: true,
		},
	};
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function stepResult(stepId: string, output: string, succeeded = true, failureReason?: string): ExecutionStepResult {
	return {
		stepId,
		assignmentId: `run-${stepId}`,
		terminalRunId: `run-${stepId}`,
		runDigest: "0".repeat(64),
		output,
		succeeded,
		integrityValid: true,
		...(failureReason === undefined ? {} : { failureReason }),
	};
}

describe("R3 kernel graph edit invariants (spec 5.2)", () => {
	it("checks sandbox widening accurately across paths, root '.', and read-only []", () => {
		assert.equal(writesWiden([], ["src/a"]), true);
		assert.equal(writesWiden([], []), false);
		assert.equal(writesWiden(["src/a"], ["src/a/sub"]), false);
		assert.equal(writesWiden(["src/a"], ["src/a"]), false);
		assert.equal(writesWiden(["src/a"], []), false);
		assert.equal(writesWiden(["src/a"], ["src/a", "src/b"]), true);
		assert.equal(writesWiden(["src/a"], ["src"]), true);
		assert.equal(writesWiden(["src/a"], ["."]), true);
		assert.equal(writesWiden(["."], ["src/a"]), false);
	});

	it("enforces whole-edit refusal for cycles, missing deps, stale rev, terminal cancel, live sandbox widening, and closed collective", async () => {
		const scratch = await isolatePancodeEnv("pancode-r3-kernel-");
		try {
			const ledger = await AgentLedger.open({ ledger: "r3-kernel", owned: () => true });
			const opened = ledger.record({
				collective: "c1",
				body: openBody("all"),
			});
			assert.equal(opened.id, "e1");
			ledger.record({
				collective: "c1",
				body: {
					kind: "graph.revise",
					add: [
						{ task: "t1", def: { title: "step a", dependsOn: [], writes: ["src/a"], brief: DIGEST_A } },
						{ task: "t2", def: { title: "step b", dependsOn: ["t1"], writes: ["src/b"], brief: DIGEST_B } },
					],
					revise: [],
					rewire: [],
					cancel: [],
				},
			});
			// Start t1 so it is running (live).
			ledger.record({
				collective: "c1",
				task: "t1",
				body: { kind: "task.assign", member: "m1", attempt: "a1" },
			});
			ledger.record({
				collective: "c1",
				task: "t1",
				body: joinBody("m1", "a1", "r1"),
			});

			const view1 = must(ledger.collective("c1"), "collective c1");
			// 1. Live sandbox widening refused even with onRunning: "restart".
			const widen = checkGraphEdit(
				view1,
				reviseBody({
					add: [{ task: "t3", def: { title: "valid add", dependsOn: [], writes: [], brief: DIGEST_C } }],
					revise: [
						{
							task: "t1",
							base: 1,
							def: { title: "step a wider", dependsOn: [], writes: ["src/a", "src/other"], brief: DIGEST_A },
							onRunning: "restart",
						},
					],
				}),
			);
			assert.ok(widen !== null && /cannot widen the sandbox/.test(widen));

			// 2. Default onRunning ("refuse") refuses revising a running task even when narrowing.
			const runningRefuse = checkGraphEdit(
				view1,
				reviseBody({
					revise: [
						{
							task: "t1",
							base: 1,
							def: { title: "step a narrowed", dependsOn: [], writes: ["src/a/sub"], brief: DIGEST_A },
							onRunning: "refuse",
						},
					],
				}),
			);
			assert.ok(runningRefuse !== null && /has a started attempt/.test(runningRefuse), runningRefuse ?? "");

			// 3. Stale base revision refused.
			const stale = checkGraphEdit(
				view1,
				reviseBody({
					revise: [
						{
							task: "t2",
							base: 9,
							def: { title: "step b v2", dependsOn: ["t1"], writes: ["src/b"], brief: DIGEST_B },
						},
					],
				}),
			);
			assert.ok(stale !== null && /revision 1; the edit was made against revision 9/.test(stale), stale ?? "");

			// 4. Cycle in rewire + valid add refused as a whole edit.
			const cycle = checkGraphEdit(
				view1,
				reviseBody({
					add: [{ task: "t3", def: { title: "c", dependsOn: ["t2"], writes: [], brief: DIGEST_C } }],
					rewire: [{ task: "t2", base: 1, dependsOn: ["t3"] }],
				}),
			);
			assert.ok(cycle !== null && /cycle/.test(cycle));

			// 5. Missing dependency refused.
			const missingDep = checkGraphEdit(
				view1,
				reviseBody({
					add: [{ task: "t3", def: { title: "c", dependsOn: ["t99"], writes: [], brief: DIGEST_C } }],
				}),
			);
			assert.ok(missingDep !== null && /t99 does not exist/.test(missingDep));

			// 6. Whole-edit refusal: ledger still has only the 2 initial tasks.
			assert.equal(ledger.collective("c1")?.tasks.length, 2);

			// 7. Complete t1 -> cancel racing success is refused because t1 is terminal.
			ledger.record({
				collective: "c1",
				task: "t1",
				body: { kind: "attempt.end", member: "m1", attempt: "a1", run: "r1", outcome: "succeeded" },
			});
			const cancelSettled = checkGraphEdit(must(ledger.collective("c1")), reviseBody({ cancel: ["t1"] }));
			assert.ok(cancelSettled !== null && /already|done|settled|terminal/.test(cancelSettled), cancelSettled ?? "");

			// 8. Close refused while t2 is still unsettled (outcome: succeeded).
			assert.throws(
				() =>
					ledger.record({
						collective: "c1",
						body: { kind: "collective.close", outcome: "succeeded", manifest: DIGEST_A },
					}),
				(err: unknown) => err instanceof AgentLedgerError && /cannot close/.test(err.message),
			);

			// Cancel t2 and close cleanly; edits on closed collective are refused.
			ledger.record({
				collective: "c1",
				body: reviseBody({ cancel: ["t2"] }),
			});
			ledger.record({
				collective: "c1",
				body: { kind: "collective.close", outcome: "succeeded", manifest: DIGEST_A },
			});
			const afterClose = checkGraphEdit(
				must(ledger.collective("c1")),
				reviseBody({
					add: [{ task: "t3", def: { title: "too late", dependsOn: [], writes: [], brief: DIGEST_C } }],
				}),
			);
			assert.ok(afterClose !== null && /closed/.test(afterClose));
		} finally {
			scratch.restore();
		}
	});

	it("keeps member graph.propose on coord audience, refuses out-of-audience deps, blocks close until decided, and resolves via admit/refuse", async () => {
		const scratch = await isolatePancodeEnv("pancode-r3-propose-");
		try {
			const ledger = await hostLedger("r3-propose");
			ledger.record({
				collective: "c1",
				body: openBody("slot"),
			});
			ledger.record({
				collective: "c1",
				body: {
					kind: "graph.revise",
					add: [
						{ task: "t1", def: { title: "slot 1", dependsOn: [], writes: [], brief: DIGEST_A } },
						{ task: "t2", def: { title: "slot 2", dependsOn: [], writes: [], brief: DIGEST_B } },
					],
					revise: [],
					rewire: [],
					cancel: [],
				},
			});
			ledger.record({
				collective: "c1",
				task: "t1",
				body: { kind: "task.assign", member: "m1", attempt: "a1", slot: 1 },
			});
			ledger.record({
				collective: "c1",
				task: "t2",
				body: { kind: "task.assign", member: "m2", attempt: "a2", slot: 2 },
			});
			ledger.record({ collective: "c1", task: "t1", body: joinBody("m1", "a1", "r1", "scout") });
			ledger.record({ collective: "c1", task: "t2", body: joinBody("m2", "a2", "r2", "scout") });

			const m1Ingress = { principal: "member" as const, collective: "c1", member: "m1", attempt: "a1", run: "r1" };

			// Member m1 cannot propose a task depending on m2's slot task t2 (out of audience -> missing(t2)).
			const badProp = ledger.propose(m1Ingress, {
				collective: "c1",
				body: {
					kind: "graph.propose",
					tasks: [{ key: "extra", title: "peek at t2", dependsOn: ["t2"], writes: [] }],
				},
			});
			assert.equal(badProp.ok, false);
			if (!badProp.ok) assert.match(badProp.reason, /t2 does not exist/);

			// Valid member proposal from m1 referencing its own task t1 gets audience "coord".
			const goodProp = ledger.propose(m1Ingress, {
				collective: "c1",
				body: {
					kind: "graph.propose",
					tasks: [{ key: "followup", title: "follow up on t1", dependsOn: ["t1"], writes: [] }],
				},
			});
			assert.equal(goodProp.ok, true, goodProp.ok ? "" : goodProp.reason);
			if (!goodProp.ok) throw new Error("expected goodProp ok");
			assert.equal(goodProp.entry.aud, "coord");

			// Peer m2 CANNOT see m1's graph.propose; main/coord CAN see it.
			await ledger.flush();
			const source1 = await readLedgerSource("r3-propose");
			const m2Visible = visibleEntries(source1, { role: "member", collective: "c1", member: "m2" });
			assert.equal(
				m2Visible.some((e) => e.id === goodProp.entry.id),
				false,
			);
			const coordVisible = visibleEntries(source1, { role: "coord" });
			assert.equal(
				coordVisible.some((e) => e.id === goodProp.entry.id),
				true,
			);

			// End both initial attempts so all tasks are done, yet proposal is STILL pending -> close refused!
			ledger.record({
				collective: "c1",
				task: "t1",
				body: { kind: "attempt.end", member: "m1", attempt: "a1", run: "r1", outcome: "succeeded" },
			});
			ledger.record({
				collective: "c1",
				task: "t2",
				body: { kind: "attempt.end", member: "m2", attempt: "a2", run: "r2", outcome: "succeeded" },
			});
			assert.equal(pendingCollectiveDecisions(must(ledger.collective("c1"))).length, 1);
			assert.equal(pendingGraphProposals(must(ledger.collective("c1"))).length, 1);
			assert.throws(
				() =>
					ledger.record({
						collective: "c1",
						body: { kind: "collective.close", outcome: "succeeded", manifest: DIGEST_A },
					}),
				(err: unknown) => err instanceof AgentLedgerError && /decisions remain pending/.test(err.message),
			);

			// Refuse proposal with reason -> proposal becomes refused, board renders reason, close succeeds!
			const refused = await refuseGraphProposal({
				ledger: "r3-propose",
				collective: "c1",
				proposalId: goodProp.entry.id,
				reason: "out of scope for this run",
			});
			assert.equal(refused.ok, true);
			assert.equal(pendingGraphProposals(must(ledger.collective("c1"))).length, 0);
			assert.equal(unsettledCloseBlockers(must(ledger.collective("c1"))).length, 0);
			await ledger.flush();
			const source2 = await readLedgerSource("r3-propose");
			const board = renderLedgerBoard(visibleEntries(source2, { role: "coord" }));
			assert.match(board, /refused: out of scope for this run/);

			// Collective closes cleanly now that the pending proposal is decided.
			ledger.record({
				collective: "c1",
				body: { kind: "collective.close", outcome: "succeeded", manifest: DIGEST_A },
			});
			assert.equal(ledger.collective("c1")?.status, "closed");
		} finally {
			scratch.restore();
		}
	});
});

describe("R3 scheduler safe-point edits (4 required scenarios + restart + proposals)", () => {
	it("handles all 4 required live scenarios: concurrent stale revision, add depending on completed dep, cancel racing success, and live sandbox widening refusal", async () => {
		const scratch = await isolatePancodeEnv("pancode-r3-sched-");
		try {
			const collectives = createLiveCollectiveRegistry();
			const ledgerId = "r3-sched-4";
			const plan = compileExecutionPlan({
				topology: "fleet",
				rootTask: "r3 four scenarios",
				maxWorkers: 3,
				onFailure: "stop",
				steps: [
					makeStep("a", { task: "initial a" }),
					makeStep("b", {
						agentId: "coder",
						executionRole: "builder",
						scope: "workspace",
						requestedAuthority: "workspace-edit",
						approvedAuthority: "workspace-edit",
						dependencies: ["a"],
						writes: ["src/b"],
						task: "initial b",
					}),
					makeStep("c", { dependencies: ["b"], task: "initial c" }),
					makeStep("d", { dependencies: ["a"], task: "initial d" }),
				],
			});

			const gateB = deferred<ExecutionStepResult>();
			const gateD = deferred<ExecutionStepResult>();
			const started: string[] = [];
			const receivedHandoffs = new Map<string, ReadonlyArray<{ stepId: string; output: string }>>();
			const cancelledRuns: string[] = [];
			const bStarted = deferred<void>();
			const dStarted = deferred<void>();
			let liveHandle: LiveCollectiveHandle | undefined;

			const adapter: ExecutionSchedulerAdapter = {
				ledgerId,
				collectives,
				ownerSessionId: "sess-1",
				readOnlyPlan: false,
				onCollectiveOpened(handle) {
					liveHandle = handle;
				},
				beginWriteBoundary: async () => "snap-1",
				verifyWriteBoundary: async (window) => ({ window, violated: false, failedStepIds: [], detail: "ok" }),
				preflight: (step) => ({ step, costUpperBoundUsd: 0.01, nodeId: "local" }),
				reserve: () => ({ ownerId: `res-${started.length}` }),
				async run(step, handoffs) {
					started.push(step.id);
					receivedHandoffs.set(
						step.id,
						handoffs.map((h) => ({ stepId: h.stepId, output: h.output })),
					);
					if (step.id === "a") {
						return { assignmentId: "run-a", result: Promise.resolve(stepResult("a", "output-from-a")) };
					}
					if (step.id === "b") {
						bStarted.resolve();
						return { assignmentId: "run-b", result: gateB.promise };
					}
					if (step.id === "d") {
						dStarted.resolve();
						return { assignmentId: "run-d", result: gateD.promise };
					}
					return { assignmentId: `run-${step.id}`, result: Promise.resolve(stepResult(step.id, `done-${step.id}`)) };
				},
				cancel(assignmentId) {
					cancelledRuns.push(assignmentId);
					if (assignmentId === "run-d") {
						gateD.resolve(stepResult("d", "cancelled", false, "cancelled by edit"));
					}
				},
				release() {},
				releaseUnconsumed() {},
			};

			const runPromise = executePlan(plan, adapter);
			await Promise.all([bStarted.promise, dStarted.promise]);
			assert.ok(liveHandle !== undefined, "live collective handle registered while running");

			// Scenario 1: Two concurrent revisions on pending task `c` (same baseRev: 1) -> one commits, one refused stale.
			const [rev1, rev2] = await Promise.all([
				liveHandle.applyEdit({
					approval: { basis: "operator" },
					revise: [{ stepId: "c", baseRev: 1, task: "revised c first" }],
				}),
				liveHandle.applyEdit({
					approval: { basis: "operator" },
					revise: [{ stepId: "c", baseRev: 1, task: "revised c second" }],
				}),
			]);
			const oks = [rev1, rev2].filter((r) => r.ok);
			const fails = [rev1, rev2].filter((r) => !r.ok);
			assert.equal(oks.length, 1);
			assert.equal(fails.length, 1);
			const firstFail = must(fails[0]);
			if (!firstFail.ok) assert.match(firstFail.reason, /revision 2; the edit was made against revision 1/);

			// Scenario 4: Refusal to widen live sandbox of running task `b` (even with onRunning: "restart").
			const widenRes = await liveHandle.applyEdit({
				approval: { basis: "operator" },
				revise: [{ stepId: "b", baseRev: 1, writes: ["src/b", "src/evil"], onRunning: "restart" }],
			});
			assert.equal(widenRes.ok, false);
			if (!widenRes.ok) assert.match(widenRes.reason, /cannot widen the sandbox/);

			// Scenario 2: Add task `e` depending on ALREADY-COMPLETE `a` (read-only auto-admitted).
			const addRes = await liveHandle.applyEdit({
				approval: { basis: "read-only" },
				add: [{ step: makeStep("e", { dependencies: ["a"], task: "follow up on completed a" }) }],
			});
			assert.equal(addRes.ok, true);

			// Scenario 3a (cancel loses race): `a` is already settled -> cancel refused.
			const cancelLost = await liveHandle.applyEdit({
				approval: { basis: "operator" },
				cancel: ["a"],
			});
			assert.equal(cancelLost.ok, false);
			if (!cancelLost.ok) assert.match(cancelLost.reason, /already settled/);

			// Scenario 3b (cancel wins race): cancel running `d` -> aborts run-d without stopping `b`, `c`, or `e`!
			const cancelWon = await liveHandle.applyEdit({
				approval: { basis: "operator" },
				cancel: ["d"],
			});
			assert.equal(cancelWon.ok, true);
			assert.ok(cancelledRuns.includes("run-d"));

			// Also add `f` depending on cancelled `d`? Refused! (dependency on cancelled task).
			const depOnCancelled = await liveHandle.applyEdit({
				approval: { basis: "read-only" },
				add: [{ step: makeStep("f", { dependencies: ["d"], task: "depends on cancelled d" }) }],
			});
			assert.equal(depOnCancelled.ok, false);
			if (!depOnCancelled.ok) assert.match(depOnCancelled.reason, /cancelled/);

			// Release `b` so waves proceed to `c` and newly added `e`.
			gateB.resolve(stepResult("b", "output-from-b"));
			const outcome = await runPromise;

			// `a` ran ONCE (never re-run when `e` was spliced); `e` received `a`'s sealed handoff!
			assert.equal(started.filter((id) => id === "a").length, 1);
			assert.equal(outcome.results.get("e")?.succeeded, true);
			assert.deepEqual(receivedHandoffs.get("e"), [{ stepId: "a", output: "output-from-a" }]);
			// `c` ran with its revised task; `d` was cancelled and did not halt `b`, `c`, or `e`.
			assert.equal(outcome.results.get("c")?.succeeded, true);
			assert.equal(collectives.get(liveHandle.collectiveId), null, "unregistered on close");

			// Verify durable ledger fold records the graph revisions and closes cleanly.
			const source = await readLedgerSource(ledgerId);
			const state = foldLedger(source.entries);
			const col = must(state.collectives[0]);
			assert.equal(col.status, "closed");
			const reviseEntries = source.entries.filter((e) => e.body.kind === "graph.revise");
			assert.equal(reviseEntries.length, 4, "1 initial graph setup + 3 committed live edits (revise c, add e, cancel d)");
		} finally {
			scratch.restore();
		}
	});

	it("restarts a running task on rev+1 with onRunning='restart' and emits task.skip('upstream-cancelled') for dependents of a cancelled task", async () => {
		const scratch = await isolatePancodeEnv("pancode-r3-restart-");
		try {
			const collectives = createLiveCollectiveRegistry();
			const ledgerId = "r3-restart";
			const plan = compileExecutionPlan({
				topology: "fleet",
				rootTask: "restart and upstream-cancelled",
				maxWorkers: 2,
				onFailure: "stop",
				steps: [
					makeStep("worker", {
						agentId: "coder",
						executionRole: "builder",
						scope: "workspace",
						requestedAuthority: "workspace-edit",
						approvedAuthority: "workspace-edit",
						writes: ["src/a"],
						task: "v1 prompt",
					}),
					makeStep("to-cancel", { task: "will be cancelled" }),
					makeStep("downstream", { dependencies: ["to-cancel"], task: "depends on to-cancel" }),
				],
			});

			const workerGate1 = deferred<ExecutionStepResult>();
			const cancelGate = deferred<ExecutionStepResult>();
			const workerStarted1 = deferred<void>();
			const cancelStarted = deferred<void>();
			const promptsSeen: string[] = [];
			let workerAttempts = 0;
			let liveHandle: LiveCollectiveHandle | undefined;

			const adapter: ExecutionSchedulerAdapter = {
				ledgerId,
				collectives,
				onCollectiveOpened(handle) {
					liveHandle = handle;
				},
				beginWriteBoundary: async () => "snap-2",
				verifyWriteBoundary: async (window) => ({ window, violated: false, failedStepIds: [], detail: "ok" }),
				preflight: (step) => ({ step, costUpperBoundUsd: 0.01, nodeId: "local" }),
				reserve: () => ({ ownerId: "res-1" }),
				async run(step) {
					if (step.id === "worker") {
						workerAttempts += 1;
						promptsSeen.push(step.task);
						if (workerAttempts === 1) {
							workerStarted1.resolve();
							return { assignmentId: "run-w1", result: workerGate1.promise };
						}
						return { assignmentId: "run-w2", result: Promise.resolve(stepResult("worker", "v2-done")) };
					}
					if (step.id === "to-cancel") {
						cancelStarted.resolve();
						return { assignmentId: "run-cancel", result: cancelGate.promise };
					}
					return { assignmentId: `run-${step.id}`, result: Promise.resolve(stepResult(step.id, "ok")) };
				},
				cancel(assignmentId) {
					if (assignmentId === "run-w1") workerGate1.resolve(stepResult("worker", "restarting", false, "restarted"));
					if (assignmentId === "run-cancel") cancelGate.resolve(stepResult("to-cancel", "cancelled", false, "cancelled"));
				},
				release() {},
				releaseUnconsumed() {},
			};

			const runPromise = executePlan(plan, adapter);
			await Promise.all([workerStarted1.promise, cancelStarted.promise]);

			// Revise running `worker` with narrower writes and onRunning: "restart" + cancel `to-cancel` atomically.
			const editRes = await must(liveHandle).applyEdit({
				approval: { basis: "operator" },
				revise: [
					{
						stepId: "worker",
						baseRev: 1,
						task: "v2 narrowed prompt",
						writes: ["src/a/sub"],
						onRunning: "restart",
					},
				],
				cancel: ["to-cancel"],
			});
			assert.equal(editRes.ok, true);
			if (editRes.ok) {
				assert.equal(editRes.revised[0]?.restarted, true);
				assert.equal(editRes.revised[0]?.rev, 2);
			}

			const outcome = await runPromise;
			assert.deepEqual(promptsSeen, ["v1 prompt", "v2 narrowed prompt"]);
			assert.equal(outcome.results.get("worker")?.output, "v2-done");
			assert.ok(outcome.skipped.includes("downstream"));

			// Ledger records task.skip with reason "upstream-cancelled" for downstream!
			const source = await readLedgerSource(ledgerId);
			const skipEntry = source.entries.find((e) => e.body.kind === "task.skip");
			assert.ok(skipEntry !== undefined && skipEntry.body.kind === "task.skip");
			assert.equal(skipEntry.body.reason, "upstream-cancelled");
		} finally {
			scratch.restore();
		}
	});

	it("wires dispatch(collective) and steer(revise, cancel, admit_proposal, refuse_proposal) end-to-end while keeping guide as R2", async () => {
		const scratch = await isolatePancodeEnv("pancode-r3-tools-");
		try {
			const collectives = createLiveCollectiveRegistry();
			const ledgerId = "r3-tools";
			const steered: Array<{ runId: string; message: string }> = [];
			const plan = compileExecutionPlan({
				topology: "fleet",
				rootTask: "tool edges test",
				maxWorkers: 2,
				onFailure: "stop",
				steps: [makeStep("s1", { task: "initial scout" }), makeStep("s2", { dependencies: ["s1"], task: "pending scout" })],
			});

			const gateS1 = deferred<ExecutionStepResult>();
			const s1Started = deferred<void>();
			const s2Prompts: string[] = [];
			let liveHandle: LiveCollectiveHandle | undefined;

			const stubDispatch = {
				owner: () => ({ sessionId: "sess-tools", cwd: scratch.dir }),
				collectives,
				costCeilingUsd: () => 5,
				preview: (req: { agentId: string }) => ({
					agentId: req.agentId,
					specFingerprint: "fp",
					connectionId: "local-conn",
					wireModelId: "gpt-test",
					runtimeId: "native",
					thinkingLevel: null,
					toolSignature: "sig",
					endpointIdentityHash: "ep",
					settingsFingerprint: "set",
					costUpperBoundUsd: 0.01,
					node: { id: "local", kind: "local", host: "localhost" },
					failover: "none",
				}),
				getRun: (runId: string) =>
					runId === "run-s1"
						? {
								runId: "run-s1",
								sessionId: "sess-tools",
								agentId: "scout",
								status: "running",
							}
						: null,
				steer(runId: string, message: string) {
					steered.push({ runId, message });
				},
				abort() {},
			} as unknown as DispatchContract;

			const builtinSpecs = discoverAgentRecipes(loadSkills).map(normalizeAgentSpec);
			const dispatchTool = createDispatchTool({
				dispatch: stubDispatch,
				getAgentSpecs: () => builtinSpecs,
				getAutonomy: () => "default",
				getWorkspaceRoot: () => scratch.dir,
			});
			const steerTool = createSteerTool({
				dispatch: stubDispatch,
				getAgentSpecs: () => builtinSpecs,
				getAutonomy: () => "default",
			});

			const runPromise = executePlan(plan, {
				ledgerId,
				collectives,
				ownerSessionId: "sess-tools",
				readOnlyPlan: true,
				onCollectiveOpened(handle) {
					liveHandle = handle;
				},
				beginWriteBoundary: async () => "snap-3",
				verifyWriteBoundary: async (window) => ({ window, violated: false, failedStepIds: [], detail: "ok" }),
				preflight: (step) => ({ step, costUpperBoundUsd: 0.01, nodeId: "local" }),
				reserve: () => ({ ownerId: "res-tools" }),
				async run(step) {
					if (step.id === "s1") {
						s1Started.resolve();
						return { assignmentId: "run-s1", result: gateS1.promise };
					}
					if (step.id === "s2") s2Prompts.push(step.task);
					return { assignmentId: `run-${step.id}`, result: Promise.resolve(stepResult(step.id, `out-${step.id}`)) };
				},
				cancel() {},
				release() {},
				releaseUnconsumed() {},
			});
			await s1Started.promise;
			assert.ok(liveHandle !== undefined);

			// 1. steer(action="guide") remains R2 directive and creates zero graph.revise entries.
			const guideRes = await steerTool.run(
				{ run_id: "run-s1", action: "guide", message: "focus on tests" },
				{ sessionId: "sess-tools" },
			);
			assert.equal(guideRes.kind, "ok");
			assert.deepEqual(steered, [{ runId: "run-s1", message: "focus on tests" }]);

			// 2. dispatch({ collective, ... }) adds a read-only task automatically (same read-only rule as initial admission).
			const prepareAdmission = must(dispatchTool.prepareAdmissionArguments);
			const preparedAdd = prepareAdmission({
				collective: liveHandle.collectiveId,
				agent: "scout",
				id: "s3",
				depends_on: ["s1"],
				task: "inspect api routes",
			});
			const addRes = await dispatchTool.run(preparedAdd, { sessionId: "sess-tools" });
			assert.equal(addRes.kind, "ok", addRes.kind === "error" ? addRes.message : "");

			// 3. dispatch({ collective, ... }) adding a writer task WITHOUT approval is refused!
			const preparedWriter = prepareAdmission({
				collective: liveHandle.collectiveId,
				agent: "coder",
				id: "w1",
				depends_on: ["s1"],
				task: "edit src/index.ts",
				intent: { write_roots: ["src/index.ts"] },
			});
			const unapprovedWriter = await dispatchTool.run(preparedWriter, { sessionId: "sess-tools" });
			assert.equal(unapprovedWriter.kind, "error");
			if (unapprovedWriter.kind === "error") assert.match(unapprovedWriter.message, /approval/);

			// 4. steer(action="revise") revises pending s2 (with operator approval).
			const reviseRes = await steerTool.run(
				{
					collective: liveHandle.collectiveId,
					action: "revise",
					task: "s2",
					base: 1,
					message: "revised pending scout",
				},
				{
					sessionId: "sess-tools",
					approval: { actionClass: "dispatch", requestId: "req-1", requestedBy: "operator" },
				},
			);
			assert.equal(reviseRes.kind, "ok", reviseRes.kind === "error" ? reviseRes.message : "");

			// 5. Member posts graph.propose -> main admits it via steer(action="admit_proposal") -> refs cites proposal!
			const held = must(heldLedger(ledgerId));
			const seat = assignSeat(held, { id: ledgerId, collective: liveHandle.collectiveId, task: "t1" });
			held.record({
				collective: liveHandle.collectiveId,
				task: "t1",
				body: joinBody(seat.member, seat.attempt, "run-s1", "scout"),
			});
			const prop = held.propose(
				{
					principal: "member",
					collective: liveHandle.collectiveId,
					member: seat.member,
					attempt: seat.attempt,
					run: "run-s1",
				},
				{
					collective: liveHandle.collectiveId,
					body: {
						kind: "graph.propose",
						tasks: [{ key: "s4", title: "proposed read-only follow-up", dependsOn: ["t1"], writes: [] }],
					},
				},
			);
			assert.equal(prop.ok, true, prop.ok ? "" : prop.reason);
			if (!prop.ok) throw new Error("expected prop ok");
			held.record({
				collective: liveHandle.collectiveId,
				task: "t1",
				body: {
					kind: "attempt.end",
					member: seat.member,
					attempt: seat.attempt,
					run: "run-s1",
					outcome: "succeeded",
				},
			});

			const admitRes = await steerTool.run(
				{
					collective: liveHandle.collectiveId,
					action: "admit_proposal",
					proposal_id: prop.entry.id,
				},
				{ sessionId: "sess-tools" },
			);
			assert.equal(admitRes.kind, "ok", admitRes.kind === "error" ? admitRes.message : "");

			// Release s1 so s2, s3, and admitted s4 all run and complete.
			gateS1.resolve(stepResult("s1", "done-s1"));
			const outcome = await runPromise;
			assert.deepEqual(s2Prompts, ["revised pending scout"]);
			assert.equal(outcome.results.get("s3")?.succeeded, true);
			assert.equal(outcome.results.get("s4")?.succeeded, true);

			// Verify proposal was accepted by a graph.revise citing it in refs.
			const source = await readLedgerSource(ledgerId);
			const col = must(foldLedger(source.entries).collectives[0]);
			const accepted = col.board.proposals.find((p) => p.id === prop.entry.id);
			assert.equal(accepted?.status, "accepted");
			const citing = source.entries.find((e) => e.body.kind === "graph.revise" && (e.refs ?? []).includes(prop.entry.id));
			assert.ok(citing !== undefined, "graph.revise cites admitted proposal in refs");
		} finally {
			scratch.restore();
		}
	});

	it("steer revise in default autonomy allows read-only tasks and refuses writer tasks without operator approval", async () => {
		const scratch = await isolatePancodeEnv("pancode-r3-steer-ro-");
		try {
			const collectives = createLiveCollectiveRegistry();
			const ledgerId = "r3-steer-ro-vs-writer";
			const gateS1 = deferred<ExecutionStepResult>();
			const s1Started = deferred<void>();
			const plan = compileExecutionPlan({
				topology: "fleet",
				rootTask: "steer approval distinction",
				maxWorkers: 2,
				onFailure: "continue",
				steps: [
					makeStep("s1", { scope: "readonly", writes: [] }),
					makeStep("ro", { dependencies: ["s1"], scope: "readonly", writes: [] }),
					makeStep("wr", { dependencies: ["s1"], scope: "workspace", writes: ["src/a.ts"] }),
				],
			});

			let liveHandle: LiveCollectiveHandle | undefined;
			const roPrompts: string[] = [];
			const runPromise = executePlan(plan, {
				ledgerId,
				collectives,
				ownerSessionId: "sess-approval",
				readOnlyPlan: false,
				onCollectiveOpened(handle) {
					liveHandle = handle;
				},
				preflight: (step) => ({ step, costUpperBoundUsd: 0.01, nodeId: "local" }),
				reserve: () => ({ ownerId: "res-approval" }),
				beginWriteBoundary: async () => "snap-approval",
				verifyWriteBoundary: async (window) => ({ window, violated: false, failedStepIds: [], detail: "ok" }),
				async run(step) {
					if (step.id === "s1") {
						s1Started.resolve();
						return { assignmentId: "a-s1", result: gateS1.promise };
					}
					if (step.id === "ro") roPrompts.push(step.task);
					return { assignmentId: `a-${step.id}`, result: Promise.resolve(stepResult(step.id, "ok")) };
				},
				cancel() {},
				release() {},
				releaseUnconsumed() {},
			});

			await s1Started.promise;
			if (liveHandle === undefined) throw new Error("expected live handle");

			const dispatchContract = {
				collectives,
				getRun: () => undefined,
				abort: () => {},
				owner: () => ({ sessionId: "sess-approval", cwd: scratch.dir }),
			} as unknown as DispatchContract;
			const steerTool = createSteerTool({
				dispatch: dispatchContract,
				getAutonomy: () => "default",
			});

			// Revising a read-only task succeeds without operator/yolo approval.
			const roRes = await steerTool.run(
				{
					collective: liveHandle.collectiveId,
					action: "revise",
					task: "ro",
					base: 1,
					message: "revised read-only prompt",
				},
				{ sessionId: "sess-approval" },
			);
			assert.equal(roRes.kind, "ok", roRes.kind === "error" ? roRes.message : "");

			// Revising a writer task without operator/yolo approval is refused.
			const wrRes = await steerTool.run(
				{
					collective: liveHandle.collectiveId,
					action: "revise",
					task: "wr",
					base: 1,
					message: "revised writer prompt",
				},
				{ sessionId: "sess-approval" },
			);
			assert.equal(wrRes.kind, "error");
			assert.match(wrRes.message, /approval/iu);

			gateS1.resolve(stepResult("s1", "done"));
			await runPromise;
			assert.deepEqual(roPrompts, ["revised read-only prompt"]);
		} finally {
			scratch.restore();
		}
	});
});
