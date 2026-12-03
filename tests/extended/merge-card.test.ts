// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { getEventListeners } from "node:events";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { mapExitCode } from "../../src/cli/run.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import {
	appendUnrunPackageChecksNote,
	formatCheckCommand,
	unrunPackageCheckCount,
} from "../../src/core/host-verification.js";
import { validateResultContract } from "../../src/domains/agents/result-contract.js";
import { buildEvidencePacket } from "../../src/domains/dispatch/evidence-packet.js";
import {
	askDiscardCard,
	askLandCard,
	askMergeCard,
	askRefusedCheckCard,
} from "../../src/domains/dispatch/merge-card.js";
import { mergeWithheldDetail } from "../../src/domains/dispatch/merge-gate.js";
import { receiptAssurance } from "../../src/domains/dispatch/run-settlement.js";
import type { RunResult } from "../../src/domains/dispatch/types.js";
import { trustVerdict, validationClause } from "../../src/domains/evidence/trust-projection.js";
import { parseStandaloneExtensionCheckArgv } from "../../src/domains/safety/index.js";
import { createRunEffectsRecorder } from "../../src/domains/safety/run-effects.js";
import type { AskUserHandler, AskUserQuestion, AskUserResult } from "../../src/tools/ask-user.js";
import { nextHostValidationAction } from "../../src/tools/dispatch-output.js";
import { makeDispatchBundle } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { fixtureEnvelope, fixtureReceiptDraft } from "../harness/receipt.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";
import { settledRunTrust } from "../harness/settled-run.js";

const INPUT = { branch: "pancode/task-1", changedPaths: ["src/a.ts"], reason: "the report claims no check" };

function pick(label: string): AskUserResult {
	return { answers: [{ question: "q", answer: label, options: [label] }] };
}

function scripted(replies: AskUserResult[]): { ask: AskUserHandler; asked: AskUserQuestion[] } {
	const asked: AskUserQuestion[] = [];
	const ask: AskUserHandler = async (questions) => {
		const question = questions[0];
		if (question !== undefined) asked.push(question);
		return replies.shift() ?? { answers: [], cancelled: true };
	};
	return { ask, asked };
}

function labelAt(question: AskUserQuestion | undefined): string | undefined {
	const index = question?.defaultOption;
	return index === undefined ? undefined : question?.options?.[index]?.label;
}

test("the card opens on Keep branch and the discard confirm opens on Back", async () => {
	const { ask, asked } = scripted([pick("Discard"), pick("Back"), pick("Keep branch")]);
	const outcome = await askMergeCard({ ask }, INPUT);
	deepStrictEqual(outcome, { choice: "keep", cause: "answered" });
	deepStrictEqual(asked.map(labelAt), ["Keep branch", "Back", "Keep branch"]);
});

test("Land and a confirmed Delete are the only destructive outcomes; Esc keeps the branch", async () => {
	deepStrictEqual(await askMergeCard({ ask: scripted([pick("Land")]).ask }, INPUT), {
		choice: "land",
		cause: "answered",
	});
	deepStrictEqual(await askMergeCard({ ask: scripted([pick("Discard"), pick("Delete")]).ask }, INPUT), {
		choice: "discard",
		cause: "answered",
	});
	deepStrictEqual(await askMergeCard({ ask: scripted([{ answers: [], cancelled: true }]).ask }, INPUT), {
		choice: "keep",
		cause: "escaped",
	});
});

test("a screen another overlay holds delays the card instead of settling it", async () => {
	const { ask, asked } = scripted([{ answers: [], cancelled: true, unavailable: true }, pick("Land")]);
	const outcome = await askMergeCard({ ask, retryMs: 1 }, INPUT);
	strictEqual(outcome.choice, "land");
	strictEqual(asked.length, 2);
});

