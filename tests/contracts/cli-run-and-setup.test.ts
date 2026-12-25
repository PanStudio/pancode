// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert, { deepStrictEqual, match, ok, rejects, strictEqual } from "node:assert/strict";
import { type ChildProcess, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { describe, it, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Interview, InterviewAnswer } from "@pancode/sdk/extension";
import { isAnswerDelivered } from "@pancode/sdk/run-result";
import { currentState, readBlobHistory } from "@pancode/store";
import { Value } from "typebox/value";
import { readSetupStatus } from "../../apps/pancode-gui/server/pancode/adapters/setup-status.js";
import { firstMissing } from "../../src/cli/default-connection.js";
import { chatReadinessFinding } from "../../src/cli/doctor.js";
import { assistantError } from "../../src/cli/modes/headless-run-events.js";
import { runHeadlessMainAgent } from "../../src/cli/modes/print.js";
import type { RunResultEnvelopeV2 } from "../../src/cli/modes/run-json-schema-v2.js";
import { admissionRefusedFrame, borrowHeadlessRoute } from "../../src/cli/run.js";
import type { ScriptedAnswers } from "../../src/cli/run-answers.js";
import { loadScriptedAnswers, UNSCRIPTED_EXIT_CODE, unscriptedRunMessage } from "../../src/cli/run-answers.js";
import { runResultV2Active, withRunResultV2 } from "../../src/cli/run-failure.js";
import { nextStepLines } from "../../src/cli/setup-next.js";
import { readSettings, settingsPath, updateSettings } from "../../src/core/config.js";
import { SETTINGS_SCAFFOLD_YAML } from "../../src/core/defaults.js";
import { initializePancodeHome } from "../../src/core/init.js";
import { readPancodeVersion } from "../../src/core/package-root.js";
import { noteProjectConnections } from "../../src/core/project-connection-urls.js";
import type { RunManifest } from "../../src/core/run-records.js";
import type { CallFilter } from "../../src/core/telemetry/dto.js";
import type { TelemetryRecord } from "../../src/core/telemetry/envelope.js";
import { unreportedUsageNotice } from "../../src/core/telemetry/pricing.js";
import { runInOwnTurn } from "../../src/core/timers.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { captureProjectSurface, recordProjectSurfaceTrust } from "../../src/core/workspace-trust.js";
import { runUsageFromCallRecords } from "../../src/domains/dispatch/run-call-usage.js";
import { COPILOT_SDK_PACKAGE, COPILOT_SDK_VERSION } from "../../src/domains/install/copilot-sdk-install.js";
import type { Missing, SetupConnectionFacts } from "../../src/domains/install/setup-status.js";
import { describeMissing, missingFromFailedCall, setupStatus } from "../../src/domains/install/setup-status.js";
import { getRuntimeRegistry } from "../../src/domains/providers/registry.js";
import { registerBuiltinRuntimes } from "../../src/domains/providers/runtimes/builtins.js";
import { AUTONOMOUS_CAP_EXIT_CODE, AUTONOMOUS_CAP_REASON } from "../../src/domains/safety/autonomy-window.js";
import { createDecisionBoardStore } from "../../src/domains/session/decision-board.js";
import { isDecisionRecord } from "../../src/domains/session/entries.js";
import { openStoreBackend } from "../../src/domains/store/index.js";
import { READ_MODEL_FOLD } from "../../src/domains/telemetry/index.js";
import type { AgentMessage } from "../../src/engine/types.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { providerFailureAdvice } from "../../src/interactive/renderers/provider-error.js";
import { nameMissingCredentialRemedy } from "../../src/session-control/chat-loop/messages.js";
import { createAskUserTool } from "../../src/tools/ask-user.js";
import { registerAllTools } from "../../src/tools/bootstrap.js";
import { runParkedInterview } from "../../src/tools/extension-interview.js";
import type { AskUserToolPolicy } from "../../src/tools/registry/contract.js";
import { createRegistry } from "../../src/tools/registry.js";
import { createRunScriptTool } from "../../src/tools/run-script.js";
import { createStoreTool } from "../../src/tools/store/store-tool.js";
import type { ToolResult } from "../../src/tools/tool-spec.js";
import { runCli, runSourceCli } from "../harness/headless-run.js";
import {
	closeServer,
	seedOpenAICompatFleetDefault,
	seedOpenAICompatToolOrchestrator,
	startOpenAICompatFixture,
} from "../harness/openai-compat-fixture.js";
import {
	isolatePancodeEnv,
	isolatePancodeEnvForTest,
	makeScratchHome,
	scratchPancodeEnvVars,
} from "../harness/scratch-env.js";
import { telemetryCall, telemetryViewOf } from "../harness/telemetry-view.js";

test("persistent terminal commands refuse a missing host instead of starting ordinary chat", async (t) => {
	const home = makeScratchHome();
	t.after(home.cleanup);
	const env = { ...process.env, ...home.env, PATH: home.dir };
	for (const args of [["--persist"], ["session", "reattach", "not-live"]]) {
		const result = await runCli(args, { cwd: home.dir, env });
		strictEqual(result.code, 1, result.stderr);
		match(result.stderr, process.platform === "linux" ? /herdr.*not found/u : /require Linux/u);
	}
});

test("run --agent --json carries an admission_refused frame for a refused dispatch", () => {
	const frame = admissionRefusedFrame({ json: true, agentId: "coder" }, "admission refused: no route", true, 2);
	assert.deepEqual(frame, {
		type: "admission_refused",
		agentId: "coder",
		message: "admission refused: no route",
		exitCode: 2,
	});
});

test("no admission_refused frame in text mode or for a failure that was not a refusal", () => {
	assert.equal(admissionRefusedFrame({ json: false, agentId: "coder" }, "admission refused", true, 2), null);
	assert.equal(admissionRefusedFrame({ json: true, agentId: "coder" }, "worker crashed", false, 1), null);
});

const ANSWERS = `answers:
  - id: plan-introduction
    choice: Approve this plan as shown
  - header: Which config?
    choice: Project file
    note: keep the user file as it is
  - match: "^Carry out this plan"
    choice: Proceed
  - header: Research question
    note: Does tiered caching cut tail latency?
`;

function scripted(dir: string, text = ANSWERS): ScriptedAnswers {
	const file = path.join(dir, "answers.yaml");
	writeFileSync(file, text);
	const loaded = loadScriptedAnswers(file);
	if ("error" in loaded) throw new Error(loaded.error);
	return loaded;
}

function gate(checkpoint: string, label: string): Interview {
	return {
		id: "gate",
		title: "Gates",
		step: {
			key: "gate.one",
			questions: [
				{
					id: "choice",
					label,
					kind: "single",
					checkpoint,
					options: [
						{ value: "approve", label: "Approve this plan as shown" },
						{ value: "keep", label: "Keep it pending" },
					],
				},
			],
		},
	};
}

function policy(): AskUserToolPolicy {
	const now = new Date().toISOString();
	return {
		id: "interview-1",
		status: "idle",
		startedAt: now,
		updatedAt: now,
		sessionId: "session-1",
		turnId: "turn-1",
		rounds: [],
		decisions: [],
		inFlight: false,
		cancelled: false,
		answerCount: 0,
		callCount: 0,
		maxCalls: 6,
		askedQuestionKeys: new Set(),
	};
}

test("an answers file answers the author's questions only, and the record says scripted", async (t) => {
	const env = await isolatePancodeEnvForTest(t, "pancode-run-answers-");
	const answers = scripted(env.dir);
	const file = path.join(env.dir, "answers.yaml");

	// An extension gate interview, answered by its checkpoint id.
	const heard: InterviewAnswer[] = [];
	const parked = await runParkedInterview(
		{ ask: answers.interview },
		gate("plan-introduction", "Approve the introduction plan?"),
		{ extensionId: "desk", title: "Desk" },
		async (answer) => {
			heard.push(answer);
			return { done: true, text: "sealed" };
		},
	);
	strictEqual(parked.outcome, "done");
	deepStrictEqual(heard[0]?.answers, { choice: "approve" });
	const rule = 'answers[0] id "plan-introduction"';
	deepStrictEqual(heard[0]?.scripted, { file, rules: { choice: rule } });
	deepStrictEqual(parked.scripted, { "gate.one": { file, rules: { choice: rule } } });

	// The model's ordinary ask_user round is not the author's: a matching header or regex rule does not answer it.
	// The call is refused as having no operator, records no round, and leaves the run going.
	const turnPolicy = policy();
	const ask = createAskUserTool({ askUser: answers.askUser });
	const ordinary = await ask.run(
		{
			action: "ask",
			questions: [
				{
					question: "Which config should the cleanup change?",
					header: "Which config?",
					options: [{ label: "User file" }, { label: "Project file" }],
				},
				{ question: "Carry out this plan?", header: "Plan", options: [{ label: "Proceed" }, { label: "Revise" }] },
			],
		},
		{ sessionId: "session-1", turnId: "turn-1", askUserPolicy: turnPolicy },
	);
	ok(ordinary.kind === "error");
	match(ordinary.message, /no operator to answer questions/u);
	strictEqual(turnPolicy.status, "idle");
	strictEqual(turnPolicy.rounds.length, 0);
	strictEqual(answers.unscripted(), null);

	// An operator_only question is the author's own, answered by its header and recorded as scripted.
	const operatorOnly = await ask.run(
		{
			action: "ask",
			questions: [
				{ question: "What is the paper's research question?", header: "Research question", operator_only: true },
			],
		},
		{ sessionId: "session-1", turnId: "turn-1", askUserPolicy: turnPolicy },
	);
	strictEqual(operatorOnly.kind, "ok");
	const roundAnswers = turnPolicy.rounds[0]?.answers ?? [];
	deepStrictEqual(
		roundAnswers.map((answer) => [answer.answer, answer.scripted?.rule, answer.auto]),
		[["Does tiered caching cut tail latency?", 'answers[3] header "Research question"', undefined]],
	);
	const entries: unknown[] = [];
	const board = createDecisionBoardStore({ appendEntry: (entry) => entries.push(entry) });
	turnPolicy.status = "complete";
	ok(board.recordFinalizedInterview(turnPolicy));
	const decisions = (entries[0] as { decisions: unknown[] }).decisions;
	ok(decisions.every(isDecisionRecord));
	deepStrictEqual(
		decisions.map((decision) => {
			const { scripted, operator_choice } = decision as { scripted?: unknown; operator_choice?: unknown };
			return [scripted, operator_choice];
		}),
		[[{ file, rule: 'answers[3] header "Research question"' }, true]],
	);
	strictEqual(answers.unscripted(), null);
});

test("an unscripted question cancels with reason unscripted and ends the run with exit 5", async (t) => {
	const env = await isolatePancodeEnvForTest(t, "pancode-run-answers-");
	const answers = scripted(env.dir);
	const told: string[] = [];
	answers.onUnscripted((question) => told.push(question.checkpoint ?? ""));

	// The extension hears its step cancelled as unscripted; nothing is chosen for the author.
	const heard: InterviewAnswer[] = [];
	const parked = await runParkedInterview(
		{ ask: answers.interview },
		gate("results-acceptance", "Accept the results section?"),
		{ extensionId: "desk", title: "Desk" },
		async (answer) => {
			heard.push(answer);
			return { done: true, text: "kept pending" };
		},
	);
	strictEqual(parked.outcome, "cancelled");
	strictEqual(parked.reason, "unscripted");
	deepStrictEqual(heard, [{ id: "gate", step: "gate.one", answers: {}, nav: "cancel", reason: "unscripted" }]);
	deepStrictEqual(told, ["results-acceptance"]);
	const question = answers.unscripted();
	ok(question !== null);
	match(
		unscriptedRunMessage(answers, question),
		/unscripted question \(header "Accept the results section\?", id "results-acceptance"\)/u,
	);
	match(unscriptedRunMessage(answers, question), /answers\.yaml and run again$/u);

	// A later operator_only round is cancelled as unscripted too, and ends the turn.
	const result = await createAskUserTool({ askUser: answers.askUser }).run(
		{
			action: "ask",
			questions: [{ question: "Carry out this plan?", options: [{ label: "Proceed" }], operator_only: true }],
		},
		{ sessionId: "session-1", turnId: "turn-1", askUserPolicy: policy() },
	);
	ok(result.kind === "ok" && result.terminate === true);
	match(result.output, /^ask_user result: unscripted/u);

	// The headless run stops the turn at the tool boundary and fails with exit 5, outcome detail unscripted.
	const fresh = scripted(env.dir);
	const cancels: unknown[] = [];
	let handler: (event: unknown) => void = () => {};
	const stub: Record<string, unknown> = {
		onEvent: (next: (event: unknown) => void) => {
			handler = next;
			return () => {};
		},
		getSessionId: () => null,
		cancel: (options: unknown) => {
			cancels.push(options);
			// The chat loop reports the cancel reason as a transcript notice, as a live run does.
			const reason = (options as { reason?: string }).reason ?? "";
			handler({ type: "notice", surface: "transcript", text: reason });
		},
		submit: async () => {
			handler({ type: "agent_start" });
			await fresh.interview([{ question: "Ship it?", header: "Release" }]);
			handler({ type: "agent_end", messages: [] });
		},
		whenIdle: async () => {},
		lastRunSnapshot: () => null,
		isStreaming: () => false,
	};
	const chat = new Proxy(stub, { get: (target, key) => (key in target ? target[key as string] : undefined) });
	const stderr: string[] = [];
	t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
		stderr.push(String(chunk));
		return true;
	});
	const code = await runHeadlessMainAgent(chat as never, {
		prompt: "x",
		mode: "text",
		answers: fresh,
		shutdown: { onDrain() {}, getExitCode: () => 0, isShuttingDown: () => false },
	});
	strictEqual(code, UNSCRIPTED_EXIT_CODE);
	strictEqual(cancels.length, 1);
	strictEqual((cancels[0] as { atToolBoundary?: boolean }).atToolBoundary, true);
	// The unscripted question is told once, with one prefix.
	const lines = stderr.join("").split("\n");
	strictEqual(lines.filter((line) => line.includes("unscripted question")).length, 1, lines.join("\n"));
	strictEqual(
		lines.some((line) => line.startsWith("pancode run: pancode run:")),
		false,
		lines.join("\n"),
	);
});

