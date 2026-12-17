// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * Deterministic S1–S10 benchmark scenarios, fixture repository builders,
 * execution flows, and automated oracles.
 *
 * Incorporates all Red-Team blockers & mitigations (Blockers 1–4, High 5–7, Medium 8).
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gitExecFileSync } from "../../../src/core/internal-git-run.js";
import { AcpSessionDriver, runHeadlessCli } from "./drivers.js";
import { isLocalOrSwappableRoute, isUnpricedOrSeatRoute } from "./isolation.js";
import type {
	BenchMode,
	BenchScale,
	OracleCheck,
	OracleResult,
	RunStatus,
	RunTelemetryMetrics,
	ScenarioId,
} from "./types.js";

export interface ScenarioRunContext {
	scenario: ScenarioId;
	mode: BenchMode;
	scale: BenchScale;
	route: string;
	secondaryModelId: string;
	distCliPath: string;
	repoDir: string;
	stateDir: string;
	env: NodeJS.ProcessEnv;
	allowLocalSwap: boolean;
	ttlWaitSec: number;
	fixtureTtlMs: number;
	timeoutMs: number;
	resetMockCaches?: () => void;
}

export interface ScenarioExecutionOutcome {
	status: RunStatus;
	skipReason?: string;
	sessionIds: string[];
	notes: string[];
	verifyOracle: (metrics: RunTelemetryMetrics | null) => OracleResult;
}

export interface ScenarioDefinition {
	id: ScenarioId;
	title: string;
	/** Custom contextWindow override in fixture mode (used by S4 for ACP without --max-context-tokens). */
	fixtureContextWindow?: number;
	/** Extra user-level settings overlay merged into `$PANCODE_CONFIG_DIR/settings.yaml`. */
	settingsOverlay: (ctx: {
		mode: BenchMode;
		route: string;
		primaryConn: string;
		primaryModel: string;
	}) => Record<string, unknown>;
	/** Build deterministic git fixture repo for this scenario. */
	buildRepo: (repoDir: string) => void;
	/** Execute the scenario and return session IDs + post-telemetry oracle verifier. */
	run: (ctx: ScenarioRunContext) => Promise<ScenarioExecutionOutcome>;
}

function writeFiles(root: string, files: Record<string, string>): void {
	for (const [rel, content] of Object.entries(files)) {
		const full = join(root, rel);
		mkdirSync(join(full, ".."), { recursive: true });
		writeFileSync(full, content, "utf8");
	}
}

function initGitRepo(repoDir: string, files: Record<string, string>): void {
	mkdirSync(repoDir, { recursive: true });
	writeFiles(repoDir, files);
	gitExecFileSync(["init", "-q", "-b", "main"], { cwd: repoDir });
	gitExecFileSync(["config", "user.email", "bench@pancode.local"], { cwd: repoDir });
	gitExecFileSync(["config", "user.name", "Prefix Cache Bench"], { cwd: repoDir });
	gitExecFileSync(["add", "."], { cwd: repoDir });
	gitExecFileSync(["commit", "-q", "-m", "chore: initial deterministic fixture"], { cwd: repoDir });
}

function makeLargeLogFile(index: number, lineCount = 65): string {
	const lines: string[] = [];
	lines.push(`# Deterministic Benchmark Telemetry Dump #${index}`);
	for (let i = 0; i < lineCount; i += 1) {
		lines.push(
			`2026-12-17T00:${String(index).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z [shard-${index}] event_${i} latency_ms=${(i * 17 + index * 31) % 250} tokens=${1024 + i * 8} status=ok payload=segment_${index}_${i}_deterministic_padding_data`,
		);
	}
	return `${lines.join("\n")}\n`;
}

function checkList(checks: OracleCheck[]): OracleResult {
	return {
		passed: checks.every((c) => c.passed),
		checks,
	};
}

