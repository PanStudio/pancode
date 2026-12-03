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
import type { DispatchContract, DispatchRequest } from "../../src/domains/dispatch/contract.js";
import {
	getDetachedBatch,
	listDetachedBatches,
	markDetachedBatchCollected,
	markDetachedBatchOwnerTold,
	registerDetachedBatch,
} from "../../src/domains/dispatch/detached-batches.js";
import { compileExecutionPlan, type ExecutionPlanAgentStep } from "../../src/domains/dispatch/execution-plan.js";
import {
	type ExecutionSchedulerAdapter,
	type ExecutionStepResult,
	executePlan,
} from "../../src/domains/dispatch/execution-scheduler.js";
import {
	createLiveCollectiveRegistry,
	type LiveCollectiveHandle,
	type LiveGraphEditRequest,
} from "../../src/domains/dispatch/live-collectives.js";
import type { RunEnvelope, RunResult } from "../../src/domains/dispatch/types.js";
import { loadSkills } from "../../src/domains/hub/skills/loader.js";
import { createDispatchTool } from "../../src/tools/dispatch.js";
import { runDetached } from "../../src/tools/dispatch-detach.js";
import type { ResolvedDispatchPlanArtifact } from "../../src/tools/dispatch-plan.js";
import { runDependencyPlan } from "../../src/tools/dispatch-scout.js";
import { createMonitorTool } from "../../src/tools/monitor.js";
import { createSteerTool } from "../../src/tools/steer.js";
import { fixtureEnvelope } from "../harness/receipt.js";
import { isolatePancodeEnvForTest } from "../harness/scratch-env.js";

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

const builder = {
	agentId: "coder",
	executionRole: "builder",
	scope: "workspace",
	requestedAuthority: "workspace-edit",
	approvedAuthority: "workspace-edit",
} as const;
function fleet(
	rootTask: string,
	maxWorkers: number,
	steps: ExecutionPlanAgentStep[],
	onFailure: "stop" | "continue" = "stop",
) {
	return compileExecutionPlan({ topology: "fleet", rootTask, maxWorkers, onFailure, steps });
}
function schedulerDefaults(
	snapshot: string,
): Pick<
	ExecutionSchedulerAdapter,
	"preflight" | "verifyWriteBoundary" | "beginWriteBoundary" | "release" | "releaseUnconsumed"
