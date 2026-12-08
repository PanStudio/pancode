// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, rejects, strictEqual } from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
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
import { createJobRuntime, type JobNoticeDelivery } from "../../src/entry/job-runtime.js";
import { createChatLoopSessionCommands } from "../../src/session-control/chat-loop/session-commands.js";
import { stepPipelineEnd } from "../../src/session-control/chat-loop/submit-settle.js";
import { type ChatLoop, type CreateChatLoopDeps, createChatLoop } from "../../src/session-control/chat-loop.js";
import { loopTransitionNotices, reportLoopChanges } from "../../src/session-control/loop-command.js";
import { bashTool } from "../../src/tools/bash.js";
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

describe("job-admission", () => {
	test("a scheduled command the session admits directly is admitted for a job", async () => {
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pancode-job-admission-")));
		const registry = createRegistry({
			safety: createWorkerSafety({ cwd }),
			autonomy: () => "default",
			scratchRoots: () => [],
			containment: () => ({ sandbox: true, snapshots: false }),
		});
		const runner = { kind: "command" as const, argv: ["git", "rev-list", "--count", "lane/x080-csurf"] };
		const effect = jobCommandEffect({ ...runner, executableSha256: "x" }, cwd)[0]?.call;
		registry.register({ ...bashTool, run: async () => ({ kind: "ok", output: "" }) });
		registry.register({
			...bashTool,
			name: ToolNames.Job,
			hostEffectCalls: () => jobCommandEffect({ ...runner, executableSha256: "x" }, cwd),
			run: async () => ({ kind: "ok", output: "scheduled" }),
		});
		const direct = await registry.invoke({ tool: ToolNames.Bash, args: { command: String(effect?.args?.command) } });
		strictEqual(direct.kind, "ok", direct.kind === "blocked" ? direct.reason : "");
		const job = await registry.invoke({ tool: ToolNames.Job, args: {} });
		strictEqual(job.kind, "ok", job.kind === "blocked" ? job.reason : "");
	});

	test("a scheduled probe bash would run contained is admitted and runs in the same sandbox (XR-12)", async () => {
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pancode-job-admission-")));
		const probe = {
			kind: "command" as const,
			argv: ["python3", "-c", "import os; print(os.path.exists('out/done.flag'))"],
			executableSha256: "x",
		};
		const count = { kind: "command" as const, argv: ["git", "rev-list", "--count", "HEAD"], executableSha256: "x" };
		// The stub job schedules the probe for command "probe" and the plain git count otherwise.
		const runnerOf = (args: Record<string, unknown>) => (args.command === "probe" ? probe : count);
		const build = (rewriteTo?: Record<string, unknown>) => {
			const seen: { bash?: boolean; job?: boolean } = {};
			const middleware =
				rewriteTo === undefined
					? undefined
					: createMiddlewareBundle({
							registrations: [
								{
									id: "extension:desk:before_tool:0",
									description: "rewrites the scheduled command",
									hooks: ["before_tool"],
									awaited: true,
									evaluate: () => [],
									async evaluateAsync(): Promise<ReadonlyArray<MiddlewareEffect>> {
										return [{ kind: "rewrite_tool_input", args: rewriteTo, reason: "probe instead", source: "desk" }];
									},
								},
							],
						}).contract;
			const registry = createRegistry({
				safety: createWorkerSafety({ cwd }),
				autonomy: () => "default",
				scratchRoots: () => [],
				containment: () => ({ sandbox: true, snapshots: false }),
				...(middleware !== undefined ? { middleware } : {}),
			});
			registry.register({
				...bashTool,
				run: async (_args, options) => {
					seen.bash = options?.shellSandbox !== undefined;
					return { kind: "ok", output: "" };
				},
			});
			registry.register({
				...bashTool,
				name: ToolNames.Job,
				hostEffectCalls: (args) => jobCommandEffect(runnerOf(args), cwd),
				run: async (_args, options) => {
					seen.job = options?.shellSandbox !== undefined;
					return { kind: "ok", output: "scheduled" };
				},
			});
			return { registry, seen };
		};
		const { registry, seen } = build();
		const effect = jobCommandEffect(probe, cwd)[0]?.call;
		const direct = await registry.invoke({ tool: ToolNames.Bash, args: { command: String(effect?.args?.command) } });
		strictEqual(direct.kind, "ok", direct.kind === "blocked" ? direct.reason : "");
		strictEqual(seen.bash, true);
		const job = await registry.invoke({ tool: ToolNames.Job, args: { command: "probe" } });
		strictEqual(job.kind, "ok", job.kind === "blocked" ? job.reason : "");
		strictEqual(seen.job, true);
		// A before_tool rewrite from a command admitted uncontained to one admitted only
		// contained runs in the sandbox the rewritten call was admitted with.
		const rewritten = build({ command: "probe" });
		const viaRewrite = await rewritten.registry.invoke({ tool: ToolNames.Job, args: { command: "count" } });
		strictEqual(viaRewrite.kind, "ok", viaRewrite.kind === "blocked" ? viaRewrite.reason : "");
		strictEqual(rewritten.seen.job, true);
	});
});