test("elapsed screen retries release their abort listeners", async () => {
	let attempts = 0;
	const keepAlive = setInterval(() => {}, 1000);
	try {
		const outcome = await askMergeCard(
			{
				retryMs: 1,
				ask: async (_questions, options) => {
					strictEqual(getEventListeners(options?.signal as AbortSignal, "abort").length, 0);
					return ++attempts < 15 ? { answers: [], unavailable: true } : pick("Keep branch");
				},
			},
			INPUT,
		);
		strictEqual(outcome.choice, "keep");
		strictEqual(attempts, 15);
	} finally {
		clearInterval(keepAlive);
	}
});

test("a branch that changes protected paths is not offered a Land, and the card says why", async () => {
	const { ask, asked } = scripted([pick("Land")]);
	const outcome = await askMergeCard({ ask }, { ...INPUT, protectedPaths: ["docs/policy.md"] });
	deepStrictEqual(
		asked[0]?.options?.map((option) => option.label),
		["Keep branch", "Discard"],
	);
	strictEqual(labelAt(asked[0]), "Keep branch");
	strictEqual(asked[0]?.question.includes("docs/policy.md"), true);
	deepStrictEqual(outcome, { choice: "keep", cause: "unlisted" });
});

test("the merge card distinguishes a host failure also observed on the base", async () => {
	const { ask, asked } = scripted([pick("Keep branch")]);
	await askMergeCard(
		{ ask },
		{
			...INPUT,
			workerFailedChecks: ["test"],
			hostVerification: {
				status: "rejected",
				checks: [
					{
						check: "test",
						argv: ["npm", "test"],
						cwd: ".",
						exitCode: 1,
						durationMs: 10,
						memo: false,
						outputTail: "failure",
						baseComparison: { status: "failed", base: "base-sha", exitCode: 1 },
					},
				],
			},
		},
	);
	match(asked[0]?.question ?? "", /Worker-reported check 'test': the check also fails on base base-sha/);
	match(asked[0]?.question ?? "", /does not establish that the worker caused/);
});

test("a host failure also observed on the base leaves quality unknown, not failed", () => {
	const check = {
		check: "test",
		argv: ["npm", "test"],
		cwd: ".",
		exitCode: 1,
		durationMs: 10,
		memo: false,
		outputTail: "failure",
	};
	const status = (baseComparison: { status: "passed" | "failed"; base: string; exitCode: number }) =>
		settledRunTrust({
			...fixtureReceiptDraft(fixtureEnvelope()),
			...{
				runId: "run-1",
				hostVerification: { status: "rejected", checks: [{ ...check, baseComparison }] },
			},
		}).validationGrounding.state;
	strictEqual(status({ status: "failed", base: "base-sha", exitCode: 1 }), "unknown");
	strictEqual(status({ status: "passed", base: "base-sha", exitCode: 0 }), "failed");
});

test("a confirmed baseline failure is explained by the shared validation projection", () => {
	const validationGrounding = settledRunTrust({
		...fixtureReceiptDraft(fixtureEnvelope()),
		...{
			runId: "baseline-run",
			hostVerification: {
				status: "rejected",
				checks: [
					{
						check: "test",
						argv: ["npm", "test"],
						cwd: ".",
						exitCode: 1,
						durationMs: 10,
						memo: false,
						outputTail: "failure",
						baseComparison: { status: "failed", base: "base-sha", exitCode: 1 },
					},
				],
			},
		},
	}).validationGrounding;
	strictEqual(validationGrounding.state, "unknown");
	match(validationClause({ validationGrounding }), /also failed on task base; change validation unknown/);
});

