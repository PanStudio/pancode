// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { writeHeadlessDiagnostic } from "../../core/diagnostics.js";
import { MeteredConnectionApprovalError } from "../scheduling/index.js";
import { activeRunAborted } from "./active-run-state.js";
import { requestOriginFor } from "./admission-scope.js";
import { asAssignmentId } from "./assignment.js";
import type { AssignmentAttemptStartEvent } from "./assignment-events.js";
import { type AttemptLedgerSeat, suppressRetrySeat } from "./attempt-ledger.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import { activeRunEventIdentity, RetryRoutesRefusedError, routeRefusalWords } from "./bundle-support.js";
import type { ActiveRun, NextRetryRoute } from "./bundle-types.js";
import type { DispatchRequest } from "./contract.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import { decideRetry, type RetryDecision } from "./failure-classification.js";
import * as recovery from "./recovery-candidates.js";
import { nextChainTarget, type PlannedRetryRoute } from "./retry-route-plan.js";
import { newRunId } from "./state.js";
import type { RunOutcome, RunResult } from "./types.js";
import type { DispatchFailoverCandidate } from "./validation.js";
import type { WriteRootContinuation } from "./write-root-requests.js";

/** Terminal metered policy denials must stop alternate/failover walking, even when wrapped in DispatchAdmissionError (#90). */
function isMeteredApprovalFailure(error: unknown): boolean {
	let current: unknown = error;
	const seen = new Set<unknown>();
	while (current !== undefined && current !== null && !seen.has(current)) {
		seen.add(current);
		if (current instanceof MeteredConnectionApprovalError) return true;
		if (current instanceof Error && current.name === "MeteredConnectionApprovalError") return true;
		current = current instanceof Error ? current.cause : undefined;
	}
	return false;
}