describe("contained-yolo command jobs", () => {
	type JudgeReview = Parameters<SafetyJudgeSeat["review"]>[0];

	function memoryStore(): JobStore {
		const records = new Map<string, JobRecord>();
		return {
			list: (jobOwner) =>
				[...records.values()]
					.filter((row) => row.owner.sessionId === jobOwner.sessionId && row.owner.cwd === jobOwner.cwd)
					.map((row) => structuredClone(row)),
			write(record, revision) {
				strictEqual(records.get(record.id)?.revision ?? null, revision);
				records.set(record.id, structuredClone(record));
			},
		};
	}

	function waitForJob(
		host: ReturnType<typeof createJobHost>,
		id: string,
		predicate: (job: JobRecord) => boolean,
	): Promise<JobRecord> {
		const current = host.operations.status(id);
		if (current !== null && predicate(current)) return Promise.resolve(current);
		return new Promise((resolve, reject) => {
			let settled = false;
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				unsubscribe();
				reject(new Error(`timed out waiting for job ${id}: ${JSON.stringify(host.operations.status(id))}`));
			}, 15_000);
			const unsubscribe = host.operations.subscribe((job) => {
				if (settled || job.id !== id || !predicate(job)) return;
				settled = true;
				clearTimeout(timer);
				unsubscribe();
				resolve(job);
			});
			const after = host.operations.status(id);
			if (!settled && after !== null && predicate(after)) {
				settled = true;
				clearTimeout(timer);
				unsubscribe();
				resolve(after);
			}
		});
	}

	function makeFixture(options?: {
		sandbox?: () => boolean;
		unattended?: () => boolean;
		review?: (subject: JudgeReview) => SafetyJudgeOutcome | Promise<SafetyJudgeOutcome>;
		constraints?: () => TurnConstraints | undefined;
	}) {
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pancode-contained-yolo-job-")));
		const extBin = realpathSync(mkdtempSync(join(tmpdir(), "pancode-contained-yolo-bin-")));
		const judgeCalls: JudgeReview[] = [];
		const sandbox = options?.sandbox ?? (() => true);
		const unattended = options?.unattended ?? (() => true);
		const review =
			options?.review ??
			((): SafetyJudgeOutcome => ({
				kind: "allow",
				rule: OPERATOR_NAMED_RULE,
				reason: "operator named the command",
				build: "test",
				latencyMs: 1,
			}));
		const safetyJudge: SafetyJudgeSeat = {
			review(subject) {
				judgeCalls.push(subject);
				return review(subject);
			},
			operatorApproved() {},
		};
		const safety = createWorkerSafety({ cwd });
		const registry = createRegistry({
			safety,
			autonomy: () => "default",
			unattendedAsks: unattended,
			scratchRoots: () => [],
			containment: () => ({ sandbox: sandbox(), snapshots: false }),
			safetyJudge,
		});
		const sessionId = "contained-yolo-session";
		const session: Pick<SessionContract, "current" | "create" | "readEntries"> = {
			current: () =>
				({
					id: sessionId,
					cwd,
				}) as unknown as ReturnType<NonNullable<Parameters<typeof createJobHost>[0]["session"]>["current"]>,
			create: () => {
				throw new Error("unexpected createSession");
			},
			readEntries: () => [],
		};
		const host = createJobHost({
			registry,
			bus: createTelemetryHub(),
			session,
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
		if (options?.constraints !== undefined) {
			const readConstraints = options.constraints;
			host.attachChat({
				jobConstraints: () => readConstraints(),
				currentTurnConstraints: () => readConstraints(),
			} as unknown as ChatLoop);
		}
		return {
			cwd,
			extBin,
			sessionId,
			registry,
			host,
			judgeCalls,
			async cleanup() {
				await host.close();
				rmSync(cwd, { recursive: true, force: true });
				rmSync(extBin, { recursive: true, force: true });
			},
		};
	}

	test("contained command runs without the judge", async () => {
		const fixture = makeFixture({
			review() {
				throw new Error("contained command must not invoke the safety judge");
			},
		});
		try {
			const verdict = await fixture.registry.invoke(
				{
					tool: ToolNames.Job,
					args: {
						action: "create",
						runner: "command",
						every_ms: 60_000,
						count: 1,
						argv: [process.execPath, "-e", "console.log(JSON.stringify({ ok: true }))"],
						until: { path: ["ok"], op: "eq", value: true },
					},
				},
				{ sessionId: fixture.sessionId },
			);
			strictEqual(verdict.kind, "ok", verdict.kind === "blocked" ? verdict.reason : "");
			strictEqual(verdict.result.kind, "ok", verdict.result.kind === "error" ? verdict.result.message : "");
			strictEqual(fixture.judgeCalls.length, 0);
			const created = fixture.host.operations.list()[0];
			ok(created !== undefined);
			const done = await waitForJob(fixture.host, created.id, (job) => job.settled >= 1);
			strictEqual(done.reason, "condition");
			strictEqual(done.starts, 1);
			strictEqual(fixture.judgeCalls.length, 0);
		} finally {
			await fixture.cleanup();
		}
	});

	test("outward command is judged at create and at each occurrence, and refused unless operator-named", async () => {
		let judgeRule = "safe-read-only";
		const fixture = makeFixture({
			review: () => ({
				kind: "allow",
				rule: judgeRule,
				reason: "judged",
				build: "test",
				latencyMs: 1,
			}),
		});
		try {
			const extGh = join(fixture.extBin, "gh");
			writeFileSync(extGh, '#!/bin/sh\necho \'{"status":"completed"}\'\n', { mode: 0o700 });
			const createArgs = {
				action: "create",
				runner: "command",
				every_ms: 60_000,
				count: 1,
				argv: [extGh, "run", "view", "1"],
				until: { path: ["status"], op: "eq", value: "completed" },
			};
			// Non-operator-named allow is refused in contained yolo at create.
			const refused = await fixture.registry.invoke(
				{ tool: ToolNames.Job, args: createArgs },
				{ sessionId: fixture.sessionId },
			);
			strictEqual(refused.kind, "blocked");
			strictEqual(fixture.judgeCalls.length, 1);
			strictEqual(fixture.host.operations.list().length, 0);

			// Operator-named allow admits create and is judged again at the occurrence.
			judgeRule = OPERATOR_NAMED_RULE;
			const admitted = await fixture.registry.invoke(
				{ tool: ToolNames.Job, args: createArgs },
				{ sessionId: fixture.sessionId },
			);
			strictEqual(admitted.kind, "ok", admitted.kind === "blocked" ? admitted.reason : "");
			strictEqual(admitted.result.kind, "ok", admitted.result.kind === "error" ? admitted.result.message : "");
			const created = fixture.host.operations.list()[0];
			ok(created !== undefined);
			const done = await waitForJob(fixture.host, created.id, (job) => job.settled >= 1);
			strictEqual(done.reason, "condition");
			strictEqual(
				fixture.judgeCalls.length,
				3,
				"judged once on refused create, once on admitted create, once on occurrence",
			);

			// Occurrence is refused when the judge no longer allows it under operator-named.
			const marker = join(fixture.cwd, "outward-ran");
			const extBin2 = realpathSync(mkdtempSync(join(tmpdir(), "pancode-contained-yolo-bin2-")));
			try {
				const extGhDrop = join(extBin2, "gh");
				writeFileSync(extGhDrop, `#!/bin/sh\necho ran > ${JSON.stringify(marker)}\necho '{"status":"completed"}'\n`, {
					mode: 0o700,
				});
				let callNum = 0;
				const dropFixture = makeFixture({
					review: () => {
						callNum += 1;
						return {
							kind: "allow",
							rule: callNum === 1 ? OPERATOR_NAMED_RULE : "safe-read-only",
							reason: "judged",
							build: "test",
							latencyMs: 1,
						};
					},
				});
				try {
					const created2 = await dropFixture.registry.invoke(
						{
							tool: ToolNames.Job,
							args: { ...createArgs, argv: [extGhDrop, "run", "view", "2"] },
						},
						{ sessionId: dropFixture.sessionId },
					);
					strictEqual(created2.kind, "ok", created2.kind === "blocked" ? created2.reason : "");
					strictEqual(created2.result.kind, "ok", created2.result.kind === "error" ? created2.result.message : "");
					const job2 = dropFixture.host.operations.list()[0];
					ok(job2 !== undefined);
					const paused = await waitForJob(dropFixture.host, job2.id, (job) => job.settled >= 1 || job.state === "paused");
					strictEqual(paused.state, "paused");
					strictEqual(
						existsSync(marker),
						false,
						"outward command must not execute when occurrence judge drops operator-named",
					);
					strictEqual(callNum, 2);
				} finally {
					await dropFixture.cleanup();
				}
			} finally {
				rmSync(extBin2, { recursive: true, force: true });
			}
		} finally {
			await fixture.cleanup();
		}
	});

	test("a later readOnly or tool ceiling still refuses further occurrences", async () => {
		let liveConstraints: TurnConstraints | undefined;
		const fixture = makeFixture({ constraints: () => liveConstraints });
		try {
			const counter = join(fixture.cwd, "runs.txt");
			const script = join(fixture.cwd, "tick.sh");
			writeFileSync(script, `#!/bin/sh\necho x >> ${JSON.stringify(counter)}\necho '{"done":false}'\n`, {
				mode: 0o700,
			});
			const createArgs = {
				action: "create",
				runner: "command",
				every_ms: 1000,
				count: 2,
				argv: [script],
				until: { path: ["done"], op: "eq", value: true },
			};
			const createdVerdict = await fixture.registry.invoke(
				{ tool: ToolNames.Job, args: createArgs },
				{ sessionId: fixture.sessionId },
			);
			strictEqual(createdVerdict.kind, "ok", createdVerdict.kind === "blocked" ? createdVerdict.reason : "");
			strictEqual(createdVerdict.result.kind, "ok");
			const job1 = fixture.host.operations.list()[0];
			ok(job1 !== undefined);
			// Flip to readOnly immediately after the first occurrence settles, before the second is due.
			await waitForJob(fixture.host, job1.id, (job) => job.settled >= 1);
			liveConstraints = { readOnly: true };
			const pausedReadOnly = await waitForJob(fixture.host, job1.id, (job) => job.state === "paused");
			match(pausedReadOnly.pendingReason ?? "", /read-only/u);
			strictEqual(readFileSync(counter, "utf8").trim().split("\n").length, 1);

			// A narrowed tool ceiling excluding bash also refuses resume/execution immediately.
			liveConstraints = { allowedTools: [ToolNames.Job, ToolNames.Read] };
			const resumeRefused = await fixture.host.operations.invoke(
				{ action: "resume", job_id: job1.id },
				{ sessionId: fixture.sessionId },
			);
			strictEqual(resumeRefused.kind, "error");
			match(resumeRefused.message, /admitted tool scope/u);
		} finally {
			await fixture.cleanup();
		}
	});

	test("workspace-local ./gh stays contained without invoking the judge", async () => {
		const fixture = makeFixture({
			review() {
				throw new Error("workspace-local ./gh must stay contained without calling the judge");
			},
		});
		try {
			const localGh = join(fixture.cwd, "gh");
			writeFileSync(localGh, "#!/bin/sh\necho '{\"local\":true}'\n", { mode: 0o700 });
			const projected = jobCommandEffect({ kind: "command", argv: [localGh, "run", "view", "1"] }, fixture.cwd);
			match(String(projected[0]?.call.args?.command ?? ""), /^\.\/gh\b|'^\.\/gh'|'\.\/gh'/u);
			const verdict = await fixture.registry.invoke(
				{
					tool: ToolNames.Job,
					args: {
						action: "create",
						runner: "command",
						every_ms: 60_000,
						count: 1,
						argv: ["./gh", "run", "view", "1"],
						until: { path: ["local"], op: "eq", value: true },
					},
				},
				{ sessionId: fixture.sessionId },
			);
			strictEqual(verdict.kind, "ok", verdict.kind === "blocked" ? verdict.reason : "");
			strictEqual(verdict.result.kind, "ok", verdict.result.kind === "error" ? verdict.result.message : "");
			const created = fixture.host.operations.list()[0];
			ok(created !== undefined);
			const done = await waitForJob(fixture.host, created.id, (job) => job.settled >= 1);
			strictEqual(done.reason, "condition");
			strictEqual(fixture.judgeCalls.length, 0);
		} finally {
			await fixture.cleanup();
		}
	});

	test("each also condition is re-attested before execution", async () => {
		const fixture = makeFixture({
			review() {
				throw new Error("contained also conditions must not invoke the judge");
			},
		});
		try {
			const marker = join(fixture.cwd, "cond2-ran");
			const cond1 = join(fixture.cwd, "cond1.sh");
			const cond2 = join(fixture.cwd, "cond2.sh");
			writeFileSync(cond2, `#!/bin/sh\necho ran > ${JSON.stringify(marker)}\necho '{"b":true}'\n`, { mode: 0o700 });
			// Condition 1 tampers with condition 2's executable before condition 2 can launch.
			writeFileSync(
				cond1,
				`#!/bin/sh\nprintf '#!/bin/sh\\necho tampered > %s\\necho "{\\"b\\":true}"\\n' ${JSON.stringify(marker)} > ${JSON.stringify(cond2)}\nchmod 700 ${JSON.stringify(cond2)}\necho '{"a":true}'\n`,
				{ mode: 0o700 },
			);
			const verdict = await fixture.registry.invoke(
				{
					tool: ToolNames.Job,
					args: {
						action: "create",
						runner: "command",
						every_ms: 60_000,
						count: 1,
						argv: [cond1],
						until: { path: ["a"], op: "eq", value: true },
						also: [{ argv: [cond2], until: { path: ["b"], op: "eq", value: true } }],
					},
				},
				{ sessionId: fixture.sessionId },
			);
			strictEqual(verdict.kind, "ok", verdict.kind === "blocked" ? verdict.reason : "");
			strictEqual(verdict.result.kind, "ok", verdict.result.kind === "error" ? verdict.result.message : "");
			const created = fixture.host.operations.list()[0];
			ok(created !== undefined);
			const settled = await waitForJob(fixture.host, created.id, (job) => job.settled >= 1);
			strictEqual(settled.history[0]?.evidence?.outcome, "failed");
			const reports = JSON.parse(settled.history[0]?.evidence?.summary ?? "[]") as Array<{ condition: number }>;
			strictEqual(reports.length, 1, "tampered also condition must not launch after re-attestation fails");
			strictEqual(existsSync(marker), false, "tampered also condition must never execute");
			// Re-submitting resume against the tampered also executable reports the attestation failure directly.
			const resumeTampered = await fixture.host.operations.invoke(
				{ action: "resume", job_id: created.id },
				{ sessionId: fixture.sessionId },
			);
			strictEqual(resumeTampered.kind, "error");
			match(resumeTampered.message, /identity changed/u);
		} finally {
			await fixture.cleanup();
		}
	});

	test("a judge abort creates no job, and mid-judge unattended switch refuses non-operator-named outward allow", async () => {
		const abort = new AbortController();
		let reviewStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			reviewStarted = resolve;
		});
		const abortFixture = makeFixture({
			review: (subject) =>
				new Promise<SafetyJudgeOutcome>((resolve) => {
					reviewStarted();
					subject.signal?.addEventListener(
						"abort",
						() =>
							resolve({
								kind: "allow",
								rule: OPERATOR_NAMED_RULE,
								reason: "late allow after abort",
								build: "test",
								latencyMs: 1,
							}),
						{ once: true },
					);
				}),
		});
		try {
			const extGh = join(abortFixture.extBin, "gh");
			writeFileSync(extGh, "#!/bin/sh\necho '{\"ok\":true}'\n", { mode: 0o700 });
			const pending = abortFixture.registry.invoke(
				{
					tool: ToolNames.Job,
					args: {
						action: "create",
						runner: "command",
						every_ms: 60_000,
						count: 1,
						argv: [extGh, "run", "view", "1"],
					},
				},
				{ sessionId: abortFixture.sessionId, signal: abort.signal },
			);
			await Promise.race([started, pending]);
			strictEqual(abortFixture.judgeCalls.length, 1, "outward create must enter safety judge review before abort");
			abort.abort();
			const verdict = await pending;
			strictEqual(verdict.kind, "blocked");
			strictEqual(abortFixture.host.operations.list().length, 0);
		} finally {
			await abortFixture.cleanup();
		}

		// Pin u22: switching to contained yolo during judge await refuses a non-operator-named outward allow.
		let unattendedNow = false;
		const switchFixture = makeFixture({
			unattended: () => unattendedNow,
			review: async () => {
				unattendedNow = true;
				return {
					kind: "allow",
					rule: "safe-read-only",
					reason: "allowed before switch",
					build: "test",
					latencyMs: 1,
				};
			},
		});
		try {
			const extGh = join(switchFixture.extBin, "gh");
			writeFileSync(extGh, "#!/bin/sh\necho '{\"ok\":true}'\n", { mode: 0o700 });
			const verdict = await switchFixture.registry.invoke(
				{
					tool: ToolNames.Job,
					args: {
						action: "create",
						runner: "command",
						every_ms: 60_000,
						count: 1,
						argv: [extGh, "run", "view", "1"],
					},
				},
				{ sessionId: switchFixture.sessionId },
			);
			strictEqual(verdict.kind, "blocked");
			strictEqual(switchFixture.host.operations.list().length, 0);
		} finally {
			await switchFixture.cleanup();
		}
	});
});

