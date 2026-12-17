// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * CLI entrypoint for the Phase 0.3 deterministic S1–S10 prefix-cache replay benchmark
 * and scoreboard command.
 *
 * Usage:
 *   node --import tsx scripts/evals/prefix-cache-bench/run.ts \
 *     --mode <fixture|live> --route <conn/model> --scenarios <all|S1,S2,...> \
 *     --runs <N> --scale <quick|full> --out <dir> [options]
 *
 *   node --import tsx scripts/evals/prefix-cache-bench/run.ts \
 *     --compare <baseline.json> <candidate.json> [--out <dir>] [--json]
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	assertSafeOutDir,
	assertSafeTmpdir,
	createBenchHome,
	isGitDirty,
	resolveGitSha,
	SpendTracker,
} from "./isolation.js";
import {
	DEFAULT_FIXTURE_ROUTES,
	FIXTURE_HONESTY_NOTICE,
	resolveMockRouteProfile,
	startMockProviderCluster,
} from "./mock-providers.js";
import { resolveScenarioIds, SCENARIOS } from "./scenarios.js";
import {
	buildScoreboard,
	compareScoreboards,
	loadScoreboardJson,
	renderCompareMarkdown,
	renderScoreboardMarkdown,
	writeScoreboardArtifacts,
} from "./scoreboard.js";
import { discoverSessionIds, extractSessionMetrics } from "./telemetry.js";
import type { BenchCliOptions, BenchMode, BenchRunRecord, BenchScale, CompareCliOptions } from "./types.js";
import { BENCH_SCHEMA_VERSION } from "./types.js";

function usage(): string {
	return [
		"Prefix-Cache Replay Benchmark & Scoreboard CLI (Phase 0.3)",
		"",
		"Benchmark mode:",
		"  node --import tsx scripts/evals/prefix-cache-bench/run.ts \\",
		"    --mode <fixture|live> [--route <conn/model> ...] \\",
		"    [--scenarios <all|S1,S2,...>] [--runs <N>] [--scale <quick|full>] \\",
		"    --out <dir> [--seed-home <dir>] [--spend-cap-usd <N>] \\",
		"    [--allow-local-swap] [--ttl-wait-sec <N>] [--fixture-ttl-ms <N>] \\",
		"    [--fixture-prefill-ms-per-ktok <N>] [--timeout-ms <N>] \\",
		"    [--keep-scratch] [--worktree <dir>]",
		"",
		"Compare mode:",
		"  node --import tsx scripts/evals/prefix-cache-bench/run.ts \\",
		"    --compare <baseline.json> <candidate.json> [--out <dir>] [--json]",
		"",
	].join("\n");
}

