// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Run finish helpers shared by native and ACP dispatch: the published lineage, the terminal bus event,
 * the finish-contract verdict and its audit, and the task worktree receipt (unapplied snapshot, applied
 * cleanup and merge notice). Lifted from createDispatchBundle; the bundle passes its context and safety.
 */
import type { DomainContext } from "../../core/domain-loader.js";
import type { DispatchCompletedPayload } from "../../core/telemetry/live-events.js";
import { rawDurationMs } from "../../core/timers.js";
import { ToolNames } from "../../core/tool-names.js";
import {
	cleanupAccountedTaskWorktree,
	discardIdleTaskWorktree,
	settleTaskWorktree,
	snapshotTaskWorktree,
} from "../../tools/task-worktree.js";
import { inspectCommand } from "../../tools/task-worktree-claims.js";
import { checkTaskWorktreeHead } from "../../tools/task-worktree-ownership.js";
import { receiptWithDrift, type TaskWorktreePreview } from "../../tools/task-worktree-preview.js";
import { ignoredAuthoredPaths } from "../../tools/worktree-commit.js";
import type { AgentAudience } from "../agents/spec.js";
import type { SafetyContract } from "../safety/contract.js";
import type { FinishContractAssessment } from "../safety/finish-contract.js";
import { assessFinishContract } from "../safety/finish-contract.js";
import type { Rigor } from "../safety/rigor.js";
import { parseRigorOverride, resolveRigor } from "../safety/rigor.js";
import type { DispatchPreparationOptions, DispatchRequest } from "./contract.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import type { RunSettlement } from "./run-settlement.js";
import type { DispatchRequestOrigin, RunKind, RunLineage, RunOutcome, RunResult, RunResultDraft } from "./types.js";
import { workerMergedNotice } from "./workspace-mutation.js";

interface DispatchFinishContractSnapshot {
	assessment: FinishContractAssessment;
	rigor: Rigor;
}

/** The run a finalizer settles, as its terminal events and target outcome name it. Only a native run has an audience. */
export interface FinalizingRun {
	runId: string;
	req: DispatchRequest;
	agentAudience?: AgentAudience;
	requestOrigin: DispatchRequestOrigin;
	connectionId: string;
	wireModelId: string;
	runtimeId: string;
	runtimeKind: RunKind;
	lineage: RunLineage;
	hostRun: DispatchPreparationOptions["hostRun"] | undefined;
}

interface RunFinishScope {
	context: DomainContext;
	safety: SafetyContract;
}

export function publishedLineage(lineage: RunLineage, hostRun: DispatchPreparationOptions["hostRun"]): RunLineage {
	if (hostRun === undefined) return { ...lineage };
	return {
		parentRunId: lineage.attempt === 0 ? hostRun.runId : lineage.parentRunId,
		rootRunId: hostRun.lineage.rootRunId,
		depth: hostRun.lineage.depth + 1,
		attempt: lineage.attempt,
	};
}

export function finalizingRunEventIdentity(run: FinalizingRun) {
	return {
		runId: run.runId,
		agentId: run.req.agentId,
		task: run.req.task,
		...(run.agentAudience !== undefined ? { agentAudience: run.agentAudience } : {}),
		requestOrigin: run.requestOrigin,
		connectionId: run.connectionId,
		wireModelId: run.wireModelId,
		runtimeId: run.runtimeId,
		runtimeKind: run.runtimeKind,
	};
}

