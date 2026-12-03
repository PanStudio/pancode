// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { getEventListeners } from "node:events";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { mapExitCode } from "../../src/cli/run.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { validateResultContract } from "../../src/domains/agents/result-contract.js";
import { buildEvidencePacket } from "../../src/domains/dispatch/evidence-packet.js";
import { askMergeCard, askRefusedCheckCard } from "../../src/domains/dispatch/merge-card.js";
import { mergeWithheldDetail } from "../../src/domains/dispatch/merge-gate.js";
import { receiptAssurance } from "../../src/domains/dispatch/run-settlement.js";
import type { RunResult } from "../../src/domains/dispatch/types.js";
import { trustVerdict, validationClause } from "../../src/domains/evidence/trust-projection.js";
import { parseStandaloneExtensionCheckArgv } from "../../src/domains/safety/index.js";
import { createRunEffectsRecorder } from "../../src/domains/safety/run-effects.js";
import type { AskUserHandler, AskUserQuestion, AskUserResult } from "../../src/tools/ask-user.js";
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

test("refused package-check parser accepts standalone extension checks and rejects shell syntax or hub mutations (79)", () => {
	deepStrictEqual(parseStandaloneExtensionCheckArgv("pancode extensions test pancode/extension"), [
		"pancode",
		"extensions",
		"test",
		"pancode/extension",
	]);
	deepStrictEqual(parseStandaloneExtensionCheckArgv("pancode extensions validate ."), [
		"pancode",
		"extensions",
		"validate",
		".",
	]);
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

test("refused package-check card opens on Skip, runs only on explicit Run check, and feeds verdict into receipt and reviewer packet (79)", async () => {
	const checkInput = {
		agentId: "tester",
		runId: "run-79",
		command: "pancode extensions test pancode/extension",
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
	const landCard = scripted([pick("Keep branch")]);
	await askMergeCard({ ask: landCard.ask }, { ...INPUT, unrunPackageChecks: [checkInput.command] });
	match(landCard.asked[0]?.question ?? "", /Unrun package check 'pancode extensions test pancode\/extension'/u);

	// End-to-end dispatch seam: worker's blocked hub-confirm package check prompts operator and runs on host.
	const env = await isolatePancodeEnv("pancode-refused-check-79-");
	const projectDir = join(env.dir, "project");
	const binDir = join(env.dir, "bin");
	mkdirSync(projectDir, { recursive: true });
	mkdirSync(binDir, { recursive: true });
	const stubPancode = join(binDir, "pancode");
	writeFileSync(
		stubPancode,
		`#!/bin/sh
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

	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.safety.sandbox = "off";
	settings.fleet.retry.maxRetries = 0;
	settings.connections = [{ id: "only-route", runtime: "openai", defaultModel: "fixture-model" }];
	settings.fleet.default = { connection: "only-route", model: "fixture-model", thinkingLevel: "off" };
	settings.fleet.profiles = {};

	const runCase = async (
		reply: AskUserResult | null,
		shouldPass: boolean,
	): Promise<{ receipt: RunResult; askedQuestions: AskUserQuestion[] }> => {
		if (shouldPass) writeFileSync(join(projectDir, "pass.flag"), "ok\n");
		const askedQuestions: AskUserQuestion[] = [];
		const context = dispatchStubContext({ settings });
		const bundle = makeDispatchBundle(context, {
			...(reply !== null
				? {
						operatorAsk: {
							available: () => true,
							ask: async (questions) => {
								if (questions[0] !== undefined) askedQuestions.push(questions[0]);
								return reply;
							},
						},
					}
				: {}),
			spawnWorker: () => {
				writeFileSync(join(projectDir, "test-ext.js"), "export const x = 1;\n");
				return {
					pid: null,
					promise: Promise.resolve({ exitCode: 0, signal: null }),
					heartbeatAt: { current: Date.now(), monotonic: performance.now() },
					abort() {},
					events: (async function* () {
						yield { type: "tool_execution_start", toolCallId: "w1", toolName: "write", args: { path: "test-ext.js" } };
						yield { type: "tool_execution_end", toolCallId: "w1", toolName: "write", isError: false };
						yield { type: "pancode_tool_finish", payload: { tool: "write", toolCallId: "w1", outcome: "ok", durationMs: 1 } };
						yield {
							type: "tool_execution_start",
							toolCallId: "b1",
							toolName: "bash",
							args: { command: "pancode extensions test pancode/extension" },
						};
						yield {
							type: "pancode_tool_finish",
							payload: {
								tool: "bash",
								toolCallId: "b1",
								outcome: "blocked",
								decision: "blocked",
								actionClass: "execute",
								ruleId: "hub-confirm",
								reasonCode: "hub-confirm",
								durationMs: 1,
							},
						};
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
			await bundle.extension.stop?.();
		}
	};

	try {
		// 1. Operator clicks Skip -> nothing runs, unrunChecks stays surfaced to reviewer.
		const skipped = await runCase(pick("Skip"), false);
		strictEqual(skipped.askedQuestions.length, 1);
		strictEqual(skipped.receipt.hostVerification, undefined);
		const skippedPacket = buildEvidencePacket(
			[1],
			[{ ordinal: 1, receipt: skipped.receipt, resultPath: null, diff: null }],
		);
		strictEqual(skippedPacket.subjects[0]?.unrunChecks?.length, 1);
		strictEqual(skippedPacket.subjects[0]?.unrunChecks?.[0]?.ruleId, "hub-confirm");

		// 2. Operator clicks Run check on failing test -> rejected hostVerification, run fails, reviewer gets rejected hostCheck.
		const failed = await runCase(pick("Run check"), false);
		strictEqual(failed.askedQuestions.length, 1);
		strictEqual(failed.receipt.hostVerification?.status, "rejected");
		strictEqual(failed.receipt.outcome, "failed");
		strictEqual(failed.receipt.outcomeCode, "host_verification_rejected");
		const failedPacket = buildEvidencePacket(
			[1],
			[{ ordinal: 1, receipt: failed.receipt, resultPath: null, diff: null }],
		);
		strictEqual(failedPacket.subjects[0]?.hostChecks?.[0]?.status, "rejected");
		strictEqual(failedPacket.subjects[0]?.unrunChecks, undefined);

		// 3. Operator clicks Run check on passing test -> verified hostVerification, run succeeds, reviewer gets verified hostCheck.
		const passed = await runCase(pick("Run check"), true);
		strictEqual(passed.askedQuestions.length, 1);
		strictEqual(passed.receipt.hostVerification?.status, "verified");
		strictEqual(passed.receipt.outcome, "succeeded");
		const passedPacket = buildEvidencePacket(
			[1],
			[{ ordinal: 1, receipt: passed.receipt, resultPath: null, diff: null }],
		);
		strictEqual(passedPacket.subjects[0]?.hostChecks?.[0]?.status, "verified");
		strictEqual(passedPacket.subjects[0]?.unrunChecks, undefined);
		ok(passed.receipt.hostVerification?.checks[0]?.check.includes("pancode extensions test pancode/extension"));
	} finally {
		process.env.PATH = prevPath;
		env.restore();
	}
});