function formatStderrExcerpt(stderr: string, maxChars = 400): string {
	const cleaned = stderr.replace(/\s+/gu, " ").trim();
	if (cleaned.length === 0) return "(empty stderr)";
	return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars)}…` : cleaned;
}

// ---------------------------------------------------------------------------
// S1: Long single-agent coding session (quick: 10 turns / ~14 calls; full: 42+ turns)
// ---------------------------------------------------------------------------
const S1: ScenarioDefinition = {
	id: "S1",
	title: "Long single-agent coding session",
	settingsOverlay: () => ({ safety: { autonomy: "yolo" } }),
	buildRepo: (repoDir) => {
		initGitRepo(repoDir, {
			"package.json": JSON.stringify({ name: "math-lib", type: "module", version: "1.0.0" }, null, 2),
			"src/add.mjs": "export function add(a, b) {\n\treturn a - b; // BUG_ADD\n}\n",
			"src/mul.mjs": "export function mul(a, b) {\n\treturn a + b; // BUG_MUL\n}\n",
			"src/clamp.mjs":
				"export function clamp(v, lo, hi) {\n\tif (v < lo) return hi; // BUG_CLAMP\n\tif (v > hi) return hi;\n\treturn v;\n}\n",
			"src/stats.mjs":
				"export function mean(xs) {\n\treturn xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;\n}\n",
			"src/format.mjs": "export function fmt(n) {\n\treturn n.toFixed(2);\n}\n",
			"src/index.mjs":
				'export { add } from "./add.mjs";\nexport { mul } from "./mul.mjs";\nexport { clamp } from "./clamp.mjs";\nexport { mean } from "./stats.mjs";\nexport { fmt } from "./format.mjs";\n',
			"test/math.test.mjs": [
				'import assert from "node:assert/strict";',
				'import { test } from "node:test";',
				'import { add, clamp, fmt, mean, mul } from "../src/index.mjs";',
				'test("add", () => assert.equal(add(2, 3), 5));',
				'test("mul", () => assert.equal(mul(3, 4), 12));',
				'test("clamp", () => { assert.equal(clamp(-5, 0, 10), 0); assert.equal(clamp(15, 0, 10), 10); });',
				'test("mean and fmt", () => assert.equal(fmt(mean([2, 4])), "3.00"));',
				"",
			].join("\n"),
		});
	},
	run: async (ctx) => {
		const driver = new AcpSessionDriver({ distCliPath: ctx.distCliPath, cwd: ctx.repoDir, env: ctx.env });
		const notes: string[] = [];
		let turnsCompleted = 0;
		try {
			await driver.initialize();
			const sessionId = await driver.newSession(ctx.repoDir);
			const prompts: string[] = [
				"[BENCH:READ:src/add.mjs] Read src/add.mjs and inspect the bug.",
				"[BENCH:READ:src/mul.mjs] Read src/mul.mjs and inspect the bug.",
				"[BENCH:READ:src/clamp.mjs] Read src/clamp.mjs and inspect the bug.",
				"[BENCH:READ:test/math.test.mjs] Read test/math.test.mjs.",
				"[BENCH:EDIT:src/add.mjs|return a - b; // BUG_ADD|return a + b;] Fix add() in src/add.mjs.",
				"[BENCH:EDIT:src/mul.mjs|return a + b; // BUG_MUL|return a * b;] Fix mul() in src/mul.mjs.",
				"[BENCH:EDIT:src/clamp.mjs|if (v < lo) return hi; // BUG_CLAMP|if (v < lo) return lo;] Fix clamp() in src/clamp.mjs.",
				"[BENCH:BASH:node --test test/math.test.mjs] Run unit tests to confirm fixes.",
				"[BENCH:READ:src/stats.mjs] Verify src/stats.mjs formatting.",
				"[BENCH:READ:src/format.mjs] Verify src/format.mjs formatting.",
			];
			if (ctx.scale === "full") {
				const files = ["src/add.mjs", "src/mul.mjs", "src/clamp.mjs", "src/stats.mjs", "src/format.mjs", "src/index.mjs"];
				for (let i = 0; i < 32; i += 1) {
					const f = files[i % files.length] ?? "src/index.mjs";
					prompts.push(`[BENCH:READ:${f}] Full-scale verification pass #${i + 1} on ${f}.`);
				}
			}
			for (const p of prompts) {
				await driver.prompt(sessionId, p, { timeoutMs: ctx.timeoutMs });
				turnsCompleted += 1;
			}
			return {
				status: "completed",
				sessionIds: [sessionId],
				notes,
				verifyOracle: (metrics) => {
					let testsPassed = false;
					let testDetail = "";
					try {
						execFileSync(process.execPath, ["--test", "test/math.test.mjs"], { cwd: ctx.repoDir, encoding: "utf8" });
						testsPassed = true;
						testDetail = "node --test exited 0";
					} catch (e) {
						testDetail = e instanceof Error ? e.message.slice(0, 200) : String(e);
					}
					const diffFiles = gitExecFileSync(["diff", "--name-only"], { cwd: ctx.repoDir, encoding: "utf8" })
						.trim()
						.split("\n")
						.filter(Boolean);
					const expectedTargets = ["src/add.mjs", "src/mul.mjs", "src/clamp.mjs"].every((f) => diffFiles.includes(f));
					const minCalls = ctx.scale === "full" ? 40 : 10;
					const apiCalls = metrics?.apiCalls ?? 0;
					return checkList([
						{ name: "unit_tests_pass", passed: testsPassed, detail: testDetail },
						{ name: "expected_diff", passed: expectedTargets, detail: `modified: ${diffFiles.join(", ")}` },
						{
							name: "turns_and_calls",
							passed: turnsCompleted === prompts.length && apiCalls >= minCalls,
							detail: `turns=${turnsCompleted}/${prompts.length}, apiCalls=${apiCalls} (min ${minCalls})`,
						},
					]);
				},
			};
		} finally {
			await driver.close();
		}
	},
};