/** Publishes a sealed run's terminal event: run.completed on success, run.failed with the outcome otherwise. */
export function emitTerminalDispatchEvent(
	{ context }: Pick<RunFinishScope, "context">,
	run: FinalizingRun,
	receipt: RunResult,
	outcome: RunOutcome,
): void {
	const startMs = Date.parse(receipt.startedAt);
	const endMs = Date.parse(receipt.endedAt);
	const durationMs = Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, rawDurationMs(startMs, endMs)) : 0;
	const payload: DispatchCompletedPayload = {
		...finalizingRunEventIdentity(run),
		outcome,
		outcomeCode: receipt.outcomeCode ?? null,
		outcomeDetail: receipt.outcomeDetail ?? null,
		lineage: publishedLineage(run.lineage, run.hostRun),
		sessionId: receipt.sessionId,
		spend: receipt.spend,
		durationMs,
		exitCode: receipt.exitCode,
		toolActivity: receipt.toolActivity ?? null,
		...(receipt.hostVerification !== undefined ? { hostVerification: receipt.hostVerification.status } : {}),
		...(receipt.skillActivations && receipt.skillActivations.length > 0
			? { skillActivations: [...receipt.skillActivations] }
			: {}),
		...(receipt.safety?.flowRestrictions !== undefined ? { flowRestrictions: receipt.safety.flowRestrictions } : {}),
	};
	if (outcome === "succeeded") {
		context.bus.emit("run.completed", payload);
		return;
	}
	context.bus.emit("run.failed", { ...payload, reason: outcome });
}

/**
 * Publishes the terminal event of a run whose finalization failed after its run.settled landed: the outcome that record
 * states, so live consumers agree with the journal and the ledger row.
 */
export function emitSettledDispatchEvent(
	{ context }: Pick<RunFinishScope, "context">,
	run: FinalizingRun,
	settled: RunSettlement["facts"],
): void {
	const startMs = Date.parse(settled.startedAt);
	const endMs = Date.parse(settled.endedAt);
	const durationMs = Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, rawDurationMs(startMs, endMs)) : 0;
	const payload: DispatchCompletedPayload = {
		...finalizingRunEventIdentity(run),
		outcome: settled.outcome,
		outcomeCode: settled.outcomeCode,
		outcomeDetail: settled.outcomeDetail,
		lineage: publishedLineage(run.lineage, run.hostRun),
		sessionId: run.req.ownerSessionId ?? null,
		spend: {
			usage: settled.usage,
			totalTokens: settled.totalTokens,
			apiCalls: settled.apiCalls,
			pricing: settled.pricing,
		},
		durationMs,
		exitCode: settled.exitCode ?? settled.processExitCode ?? 1,
		toolActivity: settled.toolActivity,
		...(settled.hostVerification !== null ? { hostVerification: settled.hostVerification.status } : {}),
		...(settled.flowRestrictions !== null ? { flowRestrictions: settled.flowRestrictions } : {}),
	};
	if (settled.outcome === "succeeded") {
		context.bus.emit("run.completed", payload);
		return;
	}
	context.bus.emit("run.failed", { ...payload, reason: settled.outcome });
}

/**
 * The worker's task prompt row. A dispatch is one assignment, so its finish window runs from the task to the last turn:
 * result-contract repairs and steering arrive as later user rows, and a window restarted at one of them dropped the
 * edits made before it, grading a coder that also recorded a limitation as having changed nothing.
 */
function taskPromptTurnId(entries: ReadonlyArray<unknown>): string | undefined {
	for (const entry of entries) {
		if (typeof entry !== "object" || entry === null) continue;
		const { role, turnId } = entry as { role?: unknown; turnId?: unknown };
		if (role === "user" && typeof turnId === "string") return turnId;
	}
	return undefined;
}

/**
 * Appends synthetic succeeded edit entries for host-removed paths inside the finish window
 * (right before `assistantTurnId` when present) so `assessFinishContract` and `.pancode/quality.yaml`
 * evaluate deletion-only runs as real mutations rather than returning `no_mutation`.
 */
