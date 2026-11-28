// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Safe-point R3 live graph-edit controller for `executePlan` (spec 5.2).
 * Serializes concurrent edits, validates whole-edit invariants (stale base rev, live sandbox widening, cancel racing
 * success, approval, cycles, out-of-audience deps), preflights and reserves via the scheduler's adapter, records one
 * `graph.revise` on the ledger, and hands committed splices to `executePlan`'s single splice path.
 */
import {
	checkGraphEdit,
	heldLedger,
	refuseGraphProposal,
	reviseCollectiveGraph,
	writesWiden,
} from "../../agentives/index.js";
import type { DispatchRequest } from "../contract.js";
import {
	applyGraphEditToExecutionPlan,
	type ExecutionPlan,
	type ExecutionPlanAgentStep,
	type ExecutionPlanGraphEdit,
	type ExecutionPlanStep,
} from "../execution-plan.js";
import type { ExecutionSchedulerAdapter } from "../execution-scheduler.js";
import type { LiveCollectiveHandle, LiveGraphEditRequest, LiveGraphEditResult } from "../live-collectives.js";

export interface MutablePlanLedger {
	readonly ledger: string;
	readonly collective: string;
	readonly board: boolean;
	readonly taskByStep: Map<string, string>;
	readonly stepByTask: Map<string, string>;
}

export interface CommittedLiveSplice {
	plan: ExecutionPlan;
	additions: ReadonlyArray<ExecutionPlanAgentStep>;
	restartedSteps: ReadonlyArray<string>;
	cancelledSteps: ReadonlyArray<string>;
	reservationOwnerId: string | undefined;
	reservedStepIds: ReadonlyArray<string>;
}

export interface LiveCollectiveControllerContext {
	readonly ledger: MutablePlanLedger;
	readonly adapter: ExecutionSchedulerAdapter;
	readonly initialPlan: ExecutionPlan;
	readonly readOnlyPlan: boolean;
	readonly ownerSessionId: string | null;
	readonly running: ReadonlyMap<string, { assignmentId: string | null; canceled: boolean }>;
	readonly results: ReadonlyMap<string, unknown>;
	readonly skipped: ReadonlySet<string>;
	readonly unneeded: ReadonlySet<string>;
	readonly canceledSteps: Set<string>;
	readonly editedCancelledSteps: Set<string>;
	readonly restartingSteps: Set<string>;
	cancelRunning(stepId: string): void;
}

export interface LiveCollectiveController {
	readonly handle: LiveCollectiveHandle;
	syncPlan(plan: ExecutionPlan): void;
	drainPendingSplices(): CommittedLiveSplice[];
	waitForIdle(): Promise<void>;
	markClosing(): Promise<void>;
}

function editRequiresApproval(edit: LiveGraphEditRequest): boolean {
	return (edit.add?.length ?? 0) > 0 || (edit.revise?.length ?? 0) > 0 || (edit.rewire?.length ?? 0) > 0;
}

function approvalSufficient(
	edit: LiveGraphEditRequest,
	_readOnlyPlan: boolean,
	liveSteps: ReadonlyMap<string, ExecutionPlanStep>,
): boolean {
	if (!editRequiresApproval(edit)) return true;
	const approval = edit.approval;
	if (approval === undefined) return false;
	if (approval.basis === "operator" || approval.basis === "yolo") return true;
	for (const item of edit.add ?? []) {
		if (item.step.scope !== "readonly" || (item.step.writes?.length ?? 0) > 0) return false;
	}
	for (const change of edit.revise ?? []) {
		if ((change.writes?.length ?? 0) > 0) return false;
		const existing = liveSteps.get(change.stepId);
		if (existing !== undefined && existing.scope !== "readonly") return false;
	}
	for (const change of edit.rewire ?? []) {
		const existing = liveSteps.get(change.stepId);
		if (existing !== undefined && existing.scope !== "readonly") return false;
	}
	return true;
}