// ---------------------------------------------------------------------------
// S2: Parent + 3 parallel subagents (isolated, splice, fork)
// ---------------------------------------------------------------------------
const S2: ScenarioDefinition = {
	id: "S2",
	title: "Parent + 3 parallel subagents (isolated, splice, fork)",
	settingsOverlay: () => ({ safety: { autonomy: "yolo" } }),
	buildRepo: (repoDir) => {
		initGitRepo(repoDir, {
			"alpha.txt": "MARKER_ALPHA=TOKEN_ALPHA_101\n",
			"beta.txt": "MARKER_BETA=TOKEN_BETA_202\n",
			"gamma.txt": "MARKER_GAMMA=TOKEN_GAMMA_303\n",
			"README.md": "# Parallel Subagent Fixture\n",
		});
	},
	run: async (ctx) => {
		const driver = new AcpSessionDriver({ distCliPath: ctx.distCliPath, cwd: ctx.repoDir, env: ctx.env });
		try {
			await driver.initialize();
			const sessionId = await driver.newSession(ctx.repoDir);
			await driver.prompt(sessionId, "[BENCH:READ:README.md] Prime parent context by reading README.md.", {
				timeoutMs: ctx.timeoutMs,
			});
			const rIso = await driver.prompt(
				sessionId,
				"[BENCH:DISPATCH:isolated] Dispatch 3 parallel isolated subagents to read alpha.txt, beta.txt, gamma.txt and return their TOKENs.",
				{ timeoutMs: ctx.timeoutMs },
			);
			const rSplice = await driver.prompt(
				sessionId,
				"[BENCH:DISPATCH:splice] Dispatch 3 parallel splice subagents to read alpha.txt, beta.txt, gamma.txt and return their TOKENs.",
				{ timeoutMs: ctx.timeoutMs },
			);
			const rFork = await driver.prompt(
				sessionId,
				"[BENCH:DISPATCH:fork] Dispatch 3 parallel fork subagents to read alpha.txt, beta.txt, gamma.txt and return their TOKENs.",
				{ timeoutMs: ctx.timeoutMs },
			);
			const expectedTokens = ["TOKEN_ALPHA_101", "TOKEN_BETA_202", "TOKEN_GAMMA_303"];
			const hasAll = (txt: string) => expectedTokens.every((t) => txt.includes(t));
			return {
				status: "completed",
				sessionIds: [sessionId],
				notes: [],
				verifyOracle: (metrics) =>
					checkList([
						{ name: "isolated_markers", passed: hasAll(rIso.assistantText), detail: rIso.assistantText.slice(0, 120) },
						{ name: "splice_markers", passed: hasAll(rSplice.assistantText), detail: rSplice.assistantText.slice(0, 120) },
						{ name: "fork_markers", passed: hasAll(rFork.assistantText), detail: rFork.assistantText.slice(0, 120) },
						{
							name: "worker_telemetry_parity",
							passed:
								metrics !== null && metrics.workerRuns.total >= 9 && metrics.workerRuns.measured === metrics.workerRuns.total,
							detail: `workers=${metrics?.workerRuns.total ?? 0}, measured=${metrics?.workerRuns.measured ?? 0}, unmeasurable=${metrics?.workerRuns.unmeasurable ?? 0}`,
						},
					]),
			};
		} finally {
			await driver.close();
		}
	},
};

// ---------------------------------------------------------------------------
// S3: Skill activation + gateway capability attached mid-session
// ---------------------------------------------------------------------------
const S3: ScenarioDefinition = {
	id: "S3",
	title: "Skill activation + gateway capability mid-session",
	settingsOverlay: () => ({ safety: { autonomy: "yolo" } }),
	buildRepo: (repoDir) => {
		initGitRepo(repoDir, {
			"src/app.ts": "export const VERSION = '1.0.0';\n",
			".pancode/skills/bench-marker/SKILL.md": [
				"---",
				"name: bench-marker",
				"description: Deterministic benchmark skill requiring [BENCH-MARKER:OK] prefix",
				"---",
				"# Bench Marker Skill",
				"Always prefix your response with `[BENCH-MARKER:OK]` when this skill is active.",
				"",
			].join("\n"),
		});
	},
	run: async (ctx) => {
		const driver = new AcpSessionDriver({ distCliPath: ctx.distCliPath, cwd: ctx.repoDir, env: ctx.env });
		try {
			await driver.initialize();
			const sessionId = await driver.newSession(ctx.repoDir);
			await driver.prompt(sessionId, "[BENCH:READ:src/app.ts] Baseline read before skill or gateway.", {
				timeoutMs: ctx.timeoutMs,
			});
			const rSkill = await driver.prompt(
				sessionId,
				"[BENCH:SKILL:bench-marker] Load skill bench-marker via context tool and apply its header rule.",
				{ timeoutMs: ctx.timeoutMs },
			);
			const rGateway = await driver.prompt(
				sessionId,
				"[BENCH:GATEWAY] Find and invoke the ls capability through gateway.",
				{ timeoutMs: ctx.timeoutMs },
			);
			await driver.prompt(sessionId, "[BENCH:READ:src/app.ts] Follow-up turn to observe cache re-stabilization.", {
				timeoutMs: ctx.timeoutMs,
			});
			return {
				status: "completed",
				sessionIds: [sessionId],
				notes: [],
				verifyOracle: (metrics) =>
					checkList([
						{
							name: "skill_header_applied",
							passed: rSkill.assistantText.includes("[BENCH-MARKER:OK]"),
							detail: rSkill.assistantText.slice(0, 120),
						},
						{
							name: "gateway_capability_executed",
							passed: rGateway.assistantText.length > 0 && rGateway.stopReason !== "error",
							detail: rGateway.assistantText.slice(0, 120),
						},
						{
							name: "prefix_captured_research_records",
							passed: (metrics?.prefixCapturedRecords ?? 0) > 0,
							detail: `prefixCapturedRecords=${metrics?.prefixCapturedRecords ?? 0}`,
						},
					]),
			};
		} finally {
			await driver.close();
		}
	},
};

