// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { isRecord } from "../core/type-guards.js";
import { durableAssistantTextFromEvent } from "../core/worker-output.js";
import { pancodeStateDir } from "../core/xdg.js";
import type { DispatchContract } from "../domains/dispatch/contract.js";
import {
	type AgentRoleFactsResolver,
	agentRoleFactsResolver,
	gateRouteCorrelation,
	type RouteCorrelationFacts,
} from "../domains/dispatch/execution-role.js";
import {
	decideReviewGate,
	type GateDecisionCorrelation,
	type GateDecisionDraft,
	materializePendingGateDecision,
	type PendingGateDecisionHandle,
	parseCompeteGateResult,
	preflightPendingGateDecisionMaterialization,
	preparePendingGateDecisionRecovery,
	type ReviewerInspection,
	readGateDecisionArtifacts,
	resolvePendingGateDecision,
	reviewerInspectionOf,
	verdictCitesDetail,
} from "../domains/dispatch/gate-decisions.js";
import type { DispatchIntent } from "../domains/dispatch/intent.js";
import { dispatchOwnerOf, dispatchOwnership } from "../domains/dispatch/ownership.js";
import type { RunGateSubjectRef, RunResult } from "../domains/dispatch/types.js";
import { readVerifiedRun } from "../domains/telemetry/index.js";
import { competeCandidateTag, parseCompeteBranch, settleRecoveredCompeteDecision } from "./compete-worktrees.js";
import { fallbackProgressBus, type RegisteredDispatchToolDeps } from "./dispatch-call.js";
import type { EventSummary } from "./dispatch-output.js";
import type { DispatchToolDeps } from "./dispatch-types.js";
import { protectedPathsChangedByWorktreeBranch } from "./worktree-branch-diff.js";

/** The recipe facts a gate builder's role is resolved from (DESIGN 4.2). */
export function dispatchRoleFacts(
	deps: Pick<DispatchToolDeps, "getAgentSpecs" | "getAgentRoleFacts">,
): AgentRoleFactsResolver {
	return (
		deps.getAgentRoleFacts ?? agentRoleFactsResolver((id) => deps.getAgentSpecs().find((spec) => spec.id === id) ?? null)
	);
}

export function normalizedAssistantText(summary: EventSummary): string {
	return summary.lastAssistantText.trim();
}

/**
 * Gate-sensitive coordinator drain. Review and compete must finish this drain
 * and stage pending decision output before awaiting the receipt-facing final
 * promise; the ordinary registry's concurrent join cannot provide that edge.
 */
export async function consumeGateSensitiveDispatchEvents(
	deps: RegisteredDispatchToolDeps,
	runId: string,
	agentId: string,
	events: AsyncIterableIterator<unknown>,
): Promise<EventSummary> {
	const summary: EventSummary = { count: 0, lastAssistantText: "", terminalAttemptRunId: runId };
	const bus = fallbackProgressBus(deps);
	for await (const event of events) {
		summary.count += 1;
		const type = isRecord(event) && typeof event.type === "string" ? event.type : "unknown";
		if (type === "attempt_start" && isRecord(event) && typeof event.runId === "string" && event.runId.length > 0) {
			summary.terminalAttemptRunId = event.runId;
		}
		const text = durableAssistantTextFromEvent(event);
		if (text.trim().length > 0) summary.lastAssistantText = text;
		deps.runEvents.recordEvent(runId, agentId, event);
		if (type !== "heartbeat") bus?.emit("run.progressed", { runId, agentId, event });
	}
	return summary;
}

export function subjectRef(receipt: Pick<GateRunFacts, "runId" | "digest">): RunGateSubjectRef {
	return { runId: receipt.runId, digest: receipt.digest };
}

/**
 * Sealed correlation between a decider route and the subject route it graded.
 * Reported on every decision, including when no independent route exists.
 */
export function gateCorrelationOf(subject: GateRunFacts, decider: GateRunFacts): GateDecisionCorrelation {
	const facts = (receipt: GateRunFacts): RouteCorrelationFacts => ({
		agentId: receipt.agentId,
		connectionId: receipt.connectionId,
		wireModelId: receipt.wireModelId,
		runtimeId: receipt.runtimeId,
		hostId: receipt.host?.id ?? "local",
	});
	const { agent, connection, modelFamily, runtime, host, independent } = gateRouteCorrelation(
		facts(subject),
		facts(decider),
	);
	return { agent, connection, modelFamily, runtime, host, independent };
}

