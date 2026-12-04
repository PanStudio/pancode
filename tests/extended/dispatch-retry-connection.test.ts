// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { resolveDispatchConnection } from "../../src/domains/dispatch/connection-resolution.js";
import type { DispatchRequest } from "../../src/domains/dispatch/contract.js";
import { recordFleetPreflight } from "../../src/domains/dispatch/fleet-preflight.js";
import { declaredScopeIntent } from "../../src/domains/dispatch/intent.js";
import {
	createFleetPlacementPreviewResolver,
	createFleetPlacementResolver,
} from "../../src/domains/dispatch/placement.js";
import { approvedRouteCandidates } from "../../src/domains/dispatch/route-approval.js";
import {
	createRouteObserver,
	type RouteObserver,
	type RouteReadinessEvidence,
} from "../../src/domains/dispatch/route-observer.js";
import { forecastRoute } from "../../src/domains/dispatch/route-policy.js";
import { defaultRoutingIntent } from "../../src/domains/dispatch/routing-intent.js";
import type { SpawnedWorker, SpawnedWorkerResult, WorkerSpec } from "../../src/domains/dispatch/worker-spawn.js";
import { endpointIdentityHash } from "../../src/lib/worker-wire/protocol.js";
import { makeDispatchBundle, observedReadEvents } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

const REQUEST: DispatchRequest = {
	agentId: "scout",
	executionRole: "explorer",
	task: "Inspect isolated fixture evidence.",
	requestOrigin: "internal",
	resultContractOverride: { kind: "provenance-report" },
};

const HTTP_503 = "HTTP 503 Service Unavailable";
const OVERFLOW =
	"[worker] provider error: exceed_context_size_error: request (9000 tokens) exceeds the available context size (8192 tokens), try increasing it";

/** Route evidence every candidate passes active readiness with, so the resolver can approve an envelope. */
function readyRouteObserver(): RouteObserver {
	const real = createRouteObserver({});
	const observations = Array.from({ length: 40 }, () => ({
		qualityLabel: "pass" as const,
		reliability: "success" as const,
		firstPass: true,
		completedCostUsd: 0.01,
		completedEndToEndMs: 1000,
		cacheRead: null,
		queueWaitMs: 0,
	}));
	const evidence: RouteReadinessEvidence = {
		observations,
		forecast: forecastRoute({ observations, attempts: [] }),
		readiness: {
			hardConstraintValidity: 1,
			integrityFailures: 0,
			costUpperBoundUsd: 0.01,
			factsFresh: true,
			decisionP95Ms: 0,
		},
	};
	return {
		observe: (input) => real.observe(input),
		readinessWindow: () => ({ forRoute: () => evidence }),
		recordOutcome: (id, outcome) => real.recordOutcome(id, outcome),
		summary: () => real.summary(),
	};
}

/**
 * A bundle whose workers finish at once: `failure` (a 503 by default) on any
 * target in `failing`, success elsewhere. `spawned` lists the target each
 * worker ran on. `windows` sets each target's context window.
 */