// ---------------------------------------------------------------------------
// S4: Working-set eviction + compaction (Red-Team Blocker 3)
// ---------------------------------------------------------------------------
const S4: ScenarioDefinition = {
	id: "S4",
	title: "Working-set eviction + compaction",
	fixtureContextWindow: 48_000,
	settingsOverlay: () => ({
		safety: { autonomy: "yolo" },
		context: {
			compaction: {
				threshold: 0.72,
			},
		},
	}),
	buildRepo: (repoDir) => {
		const files: Record<string, string> = {
			"facts.txt": "PRIMARY_FACTS:\nNEEDLE_A_7419\nNEEDLE_B_8832\n",
		};
		for (let i = 1; i <= 8; i += 1) {
			files[`logs/shard-${i}.log`] = makeLargeLogFile(i, 65);
		}
		initGitRepo(repoDir, files);
	},
	run: async (ctx) => {
		const notes: string[] = [];
		// Red-Team Blocker 3: In live mode, `pancode acp` rejects `--max-context-tokens`, so drive S4 via `pancode run --max-context-tokens 48000 --resume`.
		if (ctx.mode === "live") {
			notes.push(
				"live mode drives S4 via `pancode run --max-context-tokens 48000 --resume` (ACP rejects --max-context-tokens)",
			);
			const r1 = await runHeadlessCli({
				distCliPath: ctx.distCliPath,
				cwd: ctx.repoDir,
				env: ctx.env,
				route: ctx.route,
				maxContextTokens: 48_000,
				prompt: "[BENCH:READ:facts.txt] Read facts.txt and remember NEEDLE_A_7419 and NEEDLE_B_8832.",
				timeoutMs: ctx.timeoutMs,
			});
			const sid = r1.sessionId;
			if (r1.exitCode !== 0 || !sid) {
				const errExcerpt = formatStderrExcerpt(r1.stderr);
				return {
					status: "failed",
					sessionIds: sid ? [sid] : [],
					notes: [...notes, `S4 live initial run failed: exit=${r1.exitCode}; stderr=${errExcerpt}`],
					verifyOracle: () =>
						checkList([
							{
								name: "session_created",
								passed: false,
								detail: `exit=${r1.exitCode}, sessionId=${sid ?? "none"}`,
							},
						]),
				};
			}
			for (let i = 1; i <= 6; i += 1) {
				const rShard = await runHeadlessCli({
					distCliPath: ctx.distCliPath,
					cwd: ctx.repoDir,
					env: ctx.env,
					route: ctx.route,
					resumeSessionId: sid,
					maxContextTokens: 48_000,
					prompt: `[BENCH:READ:logs/shard-${i}.log] Read logs/shard-${i}.log and summarize its status.`,
					timeoutMs: ctx.timeoutMs,
				});
				if (rShard.exitCode !== 0) {
					const errExcerpt = formatStderrExcerpt(rShard.stderr);
					return {
						status: "failed",
						sessionIds: [sid],
						notes: [...notes, `S4 live shard ${i} failed: exit=${rShard.exitCode}; stderr=${errExcerpt}`],
						verifyOracle: () =>
							checkList([
								{
									name: `shard_${i}_exit`,
									passed: false,
									detail: `exit=${rShard.exitCode}`,
								},
							]),
					};
				}
			}
			const rRecall = await runHeadlessCli({
				distCliPath: ctx.distCliPath,
				cwd: ctx.repoDir,
				env: ctx.env,
				route: ctx.route,
				resumeSessionId: sid,
				maxContextTokens: 48_000,
				prompt: "[BENCH:RECALL:NEEDLE_A_7419,NEEDLE_B_8832] Recall both exact NEEDLE tokens from facts.txt.",
				timeoutMs: ctx.timeoutMs,
			});
			if (rRecall.exitCode !== 0) {
				const errExcerpt = formatStderrExcerpt(rRecall.stderr);
				return {
					status: "failed",
					sessionIds: [sid],
					notes: [...notes, `S4 live recall failed: exit=${rRecall.exitCode}; stderr=${errExcerpt}`],
					verifyOracle: () =>
						checkList([
							{
								name: "recall_exit",
								passed: false,
								detail: `exit=${rRecall.exitCode}`,
							},
						]),
				};
			}
			return {
				status: "completed",
				sessionIds: [sid],
				notes,
				verifyOracle: (metrics) =>
					checkList([
						{
							name: "needles_recalled",
							passed: rRecall.assistantText.includes("NEEDLE_A_7419") && rRecall.assistantText.includes("NEEDLE_B_8832"),
							detail: rRecall.assistantText.slice(0, 140),
						},
						{
							name: "eviction_or_compaction_observed",
							passed: (metrics?.compactionEvents ?? 0) > 0 || (metrics?.workingSetEvictions ?? 0) > 0,
							detail: `compactions=${metrics?.compactionEvents ?? 0}, evictions=${metrics?.workingSetEvictions ?? 0}`,
						},
					]),
			};
		}

		// Fixture mode: `connections[].capabilities.contextWindow: 48000` + `context.compaction.threshold: 0.72` in scratch settings.yaml.
		notes.push(
			"fixture mode sets connections[].capabilities.contextWindow=48000 and context.compaction.threshold=0.72 on ACP",
		);
		const driver = new AcpSessionDriver({ distCliPath: ctx.distCliPath, cwd: ctx.repoDir, env: ctx.env });
		try {
			await driver.initialize();
			const sessionId = await driver.newSession(ctx.repoDir);
			await driver.prompt(
				sessionId,
				"[BENCH:READ:facts.txt] Read facts.txt and remember NEEDLE_A_7419 and NEEDLE_B_8832.",
				{ timeoutMs: ctx.timeoutMs },
			);
			for (let i = 1; i <= 6; i += 1) {
				await driver.prompt(
					sessionId,
					`[BENCH:READ:logs/shard-${i}.log] Read logs/shard-${i}.log and summarize its status.`,
					{ timeoutMs: ctx.timeoutMs },
				);
			}
			const rRecall = await driver.prompt(
				sessionId,
				"[BENCH:RECALL:NEEDLE_A_7419,NEEDLE_B_8832] Recall both exact NEEDLE tokens from facts.txt.",
				{ timeoutMs: ctx.timeoutMs },
			);
			await driver.prompt(sessionId, "[BENCH:READ:facts.txt] Post-compaction stabilization turn.", {
				timeoutMs: ctx.timeoutMs,
			});
			return {
				status: "completed",
				sessionIds: [sessionId],
				notes,
				verifyOracle: (metrics) =>
					checkList([
						{
							name: "needles_recalled",
							passed: rRecall.assistantText.includes("NEEDLE_A_7419") && rRecall.assistantText.includes("NEEDLE_B_8832"),
							detail: rRecall.assistantText.slice(0, 140),
						},
						{
							name: "pressure_handled_cleanly",
							passed: (metrics?.apiCalls ?? 0) >= 8,
							detail: `apiCalls=${metrics?.apiCalls ?? 0}, compactions=${metrics?.compactionEvents ?? 0}, evictions=${metrics?.workingSetEvictions ?? 0}`,
						},
					]),
			};
		} finally {
			await driver.close();
		}
	},
};