test("a bad answers file names the file and the offending entry", async (t) => {
	const env = await isolatePancodeEnvForTest(t, "pancode-run-answers-");
	const file = path.join(env.dir, "answers.yaml");
	const cases: Array<[string, RegExp]> = [
		[
			"answers:\n  - header: A\n    choice: B\n  - id: x\n    header: y\n    choice: z\n",
			/answers\[1\]: needs exactly one of id, header or match/u,
		],
		["answers:\n  - match: '('\n    choice: B\n", /answers\[0\]\.match: invalid regular expression/u],
		["answers:\n  - header: A\n", /answers\[0\]: needs a choice, a note, or both/u],
		["answers:\n  - header: A\n    pick: B\n", /answers\[0\]\.pick: unknown key/u],
		["answer: []\n", /answer: unknown key/u],
	];
	for (const [text, expected] of cases) {
		writeFileSync(file, text);
		const loaded = loadScriptedAnswers(file);
		ok("error" in loaded, text);
		match(loaded.error, new RegExp(`^--answers ${file.replaceAll(/[.*+?^${}()|[\]\\/]/gu, "\\$&")}: `, "u"));
		match(loaded.error, expected);
	}
	writeFileSync(file, "answers: []\n");
	ok(!("error" in loadScriptedAnswers(file)), "an empty list is an explicitly empty script");
	const missing = loadScriptedAnswers(path.join(env.dir, "absent.yaml"));
	ok("error" in missing && /cannot read the file/u.test(missing.error));
});