async function retryFleet(
	connectionIds: ReadonlyArray<string>,
	failing: ReadonlySet<string>,
	vision: ReadonlySet<string>,
	options: {
		failure?: string;
		/** A typed outcome code each failing worker reports before it exits. */
		failureCode?: string;
		windows?: Readonly<Record<string, number>>;
		maxRetries?: number;
		report?: object;
		models?: ReadonlyArray<string>;
		onSpawn?: (spec: WorkerSpec) => void;
		/** The succeeding worker reads once, so its provenance report meets the observed-evidence obligation. */
		observes?: boolean;
		/** Active routing for researchers at the balanced posture, with every route ready. */
		adaptive?: boolean;
	} = {},
) {
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.safety.sandbox = "off";
	settings.connections = connectionIds.map((id) => ({
		id,
		runtime: "openai",
		defaultModel: "gpt-4o",
		...(options.models !== undefined ? { wireModels: [...options.models] } : {}),
	}));
	settings.fleet.default.connection = "default";
	settings.fleet.default.model = "gpt-4o";
	settings.fleet.retry.maxRetries = options.maxRetries ?? 1;
	if (options.adaptive === true) {
		settings.fleet.adaptiveRouting = { roles: ["explorer"], postures: ["balanced"], agentRoles: [] };
		// Active routing admits only routes a fresh probe proved; one local fact serves every model of each target.
		const probedAt = new Date().toISOString();
		recordFleetPreflight([
			{
				hostId: "local",
				host: "localhost",
				projectRoot: process.cwd(),
				ok: true,
				checkedAt: probedAt,
				localVersion: "test",
				remoteVersion: null,
				detail: null,
				checks: { reachable: true, pancodePresent: true, versionMatch: true, pathParity: true, stateDirWritable: true },
				connections: connectionIds.map((connectionId) => ({
					hostId: "local",
					connectionId,
					reachable: "true" as const,
					runtimeCompatible: "true" as const,
					modelAvailable: "true" as const,
					modelResident: "unknown" as const,
					endpointIdentityHash: endpointIdentityHash(undefined),
					wireModelId: null,
					probedAt,
					probeDurationMs: 1,
				})),
				resources: null,
				sandbox: null,
			},
		]);
	}
	const context = dispatchStubContext({ settings });
	const providers = context.getContract("providers");
	for (const status of providers?.list() ?? []) {
		status.capabilities.vision = vision.has(status.connection.id);
		const window = options.windows?.[status.connection.id];
		if (window !== undefined) status.capabilities.contextWindow = window;
	}
	const spawned: string[] = [];
	const bundle = makeDispatchBundle(context, {
		heartbeatIntervalMs: 3_600_000,
		...(options.adaptive === true ? { routeObserver: readyRouteObserver() } : {}),
		spawnWorker: (spec) => {
			spawned.push(spec.connection.id);
			options.onSpawn?.(spec);
			const result: SpawnedWorkerResult = failing.has(spec.connection.id)
				? { exitCode: 1, signal: null, stderrTail: options.failure ?? HTTP_503 }
				: { exitCode: 0, signal: null };
			const worker: SpawnedWorker = {
				pid: null,
				promise: Promise.resolve(result),
				heartbeatAt: { current: Date.now(), monotonic: performance.now() },
				abort: () => {},
				send: () => true,
				events: (async function* () {
					if (result.exitCode !== 0 && options.failureCode !== undefined)
						yield { type: "pancode_run_outcome", payload: { outcomeCode: options.failureCode } };
					if (result.exitCode === 0 && options.observes === true) for (const event of observedReadEvents()) yield event;
					if (result.exitCode === 0)
						yield {
							type: "message_end",
							message: {
								role: "assistant",
								stopReason: "stop",
								content: JSON.stringify(options.report ?? { confirmedFacts: [], missingEvidence: [], nextInspections: [] }),
							},
						};
				})(),
			};
			return worker;
		},
	});
	await bundle.extension.start();
	const waitForSpawns = async (count: number): Promise<void> => {
		for (let i = 0; i < 200 && spawned.length < count; i++) await new Promise((resolve) => setTimeout(resolve, 25));
		// Let the last attempt settle before the bundle stops.
		await new Promise((resolve) => setTimeout(resolve, 50));
	};
	return { bundle, spawned, waitForSpawns };
}

