// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { DEFAULT_SETTINGS } from "../../core/defaults.js";
import { engineRetryDelayMs } from "../../engine/ai.js";
import { classify as classifyAction } from "../safety/action-classifier.js";
import { activeRunAborted } from "./active-run-state.js";
import { asAssignmentId } from "./assignment.js";
import { holdRetrySeat, suppressRetrySeat } from "./attempt-ledger.js";
import type { NativeAttemptState } from "./attempt-state.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import { activeRunEventIdentity } from "./bundle-support.js";
import type { ActiveRun, RetryQueueEntry, RetryScheduleResult } from "./bundle-types.js";
import type { DispatchRequest } from "./contract.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import type { EffectiveSettings } from "./envelope-stage.js";
import { decideRetry, type FailureClass, failureClassWords, type RetryDecision } from "./failure-classification.js";
import { OBLIGATION_RETRY_LIMIT, type Obligation } from "./obligation.js";
import * as recovery from "./recovery-candidates.js";
import { getDispatchReservation } from "./reservation-store.js";
import { nextChainTarget, type PlannedRetryRoute, planObligationRetry, planOverflowRetry } from "./retry-route-plan.js";
import { hasPotentiallyMutatingAttempt } from "./tool-stats.js";
import { RETRYABLE_OUTCOMES, type RunOutcome, type RunResult } from "./types.js";
import type { DispatchFailoverMode } from "./validation.js";
import { createWriteRootPark } from "./write-root-requests.js";

/**
 * True when the attempt's envelope left it nothing to change a file with: it writes nowhere, and an OS sandbox holds
 * any command it runs to that. Such a worker may go on unseen on its host beside the next attempt.
 */
function couldOnlyRead(receipt: RunResult): boolean {
	const envelope = receipt.safety?.envelope;
	if (envelope?.write.mode !== "none") return false;
	return envelope.sandbox.backend !== "none" || (envelope.exec.shell === "none" && envelope.exec.checks === "none");
}

