// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, rejects, strictEqual } from "node:assert/strict";
import { mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Type } from "typebox";
import type { JobCreateInput, JobOwner, JobRecord } from "../../src/core/job-types.js";
import { notConfinedLabel } from "../../src/core/sandbox/host-launch.js";
import { collectHostLaunches } from "../../src/core/sandbox/host-launch-record.js";
import type { SandboxLaunchRecord } from "../../src/core/sandbox/launch-record.js";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import { toolLimitConstraints } from "../../src/core/tool-limit-flags.js";
import { type ToolName, ToolNames } from "../../src/core/tool-names.js";
import type { ToolDecisionInput } from "../../src/domains/safety/decision-events.js";
import { createJobController } from "../../src/domains/scheduling/job-controller.js";
import { jobIsComplete } from "../../src/domains/scheduling/job-model.js";
import type {
	JobController,
	JobExecutionContext,
	JobRunnerPorts,
	JobRunResult,
	JobStore,
} from "../../src/domains/scheduling/job-types.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { createJobHost } from "../../src/entry/job-host.js";
import { createJobRuntime } from "../../src/entry/job-runtime.js";
import type { ChatLoop } from "../../src/session-control/chat-loop.js";
import { registerCoreTools } from "../../src/tools/core-bootstrap.js";
import { createJobTool, type JobToolDeps } from "../../src/tools/job.js";
import { executeJobCommand, prepareJobCommand, prepareJobConditions } from "../../src/tools/job-command.js";
import { createJobMonitorTool } from "../../src/tools/monitor-jobs.js";
import { createRegistry } from "../../src/tools/registry.js";
import type { IsolatedPancodeEnv } from "../harness/scratch-env.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

function present<T>(value: T | null | undefined): T {
	ok(value !== undefined && value !== null);
	return value;
}

const settle = async (): Promise<void> => {
	await new Promise<void>((resolve) => setImmediate(resolve));
};

// An in-memory persistence seam lets the contract distinguish persisted admission
// from effects without introducing a second scheduler or wall-clock sleeps.
function memoryStore(): JobStore {
	const records = new Map<string, JobRecord>();
	return {
		list: (owner) =>
			[...records.values()]
				.filter((row) => row.owner.sessionId === owner.sessionId && row.owner.cwd === owner.cwd)
				.map((row) => structuredClone(row)),
		write(record, revision) {
			strictEqual(records.get(record.id)?.revision ?? null, revision);
			records.set(record.id, structuredClone(record));
		},
	};
}

