// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { Playbook } from "../agents/playbook.js";
import { type ExecutionPlan, executionPlanAncestors, executionPlanIdentityHash } from "./execution-plan.js";
import type { ExecutionStepResult } from "./execution-scheduler.js";
import { liveFleetRoot } from "./fleet-root-record.js";
import { type StepRun, sealedStepVerdicts, verifyReplayedStep } from "./fleet-step-run.js";
import { parseReviewGateResult } from "./gate-decisions.js";
import type { FleetRunRecord } from "./state.js";

interface FleetResumeStepDiff {
	index: number;
	prior: unknown;
	current: unknown;
	priorId: string;
	currentId: string;
	/** The step fields whose values differ, sorted; empty when the step was added or removed. */
	fields: string[];
}

/**
 * One line per changed step naming what changed (`task`, `writes`, `commandId`, ...), so a refused resume never reads
 * `a -> a`. A hash that differs with every step equal changed a plan-level setting the record does not keep per step.
 */
export function describeFleetResumeDiff(diff: ReadonlyArray<FleetResumeStepDiff>): string[] {
	if (diff.length === 0)
		return [
			"every step matches; a plan-level setting changed (the task, maxWorkers, writers, isolation, onFailure or loops)",
		];
	return diff.map((entry) => {
		const step = `step ${entry.index + 1}`;
		if (entry.prior === "(missing)") return `${step}: ${entry.currentId} added`;
		if (entry.current === "(missing)") return `${step}: ${entry.priorId} removed`;
		const id = entry.priorId === entry.currentId ? entry.currentId : `${entry.priorId} -> ${entry.currentId}`;
		return `${step} ${id}: ${entry.fields.join(", ")} changed`;
	});
}

function changedStepFields(prior: unknown, current: unknown): string[] {
	if (typeof prior !== "object" || prior === null || typeof current !== "object" || current === null) return [];
	const before = prior as Record<string, unknown>;
	const after = current as Record<string, unknown>;
	return [...new Set([...Object.keys(before), ...Object.keys(after)])]
		.filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]))
		.sort();
}

type FleetResumeRefusal =
	| { ok: false; reason: "fleet-name"; priorFleet: string; currentFleet: string }
	| { ok: false; reason: "workspace"; priorCwd: string; currentCwd: string }
	| { ok: false; reason: "running"; pid: number }
	| { ok: false; reason: "vars" }
	| {
			ok: false;
			reason: "plan-hash";
			priorHash: string;
			currentHash: string;
			diff: ReadonlyArray<FleetResumeStepDiff>;
	  };

type FleetResumePlan = { ok: true; replayed: ReadonlyMap<string, ExecutionStepResult> } | FleetResumeRefusal;

function sortedVars(vars: Readonly<Record<string, string>>): string {
	return JSON.stringify(Object.entries(vars).sort());
}

function withoutEndpoint(step: unknown): unknown {
	if (typeof step !== "object" || step === null || !("endpoint" in step)) return step;
	const { endpoint: _endpoint, ...rest } = step;
	return rest;
}

function stepIdentity(step: unknown): string {
	if (typeof step === "string") return step;
	if (typeof step === "object" && step !== null && "id" in step && typeof step.id === "string") return step.id;
	return "(missing)";
}

function canonicalPath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		// A workspace that no longer exists cannot match a live one by realpath;
		// the resolved spelling still compares it honestly.
		return resolve(path);
	}
}

interface TakenOverStep {
	result: ExecutionStepResult;
	/** Null for a command, and for a step taken unverified. */
	run: StepRun | null;
}

/**
 * What a resume takes over: the proven steps in plan order up to the first that did not succeed. A loop that passed is
 * one unit, its red checks and repairs included, and the attempts it never needed have no result and end nothing. One
 * that ran out of tries or was cut off runs again from its first step that did not succeed, and ends nothing for the
 * steps beside it. A repair that failed does: the files go back to before it, and the steps after it with them.
 */