test("host verification passed and the worker's own check failed: merge, exit code and card agree (M9)", async () => {
	// The worker edits, then sees its own `npm test` fail on the final tree; the host's declared check passes.
	const recorder = createRunEffectsRecorder(process.cwd());
	recorder.start("fix", "edit", { path: "src/a.ts" });
	recorder.finish("fix", false);
	recorder.start("red", "bash", { command: "npm test" });
	recorder.checkOutcome("red", "error");
	recorder.finish("red", true);
	const contract = { kind: "mutation-report" } as const;
	const output = JSON.stringify({
		completion: { state: "done", limitations: [], unverified: [] },
		mutatedPaths: ["src/a.ts"],
		validations: [{ name: "npm test", passed: false, evidence: "exit 1" }],
	});
	const resultContract = validateResultContract({
		contract,
		output,
		cwd: process.cwd(),
		networkAllowed: false,
		filesystem: { readFile: () => "" },
		observedRunEffects: recorder.snapshot(),
	});
	const draft = {
		...fixtureReceiptDraft(fixtureEnvelope()),
		quality: { ...fixtureReceiptDraft(fixtureEnvelope()).quality, resultContract },
		hostVerification: {
			status: "verified" as const,
			checks: [
				{ check: "lint", argv: ["npm", "run", "lint"], cwd: ".", exitCode: 0, durationMs: 10, memo: false, outputTail: "" },
			],
		},
	};
	// One assurance, read by every consumer (DESIGN 4.8).
	const assurance = receiptAssurance(draft);
	strictEqual(assurance, "compromised");
	strictEqual(trustVerdict(settledRunTrust(draft)), assurance);
	match(
		mergeWithheldDetail({ assurance, contract, output, branch: INPUT.branch }) ?? "",
		/^merge withheld: the worker's own report lists a failing validation \(npm test\)/u,
	);
	strictEqual(await mapExitCode({ exitCode: 0, verdict: { assurance } } as unknown as RunResult), 1);
	const { ask, asked } = scripted([pick("Keep branch")]);
	await askMergeCard({ ask }, { ...INPUT, workerFailedChecks: ["npm test"], hostVerification: draft.hostVerification });
	match(asked[0]?.question ?? "", /Worker-reported check 'npm test'/u);
});
test("askDiscardCard opens on Keep branch, deletes only on labelled Delete, and keeps on Esc or typed text (78)", async () => {
	const input = { entries: [{ label: "pancode/task/t1", detail: "1 commit, 1 file changed" }] };
	const keepRun = scripted([pick("Keep branch")]);
	deepStrictEqual(await askDiscardCard({ ask: keepRun.ask }, input), { choice: "keep", cause: "answered" });
	strictEqual(labelAt(keepRun.asked[0]), "Keep branch");
	deepStrictEqual(await askDiscardCard({ ask: scripted([pick("Delete")]).ask }, input), {
		choice: "discard",
		cause: "answered",
	});
	deepStrictEqual(await askDiscardCard({ ask: scripted([{ answers: [], cancelled: true }]).ask }, input), {
		choice: "keep",
		cause: "escaped",
	});
	deepStrictEqual(
		await askDiscardCard({ ask: scripted([{ answers: [{ question: "q", answer: "Delete" }] }]).ask }, input),
		{ choice: "keep", cause: "unlisted" },
	);
});

test("refused package-check parser accepts exact CLI shape and rejects shell syntax, extra flags, or hub mutations (79)", () => {
	deepStrictEqual(parseStandaloneExtensionCheckArgv("pancode extensions test pancode/extension"), {
		argv: ["pancode", "extensions", "test", "pancode/extension"],
		targetPath: "pancode/extension",
	});
	deepStrictEqual(parseStandaloneExtensionCheckArgv("pancode extensions validate . --json"), {
		argv: ["pancode", "extensions", "validate", ".", "--json"],
		targetPath: ".",
	});
	deepStrictEqual(parseStandaloneExtensionCheckArgv("node dist/cli/index.js extensions test pkg"), {
		argv: ["node", "dist/cli/index.js", "extensions", "test", "pkg"],
		targetPath: "pkg",
	});
	deepStrictEqual(parseStandaloneExtensionCheckArgv("tsx src/cli/index.ts extensions validate pkg"), {
		argv: ["tsx", "src/cli/index.ts", "extensions", "validate", "pkg"],
		targetPath: "pkg",
	});
	deepStrictEqual(parseStandaloneExtensionCheckArgv("pancode extensions test pkg # approved by lead"), {
		argv: ["pancode", "extensions", "test", "pkg"],
		targetPath: "pkg",
	});
	strictEqual(formatCheckCommand(["pancode", "extensions", "test", "a\u202eb"]), "pancode extensions test a\\u{202e}b");
	strictEqual(formatCheckCommand(["pancode", "extensions", "test", "."], "pa"), "pancode extensions test . (in pa)");
	strictEqual(parseStandaloneExtensionCheckArgv("pancode extensions test pkg --json"), null);
	strictEqual(parseStandaloneExtensionCheckArgv("pancode extensions test a b"), null);
	strictEqual(parseStandaloneExtensionCheckArgv("pancode extensions test foo && rm -rf /"), null);
	strictEqual(parseStandaloneExtensionCheckArgv("pancode extensions test $(whoami)"), null);
	strictEqual(parseStandaloneExtensionCheckArgv("pancode extensions test foo > out.txt"), null);
	strictEqual(parseStandaloneExtensionCheckArgv("pancode hub install plugin:panwrite"), null);
	strictEqual(parseStandaloneExtensionCheckArgv("FOO=1 pancode extensions test foo"), null);
	strictEqual(parseStandaloneExtensionCheckArgv("sudo pancode extensions test foo"), null);
	strictEqual(parseStandaloneExtensionCheckArgv("npx pancode extensions test foo"), null);
	strictEqual(
		parseStandaloneExtensionCheckArgv("node -e 'process.exit(0)' dist/cli/index.js extensions test foo"),
		null,
	);
});