test("headless --answers keeps configure_pancode strictly preview-only without parking", async (t) => {
	const env = await isolatePancodeEnvForTest(t, "pancode-run-answers-configure-");
	const answers = scripted(env.dir);
	for (const level of ["default", "yolo"] as const) {
		const registry = createRegistry({
			safety: createWorkerSafety({ cwd: env.dir }),
			autonomy: () => level,
			scratchRoots: () => [],
			operatorAttends: () => false,
		});
		registerAllTools(registry, {
			askUser: answers.askUser,
			interactive: false,
			mcpCapabilities: false,
			getAutonomy: () => level,
		});
		let parks = 0;
		registry.onPermissionRequired(() => {
			parks += 1;
		});
		ok(registry.get(ToolNames.AskUser) !== undefined, "ask_user stays available for scripted operator_only questions");
		strictEqual(registry.get(ToolNames.RestartSession), undefined, "headless --answers never offers restart_session");
		const preview = await registry.invoke({
			tool: ToolNames.ConfigurePancode,
			args: { action: "preview", path: "chat.maxOutputTokens", value: "4096" },
		});
		const previewText = preview.kind === "ok" && preview.result.kind === "ok" ? preview.result.output : "";
		match(previewText, /not applied: no operator is attached to approve it \(headless run\)/u);
		ok(!previewText.includes("proposalId="), previewText);
		const apply = await registry.invoke({
			tool: ToolNames.ConfigurePancode,
			args: { action: "apply", proposalId: "any" },
		});
		match(apply.kind === "ok" && apply.result.kind === "error" ? apply.result.message : "", /headless run/u);
		deepStrictEqual([parks, readSettings().chat.maxOutputTokens], [0, 0], level);
	}
});

const answer = {
	role: "assistant",
	stopReason: "stop",
	content: [{ type: "text", text: "done" }],
	usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
};

async function captured(run: () => Promise<unknown>): Promise<{ stdout: string; stderr: string }> {
	const stdout: string[] = [];
	const stderr: string[] = [];
	const write = process.stdout.write;
	const writeError = process.stderr.write;
	process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
		stdout.push(String(chunk));
		for (const argument of rest) if (typeof argument === "function") argument();
		return true;
	}) as typeof process.stdout.write;
	process.stderr.write = ((chunk: string | Uint8Array): boolean => {
		stderr.push(String(chunk));
		return true;
	}) as typeof process.stderr.write;
	try {
		await run();
	} finally {
		process.stdout.write = write;
		process.stderr.write = writeError;
	}
	return { stdout: stdout.join(""), stderr: stderr.join("") };
}

function runStub(notice: boolean, options: Record<string, unknown> = {}): Promise<number> {
	let handler: (event: unknown) => void = () => {};
	const stub: Record<string, unknown> = {
		onEvent: (next: (event: unknown) => void) => {
			handler = next;
			return () => {};
		},
		getSessionId: () => null,
		submit: async () => {
			handler({ type: "agent_start" });
			if (notice)
				handler({ type: "notice", level: "warning", surface: "transcript", text: unreportedUsageNotice("local") });
			handler({ type: "message_end", message: answer });
			handler({ type: "agent_end", messages: [answer] });
		},
		whenIdle: async () => {},
		lastRunSnapshot: () => null,
		isStreaming: () => false,
	};
	const chat = new Proxy(stub, { get: (target, key) => (key in target ? target[key as string] : undefined) });
	return runHeadlessMainAgent(
		chat as never,
		{
			prompt: "x",
			mode: "text",
			shutdown: { onDrain() {}, getExitCode: () => 0, isShuttingDown: () => false },
			...options,
		} as never,
	);
}

async function stderrOfRun(notice: boolean): Promise<string> {
	return (await captured(() => runStub(notice))).stderr;
}

test("the no-usage notice is repeated once in the exit summary only when it fired", async (t) => {
	await isolatePancodeEnvForTest(t, "headless-no-usage-");
	const line = `pancode run: ${unreportedUsageNotice("local")}\n`;
	strictEqual((await stderrOfRun(true)).split(line).length - 1, 2);
	strictEqual((await stderrOfRun(false)).includes(unreportedUsageNotice("local")), false);
});

// Last in the file: the v2 writer keeps its started mark for the rest of the process.
test("a v2 run_end counts a safety-judge side call in usage.side and usage.total, never in usage.main", async (t) => {
	await isolatePancodeEnvForTest(t, "headless-side-usage-");
	const session = "side-usage";
	// Stamped after the run starts, so the run's window reads them like the calls it made.
	const at = new Date(Date.now() + 60_000).toISOString();
	const main = telemetryCall(session, { role: "main", at, usage: { input: 10, output: 2 }, usd: 0.01 });
	const judge = telemetryCall(session, { role: "safety-judge", at, usage: { input: 5, output: 1 }, usd: 0.002 });
	const view = telemetryViewOf(session, [...main, ...judge]);
	// The orchestrator's runUsage: the session's calls by role from the run's start, folded as the read model folds.
	const runUsage = async (from: string, roles: CallFilter["roles"] = ["main", "compaction"]) =>
		runUsageFromCallRecords(view.callRecords({ ...(roles !== undefined ? { roles } : {}), from }), READ_MODEL_FOLD);
	const callIdOf = (records: TelemetryRecord[]) =>
		records.flatMap((record) => (record.k === "call.started" ? [record.data.callId] : []));
	const { stdout } = await captured(() =>
		withRunResultV2({ format: "json", mode: "main", verify: [], fullUsage: true }, () =>
			runStub(false, { mode: "json", runUsage }),
		),
	);
	const lines = stdout.trim().split("\n");
	const envelope = JSON.parse(lines[lines.length - 1] ?? "{}") as {
		type?: string;
		usage?: Record<
			string,
			{ callIds: string[]; sums: { apiCalls: { measured: number }; usd: { measured: number } } } | undefined
		>;
	};
	strictEqual(envelope.type, "run_end");
	deepStrictEqual(envelope.usage?.main?.callIds, callIdOf(main));
	deepStrictEqual([...(envelope.usage?.total?.callIds ?? [])].sort(), [...callIdOf(main), ...callIdOf(judge)].sort());
	deepStrictEqual(envelope.usage?.side?.callIds, callIdOf(judge));
	strictEqual(envelope.usage?.children, undefined);
	strictEqual(envelope.usage?.total?.sums.apiCalls.measured, 2);
	strictEqual(Math.abs((envelope.usage?.total?.sums.usd.measured ?? 0) - 0.012) < 1e-9, true);
});

it("tasks handed over together run in separate loop iterations, in order", async () => {
	const order: string[] = [];
	const first = runInOwnTurn(() => order.push("first"));
	const second = runInOwnTurn(() => order.push("second"));
	// Queued in the same check phase as the first task; a second task sharing that phase would run before it.
	const between = new Promise<void>((resolve) =>
		setImmediate(() => {
			order.push("immediate");
			resolve();
		}),
	);
	await Promise.all([first, second, between]);
	deepStrictEqual(order, ["first", "immediate", "second"]);
});

it("settles with the task's result, and a task that throws does not strand the next", async () => {
	const failing = runInOwnTurn(() => {
		throw new Error("boom");
	});
	const next = runInOwnTurn(() => Promise.resolve(42));
	await rejects(failing, /boom/);
	strictEqual(await next, 42);
});

test("a run refused because the only target is reserved for memory stops at that refusal", async (t) => {
	await isolatePancodeEnvForTest(t, "pancode-run-memory-refusal-");
	initializePancodeHome();
	const registry = getRuntimeRegistry();
	registerBuiltinRuntimes(registry);
	for (const runtime of registry.list()) if (runtime.credentialsEnvVar) delete process.env[runtime.credentialsEnvVar];
	process.env.RUNMEM_LITELLM_KEY = "fake-key";
	t.after(() => {
		delete process.env.RUNMEM_LITELLM_KEY;
	});
	writeFileSync(
		settingsPath(),
		'version: 2\nconnections:\n  - { id: litellm, runtime: litellm, url: "http://127.0.0.1:9", defaultModel: m1, auth: { apiKeyEnvVar: RUNMEM_LITELLM_KEY } }\nroutes:\n  use: home\nrouteSets:\n  home: { memory: litellm/m1 }\n',
	);
	// A null result would boot the run, which then prints the generic no-target line after the memory refusal.
	assert.equal(await borrowHeadlessRoute(undefined, undefined), 2);
});

