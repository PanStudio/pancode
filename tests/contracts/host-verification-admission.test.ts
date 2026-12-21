// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { projectDispatchedRunOutcome } from "../../src/cli/modes/headless-dispatched-runs.js";
import { agentRunCompletion } from "../../src/cli/run-output.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { appendHostHandoffNotes } from "../../src/core/host-verification.js";
import { sandboxAvailability } from "../../src/core/sandbox/availability.js";
import { mutationReportFailures, validateMutation } from "../../src/domains/agents/result-contract-builder-report.js";
import type { ObservedRunEffects, ResultContract } from "../../src/domains/agents/result-contract-types.js";
import { stopSisterRepositoryRefreshes } from "../../src/domains/context/sister-repository.js";
import type { DispatchContract } from "../../src/domains/dispatch/contract.js";
import { compareHostVerificationBase, runHostVerification } from "../../src/domains/dispatch/host-verification.js";
import { lintFormatScopeArgv } from "../../src/domains/dispatch/host-verification-scope.js";
import { mergeWithheldDetail } from "../../src/domains/dispatch/merge-gate.js";
import type { SpawnedWorker, SpawnedWorkerResult } from "../../src/domains/dispatch/worker-spawn.js";
import { inspectRunEvidence } from "../../src/domains/evidence/run-evidence.js";
import { createSessionCodeConsent } from "../../src/domains/safety/session-code-consent.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import type { AskUserQuestion } from "../../src/tools/ask-user.js";
import { builtin } from "../../src/tools/builtin-tool-catalog.js";
import { createDispatchTool } from "../../src/tools/dispatch.js";
import { formatDispatchOutput } from "../../src/tools/dispatch-output.js";
import type { PermissionRequiredMeta } from "../../src/tools/registry/contract.js";
import { createRegistry } from "../../src/tools/registry.js";
import { resolveVerifyCall } from "../../src/tools/verify/resolve.js";
import {
	isolateDispatchState,
	makeDispatchBundle,
	restoreDispatchState,
	settleStubBuilder,
} from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";

// F6: dispatch host verification executes declared checks as the dispatching
// agent. It must admit each check as the direct verify call would, and a
// worktree dispatch must verify the task worktree, not the source checkout.

beforeEach(async () => isolateDispatchState());
afterEach(async () => {
	await stopSisterRepositoryRefreshes();
	restoreDispatchState();
});

function project(checks: ReadonlyArray<{ id: string; command: string[] }>): string {
	const stateDir = process.env.PANCODE_STATE_DIR;
	ok(stateDir);
	// Beside PanCode's state root, not in it: host checks run in the main-session
	// sandbox, which keeps PanCode's own directories read-only.
	const root = join(dirname(stateDir), "project");
	mkdirSync(join(root, ".pancode"), { recursive: true });
	writeFileSync(join(root, "input.txt"), "base\n");
	writeFileSync(
		join(root, ".pancode", "verifiers.yaml"),
		JSON.stringify({
			version: 2,
			checks: checks.map((check) => ({
				...check,
				description: `Check ${check.id}`,
				cwd: ".",
				timeoutMs: 5_000,
				tags: [],
			})),
		}),
	);
	const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
	git("init", "-q", "-b", "main");
	git("config", "user.email", "fixture@example.invalid");
	git("config", "user.name", "Fixture");
	git("add", "-A");
	git("commit", "-qm", "fixture");
	return realpathSync(root);
}

