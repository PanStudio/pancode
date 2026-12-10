// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import { availableParallelism } from "node:os";
import type { Worker } from "node:worker_threads";
import { startDomainWorker } from "../process-policy.js";
import { AppProblem } from "../services/problem.js";
import type { Call, Method, Methods, Ready, Reply, WorkerKind, WorkerSettings } from "./protocol.js";

/**
 * Reads adapters are synchronous and import root `src/**`, so a thread that is
 * inside one cannot serve anything else. One thread therefore made every read a
 * head-of-line queue: a 25-second interop walk blocked docs, traces and settings,
 * and a page that fans out six reads paid for them one after another. Lanes are
 * spawned on demand up to this bound, so the usual single-request path still owns
 * exactly one thread and only real concurrency pays for a second.
 */
const READ_LANES = Math.max(2, Math.min(4, availableParallelism() - 1));

/**
 * How long a call may sit in the queue before the server admits it will not get
 * to the work. Deliberately independent of the call's own deadline: the deadline
 * is a promise about the work, and charging a caller for the time another call
 * held the lane is what made a queued read return 503 on a budget that expired
 * before its adapter ever ran.
 */
const QUEUE_WAIT_MS = 30_000;
/** How long a background call yields before it queues as a request in its arrival place. */
const BACKGROUND_YIELD_MS = 2_000;

