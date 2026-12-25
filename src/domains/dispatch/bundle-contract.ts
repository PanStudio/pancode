// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { randomBytes } from "node:crypto";
import { isAbsolute } from "node:path";
import { ownerIdentity, ownerIsThisProcess } from "../../core/process-identity.js";
import { isSafeId } from "../../core/safe-id.js";
import { warmWorkspaceLedgers } from "../agentives/index.js";
import { activeRunPhase, moveActiveRun } from "./active-run-state.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import type { DispatchContract } from "./contract.js";
import { sealCouncilSynthesis } from "./council-synthesis.js";
import {
	getDetachedBatch,
	listDetachedBatches,
	markDetachedBatchCollected,
	markDetachedBatchOwnerTold,
	registerDetachedBatch,
} from "./detached-batches.js";
import { dispatchBatch } from "./dispatch-batch.js";
import { dispatchDrainAllowanceMs } from "./drain-allowance.js";
import { isFleetRootId } from "./fleet-root-record.js";
import { decideGrantAsMain } from "./grant-decision.js";
import { ledgerAssignment } from "./ledger-assignment.js";
import { createLiveCollectiveRegistry } from "./live-collectives.js";
import {
	getDispatchReservation,
	releaseDispatchReservation,
	rollbackDispatchReservation,
	rollbackUnconsumedDispatchReservation,
} from "./reservation-store.js";
import { isSafeRunId } from "./run-id.js";
import { subscribeRunRegistry } from "./state.js";
import { type RunResult, runKindSupportsLiveSteering } from "./types.js";
import { cleanupWorkerControlDir, initWorkerControlDir } from "./worker-control-mailbox.js";
import { discardWarmWorkers, spawnNativeWorker, warmNativeWorkers } from "./worker-spawn.js";

/**
 * Verify that the resolved target run belongs to `sessionId` (and to this process when checked via ledger),
 * so a process that switched sessions never mints or honors worker-control actions for another session's run.
 */
export function runOwnedBySession(rt: DispatchRuntime, runId: string, rootRunId: string, sessionId: string): boolean {
	const live = rt.control.currentAssignmentRun(runId);
	if (live !== null) {
		return live.req.ownerSessionId === sessionId;
	}
	const queued = rt.capacity.pendingCapacity.get(rootRunId);
	if (queued !== undefined) {
		return queued.identity.sessionId === sessionId;
	}
	const row = rt.runs.ledger?.get(runId) ?? rt.runs.ledger?.get(rootRunId) ?? null;
	if (row === null || row.sessionId !== sessionId) return false;
	return row.owner === undefined || ownerIsThisProcess(row.owner);
}

