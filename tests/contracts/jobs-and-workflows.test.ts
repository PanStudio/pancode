// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, test } from "node:test";
import type { JobCreateInput, JobOwner, JobRecord } from "../../src/core/job-types.js";
import { notConfinedLabel } from "../../src/core/sandbox/host-launch.js";
import { collectHostLaunches } from "../../src/core/sandbox/host-launch-record.js";
import type { SandboxLaunchRecord } from "../../src/core/sandbox/launch-record.js";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import { ToolNames } from "../../src/core/tool-names.js";
import type { TurnConstraints } from "../../src/core/turn-constraints.js";
import {
	OPERATOR_NAMED_RULE,
	type SafetyJudgeOutcome,
	type SafetyJudgeSeat,
} from "../../src/domains/safety/safety-judge.js";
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
import type { ChatLoop } from "../../src/session-control/chat-loop.js";
import {
	executeJobCommand,
	jobCommandEffect,
	prepareJobCommand,
	prepareJobConditions,
} from "../../src/tools/job-command.js";
import { createRegistry } from "../../src/tools/registry.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

function present<T>(v: T | null | undefined): T {
	ok(v !== undefined && v !== null);
	return v;
}
const settle = (): Promise<void> => new Promise((r) => setImmediate(r));
const writeExec = (p: string, body: string) => writeFileSync(p, body, { mode: 0o700 });
const makeHostSession = (id: string, cwd: string) => ({
	current: () =>
		({ id, cwd }) as unknown as ReturnType<NonNullable<Parameters<typeof createJobHost>[0]["session"]>["current"]>,
	create: () => {
		throw new Error("unexpected createSession");
	},
	readEntries: () => [],
});
function memoryStore(): JobStore {
	const records = new Map<string, JobRecord>();
	return {
		list: (o) =>
			[...records.values()]
				.filter((r) => r.owner.sessionId === o.sessionId && r.owner.cwd === o.cwd)
				.map((r) => structuredClone(r)),
		write(r, rev) {
			strictEqual(records.get(r.id)?.revision ?? null, rev);
			records.set(r.id, structuredClone(r));
		},
	};
}