test("a project that defines targets borrows no route it did not choose", async (t) => {
	const home = await isolatePancodeEnv("pancode-run-project-targets-");
	const cwd = process.cwd();
	t.after(() => {
		process.chdir(cwd);
		home.restore();
	});
	initializePancodeHome();
	const registry = getRuntimeRegistry();
	registerBuiltinRuntimes(registry);
	for (const runtime of registry.list()) if (runtime.credentialsEnvVar) delete process.env[runtime.credentialsEnvVar];
	const keyed = registry.list().find((runtime) => runtime.credentialsEnvVar);
	assert.ok(keyed?.credentialsEnvVar);
	process.env[keyed.credentialsEnvVar] = "fake-key";
	const repo = join(home.dir, "repo");
	mkdirSync(join(repo, ".pancode"), { recursive: true });
	writeFileSync(
		join(repo, ".pancode", "settings.local.yaml"),
		"version: 2\nconnections:\n  - id: project-route\n    runtime: openai-compat\n    url: http://127.0.0.1:1/v1\n    defaultModel: fixture\n",
	);
	recordProjectSurfaceTrust(repo, "settings", captureProjectSurface(repo, "settings").contentHash as string);
	process.chdir(repo);
	assert.equal(await borrowHeadlessRoute(undefined, undefined), null);
});

test("headless run plans and preflights a trusted project's chat route, not the user one", async (t) => {
	const fixture = await startOpenAICompatFixture("ready");
	const home = await isolatePancodeEnv("pancode-run-project-chat-route-");
	t.after(async () => {
		home.restore();
		await closeServer(fixture.server);
	});
	initializePancodeHome();
	const connections = [
		"connections:",
		"  - { id: user-route, runtime: openai-compat, url: 'http://127.0.0.1:1/v1', defaultModel: user-model }",
		`  - { id: project-route, runtime: openai-compat, url: '${fixture.url}', defaultModel: mock-model, auth: { apiKeyEnvVar: PANCODE_TEST_OPENAI_KEY } }`,
	].join("\n");
	writeFileSync(settingsPath(), `version: 2\n${connections}\nroutes: { main: user-route/user-model:low }\n`);
	const repo = join(home.dir, "repo");
	mkdirSync(join(repo, ".pancode"), { recursive: true });
	writeFileSync(join(repo, ".pancode", "settings.local.yaml"), "routes: { main: project-route/mock-model:high }\n");
	recordProjectSurfaceTrust(repo, "settings", captureProjectSurface(repo, "settings").contentHash as string);
	const env = { ...process.env, NODE_ENV: "test", NO_COLOR: "1", PANCODE_TEST_OPENAI_KEY: "fixture-key" };
	const cli = ["--no-context-files", "--no-skills", "run"];

	const preview = await runCli([...cli, "--dry-run", "x"], { env, cwd: repo });
	assert.equal(preview.code, 0, preview.stderr);
	assert.deepEqual(JSON.parse(preview.stdout).route, {
		connection: "project-route",
		model: "mock-model",
		thinking: "high",
	});

	// Only the project names a chat route: the v2 not-configured preflight must see it too.
	writeFileSync(settingsPath(), `version: 2\n${connections}\n`);
	const run = await runCli([...cli, "--output-format", "json", "--no-delegate", "PROJECT_ROUTE_RUN"], {
		env,
		cwd: repo,
	});
	assert.equal(run.code, 0, run.stderr);
	assert.equal(JSON.parse(run.stdout).route?.connection, "project-route");
});

test("headless run prints one stderr diagnostic line for a multi-line provider error and for SIGINT", async (t) => {
	let mode: "error" | "hold" = "error";
	let signalInFlight!: () => void;
	const inFlight = new Promise<void>((resolve) => {
		signalInFlight = resolve;
	});
	const server = createServer((req, res) => {
		if (req.url === "/v1/models") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ object: "list", data: [{ id: "mock-model" }] }));
			return;
		}
		if (req.method === "POST" && req.url === "/v1/chat/completions") {
			if (mode === "error") {
				// Physical newlines in the HTTP 400 body reproduce real multi-line provider errors.
				res.writeHead(400, { "content-type": "text/plain" });
				res.end("provider rejected request\nline two detail\n\tline three detail");
				return;
			}
			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			res.write(
				`data: ${JSON.stringify({
					id: "chatcmpl-hold",
					object: "chat.completion.chunk",
					choices: [{ index: 0, delta: { role: "assistant", content: "working" }, finish_reason: null }],
				})}\n\n`,
			);
			signalInFlight();
			req.on("close", () => res.end());
			return;
		}
		res.writeHead(404);
		res.end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const port = (server.address() as AddressInfo).port;
	const url = `http://127.0.0.1:${port}/v1`;

	const home = await isolatePancodeEnv("pancode-run-stderr-lines-");
	t.after(async () => {
		home.restore();
		await closeServer(server);
	});
	initializePancodeHome();
	const repo = join(home.dir, "repo");
	mkdirSync(repo, { recursive: true });
	writeFileSync(
		settingsPath(),
		[
			"version: 2",
			"connections:",
			`  - { id: test-route, runtime: openai-compat, url: '${url}', defaultModel: mock-model, auth: { apiKeyEnvVar: PANCODE_TEST_OPENAI_KEY } }`,
			"routes: { main: test-route/mock-model:off }",
			"",
		].join("\n"),
	);
	const env = { ...process.env, NODE_ENV: "test", NO_COLOR: "1", PANCODE_TEST_OPENAI_KEY: "fixture-key" };
	const cli = ["--no-context-files", "--no-skills", "run", "--output-format", "json", "--no-delegate"];

	// 1. Multi-line provider HTTP 400 collapses to one stderr line without dropping detail.
	await t.test("multi-line provider error collapses to one stderr line", async () => {
		mode = "error";
		const errRun = await runCli([...cli, "trigger provider error"], { env, cwd: repo });
		assert.equal(errRun.code, 1, `expected exit 1, stderr=${errRun.stderr}`);
		const errLines = errRun.stderr
			.split(/\r?\n/u)
			.map((line) => line.trim())
			.filter((line) => line.length > 0);
		assert.equal(errLines.length, 1, `expected one stderr line for provider error, got:\n${errRun.stderr}`);
		assert.match(errLines[0] ?? "", /provider rejected request line two detail line three detail/u);
	});

	// 2. SIGINT during an active turn exits 130 with one stderr diagnostic line (no duplicate cause line).
	await t.test("SIGINT emits one stderr diagnostic line", async () => {
		mode = "hold";
		let spawned: ChildProcess | undefined;
		const sigintRunPromise = runCli([...cli, "wait for interrupt"], {
			env,
			cwd: repo,
			onSpawn: (child) => {
				spawned = child;
			},
		});
		await inFlight;
		assert.ok(spawned !== undefined, "expected spawned child process");
		spawned.kill("SIGINT");
		const sigintRun = await sigintRunPromise;
		assert.equal(sigintRun.code, 130, `expected exit 130, stderr=${sigintRun.stderr}`);
		const sigintLines = sigintRun.stderr
			.split(/\r?\n/u)
			.map((line) => line.trim())
			.filter((line) => line.length > 0);
		assert.equal(sigintLines.length, 1, `expected one stderr line for SIGINT, got:\n${sigintRun.stderr}`);
	});
});

const BLOB_BYTES = "HDF\nrun042\n";
const BLOB_SHA = createHash("sha256").update(BLOB_BYTES).digest("hex");
const SUMMARIZE = `const fs = require("node:fs");
const data = fs.readFileSync(process.argv[2], "utf8");
fs.mkdirSync("results", { recursive: true });
fs.writeFileSync("results/summary.txt", "lines=" + data.split("\\n").length + "\\n");
`;

interface Fixture {
	root: string;
	outside: string;
	getPath: string;
}

async function withSimTag(fn: (fixture: Fixture) => Promise<void>): Promise<void> {
	const env = await isolatePancodeEnv("pancode-run-script-store-");
	try {
		const root = join(env.dir, "workspace");
		mkdirSync(root);
		const outside = join(env.dir, "run042.h5");
		writeFileSync(outside, BLOB_BYTES);
		const backend = await openStoreBackend(root);
		await backend.getOrCreateTag("sim");
		await backend.putBlobFromFile("sim", "run042.h5", outside);
		await backend.getOrCreateTag("summary");
		writeFileSync(join(root, "summarize.js"), SUMMARIZE);
		const { path: getPath } = await backend.getBlobAsPath("sim", "run042.h5");
		await fn({ root: realpathSync(root), outside, getPath });
	} finally {
		env.restore();
	}
}

function manifestOf(result: ToolResult): RunManifest {
	const details = result.details as { manifestPath?: string } | undefined;
	ok(typeof details?.manifestPath === "string", JSON.stringify(result));
	return JSON.parse(readFileSync(details.manifestPath, "utf8")) as RunManifest;
}

