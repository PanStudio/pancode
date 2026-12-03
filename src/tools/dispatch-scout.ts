// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Authenticated two-call Scout continuation protocol and the dependency plan runner it shares with model-authored DAGs. */

import { appendUnrunPackageChecksNote } from "../core/host-verification.js";
import { renderUsdLimit } from "../core/telemetry/render.js";
import type { ScoutResult } from "../domains/agents/result-contract-types.js";
import type { AgentSpec } from "../domains/agents/spec.js";
import type { DispatchContract, DispatchPlanTaskResolution, DispatchRequest } from "../domains/dispatch/contract.js";
import type { ExecutionPlan } from "../domains/dispatch/execution-plan.js";
import { executePlan } from "../domains/dispatch/execution-scheduler.js";
import { revisedStepRequest } from "../domains/dispatch/live-collectives.js";
import type { RunEnvelope, RunResult } from "../domains/dispatch/types.js";
import { sessionLedgerId } from "./dispatch-call.js";
import type { ResolvedDispatchPlanArtifact } from "./dispatch-plan.js";
import { validateScoutSource } from "./dispatch-scout-admission.js";
import { finishedRun } from "./worker-evidence.js";

export type ScoutTransitionDetail =
	| {
			kind: "settled";
			sourceRunId: string;
			sourceRunDigest: string;
			findings: ScoutResult["findings"];
	  }
	| {
			kind: "proposed";
			sourceRunId: string;
			sourceRunDigest: string;
			subtaskCount: number;
			continueWith: { from_scout: { run_id: string; run_digest: string } };
	  };

export function scoutTransitionDetail(input: {
	receipt: RunResult;
	envelope: RunEnvelope;
	agentSpecs: ReadonlyArray<AgentSpec>;
}): ScoutTransitionDetail | null {
	try {
		const source = validateScoutSource(finishedRun(input.receipt), input.envelope, input.agentSpecs);
		return source.scout.needsSplit
			? {
					kind: "proposed",
					sourceRunId: source.run.runId,
					sourceRunDigest: source.run.digest,
					subtaskCount: source.scout.proposedSubtasks.length,
					continueWith: {
						from_scout: { run_id: source.run.runId, run_digest: source.run.digest },
					},
				}
			: {
					kind: "settled",
					sourceRunId: source.run.runId,
					sourceRunDigest: source.run.digest,
					findings: source.scout.findings.map((finding) => ({ ...finding })),
				};
	} catch {
		return null;
	}
}

/** Every step of a sealed dependency plan, Scout continuation or model-authored batch, holds the grant it was approved under. */
export function dependencyPlanAuthorityGranted(
	artifact: ResolvedDispatchPlanArtifact,
	operatorApproved: boolean,
	yolo: boolean,
): boolean {
	return artifact.tasks.every(
		(task) =>
			task.authorityGrant !== null &&
			((task.authorityGrant.basis === "operator-plan-approval" && operatorApproved) ||
				(task.authorityGrant.basis === "yolo-policy" && yolo)),
	);
}

/**
 * The route a step's live preview must still resolve to: the shared resolver's selection for a Scout successor, the
 * task's own approved route for a model-authored dependency plan.
 */
function approvedRouteHolds(
	artifact: ResolvedDispatchPlanArtifact,
	task: ResolvedDispatchPlanArtifact["tasks"][number],
	resolution: DispatchPlanTaskResolution,
): boolean {
	const node = resolution.node;
	if (node.kind !== task.nodeKind || node.host !== task.nodeHost) return false;
	if (artifact.source?.kind !== "scout-transition") {
		return (
			resolution.agentId === task.agent &&
			resolution.connectionId === task.connection &&
			resolution.wireModelId === task.model &&
			node.id === task.node
		);
	}
	const approved = task.agentDecision?.selected;
	return (
		approved !== undefined &&
		resolution.agentId === approved.agentId &&
		resolution.specFingerprint === approved.specFingerprint &&
		resolution.connectionId === approved.connectionId &&
		resolution.wireModelId === approved.modelId &&
		resolution.runtimeId === approved.runtimeId &&
		node.id === approved.nodeId &&
		resolution.thinkingLevel === (approved.thinkingLevel ?? null) &&
		resolution.toolSignature === approved.toolSignature &&
		resolution.endpointIdentityHash === approved.endpointIdentityHash &&
		resolution.settingsFingerprint === approved.settingsFingerprint
	);
}

