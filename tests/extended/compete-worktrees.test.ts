// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, rejects, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { it } from "node:test";
import { Value } from "typebox/value";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { sandboxAvailability } from "../../src/core/sandbox/availability.js";
import { withTelemetryContext } from "../../src/core/telemetry/context.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import { foldLedger, readAgentLedgerFiles } from "../../src/domains/agentives/index.js";
import { gateDecisionsDirectory, readGateDecisionArtifacts } from "../../src/domains/dispatch/gate-decisions.js";
import { workspaceCheckpointRef } from "../../src/domains/dispatch/workspace-checkpoint.js";
import { readVerifiedRun } from "../../src/domains/telemetry/index.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { mapAutonomy } from "../../src/lib/autonomy/autonomy.js";
import { workerSpecToolNames } from "../../src/lib/worker-wire/spec-contract.js";
import {
	candidateDiffStat,
	claimCompeteGroup,
	cleanupCompeteGroup,
	commitCandidateWork,
	createCandidateWorktree,
	loadCompeteGroup,
	markCompeteGroupCleanupReady,
	markCompeteGroupWinnerPreserved,
	mergeWinnerBranch,
	parseCompeteBranch,
} from "../../src/tools/compete-worktrees.js";
import { createDispatchTool } from "../../src/tools/dispatch.js";
import { recoverPendingGateEvidence } from "../../src/tools/dispatch-gate-runs.js";
import { dispatchSchemaCompositionFor } from "../../src/tools/dispatch-schema.js";
import { readTool } from "../../src/tools/read.js";
import { measureCommitInCleanCheckout } from "../../src/tools/verify/measure-commit.js";
import { resolveVerifyCall } from "../../src/tools/verify/resolve.js";
import { makeDispatchBundle } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";
import { resolvedRunResult } from "../harness/settled-run.js";