/** A compete judge's intent declares no check of its own; a compete with no check keeps its intent object as is. */
export function judgeIntent(intent: DispatchIntent): DispatchIntent {
	return intent.verification.length === 0 ? intent : { ...intent, verification: [] };
}

/** What gate decisions read of a finished run: its identity, route and verdict. A run in memory and a sealed run both carry it. */
type GateRunFacts = Pick<
	RunResult,
	"runId" | "digest" | "agentId" | "connectionId" | "wireModelId" | "runtimeId" | "outcome"
> & {
	exitCode: number | null;
	host?: { id: string };
	inspection?: ReviewerInspection;
	gateWorktreeBranch?: string;
};

type GateRecoveryDeps = {
	dispatch: Pick<DispatchContract, "getRun" | "owner" | "protectedArtifactState">;
};

const MAX_RECONCILED_GATE_SCOPES = 256;
/** Scopes whose prior-process durable winner artifacts were already reconciled in this process. */
const durableCompeteReconciled = new Set<string>();

function gateRecoveryScopeKey(deps: GateRecoveryDeps): string {
	const owner = dispatchOwnerOf(deps.dispatch);
	return `${resolve(pancodeStateDir())}\0${owner.sessionId ?? ""}\0${owner.cwd}`;
}

function markDurableCompeteReconciled(key: string): void {
	durableCompeteReconciled.delete(key);
	durableCompeteReconciled.add(key);
	for (const stale of durableCompeteReconciled) {
		if (durableCompeteReconciled.size <= MAX_RECONCILED_GATE_SCOPES) break;
		durableCompeteReconciled.delete(stale);
	}
}

/** A finished run read back from its sealed run scope for gate recovery; null when it has not settled under a verified seal. */
function readVerifiedGateRun(deps: GateRecoveryDeps, runId: string): GateRunFacts | null {
	const runRecord = deps.dispatch.getRun(runId);
	if (runRecord === null) return null;
	const run = readVerifiedRun(pancodeStateDir(), runId);
	if (run === null) return null;
	const settled = run.settled;
	return {
		runId,
		digest: settled.digest,
		agentId: settled.agentId,
		connectionId: settled.route.connectionId,
		wireModelId: settled.route.wireModelId,
		runtimeId: settled.route.runtimeId,
		outcome: settled.outcome,
		exitCode: settled.exitCode,
		...(settled.host ? { host: { id: settled.host.id } } : {}),
		inspection: reviewerInspectionOf({ outcomeCode: settled.outcomeCode, verdict: settled.verdict ?? null }),
		...(runRecord.gate?.worktree?.branch !== undefined ? { gateWorktreeBranch: runRecord.gate.worktree.branch } : {}),
	};
}

function recoveredCorrelation(
	deps: GateRecoveryDeps,
	subjects: ReadonlyArray<RunGateSubjectRef>,
	decider: GateRunFacts,
): GateDecisionCorrelation {
	const first = subjects[0];
	const subject = first === undefined ? null : readVerifiedGateRun(deps, first.runId);
	if (subject === null) throw new Error("recovered gate decision has no verified subject run for correlation");
	return gateCorrelationOf(subject, decider);
}

async function settlePendingCompeteResource(
	handle: PendingGateDecisionHandle,
	draft: GateDecisionDraft,
): Promise<void> {
	if (
		draft.topology !== "compete" ||
		(draft.outcome !== "winner" && draft.outcome !== "no-winner" && draft.outcome !== "exhausted")
	)
		return;
	const root = handle.record.resourceRoot ?? draft.resourceRoot ?? process.cwd();
	await settleRecoveredCompeteDecision(
		root,
		draft.group,
		draft.outcome === "winner" ? (draft.winner?.index ?? null) : null,
		draft.outcome === "winner" ? draft.winner?.member : undefined,
	);
}

/**
 * Whether this session owns a run by id: null when this process's ledger
 * mirror has no row for it, which covers a sibling's run started after this
 * process opened the ledger.
 */
