// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { EventPayload } from "../../core/telemetry/events.js";
import { freeClaim, type PricingSum, sumFacts, sumRunSpend } from "../../core/telemetry/pricing.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { readSealedScopeRecords, readVerifiedRun } from "../telemetry/run-record.js";
import type { CodeStepRecord } from "./code-step.js";
import type { DispatchRequest } from "./contract.js";
import type { ExecutionPlan, ExecutionPlanStep } from "./execution-plan.js";
import { gateRouteCorrelation } from "./execution-role.js";
import type { ExecutionStepResult } from "./execution-scheduler.js";
import { type GateDecisionCorrelation, type ReviewerInspection, reviewerInspectionOf } from "./gate-decisions.js";
import { type DispatchIntent, declaredScopeIntent } from "./intent.js";
import type { RunResult } from "./types.js";

/** Sealed independence facts between the work under review and its reviewer. */
/**
 * What later steps read of a finished agent step: its identity, route, changed paths and spend. A step that ran in
 * this process carries its result; a replayed one is read back from its sealed run scope, cited by the step's digest.
 */
export interface StepRun {
	/** The terminal report, never a partial answer or one that failed its contract. */
	finalReport: string | null;
	runId: string;
	digest: string;
	agentId: string;
	connectionId: string;
	wireModelId: string;
	runtimeId: string;
	hostId: string;
	changedPaths: ReadonlyArray<string>;
	pricing: PricingSum;
	inspection: ReviewerInspection;
}

export function stepRunOf(result: RunResult): StepRun {
	return {
		finalReport:
			result.output?.state === "final" && result.quality?.resultContract?.conformance !== "fail"
				? result.output.text
				: null,
		runId: result.runId,
		digest: result.digest,
		agentId: result.agentId,
		connectionId: result.connectionId,
		wireModelId: result.wireModelId,
		runtimeId: result.runtimeId,
		hostId: result.host?.id ?? "local",
		changedPaths: [...(result.worktree?.changedPaths ?? []), ...(result.checkoutChanges?.changedPaths ?? [])],
		pricing: sumRunSpend([result]),
		inspection: reviewerInspectionOf(result),
	};
}

/** A replayed step's run from its sealed scope; null when it never settled under the digest the fleet recorded. */
function replayedStepRun(runId: string, digest: string): StepRun | null {
	let record: ReturnType<typeof readVerifiedRun>;
	try {
		record = readVerifiedRun(pancodeStateDir(), runId, digest);
	} catch {
		// Invalid run ids or unreadable state directories never verify as a sealed run.
		return null;
	}
	if (record === null) return null;
	const settled = record.settled;
	const delivered = record.result?.state === "resolved" ? record.result.value : null;
	// The run's folded spend keeps a measured subtotal its settled fact collapses to unknown once any call is (#434).
	const usd = record.row.usd.fact;
	return {
		finalReport:
			delivered?.output?.state === "final" && settled.quality?.resultContract?.conformance !== "fail"
				? delivered.output.text
				: null,
		runId,
		digest: settled.digest,
		agentId: settled.agentId,
		connectionId: settled.route.connectionId,
		wireModelId: settled.route.wireModelId,
		runtimeId: settled.route.runtimeId,
		hostId: settled.host?.id ?? "local",
		changedPaths: [...(delivered?.worktree?.changedPaths ?? []), ...(delivered?.checkoutChanges?.changedPaths ?? [])],
		pricing: {
			usd: "unknownCount" in usd ? usd : sumFacts([usd]),
			...freeClaim(settled.pricing.pricedBy === "free", settled.pricing.freeRule),
		},
		inspection: reviewerInspectionOf({ outcomeCode: settled.outcomeCode, verdict: settled.verdict ?? null }),
	};
}

/** Verify a replayed code step against the sealed `code_step.settled` record in its root telemetry scope. */
function verifyReplayedCodeStep(
	stepId: string,
	result: Pick<ExecutionStepResult, "terminalRunId" | "runDigest" | "commandRecord">,
): boolean {
	const commandRecord = result.commandRecord;
	if (commandRecord === undefined || commandRecord.digest !== result.runDigest) return false;
	let records: ReturnType<typeof readSealedScopeRecords>;
	try {
		records = readSealedScopeRecords(pancodeStateDir(), { kind: "run", id: commandRecord.journal });
	} catch {
		// Invalid journal ids or unreadable state directories never verify as a sealed code step.
		return false;
	}
	if (records === null) return false;
	return records.some(
		(record) =>
			record.k === "code_step.settled" &&
			record.data.stepId === stepId &&
			record.data.runId === result.terminalRunId &&
			record.data.reportDigest === result.runDigest,
	);
}