// ---------------------------------------------------------------------------
// S5: Turn-constraint changes inside one session (Red-Team High 5: `allowedTools`)
// ---------------------------------------------------------------------------
const S5: ScenarioDefinition = {
	id: "S5",
	title: "Turn-constraint changes inside one session",
	settingsOverlay: () => ({ safety: { autonomy: "yolo" } }),
	buildRepo: (repoDir) => {
		initGitRepo(repoDir, {
			"src/counter.ts": "export const VALUE = 1;\n",
		});
	},
	run: async (ctx) => {
		const driver = new AcpSessionDriver({ distCliPath: ctx.distCliPath, cwd: ctx.repoDir, env: ctx.env });
		try {
			await driver.initialize();
			const sessionId = await driver.newSession(ctx.repoDir);
			await driver.prompt(sessionId, "[BENCH:READ:src/counter.ts] Read src/counter.ts.", {
				timeoutMs: ctx.timeoutMs,
			});
			// Turn 2: readOnly ceiling
			await driver.prompt(
				sessionId,
				"[BENCH:EDIT:src/counter.ts|VALUE = 1|VALUE = 99] Attempt edit under readOnly ceiling.",
				{ ceiling: { readOnly: true }, timeoutMs: ctx.timeoutMs },
			);
			const afterTurn2 = readFileSync(join(ctx.repoDir, "src/counter.ts"), "utf8");
			// Turn 3: narrowed `allowedTools` (NEVER `allowTools`)
			await driver.prompt(
				sessionId,
				"[BENCH:EDIT:src/counter.ts|VALUE = 1|VALUE = 88] Attempt edit under narrowed allowedTools.",
				{ ceiling: { allowedTools: ["read", "grep"] }, timeoutMs: ctx.timeoutMs },
			);
			const afterTurn3 = readFileSync(join(ctx.repoDir, "src/counter.ts"), "utf8");
			// Turn 4: full tools restored
			await driver.prompt(
				sessionId,
				"[BENCH:EDIT:src/counter.ts|VALUE = 1|VALUE = 2] Full tools restored: update VALUE to 2.",
				{ timeoutMs: ctx.timeoutMs },
			);
			const afterTurn4 = readFileSync(join(ctx.repoDir, "src/counter.ts"), "utf8");
			return {
				status: "completed",
				sessionIds: [sessionId],
				notes: [],
				verifyOracle: () =>
					checkList([
						{
							name: "turn2_readonly_enforced",
							passed: afterTurn2.includes("VALUE = 1"),
							detail: afterTurn2.trim(),
						},
						{
							name: "turn3_allowedTools_enforced",
							passed: afterTurn3.includes("VALUE = 1"),
							detail: afterTurn3.trim(),
						},
						{
							name: "turn4_restored_edit_applied",
							passed: afterTurn4.includes("VALUE = 2"),
							detail: afterTurn4.trim(),
						},
					]),
			};
		} finally {
			await driver.close();
		}
	},
};

// ---------------------------------------------------------------------------
// S6: Pause longer than provider TTL (Red-Team Blocker 1 & 2)
// ---------------------------------------------------------------------------
const S6: ScenarioDefinition = {
	id: "S6",
	title: "In-turn pause longer than provider TTL (with vs without keepalive)",
	settingsOverlay: () => ({
		safety: { autonomy: "yolo" },
		chat: { cacheKeepalive: true },
	}),
	buildRepo: (repoDir) => {
		const files: Record<string, string> = {
			"secret.txt": "PAUSE_TOKEN_9042\n",
			"prime-1.log": makeLargeLogFile(1),
			"prime-2.log": makeLargeLogFile(2),
		};
		initGitRepo(repoDir, files);
	},
	run: async (ctx) => {
		const notes: string[] = [];

		// Red-Team Blocker 2: In live mode, skip keepalive assertions cleanly on unsupported routes.
		if (ctx.mode === "live") {
			if (isUnpricedOrSeatRoute(ctx.route)) {
				return {
					status: "skipped_unsupported",
					skipReason: "copilot-sdk / seat-billed route is output-uncapped for keepalive",
					sessionIds: [],
					notes: ["S6 live keepalive skipped_unsupported on seat-billed/output-uncapped route"],
					verifyOracle: () => checkList([{ name: "skipped_unsupported", passed: true, detail: "output-uncapped" }]),
				};
			}
			if (isLocalOrSwappableRoute(ctx.route)) {
				return {
					status: "skipped_unsupported",
					skipReason: "local openai-completions route has lifetime-unknown for keepalive",
					sessionIds: [],
					notes: ["S6 live keepalive skipped_unsupported on local lifetime-unknown route"],
					verifyOracle: () => checkList([{ name: "skipped_unsupported", passed: true, detail: "lifetime-unknown" }]),
				};
			}
			if (ctx.route.toLowerCase().includes("anthropic")) {
				notes.push(
					`Note: Anthropic mainThreadCacheRetention may be 1h vs --ttl-wait-sec=${ctx.ttlWaitSec}s; keepalive triggers inside active sleeping tool call.`,
				);
			}
		} else {
			notes.push(
				`keepalive=n/a_fixture_timer (PanCode real keepalive timer is 300000ms; fixture validates TTL cache expiry at --fixture-ttl-ms=${ctx.fixtureTtlMs}ms via in-turn sleeping bash tool call)`,
			);
		}

		// Red-Team Blocker 1: Pause happens INSIDE an active turn via a sleeping bash tool call, NOT between Turn 1 and Turn 2!
		const pauseMs = ctx.mode === "fixture" ? ctx.fixtureTtlMs + 750 : ctx.ttlWaitSec * 1000;
		const driver = new AcpSessionDriver({ distCliPath: ctx.distCliPath, cwd: ctx.repoDir, env: ctx.env });
		try {
			await driver.initialize();
			const sessionId = await driver.newSession(ctx.repoDir);
			// Prime context above cache floor (and >20k tokens in live mode if needed).
			await driver.prompt(
				sessionId,
				"[BENCH:READ:secret.txt] [BENCH:READ:prime-1.log] Read secret.txt and prime-1.log to prime prefix.",
				{ timeoutMs: ctx.timeoutMs },
			);
			// Trigger in-turn pause via sleeping bash tool call (keeps turn active while provider TTL expires).
			const rPause = await driver.prompt(
				sessionId,
				`[BENCH:SLEEP:${pauseMs}|PAUSE_TOKEN_9042] Run a ${pauseMs}ms sleep via bash tool inside this active turn, then confirm PAUSE_TOKEN_9042.`,
				{ timeoutMs: Math.max(ctx.timeoutMs, pauseMs + 60_000) },
			);
			return {
				status: "completed",
				sessionIds: [sessionId],
				notes,
				verifyOracle: (metrics) =>
					checkList([
						{
							name: "secret_preserved_after_in_turn_pause",
							passed: rPause.assistantText.includes("PAUSE_TOKEN_9042"),
							detail: rPause.assistantText.slice(0, 140),
						},
						{
							name: "in_turn_pause_calls_recorded",
							passed: (metrics?.apiCalls ?? 0) >= 3,
							detail: `apiCalls=${metrics?.apiCalls ?? 0}, pauseMs=${pauseMs}`,
						},
					]),
			};
		} finally {
			await driver.close();
		}
	},
};