/** `ready` once the entry has evaluated and listens; only a ready lane is handed a call. */
type Lane = { worker: Worker; active: string | undefined; ready: boolean; coldSpawn: boolean };
type Pending = {
	call: Call;
	budgetMs: number;
	timer: NodeJS.Timeout;
	yieldTimer?: NodeJS.Timeout;
	/** The lane the call was posted to, so its budget is running; until then only the queue wait is. */
	lane: Lane | undefined;
	/** Yields to every other call and never warms a lane of its own, until it has waited `BACKGROUND_YIELD_MS`. */
	background: boolean;
	/** Foreground call queued before any lane was ready; reserved for co-booting lanes until they listen. */
	arrivedCold: boolean;
	expired: boolean;
	resolve: (result: Methods[Method]["result"]) => void;
	reject: (error: unknown) => void;
	progress?: (message: string) => void;
};
export class WorkerHost {
	private lanes: Lane[] = [];
	private pending = new Map<string, Pending>();
	private closed = false;
	private readonly limit: number;
	private settleReady!: (error?: Error) => void;
	private readonly firstReady = new Promise<void>((resolve, reject) => {
		this.settleReady = (error) => (error ? reject(error) : resolve());
	});
	constructor(
		private kind: WorkerKind,
		private settings: WorkerSettings = {},
		private env: NodeJS.ProcessEnv = process.env,
		private compiledDirectory?: URL,
	) {
		// Mutations stay strictly serial: one ops lane is the ordering guarantee.
		this.limit = kind === "reads" ? Math.max(1, settings.readLanes ?? READ_LANES) : 1;
		// Nobody need ask; a host that closes or loses its lanes before one listens must not report that unhandled.
		this.firstReady.catch(() => {});
		this.spawn(true);
	}
	/**
	 * Settles when the first lane has evaluated its entry and listens, and rejects
	 * if the host closes or every lane exits first. Calls never need this, since
	 * they queue for a booting lane; it lets a caller that budgets its own time
	 * separate a cold boot from the work it is timing.
	 */
	ready(): Promise<void> {
		return this.firstReady;
	}
	get threadId() {
		return this.lanes[0]?.worker.threadId;
	}
	get pendingCount() {
		return this.pending.size;
	}
	get laneCount() {
		return this.lanes.length;
	}
	call<M extends Method>(
		method: M,
		params: Methods[M]["params"],
		/**
		 * `background` is for a short read nobody is waiting on: it runs only on a lane no other call wants and
		 * never warms one, so it cannot cost a thread or delay a request (a host with no lane still starts one).
		 * Requests that keep every lane busy cannot starve it: after `BACKGROUND_YIELD_MS` it queues as one.
		 */
		options: { deadlineMs?: number; progress?: (message: string) => void; background?: boolean } = {},
	): Promise<Methods[M]["result"]> {
		if (this.closed || this.pending.size >= 64)
			return Promise.reject(new AppProblem("unavailable", "Domain worker queue is full or closed. Retry shortly."));
		const id = randomUUID();
		const defaultBudget =
			this.kind === "reads" ? (this.settings.fixture ? (this.settings.readDeadlineMs ?? 10_000) : 10_000) : 900_000;
		const budgetMs = options.deadlineMs ?? defaultBudget;
		return new Promise<Methods[M]["result"]>((resolve, reject) => {
			const entry: Pending = {
				call: { id, method, params, deadlineMs: Date.now() + budgetMs } as Call,
				budgetMs,
				// Queued calls are armed too, so a wedged lane cannot hold a request open
				// forever; the full budget is re-armed once the work starts.
				timer: this.arm(id, Math.max(budgetMs, QUEUE_WAIT_MS)),
				lane: undefined,
				background: options.background ?? false,
				arrivedCold: !(options.background ?? false) && !this.lanes.some((lane) => lane.ready),
				expired: false,
				resolve: (result) => resolve(result as Methods[M]["result"]),
				reject,
				...(options.progress ? { progress: options.progress } : {}),
			};
			if (options.background) {
				const yieldMs = this.settings.fixture
					? (this.settings.backgroundYieldMs ?? BACKGROUND_YIELD_MS)
					: BACKGROUND_YIELD_MS;
				entry.yieldTimer = setTimeout(() => {
					delete entry.yieldTimer;
					const pending = this.pending.get(id);
					if (!pending || pending.lane) return;
					pending.background = false;
					this.dispatch();
				}, yieldMs);
				entry.yieldTimer.unref();
			}
			this.pending.set(id, entry);
			this.dispatch();
		});
	}
	private arm(id: string, ms: number) {
		return setTimeout(
			() => {
				const pending = this.pending.get(id);
				if (!pending) return;
				clearTimeout(pending.yieldTimer);
				delete pending.yieldTimer;
				pending.expired = true;
				pending.reject(
					new AppProblem(
						"unavailable",
						pending.lane
							? "Domain call exceeded its deadline; synchronous work may still be completing."
							: "Domain call waited longer than its deadline for a ready worker.",
					),
				);
				// A call that never started occupies no thread, so its queue slot returns
				// immediately; one that did must wait for the thread to come back.
				if (!pending.lane) this.pending.delete(id);
			},
			Math.max(1, ms),
		);
	}
	private spawn(coldSpawn: boolean): Lane {
		const worker = startDomainWorker(this.kind, this.settings, this.env, this.compiledDirectory);
		const lane: Lane = { worker, active: undefined, ready: false, coldSpawn };
		this.lanes.push(lane);
		worker.on("message", (reply: Reply | Ready) => {
			if ("ready" in reply) {
				lane.ready = true;
				lane.coldSpawn = false;
				this.settleReady();
				this.dispatch();
				return;
			}
			const pending = this.pending.get(reply.id);
			if (!pending) return;
			if ("progress" in reply) {
				if (!pending.expired) pending.progress?.(reply.progress);
				return;
			}
			clearTimeout(pending.timer);
			clearTimeout(pending.yieldTimer);
			this.pending.delete(reply.id);
			lane.active = undefined;
			if (!pending.expired) {
				if (reply.ok) pending.resolve(reply.result);
				else
					pending.reject(
						new AppProblem(reply.problem.code, reply.problem.detail, reply.problem.status, reply.problem.instance),
					);
			}
			this.dispatch();
		});
		const fail = () => {
			const index = this.lanes.indexOf(lane);
			if (index < 0) return;
			this.lanes.splice(index, 1);
			if (!this.lanes.some((other) => other.ready))
				this.settleReady(new Error(`The ${this.kind} domain worker exited before it was ready.`));
			// Only the call this lane was executing is lost; still-queued calls keep
			// their place and are re-dispatched onto a fresh lane below. A lane that
			// exits before it listens takes the first waiting call with it, so a build
			// that cannot boot fails each caller after one boot instead of respawning
			// until the queue wait runs out.
			const pending = lane.active ? this.pending.get(lane.active) : lane.ready ? undefined : this.waiting()[0];
			lane.active = undefined;
			if (pending) {
				clearTimeout(pending.timer);
				clearTimeout(pending.yieldTimer);
				this.pending.delete(pending.call.id);
				if (!pending.expired)
					pending.reject(new AppProblem("unavailable", "Domain worker exited; retry to start a fresh worker."));
			}
			this.dispatch();
		};
		worker.on("error", (error) => {
			console.error(`[pancode:gui] ${this.kind} worker`, error);
			fail();
		});
		worker.on("exit", fail);
		return lane;
	}
	/**
	 * Hands waiting calls to ready idle lanes, foreground calls first, then warms
	 * lanes for the foreground calls still waiting. A call is never handed to a lane
	 * that is still booting: a thread takes hundreds of milliseconds to boot, so the
	 * lane that frees or listens first takes it, and only real concurrency pays for
	 * another thread.
	 */
	private dispatch() {
		if (this.closed) return;
		const hasReadyLane = this.lanes.some((lane) => lane.ready);
		const coldBooting = this.lanes.filter((lane) => lane.coldSpawn && !lane.ready).length;
		const waiting = this.waiting();
		let coldWaiting = waiting.filter((pending) => pending.arrivedCold).length;
		let foreground = 0,
			background = 0;
		for (const pending of waiting) {
			// When concurrent foreground calls trigger sibling cold boots before any lane listens,
			// hold one cold-arriving call per still-booting sibling lane so an earlier lane does not
			// drain the batch before the pool finishes warming. Once any lane is ready, new arrivals
			// never wait for a cold lane while a warm lane is idle.
			const heldForColdBoot = pending.arrivedCold && coldWaiting <= coldBooting;
			const lane = heldForColdBoot ? undefined : this.lanes.find((candidate) => candidate.ready && !candidate.active);
			if (lane) {
				if (pending.arrivedCold) coldWaiting--;
				this.start(lane, pending);
			} else if (pending.background) background++;
			else foreground++;
		}
		// A booting lane, or one a background call is borrowing, takes a waiting call without another thread.
		let coming = this.lanes.filter(
			(lane) => !lane.ready || (lane.active && this.pending.get(lane.active)?.background),
		).length;
		while (this.lanes.length < this.limit && (foreground > coming || (background > 0 && this.lanes.length === 0))) {
			this.spawn(!hasReadyLane);
			coming++;
		}
	}
	/** Calls no lane holds yet, foreground first, each kind in arrival order. */
	private waiting() {
		const waiting = [...this.pending.values()].filter((pending) => !pending.lane);
		return [...waiting.filter((pending) => !pending.background), ...waiting.filter((pending) => pending.background)];
	}
	/**
	 * Posts a call to a ready lane. The deadline an operator is promised is on the
	 * work, not on the wait or on a lane's startup, so it is re-based here: a cold
	 * lane spends seconds evaluating root `src/**` before it listens, and charging
	 * the first call for that answered 503 on a read that never ran (#434).
	 */
	private start(lane: Lane, pending: Pending) {
		lane.active = pending.call.id;
		pending.lane = lane;
		clearTimeout(pending.timer);
		clearTimeout(pending.yieldTimer);
		delete pending.yieldTimer;
		pending.call.deadlineMs = Date.now() + pending.budgetMs;
		pending.timer = this.arm(pending.call.id, pending.budgetMs);
		lane.worker.postMessage(pending.call);
	}
	async close() {
		this.closed = true;
		this.settleReady(new Error(`The ${this.kind} domain worker host closed before it was ready.`));
		for (const pending of this.pending.values()) {
			clearTimeout(pending.timer);
			clearTimeout(pending.yieldTimer);
			pending.reject(new AppProblem("unavailable", "Server is stopping."));
		}
		this.pending.clear();
		const lanes = this.lanes;
		this.lanes = [];
		await Promise.all(
			lanes.map(async (lane) => {
				// An unready lane has admitted no calls and owns no children to drain (#434).
				if (!lane.ready) {
					await lane.worker.terminate();
					return;
				}
				// Let worker-owned CLI children stop before terminating their parent thread.
				await new Promise<void>((resolve) => {
					const done = () => {
						clearTimeout(timer);
						lane.worker.off("message", reply);
						resolve();
					};
					const reply = (message: unknown) => {
						if (message && typeof message === "object" && "shutdown" in message) done();
					};
					const timer = setTimeout(done, 3000);
					lane.worker.on("message", reply);
					lane.worker.postMessage({ shutdown: true });
				});
				await lane.worker.terminate();
			}),
		);
	}
}
