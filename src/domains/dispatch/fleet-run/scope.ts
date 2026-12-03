// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** The fleet run reads builder-report authorship through this one import of the agents module. */
export { mutationReportPaths, resultContractAuthorship } from "../../agents/result-contract-builder-report.js";

import type { WorkspaceChangeSnapshot } from "../code-step.js";
import type { DispatchContract, DispatchPlanTaskResolution, DispatchRequest } from "../contract.js";
import type { ExecutionPlan, ExecutionPlanCodeStep, ExecutionPlanStep } from "../execution-plan.js";
import type { ExecutionStepResult } from "../execution-scheduler.js";
import type { FleetEventJournal } from "../fleet-event-journal.js";
import type {
	ExecuteFleetRunInput,
	FleetNoticeKind,
	FleetRunAgentAccess,
	FleetRunStepEvent,
	FleetRunStepOutcome,
} from "../fleet-run-types.js";
import type { StepRun } from "../fleet-step-run.js";
import type { FleetRootTelemetry } from "../run-telemetry.js";
import type { FleetRunRecord } from "../state.js";
import type { RunResult } from "../types.js";

/** Owner id for a plan with no model runs; it holds nothing to release. */
export const NO_WORKER_RESERVATION = "fleet-no-worker-reservation";

export function assertApprovedStepRoute(
	approvedRoutes: ExecuteFleetRunInput["approvedRoutes"],
	stepId: string,
	resolution: DispatchPlanTaskResolution,
): void {
	const approved = approvedRoutes?.get(stepId);
	if (approved === undefined) return;
	if (
		resolution.connectionId !== approved.connectionId ||
		resolution.wireModelId !== approved.wireModelId ||
		resolution.node.id !== approved.nodeId
	) {
		throw new Error(
			`fleet step '${stepId}' route drifted from the approved card (approved=${approved.connectionId}/${approved.wireModelId}@${approved.nodeId} current=${resolution.connectionId}/${resolution.wireModelId}@${resolution.node.id})`,
		);
	}
}

export function verifyDispatchStepRoute(input: ExecuteFleetRunInput, stepId: string, request: DispatchRequest): void {
	if (!input.approvedRoutes?.has(stepId) || input.dispatch.preview === undefined) return;
	const currentRoute = input.dispatch.preview(request);
	if (!currentRoute) throw new Error(`fleet step '${stepId}' cannot resolve its approved route`);
	assertApprovedStepRoute(input.approvedRoutes, stepId, currentRoute);
}

/**
 * A step's request keeps origin "user", since the operator approved the card; a model-started run's steps also name
 * the dispatch call that asked for them, so they read as model-asked.
 */
export function stepRequestOrigin(
	input: ExecuteFleetRunInput,
): Pick<DispatchRequest, "requestOrigin" | "parentToolCallId"> {
	return {
		requestOrigin: "user",
		...(input.parentToolCallId !== undefined ? { parentToolCallId: input.parentToolCallId } : {}),
	};
}

/**
 * The run state the fleet's scheduler adapter reads. The plan, the freshness flags and the commit baseline are live
 * views of the run's own; a write through them lands there.
 */
export interface FleetRunScope {
	readonly agents: FleetRunAgentAccess;
	readonly announceSettled: (
		step: ExecutionPlanStep,
		outcome: FleetRunStepOutcome,
		announce: (outcome: FleetRunStepOutcome) => void,
	) => void;
	readonly codeChangedPathsByStep: Map<string, ReadonlyArray<string> | null>;
	readonly collectMemberReceipts: (runId: string, firstReceipt: RunResult, stepId?: string) => Promise<RunResult>;
	readonly commitArtifactsFor: (
		step: ExecutionPlanCodeStep,
		priorResults: ReadonlyMap<string, { integrityValid: boolean }>,
	) => string[];
	commitBaseline: WorkspaceChangeSnapshot | null;
	readonly commitMessageFor: (
		step: ExecutionPlanCodeStep,
		priorResults: ReadonlyMap<string, { output: string }>,
	) => string;
	readonly decisionRefs: ReadonlyArray<string>;
	readonly dispatch: DispatchContract;
	readonly events: FleetEventJournal;
	readonly fleetRootId: string;
	readonly fleetRunRecord: FleetRunRecord;
	independentReviewFresh: boolean;
	readonly input: ExecuteFleetRunInput;
	livePlan: ExecutionPlan;
	readonly memberReceipts: (
		runId: string,
		firstReceipt: RunResult,
	) => Promise<{ receipt: RunResult; receipts: ReadonlyArray<RunResult> }>;
	readonly notice: (text: string, kind?: FleetNoticeKind) => void;
	readonly proposalMembers: Map<string, Array<{ memberId: string; request: DispatchRequest }>>;
	readonly receiptsByStep: Map<string, StepRun>;
	readonly recordMemberReceipts: (
		member: { receipt: RunResult; receipts: ReadonlyArray<RunResult> },
		stepId?: string,
	) => Promise<RunResult>;
	readonly refuseCanceledAdmission: () => void;
	readonly replayed: ReadonlyMap<string, ExecutionStepResult>;
	readonly reserved: (ownerId: string) => { ownerId: string };
	readonly rootJournalPath: string;
	readonly rootTelemetry: FleetRootTelemetry;
	readonly stepDispatched: (event: FleetRunStepEvent) => void;
	readonly unrecordedSettles: Map<
		string,
		{ outcome: FleetRunStepOutcome; announce: (outcome: FleetRunStepOutcome) => void }
	>;
	validationFresh: boolean;
	readonly workspaceRoot: string;
	/** The checkout `workspaceRoot` was cut from when the run works in its own task worktree. */
	readonly worktreeSource: string | undefined;
	readonly writeManifest: () => Promise<string>;
}