> {
	return {
		preflight: (step) => ({ step, costUpperBoundUsd: 0.01, nodeId: "local" }),
		beginWriteBoundary: async () => snapshot,
		verifyWriteBoundary: async (window) => ({ window, violated: false, failedStepIds: [], detail: "ok" }),
		release() {},
		releaseUnconsumed() {},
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
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

function blockedStep(assignmentId: string) {
	const started = deferred<void>();
	const end = deferred<ExecutionStepResult>();
	return {
		started: started.promise,
		finish: end.resolve,
		launch() {
			started.resolve();
			return { assignmentId, result: end.promise };
		},
	};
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

function preview(req: { agentId: string }) {
	return {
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
	};
}

type DetachedEnd = { runId: string; exitCode: number; outcome: "succeeded" | "canceled"; output: string };

// Real detached registry and ledger; only the worker process and its terminal receipt are simulated.
function detachedFixture(
	cwd: string,
	sessionId: string,
	options: {
		prefix: string;
		digest: string;
		holdFirst: number;
		output: (req: DispatchRequest) => string;
		restartable?: boolean;
		unseated?: boolean;
	},
) {
	const collectives = createLiveCollectiveRegistry();
	const runs = new Map<string, RunEnvelope>();
	const seats = new Map<
		string,
		{ ledgerId: string; collective: string; task: string; member: string; attempt: string }
	>();
	const gates = new Map<string, ReturnType<typeof deferred<DetachedEnd>>>();
	const requests: DispatchRequest[] = [];
	const started: string[] = [];
	const consumed = new Set<string>();

	function finish(runId: string, output: string, outcome: DetachedEnd["outcome"] = "succeeded") {
		const canceled = outcome === "canceled";
		if (!options.unseated) {
			const run = must(runs.get(runId), runId);
			runs.set(runId, {
				...run,
				status: canceled ? "interrupted" : "completed",
				outcome,
				...(canceled ? {} : { exitCode: 0, outcomeDetail: output || null }),
				endedAt: new Date().toISOString(),
			});
		}
		const seat = seats.get(runId);
		if (seat) {
			seats.delete(runId);
			heldLedger(seat.ledgerId)?.record({
				collective: seat.collective,
				task: seat.task,
				body: { kind: "attempt.end", member: seat.member, attempt: seat.attempt, run: runId, outcome },
			});
		}
		must(gates.get(runId)).resolve({ runId, output, outcome, exitCode: canceled ? 130 : 0 });
	}

	const dispatch = {
		owner: () => ({ sessionId, cwd }),
		collectives,
		detached: {
			register: registerDetachedBatch,
			list: listDetachedBatches,
			get: getDetachedBatch,
			markCollected: markDetachedBatchCollected,
			markOwnerTold: markDetachedBatchOwnerTold,
		},
		costCeilingUsd: () => 5,
		preview,
		getRun: (id: string) => runs.get(id) ?? null,
		abort(id: string) {
			if (options.restartable && runs.has(id)) finish(id, "", "canceled");
		},
		async dispatch(req: DispatchRequest) {
			requests.push(options.unseated ? structuredClone(req) : req);
			if (options.restartable && req.reservation) {
				const key = `${req.reservation.ownerId}:${req.reservation.memberId}`;
				assert.ok(!consumed.has(key), `reservation ${key} already consumed`);
				consumed.add(key);
			}
			const defaultId = `${options.prefix}-${requests.length}`;
			const runId = options.restartable ? (req.runIdHint ?? defaultId) : defaultId;
			assert.ok(!started.includes(runId), `runId ${runId} must not be reused on restart`);
			started.push(runId);
			gates.set(runId, deferred<DetachedEnd>());
			if (!options.unseated) {
				runs.set(runId, {
					...fixtureEnvelope(runId),
					sessionId,
					agentId: req.agentId,
					task: req.task,
					status: "running",
					outcome: null,
					exitCode: null,
					outcomeDetail: null,
					endedAt: null,
				});
				const ref = req.ledger ?? req.seat;
				if (ref) {
					const ledger = must(heldLedger(ref.id));
					const seat = assignSeat(ledger, ref);
					ledger.record({
						collective: ref.collective,
						task: ref.task,
						body: joinBody(seat.member, seat.attempt, runId, req.agentId),
					});
					seats.set(runId, { ledgerId: ref.id, collective: ref.collective, task: ref.task, ...seat });
				}
			}
			if (requests.length > options.holdFirst) finish(runId, options.output(req));
			return { runId };
		},
	} as unknown as DispatchContract;
	const specs = discoverAgentRecipes(loadSkills).map(normalizeAgentSpec);
	const deps = { dispatch, getAgentSpecs: () => specs, getAutonomy: () => "yolo" as const, getWorkspaceRoot: () => cwd };
	const runEvents = {
		registerSingle({ runId }: { runId: string }) {
			return {
				completion: must(gates.get(runId)).promise.then(({ output, ...result }) => ({
					receipt: {
						...result,
						digest: options.digest,
						output: { state: "final", text: output },
					},
				})),
			};
		},
	};
	return {
		collectives,
		requests,
		started,
		finish,
		dispatchTool: createDispatchTool(deps),
		steerTool: createSteerTool(deps),
		monitorTool: createMonitorTool({ dispatch }),
		async detach(tasks: Parameters<typeof runDetached>[1], reservation?: Parameters<typeof runDetached>[3]) {
			const result = await runDetached(
				{ ...deps, runEvents } as unknown as Parameters<typeof runDetached>[0],
				tasks,
				sessionId,
				reservation,
			);
			assert.equal(result.kind, "ok", result.kind === "error" ? result.message : "");
			return must((result.details as { batchId?: string })?.batchId);
		},
		async expectClosed(batchId: string, label: string) {
			const deadline = Date.now() + 2_000;
			while (collectives.get(batchId) !== null && Date.now() < deadline)
				await new Promise((resolve) => setTimeout(resolve, 10));
			assert.equal(collectives.get(batchId), null, label);
		},
	};
}

function proposeTask(
	ledger: AgentLedger,
	collective: string,
	seat: { member: string; attempt: string },
	run: string,
	key: string,
	title: string,
	dependsOn: string[],
) {
	const ingress = { principal: "member" as const, collective, member: seat.member, attempt: seat.attempt, run };
	return ledger.propose(ingress, {
		collective,
		body: { kind: "graph.propose", tasks: [{ key, title, dependsOn, writes: [] }] },
	});
}

function kernelBoard(ledger: AgentLedger) {
	function record(body: Parameters<AgentLedger["record"]>[0]["body"], task?: string) {
		return ledger.record({ collective: "c1", body, ...(task ? { task } : {}) });
	}
	return {
		record,
		view: () => must(ledger.collective("c1"), "collective c1"),
		close: () => record({ kind: "collective.close", outcome: "succeeded", manifest: DIGEST_A }),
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

	it("enforces whole-edit refusal for cycles, missing deps, stale rev, terminal cancel, live sandbox widening, and closed collective", async (t) => {
		await isolatePancodeEnvForTest(t, "pancode-r3-kernel-");
		const ledger = await AgentLedger.open({ ledger: "r3-kernel", owned: () => true });
		const { record, view, close } = kernelBoard(ledger);
		const opened = record(openBody("all"));
		assert.equal(opened.id, "e1");
		record(
			reviseBody({
				add: [
					{ task: "t1", def: { title: "step a", dependsOn: [], writes: ["src/a"], brief: DIGEST_A } },
					{ task: "t2", def: { title: "step b", dependsOn: ["t1"], writes: ["src/b"], brief: DIGEST_B } },
				],
			}),
		);
		// Start t1 so it is running (live).
		record({ kind: "task.assign", member: "m1", attempt: "a1" }, "t1");
		record(joinBody("m1", "a1", "r1"), "t1");

		const running = view();
		function expectRefused(edit: Parameters<typeof reviseBody>[0], reason: RegExp) {
			assert.match(checkGraphEdit(running, reviseBody(edit)) ?? "", reason);
		}
		const add = (title: string, dependsOn: string[]) => ({
			task: "t3",
			def: { title, dependsOn, writes: [], brief: DIGEST_C },
		});
		const reviseA = (title: string, writes: string[], onRunning: "restart" | "refuse") => ({
			task: "t1",
			base: 1,
			def: { title, dependsOn: [], writes, brief: DIGEST_A },
			onRunning,
		});
		expectRefused(
			{ add: [add("valid add", [])], revise: [reviseA("step a wider", ["src/a", "src/other"], "restart")] },
			/cannot widen the sandbox/,
		);
		expectRefused({ revise: [reviseA("step a narrowed", ["src/a/sub"], "refuse")] }, /has a started attempt/);
		expectRefused(
			{
				revise: [
					{ task: "t2", base: 9, def: { title: "step b v2", dependsOn: ["t1"], writes: ["src/b"], brief: DIGEST_B } },
				],
			},
			/revision 1; the edit was made against revision 9/,
		);
		expectRefused({ add: [add("c", ["t2"])], rewire: [{ task: "t2", base: 1, dependsOn: ["t3"] }] }, /cycle/);
		expectRefused({ add: [add("c", ["t99"])] }, /t99 does not exist/);
		// Whole-edit refusal: ledger still has only the 2 initial tasks.
		assert.equal(ledger.collective("c1")?.tasks.length, 2);

		// A cancel racing a successful terminal attempt loses.
		record({ kind: "attempt.end", member: "m1", attempt: "a1", run: "r1", outcome: "succeeded" }, "t1");
		const cancelSettled = checkGraphEdit(view(), reviseBody({ cancel: ["t1"] }));
		assert.ok(cancelSettled !== null && /already|done|settled|terminal/.test(cancelSettled), cancelSettled ?? "");

		// A successful close still needs t2 to settle.
		assert.throws(close, (err: unknown) => err instanceof AgentLedgerError && /cannot close/.test(err.message));

		// Cancel t2 and close cleanly; edits on closed collective are refused.
		record(reviseBody({ cancel: ["t2"] }));
		close();
		const afterClose = checkGraphEdit(view(), reviseBody({ add: [add("too late", [])] }));
		assert.ok(afterClose !== null && /closed/.test(afterClose));
	});

	it("keeps member graph.propose on coord audience, refuses out-of-audience deps, blocks close until decided, and resolves via admit/refuse", async (t) => {
		await isolatePancodeEnvForTest(t, "pancode-r3-propose-");
		const ledger = await hostLedger("r3-propose");
		const { record, view, close } = kernelBoard(ledger);
		record(openBody("slot"));
		record(
			reviseBody({
				add: [
					{ task: "t1", def: { title: "slot 1", dependsOn: [], writes: [], brief: DIGEST_A } },
					{ task: "t2", def: { title: "slot 2", dependsOn: [], writes: [], brief: DIGEST_B } },
				],
			}),
		);
		record({ kind: "task.assign", member: "m1", attempt: "a1", slot: 1 }, "t1");
		record({ kind: "task.assign", member: "m2", attempt: "a2", slot: 2 }, "t2");
		record(joinBody("m1", "a1", "r1", "scout"), "t1");
		record(joinBody("m2", "a2", "r2", "scout"), "t2");

		const propose = (key: string, title: string, dep: string) =>
			proposeTask(ledger, "c1", { member: "m1", attempt: "a1" }, "r1", key, title, [dep]);

		// Member m1 cannot propose a task depending on m2's slot task t2 (out of audience -> missing(t2)).
		const badProp = propose("extra", "peek at t2", "t2");
		assert.equal(badProp.ok, false);
		if (!badProp.ok) assert.match(badProp.reason, /t2 does not exist/);

		// Valid member proposal from m1 referencing its own task t1 gets audience "coord".
		const goodProp = propose("followup", "follow up on t1", "t1");
		assert.equal(goodProp.ok, true, goodProp.ok ? "" : goodProp.reason);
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
		record({ kind: "attempt.end", member: "m1", attempt: "a1", run: "r1", outcome: "succeeded" }, "t1");
		record({ kind: "attempt.end", member: "m2", attempt: "a2", run: "r2", outcome: "succeeded" }, "t2");
		assert.equal(pendingCollectiveDecisions(view()).length, 1);
		assert.equal(pendingGraphProposals(view()).length, 1);
		assert.throws(
			close,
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
		assert.equal(pendingGraphProposals(view()).length, 0);
		assert.equal(unsettledCloseBlockers(view()).length, 0);
		await ledger.flush();
		const source2 = await readLedgerSource("r3-propose");
		const board = renderLedgerBoard(visibleEntries(source2, { role: "coord" }));
		assert.match(board, /refused: out of scope for this run/);

		// Collective closes cleanly now that the pending proposal is decided.
		close();
		assert.equal(ledger.collective("c1")?.status, "closed");
	});
});

describe("R3 scheduler safe-point edits (4 required scenarios + restart + proposals)", () => {
	it("handles all 4 required live scenarios: concurrent stale revision, add depending on completed dep, cancel racing success, and live sandbox widening refusal", async (t) => {
		await isolatePancodeEnvForTest(t, "pancode-r3-sched-");
		const collectives = createLiveCollectiveRegistry();
		const ledgerId = "r3-sched-4";
		const plan = fleet("r3 four scenarios", 3, [
			makeStep("a", { task: "initial a" }),
			makeStep("b", {
				...builder,
				dependencies: ["a"],
				writes: ["src/b"],
				task: "initial b",
			}),
			makeStep("c", { dependencies: ["b"], task: "initial c" }),
			makeStep("d", { dependencies: ["a"], task: "initial d" }),
		]);

		const b = blockedStep("run-b");
		const d = blockedStep("run-d");
		const started: string[] = [];
		const receivedHandoffs = new Map<string, ReadonlyArray<{ stepId: string; output: string }>>();
		const cancelledRuns: string[] = [];

		let liveHandle: LiveCollectiveHandle | undefined;

		const adapter: ExecutionSchedulerAdapter = {
			ledgerId,
			collectives,
			ownerSessionId: "sess-1",
			onCollectiveOpened(handle) {
				liveHandle = handle;
			},
			...schedulerDefaults("snap-1"),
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
					return b.launch();
				}
				if (step.id === "d") {
					return d.launch();
				}
				return { assignmentId: `run-${step.id}`, result: Promise.resolve(stepResult(step.id, `done-${step.id}`)) };
			},
			cancel(assignmentId) {
				cancelledRuns.push(assignmentId);
				if (assignmentId === "run-d") {
					d.finish(stepResult("d", "cancelled", false, "cancelled by edit"));
				}
			},
		};

		const runPromise = executePlan(plan, adapter);
		await Promise.all([b.started, d.started]);
		assert.ok(liveHandle !== undefined, "live collective handle registered while running");

		const handle = liveHandle;
		const edit = (basis: "operator" | "read-only", changes: Omit<LiveGraphEditRequest, "approval">) =>
			handle.applyEdit({ approval: { basis }, ...changes });
		// Competing edits of revision 1: one commits, the other and a stale cancel must both report revision 2.
		const revisions = await Promise.all(
			["revised c first", "revised c second"].map((task) =>
				edit("operator", { revise: [{ stepId: "c", baseRev: 1, task }] }),
			),
		);
		assert.equal(revisions.filter((r) => r.ok).length, 1);
		const failures = revisions.filter((r) => !r.ok);
		assert.equal(failures.length, 1);
		const stale = /revision 2; the edit was made against revision 1/;
		assert.match(must(failures[0]).reason, stale);
		function refused(result: Awaited<ReturnType<typeof edit>>, reason: RegExp) {
			assert.equal(result.ok, false, `expected refusal: ${reason}`);
			assert.match(result.reason, reason);
		}
		refused(await edit("operator", { cancel: [{ stepId: "c", baseRev: 1 }] }), stale);
		refused(
			await edit("operator", {
				revise: [{ stepId: "b", baseRev: 1, writes: ["src/b", "src/evil"], onRunning: "restart" }],
			}),
			/cannot widen the sandbox/,
		);
		const followup = (id: string, dep: string, task: string) =>
			edit("read-only", { add: [{ step: makeStep(id, { dependencies: [dep], task }) }] });
		assert.equal((await followup("e", "a", "follow up on completed a")).ok, true);
		// Cancel loses to settled a, but wins against running d. No new step may depend on d after that.
		refused(await edit("operator", { cancel: ["a"] }), /^task a already settled; cannot cancel$/);
		assert.equal((await edit("operator", { cancel: ["d"] })).ok, true);
		assert.ok(cancelledRuns.includes("run-d"));
		refused(await followup("f", "d", "depends on cancelled d"), /cancelled/);
		// Release `b` so waves proceed to `c` and newly added `e`.
		b.finish(stepResult("b", "output-from-b"));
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
	});

	it("restarts a running task on rev+1 with onRunning='restart' and emits task.skip('upstream-cancelled') for dependents of a cancelled task", async (t) => {
		await isolatePancodeEnvForTest(t, "pancode-r3-restart-");
		const collectives = createLiveCollectiveRegistry();
		const ledgerId = "r3-restart";
		const plan = fleet("restart and upstream-cancelled", 2, [
			makeStep("worker", {
				...builder,
				writes: ["src/a"],
				task: "v1 prompt",
			}),
			makeStep("to-cancel", { task: "will be cancelled" }),
			makeStep("downstream", { dependencies: ["to-cancel"], task: "depends on to-cancel" }),
		]);

		const firstWorker = blockedStep("run-w1");
		const toCancel = blockedStep("run-cancel");

		const promptsSeen: string[] = [];
		let workerAttempts = 0;
		let liveHandle: LiveCollectiveHandle | undefined;

		const adapter: ExecutionSchedulerAdapter = {
			ledgerId,
			collectives,
			onCollectiveOpened(handle) {
				liveHandle = handle;
			},
			...schedulerDefaults("snap-2"),
			reserve: () => ({ ownerId: "res-1" }),
			async run(step) {
				if (step.id === "worker") {
					workerAttempts += 1;
					promptsSeen.push(step.task);
					if (workerAttempts === 1) {
						return firstWorker.launch();
					}
					return { assignmentId: "run-w2", result: Promise.resolve(stepResult("worker", "v2-done")) };
				}
				if (step.id === "to-cancel") {
					return toCancel.launch();
				}
				return { assignmentId: `run-${step.id}`, result: Promise.resolve(stepResult(step.id, "ok")) };
			},
			cancel(assignmentId) {
				if (assignmentId === "run-w1") firstWorker.finish(stepResult("worker", "restarting", false, "restarted"));
				if (assignmentId === "run-cancel") toCancel.finish(stepResult("to-cancel", "cancelled", false, "cancelled"));
			},
		};

		const runPromise = executePlan(plan, adapter);
		await Promise.all([firstWorker.started, toCancel.started]);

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
	});

	it("wires dispatch(collective) and steer(revise, cancel, admit_proposal, refuse_proposal) end-to-end while keeping guide as R2", async (t) => {
		const scratch = await isolatePancodeEnvForTest(t, "pancode-r3-tools-");
		const collectives = createLiveCollectiveRegistry();
		const ledgerId = "r3-tools";
		const steered: Array<{ runId: string; message: string }> = [];
		const plan = fleet("tool edges test", 2, [
			makeStep("s1", { task: "initial scout" }),
			makeStep("s2", { dependencies: ["s1"], task: "pending scout" }),
		]);

		const s1 = blockedStep("run-s1");

		const s2Prompts: string[] = [];
		let liveHandle: LiveCollectiveHandle | undefined;

		const stubDispatch = {
			owner: () => ({ sessionId: "sess-tools", cwd: scratch.dir }),
			collectives,
			costCeilingUsd: () => 5,
			preview,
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
			onCollectiveOpened(handle) {
				liveHandle = handle;
			},
			...schedulerDefaults("snap-3"),
			reserve: () => ({ ownerId: "res-tools" }),
			async run(step) {
				if (step.id === "s1") {
					return s1.launch();
				}
				if (step.id === "s2") s2Prompts.push(step.task);
				return { assignmentId: `run-${step.id}`, result: Promise.resolve(stepResult(step.id, `out-${step.id}`)) };
			},
			cancel() {},
		});
		await s1.started;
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
		const prop = proposeTask(held, liveHandle.collectiveId, seat, "run-s1", "s4", "proposed read-only follow-up", ["t1"]);
		assert.equal(prop.ok, true, prop.ok ? "" : prop.reason);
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
		s1.finish(stepResult("s1", "done-s1"));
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
	});

	it("steer revise in default autonomy allows read-only tasks and refuses writer tasks without operator approval", async (t) => {
		const scratch = await isolatePancodeEnvForTest(t, "pancode-r3-steer-ro-");
		const collectives = createLiveCollectiveRegistry();
		const ledgerId = "r3-steer-ro-vs-writer";
		const s1 = blockedStep("a-s1");

		const plan = fleet(
			"steer approval distinction",
			2,
			[
				makeStep("s1", { scope: "readonly", writes: [] }),
				makeStep("ro", { dependencies: ["s1"], scope: "readonly", writes: [] }),
				makeStep("wr", { dependencies: ["s1"], scope: "workspace", writes: ["src/a.ts"] }),
			],
			"continue",
		);

		let liveHandle: LiveCollectiveHandle | undefined;
		const roPrompts: string[] = [];
		const runPromise = executePlan(plan, {
			ledgerId,
			collectives,
			ownerSessionId: "sess-approval",
			onCollectiveOpened(handle) {
				liveHandle = handle;
			},
			reserve: () => ({ ownerId: "res-approval" }),
			...schedulerDefaults("snap-approval"),
			async run(step) {
				if (step.id === "s1") {
					return s1.launch();
				}
				if (step.id === "ro") roPrompts.push(step.task);
				return { assignmentId: `a-${step.id}`, result: Promise.resolve(stepResult(step.id, "ok")) };
			},
			cancel() {},
		});

		await s1.started;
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

		// Under contained yolo (admission autonomy = default, operator autonomy = yolo), plan edits match dispatch and succeed.
		const containedYoloSteer = createSteerTool({
			dispatch: dispatchContract,
			getAutonomy: () => "default",
			getOperatorAutonomy: () => "yolo",
		});
		const yoloWrRes = await containedYoloSteer.run(
			{
				collective: liveHandle.collectiveId,
				action: "revise",
				task: "wr",
				base: 1,
				message: "revised writer prompt under contained yolo",
			},
			{ sessionId: "sess-approval" },
		);
		assert.equal(yoloWrRes.kind, "ok", yoloWrRes.kind === "error" ? yoloWrRes.message : "");

		s1.finish(stepResult("s1", "done"));
		await runPromise;
		assert.deepEqual(roPrompts, ["revised read-only prompt"]);
	});

	it("detached collective restart clears stale reservation/runIdHint, resolves ledger/collective slash ids, and completes added dependents", async (t) => {
		const scratch = await isolatePancodeEnvForTest(t, "pancode-r3-detach-restart-");
		const {
			collectives,
			detach,
			expectClosed,
			dispatchTool,
			steerTool,
			monitorTool,
			started: startedRunIds,
		} = detachedFixture(scratch.dir, "sess-detach-restart", {
			prefix: "run",
			digest: DIGEST_A,
			holdFirst: 1,
			output: (req) => `done:${req.task}`,
			restartable: true,
		});
		const batchId = await detach(
			[
				{
					agentId: "scout",
					executionRole: "explorer",
					task: "v1 task",
					runIdHint: "initial-hint-1",
					reservation: { ownerId: "prov-owner-1", memberId: "m-initial" },
				},
			],
			{ reservationOwnerId: "prov-owner-1" },
		);
		assert.ok(collectives.get(batchId) !== null, "ledger/collective slash id should resolve");

		const addRes = await dispatchTool.run(
			{
				collective: batchId,
				agent: "scout",
				id: "step-c",
				depends_on: ["task-1"],
				task: "after restart",
			},
			{ sessionId: "sess-detach-restart" },
		);
		assert.equal(addRes.kind, "ok", addRes.kind === "error" ? addRes.message : "");
		const unknownRes = await dispatchTool.run(
			{ collective: "no-such", agent: "scout", id: "step-x", task: "nowhere" },
			{ sessionId: "sess-detach-restart" },
		);
		assert.equal(unknownRes.kind, "error");
		if (unknownRes.kind === "error") {
			assert.equal(
				unknownRes.message,
				"dispatch: collective 'no-such' is not an open editable collective in this session",
			);
		}

		const restartRes = await steerTool.run(
			{
				collective: batchId,
				action: "revise",
				task: "task-1",
				base: 1,
				message: "v2 restarted task",
				on_running: "restart",
			},
			{ sessionId: "sess-detach-restart" },
		);
		assert.equal(restartRes.kind, "ok", restartRes.kind === "error" ? restartRes.message : "");

		await expectClosed(batchId, "collective should close cleanly after restart + dependent");
		assert.equal(startedRunIds.length, 3, "initial attempt + restarted attempt + added step-c");
		assert.equal(startedRunIds[0], "initial-hint-1");
		assert.notEqual(startedRunIds[1], "initial-hint-1");

		const collected = await monitorTool.run({ mode: "collect", batch_id: batchId }, { sessionId: "sess-detach-restart" });
		assert.equal(collected.kind, "ok", collected.kind === "error" ? collected.message : "");
		assert.equal((collected.details as { complete?: boolean })?.complete, true);
		assert.match(collected.output, /done:v2 restarted task/);
		assert.match(collected.output, /done:after restart/);
	});

	it("detached collective stays open for pending graph.propose and blocks monitor collect until proposals are decided", async (t) => {
		const scratch = await isolatePancodeEnvForTest(t, "pancode-r3-detach-propose-");
		const { collectives, detach, expectClosed, steerTool, monitorTool, requests, finish } = detachedFixture(
			scratch.dir,
			"sess-detach-prop",
			{
				prefix: "prop-run",
				digest: DIGEST_B,
				holdFirst: 1,
				output: (req) => `admitted:${req.task}`,
			},
		);
		const batchId = await detach([{ agentId: "scout", executionRole: "explorer", task: "propose two followups" }]);
		const handle = must(collectives.get(batchId));
		const held = must(heldLedger(handle.ledgerId));
		const attempt = must(held.collective(handle.collectiveId)?.attempts[0]);
		assert.ok(requests[0] !== undefined);

		const propose = (key: string, title: string) => {
			const result = proposeTask(
				held,
				handle.collectiveId,
				{ member: attempt.member, attempt: attempt.id },
				"prop-run-1",
				key,
				title,
				["t1"],
			);
			assert.equal(result.ok, true, title);
			return result.entry.id;
		};
		const prop1 = propose("extra-1", "Read gamma");
		const prop2 = propose("extra-2", "Read delta");
		finish("prop-run-1", "posted proposals");
		await new Promise((resolve) => setTimeout(resolve, 40));

		assert.ok(collectives.get(batchId) !== null, "collective must stay registered while proposals are pending");
		const prematureCollect = await monitorTool.run(
			{ mode: "collect", batch_id: batchId },
			{ sessionId: "sess-detach-prop" },
		);
		assert.equal(prematureCollect.kind, "ok");
		const prematureDetails = prematureCollect.details as {
			complete?: boolean;
			pendingProposals?: Array<{ id: string }>;
		};
		assert.equal(prematureDetails.complete, false);
		assert.deepEqual(
			prematureDetails.pendingProposals?.map((p) => p.id),
			[prop1, prop2],
		);
		assert.equal(held.collective(handle.collectiveId)?.collectedAt, undefined, "must not record collective.collect yet");

		const admitRes = await steerTool.run(
			{ collective: handle.collectiveId, action: "admit_proposal", proposal_id: prop1 },
			{ sessionId: "sess-detach-prop" },
		);
		assert.equal(admitRes.kind, "ok", admitRes.kind === "error" ? admitRes.message : "");
		await new Promise((resolve) => setTimeout(resolve, 40));
		assert.equal(requests.length, 2, "admitted proposal task should have run");
		assert.ok(collectives.get(batchId) !== null, "collective stays open until second proposal is decided");

		const refuseRes = await steerTool.run(
			{ collective: handle.collectiveId, action: "refuse_proposal", proposal_id: prop2, reason: "redundant" },
			{ sessionId: "sess-detach-prop" },
		);
		assert.equal(refuseRes.kind, "ok", refuseRes.kind === "error" ? refuseRes.message : "");
		await expectClosed(batchId, "collective closes cleanly after all proposals decided");

		const finalCollect = await monitorTool.run({ mode: "collect", batch_id: batchId }, { sessionId: "sess-detach-prop" });
		assert.equal(finalCollect.kind, "ok", finalCollect.kind === "error" ? finalCollect.message : "");
		assert.equal((finalCollect.details as { complete?: boolean })?.complete, true);
		assert.match(finalCollect.output, /posted proposals/);
		assert.match(finalCollect.output, /admitted:/);
		const finalView = must(
			foldLedger(readLedgerSource(handle.ledgerId).entries).collectives.find((c) => c.id === handle.collectiveId),
		);
		assert.ok(finalView.close !== undefined);
		assert.ok(finalView.collectedAt !== undefined);
	});

	it("records non-empty writes for detached workspace tasks and live-added workspace steps so live narrowing is permitted", async (t) => {
		const scratch = await isolatePancodeEnvForTest(t, "pancode-r3-detach-writes-");
		const {
			collectives,
			detach,
			expectClosed,
			requests: dispatchedRequests,
			finish,
		} = detachedFixture(scratch.dir, "sess-detach-writes", {
			prefix: "wr-run",
			digest: DIGEST_C,
			holdFirst: 2,
			output: () => "ok",
			unseated: true,
		});
		const batchId = await detach([
			{ agentId: "coder", executionRole: "builder", task: "edit workspace without writeRoots" },
			{
				agentId: "coder",
				executionRole: "builder",
				task: "edit src/a and src/b",
				writeRoots: ["src/a", "src/b"],
				intent: {
					version: 1,
					readRoots: [],
					writeRoots: ["src/a", "src/b"],
					relevantPaths: [],
					pathProvenance: {},
					verification: [],
					checkBounds: [],
				} as unknown as NonNullable<DispatchRequest["intent"]>,
			},
		]);
		const handle = must(collectives.get(batchId));
		const held = must(heldLedger(handle.ledgerId));
		const viewBefore = must(held.collective(handle.collectiveId));
		assert.deepEqual(viewBefore.tasks[0]?.def.writes, ["."]);
		assert.deepEqual(viewBefore.tasks[1]?.def.writes, ["src/a", "src/b"]);

		const { writes: _omittedWrites, ...addedWriterStep } = makeStep("w-added", {
			...builder,
			task: "added writer without explicit writes",
		});
		const editRes = await handle.applyEdit({
			approval: { basis: "yolo" },
			add: [
				{
					step: addedWriterStep,
					request: {
						agentId: "coder",
						executionRole: "builder",
						task: "added writer without explicit writes",
					},
				},
			],
			revise: [
				{ stepId: "task-1", baseRev: 1, writes: ["src/narrow"], onRunning: "restart" },
				{ stepId: "task-2", baseRev: 1, writes: ["src/a"], onRunning: "restart" },
			],
		});
		assert.equal(editRes.ok, true, editRes.ok ? "" : editRes.reason);
		const viewAfter = must(held.collective(handle.collectiveId));
		assert.deepEqual(viewAfter.tasks.find((t) => t.id === "t1")?.def.writes, ["src/narrow"]);
		assert.deepEqual(viewAfter.tasks.find((t) => t.id === "t2")?.def.writes, ["src/a"]);
		assert.deepEqual(viewAfter.tasks.find((t) => t.id === "t3")?.def.writes, ["."]);

		finish("wr-run-1", "ok");
		finish("wr-run-2", "ok");
		await expectClosed(batchId, "narrowed tasks complete");
		const relaunchedTask1 = dispatchedRequests.find((r) => r.writeRoots?.includes("src/narrow"));
		assert.deepEqual(relaunchedTask1?.writeRoots, ["src/narrow"]);
		const relaunchedTask2 = dispatchedRequests.find(
			(r) => r.task === "edit src/a and src/b" && r.writeRoots?.length === 1,
		);
		assert.deepEqual(relaunchedTask2?.writeRoots, ["src/a"]);
		assert.deepEqual(relaunchedTask2?.intent?.writeRoots, ["src/a"]);
	});
	it("an attached plan with no one to decide a member's graph.propose lapses it at close instead of failing", async (t) => {
		await isolatePancodeEnvForTest(t, "pancode-r3-attached-propose-");
		const ledgerId = "r3-attached-propose";
		const plan = fleet("attached plan with a member proposal", 2, [makeStep("a"), makeStep("b")]);
		const adapter: ExecutionSchedulerAdapter = {
			ledgerId,
			collectives: createLiveCollectiveRegistry(),
			...schedulerDefaults("snap-attached"),
			reserve: () => ({ ownerId: "res-1" }),
			async run(step, _handoffs, _reservation, place) {
				const ref = must(place.ledger ?? place.seat, "plan seat");
				const held = must(heldLedger(ref.id));
				const seat = assignSeat(held, ref);
				const runId = `run-${step.id}`;
				held.record({ collective: ref.collective, task: ref.task, body: joinBody(seat.member, seat.attempt, runId) });
				if (step.id === "a") {
					const posted = proposeTask(held, ref.collective, seat, runId, "extra", "one more look", []);
					assert.equal(posted.ok, true, posted.ok ? "" : posted.reason);
				}
				held.record({
					collective: ref.collective,
					task: ref.task,
					body: { kind: "attempt.end", member: seat.member, attempt: seat.attempt, run: runId, outcome: "succeeded" },
				});
				return { assignmentId: runId, result: Promise.resolve(stepResult(step.id, `done-${step.id}`)) };
			},
			cancel() {},
		};

		const outcome = await executePlan(plan, adapter);
		assert.equal(outcome.results.get("a")?.succeeded, true);
		const col = must(foldLedger((await readLedgerSource(ledgerId)).entries).collectives[0]);
		assert.equal(col.status, "closed");
		assert.equal(col.close?.outcome, "succeeded");
		const proposal = must(col.board.proposals[0]);
		assert.equal(proposal.status, "refused");
		assert.match(proposal.reason ?? "", /closed before main decided/);
	});
	it("steer revise with only depends_on keeps on_running restart instead of sending a rewire", async () => {
		const edits: LiveGraphEditRequest[] = [];
		const collectives = createLiveCollectiveRegistry();
		collectives.register({
			collectiveId: "c1",
			ledgerId: "steer-rewire",
			ownerSessionId: "sess-rewire",
			async applyEdit(edit: LiveGraphEditRequest) {
				edits.push(edit);
				return { ok: true, entryId: "e9", planHash: "h", added: [], revised: [], rewired: [], cancelled: [] };
			},
		} as unknown as LiveCollectiveHandle);
		const steerTool = createSteerTool({
			dispatch: { collectives } as unknown as DispatchContract,
			getAgentSpecs: () => [],
			getAutonomy: () => "yolo",
		});
		const args = { collective: "c1", action: "revise", task: "t2", base: 3, depends_on: ["t0"] };
		for (const on_running of ["restart", undefined]) {
			const res = await steerTool.run(
				{ ...args, ...(on_running === undefined ? {} : { on_running }) },
				{
					sessionId: "sess-rewire",
				},
			);
			assert.equal(res.kind, "ok", res.kind === "error" ? res.message : "");
		}
		assert.deepEqual(edits[0]?.revise, [{ stepId: "t2", baseRev: 3, onRunning: "restart", dependencies: ["t0"] }]);
		assert.deepEqual(edits[0]?.rewire, []);
		assert.deepEqual(edits[1]?.rewire, [{ stepId: "t2", baseRev: 3, dependencies: ["t0"] }]);
		assert.deepEqual(edits[1]?.revise, []);
	});

	it("a dependency plan's live additions are held against the approved ceiling cumulatively, each in its own reservation", async (t) => {
		const scratch = await isolatePancodeEnvForTest(t, "pancode-r3-reserve-");
		const collectives = createLiveCollectiveRegistry();
		// A dependency plan's steps declare no write boundary; its scheduler verifies none.
		const unbounded = ({ writes: _writes, ...step }: ExecutionPlanAgentStep): ExecutionPlanAgentStep => step;
		const plan = fleet(
			"dependency plan near its ceiling",
			2,
			[unbounded(makeStep("a", { task: "initial a" }))],
			"continue",
		);
		const costs: Record<string, number> = { "initial a": 0.9, "over the line": 0.2, "within the line": 0.05 };
		const prepared: Array<{ ownerId: string; members: string[] }> = [];
		const released: string[] = [];
		const dispatched: DispatchRequest[] = [];
		const gateA = deferred<void>();
		const aStarted = deferred<void>();
		const dispatch = {
			owner: () => ({ sessionId: "sess-reserve", cwd: scratch.dir }),
			collectives,
			preview: (request: DispatchRequest) => ({
				agentId: request.agentId,
				connectionId: "conn",
				wireModelId: "model",
				node: { id: "local", kind: "local", host: null },
				costUpperBoundUsd: must(costs[request.task], `cost for ${request.task}`),
			}),
			reservations: {
				prepare(input: { tasks: ReadonlyArray<{ memberId: string }> }) {
					const ownerId = `res-added-${prepared.length + 1}`;
					prepared.push({ ownerId, members: input.tasks.map((task) => task.memberId) });
					return { ownerId };
				},
				release: (ownerId: string) => void released.push(ownerId),
				rollbackUnconsumed: () => null,
			},
			async dispatch(request: DispatchRequest) {
				dispatched.push(request);
				if (request.task === "initial a") aStarted.resolve();
				return { runId: `run-${dispatched.length}` };
			},
			abort() {},
		} as unknown as Parameters<typeof runDependencyPlan>[0]["dispatch"];
		const artifact = {
			deadlineMs: null,
			costCeilingUsd: 1,
			source: null,
			tasks: [
				{
					stepId: "a",
					agent: "scout",
					connection: "conn",
					model: "model",
					node: "local",
					nodeKind: "local",
					nodeHost: null,
				},
			],
		} as unknown as ResolvedDispatchPlanArtifact;
		const running = runDependencyPlan({
			dispatch,
			plan,
			artifact,
			requests: [{ agentId: "scout", executionRole: "explorer", task: "initial a" }],
			reservationOwnerId: "res-plan",
			ownerSessionId: "sess-reserve",
			async register(handle) {
				const request = must(dispatched.find((_, index) => `run-${index + 1}` === handle.runId));
				if (request.task === "initial a") await gateA.promise;
				return {
					receipt: {
						runId: handle.runId,
						digest: DIGEST_A,
						exitCode: 0,
						outcome: "succeeded",
						output: { state: "final", text: `done:${request.task}` },
					} as unknown as RunResult,
					summary: request.task,
				};
			},
			complete: (_receipt, summary) => ({ value: summary, integrityValid: true }),
		});
		await aStarted.promise;
		const live = must(collectives.get("c1"), "open collective");
		const addition = (id: string, task: string) => ({
			step: unbounded(makeStep(id, { task, dependencies: ["a"] })),
			request: { agentId: "scout", executionRole: "explorer" as const, task },
		});

		const over = await live.applyEdit({ approval: { basis: "operator" }, add: [addition("b", "over the line")] });
		assert.equal(over.ok, false, "0.90 held + 0.20 added passes the 1.00 ceiling");
		if (!over.ok) assert.match(over.reason, /\$1\.10.*\$1\.00/);
		const within = await live.applyEdit({ approval: { basis: "operator" }, add: [addition("c", "within the line")] });
		assert.equal(within.ok, true, within.ok ? "" : within.reason);
		gateA.resolve();
		const outcome = await running;

		assert.deepEqual(outcome.runs, ["initial a", "within the line"]);
		assert.deepEqual(prepared, [{ ownerId: "res-added-1", members: ["c"] }]);
		assert.deepEqual(
			dispatched.map((request) => request.reservation),
			[
				{ ownerId: "res-plan", memberId: "a" },
				{ ownerId: "res-added-1", memberId: "c" },
			],
		);
		assert.deepEqual([...released].sort(), ["res-added-1", "res-plan"]);
	});
});
