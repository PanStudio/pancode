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

import { validCommitAgentId } from "../../core/commit-attribution.js";
import { DEFAULT_SETTINGS } from "../../core/defaults.js";
import { sha256Hex } from "../../core/hash.js";
import { telemetryContext } from "../../core/telemetry/context.js";
import { telemetryJournalPath, telemetryRunDirectory } from "../../core/telemetry/paths.js";
import { sumPricing, sumRunSpend, sumRunTokens } from "../../core/telemetry/pricing.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { gitCheckoutRootAsync } from "../../tools/task-worktree.js";
import { normalizeLedgerId } from "../agentives/index.js";
import { activeDecisionRefs } from "../session/decision-board.js";
import { fleetAdmissionRefusal } from "./capacity-lease.js";
import { snapshotCheckout } from "./checkout-changes.js";
import { codeStepDir, commitPointSnapshot, readCommitBaseline, writeCommitBaseline } from "./code-step.js";
import type { DispatchRequest } from "./contract.js";
import { type ExecutionPlanCodeStep, type ExecutionPlanStep, executionPlanIdentityHash } from "./execution-plan.js";
import {
	type ExecutionPlanResult,
	type ExecutionSchedulerAdapter,
	type ExecutionStepResult,
	executePlan,
} from "./execution-scheduler.js";
import { isMaterialAuthoringStep } from "./fleet-commit-attribution.js";
import { createFleetEventJournal } from "./fleet-event-journal.js";
import { takenOverSteps } from "./fleet-resume.js";
import { reserveFleetMembers } from "./fleet-run/reserve.js";
import { runFleetAgentStep } from "./fleet-run/run-agent.js";
import { runFleetCodeStep } from "./fleet-run/run-code.js";
import {
	assertApprovedStepRoute,
	type FleetRunScope,
	NO_WORKER_RESERVATION,
	resultContractAuthorship,
} from "./fleet-run/scope.js";
import { decideFleetLoop, journalStepVerdict, onFleetStepSettled, spliceFleetPlan } from "./fleet-run/settle.js";
import type {
	ExecuteFleetRunInput,
	FleetNoticeKind,
	FleetRunOutcome,
	FleetRunStepEvent,
	FleetRunStepOutcome,
} from "./fleet-run-types.js";
import { fleetPlanWaveIndex, fleetStepIntent, type StepRun } from "./fleet-step-run.js";
import { fleetStepStarts, keepFleetTaskWorktree, openFleetTaskWorktree } from "./fleet-task-worktree.js";
import { taskWorktreeCommitMessage } from "./merge-gate.js";
import { dispatchOwnerOf } from "./ownership.js";
import { type FleetRootTelemetry, openFleetRootTelemetry } from "./run-telemetry.js";
import { type FleetRunRecord, writeFleetRun } from "./state.js";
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
		...fleetStepIntent(step.writes, input.intent),
		...(input.turnConstraints !== undefined ? { turnConstraints: input.turnConstraints } : {}),
		...(decisionRefs.length > 0 ? { decisionRefs } : {}),
		lineage: { parentRunId: input.resume?.record.id ?? fleetRootId, rootRunId: fleetRootId, attempt: 0, depth: 1 },
		...(step.scope === "readonly" ? { readOnly: true as const } : {}),
		...(step.route !== undefined ? { route: step.route } : {}),
	};
	const resolution = input.dispatch.preview?.(request);
	if (!resolution) throw new Error(`fleet preflight cannot resolve step '${step.id}'`);
	assertApprovedStepRoute(input.approvedRoutes, step.id, resolution);
	return { step, costUpperBoundUsd: resolution.costUpperBoundUsd, hostId: resolution.host.id };
}