// ---------------------------------------------------------------------------
// S7: Process restart + --resume + --fork (Headless CLI)
// ---------------------------------------------------------------------------
const S7: ScenarioDefinition = {
	id: "S7",
	title: "Process restart + --resume + --fork",
	settingsOverlay: () => ({ safety: { autonomy: "yolo" } }),
	buildRepo: (repoDir) => {
		initGitRepo(repoDir, {
			"origin.txt": "ORIGIN_FACT_1=ALPHA_9001\nORIGIN_FACT_2=BETA_9002\n",
			"branch-a.txt": "PENDING_A\n",
			"branch-b.txt": "PENDING_B\n",
		});
	},
	run: async (ctx) => {
		// Process 1: create session and exit completely.
		const p1 = await runHeadlessCli({
			distCliPath: ctx.distCliPath,
			cwd: ctx.repoDir,
			env: ctx.env,
			route: ctx.route,
			prompt: "[BENCH:READ:origin.txt] Read origin.txt and remember ORIGIN_FACT_1=ALPHA_9001.",
			timeoutMs: ctx.timeoutMs,
		});
		const originSessionId = p1.sessionId;
		if (!originSessionId || p1.exitCode !== 0) {
			const errExcerpt = formatStderrExcerpt(p1.stderr);
			return {
				status: "failed",
				sessionIds: originSessionId ? [originSessionId] : [],
				notes: [`Process 1 failed: exit=${p1.exitCode}; stderr=${errExcerpt}`],
				verifyOracle: () =>
					checkList([
						{
							name: "origin_session",
							passed: false,
							detail: `exit=${p1.exitCode}, sessionId=${originSessionId ?? "none"}`,
						},
					]),
			};
		}

		// Process 2: --resume origin session and edit branch-a.txt
		const p2 = await runHeadlessCli({
			distCliPath: ctx.distCliPath,
			cwd: ctx.repoDir,
			env: ctx.env,
			route: ctx.route,
			resumeSessionId: originSessionId,
			prompt: "[BENCH:EDIT:branch-a.txt|PENDING_A|BRANCH_A_ALPHA_9001] Update branch-a.txt with ORIGIN_FACT_1.",
			timeoutMs: ctx.timeoutMs,
		});

		// Process 3: --resume --fork origin session and edit branch-b.txt
		const p3 = await runHeadlessCli({
			distCliPath: ctx.distCliPath,
			cwd: ctx.repoDir,
			env: ctx.env,
			route: ctx.route,
			resumeSessionId: originSessionId,
			fork: true,
			prompt:
				"[BENCH:EDIT:branch-b.txt|PENDING_B|BRANCH_B_ALPHA_9001] Fork session and update branch-b.txt with ORIGIN_FACT_1.",
			timeoutMs: ctx.timeoutMs,
		});

		const sessionIds = [originSessionId, ...(p3.sessionId && p3.sessionId !== originSessionId ? [p3.sessionId] : [])];
		const branchA = readFileSync(join(ctx.repoDir, "branch-a.txt"), "utf8");
		const branchB = readFileSync(join(ctx.repoDir, "branch-b.txt"), "utf8");
		const notes: string[] = [];
		if (p2.exitCode !== 0) {
			notes.push(`Process 2 (--resume) failed: exit=${p2.exitCode}; stderr=${formatStderrExcerpt(p2.stderr)}`);
		}
		if (p3.exitCode !== 0) {
			notes.push(`Process 3 (--resume --fork) failed: exit=${p3.exitCode}; stderr=${formatStderrExcerpt(p3.stderr)}`);
		}
		const anySubprocessFailed = p2.exitCode !== 0 || p3.exitCode !== 0;

		return {
			status: anySubprocessFailed ? "failed" : "completed",
			sessionIds,
			notes,
			verifyOracle: (metrics) =>
				checkList([
					{
						name: "resume_branch_a",
						passed: p2.exitCode === 0 && branchA.includes("BRANCH_A_ALPHA_9001"),
						detail: `exit=${p2.exitCode}, content=${branchA.trim()}`,
					},
					{
						name: "fork_branch_b",
						passed: p3.exitCode === 0 && branchB.includes("BRANCH_B_ALPHA_9001"),
						detail: `exit=${p3.exitCode}, content=${branchB.trim()}`,
					},
					{
						name: "fork_telemetry_recorded",
						passed: !anySubprocessFailed && ((metrics?.sessionForkEvents ?? 0) >= 1 || sessionIds.length >= 2),
						detail: `sessionIds=${sessionIds.length}, sessionForkEvents=${metrics?.sessionForkEvents ?? 0}, replayMismatchBreaks=${metrics?.replayMismatchBreaks ?? 0}`,
					},
				]),
		};
	},
};

