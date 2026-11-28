// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The one fleet-run execution path.
 *
 * A compiled fleet plan is driven here and nowhere else, so every surface that
 * starts a fleet gets identical admission, autonomy, receipts, gate decisions,
 * write-boundary enforcement, and durable ledger rows. The operator surface
 * that calls it owns presentation only: this module writes nothing to stdout
 * and reports progress through callbacks.
 *
 * Everything the run needs is passed in. The module resolves no playbook by
 * itself, loads no domain, and reads no configuration, which is what lets a
 * headless CLI invocation and an interactive approval share it.
 */

import { DEFAULT_SETTINGS } from "../../core/defaults.js";
import { sha256Hex } from "../../core/hash.js";
import { telemetryContext } from "../../core/telemetry/context.js";
import { telemetryJournalPath, telemetryRunDirectory } from "../../core/telemetry/paths.js";
import { sumPricing, sumRunSpend, sumRunTokens } from "../../core/telemetry/pricing.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { gitCheckoutRoot } from "../../tools/task-worktree.js";
import { normalizeLedgerId } from "../agentives/index.js";
import { activeDecisionRefs } from "../session/decision-board.js";
import { claimAssignmentVerdict, recordAssignmentAttempt, settleStoredAssignment } from "./assignment-store.js";
import { fleetAdmissionRefusal } from "./capacity-lease.js";
import { codeStepDir, commitPointSnapshot, readCommitBaseline, writeCommitBaseline } from "./code-step.js";
import type { DispatchRequest } from "./contract.js";
import { type ExecutionPlanCodeStep, type ExecutionPlanStep, executionPlanIdentityHash } from "./execution-plan.js";
import {
	type ExecutionPlanResult,
	type ExecutionSchedulerAdapter,
	type ExecutionStepResult,
	executePlan,
} from "./execution-scheduler.js";
import { createFleetEventJournal, type FleetEventJournal } from "./fleet-event-journal.js";
import { reserveFleetMembers } from "./fleet-run/reserve.js";
import { runFleetAgentStep } from "./fleet-run/run-agent.js";
import { runFleetCodeStep } from "./fleet-run/run-code.js";
import {
	assertApprovedStepRoute,
	type FleetRunScope,
	NO_WORKER_RESERVATION,
	resultContractAuthorship,
} from "./fleet-run/scope.js";
import { decideFleetLoop, onFleetStepSettled, spliceFleetPlan } from "./fleet-run/settle.js";
import type {
	ExecuteFleetRunInput,
	FleetNoticeKind,
	FleetRunOutcome,
	FleetRunStepEvent,
	FleetRunStepOutcome,
} from "./fleet-run-types.js";
import { fleetPlanWaveIndex, replayedStepRun, type StepRun } from "./fleet-step-run.js";
import { keepFleetTaskWorktree, openFleetTaskWorktree } from "./fleet-task-worktree.js";
import { dispatchOwnerOf } from "./ownership.js";
import { type FleetRootTelemetry, openFleetRootTelemetry } from "./run-telemetry.js";
import { type FleetRunRecord, writeFleetRun, writeFleetRunSync } from "./state.js";
import type { RunResult } from "./types.js";
import type { WriteBoundaryAttribution } from "./write-boundary.js";
import { createWriteBoundaryEnforcer } from "./write-boundary-enforcer.js";
import { joinWriterSet } from "./writer-set.js";