/** The first builder in plan order owns the whole change, even if a later repair wrote a better report. */
function keptWorkCommitMessage(
	steps: ReadonlyArray<ExecutionPlanStep>,
	runs: ReadonlyMap<string, StepRun>,
	agents: ExecuteFleetRunInput["agents"],
): string | null {
	for (const step of steps) {
		if (step.kind !== "agent" || step.executionRole !== "builder" || step.expectedResultContract !== "mutation-report")
			continue;
		const run = runs.get(step.id);
		if (run === undefined) continue;
		const contract = agents.getSpec(step.agentId)?.resultContract;
		const authorship = contract?.kind === "mutation-report" ? resultContractAuthorship(contract, run.finalReport) : null;
		return taskWorktreeCommitMessage({ task: step.task, partial: false, ...authorship });
	}
	return null;
}

/**
 * The unique material authoring recipe whose observed writes account for every
 * uncommitted change in a worktree-isolated fleet's settle commit, or undefined
 * when contribution is not established (resumed run, explicit commit steps,
 * failed/aborted steps, workspace code steps, multiple authoring recipes, empty
 * write records, or uncommitted paths outside the recipe's recorded changes).
 */
function keptWorkAuthorAgentId(input: {
	workspaceRoot: string;
	steps: ReadonlyArray<ExecutionPlanStep>;
	dispatchedStepIds: ReadonlySet<string>;
	results: ReadonlyMap<string, ExecutionStepResult> | undefined;
	runs: ReadonlyMap<string, StepRun>;
	resumed: boolean;
	commitsWork: boolean;
}): string | undefined {
	if (input.resumed || input.commitsWork || input.results === undefined) return undefined;
	const byId = new Map(input.steps.map((step) => [step.id, step] as const));
	for (const stepId of input.dispatchedStepIds) {
		if (!byId.has(stepId) || !input.results.has(stepId)) return undefined;
	}
	const workspaceAuthoringRecipes = new Set<string>();
	const contributingAuthors = new Set<string>();
	const authoredPaths = new Set<string>();
	for (const step of input.steps) {
		const stepResult = input.results.get(step.id);
		const ran = stepResult !== undefined || input.dispatchedStepIds.has(step.id);
		if (!ran) continue;
		if (step.kind === "code") {
			// Non-verification workspace code steps can author uncommitted files without an agent recipe.
			if (step.scope === "workspace" && step.verification !== true) return undefined;
			continue;
		}
		const run = input.runs.get(step.id);
		if (!isMaterialAuthoringStep(step)) {
			if (step.scope === "workspace" || run === undefined || run.changedPaths.length > 0) return undefined;
			continue;
		}
		workspaceAuthoringRecipes.add(step.agentId);
		if (
			stepResult?.succeeded !== true ||
			stepResult.integrityValid !== true ||
			run === undefined ||
			run.agentId !== step.agentId
		) {
			return undefined;
		}
		if (run.changedPaths.length === 0) continue;
		contributingAuthors.add(step.agentId);
		for (const changed of run.changedPaths) authoredPaths.add(changed);
	}
	if (contributingAuthors.size !== 1 || workspaceAuthoringRecipes.size !== 1) return undefined;
	const [author] = contributingAuthors;
	const validAuthor = validCommitAgentId(author);
	if (validAuthor === null) return undefined;
	const snapshot = snapshotCheckout(input.workspaceRoot);
	if (snapshot === null || snapshot.paths.size === 0) return undefined;
	for (const path of snapshot.paths.keys()) {
		if (!authoredPaths.has(path)) return undefined;
	}
	return validAuthor;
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
	const worktree = await openFleetTaskWorktree({
		workspaceRoot: input.workspaceRoot,
		fleetRootId: input.fleetRootId,
		...(input.resume !== undefined
			? {
					resume: {
						worktree: input.resume.record.worktree ?? input.resume.record.id,
						done: new Set(input.resume.replayed.keys()),
					},
				}
			: {}),
		...(input.settings?.fleet?.worktrees !== undefined
			? { worktreeRootSetting: input.settings.fleet.worktrees.root }
			: {}),
		remoteEligible: (input.settings?.fleet?.hosts?.length ?? 0) > 0,
		onNotice: (text, kind) => input.onNotice?.(text, kind),
	});
	const keptRun: NonNullable<FleetRunPlace["taskWorktree"]> = {
		runId: worktree.runId,
		recordWritten: false,
		commitMessage: `fleet ${input.playbookName}`,
	};
	let completedClean = false;
	try {
		const outcome = await executeFleetRunIn(input, { root: worktree.path, source: worktree.root, taskWorktree: keptRun });
		completedClean = outcome.cleanRun;
		return outcome;
	} finally {
		// Only a run with a durable ledger record is resumable; a resumed run that ended before writing its own record
		// restores the prior run's kept worktree instead of discarding it or advertising an unrecorded root id.
		const resumeRootId =
			!keptRun.recordWritten && input.resume !== undefined
				? input.resume.record.id
				: keptRun.recordWritten && !completedClean && input.stopped?.() === true
					? input.fleetRootId
					: null;
		const kept = await keepFleetTaskWorktree(
			worktree,
			{
				fleetRootId: input.fleetRootId,
				commitMessage: keptRun.commitMessage,
				...(keptRun.agentId !== undefined ? { agentId: keptRun.agentId } : {}),
				resumeRootId,
			},
			(text, kind) => input.onNotice?.(text, kind),
		);
		if (kept !== null) input.onWorktreeKept?.(kept);
	}
}