export function takenOverSteps(
	plan: ExecutionPlan,
	prior: ReadonlyMap<string, ExecutionStepResult>,
	sealedRoot: string | null,
): Map<string, TakenOverStep> {
	const proven = new Map<string, TakenOverStep>();
	const verdictHolds = sealedRoot === null ? null : sealedStepVerdicts(sealedRoot);
	for (const step of plan.steps) {
		const result = prior.get(step.id);
		if (result === undefined || !result.integrityValid) continue;
		if (verdictHolds !== null && !verdictHolds(step.id, result)) continue;
		const verified = verdictHolds !== null ? verifyReplayedStep(step, result) : { ok: true as const, run: null };
		if (verified.ok) proven.set(step.id, { result, run: verified.run });
	}
	const passed = new Set<string>();
	/** The steps of the loops that did not pass and end nothing. */
	const open = new Set<string>();
	for (const loop of plan.loops) {
		const members = plan.steps.filter((step) => step.loop?.loopId === loop.id);
		for (const { id } of members) {
			const member = proven.get(id);
			const check = loop.checkStepIds.includes(id);
			if (member === undefined || !(check || member.result.succeeded)) break;
			if (!check || !member.result.succeeded) continue;
			// A reviewer that ran well may still have said no; its sealed report tells, not the copy in the fleet record.
			const review = parseReviewGateResult((member.run === null ? member.result.output : member.run.finalReport) ?? "");
			if (loop.checkKind === "code" || (review.ok && review.result.verdict === "pass")) passed.add(loop.id);
		}
		const sound = members.every(({ id }) => {
			const member = proven.get(id);
			return member === undefined ? !prior.has(id) : member.result.succeeded || loop.checkStepIds.includes(id);
		});
		if (sound && !passed.has(loop.id)) for (const { id } of members) open.add(id);
	}
	const taken = new Map<string, TakenOverStep>();
	const again = new Set<string>();
	for (const step of plan.steps) {
		if (step.kind === "agent" && step.plan !== undefined) break;
		const found = proven.get(step.id);
		const loopPassed = step.loop !== undefined && passed.has(step.loop.loopId);
		const line = [step.id, ...executionPlanAncestors(plan, step.id)];
		if (!loopPassed && found?.result.succeeded !== true) {
			if (!line.some((id) => open.has(id))) break;
			again.add(step.id);
		} else if (found !== undefined && !line.some((id) => again.has(id))) taken.set(step.id, found);
	}
	return taken;
}

/** Validate a prior record and retain what {@link takenOverSteps} takes over from it. */
export function planFleetResume(
	record: FleetRunRecord,
	plan: ExecutionPlan,
	playbook: Pick<Playbook, "name">,
	vars: Readonly<Record<string, string>>,
	workspaceRoot: string,
	options?: { verifySealed?: boolean },
): FleetResumePlan {
	if (record.fleet !== playbook.name) {
		return { ok: false, reason: "fleet-name", priorFleet: record.fleet, currentFleet: playbook.name };
	}
	// The plan hash holds no absolute path, so without this a same-named fleet
	// in another project would replay that project's successful prefix here.
	if (canonicalPath(record.cwd) !== canonicalPath(workspaceRoot)) {
		return { ok: false, reason: "workspace", priorCwd: record.cwd, currentCwd: workspaceRoot };
	}
	// A root still executing would race its own resume over one workspace. A
	// null endedAt alone is not that proof: a crashed root never stamps it, and
	// resuming after a crash is the point. Only a live owner is.
	const owner = liveFleetRoot(record.id);
	if (owner !== null) return { ok: false, reason: "running", pid: owner.pid };
	if (sortedVars(record.vars) !== sortedVars(vars)) return { ok: false, reason: "vars" };
	// Endpoint limits and the foreground count are bound into `hash` at route
	// preflight, so a busier endpoint must not read as a changed plan.
	const priorHash = record.planIdentityHash;
	const currentHash = executionPlanIdentityHash(plan);
	if (priorHash !== currentHash) {
		const priorSteps = record.planSteps;
		const width = Math.max(priorSteps.length, plan.steps.length);
		const diff: FleetResumeStepDiff[] = [];
		for (let index = 0; index < width; index += 1) {
			const prior = priorSteps[index] ?? "(missing)";
			const current = plan.steps[index] ?? "(missing)";
			if (JSON.stringify(withoutEndpoint(prior)) === JSON.stringify(withoutEndpoint(current))) continue;
			diff.push({
				index,
				prior,
				current,
				priorId: stepIdentity(prior),
				currentId: stepIdentity(current),
				fields: changedStepFields(withoutEndpoint(prior), withoutEndpoint(current)),
			});
		}
		return { ok: false, reason: "plan-hash", priorHash, currentHash, diff };
	}
	const priorByStep = new Map(record.steps.map((entry) => [entry.stepId, entry.result]));
	const taken = takenOverSteps(plan, priorByStep, options?.verifySealed === true ? record.id : null);
	return { ok: true, replayed: new Map([...taken].map(([id, { result }]) => [id, result])) };
}
