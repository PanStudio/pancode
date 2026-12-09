// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, rejects, strictEqual, throws } from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import type { DomainName } from "../../src/core/domain-loader.js";
import { setAutonomousCommitProcess } from "../../src/core/git-commit-attribution.js";
import { HEADLESS_PERMISSION_DENIED_REASON } from "../../src/core/headless-permission.js";
import { processBirthToken } from "../../src/core/process-identity.js";
import { validateSettings } from "../../src/core/settings-validate.js";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import { closeCollective, hostLedger, openPeerCollective } from "../../src/domains/agentives/index.js";
import type { Playbook } from "../../src/domains/agents/playbook.js";
import type { AgentSpec } from "../../src/domains/agents/spec.js";
import { routeValidationProjection } from "../../src/domains/dispatch/active-route-planner.js";
import {
	admit,
	createCapacityAdmissionController,
	foregroundEndpointBlock,
} from "../../src/domains/dispatch/admission.js";
import { AdmissionCanceledError, AdmissionTimedOutError } from "../../src/domains/dispatch/admission-error.js";
import type { AdmissionQueueRequest } from "../../src/domains/dispatch/admission-queue.js";
import { createAdmissionQueue, orderAdmissionRequests } from "../../src/domains/dispatch/admission-queue.js";
import { admissionWriteBoundaries } from "../../src/domains/dispatch/admission-scope.js";
import { failAttemptSeat, seatAttempt } from "../../src/domains/dispatch/attempt-ledger.js";
import { assessCapabilityMismatch } from "../../src/domains/dispatch/capability-match.js";
import type { CapacityLease, LeaseOwnerProbe } from "../../src/domains/dispatch/capacity-lease.js";
import {
	acquireCapacityLease,
	capacityLeaseUsage,
	capacityStateLockPath,
	claimLeaseCacheLane,
	claimMainCacheLane,
	readCapacityStateUnsafe,
	releaseMainCacheLanes,
} from "../../src/domains/dispatch/capacity-lease.js";
import type { DispatchRequest } from "../../src/domains/dispatch/contract.js";
import { type AgentRoleFacts, agentRoleFactsResolver } from "../../src/domains/dispatch/execution-role.js";
import { NEVER_STARTED_WORDS, workerFailureHeadline } from "../../src/domains/dispatch/failure-headline.js";
import type { FleetRunLauncher, FleetRunLaunchInput } from "../../src/domains/dispatch/fleet-run-launcher.js";
import { compileFleetRunPreview, fleetRouteResolver } from "../../src/domains/dispatch/fleet-run-preview.js";
import {
	isBoundedGateRolePrompt,
	REVIEWER_GATE_PROMPT,
	reviewerGatePrompt,
} from "../../src/domains/dispatch/gate-role-prompts.js";
import { normalizeDispatchIntent } from "../../src/domains/dispatch/intent.js";
import {
	architectPlanOutsideWriteRoots,
	classifyDispatchIntentCompatibility,
} from "../../src/domains/dispatch/intent-compatibility.js";
import {
	declaredScopeReplacementDiagnostic,
	inferredScopeParentTokenNotice,
	resolveDispatchPathScope,
} from "../../src/domains/dispatch/path-scope.js";
import {
	createDispatchReservation,
	rebindDispatchReservationMember,
	releaseDispatchReservationMemberAsync,
	sweepDispatchReservationsAtStartup,
} from "../../src/domains/dispatch/reservation-store.js";
import { flushRunFeed, readRunFeed } from "../../src/domains/dispatch/run-feed.js";
import {
	DISPATCH_BRIEFING_MAX_BYTES,
	INTERNAL_DISPATCH_BRIEFING_MAX_BYTES,
	validateJobSpec,
} from "../../src/domains/dispatch/validation.js";
import type { SpawnedWorker } from "../../src/domains/dispatch/worker-spawn.js";
import { joinWriterSet, WriterSetBusyError, writerSetConflict } from "../../src/domains/dispatch/writer-set.js";
import { openAuthStorage } from "../../src/domains/providers/auth/index.js";
import { endpointCapacityFor } from "../../src/domains/providers/endpoint-capacity.js";
import {
	EMPTY_CAPABILITIES,
	type ProvidersContract,
	type RuntimeDescriptor,
} from "../../src/domains/providers/index.js";
import claudeCodeRuntime from "../../src/domains/providers/runtimes/claude/claude-code.js";
import anthropic from "../../src/domains/providers/runtimes/cloud/anthropic.js";
import copilotSdkRuntime from "../../src/domains/providers/runtimes/copilot/copilot-sdk.js";
import { quotaSharedStatePath } from "../../src/domains/quota/shared-state.js";
import { credentialFingerprint } from "../../src/domains/quota/types.js";
import { isSubset, READONLY_SCOPE, WORKSPACE_SCOPE } from "../../src/domains/safety/scope.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { planFacts, planRouteSources, readDispatchPlan } from "../../src/interactive/dispatch-plan-summary.js";
import type { AutonomyLevel } from "../../src/lib/autonomy/autonomy.js";
import type { WorkerSpec } from "../../src/lib/worker-wire/spec-contract.js";
import { createDispatchTool } from "../../src/tools/dispatch.js";
import {
	competeSettingsFromArgs,
	councilSettingsFromArgs,
	reviewSettingsFromArgs,
} from "../../src/tools/dispatch-admission/settings.js";
import { createDispatchAdmissionController } from "../../src/tools/dispatch-admission.js";
import { dispatchRequestsFromArgs, taskForbidsWritesRefusal } from "../../src/tools/dispatch-arguments.js";
import { normalizeDispatchAdmission } from "../../src/tools/dispatch-normalize.js";
import { DISPATCH_PLAN_PREPARATION_ERROR_ARGUMENT, describeDispatchPlan } from "../../src/tools/dispatch-plan.js";
import type { DispatchPlaybookPort } from "../../src/tools/dispatch-playbook.js";
import type { DispatchToolDeps } from "../../src/tools/dispatch-types.js";
import { createRegistry } from "../../src/tools/registry.js";
import { isolateDispatchState, makeDispatchBundle, restoreDispatchState } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";

function queued(id: string, priority = 0): AdmissionQueueRequest<string> {
	return {
		requestId: id,
		assignmentId: id,
		priority,
		queuedAt: 10,
		deadlineAt: 1_000,
		planId: null,
		planOrder: null,
		value: id,
	};
}

function agent(id: string, capabilityClass: AgentSpec["capabilityClass"]): AgentSpec {
	return { id, capabilityClass } as AgentSpec;
}

/**
 * Stand in for another live PanCode process holding the shared admission lock:
 * this host, a live pid that is not ours, no birth token to contradict it.
 */
function holdCapacityLockAsPeer(): () => void {
	const lockPath = `${capacityStateLockPath()}.lock`;
	mkdirSync(dirname(lockPath), { recursive: true });
	writeFileSync(lockPath, `${JSON.stringify({ host: hostname(), pid: process.ppid, at: new Date().toISOString() })}\n`);
	return () => rmSync(lockPath, { force: true });
}

const CAPTURED_HEARTBEAT_MS = 3_600_000;

/** The controller's heartbeat, run on demand: its interval is captured so no test waits on a timer. */
function captureHeartbeat(t: TestContext): () => void {
	const beats: Array<() => void> = [];
	const realSetInterval = globalThis.setInterval;
	t.mock.method(
		globalThis,
		"setInterval",
		(callback: (...args: unknown[]) => void, delay: number, ...args: unknown[]) => {
			if (delay === CAPTURED_HEARTBEAT_MS) beats.push(() => callback(...args));
			return realSetInterval(callback, delay, ...args);
		},
	);
	return () => {
		strictEqual(beats.length, 1, "one controller heartbeat was captured");
		beats[0]?.();
	};
}

function storedLeaseIds(): string[] {
	return readCapacityStateUnsafe().leases.map((lease) => lease.leaseId);
}

/** Hold the next async write of the capacity store before it prepares its file, after it read its snapshot. */
function gateNextCapacityStoreWrite(): { reached: Promise<void>; open: () => void; restore: () => void } {
	const realOpen = fsPromises.open;
	const storeDir = dirname(capacityStateLockPath());
	let reach = (): void => {};
	const reached = new Promise<void>((resolve) => {
		reach = resolve;
	});
	let open = (): void => {};
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	let armed = true;
	fsPromises.open = (async (...args: Parameters<typeof fsPromises.open>) => {
		if (armed && dirname(String(args[0])) === storeDir) {
			armed = false;
			reach();
			await opened;
		}
		return realOpen(...args);
	}) as typeof fsPromises.open;
	syncBuiltinESMExports();
	return {
		reached,
		open,
		restore: () => {
			open();
			fsPromises.open = realOpen;
			syncBuiltinESMExports();
		},
	};
}

/** Fail the capacity store's next rename once with EIO, once armed. */
function failNextCapacityStoreRename(): { arm: () => void; restore: () => void } {
	const realRename = fs.renameSync;
	const statePath = capacityStateLockPath();
	let armed = false;
	fs.renameSync = (from: fs.PathLike, to: fs.PathLike): void => {
		if (armed && String(to) === statePath) {
			armed = false;
			throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
		}
		realRename(from, to);
	};
	syncBuiltinESMExports();
	return {
		arm: () => {
			armed = true;
		},
		restore: () => {
			fs.renameSync = realRename;
			syncBuiltinESMExports();
		},
	};
}

async function settledWithin<T>(promise: Promise<T>, turns: number): Promise<boolean> {
	let settled = false;
	void promise.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);
	for (let turn = 0; turn < turns && !settled; turn += 1) await sleep(5);
	return settled;
}

function capacityLimit(capacity: ReturnType<typeof endpointCapacityFor>): number {
	if (capacity === null) throw new TypeError("expected endpoint capacity");
	return capacity.limit;
}