function parseArgs(
	argv: readonly string[],
): { kind: "help" } | { kind: "compare"; opts: CompareCliOptions } | { kind: "bench"; opts: BenchCliOptions } {
	if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
		return { kind: "help" };
	}

	const compareIdx = argv.indexOf("--compare");
	if (compareIdx !== -1) {
		const baselinePath = argv[compareIdx + 1];
		const candidatePath = argv[compareIdx + 2];
		if (!baselinePath || !candidatePath || baselinePath.startsWith("--") || candidatePath.startsWith("--")) {
			throw new Error("--compare requires two positional paths: --compare <baseline.json> <candidate.json>");
		}
		let outDir: string | undefined;
		let json = false;
		for (let i = 0; i < argv.length; i += 1) {
			if (i === compareIdx || i === compareIdx + 1 || i === compareIdx + 2) continue;
			const arg = argv[i];
			if (arg === "--json") json = true;
			else if (arg === "--out") outDir = argv[++i];
			else throw new Error(`Unknown flag in --compare mode: ${arg}`);
		}
		return {
			kind: "compare",
			opts: {
				baselinePath: resolve(baselinePath),
				candidatePath: resolve(candidatePath),
				...(outDir ? { outDir: resolve(outDir) } : {}),
				json,
			},
		};
	}

	let mode: BenchMode | undefined;
	const routes: string[] = [];
	let scenariosSpec = "all";
	let runs = 3;
	let scale: BenchScale = "quick";
	let outDir = "";
	let seedHome: string | undefined = process.env.PANCODE_EVAL_SEED_HOME;
	let spendCapUsd = 2.0;
	let allowLocalSwap = false;
	let ttlWaitSec = 310;
	let fixtureTtlMs = 2000;
	let fixturePrefillMsPerKtok = 0;
	let keepScratch = false;
	let worktree = process.cwd();
	let timeoutMs = 120_000;

	const take = (flag: string, index: number): string => {
		const val = argv[index + 1];
		if (val === undefined || val.startsWith("--")) {
			throw new Error(`Flag ${flag} requires a value.`);
		}
		return val;
	};

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i] ?? "";
		switch (arg) {
			case "--mode": {
				const v = take(arg, i++);
				if (v !== "fixture" && v !== "live") throw new Error(`Invalid --mode "${v}" (expected fixture|live).`);
				mode = v;
				break;
			}
			case "--route":
				routes.push(take(arg, i++));
				break;
			case "--scenarios":
				scenariosSpec = take(arg, i++);
				break;
			case "--runs": {
				const n = Number.parseInt(take(arg, i++), 10);
				if (!Number.isSafeInteger(n) || n < 1) throw new Error("--runs must be a positive integer.");
				runs = n;
				break;
			}
			case "--scale": {
				const v = take(arg, i++);
				if (v !== "quick" && v !== "full") throw new Error(`Invalid --scale "${v}" (expected quick|full).`);
				scale = v;
				break;
			}
			case "--out":
				outDir = take(arg, i++);
				break;
			case "--seed-home":
				seedHome = take(arg, i++);
				break;
			case "--spend-cap-usd": {
				const n = Number.parseFloat(take(arg, i++));
				if (!Number.isFinite(n) || n < 0) throw new Error("--spend-cap-usd must be a non-negative number.");
				spendCapUsd = n;
				break;
			}
			case "--allow-local-swap":
				allowLocalSwap = true;
				break;
			case "--ttl-wait-sec": {
				const n = Number.parseInt(take(arg, i++), 10);
				if (!Number.isSafeInteger(n) || n < 1) throw new Error("--ttl-wait-sec must be a positive integer.");
				ttlWaitSec = n;
				break;
			}
			case "--fixture-ttl-ms": {
				const n = Number.parseInt(take(arg, i++), 10);
				if (!Number.isSafeInteger(n) || n < 100) throw new Error("--fixture-ttl-ms must be >= 100.");
				fixtureTtlMs = n;
				break;
			}
			case "--fixture-prefill-ms-per-ktok": {
				const n = Number.parseFloat(take(arg, i++));
				if (!Number.isFinite(n) || n < 0) throw new Error("--fixture-prefill-ms-per-ktok must be >= 0.");
				fixturePrefillMsPerKtok = n;
				break;
			}
			case "--timeout-ms": {
				const n = Number.parseInt(take(arg, i++), 10);
				if (!Number.isSafeInteger(n) || n < 5000) throw new Error("--timeout-ms must be >= 5000.");
				timeoutMs = n;
				break;
			}
			case "--keep-scratch":
				keepScratch = true;
				break;
			case "--worktree":
				worktree = resolve(take(arg, i++));
				break;
			default:
				throw new Error(`Unknown argument: ${arg}`);
		}
	}

	if (!mode) throw new Error("--mode <fixture|live> is required.");
	if (!outDir) throw new Error("--out <dir> is required.");
	if (mode === "fixture" && seedHome && argv.includes("--seed-home")) {
		throw new Error("--seed-home is forbidden in fixture mode.");
	}
	if (mode === "live" && routes.length === 0) {
		throw new Error("At least one --route <connection/model> is required in live mode.");
	}

	const finalRoutes = routes.length > 0 ? routes : [...DEFAULT_FIXTURE_ROUTES];

	return {
		kind: "bench",
		opts: {
			mode,
			routes: finalRoutes,
			scenarios: resolveScenarioIds(scenariosSpec),
			runs,
			scale,
			outDir,
			...(mode === "live" && seedHome ? { seedHome: resolve(seedHome) } : {}),
			spendCapUsd,
			allowLocalSwap,
			ttlWaitSec,
			fixtureTtlMs,
			fixturePrefillMsPerKtok,
			keepScratch,
			worktree,
			timeoutMs,
		},
	};
}

async function runCompare(opts: CompareCliOptions): Promise<number> {
	const baseline = loadScoreboardJson(opts.baselinePath);
	const candidate = loadScoreboardJson(opts.candidatePath);
	const result = compareScoreboards(baseline, candidate);
	const md = renderCompareMarkdown(result);

	if (opts.outDir) {
		const safeOut = assertSafeOutDir(opts.outDir, process.cwd());
		mkdirSync(safeOut, { recursive: true, mode: 0o700 });
		writeFileSync(join(safeOut, "compare.json"), `${JSON.stringify(result, null, 2)}\n`, "utf8");
		writeFileSync(join(safeOut, "compare.md"), md, "utf8");
	}

	if (opts.json) {
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	} else {
		process.stdout.write(md);
	}
	return result.exitCode;
}