describe("retry target selection", () => {
	let scratch: IsolatedPancodeEnv;
	beforeEach(async () => {
		scratch = await isolatePancodeEnv("pancode-retry-target-");
	});
	afterEach(() => scratch.restore());

	it("skips an alternate target that lacks a required capability", async () => {
		const fleet = await retryFleet(["default", "plain", "seeing"], new Set(["default"]), new Set(["default", "seeing"]));
		try {
			const first = await fleet.bundle.contract.dispatch({
				...REQUEST,
				cwd: scratch.dir,
				requiredCapabilities: ["vision"],
			});
			await first.finalPromise;
			await fleet.waitForSpawns(2);
			deepStrictEqual(fleet.spawned, ["default", "seeing"]);
		} finally {
			await fleet.bundle.extension.stop?.();
		}
	});

	it("skips an alternate target whose breaker is open", async () => {
		const fleet = await retryFleet(["default", "sick", "good"], new Set(["default", "sick"]), new Set());
		try {
			// A pinned run trips the breaker on sick; its exact retry stays on sick.
			const pinned = await fleet.bundle.contract.dispatch({ ...REQUEST, cwd: scratch.dir, connection: "sick" });
			await pinned.finalPromise;
			await fleet.waitForSpawns(2);
			const first = await fleet.bundle.contract.dispatch({ ...REQUEST, cwd: scratch.dir });
			await first.finalPromise;
			await fleet.waitForSpawns(4);
			deepStrictEqual(fleet.spawned, ["sick", "sick", "default", "good"]);
		} finally {
			await fleet.bundle.extension.stop?.();
		}
	});

	it("keeps automatic failover for the retry after one that moved the target", async () => {
		const fleet = await retryFleet(["default", "second", "third"], new Set(["default", "second"]), new Set(), {
			maxRetries: 2,
		});
		try {
			const first = await fleet.bundle.contract.dispatch({ ...REQUEST, cwd: scratch.dir });
			await fleet.bundle.contract.assignments?.get(first.runId)?.terminal;
			deepStrictEqual(fleet.spawned, ["default", "second", "third"]);
		} finally {
			await fleet.bundle.extension.stop?.();
		}
	});

	it("does not rerun the model that left its obligation unmet when no other model is eligible (ruling 5)", async () => {
		// Two targets serving one model: another target is not another model.
		const fleet = await retryFleet(["default", "other"], new Set(), new Set());
		try {
			const scope = declaredScopeIntent({ readRoots: ["src/"] });
			ok(scope.ok);
			const settle = async (request: Partial<DispatchRequest>) => {
				const first = await fleet.bundle.contract.dispatch({
					...REQUEST,
					cwd: scratch.dir,
					intent: scope.intent,
					...request,
				});
				await fleet.bundle.contract.assignments?.get(first.runId)?.terminal;
				return fleet.bundle.contract.assignments?.get(first.runId);
			};
			const pinned = await settle({ connection: "default" });
			deepStrictEqual(fleet.spawned, ["default"]);
			strictEqual(pinned?.status, "failed");
			strictEqual(
				pinned?.outcomeDetail,
				"obligation observed-evidence unmet, not retried because the route is explicitly pinned to default/gpt-4o",
			);
			const automatic = await settle({});
			deepStrictEqual(fleet.spawned, ["default", "default"], "one attempt, no second spawn");
			strictEqual(automatic?.status, "failed");
			strictEqual(
				automatic?.outcomeDetail,
				"obligation observed-evidence unmet, not retried because there is no other eligible model (default/gpt-4o left it unmet)",
			);
		} finally {
			await fleet.bundle.extension.stop?.();
		}
	});

	it("moves a free obligation retry sealed at failover none to another model, past a refused one; a sealed route or a model pin stays", async () => {
		// Tool admission stamps the resolved route and seals failover none on every request; only `routeFree` says it moved.
		const models: string[] = [];
		const fleet = await retryFleet(["default"], new Set(), new Set(), {
			models: ["gpt-4o-mini", "gpt-4.1"],
			onSpawn: (spec) => {
				models.push(spec.wireModelId);
				if (spec.wireModelId === "gpt-4o-mini") throw new Error("gpt-4o-mini refused the launch");
			},
		});
		try {
			const scope = declaredScopeIntent({ readRoots: ["src/"] });
			ok(scope.ok);
			const settle = async (pins: { connection?: string }, free: boolean) => {
				models.length = 0;
				const first = await fleet.bundle.contract.dispatch({
					...REQUEST,
					cwd: scratch.dir,
					intent: scope.intent,
					connection: "default",
					model: "gpt-4o",
					host: "local",
					failover: "none",
					routingIntent: defaultRoutingIntent(pins),
					...(free ? { routeFree: true as const } : {}),
				});
				await fleet.bundle.contract.assignments?.get(first.runId)?.terminal;
				return fleet.bundle.contract.assignments?.get(first.runId);
			};
			const stays =
				"obligation observed-evidence unmet, not retried because the route is explicitly pinned to default/gpt-4o";
			const pinned = await settle({ connection: "default" }, false);
			deepStrictEqual(models, ["gpt-4o"], "an explicit pin never moves");
			strictEqual(pinned?.outcomeDetail, stays);
			// An approved Scout continuation: balanced posture, sealed tuple, failover none, no envelope.
			const sealed = await settle({}, false);
			deepStrictEqual(models, ["gpt-4o"], "a plan-sealed route never moves");
			strictEqual(sealed?.outcomeDetail, stays);
			// `run --agent --model`: a caller model pin with no failover field, which reads as automatic failover.
			models.length = 0;
			const cli = await fleet.bundle.contract.dispatch({
				...REQUEST,
				cwd: scratch.dir,
				intent: scope.intent,
				model: "gpt-4o",
			});
			await fleet.bundle.contract.assignments?.get(cli.runId)?.terminal;
			deepStrictEqual(models, ["gpt-4o"], "a model pin never moves");
			strictEqual(fleet.bundle.contract.assignments?.get(cli.runId)?.outcomeDetail, stays);
			await settle({}, true);
			deepStrictEqual(models, ["gpt-4o", "gpt-4o-mini", "gpt-4.1"], "one retry, on the next other model");
		} finally {
			await fleet.bundle.extension.stop?.();
		}
		// An authenticated approved envelope: admission refuses the first other-model candidate, the next takes the retry.
		const approvedModels: string[] = [];
		let refused = "";
		const approved = await retryFleet(["default"], new Set(), new Set(), {
			models: ["gpt-4o-mini", "gpt-4.1"],
			adaptive: true,
			onSpawn: (spec) => {
				approvedModels.push(spec.wireModelId);
				if (spec.wireModelId === refused) throw new Error(`${refused} refused the launch`);
			},
		});
		try {
			const scope = declaredScopeIntent({ readRoots: ["src/"] });
			ok(scope.ok);
			const request: DispatchRequest = {
				...REQUEST,
				cwd: scratch.dir,
				intent: scope.intent,
				failover: "approved",
				routingIntent: defaultRoutingIntent({}),
			};
			const approval = approved.bundle.contract.preview?.(request).routeApproval ?? null;
			ok(approval !== null, "the resolver approves an active envelope");
			const envelope = approvedRouteCandidates(approval);
			const failedModel = envelope[0]?.model;
			const others = [...new Set(envelope.map((candidate) => candidate.model))].filter((model) => model !== failedModel);
			strictEqual(others.length, 2, "two other models in the envelope");
			refused = others[0] as string;
			const first = await approved.bundle.contract.dispatch({
				...request,
				routeApproval: approval,
				allowedCandidates: envelope,
			});
			await approved.bundle.contract.assignments?.get(first.runId)?.terminal;
			deepStrictEqual(approvedModels, [failedModel, ...others], "one retry, past the refused candidate");
		} finally {
			await approved.bundle.extension.stop?.();
		}
	});

	it("retries an idle builder's unmet obligation on another model in its kept task worktree", async () => {
		const repo = join(scratch.dir, "repo");
		mkdirSync(repo);
		const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
		git("init", "-q");
		git("config", "user.name", "Contract");
		git("config", "user.email", "contract@example.invalid");
		writeFileSync(join(repo, "base.txt"), "base");
		git("add", ".");
		git("commit", "-qm", "base");
		const trees: Array<{ path: string | undefined; present: boolean; model: string }> = [];
		const fleet = await retryFleet(["default"], new Set(), new Set(), {
			report: {
				completion: { state: "done", limitations: [], unverified: [] },
				mutatedPaths: [],
				validations: [],
				summary: "nothing to change",
			},
			models: ["gpt-4o-mini"],
			onSpawn: (spec) => {
				const path = spec.taskWorktree?.path;
				trees.push({ path, present: path !== undefined && existsSync(path), model: spec.wireModelId });
			},
		});
		try {
			const first = await fleet.bundle.contract.dispatch({
				agentId: "coder",
				executionRole: "builder",
				task: "Fix base.txt.",
				requestOrigin: "internal",
				cwd: repo,
				worktree: true,
			});
			await fleet.bundle.contract.assignments?.get(first.runId)?.terminal;
			strictEqual(trees.length, 2, "the unmet obligation retries once");
			ok(trees[0]?.path !== undefined);
			deepStrictEqual(
				trees.map((tree) => tree.model),
				["gpt-4o", "gpt-4o-mini"],
				"the retry runs on the other model",
			);
			deepStrictEqual(
				trees[1],
				{ path: trees[0]?.path, present: true, model: "gpt-4o-mini" },
				"the retry runs in the kept worktree",
			);
			strictEqual(existsSync(trees[0].path), false, "the idle worktree goes once no retry remains");
		} finally {
			await fleet.bundle.extension.stop?.();
		}
	});

	it("preserves agent-bound profile connection, model, and thinkingLevel on obligation retry instead of downgrading (item 345)", async () => {
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.safety.sandbox = "off";
		settings.connections = [
			{
				id: "copilot-std",
				runtime: "openai",
				defaultModel: "claude-opus-5.5",
				capabilities: { reasoning: true },
			},
			{
				id: "copilot-haiku",
				runtime: "openai",
				defaultModel: "claude-haiku-5.5",
			},
		];
		settings.fleet.default = { connection: "copilot-std", model: "claude-opus-5.5", thinkingLevel: "low" };
		settings.fleet.profiles = {
			opus: { connection: "copilot-std", model: "claude-opus-5.5", thinkingLevel: "xhigh" },
			haiku: { connection: "copilot-haiku", model: "claude-haiku-5.5", thinkingLevel: "low" },
		};
		settings.fleet.agentProfiles = { reviewer: "opus" };
		settings.fleet.retry.maxRetries = 1;

		const context = dispatchStubContext({ settings });
		for (const status of context.getContract("providers")?.list() ?? []) {
			if (status.connection.id === "copilot-std") {
				status.capabilities.reasoning = true;
				status.capabilities.reasoningLevels = ["off", "low", "medium", "high", "xhigh"];
			}
		}
		const attempts: Array<{ connection: string; model: string; thinkingLevel: string | undefined }> = [];
		const bundle = makeDispatchBundle(context, {
			heartbeatIntervalMs: 3_600_000,
			spawnWorker: (spec) => {
				const attemptNumber = attempts.length + 1;
				attempts.push({
					connection: spec.connection.id,
					model: spec.wireModelId,
					thinkingLevel: spec.thinkingLevel,
				});
				return {
					pid: null,
					promise: Promise.resolve({ exitCode: 0, signal: null }),
					heartbeatAt: { current: Date.now(), monotonic: performance.now() },
					abort: () => {},
					send: () => true,
					events: (async function* () {
						// Attempt 1 leaves cited-evidence unmet (pass without observing anything); attempt 2 observes evidence and passes.
						if (attemptNumber >= 2) {
							for (const event of observedReadEvents()) yield event;
						}
						yield {
							type: "message_end",
							message: {
								role: "assistant",
								stopReason: "stop",
								content: JSON.stringify({
									verdict: "pass",
									checks: [{ name: "fixture-inspection", passed: true, evidence: "src/fixture.ts:1 verified" }],
								}),
							},
						};
					})(),
				};
			},
		});
		await bundle.extension.start();
		try {
			const scope = declaredScopeIntent({ readRoots: ["src/"] });
			ok(scope.ok);
			const first = await bundle.contract.dispatch({
				agentId: "reviewer",
				executionRole: "reviewer",
				task: "Review isolated fixture evidence.",
				requestOrigin: "internal",
				cwd: scratch.dir,
				intent: scope.intent,
			});
			await bundle.contract.assignments?.get(first.runId)?.terminal;
			const assignment = bundle.contract.assignments?.get(first.runId);
			strictEqual(assignment?.status, "succeeded");
			deepStrictEqual(attempts, [
				{ connection: "copilot-std", model: "claude-opus-5.5", thinkingLevel: "xhigh" },
				{ connection: "copilot-std", model: "claude-opus-5.5", thinkingLevel: "xhigh" },
			]);
		} finally {
			await bundle.extension.stop?.();
		}
	});

	it("preserves explicit req.workerProfile binding on obligation retry without switching to another connection (item 345)", async () => {
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.safety.sandbox = "off";
		settings.connections = [
			{
				id: "copilot-std",
				runtime: "openai",
				defaultModel: "claude-opus-5.5",
				capabilities: { reasoning: true },
			},
			{
				id: "copilot-haiku",
				runtime: "openai",
				defaultModel: "claude-haiku-5.5",
			},
		];
		settings.fleet.default = { connection: "copilot-std", model: "claude-opus-5.5", thinkingLevel: "low" };
		settings.fleet.profiles = {
			opus: { connection: "copilot-std", model: "claude-opus-5.5", thinkingLevel: "xhigh" },
			haiku: { connection: "copilot-haiku", model: "claude-haiku-5.5", thinkingLevel: "low" },
		};
		settings.fleet.agentProfiles = {};
		settings.fleet.retry.maxRetries = 1;

		const context = dispatchStubContext({ settings });
		for (const status of context.getContract("providers")?.list() ?? []) {
			if (status.connection.id === "copilot-std") {
				status.capabilities.reasoning = true;
				status.capabilities.reasoningLevels = ["off", "low", "medium", "high", "xhigh"];
			}
		}
		const attempts: Array<{ connection: string; model: string; thinkingLevel: string | undefined }> = [];
		const bundle = makeDispatchBundle(context, {
			heartbeatIntervalMs: 3_600_000,
			spawnWorker: (spec) => {
				const attemptNumber = attempts.length + 1;
				attempts.push({
					connection: spec.connection.id,
					model: spec.wireModelId,
					thinkingLevel: spec.thinkingLevel,
				});
				return {
					pid: null,
					promise: Promise.resolve({ exitCode: 0, signal: null }),
					heartbeatAt: { current: Date.now(), monotonic: performance.now() },
					abort: () => {},
					send: () => true,
					events: (async function* () {
						if (attemptNumber >= 2) {
							for (const event of observedReadEvents()) yield event;
						}
						yield {
							type: "message_end",
							message: {
								role: "assistant",
								stopReason: "stop",
								content: JSON.stringify({ confirmedFacts: [], missingEvidence: [], nextInspections: [] }),
							},
						};
					})(),
				};
			},
		});
		await bundle.extension.start();
		try {
			const scope = declaredScopeIntent({ readRoots: ["src/"] });
			ok(scope.ok);
			const first = await bundle.contract.dispatch({
				...REQUEST,
				workerProfile: "opus",
				failover: "none",
				routeFree: true,
				cwd: scratch.dir,
				intent: scope.intent,
			});
			await bundle.contract.assignments?.get(first.runId)?.terminal;
			const assignment = bundle.contract.assignments?.get(first.runId);
			strictEqual(assignment?.status, "succeeded");
			deepStrictEqual(attempts, [
				{ connection: "copilot-std", model: "claude-opus-5.5", thinkingLevel: "xhigh" },
				{ connection: "copilot-std", model: "claude-opus-5.5", thinkingLevel: "xhigh" },
			]);
		} finally {
			await bundle.extension.stop?.();
		}
	});

	it("skips side-role, utility, and other-profile connections during failover and best-available fallback (item 345)", async () => {
		const buildSettings = (includeBackup: boolean) => {
			const settings = structuredClone(DEFAULT_SETTINGS);
			settings.safety.sandbox = "off";
			settings.connections = [
				{ id: "default", runtime: "openai", defaultModel: "gpt-4o" },
				{ id: "mem-haiku", runtime: "openai", defaultModel: "claude-haiku-5.5" },
				{ id: "judge-haiku", runtime: "openai", defaultModel: "claude-haiku-5.5" },
				{ id: "profile-haiku", runtime: "openai", defaultModel: "claude-haiku-5.5" },
				...(includeBackup ? [{ id: "backup", runtime: "openai", defaultModel: "gpt-4o" }] : []),
			];
			settings.fleet.default = { connection: "default", model: "gpt-4o", thinkingLevel: "off" };
			settings.fleet.profiles = {
				haiku: { connection: "profile-haiku", model: "claude-haiku-5.5", thinkingLevel: "low" },
			};
			settings.context.memory.connection = "mem-haiku";
			settings.safety.judge.connection = "judge-haiku";
			settings.fleet.retry.maxRetries = 1;
			return settings;
		};

		// Part 1: with a non-side-role backup present, failover skips memory/judge/other-profile connections and picks backup.
		const withBackupSettings = buildSettings(true);
		const withBackupSpawned: string[] = [];
		const withBackupBundle = makeDispatchBundle(dispatchStubContext({ settings: withBackupSettings }), {
			heartbeatIntervalMs: 3_600_000,
			spawnWorker: (spec) => {
				withBackupSpawned.push(spec.connection.id);
				const failed = spec.connection.id === "default";
				return {
					pid: null,
					promise: Promise.resolve(
						failed ? { exitCode: 1, signal: null, stderrTail: HTTP_503 } : { exitCode: 0, signal: null },
					),
					heartbeatAt: { current: Date.now(), monotonic: performance.now() },
					abort: () => {},
					send: () => true,
					events: (async function* () {
						if (!failed) {
							for (const event of observedReadEvents()) yield event;
							yield {
								type: "message_end",
								message: {
									role: "assistant",
									stopReason: "stop",
									content: JSON.stringify({ confirmedFacts: [], missingEvidence: [], nextInspections: [] }),
								},
							};
						}
					})(),
				};
			},
		});
		await withBackupBundle.extension.start();
		try {
			const first = await withBackupBundle.contract.dispatch({ ...REQUEST, cwd: scratch.dir });
			await withBackupBundle.contract.assignments?.get(first.runId)?.terminal;
			deepStrictEqual(withBackupSpawned, ["default", "backup"]);
		} finally {
			await withBackupBundle.extension.stop?.();
		}

		// Part 2: when only side-role/other-profile connections remain, connection failover retries default rather than jumping onto them.
		const noBackupSettings = buildSettings(false);
		const noBackupSpawned: string[] = [];
		const noBackupBundle = makeDispatchBundle(dispatchStubContext({ settings: noBackupSettings }), {
			heartbeatIntervalMs: 3_600_000,
			spawnWorker: (spec) => {
				noBackupSpawned.push(spec.connection.id);
				const failed = noBackupSpawned.length === 1;
				return {
					pid: null,
					promise: Promise.resolve(
						failed ? { exitCode: 1, signal: null, stderrTail: HTTP_503 } : { exitCode: 0, signal: null },
					),
					heartbeatAt: { current: Date.now(), monotonic: performance.now() },
					abort: () => {},
					send: () => true,
					events: (async function* () {
						if (!failed) {
							for (const event of observedReadEvents()) yield event;
							yield {
								type: "message_end",
								message: {
									role: "assistant",
									stopReason: "stop",
									content: JSON.stringify({ confirmedFacts: [], missingEvidence: [], nextInspections: [] }),
								},
							};
						}
					})(),
				};
			},
		});
		await noBackupBundle.extension.start();
		try {
			const first = await noBackupBundle.contract.dispatch({ ...REQUEST, cwd: scratch.dir });
			await noBackupBundle.contract.assignments?.get(first.runId)?.terminal;
			deepStrictEqual(noBackupSpawned, ["default", "default"]);
		} finally {
			await noBackupBundle.extension.stop?.();
		}

		// Part 3: pickBestAvailableWorker refuses to fall back a profile-bound worker onto side-role/other-profile connections.
		const downSettings = structuredClone(DEFAULT_SETTINGS);
		downSettings.connections = [
			{ id: "copilot-std", runtime: "openai", defaultModel: "claude-opus-5.5" },
			{ id: "mem-haiku", runtime: "openai", defaultModel: "claude-haiku-5.5" },
			{ id: "profile-haiku", runtime: "openai", defaultModel: "claude-haiku-5.5" },
		];
		downSettings.fleet.profiles = {
			opus: { connection: "copilot-std", model: "claude-opus-5.5", thinkingLevel: "xhigh" },
			haiku: { connection: "profile-haiku", model: "claude-haiku-5.5", thinkingLevel: "low" },
		};
		downSettings.fleet.agentProfiles = { reviewer: "opus" };
		downSettings.context.memory.connection = "mem-haiku";
		const downContext = dispatchStubContext({ settings: downSettings });
		const providers = downContext.getContract("providers");
		const agents = downContext.getContract("agents");
		ok(providers && agents);
		const stdStatus = providers.list().find((entry) => entry.connection.id === "copilot-std");
		ok(stdStatus);
		stdStatus.health.status = "down";
		const reviewerRecipe = agents.get("reviewer");
		ok(reviewerRecipe);
		throws(
			() =>
				resolveDispatchConnection(
					{ agentId: "reviewer", executionRole: "reviewer", task: "Review.", requestOrigin: "internal" },
					reviewerRecipe,
					downSettings,
					providers,
				),
			/no best-available dispatch connection found/u,
		);
	});
});