function preflightAgentStep(
	input: ExecuteFleetRunInput,
	workspaceRoot: string,
	fleetRootId: string,
	decisionRefs: ReadonlyArray<string>,
	step: Extract<ExecutionPlanStep, { kind: "agent" }>,
) {
	const request: DispatchRequest = {
		agentId: step.agentId,
		executionRole: step.executionRole,
		task: step.task,
		cwd: workspaceRoot,
		requestOrigin: "user",
		...(input.turnConstraints !== undefined ? { turnConstraints: input.turnConstraints } : {}),
		...(decisionRefs.length > 0 ? { decisionRefs } : {}),
		lineage: { parentRunId: input.resume?.record.id ?? fleetRootId, rootRunId: fleetRootId, attempt: 0, depth: 1 },
		...(step.scope === "readonly" ? { readOnly: true as const } : {}),
		...(step.connection !== undefined ? { connection: step.connection } : {}),
		...(step.profile !== undefined ? { workerProfile: step.profile } : {}),
	};
	const resolution = input.dispatch.preview?.(request);
	if (!resolution) throw new Error(`fleet preflight cannot resolve step '${step.id}'`);
	assertApprovedStepRoute(input.approvedRoutes, step.id, resolution);
	return { step, costUpperBoundUsd: resolution.costUpperBoundUsd, nodeId: resolution.node.id };
}

/**
 * Run a compiled fleet plan to completion.
 *
 * The caller has already compiled the plan, resolved every agent, and passed
 * preflight; this drives the scheduler and seals the durable artifacts. It
 * throws only when the scheduler itself cannot proceed, so a red step is a
 * result rather than an exception.
 */
export async function executeFleetRun(input: ExecuteFleetRunInput): Promise<FleetRunOutcome> {
	// A drained gate refuses the run before the task worktree, the writer set or the root record exists.
	const refusal = fleetAdmissionRefusal();
	if (refusal !== null) throw new Error(refusal);
	if (input.plan.isolation !== "worktree") return executeFleetRunIn(input, { root: input.workspaceRoot });
	// A `worktree` playbook runs every step in one task worktree and never writes the operator's checkout.
	const worktree = openFleetTaskWorktree({
		workspaceRoot: input.workspaceRoot,
		fleetRootId: input.fleetRootId,
		...(input.resume !== undefined ? { resumeWorktree: input.resume.record.worktree ?? input.resume.record.id } : {}),
		...(input.settings?.fleet?.worktrees !== undefined
			? { worktreeRootSetting: input.settings.fleet.worktrees.root }
			: {}),
		remoteEligible: (input.settings?.fleet?.nodes?.length ?? 0) > 0,
		onNotice: (text, kind) => input.onNotice?.(text, kind),
	});
	let recordWritten = false;
	let completedClean = false;
	try {
		const outcome = await executeFleetRunIn(input, {
			root: worktree.path,
			taskWorktree: worktree.runId,
			onRecordWritten: () => {
				recordWritten = true;
			},
		});
		completedClean = outcome.cleanRun;
		return outcome;
	} finally {
		// Only a run with a durable ledger record is resumable; a resumed run that ended before writing its own record
		// restores the prior run's kept worktree instead of discarding it or advertising an unrecorded root id.
		const resumeRootId =
			!recordWritten && input.resume !== undefined
				? input.resume.record.id
				: recordWritten && !completedClean && input.stopped?.() === true
					? input.fleetRootId
					: null;
		const kept = keepFleetTaskWorktree(
			worktree,
			{ fleetRootId: input.fleetRootId, playbookName: input.playbookName, resumeRootId },
			(text, kind) => input.onNotice?.(text, kind),
		);
		if (kept !== null) input.onWorktreeKept?.(kept);
	}
}

/** Where a run executes: the checkout it was started in, or its task worktree. */
interface FleetRunPlace {
	root: string;
	/** Run id of the task worktree `root` is, recorded so a resume continues there. */
	taskWorktree?: string;
	/** Called once the run's initial durable ledger record is on disk and resumable. */
	onRecordWritten?: () => void;
}

async function writeInitialFleetRun(record: FleetRunRecord, place: FleetRunPlace): Promise<string> {
	const digest = sha256Hex(await writeFleetRun(record));
	place.onRecordWritten?.();
	return digest;
}