export function createRetryMachine(rt: DispatchRuntime) {
	const { context } = rt;
	const { agents, assignments, getEffectiveSettings, now, providers, connectionCooldownReason } = rt.core;
	const retryQueue = new Map<string, RetryQueueEntry>();
	const writeRootPark = createWriteRootPark<ActiveRun, RunResult>({
		broker: rt.grants.grantBroker,
		now,
		deadlineMs: () =>
			getEffectiveSettings()?.fleet.limits.internalRunTimeoutMs ?? DEFAULT_SETTINGS.fleet.limits.internalRunTimeoutMs,
		isLive: (run) => !rt.drain.draining && retryChainIsLive(run),
		hold: (run, settled) => {
			rt.control.trackMemberWork(run.runId, settled);
			// Nothing runs while the request waits, so its slot goes to a queued sibling: the call that starts both
			// reaches the main agent, who answers the request, only once each has started.
			rt.runs.releaseMemberCapacityDurably(rt.control.controlRootOf(run.runId));
		},
		settle: (run, receipt, status, detail) =>
			rt.runs.settleAssignmentDurably(
				asAssignmentId(run.lineage.rootRunId),
				rt.control.controlRootOf(run.runId),
				receipt,
				status,
				detail,
			),
		continueAttempt: (run, reason, continuation) =>
			rt.retryRun.executeRetry(
				run,
				run.lineage.attempt + 1,
				reason,
				{ retry: true, excludedRouteParts: [], qualityEscalation: null, reasonCode: "retry-write-roots-widened" },
				[],
				reason,
				continuation,
			),
	});
	/** Delay before the first retry of a member's worker run; each further attempt doubles it. */
	const RETRY_BACKOFF_BASE_MS = 500;
	/** Ceiling the doubled retry delay never exceeds. */
	const RETRY_BACKOFF_CAP_MS = 60_000;
	/** Retry attempts per member control root; the count sets the delay between the base and the cap above. */
	const retryBackoff = new Map<string, number>();
	const retryReasons = new Map<string, string>();

	function workersMaxRetries(settings: EffectiveSettings = getEffectiveSettings()): number {
		const value = settings?.fleet?.retry.maxRetries;
		return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 2;
	}

	function failoverModeFor(req: DispatchRequest): DispatchFailoverMode {
		return recovery.effectiveFailoverMode(req);
	}

	function assignmentPolicyFor(req: DispatchRequest): import("./assignment.js").AssignmentPolicy {
		return {
			maxRetries: workersMaxRetries(),
			failover: failoverModeFor(req),
			allowedCandidates: req.allowedCandidates?.map((candidate) => ({ ...candidate })) ?? [],
		};
	}

	function memberRetryAttempt(run: ActiveRun): number {
		const root = rt.control.controlRootOf(run.runId);
		// #231 gives loop repairs the same retry budget without changing the
		// published lineage ordinal used by route observations and the ledger.
		return run.lineage.attempt - (rt.control.controlAttempts.get(root)?.lineage.attempt ?? 0);
	}

	/** A reserved plan member owns its retry chain independently of the shared fleet root assignment. */
	function retryChainIsLive(run: ActiveRun): boolean {
		if (
			activeRunAborted(run.state) ||
			rt.control.cancellationFor(rt.control.controlRootOf(run.runId, run.lineage.rootRunId)).signal.aborted
		)
			return false;
		const reservation = run.req.reservation;
		if (reservation === undefined) return assignments.get(run.lineage.rootRunId)?.status === "running";
		try {
			const record = getDispatchReservation(reservation.ownerId);
			const member = record?.members.find((entry) => entry.memberId === reservation.memberId);
			return record?.status === "active" && member !== undefined && member.status !== "released";
		} catch (error) {
			reportDispatchDiagnostic(`read retry liveness for reservation member ${reservation.memberId}`, error);
			return false;
		}
	}

	/** Connection the scheduled retry will use, so a provider wait applies only when staying on the failed connection. */
	function nextRetryConnection(
		run: ActiveRun,
		decision: RetryDecision,
		plannedRoutes: ReadonlyArray<PlannedRetryRoute>,
		samplesFor: ReturnType<typeof rt.core.routeObserver.snapshot>["samplesFor"],
	): string | null {
		if (plannedRoutes.length > 0) return plannedRoutes[0]?.connection ?? run.connectionId;
		const mode = failoverModeFor(run.req);
		if (mode === "none") return run.connectionId;
		if (mode === "approved") {
			try {
				return rt.retryRun.approvedRetryCandidates(run, decision)[0]?.connection ?? null;
			} catch {
				// No eligible envelope candidate; executeRetry will settle the refusal without reusing run.connectionId.
				return null;
			}
		}
		const excludedParts = decision.excludedRouteParts.filter(
			(part): part is "connection" | "model" => part === "connection" || part === "model",
		);
		if (excludedParts.length === 0) return run.connectionId;
		const probeReq: DispatchRequest = {
			...run.req,
			lineage: {
				parentRunId: run.runId,
				rootRunId: run.lineage.rootRunId,
				attempt: run.lineage.attempt + 1,
				depth: run.lineage.depth,
			},
		};
		const alternate = nextChainTarget(
			{
				agents,
				getEffectiveSettings,
				providers,
				connectionCooldownReason,
				samplesFor,
				liveRetry: rt.route.liveRetryOrderFor,
			},
			run,
			probeReq,
			{ excludedParts },
		);
		return alternate?.connection ?? run.connectionId;
	}

	function maybeScheduleRetry(
		run: ActiveRun,
		outcome: RunOutcome,
		detail: string | null,
		receipt: RunResult,
		failureClass: FailureClass,
		contextOverflow = false,
		currentRetryReason: string | null = null,
		unmetObligation?: Obligation,
		providerWait?: NativeAttemptState["providerWait"],
	): RetryScheduleResult {
		if (rt.drain.draining) return { scheduled: false };
		const rootRunId = run.lineage.rootRunId;
		const controlRoot = rt.control.controlRootOf(run.runId, rootRunId);
		if (!retryChainIsLive(run)) return { scheduled: false };
		if (providers.getRuntime(run.runtimeId)?.externalAgentLoop?.generatingRetry === "forbidden") {
			retryBackoff.delete(controlRoot);
			return {
				scheduled: false,
				settlementDetail:
					"automatic retry suppressed because this external agent loop is one-shot and PanCode cannot prove replay is side-effect-free",
			};
		}
		if (!RETRYABLE_OUTCOMES.has(outcome)) {
			retryBackoff.delete(controlRoot);
			return { scheduled: false };
		}
		// #231 gives each member its own configured retry budget, even when a
		// sibling has already opened an assignment under the shared fleet root.
		const configuredRetries =
			assignments.get(controlRoot)?.policy.maxRetries ??
			rt.control.controlAttempts.get(controlRoot)?.maxRetries ??
			assignmentPolicyFor(run.req).maxRetries;
		const maxRetries =
			unmetObligation !== undefined ? Math.min(configuredRetries, OBLIGATION_RETRY_LIMIT) : configuredRetries;
		const baseDecision = decideRetry(failureClass, memberRetryAttempt(run), maxRetries);
		let plannedRoutes: PlannedRetryRoute[] = [];
		/** An obligation retry may move past a refused route to the next other model. */
		let otherModelFallThrough = false;
		const retrySamples = rt.core.routeObserver.snapshot().samplesFor;
		if (unmetObligation !== undefined && baseDecision.retry) {
			const plan = planObligationRetry(
				{
					agents,
					approvedRetryCandidates: rt.retryRun.approvedRetryCandidates,
					failoverModeFor,
					getEffectiveSettings,
					providers,
					connectionCooldownReason,
					samplesFor: retrySamples,
					liveRetry: rt.route.liveRetryOrderFor,
				},
				run,
				unmetObligation,
				baseDecision,
			);
			if ("settlementDetail" in plan) {
				retryBackoff.delete(controlRoot);
				return { scheduled: false, settlementDetail: plan.settlementDetail };
			}
			plannedRoutes = plan.routes;
			otherModelFallThrough = plan.otherModelFallThrough;
		}
		// An exact manual route may be retried, but no route component may drift.
		let decision = recovery.retryDecisionWithinFailover(baseDecision, failoverModeFor(run.req));
		let overflowReason: string | null = null;
		if (contextOverflow && !decision.retry) {
			const plan = planOverflowRetry(
				{
					agents,
					failoverModeFor,
					getEffectiveSettings,
					memberRetryAttempt,
					providers,
					connectionCooldownReason,
					samplesFor: retrySamples,
					liveRetry: rt.route.liveRetryOrderFor,
				},
				run,
				receipt.runtimeResolution?.capabilities.contextWindow ?? 0,
				currentRetryReason,
				maxRetries,
			);
			if ("settlementDetail" in plan) {
				retryBackoff.delete(controlRoot);
				return { scheduled: false, settlementDetail: plan.settlementDetail };
			}
			plannedRoutes = [plan.route];
			otherModelFallThrough = false;
			overflowReason = plan.reason;
			decision = { retry: true, excludedRouteParts: [], qualityEscalation: null, reasonCode: "retry-context-overflow" };
		}
		if (!decision.retry) {
			retryBackoff.delete(controlRoot);
			// Deterministic outcomes are intentionally not retried. This is a normal
			// policy decision carried by the receipt, not an operational diagnostic
			// that should leak into an embedding command's stderr.
			return { scheduled: false };
		}
		if (run.remoteCleanupIncomplete === true && !couldOnlyRead(receipt)) {
			retryBackoff.delete(controlRoot);
			return {
				scheduled: false,
				settlementDetail: `not started again on another host: the worker on ${run.host?.id ?? "its host"} could write files and may still be running`,
			};
		}
		if (receipt.safety?.grants?.some((grant) => grant.execution === "unknown") === true) {
			retryBackoff.delete(controlRoot);
			return {
				scheduled: false,
				settlementDetail:
					"automatic retry suppressed because a granted call may have run before the worker exited, and its outcome is unknown",
			};
		}
		const potentiallyMutated =
			receipt.toolActivity?.mutatingSucceeded === true ||
			hasPotentiallyMutatingAttempt(receipt.toolStats, (tool) => classifyAction({ tool }).actionClass);
		if (potentiallyMutated) {
			retryBackoff.delete(controlRoot);
			return {
				scheduled: false,
				settlementDetail:
					"automatic retry suppressed because the failed attempt executed a potentially state-changing tool call and retries do not yet have isolated workspaces",
			};
		}
		const telemetry = receipt.safety?.toolTelemetry;
		const unfinishedMutation =
			telemetry?.unfinished.some(({ tool, count }) => count > 0 && classifyAction({ tool }).actionClass !== "read") ===
			true;
		const mutationNotRuledOut =
			telemetry === undefined
				? run.runtimeKind === "subprocess" || run.runtimeKind === "acp-delegation"
				: (telemetry.coverage === "unavailable" && (telemetry.workspaceMutationPossible || unfinishedMutation)) ||
					(telemetry.coverage === "partial" &&
						(unfinishedMutation || (telemetry.ingestionErrors > 0 && telemetry.workspaceMutationPossible)));
		if (mutationNotRuledOut) {
			retryBackoff.delete(controlRoot);
			return {
				scheduled: false,
				settlementDetail:
					"automatic retry suppressed because incomplete tool telemetry cannot prove the failed attempt left the shared workspace unchanged",
			};
		}
		const backoffAttempt = (retryBackoff.get(controlRoot) ?? 0) + 1;
		retryBackoff.set(controlRoot, backoffAttempt);
		const backoffDelayMs = engineRetryDelayMs(RETRY_BACKOFF_BASE_MS, RETRY_BACKOFF_CAP_MS, backoffAttempt);
		// An in-flight assignment is governed by maxRetries and backoff alone. The
		// connection cooldown it just created protects new work, not this chain.
		// Provider-requested waits hold only when the retry stays on the same connection.
		const sameConnectionWait =
			providerWait !== undefined && nextRetryConnection(run, decision, plannedRoutes, retrySamples) === run.connectionId
				? providerWait
				: undefined;
		const delayMs = Math.max(backoffDelayMs, decision.retryAfterMs ?? 0, sameConnectionWait?.delayMs ?? 0);
		if (
			sameConnectionWait &&
			(delayMs > sameConnectionWait.remainingMs || now() + delayMs >= (run.req.assignmentDeadlineAt ?? Infinity))
		) {
			retryBackoff.delete(controlRoot);
			return {
				scheduled: false,
				settlementDetail: "the provider wait exceeds the remaining retry budget or assignment deadline",
			};
		}
		const attempt = run.lineage.attempt + 1;
		const reason = overflowReason ?? (detail !== null ? `${outcome}: ${detail}` : outcome);
		const dueAt = now() + delayMs;
		let settleCanceled!: () => void;
		let rejectContinuation!: (error: unknown) => void;
		const continuation = new Promise<void>((resolve, reject) => {
			settleCanceled = resolve;
			rejectContinuation = reject;
		});
		rt.control.trackMemberWork(run.runId, continuation);
		const ledgerSeat = holdRetrySeat(run.ledgerSeat ?? null);
		const timer = setTimeout(() => {
			retryQueue.delete(run.runId);
			// Ownership starts at scheduling, covering admission before a handle
			// exists and terminal receipt work after the handle arrives.
			rt.retryRun
				.executeRetry(
					run,
					attempt,
					reason,
					decision,
					plannedRoutes,
					failureClassWords(failureClass, detail),
					{},
					otherModelFallThrough,
					ledgerSeat,
				)
				.then(settleCanceled, rejectContinuation);
		}, delayMs);
		retryQueue.set(run.runId, {
			runId: run.runId,
			agentId: run.agentId,
			task: run.task,
			attempt,
			dueAt,
			reason,
			excludedRouteParts: [...decision.excludedRouteParts],
			rootRunId,
			terminalCandidate: receipt,
			timer,
			settleCanceled,
			ledgerSeat,
		});
		context.bus.emit("run.progressed", {
			...activeRunEventIdentity(run),
			event: { type: "retry_scheduled", attempt, dueAt: new Date(dueAt).toISOString(), reason },
		});
		return { scheduled: true };
	}

	function retryReasonKey(rootRunId: string, attempt: number): string {
		return `${rootRunId}:${attempt}`;
	}

	function completeAssignmentAttempt(
		run: ActiveRun,
		receipt: RunResult,
		outcome: RunOutcome,
		detail: string | null,
		failureClass: FailureClass,
		contextOverflow = false,
		unmetObligation?: Obligation,
		providerWait?: NativeAttemptState["providerWait"],
	): boolean {
		const controlAttempt = rt.control.controlAttempts.get(run.runId);
		if (controlAttempt !== undefined && run.lineage.depth > 0) controlAttempt.receipt = receipt;
		const assignment = assignments.open(run.lineage.rootRunId, assignmentPolicyFor(run.req));
		const reasonKey = retryReasonKey(rt.control.controlRootFor(run.runId), run.lineage.attempt);
		const retryReason = run.lineage.attempt > 0 ? (retryReasons.get(reasonKey) ?? "retry") : null;
		retryReasons.delete(reasonKey);
		assignments.recordAttempt(assignment.id, {
			runId: run.runId,
			attempt: run.lineage.attempt,
			outcome,
			host: run.host,
			runDigest: receipt.digest,
			retryReason,
		});
		if (writeRootPark.park(run, receipt)) return true;
		const retry = maybeScheduleRetry(
			run,
			outcome,
			detail,
			receipt,
			failureClass,
			contextOverflow,
			retryReason,
			unmetObligation,
			providerWait,
		);
		if (retry.scheduled) return true;
		rt.runs.settleAssignmentDurably(
			assignment.id,
			rt.control.controlRootOf(run.runId),
			receipt,
			outcome,
			retry.settlementDetail,
		);
		return false;
	}

	function cancelQueuedRetry(
		finishedRunId: string,
		entry: RetryQueueEntry,
		reason: string,
		settleAssignment: boolean,
		emitAborted: boolean,
	): void {
		clearTimeout(entry.timer);
		entry.settleCanceled();
		retryQueue.delete(finishedRunId);
		suppressRetrySeat(entry.ledgerSeat, "canceled", reason);
		const controlRoot = rt.control.controlRootOf(finishedRunId, entry.rootRunId);
		if (settleAssignment) {
			rt.runs.settleAssignmentDurably(asAssignmentId(entry.rootRunId), controlRoot, entry.terminalCandidate, "canceled");
		} else {
			rt.runs.releaseMemberCapacityDurably(controlRoot);
		}
		if (emitAborted) {
			context.bus.emit(
				"run.aborted",
				{
					source: "dispatch_abort",
					runId: finishedRunId,
					startedAt: null,
					elapsedMs: null,
					reason,
				},
				rt.runs.runContext(finishedRunId),
			);
		}
		context.bus.emit("run.progressed", {
			runId: finishedRunId,
			agentId: entry.agentId,
			task: entry.task,
			event: { type: "retry_canceled", attempt: entry.attempt },
		});
	}

	function cancelQueuedRetriesForRoot(rootRunId: string): void {
		writeRootPark.revoke(
			(parked) => rt.control.controlRootOf(parked.runId, parked.lineage.rootRunId) === rootRunId,
			"the run was cancelled",
		);
		for (const [finishedRunId, retry] of retryQueue) {
			if (rt.control.controlRootOf(finishedRunId, retry.rootRunId) !== rootRunId) continue;
			cancelQueuedRetry(
				finishedRunId,
				retry,
				`scheduled retry ${retry.attempt} cancelled by the operator`,
				retry.rootRunId === rootRunId,
				true,
			);
		}
	}

	/**
	 * Settle every queued retry deterministically before shutdown. A cleared
	 * retry timer would otherwise leave the assignment (and its attached
	 * finalPromise / durable record) pending forever. The last immutable attempt
	 * receipt becomes the terminal evidence and the assignment settles `canceled`.
	 */
	function settleQueuedAssignmentsForShutdown(): void {
		writeRootPark.revoke(() => true, "the owning session is shutting down");
		for (const [finishedRunId, entry] of retryQueue) {
			cancelQueuedRetry(
				finishedRunId,
				entry,
				"the owning session is shutting down",
				assignments.get(entry.rootRunId)?.status === "running",
				false,
			);
		}
		retryQueue.clear();
		retryBackoff.clear();
		retryReasons.clear();
	}

	return {
		assignmentPolicyFor,
		cancelQueuedRetriesForRoot,
		completeAssignmentAttempt,
		failoverModeFor,
		memberRetryAttempt,
		retryBackoff,
		retryChainIsLive,
		retryQueue,
		retryReasonKey,
		retryReasons,
		settleQueuedAssignmentsForShutdown,
		workersMaxRetries,
		writeRootPark,
	};
}