export function createRetryRunner(rt: DispatchRuntime) {
	const { context } = rt;
	const { agents, assignments, getEffectiveSettings, providers, routeObserver, connectionCooldownReason } = rt.core;

	function assertRouteWithinApprovedEnvelope(req: DispatchRequest, effective: DispatchFailoverCandidate): void {
		if (rt.retry.failoverModeFor(req) !== "approved") return;
		const allowed = req.allowedCandidates ?? [];
		if (!allowed.some((candidate) => recovery.sameFailoverCandidate(candidate, effective))) {
			throw new Error(
				`dispatch: admission denied: effective route agent=${effective.agentId} connection=${effective.connection} model=${effective.model} host=${effective.host} is outside the approved failover envelope`,
			);
		}
	}

	function approvedRetryCandidates(run: ActiveRun, decision: RetryDecision): DispatchFailoverCandidate[] {
		return recovery.selectApprovedRecoveryCandidates({
			current: {
				agentId: run.agentId,
				connection: run.connectionId,
				model: run.wireModelId,
				host: run.host?.id ?? "local",
			},
			allowed: run.req.allowedCandidates ?? [],
			decision,
		});
	}

	async function executeRetry(
		run: ActiveRun,
		attempt: number,
		reason = "retry",
		decision: RetryDecision = decideRetry(
			"internal",
			rt.retry.memberRetryAttempt(run),
			rt.retry.assignmentPolicyFor(run.req).maxRetries,
		),
		/** Routes chosen at scheduling, by a context overflow or an unmet obligation, in the order to try them. */
		plannedRoutes: ReadonlyArray<PlannedRetryRoute> = [],
		moveReason = reason,
		continuation: WriteRootContinuation = {},
		/** An obligation retry: a refused route falls through to the next other-model route, never the failed model. */
		otherModelFallThrough = false,
		/** The attempt held for this retry when it was scheduled. */
		heldSeat: AttemptLedgerSeat | null = null,
	): Promise<void> {
		const controlRoot = rt.control.controlRootOf(run.runId, run.lineage.rootRunId);
		const { signal } = rt.control.cancellationFor(controlRoot);
		if (rt.drain.draining || !rt.retry.retryChainIsLive(run)) {
			rt.retry.retryBackoff.delete(controlRoot);
			const detail = `retry attempt ${attempt} no longer runs: its chain ended`;
			const canceled = signal.aborted || rt.drain.draining || activeRunAborted(run.state);
			suppressRetrySeat(heldSeat, canceled ? "canceled" : "failed", detail);
			if (controlRoot === run.lineage.rootRunId) {
				try {
					rt.runs.settleAssignmentDurably(
						asAssignmentId(controlRoot),
						controlRoot,
						await run.finalPromise,
						canceled ? "canceled" : "failed",
						canceled ? undefined : detail,
					);
				} catch (finalizationError) {
					rt.runs.releaseMemberCapacityDurably(controlRoot);
					assignments.reject(asAssignmentId(controlRoot), finalizationError);
				}
			} else {
				rt.runs.releaseMemberCapacityDurably(controlRoot);
			}
			context.bus.emit("run.progressed", { ...activeRunEventIdentity(run), event: { type: "retry_canceled", attempt } });
			return;
		}
		const excludesHost = decision.excludedRouteParts.includes("host");
		// Record the failed host so placement can choose an eligible survivor.
		const rerouteHops =
			excludesHost && run.host !== null
				? [...(run.req.reroutes ?? []), { attempt, fromHost: run.host.id, toHost: "", reason }]
				: run.req.reroutes;
		const retryReq: DispatchRequest = {
			...run.req,
			...continuation,
			...(rerouteHops !== undefined ? { reroutes: rerouteHops } : {}),
			// A retry that moves the connection names one, which would otherwise read
			// as an operator pin and freeze every later retry in the chain.
			failover: rt.retry.failoverModeFor(run.req),
			requestOrigin: "internal",
			// Policy reads the stamp above; the board still names who asked for the work.
			rootRequestOrigin: run.req.rootRequestOrigin ?? requestOriginFor(run.req),
			routeMove: { fromConnectionId: run.connectionId, fromModelId: run.wireModelId, reason: moveReason },
			routeTried: [...(run.req.routeTried ?? []), { connection: run.connectionId, model: run.wireModelId }],
			// A retry starts with no grants and runs no wider than this attempt.
			...(run.permit !== undefined ? { inheritedPermitAllowance: { ...run.permit.allowance } } : {}),
			lineage: {
				parentRunId: run.runId,
				rootRunId: run.lineage.rootRunId,
				attempt,
				depth: run.lineage.depth,
			},
		};
		// Every retry needs a fresh identity before preparation so its worker and
		// settlement share one run journal, independently of assignment lineage (#434).
		retryReq.runIdHint = newRunId();
		if (heldSeat !== null) retryReq.heldAttempt = { member: heldSeat.member, attempt: heldSeat.attempt };
		let terminal: Promise<RunResult> | undefined;
		/** Set when a refused admission can move the retry on to the next route. */
		let nextRoute: NextRetryRoute | null = null;
		const notRefused =
			(refused: ReadonlyArray<{ connection: string; model: string }>) => (candidate: DispatchFailoverCandidate) =>
				!refused.some((entry) => entry.connection === candidate.connection && entry.model === candidate.model);
		const reasonKey = rt.retry.retryReasonKey(controlRoot, attempt);
		rt.retry.retryReasons.set(reasonKey, reason);
		const retrySamples = routeObserver.snapshot().samplesFor;
		try {
			if (rt.retry.failoverModeFor(run.req) === "approved") {
				const candidates =
					plannedRoutes.length > 0
						? plannedRoutes.map((candidate) => ({ ...candidate }))
						: approvedRetryCandidates(run, decision);
				const candidate = candidates[0] as DispatchFailoverCandidate;
				retryReq.agentId = candidate.agentId;
				retryReq.connection = candidate.connection;
				retryReq.model = candidate.model;
				retryReq.host = candidate.host;
				if (otherModelFallThrough) {
					// The envelope's later other-model candidates, in order, once each.
					let index = 0;
					nextRoute = () => {
						index += 1;
						return candidates[index] ?? null;
					};
				}
				delete retryReq.plannedHost;
			} else {
				// Exact mode freezes the effective first-attempt tuple.
				if (rt.retry.failoverModeFor(run.req) === "none") {
					retryReq.agentId = run.agentId;
					retryReq.connection = run.connectionId;
					retryReq.model = run.wireModelId;
					retryReq.host = run.host?.id ?? "local";
				}
				const plannedRoute = plannedRoutes[0];
				if (plannedRoute !== undefined) {
					retryReq.connection = plannedRoute.connection;
					retryReq.model = plannedRoute.model;
					if (plannedRoute.thinkingLevel !== undefined) retryReq.thinkingLevel = plannedRoute.thinkingLevel;
					else if (plannedRoute.routeResolution !== undefined) delete retryReq.thinkingLevel;
					if (plannedRoute.routeFrom !== undefined) retryReq.routeFrom = plannedRoute.routeFrom;
					if (plannedRoute.routeResolution !== undefined) retryReq.routeResolution = plannedRoute.routeResolution;
					if (otherModelFallThrough) {
						nextRoute = (refused) => {
							const next = nextChainTarget(
								{
									agents,
									getEffectiveSettings,
									providers,
									connectionCooldownReason,
									samplesFor: retrySamples,
									liveRetry: rt.route.liveRetryOrderFor,
								},
								run,
								retryReq,
								{ excludedParts: ["model"], allowed: notRefused(refused) },
							);
							return next === null
								? null
								: {
										connection: next.connection,
										model: next.model,
										...(next.thinkingLevel !== undefined ? { thinkingLevel: next.thinkingLevel } : {}),
										routeFrom: next.routeFrom,
										routeResolution: next.routeResolution,
									};
						};
					}
				}
				// Automatic placement walks `hosts` skipping failed hosts in `reroutes`.
				if (excludesHost) {
					delete retryReq.host;
					delete retryReq.plannedHost;
				}
				const excludesConnection = decision.excludedRouteParts.includes("connection");
				const excludesModel = decision.excludedRouteParts.includes("model");
				if (plannedRoute === undefined && (excludesConnection || excludesModel)) {
					const excludedParts = decision.excludedRouteParts.filter(
						(part): part is "connection" | "model" => part === "connection" || part === "model",
					);
					const alternate = nextChainTarget(
						{
							agents,
							getEffectiveSettings,
							providers,
							connectionCooldownReason,
							samplesFor: retrySamples,
							liveRetry: rt.route.liveRetryOrderFor,
						},
						run,
						retryReq,
						{ excludedParts },
					);
					if (alternate !== null) {
						retryReq.connection = alternate.connection;
						retryReq.model = alternate.model;
						if (alternate.thinkingLevel !== undefined) retryReq.thinkingLevel = alternate.thinkingLevel;
						else delete retryReq.thinkingLevel;
						retryReq.routeFrom = alternate.routeFrom;
						retryReq.routeResolution = alternate.routeResolution;
						nextRoute = (refused) => {
							const next = nextChainTarget(
								{
									agents,
									getEffectiveSettings,
									providers,
									connectionCooldownReason,
									samplesFor: retrySamples,
									liveRetry: rt.route.liveRetryOrderFor,
								},
								run,
								retryReq,
								{ excludedParts, allowed: notRefused(refused) },
							);
							return next === null
								? null
								: {
										connection: next.connection,
										model: next.model,
										...(next.thinkingLevel !== undefined ? { thinkingLevel: next.thinkingLevel } : {}),
										routeFrom: next.routeFrom,
										routeResolution: next.routeResolution,
									};
						};
					} else {
						// One target (or an exhausted chain) means no failover: keep the run's current route.
						retryReq.connection = run.connectionId;
						retryReq.model = run.wireModelId;
					}
				}
				if (decision.excludedRouteParts.includes("runtime")) delete retryReq.workerRuntime;
			}
			const handle = await dispatchRetryAcrossAlternates(run, retryReq, nextRoute, moveReason, signal);
			// A spawned worker can still be opening its running row when cancellation arrives.
			if (signal.aborted && rt.runs.active.get(handle.runId)?.state.stop?.by !== "abort")
				rt.contract.contract.abort(handle.runId);
			// The assignment folds every attempt into one stream with a reset marker.
			const marker: AssignmentAttemptStartEvent = {
				type: "attempt_start",
				attempt,
				runId: handle.runId,
				previousRunId: run.runId,
				reason,
			};
			assignments.attachAttempt(asAssignmentId(run.lineage.rootRunId), handle.events, marker);
			context.bus.emit("run.progressed", {
				...activeRunEventIdentity(run, run.lineage.rootRunId),
				event: marker,
			});
			terminal = handle.finalPromise;
			handle.finalPromise.catch((error) => {
				assignments.reject(asAssignmentId(run.lineage.rootRunId), error);
				reportDispatchDiagnostic(`finalize retry run ${handle.runId}`, error);
			});
		} catch (err) {
			rt.retry.retryReasons.delete(reasonKey);
			rt.retry.retryBackoff.delete(controlRoot);
			if (signal.aborted || rt.drain.draining) {
				suppressRetrySeat(heldSeat, "canceled", `retry attempt ${attempt} canceled during admission`);
				if (controlRoot === run.lineage.rootRunId)
					rt.runs.settleAssignmentDurably(asAssignmentId(controlRoot), controlRoot, await run.finalPromise, "canceled");
				else rt.runs.releaseMemberCapacityDurably(controlRoot);
				context.bus.emit("run.progressed", { ...activeRunEventIdentity(run), event: { type: "retry_canceled", attempt } });
				return;
			}
			const message = err instanceof Error ? err.message : String(err);
			const routesRefused = err instanceof RetryRoutesRefusedError;
			const denial = routesRefused ? message : `retry attempt ${attempt} rejected: ${message}`;
			suppressRetrySeat(heldSeat, routesRefused ? "failed" : "denied_by_policy", denial);
			// Keep the denial visible on headless surfaces and assignment state; a
			// terminal owner states it from the run.failed below in its own words.
			writeHeadlessDiagnostic(`[pancode:dispatch] run ${run.runId}: ${denial}\n`);
			// The last completed attempt remains the immutable terminal evidence.
			try {
				const previousReceipt = await run.finalPromise;
				rt.runs.settleAssignmentDurably(
					asAssignmentId(run.lineage.rootRunId),
					controlRoot,
					previousReceipt,
					"failed",
					denial,
				);
			} catch (finalizationError) {
				assignments.reject(asAssignmentId(run.lineage.rootRunId), finalizationError);
			}
			context.bus.emit("run.failed", {
				runId: run.runId,
				agentId: run.agentId,
				task: run.task,
				...(run.requestOrigin !== undefined ? { requestOrigin: run.requestOrigin } : {}),
				connectionId: run.connectionId,
				wireModelId: run.wireModelId,
				runtimeId: run.runtimeId,
				runtimeKind: run.runtimeKind,
				reason: "retry_denied",
				outcome: (routesRefused ? "failed" : "denied_by_policy") satisfies RunOutcome,
				outcomeDetail: denial,
			});
		}
		await terminal;
	}

	/**
	 * Admit a retry, and when admission refuses its route and `nextRoute` names
	 * another, move on to it. Health is often unknown until admission probes a
	 * connection, so the first alternate in configured order can be down while a
	 * later one is healthy. Each route is tried once and the retry stays one
	 * attempt. Every refusal is journaled on the assignment and named in the
	 * move's reason.
	 */
	async function dispatchRetryAcrossAlternates(
		run: ActiveRun,
		retryReq: DispatchRequest,
		nextRoute: NextRetryRoute | null,
		moveReason: string,
		signal: AbortSignal,
	): ReturnType<typeof rt.drain.dispatch> {
		const refused: Array<{ connection: string; model: string; words: string }> = [];
		for (;;) {
			try {
				signal.throwIfAborted();
				return await rt.drain.dispatch(retryReq, undefined, {
					signal,
					...(run.hostRun === undefined ? {} : { hostRun: run.hostRun }),
				});
			} catch (error) {
				const connection = retryReq.connection;
				const model = retryReq.model;
				if (
					isMeteredApprovalFailure(error) ||
					nextRoute === null ||
					connection === undefined ||
					model === undefined ||
					rt.drain.draining ||
					!rt.retry.retryChainIsLive(run)
				)
					throw error;
				// A route on the failed connection is another model, so the words name the model too.
				const words = routeRefusalWords(connection === run.connectionId ? `${connection}/${model}` : connection, error);
				refused.push({ connection, model, words });
				context.bus.emit("run.progressed", {
					...activeRunEventIdentity(run, run.lineage.rootRunId),
					event: {
						type: "route_refused",
						connectionId: connection,
						modelId: model,
						reason: error instanceof Error ? error.message : String(error),
					},
				});
				const next = nextRoute(refused);
				const skipped = refused.map((entry) => entry.words).join("; ");
				if (next === null) throw new RetryRoutesRefusedError(`no other route would take the retry: ${skipped}`);
				retryReq.connection = next.connection;
				retryReq.model = next.model;
				if (next.thinkingLevel !== undefined) retryReq.thinkingLevel = next.thinkingLevel;
				else delete retryReq.thinkingLevel;
				if (next.agentId !== undefined) retryReq.agentId = next.agentId;
				if (next.host !== undefined) retryReq.host = next.host;
				if (next.routeFrom !== undefined) retryReq.routeFrom = next.routeFrom;
				if (next.routeResolution !== undefined) retryReq.routeResolution = next.routeResolution;
				retryReq.runIdHint = newRunId();
				retryReq.routeMove = {
					fromConnectionId: run.connectionId,
					fromModelId: run.wireModelId,
					reason: `${moveReason}; ${skipped}, so ${next.connection === run.connectionId ? `${next.connection}/${next.model}` : next.connection} took the retry`,
				};
			}
		}
	}

	return {
		approvedRetryCandidates,
		assertRouteWithinApprovedEnvelope,
		executeRetry,
	};
}