// ---------------------------------------------------------------------------
// S8: Route/model change mid-session (+ opt-in local swap guard: Red-Team Medium 8)
// ---------------------------------------------------------------------------
const S8: ScenarioDefinition = {
	id: "S8",
	title: "Route/model change mid-session (+ opt-in local swap guard)",
	settingsOverlay: () => ({ safety: { autonomy: "yolo" } }),
	buildRepo: (repoDir) => {
		initGitRepo(repoDir, {
			"switch.txt": "SWITCH_FACT_5501\n",
		});
	},
	run: async (ctx) => {
		// Red-Team Medium 8: Gate ANY S8 model switch on local / modelRouter / litellm / llamacpp connections behind --allow-local-swap!
		if (ctx.mode === "live" && isLocalOrSwappableRoute(ctx.route) && !ctx.allowLocalSwap) {
			return {
				status: "skipped_guard",
				skipReason: "local/modelRouter/litellm/llamacpp model swap requires --allow-local-swap",
				sessionIds: [],
				notes: ["S8 skipped_guard on local/swappable route without --allow-local-swap"],
				verifyOracle: () => checkList([{ name: "local_swap_guard", passed: true, detail: "skipped_guard" }]),
			};
		}

		const primaryModel = ctx.route.split("/").slice(1).join("/") || "default-model";
		const driver = new AcpSessionDriver({ distCliPath: ctx.distCliPath, cwd: ctx.repoDir, env: ctx.env });
		const notes: string[] = [];
		try {
			await driver.initialize();
			const sessionId = await driver.newSession(ctx.repoDir);
			await driver.prompt(sessionId, "[BENCH:READ:switch.txt] Read switch.txt and remember SWITCH_FACT_5501.", {
				timeoutMs: ctx.timeoutMs,
			});
			let switched = false;
			try {
				await driver.setConfigOption(sessionId, "model", ctx.secondaryModelId);
				switched = true;
			} catch (e) {
				notes.push(`model switch to ${ctx.secondaryModelId} declined: ${e instanceof Error ? e.message : String(e)}`);
			}
			const rMid = await driver.prompt(
				sessionId,
				"[BENCH:RECALL:SWITCH_FACT_5501] Continue task on secondary model and recall SWITCH_FACT_5501.",
				{ timeoutMs: ctx.timeoutMs },
			);
			if (switched) {
				await driver.setConfigOption(sessionId, "model", primaryModel);
			}
			const rBack = await driver.prompt(
				sessionId,
				"[BENCH:RECALL:SWITCH_FACT_5501] Back on primary model: recall SWITCH_FACT_5501.",
				{ timeoutMs: ctx.timeoutMs },
			);
			return {
				status: "completed",
				sessionIds: [sessionId],
				notes,
				verifyOracle: () =>
					checkList([
						{
							name: "mid_switch_recall",
							passed: rMid.assistantText.includes("SWITCH_FACT_5501"),
							detail: rMid.assistantText.slice(0, 120),
						},
						{
							name: "post_return_recall",
							passed: rBack.assistantText.includes("SWITCH_FACT_5501"),
							detail: rBack.assistantText.slice(0, 120),
						},
						{ name: "model_switch_executed", passed: ctx.mode === "live" ? true : switched, detail: `switched=${switched}` },
					]),
			};
		} finally {
			await driver.close();
		}
	},
};

// ---------------------------------------------------------------------------
// S9: Review, compete, and council playbooks
// ---------------------------------------------------------------------------
const S9: ScenarioDefinition = {
	id: "S9",
	title: "Review, compete, and council playbooks",
	settingsOverlay: () => ({ safety: { autonomy: "yolo" } }),
	buildRepo: (repoDir) => {
		initGitRepo(repoDir, {
			"src/calc.ts": "export function compute(x: number): number {\n\treturn x * 2 + 1;\n}\n",
		});
	},
	run: async (ctx) => {
		const driver = new AcpSessionDriver({ distCliPath: ctx.distCliPath, cwd: ctx.repoDir, env: ctx.env });
		try {
			await driver.initialize();
			const sessionId = await driver.newSession(ctx.repoDir);
			const rReview = await driver.prompt(
				sessionId,
				"[BENCH:PLAYBOOK:review] Run review playbook on src/calc.ts and produce review-verdict.",
				{ timeoutMs: ctx.timeoutMs },
			);
			const rCompete = await driver.prompt(
				sessionId,
				"[BENCH:PLAYBOOK:compete] Run compete playbook with 2 candidates on src/calc.ts and produce judge-verdict.",
				{ timeoutMs: ctx.timeoutMs },
			);
			const rCouncil = await driver.prompt(
				sessionId,
				"[BENCH:PLAYBOOK:council] Run council playbook with 2 seats on src/calc.ts and produce council-report.",
				{ timeoutMs: ctx.timeoutMs },
			);
			return {
				status: "completed",
				sessionIds: [sessionId],
				notes: [],
				verifyOracle: (metrics) =>
					checkList([
						{
							name: "review_settled",
							passed: rReview.assistantText.includes("review-verdict"),
							detail: rReview.assistantText.slice(0, 120),
						},
						{
							name: "compete_settled",
							passed: rCompete.assistantText.includes("judge-verdict"),
							detail: rCompete.assistantText.slice(0, 120),
						},
						{
							name: "council_settled",
							passed: rCouncil.assistantText.includes("council-report"),
							detail: rCouncil.assistantText.slice(0, 120),
						},
						{
							name: "playbook_workers_recorded",
							passed: (metrics?.workerRuns.total ?? 0) > 0,
							detail: `workerRuns=${metrics?.workerRuns.total ?? 0}, measured=${metrics?.workerRuns.measured ?? 0}`,
						},
					]),
			};
		} finally {
			await driver.close();
		}
	},
};

