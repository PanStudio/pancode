// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { DispatchPlanTaskResolution, DispatchRequest } from "../contract.js";
import { type ExecutionPlan, executionPlanWaves } from "../execution-plan.js";
import { withRunRole } from "../execution-role.js";
import type { ExecutionPlanAdmission } from "../execution-scheduler.js";
import { fleetStepIntent } from "../fleet-step-run.js";
import { type FleetRunScope, NO_WORKER_RESERVATION, stepRequestOrigin } from "./scope.js";

export function reserveFleetMembers(
	fleet: Pick<
		FleetRunScope,
		"reserved" | "workspaceRoot" | "input" | "decisionRefs" | "fleetRootId" | "agents" | "dispatch" | "proposalMembers"
	>,
	reservedPlan: ExecutionPlan,
	admissions: ReadonlyArray<ExecutionPlanAdmission>,
): { ownerId: string } {
	const { reserved, workspaceRoot, input, decisionRefs, fleetRootId, agents, dispatch, proposalMembers } = fleet;
	// A fleet of deterministic steps admits no worker and holds no
	// capacity. The reservation authority refuses an empty reservation,
	// correctly: there is nothing to reserve, so nothing is asked of it.
	if (admissions.length === 0) return reserved(NO_WORKER_RESERVATION);
	const tasks: Array<{ memberId: string; resolution: DispatchPlanTaskResolution }> = [];
	const memberIds = new Set(reservedPlan.steps.map((step) => step.id));
	for (const { step } of admissions) {
		const members: Array<{ memberId: string; request: DispatchRequest }> = [];
		if (step.plan?.proposals === true) {
			for (const [index, agentId] of step.plan.roster.entries()) {
				let memberId = `proposal:${step.id}:${index}`;
				while (memberIds.has(memberId)) memberId = `proposal:${memberId}`;
				memberIds.add(memberId);
				const request: DispatchRequest = withRunRole(
					{
						agentId,
						task: step.task,
						cwd: workspaceRoot,
						...stepRequestOrigin(input),
						...fleetStepIntent(step.writes, input.intent),
						...(decisionRefs.length > 0 ? { decisionRefs } : {}),
						readOnly: true,
						lineage: { parentRunId: fleetRootId, rootRunId: fleetRootId, attempt: 0, depth: 1 },
						// A proposal is an explorer's prose, not a builder report.
						resultContractOverride: { kind: "text-report" },
						...(input.turnConstraints !== undefined ? { turnConstraints: input.turnConstraints } : {}),
						...(step.connection !== undefined ? { connection: step.connection } : {}),
						...(step.profile !== undefined ? { workerProfile: step.profile } : {}),
					},
					(id) => agents.getSpec(id),
				);
				const resolution = dispatch.preview?.(request);
				if (!resolution) throw new Error(`fleet preflight cannot resolve proposal '${memberId}'`);
				members.push({ memberId, request });
				tasks.push({ memberId, resolution });
			}
		}
		proposalMembers.set(step.id, members);
		tasks.push({
			memberId: step.id,
			resolution: dispatch.preview?.({
				agentId: step.agentId,
				executionRole: step.executionRole,
				task: step.task,
				...fleetStepIntent(step.writes, input.intent),
				...(decisionRefs.length > 0 ? { decisionRefs } : {}),
				...(step.connection !== undefined ? { connection: step.connection } : {}),
				...(step.profile !== undefined ? { workerProfile: step.profile } : {}),
			}) as DispatchPlanTaskResolution,
		});
	}
	const resolutions = new Map(tasks.map((task) => [task.memberId, task.resolution]));
	const concurrency = Math.min(reservedPlan.maxWorkers, dispatch.maxWorkers?.() ?? reservedPlan.maxWorkers);
	const waves = reservedPlan.waves.flatMap((wave) => {
		const members = wave.flatMap((stepId) => proposalMembers.get(stepId) ?? []);
		const proposalWaves =
			members.length === 0
				? []
				: executionPlanWaves(
						members.map(({ memberId }) => {
							const endpoint = resolutions.get(memberId)?.endpoint;
							return { id: memberId, dependencies: [], ...(endpoint ? { endpoint } : {}) };
						}),
						concurrency,
					);
		return [...proposalWaves, wave];
	});
	const reservation = dispatch.reservations?.prepare({
		topology: "parallel",
		tasks: tasks.map((task) => ({ ...task, wave: waves.findIndex((wave) => wave.includes(task.memberId)) })),
	});
	if (!reservation) throw new Error("fleet whole-plan reservation is unavailable");
	return reserved(reservation.ownerId);
}
