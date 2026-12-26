// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { telemetryHub } from "../../../core/telemetry/hub.js";
import { telemetryJournalPath, telemetryRunDirectory } from "../../../core/telemetry/paths.js";
import { pancodeStateDir } from "../../../core/xdg.js";
import {
	type ExecutionPlan,
	type ExecutionPlanAgentStep,
	type ExecutionPlanStep,
	executionPlanAncestors,
	spliceExecutionPlan,
} from "../execution-plan.js";
import { requestRunRole } from "../execution-role.js";
import type { ExecutionLoopDecision, ExecutionLoopDecisionInput, ExecutionStepResult } from "../execution-scheduler.js";
import { fleetStepEntryDigest } from "../fleet-event-journal.js";
import { loopGateNotice } from "../fleet-gate.js";
import { fleetGateCorrelation, type StepRun } from "../fleet-step-run.js";
import { decideReviewGate, materializePendingGateDecision, stagePendingGateDecision } from "../gate-decisions.js";
import { captureWorkspaceCheckpoint, workspaceCheckpointRef } from "../workspace-checkpoint.js";
import type { FleetRunScope } from "./scope.js";

export async function decideFleetLoop(
	fleet: Pick<
		FleetRunScope,
		"receiptsByStep" | "fleetRootId" | "replayed" | "rootTelemetry" | "notice" | "livePlan" | "independentReviewFresh"
	>,
	{ loop, step, attempt, terminalAttempt, result: stepResult }: ExecutionLoopDecisionInput,
): Promise<ExecutionLoopDecision> {
	const { receiptsByStep, fleetRootId, replayed, rootTelemetry, notice } = fleet;
	// The coordinator's review policy: pass ends the loop, a failure with
	// attempts left earns one repair, and the same failure at the bound is
	// the terminal answer. `revise` is never a verdict the reviewed model
	// authors.
	const decider = receiptsByStep.get(step.id);
	// The subject is the work under review: the most recent agent run
	// upstream of this verification. A direct dependency is not enough,
	// because a loop's declared dependency is another loop's deterministic
	// check, which produced no receipt at all. A rootless check step (no
	// upstream steps in the plan, such as `review-fix` cycle 1 reviewing
	// uncommitted checkout work) has no subject run and is judged against
	// the decider alone.
	const ancestors = executionPlanAncestors(fleet.livePlan, step.id);
	let subject: StepRun | undefined;
	for (const [stepId, receipt] of receiptsByStep) {
		if (ancestors.has(stepId)) subject = receipt;
	}
	if (decider === undefined || (ancestors.size > 0 && subject === undefined)) {
		return {
			resolved: false,
			findings: null,
			needsDecision: `loop '${loop.id}' cycle ${attempt} has no sealed reviewer or subject run record`,
		};
	}
	const correlation =
		subject === undefined
			? { agent: false, connection: false, modelFamily: false, runtime: false, host: false, independent: true }
			: fleetGateCorrelation(subject, decider);
	const decided = decideReviewGate({
		group: `${fleetRootId}:${loop.id}`,
		cycle: attempt,
		terminalCycle: terminalAttempt,
		subjects: subject === undefined ? [] : [{ runId: subject.runId, digest: subject.digest }],
		decider: { runId: decider.runId, digest: decider.digest },
		correlation,
		// A taken-over review is judged by its sealed report; the copy in the fleet record on disk proves nothing.
		output: replayed.has(step.id) ? (decider.finalReport ?? "") : stepResult.output,
		reviewer: decider.inspection,
	});
	fleet.independentReviewFresh = decided.verdict === "pass" && correlation.independent;
	if (!replayed.has(step.id)) {
		const staged = stagePendingGateDecision(decided.draft, { telemetry: rootTelemetry.context });
		const { path: decisionPath } = await materializePendingGateDecision(staged);
		notice(loopGateNotice(loop.id, attempt, decided, decisionPath), "gate");
	}
	return { resolved: decided.verdict === "pass", findings: decided.findings, needsDecision: decided.needsDecision };
}

/**
 * Put the fleet's verdict on a step into the root's journal. The step's own run or command may have ended well while the
 * step broke its boundary or its gate, and a resume takes over only what this record says succeeded.
 */
export async function journalStepVerdict(
	rootTelemetry: FleetRunScope["rootTelemetry"],
	stepId: string,
	{ terminalRunId, succeeded, boundaryViolated }: ExecutionStepResult,
): Promise<void> {
	const verdict = {
		stepId,
		runId: terminalRunId,
		succeeded,
		...(boundaryViolated === true ? { boundaryViolated } : {}),
	};
	if (!telemetryHub().emit("fleet_step.settled", verdict, rootTelemetry.context))
		throw new Error(`the verdict on fleet step '${stepId}' could not be enqueued`);
	await rootTelemetry.flush();
}