test("refused package-check card opens on Skip, confines paths, requires sandbox, never upgrades to verified, and surfaces named unrun checks (79)", async () => {
	const checkInput = {
		agentId: "tester",
		runId: "run-79",
		commands: ["pancode extensions test pancode/extension"],
		cwd: "/work/repo",
	};
	const { ask: inspectAsk, asked } = scripted([pick("Skip")]);
	deepStrictEqual(await askRefusedCheckCard({ ask: inspectAsk }, checkInput), { choice: "skip", cause: "answered" });
	strictEqual(asked[0]?.defaultOption, 1);
	match(asked[0]?.question ?? "", /pancode extensions test pancode\/extension/u);
	deepStrictEqual(await askRefusedCheckCard({ ask: scripted([pick("Run check")]).ask }, checkInput), {
		choice: "run",
		cause: "answered",
	});
	deepStrictEqual(await askRefusedCheckCard({ ask: scripted([{ answers: [], cancelled: true }]).ask }, checkInput), {
		choice: "skip",
		cause: "escaped",
	});
	deepStrictEqual(
		await askRefusedCheckCard({ ask: scripted([{ answers: [{ question: "q", answer: "Run check" }] }]).ask }, checkInput),
		{ choice: "skip", cause: "unlisted" },
	);
	const mergeCard = scripted([pick("Keep branch")]);
	await askMergeCard({ ask: mergeCard.ask }, { ...INPUT, unrunPackageChecks: checkInput.commands });
	match(mergeCard.asked[0]?.question ?? "", /Unrun package check 'pancode extensions test pancode\/extension'/u);
	const landCard = scripted([pick("Keep branch")]);
	await askLandCard(
		{ ask: landCard.ask },
		{
			branch: "pancode/task-1",
			commits: ["abc1234 feat"],
			changed: "1 file",
			uncommitted: 0,
			unrunPackageChecks: checkInput.commands,
		},
	);
	match(landCard.asked[0]?.question ?? "", /Unrun package check 'pancode extensions test pancode\/extension'/u);

	const env = await isolatePancodeEnv("pancode-refused-check-79-");
	const projectDir = join(env.dir, "project");
	const binDir = join(env.dir, "bin");
	mkdirSync(join(projectDir, "pancode", "extension"), { recursive: true });
	mkdirSync(join(projectDir, "pa"), { recursive: true });
	mkdirSync(join(projectDir, "pb"), { recursive: true });
	writeFileSync(join(projectDir, "pa", "pass.flag"), "ok\n");
	writeFileSync(join(projectDir, "pb", "pass.flag"), "ok\n");
	mkdirSync(join(projectDir, "swapdir"), { recursive: true });
	mkdirSync(join(projectDir, "swapcard"), { recursive: true });
	symlinkSync("/etc", join(projectDir, "link-out"));
	mkdirSync(binDir, { recursive: true });
	const stubPancode = join(binDir, "pancode");
	writeFileSync(
		stubPancode,
		`#!/bin/sh
if [ -f "$PWD/sleep.flag" ]; then
  sleep 10
  exit 0
fi
if [ "$1" = "extensions" ] && [ "$2" = "test" ] && [ -f "$PWD/pass.flag" ]; then
  echo "extension checks passed"
  exit 0
fi
echo "extension syntax error" >&2
exit 1
`,
	);
	chmodSync(stubPancode, 0o755);
	const prevPath = process.env.PATH ?? "";
	process.env.PATH = `${binDir}:${prevPath}`;

	const runCase = async (
		reply: AskUserResult | null,
		opts: {
			shouldPass?: boolean;
			sandbox: "auto" | "off";
			blockedCalls?: Array<{ command?: string; cwd?: string; tool?: "bash" | "verify"; args?: Record<string, unknown> }>;
			afterStartHook?: () => void;
			onAsk?: () => Promise<AskUserResult>;
			abortOnRunningCheck?: boolean;
		},
	): Promise<{ receipt: RunResult; askedQuestions: AskUserQuestion[] }> => {
		const passFlag = join(projectDir, "pass.flag");
		if (opts.shouldPass) writeFileSync(passFlag, "ok\n");
		else rmSync(passFlag, { force: true });
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.safety.sandbox = opts.sandbox;
		settings.fleet.retry.maxRetries = 0;
		settings.connections = [{ id: "only-route", runtime: "openai", defaultModel: "fixture-model" }];
		settings.fleet.default = { connection: "only-route", model: "fixture-model", thinkingLevel: "off" };
		settings.fleet.profiles = {};
		const askedQuestions: AskUserQuestion[] = [];
		const context = dispatchStubContext({ settings });
		const bundle = makeDispatchBundle(context, {
			...(reply !== null || opts.onAsk !== undefined
				? {
						operatorAsk: {
							available: () => true,
							ask: async (questions) => {
								if (questions[0] !== undefined) askedQuestions.push(questions[0]);
								if (opts.onAsk) return opts.onAsk();
								return reply ?? pick("Skip");
							},
						},
					}
				: {}),
			spawnWorker: () => {
				writeFileSync(join(projectDir, "test-ext.js"), "export const x = 1;\n");
				const calls = opts.blockedCalls ?? [
					{ command: "pancode extensions test pancode/extension" },
					{ command: "pancode extensions test pancode/extension" },
				];
				return {
					pid: null,
					promise: Promise.resolve({ exitCode: 0, signal: null }),
					heartbeatAt: { current: Date.now(), monotonic: performance.now() },
					abort() {},
					events: (async function* () {
						yield { type: "tool_execution_start", toolCallId: "w1", toolName: "write", args: { path: "test-ext.js" } };
						yield { type: "tool_execution_end", toolCallId: "w1", toolName: "write", isError: false };
						yield {
							type: "pancode_tool_finish",
							payload: { tool: "write", toolCallId: "w1", outcome: "ok", durationMs: 1 },
						};
						for (const [i, call] of calls.entries()) {
							const id = `b${i}`;
							const tool = call.tool ?? "bash";
							yield {
								type: "tool_execution_start",
								toolCallId: id,
								toolName: tool,
								args: call.args ?? { command: call.command, ...(call.cwd ? { cwd: call.cwd } : {}) },
							};
							yield {
								type: "pancode_tool_finish",
								payload: {
									tool,
									toolCallId: id,
									outcome: "blocked",
									decision: "blocked",
									actionClass: "execute",
									ruleId: "hub-confirm",
									reasonCode: "hub-confirm",
									durationMs: 1,
								},
							};
						}
						opts.afterStartHook?.();
						yield {
							type: "message_end",
							message: {
								role: "assistant",
								stopReason: "stop",
								content: JSON.stringify({
									mutatedPaths: ["test-ext.js"],
									validations: [],
									commitMessage: "add extension test",
									summary: "wrote test-ext.js",
									completion: { state: "done", limitations: [], unverified: [] },
								}),
							},
						};
					})(),
				};
			},
		});
		await bundle.extension.start();
		const unsubscribe = opts.abortOnRunningCheck
			? context.bus.subscribe("run.progressed", (payload) => {
					const event = (payload as { runId?: string; event?: { type?: string; message?: string } }).event;
					const runId = (payload as { runId?: string }).runId;
					if (runId && event?.type === "host_verification" && event.message === "running host checks") {
						bundle.contract.abort(runId);
					}
				})
			: undefined;
		try {
			const handle = await bundle.contract.dispatch({
				agentId: "tester",
				executionRole: "builder",
				task: "Add extension tests",
				cwd: projectDir,
			});
			const receipt = await handle.finalPromise;
			return { receipt, askedQuestions };
		} finally {
			unsubscribe?.();
			await bundle.extension.stop?.();
		}
	};

	try {
		// 1. No sandbox -> no card offered; check stays reported as unattended with cause no_sandbox.
		const noSandbox = await runCase(pick("Run check"), { shouldPass: false, sandbox: "off" });
		strictEqual(noSandbox.askedQuestions.length, 0);
		strictEqual(noSandbox.receipt.hostVerification, undefined);
		deepStrictEqual(noSandbox.receipt.refusedPackageChecks, [
			{ command: "pancode extensions test pancode/extension", status: "unattended", reason: "no_sandbox" },
		]);
		match(
			appendUnrunPackageChecksNote({
				output: { state: "final", text: "summary" },
				refusedPackageChecks: noSandbox.receipt.refusedPackageChecks,
			}),
			/\[unrun package checks: pancode extensions test pancode\/extension \(unattended: no_sandbox\)\]/u,
		);

		// 2. Must-fix 1 + 3 + 4: all blocked hub-confirm calls (incl. symlink-out, hub mutation, 5+ checks, per-cwd)
		// reach reviewer unrunChecks; only eligible checks appear on the card with relative cwd; missing entry stays unrun.
		const mixed = await runCase(pick("Run all"), {
			shouldPass: true,
			sandbox: "auto",
			blockedCalls: [
				{ command: "pancode extensions test .", cwd: "pa" },
				{ command: "pancode extensions test .", cwd: "pb" },
				{ command: "pancode extensions test link-out" },
				{ command: "pancode hub install plugin:panwrite" },
				{ command: "tsx src/cli/index.ts extensions test pancode/extension" },
			],
		});
		strictEqual(mixed.askedQuestions.length, 1);
		match(mixed.askedQuestions[0]?.question ?? "", /pancode extensions test \. \(in pa\)/u);
		match(mixed.askedQuestions[0]?.question ?? "", /pancode extensions test \. \(in pb\)/u);
		ok(!(mixed.askedQuestions[0]?.question ?? "").includes("link-out"), "symlink-out must not appear on card");
		ok(!(mixed.askedQuestions[0]?.question ?? "").includes("hub install"), "hub mutation must not appear on card");
		strictEqual(mixed.receipt.outcome, "succeeded", "missing executable/entry must not reject the run");
		strictEqual(mixed.receipt.refusedPackageChecks?.length, 5);
		const byCmd = new Map((mixed.receipt.refusedPackageChecks ?? []).map((e) => [e.command, e]));
		strictEqual(byCmd.get("pancode extensions test link-out")?.reason, "outside_worktree");
		strictEqual(byCmd.get("pancode hub install plugin:panwrite")?.reason, "ineligible");
		strictEqual(byCmd.get("tsx src/cli/index.ts extensions test pancode/extension")?.reason, "executable_unavailable");
		const mixedPacket = buildEvidencePacket([1], [{ ordinal: 1, receipt: mixed.receipt, resultPath: null, diff: null }]);
		const unrunCmds = (mixedPacket.subjects[0]?.unrunChecks ?? []).map((u) => u.command);
		ok(unrunCmds.includes("pancode extensions test link-out"), "symlink-out stays visible to reviewer");
		ok(unrunCmds.includes("pancode hub install plugin:panwrite"), "hub mutation stays visible to reviewer");
		ok(
			unrunCmds.includes("tsx src/cli/index.ts extensions test pancode/extension"),
			"missing entry stays visible to reviewer",
		);

		// 3. Sandbox auto + Run check on failing test -> rejected hostVerification, run fails.
		const failed = await runCase(pick("Run check"), { shouldPass: false, sandbox: "auto" });
		strictEqual(failed.askedQuestions.length, 1);
		strictEqual(failed.receipt.hostVerification?.status, "rejected");
		strictEqual(failed.receipt.outcome, "failed");
		strictEqual(failed.receipt.outcomeCode, "host_verification_rejected");
		deepStrictEqual(failed.receipt.refusedPackageChecks, [
			{ command: "pancode extensions test pancode/extension", status: "run" },
		]);

		// 4. Sandbox auto + Run check on passing test -> never upgrades to verified and never suppresses nextHostValidationAction.
		const passed = await runCase(pick("Run check"), { shouldPass: true, sandbox: "auto" });
		strictEqual(passed.askedQuestions.length, 1);
		strictEqual(passed.receipt.hostVerification?.status, "skipped");
		strictEqual(passed.receipt.outcome, "succeeded");
		ok(
			nextHostValidationAction({
				...passed.receipt,
				validationGrounding: { basis: "no-command-executed", claimed: 1, grounded: 0, ungrounded: ["npm test"] },
			}) !== null,
			"passed refused package check must not suppress nextHostValidationAction",
		);

		// 5. Must-fix 2: cancel while check is running (deterministic on running-host-checks bus event) -> unattended (aborted), never rejects.
		writeFileSync(join(projectDir, "sleep.flag"), "1\n");
		try {
			const aborted = await runCase(pick("Run check"), {
				shouldPass: false,
				sandbox: "auto",
				abortOnRunningCheck: true,
			});
			strictEqual(aborted.receipt.hostVerification, undefined);
			deepStrictEqual(aborted.receipt.refusedPackageChecks, [
				{ command: "pancode extensions test pancode/extension", status: "unattended", reason: "aborted" },
			]);
			ok(aborted.receipt.outcomeCode !== "host_verification_rejected", "aborted check must not reject host verification");
		} finally {
			rmSync(join(projectDir, "sleep.flag"), { force: true });
		}

		// 6. Must-fix 1 A1+A2: 9 distinct checks record +2 more overflow (total count 9); 245-char target in pa vs pb keeps both suffixes.
		const nine = await runCase(pick("Skip"), {
			shouldPass: false,
			sandbox: "auto",
			blockedCalls: Array.from({ length: 9 }, (_, i) => ({ command: `pancode extensions test d${i + 1}` })),
		});
		strictEqual(nine.receipt.refusedPackageChecks?.length, 8);
		strictEqual(nine.receipt.refusedPackageChecks?.[7]?.reason, "cap_exceeded");
		match(nine.receipt.refusedPackageChecks?.[7]?.command ?? "", /^\+2 more refused hub-confirm commands$/u);
		strictEqual(unrunPackageCheckCount(nine.receipt.refusedPackageChecks), 9);
		const ninePacket = buildEvidencePacket([1], [{ ordinal: 1, receipt: nine.receipt, resultPath: null, diff: null }]);
		strictEqual(ninePacket.subjects[0]?.unrunChecks?.length, 8);
		strictEqual(ninePacket.subjects[0]?.unrunChecks?.[7]?.reason, "cap_exceeded");

		const longTarget = `${"a".repeat(245)}`;
		const longPair = await runCase(pick("Skip"), {
			shouldPass: false,
			sandbox: "auto",
			blockedCalls: [
				{ command: `pancode extensions test ${longTarget}`, cwd: "pa" },
				{ command: `pancode extensions test ${longTarget}`, cwd: "pb" },
			],
		});
		strictEqual(longPair.receipt.refusedPackageChecks?.length, 2, "same 245-char target in pa vs pb must not collide");
		ok(longPair.receipt.refusedPackageChecks?.[0]?.command.endsWith(" (in pa)"));
		ok(longPair.receipt.refusedPackageChecks?.[1]?.command.endsWith(" (in pb)"));

		// 7. Round-4 Must-fix 2: 200-char target answered Run check uses short id (no ENAMETOOLONG) and keeps command on receipt.
		const longRunTarget = `${"a".repeat(95)}/${"b".repeat(104)}`;
		mkdirSync(join(projectDir, longRunTarget), { recursive: true });
		const longRan = await runCase(pick("Run check"), {
			shouldPass: true,
			sandbox: "auto",
			blockedCalls: [{ command: `pancode extensions test ${longRunTarget}` }],
		});
		strictEqual(longRan.receipt.outcome, "succeeded");
		strictEqual(longRan.receipt.hostVerification?.checks[0]?.check, "package-check-1");
		deepStrictEqual(longRan.receipt.refusedPackageChecks, [
			{ command: `pancode extensions test ${longRunTarget}`, status: "run" },
		]);

		// 8. Round-4 Must-fix 3: verify-call hub-confirm refusal is captured for card, receipt, reviewer unrunChecks, and count.
		mkdirSync(join(projectDir, ".pancode"), { recursive: true });
		writeFileSync(
			join(projectDir, ".pancode", "verifiers.yaml"),
			JSON.stringify({
				version: 2,
				checks: [
					{
						id: "ext-test",
						description: "Test extension",
						command: ["pancode", "extensions", "test", "pancode/extension"],
						cwd: ".",
						timeoutMs: 30_000,
						tags: [],
					},
				],
			}),
		);
		const verifySkipped = await runCase(pick("Skip"), {
			shouldPass: false,
			sandbox: "auto",
			blockedCalls: [{ tool: "verify", args: { check: "ext-test" } }],
		});
		strictEqual(verifySkipped.askedQuestions.length, 1);
		deepStrictEqual(verifySkipped.receipt.refusedPackageChecks, [
			{ command: "pancode extensions test pancode/extension", status: "skipped" },
		]);
		strictEqual(unrunPackageCheckCount(verifySkipped.receipt.refusedPackageChecks), 1);
		const verifyPacket = buildEvidencePacket(
			[1],
			[{ ordinal: 1, receipt: verifySkipped.receipt, resultPath: null, diff: null }],
		);
		strictEqual(verifyPacket.subjects[0]?.unrunChecks?.[0]?.command, "pancode extensions test pancode/extension");

		// 6. Must-fix 5: TOCTOU swap (during worker run and while card is open) + `~` cwd rejected at run time.
		const toctou = await runCase(null, {
			shouldPass: false,
			sandbox: "auto",
			blockedCalls: [
				{ command: "pancode extensions test swapdir" },
				{ command: "pancode extensions test swapcard" },
				{ command: "pancode extensions test .", cwd: "~/pkg" },
			],
			afterStartHook: () => {
				rmSync(join(projectDir, "swapdir"), { recursive: true, force: true });
				symlinkSync("/etc", join(projectDir, "swapdir"));
			},
			onAsk: async () => {
				rmSync(join(projectDir, "swapcard"), { recursive: true, force: true });
				symlinkSync("/etc", join(projectDir, "swapcard"));
				return pick("Run check");
			},
		});
		strictEqual(
			toctou.askedQuestions.length,
			1,
			"only swapcard was eligible at card open; swapdir and ~ cwd were excluded",
		);
		strictEqual(toctou.receipt.hostVerification, undefined, "swapcard swapped while card was open must not execute");
		deepStrictEqual(toctou.receipt.refusedPackageChecks, [
			{ command: "pancode extensions test swapdir", status: "unattended", reason: "outside_worktree" },
			{ command: "pancode extensions test swapcard", status: "unattended", reason: "outside_worktree" },
			{ command: "pancode extensions test . (in ~/pkg)", status: "unattended", reason: "outside_worktree" },
		]);
	} finally {
		process.env.PATH = prevPath;
		env.restore();
	}
});
