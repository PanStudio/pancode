// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type ExecutionHandoff, projectExecutionHandoffs } from "../execution-handoff.js";
import type { ExecutionPlanStep } from "../execution-plan.js";
import type { ExecutionStepResult } from "../execution-scheduler.js";
import { loopOf, loopResolved } from "./loops.js";
import type { SchedulerRun } from "./run.js";

/**
 * A failed predecessor normally disqualifies its dependents. Two deliberate
 * exceptions carry a failure across an edge instead of severing it:
 *
 *   - A failed code step under `onFailure: continue`. The red suite's
 *     verbatim output is the input to the step that repairs it.
 *   - A failed verification inside a bounded loop, for that loop's own
 *     repair attempt. That edge is the loop's designed failure path, so it
 *     carries the red result regardless of the plan's failure policy. Only
 *     an integrity-invalid result severs it, since a run that cannot be
 *     trusted is not evidence of anything, or an unrepairable one, since a
 *     repair cannot change its verdict.
 *
 * An edge out of a verification is answered by the loop, never by the
 * verification's own exit status. A gate agent that ran perfectly and
 * returned `fail` is a successful run and an unmet condition, so reading
 * `succeeded` here would let a rejected review flow downstream as approval.
 */
export function dependencyBlocks(run: SchedulerRun, dependency: string, dependent: ExecutionPlanStep): boolean {
	const { unneeded, skipped, results, stepsById, plan } = run;
	if (unneeded.has(dependency)) return false;
	if (skipped.has(dependency)) return true;
	const result = results.get(dependency);
	// A boundary violation severs every edge, including a loop's own repair
	// path. The tree was rolled back or left for an operator; either way the
	// answer is not "try again", it is "this step is not allowed to do that".
	if (result?.boundaryViolated === true) return true;
	const source = stepsById.get(dependency);
	const loop = source?.loop?.role === "check" ? loopOf(run, source) : null;
	if (loop !== null) {
		// Inside the loop, only an untrustworthy result severs the chain; the
		// verdict itself is what the next attempt exists to answer.
		if (dependent.loop?.loopId === loop.id)
			return result !== undefined && (!result.integrityValid || result.unrepairable === true);
		return !loopResolved(run, loop);
	}
	if (result === undefined) return true;
	if (!result.integrityValid) return true;
	if (result.succeeded) return false;
	return !(source?.kind === "code" && plan.onFailure === "continue");
}

/**
 * Handoffs from predecessors that produced a result. Only loop members may
 * be absent: a resolved loop leaves its later attempts declared and unrun.
 * Any other missing predecessor stays in the list so projection still fails
 * loudly rather than quietly handing a step less context than it declared.
 */
export function handoffsFor(run: SchedulerRun, step: ExecutionPlanStep): ExecutionHandoff[] {
	const { results, stepsById, loopFindings, loopsById } = run;
	const available = step.dependencies.filter((id) => results.has(id) || stepsById.get(id)?.loop === undefined);
	if (step.loop?.role !== "repair") return projectExecutionHandoffs(available, results);
	// A gate's continuation findings, not its raw transcript, are what the
	// repair attempt is answering. They replace the transcript before
	// projection so the handoff byte budget bounds them too.
	const findings = loopFindings.get(`${step.loop.loopId}:${step.loop.attempt}`);
	const checkId = loopsById.get(step.loop.loopId)?.checkStepIds[step.loop.attempt - 1];
	const checked = checkId === undefined ? undefined : results.get(checkId);
	if (findings === undefined || checkId === undefined || checked === undefined) {
		return projectExecutionHandoffs(available, results);
	}
	return projectExecutionHandoffs(available, new Map(results).set(checkId, { ...checked, output: findings }));
}

/**
 * Open an enforcement window over the steps of one scheduling unit. The
 * snapshot is taken before anything spawns, so every change the window
 * produces is inside it.
 */
export function openBoundary(
	run: SchedulerRun,
	window: string,
	steps: ReadonlyArray<ExecutionPlanStep>,
): string[] | null {
	const { adapter } = run;
	const enforced = steps.filter((step) => step.writes !== undefined).map((step) => step.id);
	if (enforced.length === 0 || adapter.beginWriteBoundary === undefined) return null;
	adapter.beginWriteBoundary(window, enforced);
	return enforced;
}

/**
 * Close the window before any result crosses an edge. A blamed step fails
 * whatever its exit status said: writing outside the declared boundary is
 * not a thing a successful run gets to have done, and it is not something a
 * loop repair can be asked to fix, so the failure is carried on the result
 * rather than folded into the loop's verdict.
 */
export async function closeBoundary(
	run: SchedulerRun,
	window: string,
	enforced: ReadonlyArray<string> | null,
	settled: ReadonlyArray<{ step: ExecutionPlanStep; result: ExecutionStepResult }>,
): Promise<Array<{ step: ExecutionPlanStep; result: ExecutionStepResult }>> {
	const { adapter, writeBoundaries } = run;
	const verify = adapter.verifyWriteBoundary;
	if (enforced === null || verify === undefined) return [...settled];
	const outcome = await verify(window, enforced);
	writeBoundaries.push(outcome);
	if (!outcome.violated) return [...settled];
	const blamed = new Set(outcome.failedStepIds);
	return settled.map(({ step, result }) =>
		blamed.has(step.id)
			? {
					step,
					result: {
						...result,
						succeeded: false,
						boundaryViolated: true,
						...(outcome.detail !== null ? { failureReason: outcome.detail } : {}),
					},
				}
			: { step, result },
	);
}
