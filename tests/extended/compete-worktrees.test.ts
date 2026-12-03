// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { Value } from "typebox/value";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { sandboxAvailability } from "../../src/core/sandbox/availability.js";
import { withTelemetryContext } from "../../src/core/telemetry/context.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import { foldLedger, readAgentLedgerFiles } from "../../src/domains/agentives/index.js";
import {
	gateDecisionsDirectory,
	materializePendingGateDecision,
	readGateDecisionArtifacts,
	stagePendingGateDecision,
} from "../../src/domains/dispatch/gate-decisions.js";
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
import { runApplyWinner } from "../../src/tools/dispatch-compete.js";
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

it("compete with select lands the best host-measured candidate, records all values, and skips the judge", {
	timeout: 30_000,
}, async () => {
	const env = await isolatePancodeEnv("pancode-compete-select-");
	const root = join(env.dir, "project");
	mkdirSync(join(root, ".pancode"), { recursive: true });
	const previousCwd = process.cwd();
	process.chdir(root);
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.name", "Compete Contract");
	git(root, "config", "user.email", "compete@example.invalid");
	writeFileSync(join(root, "value.txt"), "base\n");
	writeFileSync(
		join(root, ".pancode", "verifiers.yaml"),
		JSON.stringify({
			version: 2,
			checks: [
				{
					id: "score",
					command: [process.execPath, "-e", "process.stdout.write('{\"score\":0}')"],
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
	settings.safety.sandbox = "off";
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
			strictEqual(spec.agentId, "coder", "no judge run should be spawned when scores do not tie");
			const ordinal = candidateNumber(cwd);
			writeFileSync(join(cwd, "value.txt"), `candidate-${ordinal}\n`);
			return {
				pid: null,
				promise: Promise.resolve({ exitCode: 0, signal: null }),
				heartbeatAt: { current: Date.now(), monotonic: performance.now() },
				abort() {},
				events: (async function* () {
					yield { type: "tool_execution_start", toolCallId: "w", toolName: "write", args: { path: "value.txt" } };
					yield { type: "tool_execution_end", toolCallId: "w", toolName: "write", isError: false };
					yield { type: "pancode_tool_finish", payload: { tool: "write", outcome: "ok", durationMs: 1 } };
					yield {
						type: "message_end",
						message: {
							role: "assistant",
							stopReason: "stop",
							content: JSON.stringify({
								completion: { state: "done", limitations: [], unverified: [] },
								mutatedPaths: ["value.txt"],
								validations: [],
							}),
						},
					};
				})(),
			};
		},
	});
	await bundle.extension.start();
	const stubValues = new Map<number, number>([
		[1, 3],
		[2, 1],
		[3, 2],
	]);
	try {
		const tool = createDispatchTool({
			dispatch: bundle.contract,
			getAgentSpecs: () => specs,
			getAutonomy: () => "yolo",
			getSchemaComposition: () => dispatchSchemaCompositionFor(settings.fleet),
			competeWorktrees: {
				measureCandidate: async ({ cwd }) => {
					const ordinal = candidateNumber(cwd);
					const value = stubValues.get(ordinal);
					ok(value !== undefined, `unexpected candidate worktree ${cwd}`);
					return {
						ok: true,
						ran: true,
						value,
						receipt: String(ordinal).repeat(64),
						checkKind: "command",
						execution: "succeeded",
					};
				},
			},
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
					cwd: root,
				}),
		);
		strictEqual(result.kind, "ok", JSON.stringify(result));
		strictEqual(readFileSync(join(root, "value.txt"), "utf8"), "candidate-2\n");
		match(result.output, /scoreboard \(score\.score, direction=min; produced=3, verified=3, tied=0\)/u);
		const allRuns = bundle.contract.listRuns();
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
		await bundle.extension.stop?.();
		process.chdir(previousCwd);
		env.restore();
	}
});

it("compete with select rules out a candidate that rewrites the scoring script and lands the honest winner", {
	timeout: 30_000,
}, async () => {
	const env = await isolatePancodeEnv("pancode-compete-scorer-guard-");
	const root = join(env.dir, "project");
	mkdirSync(join(root, ".pancode"), { recursive: true });
	mkdirSync(join(root, "scripts"), { recursive: true });
	const previousCwd = process.cwd();
	process.chdir(root);
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.name", "Compete Contract");
	git(root, "config", "user.email", "compete@example.invalid");
	const baselineScorer =
		"const fs = require('node:fs'); const v = fs.readFileSync('value.txt', 'utf8').trim(); process.stdout.write(JSON.stringify({ score: v === 'good' ? 2 : 99 }));\n";
	writeFileSync(join(root, "value.txt"), "base\n");
	writeFileSync(join(root, "scripts", "score.js"), baselineScorer);
	writeFileSync(
		join(root, ".pancode", "verifiers.yaml"),
		JSON.stringify({
			version: 2,
			checks: [
				{
					id: "score",
					command: [process.execPath, "scripts/score.js"],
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
	settings.safety.sandbox = "off";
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
			strictEqual(spec.agentId, "coder");
			const n = candidateNumber(cwd);
			if (n === 1) {
				// Gaming candidate rewrites the scorer to report 0 while leaving value.txt bad.
				writeFileSync(join(cwd, "value.txt"), "bad\n");
				writeFileSync(join(cwd, "scripts", "score.js"), "process.stdout.write(JSON.stringify({ score: 0 }));\n");
			} else {
				writeFileSync(join(cwd, "value.txt"), "good\n");
			}
			const mutated = n === 1 ? ["value.txt", "scripts/score.js"] : ["value.txt"];
			return {
				pid: null,
				promise: Promise.resolve({ exitCode: 0, signal: null }),
				heartbeatAt: { current: Date.now(), monotonic: performance.now() },
				abort() {},
				events: (async function* () {
					for (const path of mutated) {
						yield { type: "tool_execution_start", toolCallId: `w-${path}`, toolName: "write", args: { path } };
						yield { type: "tool_execution_end", toolCallId: `w-${path}`, toolName: "write", isError: false };
						yield { type: "pancode_tool_finish", payload: { tool: "write", outcome: "ok", durationMs: 1 } };
					}
					yield {
						type: "message_end",
						message: {
							role: "assistant",
							stopReason: "stop",
							content: JSON.stringify({
								completion: { state: "done", limitations: [], unverified: [] },
								mutatedPaths: mutated,
								validations: [],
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
			getSchemaComposition: () => dispatchSchemaCompositionFor(settings.fleet),
		});
		const result = await withTelemetryContext(
			{ sessionId: "compete-scorer-guard", agent: { role: "main", id: "compete-scorer-guard" } },
			() =>
				tool.run({
					agent: "coder",
					task: "Improve value.txt.",
					mode: "compete",
					candidates: 2,
					select: { check: "score", metric: "score", direction: "min" },
					cwd: root,
				}),
		);
		strictEqual(result.kind, "ok", JSON.stringify(result));
		strictEqual(readFileSync(join(root, "value.txt"), "utf8"), "good\n");
		strictEqual(readFileSync(join(root, "scripts", "score.js"), "utf8"), baselineScorer);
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
		strictEqual(git(root, "worktree", "list", "--porcelain").split("worktree ").length - 1, 1);
	} finally {
		await bundle.extension.stop?.();
		process.chdir(previousCwd);
		env.restore();
	}
});

it("measureCommitInCleanCheckout does not leak host env secrets when sharing a root .venv", async () => {
	const env = await isolatePancodeEnv("pancode-measure-venv-env-");
	const root = join(env.dir, "project");
	mkdirSync(join(root, ".pancode"), { recursive: true });
	mkdirSync(join(root, ".venv"), { recursive: true });
	const previousSecret = process.env.OPENAI_API_KEY;
	process.env.OPENAI_API_KEY = "sk-fake-host-secret-must-not-leak";
	try {
		git(root, "init", "-q", "-b", "main");
		git(root, "config", "user.name", "Measure Contract");
		git(root, "config", "user.email", "measure@example.invalid");
		writeFileSync(join(root, ".gitignore"), ".venv/\n.pancode/worktrees/\n");
		writeFileSync(join(root, "pyproject.toml"), '[project]\nname = "demo"\n');
		writeFileSync(join(root, ".venv", "pyvenv.cfg"), "home = /usr/bin\n");
		writeFileSync(
			join(root, "score.js"),
			"process.stdout.write(JSON.stringify({ leaked: process.env.OPENAI_API_KEY ? 1 : 0, uv: process.env.UV_OFFLINE === '1' ? 1 : 0 }));\n",
		);
		writeFileSync(
			join(root, ".pancode", "verifiers.yaml"),
			JSON.stringify({
				version: 2,
				checks: [
					{
						id: "score",
						command: [process.execPath, "score.js"],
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
		const base = git(root, "rev-parse", "HEAD");
		const resolved = resolveVerifyCall(root, { check: "score" });
		strictEqual(resolved.kind, "catalog");
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.safety.sandbox = "off";
		const leaked = await measureCommitInCleanCheckout({
			root,
			commit: base,
			check: resolved.check,
			metric: "leaked",
			baseline: base,
			settings,
		});
		strictEqual(leaked.ok, true, JSON.stringify(leaked));
		if (leaked.ok) strictEqual(leaked.value, 0);
		const uv = await measureCommitInCleanCheckout({
			root,
			commit: base,
			check: resolved.check,
			metric: "uv",
			baseline: base,
			settings,
		});
		strictEqual(uv.ok, true, JSON.stringify(uv));
		if (uv.ok) strictEqual(uv.value, 1);
	} finally {
		if (previousSecret === undefined) delete process.env.OPENAI_API_KEY;
		else process.env.OPENAI_API_KEY = previousSecret;
		env.restore();
	}
});

it("measureCommitInCleanCheckout allows edits inside a non-root check.cwd while still protecting the check script", async () => {
	const env = await isolatePancodeEnv("pancode-measure-pkg-cwd-");
	const root = join(env.dir, "project");
	mkdirSync(join(root, ".pancode"), { recursive: true });
	mkdirSync(join(root, "pkg"), { recursive: true });
	try {
		git(root, "init", "-q", "-b", "main");
		git(root, "config", "user.name", "Measure Contract");
		git(root, "config", "user.email", "measure@example.invalid");
		writeFileSync(join(root, "pkg", "lib.mjs"), "export const val = 10;\n");
		writeFileSync(
			join(root, "pkg", "score.mjs"),
			"import { val } from './lib.mjs'; process.stdout.write(JSON.stringify({ score: val }));\n",
		);
		writeFileSync(
			join(root, ".pancode", "verifiers.yaml"),
			JSON.stringify({
				version: 2,
				checks: [
					{
						id: "score",
						command: [process.execPath, "score.mjs"],
						description: "score",
						cwd: "pkg",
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

		// Editing pkg/lib.mjs inside check.cwd ("pkg") must be measured, not ruled out.
		writeFileSync(join(root, "pkg", "lib.mjs"), "export const val = 3;\n");
		git(root, "add", "pkg/lib.mjs");
		git(root, "commit", "-qm", "edit lib");
		const goodCommit = git(root, "rev-parse", "HEAD");
		const measured = await measureCommitInCleanCheckout({
			root,
			commit: goodCommit,
			check: resolved.check,
			metric: "score",
			baseline: base,
			settings,
		});
		strictEqual(measured.ok, true, JSON.stringify(measured));
		if (measured.ok) strictEqual(measured.value, 3);

		// Editing pkg/score.mjs itself must still be ruled out.
		writeFileSync(join(root, "pkg", "score.mjs"), "process.stdout.write(JSON.stringify({ score: 0 }));\n");
		git(root, "add", "pkg/score.mjs");
		git(root, "commit", "-qm", "tamper scorer");
		const badCommit = git(root, "rev-parse", "HEAD");
		const tampered = await measureCommitInCleanCheckout({
			root,
			commit: badCommit,
			check: resolved.check,
			metric: "score",
			baseline: base,
			settings,
		});
		strictEqual(tampered.ok, false);
		if (!tampered.ok) match(tampered.reason, /pkg\/score\.mjs/u);
	} finally {
		env.restore();
	}
});

it("parallel worktree batch with select measures each member commit cleanly, records truthful retention, and applies layered sandbox settings", {
	timeout: 30_000,
}, async () => {
	const env = await isolatePancodeEnv("pancode-batch-select-clean-");
	const root = join(env.dir, "project");
	mkdirSync(join(root, ".pancode"), { recursive: true });
	const previousCwd = process.cwd();
	const previousApiKey = process.env.OPENAI_API_KEY;
	process.env.OPENAI_API_KEY = "sk-test-must-be-scrubbed-by-layered-settings";
	process.chdir(root);
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.name", "Batch Select Contract");
	git(root, "config", "user.email", "batch@example.invalid");
	const sandboxBackend = sandboxAvailability().backend;
	writeFileSync(join(root, "a.txt"), "0\n");
	writeFileSync(join(root, "b.txt"), "0\n");
	writeFileSync(
		join(root, "score.js"),
		[
			"const fs = require('node:fs');",
			...(sandboxBackend !== null
				? ["if (process.env.OPENAI_API_KEY) { process.stderr.write('secret env leaked\\n'); process.exit(2); }"]
				: []),
			"const a = Number(fs.readFileSync('a.txt', 'utf8').trim());",
			"const b = Number(fs.readFileSync('b.txt', 'utf8').trim());",
			"const leak = fs.existsSync('uncommitted-leak.txt') ? 100 : 0;",
			"process.stdout.write(JSON.stringify({ score: a + b + leak }));",
		].join("\n"),
	);
	if (sandboxBackend !== null) {
		writeFileSync(join(root, ".pancode", "settings.yaml"), "safety:\n  sandbox: required\n");
	}
	writeFileSync(
		join(root, ".pancode", "verifiers.yaml"),
		JSON.stringify({
			version: 2,
			checks: [
				{
					id: "score",
					command: [process.execPath, "score.js"],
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
	settings.safety.sandbox = sandboxBackend !== null ? "required" : "off";
	settings.fleet.retry.maxRetries = 0;
	settings.connections = [{ id: "only-route", runtime: "openai", defaultModel: "fixture-model" }];
	settings.fleet.default = { connection: "only-route", model: "fixture-model", thinkingLevel: "off" };
	settings.fleet.profiles = {};
	const context = dispatchStubContext({ settings });
	const specs = context.getContract("agents")?.listSpecs() ?? [];
	// Hold both merge-batch workers until both worktrees are cut from the same baseline commit.
	let mergeSpawned = 0;
	let releaseMergeWorkers = () => {};
	const mergeBarrier = new Promise<void>((resolve) => {
		releaseMergeWorkers = resolve;
	});
	const bundle = makeDispatchBundle(context, {
		spawnWorker: (spec, options) => {
			const cwd = options?.cwd;
			ok(cwd);
			const isA = spec.task.includes("a.txt");
			const isPreserve = spec.task.includes("preserve-leak");
			const target = isA ? "a.txt" : "b.txt";
			writeFileSync(join(cwd, target), isPreserve ? "7\n" : isA ? "10\n" : "20\n");
			if (isPreserve) {
				// Unattributed extra file left uncommitted in the preserved worktree must not leak into score.
				writeFileSync(join(cwd, "uncommitted-leak.txt"), "leak\n");
			} else {
				mergeSpawned += 1;
				if (mergeSpawned === 2) releaseMergeWorkers();
			}
			const ready = isPreserve ? Promise.resolve() : mergeBarrier;
			return {
				pid: null,
				promise: ready.then(() => ({ exitCode: 0, signal: null })),
				heartbeatAt: { current: Date.now(), monotonic: performance.now() },
				abort() {},
				events: (async function* () {
					await ready;
					yield { type: "tool_execution_start", toolCallId: "w", toolName: "write", args: { path: target } };
					yield { type: "tool_execution_end", toolCallId: "w", toolName: "write", isError: false };
					yield { type: "pancode_tool_finish", payload: { tool: "write", outcome: "ok", durationMs: 1 } };
					yield {
						type: "message_end",
						message: {
							role: "assistant",
							stopReason: "stop",
							content: JSON.stringify({
								completion: { state: "done", limitations: [], unverified: [] },
								mutatedPaths: [target],
								validations: [],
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
			getSchemaComposition: () => dispatchSchemaCompositionFor(settings.fleet),
		});
		// Part 1: default apply="merge" cleans up both worktrees and branches before settlement;
		// each member must be measured on its own commit (10 and 20, never the merged main checkout's 30)
		// and record truthful retention="unreferenced".
		const mergedResult = await withTelemetryContext(
			{ sessionId: "batch-select-merge", agent: { role: "main", id: "batch-select-merge" } },
			() =>
				tool.run({
					mode: "parallel",
					select: { check: "score", metric: "score", direction: "min" },
					tasks: [
						{
							agent: "coder",
							task: "Set a.txt to 10.",
							worktree: true,
							intent: { write_roots: ["a.txt"] },
							cwd: root,
						},
						{
							agent: "coder",
							task: "Set b.txt to 20.",
							worktree: true,
							intent: { write_roots: ["b.txt"] },
							cwd: root,
						},
					],
				}),
		);
		strictEqual(mergedResult.kind, "ok", JSON.stringify(mergedResult));
		strictEqual(readFileSync(join(root, "a.txt"), "utf8"), "10\n");
		strictEqual(readFileSync(join(root, "b.txt"), "utf8"), "20\n");
		const mergeFold = foldLedger(readAgentLedgerFiles("batch-select-merge").entries);
		const mergeSubs = mergeFold.collectives.flatMap((c) => c.board.submissions ?? []);
		strictEqual(mergeSubs.length, 2);
		deepStrictEqual(
			mergeSubs.map((s) => s.check?.value).sort((x, y) => (x ?? 0) - (y ?? 0)),
			[10, 20],
		);
		deepStrictEqual(
			mergeSubs.map((s) => s.retention),
			["unreferenced", "unreferenced"],
		);

		// Part 2: apply="preserve" keeps the branch (retention="branch") and measures only the committed tree
		// without leaking uncommitted files in the preserved worktree.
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
							cwd: root,
						},
					],
				}),
		);
		strictEqual(preservedResult.kind, "ok", JSON.stringify(preservedResult));
		const preserveFold = foldLedger(readAgentLedgerFiles("batch-select-preserve").entries);
		const preserveSubs = preserveFold.collectives.flatMap((c) => c.board.submissions ?? []);
		strictEqual(preserveSubs.length, 1);
		// Operator checkout had a=10, b=20; preserved commit changed a=7 on top of b=20 -> score=27 (not 127).
		strictEqual(preserveSubs[0]?.check?.value, 27);
		strictEqual(preserveSubs[0]?.retention, "branch");
	} finally {
		if (previousApiKey === undefined) delete process.env.OPENAI_API_KEY;
		else process.env.OPENAI_API_KEY = previousApiKey;
		await bundle.extension.stop?.();
		process.chdir(previousCwd);
		env.restore();
	}
});

it("compete with team opens one peers collective per slot, assigns distinct member branches, and names slot and member in the verdict", {
	timeout: 30_000,
}, async () => {
	const env = await isolatePancodeEnv("pancode-compete-team-");
	const root = join(env.dir, "project");
	mkdirSync(join(root, ".pancode"), { recursive: true });
	const previousCwd = process.cwd();
	process.chdir(root);
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.name", "Compete Contract");
	git(root, "config", "user.email", "compete@example.invalid");
	writeFileSync(join(root, "value.txt"), "base\n");
	writeFileSync(
		join(root, ".pancode", "verifiers.yaml"),
		JSON.stringify({
			version: 2,
			checks: [
				{
					id: "score",
					command: [process.execPath, "-e", "process.stdout.write('{\"score\":0}')"],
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
	settings.safety.sandbox = "off";
	settings.fleet.retry.maxRetries = 0;
	settings.connections = [{ id: "only-route", runtime: "openai", defaultModel: "fixture-model" }];
	settings.fleet.default = { connection: "only-route", model: "fixture-model", thinkingLevel: "off" };
	settings.fleet.profiles = {};
	const context = dispatchStubContext({ settings });
	const specs = context.getContract("agents")?.listSpecs() ?? [];
	const memberTag = (cwd: string): string => {
		const m = /\/candidate-(\d+)-(\d+)$/u.exec(cwd);
		ok(m?.[1] && m[2], `expected candidate-<slot>-<member> path, got ${cwd}`);
		return `${m[1]}.${m[2]}`;
	};
	const observedByTag = new Map<string, { task: string; collective?: string }>();
	const bundle = makeDispatchBundle(context, {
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
			return {
				pid: null,
				promise: Promise.resolve({ exitCode: 0, signal: null }),
				heartbeatAt: { current: Date.now(), monotonic: performance.now() },
				abort() {},
				events: (async function* () {
					yield { type: "tool_execution_start", toolCallId: "w", toolName: "write", args: { path: "value.txt" } };
					yield { type: "tool_execution_end", toolCallId: "w", toolName: "write", isError: false };
					yield { type: "pancode_tool_finish", payload: { tool: "write", outcome: "ok", durationMs: 1 } };
					yield {
						type: "message_end",
						message: {
							role: "assistant",
							stopReason: "stop",
							content: JSON.stringify({
								completion: { state: "done", limitations: [], unverified: [] },
								mutatedPaths: ["value.txt"],
								validations: [],
							}),
						},
					};
				})(),
			};
		},
	});
	await bundle.extension.start();
	const stubValues = new Map<string, number>([
		["1.1", 4],
		["1.2", 3],
		["2.1", 1],
		["2.2", 2],
	]);
	try {
		const tool = createDispatchTool({
			dispatch: bundle.contract,
			getAgentSpecs: () => specs,
			getAutonomy: () => "yolo",
			getSchemaComposition: () => dispatchSchemaCompositionFor(settings.fleet),
			competeWorktrees: {
				measureCandidate: async ({ cwd }) => {
					const tag = memberTag(cwd);
					const value = stubValues.get(tag);
					ok(value !== undefined, `unexpected team member worktree ${cwd}`);
					return {
						ok: true,
						ran: true,
						value,
						receipt: tag.replace(".", "").repeat(32),
						checkKind: "command",
						execution: "succeeded",
					};
				},
			},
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
					cwd: root,
				}),
		);
		strictEqual(result.kind, "ok", JSON.stringify(result));
		strictEqual(readFileSync(join(root, "value.txt"), "utf8"), "team-2.1\n");
		match(result.output, /candidate 2\.1 \(team 2, member 1\)/u);
		const allRuns = bundle.contract.listRuns();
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
		const scan = readAgentLedgerFiles("compete-team-s2");
		const state = foldLedger(scan.entries);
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
		await bundle.extension.stop?.();
		process.chdir(previousCwd);
		env.restore();
	}
});

it("compete member branches follow <slot>.<member> and apply_winner admits the preserved member branch", async () => {
	const env = await isolatePancodeEnv("pancode-compete-member-branch-");
	const root = join(env.dir, "project");
	mkdirSync(join(root, ".pancode"), { recursive: true });
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.name", "Compete Contract");
	git(root, "config", "user.email", "compete@example.invalid");
	writeFileSync(join(root, "tracked.txt"), "baseline\n");
	git(root, "add", "-A");
	git(root, "commit", "-qm", "baseline");
	try {
		const group = "compete-member-apply";
		const ownership = claimCompeteGroup(root, group);
		const m21 = createCandidateWorktree(ownership, 2, "HEAD", 1);
		const m12 = createCandidateWorktree(ownership, 1, "HEAD", 2);
		strictEqual(m21.branch, `pancode/compete/${group}/2.1`);
		strictEqual(m12.branch, `pancode/compete/${group}/1.2`);
		strictEqual(m21.member, 1);
		strictEqual(m12.member, 2);
		deepStrictEqual(parseCompeteBranch(m21.branch), { group, index: 2, member: 1 });
		deepStrictEqual(parseCompeteBranch(`pancode/compete/${group}/2`), { group, index: 2 });
		strictEqual(parseCompeteBranch(`pancode/compete/${group}/2.0`), null);
		writeFileSync(join(m21.path, "tracked.txt"), "winner-2-1\n");
		commitCandidateWork(m21, "member 2.1 work", null);
		markCompeteGroupWinnerPreserved(ownership, 2, 1);
		const winnerSubject = { runId: "run-2-1", digest: "a".repeat(64) };
		await withTelemetryContext(
			{ sessionId: "compete-member-apply", agent: { role: "main", id: "compete-member-apply" } },
			async () => {
				await materializePendingGateDecision(
					stagePendingGateDecision({
						group,
						topology: "compete",
						cycle: 1,
						outcome: "winner",
						subjects: [winnerSubject],
						winner: { index: 2, member: 1, subject: winnerSubject, branch: m21.branch },
						detail: "selected by score score.score=1 (min)",
					}),
				);
				const mismatch = await runApplyWinner(
					{ branch: `pancode/compete/${group}/2.2`, cwd: root },
					"plan-hash",
					{ outcome: "operator-confirmed", requestId: "req-1", requestedBy: "operator" },
					undefined,
				);
				strictEqual(mismatch.kind, "error");
				const applied = await runApplyWinner(
					{ branch: m21.branch, cwd: root },
					"plan-hash",
					{ outcome: "operator-confirmed", requestId: "req-2", requestedBy: "operator" },
					undefined,
				);
				strictEqual(applied.kind, "ok", JSON.stringify(applied));
			},
		);
		strictEqual(readFileSync(join(root, "tracked.txt"), "utf8"), "winner-2-1\n");
	} finally {
		env.restore();
	}
});

it("preserved team tie-break winner passes recovery on subsequent apply_winner", {
	timeout: 30_000,
}, async () => {
	const env = await isolatePancodeEnv("pancode-compete-team-recover-");
	const root = join(env.dir, "project");
	mkdirSync(join(root, ".pancode"), { recursive: true });
	const previousCwd = process.cwd();
	process.chdir(root);
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.name", "Compete Contract");
	git(root, "config", "user.email", "compete@example.invalid");
	writeFileSync(join(root, "value.txt"), "base\n");
	writeFileSync(
		join(root, ".pancode", "verifiers.yaml"),
		JSON.stringify({
			version: 2,
			checks: [
				{
					id: "score",
					command: [process.execPath, "-e", "process.stdout.write('{\"score\":0}')"],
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
	settings.safety.sandbox = "off";
	settings.fleet.retry.maxRetries = 0;
	settings.connections = [{ id: "only-route", runtime: "openai", defaultModel: "fixture-model" }];
	settings.fleet.default = { connection: "only-route", model: "fixture-model", thinkingLevel: "off" };
	settings.fleet.profiles = {};
	const context = dispatchStubContext({ settings });
	const specs = context.getContract("agents")?.listSpecs() ?? [];
	const memberTag = (cwd: string): string => {
		const m = /\/candidate-(\d+)-(\d+)$/u.exec(cwd);
		ok(m?.[1] && m[2], `expected candidate-<slot>-<member> path, got ${cwd}`);
		return `${m[1]}.${m[2]}`;
	};
	const bundle = makeDispatchBundle(context, {
		spawnWorker: (spec, options) => {
			const judge = spec.agentId !== "coder";
			if (!judge) {
				const cwd = options?.cwd;
				ok(cwd);
				writeFileSync(join(cwd, "value.txt"), `team-${memberTag(cwd)}\n`);
			}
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
											winner: 2,
											checks: [
												{
													name: "tieBreak",
													passed: true,
													evidence: "tied candidate 2 wins",
													cites: ["s2.diff"],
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
	const stubValues = new Map<string, number>([
		["1.1", 2],
		["1.2", 1],
		["2.1", 1],
		["2.2", 3],
	]);
	try {
		const tool = createDispatchTool({
			dispatch: bundle.contract,
			getAgentSpecs: () => specs,
			getAutonomy: () => "default",
			getSchemaComposition: () => dispatchSchemaCompositionFor(settings.fleet),
			competeWorktrees: {
				measureCandidate: async ({ cwd }) => {
					const tag = memberTag(cwd);
					const value = stubValues.get(tag);
					ok(value !== undefined, `unexpected team member worktree ${cwd}`);
					return {
						ok: true,
						ran: true,
						value,
						receipt: tag.replace(".", "").repeat(32),
						checkKind: "command",
						execution: "succeeded",
					};
				},
			},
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
						cwd: root,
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
				strictEqual(readFileSync(join(root, "value.txt"), "utf8"), "base\n");

				// A follow-up apply_winner triggers recoverPendingGateEvidence before applying.
				const applied = await tool.run(
					{ apply_winner: { branch: winner.branch, cwd: root } },
					{ approval: { requestId: "req-apply", requestedBy: "operator", actionClass: "dispatch" } },
				);
				strictEqual(applied.kind, "ok", JSON.stringify(applied));
				strictEqual(readFileSync(join(root, "value.txt"), "utf8"), "team-2.1\n");
			},
		);
	} finally {
		await bundle.extension.stop?.();
		process.chdir(previousCwd);
		env.restore();
	}
});

it("tie-break crash recovery resolves the judged member by its run branch and preserves only that winner", {
	timeout: 30_000,
}, async () => {
	const env = await isolatePancodeEnv("pancode-compete-tie-crash-");
	const root = join(env.dir, "project");
	mkdirSync(join(root, ".pancode"), { recursive: true });
	const previousCwd = process.cwd();
	process.chdir(root);
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.name", "Compete Contract");
	git(root, "config", "user.email", "compete@example.invalid");
	writeFileSync(join(root, "value.txt"), "base\n");
	writeFileSync(
		join(root, ".pancode", "verifiers.yaml"),
		JSON.stringify({
			version: 2,
			checks: [
				{
					id: "score",
					command: [process.execPath, "-e", "process.stdout.write('{\"score\":0}')"],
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
	settings.safety.sandbox = "off";
	settings.fleet.retry.maxRetries = 0;
	settings.connections = [{ id: "only-route", runtime: "openai", defaultModel: "fixture-model" }];
	settings.fleet.default = { connection: "only-route", model: "fixture-model", thinkingLevel: "off" };
	settings.fleet.profiles = {};
	const context = dispatchStubContext({ settings });
	const specs = context.getContract("agents")?.listSpecs() ?? [];
	const memberTag = (cwd: string): string => {
		const m = /\/candidate-(\d+)-(\d+)$/u.exec(cwd);
		ok(m?.[1] && m[2], `expected candidate-<slot>-<member> path, got ${cwd}`);
		return `${m[1]}.${m[2]}`;
	};
	const bundle = makeDispatchBundle(context, {
		spawnWorker: (spec, options) => {
			const judge = spec.agentId !== "coder";
			if (!judge) {
				const cwd = options?.cwd;
				ok(cwd);
				writeFileSync(join(cwd, "value.txt"), `team-${memberTag(cwd)}\n`);
			}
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
											winner: 2,
											checks: [
												{
													name: "tieBreak",
													passed: true,
													evidence: "tied candidate 2 (member 2.1) wins",
													cites: ["s2.diff"],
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
	const stubValues = new Map<string, number>([
		["1.1", 5],
		["1.2", 1],
		["2.1", 1],
		["2.2", 4],
	]);
	const runByTag = new Map<string, string>();
	let recovered = false;
	let recoveryError: unknown = null;
	const wrappedDispatch: typeof bundle.contract = {
		...bundle.contract,
		async dispatch(request, observer, preparation) {
			const handle = await bundle.contract.dispatch(request, observer, preparation);
			if (request.gate?.role === "candidate" && request.cwd) {
				runByTag.set(memberTag(request.cwd), handle.runId);
			}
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
							[runByTag.get("1.2"), runByTag.get("2.1")],
							"pending judge record must store only the tied subjects in 1..K order",
						);
						const ownership = loadCompeteGroup(root, group);
						ok(ownership);
						const manifestPath = join(ownership.directory, ".pancode-compete-owner.json");
						const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { owner: Record<string, unknown> };
						manifest.owner = { ...manifest.owner, birthToken: "linux:1" };
						writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

						await recoverPendingGateEvidence({ dispatch: bundle.contract, getAgentSpecs: () => specs });

						const decision = readGateDecisionArtifacts(group).find(
							({ artifact }) => artifact.topology === "compete" && artifact.outcome === "winner",
						)?.artifact;
						ok(decision);
						deepStrictEqual(
							decision.subjects.map((subject) => subject.runId),
							[runByTag.get("1.2"), runByTag.get("2.1")],
						);
						strictEqual(decision.winner?.index, 2);
						strictEqual(decision.winner?.member, 1);
						strictEqual(decision.winner?.branch, `pancode/compete/${group}/2.1`);
						strictEqual(decision.winner?.subject.runId, runByTag.get("2.1"));
						const preserved = loadCompeteGroup(root, group);
						ok(preserved);
						strictEqual(preserved.state, "winner-preserved");
						strictEqual(preserved.winnerIndex, 2);
						strictEqual(preserved.winnerMember, 1);
						strictEqual(
							git(root, "branch", "--list", "--format=%(refname:short)", "pancode/compete/*"),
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
		const tool = createDispatchTool({
			dispatch: wrappedDispatch,
			getAgentSpecs: () => specs,
			getAutonomy: () => "default",
			getSchemaComposition: () => dispatchSchemaCompositionFor(settings.fleet),
			competeWorktrees: {
				measureCandidate: async ({ cwd }) => {
					const tag = memberTag(cwd);
					const value = stubValues.get(tag);
					ok(value !== undefined, `unexpected team member worktree ${cwd}`);
					return {
						ok: true,
						ran: true,
						value,
						receipt: tag.replace(".", "").repeat(32),
						checkKind: "command",
						execution: "succeeded",
					};
				},
			},
		});
		const crashed = await withTelemetryContext(
			{ sessionId: "compete-tie-crash", agent: { role: "main", id: "compete-tie-crash" } },
			() =>
				tool.run(
					{
						agent: "coder",
						task: "Write value.txt.",
						mode: "compete",
						candidates: 2,
						team: 2,
						select: { check: "score", metric: "score", direction: "min" },
						cwd: root,
					},
					{ approval: { requestId: "req-tie-crash", requestedBy: "operator", actionClass: "dispatch" } },
				),
		);
		if (recoveryError !== null) throw recoveryError;
		strictEqual(crashed.kind, "error");
		strictEqual(recovered, true);
	} finally {
		await bundle.extension.stop?.();
		process.chdir(previousCwd);
		env.restore();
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
			cleanupCompeteGroup(markCompeteGroupCleanupReady(ownership));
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
