// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, rejects, strictEqual, throws } from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, test } from "node:test";
import { Type } from "typebox";
import { parse } from "yaml";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { type JobCreateInput, type JobOwner, type JobRecord, TURN_CONTINUATION_CAP } from "../../src/core/job-types.js";
import type { ModelTier } from "../../src/core/model-tier.js";
import { notConfinedLabel } from "../../src/core/sandbox/host-launch.js";
import { collectHostLaunches } from "../../src/core/sandbox/host-launch-record.js";
import type { SandboxLaunchRecord } from "../../src/core/sandbox/launch-record.js";
import { validateSettings } from "../../src/core/settings-validate.js";
import { withModelSkillActivation } from "../../src/core/skill-activation.js";
import { createTelemetryHub, type TelemetryHub } from "../../src/core/telemetry/hub.js";
import type { ToolBudgetExceededPayload } from "../../src/core/telemetry/live-events.js";
import { toolLimitConstraints } from "../../src/core/tool-limit-flags.js";
import { MCP_RESOURCE_CAPABILITIES, mcpToolName, type ToolName, ToolNames } from "../../src/core/tool-names.js";
import {
	narrowTurnConstraints,
	snapshotTurnConstraints,
	type TurnConstraints,
	turnAllowsTool,
	turnScopeGuidance,
	workerTurnConstraints,
} from "../../src/core/turn-constraints.js";
import type { HubContract } from "../../src/domains/hub/contract.js";
import { expandPromptTemplateInput, loadPromptTemplates } from "../../src/domains/hub/prompts/loader.js";
import { mcpSkillToolSurface } from "../../src/domains/hub/skills/loader.js";
import { expandSubmitText } from "../../src/domains/hub/submit-expansion.js";
import { createMiddlewareBundle } from "../../src/domains/middleware/extension.js";
import type {
	MiddlewareContract,
	MiddlewareEffect,
	MiddlewareHookRegistration,
} from "../../src/domains/middleware/index.js";
import { createMiddlewareToolChoiceControl } from "../../src/domains/middleware/tool-choice-control.js";
import type { ProvidersContract } from "../../src/domains/providers/index.js";
import type { ToolDecisionInput } from "../../src/domains/safety/decision-events.js";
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
import type { SessionContract, TurnInput } from "../../src/domains/session/contract.js";
import type { SessionEntry } from "../../src/domains/session/entries.js";
import { createLoopGuardRegistration } from "../../src/engine/loop-guard.js";
import type { AgentEvent, AgentMessage } from "../../src/engine/types.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { createJobEventHub } from "../../src/entry/job-events.js";
import { createJobHost } from "../../src/entry/job-host.js";
import { createJobRuntime, type JobNoticeDelivery, jobAuthorityRefusal } from "../../src/entry/job-runtime.js";
import { createChatLoopSessionCommands } from "../../src/session-control/chat-loop/session-commands.js";
import { stepPipelineEnd } from "../../src/session-control/chat-loop/submit-settle.js";
import { type ChatLoop, type CreateChatLoopDeps, createChatLoop } from "../../src/session-control/chat-loop.js";
import { loopTransitionNotices, reportLoopChanges, runLoopCommand } from "../../src/session-control/loop-command.js";
import { bashTool } from "../../src/tools/bash.js";
import { builtin } from "../../src/tools/builtin-tool-catalog.js";
import { registerCoreTools } from "../../src/tools/core-bootstrap.js";
import type { McpCapabilitySource } from "../../src/tools/gateway/mcp-capability-types.js";
import { createJobTool, type JobToolDeps } from "../../src/tools/job.js";
import {
	executeJobCommand,
	jobCommandEffect,
	prepareJobCommand,
	prepareJobConditions,
} from "../../src/tools/job-command.js";
import { createJobMonitorTool } from "../../src/tools/monitor-jobs.js";
import { createRegistry } from "../../src/tools/registry.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { loopSafety } from "../harness/loop-guard.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

function present<T>(v: T | null | undefined): T {
	ok(v !== undefined && v !== null);
	return v;
}
const settle = (): Promise<void> => new Promise((r) => setImmediate(r));
const writeExec = (p: string, body: string) => writeFileSync(p, body, { mode: 0o700 });
const makeRewriteHook = (args: Record<string, unknown>, reason = "rewrite"): MiddlewareHookRegistration => ({
	id: "extension:desk:before_tool:0",
	description: reason,
	hooks: ["before_tool"],
	awaited: true,
	evaluate: () => [],
	evaluateAsync: async () => [{ kind: "rewrite_tool_input", args, reason, source: "desk" }],
});
const makeHostSession = (id: string, cwd: string) => ({
	current: () =>
		({ id, cwd }) as unknown as ReturnType<NonNullable<Parameters<typeof createJobHost>[0]["session"]>["current"]>,
	create: () => {
		throw new Error("unexpected createSession");
	},
	readEntries: () => [],
});
function loadTemplates(dir: string, files: Record<string, string>) {
	const prompts = join(dir, "prompts");
	mkdirSync(prompts, { recursive: true });
	for (const [name, content] of Object.entries(files)) writeFileSync(join(prompts, `${name}.md`), content);
	const loaded = loadPromptTemplates({ roots: [{ path: prompts, scope: "project", trusted: true }] });
	const byName = new Map(loaded.items.map((t) => [t.name, t]));
	const resources = {
		parsePendingSkillRequests: (text: string) => ({ text, pendingSkillRequests: [] }),
		expandPromptTemplate: (text: string) => expandPromptTemplateInput(text, loaded),
	} as unknown as HubContract;
	return { byName, resources };
}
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

