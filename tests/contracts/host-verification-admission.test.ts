// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, doesNotMatch, match, ok, rejects, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { projectDispatchedRunOutcome } from "../../src/cli/modes/headless-dispatched-runs.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { appendHostHandoffNotes } from "../../src/core/host-verification.js";
import { sandboxAvailability } from "../../src/core/sandbox/availability.js";
import { telemetryRunsDirectory } from "../../src/core/telemetry/paths.js";
import type { RunResultObject } from "../../src/core/telemetry/run-schemas.js";
import { mutationReportFailures, validateMutation } from "../../src/domains/agents/result-contract-builder-report.js";
import type { ObservedRunEffects, ResultContract } from "../../src/domains/agents/result-contract-types.js";
import { stopSisterRepositoryRefreshes } from "../../src/domains/context/sister-repository.js";
import type { DispatchContract } from "../../src/domains/dispatch/contract.js";
import { grade } from "../../src/domains/dispatch/grading.js";
import { hostVerificationRejection, runHostVerification } from "../../src/domains/dispatch/host-verification.js";
import { mergeGateVerdict, mergeWithheldDetail } from "../../src/domains/dispatch/merge-gate.js";
import { defaultRoutingIntent } from "../../src/domains/dispatch/routing-intent.js";
import { runUsageFromCalls } from "../../src/domains/dispatch/run-call-usage.js";
import { verificationWithHostVerdict } from "../../src/domains/dispatch/run-findings.js";
import { receiptAssurance, settleRunResult } from "../../src/domains/dispatch/run-settlement.js";
import { openRunTelemetry } from "../../src/domains/dispatch/run-telemetry.js";
import { openRunRegistry } from "../../src/domains/dispatch/state.js";
import type { RunHostVerification, RunResultDraft } from "../../src/domains/dispatch/types.js";
import type { SpawnedWorker, SpawnedWorkerResult } from "../../src/domains/dispatch/worker-spawn.js";
import { inspectRunEvidence } from "../../src/domains/evidence/run-evidence.js";
import { createSessionCodeConsent } from "../../src/domains/safety/session-code-consent.js";
import { readTelemetryObjectSync, storeTelemetryObject } from "../../src/domains/telemetry/objects.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { builtin } from "../../src/tools/builtin-tool-catalog.js";
import { createDispatchTool } from "../../src/tools/dispatch.js";
import { formatDispatchOutput } from "../../src/tools/dispatch-output.js";
import type { PermissionRequiredMeta } from "../../src/tools/registry/contract.js";
import { createRegistry } from "../../src/tools/registry.js";
import {
	executeTaskLand,
	hostVerificationLandRefusal,
	planTaskLand,
	storedHostVerificationForRun,
} from "../../src/tools/task-land.js";
import { applyTaskWorktree, createTaskWorktree, settleTaskWorktree } from "../../src/tools/task-worktree.js";
import { resolveVerifyCall } from "../../src/tools/verify/resolve.js";
import {
	fastReproducibility,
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

describe("js toolchain unavailable host verification, merge-gate, landing, and telemetry redaction", () => {
	function makeFakePnpmDir(parent: string): string {
		const binDir = join(parent, "fake-pnpm-bin");
		mkdirSync(binDir, { recursive: true });
		symlinkSync(process.execPath, join(binDir, "node"));
		const pnpmPath = join(binDir, "pnpm");
		writeFileSync(
			pnpmPath,
			[
				`#!${process.execPath}`,
				'const fs = require("node:fs");',
				'const cp = require("node:child_process");',
				"const args = process.argv.slice(2);",
				'if (args[0] !== "run" || !args[1]) process.exit(2);',
				'const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));',
				"const body = pkg.scripts && pkg.scripts[args[1]];",
				'if (typeof body !== "string") process.exit(1);',
				'const res = cp.spawnSync("/bin/sh", ["-c", body], { stdio: "inherit", env: process.env });',
				"process.exit(res.status === null ? 1 : res.status);",
				"",
			].join("\n"),
			"utf8",
		);
		chmodSync(pnpmPath, 0o755);
		return binDir;
	}

	async function writeSettledHostVerificationRun(input: {
		stateDir: string;
		cwd: string;
		runId: string;
		hostVerification?: RunHostVerification;
		outcome?: "succeeded" | "failed";
		outcomeCode?: "merge_withheld" | "host_verification_rejected" | null;
		outcomeDetail?: string | null;
	}): Promise<void> {
		const ledger = openRunRegistry({ maxRuns: 32 });
		const row = ledger.create({
			id: input.runId,
			agentId: "coder",
			executionRole: "builder",
			task: "Update fixture",
			connectionId: "local",
			wireModelId: "stub-model",
			runtimeId: "openai",
			runtimeKind: "http",
			sessionId: null,
			cwd: input.cwd,
		});
		const endedAt = new Date().toISOString();
		const runDir = join(telemetryRunsDirectory(input.stateDir), input.runId);
		const journal = await openRunTelemetry(
			{ sessionId: null, runId: input.runId, agent: { role: "worker", id: input.runId } },
			runDir,
		);
		const { facts: spend, sums: spendSums } = runUsageFromCalls([]);
		const draft: RunResultDraft = {
			runId: input.runId,
			agentId: "coder",
			executionRole: "builder",
			task: "Update fixture",
			connectionId: "local",
			wireModelId: "stub-model",
			runtimeId: "openai",
			runtimeKind: "http",
			startedAt: row.startedAt,
			endedAt,
			outcome: input.outcome ?? "failed",
			...(input.outcomeCode !== undefined ? { outcomeCode: input.outcomeCode } : {}),
			...(input.outcomeDetail !== undefined ? { outcomeDetail: input.outcomeDetail } : {}),
			exitCode: input.outcome === "succeeded" ? 0 : 1,
			spend,
			spendSums,
			compiledPromptHash: null,
			staticCompositionHash: null,
			pancodeVersion: "0.0.0-test",
			piMonoVersion: "0.0.0-test",
			platform: process.platform,
			nodeVersion: process.version,
			toolCalls: 1,
			toolStats: [],
			verification: { state: "unverified", basis: "no-validation-tool" },
			...(input.hostVerification !== undefined ? { hostVerification: input.hostVerification } : {}),
			routingIntent: defaultRoutingIntent(),
			reproducibility: fastReproducibility(input.cwd, null),
			quality: {
				version: 1,
				typedValidations: [],
				responseSchema: {
					sourceId: null,
					schemaDigest: null,
					runtimeEnforceable: false,
					enforcementPassed: null,
				},
				resultContract: null,
			},
			sessionId: null,
			terminalReason: input.outcome === "succeeded" ? "completed" : "worker_failed",
		};
		const terminalPatch = {
			status: input.outcome === "succeeded" ? ("completed" as const) : ("failed" as const),
			outcome: input.outcome ?? ("failed" as const),
			outcomeCode: input.outcomeCode ?? null,
			outcomeDetail: input.outcomeDetail ?? null,
			endedAt,
			exitCode: input.outcome === "succeeded" ? 0 : 1,
		};
		await settleRunResult(ledger, input.runId, draft, terminalPatch, journal, {
			terminal: { terminalReason: input.outcome === "succeeded" ? "completed" : "worker_failed" },
			processExitCode: input.outcome === "succeeded" ? 0 : 1,
			frameType: null,
			usage: spend,
		});
		await ledger.persist();
		await journal.close();
	}

	it("marks unavailable JS toolchain host verification as unavailable without worker pass credit, blocks merge-gate, and refuses landing including after retry and on unreadable required evidence", async () => {
		const stateDir = process.env.PANCODE_STATE_DIR;
		ok(stateDir);
		const root = project([]);
		const fakeBin = makeFakePnpmDir(dirname(root));
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({
				name: "host-unavail-fixture",
				packageManager: "pnpm@10.0.0",
				engines: { node: ">=99.0.0-rc.1" },
				scripts: { test: "node -e 'process.exit(0)'" },
			}),
		);
		execFileSync("git", ["-C", root, "add", "package.json"]);
		execFileSync("git", ["-C", root, "commit", "-qm", "add package.json"]);

		const verification = await runHostVerification({
			runId: "hv-unavail-1",
			workerSuccessful: true,
			stateDir,
			env: { ...process.env, PATH: fakeBin },
			request: {
				resolvedVerification: [
					{
						check: "test",
						argv: ["pnpm", "run", "test"],
						cwd: root,
						timeoutMs: 10_000,
						kind: "command",
					},
				],
			},
		});
		ok(verification !== undefined);
		strictEqual(verification.status, "unavailable");
		strictEqual(verification.checks.length, 1);
		strictEqual(verification.checks[0]?.notRun, "unavailable");
		ok(verification.checks[0]?.unavailable !== undefined);
		strictEqual(verification.checks[0]?.unavailable.executable, "node");
		match(verification.checks[0]?.unavailable.reason ?? "", /engines\.node/u);
		ok((verification.checks[0]?.unavailable.remedy ?? "").length > 0);

		// Never credits a worker pass when host verification is unavailable.
		const workerVerified = { state: "verified" as const, basis: "validation-tool" as const };
		const combinedVerification = verificationWithHostVerdict(workerVerified, verification);
		strictEqual(combinedVerification.state, "unverified");
		const assurance = receiptAssurance({
			quality: {
				typedValidations: [{ sourceId: "tool:verify", validatorDigest: "0123456789abcdef", passed: true }],
				resultContract: {
					sourceId: "agent-result-contract:mutation-report:v1",
					validatorDigest: "0".repeat(64),
					conformance: "pass",
					quality: "pass",
				},
			},
			hostVerification: verification,
			verification: combinedVerification,
		});
		strictEqual(assurance, "unverified");

		// Merge gate stays blocked and grades as merge_withheld.
		const gateInput = {
			assurance,
			contract: { kind: "mutation-report" as const },
			output: JSON.stringify({
				mutatedPaths: ["input.txt"],
				validations: [{ name: "pnpm run test", passed: true, evidence: "exit 0" }],
				commitMessage: "Update input",
				summary: "done",
				completion: { state: "done", limitations: [], unverified: [] },
			}),
			branch: "pancode/task/hv-unavail-1",
			hostVerification: verification,
		};
		const withheld = mergeWithheldDetail(gateInput);
		ok(withheld !== null);
		match(withheld, /host verification could not run/u);
		ok(mergeGateVerdict(gateInput) !== null);
		const graded = grade(
			{ role: "builder", obligation: "change-or-declared", contractKind: "mutation-report", toolLaneObserved: true },
			{
				termination: { outcome: "succeeded", detail: null },
				workerCode: { code: null },
				finishGateEngaged: false,
				blockedWrites: null,
				host: { rejection: null, unavailable: true },
				landing: { failure: { code: "merge_withheld", detail: withheld } },
			},
		);
		strictEqual(graded.outcome, "failed");
		strictEqual(graded.outcomeCode, "merge_withheld");
		const hostRule = graded.rules.find((rule) => rule.id === "host-checks");
		strictEqual(hostRule?.status, "unknown");

		// Helper to prepare a kept worktree with one committed change.
		const prepareWorktree = async (runId: string) => {
			const wt = await createTaskWorktree(root, runId);
			writeFileSync(join(wt.path, "input.txt"), `changed-${runId}\n`);
			let accounted: Parameters<typeof settleTaskWorktree>[1];
			await applyTaskWorktree({
				worktree: wt,
				apply: "preserve",
				commitMessage: `Update for ${runId}`,
				authoredPaths: [join(wt.path, "input.txt")],
				onAccounted: (entry) => {
					accounted = entry;
				},
			});
			return { wt, accounted };
		};

		// 1) Direct unavailable stored run refuses planTaskLand and executeTaskLand.
		const direct = await prepareWorktree("land-unavail-direct");
		await writeSettledHostVerificationRun({
			stateDir,
			cwd: root,
			runId: "land-unavail-direct",
			hostVerification: verification,
			outcome: "failed",
			outcomeCode: "merge_withheld",
			outcomeDetail: withheld,
		});
		settleTaskWorktree(direct.wt, direct.accounted, {
			settledRunId: "land-unavail-direct",
			verificationRequired: true,
			verificationHold: true,
			...(verification.reason !== undefined ? { verificationHoldReason: verification.reason } : {}),
		});
		const directPlan = planTaskLand({ root, ref: "land-unavail-direct", mode: "merge", stateDir });
		ok(directPlan.refusal !== null);
		match(directPlan.refusal, /required host verification could not run/u);
		await rejects(executeTaskLand(directPlan, { stateDir }), /required host verification could not run/u);

		// 2) HOLD 1a: Landing after a retry inspects the retry's settledRunId, never the stale original attempt.
		const retried = await prepareWorktree("land-retry-orig");
		await writeSettledHostVerificationRun({
			stateDir,
			cwd: root,
			runId: "land-retry-orig",
			hostVerification: { status: "skipped", reason: "worker_not_successful", checks: [] },
			outcome: "failed",
		});
		await writeSettledHostVerificationRun({
			stateDir,
			cwd: root,
			runId: "land-retry-attempt2",
			hostVerification: verification,
			outcome: "failed",
			outcomeCode: "merge_withheld",
			outcomeDetail: withheld,
		});
		settleTaskWorktree(retried.wt, retried.accounted, {
			settledRunId: "land-retry-attempt2",
			verificationRequired: true,
			verificationHold: true,
			...(verification.reason !== undefined ? { verificationHoldReason: verification.reason } : {}),
		});
		const retryBlockedPlan = planTaskLand({ root, ref: "land-retry-orig", mode: "merge", stateDir });
		strictEqual(retryBlockedPlan.settledRunId, "land-retry-attempt2");
		ok(retryBlockedPlan.refusal !== null);
		match(retryBlockedPlan.refusal, /required host verification could not run/u);
		await rejects(executeTaskLand(retryBlockedPlan, { stateDir }), /required host verification could not run/u);

		// Reverse retry: once a subsequent retry passes host verification and settles the worktree, landing succeeds.
		await writeSettledHostVerificationRun({
			stateDir,
			cwd: root,
			runId: "land-retry-attempt3",
			hostVerification: {
				status: "verified",
				checks: [
					{
						check: "test",
						argv: ["pnpm", "run", "test"],
						cwd: root,
						exitCode: 0,
						durationMs: 5,
						memo: false,
						outputTail: "ok",
					},
				],
			},
			outcome: "succeeded",
		});
		settleTaskWorktree(retried.wt, retried.accounted, {
			settledRunId: "land-retry-attempt3",
			verificationRequired: true,
			verificationHold: false,
		});
		const retryPassedPlan = planTaskLand({ root, ref: "land-retry-orig", mode: "merge", stateDir });
		strictEqual(retryPassedPlan.settledRunId, "land-retry-attempt3");
		strictEqual(retryPassedPlan.refusal, null);
		const landedRetry = await executeTaskLand(retryPassedPlan, { stateDir });
		ok(landedRetry.landed !== null);

		// 3) HOLD 1b: Missing/unreadable telemetry fails closed when verification was required,
		// while genuinely unconfigured verification (verificationRequired !== true, no stored host verification) still lands.
		const unreadable = await prepareWorktree("land-unreadable-req");
		settleTaskWorktree(unreadable.wt, unreadable.accounted, {
			settledRunId: "land-unreadable-missing-run",
			verificationRequired: true,
			verificationHold: false,
		});
		const missingEvidencePlan = planTaskLand({ root, ref: "land-unreadable-req", mode: "merge", stateDir });
		ok(missingEvidencePlan.refusal !== null);
		match(missingEvidencePlan.refusal, /required host verification evidence could not be read/u);
		await rejects(executeTaskLand(missingEvidencePlan, { stateDir }), /evidence could not be read/u);

		const corrupt = await prepareWorktree("land-corrupt-req");
		const corruptDir = join(telemetryRunsDirectory(stateDir), "land-corrupt-run");
		mkdirSync(corruptDir, { recursive: true });
		writeFileSync(join(corruptDir, "manifest.json"), "{corrupt-json");
		settleTaskWorktree(corrupt.wt, corrupt.accounted, {
			settledRunId: "land-corrupt-run",
			verificationRequired: true,
			verificationHold: false,
		});
		const corruptStored = storedHostVerificationForRun("land-corrupt-run", stateDir, {
			settledRunId: "land-corrupt-run",
			verificationRequired: true,
			verificationHold: false,
		});
		strictEqual(corruptStored?.evidenceUnreadable, true);
		const corruptPlan = planTaskLand({ root, ref: "land-corrupt-req", mode: "merge", stateDir });
		ok(corruptPlan.refusal !== null);
		match(corruptPlan.refusal, /evidence could not be read/u);
		await rejects(executeTaskLand(corruptPlan, { stateDir }), /evidence could not be read/u);

		const unconfigured = await prepareWorktree("land-unconfigured");
		settleTaskWorktree(unconfigured.wt, unconfigured.accounted, {
			settledRunId: "land-unconfigured",
			verificationRequired: false,
			verificationHold: false,
		});
		const unconfiguredPlan = planTaskLand({ root, ref: "land-unconfigured", mode: "merge", stateDir });
		strictEqual(unconfiguredPlan.refusal, null);
		const landedUnconfigured = await executeTaskLand(unconfiguredPlan, { stateDir });
		ok(landedUnconfigured.landed !== null);
	});

	it("keeps mixed real failure plus unavailable check rejected without worker pass credit and keeps redacted unavailable diagnostics schema-valid on telemetry readback", async () => {
		const stateDir = process.env.PANCODE_STATE_DIR;
		ok(stateDir);
		const root = project([]);
		const fakeBin = makeFakePnpmDir(dirname(root));
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({
				name: "host-mixed-fixture",
				packageManager: "pnpm@10.0.0",
				engines: { node: ">=99.0.0-rc.1" },
				scripts: { test: "node -e 'process.exit(0)'" },
			}),
		);
		const mixed = await runHostVerification({
			runId: "hv-mixed-1",
			workerSuccessful: true,
			stateDir,
			env: { ...process.env, PATH: fakeBin },
			request: {
				resolvedVerification: [
					{
						check: "unit",
						argv: [process.execPath, "-e", "console.error('real failure'); process.exit(1)"],
						cwd: root,
						timeoutMs: 10_000,
						kind: "command",
					},
					{
						check: "pkg-test",
						argv: ["pnpm", "run", "test"],
						cwd: root,
						timeoutMs: 10_000,
						kind: "command",
					},
				],
			},
		});
		ok(mixed !== undefined);
		strictEqual(mixed.status, "rejected");
		strictEqual(mixed.checks.length, 2);
		strictEqual(mixed.checks[0]?.exitCode, 1);
		strictEqual(mixed.checks[0]?.notRun, undefined);
		strictEqual(mixed.checks[1]?.notRun, "unavailable");
		ok(mixed.checks[1]?.unavailable !== undefined);
		ok(hostVerificationRejection(mixed) !== null);
		const mixedVerif = verificationWithHostVerdict({ state: "verified", basis: "validation-tool" }, mixed);
		strictEqual(mixedVerif.state, "unverified");
		strictEqual(mixedVerif.basis, "host-verification");
		const mixedAssurance = receiptAssurance({
			quality: {
				typedValidations: [{ sourceId: "tool:verify", validatorDigest: "0123456789abcdef", passed: true }],
				resultContract: {
					sourceId: "agent-result-contract:mutation-report:v1",
					validatorDigest: "0".repeat(64),
					conformance: "pass",
					quality: "pass",
				},
			},
			hostVerification: mixed,
			verification: mixedVerif,
		});
		strictEqual(mixedAssurance, "compromised");
		// Landing still refuses when any check in the mixed result was unavailable.
		const mixedLandRefusal = hostVerificationLandRefusal("pancode/task/hv-mixed-1", mixed);
		ok(mixedLandRefusal !== null);
		match(mixedLandRefusal, /pkg-test/u);

		// HOLD 6: Redaction expanding short tokens inside unavailable fields near the 128/512 caps
		// must be re-bounded before hashing/storage so readTelemetryObjectSync schema check passes.
		const scopeDir = realpathSync(mkdtempSync(join(tmpdir(), "pancode-telemetry-redaction-bound-")));
		try {
			const nearCapExec = `${"e".repeat(100)} https://u:p@x.test/?a=1`.slice(0, 127);
			const nearCapReason = `${"r".repeat(470)} https://u:p@x.test/?token=a&key=b`.slice(0, 511);
			const nearCapRemedy = `${"m".repeat(470)} https://u:p@x.test/?api_key=c&secret=d`.slice(0, 511);
			ok(nearCapExec.length <= 128 && nearCapReason.length <= 512 && nearCapRemedy.length <= 512);
			const runResult: RunResultObject = {
				version: 1,
				output: null,
				failureMessage: null,
				outcomeDetail: null,
				worktree: null,
				checkoutChanges: null,
				hostVerification: {
					reason: "toolchain unavailable",
					checks: [
						{
							check: "pkg-test",
							argv: ["pnpm", "run", "test"],
							cwd: root,
							exitCode: 127,
							durationMs: 0,
							memo: false,
							outputTail: "",
							evidenceRunId: null,
							notRun: "unavailable",
							unavailable: {
								executable: nearCapExec,
								reason: nearCapReason,
								remedy: nearCapRemedy,
							},
							baseComparison: null,
						},
					],
				},
			};
			const ref = await storeTelemetryObject(scopeDir, "run-result", runResult);
			const readBack = readTelemetryObjectSync(scopeDir, ref);
			strictEqual(readBack.kind, "resolved");
			const resolved = readBack.value as RunResultObject;
			const diag = resolved.hostVerification?.checks[0]?.unavailable;
			ok(diag !== undefined);
			ok(diag.executable.length >= 1 && diag.executable.length <= 128);
			ok(diag.reason.length >= 1 && diag.reason.length <= 512);
			ok(diag.remedy.length >= 1 && diag.remedy.length <= 512);
			match(diag.reason, /\[redacted\]/u);
			doesNotMatch(diag.reason, /token=a/u);
			match(diag.remedy, /\[redacted\]/u);
			doesNotMatch(diag.remedy, /api_key=c/u);
		} finally {
			rmSync(scopeDir, { recursive: true, force: true });
		}
	});
});
