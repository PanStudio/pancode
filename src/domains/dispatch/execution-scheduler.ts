// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import {
	closeCollective,
	heldLedger,
	type LedgerSeatRef,
	openCollective,
	openPeerCollective,
	pendingGraphProposals,
	skipTasks,
} from "../agentives/index.js";
import { endAttemptSeat, failAttemptSeat, joinAttemptSeat, seatAttempt } from "./attempt-ledger.js";
import { newCodeRunId } from "./code-step.js";
import type { AbortReason, DispatchRequest } from "./contract.js";
import type { DelegationPlan } from "./delegation-plan.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import type { ExecutionHandoff } from "./execution-handoff.js";
import {
	type ExecutionPlan,
	type ExecutionPlanAgentStep,
	type ExecutionPlanCodeStep,
	type ExecutionPlanLoop,
	type ExecutionPlanStep,
	executionPlanAncestors,
} from "./execution-plan.js";
import type { LiveCollectiveHandle, LiveCollectiveRegistry } from "./live-collectives.js";
import { closeBoundary, dependencyBlocks, handoffsFor, openBoundary } from "./scheduler/edges.js";
import {
	createLiveCollectiveController,
	type LiveCollectiveController,
	type MutablePlanLedger,
} from "./scheduler/live-edits.js";
import {
	isPlanFailure,
	isUnneeded,
	loopOf,
	loopOutcomes,
	loopResolved,
	replayPrefix,
	settleCheck,
} from "./scheduler/loops.js";
import { isWorkspaceMutator, recordCompletion, type SchedulerRun } from "./scheduler/run.js";

export interface ExecutionStepResult extends ExecutionHandoff {
	/** Coordinator-owned immutable recovery reference captured before loop repair. */
	workspaceCheckpoint?: string;
	succeeded: boolean;
	integrityValid: boolean;
	/** Decision refs the step's sealed receipt was made under; absent for code steps and decision-free runs. */
	decisionRefs?: ReadonlyArray<string>;
	/**
	 * The step changed the workspace outside its declared boundary. Sealed by
	 * the orchestrator after the fact, never by the step: a run that reports on
	 * its own writes is not a witness.
	 */
	boundaryViolated?: boolean;
	/** A failed check that no repair edit can change, such as a changed test whose runner needs provisioning. */
	unrepairable?: true;
	failureReason?: string;
	/** A code step's command record: the run journal holding its `code_step.settled` and that record's report digest. */
	commandRecord?: { journal: string; digest: string };
	gatePathHash?: string;
	delegationPlanHash?: string;
	/** Coordinator-validated tasks that the scheduler may splice after this step settles. */
	delegationPlan?: DelegationPlan;
}

/**
 * The verdict on one scheduling window's write boundary, projected for the
 * scheduler. The full record, with the offending paths and everything rolled
 * back, is written durably by whoever performs the check.
 */
export interface ExecutionWriteBoundaryOutcome {
	/** `wave-<n>` or `revalidate-<stepId>-<n>`; matches the durable record. */
	window: string;
	violated: boolean;
	/** Steps that fail because of it. More than one means concurrent authorship. */
	failedStepIds: ReadonlyArray<string>;
	/** Operator-facing message naming the paths and the declaration. */
	detail: string | null;
}
export interface ExecutionPlanAdmission {
	step: ExecutionPlanAgentStep;
	costUpperBoundUsd: number;
	hostId: string;
}

/**
 * How a loop ended.
 *
 * `loop_bound_exhausted` is the declared bound spent without a passing
 * verification: every attempt ran and the answer was still no. It is a typed
 * outcome rather than a generic step failure because the operator's question
 * ("did it converge?") is different from "did something break", and because
 * the bound is the number they get to change.
 */
export type ExecutionLoopReason =
	| "resolved"
	| "loop_bound_exhausted"
	| "loop_step_failed"
	| "loop_not_reached"
	| "loop_canceled";

export interface ExecutionLoopOutcome {
	loopId: string;
	resolved: boolean;
	/** Verifications that actually ran, including staleness revalidations. */
	attempts: number;
	repairs: number;
	reason: ExecutionLoopReason;
}

/** One coordinator continuation decision for a loop whose check is an agent. */
export interface ExecutionLoopDecision {
	/** Whether the verification passed and the loop is done. */
	resolved: boolean;
	/** Structured findings threaded to the repair attempt, or null. */
	findings: string | null;
	/** Operator-facing reason the gate produced no usable verdict. */
	needsDecision?: string | null;
}

export interface ExecutionLoopDecisionInput {
	loop: ExecutionPlanLoop;
	step: ExecutionPlanStep;
	/** 1-based verification ordinal. */
	attempt: number;
	/** True when the declared bound leaves no further repair. */
	terminalAttempt: boolean;
	result: ExecutionStepResult;
	/** Results the loop has produced so far, by step id. */
	priorResults: ReadonlyMap<string, ExecutionStepResult>;
}

/** Where a step's request sits on the plan's collective: a peer seat with a board, or a host-recorded seat. */
export interface PlanSeat {
	ledger?: LedgerSeatRef;
	seat?: LedgerSeatRef;
}

