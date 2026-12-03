// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, rejects, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { afterEach, beforeEach, describe, it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { runCommandVector } from "../../src/core/safe-exec.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import {
	closeCollective,
	createDirectiveRecorder,
	foldLedger,
	normalizeLedgerId,
	openPeerCollective,
	readLedgerSource,
} from "../../src/domains/agentives/index.js";
import { AdmissionCanceledError } from "../../src/domains/dispatch/admission-error.js";
import type { DispatchBundleOptions } from "../../src/domains/dispatch/bundle-types.js";
import {
	capacityLeaseUsage,
	readCapacityStateUnsafe,
	releaseCapacityLease,
} from "../../src/domains/dispatch/capacity-lease.js";
import type { DispatchRequest } from "../../src/domains/dispatch/contract.js";
import { compileExecutionPlan } from "../../src/domains/dispatch/execution-plan.js";
import { executeFleetRun } from "../../src/domains/dispatch/fleet-run.js";
import { LEASE_HEARTBEAT_MS } from "../../src/domains/dispatch/lease-clock.js";
import { getDispatchReservation } from "../../src/domains/dispatch/reservation-store.js";
import type { SpawnedWorker, SpawnedWorkerResult, WorkerSpec } from "../../src/domains/dispatch/worker-spawn.js";
import { readVerifiedRun } from "../../src/domains/telemetry/index.js";
import { createTaskWorktree } from "../../src/tools/task-worktree.js";
import { makeDispatchBundle, observedCheckEvents, observedReadEvents } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import type { IsolatedPancodeEnv } from "../harness/scratch-env.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