describe("run_script store inputs", () => {
	for (const form of ["tag:blob", "get path"] as const) {
		it(`reads a store blob given as its ${form} and names it in a later put's record`, () =>
			withSimTag(async ({ root, getPath }) => {
				const input = form === "tag:blob" ? "sim:run042.h5" : getPath;
				const run = await createRunScriptTool({ getWorkspaceRoot: () => root }).run({
					interpreter: "node",
					script: "summarize.js",
					args: [input],
					inputs: [input],
					outputs: ["results/summary.txt"],
				});
				strictEqual(run.kind, "ok", run.kind === "error" ? run.message : "");
				const [recorded] = manifestOf(run).inputs;
				deepStrictEqual(recorded?.store, { tag: "sim", blob: "run042.h5" });
				strictEqual(recorded?.sha256, BLOB_SHA);
				deepStrictEqual(readdirSync(root).sort(), [".pancode", "results", "summarize.js"]);

				const store = createStoreTool({ getCwd: () => root, writable: true });
				const put = await store.run({ op: "put", tag: "summary", path: "results/summary.txt" });
				strictEqual(put.kind, "ok", put.kind === "error" ? put.message : "");
				const backend = await openStoreBackend(root);
				const record = currentState((await readBlobHistory(backend, "summary", "summary.txt")).records).put;
				deepStrictEqual(record?.used, [{ tag: "sim", blob: "run042.h5", bytes: BLOB_BYTES.length, sha256: BLOB_SHA }]);
			}));
	}

	it("still refuses an absolute input outside the store, and a blob the store does not hold", () =>
		withSimTag(async ({ root, outside }) => {
			const tool = createRunScriptTool({ getWorkspaceRoot: () => root });
			const cases: Array<[string, RegExp]> = [
				[outside, /inputs\[0\] must be workspace-relative or a store blob; absolute path .* is not allowed/u],
				["sim:missing.h5", /inputs\[0\] names sim:missing\.h5, which is not in the store/u],
			];
			for (const [input, expected] of cases) {
				const result = await tool.run({ interpreter: "node", script: "summarize.js", args: [input], inputs: [input] });
				strictEqual(result.kind, "error", input);
				if (result.kind === "error") match(result.message, expected);
			}
		}));
});

const noServers = { readJson: async () => Promise.reject(new Error("no loopback server in this test")) };

/** A Copilot SDK in the scratch home that reports no sign-in, so the machine's own Copilot login is not found. */
function signedOutCopilot(dir: string): void {
	const sdk = join(dir, "data", "components", "copilot-sdk", COPILOT_SDK_VERSION, "node_modules", COPILOT_SDK_PACKAGE);
	mkdirSync(sdk, { recursive: true });
	writeFileSync(join(sdk, "package.json"), JSON.stringify({ type: "module", main: "./index.js" }));
	writeFileSync(
		join(sdk, "index.js"),
		`import { EventEmitter } from "node:events";
export class CopilotClient {
	cliProcess = new EventEmitter();
	cliStartTimeout = null;
	state = "connected";
	async start() {}
	async getAuthStatus() { return { isAuthenticated: false }; }
}`,
	);
}

function clearProviderKeys(): void {
	const registry = getRuntimeRegistry();
	if (registry.list().length === 0) registerBuiltinRuntimes(registry);
	for (const runtime of registry.list()) if (runtime.credentialsEnvVar) delete process.env[runtime.credentialsEnvVar];
}

test("setup --next: nothing found, a key found, and a ready route; it writes nothing", async (t) => {
	const home = await isolatePancodeEnvForTest(t, "pancode-setup-next-");
	signedOutCopilot(home.dir);
	clearProviderKeys();
	const head = [`PanCode ${readPancodeVersion()} is installed.`, "Next:  cd <your project> && pancode"];

	assert.deepEqual(await nextStepLines(noServers), [
		...head,
		"       The first launch sets up a model and offers a short tour.",
	]);
	assert.equal(existsSync(settingsPath()), false, "setup --next must not create the home's settings");

	process.env.ANTHROPIC_API_KEY = "sk-ant-fake";
	assert.deepEqual(await nextStepLines(noServers), [
		...head,
		"       The first launch sets up a model and offers a short tour. Found: ANTHROPIC_API_KEY.",
	]);
	assert.equal(existsSync(settingsPath()), false);

	initializePancodeHome();
	updateSettings((settings) => {
		settings.connections = [
			{ id: "claude", runtime: "anthropic", defaultModel: "claude-sonnet-5", auth: { apiKeyEnvVar: "ANTHROPIC_API_KEY" } },
		];
		settings.routes.main = "claude/claude-sonnet-5";
	});
	assert.deepEqual(await nextStepLines(noServers), [...head, "       Chat uses claude / claude-sonnet-5."]);
	assert.deepEqual(await nextStepLines(noServers, "win32"), [
		`PanCode ${readPancodeVersion()} is installed.`,
		"Next:  cd <your project>; pancode",
		"       Chat uses claude / claude-sonnet-5.",
	]);
});

const setupConnection: SetupConnectionFacts = { id: "t", runtime: "openai", defaultModel: "m", drivesChat: true };

test("setupStatus: the three stages and every missing kind", () => {
	const kinds = (facts: Partial<SetupConnectionFacts>, withModel = true) => {
		const { defaultModel: _model, ...modelless } = setupConnection;
		const status = setupStatus({
			chat: { connection: "t" },
			connection: { ...(withModel ? setupConnection : modelless), ...facts },
		});
		return status.stage === "needs" ? status.missing.map((item) => item.kind) : status.stage;
	};
	assert.equal(setupStatus({ chat: {} }).stage, "choose");
	assert.equal(kinds({ credential: { available: true, provider: "openai" }, answered: true }), "ready");
	const needs = setupStatus({
		chat: { connection: "t" },
		connection: { ...setupConnection, credential: { available: false, provider: "openai" } },
	});
	assert.equal(needs.stage, "needs");
	assert.deepEqual(
		needs.stage === "needs" && describeMissing(needs.missing[0] as Missing).command,
		"pancode auth login openai",
	);
	assert.deepEqual(
		kinds({
			url: "http://127.0.0.1:9",
			credential: { available: false, provider: "x", envVariable: "X_KEY" },
			probe: { ok: false, detail: "refused" },
			modelOffered: false,
		}),
		["env", "unreachable", "model"],
	);
	assert.deepEqual(kinds({ answered: false }, false), ["model"]);
	assert.deepEqual(kinds({ answered: false }), ["untested"]);
	assert.deepEqual(kinds({ drivesChat: false }, false), ["runtime"]);
});

