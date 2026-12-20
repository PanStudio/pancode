// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The always-on observational memory guardian.
 *
 * The intervention middleware runs model steps at turn boundaries. Everything
 * else memory does in the background runs here, in the time between turns of an
 * attended session: the guardian is the one idle scheduler, and each kind of work
 * is a port it asks in priority order. It is a wake-driven loop, not a cadence:
 * it keeps running while there is useful work and the endpoint admits it. When
 * there is none it stops making model calls, and once all history is reviewed
 * only a slow ledger-stat discovery timer remains armed. A headless run has no
 * idle time and starts no guardian; its armed lesson work waits on disk for the
 * next attended process.
 *
 * Priorities, in order:
 *   1. Pending maintenance work (`maintenance`), such as replaying saved history candidates.
 *   2. Boundary steps a turn already owes (`live`): triggers that yielded to occupancy.
 *   3. Upkeep (`upkeep`): the lesson step over a completed task an evidence arm
 *      armed, the current session's then a closed one's; store hygiene, model
 *      free; then distillation proposals, a few calls per idle period.
 *   4. Repository history (`history`, `history-miner.ts`): strictly when idle
 *      (`!foreground`), sharing the runtime's routed client, budget and
 *      single-slot preemption so it never contends with active turns or
 *      interactive side roles (`memory.classify`, safety judge, triage).
 */

import { performance } from "node:perf_hooks";
import type { MemoryGuardianState } from "../../core/telemetry/session-vocabulary.js";
import type { MemoryGuardianHistoryTask } from "./history-miner.js";
import type { MemoryInterventionRegistration, MemoryStepLaunchOutcome } from "./intervention/types.js";

/** Lets a just-finished turn release its endpoint slot before the guardian looks. */
const WAKE_DEBOUNCE_MS = 1_500;
const CAPACITY_RETRY_MIN_MS = 2_000;
const CAPACITY_RETRY_MAX_MS = 30_000;

export interface MemoryGuardianDeps {
	/**
	 * Same wake/admission loop, before task maintenance and historical mining.
	 * `foreground` asks only for work that may run beside a streaming turn.
	 */
	maintenance?: {
		pendingWork(foreground: boolean): boolean;
		runIdleStep(foreground: boolean): Promise<MemoryStepLaunchOutcome>;
	};
	/**
	 * The lesson step and store upkeep (hygiene, then distillation), after live work and before history. `foreground`
	 * asks only for a closed session's lesson step, the one kind that may run beside a streaming turn.
	 */
	upkeep?: {
		pendingWork(foreground: boolean): boolean;
		runIdleStep(foreground: boolean): Promise<MemoryStepLaunchOutcome>;
	};
	/** Memory on and a dedicated or active chat route set. False parks the guardian in `off`. */
	enabled(): boolean;
	/** True while the visible turn is streaming. */
	isForegroundActive(): boolean;
	live: Pick<MemoryInterventionRegistration, "pendingWork" | "runIdleStep" | "stepInFlight">;
	/** Unified history miner sharing the runtime's routed client, budget and single-slot preemption. */
	history?: MemoryGuardianHistoryTask;
	onStateChange(state: MemoryGuardianState): void;
	/** Session and workspace the history source belongs to; a change retires in-flight history work. */
	scopeKey(): string;
	/**
	 * Do nothing until this process sees its first turn. An ACP host boots on the client's first session request and
	 * binds the session right after, so a review the boot wake started was cut off at 0 tokens, and a reopened session
	 * re-ran the review its last process lost at exit before anyone asked anything of it (ACP-6).
	 */
	awaitFirstTurn?: boolean;
	/**
	 * Whether a session is bound now. The TUI creates its session after the first prompt's turn start, and `/new` parks it
	 * until the next prompt; a review run meanwhile bills no session (C-20). Arming waits for a turn that finds one bound,
	 * and an unbound moment runs nothing. Unwired means always bound.
	 */
	sessionBound?(): boolean;
}