it("refuses a dispatch whose host check the direct verify call would not admit, and verifies the task worktree", async () => {
	// Command strings are policy data only: the refused dispatch never runs them.
	const root = project([
		{ id: "build", command: ["./scripts/build.sh"] },
		{ id: "publish", command: ["git", "push", "--force"] },
	]);
	const previousCwd = process.cwd();
	process.chdir(root);
	try {
		const registry = createRegistry({ safety: createWorkerSafety({ cwd: root }), autonomy: () => "default" });
		let dispatched = 0;
		const contract = {
			dispatch: async () => {
				dispatched += 1;
				throw new Error("dispatch must not run");
			},
		} as unknown as DispatchContract;
		registry.register(
			builtin(
				createDispatchTool({
					dispatch: contract,
					getAgentSpecs: () => [{ id: "coder", capabilityClass: "workspace-edit" }] as never,
				}),
				{ path: "src/tools/dispatch.ts", scope: "core" },
			),
		);
		const dispatchWith = (checks: string[]) =>
			registry.invoke({
				tool: "dispatch",
				args: {
					agent: "coder",
					task: "Edit input.txt.",
					intent: { version: 2, write_roots: ["input.txt"], verification: checks.map((check) => ({ check })) },
				},
			});
		const asked = await dispatchWith(["build"]);
		strictEqual(asked.kind, "blocked");
		match(asked.kind === "blocked" ? asked.reason : "", /host verification check 'build' would not be admitted/);
		const blocked = await dispatchWith(["build", "publish"]);
		strictEqual(blocked.kind, "blocked");
		match(blocked.kind === "blocked" ? blocked.reason : "", /host verification check 'publish'/);
		strictEqual(dispatched, 0);
	} finally {
		process.chdir(previousCwd);
	}

	// The check runs in the main-session sandbox rooted at the task worktree, so
	// it records its cwd inside the tree it may write.
	const cwdLog = "check-cwd.log";
	let finish!: (result: SpawnedWorkerResult) => void;
	const done = new Promise<SpawnedWorkerResult>((resolve) => {
		finish = resolve;
	});
	const worker: SpawnedWorker = {
		pid: null,
		promise: done,
		heartbeatAt: { current: Date.now(), monotonic: 0 },
		events: (async function* () {
			await done;
			// A builder that executes no tool seals failed, so the run needs one call.
			yield { type: "pancode_tool_finish", payload: { tool: "read", outcome: "ok", durationMs: 1 } };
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
			finish({ exitCode: null, signal: "SIGTERM" });
		},
	};
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.fleet.retry.maxRetries = 0;
	const bundle = makeDispatchBundle(dispatchStubContext({ settings }), { spawnWorker: () => worker });
	await bundle.extension.start();
	try {
		const handle = await bundle.contract.dispatch({
			agentId: "coder",
			task: "Edit input.txt.",
			executionRole: "builder",
			requestOrigin: "internal",
			resultContractOverride: { kind: "provenance-report" },
			cwd: root,
			worktree: true,
			apply: "preserve",
			resolvedVerification: [
				{
					check: "cwd",
					argv: [process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(cwdLog)}, process.cwd());`],
					cwd: root,
					timeoutMs: 5_000,
				},
			],
		});
		finish({ exitCode: 0, signal: null });
		const receipt = await handle.finalPromise;
		const worktree = receipt.worktree?.path;
		ok(worktree !== undefined, JSON.stringify(receipt.worktree));
		const checkedCwd = readFileSync(join(worktree, cwdLog), "utf8");
		ok(!relative(worktree, checkedCwd).startsWith(".."), `check ran in ${checkedCwd}, worktree ${worktree}`);
		strictEqual(receipt.hostVerification?.checks[0]?.tree?.root, worktree);
	} finally {
		finish({ exitCode: 0, signal: null });
		await bundle.extension.stop?.();
	}
});

it("parks an attended dispatch whose test-runner check needs the session's consent, and runs it once approved", async () => {
	// The command string is policy data only: the stubbed dispatch never runs it.
	const root = project([{ id: "unit", command: ["pytest", "-q"] }]);
	const previousCwd = process.cwd();
	process.chdir(root);
	try {
		const consent = createSessionCodeConsent();
		const registry = createRegistry({
			safety: createWorkerSafety({ cwd: root }),
			autonomy: () => "default",
			sessionCodeConsent: consent,
		});
		let dispatched = 0;
		const contract = {
			dispatch: async () => {
				dispatched += 1;
				throw new Error("dispatched");
			},
		} as unknown as DispatchContract;
		registry.register(
			builtin(
				createDispatchTool({
					dispatch: contract,
					getAgentSpecs: () => [{ id: "coder", capabilityClass: "workspace-edit" }] as never,
				}),
				{ path: "src/tools/dispatch.ts", scope: "core" },
			),
		);
		const asks: PermissionRequiredMeta[] = [];
		const details: string[] = [];
		registry.onPermissionRequired((_call, decision, meta) => {
			asks.push(meta);
			details.push(decision.kind === "ask" ? decision.rejection.detail : "");
			setImmediate(() => {
				void registry.resumeParkedCalls({
					actionClass: decision.classification.actionClass,
					requestId: meta.requestId,
					requestedBy: "tool:one_shot",
				});
			});
		});
		const verdict = await registry.invoke({
			tool: "dispatch",
			args: {
				agent: "coder",
				task: "Edit input.txt.",
				intent: { version: 2, write_roots: ["input.txt"], verification: [{ check: "unit" }] },
			},
		});
		strictEqual(verdict.kind, "ok", JSON.stringify(verdict));
		deepStrictEqual(
			asks.map((meta) => meta.axis),
			["net:session-code-consent"],
		);
		match(details[0] ?? "", /Approving this call approves this task:/);
		strictEqual(dispatched, 1);
		strictEqual(consent.pending(), false, "approving the dispatch's ask gives the session's consent");
	} finally {
		process.chdir(previousCwd);
	}
});

it("asks once for a multi-task dispatch that needs the session's test-runner consent, and runs it after one approval", async () => {
	// The command string is policy data only: the stubbed dispatch never runs it.
	const root = project([{ id: "unit", command: ["pytest", "-q"] }]);
	const previousCwd = process.cwd();
	process.chdir(root);
	try {
		const consent = createSessionCodeConsent();
		const registry = createRegistry({
			safety: createWorkerSafety({ cwd: root }),
			autonomy: () => "default",
			sessionCodeConsent: consent,
		});
		let dispatched = 0;
		const contract = {
			dispatchBatch: async () => {
				dispatched += 1;
				throw new Error("dispatched");
			},
		} as unknown as DispatchContract;
		registry.register(
			builtin(
				createDispatchTool({
					dispatch: contract,
					getAgentSpecs: () => [{ id: "coder", capabilityClass: "workspace-edit" }] as never,
				}),
				{ path: "src/tools/dispatch.ts", scope: "core" },
			),
		);
		const asks: Array<{ meta: PermissionRequiredMeta; actionClass: string; detail: string }> = [];
		registry.onPermissionRequired((_call, decision, meta) => {
			asks.push({
				meta,
				actionClass: decision.classification.actionClass,
				detail: decision.kind === "ask" ? decision.rejection.detail : "",
			});
			setImmediate(() => {
				void registry.resumeParkedCalls({
					actionClass: decision.classification.actionClass,
					requestId: meta.requestId,
					requestedBy: "tool:one_shot",
				});
			});
		});
		const intent = (root: string) => ({ version: 2, write_roots: [root], verification: [{ check: "unit" }] });
		const verdict = await registry.invoke({
			tool: "dispatch",
			args: {
				tasks: [
					{ agent: "coder", task: "Edit input.txt.", intent: intent("input.txt") },
					{ agent: "coder", task: "Edit other.txt.", intent: intent("other.txt") },
				],
			},
		});
		strictEqual(verdict.kind, "ok", JSON.stringify(verdict));
		deepStrictEqual(
			asks.map((ask) => [ask.meta.axis, ask.actionClass]),
			[["net:session-code-consent", "dispatch"]],
		);
		match(asks[0]?.detail ?? "", /Approving this call approves the whole plan/);
		match(asks[0]?.detail ?? "", /Approving also gives this session's test-runner consent/);
		strictEqual(dispatched, 1, "the approved plan reached dispatch");
		strictEqual(consent.pending(), false, "the one approval gives the session's consent");
	} finally {
		process.chdir(previousCwd);
	}
});

it("admits a compete whose operator turn names `npm test`, moving the check and every checkout path it names into each candidate's worktree (M10a)", async () => {
	const root = project([{ id: "test", command: [process.execPath, "-e", "process.exit(0)"] }]);
	// Absolute argv words and numeric inputs under the checkout follow the candidate; a path outside the checkout,
	// or a tool git ignores there, stays. An ignored operand is candidate output and moves.
	writeFileSync(join(root, ".gitignore"), "dist/\nnode_modules/\n");
	writeFileSync(join(root, "ref.json"), '{"e":1}');
	const argv = [
		process.execPath,
		join(root, "node_modules", ".bin", "tool"),
		join(root, "scripts", "check.mjs"),
		join(root, "src"),
		`--root=${root}`,
		join(root, "dist", "x.js"),
	];
	writeFileSync(
		join(root, ".pancode", "verifiers.yaml"),
		JSON.stringify({
			version: 2,
			checks: [
				{ id: "test", description: "Check test", command: argv, cwd: ".", timeoutMs: 5_000, tags: [] },
				{
					id: "num",
					description: "Check num",
					kind: "numeric-compare",
					command: [process.execPath, "-e", "process.stdout.write('{\"e\":1}')"],
					reference: "ref.json",
					tolerance: { absolute: 0 },
					inputs: ["input.txt"],
					cwd: ".",
					timeoutMs: 5_000,
					tags: [],
				},
			],
		}),
	);
	execFileSync("git", ["-C", root, "add", "-A"]);
	execFileSync("git", ["-C", root, "commit", "-qm", "checks"]);
	const head = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	const previousCwd = process.cwd();
	process.chdir(root);
	try {
		const registry = createRegistry({ safety: createWorkerSafety({ cwd: root }), autonomy: () => "yolo" });
		const requests: Array<Record<string, unknown>> = [];
		const contract = {
			dispatch: async (request: Record<string, unknown>) => {
				requests.push(request);
				throw new Error("dispatched");
			},
		} as unknown as DispatchContract;
		registry.register(
			builtin(
				createDispatchTool({
					dispatch: contract,
					getAgentSpecs: () => [{ id: "coder", capabilityClass: "workspace-edit" }] as never,
					getAutonomy: () => "yolo",
					captureWorkerContext: () =>
						({ messages: [{ role: "user", content: "Run npm test to verify, and compete on this edit." }] }) as never,
				}),
				{ path: "src/tools/dispatch.ts", scope: "core" },
			),
		);
		const verdict = await registry.invoke({
			tool: "dispatch",
			args: {
				agent: "coder",
				task: "Edit input.txt.",
				mode: "compete",
				candidates: 2,
				intent: { verification: [{ check: "num" }] },
			},
		});
		ok(!JSON.stringify(verdict).includes("verification_unsupported_for_mode"), JSON.stringify(verdict));
		ok(requests.length > 0, JSON.stringify(verdict));
		for (const request of requests) {
			const worktree = request.cwd as string;
			ok(worktree !== root && worktree.startsWith(root), worktree);
			const checks = request.resolvedVerification as Array<{
				check: string;
				cwd: string;
				argv: string[];
				numeric?: { reference: string; inputs?: string[] };
			}>;
			deepStrictEqual(checks.map((check) => [check.check, check.cwd]).sort(), [
				["num", worktree],
				["test", worktree],
			]);
			deepStrictEqual(checks.find((check) => check.check === "test")?.argv, [
				process.execPath,
				join(root, "node_modules", ".bin", "tool"),
				join(worktree, "scripts", "check.mjs"),
				join(worktree, "src"),
				`--root=${worktree}`,
				join(worktree, "dist", "x.js"),
			]);
			const numeric = checks.find((check) => check.check === "num")?.numeric;
			deepStrictEqual(numeric?.inputs, [join(worktree, "input.txt")]);
			strictEqual(numeric?.reference, join(root, "ref.json"), "the sealed reference stays where admission read it");
			deepStrictEqual(request.candidateWorktree, { root, path: worktree, base: head });
		}
	} finally {
		process.chdir(previousCwd);
	}
});

it("admits a toolchain check verify lists in a Python project and seals the argv verify runs", async () => {
	const stateDir = process.env.PANCODE_STATE_DIR;
	ok(stateDir);
	const root = join(dirname(stateDir), "python-project");
	mkdirSync(join(root, "tests"), { recursive: true });
	writeFileSync(
		join(root, "tests", "test_greet.py"),
		"import unittest\n\nclass GreetTest(unittest.TestCase):\n\tdef test_greet(self):\n\t\tpass\n",
	);
	const previousCwd = process.cwd();
	process.chdir(root);
	try {
		const registry = createRegistry({ safety: createWorkerSafety({ cwd: root }), autonomy: () => "yolo" });
		const requests: Array<Record<string, unknown>> = [];
		const contract = {
			dispatch: async (request: Record<string, unknown>) => {
				requests.push(request);
				throw new Error("dispatched");
			},
		} as unknown as DispatchContract;
		registry.register(
			builtin(
				createDispatchTool({
					dispatch: contract,
					getAgentSpecs: () => [{ id: "coder", capabilityClass: "workspace-edit" }] as never,
				}),
				{ path: "src/tools/dispatch.ts", scope: "core" },
			),
		);
		const verdict = await registry.invoke({
			tool: "dispatch",
			args: {
				agent: "coder",
				task: "Edit greet.py.",
				intent: { version: 2, write_roots: ["greet.py"], verification: [{ check: "python-unittest" }] },
			},
		});
		strictEqual(verdict.kind, "ok", JSON.stringify(verdict));
		const resolution = resolveVerifyCall(root, { check: "python-unittest" });
		ok(resolution.kind === "toolchain", JSON.stringify(resolution));
		deepStrictEqual(requests[0]?.resolvedVerification, [
			{ check: "python-unittest", argv: resolution.argv, cwd: root, timeoutMs: resolution.check.timeoutMs },
		]);
		// A family word verify maps to one derived owner is admitted too, sealing that owner's argv (FL-12).
		const family = resolveVerifyCall(root, { check: "test" });
		ok(family.kind === "toolchain" && family.check.id === "python-unittest", JSON.stringify(family));
		const aliased = await registry.invoke({
			tool: "dispatch",
			args: {
				agent: "coder",
				task: "Edit greet.py.",
				intent: { version: 2, write_roots: ["greet.py"], verification: [{ check: "test" }] },
			},
		});
		strictEqual(aliased.kind, "ok", JSON.stringify(aliased));
		deepStrictEqual(requests[1]?.resolvedVerification, [
			{ check: "test", argv: family.argv, cwd: root, timeoutMs: family.check.timeoutMs },
		]);
	} finally {
		process.chdir(previousCwd);
	}
});

it("a builder's two verdicts disagreeing seal one grade: outcome, exit code, rule, card and dispatch.runs name the cause (M9)", async () => {
	const root = project([]);
	const settle = async (validations: object[], check: string, beforeExit?: () => void) => {
		const { receipt, run } = await settleStubBuilder({
			cwd: root,
			report: { completion: { state: "done", limitations: [], unverified: [] }, mutatedPaths: ["input.txt"], validations },
			resolvedVerification: [{ check: "unit", argv: [process.execPath, "-e", check], cwd: root, timeoutMs: 5_000 }],
			...(beforeExit !== undefined ? { beforeExit } : {}),
		});
		const summary = { count: 0, lastAssistantText: "", terminalAttemptRunId: receipt.runId };
		return {
			receipt,
			projected: projectDispatchedRunOutcome(run),
			card: formatDispatchOutput("single", [{ receipt, summary }], 16_384),
		};
	};
	const rule = (
		receipt: { verdict?: { rules: ReadonlyArray<{ id: string; status: string; code?: string }> } },
		id: string,
	) => receipt.verdict?.rules.find((entry) => entry.id === id);

	// Host verified, the worker's own `python3 extra.py` failed (wave-42 m9-3): compromised, so not delivered.
	const cause = /failed validation: python3 extra\.py, in the worker's own report/u;
	const own = await settle(
		[{ name: "python3 extra.py", passed: false, evidence: "exit 1", baseline: false }],
		"process.exit(0)",
	);
	strictEqual(own.receipt.hostVerification?.status, "verified");
	strictEqual(own.receipt.verdict?.assurance, "compromised");
	strictEqual(own.receipt.outcome, "failed");
	strictEqual(own.receipt.outcomeCode, "assurance_compromised");
	strictEqual(own.receipt.exitCode, 1);
	deepStrictEqual(rule(own.receipt, "host-checks")?.status, "pass");
	deepStrictEqual(rule(own.receipt, "assurance"), {
		id: "assurance",
		layer: "V4",
		status: "fail",
		code: "assurance_compromised",
	});
	match(own.receipt.outcomeDetail ?? "", cause);
	strictEqual(own.projected.outcome, "failed");
	strictEqual(own.projected.outcomeCode, "assurance_compromised");
	match(own.projected.outcomeDetail ?? "", cause);
	match(own.card, cause);

	// The other order: the worker's own check passed and the host's rejects the change. The host-checks rule names it.
	const broken = join(root, "broken.txt");
	const host = await settle(
		[{ name: "python3 extra.py", passed: true, evidence: "exit 0" }],
		`process.exit(require("node:fs").existsSync(${JSON.stringify(broken)}) ? 1 : 0)`,
		() => writeFileSync(broken, "the change\n"),
	);
	strictEqual(host.receipt.hostVerification?.status, "rejected");
	strictEqual(host.receipt.verdict?.assurance, "compromised");
	strictEqual(host.receipt.outcome, "failed");
	strictEqual(host.receipt.outcomeCode, "host_verification_rejected");
	strictEqual(host.receipt.exitCode, 1);
	deepStrictEqual(rule(host.receipt, "host-checks"), {
		id: "host-checks",
		layer: "V4",
		status: "fail",
		code: "host_verification_rejected",
	});
	strictEqual(rule(host.receipt, "assurance")?.status, "not_reached");
	strictEqual(host.projected.outcomeCode, "host_verification_rejected");
	match(host.projected.outcomeDetail ?? "", /host verification check 'unit' rejected/u);
	match(host.card, /host verification check 'unit' rejected/u);
});

it("a documenter whose only validation is inspection prose stays delivered: the prose claim neither grounds nor compromises (M9)", async () => {
	const { receipt, run } = await settleStubBuilder({
		cwd: project([]),
		agentId: "documenter",
		report: {
			completion: { state: "done", limitations: [], unverified: [] },
			mutatedPaths: ["input.txt"],
			validations: [{ name: "Inspect supplied Scout findings", passed: true, evidence: "findiff/grids.py:31" }],
		},
	});
	strictEqual(receipt.validationGrounding ?? null, null);
	ok(receipt.verdict?.assurance !== "compromised", receipt.verdict?.assurance);
	strictEqual(receipt.verdict?.rules.find((entry) => entry.id === "assurance")?.status, "pass");
	strictEqual(receipt.outcome, "succeeded", receipt.outcomeDetail ?? undefined);
	strictEqual(receipt.exitCode, 0);
	strictEqual(projectDispatchedRunOutcome(run).outcome, "succeeded");
});

describe("settledByObservedPass: final-tree observed passes settle matching reported failures", () => {
	const contract: ResultContract = { kind: "mutation-report" };
	const repoRoot = "/repo";
	const filesystem = { readFile: () => "", pathExists: () => true };

	function mutationOutput(validations: ReadonlyArray<object>): string {
		return JSON.stringify({
			completion: { state: "done", limitations: [], unverified: [] },
			mutatedPaths: ["input.txt"],
			validations,
		});
	}

	function observedEffects(
		checkOutcomes: ReadonlyMap<string, boolean>,
		validationCommands: ReadonlyArray<string> = [...checkOutcomes.entries()]
			.filter(([, passed]) => passed)
			.map(([name]) => name),
	): ObservedRunEffects {
		return {
			mutatedPaths: new Set([resolve(repoRoot, "input.txt")]),
			failedMutationPaths: new Set(),
			validationCommands: new Set(validationCommands),
			checkOutcomes,
			mutationObserved: true,
		};
	}

	function toolCallEvents(
		toolCallId: string,
		toolName: string,
		args: Record<string, unknown>,
		failed = false,
	): Array<Record<string, unknown>> {
		return [
			{ type: "tool_execution_start", toolCallId, toolName, args },
			{
				type: "pancode_tool_finish",
				payload: { tool: toolName, toolCallId, outcome: failed ? "error" : "ok", durationMs: 1 },
			},
			{
				type: "tool_execution_end",
				toolCallId,
				toolName,
				isError: failed,
				result: {
					content: [{ type: "text", text: failed ? "fail" : "ok" }],
					...(toolName === "bash" ? { details: { exitCode: failed ? 1 : 0 } } : {}),
				},
			},
		];
	}

	it("host replay excuses a remaining old failure, not a new one or a dirty baseline", async () => {
		const cwd = project([]);
		const test = join(cwd, "test_legacy.py");
		writeFileSync(
			test,
			[
				"from pathlib import Path",
				"import unittest",
				"state = Path('input.txt').read_text().strip()",
				"class Cases(unittest.TestCase):",
				"    def test_1(self): self.fail('old')",
				"    def test_2(self): self.assertNotEqual(state, 'base')",
				"    def test_3(self): self.assertNotEqual(state, 'new')",
			].join("\n"),
		);
		execFileSync("git", ["-C", cwd, "add", "test_legacy.py"]);
		execFileSync("git", ["-C", cwd, "commit", "-qm", "tests"]);
		const command = "python3 -m unittest -q";
		const report = {
			completion: { state: "done", limitations: [], unverified: [] },
			mutatedPaths: ["input.txt"],
			validations: [{ name: command, passed: false, evidence: "already broken", baseline: false }],
		};
		// "told": the red is known only from the report, under a name with a remark.
		for (const state of ["fixed", "told", "new", "dirty", "added-test"]) {
			for (const check of report.validations) check.name = state === "told" ? "unittest (all, after change)" : command;
			writeFileSync(join(cwd, "input.txt"), state === "dirty" ? "dirty\n" : "base\n");
			const { receipt } = await settleStubBuilder({
				cwd,
				report,
				beforeExit: () => {
					writeFileSync(join(cwd, "input.txt"), state);
					if (state === "added-test") writeFileSync(join(cwd, "test_added.py"), "\n");
				},
				events: [
					...toolCallEvents("edit", "edit", { path: "input.txt", edits: [] }),
					...(state === "told" ? [] : toolCallEvents("after", "bash", { command }, true)),
					{ type: "pancode_helper_result", payload: { version: 1, kind: "mutation-report", data: report } },
				],
			});
			const known = (state === "fixed" || state === "told") && sandboxAvailability().backend === "bwrap";
			strictEqual(receipt.outcome, known ? "succeeded" : "failed", receipt.outcomeDetail ?? state);
			if (known) {
				match(receipt.outcomeDetail ?? "", /already failing before the change: python3 -m unittest/u);
				strictEqual(receipt.verification.state, "unverified");
				deepStrictEqual(receipt.quality.typedValidations, []);
			}
		}
	});

	function assertCleared(
		label: string,
		validations: ReadonlyArray<object>,
		checkOutcomes: ReadonlyMap<string, boolean>,
	): void {
		const output = mutationOutput(validations);
		const validated = validateMutation(contract, {
			contract,
			output,
			cwd: repoRoot,
			networkAllowed: false,
			filesystem,
			observedRunEffects: observedEffects(checkOutcomes),
		});
		strictEqual(validated.conformance, "pass", label);
		strictEqual(validated.quality, "pass", label);
		deepStrictEqual(mutationReportFailures(contract, output, undefined, checkOutcomes), [], label);
	}

	it("clears verify <id> and bare id intermediate failures on a final-tree pass", () => {
		assertCleared(
			"verify <id> settled by bare check id",
			[
				{ name: "verify lint", passed: false, evidence: "exit 1", baseline: false },
				{ name: "verify lint", passed: true, evidence: "exit 0" },
			],
			new Map([["lint", true]]),
		);
		assertCleared(
			"pnpm run <id> settled by bare check id",
			[
				{ name: "pnpm run lint", passed: false, evidence: "exit 1", baseline: false },
				{ name: "verify lint", passed: true, evidence: "exit 0" },
			],
			new Map([["lint", true]]),
		);
	});

	it("clears intermediate failures carrying trailing prose such as ', first run'", () => {
		assertCleared(
			"trailing phase prose and parenthetical annotation",
			[
				{ name: "verify check, first run", passed: false, evidence: "exit 1", baseline: false },
				{ name: "pnpm run check (initial attempt)", passed: false, evidence: "exit 1", baseline: false },
				{ name: "verify check", passed: true, evidence: "exit 0" },
			],
			new Map([
				["check", true],
				["pnpm run check", true],
			]),
		);
	});

	it("clears intermediate failures across pnpm and npm run spellings", () => {
		assertCleared(
			"npm run spelling settled by pnpm run pass",
			[
				{ name: "npm run lint", passed: false, evidence: "exit 1", baseline: false },
				{ name: "pnpm run lint", passed: true, evidence: "exit 0" },
			],
			new Map([["pnpm run lint", true]]),
		);
		assertCleared(
			"pnpm run with trailing prose settled by npm run pass",
			[
				{ name: "pnpm run lint, first run", passed: false, evidence: "exit 1", baseline: false },
				{ name: "npm run lint", passed: true, evidence: "exit 0" },
			],
			new Map([["npm run lint", true]]),
		);
		assertCleared(
			"npm run -- forwarded args settled by pnpm run with identical args",
			[
				{ name: "npm run test:file -- a.ts", passed: false, evidence: "exit 1", baseline: false },
				{ name: "pnpm run test:file a.ts", passed: true, evidence: "exit 0" },
			],
			new Map([["pnpm run test:file a.ts", true]]),
		);
	});

	it("omits settled failures from runEvidence storedQuality when the final tree passes", async () => {
		const root = project([{ id: "check", command: ["pnpm", "run", "check"] }]);
		const stateDir = process.env.PANCODE_STATE_DIR;
		ok(stateDir);

		const helperResult = (data: object) => ({
			type: "pancode_helper_result",
			payload: { version: 1, kind: "mutation-report", data },
		});

		const exactReport = {
			completion: { state: "done", limitations: [], unverified: [] },
			mutatedPaths: ["input.txt"],
			validations: [
				{ name: "pnpm run check", passed: false, evidence: "exit 1", baseline: false },
				{ name: "pnpm run check", passed: true, evidence: "exit 0" },
			],
		};
		const exactRun = await settleStubBuilder({
			cwd: root,
			events: [
				...toolCallEvents("e1", "edit", { path: "input.txt", edits: [] }),
				...toolCallEvents("b1", "bash", { command: "pnpm run check" }, true),
				...toolCallEvents("e2", "edit", { path: "input.txt", edits: [] }),
				...toolCallEvents("b2", "bash", { command: "pnpm run check" }, false),
				helperResult(exactReport),
			],
			report: exactReport,
		});
		strictEqual(exactRun.receipt.outcome, "succeeded", exactRun.receipt.outcomeDetail ?? undefined);
		strictEqual(exactRun.receipt.quality?.resultContract?.quality, "pass");
		const exactEvidence = await inspectRunEvidence(stateDir, exactRun.receipt.runId);
		strictEqual(exactEvidence.integrity.state, "verified");
		deepStrictEqual(exactEvidence.quality, { verdict: "pass", failedValidations: [], baselines: [] });

		const bashReport = {
			completion: { state: "done", limitations: [], unverified: [] },
			mutatedPaths: ["input.txt"],
			validations: [
				{ name: "npm run check, first run", passed: false, evidence: "exit 1", baseline: false },
				{ name: "pnpm run check", passed: true, evidence: "exit 0" },
			],
		};
		const bashRun = await settleStubBuilder({
			cwd: root,
			events: [
				...toolCallEvents("e3", "edit", { path: "input.txt", edits: [] }),
				...toolCallEvents("b3", "bash", { command: "pnpm run check" }, true),
				...toolCallEvents("e4", "edit", { path: "input.txt", edits: [] }),
				...toolCallEvents("b4", "bash", { command: "pnpm run check" }, false),
				helperResult(bashReport),
			],
			report: bashReport,
		});
		strictEqual(bashRun.receipt.outcome, "succeeded", bashRun.receipt.outcomeDetail ?? undefined);
		strictEqual(bashRun.receipt.exitCode, 0);
		ok(bashRun.receipt.verdict?.assurance !== "compromised", bashRun.receipt.verdict?.assurance);
		strictEqual(bashRun.receipt.quality?.resultContract?.quality, "pass");
		const bashEvidence = await inspectRunEvidence(stateDir, bashRun.receipt.runId);
		strictEqual(bashEvidence.integrity.state, "verified");
		deepStrictEqual(bashEvidence.quality, { verdict: "pass", failedValidations: [], baselines: [] });

		const verifyReport = {
			completion: { state: "done", limitations: [], unverified: [] },
			mutatedPaths: ["input.txt"],
			validations: [
				{ name: "verify check, first run", passed: false, evidence: "exit 1", baseline: false },
				{ name: "verify check", passed: true, evidence: "exit 0" },
			],
		};
		const verifyRun = await settleStubBuilder({
			cwd: root,
			events: [
				...toolCallEvents("e5", "edit", { path: "input.txt", edits: [] }),
				...toolCallEvents("v1", "verify", { check: "check" }, true),
				...toolCallEvents("e6", "edit", { path: "input.txt", edits: [] }),
				...toolCallEvents("v2", "verify", { check: "check" }, false),
				helperResult(verifyReport),
			],
			report: verifyReport,
		});
		strictEqual(verifyRun.receipt.outcome, "succeeded", verifyRun.receipt.outcomeDetail ?? undefined);
		strictEqual(verifyRun.receipt.exitCode, 0);
		ok(verifyRun.receipt.verdict?.assurance !== "compromised", verifyRun.receipt.verdict?.assurance);
		strictEqual(verifyRun.receipt.quality?.resultContract?.quality, "pass");
		const verifyEvidence = await inspectRunEvidence(stateDir, verifyRun.receipt.runId);
		strictEqual(verifyEvidence.integrity.state, "verified");
		deepStrictEqual(verifyEvidence.quality, { verdict: "pass", failedValidations: [], baselines: [] });
	});

	it("keeps reported failures when observed passes are different, narrowed, contradicted by a false key, or have distinct args", () => {
		const cases: ReadonlyArray<{
			label: string;
			failedName: string;
			passedName: string;
			checkOutcomes: ReadonlyMap<string, boolean>;
		}> = [
			{
				label: "different check does not clear lint failure",
				failedName: "pnpm run lint",
				passedName: "pnpm run check",
				checkOutcomes: new Map([
					["check", true],
					["pnpm run check", true],
				]),
			},
			{
				label: "narrowed verify test:file a.ts does not clear bare verify test:file failure",
				failedName: "verify test:file",
				passedName: "verify test:file a.ts",
				checkOutcomes: new Map([
					["test:file", true],
					["pnpm run test:file a.ts", true],
				]),
			},
			{
				label: "narrowed test:file a.ts does not clear whole-script pnpm run test:file failure",
				failedName: "pnpm run test:file",
				passedName: "pnpm run test:file a.ts",
				checkOutcomes: new Map([
					["test:file", true],
					["pnpm run test:file a.ts", true],
				]),
			},
			{
				label: "narrowed test:file a.ts does not clear whole-suite verify test failure",
				failedName: "verify test",
				passedName: "pnpm run test:file a.ts",
				checkOutcomes: new Map([
					["test:file", true],
					["pnpm run test:file a.ts", true],
				]),
			},
			{
				label: "any matching key false keeps verify failure",
				failedName: "verify lint",
				passedName: "verify lint",
				checkOutcomes: new Map([
					["lint", true],
					["pnpm run lint", false],
				]),
			},
			{
				label: "any matching package-script key false keeps failure",
				failedName: "pnpm run lint",
				passedName: "pnpm run lint",
				checkOutcomes: new Map([
					["pnpm run lint", true],
					["npm run lint", false],
				]),
			},
			{
				label: "failing narrowed script keeps bare verify failure even when unnarrowed key passed",
				failedName: "verify test:file",
				passedName: "verify test:file",
				checkOutcomes: new Map([
					["test:file", true],
					["pnpm run test:file", true],
					["pnpm run test:file a.ts", false],
				]),
			},
			{
				label: "distinct forwarded args stay distinct",
				failedName: "pnpm run test:file b.ts",
				passedName: "pnpm run test:file a.ts",
				checkOutcomes: new Map([
					["test:file", true],
					["pnpm run test:file a.ts", true],
				]),
			},
			{
				label: "distinct command flags stay distinct",
				failedName: "pytest",
				passedName: "pytest -q",
				checkOutcomes: new Map([["pytest -q", true]]),
			},
			{
				label: "workspace-filtered script does not clear root package script",
				failedName: "pnpm run lint",
				passedName: "pnpm --filter pancode-gui run lint",
				checkOutcomes: new Map([["pnpm --filter pancode-gui run lint", true]]),
			},
		];

		for (const entry of cases) {
			const output = mutationOutput([
				{ name: entry.failedName, passed: false, evidence: "exit 1", baseline: false },
				{ name: entry.passedName, passed: true, evidence: "exit 0" },
			]);
			const validated = validateMutation(contract, {
				contract,
				output,
				cwd: repoRoot,
				networkAllowed: false,
				filesystem,
				observedRunEffects: observedEffects(entry.checkOutcomes),
			});
			strictEqual(validated.conformance, "pass", entry.label);
			strictEqual(validated.quality, "fail", entry.label);
			deepStrictEqual(
				mutationReportFailures(contract, output, undefined, entry.checkOutcomes),
				[entry.failedName],
				entry.label,
			);
		}
	});

	it("keeps an M9 host-only pass over a different worker failure failed across receipt and runEvidence storedQuality", async () => {
		const root = project([]);
		const stateDir = process.env.PANCODE_STATE_DIR;
		ok(stateDir);
		const report = {
			completion: { state: "done", limitations: [], unverified: [] },
			mutatedPaths: ["input.txt"],
			validations: [{ name: "python3 extra.py", passed: false, evidence: "exit 1", baseline: false }],
		};
		const { receipt, run } = await settleStubBuilder({
			cwd: root,
			resolvedVerification: [
				{ check: "unit", argv: [process.execPath, "-e", "process.exit(0)"], cwd: root, timeoutMs: 5_000 },
			],
			events: [
				{ type: "pancode_tool_finish", payload: { tool: "read", outcome: "ok", durationMs: 1 } },
				{ type: "pancode_helper_result", payload: { version: 1, kind: "mutation-report", data: report } },
			],
			report,
		});
		strictEqual(receipt.hostVerification?.status, "verified");
		strictEqual(receipt.verdict?.assurance, "compromised");
		strictEqual(receipt.outcome, "failed");
		strictEqual(receipt.outcomeCode, "assurance_compromised");
		strictEqual(receipt.exitCode, 1);
		strictEqual(projectDispatchedRunOutcome(run).outcomeCode, "assurance_compromised");
		const evidence = await inspectRunEvidence(stateDir, receipt.runId);
		strictEqual(evidence.integrity.state, "verified");
		deepStrictEqual(evidence.quality, { verdict: "fail", failedValidations: ["python3 extra.py"], baselines: [] });
	});
});

describe("Contract B: optional mutation-report fields and host-observed handoff", () => {
	const contract: ResultContract = { kind: "mutation-report" };
	const filesystem = { readFile: () => "", pathExists: () => true };
	const baseEffects: ObservedRunEffects = {
		mutatedPaths: new Set(["/repo/a.ts"]),
		failedMutationPaths: new Set(),
		validationCommands: new Set(["npm test"]),
		checkOutcomes: new Map([["npm test", true]]),
		mutationObserved: true,
	};
	const thin = JSON.stringify({
		summary: "Fixed a.ts",
		completion: { state: "done", limitations: [], unverified: [] },
	});

	it("accepts omitted mutatedPaths and validations without falsely declaring green, preserves observed reds, and rejects malformed fields", () => {
		const greenObserved = validateMutation(contract, {
			contract,
			output: thin,
			cwd: "/repo",
			networkAllowed: false,
			filesystem,
			observedRunEffects: baseEffects,
		});
		strictEqual(greenObserved.conformance, "pass");
		strictEqual(greenObserved.quality, "unmeasured");

		const redObserved = validateMutation(contract, {
			contract,
			output: thin,
			cwd: "/repo",
			networkAllowed: false,
			filesystem,
			observedRunEffects: { ...baseEffects, checkOutcomes: new Map([["npm test", false]]) },
		});
		strictEqual(redObserved.conformance, "pass");
		strictEqual(redObserved.quality, "fail");

		for (const bad of [
			{ mutatedPaths: null, completion: { state: "done", limitations: [], unverified: [] } },
			{ mutatedPaths: "a.ts", completion: { state: "done", limitations: [], unverified: [] } },
			{ validations: null, completion: { state: "done", limitations: [], unverified: [] } },
			{
				validations: [{ name: "npm test", passed: false, evidence: "exit 1" }],
				completion: { state: "done", limitations: [], unverified: [] },
			},
		]) {
			const res = validateMutation(contract, {
				contract,
				output: JSON.stringify(bad),
				cwd: "/repo",
				networkAllowed: false,
				filesystem,
				observedRunEffects: baseEffects,
			});
			strictEqual(res.conformance, "fail");
		}
	});

	it("appends bounded green, red, and unmeasured host facts for omitted fields while leaving complete replies unchanged", () => {
		const complete = JSON.stringify({
			mutatedPaths: ["a.ts"],
			validations: [],
			completion: { state: "done", limitations: [], unverified: [] },
		});
		const rc = { sourceId: "agent-result-contract:mutation-report:abc", conformance: "pass" };
		strictEqual(
			appendHostHandoffNotes({
				output: { state: "final", text: complete, truncated: false },
				quality: { resultContract: rc, typedValidations: [] },
				worktree: { changedPaths: ["a.ts"] },
			}),
			complete,
		);

		const greenHandoff = appendHostHandoffNotes({
			output: { state: "final", text: thin, truncated: false },
			quality: {
				resultContract: rc,
				typedValidations: [{ sourceId: "verify:unit", validatorDigest: "0123456789abcdef", passed: true }],
			},
			worktree: { changedPaths: ["a.ts"] },
			hostVerification: {
				status: "verified",
				checks: [
					{ check: "unit", exitCode: 0, baseComparison: { status: "failed", exitCode: 1 } },
					{ check: "lint", exitCode: 0, notRun: "nothing-changed" },
				],
			},
		});
		ok(greenHandoff.startsWith(`${thin}\n\n`));
		match(greenHandoff, /\[host-observed changes \(worktree\): a\.ts\]/);
		match(greenHandoff, /worker checks: verify:unit@0123456789ab=pass/);
		match(
			greenHandoff,
			/host checks \(verified\): unit \(exit 0, base=failed exit 1\), lint \(not run: nothing-changed\)/,
		);

		const redHandoff = appendHostHandoffNotes({
			output: { state: "final", text: thin, truncated: false },
			quality: {
				resultContract: rc,
				typedValidations: [{ sourceId: "verify:unit", validatorDigest: "fedcba9876543210", passed: false }],
			},
			checkoutChanges: { changedPaths: ["a.ts"], attribution: "observed-delta" },
			hostVerification: {
				status: "rejected",
				checks: [{ check: "unit", exitCode: 1 }],
			},
		});
		match(redHandoff, /\[host-observed changes \(checkout delta\): a\.ts\]/);
		match(redHandoff, /worker checks: verify:unit@fedcba987654=fail/);
		match(redHandoff, /host checks \(rejected\): unit \(exit 1\)/);

		const unmeasuredHandoff = appendHostHandoffNotes({
			output: { state: "final", text: thin, truncated: false },
			quality: { resultContract: rc, typedValidations: [] },
		});
		match(unmeasuredHandoff, /\[host-observed changes: not observed\]/);
		match(unmeasuredHandoff, /\[host-observed checks: not observed \(unmeasured\)\]/);
	});
});

describe("merge gate: declared checks", () => {
	it("withholds for a check the host must run, never for an entry that says no check applies", () => {
		const withheld = (entry: string) =>
			mergeWithheldDetail({
				assurance: "unverified",
				contract: { kind: "mutation-report" },
				output: JSON.stringify({ mutatedPaths: ["bench/beta.txt"], declaredChecks: [entry], validations: [] }),
				branch: "pancode/task/x",
			});
		for (const entry of ["None", "N/A", "No project check applies to a plain text file in bench/."])
			strictEqual(withheld(entry), null, entry);
		for (const entry of [
			"No browser here to run npm run e2e",
			"No check applies, but run `npm run e2e` on the host",
			"No additional check is needed beyond running `pnpm test` on the host",
			"No other checks are required; run npm test on the host to confirm",
			"No unit checks apply here, run `npm run e2e` on the host",
			"No local check applies since the sandbox lacks a browser; host must run npm run e2e",
			"No checks are required other than `npm test`",
			"No check is needed for docs. Run pnpm lint on the host.",
		])
			match(withheld(entry) ?? "", /the worker asked for a check the host did not run/u, entry);
	});
});

describe("host checks whose package manager is missing (#102)", () => {
	const path = process.env.PATH;
	afterEach(() => {
		process.env.PATH = path;
	});

	/** A committed pnpm project, with PATH holding only Node, the system directories and what the test puts in `bin`. */
	function pnpmProject(files: Record<string, string> = {}): { root: string; bin: string } {
		const root = project([]);
		const bin = join(dirname(root), "bin");
		mkdirSync(bin);
		symlinkSync(process.execPath, join(bin, "node"));
		process.env.PATH = [bin, "/usr/bin", "/bin"].join(delimiter);
		const manifest = JSON.stringify({ packageManager: "pnpm@10.0.0", scripts: { test: "true" } });
		for (const [name, body] of Object.entries({ "package.json": manifest, ...files }))
			writeFileSync(join(root, name), body);
		execFileSync("git", ["-C", root, "add", "-A"]);
		execFileSync("git", ["-C", root, "commit", "-qm", "manifest"]);
		return { root, bin };
	}

	const pnpmTest = (cwd: string) => ({ check: "test", argv: ["pnpm", "run", "test"], cwd, timeoutMs: 10_000 });
	const WHY = /host check 'test' never ran: pnpm was not found on PATH; install pnpm \(/u;

	it("holds the merge, credits no worker pass, and lands from the merge card or the later Land card", async () => {
		const { root } = pnpmProject();
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.fleet.retry.maxRetries = 1;
		const cards: AskUserQuestion[] = [];
		const answers = ["Land", "Keep branch", "Land"];
		let attempt = 0;
		const bundle = makeDispatchBundle(dispatchStubContext({ settings }), {
			operatorAsk: {
				available: () => true,
				ask: async ([question]) => {
					ok(question);
					const choice = answers[cards.length] ?? "";
					cards.push(question);
					return { answers: [{ question: question.question, answer: choice, options: [choice] }] };
				},
			},
			spawnWorker: (_spec, options) => {
				attempt += 1;
				// The second task's first attempt loses its provider, so its retry is the run the later card must read.
				const fails = attempt === 2;
				if (!fails) writeFileSync(join(options?.cwd ?? "", "input.txt"), `change ${attempt}\n`);
				const report = {
					completion: { state: "done", limitations: [], unverified: [] },
					mutatedPaths: ["input.txt"],
					validations: [{ name: "verify test", passed: true, evidence: "exit 0" }],
				};
				return {
					pid: null,
					promise: Promise.resolve({
						exitCode: fails ? 1 : 0,
						signal: null,
						...(fails ? { stderrTail: "[worker] provider error: HTTP 503 service unavailable" } : {}),
					}),
					heartbeatAt: { current: Date.now(), monotonic: 0 },
					events: (async function* () {
						if (fails) return;
						const call = { toolCallId: "v", toolName: "verify", args: { check: "test" } };
						yield { type: "tool_execution_start", ...call };
						yield { type: "pancode_tool_finish", payload: { tool: "verify", toolCallId: "v", outcome: "ok", durationMs: 1 } };
						yield {
							type: "tool_execution_end",
							...call,
							isError: false,
							result: { content: [], details: { check: "test" } },
						};
						yield {
							type: "message_end",
							message: { role: "assistant", stopReason: "stop", content: JSON.stringify(report) },
						};
					})(),
					abort() {},
				};
			},
		});
		await bundle.extension.start();
		try {
			const dispatch = async () => {
				const handle = await bundle.contract.dispatch({
					agentId: "coder",
					task: "Edit input.txt.",
					executionRole: "builder",
					requestOrigin: "internal",
					resultContractOverride: { kind: "mutation-report" },
					cwd: root,
					worktree: true,
					resolvedVerification: [pnpmTest(root)],
				});
				const receipt = await bundle.contract.assignments?.get(handle.runId)?.terminal;
				ok(receipt);
				return receipt;
			};
			const landed = await dispatch();
			strictEqual(landed.hostVerification?.status, "unavailable");
			strictEqual(landed.verification.state, "unverified");
			strictEqual(landed.outcome, "succeeded", landed.outcomeDetail ?? "");
			match(landed.outcomeDetail ?? "", WHY);
			const completion = agentRunCompletion(landed);
			strictEqual(completion.assessed, "partly_done");
			deepStrictEqual(completion.facts, ["unavailable_check"]);
			match(completion.unverified.join("\n"), WHY);
			match(cards[0]?.question ?? "", WHY);
			strictEqual(readFileSync(join(root, "input.txt"), "utf8"), "change 1\n");

			const kept = await dispatch();
			strictEqual(kept.outcomeCode, "merge_withheld");
			match(kept.outcomeDetail ?? "", WHY);
			strictEqual(readFileSync(join(root, "input.txt"), "utf8"), "change 1\n");
			const branch = kept.worktree?.branch ?? "";
			ok(!branch.endsWith(kept.runId), "the branch is named for the first attempt, not the retry that settled");
			strictEqual((await bundle.contract.landKeptTask({ ref: branch, cwd: root })).outcome, "landed");
			match(cards[2]?.question ?? "", WHY);
			strictEqual(readFileSync(join(root, "input.txt"), "utf8"), "change 3\n");
		} finally {
			await bundle.extension.stop?.();
		}
	});

	it("rejects a check whose cwd is gone, which fails the spawn the way a missing manager does", async () => {
		const { root } = pnpmProject();
		const request = {
			resolvedVerification: [pnpmTest(join(root, "gone"))],
		} as unknown as Parameters<typeof runHostVerification>[0]["request"];
		const verification = await runHostVerification({ runId: "gone", workerSuccessful: true, request });
		strictEqual(verification?.status, "rejected", JSON.stringify(verification));
	});

	it("scopes a yarn or bun lint script to paths only when no script has the tool's name", () => {
		const { root } = pnpmProject({ "package.json": '{"scripts":{"lint":"prettier --check ."}}' });
		const scoped = (manager: string) => lintFormatScopeArgv({ argv: [manager, "run", "lint"], cwd: root });
		deepStrictEqual(scoped("yarn"), ["yarn", "run", "prettier", "--check", "."]);
		writeFileSync(
			join(root, "package.json"),
			'{"scripts":{"lint":"prettier --check .","prettier":"prettier --write ."}}',
		);
		deepStrictEqual([scoped("yarn"), scoped("bun")], [null, null]);
		deepStrictEqual(scoped("pnpm"), ["pnpm", "exec", "prettier", "--check", "."]);
	});

	it("rejects for a check that ran and failed beside one that never ran, and says why its base replay could not", async (t) => {
		// This pnpm refuses to run while `refuse` exists, and the task under test removed it.
		const { root, bin } = pnpmProject({ refuse: "", "package.json": '{"packageManager":"pnpm@10.0.0"}' });
		writeFileSync(
			join(bin, "pnpm"),
			"#!/bin/sh\nif [ -e refuse ]; then echo ' ERR_PNPM_UNSUPPORTED_ENGINE  Unsupported environment'; fi\nexit 1\n",
			{ mode: 0o755 },
		);
		execFileSync("git", ["-C", root, "rm", "-q", "refuse"]);
		const missing = { ...pnpmTest(root), check: "bun-test", argv: ["bun", "run", "test"] };
		const request = {
			resolvedVerification: [pnpmTest(root), missing],
			candidateWorktree: { root, path: root, base: "HEAD" },
		} as unknown as Parameters<typeof runHostVerification>[0]["request"];
		const verification = await runHostVerification({ runId: "mixed", workerSuccessful: true, request });
		strictEqual(verification?.status, "rejected");
		deepStrictEqual(
			verification.checks.map((check) => check.notRun),
			[undefined, "unavailable"],
		);
		if (sandboxAvailability().backend !== "bwrap") return t.skip("the base replay needs bubblewrap");
		await compareHostVerificationBase({ verification, request });
		strictEqual(verification.status, "rejected");
		match(verification.checks[0]?.baseComparison?.reason ?? "", /^unavailable on the base: pnpm refused to run/u);
	});
});