async function executeFleetRunIn(input: ExecuteFleetRunInput, place: FleetRunPlace): Promise<FleetRunOutcome> {
	// Taken before the root claims its verdict or writes a record, so a refused
	// run leaves no durable trace and its minted id never reads as a real root.
	// A fleet holds the checkout's writer set for its whole run; another fleet or another process's writer there queues
	// it until the fleet run wall clock passes (DESIGN 4.5).
	const lease = await joinWriterSet({
		checkout: gitCheckoutRoot(place.root) ?? place.root,
		member: {
			group: input.fleetRootId,
			roots: null,
			isolated: false,
			agentId: "fleet",
			runId: input.fleetRootId,
			fleet: true,
		},
		deadlineAt: Date.now() + (input.settings?.fleet ?? DEFAULT_SETTINGS.fleet).limits.runTimeoutMs,
		...(input.signal !== undefined ? { signal: input.signal } : {}),
		onQueued: (waitingOn) =>
			input.onNotice?.(`fleet ${input.fleetRootId} queued behind ${waitingOn}; it starts when that settles`, "progress"),
	});
	let emergencySeal = (): void => {};
	const unregisterEmergency = input.registerEmergencySeal?.(() => {
		try {
			emergencySeal();
		} catch {
			/* Forced shutdown persistence is best effort. */
		}
		try {
			lease.release();
		} catch {
			/* A dead owner can be reclaimed on the next run. */
		}
	});
	let rootTelemetry: FleetRootTelemetry | undefined;
	try {
		try {
			rootTelemetry = await openFleetRootTelemetry(
				input.fleetRootId,
				telemetryContext()?.sessionId ?? null,
				telemetryRunDirectory(pancodeStateDir(), input.fleetRootId),
			);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(`fleet root telemetry journal unavailable: ${message}`, { cause: error });
		}
		return await runFleetHoldingWorkspace(
			input,
			place,
			(seal) => {
				emergencySeal = seal;
			},
			rootTelemetry,
		);
	} finally {
		// The root's seal failing fails the fleet run, after its workspace lock is released (#434).
		try {
			await rootTelemetry?.close();
		} finally {
			try {
				lease.release();
			} catch (error) {
				// The record names this live process, so other processes queue behind
				// it until it exits; say so rather than let the leftover look like a hang.
				const message = error instanceof Error ? error.message : String(error);
				input.onNotice?.(`could not release the checkout's writer set: ${message}`);
			}
			unregisterEmergency?.();
		}
	}
}

/**
 * A fleet's own word on its ledger row. A settle that cannot be written leaves
 * the row `running`, which startup reconciliation resolves to failed, so a lost
 * write never becomes a false success. The event journal lands first, so a
 * settled fleet's journal is on disk through its seal.
 */
async function settleFleetAssignment(
	events: FleetEventJournal,
	fleetRootId: string,
	record: FleetRunRecord,
	cleanRun: boolean,
): Promise<unknown> {
	await events.flush();
	return settleStoredAssignment(
		fleetRootId,
		record.steps.at(-1)?.result.terminalRunId ?? fleetRootId,
		cleanRun ? "succeeded" : "failed",
		"fleet",
	).catch(() => undefined);
}