export interface MemoryGuardian {
	state(): MemoryGuardianState;
	/** A turn started or ended, a step settled, or settings changed. Cheap and synchronous. */
	wake(reason: "turn-start" | "turn-end" | "step-settled" | "settings" | "ready"): void;
	/** Retire in-flight work and results for a session, branch or repository change. */
	reset(): void;
	dispose(): void;
}

export function createMemoryGuardian(deps: MemoryGuardianDeps): MemoryGuardian {
	let generation = 0;
	let disposed = false;
	let running = false;
	let timer: NodeJS.Timeout | null = null;
	/**
	 * A wake arrived while a tick was running. The running tick may belong to a
	 * retired generation and return without scheduling anything, so the wake is
	 * kept here and replayed when it finishes instead of being lost.
	 */
	let wakePending = false;
	let current: MemoryGuardianState = "idle";
	// Monotonic: idle spans live inside one process and must not jump with the wall clock.
	let idleSinceMs = performance.now();
	let controller = new AbortController();
	let capacityRetryMs = CAPACITY_RETRY_MIN_MS;
	/** The model tier failed; stay parked until a turn or settings change says to look again. */
	let parkedUnavailable = false;
	/** The background budget refused a step; the next turn end or settings change decides again. */
	let parkedBudget = false;
	let armed = deps.awaitFirstTurn !== true;
	const bound = (): boolean => deps.sessionBound?.() !== false;

	const setState = (next: MemoryGuardianState): void => {
		if (next === current) return;
		current = next;
		try {
			deps.onStateChange(next);
		} catch {
			// Status publication never steers the guardian.
		}
	};
	const schedule = (delayMs: number): void => {
		if (disposed) return;
		if (timer !== null) clearTimeout(timer);
		timer = setTimeout(
			() => {
				timer = null;
				void tick();
			},
			Math.max(0, delayMs),
		);
		timer.unref?.();
	};
	const retire = (): void => {
		generation += 1;
		controller.abort();
		controller = new AbortController();
		if (timer !== null) clearTimeout(timer);
		timer = null;
		deps.history?.reset();
		parkedUnavailable = false;
		parkedBudget = false;
		capacityRetryMs = CAPACITY_RETRY_MIN_MS;
		idleSinceMs = performance.now();
	};

	async function tick(): Promise<void> {
		if (disposed) return;
		if (running) {
			wakePending = true;
			return;
		}
		running = true;
		wakePending = false;
		const stepGeneration = generation;
		let next: number | null = null;
		try {
			next = await step(stepGeneration);
		} catch {
			// A guardian failure is never the session's failure; look again on the next wake.
			if (stepGeneration === generation) setState("idle");
		} finally {
			running = false;
		}
		if (disposed) return;
		if (wakePending) {
			// A wake (reset, settings, turn end) landed during this tick; it wins
			// over whatever a possibly retired tick decided.
			wakePending = false;
			schedule(0);
		} else if (stepGeneration === generation && next !== null) schedule(next);
	}

	/** One unit of work. Returns the delay before the next look, or null to park until a wake. */
	async function step(stepGeneration: number): Promise<number | null> {
		if (!deps.enabled()) {
			setState("off");
			return null;
		}
		if (!bound()) {
			// The turn that binds the next session wakes the guardian again.
			setState("idle");
			return null;
		}
		if (parkedUnavailable) {
			setState("unavailable");
			return null;
		}
		if (parkedBudget) {
			setState("idle");
			return null;
		}
		const foreground = deps.isForegroundActive();
		if (deps.live.stepInFlight()) {
			// The boundary step's settlement wakes the guardian again.
			setState("reviewing");
			return null;
		}
		if (deps.maintenance?.pendingWork(foreground)) {
			setState("reviewing");
			const outcome = await deps.maintenance.runIdleStep(foreground);
			if (stepGeneration !== generation) return null;
			return afterOutcome(outcome);
		}
		// Live review waits for the turn to settle; upkeep decides per work kind what may run beside a streaming turn.
		if (!foreground && deps.live.pendingWork()) {
			setState("reviewing");
			const outcome = await deps.live.runIdleStep();
			if (stepGeneration !== generation) return null;
			return afterOutcome(outcome);
		}
		if (deps.upkeep?.pendingWork(foreground)) {
			setState("reviewing");
			const outcome = await deps.upkeep.runIdleStep(foreground);
			if (stepGeneration !== generation) return null;
			return afterOutcome(outcome);
		}
		// History mining runs strictly when idle: mid-turn, the turn and interactive side roles own the endpoint.
		if (foreground || !deps.history?.enabled()) {
			setState("idle");
			return null;
		}
		const stepScopeKey = deps.scopeKey();
		const historyResult = await deps.history.runIdleStep({
			idleMs: performance.now() - idleSinceMs,
			scopeKey: stepScopeKey,
			signal: controller.signal,
			isCurrent: () => !disposed && stepGeneration === generation && deps.scopeKey() === stepScopeKey,
			onBusy: () => setState("reviewing"),
		});
		if (stepGeneration !== generation || deps.scopeKey() !== stepScopeKey) return null;
		if (historyResult.outcome === "none") {
			setState("idle");
			return historyResult.nextDelayMs ?? null;
		}
		const next = afterOutcome(historyResult.outcome);
		if (next !== 0) return next;
		if (historyResult.nextDelayMs !== undefined) {
			if (historyResult.nextDelayMs === null || historyResult.nextDelayMs > 0) setState("idle");
			return historyResult.nextDelayMs;
		}
		return 0;
	}

	function afterOutcome(outcome: MemoryStepLaunchOutcome): number | null {
		switch (outcome) {
			case "yielded": {
				setState("waiting-capacity");
				const delay = capacityRetryMs;
				capacityRetryMs = Math.min(CAPACITY_RETRY_MAX_MS, capacityRetryMs * 2);
				return delay;
			}
			case "unavailable":
				parkedUnavailable = true;
				setState("unavailable");
				return null;
			case "skipped":
				// Never a retry timer: spend, a quota window or the endpoint's speed
				// will not change on a backoff schedule, and the skip is already
				// recorded with its reason.
				parkedBudget = true;
				setState("idle");
				return null;
			default:
				capacityRetryMs = CAPACITY_RETRY_MIN_MS;
				// More may be waiting; look again at once instead of on a timer.
				return 0;
		}
	}

	return {
		state: () => current,
		wake(reason) {
			if (disposed) return;
			if (reason === "turn-start") deps.history?.preempt();
			if ((reason === "turn-end" || reason === "turn-start") && bound()) armed = true;
			if (!armed) {
				// Unarmed, nothing runs, but the state still says whether the guardian is on (C-20).
				setState(deps.enabled() ? "idle" : "off");
				return;
			}
			if (reason === "turn-end" || reason === "turn-start") {
				idleSinceMs = performance.now();
			}
			if (reason === "turn-end" || reason === "settings") {
				parkedUnavailable = false;
				parkedBudget = false;
				capacityRetryMs = CAPACITY_RETRY_MIN_MS;
			}
			deps.history?.onWake(reason);
			schedule(reason === "turn-end" ? WAKE_DEBOUNCE_MS : 0);
		},
		reset() {
			if (disposed) return;
			retire();
			// A park, a resume or a branch switch: a guardian that waits for a first turn waits for the next bound one. The
			// park fires while the old session is still current (`/new`, ACP session/close), so the session cannot decide.
			if (deps.awaitFirstTurn === true) armed = false;
			setState(deps.enabled() ? "idle" : "off");
			if (armed) schedule(WAKE_DEBOUNCE_MS);
		},
		dispose() {
			if (disposed) return;
			retire();
			disposed = true;
			setState("off");
		},
	};
}
