// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { isDeepStrictEqual } from "node:util";
import { processAlive } from "../../core/process-identity.js";
import { runOwnedBySession } from "./bundle-contract.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import { activeRunEventIdentity } from "./bundle-support.js";
import type { ActiveRun } from "./bundle-types.js";
import { cancelDetail, FLEET_CANCEL_DETAIL, takeRunCancelRequest } from "./cancel-requests.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import { type FailureClass, isInfrastructureFailure } from "./failure-classification.js";
import { classifyHeartbeat, type HeartbeatStamp, type HeartbeatStatus, heartbeatMonotonicAt } from "./heartbeat.js";
import type { RunEnvelope, RunOutcome, RunStatus } from "./types.js";
import {
	cleanupWorkerControlDir,
	drainWorkerControlRequests,
	WORKER_CONTROL_IDLE_GRACE_MS,
	WORKER_CONTROL_POLL_MS,
	WORKER_CONTROL_STEER_MAX_CHARS,
	type WorkerControlReceiptStatus,
	type WorkerControlRequest,
	writeWorkerControlReceipt,
} from "./worker-control-mailbox.js";
import { meterSpend, meterSums } from "./worker-event-fold.js";

export function createHeartbeatWatch(rt: DispatchRuntime) {
	const { context } = rt;
	const { fleetRegistry, heartbeatIntervalMs, heartbeatSpec, monotonicNow, now, workerControl } = rt.core;
	let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
	let workerControlSubscriptions: Array<() => void> = [];

	/**
	 * Reap dead-host runs through the retryable stall path. A detachable run is left alone: its worker goes on without
	 * the link, and its transport reconnects or gives up by itself.
	 */
	function reapRunsOnDeadHost(hostId: string, excludeRunId: string): void {
		for (const other of rt.runs.active.values()) {
			if (other.runId === excludeRunId) continue;
			if (other.host?.id !== hostId || other.aborted || other.stallKilled || other.isDetached !== undefined) continue;
			other.stallKilled = true;
			other.heartbeatStatus = "dead";
			emitHeartbeatStatus(other, "dead");
			try {
				other.kill();
			} catch {
				// channel may already be gone; the finalizer still settles the run
			}
		}
	}

	/**
	 * Per-run channel verdict feeding host classification. Completing the
	 * protocol (even with a failing exit code) proves the channel; stalls,
	 * spawn failures, and ssh exit 255 count against it. Operator cancels and
	 * policy denials are neutral.
	 */
	function recordHostChannelOutcome(
		run: ActiveRun,
		outcome: RunOutcome,
		failureClass: FailureClass,
		detail: string | null,
	): void {
		if (!fleetRegistry || run.host === null || run.host.kind !== "ssh") return;
		if (failureClass === "host-channel") {
			const state = fleetRegistry.recordChannelFailure(run.host.id, detail ?? outcome);
			if (state === "offline") reapRunsOnDeadHost(run.host.id, run.runId);
			return;
		}
		if (outcome === "succeeded" || isInfrastructureFailure(failureClass)) {
			fleetRegistry.recordChannelSuccess(run.host.id);
		}
	}

	function heartbeatIso(heartbeat: HeartbeatStamp): string {
		return new Date(heartbeat.current).toISOString();
	}

	function heartbeatRunStatus(status: HeartbeatStatus): RunStatus {
		return status === "alive" ? "running" : status;
	}

	function emitHeartbeatStatus(run: ActiveRun, status: HeartbeatStatus): void {
		context.bus.emit("run.progressed", {
			...activeRunEventIdentity(run),
			event: {
				type: "heartbeat_status",
				status,
				heartbeatAt: run.heartbeatAt ? heartbeatIso(run.heartbeatAt) : null,
			},
		});
	}

	/**
	 * Reconciler tick (Symphony §8.1: reconcile before dispatch). Observes
	 * every running entry and acts on the classification: a stale native
	 * worker gets one operator-visible warning per transition, a dead one is
	 * terminated through the SIGTERM→SIGKILL path and finalized as stalled by
	 * the run's own finalizer. ACP delegations have no periodic heartbeat, so
	 * they are bounded by an event-inactivity stall window instead of the
	 * native heartbeat spec. This loop runs on its own timer and never
	 * consults admission gates: a budget ceiling breach cannot prevent the
	 * reconciler from killing a dead worker.
	 */
	/**
	 * A live worker's spend never rewrites runs.json: at the 1000-row cap each rewrite is about 14 MiB fsynced and every
	 * board re-parses it, while every reader in another process folds spend from the run's journal and this process
	 * reads its meters. The tick still carries spend into the in-memory row, which any lifecycle write takes along. Only
	 * a heartbeat transition writes here, so a sibling's `fleet status` sees a stale or dead row (FL-24).
	 */
	let heartbeatLedgerWrite: Promise<void> | null = null;
	let heartbeatTransitionPending = false;
	let lastTickMonotonic: number | null = null;

	/** Missed watchdog pause above the grace window, indicating host suspend or event-loop stall. */
	function pendingSuspendGap(tickMonotonic: number): number {
		if (lastTickMonotonic === null) return 0;
		const gap = tickMonotonic - lastTickMonotonic - heartbeatIntervalMs;
		return gap > heartbeatSpec.graceMs ? gap : 0;
	}

	/** Effective heartbeat monotonic stamp after subtracting recorded and pending host-suspend gaps. */
	function effectiveHeartbeatMonotonic(run: ActiveRun, raw: number, tickMonotonic: number): number {
		const base = run.heartbeatSuspendAnchor === raw ? raw + (run.heartbeatSuspendOffsetMs ?? 0) : raw;
		const pending = pendingSuspendGap(tickMonotonic);
		return pending > 0 ? Math.min(tickMonotonic, base + pending) : base;
	}

	function checkActiveHeartbeats(): void {
		if (!rt.runs.ledger) return;
		consumeOperatorCancelRequests();
		if (
			workerControl.token !== null &&
			workerControl.timer === null &&
			(rt.runs.active.size > 0 || rt.capacity.pendingCapacity.size > 0)
		) {
			ensureWorkerControlPolling();
		}
		const tickMonotonic = monotonicNow();
		// A tick arriving past the grace period means this process itself was paused (e.g. where the monotonic clock
		// counts through sleep); record the pause offset on ActiveRun instead of mutating the transport-owned
		// heartbeatAt (which is getter-only for shared-prefix followers).
		if (pendingSuspendGap(tickMonotonic) > 0) {
			for (const run of rt.runs.active.values()) {
				if (!run.heartbeatAt) continue;
				const raw = heartbeatMonotonicAt(run.heartbeatAt);
				if (!Number.isFinite(raw)) continue;
				const shifted = effectiveHeartbeatMonotonic(run, raw, tickMonotonic);
				run.heartbeatSuspendAnchor = raw;
				run.heartbeatSuspendOffsetMs = shifted - raw;
			}
		}
		lastTickMonotonic = tickMonotonic;
		for (const run of rt.runs.active.values()) {
			if (run.aborted || run.stallKilled || run.sealing === true) continue;
			const row = rt.runs.ledger.peek(run.runId);
			// Finalizers keep active entries while persisting their sealed receipt.
			if (!row || row.endedAt !== null) continue;
			const spend = meterSpend(run.meter);
			const spendSums = meterSums(run.meter);
			if (!isDeepStrictEqual(row.spend, spend) || !isDeepStrictEqual(row.spendSums, spendSums)) {
				rt.runs.ledger.update(run.runId, { spend, spendSums });
			}
			if (run.workerExited || run.awaitingOperator === true || run.isDetached?.() === true) {
				// The orchestrator is the live party (awaiting operator or reattaching a detached remote worker);
				// keep the row fresh and unclassified so the stall watchdog never kills it during reconnect.
				if (row.pid !== process.pid) heartbeatTransitionPending = true;
				rt.runs.ledger.update(run.runId, {
					status: "running",
					pid: process.pid,
					heartbeatAt: new Date(now()).toISOString(),
				});
				continue;
			}
			if (run.isDetached !== undefined && row.pid !== process.pid && row.pid !== null && !processAlive(row.pid)) {
				// Reattach can complete before a tick lands while detached; vouch whenever launch ssh is dead so a
				// sibling's startup recovery never reaps the live run.
				rt.runs.ledger.update(run.runId, { pid: process.pid });
				heartbeatTransitionPending = true;
			}
			if (!run.heartbeatAt) continue;
			const rawHeartbeatMonotonic = heartbeatMonotonicAt(run.heartbeatAt);
			if (!Number.isFinite(rawHeartbeatMonotonic) || !Number.isFinite(run.heartbeatAt.current)) continue;
			const heartbeatMonotonic = effectiveHeartbeatMonotonic(run, rawHeartbeatMonotonic, tickMonotonic);
			if (run.runtimeKind === "acp-delegation") {
				rt.runs.ledger.update(run.runId, { heartbeatAt: heartbeatIso(run.heartbeatAt) });
				const stallMs = run.stallTimeoutMs;
				if (stallMs === null || stallMs <= 0 || run.peerQuestionOpen?.() === true) continue;
				if (tickMonotonic - heartbeatMonotonic <= stallMs) continue;
				run.stallKilled = true;
				run.heartbeatStatus = "dead";
				emitHeartbeatStatus(run, "dead");
				try {
					run.kill();
				} catch {
					// peer may have exited between classification and kill
				}
				continue;
			}
			const status = classifyHeartbeat(heartbeatMonotonic, tickMonotonic, heartbeatSpec);
			const patch: Partial<RunEnvelope> = {
				status: heartbeatRunStatus(status),
				heartbeatAt: heartbeatIso(run.heartbeatAt),
			};
			rt.runs.ledger.update(run.runId, patch);
			// Host staleness display feeds off the freshest worker heartbeat.
			if (status === "alive" && run.host !== null && run.host.kind === "ssh") {
				fleetRegistry?.seen(run.host.id);
			}
			if (status === run.heartbeatStatus) continue;
			run.heartbeatStatus = status;
			heartbeatTransitionPending = true;
			emitHeartbeatStatus(run, status);
			if (status !== "dead") continue;
			run.stallKilled = true;
			try {
				run.kill();
			} catch {
				// child may have exited between classification and reap attempt
			}
		}
		// One write covers every run that moved this tick; a transition during a write waits for the next tick. A failed
		// write leaves its rows dirty for the next lifecycle persist rather than retrying every tick (#428).
		if (heartbeatTransitionPending && heartbeatLedgerWrite === null) {
			heartbeatTransitionPending = false;
			heartbeatLedgerWrite = rt.runs
				.trackDurableWrite(rt.runs.ledger.persist())
				.catch((error: unknown) => reportDispatchDiagnostic("persist heartbeat transition", error))
				.finally(() => {
					heartbeatLedgerWrite = null;
				});
		}
	}

	/**
	 * `fleet cancel` runs in another process and cannot reach this process's
	 * abort handles, so it leaves a request file per run. Only the process
	 * holding the run acts on it, through the same abort an in-process cancel
	 * uses, so the run seals `canceled` with a complete receipt.
	 */
	function consumeOperatorCancelRequests(): void {
		for (const run of [...rt.runs.active.values()]) {
			let request: ReturnType<typeof takeRunCancelRequest>;
			try {
				request = takeRunCancelRequest(run.runId);
			} catch (error) {
				reportDispatchDiagnostic(`read cancel request for run ${run.runId}`, error);
				continue;
			}
			if (request === null || run.aborted || run.stallKilled) continue;
			rt.contract.contract.abort(run.runId, {
				cause: "operator",
				detail: cancelDetail(FLEET_CANCEL_DETAIL, request.reason),
			});
		}
	}

	/**
	 * Every run's deadline (its wall clock, or an earlier one the call set) outlives queue admission and the caller, so a
	 * detached run is stopped too; it seals timed_out through the ordinary abort path (DESIGN 4.5).
	 */
	function watchAssignmentDeadline(run: ActiveRun): void {
		const deadlineAt = run.req.assignmentDeadlineAt;
		if (deadlineAt === undefined) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let settled = false;
		const check = (): void => {
			if (settled || run.aborted || run.stallKilled) return;
			const remaining = deadlineAt - now();
			if (remaining <= 0) {
				rt.contract.contract.abort(run.runId, {
					cause: "timeout",
					detail: "timed out: explicit assignment deadline reached",
				});
			} else timer = setTimeout(check, Math.min(2_147_483_647, remaining));
		};
		const close = (): void => {
			settled = true;
			clearTimeout(timer);
		};
		void run.promise.then(close, close);
		check();
	}

	function stopWorkerControlTimer(): void {
		if (workerControl.timer === null) return;
		clearInterval(workerControl.timer);
		workerControl.timer = null;
	}

	function handleWorkerControlRequest(sessionId: string, req: WorkerControlRequest): void {
		const emitReceipt = (
			status: WorkerControlReceiptStatus,
			extra?: { resolvedRunId?: string; reason?: string },
		): void => {
			writeWorkerControlReceipt(sessionId, {
				v: 1,
				requestId: req.requestId,
				runId: req.runId,
				action: req.action,
				status,
				...(extra?.resolvedRunId !== undefined ? { resolvedRunId: extra.resolvedRunId } : {}),
				...(extra?.reason !== undefined ? { reason: extra.reason } : {}),
				at: new Date(now()).toISOString(),
			});
		};

		let rootRunId: string;
		try {
			rootRunId = rt.control.controlRootFor(req.runId);
		} catch (error) {
			emitReceipt("rejected", { reason: error instanceof Error ? error.message : String(error) });
			return;
		}
		if (!runOwnedBySession(rt, req.runId, rootRunId, req.sessionId)) {
			emitReceipt("rejected", { reason: "run is not owned by this session" });
			return;
		}
		const live = rt.control.currentAssignmentRun(req.runId);
		const queued = rt.capacity.pendingCapacity.get(rootRunId);
		const hasControlAttempt = rt.control.controlAttempts.has(rootRunId);

		if (req.action === "cancel") {
			if (live === null && queued === undefined && !hasControlAttempt) {
				emitReceipt("too_late", { reason: "run already finished" });
				return;
			}
			try {
				const res = rt.contract.contract.abort(req.runId, {
					cause: "operator",
					detail: "operator cancel via worker tab",
				});
				if (res === "too_late") {
					emitReceipt("too_late", { reason: "run is sealing or already finished" });
				} else {
					emitReceipt("accepted", { resolvedRunId: live?.runId ?? rootRunId });
				}
			} catch (error) {
				emitReceipt("rejected", { reason: error instanceof Error ? error.message : String(error) });
			}
			return;
		}

		const trimmed = req.text.trim();
		if (trimmed.length === 0) {
			emitReceipt("rejected", { reason: "steer message is empty" });
			return;
		}
		if (trimmed.length > WORKER_CONTROL_STEER_MAX_CHARS) {
			emitReceipt("rejected", {
				reason: `steer message exceeds ${WORKER_CONTROL_STEER_MAX_CHARS} characters`,
			});
			return;
		}
		if (live === null && queued !== undefined) {
			emitReceipt("rejected", {
				reason: "run is queued waiting for capacity and cannot be steered yet",
			});
			return;
		}
		if (live === null && !hasControlAttempt) {
			emitReceipt("too_late", { reason: "run already finished" });
			return;
		}
		try {
			rt.contract.contract.steer(req.runId, trimmed);
			emitReceipt("accepted", { resolvedRunId: live?.runId ?? req.runId });
		} catch (error) {
			emitReceipt("rejected", { reason: error instanceof Error ? error.message : String(error) });
		}
	}

	function drainAndHandleWorkerControl(shuttingDown: boolean): void {
		const { token, sessionId, owner } = workerControl;
		if (token === null || sessionId === null || owner === null) return;
		const requests = drainWorkerControlRequests(sessionId, token, owner);
		for (const req of requests) {
			if (shuttingDown) {
				writeWorkerControlReceipt(sessionId, {
					v: 1,
					requestId: req.requestId,
					runId: req.runId,
					action: req.action,
					status: "too_late",
					reason: "owning session is shutting down",
					at: new Date(now()).toISOString(),
				});
				continue;
			}
			handleWorkerControlRequest(sessionId, req);
		}
	}

	function pollWorkerControlMailbox(): void {
		if (workerControl.token === null || workerControl.sessionId === null || workerControl.owner === null) {
			stopWorkerControlTimer();
			return;
		}
		drainAndHandleWorkerControl(false);
		const hasWork = rt.runs.active.size > 0 || rt.capacity.pendingCapacity.size > 0;
		if (hasWork) {
			workerControl.idleUntil = null;
		} else if (workerControl.idleUntil === null) {
			workerControl.idleUntil = now() + WORKER_CONTROL_IDLE_GRACE_MS;
		} else if (now() >= workerControl.idleUntil) {
			stopWorkerControlTimer();
		}
	}

	function ensureWorkerControlPolling(): void {
		if (workerControl.token === null || rt.drain.draining) return;
		workerControl.idleUntil = null;
		if (workerControl.timer !== null) return;
		workerControl.timer = setInterval(pollWorkerControlMailbox, WORKER_CONTROL_POLL_MS);
		workerControl.timer.unref?.();
	}

	function disposeWorkerControl(): void {
		stopWorkerControlTimer();
		for (const unsubscribe of workerControlSubscriptions.splice(0)) unsubscribe();
		const { sessionId } = workerControl;
		if (workerControl.token !== null && sessionId !== null) {
			drainAndHandleWorkerControl(true);
			cleanupWorkerControlDir(sessionId);
		}
		workerControl.token = null;
		workerControl.sessionId = null;
		workerControl.owner = null;
		workerControl.idleUntil = null;
	}

	function startHeartbeatWatchdog(): void {
		if (workerControlSubscriptions.length === 0) {
			const wakeControl = (): void => {
				if (workerControl.token !== null) ensureWorkerControlPolling();
			};
			workerControlSubscriptions = [
				context.bus.subscribe("run.enqueued", wakeControl),
				context.bus.subscribe("run.started", wakeControl),
			];
		}
		if (heartbeatTimer || heartbeatIntervalMs <= 0) return;
		lastTickMonotonic = monotonicNow();
		heartbeatTimer = setInterval(checkActiveHeartbeats, heartbeatIntervalMs);
		heartbeatTimer.unref?.();
	}

	function stopHeartbeatWatchdog(): void {
		disposeWorkerControl();
		if (!heartbeatTimer) return;
		clearInterval(heartbeatTimer);
		heartbeatTimer = null;
		lastTickMonotonic = null;
	}

	return {
		effectiveHeartbeatMonotonic,
		ensureWorkerControlPolling,
		heartbeatIso,
		recordHostChannelOutcome,
		startHeartbeatWatchdog,
		stopHeartbeatWatchdog,
		watchAssignmentDeadline,
	};
}