function entriesWithHostRemovals(
	entries: ReadonlyArray<unknown>,
	assistantTurnId: string | null,
	hostRemovedPaths: ReadonlyArray<string> | undefined,
): ReadonlyArray<unknown> {
	if (hostRemovedPaths === undefined || hostRemovedPaths.length === 0) return entries;
	const synthetic: unknown[] = [];
	for (let index = 0; index < hostRemovedPaths.length; index += 1) {
		const removedPath = hostRemovedPaths[index];
		if (removedPath === undefined || removedPath.length === 0) continue;
		const toolCallId = `host-remove-${index + 1}`;
		synthetic.push(
			{
				kind: "message",
				role: "tool_call",
				turnId: toolCallId,
				payload: {
					name: ToolNames.Edit,
					toolCallId,
					args: { path: removedPath },
				},
			},
			{
				kind: "message",
				role: "tool_result",
				turnId: toolCallId,
				payload: {
					toolName: ToolNames.Edit,
					toolCallId,
					isError: false,
					result: { kind: "ok" },
				},
			},
		);
	}
	if (synthetic.length === 0) return entries;
	const assistantIndex =
		assistantTurnId === null
			? -1
			: entries.findIndex(
					(entry) =>
						typeof entry === "object" && entry !== null && (entry as { turnId?: unknown }).turnId === assistantTurnId,
				);
	if (assistantIndex < 0) return [...entries, ...synthetic];
	return [...entries.slice(0, assistantIndex), ...synthetic, ...entries.slice(assistantIndex)];
}

/** Judges the worker's run, from its task to its last turn, against the finish contract and audits the verdict; null when it said nothing. */
export function assessDispatchFinishContract(
	{ safety }: Pick<RunFinishScope, "safety">,
	input: {
		req: DispatchRequest;
		runId: string;
		cwd: string;
		entries: unknown[];
		assistantText: string;
		assistantTurnId: string | null;
		/** The run's git helper answer at `cwd`, from its run-effects recorder. */
		gitHelpers?: boolean;
		/** Workspace-relative paths removed by the host on the worker's behalf. */
		hostRemovedPaths?: ReadonlyArray<string>;
	},
): DispatchFinishContractSnapshot | null {
	if (input.assistantText.trim().length === 0) return null;
	const { gitHelpers } = input;
	const rigor = resolveRigor({ cwd: input.cwd, override: parseRigorOverride(process.env.PANCODE_RIGOR) });
	const sessionEntries = entriesWithHostRemovals(input.entries, input.assistantTurnId, input.hostRemovedPaths);
	const taskTurnId = taskPromptTurnId(sessionEntries);
	const rawAssessment = assessFinishContract({
		sessionEntries,
		assistantTurnId: input.assistantTurnId,
		...(taskTurnId !== undefined ? { windowStartTurnId: taskTurnId } : {}),
		workspaceRoot: input.cwd,
		rigor,
		...(gitHelpers === undefined ? {} : { readGitHelpers: () => gitHelpers }),
	});
	// Host-applied deletions are mutations of the run even though `limitation`
	// itself is a read-class tool that `mutatingReceipts` does not count.
	const mergedMutatedPaths =
		input.hostRemovedPaths !== undefined && input.hostRemovedPaths.length > 0
			? [...new Set([...rawAssessment.mutatedPaths, ...input.hostRemovedPaths])]
			: rawAssessment.mutatedPaths;
	const assessment: FinishContractAssessment =
		mergedMutatedPaths === rawAssessment.mutatedPaths
			? rawAssessment
			: { ...rawAssessment, mutatedPaths: mergedMutatedPaths };
	try {
		safety.decisions.recordCompletionContract?.({
			...(input.req.ownerSessionId ? { sessionId: input.req.ownerSessionId } : {}),
			runId: input.runId,
			turnId: input.assistantTurnId,
			decision: assessment.kind,
			reason: assessment.reason,
			rigor,
			mutatedPaths: assessment.mutatedPaths,
			evidenceKinds: Array.from(new Set(assessment.evidence.map((item) => item.kind))),
			...(assessment.quality ? { quality: assessment.quality } : {}),
			...(assessment.verificationScope ? { verificationScope: assessment.verificationScope } : {}),
		});
	} catch {
		// Audit must not destabilize dispatch finalization.
	}
	return { assessment, rigor };
}

/** The receipt of a task worktree no apply pass settled; a snapshot that fails still names the branch. */
export function snapshotUnappliedTaskWorktree(
	worktree: NonNullable<DispatchRequest["taskWorktree"]>,
	apply: NonNullable<DispatchRequest["apply"]>,
): NonNullable<RunResultDraft["worktree"]> {
	try {
		return snapshotTaskWorktree(worktree, apply);
	} catch (snapshotError) {
		reportDispatchDiagnostic(`snapshot failed task worktree ${worktree.runId}`, snapshotError);
		return {
			path: worktree.path,
			branch: worktree.branch,
			diffHash: null,
			snapshot: "unavailable",
			apply,
			applied: false,
		};
	}
}

