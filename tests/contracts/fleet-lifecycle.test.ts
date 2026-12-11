// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, rejects, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it, mock } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { readPancodeVersion } from "../../src/core/package-root.js";
import { withTelemetryContext } from "../../src/core/telemetry/context.js";
import { telemetryRunDirectory } from "../../src/core/telemetry/paths.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import { type Playbook, parsePlaybook, renderPlaybookPrompt } from "../../src/domains/agents/playbook.js";
import { capacityDrain, setCapacityDraining } from "../../src/domains/dispatch/capacity-lease.js";
import type { DispatchContract, DispatchRequest } from "../../src/domains/dispatch/contract.js";
import {
	compileExecutionPlan,
	type ExecutionPlanAgentStep,
	executionPlanIdentityHash,
} from "../../src/domains/dispatch/execution-plan.js";
import { gateRouteCorrelation } from "../../src/domains/dispatch/execution-role.js";
import type { ExecutionStepResult } from "../../src/domains/dispatch/execution-scheduler.js";
import { renderFleetCheckTask } from "../../src/domains/dispatch/fleet-node-prompt.js";
import { rememberSessionFleetHost } from "../../src/domains/dispatch/fleet-placement-preference.js";
import { compileFleetExecutionPlan } from "../../src/domains/dispatch/fleet-plan.js";
import {
	FLEET_PREFLIGHT_MAX_AGE_MS,
	fleetPreflightVerdict,
	readFleetPreflightRecords,
	recordFleetPreflight,
	runFleetHostPreflight,
} from "../../src/domains/dispatch/fleet-preflight.js";
import { planFleetResume } from "../../src/domains/dispatch/fleet-resume.js";
import { decideFleetLoop } from "../../src/domains/dispatch/fleet-run/settle.js";
import { executeFleetRun } from "../../src/domains/dispatch/fleet-run.js";
import { stepRunOf } from "../../src/domains/dispatch/fleet-step-run.js";
import {
	gateDecisionsDirectory,
	materializePendingGateDecision,
	readPendingGateDecisions,
	stagePendingGateDecision,
	stagePendingGateOutput,
	verifyGateDecisionArtifact,
} from "../../src/domains/dispatch/gate-decisions.js";
import {
	createFleetPlacementPreviewResolver,
	createFleetPlacementResolver,
} from "../../src/domains/dispatch/placement.js";
import { type FleetRunRecord, readFleetRun } from "../../src/domains/dispatch/state.js";
import { resolveSshConnectionLifecycle, type WorkerTransport } from "../../src/domains/dispatch/transport.js";
import { ensurePancodeState } from "../../src/domains/install/index.js";
import { createFleetRegistry } from "../../src/domains/scheduling/cluster.js";
import { openCallJournal, readCallJournal } from "../../src/domains/telemetry/call-journal.js";
import { formatBudgetLine } from "../../src/interactive/overlays/fleet-run-approval.js";
import {
	claimCompeteGroup,
	cleanupCompeteGroup,
	createCandidateWorktree,
	loadCompeteGroup,
	markCompeteGroupCleanupReady,
	removeCandidateWorktree,
} from "../../src/tools/compete-worktrees.js";
import { cleanupTaskWorktree, createTaskWorktree } from "../../src/tools/task-worktree.js";
import { isolateDispatchState, makeDispatchBundle, restoreDispatchState } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { fixtureEnvelope, fixtureReceiptDraft } from "../harness/receipt.js";
import { clearScratchPancodeHome, isolatePancodeEnv, newScratchPancodeHome } from "../harness/scratch-env.js";

const HOSTS = [
	{ id: "node-a", host: "node-a.lan", maxWorkers: 1 },
	{ id: "node-b", host: "node-b.lan", maxWorkers: 1 },
];

function transport(id: string, host: string): WorkerTransport {
	return {
		kind: "ssh",
		host: { id, kind: "ssh", host },
		spawn: () => {
			throw new Error("lifecycle contract does not launch workers");
		},
	};
}

function result(stepId: string, succeeded = true, integrityValid = true): ExecutionStepResult {
	return {
		stepId,
		assignmentId: `assignment-${stepId}`,
		terminalRunId: `run-${stepId}`,
		runDigest: `digest-${stepId}`,
		output: `${stepId} outcome`,
		succeeded,
		integrityValid,
	};
}