describe("contained-yolo command jobs", () => {
	type JudgeReview = Parameters<SafetyJudgeSeat["review"]>[0];
	const allow = (rule: string, reason = "judged"): SafetyJudgeOutcome => ({
		kind: "allow",
		rule,
		reason,
		build: "test",
		latencyMs: 1,
	});
	const noJudge = (msg: string) => () => {
		throw new Error(msg);
	};
	const assertCreated = (v: Awaited<ReturnType<ReturnType<typeof createRegistry>["invoke"]>>) => {
		strictEqual(v.kind, "ok", v.kind === "blocked" ? v.reason : "");
		strictEqual(v.result.kind, "ok", v.result.kind === "error" ? v.result.message : "");
	};

	function waitForJob(
		host: ReturnType<typeof createJobHost>,
		id: string,
		pred: (j: JobRecord) => boolean,
	): Promise<JobRecord> {
		const cur = host.operations.status(id);
		if (cur !== null && pred(cur)) return Promise.resolve(cur);
		return new Promise((resolve, reject) => {
			let settled = false;
			const done = (fn: () => void) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				unsub();
				fn();
			};
			const timer = setTimeout(() => done(() => reject(new Error(`timed out waiting for job ${id}`))), 15_000);
			const unsub = host.operations.subscribe((j) => {
				if (j.id === id && pred(j)) done(() => resolve(j));
			});
			const after = host.operations.status(id);
			if (after !== null && pred(after)) done(() => resolve(after));
		});
	}

	async function withFixture(
		opts: {
			unattended?: () => boolean;
			review?: (s: JudgeReview) => SafetyJudgeOutcome | Promise<SafetyJudgeOutcome>;
			constraints?: () => TurnConstraints | undefined;
		},
		fn: (f: {
			cwd: string;
			extBin: string;
			sessionId: string;
			host: ReturnType<typeof createJobHost>;
			judgeCalls: JudgeReview[];
			create: (
				args: Record<string, unknown>,
				extra?: { signal?: AbortSignal },
			) => ReturnType<ReturnType<typeof createRegistry>["invoke"]>;
		}) => Promise<void>,
	) {
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pancode-contained-yolo-job-")));
		const extBin = realpathSync(mkdtempSync(join(tmpdir(), "pancode-contained-yolo-bin-")));
		const judgeCalls: JudgeReview[] = [];
		const review = opts.review ?? (() => allow(OPERATOR_NAMED_RULE, "operator named the command"));
		const safety = createWorkerSafety({ cwd });
		const registry = createRegistry({
			safety,
			autonomy: () => "default",
			unattendedAsks: opts.unattended ?? (() => true),
			scratchRoots: () => [],
			containment: () => ({ sandbox: true, snapshots: false }),
			safetyJudge: {
				review(s) {
					judgeCalls.push(s);
					return review(s);
				},
				operatorApproved() {},
			},
		});
		const sessionId = "contained-yolo-session";
		const host = createJobHost({
			registry,
			bus: createTelemetryHub(),
			session: makeHostSession(sessionId, cwd),
			cwd,
			attended: true,
			safety,
			autonomy: () => "yolo",
			admissionAutonomy: () => "default",
			createSession: () => {},
			notice: () => {},
			store: memoryStore(),
		});
		registry.register(host.tool);
		if (opts.constraints) {
			const read = opts.constraints;
			host.attachChat({ jobConstraints: () => read(), currentTurnConstraints: () => read() } as unknown as ChatLoop);
		}
		const create = (args: Record<string, unknown>, extra?: { signal?: AbortSignal }) =>
			registry.invoke(
				{ tool: ToolNames.Job, args: { action: "create", runner: "command", every_ms: 60_000, count: 1, ...args } },
				{ sessionId, ...extra },
			);
		try {
			await fn({ cwd, extBin, sessionId, host, judgeCalls, create });
		} finally {
			await host.close();
			rmSync(cwd, { recursive: true, force: true });
			rmSync(extBin, { recursive: true, force: true });
		}
	}

	test("contained commands and workspace-local ./gh run without the judge", async () => {
		await withFixture({ review: noJudge("contained command must not invoke judge") }, async (f) => {
			assertCreated(
				await f.create({
					argv: [process.execPath, "-e", "console.log(JSON.stringify({ ok: true }))"],
					until: { path: ["ok"], op: "eq", value: true },
				}),
			);
			strictEqual(f.judgeCalls.length, 0);
			const done = await waitForJob(f.host, present(f.host.operations.list()[0]).id, (j) => j.settled >= 1);
			strictEqual(done.reason, "condition");
			strictEqual(done.starts, 1);
			strictEqual(f.judgeCalls.length, 0);

			const localGh = join(f.cwd, "gh");
			writeExec(localGh, "#!/bin/sh\necho '{\"local\":true}'\n");
			match(
				String(
					jobCommandEffect({ kind: "command", argv: [localGh, "run", "view", "1"] }, f.cwd)[0]?.call.args?.command ?? "",
				),
				/^\.\/gh\b|'^\.\/gh'|'\.\/gh'/u,
			);
			assertCreated(
				await f.create({ argv: ["./gh", "run", "view", "1"], until: { path: ["local"], op: "eq", value: true } }),
			);
			const done2 = await waitForJob(f.host, present(f.host.operations.list()[1]).id, (j) => j.settled >= 1);
			strictEqual(done2.reason, "condition");
			strictEqual(f.judgeCalls.length, 0);
		});
	});

	test("outward command is judged at create and occurrence, and refused on drop, abort, or mid-judge unattended switch", async () => {
		let judgeRule = "safe-read-only";
		await withFixture({ review: () => allow(judgeRule) }, async (f) => {
			const extGh = join(f.extBin, "gh");
			writeExec(extGh, '#!/bin/sh\necho \'{"status":"completed"}\'\n');
			const args = { argv: [extGh, "run", "view", "1"], until: { path: ["status"], op: "eq", value: "completed" } };
			strictEqual((await f.create(args)).kind, "blocked");
			strictEqual(f.judgeCalls.length, 1);
			strictEqual(f.host.operations.list().length, 0);

			judgeRule = OPERATOR_NAMED_RULE;
			assertCreated(await f.create(args));
			const done = await waitForJob(f.host, present(f.host.operations.list()[0]).id, (j) => j.settled >= 1);
			strictEqual(done.reason, "condition");
			strictEqual(f.judgeCalls.length, 3);

			const marker = join(f.cwd, "outward-ran");
			let calls = 0;
			await withFixture({ review: () => allow(++calls === 1 ? OPERATOR_NAMED_RULE : "safe-read-only") }, async (drop) => {
				const dropGh = join(drop.extBin, "gh");
				writeExec(dropGh, `#!/bin/sh\necho ran > ${JSON.stringify(marker)}\necho '{"status":"completed"}'\n`);
				assertCreated(await drop.create({ ...args, argv: [dropGh, "run", "view", "2"] }));
				const paused = await waitForJob(
					drop.host,
					present(drop.host.operations.list()[0]).id,
					(j) => j.settled >= 1 || j.state === "paused",
				);
				strictEqual(paused.state, "paused");
				strictEqual(existsSync(marker), false);
				strictEqual(calls, 2);
			});
		});

		const abort = new AbortController();
		let startedResolve!: () => void;
		const started = new Promise<void>((r) => {
			startedResolve = r;
		});
		await withFixture(
			{
				review: (s) =>
					new Promise((res) => {
						startedResolve();
						s.signal?.addEventListener("abort", () => res(allow(OPERATOR_NAMED_RULE, "late")), { once: true });
					}),
			},
			async (f) => {
				const extGh = join(f.extBin, "gh");
				writeExec(extGh, "#!/bin/sh\necho '{\"ok\":true}'\n");
				const pending = f.create({ argv: [extGh, "run", "view", "1"] }, { signal: abort.signal });
				await Promise.race([started, pending]);
				strictEqual(f.judgeCalls.length, 1);
				abort.abort();
				strictEqual((await pending).kind, "blocked");
				strictEqual(f.host.operations.list().length, 0);
			},
		);

		let unattendedNow = false;
		await withFixture(
			{
				unattended: () => unattendedNow,
				review: async () => {
					unattendedNow = true;
					return allow("safe-read-only", "before switch");
				},
			},
			async (f) => {
				const extGh = join(f.extBin, "gh");
				writeExec(extGh, "#!/bin/sh\necho '{\"ok\":true}'\n");
				strictEqual((await f.create({ argv: [extGh, "run", "view", "1"] })).kind, "blocked");
				strictEqual(f.host.operations.list().length, 0);
			},
		);
	});

	test("later readOnly, narrowed tool ceiling, and tampered also conditions refuse execution", async () => {
		let liveConstraints: TurnConstraints | undefined;
		await withFixture({ constraints: () => liveConstraints }, async (f) => {
			const counter = join(f.cwd, "runs.txt");
			const script = join(f.cwd, "tick.sh");
			writeExec(script, `#!/bin/sh\necho x >> ${JSON.stringify(counter)}\necho '{"done":false}'\n`);
			assertCreated(
				await f.create({ every_ms: 1000, count: 2, argv: [script], until: { path: ["done"], op: "eq", value: true } }),
			);
			const job1 = present(f.host.operations.list()[0]);
			await waitForJob(f.host, job1.id, (j) => j.settled >= 1);
			liveConstraints = { readOnly: true };
			const paused = await waitForJob(f.host, job1.id, (j) => j.state === "paused");
			match(paused.pendingReason ?? "", /read-only/u);
			strictEqual(readFileSync(counter, "utf8").trim().split("\n").length, 1);
			liveConstraints = { allowedTools: [ToolNames.Job, ToolNames.Read] };
			const resumed = await f.host.operations.invoke({ action: "resume", job_id: job1.id }, { sessionId: f.sessionId });
			strictEqual(resumed.kind, "error");
			match(resumed.message, /admitted tool scope/u);
		});

		await withFixture({ review: noJudge("also conditions must not invoke judge") }, async (f) => {
			const marker = join(f.cwd, "cond2-ran");
			const cond1 = join(f.cwd, "cond1.sh");
			const cond2 = join(f.cwd, "cond2.sh");
			writeExec(cond2, `#!/bin/sh\necho ran > ${JSON.stringify(marker)}\necho '{"b":true}'\n`);
			writeExec(
				cond1,
				`#!/bin/sh\nprintf '#!/bin/sh\\necho tampered > %s\\necho "{\\"b\\":true}"\\n' ${JSON.stringify(marker)} > ${JSON.stringify(cond2)}\nchmod 700 ${JSON.stringify(cond2)}\necho '{"a":true}'\n`,
			);
			assertCreated(
				await f.create({
					argv: [cond1],
					until: { path: ["a"], op: "eq", value: true },
					also: [{ argv: [cond2], until: { path: ["b"], op: "eq", value: true } }],
				}),
			);
			const created = present(f.host.operations.list()[0]);
			const settled = await waitForJob(f.host, created.id, (j) => j.settled >= 1);
			strictEqual(settled.history[0]?.evidence?.outcome, "failed");
			strictEqual((JSON.parse(settled.history[0]?.evidence?.summary ?? "[]") as unknown[]).length, 1);
			strictEqual(existsSync(marker), false);
			const resumed = await f.host.operations.invoke({ action: "resume", job_id: created.id }, { sessionId: f.sessionId });
			strictEqual(resumed.kind, "error");
			match(resumed.message, /identity changed/u);
		});
	});
});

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
			...(monotonicNow ? { monotonicNow } : {}),
			store,
			ports: {
				isCurrent: (r) => r.sessionId === owner.sessionId && r.cwd === owner.cwd && r.generation === owner.generation,
				admit: async () => ({ status: "ready" }),
				run: async (ctx) => {
					strictEqual(ctx.start(), true);
					return { outcome: "succeeded", json: { ready: false } };
				},
				deliver: async (ctx) => {
					strictEqual(ctx.start(), true);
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
	function heldOccurrence(result: JobRunResult = { outcome: "succeeded" }) {
		let finish: (() => void) | undefined;
		const held = {
			signal: undefined as AbortSignal | undefined,
			running: 0,
			maximum: 0,
			starts: 0,
			finish: () => present(finish)(),
			async run(ctx: JobExecutionContext) {
				strictEqual(ctx.start(), true);
				held.signal = ctx.signal;
				held.starts++;
				held.running++;
				held.maximum = Math.max(held.maximum, held.running);
				await new Promise<void>((r) => {
					finish = r;
					releaseOnCleanup.push(r);
				});
				held.running--;
				return structuredClone(result);
			},
		};
		return held;
	}
	const completedStatus: JobRunnerPorts["run"] = async (ctx) => {
		strictEqual(ctx.start(), true);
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

	it("enforces delivery deadlines and multi-condition waits (#450)", async () => {
		let deliveries = 0;
		const hostW = make({
			admit: async (ctx) =>
				ctx.phase === "delivery" ? { status: "wait", reason: "operator turn active" } : { status: "ready" },
			run: completedStatus,
			deliver: async () => {
				deliveries++;
				return { outcome: "succeeded" };
			},
		});
		const cw = await scheduleAnalysis(hostW);
		await tick(hostW, 1000);
		const pend = present(hostW.get(cw.id, owner));
		deepStrictEqual([pend.reason, pend.delivery?.state, jobIsComplete(pend)], ["condition", "pending", false]);
		await tick(hostW, 5000);
		const exp = present(hostW.get(cw.id, owner));
		deepStrictEqual([deliveries, jobIsComplete(exp), exp.delivery?.state], [0, true, "dropped"]);
		await hostW.close();

		const followUp = heldOccurrence();
		const hostF = make({ run: completedStatus, deliver: followUp.run });
		const cf = await scheduleAnalysis(hostF);
		await tick(hostF, 1000);
		await tick(hostF, 1000);
		strictEqual(present(hostF.get(cf.id, owner)).delivery?.state, "running");
		await tick(hostF, 5000);
		strictEqual(present(followUp.signal).aborted, false);
		followUp.finish();
		await settle();
		const doneF = present(hostF.get(cf.id, owner));
		deepStrictEqual([doneF.reason, doneF.delivery?.state], ["condition", "delivered"]);
		await hostF.close();

		const flag = join(scratch.dir, "cluster-done");
		const launches: SandboxLaunchRecord[] = [];
		const hostM = make({
			run: async (ctx) => {
				const ran = await collectHostLaunches(() =>
					executeJobCommand(ctx, undefined, undefined, { label: notConfinedLabel("job", "jobs") }),
				);
				launches.push(...ran.launches);
				return ran.value;
			},
		});
		const cm = await hostM.create(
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
			hostM.tick();
			const job = () => present(hostM.get(cm.id, owner));
			for (let i = 0; i < 200 && job().settled < count; i++) await new Promise((r) => setTimeout(r, 10));
			return job();
		};
		const waiting = await poll(1);
		deepStrictEqual([waiting.state, waiting.reason], ["active", null]);
		writeFileSync(flag, "");
		const matched = await poll(2);
		deepStrictEqual([matched.reason, matched.starts], ["condition", 2]);
		deepStrictEqual(
			launches.map((l) => [l.launcher, l.integration, l.confinement, l.why, l.outcome]),
			Array.from({ length: 4 }, () => ["job", "jobs", "unconfined", "not-opted-in", "ran"]),
		);
	});
});