/** The close entry of the ledger's latest collective, read from its files or this process's writer. */
const ledgerClose = (id: string) => foldLedger(readLedgerSource(id).entries).collectives.at(-1)?.close;

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((yes) => {
		resolve = yes;
	});
	return { promise, resolve };
}
function controlledWorker() {
	const done = deferred<SpawnedWorkerResult>();
	let aborts = 0;
	const messages: unknown[] = [];
	const worker: SpawnedWorker = {
		pid: null,
		promise: done.promise,
		heartbeatAt: { current: Date.now(), monotonic: performance.now() },
		abort() {
			aborts += 1;
			done.resolve({ exitCode: null, signal: "SIGTERM" });
		},
		send(message) {
			messages.push(message);
			return true;
		},
		events: (async function* () {
			const outcome = await done.promise;
			// A provenance report owes observed evidence, so a run that succeeds reads once first.
			if (outcome.exitCode === 0) for (const event of observedReadEvents()) yield event;
			if (outcome.exitCode === 0)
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
	return {
		worker,
		messages,
		aborts: () => aborts,
		finish: (outcome: SpawnedWorkerResult = { exitCode: 0, signal: null }) => done.resolve(outcome),
	};
}
function isProgressEvent(value: unknown): value is { type: string; runId?: unknown } {
	return value !== null && typeof value === "object" && "type" in value && typeof value.type === "string";
}
function holdRetries(context: TestContext) {
	const set = globalThis.setTimeout;
	const clear = globalThis.clearTimeout;
	const callbacks = new Map<ReturnType<typeof setTimeout>, () => void>();
	context.mock.method(
		globalThis,
		"setTimeout",
		(callback: (...args: unknown[]) => void, delay: number, ...args: unknown[]) => {
			if (delay !== 500 && delay !== 1000) return set(() => callback(...args), delay);
			const timer = set(() => {}, 0);
			clear(timer);
			callbacks.set(timer, () => callback(...args));
			return timer;
		},
	);
	context.mock.method(globalThis, "clearTimeout", (timer: ReturnType<typeof setTimeout>) => {
		if (!callbacks.delete(timer)) clear(timer);
	});
	return {
		callbacks,
		runNext() {
			const next = callbacks.entries().next().value;
			ok(next);
			callbacks.delete(next[0]);
			next[1]();
		},
	};
}

/** Run the capacity heartbeat on demand: every interval at its period is captured as it is set. */
function captureCapacityHeartbeat(context: TestContext): () => void {
	const beats: Array<() => void> = [];
	const realSetInterval = globalThis.setInterval;
	context.mock.method(
		globalThis,
		"setInterval",
		(callback: (...args: unknown[]) => void, delay: number, ...args: unknown[]) => {
			if (delay === LEASE_HEARTBEAT_MS) beats.push(() => callback(...args));
			return realSetInterval(callback, delay, ...args);
		},
	);
	return () => {
		ok(beats.length > 0, "the capacity heartbeat was captured");
		for (const beat of beats) beat();
	};
}
const storedLeases = () => readCapacityStateUnsafe().leases;

describe("dispatch member controls", () => {
	let scratch: IsolatedPancodeEnv;
	beforeEach(async () => {
		scratch = await isolatePancodeEnv("pancode-member-controls-");
	});
	afterEach(() => scratch.restore());
	async function fixture(
		maxRetries = 0,
		onSpawn?: (worker: ReturnType<typeof controlledWorker>, count: number, spec: WorkerSpec) => void,
		tune?: (settings: typeof DEFAULT_SETTINGS) => void,
		extraOptions?: Partial<DispatchBundleOptions>,
	) {
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.fleet.retry.maxRetries = maxRetries;
		tune?.(settings);
		const workers: ReturnType<typeof controlledWorker>[] = [];
		const spawned = deferred<void>();
		const { concurrency } = settings.fleet;
		const ctx = dispatchStubContext({
			settings,
			...(typeof concurrency === "number" ? { scheduling: { maxWorkers: () => concurrency } } : {}),
		});
		const bundle = makeDispatchBundle(ctx, {
			...extraOptions,
			spawnWorker: (spec) => {
				const worker = controlledWorker();
				workers.push(worker);
				onSpawn?.(worker, workers.length, spec);
				if (workers.length === 3) spawned.resolve();
				return worker.worker;
			},
		});
		await bundle.extension.start();
		const resolveWorkerPermission = bundle.contract.resolveWorkerPermission;
		ok(resolveWorkerPermission, "real dispatch must expose worker permission control");
		const stop = bundle.extension.stop;
		ok(stop, "real dispatch must expose lifecycle shutdown");
		const request: DispatchRequest = {
			agentId: "scout",
			executionRole: "explorer",
			task: "Inspect isolated fixture evidence.",
			cwd: scratch.dir,
			requestOrigin: "internal",
			resultContractOverride: { kind: "provenance-report" },
		};
		return {
			...bundle,
			contract: { ...bundle.contract, resolveWorkerPermission },
			workers,
			ctx,
			spawned,
			request,
			async stop() {
				for (const worker of workers) worker.finish();
				await stop.call(bundle.extension);
			},
		};
	}
	const lineage = { parentRunId: "fleet-root", rootRunId: "fleet-root", attempt: 0, depth: 1 };

	it("addresses three simultaneous members exactly and refuses their ambiguous fleet root", async () => {
		const f = await fixture();
		try {
			const handles = [];
			for (let i = 0; i < 3; i += 1) handles.push(await f.contract.dispatch({ ...f.request, lineage }));
			for (const operation of [
				() => f.contract.steer("fleet-root", "ambiguous"),
				() => f.contract.resolveWorkerPermission("fleet-root", "p", "approve"),
				() => f.contract.abort("fleet-root"),
			])
				throws(operation, /multiple fleet members/u);
			for (const [index, handle] of handles.entries()) {
				f.contract.steer(handle.runId, `guide-${index}`);
				f.contract.resolveWorkerPermission(handle.runId, `permission-${index}`, "approve");
			}
			for (const [index, worker] of f.workers.entries()) {
				const messages = worker.messages as Array<{ type: string; text?: string; requestId?: string }>;
				deepStrictEqual(
					messages.filter((message) => message.type === "steer").map((message) => message.text),
					[`guide-${index}`],
				);
				deepStrictEqual(
					messages.filter((message) => message.type === "permission_decision").map((message) => message.requestId),
					[`permission-${index}`],
				);
			}
			const second = handles[1];
			ok(second);
			f.contract.abort(second.runId);
			deepStrictEqual(
				f.workers.map((worker) => worker.aborts()),
				[0, 1, 0],
			);
			throws(() => f.contract.steer(second.runId, "too late"), /aborting|not active/u);
			throws(() => f.contract.resolveWorkerPermission(second.runId, "late", "approve"), /aborting|not active/u);
			f.workers[0]?.finish();
			f.workers[2]?.finish();
			const receipts = await Promise.all(handles.map((handle) => handle.finalPromise));
			deepStrictEqual(
				receipts.map((receipt) => receipt.outcome),
				["succeeded", "canceled", "succeeded"],
			);
			deepStrictEqual(
				receipts.map((receipt) => receipt.runId),
				handles.map((handle) => handle.runId),
			);
			for (const receipt of receipts) {
				const envelope = f.contract.getRun(receipt.runId);
				ok(envelope);
			}
		} finally {
			await f.stop();
		}
	});

	it("a terminal member does not forward controls to a live sibling or its higher attempt", async () => {
		const f = await fixture();
		try {
			const first = await f.contract.dispatch({ ...f.request, lineage });
			const second = await f.contract.dispatch({ ...f.request, lineage });
			f.workers[1]?.finish();
			await second.finalPromise;
			const retry = await f.contract.dispatch({
				...f.request,
				lineage: { ...lineage, parentRunId: second.runId, attempt: 1 },
			});
			f.contract.steer(first.runId, "first only");
			f.contract.resolveWorkerPermission(first.runId, "first", "deny");
			f.contract.abort(first.runId);
			deepStrictEqual(
				f.workers.map((worker) => worker.aborts()),
				[1, 0, 0],
			);
			await first.finalPromise;
			throws(() => f.contract.steer(first.runId, "stale"), /not active/u);
			throws(() => f.contract.resolveWorkerPermission(first.runId, "stale", "deny"), /not active/u);
			f.contract.abort(first.runId);
			strictEqual(f.workers[2]?.aborts(), 0);
			f.contract.steer(second.runId, "own continuation");
			f.contract.resolveWorkerPermission(retry.runId, "retry", "approve");
			f.contract.abort(second.runId);
			strictEqual(f.workers[2]?.aborts(), 1);
			strictEqual((await retry.finalPromise).outcome, "canceled");
			const messages = f.workers[2]?.messages as Array<{ type: string; text?: string }>;
			deepStrictEqual(
				messages.filter((message) => message.type === "steer").map((message) => message.text),
				["own continuation"],
			);
		} finally {
			await f.stop();
		}
	});

	it("assignment IDs still cancel a scheduled retry without changing its immutable failed receipt", async (context) => {
		const timers = holdRetries(context);
		const f = await fixture(1);
		const scheduled = deferred<void>();
		f.ctx.bus.subscribe("run.progressed", (event) => {
			if (!isProgressEvent(event.event)) return;
			if (event.event.type === "retry_scheduled") scheduled.resolve();
		});
		try {
			const handle = await f.contract.dispatch(f.request);
			f.workers[0]?.finish({ exitCode: 1, signal: null, stderrTail: "HTTP 503 Service Unavailable" });
			await scheduled.promise;
			strictEqual(timers.callbacks.size, 1);
			throws(() => f.contract.steer(handle.runId, "queued"), /not active/u);
			f.contract.abort(handle.runId);
			strictEqual(timers.callbacks.size, 0);
			const receipt = await handle.finalPromise;
			strictEqual(receipt.outcome, "failed");
			strictEqual(f.contract.assignments?.get(handle.runId)?.status, "canceled");
			strictEqual(f.workers.length, 1);
		} finally {
			await f.stop();
		}
	});

	it("a scheduled retry holds its attempt on the collective: the launch takes it, and a canceled one ends retry-suppressed", async (context) => {
		const timers = holdRetries(context);
		const f = await fixture(2);
		const peers = await openPeerCollective({
			ledger: "retry-ledger",
			origin: "retry",
			tasks: [{ title: "inspect", brief: "Inspect" }],
		});
		const attempts = () =>
			foldLedger(readLedgerSource("retry-ledger").entries).collectives.find((c) => c.id === peers.collective)?.attempts ??
			[];
		let scheduled = deferred<void>();
		const retryStarted = deferred<string>();
		f.ctx.bus.subscribe("run.progressed", (event) => {
			if (!isProgressEvent(event.event)) return;
			if (event.event.type === "retry_scheduled") scheduled.resolve();
			if (event.event.type === "attempt_start" && typeof event.event.runId === "string")
				retryStarted.resolve(event.event.runId);
		});
		try {
			const handle = await f.contract.dispatch({
				...f.request,
				ledger: { id: "retry-ledger", collective: peers.collective, task: peers.tasks[0] ?? "" },
			});
			f.workers[0]?.finish({ exitCode: 1, signal: null, stderrTail: "HTTP 503 Service Unavailable" });
			await scheduled.promise;
			const [first, held] = attempts();
			strictEqual(first?.run, handle.runId);
			strictEqual(first?.end?.run, handle.runId);
			strictEqual(held?.end, undefined);
			strictEqual(held?.joined, false);

			scheduled = deferred<void>();
			timers.runNext();
			const retryId = await retryStarted.promise;
			strictEqual(attempts().length, 2, "the launch takes the held attempt instead of assigning another");
			strictEqual(attempts()[1]?.run, retryId);
			f.workers[1]?.finish({ exitCode: 1, signal: null, stderrTail: "HTTP 503 Service Unavailable" });
			await scheduled.promise;
			strictEqual(attempts().length, 3);
			f.contract.abort(handle.runId);
			const suppressed = attempts()[2]?.end;
			strictEqual(suppressed?.noRun, "retry-suppressed");
			strictEqual(suppressed?.outcome, "canceled");
			strictEqual(f.workers.length, 2);
		} finally {
			await f.stop();
			await closeCollective("retry-ledger", peers.collective);
		}
	});

	it("a request that times out in the capacity queue ends its attempt queue-timeout", async () => {
		const f = await fixture(0, undefined, (settings) => {
			settings.fleet.concurrency = 1;
		});
		const peers = await openPeerCollective({
			ledger: "queue-ledger",
			origin: "queue",
			tasks: [
				{ title: "holder", brief: "Hold" },
				{ title: "late", brief: "Wait" },
			],
		});
		try {
			await f.contract.dispatch(f.request);
			await rejects(
				f.contract.dispatch({
					...f.request,
					// Long enough that a loaded host still reaches the queue before the deadline, so the wait is what times out.
					assignmentDeadlineAt: Date.now() + 500,
					seat: { id: "queue-ledger", collective: peers.collective, task: peers.tasks[1] ?? "" },
				}),
				/timed out after \d+ms waiting for a worker slot/u,
			);
			const [late] =
				foldLedger(readLedgerSource("queue-ledger").entries).collectives.find((c) => c.id === peers.collective)?.attempts ??
				[];
			strictEqual(late?.end?.noRun, "queue-timeout");
			strictEqual(late?.end?.outcome, "timed_out");
		} finally {
			await f.stop();
			await closeCollective("queue-ledger", peers.collective);
		}
	});

	it("an original assignment addresses its live retry while an independent sibling continues", async (context) => {
		const timers = holdRetries(context);
		const f = await fixture(1);
		const scheduled = deferred<void>();
		const retryStarted = deferred<string>();
		f.ctx.bus.subscribe("run.progressed", (event) => {
			if (!isProgressEvent(event.event)) return;
			if (event.event.type === "retry_scheduled") scheduled.resolve();
			if (event.event.type === "attempt_start") {
				ok(typeof event.event.runId === "string", "attempt_start must identify its attempt");
				retryStarted.resolve(event.event.runId);
			}
		});
		try {
			const first = await f.contract.dispatch(f.request);
			const second = await f.contract.dispatch(f.request);
			f.workers[0]?.finish({ exitCode: 1, signal: null, stderrTail: "HTTP 503 Service Unavailable" });
			await scheduled.promise;
			timers.runNext();
			const retryId = await retryStarted.promise;
			f.contract.steer(first.runId, "retry guidance");
			f.contract.resolveWorkerPermission(first.runId, "retry permission", "deny");
			f.contract.abort(first.runId);
			deepStrictEqual(
				f.workers.map((worker) => worker.aborts()),
				[0, 0, 1],
			);
			f.workers[1]?.finish();
			const [canceled, succeeded] = await Promise.all([first.finalPromise, second.finalPromise]);
			strictEqual(canceled.runId, retryId);
			for (const id of [first.runId, second.runId, retryId]) {
				const record = readVerifiedRun(pancodeStateDir(), id);
				ok(record, `attempt ${id} must have a verified sealed run journal`);
			}
			strictEqual(canceled.outcome, "canceled");
			strictEqual(succeeded.outcome, "succeeded");
			strictEqual(f.contract.assignments?.getStored(retryId)?.assignmentId, first.runId);
		} finally {
			await f.stop();
		}
	});
	it("canceling a reserved fleet member preserves its sibling's scheduled retry and receipt", async (context) => {
		const timers = holdRetries(context);
		const f = await fixture(1);
		const retryStarted = deferred<string>();
		f.ctx.bus.subscribe("run.progressed", (event) => {
			if (!isProgressEvent(event.event)) return;
			if (event.event.type === "attempt_start") {
				ok(typeof event.event.runId === "string", "attempt_start must identify its attempt");
				retryStarted.resolve(event.event.runId);
			}
		});
		try {
			const resolution = f.contract.preview?.(f.request);
			ok(resolution);
			const reservations = f.contract.reservations;
			ok(reservations);
			const reservation = reservations.prepare({
				topology: "parallel",
				tasks: ["first", "second"].map((memberId) => ({ memberId, wave: 0, resolution })),
			});
			const first = await f.contract.dispatch({
				...f.request,
				lineage,
				reservation: { ownerId: reservation.ownerId, memberId: "first" },
			});
			const second = await f.contract.dispatch({
				...f.request,
				lineage,
				reservation: { ownerId: reservation.ownerId, memberId: "second" },
			});
			f.workers[0]?.finish({ exitCode: 1, signal: null, stderrTail: "HTTP 503 Service Unavailable" });
			const firstReceipt = await first.finalPromise;
			f.workers[1]?.finish({ exitCode: 1, signal: null, stderrTail: "HTTP 503 Service Unavailable" });
			const secondReceipt = await second.finalPromise;
			strictEqual(timers.callbacks.size, 2);
			f.contract.abort(first.runId);
			strictEqual(timers.callbacks.size, 1);
			deepStrictEqual(
				f.contract.snapshot().retrying.map((run) => run.runId),
				[second.runId],
			);
			strictEqual(firstReceipt.outcome, "failed");
			strictEqual(secondReceipt.outcome, "failed");
			timers.runNext();
			const retryId = await retryStarted.promise;
			throws(() => f.contract.steer(first.runId, "stale sibling"), /not active/u);
			f.contract.steer(second.runId, "own retry");
			f.contract.abort(retryId);
			deepStrictEqual(
				f.workers.map((worker) => worker.aborts()),
				[0, 0, 1],
			);
		} finally {
			await f.stop();
		}
	});
	it("parallel fleet members each hold a lease and a reservation member of their own", async () => {
		const f = await fixture();
		try {
			const resolution = f.contract.preview?.(f.request);
			ok(resolution);
			const reservation = f.contract.reservations?.prepare({
				topology: "parallel",
				tasks: ["first", "second"].map((memberId) => ({ memberId, wave: 0, resolution })),
			});
			ok(reservation);
			const member = (memberId: string) =>
				f.contract.dispatch({ ...f.request, lineage, reservation: { ownerId: reservation.ownerId, memberId } });
			const first = await member("first");
			const second = await member("second");
			deepStrictEqual(
				storedLeases().map((lease) => [lease.assignmentId, lease.reservationMemberId]),
				[
					[first.runId, "first"],
					[second.runId, "second"],
				],
			);
			strictEqual(capacityLeaseUsage().global, 2);
			deepStrictEqual(
				getDispatchReservation(reservation.ownerId)?.members.map((entry) => entry.status),
				["consumed", "consumed"],
			);
			const secondLease = storedLeases()[1]?.leaseId;
			f.workers[0]?.finish();
			await first.finalPromise;
			await f.contract.assignments?.flushWrites?.();
			deepStrictEqual(
				storedLeases().map((lease) => lease.leaseId),
				[secondLease],
				"a settled member releases its own lease, never its running sibling's",
			);
		} finally {
			await f.stop();
		}
	});

	it("a fleet's next step admitted before the last step's release lands keeps its own lease through a heartbeat", async (context) => {
		const beat = captureCapacityHeartbeat(context);
		const f = await fixture();
		try {
			const build = await f.contract.dispatch({ ...f.request, lineage });
			const buildLease = storedLeases()[0]?.leaseId;
			f.workers[0]?.finish();
			await build.finalPromise;
			// The build's durable release is still in flight when the review is admitted.
			const review = await f.contract.dispatch({ ...f.request, lineage });
			await f.contract.assignments?.flushWrites?.();
			const [reviewLease] = storedLeases();
			strictEqual(reviewLease?.assignmentId, review.runId);
			ok(reviewLease.leaseId !== buildLease);
			beat();
			f.workers[1]?.finish();
			strictEqual((await review.finalPromise).outcome, "succeeded", "the review is never stopped as capacity lost");
		} finally {
			await f.stop();
		}
	});

	it("a member's retry after backoff renews the member's lease instead of taking a second slot", async (context) => {
		const timers = holdRetries(context);
		const f = await fixture(1);
		const retryStarted = deferred<string>();
		const completed = new Map<string, ReturnType<typeof deferred<void>>>();
		const completion = (runId: string) => {
			const entry = completed.get(runId) ?? deferred<void>();
			completed.set(runId, entry);
			return entry;
		};
		f.ctx.bus.subscribe("run.progressed", (event) => {
			if (isProgressEvent(event.event) && event.event.type === "attempt_start" && typeof event.event.runId === "string")
				retryStarted.resolve(event.event.runId);
		});
		f.ctx.bus.subscribe("run.completed", (event) => completion(event.runId).resolve());
		try {
			const first = await f.contract.dispatch({ ...f.request, lineage });
			const [held] = storedLeases();
			strictEqual(held?.assignmentId, first.runId);
			f.workers[0]?.finish({ exitCode: 1, signal: null, stderrTail: "HTTP 503 Service Unavailable" });
			const failed = await first.finalPromise;
			strictEqual(failed.outcome, "failed");
			deepStrictEqual(storedLeases(), [held], "the member keeps its slot through the backoff");
			timers.runNext();
			const retryId = await retryStarted.promise;
			deepStrictEqual(
				storedLeases().map((lease) => [lease.leaseId, lease.assignmentId]),
				[[held.leaseId, first.runId]],
			);
			strictEqual(capacityLeaseUsage().global, 1);
			f.workers[1]?.finish();
			await completion(retryId).promise;
			await f.contract.assignments?.flushWrites?.();
			strictEqual(capacityLeaseUsage().global, 0);
		} finally {
			await f.stop();
		}
	});

	it("aborting a fleet member in retry backoff or ending its chain releases its capacity lease", async (context) => {
		const timers = holdRetries(context);
		const f = await fixture(1);
		try {
			const resolution = f.contract.preview?.(f.request);
			const reservations = f.contract.reservations;
			ok(resolution);
			ok(reservations);
			const reservation = reservations.prepare({
				topology: "parallel",
				tasks: ["first", "second"].map((memberId) => ({ memberId, wave: 0, resolution })),
			});
			const first = await f.contract.dispatch({
				...f.request,
				lineage,
				reservation: { ownerId: reservation.ownerId, memberId: "first" },
			});
			const second = await f.contract.dispatch({
				...f.request,
				lineage,
				reservation: { ownerId: reservation.ownerId, memberId: "second" },
			});
			f.workers[0]?.finish({ exitCode: 1, signal: null, stderrTail: "HTTP 503 Service Unavailable" });
			await first.finalPromise;
			f.workers[1]?.finish({ exitCode: 1, signal: null, stderrTail: "HTTP 503 Service Unavailable" });
			await second.finalPromise;
			strictEqual(timers.callbacks.size, 2);
			strictEqual(capacityLeaseUsage().global, 2);

			// Aborting a fleet member while its retry waits in backoff releases only its lease.
			f.contract.abort(first.runId);
			await f.contract.assignments?.flushWrites?.();
			deepStrictEqual(
				storedLeases().map((lease) => lease.assignmentId),
				[second.runId],
				"aborting first in backoff releases its lease while second keeps its own",
			);
			strictEqual(capacityLeaseUsage().global, 1);

			// Releasing the plan reservation while second's retry waits ends its chain; when the timer fires, its lease frees.
			reservations.release(reservation.ownerId);
			timers.runNext();
			await f.contract.assignments?.flushWrites?.();
			deepStrictEqual(storedLeases(), [], "ended retry chain releases its lease when its timer fires");
			strictEqual(capacityLeaseUsage().global, 0);
		} finally {
			await f.stop();
		}
	});

	it("a member whose first launch fails releases its own lease", async () => {
		const f = await fixture(0, (_worker, count) => {
			if (count === 1) throw new Error("fixture spawn refused");
		});
		try {
			await rejects(f.contract.dispatch({ ...f.request, lineage }), /fixture spawn refused/u);
			strictEqual(capacityLeaseUsage().global, 0);
		} finally {
			await f.stop();
		}
	});

	it("aborting a fleet member that waits for capacity cancels its own admission request", async () => {
		const f = await fixture(0, undefined, (settings) => {
			settings.fleet.concurrency = 1;
		});
		try {
			await f.contract.dispatch({ ...f.request, lineage });
			let settled = false;
			const queued = f.contract.dispatch({ ...f.request, lineage, runIdHint: "queued-member" });
			const outcome = queued.then(
				() => "admitted",
				(error: unknown) => error,
			);
			void outcome.finally(() => {
				settled = true;
			});
			// The sibling holds the only slot, so the member cannot be admitted; abort until it reaches the queue.
			while (!settled) {
				f.contract.abort("queued-member");
				await setImmediate();
			}
			ok((await outcome) instanceof AdmissionCanceledError);
			strictEqual(capacityLeaseUsage().global, 1);
			strictEqual(f.workers.length, 1, "the canceled member never launched");
		} finally {
			await f.stop();
		}
	});

	it("withheld merge card keeps a fleet member's lease while a sibling fleet member is queued for capacity", async () => {
		const repo = join(scratch.dir, "merge-card-repo");
		mkdirSync(repo, { recursive: true });
		writeFileSync(join(repo, "a.test.ts"), 'test("keeps behavior", () => {});\n');
		const git = (...args: string[]) => {
			execFileSync("git", args, { cwd: repo, stdio: "pipe" });
		};
		git("init", "-q", "-b", "main");
		git("config", "user.email", "t@local");
		git("config", "user.name", "t");
		git("add", ".");
		git("commit", "-q", "-m", "init");
		const worktree = await createTaskWorktree(repo, "member-withheld");
		const cardOpened = deferred<void>();
		const cardAnswer = deferred<void>();
		const f = await fixture(
			0,
			undefined,
			(settings) => {
				settings.fleet.concurrency = 1;
			},
			{
				operatorAsk: {
					available: () => true,
					ask: async () => {
						cardOpened.resolve();
						await cardAnswer.promise;
						return { answers: [{ question: "q", answer: "Keep branch", options: ["Keep branch"] }] };
					},
				},
			},
		);
		try {
			const first = await f.contract.dispatch({
				agentId: "coder",
				executionRole: "builder",
				task: "Update a.test.ts.",
				cwd: repo,
				requestOrigin: "internal",
				taskWorktree: worktree,
				worktree: true,
				apply: "merge",
				resultContractOverride: { kind: "provenance-report" },
				lineage,
			});
			writeFileSync(join(worktree.path, "a.test.ts"), "// updated\n");
			// Queue a sibling fleet member behind the only slot before first finishes into a withheld merge card.
			let siblingAdmitted = false;
			const secondPromise = f.contract.dispatch({ ...f.request, cwd: repo, lineage }).then((handle) => {
				siblingAdmitted = true;
				return handle;
			});
			void secondPromise.catch(() => {});
			await setImmediate();
			f.workers[0]?.finish();
			await cardOpened.promise;
			await new Promise((resolve) => setTimeout(resolve, 40));
			strictEqual(
				siblingAdmitted,
				false,
				"the queued fleet sibling must not be admitted while the withheld merge card is open",
			);
			deepStrictEqual(
				storedLeases().map((lease) => lease.assignmentId),
				[first.runId],
			);
			cardAnswer.resolve();
			await first.finalPromise;
			const second = await secondPromise;
			strictEqual(siblingAdmitted, true);
			f.workers[1]?.finish();
			await second.finalPromise;
		} finally {
			cardAnswer.resolve();
			await f.stop();
		}
	});

	it("a lost member lease stops that member alone", async (context) => {
		const beat = captureCapacityHeartbeat(context);
		const f = await fixture();
		try {
			const first = await f.contract.dispatch({ ...f.request, lineage });
			await f.contract.dispatch({ ...f.request, lineage });
			const lost = storedLeases().find((lease) => lease.assignmentId === first.runId);
			ok(lost);
			releaseCapacityLease(lost.leaseId);
			beat();
			const receipt = await first.finalPromise;
			strictEqual(receipt.outcome, "canceled");
			match(receipt.outcomeDetail ?? "", /capacity lost/u);
			deepStrictEqual(
				f.workers.map((worker) => worker.aborts()),
				[1, 0],
			);
		} finally {
			await f.stop();
		}
	});
	it("cancellation during retry startup reaches the handle that arrives afterward", async (context) => {
		const timers = holdRetries(context);
		let abort: () => void = () => {};
		const f = await fixture(1, (_worker, count) => {
			if (count === 3) abort();
		});
		const scheduled = deferred<void>();
		f.ctx.bus.subscribe("run.progressed", (event) => {
			if (isProgressEvent(event.event) && event.event.type === "retry_scheduled") scheduled.resolve();
		});
		try {
			const first = await f.contract.dispatch(f.request);
			const second = await f.contract.dispatch(f.request);
			abort = () => f.contract.abort(first.runId);
			f.workers[0]?.finish({ exitCode: 1, signal: null, stderrTail: "HTTP 503 Service Unavailable" });
			await scheduled.promise;
			timers.runNext();
			const receipt = await first.finalPromise;
			strictEqual(receipt.outcome, "canceled");
			deepStrictEqual(
				f.workers.map((worker) => worker.aborts()),
				[0, 0, 1],
			);
			f.workers[1]?.finish();
			strictEqual((await second.finalPromise).outcome, "succeeded");
		} finally {
			await f.stop();
		}
	});

	for (const channel of ["missing", "closed"] as const) {
		it(`refuses a member's ${channel} control channel and preserves explicit timeout attribution`, async () => {
			const f = await fixture(0, (worker, count) => {
				if (count !== 2) return;
				if (channel === "missing") delete worker.worker.send;
				else worker.worker.send = () => false;
			});
			try {
				const first = await f.contract.dispatch({ ...f.request, lineage });
				const second = await f.contract.dispatch({ ...f.request, lineage });
				throws(() => f.contract.steer(second.runId, "guidance"), /no input channel|no longer accepts input/u);
				throws(
					() => f.contract.resolveWorkerPermission(second.runId, "permission", "approve"),
					/no input channel|no longer accepts input/u,
				);
				strictEqual(f.workers[0]?.messages.length, 0);
				f.contract.abort(second.runId, { cause: "timeout", detail: "explicit member deadline" });
				const receipt = await second.finalPromise;
				// A deadline is a bound, not an operator action (DESIGN 4.5, M8).
				strictEqual(receipt.outcome, "timed_out");
				match(receipt.outcomeDetail ?? "", /explicit member deadline/u);
				match(receipt.outcomeDetail ?? "", /worker process signal: SIGTERM/u);
				strictEqual(f.workers[0]?.aborts(), 0);
				f.workers[0]?.finish();
				await first.finalPromise;
				throws(() => f.contract.steer("unknown-run", "missing"), /not active/u);
				throws(() => f.contract.resolveWorkerPermission("unknown-run", "p", "deny"), /not active/u);
			} finally {
				await f.stop();
			}
		});
	}

	for (const parentKnown of [false, true]) {
		it(`independent repair members reject stale controls with ${parentKnown ? "a known different member" : "the fleet root"} as parent`, async () => {
			const f = await fixture();
			try {
				const resolution = f.contract.preview?.(f.request);
				const reservations = f.contract.reservations;
				ok(resolution);
				ok(reservations);
				const reservation = reservations.prepare({
					topology: "parallel",
					tasks: ["repair-a", "repair-b"].map((memberId) => ({ memberId, wave: 0, resolution })),
				});
				const a = await f.contract.dispatch({
					...f.request,
					lineage: { ...lineage, attempt: 1 },
					reservation: { ownerId: reservation.ownerId, memberId: "repair-a" },
				});
				const b = await f.contract.dispatch({
					...f.request,
					lineage: { ...lineage, parentRunId: parentKnown ? a.runId : lineage.parentRunId, attempt: parentKnown ? 2 : 1 },
					reservation: { ownerId: reservation.ownerId, memberId: "repair-b" },
				});
				f.contract.steer(b.runId, "exact B");
				f.workers[0]?.finish();
				const aReceipt = await a.finalPromise;
				throws(() => f.contract.steer(a.runId, "stale A"), /not active/u);
				throws(() => f.contract.resolveWorkerPermission(a.runId, "stale A", "approve"), /not active/u);
				f.contract.abort(a.runId);
				deepStrictEqual(
					f.workers.map((w) => w.aborts()),
					[0, 0],
				);
				f.workers[1]?.finish();
				const bReceipt = await b.finalPromise;
				deepStrictEqual([aReceipt.outcome, bReceipt.outcome], ["succeeded", "succeeded"]);
				for (const receipt of [aReceipt, bReceipt]) {
					const envelope = f.contract.getRun(receipt.runId);
					ok(envelope);
				}
			} finally {
				await f.stop();
			}
		});
	}

	it("static loop repairs consume their held reservation members at full reserved capacity", async () => {
		const f = await fixture(0, undefined, (settings) => {
			settings.fleet.concurrency = 2;
		});
		try {
			const resolution = f.contract.preview?.(f.request);
			const reservations = f.contract.reservations;
			ok(resolution);
			ok(reservations);
			const reservation = reservations.prepare({
				topology: "parallel",
				tasks: ["repair-a", "repair-b"].map((memberId) => ({ memberId, wave: 0, resolution })),
			});
			const repairReq = (memberId: string): DispatchRequest => ({
				...f.request,
				lineage: { ...lineage, attempt: 1 },
				reservation: { ownerId: reservation.ownerId, memberId },
				assignmentDeadlineAt: Date.now() + 500,
			});
			const a = await f.contract.dispatch(repairReq("repair-a"));
			const b = await f.contract.dispatch(repairReq("repair-b"));
			deepStrictEqual(
				storedLeases().map((lease) => [lease.assignmentId, lease.reservationMemberId]),
				[
					[a.runId, "repair-a"],
					[b.runId, "repair-b"],
				],
			);
			strictEqual(capacityLeaseUsage().global, 2);
			deepStrictEqual(
				getDispatchReservation(reservation.ownerId)?.members.map((entry) => entry.status),
				["consumed", "consumed"],
			);
			f.workers[0]?.finish();
			f.workers[1]?.finish();
			await Promise.all([a.finalPromise, b.finalPromise]);
			await f.contract.assignments?.flushWrites?.();
			strictEqual(capacityLeaseUsage().global, 0);
		} finally {
			await f.stop();
		}
	});

	it("canceling one repair's queued retry preserves its sibling's continuation", async (context) => {
		const timers = holdRetries(context);
		const f = await fixture(2);
		try {
			const resolution = f.contract.preview?.(f.request);
			const reservations = f.contract.reservations;
			ok(resolution);
			ok(reservations);
			const reservation = reservations.prepare({
				topology: "parallel",
				tasks: ["repair-a", "repair-b"].map((memberId) => ({ memberId, wave: 0, resolution })),
			});
			const handles = [];
			for (const memberId of ["repair-a", "repair-b"])
				handles.push(
					await f.contract.dispatch({
						...f.request,
						lineage: { ...lineage, attempt: 2 },
						reservation: { ownerId: reservation.ownerId, memberId },
					}),
				);
			for (const [i, handle] of handles.entries()) {
				f.workers[i]?.finish({ exitCode: 1, signal: null, stderrTail: "HTTP 503 Service Unavailable" });
				await handle.finalPromise;
			}
			const a = handles[0];
			const b = handles[1];
			ok(a);
			ok(b);
			strictEqual(timers.callbacks.size, 2);
			f.contract.abort(a.runId);
			deepStrictEqual(
				f.contract.snapshot().retrying.map((r) => r.runId),
				[b.runId],
			);
			const drainMember = f.contract.drainMember;
			ok(drainMember);
			await drainMember(a.runId);
			strictEqual(timers.callbacks.size, 1);
			const started = deferred<string>();
			f.ctx.bus.subscribe("run.progressed", (event) => {
				if (isProgressEvent(event.event) && event.event.type === "attempt_start") {
					ok(typeof event.event.runId === "string");
					started.resolve(event.event.runId);
				}
			});
			timers.runNext();
			strictEqual(f.contract.getRun(await started.promise)?.lineage?.attempt, 3);
			f.contract.steer(b.runId, "own genuine retry");
			f.contract.abort(b.runId);
			await drainMember(b.runId);
			deepStrictEqual(
				f.workers.map((w) => w.aborts()),
				[0, 0, 1],
			);
			strictEqual((await a.finalPromise).outcome, "failed");
			strictEqual((await b.finalPromise).outcome, "failed");
		} finally {
			await f.stop();
		}
	});

	it("production fleet settles on a successful retry, runs its dependent planner and counts attempts and proposals", async (context) => {
		const timers = holdRetries(context);
		const workspaceRoot = join(scratch.dir, "workspace");
		// Dynamic tasks declare a write boundary, so #231's dependent must run
		// in an isolated repository where that boundary can be verified.
		const initialized = await runCommandVector("git", ["init", "--quiet", workspaceRoot], {
			cwd: scratch.dir,
			workspaceRoot: scratch.dir,
		});
		strictEqual(initialized.exitCode, 0);
		const f = await fixture(1, (worker, count) => {
			worker.worker.events = (async function* () {
				const outcome = await worker.worker.promise;
				if (outcome.exitCode === 0) for (const event of observedReadEvents()) yield event;
				// A verifier's claimed check must be one it ran (executed-checks).
				if (outcome.exitCode === 0 && count !== 4) for (const event of observedCheckEvents()) yield event;
				yield {
					type: "message_end",
					message: {
						role: "assistant",
						stopReason: outcome.exitCode === 0 ? "stop" : "error",
						usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, cost: { total: count } },
						content: JSON.stringify(
							count === 4
								? {
										tasks: [{ id: "inspect", agent: "verifier", description: "Inspect evidence.", depends_on: [], writes: [] }],
									}
								: {
										verdict: "pass",
										checks: [{ name: "npm test", passed: true, evidence: "Controlled worker completed." }],
									},
						),
					},
				};
			})();
			worker.finish(
				count === 1
					? { exitCode: 1, signal: null, stderrTail: "HTTP 503 Service Unavailable" }
					: { exitCode: 0, signal: null },
			);
		});
		f.ctx.bus.subscribe("run.progressed", (event) => {
			if (isProgressEvent(event.event) && event.event.type === "retry_scheduled") timers.runNext();
		});
		const plan = compileExecutionPlan({
			topology: "sequential",
			rootTask: "retry and proposal costs",
			maxWorkers: 1,
			onFailure: "stop",
			steps: ["first", "planner"].map((id) => ({
				kind: "agent",
				id,
				dependencies: id === "first" ? [] : ["first"],
				agentId: "verifier",
				executionRole: "explorer",
				scope: "readonly",
				expectedResultContract: "verifier-report",
				requestedAuthority: "verification",
				approvedAuthority: "verification",
				task: id,
				...(id === "planner" ? { plan: { roster: ["verifier"], maxTasks: 1, proposals: true } } : {}),
			})),
		});
		try {
			const agents = f.ctx.getContract("agents");
			ok(agents);
			const outcome = await executeFleetRun({
				plan,
				dispatch: f.contract,
				agents,
				playbookName: "member-retry",
				commands: null,
				workspaceRoot,
				fleetRootId: "fleet-retry-success",
				attributionEnabled: false,
			});
			strictEqual(outcome.result.results.get("first")?.succeeded, true);
			strictEqual(outcome.result.results.get("planner")?.succeeded, true);
			strictEqual(outcome.cleanRun, true);
			deepStrictEqual(outcome.result.skipped, []);
			strictEqual(f.workers.length, 5);
			deepStrictEqual(
				outcome.receipts.map((receipt) => receipt.outcome),
				["failed", "succeeded", "succeeded", "succeeded", "succeeded"],
			);
			strictEqual(new Set(outcome.receipts.map((receipt) => receipt.runId)).size, 5);
			strictEqual(outcome.result.results.get("first")?.terminalRunId, outcome.receipts[1]?.runId);
			strictEqual(outcome.result.results.get("planner")?.terminalRunId, outcome.receipts[3]?.runId);
			// Every receipt is one contribution; these stub workers send no call telemetry, so each run's cost is unknown
			// and the fleet total stays a lower bound instead of a sum that took them for zero (#434).
			const { usd } = outcome.totalCost;
			strictEqual(usd.coverage.measured + usd.coverage.estimated + usd.unknownCount, 5);
			for (const receipt of outcome.receipts) {
				const envelope = f.contract.getRun(receipt.runId);
				ok(envelope);
			}
			// The root's verdict is its collective's close; the failed first attempt, its retry and the planner ended on it.
			const root = foldLedger(readLedgerSource(normalizeLedgerId(outcome.rootId)).entries).collectives.find(
				(view) => view.policy.root === outcome.rootId,
			);
			strictEqual(root?.close?.outcome, "succeeded");
			deepStrictEqual(
				root?.attempts.map((attempt) => [attempt.end?.run, attempt.end?.outcome]),
				[
					[outcome.receipts[0]?.runId, "failed"],
					[outcome.receipts[1]?.runId, "succeeded"],
					[outcome.receipts[3]?.runId, "succeeded"],
				],
			);
		} finally {
			await f.stop();
		}
	});

	it("fleet proposals overlap within admitted capacity and retain roster order after failure", {
		timeout: 10_000,
	}, async () => {
		const started = Array.from({ length: 6 }, () => deferred<void>());
		const proposalResults = new Map<string, SpawnedWorkerResult & { output: string }>([
			["verifier", { exitCode: 0, signal: null, output: "proposal-1" }],
			["architect", { exitCode: 0, signal: null, output: "proposal-2" }],
			["tester", { exitCode: 1, signal: null, output: "" }],
		]);
		const finish: Array<() => void> = [];
		const f = await fixture(0, (worker, count, spec) => {
			const result = proposalResults.get(spec.agentId);
			ok(result);
			worker.worker.events = (async function* () {
				const outcome = await worker.worker.promise;
				if (outcome.exitCode === 0) for (const event of observedReadEvents()) yield event;
				if (outcome.exitCode === 0)
					yield {
						type: "message_end",
						message: { role: "assistant", stopReason: "stop", content: result.output },
					};
			})();
			finish[count - 1] = () => worker.finish(result);
			started[count - 1]?.resolve();
			if (spec.resultContract?.kind === "delegation-plan") worker.finish({ exitCode: 1, signal: null });
		});
		const scheduling = f.ctx.getContract("scheduling");
		ok(scheduling);
		scheduling.maxWorkers = () => 2;
		const roster = ["verifier", "architect", "tester"];
		const plan = compileExecutionPlan({
			topology: "fleet",
			rootTask: "proposal order",
			maxWorkers: 4,
			onFailure: "stop",
			steps: [
				{
					kind: "agent",
					id: "planner",
					agentId: "verifier",
					executionRole: "explorer",
					scope: "readonly",
					expectedResultContract: "delegation-plan",
					requestedAuthority: "verification",
					approvedAuthority: "verification",
					dependencies: [],
					task: "Plan from proposals.",
					plan: { roster, maxTasks: 1, proposals: true },
				},
			],
		});
		let briefing: string | undefined;
		let ownerId: string | undefined;
		const dispatch = {
			...f.contract,
			async dispatch(...args: Parameters<typeof f.contract.dispatch>) {
				const [request] = args;
				ownerId ??= request.reservation?.ownerId;
				if (request.resultContractOverride?.kind === "delegation-plan") briefing = request.briefing;
				return f.contract.dispatch(...args);
			},
		};
		try {
			const agents = f.ctx.getContract("agents");
			ok(agents);
			const pending = executeFleetRun({
				plan,
				dispatch,
				agents,
				playbookName: "proposals",
				commands: null,
				workspaceRoot: scratch.dir,
				fleetRootId: "fleet-proposals",
				attributionEnabled: false,
			});
			await started[1]?.promise;
			await setImmediate();
			strictEqual(f.workers.length, 2, "two proposals run before either settles; the third waits for capacity");
			strictEqual(capacityLeaseUsage().global, 2, "each active proposal owns a capacity lease");
			ok(ownerId);
			strictEqual(getDispatchReservation(ownerId)?.members.length, 4, "proposals and planner share the reservation");
			finish[1]?.();
			await started[2]?.promise;
			strictEqual(f.workers.length, 3, "the freed slot starts the third proposal while the first still runs");
			finish[2]?.();
			finish[0]?.();
			const outcome = await pending;
			strictEqual(
				briefing,
				"PROPOSAL verifier\nproposal-1\n\nPROPOSAL architect\nproposal-2\n\nPROPOSAL tester\n[proposal failed]",
			);
			deepStrictEqual(
				outcome.receipts.slice(0, 3).map((receipt) => receipt.agentId),
				roster,
			);
			for (const receipt of outcome.receipts.slice(0, 3)) {
				deepStrictEqual(receipt.lineage, {
					parentRunId: "fleet-proposals",
					rootRunId: "fleet-proposals",
					attempt: 0,
					depth: 1,
				});
				const envelope = f.contract.getRun(receipt.runId);
				ok(envelope);
			}
			strictEqual(getDispatchReservation(ownerId)?.status, "released");
			await f.contract.assignments?.flushWrites?.();
			await setImmediate();
			strictEqual(capacityLeaseUsage().global, 0);
			const controller = new AbortController();
			const canceled = executeFleetRun({
				plan,
				dispatch,
				agents,
				playbookName: "proposals",
				commands: null,
				workspaceRoot: scratch.dir,
				fleetRootId: "fleet-proposals-cancel",
				attributionEnabled: false,
				signal: controller.signal,
			});
			const canceledResult = rejects(canceled);
			await started[5]?.promise;
			controller.abort();
			await canceledResult;
			deepStrictEqual(
				f.workers.slice(4).map((worker) => worker.aborts()),
				[1, 1],
			);
			strictEqual(f.workers.length, 6, "cancellation prevents the queued proposal and planner from launching");
			await f.contract.assignments?.flushWrites?.();
			await setImmediate();
			strictEqual(capacityLeaseUsage().global, 0);
		} finally {
			await f.stop();
		}
	});

	for (const phase of ["queued", "admitting", "running"] as const) {
		it(`production fleet stops on an exhausted sibling and drains its member's ${phase} retry before reservation and ledger release`, async (context) => {
			const timers = holdRetries(context);
			const initial = deferred<void>();
			const canceledPeer = deferred<void>();
			const canceledRetry = deferred<void>();
			const retryStarted = deferred<void>();
			const deliverFirst = deferred<void>();
			const cancellations: string[] = [];
			// Concurrent members spawn in no promised order, so each case finds its
			// member's worker by task: attempts[0] is the first try, attempts[1] the retry.
			const attempts = new Map<string, ReturnType<typeof controlledWorker>[]>();
			const workerOf = (task: string, attempt = 0) => attempts.get(task)?.[attempt];
			const f = await fixture(1, (worker, count, spec) => {
				const tries = attempts.get(spec.task) ?? [];
				tries.push(worker);
				attempts.set(spec.task, tries);
				if (count === 3) initial.resolve();
				const role = tries.length > 1 ? "retry" : spec.task === "second" ? "peer" : null;
				if (role !== null)
					worker.worker.abort = () => {
						cancellations.push(role);
						if (role === "peer") canceledPeer.resolve();
						else canceledRetry.resolve();
					};
			});
			let ownerId: string | undefined;
			let ledgerId: string | undefined;
			const handles: Awaited<ReturnType<typeof f.contract.dispatch>>[] = [];
			// Members launch concurrently, so a handle's index in arrival order
			// names no particular member; each case reads its member's own handle.
			const handleOf = {
				first: deferred<Awaited<ReturnType<typeof f.contract.dispatch>>>(),
				second: deferred<Awaited<ReturnType<typeof f.contract.dispatch>>>(),
			};
			const reservations = f.contract.reservations;
			ok(reservations);
			f.ctx.bus.subscribe("run.progressed", (event) => {
				if (!isProgressEvent(event.event)) return;
				if (event.event.type === "retry_scheduled" && phase === "admitting") {
					timers.runNext();
					workerOf("exhausted")?.finish({ exitCode: 1, signal: null, stderrTail: "[worker] fatal: WorkerSpec invalid" });
				}
				if (event.event.type === "attempt_start") retryStarted.resolve();
			});
			let returned = false;
			let released = false;
			const dispatch = {
				...f.contract,
				reservations: {
					...reservations,
					release(id: string) {
						strictEqual(f.contract.snapshot().running.length, 0);
						strictEqual(f.contract.snapshot().retrying.length, 0);
						ok(ledgerId);
						strictEqual(ledgerClose(ledgerId), undefined);
						released = true;
						return reservations.release(id);
					},
				},
				async dispatch(request: DispatchRequest) {
					ownerId ??= request.reservation?.ownerId;
					ledgerId ??= request.ledger?.id;
					const handle = await f.contract.dispatch(request);
					handles.push(handle);
					if (request.task === "first" || request.task === "second") handleOf[request.task].resolve(handle);
					if (request.task === "first" && phase === "running") await deliverFirst.promise;
					return handle;
				},
			};
			const plan = compileExecutionPlan({
				topology: "parallel",
				rootTask: "retry ownership",
				maxWorkers: 3,
				onFailure: "stop",
				steps: ["first", "second", "exhausted"].map((id) => ({
					kind: "agent",
					id,
					dependencies: [],
					agentId: "verifier",
					executionRole: "explorer",
					scope: "readonly",
					expectedResultContract: "verifier-report",
					requestedAuthority: "verification",
					approvedAuthority: "verification",
					task: id,
				})),
			});
			try {
				const agents = f.ctx.getContract("agents");
				ok(agents);
				const pending = executeFleetRun({
					plan,
					dispatch,
					agents,
					playbookName: "member-drain",
					commands: null,
					workspaceRoot: scratch.dir,
					fleetRootId: `fleet-${phase}`,
					attributionEnabled: false,
				});
				void pending.then(
					() => {
						returned = true;
					},
					() => {
						returned = true;
					},
				);
				await initial.promise;
				workerOf("first")?.finish({ exitCode: 1, signal: null, stderrTail: "HTTP 503 Service Unavailable" });
				if (phase !== "admitting") {
					const first = await handleOf.first.promise;
					ok(first);
					await first.finalPromise;
					strictEqual(cancellations.length, 0);
					if (phase === "running") {
						timers.runNext();
						await retryStarted.promise;
						deliverFirst.resolve();
					}
					workerOf("exhausted")?.finish({ exitCode: 1, signal: null, stderrTail: "[worker] fatal: WorkerSpec invalid" });
				}
				await canceledPeer.promise;
				if (phase !== "queued") await canceledRetry.promise;
				strictEqual(timers.callbacks.size, 0);
				ok(ownerId);
				ok(ledgerId);
				strictEqual(getDispatchReservation(ownerId)?.status, "active");
				strictEqual(ledgerClose(ledgerId), undefined);
				strictEqual(returned, false);
				strictEqual(released, false);
				workerOf("second")?.finish({ exitCode: null, signal: "SIGTERM" });
				if (phase !== "queued") {
					// The peer's terminal is insufficient while the continuation is owned.
					const peer = await handleOf.second.promise;
					ok(peer);
					await peer.finalPromise;
					strictEqual(released, false);
					workerOf("first", 1)?.finish({ exitCode: null, signal: "SIGTERM" });
				}
				const outcome = await pending;
				strictEqual(outcome.cleanRun, false);
				strictEqual(released, true);
				strictEqual(getDispatchReservation(ownerId)?.status, "released");
				ok(ledgerClose(ledgerId));
				deepStrictEqual(cancellations.sort(), phase === "queued" ? ["peer"] : ["peer", "retry"]);
				const first = await handleOf.first.promise;
				ok(first);
				const receipt = await first.finalPromise;
				strictEqual(receipt.outcome, "failed");
				const envelope = f.contract.getRun(receipt.runId);
				ok(envelope);
			} finally {
				deliverFirst.resolve();
				await f.stop();
			}
		});
	}

	it("fails a pinned dispatch at once when its node does not read the spec version", async (context) => {
		const timers = holdRetries(context);
		const f = await fixture(2);
		const scheduled = deferred<"retry">();
		f.ctx.bus.subscribe("run.progressed", (event) => {
			if (isProgressEvent(event.event) && event.event.type === "retry_scheduled") scheduled.resolve("retry");
		});
		try {
			const handle = await f.contract.dispatch({ ...f.request, failover: "none" });
			// The refusal a released 0.6.2 worker writes for a version 9 spec.
			f.workers[0]?.finish({
				exitCode: 1,
				signal: null,
				stderrTail:
					"[worker] fatal: WorkerSpec version 9 is unsupported (expected version 8). Re-dispatch the request to generate a valid attested, budget-bearing worker specification.",
			});
			const settled = await Promise.race([handle.finalPromise, scheduled.promise]);
			ok(settled !== "retry", "a pinned node that cannot read the spec must not be retried");
			strictEqual(settled.outcome, "failed");
			strictEqual(timers.callbacks.size, 0);
			strictEqual(f.workers.length, 1);
			match(settled.outcomeDetail ?? "", /WorkerSpec version 9 is not one this worker reads .*different PanCode builds/u);
			ok(!(settled.outcomeDetail ?? "").includes("Re-dispatch"));
		} finally {
			await f.stop();
		}
	});

	it("keeps steer directive sequences strictly monotonic after a failed worker write and ignores duplicate sequence records", async () => {
		let sendCalls = 0;
		const f = await fixture(0, (worker) => {
			const originalSend = worker.worker.send;
			worker.worker.send = (message) => {
				sendCalls += 1;
				if (sendCalls === 1) return false;
				return originalSend?.(message) ?? true;
			};
		});
		const opened = await openPeerCollective({
			ledger: "steer-seq-ledger",
			origin: "test",
			tasks: [{ title: "worker", brief: "steer sequence regression" }],
		});
		const task = opened.tasks[0];
		ok(task !== undefined);
		try {
			const handle = await f.contract.dispatch({
				...f.request,
				ledger: { id: opened.ledger, collective: opened.collective, task },
			});
			throws(() => f.contract.steer(handle.runId, "first steer fails write"), /no longer accepts input/u);
			f.contract.steer(handle.runId, "second steer succeeds");
			const directives =
				foldLedger(readLedgerSource(opened.ledger).entries).collectives.find((c) => c.id === opened.collective)
					?.directives ?? [];
			deepStrictEqual(
				directives.map((d) => ({ sequence: d.sequence, status: d.status })),
				[
					{ sequence: 1, status: "rejected" },
					{ sequence: 2, status: "recorded" },
				],
			);

			// Defense in depth: createDirectiveRecorder ignores a duplicate sequence even after rejection/ack.
			const recorded: unknown[] = [];
			let nextId = 0;
			const recorder = createDirectiveRecorder({
				ledger: {
					record(draft) {
						nextId += 1;
						recorded.push(draft.body);
						return { id: `e${nextId}` };
					},
				},
				collective: "c1",
				member: "m1",
			});
			recorder.record(1, "once");
			recorder.rejected(1, "write failed");
			recorder.record(1, "duplicate after rejection");
			strictEqual(recorded.length, 2);
		} finally {
			await f.stop();
			await closeCollective(opened.ledger, opened.collective);
		}
	});

	it("preserves FIFO spawn order across concurrent dispatches on different cwds under maxWorkers=1 (265c)", async () => {
		const repoA = join(scratch.dir, "order-repo-a");
		const dirB = join(scratch.dir, "order-dir-b");
		const dirC = join(scratch.dir, "order-dir-c");
		mkdirSync(repoA, { recursive: true });
		mkdirSync(dirB, { recursive: true });
		mkdirSync(dirC, { recursive: true });
		writeFileSync(join(repoA, "a.txt"), "a\n");
		for (const args of [
			["init", "-q", "-b", "main"],
			["config", "user.email", "t@local"],
			["config", "user.name", "t"],
			["add", "."],
			["commit", "-q", "-m", "init"],
		]) {
			execFileSync("git", args, { cwd: repoA, stdio: "pipe" });
		}
		const spawnOrder: string[] = [];
		const f = await fixture(
			0,
			(worker, _count, spec) => {
				spawnOrder.push(spec.task);
				void setImmediate().then(() => worker.finish());
			},
			(settings) => {
				settings.fleet.concurrency = 1;
			},
		);
		try {
			const handles = await Promise.all([
				f.contract.dispatch({
					...f.request,
					agentId: "coder",
					executionRole: "builder",
					task: "order-A",
					cwd: repoA,
					worktree: true,
					apply: "preserve",
				}),
				f.contract.dispatch({ ...f.request, task: "order-B", cwd: dirB }),
				f.contract.dispatch({ ...f.request, task: "order-C", cwd: dirC }),
			]);
			await Promise.all(handles.map((handle) => handle.finalPromise));
			deepStrictEqual(spawnOrder, ["order-A", "order-B", "order-C"]);

			// Aborting a middle waiter (B) while A is still in pre-admission must not let C overtake A (265c).
			spawnOrder.length = 0;
			const abortB = new AbortController();
			const pA2 = f.contract.dispatch({
				...f.request,
				agentId: "coder",
				executionRole: "builder",
				task: "order-A2",
				cwd: repoA,
				worktree: true,
				apply: "preserve",
			});
			const pB2 = f.contract.dispatch({ ...f.request, task: "order-B2", cwd: dirB }, undefined, {
				signal: abortB.signal,
			});
			const pC2 = f.contract.dispatch({ ...f.request, task: "order-C2", cwd: dirC });
			abortB.abort();
			await rejects(pB2, /cancel|abort/iu);
			const [hA2, hC2] = await Promise.all([pA2, pC2]);
			await Promise.all([hA2.finalPromise, hC2.finalPromise]);
			deepStrictEqual(spawnOrder, ["order-A2", "order-C2"]);
		} finally {
			await f.stop();
		}
	});
});