async function runBenchmark(opts: BenchCliOptions): Promise<number> {
	const tmpRoot = assertSafeTmpdir(opts.worktree);
	const outDir = assertSafeOutDir(opts.outDir, opts.worktree);

	const distCliPath = join(opts.worktree, "dist", "cli", "index.js");
	if (!existsSync(distCliPath)) {
		throw new Error(`Built PanCode CLI not found at ${distCliPath}. Run \`pnpm run build\` in ${opts.worktree} first.`);
	}

	const gitSha = resolveGitSha(opts.worktree);
	if (isGitDirty(opts.worktree)) {
		process.stderr.write(
			`[prefix-cache-bench] warning: worktree ${opts.worktree} has uncommitted changes (gitSha=${gitSha})\n`,
		);
	}

	const spendTracker = new SpendTracker(opts.spendCapUsd);
	const runRecords: BenchRunRecord[] = [];

	for (const route of opts.routes) {
		const [primaryConn = "default", ...modelParts] = route.split("/");
		const primaryModel = modelParts.join("/") || "default-model";
		const secondaryModelId = `${primaryModel}-alt`;

		for (const scenarioId of opts.scenarios) {
			const scenario = SCENARIOS[scenarioId];

			for (let replicate = 1; replicate <= opts.runs; replicate += 1) {
				const runId = `${scenarioId}-${route.replace(/[^a-zA-Z0-9._-]/gu, "_")}-r${replicate}`;
				const startedAt = new Date().toISOString();
				const t0 = Date.now();

				if (opts.mode === "live" && spendTracker.isExceeded()) {
					runRecords.push({
						schemaVersion: BENCH_SCHEMA_VERSION,
						runId,
						mode: opts.mode,
						route,
						scenario: scenarioId,
						scale: opts.scale,
						replicate,
						gitSha,
						startedAt,
						elapsedMs: 0,
						sessionIds: [],
						status: "skipped_spend_cap",
						skipReason: `Cumulative settled spend ($${spendTracker.totalSpentUsd().toFixed(4)}) reached --spend-cap-usd ($${opts.spendCapUsd.toFixed(2)})`,
						notes: [],
						oracle: { passed: true, checks: [{ name: "spend_cap", passed: true, detail: "skipped_spend_cap" }] },
						metrics: null,
					});
					continue;
				}

				// Start a fresh loopback mock cluster per run in fixture mode so caches are 100% isolated.
				const mockCluster =
					opts.mode === "fixture"
						? await startMockProviderCluster(
								[
									resolveMockRouteProfile(route, {
										...(scenario.fixtureContextWindow !== undefined ? { contextWindow: scenario.fixtureContextWindow } : {}),
									}),
								],
								{
									ttlMs: scenarioId === "S6" ? opts.fixtureTtlMs : 600_000,
									prefillMsPerKtok: opts.fixturePrefillMsPerKtok,
									secondaryModelId,
								},
							)
						: null;

				const baseSettingsOverlay: Record<string, unknown> = {
					...(mockCluster ? { connections: mockCluster.connectionsConfig } : {}),
					routes: {
						main: { to: [route] },
						agents: { to: [route] },
						side: { to: [route] },
						...(scenarioId === "S10"
							? {
									decide: {
										to: [opts.mode === "fixture" ? "systemone-mock/systemone-mock-v1" : route],
									},
								}
							: {}),
					},
					...scenario.settingsOverlay({
						mode: opts.mode,
						route,
						primaryConn,
						primaryModel,
					}),
				};

				const benchHome = createBenchHome({
					tmpRoot,
					runId,
					mode: opts.mode,
					...(opts.seedHome ? { seedHome: opts.seedHome } : {}),
					settingsOverlay: baseSettingsOverlay,
					...(opts.mode === "live" ? { sessionCostUsd: spendTracker.remainingUsd() } : {}),
					keepScratch: opts.keepScratch,
				});

				const repoDir = join(benchHome.rootDir, "repo");
				try {
					scenario.buildRepo(repoDir);
					const outcome = await scenario.run({
						scenario: scenarioId,
						mode: opts.mode,
						scale: opts.scale,
						route,
						secondaryModelId,
						distCliPath,
						repoDir,
						stateDir: benchHome.stateDir,
						env: benchHome.env,
						allowLocalSwap: opts.allowLocalSwap,
						ttlWaitSec: opts.ttlWaitSec,
						fixtureTtlMs: opts.fixtureTtlMs,
						timeoutMs: opts.timeoutMs,
						...(mockCluster ? { resetMockCaches: mockCluster.resetCaches } : {}),
					});

					const discoveredIds = outcome.sessionIds.length > 0 ? outcome.sessionIds : discoverSessionIds(benchHome.stateDir);

					const metrics = outcome.status === "completed" ? extractSessionMetrics(benchHome.stateDir, discoveredIds) : null;
					const oracle = (() => {
						if (outcome.status === "failed") {
							const res = outcome.verifyOracle(metrics);
							return res.passed
								? {
										passed: false,
										checks: [
											...res.checks,
											{
												name: "execution",
												passed: false,
												detail: outcome.notes.join("; ") || "scenario returned status=failed",
											},
										],
									}
								: res;
						}
						if (outcome.status === "completed") {
							return metrics !== null
								? outcome.verifyOracle(metrics)
								: { passed: false, checks: [{ name: "telemetry_present", passed: false, detail: "no telemetry" }] };
						}
						return {
							passed: true,
							checks: [{ name: outcome.status, passed: true, detail: outcome.skipReason ?? outcome.status }],
						};
					})();

					if (metrics) {
						spendTracker.record(route, metrics.totalUsd, metrics.totalUsdIncomplete);
					}

					runRecords.push({
						schemaVersion: BENCH_SCHEMA_VERSION,
						runId,
						mode: opts.mode,
						route,
						scenario: scenarioId,
						scale: opts.scale,
						replicate,
						gitSha,
						startedAt,
						elapsedMs: Date.now() - t0,
						sessionIds: discoveredIds,
						status: outcome.status,
						...(outcome.skipReason ? { skipReason: outcome.skipReason } : {}),
						notes: outcome.notes,
						oracle,
						metrics,
					});
				} catch (error) {
					const msg = error instanceof Error ? error.message : String(error);
					runRecords.push({
						schemaVersion: BENCH_SCHEMA_VERSION,
						runId,
						mode: opts.mode,
						route,
						scenario: scenarioId,
						scale: opts.scale,
						replicate,
						gitSha,
						startedAt,
						elapsedMs: Date.now() - t0,
						sessionIds: discoverSessionIds(benchHome.stateDir),
						status: "failed",
						notes: [`Runtime error: ${msg}`],
						oracle: { passed: false, checks: [{ name: "execution", passed: false, detail: msg.slice(0, 300) }] },
						metrics: null,
					});
				} finally {
					if (mockCluster) await mockCluster.close();
					benchHome.cleanup();
				}
			}
		}
	}

	const board = buildScoreboard({
		runs: runRecords,
		gitSha,
		command: [process.execPath, "--import", "tsx", ...process.argv.slice(1)],
		mode: opts.mode,
		scale: opts.scale,
		runsPerCell: opts.runs,
		metadata: {
			...(opts.mode === "fixture" ? { fixtureHonestyNotice: FIXTURE_HONESTY_NOTICE } : {}),
			noiseBandFormula: "",
			...(opts.mode === "live" ? { spendCapUsd: opts.spendCapUsd } : {}),
			cumulativeSpentUsd: spendTracker.totalSpentUsd(),
			unpricedRoutesWarned: spendTracker.unpricedRoutes(),
		},
	});

	const markdown = renderScoreboardMarkdown(board);
	writeScoreboardArtifacts(outDir, runRecords, board, markdown);
	process.stdout.write(markdown);

	const anyFailed = runRecords.some((r) => r.status === "failed" || (r.status === "completed" && !r.oracle.passed));
	return anyFailed ? 1 : 0;
}

async function main(): Promise<void> {
	try {
		const parsed = parseArgs(process.argv.slice(2));
		if (parsed.kind === "help") {
			process.stdout.write(usage());
			process.exitCode = 0;
			return;
		}
		if (parsed.kind === "compare") {
			process.exitCode = await runCompare(parsed.opts);
			return;
		}
		process.exitCode = await runBenchmark(parsed.opts);
	} catch (error) {
		process.stderr.write(`[prefix-cache-bench] error: ${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	}
}

void main();