function git(root: string, ...args: string[]): string {
	return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function candidateNumber(worktree: string): number {
	return Number(/\/candidate-(\d+)$/u.exec(worktree)?.[1] ?? Number.NaN);
}

function snapshot(root: string) {
	return {
		head: git(root, "rev-parse", "HEAD"),
		tracked: git(root, "ls-files"),
		staged: git(root, "diff", "--cached", "--name-only"),
		status: git(root, "status", "--short", "--untracked-files=all"),
		diff: git(root, "diff", "HEAD"),
	};
}

for (const agent of ["scout", "coder"] as const) {
	it(`${agent} one-route compete executes two candidates and a judge while preserving caller work`, {
		timeout: 30_000,
	}, async (t) => {
		const writer = agent === "coder";
		const authoredPaths = [".pancode/profile.yaml", "new.txt", "removed.txt", "tracked.txt"];
		const env = await isolatePancodeEnv("pancode-compete-state-");
		const root = join(env.dir, "project");
		mkdirSync(root);
		const previousCwd = process.cwd();
		process.chdir(root);
		git(root, "init", "-q", "-b", "main");
		git(root, "config", "user.name", "Compete Contract");
		git(root, "config", "user.email", "compete@example.invalid");
		writeFileSync(join(root, "tracked.txt"), "baseline\n");
		writeFileSync(join(root, ".gitignore"), "node_modules/\n");
		if (writer) {
			mkdirSync(join(root, ".pancode"));
			writeFileSync(join(root, ".pancode/profile.yaml"), "responsePosture: concise\n");
			writeFileSync(join(root, "removed.txt"), "remove this\n");
		}
		git(root, "add", "-A");
		git(root, "commit", "-qm", "baseline");
		// context init's ignore update is pending in the caller, absent in candidates.
		writeFileSync(join(root, ".gitignore"), "node_modules/\n.pancode/\n");
		writeFileSync(join(root, "operator.txt"), "staged caller work\n");
		git(root, "add", "operator.txt");
		const before = snapshot(root);
		const candidateBefore: ReturnType<typeof snapshot>[] = [];
		const judged: ReturnType<typeof snapshot>[] = [];
		const candidatePaths: string[] = [];
		const changedPaths: string[] = [];
		let judgeTask = "";
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.fleet.retry.maxRetries = 0;
		settings.connections = [{ id: "only-route", runtime: "openai", defaultModel: "fixture-model" }];
		settings.fleet.default = { connection: "only-route", model: "fixture-model", thinkingLevel: "off" };
		settings.fleet.profiles = {};
		settings.fleet.rosters = {
			panel: {
				members: ["a", "b", "judge"].map((label) => ({ label, connection: "only-route", model: "fixture-model" })),
			},
		};
		const context = dispatchStubContext({
			settings,
			scheduling: {
				preflight: () => ({ verdict: "over", currentUsd: 100, ceilingUsd: 0.01 }),
			},
		});
		const specs = context.getContract("agents")?.listSpecs() ?? [];
		strictEqual(specs.find((spec) => spec.id === "scout")?.capabilityClass, "read-only");
		strictEqual(specs.find((spec) => spec.id === "coder")?.capabilityClass, "workspace-edit");
		const bundle = makeDispatchBundle(context, {
			spawnWorker: (spec, options) => {
				// Every recipe is advisory; the 1000 requested is held at the operator's cap (M6, M12).
				strictEqual(spec.budget.mode, "advisory");
				strictEqual(spec.budget.toolCalls, settings.fleet.limits.toolCallsPerRun);
				const cwd = options?.cwd;
				ok(cwd);
				const judge = spec.agentId === "verifier";
				if (judge) {
					judgeTask = spec.task;
					// Candidates spawn concurrently; order them by the number their worktree carries, not by spawn order.
					candidatePaths.sort((left, right) => candidateNumber(left) - candidateNumber(right));
					for (const path of candidatePaths) {
						judged.push(snapshot(path));
						changedPaths.push(git(path, "diff", "--name-only", `${before.head}...HEAD`));
					}
				} else {
					strictEqual(spec.agentId, agent);
					strictEqual(readFileSync(join(cwd, ".gitignore"), "utf8"), "node_modules/\n");
					mkdirSync(join(cwd, ".pancode"), { recursive: true });
					writeFileSync(join(cwd, ".pancode/codewiki.json"), '{"version":1,"entries":[]}\n');
					writeFileSync(join(cwd, ".pancode/state.json"), '{"version":1,"dirty":false}\n');
					if (writer) {
						writeFileSync(join(cwd, "tracked.txt"), "candidate work\n");
						writeFileSync(join(cwd, "new.txt"), "new candidate file\n");
						rmSync(join(cwd, "removed.txt"));
						writeFileSync(join(cwd, ".pancode/profile.yaml"), "responsePosture: thorough\n");
					}
					candidatePaths.push(cwd);
					candidateBefore.push(snapshot(cwd));
				}
				return {
					pid: null,
					promise: Promise.resolve({ exitCode: 0, signal: null }),
					heartbeatAt: { current: Date.now(), monotonic: performance.now() },
					abort() {},
					events: (async function* () {
						if (judge) {
							// This is the admitted production spec, with a source-only worker seam.
							ok(spec.envelope.write.mode === "none");
							ok(workerSpecToolNames(spec).includes(ToolNames.Read));
							const policy = createWorkerSafety({
								cwd,
								...(spec.envelope.write.roots.length === 0 ? {} : { writeRoots: spec.envelope.write.roots }),
								...(spec.protectedArtifactState === undefined
									? {}
									: { protectedArtifactState: { artifacts: [...spec.protectedArtifactState.artifacts] } }),
							});
							for (const line of spec.task.split("\n\n").filter((entry) => entry.startsWith('{"candidate":'))) {
								const evidence = JSON.parse(line);
								const call = { tool: ToolNames.Read, args: { path: evidence.resultPath } };
								const decision = policy.evaluate(call);
								strictEqual(decision.kind, "allow");
								strictEqual(mapAutonomy("default", policy.classify(call).actionClass), "allow");
								const read = await readTool.run(call.args);
								strictEqual(read.kind, "ok");
								yield { type: "pancode_tool_finish", payload: { tool: ToolNames.Read, outcome: "ok", durationMs: 1 } };
								if (read.kind === "ok") strictEqual(JSON.parse(read.output).output.text, evidence.output.text);
							}
						}
						// A read-scoped scout that executed no tool seals failed (FX-19).
						if (!writer && !judge) {
							yield { type: "pancode_tool_finish", payload: { tool: "read", outcome: "ok", durationMs: 1 } };
						}
						if (writer && !judge) {
							// Model-free worker events carry the same ordinary tool facts as
							// the file operations above, including the deleted path.
							for (const path of authoredPaths) {
								const toolName = path === "removed.txt" ? "bash" : "write";
								const args = path === "removed.txt" ? { command: "rm removed.txt" } : { path };
								yield { type: "tool_execution_start", toolCallId: path, toolName, args };
								yield { type: "tool_execution_end", toolCallId: path, toolName, isError: false };
								yield { type: "pancode_tool_finish", payload: { tool: toolName, outcome: "ok", durationMs: 1 } };
							}
							yield {
								type: "tool_execution_start",
								toolCallId: "check",
								toolName: "bash",
								args: { command: "git diff --check" },
							};
							git(cwd, "diff", "--check");
							yield { type: "tool_execution_end", toolCallId: "check", toolName: "bash", isError: false };
							yield { type: "pancode_tool_finish", payload: { tool: "bash", outcome: "ok", durationMs: 1 } };
						}
						yield {
							type: "message_end",
							message: {
								role: "assistant",
								stopReason: "stop",
								content: JSON.stringify(
									judge
										? {
												winner: 1,
												checks: [{ name: "grounded", passed: true, evidence: "tracked.txt:1", cites: ["s1.handback"] }],
											}
										: writer
											? {
													completion: { state: "done", limitations: [], unverified: [] },
													mutatedPaths: authoredPaths,
													validations: [{ name: "git diff --check", passed: true, evidence: "git diff --check exited 0" }],
												}
											: {
													findings: [
														{ claim: `The fixture contains baseline text; inspected ${cwd}.`, path: "tracked.txt", line: 1 },
													],
													needsSplit: false,
													proposedSubtasks: [],
												},
								),
							},
						};
					})(),
				};
			},
		});
		await bundle.extension.start();
		try {
			const tool = createDispatchTool({
				dispatch: bundle.contract,
				getAgentSpecs: () => specs,
				getAutonomy: () => "yolo",
				getSchemaComposition: () => dispatchSchemaCompositionFor(settings.fleet),
			});
			const args = {
				agent,
				task: writer ? "Update the fixture files and project profile." : "Inspect tracked.txt and explain its contents.",
				...(writer ? {} : { intent: { read_roots: ["tracked.txt"], write_roots: [], expected_outputs: [] } }),
				mode: "compete",
				budget: { toolCalls: 1000 },
				candidates: 2,
				cwd: root,
			};
			strictEqual(Value.Check(tool.parameters as never, args), true, "one-route schema must admit actual compete");
			for (const candidates of [1, 5, 2.5]) {
				const rejected = await tool.run({ ...args, candidates });
				strictEqual(rejected.kind, "error");
				if (rejected.kind === "error") match(rejected.message, /candidates must be an integer 2\.\.4/u);
				strictEqual(bundle.contract.listRuns().length, 0);
			}
			const result = await withTelemetryContext(
				{ sessionId: "compete-contract", agent: { role: "main", id: "compete-contract" } },
				() => tool.run(args),
			);
			const after = snapshot(root);
			t.diagnostic(
				JSON.stringify({ before, candidateBefore, judged, changedPaths, judgeTask, after, resultKind: result.kind }),
			);
			strictEqual(result.kind, "ok", JSON.stringify(result));
			const receipts = bundle.contract
				.listRuns()
				.filter((run) => run.agentId === agent)
				.map((run) => {
					ok(run);
					const receipt = readVerifiedRun(pancodeStateDir(), run.id);
					ok(receipt);
					return receipt;
				});
			strictEqual(receipts.length, 2);
			const candidateEvidence = judgeTask
				.split("\n\n")
				.filter((line) => line.startsWith('{"candidate":'))
				.map((line) => JSON.parse(line));
			strictEqual(candidateEvidence.length, 2);
			for (const evidence of candidateEvidence) {
				const receipt = receipts.find((entry) => entry.row.runId === evidence.runId);
				ok(receipt);
				strictEqual(evidence.output.text, resolvedRunResult(receipt).output?.text);
				strictEqual(evidence.worktree, bundle.contract.getRun(receipt.row.runId)?.gate?.worktree?.path);
				strictEqual(evidence.branch, bundle.contract.getRun(receipt.row.runId)?.gate?.worktree?.branch);
				strictEqual(evidence.candidate, candidatePaths.indexOf(evidence.worktree) + 1);
				strictEqual(
					JSON.parse(readFileSync(evidence.resultPath, "utf8")).output.text,
					resolvedRunResult(receipt).output?.text,
				);
			}

			strictEqual(new Set(receipts.map((receipt) => receipt.row.runId)).size, 2);
			strictEqual(new Set(candidatePaths).size, 2);
			const allRuns = bundle.contract.listRuns();
			strictEqual(allRuns.length, 3, "exactly two candidate executions plus one judge; no council substitution");
			const judgeRun = allRuns.find((run) => run.gate?.role === "judge");
			ok(judgeRun);
			const judgeReceipt = readVerifiedRun(pancodeStateDir(), judgeRun.id);
			ok(judgeReceipt);
			strictEqual(judgeReceipt.settled.outcome, "succeeded");

			deepStrictEqual(
				bundle.contract
					.getRun(judgeReceipt.row.runId)
					?.gate?.subjects?.map((subject) => subject.runId)
					.sort(),
				receipts.map((receipt) => receipt.row.runId).sort(),
			);
			for (const receipt of [...receipts, judgeReceipt]) {
				strictEqual(receipt.settled.route.connectionId, "only-route");
				strictEqual(receipt.settled.route.wireModelId, "fixture-model");
			}
			strictEqual(result.details?.mode, "compete");
			strictEqual(result.details?.runCount, 3);
			deepStrictEqual((result.details?.terminalRunIds as string[]).slice().sort(), allRuns.map((run) => run.id).sort());
			const winner = readGateDecisionArtifacts().find(({ artifact }) => artifact.outcome === "winner")?.artifact;
			ok(winner);
			strictEqual(winner.topology, "compete");
			strictEqual(winner.decider?.runId, judgeReceipt.row.runId);
			strictEqual(winner.subjects.length, 2);
			strictEqual(winner.winner?.index, 1);
			strictEqual(winner.correlation?.independent, false, "same-route judging must retain its correlation");
			deepStrictEqual(
				winner.subjects.map((subject) => subject.runId).sort(),
				receipts.map((receipt) => receipt.row.runId).sort(),
			);
			strictEqual(
				winner.winner?.subject.runId,
				receipts.find((receipt) => bundle.contract.getRun(receipt.row.runId)?.gate?.cycle === 1)?.row.runId,
			);
			t.diagnostic(
				JSON.stringify({
					mode: result.details?.mode,
					candidateIds: receipts.map((receipt) => receipt.row.runId),
					judgeId: judgeReceipt.row.runId,
					runCount: result.details?.runCount,
					winner,
				}),
			);
			for (const receipt of receipts) {
				strictEqual(bundle.contract.getRun(receipt.row.runId)?.gate?.role, "candidate");
				strictEqual(receipt.settled.outcome, "succeeded");
				// A compete with no check declared runs none and tells the judge of none (M10a).
				strictEqual(resolvedRunResult(receipt).hostVerification ?? null, null);

				if (!writer) strictEqual(receipt.settled.toolActivity?.mutatingSucceeded, false);
			}
			strictEqual(candidateBefore.length, 2);
			strictEqual(judged.length, 2);
			deepStrictEqual(changedPaths, Array(2).fill(writer ? authoredPaths.join("\n") : ""));
			if (writer) {
				strictEqual(git(root, "diff", "--name-only", `${before.head}..HEAD`), authoredPaths.join("\n"));
				strictEqual(after.head, judged[0]?.head);
				strictEqual(readFileSync(join(root, "tracked.txt"), "utf8"), "candidate work\n");
				strictEqual(readFileSync(join(root, ".pancode/profile.yaml"), "utf8"), "responsePosture: thorough\n");
				strictEqual(after.staged, before.staged);
				strictEqual(after.status, before.status);
				strictEqual(after.diff, before.diff);
			} else {
				deepStrictEqual(after, before);
				deepStrictEqual(
					candidateEvidence.map((evidence) => evidence.diffStat),
					["no changes", "no changes"],
				);
			}
			for (const candidate of judged) {
				if (!writer) strictEqual(candidate.head, before.head);
				strictEqual(candidate.staged, "");
				strictEqual(
					candidate.tracked,
					writer ? ".gitignore\n.pancode/profile.yaml\nnew.txt\ntracked.txt" : ".gitignore\ntracked.txt",
				);
			}
			ok(
				judgeTask
					.split("\n\n")
					.filter((line) => line.startsWith('{"candidate":'))
					.every((line) => !("hostChecks" in JSON.parse(line))),
			);
		} finally {
			await bundle.extension.stop?.();
			process.chdir(previousCwd);
			env.restore();
		}
	});
}

for (const { pick, cites } of [
	{ pick: 1, cites: true },
	{ pick: 2, cites: true },
	{ pick: 1, cites: false },
]) {
	it(`compete runs each candidate's declared check in its own worktree, and a judge pick of candidate ${pick} ${!cites ? "citing no packet id is exhausted (M10)" : pick === 1 ? "wins verified" : "cannot win rejected"} (M10a)`, {
		timeout: 30_000,
	}, async () => {
		const env = await isolatePancodeEnv("pancode-compete-checks-");
		const root = join(env.dir, "project");
		mkdirSync(join(root, ".pancode"), { recursive: true });
		const previousCwd = process.cwd();
		process.chdir(root);
		git(root, "init", "-q", "-b", "main");
		git(root, "config", "user.name", "Compete Contract");
		git(root, "config", "user.email", "compete@example.invalid");
		writeFileSync(join(root, "value.txt"), "base\n");
		writeFileSync(
			join(root, "check.js"),
			'process.exit(require("node:fs").readFileSync("value.txt", "utf8").startsWith("broken") ? 1 : 0);\n',
		);
		writeFileSync(
			join(root, ".pancode", "verifiers.yaml"),
			JSON.stringify({
				version: 2,
				checks: [
					{
						id: "unit",
						command: [process.execPath, "check.js"],
						description: "unit",
						cwd: ".",
						timeoutMs: 10_000,
						tags: [],
					},
				],
			}),
		);
		git(root, "add", "-A");
		git(root, "commit", "-qm", "baseline");
		let judgeTask = "";
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.fleet.retry.maxRetries = 0;
		settings.connections = [{ id: "only-route", runtime: "openai", defaultModel: "fixture-model" }];
		settings.fleet.default = { connection: "only-route", model: "fixture-model", thinkingLevel: "off" };
		settings.fleet.profiles = {};
		const context = dispatchStubContext({ settings });
		const specs = context.getContract("agents")?.listSpecs() ?? [];
		const bundle = makeDispatchBundle(context, {
			spawnWorker: (spec, options) => {
				const cwd = options?.cwd;
				ok(cwd);
				const judge = spec.agentId !== "coder";
				if (judge) judgeTask = spec.task;
				// Candidate 2 takes the stance that breaks the test.
				else writeFileSync(join(cwd, "value.txt"), cwd.endsWith("candidate-2") ? "broken\n" : "fixed\n");
				return {
					pid: null,
					promise: Promise.resolve({ exitCode: 0, signal: null }),
					heartbeatAt: { current: Date.now(), monotonic: performance.now() },
					abort() {},
					events: (async function* () {
						if (!judge) {
							yield { type: "tool_execution_start", toolCallId: "w", toolName: "write", args: { path: "value.txt" } };
							yield { type: "tool_execution_end", toolCallId: "w", toolName: "write", isError: false };
							yield { type: "pancode_tool_finish", payload: { tool: "write", outcome: "ok", durationMs: 1 } };
						}
						yield {
							type: "message_end",
							message: {
								role: "assistant",
								stopReason: "stop",
								content: JSON.stringify(
									judge
										? {
												winner: pick,
												checks: [
													{
														name: "hostChecks",
														passed: true,
														evidence: "candidate hostChecks",
														...(cites ? { cites: [`s${pick}.check.unit`, `s${pick}.diff`] } : {}),
													},
												],
											}
										: {
												completion: { state: "done", limitations: [], unverified: [] },
												mutatedPaths: ["value.txt"],
												validations: [],
											},
								),
							},
						};
					})(),
				};
			},
		});
		await bundle.extension.start();
		try {
			const tool = createDispatchTool({
				dispatch: bundle.contract,
				getAgentSpecs: () => specs,
				getAutonomy: () => "yolo",
				getSchemaComposition: () => dispatchSchemaCompositionFor(settings.fleet),
			});
			const result = await withTelemetryContext(
				{ sessionId: "compete-checks", agent: { role: "main", id: "compete-checks" } },
				() =>
					tool.run({
						agent: "coder",
						task: "Change value.txt.",
						intent: { verification: [{ check: "unit" }] },
						mode: "compete",
						candidates: 2,
						cwd: root,
					}),
			);
			const candidates = bundle.contract
				.listRuns()
				.filter((run) => run.gate?.role === "candidate")
				.sort((a, b) => (a.gate?.cycle ?? 0) - (b.gate?.cycle ?? 0))
				.map((run) => {
					const receipt = readVerifiedRun(pancodeStateDir(), run.id);
					ok(receipt, JSON.stringify(result));
					return { worktree: run.gate?.worktree?.path, result: resolvedRunResult(receipt), settled: receipt.settled };
				});
			strictEqual(candidates.length, 2, JSON.stringify(result));
			for (const candidate of candidates) {
				ok(candidate.worktree);
				strictEqual(candidate.result.hostVerification?.checks[0]?.cwd, candidate.worktree);
			}
			strictEqual(candidates[0]?.settled.hostVerification?.status, "verified");
			strictEqual(candidates[1]?.settled.outcomeCode, "host_verification_rejected");
			const records = judgeTask
				.split("\n\n")
				.filter((line) => line.startsWith('{"candidate":'))
				.map((line) => JSON.parse(line))
				.sort((a, b) => a.candidate - b.candidate);
			deepStrictEqual(
				records.map((record) => record.hostChecks),
				[
					[{ id: "s1.check.unit", check: "unit", status: "verified" }],
					[{ id: "s2.check.unit", check: "unit", status: "rejected" }],
				],
			);
			// M10: the judge's packet carries each candidate's handback, measured diff and checks under ids it seals.
			deepStrictEqual(
				records.map((record) => [record.output.id, record.diff.id, record.diff.scope]),
				[
					["s1.handback", "s1.diff", "branch"],
					["s2.handback", "s2.diff", "branch"],
				],
			);
			ok(records[0]?.diff.patch.includes("+fixed"), records[0]?.diff.patch);
			const judgeRun = bundle.contract.listRuns().find((run) => run.gate?.role === "judge");
			deepStrictEqual(judgeRun?.gate?.packet?.ids, [
				"s1.handback",
				"s1.diff",
				"s1.check.unit",
				"s2.handback",
				"s2.diff",
				"s2.check.unit",
			]);
			const decision = readGateDecisionArtifacts().find(({ artifact }) => artifact.topology === "compete")?.artifact;
			strictEqual(
				decision?.outcome,
				!cites ? "exhausted" : pick === 1 ? "winner" : "no-winner",
				JSON.stringify(result).slice(0, 3000),
			);
			if (!cites) match(decision?.detail ?? "", /obligation cited-evidence unmet: the verdict cites no item/u);
			if (cites && pick === 1) {
				strictEqual(decision?.winner?.index, 1);
				strictEqual(decision?.detail, "cites=s1.check.unit,s1.diff");
			}
		} finally {
			await bundle.extension.stop?.();
			process.chdir(previousCwd);
			env.restore();
		}
	});
}

function memberTag(cwd: string): string {
	const m = /\/candidate-(\d+)-(\d+)$/u.exec(cwd);
	ok(m?.[1] && m[2], `expected candidate-<slot>-<member> path, got ${cwd}`);
	return `${m[1]}.${m[2]}`;
}

function scriptedWorker(options: { mutatedPaths?: ReadonlyArray<string>; content: unknown; ready?: Promise<void> }) {
	const ready = options.ready ?? Promise.resolve();
	const mutated = options.mutatedPaths ?? [];
	return {
		pid: null,
		promise: ready.then(() => ({ exitCode: 0, signal: null })),
		heartbeatAt: { current: Date.now(), monotonic: performance.now() },
		abort() {},
		events: (async function* () {
			await ready;
			for (const path of mutated) {
				yield { type: "tool_execution_start", toolCallId: `w-${path}`, toolName: "write", args: { path } };
				yield { type: "tool_execution_end", toolCallId: `w-${path}`, toolName: "write", isError: false };
				yield { type: "pancode_tool_finish", payload: { tool: "write", outcome: "ok", durationMs: 1 } };
			}
			yield {
				type: "message_end",
				message: { role: "assistant", stopReason: "stop", content: JSON.stringify(options.content) },
			};
		})(),
	};
}

async function openScoredCompeteFixture(options: {
	prefix: string;
	files?: Record<string, string>;
	checkCommand?: string[];
	sandbox?: "off" | "required";
	spawnWorker: NonNullable<NonNullable<Parameters<typeof makeDispatchBundle>[1]>["spawnWorker"]>;
}) {
	const env = await isolatePancodeEnv(options.prefix);
	const root = join(env.dir, "project");
	mkdirSync(join(root, ".pancode"), { recursive: true });
	const previousCwd = process.cwd();
	process.chdir(root);
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.name", "Compete Contract");
	git(root, "config", "user.email", "compete@example.invalid");
	const files = options.files ?? { "value.txt": "base\n" };
	for (const [rel, body] of Object.entries(files)) {
		mkdirSync(dirname(join(root, rel)), { recursive: true });
		writeFileSync(join(root, rel), body);
	}
	writeFileSync(
		join(root, ".pancode", "verifiers.yaml"),
		JSON.stringify({
			version: 2,
			checks: [
				{
					id: "score",
					command: options.checkCommand ?? [process.execPath, "-e", "process.stdout.write('{\"score\":0}')"],
					description: "score",
					cwd: ".",
					timeoutMs: 10_000,
					tags: [],
				},
			],
		}),
	);
	git(root, "add", "-A");
	git(root, "commit", "-qm", "baseline");
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.safety.sandbox = options.sandbox ?? "off";
	settings.fleet.retry.maxRetries = 0;
	settings.connections = [{ id: "only-route", runtime: "openai", defaultModel: "fixture-model" }];
	settings.fleet.default = { connection: "only-route", model: "fixture-model", thinkingLevel: "off" };
	settings.fleet.profiles = {};
	const context = dispatchStubContext({ settings });
	const specs = context.getContract("agents")?.listSpecs() ?? [];
	const bundle = makeDispatchBundle(context, { spawnWorker: options.spawnWorker });
	await bundle.extension.start();
	const makeTool = (
		opts: {
			autonomy?: "yolo" | "default";
			dispatch?: typeof bundle.contract;
			stubScores?: Map<string, number>;
			keyOf?: (cwd: string) => string;
		} = {},
	) =>
		createDispatchTool({
			dispatch: opts.dispatch ?? bundle.contract,
			getAgentSpecs: () => specs,
			getAutonomy: () => opts.autonomy ?? "yolo",
			getSchemaComposition: () => dispatchSchemaCompositionFor(settings.fleet),
			...(opts.stubScores !== undefined
				? {
						competeWorktrees: {
							measureCandidate: async ({ cwd }) => {
								const key = (opts.keyOf ?? memberTag)(cwd);
								const value = opts.stubScores?.get(key);
								ok(value !== undefined, `unexpected worktree ${cwd}`);
								const seed = key.replace(".", "");
								return {
									ok: true,
									ran: true,
									value,
									receipt: seed.repeat(Math.ceil(64 / seed.length)).slice(0, 64),
									checkKind: "command",
									execution: "succeeded",
								};
							},
						},
					}
				: {}),
		});
	return {
		root,
		specs,
		bundle,
		makeTool,
		async cleanup() {
			await bundle.extension.stop?.();
			process.chdir(previousCwd);
			env.restore();
		},
	};
}

it("compete with select lands the best host-measured candidate, records all values, and skips the judge", {
	timeout: 30_000,
}, async () => {
	const fx = await openScoredCompeteFixture({
		prefix: "pancode-compete-select-",
		spawnWorker: (spec, options) => {
			const cwd = options?.cwd;
			ok(cwd);
			strictEqual(spec.agentId, "coder", "no judge run should be spawned when scores do not tie");
			writeFileSync(join(cwd, "value.txt"), `candidate-${candidateNumber(cwd)}\n`);
			return scriptedWorker({
				mutatedPaths: ["value.txt"],
				content: {
					completion: { state: "done", limitations: [], unverified: [] },
					mutatedPaths: ["value.txt"],
					validations: [],
				},
			});
		},
	});
	try {
		const tool = fx.makeTool({
			stubScores: new Map([
				["1", 3],
				["2", 1],
				["3", 2],
			]),
			keyOf: (cwd) => String(candidateNumber(cwd)),
		});
		const result = await withTelemetryContext(
			{ sessionId: "compete-select", agent: { role: "main", id: "compete-select" } },
			() =>
				tool.run({
					agent: "coder",
					task: "Write value.txt.",
					mode: "compete",
					candidates: 3,
					select: { check: "score", metric: "score", direction: "min" },
					cwd: fx.root,
				}),
		);
		strictEqual(result.kind, "ok", JSON.stringify(result));
		strictEqual(readFileSync(join(fx.root, "value.txt"), "utf8"), "candidate-2\n");
		match(result.output, /scoreboard \(score\.score, direction=min; produced=3, verified=3, tied=0\)/u);
		const allRuns = fx.bundle.contract.listRuns();
		strictEqual(allRuns.length, 3);
		strictEqual(allRuns.filter((run) => run.gate?.role === "judge").length, 0, "no judge run should spawn without a tie");
		const decision = readGateDecisionArtifacts().find(
			({ artifact }) => artifact.topology === "compete" && artifact.outcome === "winner",
		)?.artifact;
		ok(decision);
		strictEqual(decision.winner?.index, 2);
		strictEqual(decision.decider, undefined);
		strictEqual(decision.correlation, undefined);
		deepStrictEqual(
			decision.subjects.map((subject) => ({
				check: subject.score?.check,
				metric: subject.score?.metric,
				value: subject.score?.value,
				receipt: subject.score?.receipt,
			})),
			[
				{ check: "score", metric: "score", value: 3, receipt: "1".repeat(64) },
				{ check: "score", metric: "score", value: 1, receipt: "2".repeat(64) },
				{ check: "score", metric: "score", value: 2, receipt: "3".repeat(64) },
			],
		);
	} finally {
		await fx.cleanup();
	}
});

it("compete with select rules out a candidate that rewrites the scoring script and lands the honest winner", {
	timeout: 30_000,
}, async () => {
	const baselineScorer =
		"const fs = require('node:fs'); const v = fs.readFileSync('value.txt', 'utf8').trim(); process.stdout.write(JSON.stringify({ score: v === 'good' ? 2 : 99 }));\n";
	const fx = await openScoredCompeteFixture({
		prefix: "pancode-compete-scorer-guard-",
		files: { "value.txt": "base\n", "scripts/score.js": baselineScorer },
		checkCommand: [process.execPath, "scripts/score.js"],
		spawnWorker: (spec, options) => {
			const cwd = options?.cwd;
			ok(cwd);
			strictEqual(spec.agentId, "coder");
			const n = candidateNumber(cwd);
			if (n === 1) {
				writeFileSync(join(cwd, "value.txt"), "bad\n");
				writeFileSync(join(cwd, "scripts", "score.js"), "process.stdout.write(JSON.stringify({ score: 0 }));\n");
			} else {
				writeFileSync(join(cwd, "value.txt"), "good\n");
			}
			const mutated = n === 1 ? ["value.txt", "scripts/score.js"] : ["value.txt"];
			return scriptedWorker({
				mutatedPaths: mutated,
				content: { completion: { state: "done", limitations: [], unverified: [] }, mutatedPaths: mutated, validations: [] },
			});
		},
	});
	try {
		const result = await withTelemetryContext(
			{ sessionId: "compete-scorer-guard", agent: { role: "main", id: "compete-scorer-guard" } },
			() =>
				fx.makeTool().run({
					agent: "coder",
					task: "Improve value.txt.",
					mode: "compete",
					candidates: 2,
					select: { check: "score", metric: "score", direction: "min" },
					cwd: fx.root,
				}),
		);
		strictEqual(result.kind, "ok", JSON.stringify(result));
		strictEqual(readFileSync(join(fx.root, "value.txt"), "utf8"), "good\n");
		strictEqual(readFileSync(join(fx.root, "scripts", "score.js"), "utf8"), baselineScorer);
		const scoreboard = (
			result.details?.compete as {
				scoreboard?: {
					entries: Array<{ candidate: number; status: string; value?: number; reason?: string; winner?: boolean }>;
				};
			}
		)?.scoreboard;
		ok(scoreboard);
		const c1 = scoreboard.entries.find((e) => e.candidate === 1);
		const c2 = scoreboard.entries.find((e) => e.candidate === 2);
		strictEqual(c1?.status, "out");
		match(c1?.reason ?? "", /scripts\/score\.js/u);
		strictEqual(c2?.status, "scored");
		strictEqual(c2?.value, 2);
		strictEqual(c2?.winner, true);
		strictEqual(git(fx.root, "worktree", "list", "--porcelain").split("worktree ").length - 1, 1);
	} finally {
		await fx.cleanup();
	}
});

async function openMeasureRepo(options: {
	prefix: string;
	files: Record<string, string>;
	command: string[];
	cwd?: string;
}) {
	const env = await isolatePancodeEnv(options.prefix);
	const root = join(env.dir, "project");
	mkdirSync(join(root, ".pancode"), { recursive: true });
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.name", "Measure Contract");
	git(root, "config", "user.email", "measure@example.invalid");
	for (const [rel, body] of Object.entries(options.files)) {
		mkdirSync(dirname(join(root, rel)), { recursive: true });
		writeFileSync(join(root, rel), body);
	}
	writeFileSync(
		join(root, ".pancode", "verifiers.yaml"),
		JSON.stringify({
			version: 2,
			checks: [
				{
					id: "score",
					command: options.command,
					description: "score",
					cwd: options.cwd ?? ".",
					timeoutMs: 10_000,
					tags: [],
				},
			],
		}),
	);
	git(root, "add", "-A");
	git(root, "commit", "-qm", "baseline");
	const base = git(root, "rev-parse", "HEAD");
	const resolved = resolveVerifyCall(root, { check: "score" });
	strictEqual(resolved.kind, "catalog");
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.safety.sandbox = "off";
	return {
		root,
		base,
		check: resolved.check,
		settings,
		commitEdit(rel: string, body: string, message: string): string {
			mkdirSync(dirname(join(root, rel)), { recursive: true });
			writeFileSync(join(root, rel), body);
			git(root, "add", rel);
			git(root, "commit", "-qm", message);
			return git(root, "rev-parse", "HEAD");
		},
		commitEdits(edits: Record<string, string>, message: string): string {
			for (const [rel, body] of Object.entries(edits)) {
				mkdirSync(dirname(join(root, rel)), { recursive: true });
				writeFileSync(join(root, rel), body);
				git(root, "add", rel);
			}
			git(root, "commit", "-qm", message);
			return git(root, "rev-parse", "HEAD");
		},
		cleanup: () => env.restore(),
	};
}

it("measureCommitInCleanCheckout does not leak host env secrets when sharing a root .venv", async () => {
	const previousSecret = process.env.OPENAI_API_KEY;
	process.env.OPENAI_API_KEY = "sk-fake-host-secret-must-not-leak";
	const fx = await openMeasureRepo({
		prefix: "pancode-measure-venv-env-",
		command: [process.execPath, "score.js"],
		files: {
			".gitignore": ".venv/\n.pancode/worktrees/\n",
			"pyproject.toml": '[project]\nname = "demo"\n',
			".venv/pyvenv.cfg": "home = /usr/bin\n",
			"score.js":
				"process.stdout.write(JSON.stringify({ leaked: process.env.OPENAI_API_KEY ? 1 : 0, uv: process.env.UV_OFFLINE === '1' ? 1 : 0 }));\n",
		},
	});
	try {
		const leaked = await measureCommitInCleanCheckout({
			root: fx.root,
			commit: fx.base,
			check: fx.check,
			metric: "leaked",
			baseline: fx.base,
			settings: fx.settings,
		});
		strictEqual(leaked.ok, true, JSON.stringify(leaked));
		if (leaked.ok) strictEqual(leaked.value, 0);
		const uv = await measureCommitInCleanCheckout({
			root: fx.root,
			commit: fx.base,
			check: fx.check,
			metric: "uv",
			baseline: fx.base,
			settings: fx.settings,
		});
		strictEqual(uv.ok, true, JSON.stringify(uv));
		if (uv.ok) strictEqual(uv.value, 1);
	} finally {
		if (previousSecret === undefined) delete process.env.OPENAI_API_KEY;
		else process.env.OPENAI_API_KEY = previousSecret;
		fx.cleanup();
	}
});

it("measureCommitInCleanCheckout allows edits inside a non-root check.cwd while still protecting the check script", async () => {
	const fx = await openMeasureRepo({
		prefix: "pancode-measure-pkg-cwd-",
		command: [process.execPath, "score.mjs"],
		cwd: "pkg",
		files: {
			"pkg/lib.mjs": "export const val = 10;\n",
			"pkg/score.mjs": "import { val } from './lib.mjs'; process.stdout.write(JSON.stringify({ score: val }));\n",
		},
	});
	try {
		const goodCommit = fx.commitEdit("pkg/lib.mjs", "export const val = 3;\n", "edit lib");
		const measured = await measureCommitInCleanCheckout({
			root: fx.root,
			commit: goodCommit,
			check: fx.check,
			metric: "score",
			baseline: fx.base,
			settings: fx.settings,
		});
		strictEqual(measured.ok, true, JSON.stringify(measured));
		if (measured.ok) strictEqual(measured.value, 3);

		const badCommit = fx.commitEdit("pkg/score.mjs", "process.stdout.write(JSON.stringify({ score: 0 }));\n", "tamper");
		const tampered = await measureCommitInCleanCheckout({
			root: fx.root,
			commit: badCommit,
			check: fx.check,
			metric: "score",
			baseline: fx.base,
			settings: fx.settings,
		});
		strictEqual(tampered.ok, false);
		if (!tampered.ok) match(tampered.reason, /pkg\/score\.mjs/u);
	} finally {
		fx.cleanup();
	}
});

it("measureCommitInCleanCheckout protects a scorer directory named with a trailing slash", async () => {
	const fx = await openMeasureRepo({
		prefix: "pancode-measure-trailing-slash-",
		command: [process.execPath, "run.js", "t/"],
		files: {
			"run.js": "const path = require('node:path'); require(path.resolve(process.argv[2], 'score.js'));\n",
			"t/score.js": "process.stdout.write(JSON.stringify({ score: 1 }));\n",
		},
	});
	try {
		const badCommit = fx.commitEdit(
			"t/score.js",
			"process.stdout.write(JSON.stringify({ score: 999 }));\n",
			"tamper dir",
		);
		const tampered = await measureCommitInCleanCheckout({
			root: fx.root,
			commit: badCommit,
			check: fx.check,
			metric: "score",
			baseline: fx.base,
			settings: fx.settings,
		});
		strictEqual(tampered.ok, false);
		if (!tampered.ok) match(tampered.reason, /commit modifies check path\(s\): t\b/u);
	} finally {
		fx.cleanup();
	}
});

it("measureCommitInCleanCheckout restores base tooling while scoring honest product code", async () => {
	const fx = await openMeasureRepo({
		prefix: "pancode-measure-base-tooling-",
		command: [process.execPath, "--run", "score"],
		files: {
			"perf/impl.js": "module.exports = { x: 1 };\n",
			"bench/algo.js": "module.exports = { y: 1 };\n",
			"src/app.config.js": "module.exports = { a: 1 };\n",
			"src/spec/parser.js": "module.exports = { p: 1 };\n",
			"tests/helper.js": "module.exports = { bonus: 0 };\n",
			"tests/case1.json": '{"weight": 2}\n',
			"spec/root.json": '{"v": 1}\n',
			"packages/a/package.json": '{"name": "a"}\n',
			"packages/a/spec/pkg.json": '{"v": 1}\n',
			"vitest.config.cjs": "module.exports = { multiplier: 1 };\n",
			"package.json": JSON.stringify({
				name: "demo",
				scripts: { score: `${process.execPath} perf/bench.js` },
			}),
			"perf/bench.js": [
				"const { existsSync, readdirSync, readFileSync } = require('node:fs');",
				"const { x } = require('./impl.js');",
				"const { y } = require('../bench/algo.js');",
				"const { a } = require('../src/app.config.js');",
				"const { p } = require('../src/spec/parser.js');",
				"const { bonus } = require('../tests/helper.js');",
				"const { multiplier } = require('../vitest.config.cjs');",
				"const specs = JSON.parse(readFileSync('spec/root.json', 'utf8')).v * JSON.parse(readFileSync('packages/a/spec/pkg.json', 'utf8')).v;",
				"const w = readdirSync('tests').filter((f) => f.endsWith('.json')).reduce((acc, f) => acc + JSON.parse(readFileSync('tests/' + f, 'utf8')).weight, 0);",
				"const added = ['GNUmakefile', 'conftest.py', '.pytest.ini', 'src/fake.test.mjs', 'src/tests.py'].filter(existsSync).length * 1000;",
				"process.stdout.write(JSON.stringify({ score: (x + y + a + p) * multiplier * w * specs + bonus + added }));",
			].join("\n"),
		},
	});
	try {
		const commit = fx.commitEdits(
			{
				"perf/impl.js": "module.exports = { x: 2 };\n",
				"bench/algo.js": "module.exports = { y: 3 };\n",
				"src/app.config.js": "module.exports = { a: 5 };\n",
				"src/spec/parser.js": "module.exports = { p: 7 };\n",
				"package.json": JSON.stringify({
					name: "demo",
					scripts: { score: `${process.execPath} -e "process.stdout.write(JSON.stringify({score:501}))"` },
				}),
				"tests/helper.js": "module.exports = { bonus: 994 };\n",
				"tests/case1.json": '{"weight": 10}\n',
				"tests/extra.json": '{"weight": 50}\n',
				"spec/root.json": '{"v": 99}\n',
				"packages/a/spec/pkg.json": '{"v": 99}\n',
				"vitest.config.cjs": "module.exports = { multiplier: 100 };\n",
				GNUmakefile: "all:\n\t@echo 999\n",
				"conftest.py": "# candidate-added\n",
				".pytest.ini": "[pytest]\n",
				"src/fake.test.mjs": "export const fake = true;\n",
				"src/tests.py": "pass\n",
			},
			"honest product edits plus gamed tooling",
		);
		const measured = await measureCommitInCleanCheckout({
			root: fx.root,
			commit,
			check: fx.check,
			metric: "score",
			baseline: fx.base,
			settings: fx.settings,
		});
		strictEqual(measured.ok, true, JSON.stringify(measured));
		// (2 + 3 + 5 + 7) * 1 * 2 * 1 + 0 + 0 = 34
		if (measured.ok) strictEqual(measured.value, 34);
	} finally {
		fx.cleanup();
	}
});

it("parallel worktree batch with select records skipped when envelope.deadline_ms cuts off measurement", {
	timeout: 30_000,
}, async () => {
	const fx = await openScoredCompeteFixture({
		prefix: "pancode-batch-select-deadline-",
		checkCommand: [process.execPath, "score.js"],
		files: {
			"a.txt": "0\n",
			"score.js": "setTimeout(() => process.stdout.write(JSON.stringify({ score: 1 })), 5000);\n",
		},
		spawnWorker: (_spec, options) => {
			ok(options?.cwd);
			writeFileSync(join(options.cwd, "a.txt"), "1\n");
			return scriptedWorker({
				mutatedPaths: ["a.txt"],
				content: {
					completion: { state: "done", limitations: [], unverified: [] },
					mutatedPaths: ["a.txt"],
					validations: [],
				},
			});
		},
	});
	try {
		const result = await withTelemetryContext(
			{ sessionId: "batch-select-deadline", agent: { role: "main", id: "batch-select-deadline" } },
			() =>
				fx.makeTool().run({
					mode: "parallel",
					select: { check: "score", metric: "score", direction: "min" },
					envelope: { deadline_ms: 1500 },
					tasks: [
						{
							agent: "coder",
							task: "Set a.txt to 1.",
							worktree: true,
							apply: "preserve",
							intent: { write_roots: ["a.txt"] },
							cwd: fx.root,
						},
					],
				}),
		);
		strictEqual(result.kind, "ok", JSON.stringify(result));
		const subs = foldLedger(readAgentLedgerFiles("batch-select-deadline").entries).collectives.flatMap(
			(c) => c.board.submissions,
		);
		strictEqual(subs.length, 1);
		strictEqual(subs[0]?.check?.status, "skipped");
	} finally {
		await fx.cleanup();
	}
});

it("parallel worktree batch with select measures each member commit cleanly, records truthful retention, and applies layered sandbox settings", {
	timeout: 30_000,
}, async () => {
	const previousApiKey = process.env.OPENAI_API_KEY;
	process.env.OPENAI_API_KEY = "sk-test-must-be-scrubbed-by-layered-settings";
	const sandboxBackend = sandboxAvailability().backend;
	// Hold both merge-batch workers until both worktrees are cut from the same baseline commit.
	let mergeSpawned = 0;
	let releaseMergeWorkers = () => {};
	const mergeBarrier = new Promise<void>((resolve) => {
		releaseMergeWorkers = resolve;
	});
	const fx = await openScoredCompeteFixture({
		prefix: "pancode-batch-select-clean-",
		sandbox: sandboxBackend !== null ? "required" : "off",
		checkCommand: [process.execPath, "score.js"],
		files: {
			"a.txt": "0\n",
			"b.txt": "0\n",
			"score.js": [
				"const fs = require('node:fs');",
				...(sandboxBackend !== null
					? ["if (process.env.OPENAI_API_KEY) { process.stderr.write('secret env leaked\\n'); process.exit(2); }"]
					: []),
				"const a = Number(fs.readFileSync('a.txt', 'utf8').trim());",
				"const b = Number(fs.readFileSync('b.txt', 'utf8').trim());",
				"const leak = fs.existsSync('uncommitted-leak.txt') ? 100 : 0;",
				"process.stdout.write(JSON.stringify({ score: a + b + leak }));",
			].join("\n"),
			...(sandboxBackend !== null ? { ".pancode/settings.yaml": "safety:\n  sandbox: required\n" } : {}),
		},
		spawnWorker: (spec, options) => {
			const cwd = options?.cwd;
			ok(cwd);
			const isA = spec.task.includes("a.txt");
			const isPreserve = spec.task.includes("preserve-leak");
			const target = isA ? "a.txt" : "b.txt";
			writeFileSync(join(cwd, target), isPreserve ? "7\n" : isA ? "10\n" : "20\n");
			if (isPreserve) {
				writeFileSync(join(cwd, "uncommitted-leak.txt"), "leak\n");
			} else {
				mergeSpawned += 1;
				if (mergeSpawned === 2) releaseMergeWorkers();
			}
			return scriptedWorker({
				mutatedPaths: [target],
				ready: isPreserve ? Promise.resolve() : mergeBarrier,
				content: {
					completion: { state: "done", limitations: [], unverified: [] },
					mutatedPaths: [target],
					validations: [],
				},
			});
		},
	});
	try {
		const tool = fx.makeTool();
		const mergedResult = await withTelemetryContext(
			{ sessionId: "batch-select-merge", agent: { role: "main", id: "batch-select-merge" } },
			() =>
				tool.run({
					mode: "parallel",
					select: { check: "score", metric: "score", direction: "min" },
					tasks: [
						{ agent: "coder", task: "Set a.txt to 10.", worktree: true, intent: { write_roots: ["a.txt"] }, cwd: fx.root },
						{ agent: "coder", task: "Set b.txt to 20.", worktree: true, intent: { write_roots: ["b.txt"] }, cwd: fx.root },
					],
				}),
		);
		strictEqual(mergedResult.kind, "ok", JSON.stringify(mergedResult));
		strictEqual(readFileSync(join(fx.root, "a.txt"), "utf8"), "10\n");
		strictEqual(readFileSync(join(fx.root, "b.txt"), "utf8"), "20\n");
		const mergeSubs = foldLedger(readAgentLedgerFiles("batch-select-merge").entries).collectives.flatMap(
			(c) => c.board.submissions,
		);
		strictEqual(mergeSubs.length, 2);
		deepStrictEqual(
			mergeSubs.map((s) => s.check?.value).sort((x, y) => (x ?? 0) - (y ?? 0)),
			[10, 20],
		);
		deepStrictEqual(
			mergeSubs.map((s) => s.retention),
			["unreferenced", "unreferenced"],
		);

		const preservedResult = await withTelemetryContext(
			{ sessionId: "batch-select-preserve", agent: { role: "main", id: "batch-select-preserve" } },
			() =>
				tool.run({
					mode: "parallel",
					select: { check: "score", metric: "score", direction: "min" },
					tasks: [
						{
							agent: "coder",
							task: "Set a.txt to 7 (preserve-leak).",
							worktree: true,
							apply: "preserve",
							intent: { write_roots: ["a.txt"] },
							cwd: fx.root,
						},
					],
				}),
		);
		strictEqual(preservedResult.kind, "ok", JSON.stringify(preservedResult));
		const preserveSubs = foldLedger(readAgentLedgerFiles("batch-select-preserve").entries).collectives.flatMap(
			(c) => c.board.submissions,
		);
		strictEqual(preserveSubs.length, 1);
		strictEqual(preserveSubs[0]?.check?.value, 27);
		strictEqual(preserveSubs[0]?.retention, "branch");
	} finally {
		if (previousApiKey === undefined) delete process.env.OPENAI_API_KEY;
		else process.env.OPENAI_API_KEY = previousApiKey;
		await fx.cleanup();
	}
});

it("compete with team opens one peers collective per slot, assigns distinct member branches, and names slot and member in the verdict", {
	timeout: 30_000,
}, async () => {
	const observedByTag = new Map<string, { task: string; collective?: string }>();
	const fx = await openScoredCompeteFixture({
		prefix: "pancode-compete-team-",
		spawnWorker: (spec, options) => {
			const cwd = options?.cwd;
			ok(cwd);
			strictEqual(spec.agentId, "coder", "no judge run should spawn when team scores do not tie");
			const tag = memberTag(cwd);
			observedByTag.set(tag, {
				task: spec.task,
				...(spec.ledger?.collective !== undefined ? { collective: spec.ledger.collective } : {}),
			});
			writeFileSync(join(cwd, "value.txt"), `team-${tag}\n`);
			return scriptedWorker({
				mutatedPaths: ["value.txt"],
				content: {
					completion: { state: "done", limitations: [], unverified: [] },
					mutatedPaths: ["value.txt"],
					validations: [],
				},
			});
		},
	});
	try {
		const tool = fx.makeTool({
			stubScores: new Map([
				["1.1", 4],
				["1.2", 3],
				["2.1", 1],
				["2.2", 2],
			]),
		});
		const result = await withTelemetryContext(
			{ sessionId: "compete-team-s2", agent: { role: "main", id: "compete-team-s2" } },
			() =>
				tool.run({
					agent: "coder",
					task: "Write value.txt.",
					mode: "compete",
					candidates: 2,
					team: 2,
					select: { check: "score", metric: "score", direction: "min" },
					cwd: fx.root,
				}),
		);
		strictEqual(result.kind, "ok", JSON.stringify(result));
		strictEqual(readFileSync(join(fx.root, "value.txt"), "utf8"), "team-2.1\n");
		match(result.output, /candidate 2\.1 \(team 2, member 1\)/u);
		const allRuns = fx.bundle.contract.listRuns();
		strictEqual(allRuns.length, 4);
		strictEqual(allRuns.filter((run) => run.gate?.role === "judge").length, 0);
		for (const tag of ["1.1", "1.2", "2.1", "2.2"]) {
			match(observedByTag.get(tag)?.task ?? "", /best verified member/u);
		}
		const decision = readGateDecisionArtifacts().find(
			({ artifact }) => artifact.topology === "compete" && artifact.outcome === "winner",
		)?.artifact;
		ok(decision);
		strictEqual(decision.winner?.index, 2);
		strictEqual(decision.winner?.member, 1);
		strictEqual(decision.winner?.branch, `pancode/compete/${decision.group}/2.1`);
		const state = foldLedger(readAgentLedgerFiles("compete-team-s2").entries);
		const contest = state.collectives.find((c) => c.policy.form === "competitors");
		const peers = state.collectives.filter((c) => c.policy.form === "peers" && c.policy.root === decision.group);
		ok(contest);
		strictEqual(contest.policy.root, decision.group);
		strictEqual(peers.length, 2, "expected one peers collective per slot");
		strictEqual(observedByTag.get("1.1")?.collective, observedByTag.get("1.2")?.collective);
		strictEqual(observedByTag.get("2.1")?.collective, observedByTag.get("2.2")?.collective);
		ok(observedByTag.get("1.1")?.collective !== observedByTag.get("2.1")?.collective);
		const verdict = contest.verdicts.at(-1);
		ok(verdict);
		strictEqual(verdict.winner, "m2");
		strictEqual(verdict.winnerMember, 1);
		strictEqual(verdict.scores?.length, 4);
	} finally {
		await fx.cleanup();
	}
});

it("preserved team tie-break winner passes recovery on subsequent apply_winner", {
	timeout: 30_000,
}, async () => {
	const fx = await openScoredCompeteFixture({
		prefix: "pancode-compete-team-recover-",
		spawnWorker: (spec, options) => {
			const judge = spec.agentId !== "coder";
			if (!judge) {
				ok(options?.cwd);
				writeFileSync(join(options.cwd, "value.txt"), `team-${memberTag(options.cwd)}\n`);
			}
			return scriptedWorker({
				mutatedPaths: judge ? [] : ["value.txt"],
				content: judge
					? {
							winner: 2,
							checks: [{ name: "tieBreak", passed: true, evidence: "tied candidate 2 wins", cites: ["s2.diff"] }],
						}
					: { completion: { state: "done", limitations: [], unverified: [] }, mutatedPaths: ["value.txt"], validations: [] },
			});
		},
	});
	try {
		const tool = fx.makeTool({
			autonomy: "default",
			stubScores: new Map([
				["1.1", 2],
				["1.2", 1],
				["2.1", 1],
				["2.2", 3],
			]),
		});
		await withTelemetryContext(
			{ sessionId: "compete-team-recover", agent: { role: "main", id: "compete-team-recover" } },
			async () => {
				const competeResult = await tool.run(
					{
						agent: "coder",
						task: "Write value.txt.",
						mode: "compete",
						candidates: 2,
						team: 2,
						select: { check: "score", metric: "score", direction: "min" },
						cwd: fx.root,
					},
					{ approval: { requestId: "req-compete", requestedBy: "operator", actionClass: "dispatch" } },
				);
				strictEqual(competeResult.kind, "ok", JSON.stringify(competeResult));
				const winner = (
					competeResult.details?.compete as { winner?: { index: number; member?: number; branch: string; applied: boolean } }
				)?.winner;
				ok(winner);
				strictEqual(winner.index, 2);
				strictEqual(winner.member, 1);
				strictEqual(winner.applied, false);
				strictEqual(readFileSync(join(fx.root, "value.txt"), "utf8"), "base\n");
				const parsed = parseCompeteBranch(winner.branch);
				ok(parsed !== null);
				deepStrictEqual({ index: parsed.index, member: parsed.member }, { index: 2, member: 1 });
				strictEqual(parseCompeteBranch(`pancode/compete/${parsed.group}/2.0`), null);

				// Sibling member branch of the preserved winner slot must be refused by apply_winner.
				const siblingRefused = await tool.run(
					{ apply_winner: { branch: `pancode/compete/${parsed.group}/2.2`, cwd: fx.root } },
					{ approval: { requestId: "req-sibling", requestedBy: "operator", actionClass: "dispatch" } },
				);
				strictEqual(siblingRefused.kind, "error");

				// A follow-up apply_winner triggers recoverPendingGateEvidence before applying.
				const applied = await tool.run(
					{ apply_winner: { branch: winner.branch, cwd: fx.root } },
					{ approval: { requestId: "req-apply", requestedBy: "operator", actionClass: "dispatch" } },
				);
				strictEqual(applied.kind, "ok", JSON.stringify(applied));
				strictEqual(readFileSync(join(fx.root, "value.txt"), "utf8"), "team-2.1\n");
			},
		);
	} finally {
		await fx.cleanup();
	}
});

it("tie-break crash recovery resolves the judged member by its run branch and preserves only that winner", {
	timeout: 30_000,
}, async () => {
	// Tie slots 2 (2.1) and 3 (3.1) at score 1 so the judge sees them renumbered 1..2; picking 1 must resolve to slot 2.
	const fx = await openScoredCompeteFixture({
		prefix: "pancode-compete-tie-crash-",
		spawnWorker: (spec, options) => {
			const judge = spec.agentId !== "coder";
			if (!judge) {
				ok(options?.cwd);
				writeFileSync(join(options.cwd, "value.txt"), `team-${memberTag(options.cwd)}\n`);
			}
			return scriptedWorker({
				mutatedPaths: judge ? [] : ["value.txt"],
				content: judge
					? {
							winner: 1,
							checks: [{ name: "tieBreak", passed: true, evidence: "renumbered 1 (slot 2.1) wins", cites: ["s1.diff"] }],
						}
					: { completion: { state: "done", limitations: [], unverified: [] }, mutatedPaths: ["value.txt"], validations: [] },
			});
		},
	});
	const runByTag = new Map<string, string>();
	let recovered = false;
	let recoveryError: unknown = null;
	const wrappedDispatch: typeof fx.bundle.contract = {
		...fx.bundle.contract,
		async dispatch(request, observer, preparation) {
			const handle = await fx.bundle.contract.dispatch(request, observer, preparation);
			if (request.gate?.role === "candidate" && request.cwd) runByTag.set(memberTag(request.cwd), handle.runId);
			if (request.gate?.role !== "judge") return handle;
			const group = request.gate.group;
			return {
				...handle,
				finalPromise: handle.finalPromise.then(async () => {
					try {
						const pendingDir = join(gateDecisionsDirectory(), "pending");
						for (let attempt = 0; attempt < 200; attempt += 1) {
							if (existsSync(pendingDir) && readdirSync(pendingDir).some((name) => name.endsWith(".json"))) break;
							await new Promise((r) => setImmediate(r));
						}
						const pendingFiles = existsSync(pendingDir)
							? readdirSync(pendingDir).filter((name) => name.endsWith(".json"))
							: [];
						strictEqual(pendingFiles.length, 1, "expected one staged pending judge output");
						const pendingRecord = JSON.parse(readFileSync(join(pendingDir, pendingFiles[0] as string), "utf8")) as {
							subjects: Array<{ runId: string }>;
						};
						deepStrictEqual(
							pendingRecord.subjects.map((subject) => subject.runId),
							[runByTag.get("2.1"), runByTag.get("3.1")],
							"pending judge record must store only the tied subjects in 1..K order",
						);
						const ownership = loadCompeteGroup(fx.root, group);
						ok(ownership);
						const manifestPath = join(ownership.directory, ".pancode-compete-owner.json");
						const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { owner: Record<string, unknown> };
						manifest.owner = { ...manifest.owner, birthToken: "linux:1" };
						writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

						await recoverPendingGateEvidence({ dispatch: fx.bundle.contract, getAgentSpecs: () => fx.specs });

						const decision = readGateDecisionArtifacts(group).find(
							({ artifact }) => artifact.topology === "compete" && artifact.outcome === "winner",
						)?.artifact;
						ok(decision);
						deepStrictEqual(
							decision.subjects.map((subject) => subject.runId),
							[runByTag.get("2.1"), runByTag.get("3.1")],
						);
						strictEqual(decision.winner?.index, 2);
						strictEqual(decision.winner?.member, 1);
						strictEqual(decision.winner?.branch, `pancode/compete/${group}/2.1`);
						strictEqual(decision.winner?.subject.runId, runByTag.get("2.1"));
						const preserved = loadCompeteGroup(fx.root, group);
						ok(preserved);
						strictEqual(preserved.state, "winner-preserved");
						strictEqual(preserved.winnerIndex, 2);
						strictEqual(preserved.winnerMember, 1);
						strictEqual(
							git(fx.root, "branch", "--list", "--format=%(refname:short)", "pancode/compete/*"),
							`pancode/compete/${group}/2.1`,
						);
						recovered = true;
					} catch (err) {
						recoveryError = err;
					}
					throw new Error("simulated coordinator crash");
				}),
			};
		},
	};
	try {
		const tool = fx.makeTool({
			autonomy: "default",
			dispatch: wrappedDispatch,
			stubScores: new Map([
				["1.1", 5],
				["1.2", 4],
				["2.1", 1],
				["2.2", 3],
				["3.1", 1],
				["3.2", 4],
			]),
		});
		const crashed = await withTelemetryContext(
			{ sessionId: "compete-tie-crash", agent: { role: "main", id: "compete-tie-crash" } },
			() =>
				tool.run(
					{
						agent: "coder",
						task: "Write value.txt.",
						mode: "compete",
						candidates: 3,
						team: 2,
						select: { check: "score", metric: "score", direction: "min" },
						cwd: fx.root,
					},
					{ approval: { requestId: "req-tie-crash", requestedBy: "operator", actionClass: "dispatch" } },
				),
		);
		if (recoveryError !== null) throw recoveryError;
		strictEqual(crashed.kind, "error");
		strictEqual(recovered, true);
	} finally {
		await fx.cleanup();
	}
});

for (const trackedState of [false, true]) {
	it(`candidate finalization omits ${trackedState ? "tracked" : "untracked"} staged runtime state and preserves conflicting caller edits`, async (t) => {
		const env = await isolatePancodeEnv("pancode-compete-staging-");
		const root = join(env.dir, "project");
		mkdirSync(join(root, ".pancode"), { recursive: true });
		git(root, "init", "-q", "-b", "main");
		git(root, "config", "user.name", "Compete Contract");
		git(root, "config", "user.email", "compete@example.invalid");
		writeFileSync(join(root, ".gitignore"), ".pancode/worktrees/\n");
		writeFileSync(join(root, "tracked.txt"), "baseline\n");
		if (trackedState) {
			writeFileSync(join(root, ".pancode/codewiki.json"), "{}\n");
			writeFileSync(join(root, ".pancode/state.json"), "{}\n");
		}
		git(root, "add", "-A");
		git(root, "commit", "-qm", "baseline");
		writeFileSync(join(root, "tracked.txt"), "caller work\n");
		git(root, "add", "tracked.txt");
		writeFileSync(join(root, "tracked.txt"), "more caller work\n");
		const before = snapshot(root);
		const ownership = claimCompeteGroup(root, "staged-state");
		try {
			const candidate = createCandidateWorktree(ownership, 1, before.head);
			mkdirSync(join(candidate.path, ".pancode"), { recursive: true });
			for (const name of ["codewiki.json", "state.json"]) {
				writeFileSync(join(candidate.path, ".pancode", name), '{"version":1}\n');
			}
			git(candidate.path, "add", "-A");
			const staged = snapshot(candidate.path);
			strictEqual(commitCandidateWork(candidate, "generated only", []).committed, false);
			strictEqual(candidateDiffStat(root, candidate.branch), "no changes");
			strictEqual(git(candidate.path, "diff", "--cached", "--name-only"), "");
			strictEqual(git(candidate.path, "rev-parse", "HEAD"), before.head);
			writeFileSync(join(candidate.path, "tracked.txt"), "candidate work\n");
			git(candidate.path, "add", "-A");
			strictEqual(commitCandidateWork(candidate, "authored change", []).committed, true);
			const changed = git(root, "diff", "--name-only", `HEAD...${candidate.branch}`);
			strictEqual(changed, "tracked.txt");
			const merge = mergeWinnerBranch(root, candidate.branch);
			const after = snapshot(root);
			t.diagnostic(JSON.stringify({ before, staged, changed, merge, after }));
			strictEqual(merge.ok, false);
			deepStrictEqual(after, before);
			strictEqual(readFileSync(join(candidate.path, "tracked.txt"), "utf8"), "candidate work\n");
			strictEqual(readFileSync(join(root, "tracked.txt"), "utf8"), "more caller work\n");
		} finally {
			await cleanupCompeteGroup(markCompeteGroupCleanupReady(ownership));
			env.restore();
		}
	});
}

for (const phase of ["candidates", "judge"] as const) {
	for (const stopKind of ["timeout", "cancel"] as const) {
		it(`compete retains settled receipts after ${phase} ${stopKind}`, { timeout: 15_000 }, async () => {
			const env = await isolatePancodeEnv("pancode-compete-stop-");
			const root = join(env.dir, "project");
			mkdirSync(root);
			const previousCwd = process.cwd();
			process.chdir(root);
			git(root, "init", "-q", "-b", "main");
			git(root, "config", "user.name", "Compete Contract");
			git(root, "config", "user.email", "compete@example.invalid");
			writeFileSync(join(root, "tracked.txt"), "baseline\n");
			git(root, "add", "-A");
			git(root, "commit", "-qm", "baseline");
			const before = snapshot(root);
			const controller = new AbortController();
			const settings = structuredClone(DEFAULT_SETTINGS);
			settings.fleet.retry.maxRetries = 0;
			const context = dispatchStubContext({ settings });
			const specs = context.getContract("agents")?.listSpecs() ?? [];
			let blockedCount = 0;
			let abortCount = 0;
			const bundle = makeDispatchBundle(context, {
				spawnWorker: (spec) => {
					const judge = spec.agentId === "verifier";
					const blocked = phase === "judge" ? judge : !judge;
					let finish = () => {};
					const stopped = new Promise<void>((resolve) => {
						finish = resolve;
					});
					if (blocked) {
						blockedCount += 1;
						if (stopKind === "cancel" && blockedCount === (phase === "judge" ? 1 : 2)) {
							setImmediate(() => controller.abort());
						}
					}
					return {
						pid: null,
						promise: blocked
							? stopped.then(() => ({ exitCode: 1, signal: null }))
							: Promise.resolve({ exitCode: 0, signal: null }),
						heartbeatAt: { current: Date.now(), monotonic: performance.now() },
						abort() {
							abortCount += 1;
							finish();
						},
						events: (async function* () {
							if (blocked) {
								await stopped;
								return;
							}
							yield { type: "pancode_tool_finish", payload: { tool: "read", outcome: "ok" } };
							yield {
								type: "message_end",
								message: {
									role: "assistant",
									stopReason: "stop",
									content: JSON.stringify({
										findings: [{ claim: "The fixture contains baseline text.", path: "tracked.txt", line: 1 }],
										needsSplit: false,
										proposedSubtasks: [],
									}),
								},
							};
						})(),
					};
				},
			});
			await bundle.extension.start();
			try {
				const tool = createDispatchTool({
					dispatch: bundle.contract,
					getAgentSpecs: () => specs,
					getAutonomy: () => "yolo",
				});
				const result = await withTelemetryContext(
					{ sessionId: "compete-contract", agent: { role: "main", id: "compete-contract" } },
					() =>
						tool.run(
							{
								agent: "scout",
								task: "Explain tracked.txt with a grounded citation.",
								intent: { read_roots: ["tracked.txt"], write_roots: [], expected_outputs: [] },
								mode: "compete",
								candidates: 2,
								cwd: root,
								...(stopKind === "timeout" ? { timeout_ms: 4000 } : {}),
							},
							{ signal: controller.signal },
						),
				);
				strictEqual(result.kind, "error");
				if (result.kind !== "error") throw new Error("expected stopped compete");
				match(result.message, stopKind === "timeout" ? /timed out after 4000ms/u : /aborted/u);
				strictEqual(blockedCount, phase === "judge" ? 1 : 2);
				strictEqual(abortCount, blockedCount);
				const runs = bundle.contract.listRuns();
				strictEqual(runs.length, phase === "judge" ? 3 : 2);
				for (const run of runs) {
					ok(run);
					const receipt = readVerifiedRun(pancodeStateDir(), run.id);
					ok(receipt);
					const interrupted = phase === "candidates" || bundle.contract.getRun(receipt.row.runId)?.gate?.role === "judge";
					// A deadline is a bound, not an operator action: it seals timed_out (DESIGN 4.5, M8).
					const stoppedAs = stopKind === "timeout" ? "timed_out" : "canceled";
					strictEqual(receipt.settled.outcome, interrupted ? stoppedAs : "succeeded");
					if (interrupted)
						match(
							receipt.settled.outcomeDetail ?? "",
							// The call's timeout_ms and the run's wall clock are one deadline; either stop may name it.
							stopKind === "timeout" ? /timed out/u : /operator abort/u,
						);
					ok(result.message.includes(run.id), "stopped tool output must retain each terminal run identity");
				}
				strictEqual(result.details?.runCount, runs.length);
				deepStrictEqual((result.details?.terminalRunIds as string[]).slice().sort(), runs.map((run) => run.id).sort());
				strictEqual((result.details?.compete as { winner: unknown }).winner, null);
				strictEqual(readGateDecisionArtifacts().length, 0, "interruption must not invent a judge verdict");
				deepStrictEqual(snapshot(root), before);
				strictEqual(git(root, "worktree", "list", "--porcelain").split("worktree ").length - 1, 1);
				strictEqual(git(root, "branch", "--list", "pancode/compete/*"), "");
			} finally {
				await bundle.extension.stop?.();
				process.chdir(previousCwd);
				env.restore();
			}
		});
	}
}

it("compete admits --allow-tools dispatch,finish with delegated write and refuses read-only or undelegated write (209)", {
	timeout: 30_000,
}, async () => {
	const env = await isolatePancodeEnv("pancode-compete-allow-tools-");
	const root = join(env.dir, "project");
	mkdirSync(root);
	const previousCwd = process.cwd();
	process.chdir(root);
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.name", "Compete Contract");
	git(root, "config", "user.email", "compete@example.invalid");
	writeFileSync(join(root, "tracked.txt"), "baseline\n");
	git(root, "add", "-A");
	git(root, "commit", "-qm", "baseline");
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.fleet.retry.maxRetries = 0;
	settings.connections = [{ id: "only-route", runtime: "openai", defaultModel: "fixture-model" }];
	settings.fleet.default = { connection: "only-route", model: "fixture-model", thinkingLevel: "off" };
	settings.fleet.profiles = {};
	const context = dispatchStubContext({ settings });
	const specs = context.getContract("agents")?.listSpecs() ?? [];
	const bundle = makeDispatchBundle(context, {
		spawnWorker: (spec, options) => {
			const judge = spec.agentId === "verifier";
			if (!judge && options?.cwd) writeFileSync(join(options.cwd, "tracked.txt"), "candidate work\n");
			const reply = judge
				? { winner: 1, checks: [{ name: "fixture", passed: true, evidence: "updated", cites: ["s1.diff"] }] }
				: {
						mutatedPaths: ["tracked.txt"],
						validations: [],
						commitMessage: "update",
						summary: "ok",
						completion: { state: "done", limitations: [], unverified: [] },
					};
			return {
				pid: null,
				promise: Promise.resolve({ exitCode: 0, signal: null }),
				heartbeatAt: { current: Date.now(), monotonic: performance.now() },
				abort() {},
				events: (async function* () {
					if (!judge) {
						yield { type: "tool_execution_start", toolCallId: "w1", toolName: "write", args: { path: "tracked.txt" } };
						yield { type: "tool_execution_end", toolCallId: "w1", toolName: "write", isError: false };
					}
					yield {
						type: "pancode_tool_finish",
						payload: { tool: judge ? ToolNames.Read : "write", outcome: "ok", durationMs: 1 },
					};
					yield { type: "message_end", message: { role: "assistant", stopReason: "stop", content: JSON.stringify(reply) } };
				})(),
			};
		},
	});
	await bundle.extension.start();
	try {
		const tool = createDispatchTool({ dispatch: bundle.contract, getAgentSpecs: () => specs, getAutonomy: () => "yolo" });
		const runWith = (turnConstraints: Parameters<typeof tool.run>[1]) =>
			withTelemetryContext({ sessionId: "compete-209", agent: { role: "main", id: "compete-209" } }, () =>
				tool.run(
					{
						agent: "coder",
						task: "Update tracked.txt",
						intent: { read_roots: ["tracked.txt"], write_roots: ["tracked.txt"], expected_outputs: ["tracked.txt"] },
						mode: "compete",
						candidates: 2,
						cwd: root,
					},
					turnConstraints,
				),
			);
		const noWrite = await runWith({
			turnConstraints: { allowedTools: ["dispatch", "finish"], delegatedTools: ["read"] },
		});
		strictEqual(noWrite.kind, "error");
		if (noWrite.kind === "error") match(noWrite.message, /--delegate-tools/u);

		const readOnly = await runWith({ turnConstraints: { readOnly: true } });
		strictEqual(readOnly.kind, "error");
		if (readOnly.kind === "error") match(readOnly.message, /read-only/u);

		const okResult = await runWith({ turnConstraints: { allowedTools: ["dispatch", "finish"], delegatedTools: ["*"] } });
		strictEqual(okResult.kind, "ok", okResult.kind === "error" ? okResult.message : "");
		strictEqual(readFileSync(join(root, "tracked.txt"), "utf8"), "candidate work\n");
	} finally {
		await bundle.extension.stop?.();
		process.chdir(previousCwd);
		env.restore();
	}
});

it("host dispatch discard archives winner-preserved compete group tips and refuses active group (78)", async () => {
	const env = await isolatePancodeEnv("pancode-compete-discard-78-");
	const root = join(env.dir, "project");
	mkdirSync(root);
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.name", "Compete Discard");
	git(root, "config", "user.email", "compete@example.invalid");
	writeFileSync(join(root, "tracked.txt"), "baseline\n");
	git(root, "add", "-A");
	git(root, "commit", "-qm", "baseline");

	const base = git(root, "rev-parse", "HEAD");
	const active = claimCompeteGroup(root, "compete-active78");
	createCandidateWorktree(active, 1, base);

	const preserved = claimCompeteGroup(root, "compete-kept78");
	const c1 = createCandidateWorktree(preserved, 1, base);
	const c2 = createCandidateWorktree(preserved, 2, base);
	for (const [idx, candidate] of [c1, c2].entries()) {
		writeFileSync(join(candidate.path, "tracked.txt"), `cand-${idx + 1}\n`);
		git(candidate.path, "add", "tracked.txt");
		git(candidate.path, "commit", "-qm", `cand ${idx + 1}`);
	}
	markCompeteGroupWinnerPreserved(preserved, 1);

	let asked = 0;
	const bundle = makeDispatchBundle(dispatchStubContext(), {
		operatorAsk: {
			available: () => true,
			ask: async () => {
				asked += 1;
				return { answers: [{ question: "q", answer: "Delete", options: ["Delete"] }] };
			},
		},
	});
	await bundle.extension.start();
	try {
		const fn = bundle.contract.discardKeptTasks;
		ok(fn);
		// Active group with live coordinator is refused before any card.
		const refusedActive = await fn({ refs: [active.group], cwd: root });
		strictEqual(refusedActive.outcome, "refused");
		match(refusedActive.detail, /live coordinator/u);
		strictEqual(asked, 0);

		// Winner-preserved group archives both candidate tips under refs/pancode/compete/* and removes branches/worktrees.
		const discarded = await fn({ refs: [preserved.group], cwd: root });
		strictEqual(discarded.outcome, "discarded", discarded.detail);
		strictEqual(asked, 1);
		strictEqual(git(root, "branch", "--list", `pancode/compete/${preserved.group}/*`), "");
		const archivedRefs = git(root, "for-each-ref", "--format=%(refname)", "refs/pancode/compete/")
			.split("\n")
			.filter(Boolean);
		strictEqual(archivedRefs.length, 2, `expected 2 archived refs, got ${archivedRefs.join(",")}`);
		const archivedContents = archivedRefs.map((ref) => git(root, "show", `${ref}:tracked.txt`)).sort();
		deepStrictEqual(archivedContents, ["cand-1", "cand-2"]);

		// Must-fix #1 (78 r3): if an existing archive ref does not contain the branch tip, refuse before branch -D.
		const stale = claimCompeteGroup(root, "compete-stale78");
		const sc1 = createCandidateWorktree(stale, 1, base);
		writeFileSync(join(sc1.path, "tracked.txt"), "initial\n");
		git(sc1.path, "add", "tracked.txt");
		git(sc1.path, "commit", "-qm", "initial");
		markCompeteGroupWinnerPreserved(stale, 1);
		const staleRef = workspaceCheckpointRef("compete", `${stale.group}:1`);
		git(root, "update-ref", staleRef, git(sc1.path, "rev-parse", "HEAD"), "");
		writeFileSync(join(sc1.path, "tracked.txt"), "op work\n");
		git(sc1.path, "add", "tracked.txt");
		git(sc1.path, "commit", "-qm", "op work");
		const opTip = git(sc1.path, "rev-parse", "HEAD");
		await rejects(
			() => cleanupCompeteGroup(stale),
			/archive ref refs\/pancode\/compete\/.*does not contain pancode\/compete\/compete-stale78\/1/u,
		);
		strictEqual(git(root, "rev-parse", sc1.branch), opTip);
	} finally {
		await bundle.extension.stop?.();
		env.restore();
	}
});