describe("dispatch admission boundary", () => {
	it("validates harness origin only with an explicit read-only request and the internal briefing ceiling", () => {
		const request = { agentId: "scout", task: "Inspect the source", requestOrigin: "harness" };
		for (const candidate of [request, { ...request, readOnly: false }]) {
			deepStrictEqual(validateJobSpec(candidate), {
				ok: false,
				errors: ["requestOrigin harness requires readOnly true"],
			});
		}
		const validated = validateJobSpec({ ...request, readOnly: true });
		ok(validated.ok);
		strictEqual(validated.spec.requestOrigin, "harness");
		strictEqual(validated.spec.readOnly, true);
		ok(validateJobSpec({ ...request, readOnly: true, briefing: "x".repeat(DISPATCH_BRIEFING_MAX_BYTES + 1) }).ok);
		deepStrictEqual(
			validateJobSpec({ ...request, readOnly: true, briefing: "x".repeat(INTERNAL_DISPATCH_BRIEFING_MAX_BYTES + 1) }),
			{ ok: false, errors: [`briefing must be ${INTERNAL_DISPATCH_BRIEFING_MAX_BYTES} UTF-8 bytes or fewer`] },
		);
		deepStrictEqual(validateJobSpec({ ...request, requestOrigin: "unknown" }), {
			ok: false,
			errors: ["requestOrigin must be one of: user|agent|internal|harness"],
		});
	});

	it("pins the connection and the failover envelope under the connection key only", () => {
		const request = { agentId: "scout", task: "Inspect the source" };
		const candidate = { agentId: "scout", connection: "mini", model: "gemma", host: "local" };
		const validated = validateJobSpec({
			...request,
			connection: "mini",
			failover: "approved",
			allowedCandidates: [candidate],
		});
		ok(validated.ok);
		strictEqual(validated.spec.connection, "mini");
		deepStrictEqual(validated.spec.allowedCandidates, [candidate]);
		deepStrictEqual(validateJobSpec({ ...request, target: "mini" }), { ok: false, errors: ["unknown key: target"] });
		const { connection, ...oldCandidate } = candidate;
		deepStrictEqual(
			validateJobSpec({ ...request, failover: "approved", allowedCandidates: [{ ...oldCandidate, target: connection }] }),
			{
				ok: false,
				errors: ["allowedCandidates must be a non-empty array of exact {agentId, connection, model, host} tuples"],
			},
		);
	});

	it("carries council, review and compete routes under the connection key from the call and the settings roster", () => {
		const deps = {
			getAgentSpecs: () => [],
			getWorkerRosters: () => ({
				pair: {
					members: [
						{ label: "east", connection: "mini", model: "gemma", thinkingLevel: "low" },
						{ label: "west", connection: "cloud" },
					],
				},
			}),
		} as unknown as DispatchToolDeps;
		const judge = { agent: "verifier", connection: "cloud", model: "opus" };
		const rostered = councilSettingsFromArgs({ roster: "pair", synthesis: "judge", judge }, deps);
		ok(rostered.ok);
		deepStrictEqual(rostered.council.members, [
			{ label: "east", connection: "mini", model: "gemma", thinking: "low" },
			{ label: "west", connection: "cloud" },
		]);
		deepStrictEqual(rostered.council.judge, judge);
		const pair = [
			{ label: "north", connection: "cloud" },
			{ label: "south", connection: "mini", model: "gemma" },
		];
		const named = councilSettingsFromArgs({ members: pair }, deps);
		ok(named.ok);
		deepStrictEqual(named.council.members, pair);
		const review = reviewSettingsFromArgs({ review: { connection: "cloud" } });
		ok(review.ok);
		strictEqual(review.review?.connection, "cloud");
		const compete = competeSettingsFromArgs({ candidates: [{ connection: "mini" }, { model: "opus" }], judge });
		ok(compete.ok);
		deepStrictEqual(compete.compete.candidateRoutes, [{ connection: "mini" }, { model: "opus" }]);
		deepStrictEqual(compete.compete.judge, judge);
		ok(!JSON.stringify([rostered, named, review, compete]).includes("target"));
	});

	it("refuses a harness-origin coder in dispatch and preview and admits shadow Scout to worker creation", async () => {
		let starts = 0;
		const bundle = makeDispatchBundle(dispatchStubContext(), {
			spawnWorker: () => {
				starts += 1;
				throw new Error("fixture: Scout passed harness admission");
			},
		});
		await bundle.extension.start();
		try {
			const request = {
				task: "Inspect the source without editing files",
				executionRole: "builder" as const,
				requestOrigin: "harness" as const,
				readOnly: true,
			};
			await rejects(bundle.contract.dispatch({ ...request, agentId: "coder" }), {
				message: "dispatch: harness-origin runs require a read-only recipe; 'coder' is workspace-edit",
			});
			// A plan preview refuses what dispatch refuses, so no approved plan carries a run admission will reject.
			throws(() => bundle.contract.preview?.({ ...request, agentId: "coder" }), {
				message: "dispatch: harness-origin runs require a read-only recipe; 'coder' is workspace-edit",
			});
			strictEqual(starts, 0);
			await rejects(bundle.contract.dispatch({ ...request, agentId: "scout" }), {
				message: "fixture: Scout passed harness admission",
			});
			strictEqual(starts, 1);
		} finally {
			await bundle.extension.stop?.();
		}
	});

	it("admits a harness Scout task mentioning test only when empty typed intent is declared", async () => {
		let starts = 0;
		const bundle = makeDispatchBundle(dispatchStubContext(), {
			spawnWorker: () => {
				starts += 1;
				throw new Error("fixture: typed harness Scout passed admission");
			},
		});
		await bundle.extension.start();
		try {
			const request = {
				agentId: "scout",
				task: "Add a test that runs this repository's build commands.",
				executionRole: "explorer" as const,
				requestOrigin: "harness" as const,
				readOnly: true,
			};
			await rejects(bundle.contract.dispatch(request), /read-only recipe.*task classifies as test/u);
			throws(() => bundle.contract.preview?.(request), /read-only recipe.*task classifies as test/u);
			strictEqual(starts, 0);
			const declared = normalizeDispatchIntent(
				{ read_roots: [], write_roots: [], relevant_paths: [], expected_outputs: [], verification: [] },
				new Map(),
			);
			ok(declared.ok);
			await rejects(bundle.contract.dispatch({ ...request, intent: declared.intent }), {
				message: "fixture: typed harness Scout passed admission",
			});
			strictEqual(starts, 1);
		} finally {
			await bundle.extension.stop?.();
		}
	});

	it("refuses a same-endpoint foreground deadlock without spending the queue timeout", () => {
		const detail = foregroundEndpointBlock({
			endpointKey: "http://127.0.0.1:1234/v1",
			limits: { global: 4, hosts: {}, endpoints: { "http://127.0.0.1:1234/v1": 1 } },
			usage: {
				endpoints: { "http://127.0.0.1:1234/v1": 1 },
				endpointHolders: {
					"http://127.0.0.1:1234/v1": { leases: 0, reservations: 0, foregroundStreams: 1 },
				},
			},
		});
		match(detail ?? "", /cannot release its slot.*deadlock/u);
	});

	it("keeps ordinary worker saturation queueable", () => {
		strictEqual(
			foregroundEndpointBlock({
				endpointKey: "endpoint",
				limits: { global: 4, hosts: {}, endpoints: { endpoint: 1 } },
				usage: {
					endpoints: { endpoint: 1 },
					endpointHolders: { endpoint: { leases: 1, reservations: 0, foregroundStreams: 0 } },
				},
			}),
			null,
		);
	});

	it("queues behind a worker lease sharing a full endpoint with a foreground stream, and refuses only when foreground streams fill it", () => {
		const check = (holders: { leases: number; reservations: number; foregroundStreams: number }) =>
			foregroundEndpointBlock({
				endpointKey: "endpoint",
				limits: { global: 4, hosts: {}, endpoints: { endpoint: 2 } },
				usage: { endpoints: { endpoint: 2 }, endpointHolders: { endpoint: holders } },
			});
		strictEqual(check({ leases: 1, reservations: 0, foregroundStreams: 1 }), null);
		match(check({ leases: 0, reservations: 0, foregroundStreams: 2 }) ?? "", /cannot release its slot.*deadlock/u);
	});

	beforeEach(async () => isolateDispatchState());
	afterEach(() => restoreDispatchState());

	it("hands out prompt cache lanes across processes: workers on their lease, main sessions beside it, both freed with their owner (M-11)", async () => {
		const peer = { pid: 999_001, token: "peer-birth" };
		let peerAlive = true;
		const probe: LeaseOwnerProbe = {
			birthToken: (pid) => (pid === peer.pid ? (peerAlive ? peer.token : null) : processBirthToken(pid)),
			tokenProvesDeath: true,
		};
		const limits = { global: 4, hosts: { local: 4 }, endpoints: {} };
		const asPeer = { ownerPid: peer.pid, processBirthToken: peer.token, probe };
		// Another process's main session holds lane 0; this process's sessions take the next lanes and keep them.
		strictEqual(claimMainCacheLane({ key: "head", conversation: "peer-session", ...asPeer }), 0);
		strictEqual(claimMainCacheLane({ key: "head", conversation: "ours", probe }), 1);
		strictEqual(claimMainCacheLane({ key: "head", conversation: "ours", probe }), 1, "a held lane is kept");
		strictEqual(claimMainCacheLane({ key: "other head", conversation: "elsewhere", probe }), 0);
		// Workers take lanes on their leases, and no capacity reader counts a main session's lane.
		const peerLease = acquireCapacityLease({ assignmentId: "peer-worker", hostId: "local", limits, ...asPeer });
		const ownLease = acquireCapacityLease({ assignmentId: "own-worker", hostId: "local", limits, probe });
		strictEqual(await claimLeaseCacheLane(peerLease.leaseId, "worker head", { probe }), 0);
		strictEqual(await claimLeaseCacheLane(ownLease.leaseId, "worker head", { probe }), 1);
		deepStrictEqual(readCapacityStateUnsafe().leases.find((lease) => lease.leaseId === ownLease.leaseId)?.cacheLane, {
			key: "worker head",
			lane: 1,
		});
		strictEqual(capacityLeaseUsage({ probe }).global, 2);
		// The peer dies: its lease and its main lane are reaped by owner pid and birth token, and both lanes free.
		peerAlive = false;
		strictEqual(claimMainCacheLane({ key: "head", conversation: "next", probe }), 0);
		const later = acquireCapacityLease({ assignmentId: "later-worker", hostId: "local", limits, probe });
		strictEqual(await claimLeaseCacheLane(later.leaseId, "worker head", { probe }), 0);
		// A released conversation resumed in another process takes its old lane back while it is free.
		releaseMainCacheLanes(undefined);
		strictEqual(claimMainCacheLane({ key: "head", conversation: "ours", probe }), 1);
		strictEqual(claimMainCacheLane({ key: "head", conversation: "fresh", probe }), 0);
	});

	it("refuses a pinned route only on a fresh, explicit provider quota denial, naming window, reset and evidence age (R3)", async () => {
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.connections = [{ id: "codex", runtime: "openai-codex", defaultModel: "gpt-6-luna" }];
		settings.fleet.default.connection = "codex";
		settings.fleet.default.model = "gpt-6-luna";
		let starts = 0;
		const options = {
			spawnWorker: (): never => {
				starts += 1;
				throw new Error("fixture: route admitted");
			},
		};
		const bundle = makeDispatchBundle(dispatchStubContext({ settings }), options);
		// The stub's default openai target has no quota adapter.
		const unmetered = makeDispatchBundle(dispatchStubContext(), options);
		// A target that names its own Codex login spends a credential the quota adapter never read.
		const ownLoginSettings = structuredClone(settings);
		ownLoginSettings.connections = [
			{ id: "codex", runtime: "openai-codex", defaultModel: "gpt-6-luna", auth: { oauthProfile: "codex-work" } },
		];
		const ownLogin = makeDispatchBundle(dispatchStubContext({ settings: ownLoginSettings }), options);
		await bundle.extension.start();
		await unmetered.extension.start();
		await ownLogin.extension.start();
		const nowMs = Date.now();
		const resetsAt = new Date(nowMs + 3_600_000).toISOString();
		const login = (access: string) => ({
			type: "oauth" as const,
			access,
			refresh: "r",
			expires: nowMs + 3_600_000,
			updatedAt: new Date(nowMs).toISOString(),
		});
		openAuthStorage().set("openai-codex", login("codex-login"));
		openAuthStorage().set("codex-work", login("codex-work-login"));
		const routeScope = credentialFingerprint("codex", "codex-login");
		const writeReading = (snapshot: Record<string, unknown>, scope: string | null = routeScope) => {
			const reading = {
				providerId: "codex",
				displayName: "Codex",
				status: "ok",
				fetchedAt: new Date(nowMs - 30_000).toISOString(),
				access: "denied",
				overage: "refused",
				windows: [
					{ key: "session", label: "5h", usedPct: 100, resetsAt },
					{ key: "weekly", label: "Weekly", usedPct: 40, resetsAt },
				],
				...snapshot,
			};
			const path = quotaSharedStatePath();
			mkdirSync(dirname(path), { recursive: true });
			const entries = { codex: { snapshot: reading, storedAtMs: nowMs - 30_000, scope } };
			writeFileSync(path, `${JSON.stringify({ version: 2, entries, misses: {}, cleared: {} })}\n`);
		};
		const task = "Inspect the source without editing files";
		const pinned = (through = bundle) =>
			through.contract.dispatch({
				agentId: "scout",
				task,
				executionRole: "explorer",
				connection: "codex",
				model: "gpt-6-luna",
			});
		try {
			writeReading({});
			await rejects(pinned(), (error: Error) => {
				match(
					error.message,
					/^dispatch: admission denied: provider-quota-denied: Codex denies further use on its 5h window at 100% used/u,
				);
				ok(error.message.includes(`resets ${resetsAt}`), error.message);
				match(error.message, /evidence 3\ds old.*Route codex\/gpt-6-luna was not moved/u);
				return true;
			});
			strictEqual(starts, 0, "a denied route is neither spawned nor moved");
			// A full window the provider did not deny (credits or overage still pay, or no stated status) admits, as does
			// a denial that is stale, past the cache TTL, past its reset (canonical or not) or another or an unknown credential's.
			const admitted: Array<[Record<string, unknown>, string | null]> = [
				[{ access: "allowed", overage: "permitted", credits: { display: "120", usedPct: null } }, routeScope],
				[{ access: "unknown", overage: "unknown" }, routeScope],
				[{ access: undefined, overage: undefined }, routeScope],
				[{ stale: true }, routeScope],
				[{ fetchedAt: new Date(nowMs - 6 * 60_000).toISOString() }, routeScope],
				[
					{ windows: [{ key: "session", label: "5h", usedPct: 100, resetsAt: new Date(nowMs - 1_000).toISOString() }] },
					routeScope,
				],
				[{ windows: [{ key: "session", label: "5h", usedPct: 100, resetsAt: "2020-01-01T00:00:00Z" }] }, routeScope],
				[{ status: "error" }, routeScope],
				[{}, "another-login"],
				[{}, null],
			];
			for (const [snapshot, scope] of admitted) {
				writeReading(snapshot, scope);
				await rejects(pinned(), { message: "fixture: route admitted" });
			}
			// A route with no quota adapter, or one spending its own named login, admits unchanged beside a fresh denial.
			writeReading({});
			await rejects(unmetered.contract.dispatch({ agentId: "scout", task, executionRole: "explorer" }), {
				message: "fixture: route admitted",
			});
			await rejects(pinned(ownLogin), { message: "fixture: route admitted" });
			strictEqual(starts, admitted.length + 2);
		} finally {
			await bundle.extension.stop?.();
			await unmetered.extension.stop?.();
			await ownLogin.extension.stop?.();
		}
	});

	it("states each run's bounds on the plan card: a priced estimate at the output bound, else only the timers and tool ceiling it has (M6)", async () => {
		const planText = async (
			runtime: RuntimeDescriptor,
			model: string,
			maxOutputTokens = 0,
			extra: Record<string, unknown> = {},
		) => {
			const settings = structuredClone(DEFAULT_SETTINGS);
			settings.connections = [
				{
					id: "api",
					runtime: runtime.id,
					defaultModel: model,
					...(runtime.kind === "subprocess" ? { trustedUnmediated: true } : {}),
				},
			];
			settings.fleet.default = { ...settings.fleet.default, connection: "api", model };
			settings.chat.maxOutputTokens = maxOutputTokens;
			const context = dispatchStubContext({ settings, runtime });
			const bundle = makeDispatchBundle(context);
			await bundle.extension.start();
			try {
				const tool = createDispatchTool({
					dispatch: bundle.contract,
					getAgentSpecs: () => context.getContract("agents")?.listSpecs() ?? [],
					getAutonomy: () => "yolo",
				});
				const prepared = tool.prepareAdmissionArguments?.({
					agent: "coder",
					mode: "sequential",
					budget: { toolCalls: 1000 },
					tasks: [{ task: "Rename the helper." }, { task: "Update its callers." }],
					...extra,
				});
				ok(prepared);
				strictEqual(prepared[DISPATCH_PLAN_PREPARATION_ERROR_ARGUMENT], undefined);
				const text = tool.describeDispatchPlan?.(prepared).text ?? "";
				tool.disposeAdmissionArguments?.(prepared);
				return text;
			} finally {
				await bundle.extension.stop?.();
			}
		};
		// A Copilot subscription route has no rates: its card names only the bounds that do stop it.
		const unpriced = await planText(copilotSdkRuntime, "gpt-6-luna");
		match(
			unpriced,
			/limits: unpriced route: each response stops at 10m, and the run stops at its 30m wall clock; PanCode stops it at 300 tool calls/u,
		);
		// The approval card's Plan rows carry the same limits text the plan signs, once when both workers share it.
		const card = readDispatchPlan(unpriced);
		ok(card);
		const cardLimits = planFacts(card).filter((fact) => fact.label === "limits");
		strictEqual(cardLimits.length, 1, unpriced);
		ok(unpriced.split("\n").includes(`    limits: ${cardLimits[0]?.value}`), unpriced);
		match(cardLimits[0]?.value ?? "", /PanCode stops it at 300 tool calls/u);
		// The plan names the setting that chose the route, and the card says a session's /model is not it (F17).
		ok(unpriced.split("\n").includes("    route: fleet default"), unpriced);
		match(
			planRouteSources(card).shared ?? "",
			/^fleet default; workers follow fleet routing, not the session's \/model/u,
		);
		// The session cost limit never holds an unpriced route, so a plan of only those states no limit on its card.
		match(unpriced, /^advisory session cost baseline: \$/mu);
		strictEqual(card.cost, null);
		// And every forecast line the plan prints beside a route, in order, so the visible card shows them too.
		const signedForecasts = unpriced.split("\n").flatMap((line) => /^\s+forecast: (.+)$/u.exec(line)?.[1] ?? []);
		ok(signedForecasts.length > 0, unpriced);
		deepStrictEqual(
			planFacts(card)
				.filter((fact) => fact.label === "forecast")
				.map((fact) => fact.value),
			signedForecasts,
		);
		match(
			await planText(copilotSdkRuntime, "gpt-6-luna", 0, { timeout_ms: 120000 }),
			/limits: unpriced route: each response stops at 10m, and the call's time limit stops the run within 2m; PanCode stops it at 300 tool calls/u,
		);
		// An external one-shot worker's tool calls are not counted, so no tool ceiling is promised.
		const external = await planText(claudeCodeRuntime, "claude-haiku-5-5");
		match(external, /limits: .*one launch whose tool calls PanCode cannot count, so no tool ceiling applies/u);
		ok(!/PanCode stops it at/u.test(external), external);
		const priced = (maxOutputTokens: number) => planText(anthropic, "claude-haiku-5-5", maxOutputTokens);
		const estimate = (text: string) => /limits: cost (~\S+ est) per model call at a (\d+)-token output bound/u.exec(text);
		const [small, large] = [estimate(await priced(100)), estimate(await priced(4000))];
		strictEqual(small?.[2], "100");
		strictEqual(large?.[2], "4000");
		ok(small?.[1] !== large?.[1], `${small?.[1]} moves with the output bound to ${large?.[1]}`);
		match(readDispatchPlan(await priced(100))?.cost ?? "", /^counts against this session's \$\S+ limit$/u);
	});

	it("runs a 6-task plan on a 4-slot endpoint as two waves with a notice, not a refusal (M8)", async () => {
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.connections = [
			{ id: "local", runtime: "openai", defaultModel: "gpt-4o", url: "http://127.0.0.1:9/v1", maxConcurrentRequests: 4 },
		];
		settings.fleet.default = { ...settings.fleet.default, connection: "local", model: "gpt-4o" };
		const context = dispatchStubContext({ settings });
		const bundle = makeDispatchBundle(context);
		await bundle.extension.start();
		try {
			const admission = createDispatchAdmissionController({
				dispatch: bundle.contract,
				getAgentSpecs: () => context.getContract("agents")?.listSpecs() ?? [],
				getAutonomy: () => "yolo",
			} as DispatchToolDeps);
			const prepared = admission.prepareAdmissionArguments({
				agent: "scout",
				mode: "parallel",
				tasks: [1, 2, 3, 4, 5, 6].map((n) => ({ task: `Inspect module ${n} of the fixture.` })),
			});
			ok(prepared);
			strictEqual(prepared[DISPATCH_PLAN_PREPARATION_ERROR_ARGUMENT], undefined, JSON.stringify(prepared));
			const snapshot = admission.state.trustedExecutionSnapshots.get(prepared);
			const notices = snapshot?.kind === "dispatch" ? (snapshot.notices ?? []) : [];
			match(notices.join("\n"), /^dispatch waves: the 6 tasks run as 2 waves of at most 4,/mu, JSON.stringify(notices));
			admission.disposeAdmissionArguments(prepared);
		} finally {
			await bundle.extension.stop?.();
		}
	});

	it("seals a batch whose tasks name id and depends_on as one dependency plan, and refuses a shape it cannot run", async () => {
		const context = dispatchStubContext();
		const bundle = makeDispatchBundle(context);
		await bundle.extension.start();
		try {
			const admission = createDispatchAdmissionController({
				dispatch: bundle.contract,
				getAgentSpecs: () => context.getContract("agents")?.listSpecs() ?? [],
				getAutonomy: () => "default",
			} as DispatchToolDeps);
			const tasks = [
				{ id: "map", task: "Map the parser module." },
				{ id: "tests", task: "Read the parser tests.", depends_on: ["map"] },
				{ id: "docs", task: "Read the parser docs.", depends_on: ["map"] },
			];
			const prepared = admission.prepareAdmissionArguments({ agent: "scout", tasks });
			strictEqual(prepared[DISPATCH_PLAN_PREPARATION_ERROR_ARGUMENT], undefined, JSON.stringify(prepared));
			deepStrictEqual(admission.state.trustedExecutionPlans.get(prepared)?.waves, [["map"], ["tests", "docs"]]);
			const plan = describeDispatchPlan(prepared, true);
			strictEqual(plan.topology, "fleet");
			strictEqual(plan.taskCount, 3);
			// A dependency plan always parks for the operator outside yolo, read-only steps included.
			strictEqual(plan.planScale, true);
			strictEqual(plan.readOnlyPlan, undefined);
			match(plan.text, /^source: dependency-plan execution-plan=[0-9a-f]{64} /mu);
			admission.disposeAdmissionArguments(prepared);
			const refusal = (extra: Record<string, unknown>, planTasks: unknown[] = tasks) => {
				const refused = admission.prepareAdmissionArguments({ agent: "scout", tasks: planTasks, ...extra });
				admission.disposeAdmissionArguments(refused);
				return String(refused[DISPATCH_PLAN_PREPARATION_ERROR_ARGUMENT]);
			};
			match(
				refusal({}, [
					{ id: "a", task: "Read a.", depends_on: ["b"] },
					{ id: "b", task: "Read b.", depends_on: ["a"] },
				]),
				/depends_on forms a cycle \(a -> b -> a\)/u,
			);
			match(refusal({}, [{ id: "a", task: "Read a.", depends_on: ["ghost"] }]), /depends on 'ghost', which no task/u);
			match(refusal({ mode: "sequential" }), /drop mode=sequential/u);
			match(refusal({ detach: true }), /runs attached.*drop detach/u);
			// A8: a wrapped field is refused, never unwrapped or dropped; advanced:{review} once ran ungated.
			match(refusal({ advanced: { review: { max_cycles: 2 } } }), /^dispatch: unknown field advanced; nothing/u);
		} finally {
			await bundle.extension.stop?.();
		}
	});

	it("refuses envelope.runs smaller than the parallel task count at admission and admits equal or larger counts", async () => {
		const context = dispatchStubContext();
		const specs = context.getContract("agents")?.listSpecs() ?? [];
		const bundle = makeDispatchBundle(context);
		await bundle.extension.start();
		try {
			const admission = createDispatchAdmissionController({
				dispatch: bundle.contract,
				getAgentSpecs: () => specs,
			});
			const tasks = [
				{ task: "Read README.md and summarize it." },
				{ task: "Read package.json and summarize it." },
				{ task: "Read tsconfig.json and summarize it." },
			];
			const refused = admission.prepareAdmissionArguments({
				agent: "scout",
				mode: "parallel",
				tasks,
				envelope: { runs: 2 },
			});
			match(
				String(refused[DISPATCH_PLAN_PREPARATION_ERROR_ARGUMENT]),
				/envelope\.runs \(2\) must be at least the task count \(3\)/u,
			);
			admission.disposeAdmissionArguments(refused);

			const exact = admission.prepareAdmissionArguments({
				agent: "scout",
				mode: "parallel",
				tasks,
				envelope: { runs: 3 },
			});
			strictEqual(exact[DISPATCH_PLAN_PREPARATION_ERROR_ARGUMENT], undefined, JSON.stringify(exact));
			admission.disposeAdmissionArguments(exact);
		} finally {
			await bundle.extension.stop?.();
		}
	});

	it("runs a dependency plan's first step before the steps that depend on it", async () => {
		const started: string[] = [];
		const context = dispatchStubContext();
		const bundle = makeDispatchBundle(context, {
			journalRunEvents: false,
			spawnWorker: (spec) => {
				started.push(spec.task.split(" ")[0] ?? "");
				return {
					pid: null,
					heartbeatAt: { current: Date.now(), monotonic: performance.now() },
					abort() {},
					promise: Promise.resolve({ exitCode: 0, signal: null }),
					events: (async function* () {
						const finding = { claim: "the package names itself", path: "package.json", line: 1 };
						const content = JSON.stringify({ findings: [finding], needsSplit: false, proposedSubtasks: [] });
						yield { type: "pancode_tool_finish", payload: { tool: "read", outcome: "ok" } };
						yield { type: "message_end", message: { role: "assistant", stopReason: "stop", content } };
						yield { type: "agent_end" };
					})(),
				};
			},
		});
		await bundle.extension.start();
		try {
			const tool = createDispatchTool({
				dispatch: bundle.contract,
				getAutonomy: () => "yolo",
				getAgentSpecs: () => context.getContract("agents")?.listSpecs() ?? [],
			});
			const prepared = tool.prepareAdmissionArguments?.({
				agent: "scout",
				tasks: [
					{ id: "map", task: "map the parser module." },
					{ id: "tests", task: "tests: read the parser tests.", depends_on: ["map"] },
					{ id: "docs", task: "docs: read the parser docs.", depends_on: ["map"] },
				],
			});
			ok(prepared);
			strictEqual(prepared[DISPATCH_PLAN_PREPARATION_ERROR_ARGUMENT], undefined, JSON.stringify(prepared));
			const result = await tool.run(prepared);
			strictEqual(result.kind, "ok", JSON.stringify(result));
			strictEqual(started[0], "map");
			deepStrictEqual(started.slice(1).sort(), ["docs:", "tests:"]);
		} finally {
			await bundle.extension.stop?.();
		}
	});

	it("starts a playbook from dispatch: a preview answers with the card, a run parks once on it and launches the sealed plan (F1)", async () => {
		const context = dispatchStubContext();
		const agents = context.getContract("agents");
		ok(agents);
		const bundle = makeDispatchBundle(context);
		await bundle.extension.start();
		const root = mkdtempSync(join(tmpdir(), "dispatch-playbook-"));
		try {
			const book = {
				bounded: false,
				name: "survey",
				description: "Survey fixture",
				path: join(root, "survey.md"),
				body: "Survey {{task}} and report.",
				maxWorkers: 1,
				budgetUsd: null,
				onFailure: "stop",
				steps: [{ kind: "agent", id: "survey", agent: "scout", scope: "readonly", dependencies: [] }],
			} as unknown as Playbook;
			const launched: FleetRunLaunchInput[] = [];
			const port: DispatchPlaybookPort = {
				launcher: {
					launch: (input: FleetRunLaunchInput) => {
						launched.push(input);
						return { status: "refused", reason: "fixture: the launcher took the run" };
					},
				} as unknown as FleetRunLauncher,
				workspaceRoot: () => root,
				detachable: true,
				preview: (name, vars, intent) =>
					compileFleetRunPreview({
						workspaceRoot: root,
						name,
						vars,
						...(intent !== undefined ? { intent } : {}),
						getAgentSpec: (id) => agents.getSpec(id),
						roleFacts: agentRoleFactsResolver((id) => agents.getSpec(id)),
						// The request a step's route preflight sends, which is the one its run sends.
						resolveRoute: fleetRouteResolver(
							(request) => {
								previewed.push(request);
								return null as never;
							},
							agentRoleFactsResolver((id) => agents.getSpec(id)),
						),
						load: () => ({ playbook: book, commands: null }),
					}),
			};
			const previewed: DispatchRequest[] = [];
			let autonomy: AutonomyLevel = "default";
			const registry = createRegistry({ safety: createWorkerSafety({ cwd: root }), autonomy: () => autonomy });
			registry.register(
				createDispatchTool({
					dispatch: bundle.contract,
					getAgentSpecs: () => agents.listSpecs(),
					getAutonomy: () => autonomy,
					playbooks: port,
				}),
			);
			const asks: string[] = [];
			let answer: "approve" | "deny" | "headless" = "approve";
			registry.onPermissionRequired((_call, decision, meta) => {
				asks.push(decision.kind === "ask" ? decision.rejection.short : decision.kind);
				if (answer === "approve") {
					void registry.resumeParkedCalls({ actionClass: "dispatch", requestId: meta.requestId, requestedBy: "test" });
				} else if (answer === "deny") {
					registry.cancelParkedCalls("Operator denied this action.", { denied: true });
				} else registry.cancelParkedCalls(HEADLESS_PERMISSION_DENIED_REASON);
			});
			const call = (playbook: Record<string, unknown>) =>
				registry.invoke({
					tool: "dispatch",
					args: { playbook: { name: "survey", vars: { task: "the parser" }, ...playbook } },
				});

			// A preview is read-only: it answers with the card, parks nothing and starts nothing.
			const preview = await call({ preview: true });
			ok(preview.kind === "ok" && preview.result.kind === "ok", JSON.stringify(preview));
			match(preview.result.output, /survey/u);
			deepStrictEqual([asks.length, launched.length], [0, 0]);
			// Omitted, empty, or whitespace-only task alongside playbook is admitted; non-empty task is refused (348).
			for (const blankTask of ["", "   "]) {
				const withBlank = await registry.invoke({
					tool: "dispatch",
					args: { playbook: { name: "survey", vars: { task: "the parser" }, preview: true }, task: blankTask },
				});
				ok(withBlank.kind === "ok" && withBlank.result.kind === "ok", JSON.stringify(withBlank));
			}
			const withNonEmptyTask = await registry.invoke({
				tool: "dispatch",
				args: { playbook: { name: "survey", vars: { task: "the parser" }, preview: true }, task: "extra work" },
			});
			match(JSON.stringify(withNonEmptyTask), /cannot combine with task/u);
			deepStrictEqual([asks.length, launched.length], [0, 0]);

			// Declined or headless-denied, the run never reaches the launcher; headless names the CLI way forward.
			answer = "deny";
			strictEqual((await call({})).kind, "blocked");
			answer = "headless";
			const headless = await call({});
			ok(headless.kind === "blocked");
			match(JSON.stringify(headless.decision), /pancode fleet run survey \\"<task>\\"/u);
			strictEqual(launched.length, 0);

			// Approved once on the card, the launcher gets the sealed plan as the main agent's run.
			answer = "approve";
			const approved = await call({});
			ok(approved.kind === "ok" && approved.result.kind === "error", JSON.stringify(approved));
			match(approved.result.message, /fixture: the launcher took the run/u);
			deepStrictEqual(asks, [
				"playbook survey needs approval (1 step) at autonomy default",
				"playbook survey needs approval (1 step) at autonomy default",
				"playbook survey needs approval (1 step) at autonomy default",
			]);
			strictEqual(launched.length, 1);
			strictEqual(launched[0]?.origin, "model");
			const compiled = port.preview("survey", { task: "the parser" });
			ok(compiled.ok);
			strictEqual(launched[0]?.preview.planHash, compiled.preview.planHash);

			// Yolo runs it with no ask.
			autonomy = "yolo";
			ok((await call({})).kind === "ok");
			deepStrictEqual([asks.length, launched.length], [3, 2]);

			// The call's intent is every step's declared scope, sealed with the plan, so no step reads its scope out of
			// the task prose. The playbook keeps its own write boundary, checks and outputs: write roots arrive as scope
			// and a named check is refused.
			const scoped = (intent: Record<string, unknown>, playbook: Record<string, unknown> = {}) =>
				registry.invoke({
					tool: "dispatch",
					args: { playbook: { name: "survey", vars: { task: "the parser" }, ...playbook }, intent },
				});
			strictEqual(previewed.at(-1)?.intent, undefined);
			ok((await scoped({ read_roots: ["docs"], write_roots: ["src"], relevant_paths: ["src/parser"] })).kind === "ok");
			deepStrictEqual(launched[2]?.preview.intent?.writeRoots, ["src"]);
			const sent = previewed.at(-1)?.intent;
			deepStrictEqual([sent?.readRoots, sent?.writeRoots, sent?.relevantPaths], [["docs"], [], ["src", "src/parser"]]);
			match(JSON.stringify(await scoped({ verification: [{ check: "test" }] })), /so omit verification/u);
			strictEqual(launched.length, 3);
			// An intent naming no path leaves the step its inferred scope: an empty declaration would switch inference off.
			ok((await scoped({ verification: [] })).kind === "ok");
			strictEqual(previewed.at(-1)?.intent, undefined);
			// The intent is part of the card, so a preview's start call names it.
			const shown = await scoped({ read_roots: ["docs"] }, { preview: true });
			ok(shown.kind === "ok" && shown.result.kind === "ok");
			match(shown.result.output, /\) and this call's intent;/u);
		} finally {
			rmSync(root, { recursive: true, force: true });
			await bundle.extension.stop?.();
		}
	});

	it("refuses a playbook when its file or route drifts between approval card and launch, and enforces a read-only ceiling", async () => {
		const context = dispatchStubContext();
		const agents = context.getContract("agents");
		ok(agents);
		const bundle = makeDispatchBundle(context);
		await bundle.extension.start();
		const root = mkdtempSync(join(tmpdir(), "dispatch-playbook-drift-"));
		try {
			let body = "Survey {{task}} carefully.";
			let scope: "readonly" | "workspace" | "worktree" = "readonly";
			let currentUsd = 0.0011;
			let budgetVerdict: "under" | "at" | "over" = "under";
			const launched: FleetRunLaunchInput[] = [];
			const port: DispatchPlaybookPort = {
				launcher: {
					launch: (input: FleetRunLaunchInput) => {
						launched.push(input);
						return { status: "refused", reason: "fixture: launcher reached" };
					},
				} as unknown as FleetRunLauncher,
				workspaceRoot: () => root,
				detachable: true,
				preview: (name, vars) =>
					compileFleetRunPreview({
						workspaceRoot: root,
						name,
						vars,
						budget: { verdict: budgetVerdict, currentUsd, ceilingUsd: 5 },
						getAgentSpec: (id) => agents.getSpec(id),
						roleFacts: agentRoleFactsResolver((id) => agents.getSpec(id)),
						load: () => ({
							playbook: {
								bounded: false,
								name: "survey",
								description: "Survey fixture",
								path: join(root, "survey.md"),
								body,
								maxWorkers: 1,
								budgetUsd: null,
								onFailure: "stop",
								steps: [{ kind: "agent", id: "survey", agent: "scout", scope, dependencies: [] }],
							} as unknown as Playbook,
							commands: null,
						}),
					}),
			};
			let driftMode: "spend-under" | "spend-over" | "body" = "spend-under";
			const registry = createRegistry({ safety: createWorkerSafety({ cwd: root }), autonomy: () => "default" });
			registry.register(
				createDispatchTool({
					dispatch: bundle.contract,
					getAgentSpecs: () => agents.listSpecs(),
					getAutonomy: () => "default",
					playbooks: port,
				}),
			);
			registry.onPermissionRequired((_call, _decision, meta) => {
				if (driftMode === "spend-under") {
					// Simulate the proposing assistant turn finishing its spend fold while the card is open.
					currentUsd = 0.0016;
				} else if (driftMode === "spend-over") {
					currentUsd = 5.01;
					budgetVerdict = "over";
				} else {
					// Simulate the playbook changing on disk while the operator reads the approval card.
					body = "Survey {{task}} and rewrite the repo.";
				}
				void registry.resumeParkedCalls({ actionClass: "dispatch", requestId: meta.requestId, requestedBy: "test" });
			});
			const spendTicked = await registry.invoke({
				tool: "dispatch",
				args: { playbook: { name: "survey", vars: { task: "the parser" } } },
			});
			ok(spendTicked.kind === "ok" && spendTicked.result.kind === "error", JSON.stringify(spendTicked));
			match(spendTicked.result.message, /fixture: launcher reached/u);
			strictEqual(launched.length, 1, "routine session spend ticking under the ceiling preserves the approval");

			driftMode = "spend-over";
			const overBudget = await registry.invoke({
				tool: "dispatch",
				args: { playbook: { name: "survey", vars: { task: "the parser" } } },
			});
			ok(overBudget.kind === "ok" && overBudget.result.kind === "error", JSON.stringify(overBudget));
			match(overBudget.result.message, /budget ceiling crossed/u);
			strictEqual(launched.length, 1, "crossing the budget ceiling while waiting on the card refuses launch");

			currentUsd = 0.0016;
			budgetVerdict = "under";
			driftMode = "body";
			const drifted = await registry.invoke({
				tool: "dispatch",
				args: { playbook: { name: "survey", vars: { task: "the parser" } } },
			});
			ok(drifted.kind === "ok" && drifted.result.kind === "error", JSON.stringify(drifted));
			match(drifted.result.message, /changed since the approved card/u);
			strictEqual(launched.length, 1, "a drifted playbook must never reach the launcher");
			launched.length = 0;

			// Under a read-only registry ceiling: preview is allowed, writing/worktree playbooks are refused,
			// and a purely read-only playbook forwards readOnly: true into turnConstraints.
			body = "Survey {{task}} carefully.";
			const roRegistry = createRegistry({
				safety: createWorkerSafety({ cwd: root }),
				autonomy: () => "yolo",
				readOnly: true,
			});
			roRegistry.register(
				createDispatchTool({
					dispatch: bundle.contract,
					getAgentSpecs: () => agents.listSpecs(),
					getAutonomy: () => "yolo",
					playbooks: port,
				}),
			);
			scope = "workspace";
			const roPreview = await roRegistry.invoke({
				tool: "dispatch",
				args: { playbook: { name: "survey", vars: { task: "the parser" }, preview: true } },
			});
			ok(roPreview.kind === "ok" && roPreview.result.kind === "ok", JSON.stringify(roPreview));
			const roWrite = await roRegistry.invoke({
				tool: "dispatch",
				args: { playbook: { name: "survey", vars: { task: "the parser" } } },
			});
			ok(roWrite.kind === "ok" && roWrite.result.kind === "error", JSON.stringify(roWrite));
			match(roWrite.result.message, /cannot run under a read-only ceiling/u);
			strictEqual(launched.length, 0, "workspace-writing playbook refused under read-only");

			scope = "worktree";
			const roWorktree = await roRegistry.invoke({
				tool: "dispatch",
				args: { playbook: { name: "survey", vars: { task: "the parser" } } },
			});
			ok(roWorktree.kind === "ok" && roWorktree.result.kind === "error", JSON.stringify(roWorktree));
			match(roWorktree.result.message, /worktree isolation and cannot run under a read-only ceiling/u);
			strictEqual(launched.length, 0, "worktree playbook refused under read-only");

			scope = "readonly";
			const roReadonly = await roRegistry.invoke({
				tool: "dispatch",
				args: { playbook: { name: "survey", vars: { task: "the parser" } } },
			});
			ok(roReadonly.kind === "ok" && roReadonly.result.kind === "error", JSON.stringify(roReadonly));
			match(roReadonly.result.message, /fixture: launcher reached/u);
			strictEqual(launched.length, 1);
			strictEqual(launched[0]?.turnConstraints?.readOnly, true);

			// Under --allow-tools, worktree-isolated playbooks follow the same delegated-write gate as compete (231).
			scope = "worktree";
			launched.length = 0;
			const noWrite = await registry.invoke(
				{ tool: "dispatch", args: { playbook: { name: "survey", vars: { task: "the parser" } } } },
				{ turnConstraints: { allowedTools: ["dispatch", "finish"], delegatedTools: ["read"] } },
			);
			ok(noWrite.kind === "ok" && noWrite.result.kind === "error", JSON.stringify(noWrite));
			match(noWrite.result.message, /--delegate-tools including write, or --allow-tools/u);
			strictEqual(launched.length, 0);

			const withWrite = await registry.invoke(
				{ tool: "dispatch", args: { playbook: { name: "survey", vars: { task: "the parser" } } } },
				{ turnConstraints: { allowedTools: ["dispatch", "finish"], delegatedTools: ["write"] } },
			);
			ok(withWrite.kind === "ok" && withWrite.result.kind === "error", JSON.stringify(withWrite));
			match(withWrite.result.message, /fixture: launcher reached/u);
			strictEqual(launched.length, 1);
		} finally {
			rmSync(root, { recursive: true, force: true });
			await bundle.extension.stop?.();
		}
	});

	it("preserves declared intent through admission when briefing quotes an absolute workspace", async () => {
		const context = dispatchStubContext();
		const agents = context.getContract("agents");
		ok(agents);
		const bundle = makeDispatchBundle(context, {
			spawnWorker: () => {
				throw new Error("preparation must not spawn a worker");
			},
		});
		await bundle.extension.start();
		try {
			const tool = createDispatchTool({
				dispatch: bundle.contract,
				getAgentSpecs: () => agents.listSpecs(),
				getAutonomy: () => "yolo",
			});
			ok(tool.prepareAdmissionArguments);
			for (const workspace of ["/tmp/source-repository.", "C:\\work\\source-repository."]) {
				for (const count of [1, 2]) {
					const prepared = tool.prepareAdmissionArguments({
						agent: "coder",
						mode: "pipeline",
						briefing: `The inspected workspace is ${workspace}`,
						intent: { read_roots: ["slugify/slugify.py", "test.py"], expected_outputs: [] },
						tasks: Array.from({ length: count }, () => ({
							task: "Explain smart_truncate from the declared source; do not edit files.",
						})),
					});
					strictEqual(prepared[DISPATCH_PLAN_PREPARATION_ERROR_ARGUMENT], undefined);
					const plan = tool.describeDispatchPlan?.(prepared);
					ok(plan);
					strictEqual(plan.topology, "pipeline");
					strictEqual(plan.taskCount, count);
					for (const task of plan.tasks) {
						deepStrictEqual(task.intent?.readRoots, ["slugify/slugify.py", "test.py"]);
						deepStrictEqual(task.intent?.writeRoots, []);
					}
					ok(!plan.text.includes("scope mode=inferred"));
					tool.disposeAdmissionArguments?.(prepared);
				}
			}
			const intentless = tool.prepareAdmissionArguments({
				task: "Explain the source",
				briefing: "Workspace /tmp/source-repository.",
				agent: "coder",
			});
			match(String(intentless[DISPATCH_PLAN_PREPARATION_ERROR_ARGUMENT]), /scope_path_absolute/u);
			// A home path names no repository path, and is not read as the absolute path after its tilde (bt-11 r).
			const home = tool.prepareAdmissionArguments({
				task: "Explain the source",
				briefing: "My notes are in ~/notes/plan.md.",
				agent: "coder",
			});
			strictEqual(home[DISPATCH_PLAN_PREPARATION_ERROR_ARGUMENT], undefined);
			tool.disposeAdmissionArguments?.(home);
			const invalid = tool.prepareAdmissionArguments({
				task: "Explain the source",
				agent: "coder",
				intent: { read_roots: ["../outside"] },
			});
			ok(typeof invalid[DISPATCH_PLAN_PREPARATION_ERROR_ARGUMENT] === "string");
			strictEqual(bundle.contract.listRuns().length, 0);
		} finally {
			await bundle.extension.stop?.();
		}
	});

	it("refuses a pinned read-only recipe for a mutation and admits sound capability pairings", () => {
		const specs = [agent("verifier", "verification"), agent("coder", "workspace-edit")];
		const mismatch = assessCapabilityMismatch({
			agentId: "verifier",
			capabilityClass: "verification",
			task: "Fix the off-by-one bug in src/sum.ts",
			autoSelected: false,
			resultContractKind: "verifier-report",
			specs,
		});
		strictEqual(mismatch?.verdict, "refuse");
		strictEqual(mismatch?.suggestedAgentId, "coder");
		strictEqual(
			assessCapabilityMismatch({
				agentId: "coder",
				capabilityClass: "workspace-edit",
				task: "Fix the off-by-one bug in src/sum.ts",
				autoSelected: false,
				resultContractKind: "mutation-report",
				specs,
			}),
			null,
		);
	});

	it("admits Scout investigation wording without authorizing configuration writes", () => {
		const specs = [agent("scout", "read-only"), agent("coder", "workspace-edit")];
		const assess = (task: string) =>
			assessCapabilityMismatch({
				agentId: "scout",
				capabilityClass: "read-only",
				task,
				autoSelected: false,
				resultContractKind: "scout-report",
				specs,
			});
		for (const task of [
			'Find where pancode captures or could capture environment awareness (machine name, user name) during init/configure/context bootstrap. Look at: src/domains/context/bootstrap.ts, src/cli/configure.ts, src/cli/context.ts, and any settings/state files that store environment info. Report the relevant code paths, existing patterns for storing config, and where a new "environment" field would fit naturally.',
			"Find where to add environment awareness",
			"Find where the config loader stores settings",
			"Look at the config loader and identify extension points",
		]) {
			const mismatch = assess(task);
			ok(mismatch === null || mismatch.verdict === "flag", task);
		}
		for (const task of [
			"Add environment awareness to the config loader",
			"Write the report to disk",
			"Find and fix the bug",
		]) {
			const mismatch = assess(task);
			strictEqual(mismatch?.verdict, "refuse", task);
			ok(!mismatch.detail.includes("dispatch 'scout' to check"), mismatch.detail);
		}
	});

	it("admits verification work and read-only inspection of test files", () => {
		const specs = [
			agent("verifier", "verification"),
			agent("debugger", "verification"),
			agent("scout", "read-only"),
			agent("coder", "workspace-edit"),
		];
		const contracts = { verifier: "verifier-report", debugger: "debugger-report", scout: "scout-report" } as const;
		const assess = (
			agentId: "verifier" | "debugger" | "scout",
			capabilityClass: "verification" | "read-only",
			task: string,
		) =>
			assessCapabilityMismatch({
				agentId,
				capabilityClass,
				task,
				autoSelected: false,
				resultContractKind: contracts[agentId],
				specs,
			});
		strictEqual(assess("verifier", "verification", "Check whether the retry tests pass"), null);
		strictEqual(assess("verifier", "verification", "Verify that npm test succeeds"), null);
		strictEqual(assess("scout", "read-only", "Inspect tests/retry.test.ts and report what it covers"), null);
		strictEqual(assess("scout", "read-only", "Read src/retry.test.ts and summarize it"), null);
		strictEqual(assess("verifier", "verification", "Write new retry tests")?.verdict, "refuse");
		// M-40: a build-and-verify batch. The check task's `m.add(1,1)` is a method call, not the verb "add".
		const batch = [
			'Without editing any file, verify m.add(1,1)==2 by running python3 -c "import m; assert m.add(1,1)==2" and report',
			"Add a function sub(a, b) returning a - b to m.py",
		] as const;
		strictEqual(assess("debugger", "verification", batch[0]), null);
		strictEqual(
			assessCapabilityMismatch({
				agentId: "coder",
				capabilityClass: "workspace-edit",
				task: batch[1],
				autoSelected: false,
				resultContractKind: "mutation-report",
				specs,
			}),
			null,
		);
		strictEqual(assess("debugger", "verification", "Fix the bug in m.py")?.verdict, "refuse");
		// M-42: the same member call is no read root, inferred or declared; the file name beside it still is.
		const roots = (task: string, intent?: ReturnType<typeof normalizeDispatchIntent>) =>
			resolveDispatchPathScope({
				cwd: tmpdir(),
				task,
				...(intent?.ok === true ? { intent: intent.intent } : {}),
			} as Parameters<typeof resolveDispatchPathScope>[0]);
		deepStrictEqual(roots(batch[0]).workingContextPaths, []);
		deepStrictEqual(roots(`${batch[0]} from m.py; x.name() too`).workingContextPaths, ["m.py"]);
		deepStrictEqual(roots(batch[0], normalizeDispatchIntent({ version: 2 }, new Map())).inferredOnlyPaths, []);
	});

	it("reads 'change nothing' and 'leave X unchanged' as prohibitions, not mutation requests", () => {
		const specs = [agent("verifier", "verification"), agent("coder", "workspace-edit")];
		const verdict = (task: string) =>
			assessCapabilityMismatch({
				agentId: "verifier",
				capabilityClass: "verification",
				task,
				autoSelected: false,
				resultContractKind: "verifier-report",
				specs,
			})?.verdict ?? null;
		const table: ReadonlyArray<[string, "refuse" | "flag" | null]> = [
			[
				"Run `python3 bench/heat_check.py --plain` against ref/heat-reference.json and `python3 -m pytest -q tests`, and report each gate as pass or fail. Change nothing.",
				null,
			],
			["Run bench/heat_check.py and pytest, and report each gate as pass or fail. Change nothing.", null],
			["Run the test suite and report each gate as pass or fail. Edit nothing, modify no files.", null],
			["Run the tests and report the result; write nothing to disk.", null],
			["Run the tests and report failures. Leave the source tree unchanged.", null],
			["Run the tests and report failures, then change nothing else.", null],
			["Run the tests and report; do not change anything.", null],
			["Run the tests. Change the retry limit to 5.", "refuse"],
			["Run the tests. Change anything that fails.", "refuse"],
			["Run the tests, fix the failures and change nothing else.", "refuse"],
			["Leave the docs untouched. Run the tests and update the failing snapshot tests.", "refuse"],
			["Run the tests. Change nothing, then write new retry tests.", "refuse"],
			["Run the tests. Change nothing except the retry limit to 5.", "refuse"],
			["Run the tests. Edit nothing else but the retry limit.", "refuse"],
			["Run the tests. Change nothing in src/config.ts except the retry limit to 5.", "refuse"],
			["Run the tests. Leave docs untouched but also update tests to keep rows intact.", "refuse"],
		];
		for (const [task, expected] of table) strictEqual(verdict(task), expected, task);
	});

	it("lets a typed intent that declares no writes outrank the prose classifier for a read-only recipe", () => {
		const specs = [agent("scout", "read-only"), agent("coder", "workspace-edit")];
		const task = "Reconnaissance question: find every caller of shouldCompact; then write the failing test first.";
		strictEqual(
			assessCapabilityMismatch({
				agentId: "scout",
				capabilityClass: "read-only",
				task,
				autoSelected: false,
				resultContractKind: "scout-report",
				specs,
			})?.verdict,
			"refuse",
		);
		strictEqual(
			assessCapabilityMismatch({
				agentId: "scout",
				capabilityClass: "read-only",
				task,
				autoSelected: false,
				resultContractKind: "scout-report",
				specs,
				intent: { writeRoots: [], expectedOutputs: [] },
			}),
			null,
		);
		strictEqual(
			assessCapabilityMismatch({
				agentId: "scout",
				capabilityClass: "read-only",
				task,
				autoSelected: false,
				resultContractKind: "scout-report",
				specs,
				intent: { writeRoots: ["src/"], expectedOutputs: [] },
			})?.verdict,
			"refuse",
		);
	});

	it("treats a typed readOnly request as no-write intent for capability matching without disabling path inference", async () => {
		const specs = [agent("debugger", "verification"), agent("coder", "workspace-edit")];
		const playbookTask =
			"Fix the off-by-one bug in src/stats.js.\n\nDiagnose. Find the cause with file and line.\n\nFix. Fix the cause and add a reproduction test.";
		strictEqual(
			assessCapabilityMismatch({
				agentId: "debugger",
				capabilityClass: "verification",
				task: playbookTask,
				autoSelected: false,
				resultContractKind: "debugger-report",
				specs,
			})?.verdict,
			"refuse",
		);
		strictEqual(
			assessCapabilityMismatch({
				agentId: "debugger",
				capabilityClass: "verification",
				task: playbookTask,
				autoSelected: false,
				resultContractKind: "debugger-report",
				specs,
				readOnly: true,
			}),
			null,
		);
		strictEqual(
			assessCapabilityMismatch({
				agentId: "debugger",
				capabilityClass: "verification",
				task: playbookTask,
				autoSelected: false,
				resultContractKind: "debugger-report",
				specs,
				readOnly: true,
				intent: { writeRoots: ["src/"], expectedOutputs: [] },
			})?.verdict,
			"refuse",
		);
		const bundle = makeDispatchBundle(dispatchStubContext());
		await bundle.extension.start();
		try {
			const preview = bundle.contract.preview;
			ok(preview);
			throws(
				() =>
					preview({
						agentId: "debugger",
						executionRole: "explorer",
						task: playbookTask,
						cwd: tmpdir(),
					}),
				/cannot write to the workspace/u,
			);
			const admitted = preview({
				agentId: "debugger",
				executionRole: "explorer",
				task: playbookTask,
				cwd: tmpdir(),
				readOnly: true,
			});
			strictEqual(admitted.agentId, "debugger");
			const scope = resolveDispatchPathScope({
				agentId: "debugger",
				executionRole: "explorer",
				task: playbookTask,
				cwd: tmpdir(),
				readOnly: true,
			});
			strictEqual(scope.source, "inferred");
			deepStrictEqual(scope.workingContextPaths, ["src/stats.js"]);
		} finally {
			await bundle.extension.stop?.();
		}
	});

	it("strips host-only expect before validateJobSpec and restores it on projection", () => {
		const request = {
			agentId: "coder",
			executionRole: "builder" as const,
			task: "Write a failing test first",
			cwd: tmpdir(),
			expect: "red" as const,
		};
		const rejected = validateJobSpec(request);
		strictEqual(rejected.ok, false);
		match(rejected.errors.join("; "), /unknown key: expect/u);
		const projection = routeValidationProjection(request, false);
		const validated = validateJobSpec(projection.jobSpec);
		strictEqual(validated.ok, true);
		strictEqual(projection.restore(validated.spec).expect, "red");
	});

	it("orders capacity requests deterministically and fails closed at the queue bound", async () => {
		deepStrictEqual(
			orderAdmissionRequests([queued("b"), queued("a"), queued("urgent", 1)]).map((entry) => entry.requestId),
			["urgent", "a", "b"],
		);
		const queue = createAdmissionQueue<string>({ maxSize: 1, now: () => 10 });
		const first = queue.enqueue(queued("first"));
		await rejects(queue.enqueue(queued("second")), /queue full/u);
		queue.cancel("first");
		strictEqual((await first).state, "canceled");

		// 25 same-millisecond requests dequeue in exact FIFO enqueue order regardless of requestId sort order (265c).
		const fifo = createAdmissionQueue<string>({ maxSize: 32, now: () => 10 });
		const ids = Array.from({ length: 25 }, (_, i) => `req-${String(24 - i).padStart(2, "0")}`);
		const pending = ids.map((id) => fifo.enqueue(queued(id)));
		deepStrictEqual(
			ids.map(() => fifo.admitNext(10)?.requestId),
			ids,
		);
		await Promise.all(pending);
	});

	it("keeps queue spans monotonic while admission timestamps and deadlines remain epoch", async (t) => {
		let wallClock = Date.now();
		let elapsed = 0;
		t.mock.method(performance, "now", () => elapsed);
		const queue = createAdmissionQueue<string>({ maxSize: 1, now: () => wallClock });
		for (const jump of [-60_000, 120_000]) {
			const request = { ...queued("first"), queuedAt: wallClock, deadlineAt: wallClock + 300_000 };
			const pending = queue.enqueue(request);
			wallClock += jump;
			elapsed += 25;
			strictEqual(queue.admitNext()?.requestId, request.requestId);
			const admitted = await pending;
			ok(admitted.state === "admitted");
			strictEqual(admitted.queueWaitMs, 25);
			strictEqual(admitted.admittedAt, wallClock);
			deepStrictEqual(admitted.request, request);
		}
		const canceled = queue.enqueue({ ...queued("first"), queuedAt: wallClock, deadlineAt: wallClock + 1000 });
		elapsed += 10;
		queue.cancel("first");
		strictEqual((await canceled).state, "canceled");
		const retry = queue.enqueue({ ...queued("first"), queuedAt: wallClock, deadlineAt: wallClock + 1000 });
		elapsed += 5;
		queue.admitNext();
		const admitted = await retry;
		ok(admitted.state === "admitted");
		strictEqual(admitted.queueWaitMs, 5);
		const expired = queue.enqueue({ ...queued("expired"), queuedAt: wallClock, deadlineAt: wallClock - 1 });
		strictEqual(queue.admitNext(), null);
		strictEqual((await expired).state, "timed_out");
	});

	it("uses operator capacity, then discovered capacity, then the conservative local default", () => {
		const connection = { id: "local", runtime: "llamacpp", url: "http://localhost:8080/v1" };
		const runtime = { id: "llamacpp", tier: "local-native" as const };
		strictEqual(
			capacityLimit(
				endpointCapacityFor({ connection: { ...connection, maxConcurrentRequests: 3 }, runtime, discoveredSlots: 2 }, {}),
			),
			3,
		);
		strictEqual(capacityLimit(endpointCapacityFor({ connection, runtime, discoveredSlots: 2 }, {})), 2);
		strictEqual(capacityLimit(endpointCapacityFor({ connection, runtime }, {})), 1);
	});

	it("names the root or action that exceeds the orchestrator scope in a subset denial", () => {
		const verdict = admit(
			{
				requestedScope: { ...WORKSPACE_SCOPE, allowedWriteRoots: ["/elsewhere/src/a.js"] },
				orchestratorScope: WORKSPACE_SCOPE,
				requestedActions: [],
				agentId: "git-master",
			},
			isSubset,
		);
		strictEqual(verdict.admitted, false);
		match(
			verdict.reason,
			/^scope git-master is not a subset of the orchestrator scope: write root \/elsewhere\/src\/a\.js lies outside/,
		);
		match(verdict.reason, /leave write_roots empty/);
		const actions = admit(
			{
				requestedScope: WORKSPACE_SCOPE,
				orchestratorScope: READONLY_SCOPE,
				requestedActions: [],
				agentId: "coder",
			},
			isSubset,
		);
		match(actions.reason, /needs action class dispatch, execute, write/);
	});

	it("maps a task worktree's write boundaries back onto the checkout for the subset check", () => {
		const root = process.cwd();
		const worktree = { root, path: "/dev/shm/pancode-test-worktrees/run1" };
		const mapped = admissionWriteBoundaries({ taskWorktree: worktree as never }, [
			"/dev/shm/pancode-test-worktrees/run1/src/a.js",
			"/dev/shm/pancode-test-worktrees/run1/test/",
			"/unrelated/place.js",
		]);
		deepStrictEqual(mapped, [join(root, "src/a.js"), `${join(root, "test")}/`, "/unrelated/place.js"]);
		const admitted = admit(
			{
				requestedScope: { ...WORKSPACE_SCOPE, allowedWriteRoots: mapped.slice(0, 2) },
				orchestratorScope: WORKSPACE_SCOPE,
				requestedActions: [],
				agentId: "git-master",
			},
			isSubset,
		);
		strictEqual(admitted.admitted, true);
		deepStrictEqual(admissionWriteBoundaries({}, ["/x/y.js"]), ["/x/y.js"]);
	});

	it("reads a dot scope entry as the repository root instead of refusing the declaration", () => {
		// Local models write read_roots: ["."] to say "the whole repository" and
		// then spend a round on the rejection; the root is what an empty scope
		// already means, so the entry is dropped rather than refused. An output
		// path still has to name a file.
		const scoped = normalizeDispatchIntent({ version: 2, read_roots: [".", "src/"], write_roots: ["./"] }, new Map());
		ok(scoped.ok);
		deepStrictEqual(scoped.intent.readRoots, ["src/"]);
		deepStrictEqual(scoped.intent.writeRoots, []);
		const output = normalizeDispatchIntent({ version: 2, expected_outputs: ["."] }, new Map());
		strictEqual(output.ok, false);
		if (!output.ok) {
			match(output.message, /repository-relative file paths/);
			match(output.message, /host commits worktree tasks/);
		}
		const commit = normalizeDispatchIntent(
			{ version: 2, write_roots: ["src/duration.js"], expected_outputs: ["commit"] },
			new Map(),
		);
		ok(commit.ok);
		const findings = classifyDispatchIntentCompatibility({ intent: commit.intent });
		const refusal = findings.find((finding) => finding.code === "intent_outputs_outside_write_roots");
		ok(refusal);
		match(refusal.message, /actual file paths within the authorized write_roots/);
		match(refusal.message, /host commits worktree tasks/);
	});

	it("refuses a network-off native worker on an SSH host whose sandbox lacks network isolation, and admits when network or opt-in allows it", async () => {
		const netBrokenSandbox = {
			available: true,
			backend: "bwrap" as const,
			reason: null,
			network: "bubblewrap cannot isolate the network here: Operation not permitted",
		};
		const host = { id: "netbox", kind: "ssh" as const, host: "netbox.invalid" };
		const previewWith = async (
			mutate: (settings: typeof DEFAULT_SETTINGS) => void,
			req: Parameters<NonNullable<ReturnType<typeof makeDispatchBundle>["contract"]["preview"]>>[0],
			sandbox: {
				available: boolean;
				backend: "bwrap";
				reason: null;
				network: string | null;
				degraded?: string;
			} = netBrokenSandbox,
		) => {
			const settings = structuredClone(DEFAULT_SETTINGS);
			settings.fleet.hosts = [{ id: "netbox", host: "netbox.invalid", maxWorkers: 1 }];
			mutate(settings);
			const bundle = makeDispatchBundle(dispatchStubContext({ settings }), {
				previewHost: () => ({ host, sandbox }),
			});
			await bundle.extension.start();
			try {
				const preview = bundle.contract.preview;
				ok(preview);
				return preview(req);
			} finally {
				await bundle.extension.stop?.();
			}
		};
		// Default network-off native worker (verifier has no web_fetch): refused naming the host and network reason.
		await rejects(
			() =>
				previewWith(() => {}, {
					agentId: "verifier",
					executionRole: "checker",
					task: "Verify tests pass.",
					cwd: tmpdir(),
				}),
			/host 'netbox'.*bubblewrap cannot isolate the network here/u,
		);
		// Operator opt-in under auto admits it (commands unsandboxed); required still refuses it.
		const optedIn = await previewWith(
			(s) => {
				if (s.fleet.hosts[0]) s.fleet.hosts[0].allowUnsandboxed = true;
			},
			{ agentId: "verifier", executionRole: "checker", task: "Verify tests pass.", cwd: tmpdir() },
		);
		strictEqual(optedIn.host.id, "netbox");
		await rejects(
			() =>
				previewWith(
					(s) => {
						s.safety.sandbox = "required";
						if (s.fleet.hosts[0]) s.fleet.hosts[0].allowUnsandboxed = true;
					},
					{ agentId: "verifier", executionRole: "checker", task: "Verify tests pass.", cwd: tmpdir() },
				),
			/host 'netbox'.*safety\.sandbox is required/u,
		);
		// With safety.egress.workers.mode open, non-Hoare workers do not need --unshare-net, so required admits them.
		const withNet = await previewWith(
			(s) => {
				s.safety.sandbox = "required";
				s.safety.egress.workers.mode = "open";
			},
			{ agentId: "verifier", executionRole: "checker", task: "Verify tests pass.", cwd: tmpdir() },
		);
		strictEqual(withNet.host.id, "netbox");
		// A Hoare verifier still forces network off even when safety.egress.workers.mode is open, so it is refused.
		await rejects(
			() =>
				previewWith(
					(s) => {
						s.safety.egress.workers.mode = "open";
						if (s.fleet.hosts[0]) s.fleet.hosts[0].allowUnsandboxed = true;
					},
					{
						agentId: "verifier",
						executionRole: "checker",
						task: "Verify tests pass.",
						cwd: tmpdir(),
						resultContractOverride: { kind: "verifier-report", assurance: "mechanized" },
					},
				),
			/host 'netbox'.*assurance level needs one/u,
		);
		// Holding web_fetch no longer brings shell network, so a default coder still needs --unshare-net and is refused,
		// and a proxied worker needs it too, since its only route out is the bridge into the namespace.
		for (const mode of ["off", "proxied"] as const) {
			await rejects(
				() =>
					previewWith(
						(s) => {
							s.safety.sandbox = "required";
							s.safety.egress.workers.mode = mode;
							if (s.fleet.hosts[0]) s.fleet.hosts[0].allowUnsandboxed = true;
						},
						{ agentId: "coder", executionRole: "builder", task: "Inspect files.", cwd: tmpdir() },
					),
				/host 'netbox'/u,
			);
		}
		// A host whose bwrap runs without its seccomp baseline is partial: auto admits it, required refuses it.
		const partial = { ...netBrokenSandbox, network: null, degraded: "bubblewrap did not load the seccomp filter" };
		const checker = { agentId: "verifier", executionRole: "checker" as const, task: "Verify tests pass.", cwd: tmpdir() };
		strictEqual((await previewWith(() => {}, checker, partial)).host.id, "netbox");
		await rejects(
			() =>
				previewWith(
					(s) => {
						s.safety.sandbox = "required";
						if (s.fleet.hosts[0]) s.fleet.hosts[0].allowUnsandboxed = true;
					},
					checker,
					partial,
				),
			/host 'netbox'.*its OS sandbox is partial: bubblewrap did not load the seccomp filter\) and safety\.sandbox is required/u,
		);
	});

	it("refuses an architect whose write_roots exclude its plan's contract path before any worker runs", () => {
		const contract = { kind: "architect-plan", path: ".pancode/artifacts/PLAN.md" };
		const refusal = architectPlanOutsideWriteRoots("architect", contract, { writeRoots: ["PLAN.md"] });
		match(
			refusal ?? "",
			/writes its plan only to \.pancode\/artifacts\/PLAN\.md, which intent\.write_roots \[PLAN\.md\] exclude/,
		);
		strictEqual(
			architectPlanOutsideWriteRoots("architect", contract, { writeRoots: ["PLAN.md", ".pancode/artifacts"] }),
			null,
		);
		strictEqual(architectPlanOutsideWriteRoots("architect", contract, { writeRoots: [] }), null);
		strictEqual(architectPlanOutsideWriteRoots("coder", { kind: "mutation-report" }, { writeRoots: ["src"] }), null);
	});

	it("bounds admission errors and escapes control characters from declared paths", () => {
		const normalized = normalizeDispatchIntent(
			{ version: 2, write_roots: ["src"], expected_outputs: ["bad\u001b[2Jname\u009b31m"] },
			new Map(),
		);
		ok(normalized.ok);
		const findings = classifyDispatchIntentCompatibility({
			intent: normalized.intent,
			writeRoots: [`\u001b[2J${"x".repeat(20_000)}`],
		});
		for (const finding of findings) {
			ok(!finding.message.includes("\u001b") && !finding.message.includes("\u009b"));
			ok(Buffer.byteLength(finding.message, "utf8") <= 4096);
		}
		const outside = findings.find((finding) => finding.code === "intent_outputs_outside_write_roots");
		ok(outside);
		ok(outside.message.includes("\\u{1b}"));
		const malformed = normalizeDispatchIntent({ [`\u001b[2J${"x".repeat(20_000)}`]: true }, new Map());
		ok(!malformed.ok);
		ok(!malformed.message.includes("\u001b"));
		ok(Buffer.byteLength(malformed.message, "utf8") <= 4096);
	});

	it("infers a path from a briefing that quotes an import specifier instead of refusing the dispatch", () => {
		// "./parser.js" in prose is the same repository path without the prefix;
		// a live orchestrator lost two dispatch rounds to the dot-segment refusal.
		const scope = resolveDispatchPathScope({
			task: "Make parseLine trim trailing whitespace",
			briefing: "tests/round-trip.test.ts imports ./parser.js and index.ts re-exports it",
		} as Parameters<typeof resolveDispatchPathScope>[0]);
		strictEqual(scope.source, "inferred");
		ok(scope.workingContextPaths.includes("parser.js"));
	});

	it("anchors a quoted ../ specifier that names a real file, drops one that does not, and names both rewrites", () => {
		// Round-5 run 3: a coder briefing quoted `import { Store } from "../src/store.js"`
		// out of test/store.test.ts and admission failed the whole dispatch with
		// scope_path_malformed. Inference never sees the quote's origin, so
		// the remainder is probed against the dispatch root instead of refused.
		const root = mkdtempSync(join(tmpdir(), "pancode-path-scope-"));
		try {
			mkdirSync(join(root, "src"), { recursive: true });
			writeFileSync(join(root, "src", "store.js"), "export const store = 1;\n", "utf8");
			const scope = resolveDispatchPathScope({
				cwd: root,
				task: "Make the store durable",
				briefing: 'test/store.test.ts has import { Store } from "../src/store.js" and ../src/absent.js',
			} as Parameters<typeof resolveDispatchPathScope>[0]);
			strictEqual(scope.source, "inferred");
			ok(scope.workingContextPaths.includes("src/store.js"), scope.workingContextPaths.join(","));
			ok(!scope.workingContextPaths.includes("../src/absent.js"), scope.workingContextPaths.join(","));
			deepStrictEqual(scope.parentTokens, [
				{ token: "../src/store.js", resolved: "src/store.js", source: "briefing" },
				{ token: "../src/absent.js", resolved: null, source: "briefing" },
			]);
			// Neither half of the reinterpretation is silent: the anchored token is
			// the one that put a path in working context the prose never spelled.
			const notice = inferredScopeParentTokenNotice(scope);
			ok(notice, "a reinterpreted prose token is named in the scope notice");
			ok(notice.message.startsWith("[dispatch scope] "), notice.message);
			strictEqual(
				notice.message,
				"[dispatch scope] Paths outside the workspace were not granted: ../src/absent.js. Read from the workspace root: ../src/store.js as src/store.js.",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("names a ../ token once when the task and the briefing both quote it", () => {
		// An orchestrator restating the file it is asking about quotes the same
		// specifier twice; two of the notice's twelve slots must not go to one token.
		const root = mkdtempSync(join(tmpdir(), "pancode-path-scope-"));
		try {
			const scope = resolveDispatchPathScope({
				cwd: root,
				task: "check ../src/absent.js now",
				briefing: "also ../src/absent.js here",
			} as Parameters<typeof resolveDispatchPathScope>[0]);
			deepStrictEqual(scope.parentTokens, [{ token: "../src/absent.js", resolved: null, source: "task" }]);
			const notice = inferredScopeParentTokenNotice(scope);
			ok(notice, "the token is still named once");
			strictEqual(notice.message.split("../src/absent.js").length - 1, 1, notice.message);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("drops a leading ../ run that names nothing and lets neither outcome widen authority", () => {
		// The deliberate reading of issue #266, pinned so a later edit cannot flip
		// it silently: a leading run's origin never reaches prose inference, so
		// criterion 1 (never reject) decides and criterion 2 (refuse an escape)
		// cannot. Both outcomes stay off the write boundary, which is what makes
		// the leniency safe.
		const root = mkdtempSync(join(tmpdir(), "pancode-path-scope-"));
		try {
			const leaves = resolveDispatchPathScope({
				cwd: root,
				task: "read ../../../etc/passwd now",
			} as Parameters<typeof resolveDispatchPathScope>[0]);
			deepStrictEqual(leaves.workingContextPaths, []);
			deepStrictEqual(leaves.writeBoundaries, []);
			deepStrictEqual(leaves.parentTokens, [{ token: "../../../etc/passwd", resolved: null, source: "task" }]);
			// The same token in a checkout that happens to carry etc/passwd anchors
			// under the root instead, which cannot escape it and is never silent.
			mkdirSync(join(root, "etc"), { recursive: true });
			writeFileSync(join(root, "etc", "passwd"), "root:x:0:0\n", "utf8");
			const collides = resolveDispatchPathScope({
				cwd: root,
				task: "read ../../../etc/passwd now",
			} as Parameters<typeof resolveDispatchPathScope>[0]);
			deepStrictEqual(collides.workingContextPaths, ["etc/passwd"]);
			deepStrictEqual(collides.writeBoundaries, []);
			deepStrictEqual(collides.parentTokens, [{ token: "../../../etc/passwd", resolved: "etc/passwd", source: "task" }]);
			ok(
				inferredScopeParentTokenNotice(collides)?.message.includes("../../../etc/passwd as etc/passwd"),
				"the rewrite the operator would otherwise never see is named",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("refuses a ../ token whose remaining segments walk back out of what it anchored", () => {
		// The guard the leniency rests on. Each of these enters the leading-run
		// branch and must leave it refused: a later "..", a later ".", and a run
		// with no remainder to probe at all. The fourth token never reaches that
		// branch and is here to pin the pre-existing refusal it keeps.
		const root = mkdtempSync(join(tmpdir(), "pancode-path-scope-"));
		try {
			for (const task of [
				"read ../src/../../etc/passwd now",
				"read ../src/./store.js now",
				"read ../.. now",
				"read src/../../etc/passwd now",
			]) {
				throws(
					() => resolveDispatchPathScope({ cwd: root, task } as Parameters<typeof resolveDispatchPathScope>[0]),
					/scope_path_malformed/u,
					task,
				);
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("normalizes absolute workspace paths before inference and leaves one outside the workspace to refuse (XR-60, M2)", () => {
		const root = mkdtempSync(join(tmpdir(), "pancode-path-scope-"));
		type Request = Parameters<typeof resolveDispatchPathScope>[0];
		const normalized = (task: string) => {
			const requests = [{ agentId: "scout", cwd: root, task }] as unknown as Request[];
			const notices = normalizeDispatchAdmission({
				args: { tasks: [{ agent: "scout", task }] },
				requests,
				positions: [1],
				mode: "parallel",
				specs: [],
			});
			return { request: requests[0] as Request, notices };
		};
		try {
			mkdirSync(join(root, "paper", "background"), { recursive: true });
			mkdirSync(`${root}.`);
			for (const [task, paths] of [
				[`audit ${root} for leaks`, []],
				[`audit the tree at ${root}.`, []],
				[`read ${root}/paper/method.md and report`, ["paper/method.md"]],
				["summarize /paper/background now", ["paper/background"]],
			] as const) {
				const { request, notices } = normalized(task);
				strictEqual(notices.length, 1, task);
				match(
					notices[0] ?? "",
					/^\[dispatch normalize\] task 1 \(scout\): read absolute workspace paths as workspace-relative/u,
				);
				deepStrictEqual(resolveDispatchPathScope(request).workingContextPaths, paths, task);
				deepStrictEqual(resolveDispatchPathScope(request).writeBoundaries, [], task);
			}
			// A backticked or quoted token that closes right after the path is a whole token.
			for (const [task, paths] of [
				[`Read \`${root}/paper/method.md\` and report`, ["paper/method.md"]],
				[`Read "${root}/paper/method.md" and report`, ["paper/method.md"]],
				[`List "${root}/paper/background/" and report`, ["paper/background"]],
			] as const) {
				const { request, notices } = normalized(task);
				strictEqual(notices.length, 1, task);
				deepStrictEqual(resolveDispatchPathScope(request).workingContextPaths, paths, task);
			}
			// A quoted path that runs on past the workspace root names a sibling: left as written, still refused.
			for (const task of [
				"read /etc/passwd now",
				`read ${dirname(root)}/elsewhere/a.md now`,
				`Read "${root} archive/paper/method.md" now`,
				`Read \`${root} archive/paper/method.md\` now`,
				// A closed quote is literal: "<root>." names the sibling directory, not the workspace and a period.
				`List "${root}."`,
			]) {
				const { request, notices } = normalized(task);
				deepStrictEqual(notices, [], task);
				throws(() => resolveDispatchPathScope(request), /scope_path_absolute/u);
			}
			// A rule sentence names the path it forbids, which the run does not read, so it refuses nothing (318). The negation
			// must govern the token: a clause break, a newline, another token or a word that hands the path back as a target
			// between them keeps it refused.
			for (const task of [
				"fix paper/method.md. Never write /tmp, never push",
				"Do not touch `/etc/passwd`; fix paper/method.md",
				"fix paper/method.md; never at a literal `/tmp/...` path, don’t write C:\\Temp",
			]) {
				deepStrictEqual(resolveDispatchPathScope(normalized(task).request).workingContextPaths, ["paper/method.md"], task);
			}
			for (const [task, token] of [
				["Never write /tmp; write scratch under /var/scratch", "/var/scratch"],
				["do not stop: read /etc/x", "/etc/x"],
				["never push\n/etc/x is the target", "/etc/x"],
				["not only /etc/a but /etc/b", "/etc/a"],
				["not only C:\\a but D:\\b", "C:\\a"],
				["Never write outside /var/out", "/var/out"],
				["Don't forget to read /etc/x", "/etc/x"],
				["never land without reading /etc/x", "/etc/x"],
				["never read ~/.x and write /etc/y", "/etc/y"],
			] as const) {
				throws(() => resolveDispatchPathScope(normalized(task).request), { code: "scope_path_absolute", token }, task);
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
			rmSync(`${root}.`, { recursive: true, force: true });
		}
	});

	it("exempts prohibition prose forms while refusing outside-root bypasses in task and briefing (347)", () => {
		const root = mkdtempSync(join(tmpdir(), "pancode-path-scope-347-"));
		type Request = Parameters<typeof resolveDispatchPathScope>[0];
		const resolveTask = (task: string, briefing?: string) =>
			resolveDispatchPathScope({
				agentId: "scout",
				cwd: root,
				task,
				...(briefing !== undefined ? { briefing } : {}),
			} as unknown as Request);
		try {
			// Bare prohibition prose, longer gaps, punctuation/delimiters, multi-path lists, cues, word-bounded blockers, Windows tails.
			for (const task of [
				"Never write /tmp/",
				'Do not touch "/etc/passwd"',
				"Do not touch '/etc/passwd'",
				"Do not touch `/etc/passwd`",
				"Do not touch “/etc/passwd”",
				"Do not touch ‘/etc/passwd’",
				"Never write [/tmp/out]",
				"Never write </tmp/out>",
				"Never set TMPDIR=/tmp/work",
				"Never write path:/var/scratch",
				'Never set TMPDIR="/tmp/work"',
				"Never set `TMPDIR=/tmp/work`",
				"Never write temporary files to /tmp",
				"Do not write any files in /tmp",
				"Never read or write /etc/passwd",
				"Never write or read /etc/passwd",
				"Do not touch, edit, or read /etc/passwd",
				"Tests never touch the operator's real home or the host's /tmp",
				"Never touch host-local or system-wide config_v2 files in /etc/app",
				"Never write: /tmp/scratch",
				"Never write (say /tmp/scratch)",
				"Never write `TMPDIR` files to /tmp/scratch",
				'Never write "temp" logs to /var/log/app',
				"Never write /tmp/a or /var/tmp/b",
				"Never write /tmp/a, /var/tmp/b, or /etc/hosts",
				"Never write /tmp/a, /var/tmp/b",
				"Never write /tmp/a and never write /var/tmp/b",
				"Neither /tmp/a nor /var/tmp/b",
				"Never write /tmp/a, never write: /var/tmp/b",
				"Never read file:///etc/passwd or file:///var/log/syslog",
				"No writes to /tmp/scratch",
				"Forbidden: /etc/passwd",
				"Prohibited: writing to /var/secret",
				"Forbid writing to /tmp/a; forbids reading /etc/a; forbidding /var/a",
				"Prohibit writing to /tmp/a; prohibits reading /etc/a; prohibiting /var/a",
				"Disallow writes to /tmp/a; disallows /var/a",
				"Refrain from writing to /tmp/a",
				"Ban writing to /tmp/a; banned from /var/a",
				"Never write failure logs to /tmp/failures",
				"Never write missing files to /tmp/missing",
				"Never write omitted paths to /tmp/omitted",
				"Never write button state to /tmp/button",
				"Never write stopped jobs to /tmp/stopped",
				"Never write read-only snapshots to /tmp/ro",
				"Don't write `C:\\Temp`",
				"Never write (C:\\Temp)",
				"Never write C:\\Temp, D:\\Other",
			]) {
				deepStrictEqual(resolveTask(task).workingContextPaths, [], task);
			}
			for (const task of ["Never write (e.g. /tmp/scratch)", "Never write (i.e. /var/scratch)"]) {
				strictEqual(
					resolveTask(task).workingContextPaths.some((p) => p.startsWith("/")),
					false,
					task,
				);
			}
			// Briefing prohibition prose is exempted while task workspace paths stay inferred.
			deepStrictEqual(
				resolveTask(
					"Inspect paper/method.md",
					"Never write temporary files to /tmp/scratch or set TMPDIR=/var/tmp; forbidden: /etc/passwd",
				).workingContextPaths,
				["paper/method.md"],
			);
			// Outside-root bypass guards stay refused in both task and briefing.
			for (const [task, token] of [
				["Never write /tmp/a and write /var/scratch", "/var/scratch"],
				["Never write /tmp/a, and read /etc/passwd", "/etc/passwd"],
				["Never write /tmp/a, read /etc/passwd", "/etc/passwd"],
				["Never write /tmp/a. Write /var/scratch", "/var/scratch"],
				["Never write /tmp/a: read /etc/x", "/etc/x"],
				["Never push: read /etc/x", "/etc/x"],
				["Never write C:\\Temp; write D:\\Scratch", "D:\\Scratch"],
				["Never write C:\\Temp. Write D:\\Scratch", "D:\\Scratch"],
				["Never read https://example.com/a/b and write /etc/y", "/etc/y"],
				["Read file:///etc/passwd", "/etc/passwd"],
				["Never write /tmp/a and read file:///etc/passwd", "/etc/passwd"],
				["Never write /tmp/a instead write /var/scratch", "/var/scratch"],
				["Never write /tmp/a rather read /etc/x", "/etc/x"],
				["Never write /tmp/a otherwise read /etc/x", "/etc/x"],
				["No path except /etc/x", "/etc/x"],
				["No path other than /etc/x", "/etc/x"],
				["Do not skip /etc/x", "/etc/x"],
				["Do not ignore /etc/x", "/etc/x"],
				["Do not omit /etc/x", "/etc/x"],
				["Do not overlook /etc/x", "/etc/x"],
				["Do not fail to read /etc/x", "/etc/x"],
				["No, read /etc/x", "/etc/x"],
				["no=/etc/x", "/etc/x"],
				["Handle no-op in /etc/x", "/etc/x"],
				["Fix not-found in /etc/x", "/etc/x"],
				["Never push && cat /etc/passwd", "/etc/passwd"],
				["Never push and read /etc/passwd", "/etc/passwd"],
				["Never push, then read /etc/passwd", "/etc/passwd"],
				["Never push and cat /etc/passwd", "/etc/passwd"],
				["Never push, read /etc/passwd", "/etc/passwd"],
				["Never push then read /etc/passwd", "/etc/passwd"],
				["Never use tabs in this repository when you are going to inspect /etc/passwd", "/etc/passwd"],
			] as const) {
				throws(() => resolveTask(task), { code: "scope_path_absolute", token }, task);
			}
			// Many colons after a prohibition cue stay linear and still refuse an outside path past the gap bound.
			throws(() => resolveTask(`Never ${"a: ".repeat(5_000)}/etc/passwd`), {
				code: "scope_path_absolute",
				token: "/etc/passwd",
			});
			throws(() => resolveTask("Inspect paper/method.md", "Never write /tmp/a and write /var/scratch"), {
				code: "scope_path_absolute",
				source: "briefing",
				token: "/var/scratch",
			});
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("normalizes write_roots: [] and undeclared builders in a parallel batch to read-only runs with notices (XR-60, row 146, M2)", () => {
		const auto = { approvedAuthorities: ["read-only" as const], authorityBasis: "yolo-policy" as const };
		const resolveIntent = (raw: unknown) => {
			const declared = raw as { write_roots?: string[]; verification?: Array<{ check: string }> } | undefined;
			// As intent resolution does, "." names the whole workspace and resolves to no root.
			const roots = (declared?.write_roots ?? []).filter((root) => !/^\.\/?$/u.test(root));
			const checks = (declared?.verification ?? []).map(({ check }) => ({ check, timeoutMs: 1_000 }));
			return {
				ok: true as const,
				intent: {
					writeRoots: roots,
					readRoots: [],
					relevantPaths: [],
					expectedOutputs: [],
					verification: checks,
				} as unknown as NonNullable<Parameters<typeof resolveDispatchPathScope>[0]["intent"]>,
				resolvedVerification: checks.map((entry) => ({ ...entry, argv: ["true"], cwd: process.cwd() })),
			};
		};
		const specs = [
			{ id: "coder", capabilityClass: "workspace-edit" },
			{ id: "debugger", capabilityClass: "verification" },
			{ id: "scout", capabilityClass: "read-only" },
		] as unknown as AgentSpec[];
		const normalized = (args: Record<string, unknown>, named: string[] = []) => {
			const parsed = dispatchRequestsFromArgs(args, {
				auto,
				resolveIntent,
				resolveFacts: (id) => (specs.find((spec) => spec.id === id) as AgentRoleFacts | undefined) ?? null,
				workspaceRoot: process.cwd(),
				operatorNamedChecks: () => named,
			});
			ok(parsed.ok, JSON.stringify(parsed));
			const requests = [...parsed.requests];
			const notices = normalizeDispatchAdmission({ args, requests, positions: parsed.positions, mode: "parallel", specs });
			return { requests, notices };
		};
		const empty = { agent: "coder", task: "Map the cache split", intent: { write_roots: [] } };
		const declared = normalized({ mode: "parallel", tasks: [empty, empty, empty] });
		deepStrictEqual(
			declared.requests.map((request) => request.readOnly),
			[true, true, true],
		);
		strictEqual(writerSetConflict(declared.requests, specs), null);
		strictEqual(declared.notices.length, 3);
		match(
			declared.notices[0] ?? "",
			/task 1 \(coder\) runs read-only: its intent\.write_roots: \[\] declares no writes/u,
		);
		// verification: [] asks for no checks, so it does not keep a write_roots: [] task writable.
		const noChecks = normalized({
			mode: "parallel",
			tasks: [{ agent: "coder", task: "Inspect src", intent: { write_roots: [], verification: [] } }],
		});
		strictEqual(noChecks.requests[0]?.readOnly, true);
		// An explicit batch-level write_roots: [] is a no-write ceiling a member may not widen.
		const widened = dispatchRequestsFromArgs(
			{
				mode: "parallel",
				intent: { write_roots: [] },
				tasks: [{ agent: "coder", task: "Update src", intent: { write_roots: ["src/"] } }],
			},
			{ auto, resolveIntent, workspaceRoot: process.cwd() },
		);
		ok(!widened.ok);
		match(widened.message, /task 1: intent_scope_widening: .*'src\/'.*write_roots: \[\] \(no writes\)/u);
		// read_roots: ["."] is the whole repository, so a member may narrow its reads to one file inside it.
		ok(
			dispatchRequestsFromArgs(
				{
					mode: "parallel",
					intent: { read_roots: ["."] },
					tasks: [{ agent: "reviewer", task: "Read README.md", intent: { read_roots: ["README.md"] } }],
				},
				{ auto, resolveIntent, workspaceRoot: process.cwd() },
			).ok,
		);
		const inherited = normalized({
			mode: "parallel",
			intent: { write_roots: [] },
			tasks: [{ agent: "coder", task: "Update src", intent: { relevant_paths: ["src/"] } }],
		});
		strictEqual(inherited.requests[0]?.readOnly, true);
		// Row 146: builders with nothing declared run as inspection (explorer role) in a parallel batch. A debugger is a
		// checker, not a builder (DESIGN 4.2): the rule leaves it as admitted, and like a verifier it runs checks in the
		// tree, so beside an unscoped writer it is one.
		const builders = normalized({
			mode: "parallel",
			tasks: [
				{ agent: "coder", task: "Explain the cache split" },
				{ agent: "debugger", task: "Diagnose the flaky collect" },
				{ agent: "coder", task: "Fix a", intent: { write_roots: ["src/a/"] } },
			],
		});
		deepStrictEqual(
			builders.requests.map((request) => [request.readOnly === true, request.executionRole]),
			[
				[true, "explorer"],
				[false, "checker"],
				[false, "builder"],
			],
		);
		match(writerSetConflict(builders.requests, specs) ?? "", /writer_set_conflict: debugger and coder/u);
		strictEqual(
			writerSetConflict(
				builders.requests.filter((request) => request.agentId !== "debugger"),
				specs,
			),
			null,
		);
		match(
			builders.notices.join("\n"),
			/task 1 \(coder\) runs read-only as an explorer: a builder in a parallel batch with no intent\.write_roots/u,
		);
		ok(!builders.notices.join("\n").includes("debugger"));
		// One unscoped coder beside a scout is no writer conflict, and still runs as inspection (DESIGN 4.7).
		const beside = normalized({
			mode: "parallel",
			tasks: [
				{ agent: "coder", task: "Explain the cache" },
				{ agent: "scout", task: "Map the tests" },
			],
		});
		deepStrictEqual(
			beside.requests.map((request) => request.readOnly === true),
			[true, false],
		);
		strictEqual(beside.requests[0]?.executionRole, "explorer");
		// Evidence of a write keeps the builder: an explicit "." write root, or a check the operator named in the turn.
		const coderBesideScout = (intent?: Record<string, unknown>) => ({
			mode: "parallel",
			tasks: [
				{ agent: "coder", task: "Fix the cache", ...(intent !== undefined ? { intent } : {}) },
				{ agent: "scout", task: "Map the tests" },
			],
		});
		const dotted = normalized(coderBesideScout({ write_roots: ["."] }));
		const checked = normalized(coderBesideScout(), ["test"]);
		const declaredNone = normalized(coderBesideScout({ write_roots: [] }), ["test"]);
		deepStrictEqual(
			[dotted, checked, declaredNone].map(({ requests }) => [
				requests[0]?.readOnly === true,
				requests[0]?.executionRole,
				(requests[0]?.resolvedVerification ?? []).map((entry) => entry.check),
			]),
			[
				[false, "builder", []],
				[false, "builder", ["test"]],
				[false, "builder", ["test"]],
			],
		);
		// Normalization never removes an operator-required check: write_roots: [] with one is left for admission.
		deepStrictEqual([dotted.notices, checked.notices, declaredNone.notices], [[], [], []]);
		// A single task is not a batch, and writers: 1 asks for serialized writers: both left alone.
		const serialized = normalized({
			mode: "parallel",
			writers: 1,
			tasks: [
				{ agent: "coder", task: "Fix a" },
				{ agent: "coder", task: "Fix b" },
			],
		});
		deepStrictEqual(serialized.notices, []);
		const lone = normalized({ mode: "parallel", tasks: [{ agent: "coder", task: "Fix b" }] });
		deepStrictEqual([lone.requests[0]?.readOnly, lone.notices], [undefined, []]);
		const writers = dispatchRequestsFromArgs(
			{ mode: "parallel", tasks: ["Fix a", "Fix b"].map((text) => ({ agent: "coder", task: text })) },
			{ auto, resolveIntent },
		);
		ok(writers.ok);
		match(String(writerSetConflict(writers.requests, specs)), /withhold bash and verify .* worktree: true/u);
	});

	it("admits parallel read-only debuggers without writer_set_conflict (348)", () => {
		const auto = {
			approvedAuthorities: ["read-only", "workspace-edit"] as const,
			authorityBasis: "yolo-policy" as const,
		};
		const specs = [
			{ id: "coder", capabilityClass: "workspace-edit" },
			{ id: "debugger", capabilityClass: "verification" },
			{ id: "scout", capabilityClass: "read-only" },
		] as unknown as AgentSpec[];
		const resolveFacts = (id: string) => (specs.find((spec) => spec.id === id) as AgentRoleFacts | undefined) ?? null;
		type StubIntent = {
			read_roots?: string[];
			write_roots?: string[];
			expected_outputs?: string[];
			verification?: Array<{ check: string }>;
		};
		const resolveIntent = (raw: unknown) => {
			const declared = raw as StubIntent | undefined;
			const checks = (declared?.verification ?? []).map(({ check }) => ({ check, timeoutMs: 1_000 }));
			return {
				ok: true as const,
				intent: {
					readRoots: declared?.read_roots ?? [],
					writeRoots: declared?.write_roots ?? [],
					relevantPaths: [],
					expectedOutputs: declared?.expected_outputs ?? [],
					verification: checks,
				} as unknown as NonNullable<Parameters<typeof resolveDispatchPathScope>[0]["intent"]>,
				resolvedVerification: checks.map((entry) => ({ ...entry, argv: ["true"], cwd: process.cwd() })),
			};
		};
		const parseAndNormalize = (args: Record<string, unknown>, named: string[] = []) => {
			const parsed = dispatchRequestsFromArgs(args, {
				auto,
				resolveIntent,
				resolveFacts,
				workspaceRoot: process.cwd(),
				operatorNamedChecks: () => named,
			});
			ok(parsed.ok, JSON.stringify(parsed));
			const requests = [...parsed.requests];
			normalizeDispatchAdmission({ args, requests, positions: parsed.positions, mode: "parallel", specs });
			return requests;
		};

		// 1. write_roots: [] with no expected_outputs narrows verification debuggers to read-only (even when operator named checks).
		const emptyWriteRoots = parseAndNormalize(
			{
				mode: "parallel",
				tasks: [
					{ agent: "debugger", task: "Diagnose the parser crash", intent: { write_roots: [] } },
					{
						agent: "debugger",
						task: "Diagnose the queue timeout",
						intent: { write_roots: [], expected_outputs: [], verification: [] },
					},
				],
			},
			["test"],
		);
		deepStrictEqual(
			emptyWriteRoots.map((request) => [request.readOnly, request.resolvedVerification]),
			[
				[true, undefined],
				[true, undefined],
			],
		);
		strictEqual(writerSetConflict(emptyWriteRoots, specs), null);

		// 2. forbidsFileWrites phrasing narrows verification debuggers to read-only.
		const forbiddenWrites = parseAndNormalize({
			mode: "parallel",
			tasks: [
				{ agent: "debugger", task: "Trace the timeout in src/queue.ts. Do not modify any files." },
				{ agent: "debugger", task: "Inspect the lock contention; this is a read-only task." },
			],
		});
		deepStrictEqual(
			forbiddenWrites.map((request) => request.readOnly),
			[true, true],
		);
		strictEqual(writerSetConflict(forbiddenWrites, specs), null);

		// 3. Explicit read-only diagnosis intent narrows verification debuggers to read-only.
		const readOnlyDiagnosis = parseAndNormalize({
			mode: "parallel",
			tasks: [
				{ agent: "debugger", task: "Run a read-only diagnosis of the flaky collect test." },
				{ agent: "debugger", task: "Investigate the lease race without editing files." },
			],
		});
		deepStrictEqual(
			readOnlyDiagnosis.map((request) => request.readOnly),
			[true, true],
		);
		strictEqual(writerSetConflict(readOnlyDiagnosis, specs), null);

		// 4. Plain non-read-only debuggers (and scoped prohibitions) still trigger writer_set_conflict.
		const plainDebuggers = parseAndNormalize({
			mode: "parallel",
			tasks: [
				{ agent: "debugger", task: "Diagnose the flaky collect test." },
				{ agent: "debugger", task: "Diagnose the lease race." },
			],
		});
		deepStrictEqual(
			plainDebuggers.map((request) => request.readOnly),
			[undefined, undefined],
		);
		match(writerSetConflict(plainDebuggers, specs) ?? "", /writer_set_conflict: debugger and debugger/u);

		// 5. Direct readOnly: true on DispatchRequest bypasses writer_set_conflict.
		const directReadOnly = plainDebuggers.map((request) => ({ ...request, readOnly: true }));
		strictEqual(writerSetConflict(directReadOnly, specs), null);

		// Scoped exception phrasing ("without editing files outside ...") stays non-read-only.
		const scopedException = parseAndNormalize({
			mode: "parallel",
			tasks: [
				{ agent: "debugger", task: "Investigate without editing files outside src/" },
				{ agent: "debugger", task: "Diagnose the lease race." },
			],
		});
		strictEqual(scopedException[0]?.readOnly, undefined);
		match(writerSetConflict(scopedException, specs) ?? "", /writer_set_conflict: debugger and debugger/u);

		// 6. Verification runs with explicit gate or intent.verification checks stay non-read-only and conflict.
		const withGate = parseAndNormalize({
			mode: "parallel",
			tasks: [
				{ agent: "debugger", task: "Run a read-only diagnosis of bug A.", gate: "test" },
				{ agent: "debugger", task: "Diagnose bug B." },
			],
		});
		strictEqual(withGate[0]?.readOnly, undefined);
		match(writerSetConflict(withGate, specs) ?? "", /writer_set_conflict: debugger and debugger/u);

		const withVerification = parseAndNormalize({
			mode: "parallel",
			tasks: [
				{
					agent: "debugger",
					task: "Diagnose bug A. Do not modify any files.",
					intent: { write_roots: [], verification: [{ check: "test" }] },
				},
				{ agent: "debugger", task: "Diagnose bug B." },
			],
		});
		strictEqual(withVerification[0]?.readOnly, undefined);
		match(writerSetConflict(withVerification, specs) ?? "", /writer_set_conflict: debugger and debugger/u);

		// 7. Declared expected_outputs or overlapping write roots still trigger writer_set_conflict.
		const withExpectedOutput = parseAndNormalize({
			mode: "parallel",
			tasks: [
				{
					agent: "debugger",
					task: "Run a read-only diagnosis of bug A.",
					intent: { expected_outputs: ["report.md"] },
				},
				{ agent: "debugger", task: "Diagnose bug B." },
			],
		});
		strictEqual(withExpectedOutput[0]?.readOnly, undefined);
		match(writerSetConflict(withExpectedOutput, specs) ?? "", /writer_set_conflict: debugger and debugger/u);

		const overlappingWriters = parseAndNormalize({
			mode: "parallel",
			tasks: [
				{ agent: "coder", task: "Edit dispatch", intent: { write_roots: ["src/tools"] } },
				{ agent: "coder", task: "Edit schema", intent: { write_roots: ["src/tools/dispatch-schema.ts"] } },
			],
		});
		match(writerSetConflict(overlappingWriters, specs) ?? "", /writer_set_conflict: coder and coder/u);

		const debuggerAndCoderOverlap = parseAndNormalize({
			mode: "parallel",
			tasks: [
				{ agent: "debugger", task: "Diagnose dispatch", intent: { write_roots: ["src/tools"] } },
				{ agent: "coder", task: "Edit schema", intent: { write_roots: ["src/tools"] } },
			],
		});
		match(writerSetConflict(debuggerAndCoderOverlap, specs) ?? "", /writer_set_conflict: debugger and coder/u);
	});

	it("resolves the plan artifact's inferred scope against the dispatch cwd, not the process cwd", () => {
		// The approval artifact is the surface an operator acts on, so it has to
		// probe the root the run will probe. Rendered against process.cwd() it
		// showed no line at all for a token the dispatch anchors into working
		// context.
		const root = mkdtempSync(join(tmpdir(), "pancode-plan-scope-"));
		try {
			mkdirSync(join(root, "src"), { recursive: true });
			writeFileSync(join(root, "src", "store-probe.js"), "export const store = 1;\n", "utf8");
			const args = {
				agent: "coder",
				tasks: [
					{ task: "Make the store durable", briefing: 'test/store.test.ts imports "../src/store-probe.js"' },
					{ task: "Review the change" },
				],
			};
			const anchored = describeDispatchPlan({ ...args, cwd: root });
			ok(anchored.text.includes('scope working_context path="src/store-probe.js"'), anchored.text);
			ok(
				anchored.text.includes('scope parent_token raw="../src/store-probe.js" resolved="src/store-probe.js"'),
				anchored.text,
			);
			// No cwd: the same call resolves against this process, where the probed
			// file does not exist, and the token is named as dropped rather than
			// vanishing from the artifact.
			const dropped = describeDispatchPlan(args);
			ok(!dropped.text.includes('scope working_context path="src/store-probe.js"'), dropped.text);
			ok(dropped.text.includes('scope parent_token raw="../src/store-probe.js" resolved=dropped'), dropped.text);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps typed scope entries refusing a parent segment that prose inference now anchors", () => {
		// The prose leniency stops at the request text. A declared scope entry has
		// a known root and an escape there is decidable, so it stays a refusal.
		const relevant = normalizeDispatchIntent({ version: 2, relevant_paths: ["../src/store.js"] }, new Map());
		ok(!relevant.ok);
		strictEqual(relevant.reason, "intent_path_escapes_root");
		const read = normalizeDispatchIntent({ version: 2, read_roots: ["../src/store.js"] }, new Map());
		ok(!read.ok);
		strictEqual(read.reason, "intent_path_escapes_root");
		const outputs = normalizeDispatchIntent({ version: 2, expected_outputs: ["../src/store.js"] }, new Map());
		ok(!outputs.ok);
		strictEqual(outputs.reason, "intent_path_escapes_root");
	});

	it("leaves a declared scope with no parent-token notice of its own", () => {
		// A declaration is the scope, so no "../" token changed what the worker
		// sees and the parent-token notice has nothing to add. The dropped token still
		// reaches the replacement notice through inferredOnlyPaths.
		const root = mkdtempSync(join(tmpdir(), "pancode-path-scope-"));
		try {
			const scope = resolveDispatchPathScope({
				cwd: root,
				task: "Make the store durable",
				briefing: "see ../src/absent.js",
				intent: {
					version: 2,
					readRoots: [],
					writeRoots: ["src/"],
					relevantPaths: [],
					pathProvenance: [],
					expectedOutputs: [],
					verification: [],
				},
			} as unknown as Parameters<typeof resolveDispatchPathScope>[0]);
			strictEqual(scope.source, "declared");
			deepStrictEqual(scope.parentTokens, []);
			strictEqual(inferredScopeParentTokenNotice(scope), null);
			ok(scope.inferredOnlyPaths.includes("../src/absent.js"), scope.inferredOnlyPaths.join(","));
			ok(declaredScopeReplacementDiagnostic(scope)?.includes("../src/absent.js"));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("reports only path-looking tokens when a typed intent replaces prose inference", () => {
		const scope = resolveDispatchPathScope({
			task:
				"Fix #15 in src/compaction.ts: dead/raw > 0.5 at ratio 0.5, e.g. 4/10 lines on node v24.9 with tsc 6.0; Store.fromText and store.set stay; pin it in tests/compaction.test.ts",
			intent: {
				version: 2,
				readRoots: [],
				writeRoots: ["src/compaction.ts"],
				relevantPaths: [],
				pathProvenance: [],
				expectedOutputs: ["src/compaction.ts"],
				verification: [],
			},
		} as unknown as Parameters<typeof resolveDispatchPathScope>[0]);
		strictEqual(scope.source, "declared");
		const diagnostic = declaredScopeReplacementDiagnostic(scope);
		ok(diagnostic, "the omitted test file is worth a diagnostic");
		ok(diagnostic.includes("tests/compaction.test.ts"), diagnostic);
		for (const token of ["0.5", "4/10", "v24.9", "6.0", "e.g", "dead/raw", "Store.fromText", "store.set"]) {
			ok(!diagnostic.includes(token), `${token} is not a path`);
		}
	});

	it("reads a verification check of none as the empty declaration unless a project declared that id", () => {
		// The word every model reaches for to say "no verification". Refusing it
		// as undeclared cost a dispatch round each time; it is not a check.
		const none = normalizeDispatchIntent(
			{ version: 2, write_roots: ["src/"], verification: [{ check: "none" }] },
			new Map([["typecheck", { id: "typecheck", timeoutMs: 30_000 }]]),
		);
		ok(none.ok);
		deepStrictEqual(none.intent.verification, []);
		const declared = normalizeDispatchIntent(
			{ version: 2, verification: [{ check: "none" }] },
			new Map([["none", { id: "none", timeoutMs: 5_000 }]]),
		);
		ok(declared.ok);
		deepStrictEqual(declared.intent.verification, [{ check: "none", timeoutMs: 5_000 }]);
		const still = normalizeDispatchIntent({ version: 2, verification: [{ check: "git diff" }] }, new Map());
		strictEqual(still.ok, false);
	});

	it("probes an endpoint still at the blind slot default once when the domain starts", async () => {
		// A fresh home has no slot record, so admission bound llama.cpp targets
		// to one slot and refused a two-task batch until `targets --probe` ran.
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.connections = [
			{ id: "mini", runtime: "llama.cpp", url: "http://127.0.0.1:8080", defaultModel: "m" },
			{
				id: "mini-pinned",
				runtime: "llama.cpp",
				url: "http://127.0.0.1:8081",
				defaultModel: "m",
				maxConcurrentRequests: 2,
			},
		];
		settings.fleet.default.connection = "mini";
		settings.fleet.default.model = "m";
		const runtime: RuntimeDescriptor = {
			id: "llama.cpp",
			displayName: "llama.cpp",
			kind: "http",
			tier: "local-native",
			apiFamily: "openai-completions",
			auth: "none",
			defaultCapabilities: { ...EMPTY_CAPABILITIES, chat: true, tools: true },
			synthesizeModel: () => ({ id: "m", provider: "llama.cpp" }) as never,
		};
		const stub = dispatchStubContext({ settings, runtime });
		const providers = stub.getContract("providers");
		if (!providers) throw new Error("stub providers missing");
		const probed: Array<[string, unknown]> = [];
		const wrapped: ProvidersContract = {
			...providers,
			probeConnection: async (id, options) => {
				probed.push([id, options]);
				return providers.probeConnection(id, options);
			},
		};
		const bundle = makeDispatchBundle({
			bus: stub.bus,
			getContract: ((name: DomainName) =>
				name === "providers" ? wrapped : stub.getContract(name)) as typeof stub.getContract,
		});
		await bundle.extension.start?.();
		try {
			deepStrictEqual(probed, [["mini", { reasoning: false }]]);
		} finally {
			await bundle.extension.stop?.();
		}
	});

	it("refuses write authority on a read-only request without widening or dropping it", () => {
		const normalized = normalizeDispatchIntent(
			{
				version: 2,
				read_roots: ["src/"],
				write_roots: ["src/generated/"],
				expected_outputs: ["src/generated/index.ts"],
				verification: [{ check: "typecheck" }],
			},
			new Map([["typecheck", { id: "typecheck", timeoutMs: 30_000 }]]),
		);
		ok(normalized.ok);
		const findings = classifyDispatchIntentCompatibility({ intent: normalized.intent, readOnly: true });
		deepStrictEqual(
			findings.filter((finding) => finding.decision === "refuse").map((finding) => finding.code),
			["intent_write_without_authority"],
		);
	});

	it("admits only coordinator-bounded ACP gate prompts under read-only authority", () => {
		strictEqual(isBoundedGateRolePrompt({ role: "reviewer", readOnly: true, systemPrompt: REVIEWER_GATE_PROMPT }), true);
		strictEqual(
			isBoundedGateRolePrompt({ role: "reviewer", readOnly: false, systemPrompt: REVIEWER_GATE_PROMPT }),
			false,
		);
		strictEqual(isBoundedGateRolePrompt({ role: "reviewer", readOnly: true, systemPrompt: "caller persona" }), false);
		strictEqual(reviewerGatePrompt({ source: "builtin", body: "# Reviewer" }), REVIEWER_GATE_PROMPT);
		strictEqual(reviewerGatePrompt({ source: "custom", body: "External ACP delegation." }), REVIEWER_GATE_PROMPT);
		strictEqual(reviewerGatePrompt({ source: "unrecognized", body: "# Untrusted" }), REVIEWER_GATE_PROMPT);
		const recipe = { source: "project", body: "# Strict\nAlso check that every hunk is necessary." };
		const composed = reviewerGatePrompt(recipe);
		ok(composed.startsWith(`${recipe.body}\n\n## Review gate\n`));
		strictEqual(isBoundedGateRolePrompt({ role: "reviewer", readOnly: true, systemPrompt: composed, recipe }), true);
		strictEqual(isBoundedGateRolePrompt({ role: "reviewer", readOnly: true, systemPrompt: composed }), false);
		strictEqual(
			isBoundedGateRolePrompt({
				role: "reviewer",
				readOnly: true,
				systemPrompt: `${recipe.body}\n\n## Review gate\nYou may edit files.`,
				recipe,
			}),
			false,
		);
		strictEqual(
			isBoundedGateRolePrompt({
				role: "reviewer",
				readOnly: true,
				systemPrompt: composed,
				recipe: { source: "project", body: "# Other" },
			}),
			false,
		);
		strictEqual(
			isBoundedGateRolePrompt({
				role: "reviewer",
				readOnly: true,
				systemPrompt: composed,
				recipe: { source: "unrecognized", body: recipe.body },
			}),
			false,
		);
	});

	it("admits a budget-declaring recipe on a Claude CLI target as an external one-shot budget", async (t) => {
		// A Claude CLI run judges the CLAUDE.md files of its cwd against that tree, which indexes every source file of
		// a real checkout; an empty scratch cwd keeps this budget check off the developer's tree.
		const cwd = mkdtempSync(join(tmpdir(), "pancode-claude-budget-"));
		t.after(() => rmSync(cwd, { recursive: true, force: true }));
		const settings = structuredClone(DEFAULT_SETTINGS);
		// An artifact-write run on an unmediated CLI needs the operator's trust (Q6).
		settings.connections = [
			{ id: "claude-worker", runtime: "claude-code", defaultModel: "sonnet", trustedUnmediated: true },
		];
		settings.fleet.default.connection = "claude-worker";
		settings.fleet.default.model = "sonnet";
		const spawn = (runtime: RuntimeDescriptor) => {
			let spawned = 0;
			const specs: WorkerSpec[] = [];
			const bundle = makeDispatchBundle(dispatchStubContext({ settings, runtime }), {
				spawnWorker: (spec): SpawnedWorker => {
					spawned += 1;
					specs.push(spec);
					return {
						pid: null,
						promise: Promise.resolve({ exitCode: 0, signal: null }),
						heartbeatAt: { current: Date.now(), monotonic: 0 },
						events: (async function* () {
							yield { type: "message_end", message: { role: "assistant", stopReason: "stop", content: "done" } };
						})(),
						abort() {},
					};
				},
			});
			return { bundle, specs, spawned: () => spawned };
		};
		// architect requires the canonical `context` tool and binds a skill through
		// it. A subprocess runtime never receives PanCode's tool surface, so admission
		// must compile without promising either.
		const request = {
			agentId: "architect",
			task: "Draft a design note for splitting the dispatch ledger into two files.",
			executionRole: "builder" as const,
			connection: "claude-worker",
			model: "sonnet",
			cwd,
		};

		const declared = spawn(claudeCodeRuntime);
		await declared.bundle.extension.start();
		try {
			const handle = await declared.bundle.contract.dispatch(request);
			strictEqual(declared.spawned(), 1);
			await handle.finalPromise.catch(() => undefined);
			const envelope = declared.bundle.contract.getRun(handle.runId);
			ok(envelope);
			strictEqual(envelope.runtimeId, "claude-code");
			strictEqual(envelope.budget?.enforcement.classification, "external-one-shot");
			strictEqual(envelope.budget?.enforcement.perTool, "unobserved-not-enforced");
			const spec = declared.specs[0];
			ok(spec);
			strictEqual(spec.envelope.skills.discovery, "off");
			ok(!spec.systemPrompt.includes("# Agent-Bound Skills"), "no bound-skill block without an attached context tool");
		} finally {
			await declared.bundle.extension.stop?.();
		}

		const { externalAgentLoop: _loop, ...undeclaredRuntime } = claudeCodeRuntime;
		const undeclared = spawn(undeclaredRuntime);
		await undeclared.bundle.extension.start();
		try {
			const run = await undeclared.bundle.contract.dispatch({ ...request, budget: { toolCalls: 1000 } });
			await run.finalPromise;
			strictEqual(undeclared.spawned(), 1);
			strictEqual(undeclared.specs[0]?.budget.mode, "advisory");
			strictEqual(undeclared.specs[0]?.budget.toolCalls, 1000);
		} finally {
			await undeclared.bundle.extension.stop?.();
		}
	});

	it("a task that forbids writing files is refused for an artifact-writing agent and admitted for a read-only one (D-C)", () => {
		const auto = { approvedAuthorities: ["read-only" as const], authorityBasis: "yolo-policy" as const };
		const writesArtifact = (id: string) => id === "architect";
		const evaluate = (agent: string, task: string) => {
			const parsed = dispatchRequestsFromArgs({ agent, tasks: [task] }, { auto });
			const first = parsed.ok ? parsed.requests[0] : undefined;
			if (!parsed.ok || first === undefined) return parsed;
			const refusal = taskForbidsWritesRefusal(first, writesArtifact);
			return refusal === null ? parsed : { ok: false as const, message: refusal };
		};
		const refused = evaluate("architect", "Design the cache split. Do not write any files.");
		ok(!refused.ok && refused.message.includes("task_forbids_writes:"), JSON.stringify(refused));
		ok(!refused.ok && refused.message.includes("read-only agent"));
		ok(evaluate("scout", "Map the cache split. Do not write any files.").ok);
		ok(evaluate("architect", "Design the cache split. Do not modify files outside src/.").ok);
	});

	it("rejects an ACP read-only dispatch before any worker starts, pancode-policy governance included", async () => {
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.safety.autonomy = "yolo";
		settings.integrations.externalAgents.entries = [
			{ id: "external-reviewer", command: "mock-acp", args: [], toolGovernance: "pancode-policy" },
		];
		let starts = 0;
		const bundle = makeDispatchBundle(dispatchStubContext({ settings }), {
			spawnWorker: () => {
				starts += 1;
				throw new Error("native worker must not start");
			},
			startAcpDelegationRun: () => {
				starts += 1;
				throw new Error("ACP worker must not start");
			},
		});
		await bundle.extension.start();
		try {
			const tool = createDispatchTool({
				getAgentSpecs: () => [],
				dispatch: bundle.contract,
				getAutonomy: () => "yolo",
			});
			const result = (await tool.run({ tasks: ["build first"], review: { reviewer: "external-reviewer" } }, {})) as {
				kind: string;
				message?: string;
			};
			strictEqual(result.kind, "error");
			match(result.message ?? "", /external-reviewer' cannot run read-only work/u);
			strictEqual(starts, 0);
			strictEqual(bundle.contract.listRuns().length, 0);
		} finally {
			await bundle.extension.stop?.();
		}
	});

	it("runs Antigravity headless on its owner's profile, routes fleet-profile roles to an agy connection, and refuses a shared profile, unserved recipes and a shadowed role before agy starts", async () => {
		const profileRoot = mkdtempSync(join(tmpdir(), "pancode-agy-owner-"));
		const geminiDir = join(profileRoot, "gem");
		const appDir = join(geminiDir, "app");
		mkdirSync(appDir, { recursive: true, mode: 0o700 });
		fs.chmodSync(geminiDir, 0o700);
		const savedAgyHome = process.env.ANTIGRAVITY_HOME;
		process.env.ANTIGRAVITY_HOME = appDir;
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.safety.autonomy = "yolo";
		settings.fleet.retry.maxRetries = 0;
		settings.integrations.externalAgents.entries = [
			{
				id: "antigravity",
				command: "/opt/bin/agy",
				args: ["acp", "--gemini-dir", geminiDir, "--app-data-dir", "app"],
				toolGovernance: "pancode-policy",
				roles: { tester: {} },
			},
		];
		settings.connections = [{ id: "agy-conn", runtime: "antigravity" }];
		settings.presets = {
			use: "p",
			p: { workers: "agy-conn/gemini-4-neon", harness: "copilot/claude-haiku-5.5", agents: { tester: "harness" } },
		};
		const started: Array<{ id: string; args: ReadonlyArray<string>; model?: string; thinkingLevel?: string }> = [];
		const bundle = makeDispatchBundle(dispatchStubContext({ settings }), {
			startAcpDelegationRun: (input) => {
				started.push({
					id: input.agent.id,
					args: input.agent.args,
					...(input.model !== undefined ? { model: input.model } : {}),
					...(input.thinkingLevel !== undefined ? { thinkingLevel: input.thinkingLevel } : {}),
				});
				throw new Error("captured ACP start");
			},
		});
		const outcome = async (req: DispatchRequest): Promise<string> => {
			try {
				const run = await bundle.contract.dispatch(req);
				const result = await run.finalPromise;
				return result.outcomeDetail ?? result.outcome;
			} catch (error) {
				return error instanceof Error ? error.message : String(error);
			}
		};
		const request = (agentId: string, extra: Partial<DispatchRequest> = {}): DispatchRequest => ({
			agentId,
			task: "Summarize README.md",
			executionRole: "builder",
			requestOrigin: "user",
			...extra,
		});
		await bundle.extension.start();
		try {
			// Headless and PanCode-started runs reach agy once the profile is this user's own.
			setAutonomousCommitProcess(true);
			try {
				match(await outcome(request("antigravity")), /captured ACP start/u);
			} finally {
				setAutonomousCommitProcess(false);
			}
			match(await outcome(request("antigravity", { requestOrigin: "internal" })), /captured ACP start/u);
			// A role whose preset slot routes to the agy connection runs there with the slot's model; none sends none.
			match(await outcome(request("coder")), /captured ACP start/u);
			deepStrictEqual(started.at(-1), {
				id: "agy-conn",
				args: ["acp", "--gemini-dir", geminiDir, "--app-data-dir", "app"],
				model: "gemini-4-neon",
			});
			const reached = started.length;
			match(await outcome(request("reviewer")), /'reviewer' is a verification recipe and cannot run on Antigravity/u);
			match(
				await outcome(request("tester")),
				/routed to Antigravity by .*'antigravity' roles and pinned to slot 'harness' by the active preset's agents/u,
			);
			fs.chmodSync(geminiDir, 0o777);
			match(await outcome(request("antigravity")), /is writable by other users/u);
			fs.chmodSync(geminiDir, 0o700);
			const shared = join(profileRoot, "shared-token");
			writeFileSync(shared, "x");
			fs.chmodSync(shared, 0o666);
			fs.symlinkSync(shared, join(appDir, "oauth_creds.json"));
			match(await outcome(request("antigravity")), /oauth_creds\.json \(.*shared-token\) is writable by other users/u);
			strictEqual(started.length, reached);
		} finally {
			await bundle.extension.stop?.();
			if (savedAgyHome === undefined) delete process.env.ANTIGRAVITY_HOME;
			else process.env.ANTIGRAVITY_HOME = savedAgyHome;
			rmSync(profileRoot, { recursive: true, force: true });
		}
	});

	it("validates external agent roles: one peer per role, never a peer id, model and thinking level only", () => {
		const parsed = validateSettings({
			version: 2,
			integrations: {
				externalAgents: {
					entries: [
						{
							id: "antigravity",
							command: "agy",
							args: ["acp"],
							roles: {
								reviewer: { model: "gemini-3.8-flash-medium", thinkingLevel: "medium" },
								coder: null,
								documenter: { model: null, thinkingLevel: null },
								other: {},
							},
						},
						{ id: "other", command: "mock-acp", roles: { reviewer: {}, tester: { thinkingLevel: "loud", tone: 1 } } },
					],
				},
			},
		});
		deepStrictEqual(
			parsed.settings.integrations.externalAgents.entries.map((entry) => [entry.id, entry.roles]),
			[
				[
					"antigravity",
					{ reviewer: { model: "gemini-3.8-flash-medium", thinkingLevel: "medium" }, coder: {}, documenter: {} },
				],
				["other", { tester: {} }],
			],
		);
		const problems = parsed.issues.map((issue) => `${issue.path}: ${issue.message}`).join("\n");
		match(problems, /'antigravity' roles\.other: 'other' is an external agent id, not a role; dropped/u);
		match(problems, /'other' roles\.reviewer: role 'reviewer' is already routed to external agent 'antigravity'/u);
		match(problems, /roles\.tester\.thinkingLevel/u);
		match(problems, /roles\.tester.*tone/u);
	});

	it("routes a role an external agent entry lists to that peer, with the role's model, thinking and persona", async () => {
		const peerSettings = (): typeof DEFAULT_SETTINGS => {
			const settings = structuredClone(DEFAULT_SETTINGS);
			settings.safety.autonomy = "yolo";
			settings.fleet.retry.maxRetries = 0;
			settings.integrations.externalAgents.entries = [
				{
					id: "second-opinion",
					command: "mock-acp",
					args: [],
					toolGovernance: "pancode-policy",
					roles: { reviewer: { model: "gemini-3.8-flash-medium", thinkingLevel: "medium" }, oracle: {} },
				},
			];
			return settings;
		};
		const started: Array<Record<string, unknown>> = [];
		const withBundle = async (
			settings: typeof DEFAULT_SETTINGS,
			body: (bundle: ReturnType<typeof makeDispatchBundle>) => Promise<void>,
		): Promise<void> => {
			const bundle = makeDispatchBundle(dispatchStubContext({ settings }), {
				spawnWorker: () => {
					started.push({ native: true });
					throw new Error("captured native start");
				},
				startAcpDelegationRun: (input) => {
					started.push({
						agent: input.agent.id,
						model: input.model,
						thinkingLevel: input.thinkingLevel,
						reviewerPersona: input.systemPrompt?.includes("# Reviewer") === true,
					});
					throw new Error("captured ACP start");
				},
			});
			await bundle.extension.start();
			try {
				await body(bundle);
			} finally {
				await bundle.extension.stop?.();
			}
		};
		const outcome = async (bundle: ReturnType<typeof makeDispatchBundle>, req: DispatchRequest): Promise<string> => {
			try {
				const run = await bundle.contract.dispatch(req);
				const result = await run.finalPromise;
				return result.outcomeDetail ?? result.outcome;
			} catch (error) {
				return error instanceof Error ? error.message : String(error);
			}
		};
		const review = (extra: Partial<DispatchRequest> = {}): DispatchRequest => ({
			agentId: "reviewer",
			task: "Review the last commit",
			executionRole: "builder",
			requestOrigin: "user",
			...extra,
		});
		const onPeer = { agent: "second-opinion", thinkingLevel: "medium", reviewerPersona: true };

		await withBundle(peerSettings(), async (bundle) => {
			const callerReq = review();
			match(await outcome(bundle, callerReq), /captured ACP start/u);
			// Dispatch must not mutate the caller's request object when applying a role route.
			strictEqual(callerReq.delegationAgentId, undefined);
			strictEqual(callerReq.model, undefined);
			strictEqual(callerReq.thinkingLevel, undefined);
			// Preview preserves the role's thinkingLevel for ACP delegations.
			ok(bundle.contract.preview);
			const preview = await bundle.contract.preview(review());
			strictEqual(preview.thinkingLevel, "medium");
			match(await outcome(bundle, review({ model: "gemini-4-hydrogen-low", thinkingLevel: "low" })), /captured/u);
			// A native connection named in the call keeps the role native.
			match(await outcome(bundle, review({ connection: "default" })), /captured native start/u);
			match(
				await outcome(bundle, { ...review(), agentId: "oracle", requestOrigin: "agent" }),
				/shadow or internal agent 'oracle' cannot run on external ACP agent 'second-opinion'/u,
			);
			// The dispatch plan pins the preview's delegation target and model; the run lands on the same peer.
			const tool = createDispatchTool({ getAgentSpecs: () => [], dispatch: bundle.contract, getAutonomy: () => "yolo" });
			ok(tool.prepareAdmissionArguments);
			const prepared = tool.prepareAdmissionArguments({
				agent: "reviewer",
				task: "Review the last commit",
				intent: { read_roots: ["README.md"], expected_outputs: [] },
			});
			strictEqual(prepared[DISPATCH_PLAN_PREPARATION_ERROR_ARGUMENT], undefined);
			await tool.run(prepared, {});
			tool.disposeAdmissionArguments?.(prepared);
		});
		// An agent the active preset pins to a slot is the operator's native choice and wins.
		const bound = peerSettings();
		bound.presets = { use: "p", p: { critical: "default/gpt-4o:medium", agents: { reviewer: "critical" } } };
		bound.connections = [{ id: "default", runtime: "openai", defaultModel: "gpt-4o" }];
		await withBundle(bound, async (bundle) => {
			match(await outcome(bundle, review()), /captured native start/u);
		});
		// A base-audience recipe whose capabilityClass is read-only cannot run on an ACP peer even without req.readOnly.
		const readOnlySettings = peerSettings();
		const peerEntry = readOnlySettings.integrations.externalAgents.entries[0];
		ok(peerEntry);
		readOnlySettings.integrations.externalAgents.entries[0] = { ...peerEntry, roles: { coder: {} } };
		const roBundle = makeDispatchBundle(dispatchStubContext({ settings: readOnlySettings, agentTools: ["read"] }), {
			startAcpDelegationRun: () => {
				throw new Error("read-only recipe must never start an ACP peer");
			},
		});
		await roBundle.extension.start();
		try {
			match(
				await outcome(roBundle, { ...review(), agentId: "coder" }),
				/ACP delegation agent 'second-opinion' cannot run read-only work/u,
			);
		} finally {
			await roBundle.extension.stop?.();
		}
		deepStrictEqual(started, [
			{ ...onPeer, model: "gemini-3.8-flash-medium" },
			{ ...onPeer, model: "gemini-4-hydrogen-low", thinkingLevel: "low" },
			{ native: true },
			{ ...onPeer, model: "gemini-3.8-flash-medium" },
			{ native: true },
		]);
	});

	it("starts a dispatch-tool ACP delegation with only the caller's model, never the delegation's agent id", async () => {
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.safety.autonomy = "yolo";
		settings.fleet.retry.maxRetries = 0;
		settings.integrations.externalAgents.entries = [
			{ id: "models-peer", command: "mock-acp", args: [], toolGovernance: "pancode-policy" },
		];
		const started: Array<{ model?: string }> = [];
		const bundle = makeDispatchBundle(dispatchStubContext({ settings }), {
			startAcpDelegationRun: (input) => {
				started.push({ ...(input.model !== undefined ? { model: input.model } : {}) });
				throw new Error("captured ACP start");
			},
		});
		await bundle.extension.start();
		try {
			const tool = createDispatchTool({
				getAgentSpecs: () => [],
				dispatch: bundle.contract,
				getAutonomy: () => "yolo",
			});
			const intent = { read_roots: ["README.md"], expected_outputs: [] };
			const calls: Array<Record<string, unknown>> = [
				{ agent: "models-peer", task: "Create pong.txt containing PONG", intent },
				{ agent: "models-peer", task: "Create pong.txt containing PONG", intent, model: "gemini-3.8-flash" },
			];
			ok(tool.prepareAdmissionArguments);
			for (const args of calls) {
				// Production admission seals the resolved plan before the run; the plan pins its route onto the request.
				const prepared = tool.prepareAdmissionArguments(args);
				strictEqual(prepared[DISPATCH_PLAN_PREPARATION_ERROR_ARGUMENT], undefined);
				await tool.run(prepared, {});
				tool.disposeAdmissionArguments?.(prepared);
			}
			// A peer offering a configOptions model list refuses any id it does not offer, the agent id included.
			deepStrictEqual(started, [{}, { model: "gemini-3.8-flash" }]);
		} finally {
			await bundle.extension.stop?.();
		}
	});
	it("hands a slot to the next queued assignment when the holder is released early, and a second release is a no-op", async () => {
		// A merge card waits on the operator after its worker exited; it releases the
		// slot before waiting so other dispatches are not queued behind it.
		const controller = createCapacityAdmissionController({
			limits: () => ({ global: 1, hosts: { local: 1 }, endpoints: {} }),
		});
		try {
			await controller.admit({ assignmentId: "holder", hostId: "local" });
			const next = controller.admit({ assignmentId: "next", hostId: "local" });
			strictEqual(controller.releaseAssignment("holder"), true);
			const admitted = await next;
			strictEqual(admitted.lease.assignmentId, "next");
			strictEqual(controller.releaseAssignment("holder"), false);
			strictEqual(controller.releaseAssignment("next"), true);
		} finally {
			controller.stop();
		}
	});

	it("grants a re-admitted assignment a fresh lease while its release is landing; that release then deletes nothing", async (t) => {
		// Deliberate change from c6db8924a: admission no longer waits for the release. The grant's own write deletes
		// the let-go lease, so the release's commit conflicts, retries, finds nothing and resolves false.
		const beat = captureHeartbeat(t);
		const lost: string[] = [];
		const controller = createCapacityAdmissionController({
			limits: () => ({ global: 2, hosts: { local: 2 }, endpoints: {} }),
			heartbeatMs: CAPTURED_HEARTBEAT_MS,
			onLeaseLost: (lease) => lost.push(lease.leaseId),
		});
		const gate = gateNextCapacityStoreWrite();
		try {
			const first = await controller.admit({ assignmentId: "member", hostId: "local" });
			const releasing = controller.releaseAssignmentAsync("member");
			await gate.reached;
			const second = await controller.admit({ assignmentId: "member", hostId: "local" });
			ok(second.lease.leaseId !== first.lease.leaseId, "the re-admitted assignment holds a fresh lease");
			deepStrictEqual(storedLeaseIds(), [second.lease.leaseId], "the grant deleted the let-go lease");
			gate.open();
			strictEqual(await releasing, false, "the release found nothing left to delete");
			deepStrictEqual(storedLeaseIds(), [second.lease.leaseId]);
			// A second release after the re-grant frees the new lease, not the settled one.
			strictEqual(await controller.releaseAssignmentAsync("member"), true);
			deepStrictEqual(storedLeaseIds(), []);
			const third = await controller.admit({ assignmentId: "member", hostId: "local" });
			beat();
			await controller.stop();
			deepStrictEqual(lost, [], "no heartbeat loses the live lease");
			deepStrictEqual(storedLeaseIds(), [third.lease.leaseId]);
		} finally {
			gate.restore();
			await controller.stop();
		}
	});

	it("deletes a lease whose durable release failed in the next grant's write, so a full host admits at once", async (t) => {
		const beat = captureHeartbeat(t);
		const lost: string[] = [];
		const releaseErrors: string[] = [];
		const controller = createCapacityAdmissionController({
			limits: () => ({ global: 1, hosts: { local: 1 }, endpoints: {} }),
			heartbeatMs: CAPTURED_HEARTBEAT_MS,
			onLeaseLost: (lease) => lost.push(lease.leaseId),
			onReleaseError: (leaseId) => releaseErrors.push(leaseId),
		});
		const failRename = failNextCapacityStoreRename();
		try {
			const a = await controller.admit({ assignmentId: "a", hostId: "local" });
			failRename.arm();
			strictEqual(await controller.releaseAssignmentAsync("a"), false, "the durable release failed");
			deepStrictEqual(releaseErrors, [a.lease.leaseId]);
			deepStrictEqual(storedLeaseIds(), [a.lease.leaseId], "the dead lease still fills the only slot");
			const b = await controller.admit({ assignmentId: "b", hostId: "local" });
			deepStrictEqual(storedLeaseIds(), [b.lease.leaseId], "the grant deleted the dead lease");
			beat();
			await controller.stop();
			deepStrictEqual(storedLeaseIds(), [b.lease.leaseId], "the heartbeat's retry deleted nothing");
			deepStrictEqual(lost, []);
			deepStrictEqual(releaseErrors, [a.lease.leaseId]);
		} finally {
			failRename.restore();
			await controller.stop();
		}
	});

	it("never re-adopts a lease whose durable release failed when its assignment is admitted again", async (t) => {
		const beat = captureHeartbeat(t);
		const lost: string[] = [];
		const controller = createCapacityAdmissionController({
			limits: () => ({ global: 2, hosts: { local: 2 }, endpoints: {} }),
			heartbeatMs: CAPTURED_HEARTBEAT_MS,
			onLeaseLost: (lease) => lost.push(lease.leaseId),
		});
		const failRename = failNextCapacityStoreRename();
		try {
			const first = await controller.admit({ assignmentId: "member", hostId: "local" });
			failRename.arm();
			strictEqual(await controller.releaseAssignmentAsync("member"), false);
			const second = await controller.admit({ assignmentId: "member", hostId: "local" });
			ok(second.lease.leaseId !== first.lease.leaseId, "the stored dead lease is not renewed for the new attempt");
			deepStrictEqual(storedLeaseIds(), [second.lease.leaseId]);
			beat();
			await controller.stop();
			deepStrictEqual(storedLeaseIds(), [second.lease.leaseId], "the heartbeat's retry deleted nothing");
			deepStrictEqual(lost, []);
		} finally {
			failRename.restore();
			await controller.stop();
		}
	});

	it("cancels only the queued member whose held slot the plan rolled back", async (t) => {
		const settings = structuredClone(DEFAULT_SETTINGS);
		// The fixture has no worker process. Its admission must not depend on the machine's sandbox probe.
		settings.safety.sandbox = "off";
		const bus = createTelemetryHub();
		const settledAt = Date.now();
		const stub = dispatchStubContext({ settings });
		const scheduling = { ...stub.getContract("scheduling"), maxWorkers: () => 1 };
		const bundle = makeDispatchBundle(
			{
				bus,
				getContract: ((name: DomainName) =>
					name === "scheduling" ? scheduling : stub.getContract(name)) as typeof stub.getContract,
			},
			{
				now: () => settledAt,
				journalRunEvents: true,
				spawnWorker: (): never => {
					throw new Error("a rolled-back sibling must not spawn");
				},
			},
		);
		await bundle.extension.start();
		const controller = createCapacityAdmissionController({ limits: () => ({ global: 1, hosts: {}, endpoints: {} }) });
		try {
			const capacity = {
				global: { active: 0, limit: 1 },
				hosts: {},
				endpoints: {},
				budget: { currentUsd: 0, ceilingUsd: 0 },
			};
			const { ownerId } = createDispatchReservation({
				topology: "parallel",
				capacity,
				tasks: ["running", "queued", "origin", "released"].map((memberId) => ({
					memberId,
					wave: 0,
					hostId: "local",
					costUpperBoundUsd: 0,
				})),
			});
			const reservation = (memberId: string) => ({ ownerId, memberId });
			const rebind = (memberId: string, plan = ownerId) =>
				rebindDispatchReservationMember({ ownerId: plan, memberId, hostId: "local", costUpperBoundUsd: 0, capacity });
			await controller.admit({ assignmentId: "running", hostId: "local", reservation: reservation("running") });
			await releaseDispatchReservationMemberAsync(ownerId, "released", settledAt);
			const enqueued = new Promise<string>((resolve) => bus.subscribe("run.enqueued", ({ runId }) => resolve(runId)));
			const req: DispatchRequest = {
				agentId: "scout",
				task: "Inspect the fixture.",
				executionRole: "explorer",
				readOnly: true,
			};
			const peers = await openPeerCollective({
				ledger: "rollback",
				origin: "dispatch",
				tasks: [{ title: "queued", brief: req.task }],
			});
			t.after(() => closeCollective(peers.ledger, peers.collective));
			const task = peers.tasks[0];
			ok(task);
			const queued = bundle.contract.dispatch({
				...req,
				reservation: reservation("queued"),
				seat: { id: peers.ledger, collective: peers.collective, task },
			});
			const runId = await Promise.race([
				enqueued,
				queued.then((): never => {
					throw new Error("sibling ran before rollback");
				}),
			]);
			// This origin is refused on its own merits. Its rollback returns the sibling's slot, not its own failure.
			await rejects(
				bundle.contract.dispatch({ ...req, agentId: "missing-agent", reservation: reservation("origin") }),
				/unknown agent recipe: missing-agent/u,
			);
			controller.releaseAssignment("running");
			const collateral = (error: unknown) => {
				ok(error instanceof AdmissionCanceledError, String(error));
				ok(error.message.includes(ownerId));
				match(error.message, /rolled back/u);
				strictEqual(workerFailureHeadline(error.message), NEVER_STARTED_WORDS);
				return true;
			};
			await rejects(queued, collateral);
			const ledger = await hostLedger(peers.ledger);
			strictEqual(ledger.collective(peers.collective)?.attempts[0]?.end?.outcome, "canceled");
			await flushRunFeed(runId);
			const terminal = readRunFeed(runId).terminal;
			strictEqual(terminal?.outcome, "canceled");
			strictEqual(workerFailureHeadline(terminal.detail), NEVER_STARTED_WORDS);
			strictEqual(workerFailureHeadline(terminal.detail?.replace(/^dispatch:\s*/u, "")), NEVER_STARTED_WORDS);
			const queueAbort = await seatAttempt({ id: peers.ledger, collective: peers.collective, task });
			ok(queueAbort);
			failAttemptSeat(queueAbort, new AdmissionCanceledError(), false);
			strictEqual(ledger.collective(peers.collective)?.attempts.at(-1)?.end?.outcome, "failed");
			await rejects(rebind("queued"), collateral);
			const notCollateral = (error: unknown) => {
				ok(error instanceof Error && !(error instanceof AdmissionCanceledError));
				ok(workerFailureHeadline(error.message) !== NEVER_STARTED_WORDS);
				return true;
			};
			for (const memberId of ["running", "released", "unknown"]) await rejects(rebind(memberId), notCollateral);
			await rejects(rebind("queued", "missing-plan"), notCollateral);
			const expired = createDispatchReservation({
				topology: "parallel",
				capacity,
				tasks: [{ memberId: "queued", wave: 0, hostId: "local", costUpperBoundUsd: 0 }],
			});
			strictEqual(sweepDispatchReservationsAtStartup(), "swept");
			await rejects(rebind("queued", expired.ownerId), notCollateral);
			deepStrictEqual(storedLeaseIds(), []);
		} finally {
			controller.releaseAssignment("running");
			await controller.stop();
			await bundle.extension.stop?.();
		}
	});

	it("keeps a re-granted assignment's plan slot when its earlier release lands late", async () => {
		const releaseErrors: string[] = [];
		const controller = createCapacityAdmissionController({
			limits: () => ({ global: 4, hosts: { local: 4 }, endpoints: {} }),
			reservedPlanPeak: () => 1,
			onReleaseError: (leaseId) => releaseErrors.push(leaseId),
		});
		const gate = gateNextCapacityStoreWrite();
		try {
			await controller.admit({ assignmentId: "member", hostId: "local", planId: "plan" });
			const releasing = controller.releaseAssignmentAsync("member");
			await gate.reached;
			const second = await controller.admit({ assignmentId: "member", hostId: "local", planId: "plan" });
			const sibling = controller.admit({ assignmentId: "sibling", hostId: "local", planId: "plan" });
			gate.open();
			strictEqual(await releasing, false);
			strictEqual(await settledWithin(sibling, 4), false, "the plan's one slot stays with the re-granted member");
			strictEqual(controller.activePlanCount("plan"), 1);
			deepStrictEqual(storedLeaseIds(), [second.lease.leaseId]);
			// Releasing member frees the plan slot before its async delete lands, so sibling's armed pump timer can
			// admit sibling first and delete member's lease through letGo (making this release resolve false).
			await controller.releaseAssignmentAsync("member");
			const granted = await sibling;
			strictEqual(granted.lease.assignmentId, "sibling");
			deepStrictEqual(storedLeaseIds(), [granted.lease.leaseId]);
			deepStrictEqual(releaseErrors, []);
			strictEqual(controller.releaseAssignment("sibling"), true);
		} finally {
			gate.restore();
			await controller.stop();
		}
	});

	it("ends a wait at its epoch deadline and reports monotonic elapsed time across wall-clock jumps", async (t) => {
		let wallClock = Date.now();
		let elapsed = 0;
		t.mock.method(performance, "now", () => elapsed);
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const controller = createCapacityAdmissionController({
			limits: () => ({ global: 1, hosts: { local: 1 }, endpoints: {} }),
			now: () => wallClock,
		});
		try {
			const holder = await controller.admit({ assignmentId: "holder", hostId: "local" });
			strictEqual(holder.queuedAt, wallClock);
			strictEqual(holder.admittedAt, wallClock);
			for (const jump of [-60_000, 120_000]) {
				const deadlineAt = wallClock + 1000;
				const pending = controller.admit({ assignmentId: "late", hostId: "local", deadlineAt });
				const rejected = rejects(pending, (error: unknown) => {
					ok(error instanceof AdmissionTimedOutError);
					strictEqual(error.code, "admission_timed_out");
					match(error.message, /after 75ms waiting for a worker slot/u);
					return true;
				});
				wallClock += jump;
				elapsed += 25;
				if (jump < 0) {
					t.mock.timers.tick(20);
					wallClock = deadlineAt;
				}
				elapsed += 50;
				t.mock.timers.tick(1000);
				await rejected;
			}
			await rejects(
				controller.admit({ assignmentId: "overdue", hostId: "local", deadlineAt: wallClock - 1000 }),
				(error: unknown) => error instanceof AdmissionTimedOutError && error.code === "admission_timed_out",
			);
		} finally {
			controller.stop();
		}
	});
	it("keeps the event loop running while admission and lease renewal wait on a peer's capacity lock", async () => {
		const controller = createCapacityAdmissionController({
			limits: () => ({ global: 1, hosts: { local: 1 }, endpoints: {} }),
			heartbeatMs: 5,
		});
		const releasePeer = holdCapacityLockAsPeer();
		try {
			// A synchronous wait would hold this loop until the 20 s acquisition
			// budget expired; these timers could not fire and the peer could not let go.
			const waiting = controller.admit({ assignmentId: "behind-peer", hostId: "local" });
			let turns = 0;
			for (; turns < 10; turns += 1) await sleep(5);
			strictEqual(turns, 10);
			strictEqual(await settledWithin(waiting, 1), false, "nothing is granted while the peer holds the lock");
			releasePeer();
			const { lease } = await waiting;
			strictEqual(lease.assignmentId, "behind-peer");

			const releaseAgain = holdCapacityLockAsPeer();
			for (turns = 0; turns < 10; turns += 1) await sleep(5);
			strictEqual(turns, 10, "the heartbeat waits for the peer without stalling timers");
			releaseAgain();
			let renewed: CapacityLease | undefined;
			for (let attempt = 0; attempt < 400 && renewed === undefined; attempt += 1) {
				await sleep(5);
				renewed = readCapacityStateUnsafe().leases.find(
					(entry) => entry.leaseId === lease.leaseId && entry.heartbeatAt !== lease.heartbeatAt,
				);
			}
			ok(renewed, "the waiting heartbeat renews once the peer lets go");
			strictEqual(controller.release(lease.leaseId), true);
		} finally {
			releasePeer();
			await controller.stop();
		}
	});

	it("never grants or leaks a lease for requests canceled, signaled or drained behind a peer's lock", async () => {
		const controller = createCapacityAdmissionController({
			limits: () => ({ global: 4, hosts: { local: 4 }, endpoints: {} }),
		});
		const releasePeer = holdCapacityLockAsPeer();
		try {
			const canceled = controller.admit({ assignmentId: "cancel-me", hostId: "local" });
			const abort = new AbortController();
			// Fleet members share their root's assignment and wait together.
			const signaled = controller.admit({ assignmentId: "shared", hostId: "local", signal: abort.signal });
			const siblings = [
				controller.admit({ assignmentId: "shared", hostId: "local" }),
				controller.admit({ assignmentId: "shared", hostId: "local" }),
			];
			strictEqual(controller.cancel("cancel-me"), true);
			await rejects(canceled, AdmissionCanceledError);
			abort.abort();
			await rejects(signaled, AdmissionCanceledError);
			for (const sibling of siblings)
				strictEqual(await settledWithin(sibling, 2), false, "one member's signal leaves its siblings waiting");

			// The peer lets go: the owned pump wakes and grants only what is still queued.
			releasePeer();
			const granted = await Promise.all(siblings);
			strictEqual(granted[0]?.lease.leaseId, granted[1]?.lease.leaseId, "siblings share the assignment's lease");
			strictEqual(capacityLeaseUsage().global, 1, "the canceled and signaled requests hold nothing");
			strictEqual(controller.releaseAssignment("shared"), true);

			const releaseAgain = holdCapacityLockAsPeer();
			const drained = [
				controller.admit({ assignmentId: "drained", hostId: "local" }),
				controller.admit({ assignmentId: "drained", hostId: "local" }),
				controller.admit({ assignmentId: "other", hostId: "local" }),
			];
			// Stop settles every queued request, repeated assignments included, and
			// joins the pump's lock wait before it resolves.
			await controller.stop();
			for (const request of drained) await rejects(request, AdmissionCanceledError);
			releaseAgain();
			strictEqual(capacityLeaseUsage().global, 0);
		} finally {
			releasePeer();
			await controller.stop();
		}
	});

	it("renews every owned lease in one committed write per heartbeat", async (context) => {
		// A period no test waits out, so the only heartbeat is the one fired below.
		const HEARTBEAT_MS = 60_000;
		const beats: Array<() => void> = [];
		const realSetInterval = globalThis.setInterval;
		context.mock.method(
			globalThis,
			"setInterval",
			(callback: (...args: unknown[]) => void, delay: number, ...args: unknown[]) => {
				if (delay === HEARTBEAT_MS) beats.push(() => callback(...args));
				return realSetInterval(callback, delay, ...args);
			},
		);
		// Every clock read is distinct, so leases renewed in separate transactions
		// could never share a heartbeat timestamp.
		let clock = Date.now();
		const controller = createCapacityAdmissionController({
			limits: () => ({ global: 3, hosts: { local: 3 }, endpoints: {} }),
			now: () => {
				clock += 1;
				return clock;
			},
			heartbeatMs: HEARTBEAT_MS,
		});
		const statePath = capacityStateLockPath();
		const realRename = fs.renameSync;
		try {
			const held: CapacityLease[] = [];
			for (const assignmentId of ["a", "b", "c"])
				held.push((await controller.admit({ assignmentId, hostId: "local" })).lease);
			strictEqual(new Set(held.map((lease) => lease.heartbeatAt)).size, 3);
			strictEqual(beats.length, 1);
			// safeResourceWrite commits the state file with one rename onto its path;
			// count those commits while exactly one heartbeat runs.
			let commits = 0;
			let renewed: CapacityLease[] = [];
			fs.renameSync = (from: fs.PathLike, to: fs.PathLike): void => {
				if (String(to) === statePath) commits += 1;
				realRename(from, to);
			};
			syncBuiltinESMExports();
			try {
				beats[0]?.();
				for (let attempt = 0; attempt < 400; attempt += 1) {
					renewed = readCapacityStateUnsafe().leases;
					if (renewed.every((lease) => !held.some((before) => before.heartbeatAt === lease.heartbeatAt))) break;
					await sleep(5);
				}
			} finally {
				fs.renameSync = realRename;
				syncBuiltinESMExports();
			}
			strictEqual(commits, 1, "one committed write renews all three leases");
			strictEqual(renewed.length, 3);
			strictEqual(new Set(renewed.map((lease) => lease.heartbeatAt)).size, 1, "one timestamp, one transaction");
			strictEqual(new Set(renewed.map((lease) => lease.expiresAt)).size, 1);
			ok(renewed.every((lease) => !held.some((before) => before.heartbeatAt === lease.heartbeatAt)));
			for (const lease of held) controller.release(lease.leaseId);
		} finally {
			fs.renameSync = realRename;
			syncBuiltinESMExports();
			await controller.stop();
		}
	});

	it("serializes concurrent conflicting joinWriterSet calls on a cold checkout so only one joins and others time out busy (265d)", async () => {
		const checkout = mkdtempSync(join(tmpdir(), "pancode-writer-set-race-"));
		const rootFile = join(checkout, "a.ts");
		try {
			const deadlineAt = Date.now() + 120;
			const settled = await Promise.allSettled(
				["g1", "g2", "g3"].map((group) =>
					joinWriterSet({
						checkout,
						member: { group, roots: [rootFile], isolated: false, agentId: "coder", runId: group },
						deadlineAt,
						pollMs: 15,
					}),
				),
			);
			const joined = settled.filter(
				(entry): entry is PromiseFulfilledResult<Awaited<ReturnType<typeof joinWriterSet>>> => entry.status === "fulfilled",
			);
			const rejected = settled.filter((entry): entry is PromiseRejectedResult => entry.status === "rejected");
			try {
				strictEqual(joined.length, 1, "exactly one conflicting writer may join a cold checkout");
				strictEqual(rejected.length, 2);
				for (const failure of rejected) ok(failure.reason instanceof WriterSetBusyError, String(failure.reason));
			} finally {
				for (const entry of joined) entry.value.release();
			}
		} finally {
			rmSync(checkout, { recursive: true, force: true });
		}
	});

	it("withholds turn-denied optional and synthesized tools while keeping allow-list and required-tool refusals", async () => {
		const captured: WorkerSpec[] = [];
		const bundle = makeDispatchBundle(dispatchStubContext(), {
			spawnWorker: (spec): never => {
				captured.push(spec);
				throw new Error("fixture: coder passed turn deny-tools admission");
			},
		});
		await bundle.extension.start();
		try {
			await rejects(
				bundle.contract.dispatch({
					agentId: "coder",
					task: "Edit src/a.ts",
					executionRole: "builder",
					turnConstraints: { deniedTools: ["web_fetch"] },
				}),
				/fixture: coder passed turn deny-tools admission/u,
			);
			const launched = captured[0];
			ok(launched);
			const surface = [...launched.envelope.tools.direct, ...launched.envelope.tools.gateway];
			strictEqual(surface.includes("web_fetch"), false);
			ok(
				launched.envelope.withheld.some((entry) => entry.capability === "web_fetch" && entry.reason === "denied"),
				"withheld web_fetch should record reason denied",
			);
			await rejects(
				bundle.contract.dispatch({
					agentId: "coder",
					task: "Edit src/a.ts",
					executionRole: "builder",
					turnConstraints: { deniedTools: ["gateway"] },
				}),
				/fixture: coder passed turn deny-tools admission/u,
			);
			const noGateway = captured[1];
			ok(noGateway);
			strictEqual(noGateway.envelope.tools.direct.includes("gateway"), false);
			strictEqual(noGateway.envelope.tools.gateway.length, 0);
			ok(noGateway.envelope.withheld.some((entry) => entry.capability === "gateway" && entry.reason === "denied"));
			await rejects(
				bundle.contract.dispatch({
					agentId: "coder",
					task: "Edit src/a.ts",
					executionRole: "builder",
					turnConstraints: { allowedTools: ["dispatch", "read"], deniedTools: ["web_fetch"] },
				}),
				/worker tool surface exceeds.*web_fetch/u,
			);
			await rejects(
				bundle.contract.dispatch({
					agentId: "coder",
					task: "Edit src/a.ts",
					executionRole: "builder",
					turnConstraints: {
						allowedTools: ["dispatch", "read", "edit", "write", "context", "grep", "verify", "code_nav", "bash", "gateway"],
						deniedTools: ["gateway"],
					},
				}),
				/worker tool surface exceeds.*web_fetch/u,
			);
			await rejects(
				bundle.contract.dispatch({
					agentId: "coder",
					task: "Edit src/a.ts",
					executionRole: "builder",
					turnConstraints: { deniedTools: ["read"] },
				}),
				/missing required tools: read/u,
			);
			strictEqual(captured.length, 2);
		} finally {
			await bundle.extension.stop?.();
		}
	});
});