export interface ExecutionSchedulerAdapter {
	/** Successful prefix results that retain their original receipt references. */
	replayed?: ReadonlyMap<string, ExecutionStepResult>;
	/** The ledger the plan's collective sits on (spec D1): its session's, or the fleet root's when it has none. */
	ledgerId?: string;
	/** The fleet root the plan runs, and the root it resumes, which its collective names so either id finds it. */
	fleetRoot?: { id: string; resumedFrom: string | null };
	preflight(step: ExecutionPlanAgentStep): ExecutionPlanAdmission;
	reserve(plan: ExecutionPlan, admissions: ReadonlyArray<ExecutionPlanAdmission>): { ownerId: string };
	run(
		step: ExecutionPlanAgentStep,
		handoffs: ReadonlyArray<ExecutionHandoff>,
		reservation: { ownerId: string; memberId: string },
		/**
		 * The step's seat on the plan's collective, empty when it has none. The
		 * adapter spreads it onto the request it builds; the scheduler owns the
		 * collective's lifetime.
		 */
		place: PlanSeat,
		/** Aborted when the plan stops, including while nested work is launching. */
		signal?: AbortSignal,
	): Promise<{ assignmentId: string; result: Promise<ExecutionStepResult> }>;
	/**
	 * Execute a deterministic step. It takes no reservation because it holds no
	 * worker capacity lease. Required only for plans that contain code steps.
	 * `priorResults` is what a commit node reads its message from: the message
	 * belongs to the agent that produced the work, not to the committer.
	 */
	runCode?(
		step: ExecutionPlanCodeStep,
		handoffs: ReadonlyArray<ExecutionHandoff>,
		signal: AbortSignal,
		priorResults: ReadonlyMap<string, ExecutionStepResult>,
		/** The step's run id, minted before it runs so its seat names the run while it is in flight. */
		runId: string,
	): Promise<ExecutionStepResult>;
	/**
	 * Decide whether an agent verification resolved its loop. Required only for
	 * plans with an agent-checked loop: a worker that merely ran successfully
	 * has not said whether the work passes, and the scheduler refuses to guess.
	 */
	decideLoop?(input: ExecutionLoopDecisionInput): Promise<ExecutionLoopDecision>;
	/** The writing steps about to start side by side, before any of them does. */
	beforeWriters?(stepIds: ReadonlyArray<string>): void;
	/**
	 * Record the workspace as it stands before a window's steps run. Required
	 * only for plans whose steps declare a boundary; a plan that declares one
	 * and a scheduler that cannot check it is refused rather than run
	 * unenforced.
	 */
	beginWriteBoundary?(window: string, stepIds: ReadonlyArray<string>): void;
	/**
	 * Compare the workspace against that snapshot, roll back what the window was
	 * not allowed to change, and return the verdict. Runs before any result
	 * crosses an edge: a step that wrote outside its boundary must not hand its
	 * output to a dependent as though it had passed.
	 */
	verifyWriteBoundary?(window: string, stepIds: ReadonlyArray<string>): Promise<ExecutionWriteBoundaryOutcome>;
	cancel(assignmentId: string, reason?: AbortReason): void;
	/** Wait for owned continuations, including retry admission, before release. */
	drainMember?(assignmentId: string): Promise<void>;
	release(ownerId: string): void;
	releaseUnconsumed(ownerId: string): void;
	/** Persist a settled result after boundary enforcement and before a dependent starts. */
	onStepSettled?(step: ExecutionPlanStep, result: ExecutionStepResult): void | Promise<void>;
	/** Recompile the live plan after a successful dynamic plan step settles. */
	spliceAfter?(
		plan: ExecutionPlan,
		step: ExecutionPlanAgentStep,
		result: ExecutionStepResult,
	): ExecutionPlan | null | Promise<ExecutionPlan | null>;
	/** In-process registry where this running collective publishes its R3 live edit handle. */
	collectives?: LiveCollectiveRegistry;
	/** Owning session id for R3 live edit authorization. */
	ownerSessionId?: string | null;
	/** Optional initial ledger `writes` roots for steps without scheduler-enforced boundary verification. */
	initialStepWrites?(step: ExecutionPlanStep): ReadonlyArray<string> | undefined;
	/** Called once the collective and its live edit handle are open, before the first wave launches. */
	onCollectiveOpened?(handle: LiveCollectiveHandle): void;
	/** Register a dynamically added step's dispatch request before preflight/reserve. */
	onEditAddStep?(step: ExecutionPlanAgentStep, request?: DispatchRequest): void;
	/** Roll back a dynamically added step if preflight/reserve/ledger commit fails. */
	onEditRollbackStep?(stepId: string): void;
	/** Update an existing step's dispatch request when an R3 edit revises it. */
	onEditReviseStep?(
		step: ExecutionPlanAgentStep,
		change: {
			task?: string;
			dependencies?: ReadonlyArray<string>;
			writes?: ReadonlyArray<string>;
			checks?: ReadonlyArray<string>;
		},
	): void;
	/** Wait for main or operator to settle pending `graph.propose` decisions before closing. */
	awaitPendingDecisions?(handle: LiveCollectiveHandle): Promise<void>;
}
export interface ExecutionPlanResult {
	planHash: string;
	results: ReadonlyMap<string, ExecutionStepResult>;
	skipped: ReadonlyArray<string>;
	/** Nodes a resolved loop made unnecessary; declared, never run, not failures. */
	unneeded: ReadonlyArray<string>;
	loops: ReadonlyArray<ExecutionLoopOutcome>;
	/** Each loop check's verdict: a check that ran cleanly can still reject the change. */
	checkPassed: ReadonlyMap<string, boolean>;
	/** Verifications re-run because a later workspace step invalidated their green. */
	revalidated: ReadonlyArray<string>;
	needsDecision: ReadonlyArray<string>;
	/** Every enforced window, in scheduling order, violated or not. */
	writeBoundaries: ReadonlyArray<ExecutionWriteBoundaryOutcome>;
}

