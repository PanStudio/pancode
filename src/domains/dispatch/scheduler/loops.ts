// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ExecutionPlanLoop, ExecutionPlanStep } from "../execution-plan.js";
import type { ExecutionLoopOutcome, ExecutionLoopReason, ExecutionStepResult } from "../execution-scheduler.js";
import { recordCompletion, type SchedulerRun } from "./run.js";

export function loopOf(run: SchedulerRun, step: ExecutionPlanStep): ExecutionPlanLoop | null {
	const { loopsById } = run;
	return step.loop === undefined ? null : (loopsById.get(step.loop.loopId) ?? null);
}

export function loopResolved(run: SchedulerRun, loop: ExecutionPlanLoop): boolean {
	const { results, checkPassed } = run;
	return loop.checkStepIds.some((id) => results.has(id) && checkPassed.get(id) === true);
}

export async function replayPrefix(run: SchedulerRun): Promise<void> {
	const {
		plan,
		replayed,
		checkPassed,
		attemptsRun,
		loopsById,
		adapter,
		results,
		loopFindings,
		needsDecision,
		repairsRun,
	} = run;
	for (const step of plan.steps) {
		const result = replayed.get(step.id);
		if (result === undefined) continue;
		if (!result.succeeded || !result.integrityValid) {
			throw new Error(`execution plan: replayed step '${step.id}' is not a completed successful step`);
		}
		recordCompletion(run, step, result);
		if (step.loop?.role === "check" && step.kind === "code") {
			checkPassed.set(step.id, result.succeeded);
			attemptsRun.set(step.loop.loopId, (attemptsRun.get(step.loop.loopId) ?? 0) + 1);
		}
		if (step.loop?.role === "check" && step.kind === "agent") {
			const loop = loopsById.get(step.loop.loopId);
			const decide = adapter.decideLoop;
			if (loop === undefined || decide === undefined) {
				throw new Error(`execution plan: replayed loop check '${step.id}' has no decider`);
			}
			const decision = await decide({
				loop,
				step,
				attempt: step.loop.attempt,
				terminalAttempt: step.loop.attempt >= loop.maxAttempts,
				result,
				priorResults: results,
			});
			checkPassed.set(step.id, decision.resolved);
			attemptsRun.set(step.loop.loopId, (attemptsRun.get(step.loop.loopId) ?? 0) + 1);
			if (decision.findings !== null) loopFindings.set(`${loop.id}:${step.loop.attempt}`, decision.findings);
			if (decision.needsDecision !== undefined && decision.needsDecision !== null) {
				needsDecision.push(decision.needsDecision);
			}
		}
		if (step.loop?.role === "repair") {
			repairsRun.set(step.loop.loopId, (repairsRun.get(step.loop.loopId) ?? 0) + 1);
		}
	}
}

export function isUnneeded(run: SchedulerRun, step: ExecutionPlanStep): boolean {
	const loop = loopOf(run, step);
	if (loop === null) return false;
	// Every later attempt of a resolved loop is declared but unnecessary. The
	// first verification always runs: it is the question the loop exists to
	// ask.
	if (step.loop?.role === "check" && step.loop.attempt === 1) return false;
	return loopResolved(run, loop);
}

/** Stop-policy verdict for one settled step. */
export function isPlanFailure(run: SchedulerRun, step: ExecutionPlanStep, result: ExecutionStepResult): boolean {
	if (result.boundaryViolated === true) return true;
	if (result.succeeded && result.integrityValid) return false;
	if (step.loop?.role !== "check" || !result.integrityValid || result.unrepairable === true) return true;
	const loop = loopOf(run, step);
	// A red verification with attempts left is the loop working as declared.
	return loop === null || step.loop.attempt >= loop.maxAttempts;
}

export async function settleCheck(
	run: SchedulerRun,
	step: ExecutionPlanStep,
	result: ExecutionStepResult,
): Promise<void> {
	const { attemptsRun, checkPassed, adapter, results, loopFindings, needsDecision } = run;
	const loop = loopOf(run, step);
	if (loop === null || step.loop?.role !== "check") return;
	const attempt = step.loop.attempt;
	attemptsRun.set(loop.id, (attemptsRun.get(loop.id) ?? 0) + 1);
	// A verification that wrote outside its boundary answered nothing: its
	// verdict describes a tree that has since been rolled back under it.
	if (result.boundaryViolated === true) {
		checkPassed.set(step.id, false);
		return;
	}
	if (loop.checkKind === "code") {
		checkPassed.set(step.id, result.succeeded && result.integrityValid);
		return;
	}
	const decide = adapter.decideLoop;
	if (decide === undefined) throw new Error(`execution plan: loop '${loop.id}' has no decider`);
	if (!result.integrityValid) {
		checkPassed.set(step.id, false);
		return;
	}
	const decision = await decide({
		loop,
		step,
		attempt,
		terminalAttempt: attempt >= loop.maxAttempts,
		result,
		priorResults: results,
	});
	checkPassed.set(step.id, decision.resolved);
	if (decision.findings !== null) loopFindings.set(`${loop.id}:${attempt}`, decision.findings);
	if (decision.needsDecision !== undefined && decision.needsDecision !== null) {
		needsDecision.push(decision.needsDecision);
	}
}

export function loopOutcomes(run: SchedulerRun): ExecutionLoopOutcome[] {
	const { plan, attemptsRun, repairsRun, canceledSteps, results } = run;
	return plan.loops.map((loop) => {
		const attempts = attemptsRun.get(loop.id) ?? 0;
		const repairs = repairsRun.get(loop.id) ?? 0;
		if (loopResolved(run, loop)) return { loopId: loop.id, resolved: true, attempts, repairs, reason: "resolved" };
		if ([...loop.checkStepIds, ...loop.repairStepIds].some((id) => canceledSteps.has(id)))
			return { loopId: loop.id, resolved: false, attempts, repairs, reason: "loop_canceled" };
		if (attempts === 0) return { loopId: loop.id, resolved: false, attempts, repairs, reason: "loop_not_reached" };
		const ran = loop.checkStepIds.filter((id) => results.has(id)).length;
		const brokenMember = [...loop.checkStepIds, ...loop.repairStepIds].some((id) => {
			const result = results.get(id);
			return result !== undefined && !result.integrityValid;
		});
		const reason: ExecutionLoopReason =
			!brokenMember && ran >= loop.maxAttempts ? "loop_bound_exhausted" : "loop_step_failed";
		return { loopId: loop.id, resolved: false, attempts, repairs, reason };
	});
}