describe("job ownership, scheduling and execution settlement", () => {
	let scratch: IsolatedPancodeEnv;
	let controller: JobController | undefined;
	let clock: number;
	let owner: JobOwner;
	let releaseOnCleanup: Array<() => void>;
	const input = (): JobCreateInput => ({ intervalMs: 1000, runner: { kind: "command", argv: ["node", "--version"] } });
	beforeEach(async () => {
		scratch = await isolatePancodeEnv("pancode-job-contract-");
		clock = 100000;
		releaseOnCleanup = [];
		owner = { sessionId: "job-session", cwd: scratch.dir, generation: "generation-a" };
	});
	afterEach(async () => {
		for (const release of releaseOnCleanup) release();
		await controller?.close();
		controller = undefined;
		scratch.restore();
	});
	function make(
		ports: Partial<JobRunnerPorts> = {},
		store: JobStore = memoryStore(),
		monotonicNow?: () => number,
	): JobController {
		controller = createJobController({
			automatic: false,
			now: () => clock,
			...(monotonicNow === undefined ? {} : { monotonicNow }),
			store,
			ports: {
				isCurrent: (requested) =>
					requested.sessionId === owner.sessionId &&
					requested.cwd === owner.cwd &&
					requested.generation === owner.generation,
				admit: async () => ({ status: "ready" }),
				run: async (context) => {
					strictEqual(context.start(), true);
					return { outcome: "succeeded", json: { ready: false } };
				},
				deliver: async (context) => {
					strictEqual(context.start(), true);
					return { outcome: "succeeded" };
				},
				...ports,
			},
		});
		return controller;
	}

	async function tick(host: JobController, elapsedMs = 0) {
		clock += elapsedMs;
		host.tick();
		await settle();
	}

	/** The test releases each started occurrence; teardown releases any still held on failure. */
	function heldOccurrence(result: JobRunResult = { outcome: "succeeded" }) {
		let finish: (() => void) | undefined;
		const held = {
			signal: undefined as AbortSignal | undefined,
			running: 0,
			maximum: 0,
			starts: 0,
			finish: () => present(finish)(),
			async run(context: JobExecutionContext) {
				strictEqual(context.start(), true);
				held.signal = context.signal;
				held.starts++;
				held.running++;
				held.maximum = Math.max(held.maximum, held.running);
				await new Promise<void>((resolve) => {
					finish = resolve;
					releaseOnCleanup.push(resolve);
				});
				held.running--;
				return structuredClone(result);
			},
		};
		return held;
	}

	const completedStatus: JobRunnerPorts["run"] = async (context) => {
		strictEqual(context.start(), true);
		return { outcome: "succeeded", json: { status: "completed" } };
	};

	const scheduleAnalysis = (host: JobController) =>
		host.create(
			{
				...input(),
				deadlineAt: clock + 5000,
				until: { path: ["status"], op: "eq", value: "completed" },
				onMatch: { kind: "main_turn", prompt: "Analyze the observed result" },
			},
			owner,
		);

	function registerJob(
		controller: JobController,
		registry: ReturnType<typeof createRegistry>,
		constraints: JobToolDeps["constraints"] = () => undefined,
	) {
		const tool = createJobTool({ controller, registry, owner: () => owner, constraints, hostRefusal: () => null });
		registry.register(tool.spec);
		return tool;
	}

	function runtimeFixture(overrides: Partial<Parameters<typeof createJobRuntime>[0]>) {
		return createJobRuntime({
			chat: () => null,
			isCurrent: () => true,
			constraints: () => undefined,
			safety: overrides.safety ?? createWorkerSafety({ cwd: scratch.dir }),
			autonomy: () => "default",
			hostRefusal: () => null,
			trustRefusal: () => null,
			permissionPending: () => false,
			runCommand: async () => {
				throw new Error("unexpected command job");
			},
			notice: () => {},
			...overrides,
		});
	}

	it("a resumed conversation whose directory is gone owns no jobs, and attaching the chat does not throw (C199)", async () => {
		const gone = join(scratch.dir, "removed-project");
		mkdirSync(gone);
		const meta = { id: "gone-session", cwd: gone };
		const notices: string[] = [];
		const host = createJobHost({
			registry: createRegistry({ safety: createWorkerSafety({ cwd: scratch.dir }), autonomy: () => "default" }),
			bus: createTelemetryHub(),
			session: {
				current: () =>
					meta as unknown as ReturnType<NonNullable<Parameters<typeof createJobHost>[0]["session"]>["current"]>,
				create: () => {
					throw new Error("unused");
				},
				readEntries: () => [],
			},
			cwd: scratch.dir,
			attended: true,
			safety: createWorkerSafety({ cwd: scratch.dir }),
			autonomy: () => "default",
			createSession() {},
			notice: (text) => notices.push(text),
			store: memoryStore(),
		});
		try {
			rmSync(gone, { recursive: true });
			host.attachChat({} as ChatLoop);
			deepStrictEqual(host.operations.list(), []);
			const created = await host.operations.invoke({
				action: "create",
				every_ms: 60_000,
				runner: { kind: "command", argv: ["true"] },
			});
			strictEqual(created.kind, "error");
			match(created.kind === "error" ? created.message : "", /directory no longer exists; fork it here/u);
			deepStrictEqual(notices, []);
		} finally {
			await host.close();
		}
	});

	it("defaults to five finite main occurrences, first at creation", async () => {
		const starts: number[] = [];
		const host = make({
			run: async (context) => {
				strictEqual(context.start(), true);
				starts.push(clock);
				return { outcome: "succeeded" };
			},
		});
		const created = await host.create({ intervalMs: 1000, runner: { kind: "main", prompt: "Check progress" } }, owner);
		strictEqual(created.spec.count, 5);
		await tick(host);
		deepStrictEqual(starts, [created.createdAt]);
		for (let i = 1; i <= 5; i++) {
			clock = 100000 + i * 1000;
			await tick(host);
		}
		deepStrictEqual(starts, [100000, 101000, 102000, 103000, 104000]);
		const final = present(host.get(created.id, owner));
		strictEqual(final.starts, 5);
		strictEqual(final.settled, 5);
		strictEqual(final.reason, "count");
		strictEqual(jobIsComplete(final), true);
		await tick(host, 100000);
		strictEqual(starts.length, 5);
	});
	it("coalesces missed ticks without overlapping a running occurrence", async () => {
		const held = heldOccurrence();
		const host = make({ run: held.run });
		const created = await host.create({ ...input(), count: 2 }, owner);
		await tick(host, 1000);
		strictEqual(held.running, 1);
		await tick(host, 10000);
		strictEqual(present(host.get(created.id, owner)).starts, 1);
		strictEqual(held.maximum, 1);
		held.finish();
		await settle();
		await tick(host, 1000);
		strictEqual(held.maximum, 1);
		held.finish();
		await settle();
		strictEqual(present(host.get(created.id, owner)).starts, 2);
	});
	it("finishes the last counted run after navigation without delivering a stale match", async () => {
		const held = heldOccurrence({ outcome: "succeeded", json: { ready: true } });
		const host = make({ run: held.run });
		const created = await host.create({ ...input(), count: 1, until: { path: ["ready"], op: "eq", value: true } }, owner);
		await tick(host, 1000);
		await host.retire(owner);
		held.finish();
		await settle();
		const final = present(host.get(created.id, owner));
		strictEqual(final.reason, "count");
		strictEqual(final.settled, 1);
		strictEqual(final.delivery, null);
		strictEqual(jobIsComplete(final), true);
	});
	it("retries pending admission after a monotonic poll interval despite wall-clock rollback", async () => {
		let monotonic = 0;
		let ready = false;
		let admissions = 0;
		const host = make(
			{
				admit: async (context) => {
					if (context.phase !== "run") return { status: "ready" };
					admissions++;
					return ready ? { status: "ready" } : { status: "wait", reason: "host busy" };
				},
			},
			memoryStore(),
			() => monotonic,
		);
		const created = await host.create({ ...input(), count: 1 }, owner);
		clock += 1000;
		monotonic += 1000;
		await tick(host);
		ready = true;
		clock -= 60000;
		monotonic += 249;
		await tick(host);
		strictEqual(admissions, 1);
		monotonic++;
		await tick(host);
		strictEqual(admissions, 2);
		strictEqual(jobIsComplete(present(host.get(created.id, owner))), true);
	});
	it("refuses another session's control without changing the owned job", async () => {
		const host = make();
		const created = await host.create(input(), owner);
		await rejects(host.control(created.id, "cancel", { ...owner, sessionId: "foreign" }));
		strictEqual(present(host.get(created.id, owner)).state, "active");
		strictEqual(present(host.get(created.id, owner)).cancelRequested, false);
	});
	it("keeps cancellation pending until the runner actually settles", async () => {
		const held = heldOccurrence();
		const host = make({ run: held.run });
		const created = await host.create(input(), owner);
		await tick(host, 1000);
		let settled = false;
		const cancel = host.control(created.id, "cancel", owner, { now: true }).then(() => {
			settled = true;
		});
		await settle();
		strictEqual(present(held.signal).aborted, true);
		strictEqual(settled, true);
		strictEqual(present(host.get(created.id, owner)).cancelRequested, true);
		strictEqual(jobIsComplete(present(host.get(created.id, owner))), false);
		held.finish();
		await cancel;
		await settle();
		strictEqual(jobIsComplete(present(host.get(created.id, owner))), true);
		strictEqual(present(host.get(created.id, owner)).reason, "canceled");
	});
	it("lets an in-flight run finish on cancel without now, and starts no further runs", async () => {
		const held = heldOccurrence();
		const host = make({ run: held.run });
		const created = await host.create({ ...input(), count: 3 }, owner);
		await tick(host, 1000);
		await host.control(created.id, "cancel", owner);
		strictEqual(present(held.signal).aborted, false);
		strictEqual(present(host.get(created.id, owner)).cancelRequested, false);
		strictEqual(present(host.get(created.id, owner)).reason, "canceled");
		held.finish();
		await settle();
		await tick(host, 10_000);
		strictEqual(held.starts, 1);
		strictEqual(jobIsComplete(present(host.get(created.id, owner))), true);
	});
	it("does not execute when intent cannot be persisted", async () => {
		let effects = 0;
		const host = make(
			{
				run: async (context) => {
					context.start();
					effects++;
					return { outcome: "succeeded" };
				},
			},
			{
				list: () => [],
				write: () => {
					throw new Error("intent write failed");
				},
			},
		);
		await rejects(host.create(input(), owner), /intent write failed/);
		await tick(host, 10000);
		strictEqual(effects, 0);
	});
	it("suspends a failed success-settlement write without replacing the result with an infrastructure failure", async () => {
		const durable = memoryStore();
		let settlementAttempts = 0;
		const host = make(
			{},
			{
				list: durable.list,
				write(record, revision) {
					if (record.history.length > 0 && ++settlementAttempts === 1) throw new Error("settlement write failed");
					durable.write(record, revision);
				},
			},
		);
		const created = await host.create({ ...input(), count: 1 }, owner);
		await tick(host, 1000);
		await tick(host, 10000);
		strictEqual(settlementAttempts, 1);
		const stored = present(durable.list(owner)[0]);
		strictEqual(stored.history.length, 0);
		strictEqual(stored.active?.state, "running");
		const suspended = present(host.get(created.id, owner));
		strictEqual(suspended.revision, stored.revision);
		match(present(suspended.persistenceError), /settlement write failed/);
		strictEqual(jobIsComplete(suspended), false);
	});
	for (const action of ["deadline", "cancel", "timeout"] as const) {
		it(`aborts after a failed ${action} receipt without retrying writes or restarting recurrence`, async () => {
			const durable = memoryStore();
			let fail = false;
			let failedWrites = 0;
			const held = heldOccurrence();
			const host = make(
				{ run: held.run },
				{
					list: durable.list,
					write(record, revision) {
						if (fail) {
							failedWrites++;
							throw new Error("control write failed");
						}
						durable.write(record, revision);
					},
				},
			);
			const created = await host.create(
				{
					...input(),
					count: 3,
					...(action === "deadline" ? { deadlineAt: clock + 2000 } : {}),
					...(action === "timeout" ? { timeoutMs: 1000 } : {}),
				},
				owner,
			);
			await tick(host, 1000);
			fail = true;
			if (action === "cancel")
				await rejects(host.control(created.id, "cancel", owner, { now: true }), /control write failed/);
			else {
				clock += 1000;
				host.tick();
			}
			strictEqual(present(held.signal).aborted, true);
			for (let i = 0; i < 5; i++) host.tick();
			strictEqual(failedWrites, 1);
			fail = false;
			held.finish();
			await settle();
			await tick(host, 10000);
			const suspended = present(host.get(created.id, owner));
			strictEqual(suspended.starts, 1);
			strictEqual(suspended.history.length, 0);
			match(present(suspended.persistenceError), /control write failed/);
			strictEqual(jobIsComplete(suspended), false);
		});
	}
	it("recovers interrupted costs and exhausted counts without replacing a proven condition", async () => {
		const durable = memoryStore();
		const host = make({}, durable);
		const run = await host.create({ intervalMs: 1000, count: 1, runner: { kind: "main", prompt: "Respond yes" } }, owner);
		const matched = { ...input(), count: 1, until: { path: ["ready"], op: "eq" as const, value: true } };
		const delivery = await host.create({ ...matched, onMatch: { kind: "main_turn", prompt: "Analyze" } }, owner);
		const paused = await host.create(matched, owner);
		await host.close();
		for (const record of durable.list(owner)) {
			const revision = record.revision;
			record.revision++;
			record.process = { ...record.process, birthToken: "prior-process", instanceId: "prior-host" };
			record.starts = 1;
			record.reason = record.id === run.id ? null : "condition";
			record.state = record.id === run.id ? "active" : record.id === paused.id ? "paused" : "terminal";
			record.costUsd = 0.25;
			if (record.id === run.id)
				record.active = {
					id: "interrupted-run",
					scheduledAt: clock,
					startedAt: clock,
					endedAt: null,
					state: "running",
					evidence: null,
				};
			else
				record.delivery = {
					id: `${record.id}:delivery`,
					occurrenceId: "matched",
					kind: record.id === delivery.id ? "main_turn" : "notice",
					state: record.id === delivery.id ? "running" : "pending",
					createdAt: clock,
					startedAt: record.id === delivery.id ? clock : null,
					endedAt: null,
					reason: null,
					evidence: null,
				};
			durable.write(record, revision);
		}
		const recovered = make({}, durable);
		recovered.recover(owner);
		const interrupted = present(recovered.get(run.id, owner));
		strictEqual(interrupted.reason, "count");
		strictEqual(interrupted.history.at(-1)?.evidence?.outcome, "interrupted");
		strictEqual(interrupted.costUsd, null);
		const interruptedDelivery = present(recovered.get(delivery.id, owner));
		strictEqual(interruptedDelivery.delivery?.state, "failed");
		strictEqual(interruptedDelivery.costUsd, null);
		const proven = present(recovered.get(paused.id, owner));
		strictEqual(proven.reason, "condition");
		strictEqual(proven.delivery?.state, "dropped");
		strictEqual(proven.costUsd, 0.25);
		for (const job of [interrupted, interruptedDelivery, proven]) strictEqual(jobIsComplete(job), true);
	});
	it("blocks replacement runs and completion claims when command cleanup is unresolved", async () => {
		let effects = 0;
		const host = make({
			run: async (context) => {
				strictEqual(context.start(), true);
				effects++;
				return { outcome: "failed", cleanupUnresolved: true, summary: "process cleanup unresolved" };
			},
		});
		const created = await host.create(input(), owner);
		await tick(host, 1000);
		strictEqual(jobIsComplete(present(host.get(created.id, owner))), false);
		await tick(host, 10000);
		strictEqual(effects, 1);
		await rejects(host.control(created.id, "resume", owner), /cleanup/i);
		await host.control(created.id, "cancel", owner);
		strictEqual(jobIsComplete(present(host.get(created.id, owner))), false);
	});
	it("retains the deadline while matching analysis waits for main admission", async () => {
		let deliveries = 0;
		const host = make({
			admit: async (context) =>
				context.phase === "delivery" ? { status: "wait", reason: "operator turn active" } : { status: "ready" },
			run: completedStatus,
			deliver: async () => {
				deliveries++;
				return { outcome: "succeeded" };
			},
		});
		const created = await scheduleAnalysis(host);
		await tick(host, 1000);
		const pending = present(host.get(created.id, owner));
		strictEqual(pending.reason, "condition");
		strictEqual(pending.delivery?.state, "pending");
		strictEqual(jobIsComplete(pending), false);
		await tick(host, 5000);
		strictEqual(deliveries, 0);
		const expired = present(host.get(created.id, owner));
		strictEqual(jobIsComplete(expired), true);
		strictEqual(expired.delivery?.state, "dropped");
	});
	it("lets a follow-up that already started finish past the deadline (#450)", async () => {
		const followUp = heldOccurrence();
		const host = make({ run: completedStatus, deliver: followUp.run });
		const created = await scheduleAnalysis(host);
		await tick(host, 1000);
		await tick(host, 1000);
		strictEqual(present(host.get(created.id, owner)).delivery?.state, "running");
		await tick(host, 5000);
		strictEqual(present(followUp.signal).aborted, false);
		followUp.finish();
		await settle();
		const done = present(host.get(created.id, owner));
		strictEqual(done.reason, "condition");
		strictEqual(done.delivery?.state, "delivered");
	});
	it("matches a multi-condition wait only when the host sees every condition hold (#450)", async () => {
		const flag = join(scratch.dir, "cluster-done");
		// Each command an occurrence polls settles one launch record under the occurrence's label (P8).
		const launches: SandboxLaunchRecord[] = [];
		const host = make({
			run: async (context) => {
				const ran = await collectHostLaunches(() =>
					executeJobCommand(context, undefined, undefined, { label: notConfinedLabel("job", "jobs") }),
				);
				launches.push(...ran.launches);
				return ran.value;
			},
		});
		const created = await host.create(
			{
				intervalMs: 1000,
				count: 3,
				runner: {
					...prepareJobCommand(["node", "-e", 'console.log(JSON.stringify({ ci: "success" }))'], scratch.dir),
					also: prepareJobConditions(
						[
							{
								argv: [
									"node",
									"-e",
									`console.log(JSON.stringify({ done: require("fs").existsSync(${JSON.stringify(flag)}) }))`,
								],
								until: { path: ["done"], op: "eq", value: true },
							},
						],
						scratch.dir,
					),
				},
				until: { path: ["ci"], op: "eq", value: "success" },
			},
			owner,
		);
		const poll = async (count: number) => {
			clock += 1000;
			host.tick();
			const job = () => present(host.get(created.id, owner));
			for (let i = 0; i < 200 && job().settled < count; i++) await new Promise((r) => setTimeout(r, 10));
			return job();
		};
		const waiting = await poll(1);
		strictEqual(waiting.state, "active");
		strictEqual(waiting.reason, null);
		writeFileSync(flag, "");
		const matched = await poll(2);
		strictEqual(matched.reason, "condition");
		strictEqual(matched.starts, 2);
		deepStrictEqual(
			launches.map(({ launcher, integration, confinement, why, outcome }) => [
				launcher,
				integration,
				confinement,
				why,
				outcome,
			]),
			Array.from({ length: 4 }, () => ["job", "jobs", "unconfined", "not-opted-in", "ran"]),
		);
	});
	it("admits through the parent registry and refuses model-supplied authority", async () => {
		const host = make();
		const registry = createRegistry({ safety: createWorkerSafety({ cwd: scratch.dir }) });
		registerJob(host, registry);
		const create = (fields: Record<string, unknown> = {}) =>
			registry.invoke(
				{
					tool: ToolNames.Job,
					args: { action: "create", runner: "main", every_ms: 1000, prompt: "Respond yes", ...fields },
				},
				{ sessionId: owner.sessionId },
			);
		const admitted = await create();
		strictEqual(admitted.kind, "ok");
		if (admitted.kind !== "ok") throw new Error("job was not admitted");
		strictEqual(admitted.result.kind, "ok");
		strictEqual(host.list(owner).length, 1);
		const refused = await create({ grants: ["all"], sessionId: "foreign" });
		strictEqual(refused.kind, "ok");
		if (refused.kind !== "ok") throw new Error("malformed arguments never reached their diagnostic");
		strictEqual(refused.result.kind, "error");
		if (refused.result.kind === "error") match(refused.result.message, /unsupported field/);
		strictEqual(host.list(owner).length, 1);
	});
	it("enforces a main job allowlist on every YOLO occurrence and audits denials", async () => {
		const allowed = ["mcp_zulipchat-grc__poll_agent_events", "mcp_zulipchat-grc__send_message"];
		// The session flag admits every fixture, so only the job's allow list can refuse.
		const sessionLimits = toolLimitConstraints("--allow-tools", [
			ToolNames.Bash,
			ToolNames.Gateway,
			ToolNames.Job,
			ToolNames.Read,
			...allowed,
			"mcp_zulipchat-grc__other",
		]);
		const safety = createWorkerSafety({ cwd: scratch.dir });
		const audits: ToolDecisionInput[] = [];
		safety.decisions.recordToolCall = (row) => audits.push(row);
		const registry = createRegistry({ safety, autonomy: () => "yolo" });
		registerCoreTools(registry);
		let effects = 0;
		for (const name of [ToolNames.Bash, ToolNames.Read, ...allowed, "mcp_zulipchat-grc__other"] as const) {
			registry.register({
				name: name as ToolName,
				description: "fixture effect",
				parameters: Type.Object({}),
				baseActionClass: name === ToolNames.Bash ? "execute" : "read",
				async run() {
					effects++;
					return { kind: "ok", output: "done" };
				},
			});
		}
		let occurrences = 0;
		const chat = {
			machineTurnAvailable: () => true,
			async submitMachineTurn(request: import("../../src/session-control/job-turn-types.js").MachineTurnRequest) {
				ok(request.onStarting());
				occurrences++;
				deepStrictEqual(request.constraints?.allowedTools, [...allowed].sort());
				ok(request.constraints);
				const turn = { turnConstraints: request.constraints, turnId: request.executionId };
				const delegate = (capability: string) =>
					registry.invoke({ tool: ToolNames.Gateway, args: { op: "call", capability, args: {} } }, turn);
				for (const tool of [ToolNames.Bash, ToolNames.Read, "mcp_zulipchat-grc__other"]) {
					const denied = await registry.invoke({ tool, args: tool === ToolNames.Bash ? { command: "date -u" } : {} }, turn);
					strictEqual(denied.kind, "blocked");
				}
				const wrappedDenial = await delegate(ToolNames.Read);
				ok(wrappedDenial.kind === "ok" && wrappedDenial.result.kind === "error");
				match(wrappedDenial.result.message, /Refused by: this job's allow list\.\n/u);
				for (const capability of allowed) {
					const admitted = await delegate(capability);
					strictEqual(admitted.kind, "ok");
					if (admitted.kind === "ok") strictEqual(admitted.result.kind, "ok");
				}
				return { status: "succeeded" as const, turnId: request.executionId, text: "polled" };
			},
		} as unknown as ChatLoop;
		const runtime = runtimeFixture({
			chat: () => chat,
			constraints: () => sessionLimits,
			safety,
			autonomy: () => "yolo",
		});
		const host = make(runtime);
		const jobTool = registerJob(host, registry, () => sessionLimits);
		const result = await jobTool.invoke({
			action: "create",
			runner: "main",
			every_ms: 1000,
			count: 2,
			prompt: "Poll mentions",
			allow: allowed,
		});
		strictEqual(result.kind, "ok", JSON.stringify(result));
		allowed.push("bash"); // Caller mutation cannot widen persisted authority.
		const created = present(host.list(owner)[0]);
		strictEqual(created.spec.constraints?.allowedTools?.length, 2);
		allowed.pop();
		const monitor = createJobMonitorTool({
			invoke: jobTool.invoke,
			list: () => host.list(owner),
			status: (id) => host.get(id, owner),
			subscribe: () => () => {},
		});
		const status = await monitor.run({ job_id: created.id });
		ok(status.kind === "ok" && status.output.includes('allow=["mcp_zulipchat-grc__poll_agent_events"'));
		for (let i = 0; i < 2; i++) {
			clock += 1000;
			host.tick();
			for (let n = 0; n < 10; n++) await settle();
		}
		strictEqual(occurrences, 2);
		strictEqual(effects, 4, "only the two allowlisted calls per occurrence ran");
		for (const tool of [ToolNames.Bash, ToolNames.Read, "mcp_zulipchat-grc__other"]) {
			strictEqual(
				audits.filter((row) => row.tool === tool && row.decision === "blocked" && row.reasonCode === "turn_constraint")
					.length,
				2,
			);
		}
	});

	it("job allow cannot widen creating or delegated constraints", async () => {
		const host = make();
		const registry = createRegistry({ safety: createWorkerSafety({ cwd: scratch.dir }), autonomy: () => "yolo" });
		const tool = registerJob(host, registry, () => ({
			allowedTools: [ToolNames.Job, ToolNames.Read],
			delegatedTools: [],
		}));
		const result = await tool.invoke({
			action: "create",
			runner: "main",
			every_ms: 1000,
			prompt: "Read",
			allow: [ToolNames.Read, ToolNames.Bash],
		});
		strictEqual(result.kind, "ok");
		const stored = present(host.list(owner)[0]).spec.constraints;
		deepStrictEqual(stored?.allowedTools, [ToolNames.Read]);
		deepStrictEqual(stored?.delegatedTools, []);
	});

	it("does not turn job admission into permission for an unknown command", async () => {
		const host = make();
		const registry = createRegistry({ safety: createWorkerSafety({ cwd: scratch.dir }) });
		registerJob(host, registry);
		const verdict = await registry.invoke(
			{
				tool: ToolNames.Job,
				args: { action: "create", runner: "command", every_ms: 1000, argv: [process.execPath, "-e", "process.exit(0)"] },
			},
			{ sessionId: owner.sessionId },
		);
		strictEqual(verdict.kind, "blocked");
		strictEqual(host.list(owner).length, 0);
	});
	it("a turn the loop guard stopped is not an infrastructure failure, so three of them do not pause the job", async () => {
		let occurrences = 0;
		const chat = {
			machineTurnAvailable: () => true,
			async submitMachineTurn(request: import("../../src/session-control/job-turn-types.js").MachineTurnRequest) {
				ok(request.onStarting());
				occurrences++;
				return {
					status: "failed" as const,
					turnId: request.executionId,
					text: "",
					reason: "the loop guard stopped it",
					stoppedBy: "loop_guard" as const,
				};
			},
		} as unknown as ChatLoop;
		const runtime = runtimeFixture({ chat: () => chat });
		const host = make(runtime);
		const created = await host.create({ intervalMs: 1000, count: 5, runner: { kind: "main", prompt: "Poll" } }, owner);
		for (let i = 0; i < 4; i++) {
			host.tick();
			for (let n = 0; n < 10; n++) await settle();
			clock += 1000;
		}
		const job = present(host.get(created.id, owner));
		ok(occurrences >= 3, `only ${occurrences} occurrences ran`);
		strictEqual(job.state, "active", job.pendingReason ?? "");
		strictEqual(job.consecutiveFailures, 0);
	});

	it("waits for an operator decision before attestation, then refuses changed or missing executables", async () => {
		const host = make();
		let blocked = true;
		const runtime = runtimeFixture({
			permissionPending: () => blocked,
			runCommand: async () => {
				throw new Error("unattested command executed");
			},
		});
		for (const change of ["changed", "missing"] as const) {
			blocked = true;
			const executable = join(scratch.dir, `job-${change}`);
			writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
			const job = await host.create({ ...input(), runner: prepareJobCommand([executable], scratch.dir) }, owner);
			if (change === "changed") writeFileSync(executable, "#!/bin/sh\nexit 1\n");
			else unlinkSync(executable);
			const abort = new AbortController();
			const context = {
				job,
				executionId: "blocked-occurrence",
				signal: abort.signal,
				start: () => {
					throw new Error("unattested occurrence started");
				},
			};
			strictEqual((await runtime.admit({ job, phase: "run", signal: abort.signal })).status, "wait");
			strictEqual((await runtime.run(context)).outcome, "deferred");
			for (const phase of ["create", "resume"] as const)
				strictEqual((await runtime.admit({ job, phase, signal: abort.signal })).status, "denied");
			blocked = false;
			strictEqual((await runtime.admit({ job, phase: "run", signal: abort.signal })).status, "denied");
			strictEqual((await runtime.run(context)).errorClass, "permission");
			blocked = true;
			abort.abort();
			const canceled = await runtime.admit({ job, phase: "run", signal: abort.signal });
			strictEqual(canceled.status, "denied");
			match(canceled.reason, /cancelled before admission/);
		}
	});
	it("rejects unbounded or malformed timing and preserves explicit scope", async () => {
		const host = make();
		await rejects(host.create({ ...input(), intervalMs: 0 }, owner));
		await rejects(host.create({ ...input(), count: Number.NaN }, owner));
		const allowed = ["read"];
		const created = await host.create({ ...input(), constraints: { mode: "answer", allowedTools: allowed } }, owner);
		allowed.push("write");
		deepStrictEqual(created.spec.constraints?.allowedTools, ["read"]);
		match(created.specHash, /^[a-f0-9]{64}$/);
	});
});