function gateRunOwnership(deps: GateRecoveryDeps): (runId: string) => boolean | null {
	const ownership = dispatchOwnership(dispatchOwnerOf(deps.dispatch));
	return (runId) => {
		const run = deps.dispatch.getRun(runId);
		return run === null ? null : ownership.ownsRun(run);
	};
}

/**
 * Rebuild decisions whose reviewer/judge output crossed the WAL boundary but
 * whose coordinator died before parsing or materialization. Receipt integrity
 * is verified before the output protocol is trusted. Every resolved record is
 * collision-checked before compete worktrees move to their recovered state.
 *
 * Only this session's records and decisions are recovered. The journal and
 * the decision artifacts are machine-wide, so recovering a sibling's records
 * would fail this session on the sibling's live compete coordinator or its
 * not-yet-sealed receipts.
 */
export async function recoverPendingGateEvidence(deps: GateRecoveryDeps): Promise<void> {
	const ownsRun = gateRunOwnership(deps);
	const recovery = preparePendingGateDecisionRecovery(undefined, { ownsRun });
	const resolved: PendingGateDecisionHandle[] = [];
	for (const handle of recovery.unresolved) {
		if (handle.record.kind !== "output") continue;
		const record = handle.record;
		const deciderReceipt = readVerifiedGateRun(deps, record.deciderRunId);
		if (deciderReceipt === null) {
			throw new Error(
				`pending ${record.topology} decision ${record.id} has no verified decider receipt for ${record.deciderRunId}`,
			);
		}
		const decider = subjectRef(deciderReceipt);
		let draft: GateDecisionDraft;
		if (record.topology === "review") {
			if (isPipelineStepFailure(deciderReceipt)) {
				draft = {
					group: record.group,
					topology: "review",
					cycle: record.cycle,
					outcome: "exhausted",
					subjects: record.subjects,
					decider,
					correlation: recoveredCorrelation(deps, record.subjects, deciderReceipt),
					detail: `reviewer ended ${pipelineFailureReason(deciderReceipt)}`,
				};
			} else {
				draft = decideReviewGate({
					group: record.group,
					cycle: record.cycle,
					terminalCycle: record.terminalCycle === true,
					subjects: record.subjects,
					decider,
					correlation: recoveredCorrelation(deps, record.subjects, deciderReceipt),
					output: record.finalOutput,
					reviewer: deciderReceipt.inspection ?? { obligationUnmet: false },
				}).draft;
			}
			resolved.push(resolvePendingGateDecision(handle, draft));
			continue;
		}

		const judged = isPipelineStepFailure(deciderReceipt)
			? null
			: parseCompeteGateResult(record.finalOutput, record.subjects.length);
		const pick = judged?.ok ? judged.result.winner : null;
		const pickedSubject = pick === null ? undefined : record.subjects[pick - 1];
		const candidateReceipt = pickedSubject === undefined ? null : readVerifiedGateRun(deps, pickedSubject.runId);
		const root = record.resourceRoot ?? process.cwd();
		if (pickedSubject !== undefined && candidateReceipt === null) {
			throw new Error(
				`pending compete decision ${record.id} has no verified candidate receipt for ${pickedSubject.runId}`,
			);
		}
		const candidateSucceeded = candidateReceipt !== null && !isPipelineStepFailure(candidateReceipt);
		const parsedBranch =
			candidateReceipt?.gateWorktreeBranch !== undefined ? parseCompeteBranch(candidateReceipt.gateWorktreeBranch) : null;
		const pickedBranch =
			parsedBranch !== null && parsedBranch.group === record.group ? (candidateReceipt?.gateWorktreeBranch ?? null) : null;
		if (pick !== null && pickedSubject !== undefined && candidateSucceeded && pickedBranch === null) {
			throw new Error(
				`pending compete decision ${record.id} has no compete worktree branch for candidate ${pickedSubject.runId}`,
			);
		}
		let blockedProtected: string[] = [];
		if (pick !== null && pickedSubject !== undefined && candidateSucceeded && pickedBranch !== null) {
			const protectedPaths = deps.dispatch.protectedArtifactState?.().artifacts.map((artifact) => artifact.path) ?? [];
			blockedProtected = protectedPathsChangedByWorktreeBranch(root, pickedBranch, protectedPaths);
		}
		const validWinner =
			pick !== null &&
			pickedSubject !== undefined &&
			candidateSucceeded &&
			parsedBranch !== null &&
			pickedBranch !== null &&
			blockedProtected.length === 0;
		if (validWinner && parsedBranch !== null && pickedSubject !== undefined && pickedBranch !== null) {
			draft = {
				group: record.group,
				topology: "compete",
				cycle: record.cycle,
				outcome: "winner",
				subjects: record.subjects,
				decider,
				correlation: recoveredCorrelation(deps, record.subjects, deciderReceipt),
				winner: {
					index: parsedBranch.index,
					...(parsedBranch.member !== undefined ? { member: parsedBranch.member } : {}),
					subject: pickedSubject,
					branch: pickedBranch,
				},
				...(judged?.ok === true ? { detail: verdictCitesDetail(judged.result.checks) } : {}),
			};
		} else {
			// A judge that left its cited-evidence obligation unmet exhausts the gate; the operator decides (M10).
			const exhausted = isPipelineStepFailure(deciderReceipt) && deciderReceipt.inspection?.obligationUnmet === true;
			const pickedLabel =
				parsedBranch !== null ? competeCandidateTag(parsedBranch.index, parsedBranch.member) : String(pick);
			draft = {
				group: record.group,
				topology: "compete",
				cycle: record.cycle,
				outcome: exhausted ? "exhausted" : "no-winner",
				subjects: record.subjects,
				decider,
				correlation: recoveredCorrelation(deps, record.subjects, deciderReceipt),
				detail: isPipelineStepFailure(deciderReceipt)
					? `judge ended ${pipelineFailureReason(deciderReceipt)}`
					: judged !== null && !judged.ok
						? judged.reason
						: blockedProtected.length > 0
							? `judge-selected candidate ${pickedLabel} changes protected artifact(s): ${blockedProtected.join(", ")}`
							: `judge picked failed or missing candidate ${pickedLabel}`,
			};
		}
		resolved.push(resolvePendingGateDecision(handle, draft));
	}

	const ready = [...recovery.ready, ...resolved];
	preflightPendingGateDecisionMaterialization(ready);
	for (const handle of ready) {
		if (handle.record.kind !== "decision") continue;
		await settlePendingCompeteResource(handle, handle.record.decision);
		await materializePendingGateDecision(handle);
	}

	// A process may have died after the final winner artifact was written but
	// before the worktree manifest moved to winner-preserved. Restore that safe
	// decision point once per session scope even when no pending WAL remains,
	// without re-scanning every historical decision on later gate calls.
	const scopeKey = gateRecoveryScopeKey(deps);
	if (durableCompeteReconciled.has(scopeKey)) return;
	const durable = readGateDecisionArtifacts();
	const confirmedGroups = new Set(
		durable
			.filter(
				({ artifact }) =>
					artifact.topology === "compete" &&
					(artifact.outcome === "operator-confirmed" || artifact.outcome === "yolo-applied"),
			)
			.map(({ artifact }) => artifact.group),
	);
	for (const { artifact } of durable) {
		const ownerRunId = artifact.decider?.runId ?? artifact.winner?.subject.runId;
		if (
			artifact.topology !== "compete" ||
			artifact.outcome !== "winner" ||
			artifact.winner === undefined ||
			confirmedGroups.has(artifact.group) ||
			ownerRunId === undefined ||
			ownsRun(ownerRunId) !== true
		) {
			continue;
		}
		const root = artifact.resourceRoot ?? process.cwd();
		if (!existsSync(root)) continue;
		try {
			await settleRecoveredCompeteDecision(root, artifact.group, artifact.winner.index, artifact.winner.member);
		} catch (error) {
			if (isRecord(error) && error.code === "ENOENT") continue;
			throw error;
		}
	}
	markDurableCompeteReconciled(scopeKey);
}

/** A pipeline step failed when its worker exited nonzero or its outcome is not success. */
export function isPipelineStepFailure(receipt: Pick<GateRunFacts, "exitCode" | "outcome">): boolean {
	if (receipt.exitCode !== 0) return true;
	return receipt.outcome !== undefined && receipt.outcome !== "succeeded";
}

export function pipelineFailureReason(receipt: Pick<GateRunFacts, "exitCode" | "outcome">): string {
	if (receipt.outcome !== undefined && receipt.outcome !== "succeeded") return `outcome=${receipt.outcome}`;
	return `exit=${receipt.exitCode}`;
}