/** The live plan's steps that ran, out of those it planned, and the ones that never ran nor were found unneeded. */
function stepCoverage(
	steps: ReadonlyArray<{ id: string }>,
	result: { results: ReadonlyMap<string, unknown>; unneeded: ReadonlyArray<string> },
): Pick<FleetRunOutcome, "notRunStepIds" | "plannedStepCount" | "ranStepCount"> {
	return {
		notRunStepIds: steps
			.filter((step) => !result.results.has(step.id) && !result.unneeded.includes(step.id))
			.map((step) => step.id),
		plannedStepCount: steps.length,
		ranStepCount: steps.filter((step) => result.results.has(step.id)).length,
	};
}
async function runFleetHoldingWorkspace(
	input: ExecuteFleetRunInput,
	place: FleetRunPlace,
	setEmergencySeal: (seal: () => void) => void,
	rootTelemetry: FleetRootTelemetry,
): Promise<FleetRunOutcome> {
	const { dispatch, agents, fleetRootId } = input;
	// Every step, check, commit and boundary snapshot works here; the record keeps the checkout the run started in.
	const workspaceRoot = place.root;
	/** A start the admission check canceled throws the abort reason, so the plan stops the way a signal stops it. */
	const refuseCanceledAdmission = (): void => {
		if (input.beforeStepAdmission === undefined) return;
		input.beforeStepAdmission();
		if (input.signal?.aborted === true) throw input.signal.reason;
	};
	const decisionRefs = activeDecisionRefs(input.getDecisionBoard?.() ?? []);
	let livePlan = input.plan;
	const replayed = input.resume?.replayed ?? new Map<string, ExecutionStepResult>();
	const notice = (text: string, kind?: FleetNoticeKind): void => input.onNotice?.(text, kind);
	const fleetRunRecord: FleetRunRecord = {
		version: 1,
		id: fleetRootId,
		cwd: input.workspaceRoot,
		fleet: input.playbookName,
		planHash: livePlan.hash,
		planIdentityHash: executionPlanIdentityHash(livePlan),
		stepIds: livePlan.steps.map((step) => step.id),
		planSteps: livePlan.steps.map((step) => structuredClone(step)),
		vars: { ...(input.vars ?? {}) },
		startedAt: new Date().toISOString(),
		endedAt: null,
		resumedFrom: input.resume?.record.id ?? null,
		...(place.taskWorktree !== undefined ? { worktree: place.taskWorktree } : {}),
		steps: [...replayed].map(([stepId, result]) => ({ stepId, result })),
	};
	// Every step of this run dispatches under `fleetRootId` as its lineage root,
	// so every agent step also settles the assignment row of that id. One step is
	// not the run, and letting the last one to finish write the row reported a
	// green step of a run that aborted at step 2 of 7 as `succeeded`. The run
	// claims the verdict here and answers for itself at the end. The claim comes
	// before the root record exists, so a record whose owner is not alive is a
	// run that will never append to its journal (`fleet events --follow`).
	await claimAssignmentVerdict(fleetRootId, "fleet");
	// The digest of the last root record bytes this run wrote, which the final
	// journal line names.
	let sealed = false;
	let manifestDigest = await writeInitialFleetRun(fleetRunRecord, place);
	const writeManifest = async (): Promise<string> => {
		if (sealed) return manifestDigest;
		const digest = sha256Hex(await writeFleetRun(fleetRunRecord));
		manifestDigest = digest;
		return digest;
	};
	const events = createFleetEventJournal(fleetRootId);
	// A code step's record is its `code_step.settled` in this root's journal (#434).
	const rootJournalPath = telemetryJournalPath(telemetryRunDirectory(pancodeStateDir(), fleetRootId));
	const stepDispatched = (event: FleetRunStepEvent): void => {
		if (event.replayed !== true) {
			events.append({
				type: "step_dispatched",
				stepId: event.stepId,
				kind: event.kind,
				waveIndex: event.waveIndex,
				assignmentId: event.assignmentId,
				...(event.agentId !== undefined ? { agentId: event.agentId } : {}),
				...(event.commandId !== undefined ? { commandId: event.commandId } : {}),
			});
		}
		input.onStepDispatched?.(event);
	};
	const sealEvents = (outcome: "succeeded" | "failed" | "aborted", forced = false): void => {
		if (sealed) return;
		sealed = true;
		events.append({
			type: "fleet_sealed",
			outcome,
			endedAt: fleetRunRecord.endedAt ?? new Date().toISOString(),
			stepCount: fleetRunRecord.steps.length,
			manifestDigest,
			...(forced ? { forced: true } : {}),
		});
	};
	setEmergencySeal(() => {
		if (sealed) return;
		try {
			fleetRunRecord.endedAt = new Date().toISOString();
			manifestDigest = sha256Hex(writeFleetRunSync(fleetRunRecord));
		} finally {
			sealEvents("aborted", true);
		}
	});
	/**
	 * Stamp the run's end and write the final record. A write that throws puts
	 * `endedAt` back, so the seal never names an end that no record on disk carries.
	 */
	const writeEndedManifest = async (): Promise<void> => {
		if (sealed) return;
		fleetRunRecord.endedAt = new Date().toISOString();
		try {
			await writeManifest();
		} catch (error) {
			fleetRunRecord.endedAt = null;
			throw error;
		}
	};
	/** File one step's terminal run id, whichever kind produced it. */
	const fileStepAttempt = (terminalRunId: string): Promise<unknown> =>
		recordAssignmentAttempt(fleetRootId, terminalRunId);
	const boundaryEnforcer = createWriteBoundaryEnforcer({
		root: workspaceRoot,
		rootId: fleetRootId,
		boundaryFor: (stepId) => livePlan.steps.find((step) => step.id === stepId)?.writes,
		recordedWritesFor: (stepId) => {
			const step = livePlan.steps.find((entry) => entry.id === stepId);
			// A code step runs a registered command in a subprocess. Nothing
			// enumerates what that command wrote, so the step contributes no record
			// and its window falls back to blaming the whole diff.
			if (step === undefined) return null;
			if (step.kind !== "agent") {
				return {
					recorded: [],
					complete: false,
					downgrades: [
						{
							reason: "code_step_untracked",
							tool: null,
							toolCallId: null,
							runId: null,
							stepId,
						},
					],
				} satisfies WriteBoundaryAttribution;
			}
			const receipt = receiptsByStep.get(stepId);
			if (receipt === undefined) return null;
			// A missing record keeps the reason the enforcer would have given it,
			// now naming the attempt rather than only the step.
			const unavailable = (runId: string): WriteBoundaryAttribution => ({
				recorded: [],
				complete: false,
				downgrades: [{ reason: "write_record_unavailable", tool: null, toolCallId: null, runId, stepId }],
			});
			const attempts = (attemptRunIdsByStep.get(stepId) ?? [receipt.runId]).map((runId): WriteBoundaryAttribution => {
				if (dispatch.observedRunWriteAttribution !== undefined) {
					return dispatch.observedRunWriteAttribution(runId) ?? unavailable(runId);
				}
				const recorded = dispatch.observedRunWrites?.(runId) ?? null;
				return recorded === null ? unavailable(runId) : { recorded, complete: true, downgrades: [] };
			});
			return {
				recorded: [...new Set(attempts.flatMap((attempt) => attempt.recorded))],
				complete: attempts.every((attempt) => attempt.complete),
				downgrades: attempts.flatMap((attempt) => attempt.downgrades ?? []),
			};
		},
		onVerdict(verdict, path) {
			// Concurrent changes are reported too. The window did not fail for them
			// and nothing was touched, and an operator whose file changed under a
			// running fleet should hear it from the fleet.
			if (verdict.detail === null) return;
			notice(`write boundary ${verdict.window}: ${verdict.detail} record=${path}`, "write-boundary");
		},
	});
	// A step's verdict is the result the scheduler records, never the run's own:
	// a run can pass and its step still fail (a write-boundary rollback, a
	// cancellation). What the operator hears waits for that record and reads
	// its verdict from the recorded entry, as the events journal does.
	const unrecordedSettles = new Map<
		string,
		{ outcome: FleetRunStepOutcome; announce: (outcome: FleetRunStepOutcome) => void }
	>();
	const announceSettled = (
		step: ExecutionPlanStep,
		outcome: FleetRunStepOutcome,
		announce: (outcome: FleetRunStepOutcome) => void,
	): void => {
		unrecordedSettles.set(step.id, { outcome, announce });
	};
	const receipts: RunResult[] = [];
	const receiptsByStep = new Map<string, StepRun>();
	// Paths a workspace code step created or edited, so a later loop check runs
	// a test it generated exactly as it runs an agent ancestor's changed tests.
	// Null marks a step whose changes could not be measured (no git status).
	const codeChangedPathsByStep = new Map<string, ReadonlyArray<string> | null>();
	const attemptRunIdsByStep = new Map<string, ReadonlyArray<string>>();
	const memberReceipts = async (runId: string, firstReceipt: RunResult) =>
		dispatch.waitForMember ? dispatch.waitForMember(runId) : { receipt: firstReceipt, receipts: [firstReceipt] };
	const recordMemberReceipts = async (
		member: { receipt: RunResult; receipts: ReadonlyArray<RunResult> },
		stepId?: string,
	): Promise<RunResult> => {
		if (stepId !== undefined) {
			const runIds = member.receipts.map((receipt) => receipt.runId);
			attemptRunIdsByStep.set(stepId, runIds);
		}
		// #231 requires the fleet to pay for every attempt while only the final
		// receipt determines the step's verdict and evidence handed to dependents.
		for (const receipt of member.receipts) {
			receipts.push(receipt);
			await fileStepAttempt(receipt.runId);
		}
		return member.receipt;
	};
	const collectMemberReceipts = async (runId: string, firstReceipt: RunResult, stepId?: string) =>
		recordMemberReceipts(await memberReceipts(runId, firstReceipt), stepId);
	// A replayed step is announced after the run's own start, so a stream reads fleet_started before any step line.
	const replayAnnouncements: Array<() => void> = [];
	for (const [stepId, replayedResult] of replayed) {
		try {
			const run = replayedStepRun(replayedResult.terminalRunId, replayedResult.runDigest);
			if (run !== null) receiptsByStep.set(stepId, run);
		} catch {
			// Deterministic results and runs whose scope cannot be read carry no run projection.
		}
		const step = livePlan.steps.find((entry) => entry.id === stepId);
		if (step === undefined) continue;
		const event: FleetRunStepEvent = {
			stepId,
			kind: step.kind,
			waveIndex: fleetPlanWaveIndex(livePlan, stepId),
			assignmentId: replayedResult.assignmentId,
			...(step.kind === "agent" ? { agentId: step.agentId } : { commandId: step.commandId }),
			replayed: true,
		};
		// A replay whose run cannot be read back has no cost claim at all: unknown, never a zero.
		const pricing =
			receiptsByStep.get(stepId)?.pricing ??
			sumPricing([{ usd: { kind: "unknown", reason: "not-observed" }, pricedBy: "none" }]);
		replayAnnouncements.push(() => {
			stepDispatched(event);
			input.onStepSettled?.({
				...event,
				succeeded: true,
				terminalRunId: replayedResult.terminalRunId,
				pricing,
				result: replayedResult,
			});
		});
		await fileStepAttempt(replayedResult.terminalRunId);
	}
	const planStep = (stepId: string) => livePlan.steps.find((entry) => entry.id === stepId);
	const proposalMembers = new Map<string, Array<{ memberId: string; request: DispatchRequest }>>();

	// Freshness is coordinator-owned execution state. Worker prose cannot set
	// either flag: a successful deterministic verification sets the first, and
	// an integrity-valid independent gate decision sets the second. Any later
	// workspace agent invalidates both before a commit may read them.
	let validationFresh = false;
	let independentReviewFresh = false;

	/**
	 * The commit message is the words of the agent that produced the work, and
	 * only that agent's. Candidates are consulted newest first; when none of
	 * them authored one, code writes a deterministic line rather than inventing
	 * a sentence or reusing somebody else's.
	 */
	const commitMessageFor = (
		step: ExecutionPlanCodeStep,
		priorResults: ReadonlyMap<string, { output: string }>,
	): string => {
		for (const candidate of step.commitFrom ?? []) {
			const source = planStep(candidate);
			const result = priorResults.get(candidate);
			if (source === undefined || source.kind !== "agent" || result === undefined) continue;
			const resultContract = agents.getSpec(source.agentId)?.resultContract ?? null;
			if (resultContract === null) continue;
			const authored = resultContractAuthorship(resultContract, result.output);
			if (authored.commitMessage !== null) return authored.commitMessage;
			if (authored.summary !== null) return `pancode(${fleetRootId}): ${authored.summary}`;
		}
		return `pancode(${fleetRootId}): ${input.playbookName} ${step.id}`;
	};

	// A required architect artifact goes in even when ignored: the playbook commits the plan before any code exists.
	const commitArtifactsFor = (
		step: ExecutionPlanCodeStep,
		priorResults: ReadonlyMap<string, { integrityValid: boolean }>,
	): string[] => {
		const artifacts = new Set<string>();
		for (const candidate of step.commitFrom ?? []) {
			const source = planStep(candidate);
			const result = priorResults.get(candidate);
			if (source === undefined || source.kind !== "agent" || result?.integrityValid !== true) continue;
			const contract = agents.getSpec(source.agentId)?.resultContract ?? null;
			if (contract?.kind === "architect-plan") artifacts.add(contract.path);
		}
		return [...artifacts];
	};
	const commitsWork = livePlan.steps.some((step) => step.kind === "code" && step.commitFrom !== undefined);
	let commitBaseline = !commitsWork
		? null
		: input.resume !== undefined
			? readCommitBaseline(codeStepDir(input.resume.record.id))
			: commitPointSnapshot(workspaceRoot);
	if (commitBaseline !== null) writeCommitBaseline(codeStepDir(fleetRootId), commitBaseline);

	// The journal opens only here, after the last await outside the scheduler's
	// try, so every path that writes fleet_started also reaches a seal.
	events.append({
		type: "fleet_started",
		fleet: fleetRunRecord.fleet,
		planHash: fleetRunRecord.planHash,
		vars: fleetRunRecord.vars,
		resumedFrom: fleetRunRecord.resumedFrom,
		replayedStepIds: [...replayed.keys()],
		workspaceRoot,
		stepIds: fleetRunRecord.stepIds,
	});
	let result: ExecutionPlanResult;
	// The run is started once its first whole-plan reservation is held; a splice reserves again and announces nothing.
	let announced = false;
	const reserved = (ownerId: string): { ownerId: string } => {
		if (!announced) {
			announced = true;
			input.onStarted?.();
			for (const announce of replayAnnouncements.splice(0)) announce();
		}
		return { ownerId };
	};
	const fleet: FleetRunScope = {
		agents,
		announceSettled,
		codeChangedPathsByStep,
		collectMemberReceipts,
		commitArtifactsFor,
		get commitBaseline() {
			return commitBaseline;
		},
		set commitBaseline(value) {
			commitBaseline = value;
		},
		commitMessageFor,
		decisionRefs,
		dispatch,
		events,
		fileStepAttempt,
		fleetRootId,
		fleetRunRecord,
		get independentReviewFresh() {
			return independentReviewFresh;
		},
		set independentReviewFresh(value) {
			independentReviewFresh = value;
		},
		input,
		get livePlan() {
			return livePlan;
		},
		set livePlan(value) {
			livePlan = value;
		},
		memberReceipts,
		notice,
		proposalMembers,
		receiptsByStep,
		recordMemberReceipts,
		refuseCanceledAdmission,
		replayed,
		reserved,
		rootJournalPath,
		rootTelemetry,
		stepDispatched,
		unrecordedSettles,
		get validationFresh() {
			return validationFresh;
		},
		set validationFresh(value) {
			validationFresh = value;
		},
		workspaceRoot,
		writeManifest,
	};
	try {
		const adapter: ExecutionSchedulerAdapter = {
			preflight(step) {
				// The fleet write boundary is deliberately enforced after the step. The enforcer in
				// write-boundary-enforcer.ts snapshots and verifies the step window. Pre-emptive
				// confinement for declared commands would require a command sandbox, which does not exist.
				return preflightAgentStep(input, workspaceRoot, fleetRootId, decisionRefs, step);
			},
			reserve: (reservedPlan, admissions) => reserveFleetMembers(fleet, reservedPlan, admissions),
			ledgerId: normalizeLedgerId(dispatchOwnerOf(dispatch).sessionId ?? fleetRootId),
			fleetRoot: { id: fleetRootId, resumedFrom: input.resume?.record.id ?? null },
			run: (step, handoffs, reservation, place, signal) =>
				runFleetAgentStep(fleet, step, handoffs, reservation, place, signal),
			runCode: (step, handoffs, signal, priorResults, runId) =>
				runFleetCodeStep(fleet, step, handoffs, signal, priorResults, runId),
			decideLoop: (decision) => decideFleetLoop(fleet, decision),
			beginWriteBoundary: (window, stepIds) => boundaryEnforcer.begin(window, stepIds),
			verifyWriteBoundary: (window, stepIds) => boundaryEnforcer.verify(window, stepIds),
			cancel: (assignmentId) => dispatch.abort(assignmentId),
			drainMember: (assignmentId) => dispatch.drainMember?.(assignmentId) ?? Promise.resolve(),
			release: (ownerId) => {
				if (ownerId === NO_WORKER_RESERVATION) return;
				dispatch.reservations?.release(ownerId);
			},
			releaseUnconsumed: (ownerId) => {
				if (ownerId === NO_WORKER_RESERVATION) return;
				dispatch.reservations?.rollbackUnconsumed(ownerId);
			},
			onStepSettled: (step, stepResult) => onFleetStepSettled(fleet, step, stepResult),
			spliceAfter: (currentPlan, step, stepResult) => spliceFleetPlan(fleet, currentPlan, step, stepResult),
			replayed,
		};
		result = await executePlan(livePlan, adapter, input.signal);
	} catch (error) {
		try {
			await writeEndedManifest();
		} finally {
			sealEvents(input.signal?.aborted === true ? "aborted" : "failed");
		}
		// A run the scheduler could not carry to the end never reached a verdict,
		// and a fleet that threw is not a fleet that worked.
		await settleFleetAssignment(events, fleetRootId, fleetRunRecord, false);
		throw error;
	}
	// A loop is judged by whether it converged, not attempt by attempt: a red
	// verification that a later attempt fixed is the loop working as declared,
	// and a node a resolved loop made unnecessary never had to run at all.
	const required = livePlan.steps.filter((step) => step.loop === undefined && !result.unneeded.includes(step.id));
	const failedLoops = result.loops.filter((loop) => !loop.resolved);
	const succeededStepCount = required.filter((step) => result.results.get(step.id)?.succeeded === true).length;
	// A step a stop policy left unrun is counted but never succeeded, so a run
	// that halted early can never reach the required count.
	const cleanRun =
		input.signal?.aborted !== true &&
		failedLoops.length === 0 &&
		result.skipped.length === 0 &&
		succeededStepCount === required.length;
	let recordWritten = false;
	try {
		await writeEndedManifest();
		recordWritten = true;
	} finally {
		// The seal carries the same verdict the assignment row gets, so a fleet
		// with a red or skipped step never seals as a success. A final record that
		// could not be written skips the settle, and reconciliation fails the row.
		sealEvents(cleanRun && recordWritten ? "succeeded" : input.signal?.aborted === true ? "aborted" : "failed");
	}
	await settleFleetAssignment(events, fleetRootId, fleetRunRecord, cleanRun);
	return {
		rootId: fleetRootId,
		planHash: input.plan.hash,
		result,
		receipts,
		totalCost: sumRunSpend(receipts),
		totalUsage: sumRunTokens(receipts),
		...stepCoverage(livePlan.steps, result),
		requiredStepCount: required.length,
		succeededStepCount,
		resolvedLoopCount: result.loops.length - failedLoops.length,
		cleanRun,
	};
}