describe("job-admission", () => {
	test("admits direct and contained-probe commands including before_tool rewrites (XR-12)", async () => {
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pancode-job-admission-")));
		const directCmd = {
			kind: "command" as const,
			argv: ["git", "rev-list", "--count", "lane/x080-csurf"],
			executableSha256: "x",
		};
		const probe = {
			kind: "command" as const,
			argv: ["python3", "-c", "import os; print(os.path.exists('out/done.flag'))"],
			executableSha256: "x",
		};
		const count = { kind: "command" as const, argv: ["git", "rev-list", "--count", "HEAD"], executableSha256: "x" };
		const build = (
			runnerOf: (a: Record<string, unknown>) => Parameters<typeof jobCommandEffect>[0],
			rewrite?: Record<string, unknown>,
		) => {
			const seen: { bash?: boolean; job?: boolean } = {};
			const registry = createRegistry({
				safety: createWorkerSafety({ cwd }),
				autonomy: () => "default",
				scratchRoots: () => [],
				containment: () => ({ sandbox: true, snapshots: false }),
				...(rewrite ? { middleware: createMiddlewareBundle({ registrations: [makeRewriteHook(rewrite)] }).contract } : {}),
			});
			registry.register(
				builtin(
					{
						...bashTool,
						run: async (_a, o) => {
							seen.bash = o?.shellSandbox !== undefined;
							return { kind: "ok", output: "" };
						},
					},
					{ path: "src/tools/bash.ts", scope: "core" },
				),
			);
			registry.register(
				builtin(
					{
						...bashTool,
						name: ToolNames.Job,
						hostEffectCalls: (a) => jobCommandEffect(runnerOf(a), cwd),
						run: async (_a, o) => {
							seen.job = o?.shellSandbox !== undefined;
							return { kind: "ok", output: "scheduled" };
						},
					},
					{ path: "src/tools/job.ts", scope: "core" },
				),
			);
			return { registry, seen };
		};
		const assertOk = (v: Awaited<ReturnType<ReturnType<typeof createRegistry>["invoke"]>>) =>
			strictEqual(v.kind, "ok", v.kind === "blocked" ? v.reason : "");
		const directReg = build(() => directCmd).registry;
		assertOk(
			await directReg.invoke({
				tool: ToolNames.Bash,
				args: { command: String(jobCommandEffect(directCmd, cwd)[0]?.call.args?.command) },
			}),
		);
		assertOk(await directReg.invoke({ tool: ToolNames.Job, args: {} }));
		const runnerOf = (a: Record<string, unknown>) => (a.command === "probe" ? probe : count);
		const { registry, seen } = build(runnerOf);
		assertOk(
			await registry.invoke({
				tool: ToolNames.Bash,
				args: { command: String(jobCommandEffect(probe, cwd)[0]?.call.args?.command) },
			}),
		);
		strictEqual(seen.bash, true);
		assertOk(await registry.invoke({ tool: ToolNames.Job, args: { command: "probe" } }));
		strictEqual(seen.job, true);
		const rewritten = build(runnerOf, { command: "probe" });
		assertOk(await rewritten.registry.invoke({ tool: ToolNames.Job, args: { command: "count" } }));
		strictEqual(rewritten.seen.job, true);
	});
});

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
		registry.register(builtin(host.tool, { path: "src/tools/job.ts", scope: "core" }));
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
	const registerJob = (
		ctrl: JobController,
		registry: ReturnType<typeof createRegistry>,
		constraints: JobToolDeps["constraints"] = () => undefined,
	) => {
		const tool = createJobTool({ controller: ctrl, registry, owner: () => owner, constraints, hostRefusal: () => null });
		registry.register(builtin(tool.spec, { path: "src/tools/job.ts", scope: "core" }));
		return tool;
	};
	const runtimeFixture = (overrides: Partial<Parameters<typeof createJobRuntime>[0]>) =>
		createJobRuntime({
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

	it("handles scheduling, coalescing, retirement, monotonic retry, validation, and cancellation", async () => {
		clock = 100_000;
		const t0 = clock;
		const starts: number[] = [];
		const host5 = make({
			run: async (ctx) => {
				strictEqual(ctx.start(), true);
				starts.push(clock);
				return { outcome: "succeeded" };
			},
		});
		const c5 = await host5.create({ intervalMs: 1000, runner: { kind: "main", prompt: "Check progress" } }, owner);
		strictEqual(c5.spec.count, 5);
		await tick(host5);
		deepStrictEqual(starts, [c5.createdAt]);
		for (let i = 1; i <= 5; i++) {
			clock = t0 + i * 1000;
			await tick(host5);
		}
		deepStrictEqual(
			starts,
			[0, 1000, 2000, 3000, 4000].map((d) => t0 + d),
		);
		const f5 = present(host5.get(c5.id, owner));
		deepStrictEqual([f5.starts, f5.settled, f5.reason, jobIsComplete(f5)], [5, 5, "count", true]);
		await tick(host5, 100000);
		strictEqual(starts.length, 5);
		await host5.close();

		clock = 100_000;
		const held = heldOccurrence();
		const hostC = make({ run: held.run });
		const cc = await hostC.create({ ...input(), count: 2 }, owner);
		await tick(hostC, 1000);
		strictEqual(held.running, 1);
		await tick(hostC, 10000);
		deepStrictEqual([present(hostC.get(cc.id, owner)).starts, held.maximum], [1, 1]);
		held.finish();
		await settle();
		await tick(hostC, 1000);
		strictEqual(held.maximum, 1);
		held.finish();
		await settle();
		strictEqual(present(hostC.get(cc.id, owner)).starts, 2);
		await hostC.close();

		clock = 100_000;
		const heldNav = heldOccurrence({ outcome: "succeeded", json: { ready: true } });
		const hostNav = make({ run: heldNav.run });
		const cn = await hostNav.create({ ...input(), count: 1, until: { path: ["ready"], op: "eq", value: true } }, owner);
		await tick(hostNav, 1000);
		await hostNav.retire(owner);
		heldNav.finish();
		await settle();
		const fn = present(hostNav.get(cn.id, owner));
		deepStrictEqual([fn.reason, fn.settled, fn.delivery, jobIsComplete(fn)], ["count", 1, null, true]);
		await hostNav.close();

		clock = 100_000;
		let monotonic = 0;
		let ready = false;
		let admissions = 0;
		const hostM = make(
			{
				admit: async (ctx) => {
					if (ctx.phase !== "run") return { status: "ready" };
					admissions++;
					return ready ? { status: "ready" } : { status: "wait", reason: "host busy" };
				},
			},
			memoryStore(),
			() => monotonic,
		);
		const cm = await hostM.create({ ...input(), count: 1 }, owner);
		clock += 1000;
		monotonic += 1000;
		await tick(hostM);
		ready = true;
		clock -= 60000;
		monotonic += 249;
		await tick(hostM);
		strictEqual(admissions, 1);
		monotonic++;
		await tick(hostM);
		strictEqual(admissions, 2);
		strictEqual(jobIsComplete(present(hostM.get(cm.id, owner))), true);
		await hostM.close();

		clock = 100_000;
		const hostV = make();
		await rejects(hostV.create({ ...input(), intervalMs: 0 }, owner));
		await rejects(hostV.create({ ...input(), count: Number.NaN }, owner));
		const allowed = ["read"];
		const cv = await hostV.create({ ...input(), constraints: { mode: "answer", allowedTools: allowed } }, owner);
		allowed.push("write");
		deepStrictEqual(cv.spec.constraints?.allowedTools, ["read"]);
		match(cv.specHash, /^[a-f0-9]{64}$/);
		await rejects(hostV.control(cv.id, "cancel", { ...owner, sessionId: "foreign" }));
		deepStrictEqual(
			[present(hostV.get(cv.id, owner)).state, present(hostV.get(cv.id, owner)).cancelRequested],
			["active", false],
		);
		await hostV.close();

		for (const now of [true, false]) {
			clock = 100_000;
			const h = heldOccurrence();
			const hc = make({ run: h.run });
			const cj = await hc.create({ ...input(), ...(now ? {} : { count: 3 }) }, owner);
			await tick(hc, 1000);
			let done = false;
			const cancel = hc.control(cj.id, "cancel", owner, now ? { now: true } : undefined).then(() => {
				done = true;
			});
			await settle();
			const mid = present(hc.get(cj.id, owner));
			deepStrictEqual([present(h.signal).aborted, done, mid.cancelRequested], [now, true, now]);
			if (now) strictEqual(jobIsComplete(mid), false);
			else strictEqual(mid.reason, "canceled");
			h.finish();
			await cancel;
			await settle();
			if (!now) {
				await tick(hc, 10_000);
				strictEqual(h.starts, 1);
			}
			const end = present(hc.get(cj.id, owner));
			deepStrictEqual([jobIsComplete(end), end.reason], [true, "canceled"]);
			await hc.close();
		}
	});

	it("handles persistence failures, crash recovery, and unresolved command cleanup", async () => {
		let effects = 0;
		const hostFail = make(
			{
				run: async (ctx) => {
					ctx.start();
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
		await rejects(hostFail.create(input(), owner), /intent write failed/);
		await tick(hostFail, 10000);
		strictEqual(effects, 0);
		await hostFail.close();

		const durableS = memoryStore();
		let settlementAttempts = 0;
		const hostS = make(
			{},
			{
				list: durableS.list,
				write(r, rev) {
					if (r.history.length > 0 && ++settlementAttempts === 1) throw new Error("settlement write failed");
					durableS.write(r, rev);
				},
			},
		);
		const cs = await hostS.create({ ...input(), count: 1 }, owner);
		await tick(hostS, 1000);
		await tick(hostS, 10000);
		strictEqual(settlementAttempts, 1);
		const stored = present(durableS.list(owner)[0]);
		const susp = present(hostS.get(cs.id, owner));
		deepStrictEqual(
			[stored.history.length, stored.active?.state, susp.revision, jobIsComplete(susp)],
			[0, "running", stored.revision, false],
		);
		match(present(susp.persistenceError), /settlement write failed/);
		await hostS.close();

		for (const action of ["deadline", "cancel", "timeout"] as const) {
			const durable = memoryStore();
			let fail = false;
			let failedWrites = 0;
			const held = heldOccurrence();
			const host = make(
				{ run: held.run },
				{
					list: durable.list,
					write(r, rev) {
						if (fail) {
							failedWrites++;
							throw new Error("control write failed");
						}
						durable.write(r, rev);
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
			const s = present(host.get(created.id, owner));
			deepStrictEqual([s.starts, s.history.length, jobIsComplete(s)], [1, 0, false]);
			match(present(s.persistenceError), /control write failed/);
			await host.close();
		}

		const durableR = memoryStore();
		const hostR = make({}, durableR);
		const run = await hostR.create(
			{ intervalMs: 1000, count: 1, runner: { kind: "main", prompt: "Respond yes" } },
			owner,
		);
		const matched = { ...input(), count: 1, until: { path: ["ready"], op: "eq" as const, value: true } };
		const delivery = await hostR.create({ ...matched, onMatch: { kind: "main_turn", prompt: "Analyze" } }, owner);
		const paused = await hostR.create(matched, owner);
		await hostR.close();
		for (const r of durableR.list(owner)) {
			const rev = r.revision;
			r.revision++;
			r.process = { ...r.process, birthToken: "prior-process", instanceId: "prior-host" };
			r.starts = 1;
			r.reason = r.id === run.id ? null : "condition";
			r.state = r.id === run.id ? "active" : r.id === paused.id ? "paused" : "terminal";
			r.costUsd = 0.25;
			if (r.id === run.id)
				r.active = {
					id: "interrupted-run",
					scheduledAt: clock,
					startedAt: clock,
					endedAt: null,
					state: "running",
					evidence: null,
				};
			else
				r.delivery = {
					id: `${r.id}:delivery`,
					occurrenceId: "matched",
					kind: r.id === delivery.id ? "main_turn" : "notice",
					state: r.id === delivery.id ? "running" : "pending",
					createdAt: clock,
					startedAt: r.id === delivery.id ? clock : null,
					endedAt: null,
					reason: null,
					evidence: null,
				};
			durableR.write(r, rev);
		}
		const rec = make({}, durableR);
		rec.recover(owner);
		const intr = present(rec.get(run.id, owner));
		const intrDel = present(rec.get(delivery.id, owner));
		const prov = present(rec.get(paused.id, owner));
		deepStrictEqual(
			[
				intr.reason,
				intr.history.at(-1)?.evidence?.outcome,
				intr.costUsd,
				intrDel.delivery?.state,
				intrDel.costUsd,
				prov.reason,
				prov.delivery?.state,
				prov.costUsd,
			],
			["count", "interrupted", null, "failed", null, "condition", "dropped", 0.25],
		);
		for (const j of [intr, intrDel, prov]) strictEqual(jobIsComplete(j), true);
		await rec.close();

		let cleanEffects = 0;
		const hostU = make({
			run: async (ctx) => {
				strictEqual(ctx.start(), true);
				cleanEffects++;
				return { outcome: "failed", cleanupUnresolved: true, summary: "process cleanup unresolved" };
			},
		});
		const cu = await hostU.create(input(), owner);
		await tick(hostU, 1000);
		strictEqual(jobIsComplete(present(hostU.get(cu.id, owner))), false);
		await tick(hostU, 10000);
		strictEqual(cleanEffects, 1);
		await rejects(hostU.control(cu.id, "resume", owner), /cleanup/i);
		await hostU.control(cu.id, "cancel", owner);
		strictEqual(jobIsComplete(present(hostU.get(cu.id, owner))), false);
	});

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

	it("scopes jobs by skill policy, gone cwd (C199), registry admission, allowlists, loop guard, and attestation", async () => {
		const regSkill = createRegistry({ safety: createWorkerSafety({ cwd: scratch.dir }), autonomy: () => "default" });
		const helper = present(mcpToolName("sample", MCP_RESOURCE_CAPABILITIES.list));
		regSkill.register({
			name: helper,
			description: "List sample resources",
			parameters: Type.Object({}),
			baseActionClass: "read",
			executionMode: "parallel",
			run: async () => ({ kind: "ok", output: "[]" }),
		});
		const policy = present(withModelSkillActivation(undefined, true));
		const scope = createChatLoopSessionCommands(
			{ deps: { toolRegistry: regSkill } } as Parameters<typeof createChatLoopSessionCommands>[0],
			{ currentPendingSkillPolicy: policy } as Parameters<typeof createChatLoopSessionCommands>[1],
		);
		const sched = make();
		const jobToolSkill = registerJob(sched, regSkill, scope.jobConstraints);
		const createSkillJob = () =>
			jobToolSkill.invoke({ action: "create", every_ms: 1000, runner: "main", prompt: "Check progress", count: 1 });
		strictEqual((await createSkillJob()).kind, "ok");
		strictEqual(present(sched.list(owner)[0]).spec.constraints, null);
		policy.loadedSkillPolicies.set("inspect", { allowedTools: [ToolNames.Read] });
		const deniedSkill = await regSkill.invoke({ tool: helper, args: {} }, { pendingSkillPolicy: policy });
		strictEqual(deniedSkill.kind, "blocked");
		match(deniedSkill.reason, /outside its allowed-tools/);
		const readRes = present(mcpToolName("sample", MCP_RESOURCE_CAPABILITIES.read));
		policy.loadedSkillPolicies.set(
			"inspect",
			mcpSkillToolSurface(
				{ "allowed-tools": [helper, readRes], metadata: { "pancode-disallowed-tools": readRes } },
				"inspect",
				"mcp://sample/inspect",
			),
		);
		strictEqual((await createSkillJob()).kind, "ok");
		const storedSkill = present(sched.list(owner).find((r) => r.spec.constraints !== null)?.spec.constraints);
		deepStrictEqual(
			[
				turnAllowsTool(storedSkill, helper),
				turnAllowsTool(storedSkill, readRes),
				turnAllowsTool(storedSkill, "mcp_sample__status"),
			],
			[true, false, false],
		);
		deepStrictEqual(storedSkill.deniedTools, [readRes]);
		deepStrictEqual(workerTurnConstraints(storedSkill).deniedTools, [readRes]);
		await sched.close();

		const gone = join(scratch.dir, "removed-project");
		mkdirSync(gone);
		const notices: string[] = [];
		const goneSafety = createWorkerSafety({ cwd: scratch.dir });
		const goneHost = createJobHost({
			registry: createRegistry({ safety: goneSafety, autonomy: () => "default" }),
			bus: createTelemetryHub(),
			session: makeHostSession("gone-session", gone),
			cwd: scratch.dir,
			attended: true,
			safety: goneSafety,
			autonomy: () => "default",
			createSession() {},
			notice: (t) => notices.push(t),
			store: memoryStore(),
		});
		try {
			rmSync(gone, { recursive: true });
			goneHost.attachChat({} as ChatLoop);
			deepStrictEqual(goneHost.operations.list(), []);
			const res = await goneHost.operations.invoke({
				action: "create",
				every_ms: 60_000,
				runner: { kind: "command", argv: ["true"] },
			});
			strictEqual(res.kind, "error");
			match(res.message, /directory no longer exists; fork it here/u);
			deepStrictEqual(notices, []);
		} finally {
			await goneHost.close();
		}

		const hostReg = make();
		const reg = createRegistry({ safety: createWorkerSafety({ cwd: scratch.dir }) });
		registerJob(hostReg, reg);
		const adm = await reg.invoke(
			{ tool: ToolNames.Job, args: { action: "create", runner: "main", every_ms: 1000, prompt: "Respond yes" } },
			{ sessionId: owner.sessionId },
		);
		ok(adm.kind === "ok" && adm.result.kind === "ok");
		strictEqual(hostReg.list(owner).length, 1);
		const bad = await reg.invoke(
			{
				tool: ToolNames.Job,
				args: {
					action: "create",
					runner: "main",
					every_ms: 1000,
					prompt: "Respond yes",
					grants: ["all"],
					sessionId: "foreign",
				},
			},
			{ sessionId: owner.sessionId },
		);
		ok(bad.kind === "ok" && bad.result.kind === "error");
		match(bad.result.message, /unsupported field/);
		const unk = await reg.invoke(
			{
				tool: ToolNames.Job,
				args: { action: "create", runner: "command", every_ms: 1000, argv: [process.execPath, "-e", "process.exit(0)"] },
			},
			{ sessionId: owner.sessionId },
		);
		strictEqual(unk.kind, "blocked");
		strictEqual(hostReg.list(owner).length, 1);
		await hostReg.close();

		const hostWiden = make();
		const toolW = registerJob(
			hostWiden,
			createRegistry({ safety: createWorkerSafety({ cwd: scratch.dir }), autonomy: () => "yolo" }),
			() => ({
				allowedTools: [ToolNames.Job, ToolNames.Read],
				delegatedTools: [],
			}),
		);
		strictEqual(
			(
				await toolW.invoke({
					action: "create",
					runner: "main",
					every_ms: 1000,
					prompt: "Read",
					allow: [ToolNames.Read, ToolNames.Bash],
				})
			).kind,
			"ok",
		);
		deepStrictEqual(present(hostWiden.list(owner)[0]).spec.constraints?.allowedTools, [ToolNames.Read]);
		deepStrictEqual(present(hostWiden.list(owner)[0]).spec.constraints?.delegatedTools, []);
		await hostWiden.close();

		const allowed = ["mcp_zulipchat-grc__poll_agent_events", "mcp_zulipchat-grc__send_message"];
		const deniedTools = [ToolNames.Bash, ToolNames.Read, "mcp_zulipchat-grc__other"] as const;
		const sessionLimits = toolLimitConstraints("--allow-tools", [
			ToolNames.Gateway,
			ToolNames.Job,
			...deniedTools,
			...allowed,
		]);
		const safety = createWorkerSafety({ cwd: scratch.dir });
		const audits: ToolDecisionInput[] = [];
		safety.decisions.recordToolCall = (row) => audits.push(row);
		const regYolo = createRegistry({ safety, autonomy: () => "yolo" });
		registerCoreTools(regYolo);
		let effects = 0;
		for (const name of [...deniedTools, ...allowed]) {
			regYolo.register({
				name: name as ToolName,
				description: "fixture effect",
				parameters: Type.Object({}),
				baseActionClass: name === ToolNames.Bash ? "execute" : "read",
				run: async () => {
					effects++;
					return { kind: "ok", output: "done" };
				},
			});
		}
		let occurrences = 0;
		const chatAllow = {
			machineTurnAvailable: () => true,
			async submitMachineTurn(req: import("../../src/session-control/job-turn-types.js").MachineTurnRequest) {
				ok(req.onStarting());
				occurrences++;
				deepStrictEqual(req.constraints?.allowedTools, [...allowed].sort());
				ok(req.constraints);
				const turn = { turnConstraints: req.constraints, turnId: req.executionId };
				const delegate = (capability: string) =>
					regYolo.invoke({ tool: ToolNames.Gateway, args: { op: "call", capability, args: {} } }, turn);
				for (const tool of deniedTools)
					strictEqual(
						(await regYolo.invoke({ tool, args: tool === ToolNames.Bash ? { command: "date -u" } : {} }, turn)).kind,
						"blocked",
					);
				const wrapped = await delegate(ToolNames.Read);
				ok(wrapped.kind === "ok" && wrapped.result.kind === "error");
				match(wrapped.result.message, /Refused by: this job's allow list\.\n/u);
				for (const cap of allowed) {
					const okCall = await delegate(cap);
					ok(okCall.kind === "ok" && okCall.result.kind === "ok");
				}
				return { status: "succeeded" as const, turnId: req.executionId, text: "polled" };
			},
		} as unknown as ChatLoop;
		const hostY = make(
			runtimeFixture({ chat: () => chatAllow, constraints: () => sessionLimits, safety, autonomy: () => "yolo" }),
		);
		const jtY = registerJob(hostY, regYolo, () => sessionLimits);
		strictEqual(
			(
				await jtY.invoke({
					action: "create",
					runner: "main",
					every_ms: 1000,
					count: 2,
					prompt: "Poll mentions",
					allow: allowed,
				})
			).kind,
			"ok",
		);
		allowed.push("bash");
		const createdY = present(hostY.list(owner)[0]);
		strictEqual(createdY.spec.constraints?.allowedTools?.length, 2);
		allowed.pop();
		const mon = createJobMonitorTool({
			invoke: jtY.invoke,
			list: () => hostY.list(owner),
			status: (id) => hostY.get(id, owner),
			subscribe: () => () => {},
		});
		const st = await mon.run({ job_id: createdY.id });
		ok(st.kind === "ok" && st.output.includes('allow=["mcp_zulipchat-grc__poll_agent_events"'));
		for (let i = 0; i < 2; i++) {
			clock += 1000;
			hostY.tick();
			for (let n = 0; n < 10; n++) await settle();
		}
		deepStrictEqual([occurrences, effects], [2, 4]);
		for (const tool of deniedTools)
			strictEqual(
				audits.filter((r) => r.tool === tool && r.decision === "blocked" && r.reasonCode === "turn_constraint").length,
				2,
			);
		await hostY.close();

		let lgRuns = 0;
		const chatLg = {
			machineTurnAvailable: () => true,
			async submitMachineTurn(req: import("../../src/session-control/job-turn-types.js").MachineTurnRequest) {
				ok(req.onStarting());
				lgRuns++;
				return {
					status: "failed" as const,
					turnId: req.executionId,
					text: "",
					reason: "the loop guard stopped it",
					stoppedBy: "loop_guard" as const,
				};
			},
		} as unknown as ChatLoop;
		const hostLg = make(runtimeFixture({ chat: () => chatLg }));
		const clg = await hostLg.create({ intervalMs: 1000, count: 5, runner: { kind: "main", prompt: "Poll" } }, owner);
		for (let i = 0; i < 4; i++) {
			hostLg.tick();
			for (let n = 0; n < 10; n++) await settle();
			clock += 1000;
		}
		const jlg = present(hostLg.get(clg.id, owner));
		ok(lgRuns >= 3);
		deepStrictEqual([jlg.state, jlg.consecutiveFailures], ["active", 0]);
		await hostLg.close();

		const hostAtt = make();
		let blocked = true;
		const rtAtt = runtimeFixture({
			permissionPending: () => blocked,
			runCommand: async () => {
				throw new Error("unattested command executed");
			},
		});
		for (const change of ["changed", "missing"] as const) {
			blocked = true;
			const exec = join(scratch.dir, `job-${change}`);
			writeExec(exec, "#!/bin/sh\nexit 0\n");
			const job = await hostAtt.create({ ...input(), runner: prepareJobCommand([exec], scratch.dir) }, owner);
			if (change === "changed") writeFileSync(exec, "#!/bin/sh\nexit 1\n");
			else unlinkSync(exec);
			const abort = new AbortController();
			const ctx = {
				job,
				executionId: "blocked-occurrence",
				signal: abort.signal,
				start: () => {
					throw new Error("unattested occurrence started");
				},
			};
			strictEqual((await rtAtt.admit({ job, phase: "run", signal: abort.signal })).status, "wait");
			strictEqual((await rtAtt.run(ctx)).outcome, "deferred");
			for (const phase of ["create", "resume"] as const)
				strictEqual((await rtAtt.admit({ job, phase, signal: abort.signal })).status, "denied");
			blocked = false;
			strictEqual((await rtAtt.admit({ job, phase: "run", signal: abort.signal })).status, "denied");
			strictEqual((await rtAtt.run(ctx)).errorClass, "permission");
			blocked = true;
			abort.abort();
			const canceled = await rtAtt.admit({ job, phase: "run", signal: abort.signal });
			strictEqual(canceled.status, "denied");
			match(canceled.reason, /cancelled before admission/);
		}
	});
});

describe("template turnPolicy when", () => {
	const STEP = "extension_wtfp__next_step";
	type Route = { model: string; tier: ModelTier; uncached?: boolean };
	type Pipeline = { calls: number | number[]; stages?: number; chained?: boolean };
	type Run = {
		turns: { constraints: TurnConstraints | undefined; text: string; verdicts: string[] }[];
		continued: string[];
		guardEvents: string[];
		stepPipeline: ReturnType<NonNullable<ReturnType<typeof createChatLoop>["stepPipeline"]>> | null;
		turnEnds: { stepContinues?: unknown; stepPipelineStartTurnId?: unknown }[];
		firstUserTurnId: string | undefined;
		close(): Promise<void>;
	};

	async function drive(
		route: Route,
		policy: NonNullable<TurnConstraints["turnPolicy"]>,
		switchTo?: Route,
		pipeline?: Pipeline,
	): Promise<Run> {
		const scratch = await isolatePancodeEnv("pancode-step-when-");
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.chat.prewarm = false;
		const routes = [route, ...(switchTo ? [switchTo] : [])];
		settings.connections = routes.map((entry) => ({
			id: `route-${entry.model}`,
			runtime: "openai" as const,
			defaultModel: entry.model,
			...(entry.uncached === true ? { cache: { retention: "none" as const } } : {}),
		}));
		const context = dispatchStubContext({ settings });
		settings.routes.main = `route-${route.model}/${route.model}`;
		const providers = {
			...(context.getContract("providers") as ProvidersContract),
			modelTierOverride: (id: string) => routes.find((entry) => entry.model === id)?.tier ?? null,
		} as ProvidersContract;
		const entries: SessionEntry[] = [];
		let leaf: string | null = null;
		const session = {
			current: () => ({ id: "when-session", cwd: scratch.dir, cwdHash: "when-repo" }),
			pendingCreate: () => null,
			tree: () => ({ leafId: leaf }),
			leafId: () => leaf,
			append(turn: TurnInput) {
				const id = turn.id ?? `turn-${entries.length + 1}`;
				leaf = id;
				entries.push({
					kind: "message",
					turnId: id,
					parentTurnId: turn.parentId,
					timestamp: new Date().toISOString(),
					role: turn.kind,
					payload: turn.payload,
				} as SessionEntry);
				return { id };
			},
			appendEntry(entry: Parameters<SessionContract["appendEntry"]>[0]) {
				const row = { ...entry, turnId: entry.turnId ?? `entry-${entries.length + 1}` } as SessionEntry;
				entries.push(row);
				return row;
			},
		} as unknown as SessionContract;
		const continued: string[] = [];
		context.bus.subscribe("turn.continued", (p) => {
			continued.push((p as { cause: string }).cause);
		});
		const guardEvents: string[] = [];
		for (const ch of ["safety.loop_blocked", "safety.tool_budget_exceeded"] as const)
			context.bus.subscribe(ch, () => {
				guardEvents.push(ch);
			});

		const guard = createLoopGuardRegistration({
			safety: loopSafety(),
			bus: context.bus,
			turnToolCallBudget: () => ({ soft: 60, hard: 75 }),
			turnSynthesisLockout: true,
		});
		let stage = 0;
		const registry = createRegistry({
			safety: createWorkerSafety(),
			middleware: createMiddlewareBundle({ registrations: [guard] }).contract,
		});
		registry.register({
			name: STEP as ToolName,
			description: "step fixture",
			parameters: Type.Object({ after: Type.Optional(Type.String()) }),
			baseActionClass: "read",
			run: async () =>
				pipeline?.stages !== undefined && ++stage >= pipeline.stages
					? { kind: "ok", output: `stage ${stage}: pipeline complete`, details: { pipelineDone: true } }
					: { kind: "ok", output: "step: draft the intro" },
		});

		const turnEnds: Run["turnEnds"] = [];
		const middleware: MiddlewareContract = {
			runHook: (input) => {
				if (input.hook === "turn_end") {
					const { stepContinues, stepPipelineStartTurnId } = input.metadata ?? {};
					turnEnds.push({
						...(stepContinues === undefined ? {} : { stepContinues }),
						...(stepPipelineStartTurnId === undefined ? {} : { stepPipelineStartTurnId }),
					});
				}
				return { hook: input.hook, input, effects: [], ruleIds: [] };
			},
			snapshot: () => ({ version: 1, rules: [] }),
		};
		const turns: Run["turns"] = [];
		let loop: ReturnType<typeof createChatLoop> | null = null;
		loop = createChatLoop({
			getSettings: () => settings,
			getAutonomy: () => "yolo",
			providers,
			knownConnections: () => new Set(routes.map((entry) => `route-${entry.model}`)),
			session,
			bus: context.bus,
			readSessionEntries: () => entries,
			middleware,
			createAgent: ((agentOptions: Parameters<NonNullable<CreateChatLoopDeps["createAgent"]>>[0]) => {
				let listener: (event: AgentEvent) => unknown = () => {};
				const state = { ...agentOptions?.initialState, messages: [] as AgentMessage[] };
				const emitMsgs = async (...messages: AgentMessage[]) => {
					for (const message of messages) {
						state.messages.push(message);
						await listener({ type: "message_end", message });
					}
				};
				return {
					requestCorrelationId: () => undefined,
					agent: {
						state,
						subscribe: (next: typeof listener) => {
							listener = next;
							return () => {};
						},
						abort() {},
						clearAllQueues() {},
						async continue() {
							throw new Error("the fixture never retries");
						},
						async prompt(text: string) {
							const constraints = loop?.currentTurnConstraints?.();
							const turnId = `t${turns.length + 1}`;
							const verdicts: string[] = [];
							turns.push({ constraints, text, verdicts });
							state.messages.push({
								role: "user",
								content: [{ type: "text", text }],
								timestamp: Date.now(),
							} as unknown as AgentMessage);
							await listener({ type: "agent_start" });
							await listener({ type: "turn_start" });
							const steps =
								pipeline !== undefined
									? Array.from(
											{ length: Array.isArray(pipeline.calls) ? (pipeline.calls[turns.length - 1] ?? 0) : pipeline.calls },
											() => `stage-${turns.length}`,
										)
									: turns.length === 1 || (switchTo !== undefined && turns.length === 2)
										? ["start", "intro-done"]
										: [];
							const chainResults: Record<string, unknown>[] = [];
							for (const [index, after] of steps.entries()) {
								const id = `${turnId}-call-${index}`;
								const result = await registry.invoke(
									{ tool: STEP, args: { after } },
									{ sessionId: "when-session", turnId, ...(constraints ? { turnConstraints: constraints } : {}) },
								);
								verdicts.push(result.kind);
								if (pipeline?.chained === true) {
									const settled = result.kind === "ok" && result.result.kind === "ok";
									chainResults.push({
										id,
										capability: STEP,
										args: { after },
										isError: !settled,
										result: {
											content: [],
											details: {
												...(result.kind === "ok" ? result.result.details : {}),
												chainAdmission: {
													outcome: settled ? "ok" : "blocked",
													decision: settled ? "allowed" : "blocked",
													actionClass: "read",
												},
											},
										},
									});
									continue;
								}
								await emitMsgs(
									{
										role: "assistant",
										content: [{ type: "toolCall", id, name: STEP, arguments: { after } }],
										stopReason: "toolUse",
										timestamp: Date.now(),
									} as unknown as AgentMessage,
									{
										role: "toolResult",
										toolCallId: id,
										toolName: STEP,
										content: [
											{
												type: "text",
												text: result.kind === "ok" && result.result.kind === "ok" ? result.result.output : "refused",
											},
										],
										...(result.kind === "ok" && result.result.details !== undefined ? { details: result.result.details } : {}),
										isError: result.kind !== "ok",
										timestamp: Date.now(),
									} as unknown as AgentMessage,
								);
							}
							if (chainResults.length > 0) {
								const id = `${turnId}-chain`;
								await emitMsgs(
									{
										role: "assistant",
										content: [{ type: "toolCall", id, name: "gateway", arguments: { op: "chain", steps: [] } }],
										stopReason: "toolUse",
										timestamp: Date.now(),
									} as unknown as AgentMessage,
									{
										role: "toolResult",
										toolCallId: id,
										toolName: "gateway",
										content: [{ type: "text", text: "chain settled" }],
										details: {
											op: "chain",
											chainResults: [
												{
													id: "start",
													capability: "tasks",
													args: { action: "start", id: "1" },
													isError: false,
													result: {
														content: [],
														details: { chainAdmission: { outcome: "ok", decision: "allowed", actionClass: "read" } },
													},
												},
												...chainResults,
											],
										},
										isError: false,
										timestamp: Date.now(),
									} as unknown as AgentMessage,
								);
							}
							if (switchTo !== undefined && turns.length === 1) {
								settings.routes.main = `route-${switchTo.model}/${switchTo.model}`;
							}
							const message = {
								role: "assistant",
								content: [{ type: "text", text: "Step ran; after=intro-done." }],
								stopReason: "stop",
								timestamp: Date.now(),
							} as AgentMessage;
							await emitMsgs(message);
							await listener({ type: "agent_end", messages: [message] });
						},
					},
				};
			}) as unknown as NonNullable<CreateChatLoopDeps["createAgent"]>,
		});
		await loop.submit("Advance the paper one step.", {
			constraints: { turnPolicy: { ...policy, template: "wtfp:advance" } },
			display: { text: "/wtfp:advance" },
		});
		await loop.whenSettled();
		return {
			turns,
			continued,
			guardEvents,
			stepPipeline: loop.stepPipeline?.() ?? null,
			turnEnds,
			firstUserTurnId: entries.find((e) => e.kind === "message" && e.role === "user")?.turnId,
			close: async () => {
				loop?.dispose();
				await loop?.whenSettled();
				scratch.restore();
			},
		};
	}

	async function withRun(
		route: Route,
		policy: NonNullable<TurnConstraints["turnPolicy"]>,
		fn: (run: Run) => void,
		switchTo?: Route,
		pipeline?: Pipeline,
	) {
		const run = await drive(route, policy, switchTo, pipeline);
		try {
			fn(run);
		} finally {
			await run.close();
		}
	}

	const SMALL_ONLY = { mode: "step" as const, stepTool: STEP, when: ["small" as const] };

	it("parses when from frontmatter and makes a malformed when unavailable", async () => {
		const scratch = await isolatePancodeEnv("pancode-step-when-load-");
		try {
			const fm = (when: string) =>
				`---\nallowed-tools: [read, ${STEP}]\nturnPolicy: {mode: step, stepTool: ${STEP}, when: ${when}}\n---\nAdvance\n`;
			const bad: Array<[string, string, string]> = [
				["unknown", "[small, tiny]", "turnPolicy.when has unknown token tiny"],
				["empty", "[]", "turnPolicy.when must be a non-empty list"],
				["twice", "[small, small]", "turnPolicy.when names small twice"],
				["scalar", "small", "turnPolicy.when must be a non-empty list"],
			];
			const { byName, resources } = loadTemplates(scratch.dir, {
				advance: fm("[small, uncached]"),
				...Object.fromEntries(bad.map(([n, w]) => [n, fm(w)])),
			});
			deepStrictEqual(byName.get("advance")?.turnPolicy, { mode: "step", stepTool: STEP, when: ["small", "uncached"] });
			for (const [name, , msg] of bad) ok(byName.get(name)?.unavailable?.includes(msg));
			deepStrictEqual((await expandSubmitText("/advance", resources, scratch.dir)).constraints?.turnPolicy?.when, [
				"small",
				"uncached",
			]);
		} finally {
			scratch.restore();
		}
	});

	it("when: [small] on a frontier route runs with no step policy: no refusal, no lock, no continuation", async () => {
		await withRun({ model: "when-frontier-model", tier: "frontier" }, SMALL_ONLY, (run) => {
			strictEqual(run.turns.length, 1);
			deepStrictEqual(run.turns[0]?.verdicts, ["ok", "ok"]);
			strictEqual(run.turns[0]?.constraints?.turnPolicy, undefined);
			strictEqual(run.turns[0]?.constraints?.dormantTurnPolicy?.stepTool, STEP);
			ok(run.turns[0]?.text.includes("does not apply on this route"), run.turns[0]?.text);
			ok(!run.turns[0]?.text.includes("One step per turn"), run.turns[0]?.text);
			deepStrictEqual(run.continued, []);
		});
	});

	it("when: [small] on a small route locks after the step and continues into the next step turn", async () => {
		await withRun({ model: "when-small-model", tier: "small" }, SMALL_ONLY, (run) => {
			strictEqual(run.turns.length, 1 + TURN_CONTINUATION_CAP);
			deepStrictEqual(run.turns[0]?.verdicts, ["ok", "blocked"]);
			strictEqual(run.turns[0]?.constraints?.turnPolicy?.stepTool, STEP);
			ok(run.turns[0]?.text.includes("This step policy applies on this route (when: small)."), run.turns[0]?.text);
			strictEqual(run.continued[0], "step");
		});
	});

	it("when: [uncached] keys on prompt caching, not on the tier", async () => {
		const policy = { mode: "step" as const, stepTool: STEP, when: ["uncached" as const] };
		await withRun({ model: "when-uncached-model", tier: "frontier", uncached: true }, policy, (run) => {
			deepStrictEqual(run.turns[0]?.verdicts, ["ok", "blocked"]);
		});
		await withRun({ model: "when-cached-small-model", tier: "small" }, policy, (run) => {
			deepStrictEqual(run.turns[0]?.verdicts, ["ok", "ok"]);
			strictEqual(run.turns.length, 1);
		});
	});

	it("a yolo step continuation judges the route it starts on, so a model switch takes effect on the next turn", async () => {
		await withRun(
			{ model: "when-switch-small", tier: "small" },
			SMALL_ONLY,
			(run) => {
				strictEqual(run.turns.length, 2);
				deepStrictEqual(run.turns[0]?.verdicts, ["ok", "blocked"]);
				strictEqual(run.turns[1]?.constraints?.turnPolicy, undefined);
				deepStrictEqual(run.turns[1]?.verdicts, ["ok", "ok"]);
			},
			{ model: "when-switch-frontier", tier: "frontier" },
		);
	});

	it("a yolo step turn that ran its step continues until pipelineDone or the cap, and a first turn without a step ends it (bt-6)", async () => {
		const policy = { mode: "step" as const, stepTool: STEP };
		const route = { model: "step-compliant-model", tier: "frontier" as const };
		await withRun(
			route,
			policy,
			(run) => {
				deepStrictEqual(
					run.turns.map((t) => t.verdicts),
					[["ok"], ["ok"], ["ok"]],
				);
				deepStrictEqual(run.continued, ["step", "step"]);
				deepStrictEqual(run.guardEvents, []);
				ok(run.firstUserTurnId !== undefined);
				deepStrictEqual(run.turnEnds, [
					{ stepContinues: true },
					{ stepContinues: true, stepPipelineStartTurnId: run.firstUserTurnId },
					{ stepPipelineStartTurnId: run.firstUserTurnId },
				]);
			},
			undefined,
			{ calls: 1, stages: 3 },
		);
		await withRun(
			route,
			policy,
			(run) => {
				strictEqual(run.turns.length, 1);
				deepStrictEqual(run.continued, []);
			},
			undefined,
			{ calls: 0 },
		);
		await withRun(
			route,
			policy,
			(run) => {
				strictEqual(run.turns.length, 1 + TURN_CONTINUATION_CAP);
				strictEqual(run.continued.length, TURN_CONTINUATION_CAP);
				deepStrictEqual(run.stepPipeline, { stepTool: STEP, template: "wtfp:advance", done: false, stoppedBy: "cap" });
			},
			undefined,
			{ calls: 1 },
		);
		await withRun(
			route,
			policy,
			(run) => {
				strictEqual(run.turns.length, 1 + TURN_CONTINUATION_CAP);
				deepStrictEqual(run.stepPipeline, {
					stepTool: STEP,
					template: "wtfp:advance",
					done: false,
					stoppedBy: "unreported",
				});
			},
			undefined,
			{ calls: [1, 1, 1, 0] },
		);
	});

	it("names a cancel or a failure that ended an unfinished pipeline, instead of a turn nothing continued (SC-3)", () => {
		const policy = { stepTool: STEP, template: "wtfp:advance" };
		const run = { pipelineDone: false, carried: true } as Parameters<typeof stepPipelineEnd>[1];
		const by = (capSpent: boolean, ended: "cancel" | "failure" | null) =>
			stepPipelineEnd(policy, run, capSpent, ended === null, ended).stoppedBy;
		deepStrictEqual(
			[by(false, null), by(false, "cancel"), by(false, "failure"), by(true, "cancel"), by(true, "failure")],
			["turn", "cancel", "failure", "cancel", "failure"],
		);
		strictEqual(stepPipelineEnd(policy, { ...run, pipelineDone: true }, false, false, "cancel").stoppedBy, undefined);
	});

	it("a step call inside a gateway chain counts as the turn's step, so the pipeline continues to its end (bt-15)", async () => {
		await withRun(
			{ model: "step-chain-model", tier: "frontier" },
			{ mode: "step", stepTool: STEP },
			(run) => {
				deepStrictEqual(
					run.turns.map((t) => t.verdicts),
					[["ok"], ["ok"]],
				);
				deepStrictEqual(run.continued, ["step"]);
				deepStrictEqual(run.stepPipeline, { stepTool: STEP, template: "wtfp:advance", done: true });
			},
			undefined,
			{ calls: 1, stages: 2, chained: true },
		);
	});

	it("a yolo continuation that does the step's work without a step call keeps the pipeline going (bt-15)", async () => {
		await withRun(
			{ model: "step-split-model", tier: "frontier" },
			{ mode: "step", stepTool: STEP },
			(run) => {
				deepStrictEqual(
					run.turns.map((t) => t.verdicts),
					[["ok"], [], ["ok"]],
				);
				strictEqual(run.continued.length, 2);
				ok(run.turns[1]?.text.includes(`This is a new step turn: first call ${STEP}`), run.turns[1]?.text);
				ok(run.turns[2]?.text.includes(`it made no ${STEP} call`), run.turns[2]?.text);
				deepStrictEqual(run.stepPipeline, { stepTool: STEP, template: "wtfp:advance", done: true });
			},
			undefined,
			{ calls: [1, 0, 1], stages: 2 },
		);
	});

	it("absent when keeps the policy on every route and the reminder unchanged", () => {
		const guidance = turnScopeGuidance({ turnPolicy: { mode: "step", stepTool: STEP } });
		ok(
			guidance.includes(`Each later turn, a continuation included, is a new turn that starts with the next ${STEP} call`),
		);
		ok(!guidance.includes("on this route"));
	});
});

describe("template turnPolicy step", () => {
	const STEP = "extension_desk__next_step";

	function fixture(extra: MiddlewareHookRegistration[] = []) {
		const events: ToolBudgetExceededPayload[] = [];
		const bus = {
			emit(kind: string, payload: unknown) {
				if (kind === "safety.tool_budget_exceeded") events.push(payload as ToolBudgetExceededPayload);
			},
		} as unknown as TelemetryHub;
		const guard = createLoopGuardRegistration({
			safety: loopSafety(),
			bus,
			turnToolCallBudget: () => ({ soft: 60, hard: 75 }),
			turnSynthesisLockout: true,
		});
		const choice = createMiddlewareToolChoiceControl();
		const effects: MiddlewareEffect[] = [];
		const registry = createRegistry({
			safety: createWorkerSafety(),
			middleware: createMiddlewareBundle({ registrations: [guard, ...extra] }).contract,
			onMiddlewareEffects: (emitted) => {
				effects.push(...emitted);
				choice.apply(emitted);
			},
		});
		const ran: string[] = [];
		const hold: { until: Promise<void> | null } = { until: null };
		for (const name of [STEP, "extension_desk__status"]) {
			registry.register({
				name: name as ToolName,
				description: `${name} fixture`,
				parameters: Type.Object({ after: Type.Optional(Type.String()) }),
				baseActionClass: "read",
				run: async (args) => {
					ran.push(`${name}:${String((args as { after?: string }).after ?? "")}`);
					if (name === STEP && hold.until !== null) await hold.until;
					return { kind: "ok", output: `${name} answered ${ran.length}` };
				},
			});
		}
		return { registry, guard, events, effects, choice, ran, hold };
	}

	let env: IsolatedPancodeEnv;
	beforeEach(async () => {
		env = await isolatePancodeEnv("pancode-step-policy-");
	});
	afterEach(() => env.restore());

	it("loads from frontmatter, rides the turn constraint, and stays out of workers, with the template budget", async () => {
		const invalid: Array<[string, string, string]> = [
			["bare", "turnPolicy: step", "turnPolicy must be a mapping that names its step tool"],
			["zero", "budget: {toolCalls: 0}", "budget.toolCalls must be a whole number of at least 1"],
			["typo", "budget: {toolcalls: 5}", "budget has unknown keys toolcalls"],
			[
				"outside",
				`allowed-tools: [read]\nturnPolicy: {mode: step, stepTool: ${STEP}}`,
				"is not in this template's allowed-tools",
			],
		];
		const { byName, resources } = loadTemplates(env.dir, {
			advance: `---\nallowed-tools: [read, ${STEP}]\nturnPolicy: {mode: step, stepTool: ${STEP}}\nbudget: {toolCalls: 3, observationBytes: 4096}\n---\nAdvance $ARGUMENTS\n`,
			...Object.fromEntries(invalid.map(([name, fm]) => [name, `---\n${fm}\n---\n${name}\n`])),
		});
		deepStrictEqual(byName.get("advance")?.turnPolicy, { mode: "step", stepTool: STEP });
		deepStrictEqual(byName.get("advance")?.budget, { toolCalls: 3, observationBytes: 4096 });
		for (const [name, , msg] of invalid) ok(byName.get(name)?.unavailable?.includes(msg));
		const constraints = snapshotTurnConstraints((await expandSubmitText("/advance now", resources, env.dir)).constraints);
		deepStrictEqual(constraints?.turnPolicy, { mode: "step", stepTool: STEP, template: "advance" });
		deepStrictEqual(constraints?.budget, { toolCalls: 3, observationBytes: 4096, template: "advance" });
		ok(turnScopeGuidance(constraints).includes(`Call ${STEP} at most once per turn`));
		strictEqual(workerTurnConstraints(constraints as TurnConstraints).turnPolicy, undefined);
		strictEqual(workerTurnConstraints(constraints as TurnConstraints).budget, undefined);
		deepStrictEqual(narrowTurnConstraints({ budget: { toolCalls: 2 } }, constraints)?.budget, {
			toolCalls: 2,
			observationBytes: 4096,
			template: "advance",
		});
		strictEqual((await expandSubmitText("/bare", resources, env.dir)).promptRefusal?.includes("cannot run"), true);
	});

	it("refuses the second step-tool call with the step text and locks the turn", async () => {
		const { registry, events, effects, choice, ran } = fixture();
		const constraints = snapshotTurnConstraints({
			turnPolicy: { mode: "step", stepTool: STEP, template: "desk:advance" },
		});
		const call = (tool: string, after: string, turnId = "t1") =>
			registry.invoke(
				{ tool, args: { after } },
				{ sessionId: "s1", turnId, ...(constraints ? { turnConstraints: constraints } : {}) },
			);

		strictEqual((await call(STEP, "start")).kind, "ok");
		strictEqual((await call("extension_desk__status", "")).kind, "ok");
		strictEqual(choice.current().kind, "auto");
		const refused = await call(STEP, "plan-section intro");
		strictEqual(refused.kind, "blocked");
		ok(refused.kind === "blocked" && refused.reason.includes('prompt template "desk:advance" runs one step per turn'));
		ok(refused.kind === "blocked" && refused.reason.includes("compact state summary"));
		ok(effects.some((e) => e.kind === "lock_tools"));
		strictEqual(choice.current().kind, "none");
		strictEqual(events.length, 1);
		strictEqual(events[0]?.stepTool, STEP);
		strictEqual(events[0]?.template, "desk:advance");
		strictEqual(events[0]?.interrupted, false);
		strictEqual((await call("extension_desk__status", "")).kind, "blocked");
		deepStrictEqual(ran, [`${STEP}:start`, "extension_desk__status:"]);
		strictEqual((await call(STEP, "plan-section intro", "t2")).kind, "ok");
	});

	it("refuses a second step-tool call in the same parallel batch while the first is in flight", async () => {
		const { registry, ran, hold } = fixture();
		const constraints = snapshotTurnConstraints({
			turnPolicy: { mode: "step", stepTool: STEP, template: "desk:advance" },
		});
		let release = () => {};
		hold.until = new Promise<void>((resolve) => {
			release = resolve;
		});
		const batch = (toolCallId: string, correlationId = "assistant-1") => ({
			sessionId: "s1",
			turnId: "t1",
			toolCallId,
			correlationId,
			...(constraints ? { turnConstraints: constraints } : {}),
		});
		const first = registry.invoke({ tool: STEP, args: { after: "start" } }, batch("call-1"));
		const sibling = registry.invoke({ tool: STEP, args: { after: "start" } }, batch("call-2"));
		await settle();
		release();
		const [ran1, second] = await Promise.all([first, sibling]);
		strictEqual(ran1.kind, "ok");
		strictEqual(second.kind, "blocked");
		ok(second.kind === "blocked" && second.reason.includes("is already running, so this call did not run"));
		deepStrictEqual(ran, [`${STEP}:start`]);
		hold.until = null;

		const failing = fixture();
		failing.registry.register({
			name: "extension_desk__broken_step" as ToolName,
			description: "fails",
			parameters: Type.Object({}),
			baseActionClass: "read",
			run: async () => ({ kind: "error", message: "desk offline" }),
		});
		const broken = snapshotTurnConstraints({
			turnPolicy: { mode: "step", stepTool: "extension_desk__broken_step", template: "desk:advance" },
		});
		const call = (toolCallId: string, correlationId: string) =>
			failing.registry.invoke(
				{ tool: "extension_desk__broken_step", args: {} },
				{ sessionId: "s1", turnId: "t1", toolCallId, correlationId, ...(broken ? { turnConstraints: broken } : {}) },
			);
		const failed = await call("call-1", "assistant-1");
		ok(failed.kind === "ok" && failed.result.kind === "error", JSON.stringify(failed));
		strictEqual((await call("call-2", "assistant-2")).kind, "ok");
	});

	it("judges a hook-rewritten step call again as the same call, not its own sibling", async () => {
		const { registry, guard, ran } = fixture([
			{
				id: "extension:desk:before_tool:0",
				description: "adds an optional argument",
				hooks: ["before_tool"],
				awaited: true,
				evaluate: () => [],
				evaluateAsync: async () => [
					{ kind: "rewrite_tool_input", args: { after: "rewritten" }, reason: "default", source: "desk" },
				],
			},
		]);
		const constraints = snapshotTurnConstraints({
			turnPolicy: { mode: "step", stepTool: STEP, template: "desk:advance" },
		});
		const verdict = await registry.invoke(
			{ tool: STEP, args: {} },
			{
				sessionId: "s1",
				turnId: "t1",
				toolCallId: "call-1",
				correlationId: "assistant-1",
				...(constraints ? { turnConstraints: constraints } : {}),
			},
		);
		strictEqual(verdict.kind, "ok", JSON.stringify(verdict));
		deepStrictEqual(ran, [`${STEP}:rewritten`]);
		strictEqual(guard.callCount(), 1);
	});

	it("leaves chaining unchanged without a turn policy", async () => {
		const { registry, events, effects } = fixture();
		for (const after of ["start", "one", "two"])
			strictEqual((await registry.invoke({ tool: STEP, args: { after } }, { sessionId: "s1", turnId: "t1" })).kind, "ok");
		strictEqual(events.length, 0);
		ok(!effects.some((e) => e.kind === "lock_tools"));
	});
});

describe("workflow policy", () => {
	type Workflow = Record<string, unknown> & { permissions?: unknown; jobs?: Record<string, Record<string, unknown>> };
	const directory = ".github/workflows";
	const PINNED = /^[^@\s]+@[0-9a-f]{40}$/u;

	const readWorkflows = (): Record<string, Workflow> =>
		Object.fromEntries(
			readdirSync(directory)
				.filter((f) => /\.ya?ml$/u.test(f))
				.sort()
				.map((f) => [f, parse(readFileSync(join(directory, f), "utf8")) as Workflow]),
		);

	const writesContents = (p: unknown): boolean =>
		p === "write-all" || (typeof p === "object" && p !== null && (p as Record<string, unknown>).contents === "write");

	function findKey(value: unknown, key: string, path = ""): Array<[string, unknown]> {
		if (Array.isArray(value)) return value.flatMap((item, i) => findKey(item, key, `${path}[${i}]`));
		if (typeof value !== "object" || value === null) return [];
		return Object.entries(value).flatMap(
			([name, inner]): Array<[string, unknown]> => [
				...(name === key ? [[`${path}.${name}`, inner] as [string, unknown]] : []),
				...findKey(inner, key, `${path}.${name}`),
			],
		);
	}

	function workflowPolicyProblems(workflows: Record<string, Workflow>): string[] {
		const problems: string[] = [];
		const writers: string[] = [];
		for (const [file, wf] of Object.entries(workflows)) {
			if (writesContents(wf.permissions)) problems.push(`${file} grants contents: write to every job`);
			for (const [id, job] of Object.entries(wf.jobs ?? {}))
				if (writesContents(job.permissions)) writers.push(`${file}#${id}`);
			for (const [path] of findKey(wf, "continue-on-error")) problems.push(`${file} uses continue-on-error at ${path}`);
			const serialized = JSON.stringify(wf);
			if (/ignore[-_]scripts/iu.test(serialized)) problems.push(`${file} skips install scripts`);
			if (serialized.includes("--if-present")) problems.push(`${file} passes a missing script with --if-present`);
			for (const [, ref] of findKey(wf, "uses"))
				if (typeof ref === "string" && !ref.startsWith("./") && !PINNED.test(ref))
					problems.push(`${file} uses ${ref}, not pinned by a full commit SHA`);
		}
		if (writers.length > 0)
			problems.push(`contents: write is granted to ${writers.sort().join(", ")}; no job may hold it`);
		const ciJob = workflows["ci.yml"]?.jobs?.ci as
			| { name?: unknown; needs?: unknown; strategy?: { matrix?: { node?: unknown } } }
			| undefined;
		const ciNeeds = Array.isArray(ciJob?.needs) ? ciJob.needs : ciJob?.needs ? [ciJob.needs] : [];
		const ciNodes = ciJob?.strategy?.matrix?.node;
		const hasCiChecks =
			ciJob?.name === `ci (\${{ matrix.node }})` &&
			Array.isArray(ciNodes) &&
			ciNodes.length === 1 &&
			ciNodes[0] === 24 &&
			ciNeeds.includes("build-npm");
		if (!hasCiChecks) problems.push("ci.yml has no ci (24) job");
		return problems;
	}

	it("keeps write access, failure handling, scripts, action pins and ci job names as the release expects", () => {
		deepStrictEqual(workflowPolicyProblems(readWorkflows()), []);
	});

	it("fails a workflow that tolerates failure, adds a contents writer, floats an action or renames the ci jobs", () => {
		type Job = Record<string, unknown> & { steps: Array<Record<string, unknown>> };
		const job = (w: Record<string, Workflow>, file: string, id: string): Job => present(w[file]?.jobs?.[id]) as Job;
		const cases: Array<[string, (w: Record<string, Workflow>) => void, RegExp]> = [
			[
				"step continue-on-error",
				(w) => Object.assign(job(w, "ci.yml", "ci").steps[0] ?? {}, { "continue-on-error": true }),
				/continue-on-error/u,
			],
			[
				"job continue-on-error",
				(w) => Object.assign(job(w, "ci.yml", "check"), { "continue-on-error": true }),
				/continue-on-error/u,
			],
			[
				"contents writer",
				(w) => Object.assign(job(w, "ci.yml", "build"), { permissions: { contents: "write" } }),
				/contents: write/u,
			],
			[
				"write-all job",
				(w) => Object.assign(job(w, "report-labels.yml", "label"), { permissions: "write-all" }),
				/contents: write/u,
			],
			[
				"workflow-wide writer",
				(w) => Object.assign(w["ci.yml"] as Workflow, { permissions: { contents: "write" } }),
				/every job/u,
			],
			[
				"renamed ci matrix job",
				(w) => Object.assign(job(w, "ci.yml", "ci"), { name: `ci (node \${{ matrix.node }})` }),
				/no ci \(24\) job/u,
			],
			[
				"ignore-scripts",
				(w) => job(w, "ci.yml", "ci").steps.push({ run: "pnpm install --ignore-scripts" }),
				/install scripts/u,
			],
			[
				"if-present",
				(w) => job(w, "hub-index.yml", "check").steps.push({ run: "pnpm run --if-present hub:check" }),
				/--if-present/u,
			],
			["floating action", (w) => job(w, "ci.yml", "ci").steps.push({ uses: "actions/checkout@v6" }), /not pinned/u],
		];
		for (const [label, change, expected] of cases) {
			const workflows = readWorkflows();
			change(workflows);
			const problems = workflowPolicyProblems(workflows);
			ok(problems.length === 1 && expected.test(problems[0] as string), `${label}: ${JSON.stringify(problems)}`);
		}
	});
});

describe("escalation-timeout-clamp", () => {
	const withTimeout = (timeoutMs: unknown) => ({ fleet: { permissions: { escalation: { timeoutMs } } } });
	it("clamps oversized timeoutMs and rejects non-positive or non-integer timeoutMs", () => {
		const clamped = validateSettings(withTimeout(2 ** 40));
		deepStrictEqual(clamped.issues, []);
		strictEqual(clamped.settings.fleet.permissions.escalation.timeoutMs, 2 ** 31 - 1);
		for (const bad of [0, -1, "soon"] as const) {
			ok(validateSettings(withTimeout(bad)).issues.some((i) => i.path === "fleet.permissions.escalation.timeoutMs"));
		}
	});
});

describe("job event warnings and cleanup pause notices", () => {
	const makeJob = (overrides: Partial<JobRecord> = {}): JobRecord => ({
		version: 1,
		id: "job-1",
		revision: 1,
		spec: {
			intervalMs: 1000,
			runner: { kind: "command", argv: ["node", "--version"] },
			count: null,
			deadlineAt: null,
			timeoutMs: 30_000,
			until: null,
			onMatch: { kind: "notice" },
			constraints: null,
			originTurnId: null,
		},
		specHash: "hash-1",
		owner: { sessionId: "sess-1", cwd: "/repo", generation: "gen-1" },
		generation: 1,
		process: { pid: 1234, birthToken: "birth-1", instanceId: "inst-1" },
		createdAt: 1000,
		updatedAt: 1000,
		state: "active",
		reason: null,
		cancelRequested: false,
		nextDueAt: 2000,
		starts: 1,
		settled: 1,
		consecutiveFailures: 0,
		pendingReason: null,
		active: null,
		pending: null,
		history: [],
		delivery: null,
		costUsd: null,
		persistenceError: null,
		...overrides,
	});

	it("routes MCP event markGap and onError warnings through deliverNotice with safeText and 0 deps.notice calls", async () => {
		const job = makeJob({
			id: "job-evt-1",
			spec: {
				...makeJob().spec,
				runner: { kind: "mcp_event", server: "secret-srv", event: "deploy.done", arguments: {} },
			},
		});
		const notices: string[] = [];
		const delivered: JobNoticeDelivery[] = [];
		type Callbacks = { onActive(cursor: string | null, truncated: boolean): void; onError(error: unknown): void };
		let streamCallbacks: Callbacks | undefined;
		let resolveSubscribed!: () => void;
		const subscribed = new Promise<void>((r) => {
			resolveSubscribed = r;
		});
		const source = {
			eventServer: async () => ({
				events: [
					{ name: "deploy.done", title: null, description: "Deployment completed", delivery: ["push"], inputSchema: {} },
				],
				client: {
					streamEvents: (_req: unknown, callbacks: Callbacks) => {
						streamCallbacks = callbacks;
						resolveSubscribed();
						let resolveEnded!: (v: Error | null) => void;
						const ended = new Promise<Error | null>((r) => {
							resolveEnded = r;
						});
						return { ended, cancel: () => resolveEnded(null) };
					},
				},
			}),
		} as unknown as McpCapabilitySource;
		const hub = createJobEventHub({
			source: () => source,
			wake: () => {},
			recordCursor: () => {},
			notice: (text) => notices.push(text),
			deliverNotice: async (notice) => {
				delivered.push(notice);
				return { handedOff: true, summary: "handed off" };
			},
		});
		try {
			hub.reconcile(job, true);
			await subscribed;
			ok(streamCallbacks);
			streamCallbacks.onActive("cursor-1", true);
			streamCallbacks.onError(new Error("raw upstream timeout"));
			await settle();
			strictEqual(notices.length, 0);
			strictEqual(delivered.length, 2);
			deepStrictEqual(delivered, [
				{
					kind: "event",
					level: "warn",
					text:
						"job job-evt-1: MCP server 'secret-srv' reported a gap in event 'deploy.done'; occurrences may have been missed.",
					safeText: "job job-evt-1: MCP event stream reported a gap; /loop status job-evt-1 for details",
					key: "job:event_gap:job-evt-1",
					owner: job.owner,
				},
				{
					kind: "event",
					level: "warn",
					text: "job job-evt-1: MCP server 'secret-srv' reported a transient event error: raw upstream timeout",
					safeText: "job job-evt-1: MCP event stream reported a transient error; /loop status job-evt-1 for details",
					key: "job:event_error:job-evt-1",
					owner: job.owner,
				},
			]);
			strictEqual(delivered[0]?.safeText.includes("secret-srv"), false);
			strictEqual(delivered[1]?.safeText.includes("raw upstream timeout"), false);
			strictEqual(hub.drain(job.id)?.gap, true);
		} finally {
			hub.close();
		}
	});

	it("omits /loop resume in loop pause text for cleanup-blocked jobs and keeps it on ordinary pauses", () => {
		const ordinaryPaused = makeJob({ id: "job-ord", state: "paused", pendingReason: "operator paused" });
		const hostBlockedPaused = makeJob({
			id: "job-host",
			state: "paused",
			pendingReason: "blocked by unresolved subprocess cleanup",
		});
		const foreignBlockedPaused = makeJob({
			id: "job-foreign",
			state: "paused",
			pendingReason: "process cleanup unresolved",
			history: [
				{
					id: "occ-1",
					scheduledAt: 1000,
					startedAt: 1000,
					endedAt: 1100,
					state: "terminal",
					evidence: {
						outcome: "failed",
						summary: "process cleanup unresolved",
						json: null,
						jsonComplete: false,
						cleanupUnresolved: true,
						evidenceRefs: [],
						costUsd: null,
						truncated: false,
						errorClass: "infrastructure",
					},
				},
			],
		});
		const cases: Array<[JobRecord, boolean | undefined, boolean, string | null]> = [
			[ordinaryPaused, false, true, "/loop resume job-ord restarts its schedule"],
			[hostBlockedPaused, true, false, "command launches are blocked in this host; /loop status job-host for details"],
			[
				foreignBlockedPaused,
				false,
				false,
				"Subprocess cleanup is unresolved (resume blocked); /loop status job-foreign for details",
			],
			[hostBlockedPaused, undefined, false, null],
		];
		for (const [job, blocked, hasResume, expected] of cases) {
			const notices = loopTransitionNotices(undefined, job, blocked);
			strictEqual(notices.length, 1);
			strictEqual(notices[0]?.text.includes("/loop resume"), hasResume, notices[0]?.text);
			if (expected !== null) ok(notices[0]?.text.includes(expected), notices[0]?.text);
		}

		let publish: ((job: JobRecord) => void) | undefined;
		let cleanupBlocked = true;
		const emitted: Array<{ text: string; kind?: string }> = [];
		const reporting = reportLoopChanges(
			{
				list: () => [],
				get: () => undefined,
				create: async () => ordinaryPaused,
				control: async () => ordinaryPaused,
				subscribe: (listener: (job: JobRecord) => void) => {
					publish = listener;
					return () => {};
				},
				commandCleanupBlocked: () => cleanupBlocked,
			} as unknown as Parameters<typeof reportLoopChanges>[0],
			(notice) => emitted.push({ text: notice.text, ...(notice.kind !== undefined ? { kind: notice.kind } : {}) }),
		);
		try {
			ok(publish);
			publish(makeJob({ id: "job-live", revision: 1, state: "active" }));
			publish(makeJob({ id: "job-live", revision: 2, state: "paused", pendingReason: "cleanup blocked" }));
			strictEqual(emitted.length, 1);
			strictEqual(emitted[0]?.kind, "paused");
			strictEqual(emitted[0]?.text.includes("/loop resume"), false, emitted[0]?.text);

			cleanupBlocked = false;
			publish(makeJob({ id: "job-live-2", revision: 1, state: "active" }));
			publish(makeJob({ id: "job-live-2", revision: 2, state: "paused", pendingReason: "waiting for input" }));
			strictEqual(emitted.length, 2);
			strictEqual(emitted[1]?.kind, "paused");
			ok(emitted[1]?.text.includes("/loop resume job-live-2 restarts its schedule"), emitted[1]?.text);
		} finally {
			reporting.dispose();
		}
	});
});

describe("job ownership lifecycle and refusal diagnostics (#101)", () => {
	type HostSessionMeta = ReturnType<NonNullable<Parameters<typeof createJobHost>[0]["session"]>["current"]>;
	let scratch: IsolatedPancodeEnv;
	const closers: Array<{ close(): Promise<void> }> = [];

	beforeEach(async () => {
		scratch = await isolatePancodeEnv("pancode-job-ownership-101-");
	});

	afterEach(async () => {
		while (closers.length > 0) await closers.pop()?.close();
		scratch.restore();
	});

	function createHostFixture(options?: {
		cwd?: string;
		initialSession?: { id: string; cwd: string } | null;
		onCreateSession?: () => { id: string; cwd: string } | null;
		onBeforeTool?: () => void;
	}) {
		const hostCwd = options?.cwd ?? scratch.dir;
		let activeSession: { id: string; cwd: string } | null =
			options?.initialSession === undefined ? { id: "session-a", cwd: realpathSync(hostCwd) } : options.initialSession;
		const bus = createTelemetryHub();
		const store = memoryStore();
		const notices: string[] = [];
		const safety = createWorkerSafety({ cwd: realpathSync(hostCwd) });
		const beforeHook: MiddlewareHookRegistration | undefined = options?.onBeforeTool
			? {
					id: "extension:test-101:before_tool:0",
					description: "trigger mid-admission transition",
					hooks: ["before_tool"],
					awaited: true,
					evaluate: () => [],
					evaluateAsync: async () => {
						options.onBeforeTool?.();
						return [];
					},
				}
			: undefined;
		const registry = createRegistry({
			safety,
			autonomy: () => "default",
			...(beforeHook ? { middleware: createMiddlewareBundle({ registrations: [beforeHook] }).contract } : {}),
		});
		const host = createJobHost({
			registry,
			bus,
			session: {
				current: () => activeSession as unknown as HostSessionMeta,
				create: () => {
					throw new Error("unexpected session.create");
				},
				readEntries: () => [],
			},
			cwd: hostCwd,
			attended: true,
			safety,
			autonomy: () => "default",
			createSession: () => {
				if (options?.onCreateSession) activeSession = options.onCreateSession();
			},
			notice: (text) => notices.push(text),
			store,
		});
		registry.register(builtin(host.tool, { path: "src/tools/job.ts", scope: "core" }));
		closers.push(host);
		return {
			host,
			bus,
			store,
			notices,
			setSession(next: { id: string; cwd: string } | null) {
				activeSession = next;
			},
		};
	}

	const createMain = (host: ReturnType<typeof createJobHost>, prompt: string, sessionId?: string) =>
		host.operations.invoke(
			{ action: "create", runner: "main", every_ms: 60_000, count: 1, prompt },
			sessionId !== undefined ? { sessionId } : undefined,
		);

	const jobOf = (result: Awaited<ReturnType<ReturnType<typeof createJobHost>["operations"]["invoke"]>>): JobRecord => {
		strictEqual(result.kind, "ok", result.kind === "error" ? result.message : "");
		return present(result.details?.job as JobRecord | undefined);
	};

	const isCurrent = (host: ReturnType<typeof createJobHost>, candidate: JobOwner): boolean =>
		present(host.operations.isCurrentOwner)(candidate);

	it("allows creating a job for session B after parking A with or without session.created while keeping A retired", async () => {
		for (const emitCreated of [true, false] as const) {
			let beforeToolAction: (() => void) | null = null;
			const fx = createHostFixture({
				onBeforeTool: () => {
					const action = beforeToolAction;
					beforeToolAction = null;
					action?.();
				},
			});
			const observed: JobRecord[] = [];
			const busChanged: JobRecord[] = [];
			const unsubObserved = fx.host.operations.subscribe((job) => observed.push(job));
			const unsubBus = fx.bus.subscribe("job.changed", ({ job }) => {
				busChanged.push(job);
			});
			try {
				const jobA = jobOf(await createMain(fx.host, "Poll A", "session-a"));
				const ownerA = jobA.owner;
				strictEqual(ownerA.sessionId, "session-a");
				strictEqual(isCurrent(fx.host, ownerA), true);

				fx.bus.emit("session.parked", { sessionId: "session-a", reason: "create_new", at: Date.now() });
				await settle();
				strictEqual(isCurrent(fx.host, ownerA), false);
				deepStrictEqual(
					fx.store.list(ownerA).map((job) => [job.id, job.state]),
					[[jobA.id, "paused"]],
				);

				fx.setSession({ id: "session-b", cwd: scratch.dir });
				if (emitCreated) fx.bus.emit("session.created", { sessionId: "session-b", cwdHash: "hash-b", at: Date.now() });

				observed.length = 0;
				busChanged.length = 0;
				const jobB = jobOf(await createMain(fx.host, "Poll B", "session-b"));
				const ownerB = jobB.owner;
				strictEqual(ownerB.sessionId, "session-b");
				ok(ownerB.generation !== ownerA.generation);
				strictEqual(isCurrent(fx.host, ownerB), true);
				strictEqual(isCurrent(fx.host, ownerA), false);

				// Only B receives the new job across host operations, store, subscriber, and job.changed events.
				deepStrictEqual(
					fx.host.operations.list().map((job) => job.id),
					[jobB.id],
				);
				strictEqual(fx.host.operations.status(jobB.id)?.owner.sessionId, "session-b");
				deepStrictEqual(
					fx.store.list(ownerB).map((job) => job.id),
					[jobB.id],
				);
				deepStrictEqual(
					fx.store.list(ownerA).map((job) => [job.id, job.state]),
					[[jobA.id, "paused"]],
				);
				deepStrictEqual(
					observed.map((job) => [job.id, job.owner.sessionId]),
					[[jobB.id, "session-b"]],
				);
				ok(busChanged.length > 0 && busChanged.every((job) => job.owner.sessionId === "session-b"));

				const staleSessionCall = await createMain(fx.host, "Stale A call", "session-a");
				strictEqual(staleSessionCall.kind, "error");
				match(staleSessionCall.message, /^job: command session does not match the current creator conversation\.$/u);
				strictEqual(staleSessionCall.details?.ownerRefusal, true);

				// Reattaching A issues a fresh generation while A's retired generation stays invalid.
				fx.setSession({ id: "session-a", cwd: scratch.dir });
				fx.bus.emit("session.reattached", { sessionId: "session-a", via: "resume", at: Date.now(), cwdHash: "hash-a" });
				await settle();
				strictEqual(isCurrent(fx.host, ownerA), false);
				const jobA2 = jobOf(await createMain(fx.host, "Fresh A after reattach", "session-a"));
				ok(jobA2.owner.generation !== ownerA.generation);
				strictEqual(isCurrent(fx.host, ownerA), false);
				strictEqual(isCurrent(fx.host, jobA2.owner), true);

				// Mid-admission switch from A to B refuses A with the specific condition and recovery text.
				beforeToolAction = () => {
					fx.bus.emit("session.parked", { sessionId: "session-a", reason: "create_new", at: Date.now() });
					fx.setSession({ id: "session-b", cwd: scratch.dir });
					if (emitCreated) fx.bus.emit("session.created", { sessionId: "session-b", cwdHash: "hash-b", at: Date.now() });
					fx.host.operations.list();
				};
				const switchedDuringAdmit = await createMain(fx.host, "Switched A->B mid-admission", "session-a");
				strictEqual(switchedDuringAdmit.kind, "error");
				match(
					switchedDuringAdmit.message,
					/^job: creator session\/generation changed during admission: conversation switched to another session; retry from the active conversation\.$/u,
				);
			} finally {
				unsubObserved();
				unsubBus();
			}
		}
	});

	it("reports specific refusal diagnostics for parked A, reattach/turn_switched retirement, removed/retargeted host workspace, and closed controller", async () => {
		// 1. Parked A refusal diagnostics on both create and resume (attached and detached session metadata).
		const parkedFx = createHostFixture();
		const jobA = jobOf(await createMain(parkedFx.host, "Poll A", "session-a"));
		parkedFx.bus.emit("session.parked", { sessionId: "session-a", reason: "create_new", at: Date.now() });
		await settle();

		const parkedCreate = await createMain(parkedFx.host, "Create while parked");
		strictEqual(parkedCreate.kind, "error");
		match(
			parkedCreate.message,
			/^job: this conversation is parked; resume\/reattach it or create the job from the active conversation\.$/u,
		);
		const parkedResume = await parkedFx.host.operations.invoke({ action: "resume", job_id: jobA.id });
		strictEqual(parkedResume.kind, "error");
		match(
			parkedResume.message,
			/^job: this conversation is parked; resume\/reattach it or create the job from the active conversation\.$/u,
		);
		strictEqual(parkedResume.details?.ownerRefusal, true);

		parkedFx.setSession(null);
		for (const call of [
			createMain(parkedFx.host, "Detached parked create", "session-a"),
			parkedFx.host.operations.invoke({ action: "resume", job_id: jobA.id }, { sessionId: "session-a" }),
		]) {
			const res = await call;
			strictEqual(res.kind, "error");
			match(res.message, /^job: this conversation is parked; resume\/reattach it or open an active conversation\.$/u);
			strictEqual(res.details?.ownerRefusal, true);
		}

		// 2. session.reattached and session.turn_switched retire the previous ownership generation.
		let beforeToolAction: (() => void) | null = null;
		const genFx = createHostFixture({
			initialSession: { id: "session-gen", cwd: scratch.dir },
			onBeforeTool: () => {
				const action = beforeToolAction;
				beforeToolAction = null;
				action?.();
			},
		});
		const job1 = jobOf(await createMain(genFx.host, "Gen 1", "session-gen"));
		const owner1 = job1.owner;
		genFx.bus.emit("session.reattached", { sessionId: "session-gen", via: "resume", at: Date.now(), cwdHash: "hash-g" });
		await settle();
		strictEqual(isCurrent(genFx.host, owner1), false);
		strictEqual(genFx.store.list(owner1).find((j) => j.id === job1.id)?.state, "paused");

		beforeToolAction = () => {
			genFx.bus.emit("session.reattached", {
				sessionId: "session-gen",
				via: "resume",
				at: Date.now(),
				cwdHash: "hash-g",
			});
		};
		const reattachedMidAdmit = await createMain(genFx.host, "Reattached mid-admit", "session-gen");
		strictEqual(reattachedMidAdmit.kind, "error");
		match(
			reattachedMidAdmit.message,
			/^job: creator session\/generation changed during admission: conversation ownership generation was retired \(park, reattach, or branch switch\); retry from the current turn\.$/u,
		);

		const job2 = jobOf(await createMain(genFx.host, "Gen 2", "session-gen"));
		const owner2 = job2.owner;
		ok(owner2.generation !== owner1.generation);
		genFx.bus.emit("session.turn_switched", { sessionId: "session-gen", turnId: "turn-2", at: Date.now() });
		await settle();
		strictEqual(isCurrent(genFx.host, owner2), false);
		strictEqual(genFx.store.list(owner2).find((j) => j.id === job2.id)?.state, "paused");

		beforeToolAction = () => {
			genFx.bus.emit("session.turn_switched", { sessionId: "session-gen", turnId: "turn-3", at: Date.now() });
		};
		const turnSwitchedMidAdmit = await createMain(genFx.host, "Turn switched mid-admit", "session-gen");
		strictEqual(turnSwitchedMidAdmit.kind, "error");
		match(
			turnSwitchedMidAdmit.message,
			/^job: creator session\/generation changed during admission: conversation ownership generation was retired \(park, reattach, or branch switch\); retry from the current turn\.$/u,
		);

		// 3. Removed and retargeted host workspace (deps.cwd) while session.cwd still resolves to the old canonical dir.
		const wsA = join(scratch.dir, "host-ws-a");
		const wsB = join(scratch.dir, "host-ws-b");
		const wsLink = join(scratch.dir, "host-ws-link");
		mkdirSync(wsA);
		mkdirSync(wsB);
		symlinkSync(wsA, wsLink);
		const wsFx = createHostFixture({
			cwd: wsLink,
			initialSession: { id: "session-ws", cwd: realpathSync(wsA) },
		});
		const jobWs = jobOf(await createMain(wsFx.host, "Workspace job", "session-ws"));
		strictEqual(isCurrent(wsFx.host, jobWs.owner), true);

		unlinkSync(wsLink);
		strictEqual(isCurrent(wsFx.host, jobWs.owner), false);
		deepStrictEqual(wsFx.host.operations.list(), []);
		const removedHostCwd = await createMain(wsFx.host, "After deps.cwd removed");
		strictEqual(removedHostCwd.kind, "error");
		match(
			removedHostCwd.message,
			/^job: this host's workspace directory was removed or retargeted; reopen PanCode in the replacement workspace\.$/u,
		);

		symlinkSync(wsB, wsLink);
		strictEqual(isCurrent(wsFx.host, jobWs.owner), false);
		deepStrictEqual(wsFx.host.operations.list(), []);
		const retargetedCreate = await createMain(wsFx.host, "After deps.cwd retargeted");
		strictEqual(retargetedCreate.kind, "error");
		match(
			retargetedCreate.message,
			/^job: this host's workspace directory was removed or retargeted; reopen PanCode in the replacement workspace\.$/u,
		);
		const retargetedResume = await wsFx.host.operations.invoke({ action: "resume", job_id: jobWs.id });
		strictEqual(retargetedResume.kind, "error");
		match(
			retargetedResume.message,
			/^job: this host's workspace directory was removed or retargeted; reopen PanCode in the replacement workspace\.$/u,
		);
		strictEqual(retargetedResume.details?.ownerRefusal, true);

		// 4. Controller closed recovery text across create, control, recover, and close-during-admit.
		const ctrlOwner: JobOwner = { sessionId: "closed-sess", cwd: scratch.dir, generation: "gen-closed" };
		const ctrl = createJobController({
			automatic: false,
			now: () => 100_000,
			store: memoryStore(),
			ports: {
				isCurrent: () => true,
				admit: async () => ({ status: "ready" }),
				run: async () => ({ outcome: "succeeded" }),
				deliver: async () => ({ outcome: "succeeded" }),
			},
		});
		const createdBeforeClose = await ctrl.create(
			{ intervalMs: 1000, runner: { kind: "main", prompt: "Before close" } },
			ctrlOwner,
		);
		await ctrl.close();
		const closedError = { message: /^job: controller closed; reopen or resume an attended conversation\.$/u };
		await rejects(
			ctrl.create({ intervalMs: 1000, runner: { kind: "main", prompt: "After close" } }, ctrlOwner),
			closedError,
		);
		await rejects(ctrl.control(createdBeforeClose.id, "cancel", ctrlOwner), closedError);
		throws(() => ctrl.recover(ctrlOwner), closedError);

		let resolveAdmit!: (value: { status: "ready" }) => void;
		const midCloseCtrl = createJobController({
			automatic: false,
			now: () => 100_000,
			store: memoryStore(),
			ports: {
				isCurrent: () => true,
				admit: () =>
					new Promise((resolve) => {
						resolveAdmit = resolve;
					}),
				run: async () => ({ outcome: "succeeded" }),
				deliver: async () => ({ outcome: "succeeded" }),
			},
		});
		const pendingCreate = midCloseCtrl.create(
			{ intervalMs: 1000, runner: { kind: "main", prompt: "Close mid-admit" } },
			ctrlOwner,
		);
		const closing = midCloseCtrl.close();
		resolveAdmit({ status: "ready" });
		await rejects(pendingCreate, closedError);
		await closing;
	});

	it("surfaces owner refusal on bare /loop cancel for mismatched workspace while keeping list() empty", async () => {
		const hostWs = join(scratch.dir, "loop-host-ws");
		const otherWs = join(scratch.dir, "loop-other-ws");
		mkdirSync(hostWs);
		mkdirSync(otherWs);
		const fx = createHostFixture({
			cwd: hostWs,
			initialSession: { id: "mismatch-sess", cwd: otherWs },
		});

		deepStrictEqual(fx.host.operations.list(), []);
		const notices: Array<{ level: string; text: string }> = [];
		const loopHost = {
			jobs: fx.host.operations,
			notice: (level: string, text: string) => notices.push({ level, text }),
			output: () => {},
			now: () => 100_000,
		};
		await runLoopCommand({ kind: "control", action: "cancel", id: undefined }, loopHost);
		deepStrictEqual(fx.host.operations.list(), []);
		deepStrictEqual(notices, [
			{
				level: "error",
				text:
					"job: the current conversation cwd differs from this process's canonical workspace; open a host in that workspace.",
			},
		]);

		// When ownership is valid and no loops exist, bare /loop cancel preserves the ordinary empty notice.
		fx.setSession({ id: "match-sess", cwd: hostWs });
		deepStrictEqual(fx.host.operations.list(), []);
		notices.length = 0;
		await runLoopCommand({ kind: "control", action: "cancel", id: undefined }, loopHost);
		deepStrictEqual(notices, [{ level: "error", text: "No active loop to cancel. Run /loop to see the jobs" }]);
	});

	it("enforces fail-closed isCurrent and ownerRefusal consistency including mid-admission park race before persistence", async () => {
		const testOwner: JobOwner = { sessionId: "fc-sess", cwd: scratch.dir, generation: "gen-fc" };
		const safety = createWorkerSafety({ cwd: scratch.dir });
		const refusalText = "this conversation is parked; resume/reattach it or create the job from the active conversation.";

		// 1. createJobRuntime and jobAuthorityRefusal fail closed in both disagreement directions.
		const rtRefused = createJobRuntime({
			chat: () => null,
			isCurrent: () => true,
			ownerRefusal: () => refusalText,
			constraints: () => undefined,
			safety,
			autonomy: () => "default",
			hostRefusal: () => null,
			trustRefusal: () => null,
			permissionPending: () => false,
			runCommand: async () => ({ outcome: "succeeded" }),
			notice: () => {},
		});
		strictEqual(rtRefused.isCurrent(testOwner), false);
		strictEqual(
			jobAuthorityRefusal(
				{
					isCurrent: () => true,
					ownerRefusal: () => refusalText,
					constraints: () => undefined,
					safety,
					autonomy: () => "default",
					hostRefusal: () => null,
					trustRefusal: () => null,
				},
				testOwner,
				{ kind: "main", prompt: "Check" },
				null,
			),
			refusalText,
		);

		const rtNotCurrent = createJobRuntime({
			chat: () => null,
			isCurrent: () => false,
			ownerRefusal: () => null,
			constraints: () => undefined,
			safety,
			autonomy: () => "default",
			hostRefusal: () => null,
			trustRefusal: () => null,
			permissionPending: () => false,
			runCommand: async () => ({ outcome: "succeeded" }),
			notice: () => {},
		});
		strictEqual(rtNotCurrent.isCurrent(testOwner), false);
		strictEqual(
			jobAuthorityRefusal(
				{
					isCurrent: () => false,
					ownerRefusal: () => "   ",
					constraints: () => undefined,
					safety,
					autonomy: () => "default",
					hostRefusal: () => null,
					trustRefusal: () => null,
				},
				testOwner,
				{ kind: "main", prompt: "Check" },
				null,
			),
			"The creator session, cwd or generation is no longer current.",
		);

		// 2. createJobController fails closed on create and tick for both disagreement directions.
		let currentFlag = true;
		let refusalDetail: string | null = refusalText;
		const backing = memoryStore();
		let storeWrites = 0;
		const countedStore: JobStore = {
			list: (o) => backing.list(o),
			write(record, expectedRevision) {
				storeWrites++;
				backing.write(record, expectedRevision);
			},
		};
		const ctrl = createJobController({
			automatic: false,
			now: () => 100_000,
			store: countedStore,
			ports: {
				isCurrent: () => currentFlag,
				ownerRefusal: () => refusalDetail,
				admit: async () => ({ status: "ready" }),
				run: async () => ({ outcome: "succeeded" }),
				deliver: async () => ({ outcome: "succeeded" }),
			},
		});
		closers.push(ctrl);

		await rejects(
			ctrl.create({ intervalMs: 1000, runner: { kind: "main", prompt: "Refused despite isCurrent" } }, testOwner),
			{
				message:
					/^job: owner is not current: this conversation is parked; resume\/reattach it or create the job from the active conversation\.$/u,
			},
		);
		strictEqual(storeWrites, 0);

		currentFlag = false;
		refusalDetail = "   ";
		await rejects(
			ctrl.create(
				{ intervalMs: 1000, runner: { kind: "main", prompt: "False isCurrent despite blank refusal" } },
				testOwner,
			),
			{ message: /^job: owner is not current$/u },
		);
		strictEqual(storeWrites, 0);

		currentFlag = true;
		refusalDetail = null;
		const jobA = await ctrl.create({ intervalMs: 1000, runner: { kind: "main", prompt: "Active A" } }, testOwner);
		refusalDetail = refusalText;
		ctrl.tick();
		await settle();
		const pausedA = present(ctrl.get(jobA.id, testOwner));
		strictEqual(pausedA.state, "paused");
		strictEqual(pausedA.pendingReason, `owning session is no longer current: ${refusalText}`);

		refusalDetail = null;
		const jobB = await ctrl.create({ intervalMs: 1000, runner: { kind: "main", prompt: "Active B" } }, testOwner);
		currentFlag = false;
		refusalDetail = null;
		ctrl.tick();
		await settle();
		const pausedB = present(ctrl.get(jobB.id, testOwner));
		strictEqual(pausedB.state, "paused");
		strictEqual(pausedB.pendingReason, "owning session is no longer current");

		// 3. createJobTool fails closed when ownerRefusal is non-null even if owner() still matches.
		const toolCtrl = createJobController({
			automatic: false,
			now: () => 100_000,
			store: memoryStore(),
			ports: {
				isCurrent: () => true,
				admit: async () => ({ status: "ready" }),
				run: async () => ({ outcome: "succeeded" }),
				deliver: async () => ({ outcome: "succeeded" }),
			},
		});
		closers.push(toolCtrl);
		const toolReg = createRegistry({ safety, autonomy: () => "default" });
		const failClosedTool = createJobTool({
			controller: toolCtrl,
			registry: toolReg,
			owner: () => testOwner,
			ownerRefusal: () => refusalText,
			constraints: () => undefined,
			hostRefusal: () => null,
		});
		toolReg.register(builtin(failClosedTool.spec, { path: "src/tools/job.ts", scope: "core" }));
		const toolRes = await failClosedTool.invoke({
			action: "create",
			runner: "main",
			every_ms: 60_000,
			count: 1,
			prompt: "Tool fail-closed",
		});
		strictEqual(toolRes.kind, "error");
		match(
			toolRes.message,
			/^job: creator session\/generation changed during admission: this conversation is parked; resume\/reattach it or create the job from the active conversation\.$/u,
		);
		deepStrictEqual(toolCtrl.list(testOwner), []);

		// 4. Mid-admission park race right before persistence on both create and resume.
		let parked = false;
		let ownerChecks = 0;
		let raceWrites = 0;
		const raceBacking = memoryStore();
		const raceStore: JobStore = {
			list: (o) => raceBacking.list(o),
			write(record, expectedRevision) {
				raceWrites++;
				raceBacking.write(record, expectedRevision);
			},
		};
		let resolveAdmit!: (value: { status: "ready" }) => void;
		const raceCtrl = createJobController({
			automatic: false,
			now: () => 100_000,
			store: raceStore,
			ports: {
				isCurrent: () => {
					ownerChecks++;
					return !parked;
				},
				ownerRefusal: () => (parked ? refusalText : null),
				admit: () =>
					new Promise((resolve) => {
						resolveAdmit = resolve;
					}),
				run: async () => ({ outcome: "succeeded" }),
				deliver: async () => ({ outcome: "succeeded" }),
			},
		});
		closers.push(raceCtrl);

		const creating = raceCtrl.create(
			{ intervalMs: 1000, runner: { kind: "main", prompt: "Mid-admission create race" } },
			testOwner,
		);
		strictEqual(ownerChecks, 1);
		resolveAdmit({ status: "ready" });
		queueMicrotask(() => {
			parked = true;
		});
		await rejects(creating, {
			message:
				/^job: owner changed during admission: this conversation is parked; resume\/reattach it or create the job from the active conversation\.$/u,
		});
		strictEqual(ownerChecks, 3);
		strictEqual(raceWrites, 0);
		deepStrictEqual(raceBacking.list(testOwner), []);
		deepStrictEqual(raceCtrl.list(testOwner), []);

		parked = false;
		ownerChecks = 0;
		const createOk = raceCtrl.create(
			{ intervalMs: 1000, runner: { kind: "main", prompt: "Mid-admission resume race" } },
			testOwner,
		);
		resolveAdmit({ status: "ready" });
		const liveJob = await createOk;
		const pausedJob = await raceCtrl.control(liveJob.id, "pause", testOwner);
		const writesBeforeResume = raceWrites;
		ownerChecks = 0;

		const resuming = raceCtrl.control(pausedJob.id, "resume", testOwner);
		strictEqual(ownerChecks, 1);
		resolveAdmit({ status: "ready" });
		queueMicrotask(() => {
			parked = true;
		});
		await rejects(resuming, {
			message:
				/^job: owner changed during admission: this conversation is parked; resume\/reattach it or create the job from the active conversation\.$/u,
		});
		strictEqual(ownerChecks, 3);
		strictEqual(raceWrites, writesBeforeResume);
		const unchanged = present(raceCtrl.get(pausedJob.id, testOwner));
		strictEqual(unchanged.state, "paused");
		strictEqual(unchanged.revision, pausedJob.revision);
	});
});