/** Where a run executes: the checkout it was started in, or its task worktree. */
interface FleetRunPlace {
	root: string;
	/** The checkout a task worktree was cut from. */
	source?: string;
	/** State needed to keep the worktree even when the run throws. */
	taskWorktree?: { runId: string; recordWritten: boolean; commitMessage: string; agentId?: string };
}

async function executeFleetRunIn(input: ExecuteFleetRunInput, place: FleetRunPlace): Promise<FleetRunOutcome> {
	// Taken before the root claims its verdict or writes a record, so a refused
	// run leaves no durable trace and its minted id never reads as a real root.
	// A fleet holds the checkout's writer set for its whole run; another fleet or another process's writer there queues
	// it until the fleet run wall clock passes (DESIGN 4.5).
	const lease = await joinWriterSet({
		checkout: (await gitCheckoutRootAsync(place.root)) ?? place.root,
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
	const notice = (text: string, kind?: FleetNoticeKind): void => input.onNotice?.(text, kind);
	const receiptsByStep = new Map<string, StepRun>();
	// Verify every replayed step against its sealed record before writing the new manifest or announcing replay:
	// a step whose sealed record fails its digest or cannot be read is not replayed as succeeded and reruns instead.
	const replayed = new Map<string, ExecutionStepResult>();
	const candidateReplayed = input.resume?.replayed ?? new Map<string, ExecutionStepResult>();
	const resumedRoot = input.resume?.record.id ?? fleetRootId;
	for (const [stepId, { result: taken, run }] of takenOverSteps(livePlan, candidateReplayed, resumedRoot, false)) {
		replayed.set(stepId, taken);
		// A later resume of this run reads the verdict in this run's own journal.
		await journalStepVerdict(rootTelemetry, stepId, taken);
		if (run !== null) receiptsByStep.set(stepId, run);
	}
	const refused = [...candidateReplayed.keys()].find((stepId) => !replayed.has(stepId));
	if (refused !== undefined)
		notice(
			`the results the resume had for '${refused}' and what follows cannot be verified from their sealed records; rerunning from '${refused}'`,
			"progress",
		);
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
		...(place.taskWorktree !== undefined ? { worktree: place.taskWorktree.runId } : {}),
		...(input.intent !== undefined ? { intent: input.intent } : {}),
		steps: [...replayed].map(([stepId, result]) => ({ stepId, result })),
	};
	// The digest of the last root record bytes this run wrote, which the final
	// journal line names.
	let sealed = false;
	let manifestDigest = sha256Hex(writeFleetRun(fleetRunRecord));
	if (place.taskWorktree !== undefined) place.taskWorktree.recordWritten = true;
	const writeManifest = (): string => {
		if (sealed) return manifestDigest;
		const digest = sha256Hex(writeFleetRun(fleetRunRecord));
		manifestDigest = digest;
		return digest;
	};
	const events = createFleetEventJournal(fleetRootId);
	// A code step's record is its `code_step.settled` in this root's journal (#434).
	const rootJournalPath = telemetryJournalPath(telemetryRunDirectory(pancodeStateDir(), fleetRootId));
	const dispatchedStepIds = new Set<string>();
	const stepDispatched = (event: FleetRunStepEvent): void => {
		dispatchedStepIds.add(event.stepId);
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
			manifestDigest = sha256Hex(writeFleetRun(fleetRunRecord));
		} finally {
			sealEvents("aborted", true);
		}
	});
	/**
	 * Stamp the run's end and write the final record. A write that throws puts
	 * `endedAt` back, so the seal never names an end that no record on disk carries.
	 */
	const writeEndedManifest = (): void => {
		if (sealed) return;
		fleetRunRecord.endedAt = new Date().toISOString();
		try {
			writeManifest();
		} catch (error) {
			fleetRunRecord.endedAt = null;
			throw error;
		}
	};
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
		receipts.push(...member.receipts);
		return member.receipt;
	};
	const collectMemberReceipts = async (runId: string, firstReceipt: RunResult, stepId?: string) =>
		recordMemberReceipts(await memberReceipts(runId, firstReceipt), stepId);
	// A replayed step is announced after the run's own start, so a stream reads fleet_started before any step line.
	const replayAnnouncements: Array<() => void> = [];
	for (const [stepId, replayedResult] of replayed) {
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
		const pricing =
			receiptsByStep.get(stepId)?.pricing ??
			sumPricing([{ usd: { kind: "absent", reason: "not-applicable" }, pricedBy: "none" }]);
		replayAnnouncements.push(() => {
			stepDispatched(event);
			input.onStepSettled?.({
				...event,
				succeeded: replayedResult.succeeded,
				terminalRunId: replayedResult.terminalRunId,
				pricing,
				result: replayedResult,
			});
		});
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
	let settledResults: ReadonlyMap<string, ExecutionStepResult> | undefined;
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
		worktreeSource: place.source,
		writeManifest,
	};
	const starts =
		place.taskWorktree !== undefined && place.source !== undefined
			? fleetStepStarts({ root: place.source, path: place.root, runId: place.taskWorktree.runId }, notice)
			: undefined;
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
			beforeWriters: (stepIds) => starts?.begin(stepIds),
			async onStepSettled(step, stepResult) {
				await onFleetStepSettled(fleet, step, stepResult);
				// A loop goes on after a check that said no or broke: going back to before it would undo the repair that followed.
				const loopCheck = step.loop?.role === "check" && input.signal?.aborted !== true;
				starts?.settled(step.id, stepResult.succeeded || loopCheck);
			},
			spliceAfter: (currentPlan, step, stepResult) => spliceFleetPlan(fleet, currentPlan, step, stepResult),
			replayed,
		};
		result = await executePlan(livePlan, adapter, input.signal);
		settledResults = result.results;
	} catch (error) {
		try {
			writeEndedManifest();
		} finally {
			sealEvents(input.signal?.aborted === true ? "aborted" : "failed");
		}
		await events.flush();
		throw error;
	} finally {
		const kept = place.taskWorktree;
		if (kept !== undefined) {
			kept.commitMessage = keptWorkCommitMessage(livePlan.steps, receiptsByStep, agents) ?? kept.commitMessage;
			const authorAgentId = keptWorkAuthorAgentId({
				workspaceRoot,
				steps: livePlan.steps,
				dispatchedStepIds,
				results: settledResults,
				runs: receiptsByStep,
				resumed: input.resume !== undefined,
				commitsWork,
			});
			if (authorAgentId !== undefined) kept.agentId = authorAgentId;
		}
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
		writeEndedManifest();
		recordWritten = true;
	} finally {
		// A fleet with a red or skipped step, or whose final record could not be written, never seals as a success.
		sealEvents(cleanRun && recordWritten ? "succeeded" : input.signal?.aborted === true ? "aborted" : "failed");
	}
	await events.flush();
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