/** A token writer either declares a non-empty agent boundary or may mutate workspace state. */
function isExecutionPlanWriter(step: ExecutionPlanStep): boolean {
	if (step.kind === "agent" && (step.writes?.length ?? 0) > 0) return true;
	return isWorkspaceMutator(step);
}

/** Whether two agent steps can be in flight together: workers allow it and neither depends on the other. */
export function hasConcurrentAgentSteps(
	plan: ExecutionPlan,
	agentSteps: ReadonlyArray<ExecutionPlanAgentStep> = plan.steps.filter((step) => step.kind === "agent"),
): boolean {
	if (plan.maxWorkers < 2) return false;
	const ancestors = new Map(agentSteps.map((step) => [step.id, executionPlanAncestors(plan, step.id)]));
	return agentSteps.some((a, index) =>
		agentSteps
			.slice(index + 1)
			.some((b) => !(ancestors.get(a.id)?.has(b.id) ?? false) && !(ancestors.get(b.id)?.has(a.id) ?? false)),
	);
}

/**
 * The agent steps this run admits, after refusing a plan the adapter cannot carry out: code steps, agent-checked
 * loops and write boundaries each need their adapter hook, and every agent step needs its approved authority.
 */
function schedulableAgentSteps(
	plan: ExecutionPlan,
	adapter: ExecutionSchedulerAdapter,
	replayed: ReadonlyMap<string, ExecutionStepResult>,
): ExecutionPlanAgentStep[] {
	const agentSteps: ExecutionPlanAgentStep[] = [];
	for (const step of plan.steps) {
		if (step.kind === "code") {
			if (adapter.runCode === undefined) {
				throw new Error(`execution plan: step '${step.id}' is a code step and this scheduler cannot run one`);
			}
			continue;
		}
		if (step.approvedAuthority === null || step.approvedAuthority !== step.requestedAuthority) {
			throw new Error(`execution plan: step '${step.id}' lacks its requested authority grant`);
		}
		if (!replayed.has(step.id)) agentSteps.push(step);
	}
	for (const loop of plan.loops) {
		if (loop.checkKind === "agent" && adapter.decideLoop === undefined) {
			throw new Error(`execution plan: loop '${loop.id}' is agent-checked and this scheduler cannot decide one`);
		}
	}
	// A declared boundary that nothing checks is worse than no boundary: the
	// contract reads as confinement and the run has none. Fail closed.
	const enforcesBoundaries = plan.steps.some((step) => step.writes !== undefined);
	if (enforcesBoundaries && (adapter.beginWriteBoundary === undefined || adapter.verifyWriteBoundary === undefined)) {
		throw new Error("execution plan: steps declare write boundaries and this scheduler cannot verify them");
	}
	return agentSteps;
}

/**
 * Open the collective a plan's steps sit on, code steps included. Agent steps that can run at the same time share a
 * board as peers. A build and its loop repairs are ordered, so on build-test a board only made every worker spend a
 * round posting a claim nobody would read; such a plan is serialized and its seats are host-recorded. A ledger that
 * cannot be opened leaves the steps unseated rather than failing the plan.
 */
async function openPlanLedger(
	plan: ExecutionPlan,
	agentSteps: ReadonlyArray<ExecutionPlanAgentStep>,
	replayed: ReadonlyMap<string, ExecutionStepResult>,
	{
		ledgerId,
		fleetRoot,
		initialStepWrites,
	}: Pick<ExecutionSchedulerAdapter, "ledgerId" | "fleetRoot" | "initialStepWrites">,
): Promise<PlanLedger | undefined> {
	const steps = plan.steps.filter((step) =>
		step.kind === "agent" ? agentSteps.includes(step) : !replayed.has(step.id),
	);
	if (steps.length === 0) return undefined;
	const board = hasConcurrentAgentSteps(plan, agentSteps);
	const index = new Map(steps.map((step, at) => [step.id, at]));
	const input = {
		ledger: ledgerId ?? `ledger-plan-${plan.hash.slice(0, 12)}-${Date.now().toString(36)}`,
		origin: `plan ${plan.hash.slice(0, 12)}`,
		...(fleetRoot === undefined ? {} : { root: fleetRoot.id }),
		...(fleetRoot?.resumedFrom == null
			? {}
			: {
					resumes: {
						root: fleetRoot.resumedFrom,
						replayed: [...replayed].flatMap(([step, result]) =>
							result.terminalRunId.length > 0 ? [{ step, run: result.terminalRunId }] : [],
						),
					},
				}),
		tasks: steps.map((step) => {
			const resolvedWrites =
				step.writes !== undefined
					? [...step.writes]
					: step.kind === "agent"
						? (initialStepWrites?.(step) ?? (step.scope === "workspace" ? ["."] : undefined))
						: undefined;
			return {
				title: `${step.id}: ${step.kind === "code" ? step.commandId : step.agentId}`,
				brief: step.kind === "code" ? [step.commandId, ...(step.args ?? [])].join(" ") : step.task,
				...(resolvedWrites === undefined ? {} : { writes: [...resolvedWrites] }),
				dependsOn: step.dependencies.flatMap((id) => {
					const at = index.get(id);
					return at === undefined ? [] : [at];
				}),
			};
		}),
	};
	try {
		const opened = board
			? await openPeerCollective(input)
			: await openCollective({
					...input,
					policy: {
						form: "serialized",
						audience: "all",
						carry: "output",
						failure: plan.onFailure,
						settle: { kind: "all" },
						workers: plan.maxWorkers,
					},
				});
		const taskByStep = new Map(steps.map((step, at) => [step.id, opened.tasks[at] as string]));
		const stepByTask = new Map(steps.map((step, at) => [opened.tasks[at] as string, step.id]));
		return {
			ledger: opened.ledger,
			collective: opened.collective,
			board,
			taskByStep,
			stepByTask,
		};
	} catch (error) {
		reportDispatchDiagnostic(`open the plan ${plan.hash.slice(0, 12)} collective`, error);
		return undefined;
	}
}