function git(root: string, ...args: string[]): string {
	return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

function initGitRepository(root: string): void {
	mkdirSync(root, { recursive: true });
	git(root, "init", "-b", "main");
	git(root, "config", "user.name", "Naming Contract");
	git(root, "config", "user.email", "naming-contract@example.invalid");
	writeFileSync(join(root, "tracked.txt"), "baseline\n", "utf8");
	git(root, "add", "tracked.txt");
	git(root, "commit", "-m", "baseline");
}

describe("fleet lifecycle boundary", () => {
	let scratch: string | null = null;
	afterEach(() => {
		if (scratch !== null) clearScratchPancodeHome(scratch);
		scratch = null;
	});

	it("projects SSH residency into target lifecycle without weakening target opt-outs", () => {
		strictEqual(resolveSshConnectionLifecycle(undefined, undefined), "user-managed");
		strictEqual(resolveSshConnectionLifecycle("observe", "pancode-managed"), "user-managed");
		strictEqual(resolveSshConnectionLifecycle("manage", undefined), "pancode-managed");
		strictEqual(resolveSshConnectionLifecycle("manage", "pancode-managed"), "pancode-managed");
		strictEqual(resolveSshConnectionLifecycle("manage", "user-managed"), "user-managed");
	});

	it("keeps unpinned work local and honors standing/session pins with failover exclusions", () => {
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.fleet.hosts = structuredClone(HOSTS);
		const usage: Record<string, number> = { "node-a": 0, "node-b": 0 };
		const registry = createFleetRegistry(() => settings.fleet.hosts, {
			activeWorkers: (hostId) => usage[hostId] ?? 0,
		});
		const place = createFleetPlacementResolver({
			getSettings: () => settings,
			fleet: registry,
			preflightVerdict: () => ({ ok: true, reason: null }),
			transportForHost: (host) => transport(host.id, host.host),
		});
		strictEqual(place({ agentId: "coder", executionRole: "builder", task: "build" })?.host.id, "local");
		settings.routes.agents = { host: "node-b" };
		usage["node-a"] = 1;
		strictEqual(place({ agentId: "coder", executionRole: "builder", task: "build" })?.host.id, "node-b");

		rememberSessionFleetHost("fleet-placement-contract", "node-a");
		const sessionRequest = {
			agentId: "coder",
			executionRole: "builder",
			task: "build",
			ownerSessionId: "fleet-placement-contract",
		} as const;
		strictEqual(place(sessionRequest)?.host.id, "node-a");
		strictEqual(place({ ...sessionRequest, host: "local" })?.host.id, "local");
		const preview = createFleetPlacementPreviewResolver({
			getSettings: () => settings,
			fleet: registry,
			preflightVerdict: () => ({ ok: true, reason: null }),
		});
		strictEqual(preview(sessionRequest).host.id, "node-a");
		const previewBeforeStamp = createFleetPlacementPreviewResolver({
			getSettings: () => settings,
			getSessionId: () => "fleet-placement-contract",
			fleet: registry,
			preflightVerdict: () => ({ ok: true, reason: null }),
		});
		strictEqual(previewBeforeStamp({ agentId: "coder", executionRole: "builder", task: "build" }).host.id, "node-a");
		delete settings.routes.agents;
		registry.recordChannelFailure("node-a", "channel closed");
		strictEqual(registry.recordChannelFailure("node-a", "channel closed"), "offline");
		const rerouted = place({
			agentId: "coder",
			executionRole: "builder",
			task: "retry",
			reroutes: [{ attempt: 1, fromHost: "node-a", toHost: "", reason: "host classified dead" }],
		});
		strictEqual(rerouted?.host.id, "local");
		deepStrictEqual(rerouted?.reroutes, [
			{ attempt: 1, fromHost: "node-a", toHost: "local", reason: "host classified dead" },
		]);
	});

	it("explains when a host pin names a target id in execution and preview", () => {
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.connections = [{ id: "openai-codex", runtime: "openai-codex", defaultModel: "gpt-6-luna" }];
		const deps = { getSettings: () => settings, fleet: undefined };
		const request = { agentId: "coder", executionRole: "builder", task: "build", host: "openai-codex" } as const;
		for (const place of [createFleetPlacementResolver(deps), createFleetPlacementPreviewResolver(deps)]) {
			throws(
				() => place({ ...request, host: "openai-codex" }),
				/unknown fleet host 'openai-codex'; 'openai-codex' is a connection id\..*Put 'openai-codex' in route and omit host\.$/u,
			);
			throws(() => place({ ...request, host: "not-configured" }), /unknown fleet host 'not-configured'$/u);
		}
	});

	it("persists an operator drain and clears it explicitly", async () => {
		scratch = await newScratchPancodeHome("pancode-fleet-lifecycle-");
		const now = Date.parse("2026-08-23T12:00:00.000Z");
		const drain = setCapacityDraining(true, { nowMs: now, ttlMs: 60_000 });
		deepStrictEqual(capacityDrain(now + 1), drain);
		strictEqual(capacityDrain(now + 60_001), null, "expired drain cannot wedge future admission");
		setCapacityDraining(true, { nowMs: now + 120_000, ttlMs: 60_000 });
		strictEqual(setCapacityDraining(false, { nowMs: now + 120_001 }), null);
		strictEqual(capacityDrain(now + 120_002), null);
	});

	it("resumes only the longest integrity-valid successful prefix", () => {
		const plan = compileExecutionPlan({
			topology: "fleet",
			rootTask: "release",
			maxWorkers: 1,
			onFailure: "stop",
			steps: [
				{ kind: "code", id: "build", commandId: "build", scope: "workspace", dependencies: [] },
				{ kind: "code", id: "verify", commandId: "verify", scope: "readonly", dependencies: ["build"] },
				{ kind: "code", id: "publish", commandId: "publish", scope: "workspace", dependencies: ["verify"] },
			],
		});
		const record: FleetRunRecord = {
			version: 1,
			id: "fleet-run-1",
			cwd: "/workspace/release",
			fleet: "release",
			planHash: plan.hash,
			planIdentityHash: executionPlanIdentityHash(plan),
			stepIds: plan.steps.map(({ id }) => id),
			planSteps: structuredClone([...plan.steps]),
			vars: { channel: "stable" },
			startedAt: "2026-08-23T12:00:00.000Z",
			endedAt: null,
			resumedFrom: null,
			steps: [
				{ stepId: "build", result: result("build") },
				{ stepId: "verify", result: result("verify", false) },
				{ stepId: "publish", result: result("publish") },
			],
		};
		const resumed = planFleetResume(record, plan, { name: "release" }, { channel: "stable" }, "/workspace/release");
		strictEqual(resumed.ok, true);
		if (resumed.ok) deepStrictEqual([...resumed.replayed.keys()], ["build"]);
		deepStrictEqual(planFleetResume(record, plan, { name: "release" }, { channel: "edge" }, "/workspace/release"), {
			ok: false,
			reason: "vars",
		});
	});

	it("does not replay a step whose sealed telemetry record is missing and reruns from it with a notice (E9)", async () => {
		const isolated = await isolatePancodeEnv("pancode-fleet-resume-e9-");
		try {
			ensurePancodeState();
			const root = join(isolated.dir, "repo");
			mkdirSync(root, { recursive: true });
			const noop = {
				id: "noop",
				argv: [process.execPath, "-e", "process.exit(0)"],
				cwd: ".",
				env: [],
				timeoutMs: 5_000,
				description: "ok",
			};
			const commands = { version: 1 as const, path: join(root, "commands.yaml"), commands: new Map([["noop", noop]]) };
			const playbook = {
				version: 5,
				name: "e9-resume",
				description: "e9 regression",
				path: join(root, "e9.md"),
				body: "test",
				maxWorkers: 1,
				budgetUsd: null,
				onFailure: "stop",
				isolation: "shared",
				steps: [
					{ kind: "code", id: "step1", command: "noop", scope: "readonly", dependencies: [] },
					{ kind: "code", id: "step2", command: "noop", scope: "readonly", dependencies: ["step1"] },
				],
			} as unknown as Playbook;
			const plan = compileFleetExecutionPlan({
				playbook,
				commands,
				task: "regression",
				resolveAgent: () => {
					throw new Error("no agent");
				},
			});

			const stop = new AbortController();
			let admissions = 0;
			await executeFleetRun({
				plan,
				playbookName: "e9-resume",
				commands,
				workspaceRoot: root,
				fleetRootId: "fleet-e90001",
				dispatch: {} as DispatchContract,
				agents: { getSpec: () => null },
				attributionEnabled: false,
				signal: stop.signal,
				beforeStepAdmission: () => {
					if (++admissions === 2) stop.abort();
				},
			}).catch(() => undefined);

			const prior = readFleetRun("fleet-e90001");
			ok(prior !== null);
			const verifiedBefore = planFleetResume(prior, plan, playbook, {}, root, { verifySealed: true });
			strictEqual(verifiedBefore.ok, true);
			if (verifiedBefore.ok) deepStrictEqual([...verifiedBefore.replayed.keys()], ["step1"]);

			rmSync(telemetryRunDirectory(pancodeStateDir(), "fleet-e90001"), { recursive: true, force: true });

			const verifiedAfter = planFleetResume(prior, plan, playbook, {}, root, { verifySealed: true });
			strictEqual(verifiedAfter.ok, true);
			if (verifiedAfter.ok) deepStrictEqual([...verifiedAfter.replayed.keys()], []);

			const stalePlan = planFleetResume(prior, plan, playbook, {}, root);
			strictEqual(stalePlan.ok, true);
			if (!stalePlan.ok) return;

			const dispatched: Array<{ stepId: string; replayed?: boolean }> = [];
			const settled: Array<{ stepId: string; replayed?: boolean; succeeded: boolean }> = [];
			const notices: string[] = [];
			const resumed = await executeFleetRun({
				plan,
				playbookName: "e9-resume",
				commands,
				workspaceRoot: root,
				fleetRootId: "fleet-e90002",
				dispatch: {} as DispatchContract,
				agents: { getSpec: () => null },
				attributionEnabled: false,
				resume: { record: prior, replayed: stalePlan.replayed },
				onNotice: (text) => notices.push(text),
				onStepDispatched: (e) => dispatched.push({ stepId: e.stepId, ...(e.replayed ? { replayed: true } : {}) }),
				onStepSettled: (e) =>
					settled.push({ stepId: e.stepId, ...(e.replayed ? { replayed: true } : {}), succeeded: e.succeeded }),
			});
			strictEqual(resumed.cleanRun, true);
			deepStrictEqual(dispatched, [{ stepId: "step1" }, { stepId: "step2" }]);
			deepStrictEqual(settled, [
				{ stepId: "step1", succeeded: true },
				{ stepId: "step2", succeeded: true },
			]);
			ok(
				notices.some((text) => text.includes("cannot be verified from its sealed run record") && text.includes("step1")),
				notices.join("\n"),
			);
		} finally {
			isolated.restore();
		}
	});

	it("writes canonical gate seals and records their telemetry owner", async () => {
		scratch = await newScratchPancodeHome("pancode-gate-naming-");
		const stateDir = join(scratch, "state");
		const handle = stagePendingGateDecision(
			{
				group: "naming-contract",
				topology: "review",
				cycle: 1,
				outcome: "pass",
				subjects: [{ runId: "subject-run", digest: "a".repeat(64) }],
				createdAt: "2026-09-01T00:00:00.000Z",
			},
			{
				stateDir,
				telemetry: { sessionId: null, runId: "naming-contract", agent: { role: "coordinator", id: "naming-contract" } },
			},
		);
		if (handle.record.kind !== "decision") throw new Error("staged gate record did not contain a decision");
		const decision = handle.record.decision;
		const decisionPayload = (contract: string) => ({
			contract,
			version: decision.version,
			id: decision.id,
			group: decision.group,
			topology: decision.topology,
			cycle: decision.cycle,
			outcome: decision.outcome,
			subjects: decision.subjects.map((subject) => ({ runId: subject.runId, digest: subject.digest })),
			createdAt: decision.createdAt,
		});
		const sha256 = (value: unknown): string => createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
		strictEqual(decision.integrity.digest, sha256(decisionPayload("pancode.gateDecision.integrity")));

		const recovered = readPendingGateDecisions(stateDir);
		deepStrictEqual(recovered.errors, []);
		strictEqual(recovered.records.length, 1);
		const recoveredHandle = recovered.records[0];
		if (recoveredHandle === undefined) throw new Error("pending gate was not recovered");
		deepStrictEqual(recoveredHandle.record.telemetry, {
			sessionId: null,
			runId: "naming-contract",
			agent: { role: "coordinator", id: "naming-contract" },
		});
		const materialized = await materializePendingGateDecision(recoveredHandle);
		strictEqual(materialized.artifact.integrity.digest, decision.integrity.digest);
		deepStrictEqual(verifyGateDecisionArtifact(materialized.artifact), { ok: true });
	});

	it("seals the shared-connection correlation dimension as connection and refuses a target-keyed one", async () => {
		scratch = await newScratchPancodeHome("pancode-gate-correlation-");
		const facts = {
			agentId: "coder",
			connectionId: "local-a",
			wireModelId: "gpt-6-luna",
			runtimeId: "pi",
			hostId: "local",
		};
		const shared = gateRouteCorrelation(facts, { ...facts, agentId: "verifier", wireModelId: "claude-opus-5-5" });
		strictEqual(shared.connection, true);
		ok(shared.dimensions.includes("connection"));
		ok(!shared.dimensions.includes("target"));
		const { dimensions: _dimensions, ...correlation } = shared;
		const handle = stagePendingGateDecision(
			{
				group: "correlation",
				topology: "review",
				cycle: 1,
				outcome: "pass",
				subjects: [{ runId: "subject-run", digest: "a".repeat(64) }],
				decider: { runId: "decider-run", digest: "b".repeat(64) },
				correlation,
				createdAt: "2026-09-01T00:00:00.000Z",
			},
			{
				stateDir: join(scratch, "state"),
				telemetry: { sessionId: null, runId: "correlation", agent: { role: "coordinator", id: "correlation" } },
			},
		);
		const { artifact } = await materializePendingGateDecision(handle);
		strictEqual(artifact.correlation?.connection, true);
		deepStrictEqual(verifyGateDecisionArtifact(artifact), { ok: true });
		const { connection, ...rest } = correlation;
		const targetKeyed = { ...artifact, correlation: { ...rest, target: connection } } as unknown as typeof artifact;
		deepStrictEqual(verifyGateDecisionArtifact(targetKeyed), { ok: false, reason: "gate decision correlation invalid" });
	});

	it("recovers an artifact without its event once, in its staged owner, and retains failed publications", async () => {
		scratch = await newScratchPancodeHome("pancode-gate-publication-");
		const stateDir = join(scratch, "state");
		const context = {
			sessionId: null,
			runId: "gate-publication",
			agent: { role: "coordinator", id: "gate-publication" },
		} as const;
		const draft = {
			group: "publication",
			topology: "review",
			cycle: 1,
			outcome: "pass",
			subjects: [{ runId: "subject", digest: "a".repeat(64) }],
		} as const;
		const staged = withTelemetryContext(context, () =>
			stagePendingGateDecision({ ...draft, subjects: [...draft.subjects] }, { stateDir }),
		);
		if (staged.record.kind !== "decision") throw new Error("expected a decision");
		const artifact = staged.record.decision;
		writeFileSync(join(gateDecisionsDirectory(stateDir), `${artifact.id}.json`), JSON.stringify(artifact));
		const directory = telemetryRunDirectory(stateDir, context.runId);
		const writer = await openCallJournal({ directory, context, writer: { pancodeVersion: "test", piVersion: "test" } });
		try {
			const failed = mock.method(writer, "enqueue", () => false);
			await rejects(materializePendingGateDecision(staged), /could not be enqueued/);
			strictEqual(existsSync(staged.path), true);
			strictEqual(
				(await readCallJournal(directory)).records.filter(({ record }) => record.k === "gate.decided").length,
				0,
			);
			failed.mock.restore();
		} finally {
			await writer.close();
		}
		const recovered = readPendingGateDecisions(stateDir).records[0];
		if (!recovered) throw new Error("pending gate was lost");
		await withTelemetryContext(
			{ sessionId: "different-session", agent: { role: "main", id: "different-session" } },
			async () => {
				await Promise.all([materializePendingGateDecision(recovered), materializePendingGateDecision(recovered)]);
			},
		);
		strictEqual(existsSync(staged.path), false);
		await materializePendingGateDecision(staged);
		const rows = (await readCallJournal(directory)).records.filter(({ record }) => record.k === "gate.decided");
		strictEqual(rows.length, 1);
		deepStrictEqual(rows[0]?.record.ctx, context);
		if (rows[0]?.record.k !== "gate.decided") throw new Error("missing gate event");
		strictEqual(rows[0].record.data.decisionId, artifact.id);
		const next = stagePendingGateDecision({ ...draft, subjects: [...draft.subjects] }, { stateDir, telemetry: context });
		const reopened = await openCallJournal({
			directory,
			context,
			writer: { pancodeVersion: "test", piVersion: "test" },
		});
		try {
			const health = reopened.health();
			const failed = mock.method(reopened, "health", () => ({ ...health, writeErrors: 1 }));
			await rejects(materializePendingGateDecision(next), /not durably written/);
			strictEqual(existsSync(next.path), true);
			failed.mock.restore();
			await materializePendingGateDecision(next);
			strictEqual(existsSync(next.path), false);
		} finally {
			await reopened.close();
		}
	});

	it("requires a stage-time owner and rejects pending records without that field", async () => {
		scratch = await newScratchPancodeHome("pancode-gate-owner-");
		const stateDir = join(scratch, "state");
		const draft = {
			group: "owner",
			topology: "review" as const,
			cycle: 1,
			outcome: "pass" as const,
			subjects: [{ runId: "subject", digest: "a".repeat(64) }],
		};
		throws(() => stagePendingGateDecision(draft, { stateDir }), /owning telemetry context at stage time/);
		throws(
			() => stagePendingGateOutput({ ...draft, deciderRunId: "reviewer", finalOutput: "{}" }, stateDir),
			/owning telemetry context at stage time/,
		);
		const explicit = { sessionId: null, runId: "owner", agent: { role: "coordinator", id: "owner" } } as const;
		const staged = withTelemetryContext({ sessionId: "ambient", agent: { role: "main", id: "ambient" } }, () =>
			stagePendingGateDecision(draft, { stateDir, telemetry: explicit }),
		);
		deepStrictEqual(staged.record.telemetry, explicit);
		const { telemetry: _telemetry, ...withoutOwner } = staged.record;
		writeFileSync(staged.path, JSON.stringify(withoutOwner));
		const read = readPendingGateDecisions(stateDir);
		strictEqual(read.records.length, 0);
		strictEqual(read.errors[0]?.message, "pending gate decision telemetry context invalid");
	});

	it("creates canonical task and compete refs and refuses claims of another kind", async () => {
		scratch = await newScratchPancodeHome("pancode-git-naming-");
		const root = join(scratch, "repository");
		initGitRepository(root);

		const task = await createTaskWorktree(root, "naming-task");
		strictEqual(task.branch, "pancode/task/naming-task");
		const taskMarkerPath = `${task.path}.task-owner.json`;
		const taskMarker = JSON.parse(readFileSync(taskMarkerPath, "utf8")) as Record<string, unknown>;
		strictEqual(taskMarker.kind, "pancode-task-worktree");
		writeFileSync(
			taskMarkerPath,
			`${JSON.stringify({ ...taskMarker, kind: "retired-task-worktree" }, null, 2)}\n`,
			"utf8",
		);
		throws(() => cleanupTaskWorktree(task, true), /ownership facts do not match/);
		writeFileSync(taskMarkerPath, `${JSON.stringify(taskMarker, null, 2)}\n`, "utf8");
		cleanupTaskWorktree(task, true);
		strictEqual(git(root, "branch", "--list", task.branch), "");

		const ownership = claimCompeteGroup(root, "naming-group");
		const manifestPath = join(ownership.directory, ".pancode-compete-owner.json");
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
		strictEqual(manifest.kind, "pancode-compete-group");
		const candidate = createCandidateWorktree(ownership, 1, git(root, "rev-parse", "HEAD"));
		strictEqual(candidate.branch, "pancode/compete/naming-group/1");
		writeFileSync(manifestPath, `${JSON.stringify({ ...manifest, kind: "retired-compete-group" }, null, 2)}\n`, "utf8");
		strictEqual(loadCompeteGroup(root, "naming-group"), null, "a manifest of another kind is not a claim");
		writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
		const current = loadCompeteGroup(root, "naming-group");
		if (current === null) throw new Error("current compete ownership was not accepted");
		await removeCandidateWorktree(current, candidate, true);
		strictEqual(git(root, "branch", "--list", candidate.branch), "");
		await cleanupCompeteGroup(markCompeteGroupCleanupReady(current));
	});

	it("invalidates recorded eligibility when any connection fact changes", async () => {
		scratch = await newScratchPancodeHome("pancode-preflight-connection-");
		const ssh = join(scratch, "ssh");
		writeFileSync(
			ssh,
			`#!/bin/sh
printf '%s\\n' 'pancode-preflight/1' 'cwd=ok' 'pancode=${readPancodeVersion()}' 'workerSpecs=11 12' 'state=ok'
`,
		);
		chmodSync(ssh, 0o755);
		const host = { id: "test", host: "test.invalid" };
		const record = await runFleetHostPreflight(host, scratch, { sshBinary: ssh });
		strictEqual(fleetPreflightVerdict(host, scratch, [record]).ok, true);
		for (const patch of [
			{ user: "other" },
			{ port: 2222 },
			{ identityFile: "/other/key" },
			{ pancodeEntry: "other worker" },
			{ pancodeVersionCommand: "other --version" },
		]) {
			strictEqual(fleetPreflightVerdict({ ...host, ...patch }, scratch, [record]).ok, false);
		}
	});

	it("expires recorded eligibility after a day", async () => {
		scratch = await newScratchPancodeHome("pancode-preflight-age-");
		const ssh = join(scratch, "ssh");
		writeFileSync(
			ssh,
			`#!/bin/sh
printf '%s\\n' 'pancode-preflight/1' 'cwd=ok' 'pancode=${readPancodeVersion()}' 'workerSpecs=11 12' 'state=ok'
`,
		);
		chmodSync(ssh, 0o755);
		const host = { id: "test", host: "test.invalid" };
		const record = await runFleetHostPreflight(host, scratch, { sshBinary: ssh });
		const expired = { ...record, checkedAt: new Date(Date.now() - FLEET_PREFLIGHT_MAX_AGE_MS - 1000).toISOString() };
		strictEqual(fleetPreflightVerdict(host, scratch, [expired]).ok, false);
	});

	it("probes an absent remote state directory without creating it", async () => {
		scratch = await newScratchPancodeHome("pancode-preflight-readonly-");
		const ssh = join(scratch, "ssh");
		const remoteState = join(scratch, "absent-state");
		// The host's `pancode` is this workspace's build, never whatever the host PATH holds.
		const bin = join(scratch, "bin");
		mkdirSync(bin);
		const cli = fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url));
		writeFileSync(join(bin, "pancode"), `#!/bin/sh\nexec '${process.execPath}' '${cli}' "$@"\n`);
		chmodSync(join(bin, "pancode"), 0o755);
		writeFileSync(
			ssh,
			`#!/bin/sh
for arg; do command="$arg"; done
export XDG_STATE_HOME='${remoteState}'
export PATH='${bin}':"$PATH"
exec sh -c "$command"
`,
		);
		chmodSync(ssh, 0o755);
		const record = await runFleetHostPreflight(
			{ id: "test", host: "test.invalid", pancodeVersionCommand: `printf '${readPancodeVersion()}'` },
			scratch,
			{ sshBinary: ssh },
		);
		deepStrictEqual(record.remoteWorkerSpecs, record.localWorkerSpecs, "the workspace build answered the probe");
		strictEqual(existsSync(remoteState), false);
	});

	it("refuses custom entries without a version probe", async () => {
		scratch = await newScratchPancodeHome("pancode-preflight-custom-");
		const ssh = join(scratch, "ssh");
		writeFileSync(ssh, '#!/bin/sh\nfor arg; do command="$arg"; done\nexec sh -c "$command"\n');
		chmodSync(ssh, 0o755);
		const record = await runFleetHostPreflight(
			{ id: "test", host: "test.invalid", pancodeEntry: "/custom/worker" },
			scratch,
			{ sshBinary: ssh },
		);
		strictEqual(record.ok, false);
		strictEqual(record.detail?.includes("pancodeVersionCommand"), true);
	});

	it("emits the canonical fleet preflight protocol and refuses a reply with another marker", async () => {
		scratch = await newScratchPancodeHome("pancode-preflight-naming-");
		const canonicalSsh = join(scratch, "canonical-ssh.sh");
		writeFileSync(
			canonicalSsh,
			`#!/bin/sh
case "$*" in
  *pancode-preflight/1*pancode=*) ;;
  *) exit 9 ;;
esac
printf '%s\\n' 'pancode-preflight/1' 'cwd=ok' 'pancode=${readPancodeVersion()}' 'workerSpecs=11 12' 'state=ok' 'cpu=1' 'memkb=1' 'gpu=unknown' 'vrammb=unknown'
`,
			"utf8",
		);
		chmodSync(canonicalSsh, 0o755);
		const host = {
			id: "canonical",
			host: "canonical.invalid",
			pancodeEntry: "/opt/custom-worker",
			pancodeVersionCommand: "/opt/custom-worker --version",
		};
		const canonical = await runFleetHostPreflight(host, scratch, { sshBinary: canonicalSsh });
		strictEqual(canonical.ok, true);
		deepStrictEqual(canonical.checks, {
			reachable: true,
			pancodePresent: true,
			versionMatch: true,
			pathParity: true,
			stateDirWritable: true,
		});
		// Admission reads only the stored record, so a passing probe admits
		// nothing until it is recorded (doctor --fix).
		strictEqual(fleetPreflightVerdict(host, scratch).ok, false);
		recordFleetPreflight([canonical]);
		deepStrictEqual(fleetPreflightVerdict(host, scratch), { ok: true, reason: null });

		const legacySsh = join(scratch, "legacy-ssh.sh");
		writeFileSync(
			legacySsh,
			"#!/bin/sh\nprintf '%s\\n' 'pancode-preflight/0' 'cwd=ok' 'pancode=custom-entry' 'state=ok' 'cpu=1' 'memkb=1' 'gpu=unknown' 'vrammb=unknown'\n",
			"utf8",
		);
		chmodSync(legacySsh, 0o755);
		const legacy = await runFleetHostPreflight(
			{ id: "legacy", host: "legacy.invalid", pancodeEntry: "/opt/custom-worker" },
			scratch,
			{ sshBinary: legacySsh },
		);
		// The script PanCode sends always echoes the current marker, so a reply
		// carrying only another one did not come from that script.
		strictEqual(legacy.ok, false);
		strictEqual(legacy.checks.reachable, false);
	});

	it("discards pre-rename fleet-preflight stores whose target facts lack connectionId", async () => {
		scratch = await newScratchPancodeHome("pancode-preflight-connectionid-");
		const ssh = join(scratch, "ssh");
		writeFileSync(
			ssh,
			`#!/bin/sh
printf '%s\\n' 'pancode-preflight/1' 'cwd=ok' 'pancode=${readPancodeVersion()}' 'workerSpecs=11 12' 'state=ok'
`,
		);
		chmodSync(ssh, 0o755);
		const host = { id: "host-a", host: "host-a.invalid" };
		const record = await runFleetHostPreflight(host, scratch, { sshBinary: ssh });
		strictEqual(record.ok, true);
		const storeFile = join(scratch, "state", "fleet-preflight.json");
		const legacyFact = {
			hostId: host.id,
			targetId: "local-lm",
			reachable: "true",
			runtimeCompatible: "true",
			modelAvailable: "true",
			modelResident: "true",
			endpointIdentityHash: "hash-a",
			wireModelId: "model-a",
			probedAt: record.checkedAt,
			probeDurationMs: 12,
		};

		writeFileSync(storeFile, JSON.stringify({ version: 4, records: [{ ...record, targets: [legacyFact] }] }), "utf8");
		deepStrictEqual(readFleetPreflightRecords(), []);
		strictEqual(fleetPreflightVerdict(host, scratch).ok, false);

		writeFileSync(storeFile, JSON.stringify({ version: 5, records: [{ ...record, targets: [legacyFact] }] }), "utf8");
		deepStrictEqual(readFleetPreflightRecords(), []);

		const currentRecord = {
			...record,
			connections: [
				{
					hostId: host.id,
					connectionId: "local-lm",
					reachable: "true" as const,
					runtimeCompatible: "true" as const,
					modelAvailable: "true" as const,
					modelResident: "true" as const,
					endpointIdentityHash: "hash-a",
					wireModelId: "model-a",
					probedAt: record.checkedAt,
					probeDurationMs: 12,
				},
			],
		};
		// A version 5 store is discarded even when its records already carry `connections`.
		writeFileSync(storeFile, JSON.stringify({ version: 5, records: [currentRecord] }), "utf8");
		deepStrictEqual(readFleetPreflightRecords(), []);

		recordFleetPreflight([currentRecord]);
		const stored = JSON.parse(readFileSync(storeFile, "utf8")) as { version: number };
		strictEqual(stored.version, 6);
		strictEqual(readFleetPreflightRecords()[0]?.connections[0]?.connectionId, "local-lm");
		deepStrictEqual(fleetPreflightVerdict(host, scratch), { ok: true, reason: null });
	});

	it("formats fleet run approval budget line with shared cost formatting", () => {
		const preview = {
			budget: {
				ceilingUsd: 5,
				currentUsd: 1.25,
				playbookUsd: 2,
			},
		};
		strictEqual(
			formatBudgetLine(preview as unknown as Parameters<typeof formatBudgetLine>[0]),
			"budget: admitted under $5.00 session ceiling, $1.25 spent, playbook ceiling $2.00 (stops once settled steps reach cap; in-flight steps may overshoot)",
		);
		const subCent = {
			budget: {
				ceilingUsd: 5,
				currentUsd: 0.0034,
				playbookUsd: null,
			},
		};
		strictEqual(
			formatBudgetLine(subCent as unknown as Parameters<typeof formatBudgetLine>[0]),
			"budget: admitted under $5.00 session ceiling, $0.0034 spent, playbook declares no ceiling",
		);
		const zero = {
			budget: {
				ceilingUsd: 5,
				currentUsd: 0,
				playbookUsd: 1,
			},
		};
		strictEqual(
			formatBudgetLine(zero as unknown as Parameters<typeof formatBudgetLine>[0]),
			"budget: admitted under $5.00 session ceiling, $0.00 spent, playbook ceiling $1.00 (stops once settled steps reach cap; in-flight steps may overshoot)",
		);
	});

	it("resolves a rootless review-fix loop on cycle-1 pass without repair or cycle 2", async () => {
		const isolated = await isolatePancodeEnv("pancode-review-fix-pass-");
		try {
			ensurePancodeState();
			const root = join(isolated.dir, "repo");
			initGitRepository(root);
			const playbookPath = new URL("../../src/domains/agents/playbooks/review-fix.md", import.meta.url);
			const playbook = parsePlaybook(readFileSync(playbookPath, "utf8"), playbookPath.pathname);
			const vars = { task: "Review the uncommitted fix in src/example.ts." };
			const plan = compileFleetExecutionPlan({
				playbook,
				vars,
				task: renderPlaybookPrompt(playbook.body, vars),
				resolveAgent: (context) => ({
					requestedAuthority: context.scope === "readonly" ? "read-only" : "workspace-edit",
					approvedAuthority: context.scope === "readonly" ? "read-only" : "workspace-edit",
					expectedResultContract: context.gateRole === "reviewer" ? "review-verdict" : "mutation-report",
					executionRole: context.gateRole === "reviewer" ? "reviewer" : "builder",
				}),
			});
			const dispatched: Array<{ stepId: string; task: string }> = [];
			const passOutput = JSON.stringify({
				verdict: "pass",
				checks: [{ name: "diff review", passed: true, evidence: "uncommitted change matches request" }],
			});
			const dispatch = {
				preview: () => ({ costUpperBoundUsd: 0, host: { id: "local" } }),
				reservations: {
					prepare: () => ({ ownerId: "reservation-pass" }),
					release: () => null,
					rollback: () => null,
					rollbackUnconsumed: () => null,
				},
				abort: () => {},
				dispatch: async (req: DispatchRequest) => {
					const stepId = req.reservation?.memberId ?? "unknown";
					dispatched.push({ stepId, task: req.task });
					const runId = `run-${stepId}`;
					const receipt = {
						...fixtureReceiptDraft(fixtureEnvelope(runId)),
						agentId: req.agentId,
						connectionId: req.agentId === "reviewer" ? "conn-review" : "conn-build",
						wireModelId: req.agentId === "reviewer" ? "model-review" : "model-build",
						digest: createHash("sha256").update(runId).digest("hex"),
						output: { state: "final" as const, text: passOutput },
					};
					return { runId, events: (async function* () {})(), finalPromise: Promise.resolve(receipt) };
				},
			} as unknown as DispatchContract;

			const outcome = await executeFleetRun({
				plan,
				playbookName: "review-fix",
				commands: null,
				workspaceRoot: root,
				fleetRootId: "fleet-review-fix-pass",
				dispatch,
				agents: { getSpec: () => null },
				attributionEnabled: false,
			});

			strictEqual(outcome.cleanRun, true);
			strictEqual(outcome.resolvedLoopCount, 1);
			deepStrictEqual(
				dispatched.map((entry) => entry.stepId),
				["review.check.1"],
			);
			deepStrictEqual(outcome.result.loops, [
				{ loopId: "review", resolved: true, attempts: 1, repairs: 0, reason: "resolved" },
			]);
			deepStrictEqual(outcome.result.needsDecision, []);
			ok(outcome.result.unneeded.includes("review.repair.1"));
			ok(outcome.result.unneeded.includes("review.check.2"));
			const check1Task = dispatched[0]?.task ?? "";
			ok(!check1Task.includes("Verify the change that earlier steps of this chain made to the workspace"), check1Task);
			ok(check1Task.includes("No earlier step of this chain made the change"), check1Task);
		} finally {
			isolated.restore();
		}
	});

	it("runs repair and resolves on cycle-2 pass when a rootless review-fix check fails cycle 1", async () => {
		const isolated = await isolatePancodeEnv("pancode-review-fix-fail-pass-");
		try {
			ensurePancodeState();
			const root = join(isolated.dir, "repo");
			initGitRepository(root);
			const playbookPath = new URL("../../src/domains/agents/playbooks/review-fix.md", import.meta.url);
			const playbook = parsePlaybook(readFileSync(playbookPath, "utf8"), playbookPath.pathname);
			const vars = { task: "Review and repair the uncommitted change." };
			const plan = compileFleetExecutionPlan({
				playbook,
				vars,
				task: renderPlaybookPrompt(playbook.body, vars),
				resolveAgent: (context) => ({
					requestedAuthority: context.scope === "readonly" ? "read-only" : "workspace-edit",
					approvedAuthority: context.scope === "readonly" ? "read-only" : "workspace-edit",
					expectedResultContract: context.gateRole === "reviewer" ? "review-verdict" : "mutation-report",
					executionRole: context.gateRole === "reviewer" ? "reviewer" : "builder",
				}),
			});
			const dispatched: Array<{ stepId: string; task: string }> = [];
			const outputsByStep: Record<string, string> = {
				"review.check.1": JSON.stringify({
					verdict: "fail",
					checks: [{ name: "edge case", passed: false, evidence: "null input throws" }],
				}),
				"review.repair.1": JSON.stringify({
					mutatedPaths: ["src/example.ts"],
					validations: [{ name: "check", passed: true, evidence: "exit 0" }],
					commitMessage: "Handle null input",
					summary: "Handled null input",
					completion: { state: "done", limitations: [], unverified: [] },
				}),
				"review.check.2": JSON.stringify({
					verdict: "pass",
					checks: [{ name: "edge case", passed: true, evidence: "null input handled cleanly" }],
				}),
			};
			const dispatch = {
				preview: () => ({ costUpperBoundUsd: 0, host: { id: "local" } }),
				reservations: {
					prepare: () => ({ ownerId: "reservation-fail-pass" }),
					release: () => null,
					rollback: () => null,
					rollbackUnconsumed: () => null,
				},
				abort: () => {},
				dispatch: async (req: DispatchRequest) => {
					const stepId = req.reservation?.memberId ?? "unknown";
					dispatched.push({ stepId, task: req.task });
					const runId = `run-${stepId}`;
					const receipt = {
						...fixtureReceiptDraft(fixtureEnvelope(runId)),
						agentId: req.agentId,
						connectionId: req.agentId === "reviewer" ? "conn-review" : "conn-build",
						wireModelId: req.agentId === "reviewer" ? "model-review" : "model-build",
						digest: createHash("sha256").update(runId).digest("hex"),
						output: { state: "final" as const, text: outputsByStep[stepId] ?? "" },
					};
					return { runId, events: (async function* () {})(), finalPromise: Promise.resolve(receipt) };
				},
			} as unknown as DispatchContract;

			const outcome = await executeFleetRun({
				plan,
				playbookName: "review-fix",
				commands: null,
				workspaceRoot: root,
				fleetRootId: "fleet-review-fix-cycle2",
				dispatch,
				agents: { getSpec: () => null },
				attributionEnabled: false,
			});

			strictEqual(outcome.cleanRun, true);
			strictEqual(outcome.resolvedLoopCount, 1);
			deepStrictEqual(
				dispatched.map((entry) => entry.stepId),
				["review.check.1", "review.repair.1", "review.check.2"],
			);
			deepStrictEqual(outcome.result.loops, [
				{ loopId: "review", resolved: true, attempts: 2, repairs: 1, reason: "resolved" },
			]);
			deepStrictEqual(outcome.result.needsDecision, []);
			ok(outcome.result.unneeded.includes("review.repair.2"));
			ok(outcome.result.unneeded.includes("review.check.3"));
			const check1Task = dispatched[0]?.task ?? "";
			const check2Task = dispatched[2]?.task ?? "";
			ok(!check1Task.includes("Verify the change that earlier steps of this chain made to the workspace"), check1Task);
			ok(check2Task.includes("Verify the change that earlier steps of this chain made to the workspace"), check2Task);
		} finally {
			isolated.restore();
		}
	});

	it("still fails rooted review loops when an upstream ancestor receipt is missing and distinguishes rootless vs rooted check tasks", async () => {
		const rootedPlan = compileExecutionPlan({
			topology: "fleet",
			rootTask: "build and review",
			maxWorkers: 1,
			onFailure: "stop",
			steps: [
				{
					kind: "agent",
					id: "build",
					agentId: "coder",
					executionRole: "builder",
					scope: "workspace",
					expectedResultContract: "mutation-report",
					requestedAuthority: "workspace-edit",
					approvedAuthority: "workspace-edit",
					dependencies: [],
					task: "build",
				},
				{
					kind: "agent",
					id: "review.check.1",
					agentId: "reviewer",
					executionRole: "reviewer",
					scope: "readonly",
					expectedResultContract: "review-verdict",
					requestedAuthority: "read-only",
					approvedAuthority: "read-only",
					dependencies: ["build"],
					loop: { loopId: "review", role: "check", attempt: 1 },
					task: renderFleetCheckTask({
						request: "build and review",
						authors: [{ stepId: "build", agentId: "coder", repair: false }],
						note: "",
					}),
				},
			],
			loops: [{ id: "review", checkKind: "agent", maxAttempts: 1, checkStepIds: ["review.check.1"], repairStepIds: [] }],
		});
		const rootedCheck = rootedPlan.steps[1] as ExecutionPlanAgentStep;
		const reviewerReceipt = {
			...fixtureReceiptDraft(fixtureEnvelope("run-check-1")),
			agentId: "reviewer",
			digest: createHash("sha256").update("run-check-1").digest("hex"),
		} as unknown as Parameters<typeof stepRunOf>[0];
		const rootedLoop = rootedPlan.loops[0];
		if (!rootedLoop) throw new Error("expected rooted loop");
		const rootedDecision = await decideFleetLoop(
			{
				receiptsByStep: new Map([["review.check.1", stepRunOf(reviewerReceipt)]]),
				fleetRootId: "fleet-rooted",
				replayed: new Map(),
				rootTelemetry: { context: { sessionId: null, rootRunId: "fleet-rooted", runId: "fleet-rooted" } } as never,
				notice: () => {},
				livePlan: rootedPlan,
				independentReviewFresh: false,
			},
			{
				loop: rootedLoop,
				step: rootedCheck,
				attempt: 1,
				terminalAttempt: true,
				result: {
					...result("review.check.1"),
					output: JSON.stringify({
						verdict: "pass",
						checks: [{ name: "check", passed: true, evidence: "ok" }],
					}),
				},
				priorResults: new Map(),
			},
		);
		strictEqual(rootedDecision.resolved, false);
		strictEqual(rootedDecision.needsDecision, "loop 'review' cycle 1 has no sealed reviewer or subject run record");

		const rootlessPrompt = renderFleetCheckTask({
			request: "Review uncommitted changes.",
			authors: [],
			note: "",
			hasEarlierSteps: false,
			instructions: "No earlier step of this chain made the change.",
		});
		ok(rootlessPrompt.startsWith("Verify the change in the workspace."), rootlessPrompt);
		ok(
			!rootlessPrompt.includes("Verify the change that earlier steps of this chain made to the workspace"),
			rootlessPrompt,
		);
		ok(rootlessPrompt.includes("No earlier step of this chain made the change."), rootlessPrompt);
		const rootedPrompt = renderFleetCheckTask({
			request: "build and review",
			authors: [{ stepId: "build", agentId: "coder", repair: false }],
			note: "",
			hasEarlierSteps: true,
		});
		ok(rootedPrompt.startsWith("Verify the change that earlier steps of this chain made to the workspace"), rootedPrompt);
		ok(rootedPrompt.includes("The change under review was made by `build` (coder)."), rootedPrompt);
	});

	it("walks a 2-target route chain on connection failure and records routeMove, while a 1-target route does not fail over", async () => {
		const runChainCase = async (route: string | string[]) => {
			await isolateDispatchState();
			const settings = structuredClone(DEFAULT_SETTINGS);
			settings.safety.autonomy = "yolo";
			settings.fleet.retry.maxRetries = 1;
			settings.connections = [
				{ id: "primary", runtime: "openai", defaultModel: "m1" },
				{ id: "backup", runtime: "openai", defaultModel: "m2" },
			];
			settings.routes = { coder: route };
			const spawned: Array<{ connectionId: string; modelId: string }> = [];
			const bundle = makeDispatchBundle(dispatchStubContext({ settings }), {
				spawnWorker: (spec) => {
					const attempt = spawned.length;
					spawned.push({ connectionId: spec.connection.id, modelId: spec.wireModelId });
					const failFirst = attempt === 0;
					const resultPromise = Promise.resolve(
						failFirst
							? { exitCode: 1, signal: null, stderrTail: "[worker] provider error: HTTP 503 service unavailable" }
							: { exitCode: 0, signal: null },
					);
					return {
						pid: null,
						promise: resultPromise,
						heartbeatAt: { current: Date.now(), monotonic: 0 },
						events: (async function* () {
							if (!failFirst) {
								yield {
									type: "message_end" as const,
									message: { role: "assistant" as const, stopReason: "stop" as const, content: "ok" },
								};
							}
						})(),
						abort() {},
					};
				},
			});
			await bundle.extension.start();
			try {
				const handle = await bundle.contract.dispatch({
					agentId: "coder",
					task: "Complete the task",
					executionRole: "builder",
					requestOrigin: "user",
				});
				const assignment = bundle.contract.assignments?.get(handle.runId);
				ok(assignment);
				const receipt = await assignment.terminal;
				return { spawned, receipt };
			} finally {
				await bundle.extension.stop?.();
				restoreDispatchState();
			}
		};

		const twoTarget = await runChainCase(["primary/m1", "backup/m2"]);
		deepStrictEqual(twoTarget.spawned, [
			{ connectionId: "primary", modelId: "m1" },
			{ connectionId: "backup", modelId: "m2" },
		]);
		strictEqual(twoTarget.receipt?.connectionId, "backup");
		strictEqual(twoTarget.receipt?.wireModelId, "m2");
		strictEqual(twoTarget.receipt?.routeFrom, "user:coder");
		strictEqual(twoTarget.receipt?.routeMove?.fromConnectionId, "primary");
		strictEqual(twoTarget.receipt?.routeMove?.fromModelId, "m1");

		const oneTarget = await runChainCase("primary/m1");
		deepStrictEqual(oneTarget.spawned, [
			{ connectionId: "primary", modelId: "m1" },
			{ connectionId: "primary", modelId: "m1" },
		]);
		strictEqual(oneTarget.receipt?.connectionId, "primary");
		strictEqual(oneTarget.receipt?.wireModelId, "m1");
		strictEqual(oneTarget.receipt?.routeMove, undefined);
	});
});