/**
 * What a run that never reached its commit records on its claim: the files it wrote that git does not list, which a
 * later landing must not delete with the worktree. Every untracked file git does list still lands.
 */
export function accountUnappliedTaskWorktree(
	worktree: NonNullable<DispatchRequest["taskWorktree"]>,
	authoredPaths: Iterable<string> | null,
): TaskWorktreePreview | undefined {
	try {
		const head = checkTaskWorktreeHead(worktree);
		if (!head.ok) return undefined;
		return {
			commit: head.commit,
			untracked: new Map(),
			ignored: ignoredAuthoredPaths(worktree.path, authoredPaths),
		};
	} catch (error) {
		reportDispatchDiagnostic(`list what task worktree ${worktree.runId} holds`, error);
		return undefined;
	}
}

/**
 * Finishes an applied worktree's cleanup before its preservation paths are sealed, puts the worktree on the
 * receipt draft, and tells the operator's transcript that a merge landed. Returns the worktree as sealed.
 */
export function sealTaskWorktreeReceipt(
	{ context }: Pick<RunFinishScope, "context">,
	req: DispatchRequest,
	runId: string,
	worktree: RunResultDraft["worktree"],
	accounted: TaskWorktreePreview | undefined,
	receiptDraft: RunResultDraft,
): RunResultDraft["worktree"] {
	let sealed = worktree;
	if (sealed?.applied === true && req.taskWorktree !== undefined) {
		try {
			// The merge is durable; finish cleanup before sealing its preservation paths.
			const kept = cleanupAccountedTaskWorktree(req.taskWorktree, accounted);
			if (kept !== null) sealed = receiptWithDrift(sealed, req.taskWorktree, kept);
		} catch (cleanupError) {
			reportDispatchDiagnostic(`clean applied task worktree ${req.taskWorktree.runId}`, cleanupError);
		}
	}
	// The checkout and base the worktree was cut from, so a reviewer's packet can diff the task commit after cleanup.
	if (sealed !== undefined && req.taskWorktree !== undefined)
		sealed = { ...sealed, root: req.taskWorktree.root, base: req.taskWorktree.base };
	if (sealed !== undefined) receiptDraft.worktree = sealed;
	// A merge needs no card at default autonomy, so the operator's transcript says it landed.
	const mergedNotice = workerMergedNotice(req.agentId, req.taskWorktree?.runId ?? runId, sealed);
	if (mergedNotice !== null) context.bus.emit("run.scope_notice_raised", mergedNotice);
	return sealed;
}

/**
 * Settles the claim of a task worktree that did not land, so restart recovery does not read it as a crash. A canceled
 * run's tree without work goes at once, and so does an `idleBuilder`'s; a canceled run's work is named to the operator.
 */
export function settleUnappliedTaskWorktree(
	{ context }: Pick<RunFinishScope, "context">,
	{ agentId, taskWorktree }: DispatchRequest,
	outcome: RunOutcome,
	accounted: TaskWorktreePreview | undefined,
	idleBuilder = false,
): void {
	if (taskWorktree === undefined) return;
	const { runId } = taskWorktree;
	const canceled = outcome === "canceled";
	try {
		const holdsUnlisted = (accounted?.ignored?.length ?? 0) > 0;
		if ((canceled || idleBuilder) && !holdsUnlisted && discardIdleTaskWorktree(taskWorktree)) return;
		settleTaskWorktree(taskWorktree, accounted);
	} catch (settleError) {
		reportDispatchDiagnostic(`settle task worktree ${runId}`, settleError);
		return;
	}
	if (!canceled) return;
	context.bus.emit("run.scope_notice_raised", {
		code: "worker_kept",
		level: "warning",
		agentId,
		runId,
		message: `${agentId} ${runId} was stopped and its work is kept: inspect with ${inspectCommand(taskWorktree)}, land or drop it with pancode fleet land ${runId}`,
	});
}
