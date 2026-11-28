// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ExecutionPlan, ExecutionPlanLoop, ExecutionPlanStep } from "../execution-plan.js";
import type {
	ExecutionSchedulerAdapter,
	ExecutionStepResult,
	ExecutionWriteBoundaryOutcome,
} from "../execution-scheduler.js";

/** The state one plan execution threads through its scheduling steps. */
export interface SchedulerRun {
	/** Replaced when a settled step splices a delegation plan after itself. */
	plan: ExecutionPlan;
	readonly adapter: ExecutionSchedulerAdapter;
	readonly replayed: ReadonlyMap<string, ExecutionStepResult>;
	readonly stepsById: Map<string, ExecutionPlanStep>;
	readonly loopsById: Map<string, ExecutionPlanLoop>;
	readonly results: Map<string, ExecutionStepResult>;
	readonly skipped: Set<string>;
	readonly unneeded: Set<string>;
	readonly needsDecision: string[];
	readonly canceledSteps: Set<string>;
	/** Per-check verdict, so a loop's resolution is recomputed from live results. */
	readonly checkPassed: Map<string, boolean>;
	/** Findings a failed agent verification threaded to its repair attempt. */
	readonly loopFindings: Map<string, string>;
	readonly attemptsRun: Map<string, number>;
	readonly repairsRun: Map<string, number>;
	readonly writeBoundaries: ExecutionWriteBoundaryOutcome[];
	/** Monotonic completion order, the only clock staleness needs. */
	sequence: number;
	readonly completedAt: Map<string, number>;
	lastMutationSeq: number;
}

/**
 * A step whose completion can change what a verification measured. A
 * verification does not invalidate itself, and a commit records the tree
 * without editing it; everything else that may write does invalidate.
 */
export function isWorkspaceMutator(step: ExecutionPlanStep): boolean {
	if (step.scope !== "workspace") return false;
	if (step.kind !== "code") return true;
	return step.verification !== true && step.commitFrom === undefined;
}

export function recordCompletion(run: SchedulerRun, step: ExecutionPlanStep, result: ExecutionStepResult): void {
	const { completedAt, results } = run;
	run.sequence += 1;
	completedAt.set(step.id, run.sequence);
	results.set(step.id, result);
	if (isWorkspaceMutator(step)) run.lastMutationSeq = run.sequence;
}