type PlanLedger = MutablePlanLedger;

/** The step's task on the collective; a step added after the collective opened has none. */
function planTask(ledger: PlanLedger | undefined, stepId: string): LedgerSeatRef | undefined {
	const task = ledger?.taskByStep.get(stepId);
	return ledger === undefined || task === undefined
		? undefined
		: { id: ledger.ledger, collective: ledger.collective, task };
}

function planSeat(ledger: PlanLedger | undefined, stepId: string): PlanSeat {
	const ref = planTask(ledger, stepId);
	if (ref === undefined) return {};
	return ledger?.board === true ? { ledger: ref } : { seat: ref };
}

async function runCodeStepWithSeat(
	run: SchedulerRun,
	ledger: PlanLedger | undefined,
	step: ExecutionPlanCodeStep,
	handoffs: ReadonlyArray<ExecutionHandoff>,
	codeAbort: AbortController,
): Promise<ExecutionStepResult> {
	const runCode = run.adapter.runCode;
	if (runCode === undefined) throw new Error(`execution plan: no runner for code step '${step.id}'`);
	const ref = planTask(ledger, step.id);
	const seat = ref === undefined ? null : await seatAttempt(ref, false);
	const runId = newCodeRunId();
	// A code step has no worker: its seat joins as the command it runs, so recovery after its owner dies can name the run.
	if (seat !== null)
		joinAttemptSeat(seat, {
			agent: `code ${step.commandId}`,
			role: "code",
			run: runId,
			host: "local",
			route: { connection: "code", model: step.commandId },
			capabilities: {
				hostFacts: false,
				readBoard: false,
				propose: false,
				peerData: false,
				directive: false,
				abort: false,
			},
		});
	let result: ExecutionStepResult;
	try {
		result = await runCode(step, handoffs, codeAbort.signal, run.results, runId);
	} catch (error) {
		failAttemptSeat(seat, error, codeAbort.signal.aborted);
		throw error;
	}
	const canceled = codeAbort.signal.aborted;
	if (canceled) {
		run.canceledSteps.add(step.id);
		result = {
			...result,
			succeeded: false,
			failureReason: result.failureReason ?? "execution plan cancelled this step",
		};
	}
	if (seat !== null) {
		if (result.terminalRunId.length > 0) seat.run = result.terminalRunId;
		const succeeded = result.succeeded && result.integrityValid;
		endAttemptSeat(
			seat,
			{
				outcome: canceled ? "canceled" : succeeded ? "succeeded" : "failed",
				outcomeDetail: result.failureReason ?? `code step ${step.id} passed`,
				...(result.commandRecord === undefined ? {} : { command: result.commandRecord }),
			},
			false,
		);
	}
	return result;
}

/**
 * Scheduler-enforced staleness. A green verification measured the workspace
 * as it stood; a workspace step that finishes afterwards makes that green a
 * statement about a tree nobody has now. Before any dependent may treat the
 * verification as satisfied, the verification runs again.
 */
async function revalidateWaveVerifications(
	run: SchedulerRun,
	ledger: PlanLedger | undefined,
	wave: ReadonlyArray<string>,
	codeAbort: AbortController,
	revalidations: Map<string, number>,
	revalidated: string[],
	isStopped: () => boolean,
	onStop: () => void,
	signal?: AbortSignal,
): Promise<boolean> {
	const candidates = new Set<string>();
	for (const id of wave) {
		const step = run.stepsById.get(id);
		if (step === undefined || run.unneeded.has(id) || run.skipped.has(id)) continue;
		for (const ancestor of executionPlanAncestors(run.plan, id)) {
			const source = run.stepsById.get(ancestor);
			if (source?.kind !== "code" || source.verification !== true) continue;
			const result = run.results.get(ancestor);
			if (result === undefined || !result.succeeded || !result.integrityValid) continue;
			if ((run.completedAt.get(ancestor) ?? 0) >= run.lastMutationSeq) continue;
			candidates.add(ancestor);
		}
	}
	let halt = false;
	for (const id of [...candidates].sort()) {
		if (isStopped() || signal?.aborted) return true;
		const step = run.stepsById.get(id);
		if (step?.kind !== "code") continue;
		// Revalidation runs at most once per verification per wave, and a plan
		// has finitely many waves, so the chain is bounded by the plan's own
		// shape. A fixed cap of 3 aborted any fleet with more than three
		// workspace waves after a loop, a declared plan, not an undeclared loop.
		const spent = revalidations.get(id) ?? 0;
		revalidations.set(id, spent + 1);
		revalidated.push(id);
		const window = `revalidate-${id}-${spent + 1}`;
		const enforced = openBoundary(run, window, [step]);
		const ran = await runCodeStepWithSeat(run, ledger, step, handoffsFor(run, step), codeAbort);
		const [checked] = await closeBoundary(run, window, enforced, [{ step, result: ran }]);
		const result = checked?.result ?? ran;
		recordCompletion(run, step, result);
		// A revalidation is a settle of its step like any other, so the record
		// and every surface reading it hold the verdict the dependents will see.
		await run.adapter.onStepSettled?.(step, result);
		const loop = loopOf(run, step);
		if (step.loop?.role === "check") {
			run.checkPassed.set(step.id, result.succeeded && result.integrityValid);
			if (loop !== null) run.attemptsRun.set(loop.id, (run.attemptsRun.get(loop.id) ?? 0) + 1);
		}
		// A revalidation that comes back red is terminal: the loop that
		// produced the original green has no attempts left to spend on it.
		if (!result.succeeded || !result.integrityValid) {
			if (run.plan.onFailure === "stop") {
				onStop();
				codeAbort.abort();
				halt = true;
			}
		}
	}
	return halt;
}