/** Whether the sealed journal of a fleet root holds this very verdict on the step, a loop's red check included. */
export function sealedStepVerdicts(rootId: string): (stepId: string, result: ExecutionStepResult) => boolean {
	let records: ReturnType<typeof readSealedScopeRecords> = null;
	try {
		records = readSealedScopeRecords(pancodeStateDir(), { kind: "run", id: rootId });
	} catch {
		// An unreadable state directory holds no verdict.
	}
	return (stepId, { terminalRunId, succeeded }) =>
		records?.some(
			({ k, data }) =>
				k === "fleet_step.settled" &&
				data.stepId === stepId &&
				data.runId === terminalRunId &&
				data.succeeded === succeeded,
		) === true;
}

/**
 * Verify a candidate replayed step against its sealed run record on disk: agent steps require a verified run record
 * matching `runDigest`; code steps require a verified `code_step.settled` record in their sealed root journal. Whether
 * the step succeeded is the fleet's verdict, which {@link sealedStepVerdicts} reads.
 */
export function verifyReplayedStep(
	step: ExecutionPlanStep,
	result: ExecutionStepResult,
): { ok: true; run: StepRun | null } | { ok: false } {
	if (step.kind === "agent") {
		const run = replayedStepRun(result.terminalRunId, result.runDigest);
		return run === null ? { ok: false } : { ok: true, run };
	}
	return verifyReplayedCodeStep(step.id, result) ? { ok: true, run: null } : { ok: false };
}

export function fleetGateCorrelation(subject: StepRun, decider: StepRun): GateDecisionCorrelation {
	const facts = (run: StepRun) => ({
		agentId: run.agentId,
		connectionId: run.connectionId,
		wireModelId: run.wireModelId,
		runtimeId: run.runtimeId,
		hostId: run.hostId,
	});
	const { agent, connection, modelFamily, runtime, host, independent } = gateRouteCorrelation(
		facts(subject),
		facts(decider),
	);
	return { agent, connection, modelFamily, runtime, host, independent };
}

/**
 * Typed scope for one fleet step: the boundary its playbook declared (`writes:`) and the scope the run's caller
 * declared for every step. Both arrive as scope, write roots included: the playbook holds the write boundary, and a
 * call cannot move it. A step neither names a path for (a playbook below version 4 or a readonly step, under a call
 * that declared nothing or an empty intent) keeps the prose inference path: any declaration, even an empty one,
 * switches it off (path-scope.ts). A malformed playbook path falls back to inference too; the playbook loader is the
 * surface that refuses it, not a run mid-wave.
 */
export function fleetStepIntent(
	writes: ReadonlyArray<string> = [],
	declared?: DispatchIntent,
): Pick<DispatchRequest, "intent"> {
	const readRoots = declared?.readRoots ?? [];
	const relevantPaths = [...(declared?.relevantPaths ?? []), ...(declared?.writeRoots ?? []), ...writes];
	if (readRoots.length === 0 && relevantPaths.length === 0) return {};
	const built = declaredScopeIntent({ readRoots, relevantPaths });
	return built.ok ? { intent: built.intent } : {};
}

/**
 * A code step's record as `code_step.settled` carries it: every command it ran, the primary one included, by exit
 * code and duration. Argv, cwd and output stay out of the journal (#434); code-step-commands.ts keeps the argv.
 */
export function codeStepSettledFacts(record: CodeStepRecord): EventPayload<"code_step.settled"> {
	return {
		runId: record.runId,
		stepId: record.stepId,
		commandId: record.commandId,
		startedAt: record.startedAt,
		durationMs: record.durationMs,
		timeoutMs: record.timeoutMs,
		exitCode: record.exitCode,
		signal: record.signal,
		timedOut: record.timedOut,
		commands: (record.commandRuns ?? [record]).map((run) => ({ exitCode: run.exitCode, durationMs: run.durationMs })),
		outputBytes: record.outputBytes,
		outputTruncated: record.outputTruncated,
		outputDigest: record.outputDigest,
		reportDigest: record.reportDigest,
		...(record.confinement !== undefined ? { confinement: record.confinement } : {}),
	};
}

export function fleetPlanWaveIndex(plan: ExecutionPlan, stepId: string): number {
	return plan.waves.findIndex((wave) => wave.includes(stepId));
}