describe("context overflow retry", () => {
	let scratch: IsolatedPancodeEnv;
	beforeEach(async () => {
		scratch = await isolatePancodeEnv("pancode-overflow-retry-");
	});
	afterEach(() => scratch.restore());

	async function settle(fleet: Awaited<ReturnType<typeof retryFleet>>, request: DispatchRequest) {
		const first = await fleet.bundle.contract.dispatch({ ...request, cwd: scratch.dir });
		await fleet.bundle.contract.assignments?.get(first.runId)?.terminal;
		return fleet.bundle.contract.assignments?.get(first.runId) ?? null;
	}

	it("retries once onto the first eligible route with a strictly larger window", async () => {
		const fleet = await retryFleet(["default", "small", "same", "big"], new Set(["default"]), new Set(), {
			failure: OVERFLOW,
			observes: true,
			windows: { default: 8192, small: 4096, same: 8192, big: 32768 },
		});
		try {
			const assignment = await settle(fleet, REQUEST);
			deepStrictEqual(fleet.spawned, ["default", "big"]);
			strictEqual(assignment?.status, "succeeded");
			deepStrictEqual(
				assignment?.attempts.map((attempt) => attempt.retryReason),
				[null, "context-overflow: 8192 -> 32768 on big/gpt-4o"],
			);
		} finally {
			await fleet.bundle.extension.stop?.();
		}
	});

	it("stays terminal with a detail when no route has a larger window", async () => {
		const fleet = await retryFleet(["default", "small"], new Set(["default"]), new Set(), {
			failure: OVERFLOW,
			observes: true,
			windows: { default: 8192, small: 8192 },
		});
		try {
			const assignment = await settle(fleet, REQUEST);
			deepStrictEqual(fleet.spawned, ["default"]);
			strictEqual(assignment?.status, "failed");
			strictEqual(
				assignment?.outcomeDetail,
				"context overflow not retried because no eligible route has a context window larger than 8192 on default/gpt-4o",
			);
		} finally {
			await fleet.bundle.extension.stop?.();
		}
	});

	it("retries a run that exhausted its context once onto a larger window (M8)", async () => {
		const fleet = await retryFleet(["default", "small", "big"], new Set(["default", "small"]), new Set(), {
			failure: "worker_context_exhausted: the run's context passed its usable window",
			failureCode: "worker_context_exhausted",
			observes: true,
			windows: { default: 8192, small: 4096, big: 32768 },
		});
		try {
			const assignment = await settle(fleet, REQUEST);
			deepStrictEqual(fleet.spawned, ["default", "big"]);
			strictEqual(assignment?.status, "succeeded");
			deepStrictEqual(
				assignment?.attempts.map((attempt) => attempt.retryReason),
				[null, "context-overflow: 8192 -> 32768 on big/gpt-4o"],
			);
		} finally {
			await fleet.bundle.extension.stop?.();
		}
	});

	it("does not retry an overflow retry that overflows again", async () => {
		const fleet = await retryFleet(["default", "mid", "big"], new Set(["default", "mid"]), new Set(), {
			failure: OVERFLOW,
			observes: true,
			windows: { default: 8192, mid: 16384, big: 32768 },
			maxRetries: 3,
		});
		try {
			const assignment = await settle(fleet, REQUEST);
			deepStrictEqual(fleet.spawned, ["default", "mid"]);
			strictEqual(assignment?.status, "failed");
			strictEqual(
				assignment?.outcomeDetail,
				"context overflow not retried again because this attempt was already an overflow retry",
			);
		} finally {
			await fleet.bundle.extension.stop?.();
		}
	});

	it("does not retry under failover none", async () => {
		const fleet = await retryFleet(["default", "big"], new Set(["default"]), new Set(), {
			failure: OVERFLOW,
			observes: true,
			windows: { default: 8192, big: 32768 },
		});
		try {
			const assignment = await settle(fleet, { ...REQUEST, connection: "default" });
			deepStrictEqual(fleet.spawned, ["default"]);
			strictEqual(assignment?.status, "failed");
			strictEqual(
				assignment?.outcomeDetail,
				"context overflow not retried because failover is none, which pins the route",
			);
		} finally {
			await fleet.bundle.extension.stop?.();
		}
	});

	it("excludes failed reroute hosts in placement preview identically to placement launch", () => {
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.fleet.defaultHost = "hosta";
		settings.fleet.hosts = [{ id: "hosta", host: "hosta.invalid", maxWorkers: 1 }];
		const fleet = {
			get: (id: string) =>
				id === "hosta"
					? {
							id: "hosta",
							host: "hosta.invalid",
							state: "offline" as const,
							stateReason: "ssh refused",
							activeWorkers: 0,
							maxWorkers: 1,
						}
					: undefined,
		} as never;
		const deps = {
			getSettings: () => settings,
			fleet,
			preflightVerdict: () => ({ ok: true, reason: null }),
			hostSandbox: () => ({ available: false, backend: null, reason: "no bwrap", network: null }),
		};
		const resolve = createFleetPlacementResolver(deps);
		const preview = createFleetPlacementPreviewResolver(deps);
		const failoverReq: DispatchRequest = {
			...REQUEST,
			reroutes: [{ attempt: 1, fromHost: "hosta", toHost: "", reason: "ssh refused" }],
		};
		strictEqual(preview(failoverReq).host.id, "local");
		strictEqual(resolve(failoverReq)?.host.id, "local");
		const exhaustedReq: DispatchRequest = {
			...REQUEST,
			reroutes: [
				{ attempt: 1, fromHost: "hosta", toHost: "local", reason: "ssh refused" },
				{ attempt: 2, fromHost: "local", toHost: "", reason: "local failed" },
			],
		};
		throws(() => preview(exhaustedReq), /no eligible fleet host remains/u);
		throws(() => resolve(exhaustedReq), /no eligible fleet host remains/u);
	});

	it("does not exclude local on retry when no fleet hosts are configured (no-fleet host-channel regression)", async () => {
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.safety.sandbox = "off";
		settings.fleet.hosts = [];
		settings.fleet.retry.maxRetries = 1;
		settings.connections = [{ id: "primary", runtime: "litellm", url: "http://127.0.0.1:1", defaultModel: "primary" }];
		settings.fleet.default.connection = "primary";
		settings.fleet.default.model = "primary";

		let attempts = 0;
		const deps = {
			getSettings: () => settings,
			fleet: { get: () => undefined } as never,
			preflightVerdict: () => ({ ok: true, reason: null }),
			hostSandbox: () => ({ available: false, backend: null, reason: "no bwrap", network: null }),
		};
		const bundle = makeDispatchBundle(dispatchStubContext({ settings }), {
			previewHost: createFleetPlacementPreviewResolver(deps),
			resolveHost: createFleetPlacementResolver(deps),
			spawnWorker: () => {
				attempts += 1;
				if (attempts === 1) {
					return {
						pid: 1001,
						heartbeatAt: { current: Date.now(), monotonic: 0 },
						promise: Promise.resolve({ exitCode: 1, signal: null, channelFailure: "steer" as const }),
						abort: () => {},
						events: (async function* () {})(),
					};
				}
				return {
					pid: 1002,
					heartbeatAt: { current: Date.now(), monotonic: 0 },
					promise: Promise.resolve({ exitCode: 0, signal: null }),
					abort: () => {},
					events: (async function* () {
						yield { type: "pancode_tool_finish", payload: { tool: "read", outcome: "ok" } };
						yield {
							type: "message_end",
							message: {
								role: "assistant",
								stopReason: "stop",
								content: JSON.stringify({ confirmedFacts: ["ok"], missingEvidence: [], nextInspections: [] }),
							},
						};
					})(),
				};
			},
		});
		await bundle.extension.start();
		try {
			const run = await bundle.contract.dispatch({ ...REQUEST, cwd: scratch.dir });
			const receipt = await run.finalPromise;
			strictEqual(attempts, 2, "no-fleet retry must spawn attempt 2 instead of excluding local");
			strictEqual(receipt.outcome, "succeeded");
		} finally {
			await bundle.extension.stop?.();
		}
	});
});