export async function onFleetStepSettled(
	fleet: Pick<
		FleetRunScope,
		| "rootTelemetry"
		| "fleetRunRecord"
		| "fleetRootId"
		| "workspaceRoot"
		| "notice"
		| "writeManifest"
		| "events"
		| "rootJournalPath"
		| "unrecordedSettles"
	>,
	step: ExecutionPlanStep,
	stepResult: ExecutionStepResult,
): Promise<void> {
	const {
		fleetRunRecord,
		fleetRootId,
		workspaceRoot,
		notice,
		writeManifest,
		events,
		rootJournalPath,
		unrecordedSettles,
	} = fleet;
	// A revalidation settles its step again; the cycle's checkpoint stays the
	// tree the cycle itself was checked on.
	const revalidation = fleetRunRecord.steps.some((recorded) => recorded.stepId === step.id);
	if (step.loop?.role === "check" && !revalidation) {
		const ref = workspaceCheckpointRef("loop", `${fleetRootId}:${step.loop.loopId}:${step.loop.attempt}`);
		await captureWorkspaceCheckpoint(
			workspaceRoot,
			ref,
			`Fleet ${fleetRootId} loop ${step.loop.loopId} cycle ${step.loop.attempt}`,
		);
		stepResult.workspaceCheckpoint = ref;
		notice(`loop ${step.loop.loopId} cycle ${step.loop.attempt} checkpoint=${ref}`, "gate");
	}
	await journalStepVerdict(fleet.rootTelemetry, step.id, stepResult);
	const entry = { stepId: step.id, result: stepResult };
	fleetRunRecord.steps.push(entry);
	const manifestStepCount = fleetRunRecord.steps.length;
	const writtenDigest = writeManifest();
	// Each settled step checkpoints the manifest just written. Later settles
	// rewrite the file, so the entry digest and its position are what a
	// reader can still check against any later version of the record.
	events.append({
		type: "step_settled",
		stepId: step.id,
		kind: step.kind,
		succeeded: stepResult.succeeded,
		integrityValid: stepResult.integrityValid,
		terminalRunId: stepResult.terminalRunId,
		runDigest: stepResult.runDigest ?? null,
		recordPath:
			step.kind === "code"
				? rootJournalPath
				: telemetryJournalPath(telemetryRunDirectory(pancodeStateDir(), stepResult.terminalRunId)),
		...(stepResult.failureReason !== undefined ? { failureReason: stepResult.failureReason } : {}),
		stepEntryDigest: fleetStepEntryDigest(entry),
		manifestStepCount,
		manifestDigest: writtenDigest,
	});
	const pending = unrecordedSettles.get(step.id);
	if (pending !== undefined) {
		unrecordedSettles.delete(step.id);
		const { failureReason: _announced, ...outcome } = pending.outcome;
		pending.announce({
			...outcome,
			succeeded: stepResult.succeeded,
			...(stepResult.failureReason !== undefined ? { failureReason: stepResult.failureReason } : {}),
		});
	}
}

export function spliceFleetPlan(
	fleet: Pick<FleetRunScope, "agents" | "livePlan">,
	currentPlan: ExecutionPlan,
	step: ExecutionPlanAgentStep,
	stepResult: ExecutionStepResult,
) {
	const { agents } = fleet;
	if (stepResult.delegationPlan === undefined) return null;
	const tasks = stepResult.delegationPlan.tasks.map((task) => {
		const spec = agents.getSpec(task.agent);
		if (spec === null || spec.capabilityClass === "orchestration" || spec.capabilityClass === "internal") {
			throw new Error(`delegation_plan_agent_unavailable:${task.agent}`);
		}
		return {
			id: task.id,
			agentId: task.agent,
			task: task.description,
			dependencies: task.depends_on,
			writes: task.writes,
			...(step.route !== undefined ? { route: step.route } : {}),
			requestedAuthority: spec.capabilityClass,
			approvedAuthority: spec.capabilityClass,
			expectedResultContract: spec.resultContract.kind,
			resultContract: spec.resultContract,
			// The spliced step runs read-only when it declares no writes (its plan scope), so its role says so.
			executionRole: requestRunRole({ agentId: task.agent, readOnly: task.writes.length === 0 }, () => spec),
		};
	});
	fleet.livePlan = spliceExecutionPlan(currentPlan, step.id, tasks);
	return fleet.livePlan;
}