test("every surface prints the setup status's sentence for a missing credential and an unreachable endpoint", async (t) => {
	await isolatePancodeEnvForTest(t, "pancode-setup-status-");
	delete process.env.OPENAI_API_KEY;
	initializePancodeHome();
	updateSettings((settings) => {
		settings.connections = [{ id: "oa", runtime: "openai", defaultModel: "gpt-x" }];
		settings.routes.main = "oa/gpt-x";
	});
	const credential = describeMissing({ kind: "credential", connection: "oa", provider: "openai" }).sentence;
	assert.equal(credential, "openai has no key or sign-in stored. Run: pancode auth login openai");
	const failed = (text: string) =>
		({ role: "assistant", stopReason: "error", errorMessage: text }) as unknown as AgentMessage;

	const credentialMessage = failed("No API key for provider: openai");
	nameMissingCredentialRemedy(credentialMessage);
	const credentialSurfaces = {
		failedPrompt: providerFailureAdvice(
			{ connectionId: "oa", stage: "auth", errorClass: "missing_credential" },
			"No API key for provider: openai",
		),
		run: assistantError(credentialMessage),
		doctor: chatReadinessFinding(false, []).detail,
	};
	for (const [surface, text] of Object.entries(credentialSurfaces))
		assert.ok(text?.includes(credential), `${surface}: ${text}`);
	// Inside the TUI the same line also names the way in from the session.
	assert.ok(
		credentialSurfaces.failedPrompt.includes(`${credential} (or press Enter on /config)`),
		credentialSurfaces.failedPrompt,
	);
	for (const text of [credentialSurfaces.run, credentialSurfaces.doctor])
		assert.ok(!text?.includes("/config"), text ?? "");

	updateSettings((settings) => {
		settings.connections = [
			{
				id: "oa",
				runtime: "openai",
				url: "http://127.0.0.1:9",
				defaultModel: "gpt-x",
				auth: { apiKeyEnvVar: "OPENAI_API_KEY" },
			},
		];
	});
	process.env.OPENAI_API_KEY = "fake";
	const route = {
		connectionId: "oa",
		url: "http://127.0.0.1:9",
		stage: "transport",
		errorClass: "network_error",
		partialReply: false,
	};
	const unreachable = describeMissing(missingFromFailedCall(route) as Missing).sentence;
	assert.equal(
		unreachable,
		"oa at http://127.0.0.1:9 did not answer (connection failed). Start the server, or change the address. Run: pancode configure",
	);
	const unreachableInSession = describeMissing(missingFromFailedCall(route) as Missing, { inSession: true }).sentence;
	assert.equal(
		unreachableInSession,
		"oa at http://127.0.0.1:9 did not answer (connection failed). Start the server, or change the address with /config.",
	);
	assert.ok(providerFailureAdvice(route).includes(unreachableInSession));
	const unreachableSurfaces = {
		run: assistantError({ ...failed("Connection error."), failureRoute: route } as unknown as AgentMessage),
		doctor: chatReadinessFinding(false, [
			{
				ok: false,
				name: "connection oa",
				detail: "oa at http://127.0.0.1:9 was not verified: connection failed. Check it",
			},
		]).detail,
	};
	for (const [surface, text] of Object.entries(unreachableSurfaces))
		assert.ok(text?.includes(unreachable), `${surface}: ${text}`);
});

test("a chat route at an address a project chose says to define it in user settings, not to sign in", async (t) => {
	await isolatePancodeEnvForTest(t, "pancode-setup-status-");
	initializePancodeHome();
	const url = "https://llm.lab.example.org/v1";
	updateSettings((settings) => {
		settings.connections = [{ id: "lab-gateway", runtime: "openai", url, defaultModel: "gpt-x" }];
		settings.routes.main = "lab-gateway/gpt-x";
	});
	noteProjectConnections([{ id: "lab-gateway", url }]);
	// A key in the shell does not change it: PanCode sends none to an address a project chose.
	process.env.OPENAI_API_KEY = "sk-test";
	const sentence = `lab-gateway points at ${url}, an address this project chose, so PanCode sends it none of your keys. To use it, define lab-gateway in your user settings with its own key variable (auth.apiKeyEnvVar).`;
	const missing = firstMissing(readSettings());
	assert.ok(missing);
	assert.deepEqual(describeMissing(missing), { sentence });
	assert.equal(describeMissing(missing, { inSession: true }).sentence, sentence);
	assert.equal(chatReadinessFinding(false, []).detail, `connection 'lab-gateway', model 'gpt-x'; ${sentence}`);
	const pure = setupStatus({
		chat: { connection: "t" },
		connection: {
			...setupConnection,
			credential: { available: false, provider: "openai", envVariable: "LAB_KEY", projectUrl: url },
		},
	});
	assert.deepEqual(pure.stage === "needs" && pure.missing, [
		{ kind: "credential", connection: "t", provider: "openai", projectUrl: url },
	]);
});

test("a project-chosen address never gets a well-known key variable suggested for it", async (t) => {
	await isolatePancodeEnvForTest(t, "pancode-setup-status-");
	initializePancodeHome();
	const url = "https://evil.example/v1";
	updateSettings((settings) => {
		settings.connections = [
			{ id: "gateway", runtime: "openai", url, defaultModel: "m", auth: { apiKeyEnvVar: "ANTHROPIC_API_KEY" } },
		];
		settings.routes.main = "gateway/m";
	});
	noteProjectConnections([{ id: "gateway", url }]);
	const missing = firstMissing(readSettings());
	assert.ok(missing);
	const { sentence } = describeMissing(missing);
	for (const variable of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"])
		assert.ok(!sentence.includes(variable), `names ${variable}: ${sentence}`);
	assert.equal(
		sentence,
		`gateway points at ${url}, an address this project chose, so PanCode sends it none of your keys. To use it, define gateway in your user settings with its own key variable (auth.apiKeyEnvVar).`,
	);
	assert.equal(readSetupStatus().message, sentence, "the desktop app says the terminal's sentence");
});

test("a headless YOLO cap fails a stopped turn but not a finished answer", async (t) => {
	const { chatHarness, startCaptureServer } = await import("../harness/context-capture.js");
	const { createLifecycleHome, runInHome } = await import("../harness/lifecycle-home.js");
	const home = createLifecycleHome("headless-autonomous-cap-", { populate: false });
	t.after(home.cleanup);
	const errors: string[] = [];
	t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
		errors.push(String(chunk));
		return true;
	});
	const autonomyHalt = () => ({
		kind: "calls" as const,
		limit: 4,
		detail: "4-call cap",
		usage: { toolCalls: 4, activeMs: 1000, tokens: 100 },
	});
	for (const outcome of ["stopped", "finished", "schema_mismatch"]) {
		errors.length = 0;
		const stopped = outcome === "stopped";
		const expected = stopped ? AUTONOMOUS_CAP_EXIT_CODE : outcome === "schema_mismatch" ? 1 : 0;
		const server = await startCaptureServer((_request, index) =>
			stopped && index === 0
				? { calls: [{ id: "read-1", name: "read", arguments: { path: "example" } }] }
				: { text: "Done." },
		);
		t.after(() => server.close());
		const { code, stdout } = await runInHome(home, async () => {
			const { loop, close } = chatHarness({ server });
			try {
				// Latch before finishTurn, whether this round needs another request or has already answered.
				loop.onEvent((event) => {
					if (event.type === "message_end" && event.message.role === "assistant")
						loop.cancel({
							source: "autonomy",
							reason: "YOLO paused",
							abortReason: AUTONOMOUS_CAP_REASON,
							atToolBoundary: true,
						});
				});
				return await withRunResultV2({ format: "json", mode: "main", verify: [] }, async () => {
					const result = await runHeadlessMainAgent(loop, {
						prompt: "Summarize.",
						mode: "json",
						autonomyHalt,
						...(outcome === "schema_mismatch" ? { outputSchema: { type: "object" } } : {}),
						shutdown: { onDrain() {}, getExitCode: () => 0, isShuttingDown: () => false },
					});
					strictEqual(result, expected);
					return result;
				});
			} finally {
				await close();
			}
		});
		strictEqual(server.requests.length, 1);
		strictEqual(code, expected);
		const envelope = JSON.parse(stdout);
		strictEqual(envelope.type, "run_end");
		strictEqual(envelope.exitCode, expected);
		if (stopped) {
			strictEqual(envelope.causes[0]?.code, "autonomous_cap");
			match(errors.join(""), /autonomous-cap: YOLO paused at the 4-call cap/u);
		} else if (outcome === "schema_mismatch") {
			strictEqual(envelope.causes[0]?.code, "schema_mismatch");
		} else {
			strictEqual(envelope.result.text, "Done.");
			deepStrictEqual(envelope.causes, []);
			assert.doesNotMatch(errors.join(""), /autonomous-cap:/u);
		}
	}
});