export function createLiveCollectiveController(ctx: LiveCollectiveControllerContext): LiveCollectiveController {
	let livePlan = ctx.initialPlan;
	let liveSteps = new Map<string, ExecutionPlanStep>(livePlan.steps.map((step) => [step.id, step]));
	const pendingSplices: CommittedLiveSplice[] = [];
	let editChain: Promise<void> = Promise.resolve();
	let closing = false;

	const resolveStepId = (stepOrTaskId: string): string | null => {
		const id = stepOrTaskId.trim();
		if (liveSteps.has(id)) return id;
		return ctx.ledger.stepByTask.get(id) ?? null;
	};

	const serialize = <T>(work: () => Promise<T>): Promise<T> => {
		const next = editChain.then(work, work);
		editChain = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	};

	const applyEditLocked = async (edit: LiveGraphEditRequest): Promise<LiveGraphEditResult> => {
		if (closing) return { ok: false, reason: `collective ${ctx.ledger.collective} is closed` };
		const held = heldLedger(ctx.ledger.ledger);
		const view = held?.collective(ctx.ledger.collective);
		if (held === undefined || view === undefined) {
			return { ok: false, reason: `collective ${ctx.ledger.collective} is not open` };
		}
		if (view.close !== undefined) {
			return { ok: false, reason: `collective ${ctx.ledger.collective} is closed` };
		}
		const rawAdd = edit.add ?? [];
		const rawRevise = edit.revise ?? [];
		const rawRewire = edit.rewire ?? [];
		const rawCancel = edit.cancel ?? [];
		if (rawAdd.length === 0 && rawRevise.length === 0 && rawRewire.length === 0 && rawCancel.length === 0) {
			return { ok: false, reason: "graph edit must include at least one add, revise, rewire, or cancel operation" };
		}
		if (!approvalSufficient(edit, ctx.readOnlyPlan, liveSteps)) {
			return {
				ok: false,
				reason: "graph edit changes approved work and requires operator plan approval or yolo autonomy",
			};
		}

		// Resolve all step ids and ledger task ids up front.
		const resolvedCancel: Array<{ stepId: string; taskId: string }> = [];
		for (const rawEntry of rawCancel) {
			const rawId = typeof rawEntry === "string" ? rawEntry : rawEntry.stepId;
			const expectedBase = typeof rawEntry === "string" ? undefined : rawEntry.baseRev;
			const stepId = resolveStepId(rawId);
			if (stepId === null) return { ok: false, reason: `${rawId} does not exist` };
			const taskId = ctx.ledger.taskByStep.get(stepId);
			if (taskId === undefined)
				return { ok: false, reason: `${rawId} has no task on collective ${ctx.ledger.collective}` };
			const taskView = view.tasks.find((candidate) => candidate.id === taskId);
			if (expectedBase !== undefined && taskView !== undefined && taskView.rev !== expectedBase) {
				return {
					ok: false,
					reason: `stale base rev ${expectedBase} for task ${taskId} (current rev ${taskView.rev})`,
				};
			}
			if (ctx.results.has(stepId) && !ctx.restartingSteps.has(stepId)) {
				return { ok: false, reason: `task ${stepId} already settled; cancel lost the race` };
			}
			if (ctx.skipped.has(stepId) || ctx.unneeded.has(stepId) || ctx.editedCancelledSteps.has(stepId)) {
				return { ok: false, reason: `task ${stepId} already settled; cannot cancel` };
			}
			resolvedCancel.push({ stepId, taskId });
		}

		const resolvedRevise: Array<{
			stepId: string;
			taskId: string;
			baseRev: number;
			onRunning: "refuse" | "restart";
			started: boolean;
			change: NonNullable<LiveGraphEditRequest["revise"]>[number];
			resolvedDeps: string[];
			nextWrites: string[];
			nextTaskText: string;
			nextTitle: string;
		}> = [];
		for (const change of rawRevise) {
			const stepId = resolveStepId(change.stepId);
			if (stepId === null) return { ok: false, reason: `${change.stepId} does not exist` };
			const existingStep = liveSteps.get(stepId);
			const taskId = ctx.ledger.taskByStep.get(stepId);
			const taskView = taskId === undefined ? undefined : view.tasks.find((candidate) => candidate.id === taskId);
			if (existingStep === undefined || taskId === undefined || taskView === undefined) {
				return { ok: false, reason: `${change.stepId} does not exist` };
			}
			if (existingStep.kind !== "agent") {
				return { ok: false, reason: `cannot revise code step ${stepId}` };
			}
			if (ctx.results.has(stepId) && !ctx.restartingSteps.has(stepId)) {
				return { ok: false, reason: `task ${stepId} is already settled; cannot revise settled work` };
			}
			const onRunning = change.onRunning ?? "refuse";
			const started = ctx.running.has(stepId) || taskView.state === "running" || taskView.state === "assigned";
			const currentWrites = existingStep.writes !== undefined ? existingStep.writes : taskView.def.writes;
			const nextWrites = change.writes === undefined ? [...taskView.def.writes] : [...change.writes];
			if (started && change.writes !== undefined && writesWiden(currentWrites, change.writes)) {
				return { ok: false, reason: `cannot widen the sandbox of started task ${stepId}` };
			}
			if (started && onRunning === "refuse") {
				return {
					ok: false,
					reason: `task ${stepId} has a started attempt; edit it with on_running="restart" or send a directive`,
				};
			}
			const resolvedDeps: string[] = [];
			for (const dep of change.dependencies ?? existingStep.dependencies) {
				const depStep = resolveStepId(dep) ?? dep;
				resolvedDeps.push(depStep);
			}
			const nextTaskText = change.task ?? existingStep.task;
			const nextTitle = change.task === undefined ? taskView.def.title : `${stepId}: ${existingStep.agentId}`;
			resolvedRevise.push({
				stepId,
				taskId,
				baseRev: change.baseRev,
				onRunning,
				started,
				change,
				resolvedDeps,
				nextWrites,
				nextTaskText,
				nextTitle,
			});
		}

		const resolvedRewire: Array<{
			stepId: string;
			taskId: string;
			baseRev: number;
			resolvedDeps: string[];
		}> = [];
		for (const change of rawRewire) {
			const stepId = resolveStepId(change.stepId);
			if (stepId === null) return { ok: false, reason: `${change.stepId} does not exist` };
			const taskId = ctx.ledger.taskByStep.get(stepId);
			if (taskId === undefined) return { ok: false, reason: `${change.stepId} does not exist` };
			const resolvedDeps = change.dependencies.map((dep) => resolveStepId(dep) ?? dep);
			resolvedRewire.push({ stepId, taskId, baseRev: change.baseRev, resolvedDeps });
		}

		// Normalize added steps' dependencies (allow citing either step id or ledger task id).
		const addedStepIds = new Set(rawAdd.map((item) => item.step.id));
		const normalizedAdd: Array<{ step: ExecutionPlanAgentStep; request?: DispatchRequest }> = rawAdd.map((item) => ({
			...item,
			step: {
				...item.step,
				dependencies: item.step.dependencies.map((dep) => (addedStepIds.has(dep) ? dep : (resolveStepId(dep) ?? dep))),
			},
		}));

		// Validate plan DAG and wave write-boundary rules before touching ledger or capacity.
		// Only propagate revised `writes` onto the ExecutionPlan when the plan already enforces
		// scheduler-level write boundaries; detached collectives enforce per-worker write roots
		// through dispatch and record authoritative writes on the ledger.
		const planEnforcesBoundaries = livePlan.steps.some((step) => step.writes !== undefined);
		const planEdit: ExecutionPlanGraphEdit = {
			add: normalizedAdd.map((item) => item.step),
			revise: resolvedRevise.map((item) => ({
				id: item.stepId,
				...(item.change.task === undefined ? {} : { task: item.change.task }),
				...(item.change.dependencies === undefined ? {} : { dependencies: item.resolvedDeps }),
				...(planEnforcesBoundaries && item.change.writes !== undefined ? { writes: item.nextWrites } : {}),
			})),
			rewire: resolvedRewire.map((item) => ({ id: item.stepId, dependencies: item.resolvedDeps })),
			cancel: resolvedCancel.map((item) => item.stepId),
		};
		let nextPlan: ExecutionPlan;
		try {
			nextPlan = applyGraphEditToExecutionPlan(livePlan, planEdit, ctx.editedCancelledSteps);
		} catch (error) {
			return { ok: false, reason: error instanceof Error ? error.message : String(error) };
		}

		// Allocate candidate task ids for additions and pre-check whole-edit admission on the ledger fold.
		const freshTaskIds = rawAdd.length > 0 ? held.nextTaskIds(rawAdd.length) : [];
		const addedTaskByStep = new Map<string, string>(
			normalizedAdd.map((item, index) => [item.step.id, freshTaskIds[index] as string]),
		);
		const mapDepToTaskId = (depStepId: string): string =>
			addedTaskByStep.get(depStepId) ?? ctx.ledger.taskByStep.get(depStepId) ?? depStepId;

		const ledgerAdd = normalizedAdd.map((item) => ({
			task: addedTaskByStep.get(item.step.id) as string,
			title: `${item.step.id}: ${item.step.agentId}`,
			dependsOn: item.step.dependencies.map(mapDepToTaskId),
			writes: [...(item.step.writes ?? (item.step.scope === "readonly" ? [] : ["."]))],
			brief: item.step.task,
		}));
		const ledgerRevise = resolvedRevise.map((item) => ({
			task: item.taskId,
			base: item.baseRev,
			title: item.nextTitle,
			dependsOn: item.resolvedDeps.map(mapDepToTaskId),
			writes: item.nextWrites,
			brief: item.nextTaskText,
			onRunning: item.onRunning,
		}));
		const ledgerRewire = resolvedRewire.map((item) => ({
			task: item.taskId,
			base: item.baseRev,
			dependsOn: item.resolvedDeps.map(mapDepToTaskId),
		}));
		const ledgerCancel = resolvedCancel.map((item) => item.taskId);

		// Pre-validate refs and whole-edit kernel checks before preflight/reserve side effects.
		for (const refId of edit.refs ?? []) {
			const proposal = view.board.proposals.find((candidate) => candidate.id === refId);
			if (proposal !== undefined && proposal.status !== "pending") {
				return { ok: false, reason: `proposal ${refId} is already ${proposal.status}` };
			}
		}
		const precheck = checkGraphEdit(view, {
			kind: "graph.revise",
			add: ledgerAdd.map(({ task, ...def }) => ({ task, def })),
			revise: ledgerRevise.map(({ task, base, onRunning, ...def }) => ({ task, base, onRunning, def })),
			rewire: ledgerRewire,
			cancel: ledgerCancel,
		});
		if (precheck !== null) return { ok: false, reason: precheck };

		// Preflight & reserve newly added and restarted agent steps through the single scheduler adapter path.
		const nextStepsById = new Map(nextPlan.steps.map((step) => [step.id, step]));
		const stepsToReserve: ExecutionPlanAgentStep[] = [];
		for (const item of normalizedAdd) {
			const compiled = nextStepsById.get(item.step.id);
			if (compiled?.kind === "agent") stepsToReserve.push(compiled);
		}
		for (const item of resolvedRevise) {
			if (!item.started) continue;
			const compiled = nextStepsById.get(item.stepId);
			if (compiled?.kind === "agent") stepsToReserve.push(compiled);
		}

		const registeredAddedIds: string[] = [];
		let reservationOwnerId: string | undefined;
		try {
			for (const item of normalizedAdd) {
				ctx.adapter.onEditAddStep?.(item.step, item.request);
				registeredAddedIds.push(item.step.id);
			}
			if (stepsToReserve.length > 0) {
				const admissions = stepsToReserve.map((step) => ctx.adapter.preflight(step));
				reservationOwnerId = ctx.adapter.reserve(nextPlan, admissions).ownerId;
			}
		} catch (error) {
			for (const id of registeredAddedIds) ctx.adapter.onEditRollbackStep?.(id);
			return { ok: false, reason: error instanceof Error ? error.message : String(error) };
		}

		// Commit ONE atomic `graph.revise` entry on the ledger.
		const revised = await reviseCollectiveGraph({
			ledger: ctx.ledger.ledger,
			collective: ctx.ledger.collective,
			add: ledgerAdd,
			revise: ledgerRevise,
			rewire: ledgerRewire,
			cancel: ledgerCancel,
			...(edit.refs === undefined ? {} : { refs: edit.refs }),
			...(edit.approval?.requestId === undefined ? {} : { approval: edit.approval.requestId }),
			plan: nextPlan.hash,
		});
		if (!revised.ok) {
			if (reservationOwnerId !== undefined) {
				try {
					ctx.adapter.releaseUnconsumed(reservationOwnerId);
					ctx.adapter.release(reservationOwnerId);
				} catch {
					// Best-effort rollback on ledger refusal.
				}
			}
			for (const id of registeredAddedIds) ctx.adapter.onEditRollbackStep?.(id);
			return { ok: false, reason: revised.reason };
		}

		// Update ledger mappings, adapter step definitions, live cancellation/restart triggers, and queue safe-point splice.
		for (const [stepId, taskId] of addedTaskByStep) {
			ctx.ledger.taskByStep.set(stepId, taskId);
			ctx.ledger.stepByTask.set(taskId, stepId);
		}
		for (const item of resolvedRevise) {
			const updated = nextStepsById.get(item.stepId);
			if (updated?.kind === "agent") {
				ctx.adapter.onEditReviseStep?.(updated, {
					...(item.change.task === undefined ? {} : { task: item.change.task }),
					...(item.change.dependencies === undefined ? {} : { dependencies: item.resolvedDeps }),
					...(item.change.writes === undefined ? {} : { writes: item.nextWrites }),
					...(item.change.checks === undefined ? {} : { checks: item.change.checks }),
				});
			}
		}

		livePlan = nextPlan;
		liveSteps = nextStepsById;

		const restartedSteps: string[] = [];
		for (const item of resolvedRevise) {
			if (!item.started) continue;
			restartedSteps.push(item.stepId);
			ctx.restartingSteps.add(item.stepId);
			ctx.cancelRunning(item.stepId);
		}
		const cancelledStepIds: string[] = [];
		for (const item of resolvedCancel) {
			cancelledStepIds.push(item.stepId);
			ctx.editedCancelledSteps.add(item.stepId);
			if (ctx.running.has(item.stepId)) ctx.cancelRunning(item.stepId);
			else ctx.canceledSteps.add(item.stepId);
		}

		pendingSplices.push({
			plan: nextPlan,
			additions: normalizedAdd.map((item) => nextStepsById.get(item.step.id) as ExecutionPlanAgentStep),
			restartedSteps,
			cancelledSteps: cancelledStepIds,
			reservationOwnerId,
			reservedStepIds: stepsToReserve.map((step) => step.id),
		});

		const updatedView = revised.view;
		return {
			ok: true,
			entryId: revised.entry.id,
			planHash: nextPlan.hash,
			added: normalizedAdd.map((item) => ({
				stepId: item.step.id,
				taskId: addedTaskByStep.get(item.step.id) as string,
			})),
			revised: resolvedRevise.map((item) => ({
				stepId: item.stepId,
				taskId: item.taskId,
				rev: updatedView.tasks.find((candidate) => candidate.id === item.taskId)?.rev ?? item.baseRev + 1,
				restarted: item.started,
			})),
			rewired: resolvedRewire.map((item) => ({
				stepId: item.stepId,
				taskId: item.taskId,
				rev: updatedView.tasks.find((candidate) => candidate.id === item.taskId)?.rev ?? item.baseRev + 1,
			})),
			cancelled: resolvedCancel,
		};
	};

	const handle: LiveCollectiveHandle = {
		collectiveId: ctx.ledger.collective,
		ledgerId: ctx.ledger.ledger,
		readOnlyPlan: ctx.readOnlyPlan,
		ownerSessionId: ctx.ownerSessionId,
		planHash: () => livePlan.hash,
		snapshot: () => ({
			collectiveId: ctx.ledger.collective,
			ledgerId: ctx.ledger.ledger,
			plan: livePlan,
			view: heldLedger(ctx.ledger.ledger)?.collective(ctx.ledger.collective),
			taskByStep: new Map(ctx.ledger.taskByStep),
			stepByTask: new Map(ctx.ledger.stepByTask),
			runningSteps: new Set(ctx.running.keys()),
			settledSteps: new Set(ctx.results.keys()),
			readOnlyPlan: ctx.readOnlyPlan,
		}),
		resolveStepId,
		applyEdit: (edit) => serialize(() => applyEditLocked(edit)),
		refuseProposal: (proposalId, reason, principal) =>
			serialize(async () => {
				if (closing) return { ok: false, reason: `collective ${ctx.ledger.collective} is closed` };
				return refuseGraphProposal({
					ledger: ctx.ledger.ledger,
					collective: ctx.ledger.collective,
					proposalId,
					reason,
					...(principal === undefined ? {} : { principal }),
				});
			}),
	};

	return {
		handle,
		syncPlan(plan) {
			livePlan = plan;
			liveSteps = new Map(plan.steps.map((step) => [step.id, step]));
		},
		drainPendingSplices() {
			return pendingSplices.splice(0, pendingSplices.length);
		},
		waitForIdle: () => editChain,
		async markClosing() {
			await editChain;
			closing = true;
		},
	};
}