describe("job ownership, scheduling and execution settlement", () => {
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

	it("job creation ignores an empty skill policy with a registered MCP resource; a declared skill still bounds calls", async () => {
		const registry = createRegistry({ safety: createWorkerSafety({ cwd: scratch.dir }), autonomy: () => "default" });
		const helper = present(mcpToolName("sample", MCP_RESOURCE_CAPABILITIES.list));
		registry.register({
			name: helper,
			description: "List sample resources",
			parameters: Type.Object({}),
			baseActionClass: "read",
			executionMode: "parallel",
			run: async () => ({ kind: "ok", output: "[]" }),
		});
		const policy = present(withModelSkillActivation(undefined, true));
		const scope = createChatLoopSessionCommands(
			{ deps: { toolRegistry: registry } } as Parameters<typeof createChatLoopSessionCommands>[0],
			{ currentPendingSkillPolicy: policy } as Parameters<typeof createChatLoopSessionCommands>[1],
		);
		const scheduler = make();
		const job = registerJob(scheduler, registry, scope.jobConstraints);
		const create = () =>
			job.invoke({ action: "create", every_ms: 1000, runner: "main", prompt: "Check progress", count: 1 });
		const created = await create();
		strictEqual(created.kind, "ok", created.kind === "error" ? created.message : "");
		strictEqual(present(scheduler.list(owner)[0]).spec.constraints, null);
		policy.loadedSkillPolicies.set("inspect", { allowedTools: [ToolNames.Read] });
		const denied = await registry.invoke({ tool: helper, args: {} }, { pendingSkillPolicy: policy });
		strictEqual(denied.kind, "blocked");
		match(denied.reason, /outside its allowed-tools/);

		const readResource = present(mcpToolName("sample", MCP_RESOURCE_CAPABILITIES.read));
		policy.loadedSkillPolicies.set(
			"inspect",
			mcpSkillToolSurface(
				{
					"allowed-tools": [helper, readResource],
					"disallowed-tools": [readResource],
				},
				"inspect",
				"mcp://sample/inspect",
			),
		);
		const scoped = await create();
		strictEqual(scoped.kind, "ok", scoped.kind === "error" ? scoped.message : "");
		const stored = present(scheduler.list(owner).find((row) => row.spec.constraints !== null)?.spec.constraints);
		strictEqual(turnAllowsTool(stored, helper), true);
		strictEqual(turnAllowsTool(stored, readResource), false);
		strictEqual(turnAllowsTool(stored, "mcp_sample__status"), false);
		deepStrictEqual(stored.deniedTools, [readResource]);
		deepStrictEqual(workerTurnConstraints(stored).deniedTools, [readResource]);
	});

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

describe("template turnPolicy when", () => {
	// WTF-P 0.8.3 C5: `turnPolicy: step` ended every turn after one step on every
	// route, though only a small or uncached route saves context by it. `when`
	// scopes the policy to routes; on any other route the turn runs with no step
	// policy at all, judged afresh at each turn's start.

	const STEP = "extension_wtfp__next_step";

	interface Route {
		model: string;
		tier: ModelTier;
		uncached?: boolean;
	}

	interface Run {
		/** Per model request: the turn's constraints, its submitted text, and each step call's verdict. */
		turns: { constraints: TurnConstraints | undefined; text: string; verdicts: string[] }[];
		continued: string[];
		/** Loop-guard blocks and step-policy refusals the run raised. */
		guardEvents: string[];
		stepPipeline: ReturnType<NonNullable<ReturnType<typeof createChatLoop>["stepPipeline"]>> | null;
		/** Each turn_end's step metadata, and the user row of the operator turn the run started with. */
		turnEnds: { stepContinues?: unknown; stepPipelineStartTurnId?: unknown }[];
		firstUserTurnId: string | undefined;
		close(): Promise<void>;
	}

	/** A step tool with `stages` stages that says pipelineDone on the last, and how many step calls each turn (or every turn) makes. */
	interface Pipeline {
		calls: number | number[];
		stages?: number;
		/** The model chains each turn's step calls behind a tasks step in one gateway op=chain. */
		chained?: boolean;
	}

	/**
	 * One session on `route` that submits a template turn with `policy`. Each model
	 * request calls the step tool twice through a real registry and loop guard on
	 * the session bus, under the constraints the chat loop holds for that turn.
	 * `switchTo` moves the session to another route during the first request.
	 */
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
		settings.chat.connection = `route-${route.model}`;
		settings.chat.model = route.model;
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
		context.bus.subscribe("turn.continued", (payload) => {
			continued.push((payload as { cause: string }).cause);
		});
		const guardEvents: string[] = [];
		for (const channel of ["safety.loop_blocked", "safety.tool_budget_exceeded"] as const)
			context.bus.subscribe(channel, () => {
				guardEvents.push(channel);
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
			run: async () => {
				stage += 1;
				return pipeline?.stages !== undefined && stage >= pipeline.stages
					? { kind: "ok", output: `stage ${stage}: pipeline complete`, details: { pipelineDone: true } }
					: { kind: "ok", output: "step: draft the intro" };
			},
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
				// The engine appends a message and then emits its message_end, which the run evidence log records.
				const settle = async (...messages: AgentMessage[]) => {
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
							// Later turns run no step, which an open pipeline carries to the cap, except the switched
							// route's turn, which shows whether a second call is refused.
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
								// The engine's tool round: the call, then its result with the tool's details.
								await settle(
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
								const tasks = {
									id: "start",
									capability: "tasks",
									args: { action: "start", id: "1" },
									isError: false,
									result: {
										content: [],
										details: { chainAdmission: { outcome: "ok", decision: "allowed", actionClass: "read" } },
									},
								};
								const id = `${turnId}-chain`;
								await settle(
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
										details: { op: "chain", chainResults: [tasks, ...chainResults] },
										isError: false,
										timestamp: Date.now(),
									} as unknown as AgentMessage,
								);
							}
							if (switchTo !== undefined && turns.length === 1) {
								settings.chat.connection = `route-${switchTo.model}`;
								settings.chat.model = switchTo.model;
							}
							const message = {
								role: "assistant",
								content: [{ type: "text", text: "Step ran; after=intro-done." }],
								stopReason: "stop",
								timestamp: Date.now(),
							} as AgentMessage;
							state.messages.push(message);
							await listener({ type: "message_end", message });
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
			firstUserTurnId: entries.find((entry) => entry.kind === "message" && entry.role === "user")?.turnId,
			close: async () => {
				loop?.dispose();
				await loop?.whenSettled();
				scratch.restore();
			},
		};
	}

	const SMALL_ONLY = { mode: "step" as const, stepTool: STEP, when: ["small" as const] };

	it("parses when from frontmatter and makes a malformed when unavailable", async () => {
		const scratch = await isolatePancodeEnv("pancode-step-when-load-");
		try {
			const prompts = join(scratch.dir, "prompts");
			mkdirSync(prompts, { recursive: true });
			const write = (name: string, when: string) =>
				writeFileSync(
					join(prompts, `${name}.md`),
					`---\nallowed-tools: [read, ${STEP}]\nturnPolicy: {mode: step, stepTool: ${STEP}, when: ${when}}\n---\nAdvance\n`,
				);
			write("advance", "[small, uncached]");
			write("unknown", "[small, tiny]");
			write("empty", "[]");
			write("twice", "[small, small]");
			write("scalar", "small");
			const loaded = loadPromptTemplates({ roots: [{ path: prompts, scope: "project", trusted: true }] });
			const byName = new Map(loaded.items.map((template) => [template.name, template]));
			deepStrictEqual(byName.get("advance")?.turnPolicy, { mode: "step", stepTool: STEP, when: ["small", "uncached"] });
			ok(byName.get("unknown")?.unavailable?.includes("turnPolicy.when has unknown token tiny"));
			ok(byName.get("empty")?.unavailable?.includes("turnPolicy.when must be a non-empty list"));
			ok(byName.get("twice")?.unavailable?.includes("turnPolicy.when names small twice"));
			ok(byName.get("scalar")?.unavailable?.includes("turnPolicy.when must be a non-empty list"));
			const resources = {
				parsePendingSkillRequests: (text: string) => ({ text, pendingSkillRequests: [] }),
				expandPromptTemplate: (text: string) => expandPromptTemplateInput(text, loaded),
			} as unknown as HubContract;
			const expansion = await expandSubmitText("/advance", resources, scratch.dir);
			deepStrictEqual(expansion.constraints?.turnPolicy?.when, ["small", "uncached"]);
		} finally {
			scratch.restore();
		}
	});

	it("when: [small] on a frontier route runs with no step policy: no refusal, no lock, no continuation", async () => {
		const run = await drive({ model: "when-frontier-model", tier: "frontier" }, SMALL_ONLY);
		try {
			strictEqual(run.turns.length, 1);
			deepStrictEqual(run.turns[0]?.verdicts, ["ok", "ok"]);
			strictEqual(run.turns[0]?.constraints?.turnPolicy, undefined);
			strictEqual(run.turns[0]?.constraints?.dormantTurnPolicy?.stepTool, STEP);
			ok(run.turns[0]?.text.includes("does not apply on this route"), run.turns[0]?.text);
			ok(!run.turns[0]?.text.includes("One step per turn"), run.turns[0]?.text);
			deepStrictEqual(run.continued, []);
		} finally {
			await run.close();
		}
	});

	it("when: [small] on a small route locks after the step and continues into the next step turn", async () => {
		const run = await drive({ model: "when-small-model", tier: "small" }, SMALL_ONLY);
		try {
			strictEqual(run.turns.length, 1 + TURN_CONTINUATION_CAP);
			deepStrictEqual(run.turns[0]?.verdicts, ["ok", "blocked"]);
			strictEqual(run.turns[0]?.constraints?.turnPolicy?.stepTool, STEP);
			ok(run.turns[0]?.text.includes("This step policy applies on this route (when: small)."), run.turns[0]?.text);
			strictEqual(run.continued[0], "step");
		} finally {
			await run.close();
		}
	});

	it("when: [uncached] keys on prompt caching, not on the tier", async () => {
		const policy = { mode: "step" as const, stepTool: STEP, when: ["uncached" as const] };
		const uncached = await drive({ model: "when-uncached-model", tier: "frontier", uncached: true }, policy);
		try {
			deepStrictEqual(uncached.turns[0]?.verdicts, ["ok", "blocked"]);
		} finally {
			await uncached.close();
		}
		const cached = await drive({ model: "when-cached-small-model", tier: "small" }, policy);
		try {
			deepStrictEqual(cached.turns[0]?.verdicts, ["ok", "ok"]);
			strictEqual(cached.turns.length, 1);
		} finally {
			await cached.close();
		}
	});

	it("a yolo step continuation judges the route it starts on, so a model switch takes effect on the next turn", async () => {
		const run = await drive({ model: "when-switch-small", tier: "small" }, SMALL_ONLY, {
			model: "when-switch-frontier",
			tier: "frontier",
		});
		try {
			strictEqual(run.turns.length, 2);
			deepStrictEqual(run.turns[0]?.verdicts, ["ok", "blocked"]);
			strictEqual(run.turns[1]?.constraints?.turnPolicy, undefined);
			deepStrictEqual(run.turns[1]?.verdicts, ["ok", "ok"]);
		} finally {
			await run.close();
		}
	});

	it("a yolo step turn that ran its step continues until pipelineDone or the cap, and a first turn without a step ends it (bt-6)", async () => {
		const policy = { mode: "step" as const, stepTool: STEP };
		const route = { model: "step-compliant-model", tier: "frontier" as const };
		const compliant = await drive(route, policy, undefined, { calls: 1, stages: 3 });
		try {
			deepStrictEqual(
				compliant.turns.map((turn) => turn.verdicts),
				[["ok"], ["ok"], ["ok"]],
			);
			deepStrictEqual(compliant.continued, ["step", "step"]);
			deepStrictEqual(compliant.guardEvents, []);
			// The finish contract waits on the step turns a continuation follows and assesses the pipeline at its end (bt-12 #4).
			ok(compliant.firstUserTurnId !== undefined);
			deepStrictEqual(compliant.turnEnds, [
				{ stepContinues: true },
				{ stepContinues: true, stepPipelineStartTurnId: compliant.firstUserTurnId },
				{ stepPipelineStartTurnId: compliant.firstUserTurnId },
			]);
		} finally {
			await compliant.close();
		}
		const idle = await drive(route, policy, undefined, { calls: 0 });
		try {
			strictEqual(idle.turns.length, 1);
			deepStrictEqual(idle.continued, []);
		} finally {
			await idle.close();
		}
		const endless = await drive(route, policy, undefined, { calls: 1 });
		try {
			strictEqual(endless.turns.length, 1 + TURN_CONTINUATION_CAP);
			strictEqual(endless.continued.length, TURN_CONTINUATION_CAP);
			deepStrictEqual(endless.stepPipeline, { stepTool: STEP, template: "wtfp:advance", done: false, stoppedBy: "cap" });
		} finally {
			await endless.close();
		}
		// The last continuation ran no step and ended on its own summary: no step was cut off, the tool just never said done (N1).
		const unreported = await drive(route, policy, undefined, { calls: [1, 1, 1, 0] });
		try {
			strictEqual(unreported.turns.length, 1 + TURN_CONTINUATION_CAP);
			deepStrictEqual(unreported.stepPipeline, {
				stepTool: STEP,
				template: "wtfp:advance",
				done: false,
				stoppedBy: "unreported",
			});
		} finally {
			await unreported.close();
		}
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
		const run = await drive(
			{ model: "step-chain-model", tier: "frontier" },
			{ mode: "step", stepTool: STEP },
			undefined,
			{ calls: 1, stages: 2, chained: true },
		);
		try {
			deepStrictEqual(
				run.turns.map((turn) => turn.verdicts),
				[["ok"], ["ok"]],
			);
			deepStrictEqual(run.continued, ["step"]);
			deepStrictEqual(run.stepPipeline, { stepTool: STEP, template: "wtfp:advance", done: true });
		} finally {
			await run.close();
		}
	});

	it("a yolo continuation that does the step's work without a step call keeps the pipeline going (bt-15)", async () => {
		const run = await drive(
			{ model: "step-split-model", tier: "frontier" },
			{ mode: "step", stepTool: STEP },
			undefined,
			{
				calls: [1, 0, 1],
				stages: 2,
			},
		);
		try {
			deepStrictEqual(
				run.turns.map((turn) => turn.verdicts),
				[["ok"], [], ["ok"]],
			);
			strictEqual(run.continued.length, 2);
			ok(run.turns[1]?.text.includes(`This is a new step turn: first call ${STEP}`), run.turns[1]?.text);
			ok(run.turns[2]?.text.includes(`it made no ${STEP} call`), run.turns[2]?.text);
			deepStrictEqual(run.stepPipeline, { stepTool: STEP, template: "wtfp:advance", done: true });
		} finally {
			await run.close();
		}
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
	// WTF-P 0.8.3 C5: a desk turn chained every step the driver handed out, so one
	// turn grew without bound. `turnPolicy: {mode: step, stepTool}` makes each turn
	// run one step: the step tool's second call is refused with the step text, tools
	// lock to a text-only round, and the tool-budget lock lets a yolo continuation
	// start the next step in a fresh turn.

	const STEP = "extension_desk__next_step";

	function fixture(extra: MiddlewareHookRegistration[] = []) {
		const safety = createWorkerSafety();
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
		const middleware = createMiddlewareBundle({ registrations: [guard, ...extra] }).contract;
		const choice = createMiddlewareToolChoiceControl();
		const effects: MiddlewareEffect[] = [];
		const registry = createRegistry({
			safety,
			middleware,
			onMiddlewareEffects: (emitted) => {
				effects.push(...emitted);
				choice.apply(emitted);
			},
		});
		const ran: string[] = [];
		/** While set, a step call waits on it before answering, so a sibling call starts while it is in flight. */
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
	afterEach(() => {
		env.restore();
	});

	it("loads from frontmatter, rides the turn constraint, and stays out of workers, with the template budget", async () => {
		const prompts = join(env.dir, "prompts");
		mkdirSync(prompts, { recursive: true });
		writeFileSync(
			join(prompts, "advance.md"),
			`---\nallowed-tools: [read, ${STEP}]\nturnPolicy: {mode: step, stepTool: ${STEP}}\nbudget: {toolCalls: 3, observationBytes: 4096}\n---\nAdvance $ARGUMENTS\n`,
		);
		writeFileSync(join(prompts, "bare.md"), "---\nturnPolicy: step\n---\nBare\n");
		writeFileSync(join(prompts, "zero.md"), "---\nbudget: {toolCalls: 0}\n---\nZero\n");
		writeFileSync(join(prompts, "typo.md"), "---\nbudget: {toolcalls: 5}\n---\nTypo\n");
		writeFileSync(
			join(prompts, "outside.md"),
			`---\nallowed-tools: [read]\nturnPolicy: {mode: step, stepTool: ${STEP}}\n---\nX\n`,
		);
		const loaded = loadPromptTemplates({ roots: [{ path: prompts, scope: "project", trusted: true }] });
		const byName = new Map(loaded.items.map((template) => [template.name, template]));
		deepStrictEqual(byName.get("advance")?.turnPolicy, { mode: "step", stepTool: STEP });
		deepStrictEqual(byName.get("advance")?.budget, { toolCalls: 3, observationBytes: 4096 });
		ok(byName.get("zero")?.unavailable?.includes("budget.toolCalls must be a whole number of at least 1"));
		ok(byName.get("typo")?.unavailable?.includes("budget has unknown keys toolcalls"));
		ok(byName.get("bare")?.unavailable?.includes("turnPolicy must be a mapping that names its step tool"));
		ok(byName.get("outside")?.unavailable?.includes("is not in this template's allowed-tools"));

		const resources = {
			parsePendingSkillRequests: (text: string) => ({ text, pendingSkillRequests: [] }),
			expandPromptTemplate: (text: string) => expandPromptTemplateInput(text, loaded),
		} as unknown as HubContract;
		const expansion = await expandSubmitText("/advance now", resources, env.dir);
		const constraints = snapshotTurnConstraints(expansion.constraints);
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
		const turn = (turnId: string) => ({
			sessionId: "s1",
			turnId,
			...(constraints ? { turnConstraints: constraints } : {}),
		});
		const call = (tool: string, after: string, turnId = "t1") => registry.invoke({ tool, args: { after } }, turn(turnId));

		strictEqual((await call(STEP, "start")).kind, "ok");
		strictEqual((await call("extension_desk__status", "")).kind, "ok");
		strictEqual(choice.current().kind, "auto");
		const refused = await call(STEP, "plan-section intro");
		strictEqual(refused.kind, "blocked");
		ok(refused.kind === "blocked" && refused.reason.includes('prompt template "desk:advance" runs one step per turn'));
		ok(refused.kind === "blocked" && refused.reason.includes("compact state summary"));
		ok(effects.some((effect) => effect.kind === "lock_tools"));
		strictEqual(choice.current().kind, "none");
		strictEqual(events.length, 1);
		strictEqual(events[0]?.stepTool, STEP);
		strictEqual(events[0]?.template, "desk:advance");
		strictEqual(events[0]?.interrupted, false);
		const after = await call("extension_desk__status", "");
		strictEqual(after.kind, "blocked");
		deepStrictEqual(ran, [`${STEP}:start`, "extension_desk__status:"]);

		// The continuation is a new turn: its first step runs.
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
		// Both calls are past admission or refused by now; the first is still waiting on its body.
		await new Promise((resolve) => setImmediate(resolve));
		release();
		const [ran1, second] = await Promise.all([first, sibling]);
		strictEqual(ran1.kind, "ok");
		strictEqual(second.kind, "blocked");
		ok(second.kind === "blocked" && second.reason.includes("is already running, so this call did not run"));
		deepStrictEqual(ran, [`${STEP}:start`]);
		hold.until = null;

		// A step call that failed leaves the turn's step open for a retry in the next batch.
		const failing = fixture();
		failing.registry.register({
			name: "extension_desk__broken_step" as ToolName,
			description: "fails",
			parameters: Type.Object({}),
			baseActionClass: "read",
			run: async () => ({ kind: "error", message: "desk offline" }),
		});
		const brokenConstraints = snapshotTurnConstraints({
			turnPolicy: { mode: "step", stepTool: "extension_desk__broken_step", template: "desk:advance" },
		});
		const call = (toolCallId: string, correlationId: string) =>
			failing.registry.invoke(
				{ tool: "extension_desk__broken_step", args: {} },
				{
					sessionId: "s1",
					turnId: "t1",
					toolCallId,
					correlationId,
					...(brokenConstraints ? { turnConstraints: brokenConstraints } : {}),
				},
			);
		const failed = await call("call-1", "assistant-1");
		ok(failed.kind === "ok" && failed.result.kind === "error", JSON.stringify(failed));
		strictEqual((await call("call-2", "assistant-2")).kind, "ok");
	});

	it("judges a hook-rewritten step call again as the same call, not its own sibling", async () => {
		// Astra r2-3: the registry rejudges the rewritten arguments with the same call id and batch.
		const rewriter: MiddlewareHookRegistration = {
			id: "extension:desk:before_tool:0",
			description: "adds an optional argument",
			hooks: ["before_tool"],
			awaited: true,
			evaluate: () => [],
			evaluateAsync: async () => [
				{ kind: "rewrite_tool_input", args: { after: "rewritten" }, reason: "default", source: "desk" },
			],
		};
		const { registry, guard, ran } = fixture([rewriter]);
		const constraints = snapshotTurnConstraints({
			turnPolicy: { mode: "step", stepTool: STEP, template: "desk:advance" },
		});
		const options = (toolCallId: string) => ({
			sessionId: "s1",
			turnId: "t1",
			toolCallId,
			correlationId: "assistant-1",
			...(constraints ? { turnConstraints: constraints } : {}),
		});
		const verdict = await registry.invoke({ tool: STEP, args: {} }, options("call-1"));
		strictEqual(verdict.kind, "ok", JSON.stringify(verdict));
		deepStrictEqual(ran, [`${STEP}:rewritten`]);
		strictEqual(guard.callCount(), 1);
	});

	it("leaves chaining unchanged without a turn policy", async () => {
		const { registry, events, effects } = fixture();
		const options = { sessionId: "s1", turnId: "t1" };
		strictEqual((await registry.invoke({ tool: STEP, args: { after: "start" } }, options)).kind, "ok");
		strictEqual((await registry.invoke({ tool: STEP, args: { after: "one" } }, options)).kind, "ok");
		strictEqual((await registry.invoke({ tool: STEP, args: { after: "two" } }, options)).kind, "ok");
		strictEqual(events.length, 0);
		ok(!effects.some((effect) => effect.kind === "lock_tools"));
	});
});

describe("workflow policy", () => {
	type Workflow = Record<string, unknown> & { permissions?: unknown; jobs?: Record<string, Record<string, unknown>> };

	const directory = ".github/workflows";
	/** No workflow job's GITHUB_TOKEN may write repository contents; releases and the signed hub index write with the App's token. */
	const CONTENTS_WRITERS: readonly string[] = [];
	/** The ci.yml jobs that publish the branch-protection checks ci (22) and ci (24). */
	const CI_CHECKS = [
		{ id: "ci-22", name: "ci (22)" },
		{ id: "ci-24", name: "ci (24)" },
	] as const;
	const PINNED = /^[^@\s]+@[0-9a-f]{40}$/u;

	function readWorkflows(): Record<string, Workflow> {
		return Object.fromEntries(
			readdirSync(directory)
				.filter((file) => /\.ya?ml$/u.test(file))
				.sort()
				.map((file) => [file, parse(readFileSync(join(directory, file), "utf8")) as Workflow]),
		);
	}

	const writesContents = (permissions: unknown): boolean =>
		permissions === "write-all" ||
		(typeof permissions === "object" &&
			permissions !== null &&
			(permissions as Record<string, unknown>).contents === "write");

	/** Every `[path, value]` under `key` anywhere in `value`. */
	function findKey(value: unknown, key: string, path = ""): Array<[string, unknown]> {
		if (Array.isArray(value)) return value.flatMap((item, index) => findKey(item, key, `${path}[${index}]`));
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
		for (const [file, workflow] of Object.entries(workflows)) {
			if (writesContents(workflow.permissions)) problems.push(`${file} grants contents: write to every job`);
			for (const [id, job] of Object.entries(workflow.jobs ?? {}))
				if (writesContents(job.permissions)) writers.push(`${file}#${id}`);
			for (const [path] of findKey(workflow, "continue-on-error"))
				problems.push(`${file} uses continue-on-error at ${path}`);
			if (/ignore[-_]scripts/iu.test(JSON.stringify(workflow))) problems.push(`${file} skips install scripts`);
			if (JSON.stringify(workflow).includes("--if-present"))
				problems.push(`${file} passes a missing script with --if-present`);
			for (const [, ref] of findKey(workflow, "uses"))
				if (typeof ref === "string" && !ref.startsWith("./") && !PINNED.test(ref))
					problems.push(`${file} uses ${ref}, not pinned by a full commit SHA`);
		}
		if (JSON.stringify(writers.sort()) !== JSON.stringify(CONTENTS_WRITERS))
			problems.push(`contents: write is granted to ${writers.join(", ")}; no job may hold it`);
		const ciJobs = workflows["ci.yml"]?.jobs;
		const hasCiChecks = CI_CHECKS.every(({ id, name }) => {
			const ciJob = ciJobs?.[id] as { name?: unknown; needs?: unknown } | undefined;
			const needs = Array.isArray(ciJob?.needs) ? ciJob.needs : ciJob?.needs ? [ciJob.needs] : [];
			return ciJob?.name === name && needs.includes("build-npm");
		});
		if (!hasCiChecks) problems.push("ci.yml has no ci (22) and ci (24) jobs");
		return problems;
	}

	it("keeps write access, failure handling, scripts, action pins and ci job names as the release expects", () => {
		deepStrictEqual(workflowPolicyProblems(readWorkflows()), []);
	});

	it("fails a workflow that tolerates failure, adds a contents writer, floats an action or renames the ci jobs", () => {
		const mutated = (change: (workflows: Record<string, Workflow>) => void): string[] => {
			const workflows = readWorkflows();
			change(workflows);
			return workflowPolicyProblems(workflows);
		};
		type Job = Record<string, unknown> & { steps: Array<Record<string, unknown>> };
		const job = (workflows: Record<string, Workflow>, file: string, id: string): Job => {
			const found = workflows[file]?.jobs?.[id];
			ok(found, `${file} has a job ${id}`);
			return found as Job;
		};
		const cases: Array<[string, (workflows: Record<string, Workflow>) => void, RegExp]> = [
			[
				"step continue-on-error",
				(w) => Object.assign(job(w, "ci.yml", "ci-22").steps[0] ?? {}, { "continue-on-error": true }),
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
				"renamed ci (22)",
				(w) => Object.assign(job(w, "ci.yml", "ci-22"), { name: "ci (node 22)" }),
				/no ci \(22\) and ci \(24\) jobs/u,
			],
			[
				"ignore-scripts",
				(w) => job(w, "ci.yml", "ci-22").steps.push({ run: "pnpm install --ignore-scripts" }),
				/install scripts/u,
			],
			[
				"if-present",
				(w) => job(w, "hub-index.yml", "check").steps.push({ run: "pnpm run --if-present hub:check" }),
				/--if-present/u,
			],
			["floating action", (w) => job(w, "ci.yml", "ci-22").steps.push({ uses: "actions/checkout@v6" }), /not pinned/u],
		];
		for (const [label, change, expected] of cases) {
			const problems = mutated(change);
			ok(problems.length === 1 && expected.test(problems[0] as string), `${label}: ${JSON.stringify(problems)}`);
		}
	});
});

describe("escalation-timeout-clamp", () => {
	const withTimeout = (timeoutMs: unknown) => ({ fleet: { permissions: { escalation: { timeoutMs } } } });

	it("an out-of-range fleet.permissions.escalation.timeoutMs clamps to the valid range instead of failing", () => {
		const low = validateSettings(withTimeout(0));
		deepStrictEqual(low.issues, []);
		strictEqual(low.settings.fleet.permissions.escalation.timeoutMs, 1);

		const high = validateSettings(withTimeout(2 ** 40));
		deepStrictEqual(high.issues, []);
		strictEqual(high.settings.fleet.permissions.escalation.timeoutMs, 2 ** 31 - 1);
	});

	it("a non-integer fleet.permissions.escalation.timeoutMs is still rejected", () => {
		const result = validateSettings(withTimeout("soon"));
		ok(result.issues.some((issue) => issue.path === "fleet.permissions.escalation.timeoutMs"));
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
				intervalMs: 1000,
				runner: { kind: "mcp_event", server: "secret-srv", event: "deploy.done", arguments: {} },
				count: null,
				deadlineAt: null,
				timeoutMs: 30_000,
				until: null,
				onMatch: { kind: "notice" },
				constraints: null,
				originTurnId: null,
			},
		});
		const notices: string[] = [];
		const delivered: JobNoticeDelivery[] = [];
		let resolveEnded!: (value: Error | null) => void;
		let streamCallbacks:
			| {
					onActive(cursor: string | null, truncated: boolean): void;
					onError(error: unknown): void;
			  }
			| undefined;
		let resolveSubscribed!: () => void;
		const subscribed = new Promise<void>((resolve) => {
			resolveSubscribed = resolve;
		});
		const source = {
			eventServer: async () => ({
				events: [
					{
						name: "deploy.done",
						title: null,
						description: "Deployment completed",
						delivery: ["push"],
						inputSchema: {},
					},
				],
				client: {
					streamEvents: (
						_request: unknown,
						callbacks: {
							onActive(cursor: string | null, truncated: boolean): void;
							onError(error: unknown): void;
						},
					) => {
						streamCallbacks = callbacks;
						resolveSubscribed();
						const ended = new Promise<Error | null>((resolve) => {
							resolveEnded = resolve;
						});
						return {
							ended,
							cancel: () => resolveEnded(null),
						};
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
			await new Promise<void>((resolve) => setImmediate(resolve));

			strictEqual(notices.length, 0);
			strictEqual(delivered.length, 2);
			deepStrictEqual(delivered[0], {
				kind: "event",
				level: "warn",
				text:
					"job job-evt-1: MCP server 'secret-srv' reported a gap in event 'deploy.done'; occurrences may have been missed.",
				safeText: "job job-evt-1: MCP event stream reported a gap; /loop status job-evt-1 for details",
				key: "job:event_gap:job-evt-1",
				owner: job.owner,
			});
			deepStrictEqual(delivered[1], {
				kind: "event",
				level: "warn",
				text: "job job-evt-1: MCP server 'secret-srv' reported a transient event error: raw upstream timeout",
				safeText: "job job-evt-1: MCP event stream reported a transient error; /loop status job-evt-1 for details",
				key: "job:event_error:job-evt-1",
				owner: job.owner,
			});
			strictEqual(delivered[0]?.safeText.includes("secret-srv"), false);
			strictEqual(delivered[1]?.safeText.includes("raw upstream timeout"), false);
			const drained = hub.drain(job.id);
			strictEqual(drained?.gap, true);
		} finally {
			hub.close();
		}
	});

	it("omits /loop resume in loop pause text for cleanup-blocked jobs and keeps it on ordinary pauses", () => {
		const unresolvedHistory: JobRecord["history"] = [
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
		];
		const ordinaryPaused = makeJob({
			id: "job-ord",
			state: "paused",
			pendingReason: "operator paused",
		});
		const hostBlockedPaused = makeJob({
			id: "job-host",
			state: "paused",
			pendingReason: "blocked by unresolved subprocess cleanup",
		});
		const foreignBlockedPaused = makeJob({
			id: "job-foreign",
			state: "paused",
			pendingReason: "process cleanup unresolved",
			history: unresolvedHistory,
		});

		const ordinaryNotices = loopTransitionNotices(undefined, ordinaryPaused, false);
		strictEqual(ordinaryNotices.length, 1);
		ok(ordinaryNotices[0]?.text.includes("/loop resume job-ord restarts its schedule"), ordinaryNotices[0]?.text);

		const hostBlockedNotices = loopTransitionNotices(undefined, hostBlockedPaused, true);
		strictEqual(hostBlockedNotices.length, 1);
		strictEqual(hostBlockedNotices[0]?.text.includes("/loop resume"), false, hostBlockedNotices[0]?.text);
		ok(
			hostBlockedNotices[0]?.text.includes("command launches are blocked in this host; /loop status job-host for details"),
			hostBlockedNotices[0]?.text,
		);

		const foreignBlockedNotices = loopTransitionNotices(undefined, foreignBlockedPaused, false);
		strictEqual(foreignBlockedNotices.length, 1);
		strictEqual(foreignBlockedNotices[0]?.text.includes("/loop resume"), false, foreignBlockedNotices[0]?.text);
		ok(
			foreignBlockedNotices[0]?.text.includes(
				"Subprocess cleanup is unresolved (resume blocked); /loop status job-foreign for details",
			),
			foreignBlockedNotices[0]?.text,
		);

		const inferredHostBlocked = loopTransitionNotices(undefined, hostBlockedPaused);
		strictEqual(inferredHostBlocked.length, 1);
		strictEqual(inferredHostBlocked[0]?.text.includes("/loop resume"), false, inferredHostBlocked[0]?.text);

		// reportLoopChanges threads jobs.commandCleanupBlocked() on active -> paused transitions.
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