async function cleanupExecutionRun(options: {
	adapter: ExecutionSchedulerAdapter;
	memberIds: Set<string>;
	reservationOwners: Set<string>;
	stopped: boolean;
	signal: AbortSignal | undefined;
	ledger: PlanLedger | undefined;
	liveController: LiveCollectiveController | undefined;
	cleanupErrors: unknown[];
}): Promise<void> {
	const { adapter, memberIds, reservationOwners, stopped, signal, ledger, liveController, cleanupErrors } = options;
	for (const id of memberIds) {
		try {
			await adapter.drainMember?.(id);
			adapter.collectives?.unbindRun(id);
		} catch (error) {
			cleanupErrors.push(error);
		}
	}

	// Every started launch and terminal is settled before capacity or the
	// shared ledger is released, including late handles after cancellation.
	for (const ownerId of reservationOwners) {
		if (stopped || signal?.aborted) {
			try {
				adapter.releaseUnconsumed(ownerId);
			} catch (error) {
				cleanupErrors.push(error);
			}
		}
		try {
			adapter.release(ownerId);
		} catch (error) {
			cleanupErrors.push(error);
		}
	}
	if (ledger !== undefined) {
		if (liveController !== undefined) {
			await liveController.markClosing();
			adapter.collectives?.unregister(ledger.collective, ledger.ledger);
		}
		try {
			await closeCollective(ledger.ledger, ledger.collective, signal?.aborted === true);
		} catch (error) {
			cleanupErrors.push(error);
		}
	}
}

const LIVE_EDIT_CANCEL: AbortReason = {
	cause: "steer",
	detail: "canceled through live graph edit by the dispatching session",
};

function createSchedulerRun(initialPlan: ExecutionPlan, adapter: ExecutionSchedulerAdapter): SchedulerRun {
	return {
		plan: initialPlan,
		adapter,
		replayed: adapter.replayed ?? new Map<string, ExecutionStepResult>(),
		stepsById: new Map(initialPlan.steps.map((step) => [step.id, step])),
		loopsById: new Map(initialPlan.loops.map((loop) => [loop.id, loop])),
		results: new Map(),
		skipped: new Set(),
		unneeded: new Set(),
		needsDecision: [],
		canceledSteps: new Set(),
		checkPassed: new Map(),
		loopFindings: new Map(),
		attemptsRun: new Map(),
		repairsRun: new Map(),
		writeBoundaries: [],
		sequence: 0,
		completedAt: new Map(),
		lastMutationSeq: 0,
	};
}