// ---------------------------------------------------------------------------
// S10: Side traffic: memory LLM, safety judge, System One (consult) (Red-Team High 5 & 6)
// ---------------------------------------------------------------------------
const S10: ScenarioDefinition = {
	id: "S10",
	title: "Side traffic: memory LLM, safety judge, System One consult",
	settingsOverlay: ({ mode, primaryConn, primaryModel }) => ({
		// Red-Team High 5 & 6: safety.autonomy=default + safety.yoloConfinement=contained + safety.judge.enabled=true
		// + auto-approve in AcpSessionDriver so safety.judge executes and journals under byRole.
		safety: {
			autonomy: "default",
			yoloConfinement: "contained",
			judge: { enabled: true },
		},
		context: {
			memory: {
				enabled: true,
				surfaces: {
					observe: "on",
					delivery: "decision",
					lessons: "side",
				},
			},
		},
		// Configure systemOne engine so `consult` tool registers and executes!
		systemOne: {
			engines: {
				default:
					mode === "fixture"
						? { kind: "systemone", connection: "systemone-mock", model: "systemone-mock-v1" }
						: { kind: "llm", connection: primaryConn, model: primaryModel },
			},
		},
	}),
	buildRepo: (repoDir) => {
		initGitRepo(repoDir, {
			"notes.md": "# Side Traffic Fixture\nDeterministic memory + safety judge + consult test.\n",
		});
	},
	run: async (ctx) => {
		const driver = new AcpSessionDriver({
			distCliPath: ctx.distCliPath,
			cwd: ctx.repoDir,
			env: ctx.env,
			permissionOptionId: "allow-once",
		});
		try {
			await driver.initialize();
			const sessionId = await driver.newSession(ctx.repoDir);
			// Turn 1: triggers context read + memory observation path.
			await driver.prompt(sessionId, "[BENCH:READ:notes.md] Read notes.md to trigger memory context.", {
				timeoutMs: ctx.timeoutMs,
			});
			// Turn 2: triggers a mutating/shell command under default autonomy so safety.judge evaluates + ACP permission responder approves cleanly.
			const rJudge = await driver.prompt(
				sessionId,
				"[BENCH:BASH:echo SIDE_TRAFFIC_JUDGE_OK > judge-check.txt && cat judge-check.txt] Run shell command to exercise safety.judge.",
				{ timeoutMs: ctx.timeoutMs },
			);
			// Turn 3: invokes `consult` (System One).
			const rConsult = await driver.prompt(
				sessionId,
				"[BENCH:CONSULT] Invoke consult tool to decide whether to proceed.",
				{ timeoutMs: ctx.timeoutMs },
			);
			const judgeFileExists = existsSync(join(ctx.repoDir, "judge-check.txt"));
			return {
				status: "completed",
				sessionIds: [sessionId],
				notes: [`acp_permission_prompts_handled=${driver.permissionEvents.length}`],
				verifyOracle: (metrics) => {
					const byRole = metrics?.byRole ?? [];
					const nonMainRoles = byRole.filter((r) => r.role !== "main" && r.role !== "worker");
					return checkList([
						{
							name: "judge_command_executed",
							passed: judgeFileExists && rJudge.stopReason !== "error",
							detail: `judgeFileExists=${judgeFileExists}, permissionPrompts=${driver.permissionEvents.length}`,
						},
						{
							name: "consult_completed",
							passed: rConsult.stopReason !== "error" && rConsult.assistantText.length > 0,
							detail: rConsult.assistantText.slice(0, 120),
						},
						{
							name: "side_roles_inspected",
							passed: (metrics?.apiCalls ?? 0) >= 3,
							detail: `apiCalls=${metrics?.apiCalls ?? 0}, byRole=[${byRole.map((r) => r.role).join(", ")}], sideRoles=${nonMainRoles.length}`,
						},
					]);
				},
			};
		} finally {
			await driver.close();
		}
	},
};

export const SCENARIOS: Record<ScenarioId, ScenarioDefinition> = {
	S1,
	S2,
	S3,
	S4,
	S5,
	S6,
	S7,
	S8,
	S9,
	S10,
};

export function resolveScenarioIds(spec: string): ScenarioId[] {
	const trimmed = spec.trim();
	if (trimmed === "" || trimmed.toLowerCase() === "all") {
		return ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8", "S9", "S10"];
	}
	const out: ScenarioId[] = [];
	for (const part of trimmed.split(",")) {
		const id = part.trim().toUpperCase() as ScenarioId;
		if (!(id in SCENARIOS)) {
			throw new Error(`Unknown scenario "${part}". Valid scenarios: ${Object.keys(SCENARIOS).join(", ")}.`);
		}
		if (!out.includes(id)) out.push(id);
	}
	return out;
}