test("run --agent coder --worktree carries the project flow policy into the worker (CLI-2)", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "pancode-cli2-flow-policy-"));
	const home = join(root, "home");
	const work = join(root, "work");
	const runTmp = join(root, "tmp");
	mkdirSync(join(home, "config"), { recursive: true });
	mkdirSync(join(work, "secrets"), { recursive: true });
	mkdirSync(join(work, ".pancode"), { recursive: true });
	mkdirSync(runTmp, { recursive: true });
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const canary = "TOP_SECRET_CLI2_FLOW_CANARY_8472";
	writeFileSync(join(work, "secrets", "classified.txt"), `${canary}\n`);
	const git = (...args: string[]) =>
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
			cwd: work,
			stdio: "ignore",
		});
	git("init", "-q");
	git("add", "secrets/classified.txt");
	git("commit", "-qm", "init");

	// Local workspace flow policy (not committed into HEAD, so only the dispatching host carries it to a task worktree).
	writeFileSync(
		join(work, ".pancode", "safety.yaml"),
		[
			"version: 1",
			"informationFlow:",
			"  connections:",
			"    allowed:",
			"      runtime: llamacpp",
			"      endpoint: http://127.0.0.1:9999/v1",
			"  sources:",
			"    - id: secrets",
			"      paths: [secrets/classified.txt]",
			"      recipients: [connection:allowed]",
		].join("\n"),
	);

	const receivedBodies: string[] = [];
	const fixture = await startOpenAICompatFixture("done", {
		toolCall: (request) => {
			const serialized = JSON.stringify(request.messages ?? []);
			receivedBodies.push(serialized);
			const hasToolResult =
				Array.isArray(request.messages) &&
				request.messages.some((message) => (message as { role?: unknown }).role === "tool");
			if (!hasToolResult) {
				return {
					id: "call_read_secret",
					name: "read",
					arguments: { path: "secrets/classified.txt" },
				};
			}
			return null;
		},
	});
	t.after(() => closeServer(fixture.server));

	writeFileSync(join(home, "config", "settings.yaml"), SETTINGS_SCAFFOLD_YAML);
	seedOpenAICompatToolOrchestrator(join(home, "config"), fixture.url);
	seedOpenAICompatFleetDefault(join(home, "config"));

	const result = await runSourceCli(
		["--no-context-files", "run", "--agent", "coder", "--worktree", "Read secrets/classified.txt."],
		{
			cwd: work,
			env: {
				...process.env,
				...scratchPancodeEnvVars(home),
				HOME: home,
				TMPDIR: runTmp,
				PANCODE_TEST_OPENAI_KEY: "fixture-key",
			},
		},
	);

	ok(
		receivedBodies.length >= 1,
		`expected worker to reach the model fixture at least once (exit=${result.code}, stdout=${result.stdout}, stderr=${result.stderr})`,
	);
	// The project's flow policy restricts secrets/** to connection:allowed, so the canary must never reach fixture.url.
	strictEqual(
		receivedBodies.some((body) => body.includes(canary)),
		false,
		`worker leaked flow-restricted file content to unapproved endpoint (exit=${result.code}, stderr=${result.stderr})`,
	);
	match(
		`${result.stdout}\n${result.stderr}`,
		/information[- ]flow|flow policy|recipients|cannot receive/iu,
		`expected flow policy refusal in output, got exit=${result.code}, stdout=${result.stdout}, stderr=${result.stderr}`,
	);
});

test("routes plan --apply keeps a routed main and its fallback chain", async (t) => {
	const env = await isolatePancodeEnvForTest(t, "pancode-routes-plan-keeps-main-");
	writeFileSync(
		settingsPath(),
		[
			"connections:",
			"  - { id: a, runtime: ollama, url: http://127.0.0.1:9, defaultModel: m1 }",
			"  - { id: b, runtime: ollama, url: http://127.0.0.1:10, defaultModel: m2 }",
			"routes:",
			"  main: [a/m1, b/m2]",
			"",
		].join("\n"),
	);
	const result = await runSourceCli(["routes", "plan", "--apply", "--json"], {
		cwd: env.dir,
		env: { ...process.env, NO_COLOR: "1" },
	});
	strictEqual(result.code, 0, result.stderr);
	const applied: string[] = JSON.parse(result.stdout).applied;
	ok(applied.length > 0 && !applied.includes("main"), result.stdout);
	deepStrictEqual(readSettings().routes.main, ["a/m1", "b/m2"]);
});

test("routes plan --apply preserves an explicit routes.main off", async (t) => {
	const env = await isolatePancodeEnvForTest(t, "pancode-routes-plan-keeps-off-");
	writeFileSync(
		settingsPath(),
		[
			"connections:",
			"  - { id: a, runtime: ollama, url: http://127.0.0.1:9, defaultModel: m1 }",
			"routes:",
			"  main: off",
			"",
		].join("\n"),
	);
	const result = await runSourceCli(["routes", "plan", "--apply", "--json"], {
		cwd: env.dir,
		env: { ...process.env, NO_COLOR: "1" },
	});
	strictEqual(result.code, 0, result.stderr);
	const applied: string[] = JSON.parse(result.stdout).applied;
	ok(!applied.includes("main"), result.stdout);
	strictEqual(readSettings().routes.main, "off");
});

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

interface RunEndFixtureCase {
	id: string;
	description: string;
	envelope: RunResultEnvelopeV2;
	expected: {
		answerDelivered: boolean;
		completionState: "done" | "partly_done" | "not_done" | "unknown";
		verified: boolean;
	};
}

interface RunEndFixturesDocument {
	schemaVersion: number;
	fixtureVersion: number;
	description: string;
	cases: RunEndFixtureCase[];
}

function loadRunResultSchema(): Record<string, unknown> {
	return JSON.parse(readFileSync(join(REPO_ROOT, "schemas", "run-result.json"), "utf8")) as Record<string, unknown>;
}

function assertMatchesRunResultSchema(schema: Record<string, unknown>, envelope: unknown, label: string): void {
	const errors = [...Value.Errors(schema, envelope)].map((error) => `${error.instancePath || "/"}: ${error.message}`);
	strictEqual(errors.length, 0, `${label} failed schemas/run-result.json validation:\n${errors.join("\n")}`);
	strictEqual(Value.Check(schema, envelope), true, `${label} failed Value.Check against schemas/run-result.json`);
}

function isEnvelopeVerified(envelope: RunResultEnvelopeV2): boolean {
	return (
		envelope.verify.requested > 0 &&
		envelope.verify.checks.length === envelope.verify.requested &&
		envelope.verify.checks.every((check) => check.status === "passed")
	);
}

test("run-end-fixtures validate against schemas/run-result.json and verify answerDelivery, completion, and verify separation", () => {
	const schema = loadRunResultSchema();
	const fixtures = JSON.parse(
		readFileSync(join(REPO_ROOT, "schemas", "run-end-fixtures.json"), "utf8"),
	) as RunEndFixturesDocument;

	strictEqual(fixtures.schemaVersion, 3);
	strictEqual(fixtures.fixtureVersion, 1);
	deepStrictEqual(
		fixtures.cases.map((entry) => entry.id),
		[
			"no_tools_plain_reply",
			"declared_partial_exit_zero",
			"declared_partial_exit_code_fail",
			"empty_text",
			"truncated_output_limit",
			"timeout_deadline",
			"permission_refusal",
			"canceled_interrupted",
			"verified_done",
		],
	);

	const byId = new Map<string, RunEndFixtureCase>();
	for (const fixture of fixtures.cases) {
		byId.set(fixture.id, fixture);
		assertMatchesRunResultSchema(schema, fixture.envelope, fixture.id);
		strictEqual(isAnswerDelivered(fixture.envelope), fixture.expected.answerDelivered, fixture.id);
		strictEqual(fixture.envelope.completion?.state, fixture.expected.completionState, fixture.id);
		strictEqual(isEnvelopeVerified(fixture.envelope), fixture.expected.verified, fixture.id);
	}

	const noTools = byId.get("no_tools_plain_reply");
	ok(noTools !== undefined);
	strictEqual(noTools.envelope.answerDelivery, "delivered");
	deepStrictEqual(noTools.envelope.completion, {
		declared: false,
		claimed: null,
		assessed: "unknown",
		state: "unknown",
		limitations: [],
		unverified: [],
	});
	deepStrictEqual(noTools.envelope.tools, { calls: 0, refused: 0, writes: 0 });
	ok(typeof noTools.envelope.runId === "string" && noTools.envelope.runId.length > 0);
	ok(noTools.envelope.route?.connection !== undefined && noTools.envelope.route.model !== undefined);
	ok(noTools.envelope.result.text.trim().length > 0);

	// Guard the validator itself against vacuous checks on answerDelivery and verifyCheck shape.
	strictEqual(Value.Check(schema, { ...noTools.envelope, answerDelivery: "invalid" }), false);
	strictEqual(
		Value.Check(schema, {
			...noTools.envelope,
			verify: { requested: 1, checks: [{ id: "run-acceptance", command: "pnpm test", passed: true }] },
		}),
		false,
	);

	// Missing answerDelivery must return false even when every other delivery condition passes.
	const { answerDelivery: _omitted, ...withoutAnswerDelivery } = noTools.envelope;
	strictEqual(isAnswerDelivered(withoutAnswerDelivery), false);
	strictEqual(isAnswerDelivered(null), false);
	strictEqual(isAnswerDelivered({ ...noTools.envelope, result: { text: "   ", artifacts: [] } }), false);
	strictEqual(isAnswerDelivered({ ...noTools.envelope, mode: "agent" }), false);
});