export async function executePlan(
	initialPlan: ExecutionPlan,
	adapter: ExecutionSchedulerAdapter,
	signal?: AbortSignal,
): Promise<ExecutionPlanResult> {
	const run = createSchedulerRun(initialPlan, adapter);
	const { replayed, stepsById, results, skipped, unneeded, needsDecision, canceledSteps } = run;
	const { attemptsRun, repairsRun, writeBoundaries } = run;
	const agentSteps = schedulableAgentSteps(run.plan, adapter, replayed);
	// Resolve every hard admission fact before reservation or spawn. Code steps
	// are outside admission entirely: they reserve nothing and spawn no worker.
	// Loop attempts are admitted up front too, because the bound is the ceiling
	// an operator approved and a repair must never be admitted mid-run.
	const admissions = agentSteps.map((step) => adapter.preflight(step));
	const reservation = adapter.reserve(run.plan, admissions);
	const reservationOwners = new Set([reservation.ownerId]);
	const reservationByStep = new Map(agentSteps.map((step) => [step.id, reservation.ownerId]));
	const running = new Map<string, { assignmentId: string | null; canceled: boolean }>();
	const cleanupErrors: unknown[] = [];
	const memberIds = new Set<string>();
	const revalidations = new Map<string, number>();
	const revalidated: string[] = [];
	let stopped = false;
	// Code steps carry no assignment id, so `cancel` cannot reach them. They are
	// aborted through this signal, which the runner turns into a process-group
	// kill on the whole command tree.
	const codeAbort = new AbortController();
	const cancelOne = (owned: { assignmentId: string | null; canceled: boolean }, reason?: AbortReason): void => {
		if (owned.assignmentId === null || owned.canceled) return;
		owned.canceled = true;
		try {
			adapter.cancel(owned.assignmentId, reason);
		} catch (error) {
			cleanupErrors.push(error);
		}
	};
	const cancelOwned = (): void => {
		stopped = true;
		codeAbort.abort();
		for (const owned of running.values()) cancelOne(owned);
	};
	signal?.addEventListener("abort", cancelOwned, { once: true });

	let ledger: PlanLedger | undefined;
	let liveController: LiveCollectiveController | undefined;
	let outcome: ExecutionPlanResult | undefined;
	let primaryError: unknown;
	let failed = false;
	const editedCancelledSteps = new Set<string>();
	const restartingSteps = new Set<string>();
	const skippedOnLedger = new Set<string>();

	const recordLedgerSkip = async (
		stepId: string,
		reason: "unneeded" | "upstream-failed" | "upstream-cancelled",
	): Promise<void> => {
		if (ledger === undefined || skippedOnLedger.has(stepId)) return;
		const taskId = ledger.taskByStep.get(stepId);
		if (taskId === undefined) return;
		skippedOnLedger.add(stepId);
		try {
			await skipTasks(ledger.ledger, ledger.collective, [taskId], reason);
		} catch (error) {
			reportDispatchDiagnostic(`record task.skip(${reason}) for step ${stepId}`, error);
		}
	};

	const skipReasonForStep = (step: ExecutionPlanStep): "upstream-cancelled" | "upstream-failed" => {
		for (const dep of step.dependencies) {
			if (!dependencyBlocks(run, dep, step)) continue;
			if (canceledSteps.has(dep) || editedCancelledSteps.has(dep)) return "upstream-cancelled";
			for (const ancestor of executionPlanAncestors(run.plan, dep)) {
				if (canceledSteps.has(ancestor) || editedCancelledSteps.has(ancestor)) return "upstream-cancelled";
			}
		}
		return "upstream-failed";
	};

	/** The single splice path shared by `adapter.spliceAfter` and R3 live graph edits. */
	const applySplice = (
		spliced: ExecutionPlan,
		additions: ReadonlyArray<ExecutionPlanAgentStep>,
		preReserved?: { ownerId: string | undefined; stepIds: ReadonlyArray<string> },
	): void => {
		for (const entry of spliced.steps) stepsById.set(entry.id, entry);
		if (preReserved !== undefined) {
			if (preReserved.ownerId !== undefined) {
				reservationOwners.add(preReserved.ownerId);
				for (const id of preReserved.stepIds) reservationByStep.set(id, preReserved.ownerId);
			}
		} else if (additions.length > 0) {
			const newAdmissions = additions.map((addition) => adapter.preflight(addition));
			const additionalReservation = adapter.reserve(spliced, newAdmissions);
			reservationOwners.add(additionalReservation.ownerId);
			for (const addition of additions) reservationByStep.set(addition.id, additionalReservation.ownerId);
		}
		run.plan = spliced;
		liveController?.syncPlan(spliced);
	};

	const drainSafePoint = (): boolean => {
		let changed = false;
		for (const splice of liveController?.drainPendingSplices() ?? []) {
			applySplice(splice.plan, splice.additions, {
				ownerId: splice.reservationOwnerId,
				stepIds: splice.reservedStepIds,
			});
			changed = true;
		}
		for (const stepId of [...restartingSteps]) {
			if (running.has(stepId)) continue;
			results.delete(stepId);
			canceledSteps.delete(stepId);
			restartingSteps.delete(stepId);
			changed = true;
		}
		return changed;
	};

	const earliestPendingWaveIndex = (): number => {
		for (let index = 0; index < run.plan.waves.length; index += 1) {
			const wave = run.plan.waves[index] ?? [];
			if (wave.some((id) => !results.has(id) && !skipped.has(id) && !unneeded.has(id) && !editedCancelledSteps.has(id))) {
				return index;
			}
		}
		return run.plan.waves.length;
	};

	try {
		ledger = await openPlanLedger(run.plan, agentSteps, replayed, adapter);
		if (ledger !== undefined) {
			liveController = createLiveCollectiveController({
				ledger,
				adapter,
				initialPlan: run.plan,
				ownerSessionId: adapter.ownerSessionId ?? null,
				running,
				results,
				skipped,
				unneeded,
				canceledSteps,
				editedCancelledSteps,
				restartingSteps,
				cancelRunning: (stepId) => {
					const owned = running.get(stepId);
					if (owned !== undefined) cancelOne(owned, LIVE_EDIT_CANCEL);
				},
			});
			adapter.collectives?.register(liveController.handle);
			adapter.onCollectiveOpened?.(liveController.handle);
		}
		await replayPrefix(run);
		const collectiveKey = ledger === undefined ? null : `${ledger.ledger}:${ledger.collective}`;
		let waveIndex = 0;
		for (;;) {
			while (waveIndex < run.plan.waves.length) {
				if (drainSafePoint()) {
					waveIndex = earliestPendingWaveIndex();
					if (waveIndex >= run.plan.waves.length) break;
				}
				const wave = run.plan.waves[waveIndex];
				if (wave === undefined) break;
				if (stopped || signal?.aborted) break;
				if (
					await revalidateWaveVerifications(
						run,
						ledger,
						wave,
						codeAbort,
						revalidations,
						revalidated,
						() => stopped,
						() => {
							stopped = true;
						},
						signal,
					)
				) {
					break;
				}
				const admitted: Array<{ step: ExecutionPlanStep; handoffs: ExecutionHandoff[] }> = [];
				for (const id of wave) {
					const step = stepsById.get(id);
					if (!step) throw new Error(`execution plan: unknown scheduled step '${id}'`);
					if (results.has(id) || editedCancelledSteps.has(id) || skipped.has(id) || unneeded.has(id)) continue;
					if (isUnneeded(run, step)) {
						unneeded.add(step.id);
						await recordLedgerSkip(step.id, "unneeded");
						continue;
					}
					if (step.dependencies.some((dependency) => dependencyBlocks(run, dependency, step))) {
						skipped.add(step.id);
						await recordLedgerSkip(step.id, skipReasonForStep(step));
						continue;
					}
					admitted.push({ step, handoffs: handoffsFor(run, step) });
				}
				const admissionGroups: Array<typeof admitted> = [];
				if (run.plan.writers === 1) {
					const readers = admitted.filter(({ step }) => !isExecutionPlanWriter(step));
					const writers = admitted.filter(({ step }) => isExecutionPlanWriter(step));
					if (writers.length === 0) admissionGroups.push(readers);
					else {
						admissionGroups.push([...readers, ...(writers[0] === undefined ? [] : [writers[0]])]);
						for (const writer of writers.slice(1)) admissionGroups.push([writer]);
					}
				} else admissionGroups.push(admitted);
				let groupSpliced = false;
				for (const [groupIndex, group] of admissionGroups.entries()) {
					if (stopped || signal?.aborted) break;
					const launch = group.filter(
						(entry): entry is { step: ExecutionPlanAgentStep; handoffs: ExecutionHandoff[] } =>
							entry.step.kind === "agent" && !editedCancelledSteps.has(entry.step.id),
					);
					const codeWork = group.filter(
						(entry): entry is { step: ExecutionPlanCodeStep; handoffs: ExecutionHandoff[] } =>
							entry.step.kind === "code" && !editedCancelledSteps.has(entry.step.id),
					);
					const writing = group.filter(({ step }) => isExecutionPlanWriter(step) && !editedCancelledSteps.has(step.id));
					if (writing.length > 0) adapter.beforeWriters?.(writing.map(({ step }) => step.id));
					const boundaryWindow = groupIndex === 0 ? `wave-${waveIndex}` : `wave-${waveIndex}-writer-${groupIndex + 1}`;
					const enforced = openBoundary(
						run,
						boundaryWindow,
						group.map((entry) => entry.step),
					);
					const failures: unknown[] = [];
					const fail = (error: unknown): void => {
						failures.push(error);
						cancelOwned();
					};
					const onSettled = (step: ExecutionPlanStep, result: ExecutionStepResult): void => {
						if (restartingSteps.has(step.id) || editedCancelledSteps.has(step.id)) return;
						if (isPlanFailure(run, step, result) && run.plan.onFailure === "stop") cancelOwned();
					};
					const terminals: Array<Promise<PromiseSettledResult<{ step: ExecutionPlanStep; result: ExecutionStepResult }>[]>> =
						[];
					// Own each launch independently and observe its terminal promise as
					// soon as it arrives, even while a sibling is still starting.
					await Promise.allSettled(
						launch.map(async ({ step, handoffs }) => {
							if (stopped || signal?.aborted || editedCancelledSteps.has(step.id)) return;
							const owned = { assignmentId: null as string | null, canceled: false };
							running.set(step.id, owned);
							try {
								const handle = await adapter.run(
									step,
									handoffs,
									{ ownerId: reservationByStep.get(step.id) ?? reservation.ownerId, memberId: step.id },
									planSeat(ledger, step.id),
									codeAbort.signal,
								);
								owned.assignmentId = handle.assignmentId;
								// Synthetic canceled handles represent queued steps aborted before launch, never live runs.
								if (!handle.assignmentId.startsWith("canceled-")) {
									memberIds.add(handle.assignmentId);
									if (collectiveKey !== null) adapter.collectives?.bindRun(collectiveKey, handle.assignmentId);
								}
								const terminal = handle.result.then(
									(result) => {
										// Preserve receipt references and output; this overlay records
										// scheduler cancellation, not a fabricated worker receipt.
										if (owned.canceled) canceledSteps.add(step.id);
										const settled = owned.canceled
											? {
													...result,
													succeeded: false,
													failureReason: result.failureReason ?? "execution plan cancelled this step",
												}
											: result;
										onSettled(step, settled);
										if (settled.succeeded) running.delete(step.id);
										return { step: step as ExecutionPlanStep, result: settled };
									},
									(error: unknown) => {
										fail(error);
										throw error;
									},
								);
								terminals.push(Promise.allSettled([terminal]));
								if (stopped || signal?.aborted) {
									cancelOne(owned);
								} else if (editedCancelledSteps.has(step.id) || restartingSteps.has(step.id)) {
									cancelOne(owned, LIVE_EDIT_CANCEL);
								}
							} catch (error) {
								running.delete(step.id);
								fail(error);
							}
							return;
						}),
					);
					// Code work retains the startup barrier and shares cancellation with
					// agents, but has no assignment handle to release.
					const codeTerminals =
						stopped || signal?.aborted
							? []
							: codeWork.map(async ({ step, handoffs }) => {
									try {
										const result = await runCodeStepWithSeat(run, ledger, step, handoffs, codeAbort);
										onSettled(step, result);
										return { step: step as ExecutionPlanStep, result };
									} catch (error) {
										fail(error);
										throw error;
									}
								});
					const outcomes = (await Promise.all([...terminals, Promise.allSettled(codeTerminals)])).flat();
					for (const id of memberIds) {
						try {
							await adapter.drainMember?.(id);
							memberIds.delete(id);
							adapter.collectives?.unbindRun(id);
						} catch (error) {
							fail(error);
						}
					}
					const ran = outcomes.flatMap((outcome) => (outcome.status === "fulfilled" ? [outcome.value] : []));
					const settlementOrder = [...launch, ...codeWork].map(({ step }) => step.id);
					ran.sort((a, b) => settlementOrder.indexOf(a.step.id) - settlementOrder.indexOf(b.step.id));

					// The boundary is settled before anything is recorded or handed on, so
					// a rolled-back step never appears upstream of the work it would have
					// contaminated.
					let settled: typeof ran;
					try {
						settled = await closeBoundary(run, boundaryWindow, enforced, ran);
					} catch (error) {
						if (failures.length === 0) throw error;
						throw new AggregateError([...failures, error], "execution plan failure and boundary verification failed", {
							cause: failures[0],
						});
					}
					for (const { step, result } of settled) {
						running.delete(step.id);
						if (restartingSteps.has(step.id)) continue;
						recordCompletion(run, step, result);
						try {
							await adapter.onStepSettled?.(step, result);
						} catch (error) {
							failures.push(error);
							cancelOwned();
						}
						if (step.loop?.role === "repair") {
							repairsRun.set(step.loop.loopId, (repairsRun.get(step.loop.loopId) ?? 0) + 1);
						}
					}
					if (failures.length === 1) throw failures[0];
					if (failures.length > 1)
						throw new AggregateError(failures, "execution plan launch or result failed", { cause: failures[0] });
					// Loop continuation is decided after the wave settles, so a gate's
					// verdict is read from a sealed result rather than from a live stream.
					for (const { step, result } of settled) {
						if (restartingSteps.has(step.id)) continue;
						if (!canceledSteps.has(step.id)) await settleCheck(run, step, result);
						else if (step.loop?.role === "check")
							attemptsRun.set(step.loop.loopId, (attemptsRun.get(step.loop.loopId) ?? 0) + 1);
					}
					// A loop that spent its last attempt without converging ends the run
					// under a stop policy, whether the verdict came from an exit code or
					// from a gate that answered "no" perfectly well.
					const exhausted = settled.some(({ step }) => {
						const loop = step.loop?.role === "check" ? loopOf(run, step) : null;
						return (
							loop !== null && step.loop !== undefined && step.loop.attempt >= loop.maxAttempts && !loopResolved(run, loop)
						);
					});
					if (
						(exhausted ||
							settled.some(
								({ step, result }) =>
									!restartingSteps.has(step.id) && !editedCancelledSteps.has(step.id) && isPlanFailure(run, step, result),
							)) &&
						run.plan.onFailure === "stop"
					) {
						stopped = true;
					}
					if (drainSafePoint()) {
						groupSpliced = true;
						break;
					}
				}
				if (groupSpliced) {
					waveIndex = earliestPendingWaveIndex();
					continue;
				}
				if (!stopped && adapter.spliceAfter !== undefined) {
					for (const stepId of wave) {
						const step = stepsById.get(stepId);
						const settled = results.get(stepId);
						if (
							step?.kind !== "agent" ||
							step.plan === undefined ||
							settled === undefined ||
							!settled.succeeded ||
							!settled.integrityValid
						) {
							continue;
						}
						const spliced = await adapter.spliceAfter(run.plan, step, settled);
						if (spliced === null) continue;
						const previousIds = new Set(run.plan.steps.map((entry) => entry.id));
						const additions = spliced.steps.filter(
							(entry): entry is ExecutionPlanAgentStep => !previousIds.has(entry.id) && entry.kind === "agent",
						);
						applySplice(spliced, additions);
					}
				}
				if (drainSafePoint()) {
					waveIndex = earliestPendingWaveIndex();
				} else {
					waveIndex += 1;
				}
			}
			// Safe point before close: finish any in-flight live edit and check pending proposals.
			if (!stopped && !signal?.aborted && liveController !== undefined) {
				await liveController.waitForIdle();
				if (drainSafePoint()) {
					waveIndex = earliestPendingWaveIndex();
					if (waveIndex < run.plan.waves.length) continue;
				}
				if (ledger !== undefined && adapter.awaitPendingDecisions !== undefined) {
					const view = heldLedger(ledger.ledger)?.collective(ledger.collective);
					if (view !== undefined && pendingGraphProposals(view).length > 0) {
						await adapter.awaitPendingDecisions(liveController.handle);
						await liveController.waitForIdle();
						if (drainSafePoint()) {
							waveIndex = earliestPendingWaveIndex();
							if (waveIndex < run.plan.waves.length) continue;
						}
					}
				}
			}
			break;
		}
		if (stopped && ledger !== undefined) {
			const stopReason: "upstream-cancelled" | "upstream-failed" =
				editedCancelledSteps.size > 0 || canceledSteps.size > 0 ? "upstream-cancelled" : "upstream-failed";
			for (const step of run.plan.steps) {
				if (results.has(step.id) || skipped.has(step.id) || unneeded.has(step.id) || editedCancelledSteps.has(step.id)) {
					continue;
				}
				await recordLedgerSkip(step.id, stopReason);
			}
		}
		outcome = {
			planHash: run.plan.hash,
			results,
			skipped: [...skipped],
			unneeded: [...unneeded],
			loops: loopOutcomes(run),
			checkPassed: run.checkPassed,
			revalidated: [...revalidated],
			needsDecision: [...needsDecision],
			writeBoundaries: [...writeBoundaries],
		};
	} catch (error) {
		failed = true;
		primaryError = error;
		cancelOwned();
	} finally {
		signal?.removeEventListener("abort", cancelOwned);
		await cleanupExecutionRun({
			adapter,
			memberIds,
			reservationOwners,
			stopped,
			signal,
			ledger,
			liveController,
			cleanupErrors,
		});
	}
	if (cleanupErrors.length > 0) {
		throw new AggregateError(
			failed ? [primaryError, ...cleanupErrors] : cleanupErrors,
			"execution plan cleanup failed",
			failed ? { cause: primaryError } : undefined,
		);
	}
	if (failed) throw primaryError;
	if (outcome === undefined) throw new Error("execution plan did not produce an outcome");
	return outcome;
}