export function createDispatchContractSurface(rt: DispatchRuntime) {
	const { context, options } = rt;
	const {
		agents,
		assignments,
		collectReproducibility,
		getEffectiveSettings,
		getProtectedArtifactState,
		now,
		safety,
		scheduling,
		connectionBreaker,
		workerControl,
	} = rt.core;
	// Every member is built, so the deferred contract (deferred-contract.ts) can answer each one from this surface.
	const contract: Required<DispatchContract> = {
		awaitStartupRecovery: rt.recovery.awaitStartupRecovery,
		settleDeadRuns: rt.recovery.settleDeadRuns,
		agentTraits: (agentId) => agents.getSpec(agentId)?.traits ?? [],
		warmRouteHistory: rt.host.warmRouteHistory,
		drainAllowanceMs: dispatchDrainAllowanceMs,
		publishesProgress: true,
		ownsProgressBus: (bus) => bus === context.bus,
		preview: rt.route.previewAdmission,
		beginPreviewWave: rt.route.beginPreviewWave,
		workerRouteHints: rt.route.workerRouteHints,
		budgetEconomics: rt.budget.budgetEconomics,
		primeRouteQuota: rt.quota.primeRouteQuota,
		derivedGrants: (req) => rt.preview.previewFixedStages(req, getEffectiveSettings()).grants,
		planAgentSelection: rt.route.planAgentSelection,
		collectives: createLiveCollectiveRegistry(),
		reservations: {
			prepare: rt.capacity.prepareReservation,
			release: (ownerId) => releaseDispatchReservation(ownerId, now()),
			rollback: (ownerId) => rollbackDispatchReservation(ownerId, now()),
			rollbackUnconsumed: (ownerId) => rollbackUnconsumedDispatchReservation(ownerId, now()),
			get: getDispatchReservation,
		},
		costCeilingUsd: () => scheduling.ceilingUsd(),
		maxWorkers: () => rt.capacity.configuredGlobalCapacity(getEffectiveSettings()),
		protectedArtifactState: () => getProtectedArtifactState(),
		landKeptTask: rt.grants.landKeptTask,
		discardKeptTasks: rt.grants.discardKeptTasks,
		dispatch: rt.drain.dispatch,
		dispatchBatch: (reqs, preparation) =>
			dispatchBatch({ contract, dispatch: rt.drain.dispatch, getEffectiveSettings }, reqs, preparation),
		sealCouncilSynthesis: (input) =>
			sealCouncilSynthesis(
				{
					collectReproducibility,
					context,
					requireLedger: rt.runs.requireLedger,
					sinklessRunContext: rt.route.sinklessRunContext,
				},
				input,
			),
		owner: () => {
			// Only a configured absolute root adds a location ownership cannot derive.
			const worktreeRoot = getEffectiveSettings()?.fleet?.worktrees?.root;
			const sessionId = options?.getSessionId?.() ?? null;
			const ancestorSessionIds = sessionId === null ? [] : rt.control.ownerAncestors(sessionId);
			return {
				sessionId,
				cwd: process.cwd(),
				...(worktreeRoot !== undefined && isAbsolute(worktreeRoot) ? { worktreeRoot } : {}),
				...(ancestorSessionIds.length > 0 ? { ancestorSessionIds } : {}),
			};
		},
		listRuns(status, where) {
			return rt.runs.requireLedger().list({
				...(status ? { status } : {}),
				...(where ? { where } : {}),
			});
		},
		subscribeChanges(listener) {
			const unsubscribes = [
				context.bus.subscribe("run.enqueued", listener),
				context.bus.subscribe("run.started", listener),
				context.bus.subscribe("run.completed", listener),
				context.bus.subscribe("run.failed", listener),
				context.bus.subscribe("approval.requested", listener),
				context.bus.subscribe("approval.resolved", listener),
			];
			try {
				unsubscribes.push(assignments.onSettle(listener), subscribeRunRegistry(listener));
			} catch (error) {
				for (const unsubscribe of unsubscribes) unsubscribe();
				throw error;
			}
			return () => {
				for (const unsubscribe of unsubscribes.splice(0)) unsubscribe();
			};
		},
		getRun(runId) {
			if (!rt.runs.ledger) return null;
			return rt.runs.ledger.get(runId);
		},
		observedRunWrites(runId) {
			// A run this process never finalized, or finalized long enough ago to
			// have been evicted, is unknown rather than silent, so both answer null.
			const attribution = rt.runs.runWriteAttributions.get(runId);
			return attribution?.complete === true ? [...attribution.recorded] : null;
		},
		observedRunWriteAttribution(runId) {
			const attribution = rt.runs.runWriteAttributions.get(runId);
			if (attribution === undefined) return null;
			return {
				recorded: [...attribution.recorded],
				complete: attribution.complete,
				downgrades: attribution.downgrades?.map((entry) => ({ ...entry })) ?? [],
			};
		},
		assignments: {
			get: (id) => assignments.get(rt.control.assignmentRootFor(id)),
			getStored(id) {
				const root = rt.control.assignmentRootFor(id);
				// A playbook step shares its fleet root's lineage, not its assignment: the step answers for itself.
				if (root !== id && isFleetRootId(root)) return ledgerAssignment(id, rt.runs.ledger?.get(id)?.ledgerLocator);
				const recorded = ledgerAssignment(root, rt.runs.ledger?.get(root)?.ledgerLocator);
				const live = assignments.get(root);
				// A dispatch that never got a ledger seat is known only to the process that holds it.
				if (recorded === null) {
					return live === null
						? null
						: {
								assignmentId: live.id,
								attempts: live.attempts.map((attempt) => attempt.runId),
								terminalRunId: live.status === "running" ? null : (live.terminalReceipt?.runId ?? null),
								status: live.status,
							};
				}
				// An attempt's end lands before this process decides whether to retry it, so its own live assignment answers.
				return live?.status === "running" ? { ...recorded, terminalRunId: null, status: "running" } : recorded;
			},
			flushWrites: rt.runs.flushDurableWrites,
		},
		async drainMember(runId) {
			const root = rt.control.controlRootFor(runId);
			const errors: unknown[] = [];
			while (true) {
				const pending = [...(rt.control.memberWork.get(root) ?? [])];
				const live = rt.control.currentAssignmentRun(runId);
				if (live !== null) pending.push(live.finalPromise);
				if (pending.length === 0) break;
				for (const result of await Promise.allSettled(pending)) {
					if (result.status === "rejected" && !errors.includes(result.reason)) errors.push(result.reason);
				}
			}
			if (errors.length === 1) throw errors[0];
			if (errors.length > 1) throw new AggregateError(errors, "dispatch member drain failed", { cause: errors[0] });
		},
		async waitForMember(runId) {
			const root = rt.control.controlRootFor(runId);
			// Concurrent collectors share the ordered chain, including retries added while they drain.
			const chain = rt.control.controlAttempts.get(root)?.chain;
			try {
				await contract.drainMember?.(runId);
			} finally {
				rt.control.retireMember(root);
			}
			const receipts: RunResult[] = chain?.flatMap(({ receipt }) => (receipt ? [receipt] : [])) ?? [];
			const receipt = receipts.at(-1);
			if (receipt === undefined) throw new Error(`dispatch: member '${runId}' has no terminal run result`);
			return { receipt, receipts };
		},
		abort(runId, reason) {
			const run = rt.control.currentAssignmentRun(runId);
			if (run?.state.at === "sealing") {
				const rootRunId = rt.control.controlRootFor(runId);
				// Stop any subsequent retry of this control root even though the sealing attempt itself can no longer cancel.
				rt.control.recordCancellation(rootRunId, reason);
				return "too_late";
			}
			// A run another PanCode process owns: its owner takes the durable cancel request and seals it canceled.
			if (run === null && rt.grants.crossProcessFleet.cancelForeign(runId, reason?.detail ?? null)) return;
			const rootRunId = rt.control.controlRootFor(runId);
			if (run === null && rt.runs.isSettlingAssignment(rootRunId)) {
				rt.control.recordCancellation(rootRunId, reason);
				return "too_late";
			}
			rt.control.recordCancellation(rootRunId, reason);
			if (reason?.cause === "steer") rt.control.steerCanceledRoots.add(rootRunId);
			const queued = rt.capacity.pendingCapacity.get(rootRunId);
			// A fleet member waits for its own slot under its control root without a queued row; with no live
			// attempt, its admission request is the only thing to cancel.
			if (queued === undefined && run === null) rt.capacity.capacityAdmission.cancel(rootRunId);
			else if (queued !== undefined && rt.capacity.capacityAdmission.cancel(rootRunId)) {
				context.bus.emit(
					"run.aborted",
					{
						source: "dispatch_abort",
						runId: rootRunId,
						startedAt: null,
						elapsedMs: null,
						reason: reason?.detail ?? "operator abort while waiting for an endpoint slot",
					},
					rt.runs.runContext(rootRunId),
				);
			}
			const assignment = assignments.get(rootRunId);
			if (assignment?.status === "running") assignments.cancel(assignment.id);
			rt.retry.cancelQueuedRetriesForRoot(rootRunId);
			if (!run) return;
			// A run that is already stopping keeps its first cause; this call still ended its retries above.
			if (!moveActiveRun(run, { type: "abort", reason: reason ?? null })) return;
			rt.runs.emitRunAborted(run, "dispatch_abort");
			rt.grants.grantBroker.revokeRun(run.runId, "the run was cancelled");
			if (run.state.at !== "working") return;
			try {
				run.abort();
			} catch {
				// child may already be gone
			}
		},
		canceledBySteer(runId) {
			try {
				return rt.control.steerCanceledRoots.has(rt.control.controlRootFor(runId));
			} catch {
				return false;
			}
		},
		steer(runId, text) {
			const trimmed = text.trim();
			if (trimmed.length === 0) {
				throw new Error("steer: empty message");
			}
			const run = rt.control.currentAssignmentRun(runId);
			if (!run) {
				throw new Error(`steer: run or assignment '${runId}' is not active; only running HTTP/SDK workers accept guidance`);
			}
			if (run.state.stop !== null) {
				throw new Error(`steer: run '${runId}' is ${activeRunPhase(run.state)} and cannot be steered`);
			}
			if (!run.steer) {
				if (runKindSupportsLiveSteering(run.runtimeKind)) {
					throw new Error(`steer: run '${runId}' (${run.runtimeKind}:${run.runtimeId}) has no input channel`);
				}
				throw new Error(`steer: run '${runId}' (${run.runtimeKind}:${run.runtimeId}) does not support live steering`);
			}
			if (!run.steer(trimmed)) {
				if (run.runtimeKind === "acp-delegation") {
					throw new Error(
						`steer: run '${runId}' (${run.runtimeKind}:${run.runtimeId}) no longer accepts input; the delegated agent has no turn running that takes guidance`,
					);
				}
				throw new Error(`steer: run '${runId}' no longer accepts input; the worker has exited or its stdin is closed`);
			}
		},
		workerPermissionRefusal(runId, requestId) {
			const holder = rt.grants.foreignAskOwner(runId, requestId);
			return holder === null ? null : rt.grants.heldAskRefusal(holder, runId);
		},
		resolveWorkerPermission(runId, requestId, decision) {
			const refusal = contract.workerPermissionRefusal?.(runId, requestId) ?? null;
			if (refusal !== null) throw new Error(`resolveWorkerPermission: ${refusal}`);
			// A brokered request is decided against its record: the operator's
			// answer is bound to the attempt and argument digest the worker parked.
			const brokered = rt.grants.grantBroker.get(requestId);
			if (brokered !== null) {
				const elsewhere = rt.grants.answeredElsewhere.get(requestId);
				const result = rt.grants.grantBroker.decide(requestId, {
					decision,
					issuer: "operator",
					runId,
					...(elsewhere !== undefined ? { reason: rt.grants.answeredElsewhereReason(decision, elsewhere) } : {}),
				});
				if (!result.ok) throw new Error(`resolveWorkerPermission: ${result.reason}`);
				return;
			}
			// An ask another PanCode process holds: the answer goes to its run directory, and that process applies it.
			if (rt.grants.crossProcessFleet.answerForeign(runId, requestId, decision)) return;
			if (rt.grants.workerApprovalWindows.isExpired(requestId)) {
				throw new Error(`resolveWorkerPermission: run '${runId}' no longer accepts input for this ask; its window ended`);
			}
			const run = rt.control.currentAssignmentRun(runId);
			if (!run) {
				throw new Error(
					`resolveWorkerPermission: run or assignment '${runId}' is not active; only running native workers accept permission decisions`,
				);
			}
			if (run.state.stop !== null) {
				throw new Error(
					`resolveWorkerPermission: run '${runId}' is ${activeRunPhase(run.state)} and cannot resolve permissions`,
				);
			}
			if (!run.resolvePermission) {
				throw new Error(
					`resolveWorkerPermission: run '${runId}' (${run.runtimeKind}) has no input channel; only native workers accept permission decisions`,
				);
			}
			if (!run.resolvePermission(requestId, decision)) {
				throw new Error(
					`resolveWorkerPermission: run '${runId}' no longer accepts input; the worker has exited or its stdin is closed`,
				);
			}
			// Answered, so the window cannot send a timeout denial after this.
			rt.grants.workerApprovalWindows.settle(requestId);
		},
		workerPermissionWindow: (requestId) => rt.grants.workerApprovalWindows.read(requestId),
		workerRunEndsWithTurn: (runId) => {
			const run = rt.control.currentAssignmentRun(runId);
			if (run === null || run.requestOrigin !== "agent" || run.detached === true) return false;
			// A dispatch moved to the background belongs to its batch, beyond the turn that started it.
			const assignmentId = run.lineage.rootRunId;
			return !listDetachedBatches().some((batch) => batch.runs.some((entry) => entry.assignmentId === assignmentId));
		},
		holdWorkerPermission: (requestId) => rt.grants.workerApprovalWindows.hold(requestId),
		warmWorkers(count, api) {
			if (count === 0) return discardWarmWorkers();
			if (rt.drain.draining || rt.core.spawnWorker !== spawnNativeWorker) return;
			const settings = getEffectiveSettings();
			if (settings?.safety.workerIsolation === "process") return;
			const wanted = Math.min(count, rt.capacity.configuredLocalCapacity(settings).limit);
			// Every worker's prompt shows the workspace's shared findings, and the session's first read of them is slow.
			// A list that cannot be read is reported by the prompt that needs it.
			if (warmNativeWorkers(wanted, api)) warmWorkspaceLedgers(process.cwd()).catch(() => undefined);
		},
		workerRunShellConfined: (runId) => rt.control.currentAssignmentRun(runId)?.shellConfined === true,
		restartWorkerPermission: (requestId) => rt.grants.workerApprovalWindows.restart(requestId),
		grants: {
			list(filter = {}) {
				return rt.grants.grantBroker
					.list({
						...(filter.sessionId !== undefined ? { sessionId: filter.sessionId } : {}),
						...(filter.runId !== undefined ? { runId: filter.runId } : {}),
						...(filter.pendingOnly === true ? { state: "pending" as const } : {}),
					})
					.map(rt.grants.grantView);
			},
			get(requestId) {
				const record = rt.grants.grantBroker.get(requestId);
				return record === null ? null : rt.grants.grantView(record);
			},
			onPending(listener) {
				rt.grants.grantPendingListeners.add(listener);
				return () => {
					rt.grants.grantPendingListeners.delete(listener);
				};
			},
			decideAsMain: (input) =>
				decideGrantAsMain(
					{
						foreignAskOwner: rt.grants.foreignAskOwner,
						grantAttended: rt.grants.grantAttended,
						grantBroker: rt.grants.grantBroker,
						grantView: rt.grants.grantView,
						heldAskRefusal: rt.grants.heldAskRefusal,
						safety,
					},
					input,
				),
		},
		detached: {
			// A call that names no session still sits on this session's ledger, so its batch belongs to this session.
			register: (input) =>
				registerDetachedBatch({ ...input, sessionId: input.sessionId ?? options?.getSessionId?.() ?? null }),
			get: getDetachedBatch,
			list: listDetachedBatches,
			markCollected: markDetachedBatchCollected,
			markOwnerTold: markDetachedBatchOwnerTold,
		},
		snapshot: rt.runs.snapshot,
		routeBreakers: () =>
			connectionBreaker.snapshot().map((route) => {
				const [connectionId = "", runtimeId = "", wireModelId = ""] = route.key.split("\0");
				return {
					connectionId,
					runtimeId,
					wireModelId,
					state: route.state,
					remainingMs: route.remainingMs,
					reason: route.reason,
					consecutiveFailures: route.consecutiveFailures,
				};
			}),
		mintWorkerControlToken(runId) {
			if (rt.drain.draining || !isSafeRunId(runId)) return null;
			const sessionId = options?.getSessionId?.() ?? null;
			if (sessionId === null || !isSafeId(sessionId)) return null;
			let rootRunId: string;
			try {
				rootRunId = rt.control.controlRootFor(runId);
			} catch {
				return null;
			}
			if (!runOwnedBySession(rt, runId, rootRunId, sessionId)) return null;
			if (workerControl.token !== null && workerControl.sessionId !== null && workerControl.sessionId !== sessionId) {
				cleanupWorkerControlDir(workerControl.sessionId);
				workerControl.token = null;
				workerControl.sessionId = null;
				workerControl.owner = null;
			}
			if (workerControl.token === null) {
				const owner = ownerIdentity();
				if (initWorkerControlDir(sessionId, owner) === null) return null;
				workerControl.token = randomBytes(32).toString("hex");
				workerControl.sessionId = sessionId;
				workerControl.owner = owner;
			}
			workerControl.idleUntil = null;
			rt.heartbeat.ensureWorkerControlPolling();
			return workerControl.token;
		},
		drain: rt.drain.drain,
	};

	return {
		contract,
	};
}