/** Execute one already-authenticated dependency plan through the shared scheduler. */
export async function runDependencyPlan<T, S>(input: {
	dispatch: Pick<DispatchContract, "abort" | "collectives" | "dispatch" | "owner" | "preview" | "reservations">;
	plan: ExecutionPlan;
	artifact: ResolvedDispatchPlanArtifact;
	requests: ReadonlyArray<DispatchRequest>;
	reservationOwnerId: string;
	ownerSessionId?: string | null;
	signal?: AbortSignal;
	register(
		handle: Awaited<ReturnType<DispatchContract["dispatch"]>>,
		agentId: string,
	): Promise<{ receipt: RunResult; summary: S }>;
	complete(receipt: RunResult, summary: S): { value: T; integrityValid: boolean };
}): Promise<{ runs: T[]; skipped: ReadonlyArray<string>; collectiveId?: string; ledgerId?: string }> {
	const assignmentDeadlineAt = input.artifact.deadlineMs === null ? undefined : Date.now() + input.artifact.deadlineMs;
	const completedByStep = new Map<string, T>();
	const stepOrder: string[] = input.plan.steps.map((step) => step.id);
	let collectiveId: string | undefined;
	let ledgerId: string | undefined;
	let planReserved = false;
	const heldCostByOwner = new Map<string, number>();
	const resolutionByStep = new Map<string, DispatchPlanTaskResolution>();
	const resolutionOf = (stepId: string): DispatchPlanTaskResolution => {
		const resolution = resolutionByStep.get(stepId);
		if (resolution === undefined) throw new Error(`plan step '${stepId}' was not preflighted`);
		return resolution;
	};
	const byStep = new Map<
		string,
		{ task: ResolvedDispatchPlanArtifact["tasks"][number] | null; request: DispatchRequest }
	>(
		input.artifact.tasks.flatMap((task, index) => {
			const request = input.requests[index];
			return task.stepId === null || request === undefined ? [] : [[task.stepId, { task, request }] as const];
		}),
	);
	const result = await executePlan(
		input.plan,
		{
			...(input.dispatch.collectives !== undefined ? { collectives: input.dispatch.collectives } : {}),
			ownerSessionId: input.ownerSessionId ?? input.dispatch.owner?.().sessionId ?? null,
			onCollectiveOpened(handle) {
				collectiveId = handle.collectiveId;
				ledgerId = handle.ledgerId;
			},
			onEditAddStep(step, request) {
				if (request !== undefined) {
					byStep.set(step.id, { task: null, request: structuredClone(request) });
					if (!stepOrder.includes(step.id)) stepOrder.push(step.id);
				}
			},
			onEditRollbackStep(stepId) {
				byStep.delete(stepId);
				const idx = stepOrder.indexOf(stepId);
				if (idx !== -1) stepOrder.splice(idx, 1);
			},
			onEditReviseStep(step, change) {
				const existing = byStep.get(step.id);
				if (existing === undefined) return;
				byStep.set(step.id, { ...existing, request: revisedStepRequest(existing.request, step, change) });
			},
			preflight(step) {
				const bound = byStep.get(step.id);
				if (bound?.request === undefined) throw new Error(`plan step '${step.id}' has no trusted request`);
				const resolution = input.dispatch.preview?.(bound.request);
				if (resolution === undefined) throw new Error(`plan step '${step.id}' cannot be preflighted`);
				if (bound.task !== null && !approvedRouteHolds(input.artifact, bound.task, resolution)) {
					throw new Error(`plan step '${step.id}' drifted from its approved route`);
				}
				resolutionByStep.set(step.id, resolution);
				return { step, costUpperBoundUsd: resolution.costUpperBoundUsd, nodeId: resolution.node.id };
			},
			// The plan's own reservation was prepared at admission. A live addition or restart gets a reservation of its
			// own, so its members exist to be consumed and a refused edit rolls back only what it reserved; the approved
			// ceiling bounds everything the plan holds, a restart's new attempt on top of the one it replaced.
			reserve(reservedPlan, admissions) {
				const cost = admissions.reduce((sum, admission) => sum + admission.costUpperBoundUsd, 0);
				const ceilingUsd = input.artifact.costCeilingUsd;
				const heldUsd = [...heldCostByOwner.values()].reduce((sum, usd) => sum + usd, 0);
				if (!planReserved) {
					if (!Number.isFinite(cost) || (ceilingUsd > 0 && cost > ceilingUsd)) {
						throw new Error("dependency plan drifted above its approved cost ceiling");
					}
					planReserved = true;
					heldCostByOwner.set(input.reservationOwnerId, cost);
					return { ownerId: input.reservationOwnerId };
				}
				if (!Number.isFinite(cost) || (ceilingUsd > 0 && heldUsd + cost > ceilingUsd)) {
					throw new Error(
						`dependency plan edit refused: the plan would hold ${renderUsdLimit(heldUsd + cost)} against its approved cost ceiling of ${renderUsdLimit(ceilingUsd)}`,
					);
				}
				const reservations = input.dispatch.reservations;
				if (reservations === undefined) throw new Error("dependency plan edit refused: reservations are unavailable");
				const record = reservations.prepare({
					topology: "parallel",
					tasks: admissions.map(({ step }) => ({
						memberId: step.id,
						wave: Math.max(
							0,
							reservedPlan.waves.findIndex((wave) => wave.includes(step.id)),
						),
						resolution: resolutionOf(step.id),
					})),
				});
				heldCostByOwner.set(record.ownerId, cost);
				return { ownerId: record.ownerId };
			},
			ledgerId: sessionLedgerId(input.dispatch, null),
			async run(step, handoffs, reservation, place) {
				const bound = byStep.get(step.id);
				if (bound?.request === undefined) throw new Error(`plan step '${step.id}' has no trusted request`);
				const request: DispatchRequest = {
					...bound.request,
					predecessorHandoffs: handoffs,
					reservation,
					...(assignmentDeadlineAt === undefined ? {} : { assignmentDeadlineAt }),
					...place,
				};
				const handle = await input.dispatch.dispatch(request);
				return {
					assignmentId: handle.runId,
					result: input.register(handle, request.agentId).then(({ receipt, summary }) => {
						const completed = input.complete(receipt, summary);
						completedByStep.set(step.id, completed.value);
						return {
							stepId: step.id,
							assignmentId: handle.runId,
							terminalRunId: receipt.runId,
							runDigest: receipt.digest,
							output: appendUnrunPackageChecksNote(receipt),
							succeeded: receipt.exitCode === 0 && (receipt.outcome === undefined || receipt.outcome === "succeeded"),
							integrityValid: completed.integrityValid,
						};
					}),
				};
			},
			cancel: (assignmentId, reason) => input.dispatch.abort(assignmentId, reason),
			release: (ownerId) => {
				heldCostByOwner.delete(ownerId);
				input.dispatch.reservations?.release(ownerId);
			},
			releaseUnconsumed: (ownerId) => input.dispatch.reservations?.rollbackUnconsumed(ownerId),
		},
		input.signal,
	);
	return {
		runs: stepOrder.flatMap((id) => {
			const completed = completedByStep.get(id);
			return completed === undefined ? [] : [completed];
		}),
		skipped: result.skipped,
		...(collectiveId === undefined ? {} : { collectiveId }),
		...(ledgerId === undefined ? {} : { ledgerId }),
	};
}