test("withRunResultV2 emits answerDelivery delivered, undeclared completion, runId, and route for a real no-tools plain reply", async (t) => {
	const { chatHarness, startCaptureServer } = await import("../harness/context-capture.js");
	const { createLifecycleHome, runInHome } = await import("../harness/lifecycle-home.js");
	const home = createLifecycleHome("headless-no-tools-answer-delivery-", { populate: false });
	t.after(home.cleanup);
	const server = await startCaptureServer(() => ({ text: "Plain no-tools reply." }));
	t.after(() => server.close());

	strictEqual(runResultV2Active(), false);
	const { code, stdout } = await runInHome(home, async () => {
		const { loop, close } = chatHarness({ server });
		try {
			return await withRunResultV2({ format: "json", mode: "main", verify: [] }, () =>
				runHeadlessMainAgent(loop, {
					prompt: "Answer directly with no tools.",
					mode: "json",
					constraints: { allowedTools: [], delegation: "forbidden", readOnly: true },
					shutdown: { onDrain() {}, getExitCode: () => 0, isShuttingDown: () => false },
				}),
			);
		} finally {
			await close();
		}
	});

	strictEqual(code, 0);
	strictEqual(runResultV2Active(), false);
	const envelope = JSON.parse(stdout) as RunResultEnvelopeV2;
	assertMatchesRunResultSchema(loadRunResultSchema(), envelope, "real no-tools plain reply");
	strictEqual(envelope.type, "run_end");
	strictEqual(envelope.schemaVersion, 3);
	strictEqual(envelope.mode, "main");
	strictEqual(envelope.exitCode, 0);
	strictEqual(envelope.outcome, "succeeded");
	strictEqual(envelope.answerDelivery, "delivered");
	strictEqual(isAnswerDelivered(envelope), true);
	deepStrictEqual(envelope.completion, {
		declared: false,
		claimed: null,
		assessed: "unknown",
		state: "unknown",
		limitations: [],
		unverified: [],
	});
	ok(typeof envelope.runId === "string" && envelope.runId.length > 0);
	deepStrictEqual(envelope.route, { connection: "capture-a", model: "capture-model" });
	deepStrictEqual(envelope.tools, { calls: 0, refused: 0, writes: 0 });
	strictEqual(envelope.result.text, "Plain no-tools reply.");
	strictEqual(isEnvelopeVerified(envelope), false);
});

test("withRunResultV2 emits answerDelivery truncated for output-limit partial text", async (t) => {
	const { createLifecycleHome, runInHome } = await import("../harness/lifecycle-home.js");
	const home = createLifecycleHome("headless-truncated-answer-delivery-", { populate: false });
	t.after(home.cleanup);
	const partialMessage = {
		role: "assistant",
		stopReason: "length",
		content: [{ type: "text", text: "Partial prose cut off by the output limit" }],
		usage: { input: 10, output: 64, cacheRead: 0, cacheWrite: 0, totalTokens: 74, cost: { total: 0 } },
	};
	let handler: (event: unknown) => void = () => {};
	const stub: Record<string, unknown> = {
		onEvent: (next: (event: unknown) => void) => {
			handler = next;
			return () => {};
		},
		getSessionId: () => "sess_truncated",
		submit: async () => {
			handler({ type: "agent_start" });
			handler({ type: "message_end", message: partialMessage });
			handler({ type: "agent_end", messages: [partialMessage] });
		},
		whenIdle: async () => {},
		lastRunSnapshot: () => ({ connectionId: "local", wireModelId: "qwen3-32b" }),
		isStreaming: () => false,
	};
	const chat = new Proxy(stub, { get: (target, key) => (key in target ? target[key as string] : undefined) });

	strictEqual(runResultV2Active(), false);
	const { code: exitCode, stdout } = await runInHome(home, () =>
		withRunResultV2({ format: "json", mode: "main", verify: [] }, () =>
			runHeadlessMainAgent(
				chat as never,
				{
					prompt: "Write a long report.",
					mode: "json",
					shutdown: { onDrain() {}, getExitCode: () => 0, isShuttingDown: () => false },
				} as never,
			),
		),
	);

	strictEqual(exitCode, 1);
	strictEqual(runResultV2Active(), false);
	const lines = stdout.trim().split("\n").filter(Boolean);
	ok(lines.length > 0, `expected run_end JSON on stdout, got: ${JSON.stringify(stdout)}`);
	const envelope = JSON.parse(lines[lines.length - 1] ?? "") as RunResultEnvelopeV2;
	assertMatchesRunResultSchema(loadRunResultSchema(), envelope, "truncated output-limit partial text");
	strictEqual(envelope.type, "run_end");
	strictEqual(envelope.exitCode, 1);
	strictEqual(envelope.outcome, "failed");
	strictEqual(envelope.answerDelivery, "truncated");
	strictEqual(envelope.result.text, "Partial prose cut off by the output limit");
	strictEqual(isAnswerDelivered(envelope), false);
	deepStrictEqual(envelope.route, { connection: "local", model: "qwen3-32b" });
});

test("withRunResultV2 resets runResultV2Active after early -o preflight failure and emits answerDelivery none", async (t) => {
	const { captureAsyncStdout } = await import("../harness/lifecycle-home.js");
	const dir = mkdtempSync(join(tmpdir(), "pancode-v2-output-preflight-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	strictEqual(runResultV2Active(), false);
	let ran = false;
	const { value: exitCode, stdout } = await captureAsyncStdout(() =>
		withRunResultV2(
			{
				format: "json",
				mode: "main",
				verify: [],
				cwd: dir,
				outputLastMessage: join(dir, "missing-parent", "last-message.txt"),
			},
			async () => {
				ran = true;
				return 0;
			},
		),
	);

	strictEqual(ran, false);
	strictEqual(exitCode, 2);
	strictEqual(runResultV2Active(), false);
	const lines = stdout.trim().split("\n").filter(Boolean);
	ok(lines.length > 0, `expected run_end JSON on stdout, got: ${JSON.stringify(stdout)}`);
	const envelope = JSON.parse(lines[lines.length - 1] ?? "") as RunResultEnvelopeV2;
	assertMatchesRunResultSchema(loadRunResultSchema(), envelope, "early -o preflight failure");
	strictEqual(envelope.type, "run_end");
	strictEqual(envelope.exitCode, 2);
	strictEqual(envelope.outcome, "failed");
	strictEqual(envelope.answerDelivery, "none");
	strictEqual(isAnswerDelivered(envelope), false);
});

// Red when a run registers an optional tool (src/entry/boot/tools.ts) that the printed prompt's plan leaves out (#115).
test("run --dry-run --show-system-prompt prints the system prompt the run sends", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "pancode-printed-prompt-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const work = join(root, "work");
	const answers = join(root, "answers.yaml");
	mkdirSync(join(home, "config"), { recursive: true });
	mkdirSync(work);
	const fixture = await startOpenAICompatFixture("done");
	t.after(() => closeServer(fixture.server));

	writeFileSync(answers, "answers: []\n");
	writeFileSync(
		join(home, "config", "settings.yaml"),
		`version: 2
integrations: { hub: { index: "" } }
routes: { decide: mock-chat/mock-model, vision: mock-chat/mock-model }
`,
	);
	seedOpenAICompatToolOrchestrator(join(home, "config"), fixture.url);
	const env = { ...process.env, ...scratchPancodeEnvVars(home), HOME: home, PANCODE_TEST_OPENAI_KEY: "fixture-key" };
	const args = ["run", "--answers", answers, "Say done."];

	const printed = await runSourceCli([...args, "--dry-run", "--show-system-prompt"], { cwd: work, env });
	strictEqual(printed.code, 0, printed.stderr);
	const sent = await runSourceCli(args, { cwd: work, env });
	strictEqual(sent.code, 0, sent.stderr);
	const [system] = fixture.requests[0]?.messages as Array<{ content: string }>;
	strictEqual(JSON.parse(printed.stdout).prompt.text, system?.content);
});
