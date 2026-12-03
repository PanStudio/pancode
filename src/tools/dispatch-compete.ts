// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolve } from "node:path";
import { readLayeredSettings } from "../core/settings-layers.js";
import type { TelemetryContext } from "../core/telemetry/context.js";
import {
	type ContestBoard,
	type ContestIsolation,
	contestIsolationOf,
	ledgerOutcomeOf,
	openContestBoard,
} from "../domains/agentives/index.js";
import type {
	AbortReason,
	DispatchContract,
	DispatchRequest,
	DispatchSelectRule,
} from "../domains/dispatch/contract.js";
import { packetProvenance } from "../domains/dispatch/evidence-packet.js";
import { gateDeciderAgentId, withRunRole } from "../domains/dispatch/execution-role.js";
import {
	finalizePendingGateDecision,
	type GateDecisionArtifact,
	type GateDecisionCorrelation,
	type GateDecisionDraft,
	materializePendingGateDecision,
	type PendingGateDecisionHandle,
	parseCompeteGateResult,
	readGateDecisionArtifacts,
	reviewerInspectionOf,
	stagePendingGateDecision,
	stagePendingGateOutput,
	verdictCitesDetail,
} from "../domains/dispatch/gate-decisions.js";
import {
	competePresentationOrder,
	competeStanceFor,
	JUDGE_GATE_PROMPT,
	renderCompeteTeamMemberTask,
} from "../domains/dispatch/gate-role-prompts.js";
import { narrowDispatchIntentToReadOnly } from "../domains/dispatch/intent.js";
import { extractStructuredCommitAuthorship, taskWorktreeCommitMessage } from "../domains/dispatch/merge-gate.js";
import type { RunGateSubjectRef, RunGateSubjectScore, RunResult } from "../domains/dispatch/types.js";
import { workspaceCheckpointRef } from "../domains/dispatch/workspace-checkpoint.js";
import type { AutonomyLevel } from "../lib/autonomy/autonomy.js";
import { buildCompeteJudgePacket, renderCompeteJudgeTask } from "./compete-judge-task.js";
import {
	type CandidateWorktree,
	type CompeteGroupOwnership,
	candidateDiff,
	candidateDiffStat,
	candidateVerification,
	claimCompeteGroup,
	cleanupCompeteGroup,
	commitCandidateWork,
	competeCandidateTag,
	createCandidateWorktree,
	isGitRepository,
	loadCompeteGroup,
	markCompeteGroupCleanupReady,
	markCompeteGroupWinnerPreserved,
	mergeWinnerBranch,
	parseCompeteBranch,
	protectedPathsChangedByCompeteBranch,
	recoverCleanupReadyCompeteGroups,
	registerCompeteGroupRun,
	removeCandidateWorktree,
	settleCompeteGroupRun,
} from "./compete-worktrees.js";
import { COMPETE_MAX_CANDIDATES } from "./dispatch-admission/settings.js";
import { newGateGroupId, type RegisteredDispatchToolDeps } from "./dispatch-call.js";
import {
	consumeGateSensitiveDispatchEvents,
	dispatchRoleFacts,
	gateCorrelationOf,
	isPipelineStepFailure,
	judgeIntent,
	normalizedAssistantText,
	pipelineFailureReason,
	subjectRef,
} from "./dispatch-gate-runs.js";
import { type CompletedRun, completeRun, dispatchDetails, formatDispatchOutput } from "./dispatch-output.js";
import { withCompeteCandidateRoute, withResolvedPlanTaskPin } from "./dispatch-plan.js";
import type {
	DispatchCompeteSettings,
	DispatchEnvelopeSettings,
	DispatchResultForm,
	DispatchToolDeps,
} from "./dispatch-types.js";
import type { ToolResult, ToolResultDetails } from "./tool-spec.js";
import type { measureDeclaredCheck } from "./verify/measure.js";
import { measureCommitInCleanCheckout } from "./verify/measure-commit.js";
import { runResultPath } from "./worker-evidence.js";
import { leftUncommittedReport } from "./worktree-branch-diff.js";
import { git } from "./worktree-git.js";

/**
 * Candidates may run on different routes, so the judge is correlated on a
 * dimension when it shares that dimension with any candidate, and independent
 * only when it is independent of every candidate.
 */
function competeCorrelation(
	candidates: ReadonlyArray<{ receipt: RunResult }>,
	decider: RunResult,
): GateDecisionCorrelation {
	if (candidates.length === 0) throw new Error("compete decision requires at least one candidate run record");
	const each = candidates.map((candidate) => gateCorrelationOf(candidate.receipt, decider));
	const any = (field: Exclude<keyof GateDecisionCorrelation, "independent">) => each.some((entry) => entry[field]);
	return {
		agent: any("agent"),
		connection: any("connection"),
		modelFamily: any("modelFamily"),
		runtime: any("runtime"),
		node: any("node"),
		independent: each.every((entry) => entry.independent),
	};
}

export const COMPETE_SINGLE_TASK_MESSAGE = "dispatch: compete requires exactly one task";

export const COMPETE_NO_REVIEW_MESSAGE = "dispatch: compete has its own judge and cannot combine with review";

type CompeteSettings = DispatchCompeteSettings;

const PRESERVED_CANDIDATE_DIFF_MAX_BYTES = 16_384;

interface PreservedCandidateDiff {
	candidate: number;
	member?: number;
	runId: string;
	ref: string;
	stat: string;
	diff: string;
}

interface CompeteScoreboard {
	check: string;
	metric: string;
	direction: "min" | "max";
	funnel: { produced: number; verified: number; tied: number };
	entries: Array<{
		candidate: number;
		member?: number;
		runId: string;
		status: "scored" | "out";
		value?: number;
		receipt?: string;
		reason?: string;
		winner?: boolean;
		tied?: boolean;
	}>;
}

interface CompeteOutcome {
	runs: CompletedRun[];
	decisions: Array<{ artifact: GateDecisionArtifact; path: string }>;
	group: string;
	winner: { index: number; member?: number; branch: string; applied: boolean } | null;
	isolation: ContestIsolation;
	board?: string | null;
	scoreboard?: CompeteScoreboard;
	needsDecision?: string;
	preservedDiffs?: PreservedCandidateDiff[];
}

function formatScoreboard({ check, metric, direction, funnel, entries }: CompeteScoreboard): string {
	return [
		`scoreboard (${check}.${metric}, direction=${direction}; produced=${funnel.produced}, verified=${funnel.verified}, tied=${funnel.tied}):`,
		...entries.map((entry) => {
			const label = competeCandidateTag(entry.candidate, entry.member);
			if (entry.status === "out") return `- candidate ${label} (${entry.runId}): out (${entry.reason ?? "ineligible"})`;
			const flags = [...(entry.tied ? ["tied"] : []), ...(entry.winner ? ["winner"] : [])];
			const receipt = entry.receipt !== undefined ? ` [receipt ${entry.receipt.slice(0, 12)}]` : "";
			return `- candidate ${label} (${entry.runId}): ${entry.value}${receipt}${flags.length > 0 ? ` (${flags.join(", ")})` : ""}`;
		}),
	].join("\n");
}

/** Shared pre-selection gate applied to every candidate before scoring, and to the judge's pick. */
function candidateGateFailure(
	worktree: CandidateWorktree,
	run: CompletedRun,
	outsideRoots: ReadonlyArray<string>,
	root: string,
	protectedPaths: ReadonlyArray<string>,
	scoreMode: boolean,
): string | null {
	if (isPipelineStepFailure(run.receipt)) return "builder failed";
	if (outsideRoots.length > 0 && (scoreMode || run.receipt.hostVerification !== undefined)) {
		const outside = formatOutsideRootsSummary(outsideRoots);
		return scoreMode
			? `changes outside write roots (${outside})`
			: `changes outside write roots (${outside}); host verification ran on the wider worktree and is stale`;
	}
	if (scoreMode && run.leftUncommitted !== undefined) {
		const more =
			run.leftUncommitted.count > run.leftUncommitted.paths.length
				? `, +${run.leftUncommitted.count - run.leftUncommitted.paths.length} more`
				: "";
		return `left uncommitted changes (${run.leftUncommitted.count}: ${run.leftUncommitted.paths.join(", ")}${more})`;
	}
	const host = run.receipt.hostVerification;
	if (host !== undefined && host.status !== "verified") return `declared host checks did not pass (${host.status})`;
	const protectedChanges = protectedPathsChangedByCompeteBranch(root, worktree.branch, protectedPaths);
	if (protectedChanges.length > 0) return `changes protected artifact(s): ${protectedChanges.join(", ")}`;
	return null;
}

async function scoreCompeteCandidates(
	select: DispatchSelectRule,
	worktrees: ReadonlyArray<CandidateWorktree>,
	candidateRuns: ReadonlyArray<CompletedRun>,
	gate: {
		root: string;
		baseline: string;
		protectedPaths: ReadonlyArray<string>;
		outsideRoots: ReadonlyMap<string, string[]>;
		commits: ReadonlyMap<string, string>;
	},
	measureOverride: typeof measureDeclaredCheck | undefined,
	signal: AbortSignal,
	isStopped: () => boolean,
) {
	const { check, metric, direction, resolved } = select;
	let settings: ReturnType<typeof readLayeredSettings>["settings"] | undefined;
	const baselineTree = git(gate.root, ["rev-parse", `${gate.baseline}^{tree}`]);
	const records: Array<{
		position: number;
		worktree: CandidateWorktree;
		subject: RunGateSubjectRef;
		entry: CompeteScoreboard["entries"][number];
		score?: RunGateSubjectScore;
	}> = [];
	for (const [position, worktree] of worktrees.entries()) {
		if (isStopped()) return null;
		const run = candidateRuns[position];
		if (run === undefined) throw new Error(`missing settled run for candidate ${worktree.index}`);
		const baseSubject = subjectRef(run.receipt);
		const candidateKey = competeCandidateTag(worktree.index, worktree.member);
		const tag = {
			candidate: worktree.index,
			...(worktree.member !== undefined ? { member: worktree.member } : {}),
			runId: run.receipt.runId,
		};
		const failure = candidateGateFailure(
			worktree,
			run,
			gate.outsideRoots.get(candidateKey) ?? [],
			gate.root,
			gate.protectedPaths,
			true,
		);
		if (failure !== null) {
			records.push({ position, worktree, subject: baseSubject, entry: { ...tag, status: "out", reason: failure } });
			continue;
		}
		const commit =
			gate.commits.get(candidateKey) ?? git(gate.root, ["rev-parse", "--verify", `${worktree.branch}^{commit}`]);
		if (git(gate.root, ["rev-parse", `${commit}^{tree}`]) === baselineTree) {
			records.push({
				position,
				worktree,
				subject: baseSubject,
				entry: { ...tag, status: "out", reason: "candidate produced no changes relative to baseline" },
			});
			continue;
		}
		settings ??= readLayeredSettings(gate.root).settings;
		let measured: Awaited<ReturnType<typeof measureCommitInCleanCheckout>>;
		try {
			measured =
				measureOverride !== undefined
					? await measureOverride({ cwd: worktree.path, check: resolved, metric, commit, signal })
					: await measureCommitInCleanCheckout({
							root: gate.root,
							commit,
							check: resolved,
							metric,
							baseline: gate.baseline,
							settings,
							signal,
						});
		} catch (error) {
			if (isStopped()) return null;
			records.push({
				position,
				worktree,
				subject: baseSubject,
				entry: { ...tag, status: "out", reason: `measure failed: ${competeErrorMessage(error)}` },
			});
			continue;
		}
		if (isStopped()) return null;
		if (!measured.ok) {
			records.push({
				position,
				worktree,
				subject: baseSubject,
				entry: { ...tag, status: "out", reason: `measure failed: ${measured.reason}` },
			});
			continue;
		}
		const score: RunGateSubjectScore = { check, metric, value: measured.value, receipt: measured.receipt };
		records.push({
			position,
			worktree,
			subject: { ...baseSubject, score },
			score,
			entry: { ...tag, status: "scored", value: measured.value, receipt: measured.receipt },
		});
	}
	const scored = records.filter((r): r is typeof r & { score: RunGateSubjectScore } => r.score !== undefined);
	const bestValue = scored.length === 0 ? null : Math[direction](...scored.map((r) => r.score.value));
	const best = bestValue === null ? [] : scored.filter((r) => r.score.value === bestValue);
	for (const r of best) r.entry[best.length === 1 ? "winner" : "tied"] = true;
	const funnel = { produced: candidateRuns.length, verified: scored.length, tied: best.length > 1 ? best.length : 0 };
	return {
		select,
		subjects: records.map((r) => r.subject),
		verdictScores: scored.map((r) => ({
			slot: r.worktree.index,
			...(r.worktree.member !== undefined ? { member: r.worktree.member } : {}),
			...r.score,
		})),
		bestValue,
		bestPositions: best.map((r) => r.position),
		scoreboard: { check, metric, direction, funnel, entries: records.map((r) => r.entry) },
	};
}

function formatOutsideRootsSummary(paths: ReadonlyArray<string>): string {
	const report = leftUncommittedReport(paths);
	if (report === undefined) return "";
	const more = report.count > report.paths.length ? `, +${report.count - report.paths.length} more` : "";
	return `${report.count} (${report.paths.join(", ")}${more})`;
}

function truncateCandidateDiff(patch: string): string {
	if (Buffer.byteLength(patch, "utf8") <= PRESERVED_CANDIDATE_DIFF_MAX_BYTES) return patch;
	let cut = patch.slice(0, PRESERVED_CANDIDATE_DIFF_MAX_BYTES);
	while (Buffer.byteLength(cut, "utf8") > PRESERVED_CANDIDATE_DIFF_MAX_BYTES) {
		cut = cut.slice(0, -128);
	}
	return `${cut}\n... [truncated]`;
}

function formatPreservedCandidateDiffs(preserved: ReadonlyArray<PreservedCandidateDiff>): string {
	if (preserved.length === 0) return "";
	const lines = ["Preserved candidate diffs (inspect with `git show <ref>` or `git diff HEAD..<ref>`):"];
	for (const entry of preserved) {
		lines.push(
			`- candidate ${competeCandidateTag(entry.candidate, entry.member)} (${entry.runId}): ${entry.stat} · ref ${entry.ref}`,
		);
		if (entry.diff.length > 0) {
			lines.push("```diff", entry.diff.trimEnd(), "```");
		}
	}
	return `\n\n${lines.join("\n")}`;
}

function competeJudgeTieInputs(
	scoreEval: Awaited<ReturnType<typeof scoreCompeteCandidates>>,
	worktrees: ReadonlyArray<CandidateWorktree>,
	candidateEvidence: Parameters<typeof buildCompeteJudgePacket>[1],
	decisionSubjects: ReadonlyArray<RunGateSubjectRef>,
) {
	const judgedPositions = scoreEval !== null ? scoreEval.bestPositions : worktrees.map((_, p) => p);
	const judged = judgedPositions.map((p) => worktrees[p] as CandidateWorktree);
	// Re-index judged candidates 1..K so `gate.subjects` lists only the candidates the judge actually ranks
	// and `gateVerdictContract`'s `1..subjects.length` winner range matches the packet ordinals.
	const judgeWorktrees = judged.map((worktree, idx) => ({ ...worktree, index: idx + 1 }));
	const judgeEvidence = judgedPositions.map((p) => candidateEvidence[p] as (typeof candidateEvidence)[number]);
	const judgeSubjects = judgedPositions.map((p) => decisionSubjects[p] as RunGateSubjectRef);
	const activeJudgePacket = buildCompeteJudgePacket(judgeWorktrees, judgeEvidence);
	const tiedTags = judged.map((worktree) => competeCandidateTag(worktree.index, worktree.member)).join(", ");
	const tiePrefix =
		scoreEval !== null
			? `tied on ${scoreEval.select.check}.${scoreEval.select.metric}=${scoreEval.bestValue} (candidates ${tiedTags}); `
			: "";
	return { judgedPositions, judgeWorktrees, judgeEvidence, judgeSubjects, activeJudgePacket, tiePrefix };
}

function competeMemberLedger(board: ContestBoard | null, worktree: CandidateWorktree): Pick<DispatchRequest, "ledger"> {
	if (board === null) return {};
	if (worktree.member !== undefined) {
		const team = board.teamForSlot(worktree.index);
		if (team === undefined) return {};
		const task = team.tasks[worktree.member - 1];
		if (task === undefined) {
			throw new Error(`compete slot ${worktree.index} team has no task for member ${worktree.member}`);
		}
		return { ledger: { id: team.ledger, collective: team.collective, task, slot: worktree.index } };
	}
	return {
		ledger: {
			id: board.ledgerId,
			collective: board.collective,
			task: board.task,
			member: board.seatForSlot(worktree.index),
			slot: worktree.index,
		},
	};
}

function recordCandidateBoardSettlement(
	board: ContestBoard | null,
	worktrees: ReadonlyArray<CandidateWorktree>,
	candidateRuns: ReadonlyArray<CompletedRun>,
): void {
	if (board === null) return;
	for (let index = 0; index < worktrees.length; index += 1) {
		const worktree = worktrees[index];
		const run = candidateRuns[index];
		if (worktree === undefined || run === undefined) continue;
		if (board.hasMemberRun(worktree.index, run.receipt.runId)) continue;
		const attempt = board.assignCandidate(worktree.index, worktree.member);
		if (attempt === null) continue;
		board.joinCandidate(worktree.index, attempt, {
			run: run.receipt.runId,
			agent: run.receipt.agentId,
			role: "candidate",
			node: run.receipt.node?.id ?? "local",
			connection: run.receipt.connectionId ?? "default",
			model: run.receipt.wireModelId ?? "default",
		});
		board.endCandidate(worktree.index, attempt, {
			run: run.receipt.runId,
			outcome: ledgerOutcomeOf(run.receipt.outcome),
			...(run.receipt.outcomeDetail ? { evidence: run.receipt.outcomeDetail } : {}),
		});
	}
}

interface OwnedCompeteRun {
	runId: string;
	settled: boolean;
	abortRequested: boolean;
	settlement: Promise<CompletedRun>;
}

interface CompeteStop {
	message: string;
	reason?: AbortReason;
}

export function competeErrorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function rejectedReasons(results: ReadonlyArray<PromiseSettledResult<unknown>>): unknown[] {
	return results
		.filter((result): result is PromiseRejectedResult => result.status === "rejected")
		.map((result) => result.reason as unknown);
}

async function settleCompeteRun(
	deps: RegisteredDispatchToolDeps,
	gateTelemetry: TelemetryContext | undefined,
	requestedRoot: string,
	handle: Awaited<ReturnType<DispatchContract["dispatch"]>>,
	request: DispatchRequest,
): Promise<CompletedRun> {
	const summaryPromise = consumeGateSensitiveDispatchEvents(deps, handle.runId, request.agentId, handle.events).then(
		(summary) => {
			const pendingGate =
				request.gate?.role === "judge"
					? stagePendingGateOutput({
							...(gateTelemetry === undefined ? {} : { telemetry: gateTelemetry }),
							group: request.gate.group,
							topology: "compete",
							cycle: request.gate.cycle,
							subjects: request.gate.subjects ?? [],
							deciderRunId: summary.terminalAttemptRunId,
							finalOutput: normalizedAssistantText(summary),
							// Always recorded, so restart settlement never has to guess the
							// root from whichever process happens to recover the record.
							resourceRoot: request.cwd ?? requestedRoot,
						})
					: undefined;
			return { summary, pendingGate };
		},
	);
	const [summaryResult, receiptResult] = await Promise.allSettled([summaryPromise, handle.finalPromise]);
	const failures = rejectedReasons([summaryResult, receiptResult]);
	if (failures.length > 0) {
		throw new Error(`run ${handle.runId} failed to settle: ${failures.map(competeErrorMessage).join("; ")}`);
	}
	const summaryWithGate = summaryResult.status === "fulfilled" ? summaryResult.value : null;
	const receipt = receiptResult.status === "fulfilled" ? receiptResult.value : null;
	if (summaryWithGate === null || receipt === null) throw new Error(`run ${handle.runId} produced no settled result`);
	return completeRun(deps, receipt, summaryWithGate.summary, summaryWithGate.pendingGate);
}

async function settledCompletedRuns(owned: ReadonlyArray<OwnedCompeteRun>, phase: string): Promise<CompletedRun[]> {
	const results = await Promise.allSettled(owned.map((run) => run.settlement));
	const failures = rejectedReasons(results);
	if (failures.length > 0) {
		throw new Error(`${phase} failed: ${failures.map(competeErrorMessage).join("; ")}`);
	}
	return results.map((result) => {
		if (result.status !== "fulfilled") throw new Error(`${phase} produced no completed run`);
		return result.value;
	});
}

async function releaseCompeteWorktrees(
	ownership: CompeteGroupOwnership,
	winnerAtFinalization: CompeteOutcome["winner"],
	worktrees: ReadonlyArray<CandidateWorktree>,
	deps: RegisteredDispatchToolDeps,
	finalizationErrors: unknown[],
): Promise<void> {
	if (winnerAtFinalization !== null && !winnerAtFinalization.applied) {
		try {
			ownership = markCompeteGroupWinnerPreserved(ownership, winnerAtFinalization.index, winnerAtFinalization.member);
			for (const worktree of worktrees) {
				if (worktree.index === winnerAtFinalization.index && worktree.member === winnerAtFinalization.member) continue;
				try {
					removeCandidateWorktree(ownership, worktree, true);
				} catch (err) {
					finalizationErrors.push(err);
				}
			}
		} catch (err) {
			// Without the preserved-state record, retain every candidate; a
			// later process must not guess which path is safe to remove.
			finalizationErrors.push(err);
		}
	} else {
		try {
			ownership = markCompeteGroupCleanupReady(ownership);
		} catch (err) {
			finalizationErrors.push(err);
		}
		try {
			const cleanupGroup = deps.competeWorktrees?.cleanupGroup ?? cleanupCompeteGroup;
			await cleanupGroup(ownership);
		} catch (err) {
			finalizationErrors.push(err);
		}
	}
}

interface CompeteJudgeDecisionRef {
	receipt: RunResult;
	pending?: PendingGateDecisionHandle;
	subjects?: ReadonlyArray<RunGateSubjectRef>;
}

function buildCompeteCandidateRequests(input: {
	deps: RegisteredDispatchToolDeps;
	base: DispatchRequest;
	compete: CompeteSettings;
	group: string;
	root: string;
	baseline: string;
	teamSize: number;
	board: ContestBoard | null;
	worktrees: ReadonlyArray<CandidateWorktree>;
}): DispatchRequest[] {
	const { deps, base, compete, group, root, baseline, teamSize, board, worktrees } = input;
	const candidateTask = renderCompeteTeamMemberTask(base.task, teamSize);
	return worktrees.map((worktree, position) => {
		const pinned = withResolvedPlanTaskPin(
			withRunRole(
				{
					...withCompeteCandidateRoute(base, compete.candidateRoutes, worktree.index),
					task: candidateTask,
					cwd: worktree.path,
					candidateWorktree: { root, path: worktree.path, base: baseline },
					...(teamSize > 1 && compete.select !== undefined ? { submissionSelect: compete.select } : {}),
					protectedArtifactRemap: { sourceRoot: root, workerRoot: worktree.path },
					gate: {
						role: "candidate",
						group,
						cycle: worktree.index,
						...(worktree.provenance ? { worktree: worktree.provenance } : {}),
					},
					competeStance: competeStanceFor(group, worktree.index),
					...competeMemberLedger(board, worktree),
				},
				dispatchRoleFacts(deps),
			),
			compete.resolvedTasks?.find((task) => task.role === "candidate" && task.position === position + 1),
		);
		const checks = pinned.resolvedVerification ?? [];
		return checks.length > 0 ? { ...pinned, ...candidateVerification(root, worktree, checks) } : pinned;
	});
}

function buildCompeteJudgeRequest(input: {
	base: DispatchRequest;
	compete: CompeteSettings;
	group: string;
	root: string;
	worktrees: ReadonlyArray<CandidateWorktree>;
	stats: ReadonlyArray<string>;
	candidateEvidence: Parameters<typeof buildCompeteJudgePacket>[1];
	subjects: RunGateSubjectRef[];
	judgePacket: ReturnType<typeof buildCompeteJudgePacket>;
}): DispatchRequest {
	const { base, compete, group, root, worktrees, stats, candidateEvidence, subjects, judgePacket } = input;
	// D7: the judge receives no agent-ledger binding and sees only the blinded evidence packet.
	return {
		agentId: gateDeciderAgentId(compete.judge?.agent),
		...(base.budget === undefined ? {} : { budget: base.budget }),
		...(base.record === undefined ? {} : { record: base.record }),
		executionRole: "judge",
		task: renderCompeteJudgeTask(
			base.task,
			worktrees,
			stats,
			candidateEvidence,
			competePresentationOrder(group, worktrees.length),
		),
		// Candidate prose and receipt locators are evidence, not inferred authority.
		// Read-only execution is enforced by the role/autonomy, not empty write roots.
		// These roots are the subjects' scope, what the judge may read; its obligation is cited evidence, not reads (M1).
		// The judge runs no check: the candidates' host check results are in its task.
		intent: judgeIntent(
			narrowDispatchIntentToReadOnly(
				base.intent ?? {
					version: 2,
					readRoots: [],
					writeRoots: [],
					relevantPaths: [],
					pathProvenance: [],
					expectedOutputs: [],
					verification: [],
				},
			),
		),
		systemPrompt: JUDGE_GATE_PROMPT,
		readOnly: true,
		cwd: root,
		gate: {
			role: "judge",
			group,
			cycle: 1,
			subjects,
			packet: packetProvenance(judgePacket),
		},
		...(compete.judge?.model !== undefined ? { model: compete.judge.model } : {}),
		...(compete.judge?.connection !== undefined ? { connection: compete.judge.connection } : {}),
		...(compete.judge?.node !== undefined ? { node: compete.judge.node } : {}),
		...(base.plan !== undefined ? { plan: base.plan } : {}),
		...(base.parentToolCallId !== undefined ? { parentToolCallId: base.parentToolCallId } : {}),
		...(base.rootRequestOrigin !== undefined ? { rootRequestOrigin: base.rootRequestOrigin } : {}),
		...(base.decisionRefs !== undefined ? { decisionRefs: base.decisionRefs } : {}),
		...(base.reservation !== undefined
			? { reservation: { ownerId: base.reservation.ownerId, memberId: base.reservation.memberId } }
			: {}),
	};
}

function captureCompeteCandidates(input: {
	deps: RegisteredDispatchToolDeps;
	base: DispatchRequest;
	group: string;
	root: string;
	worktrees: ReadonlyArray<CandidateWorktree>;
	candidateRuns: ReadonlyArray<CompletedRun>;
}) {
	const { deps, base, group, root, worktrees, candidateRuns } = input;
	const outsideRootsByCandidate = new Map<string, string[]>();
	const commitsByCandidate = new Map<string, string>();
	const stats = worktrees.map((worktree, index) => {
		const candidate = candidateRuns[index];
		const receipt = candidate?.receipt;
		const failed = receipt !== undefined && isPipelineStepFailure(receipt);
		const candidateTag = competeCandidateTag(worktree.index, worktree.member);
		let outsideNote = "";
		if (candidate !== undefined && candidate.readOnly !== true) {
			// Without a write record whose tool trail was complete the host cannot
			// tell the candidate's new files from its byproducts, so it takes them all.
			const attribution = deps.dispatch.observedRunWriteAttribution?.(candidate.receipt.runId) ?? null;
			const recorded =
				attribution === null || (attribution.downgrades ?? []).some((entry) => entry.reason === "incomplete_tool_telemetry")
					? null
					: attribution.recorded;
			const authored = extractStructuredCommitAuthorship(receipt?.output);
			const commitMessage =
				taskWorktreeCommitMessage({
					task: base.task,
					partial: failed,
					commitMessage: authored.commitMessage,
					summary: authored.summary,
				}) ?? `pancode compete ${group} candidate ${candidateTag}`;
			const baseWriteRoots = base.writeRoots ?? base.intent?.writeRoots;
			const mergeRoots =
				baseWriteRoots !== undefined && baseWriteRoots.length > 0
					? baseWriteRoots.map((entry) => resolve(worktree.path, entry))
					: undefined;
			const committed = commitCandidateWork(worktree, commitMessage, recorded, mergeRoots);
			commitsByCandidate.set(candidateTag, committed.accounted.commit);
			const left = leftUncommittedReport(committed.leftUncommitted);
			if (left !== undefined) candidate.leftUncommitted = left;
			if (committed.outsideRoots.length > 0) {
				outsideRootsByCandidate.set(candidateTag, committed.outsideRoots);
				const label =
					candidate.receipt.hostVerification !== undefined
						? "outside write roots (uncommitted, verification stale)"
						: "outside write roots (uncommitted)";
				outsideNote = `; ${label}: ${formatOutsideRootsSummary(committed.outsideRoots)}`;
			}
		}
		const diffStat = candidateDiffStat(root, worktree.branch);
		return failed ? `builder failed (${diffStat}${outsideNote})` : `${diffStat}${outsideNote}`;
	});
	const candidateEvidence = candidateRuns.map((run, index) => {
		const worktree = worktrees[index];
		return {
			receipt: run.receipt,
			resultPath: runResultPath(run.receipt),
			diff: worktree === undefined ? null : candidateDiff(root, worktree.branch),
		};
	});
	const preservedDiffs: PreservedCandidateDiff[] = [];
	for (let index = 0; index < candidateRuns.length; index += 1) {
		const worktree = worktrees[index];
		const run = candidateRuns[index];
		const diff = candidateEvidence[index]?.diff ?? null;
		if (worktree === undefined || run === undefined || diff === null || diff.stat === "no changes") continue;
		const diffText = truncateCandidateDiff(diff.patch);
		preservedDiffs.push({
			candidate: worktree.index,
			...(worktree.member !== undefined ? { member: worktree.member } : {}),
			runId: run.receipt.runId,
			ref: workspaceCheckpointRef("compete", `${group}:${competeCandidateTag(worktree.index, worktree.member)}`),
			stat: diff.stat,
			diff: diffText,
		});
	}
	return { stats, candidateEvidence, preservedDiffs, outsideRootsByCandidate, commitsByCandidate };
}

/**
 * Best-of-N compete: N candidate builders run the same task in isolated
 * scratch git worktrees, each candidate's work is committed on its branch, a
 * read-only judge ranks them, and the winner is applied (yolo) or handed
 * to the operator (supervised: the winner's branch and worktree survive; the
 * apply_winner action routes through plan approval). Losers are always
 * cleaned, including on abort and on any thrown error.
 */
function openCompeteBoard(input: {
	base: DispatchRequest;
	compete: CompeteSettings;
	autonomy: AutonomyLevel;
	group: string;
	teamSize: number;
	isolation: ContestIsolation;
	sessionId: string | null | undefined;
	startedAtMs: number;
	envelope: DispatchEnvelopeSettings | undefined;
}): Promise<ContestBoard | null> {
	const { base, compete, autonomy, group, teamSize, isolation, sessionId, startedAtMs, envelope } = input;
	const limits =
		envelope === undefined
			? undefined
			: {
					...(envelope.deadlineMs !== undefined ? { deadlineAt: startedAtMs + envelope.deadlineMs } : {}),
					...(envelope.tokens !== undefined ? { tokens: envelope.tokens } : {}),
					...(envelope.runs !== undefined ? { runs: envelope.runs } : {}),
				};
	return openContestBoard({
		ledgerId: sessionId ?? base.ownerSessionId ?? group,
		collectiveRoot: group,
		teamSize,
		origin: `compete:${group}`,
		confirm: autonomy === "yolo" ? "policy" : "operator",
		...(compete.select !== undefined ? { select: "score" as const } : {}),
		isolation,
		candidateCount: compete.candidates,
		...(limits !== undefined ? { limits } : {}),
		writes: base.intent?.writeRoots,
		title: base.task,
		brief: base.task,
		plan: base.plan?.hash,
	});
}

function resolveCompeteDeadline(
	startedAtMs: number,
	timeoutMs: number | undefined,
	envelope: DispatchEnvelopeSettings | undefined,
	deadlineAt: number | undefined,
): { timeoutMs: number | undefined; deadlineAt: number | undefined } {
	const effectiveMs =
		timeoutMs !== undefined && envelope?.deadlineMs !== undefined
			? Math.min(timeoutMs, envelope.deadlineMs)
			: (timeoutMs ?? envelope?.deadlineMs);
	const effectiveDeadlineAt =
		effectiveMs === undefined ? deadlineAt : Math.min(startedAtMs + effectiveMs, deadlineAt ?? Number.POSITIVE_INFINITY);
	return { timeoutMs: effectiveMs, deadlineAt: effectiveDeadlineAt };
}

export async function runCompete(
	deps: RegisteredDispatchToolDeps,
	base: DispatchRequest,
	compete: CompeteSettings,
	autonomy: AutonomyLevel,
	timeoutMs: number | undefined,
	signal: AbortSignal | undefined,
	gateTelemetry: TelemetryContext | undefined,
	sessionId?: string | null,
	envelope?: DispatchEnvelopeSettings,
	deadlineAt?: number,
): Promise<CompeteOutcome> {
	const startedAtMs = Date.now();
	const { timeoutMs: effectiveTimeoutMs, deadlineAt: effectiveDeadlineAt } = resolveCompeteDeadline(
		startedAtMs,
		timeoutMs,
		envelope,
		deadlineAt,
	);
	const requestedRoot = base.cwd !== undefined && base.cwd.length > 0 ? base.cwd : process.cwd();
	if (!isGitRepository(requestedRoot)) {
		throw new Error(`compete requires a git repository at ${requestedRoot}; scratch worktrees isolate the candidates`);
	}
	const protectedPaths = deps.dispatch.protectedArtifactState?.().artifacts.map((artifact) => artifact.path) ?? [];
	// Startup recovery intentionally sweeps only groups that another lifecycle
	// durably marked cleanup-ready after all of its workers settled. Active,
	// preserved, and malformed crash leftovers remain untouched.
	await recoverCleanupReadyCompeteGroups(requestedRoot);
	const group = newGateGroupId("compete");
	// G1: open a slot-audience `competitors` collective so candidate entries are
	// isolated per seat and attempt previews are stripped. The judge receives no
	// ledger binding and sees only the blinded evidence packet (D7). Isolation is
	// recorded honestly as `unenforced` whenever the OS sandbox is off (D15).
	const configuredIsolation: ContestIsolation = deps.getSandboxIsolation?.() ?? "unenforced";
	let effectiveIsolation: ContestIsolation = configuredIsolation;
	const teamSize = compete.team ?? 1;
	const board = await openCompeteBoard({
		base,
		compete,
		autonomy,
		group,
		teamSize,
		isolation: configuredIsolation,
		sessionId,
		startedAtMs,
		envelope,
	});
	let boardCloseOutcome: "succeeded" | "failed" | "canceled" | "partial" = "failed";
	let ownership: CompeteGroupOwnership | null = null;
	const worktrees: CandidateWorktree[] = [];
	const runs: CompletedRun[] = [];
	const decisions: Array<{ artifact: GateDecisionArtifact; path: string }> = [];
	const recordDecision = async (draft: GateDecisionDraft, pending?: PendingGateDecisionHandle) => {
		const decision = pending
			? await finalizePendingGateDecision(pending, draft)
			: await materializePendingGateDecision(
					stagePendingGateDecision(draft, {
						...(gateTelemetry === undefined ? {} : { telemetry: gateTelemetry }),
						resourceRoot: requestedRoot,
					}),
				);
		decisions.push(decision);
		return decision;
	};
	const ownedRuns: OwnedCompeteRun[] = [];
	const abortErrors: unknown[] = [];
	let stop: CompeteStop | null = null;
	let primaryError: unknown = null;
	let winner: CompeteOutcome["winner"] = null;
	const currentWinner = (): CompeteOutcome["winner"] => winner;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let signalListenerInstalled = false;

	const abortOwnedRun = (run: OwnedCompeteRun): void => {
		if (run.settled || run.abortRequested || stop === null) return;
		run.abortRequested = true;
		try {
			deps.dispatch.abort(run.runId, stop.reason);
		} catch (err) {
			abortErrors.push(err);
		}
	};
	const stopController = new AbortController();
	const requestStop = (next: CompeteStop): void => {
		if (stop === null) stop = next;
		if (!stopController.signal.aborted) stopController.abort(next.message);
		for (const run of ownedRuns) abortOwnedRun(run);
	};
	const onSignalAbort = (): void => requestStop({ message: "compete dispatch aborted" });
	const throwIfStopped = (): void => {
		if (stop !== null) throw new Error(stop.message);
	};
	// A stopped phase still has terminal receipts worth reporting. Keep the
	// ordinary error result and no winner, without discarding those identities
	// through the generic exception path after the settlement barrier.
	const stoppedOutcome = (): CompeteOutcome | null => {
		if (stop === null && effectiveDeadlineAt !== undefined && Date.now() >= effectiveDeadlineAt) {
			requestStop({
				message: `compete dispatch timed out after ${effectiveTimeoutMs ?? 0}ms`,
				reason: { cause: "timeout", detail: `timed out after ${effectiveTimeoutMs ?? 0}ms` },
			});
		}
		if (stop === null) return null;
		boardCloseOutcome = "canceled";
		return {
			runs,
			decisions,
			group,
			winner: null,
			isolation: effectiveIsolation,
			board: board?.renderBoard(effectiveIsolation) ?? null,
			needsDecision: stop.message,
		};
	};
	const admitOwnedRun = async (request: DispatchRequest, label: string): Promise<OwnedCompeteRun> => {
		try {
			const handle = await deps.dispatch.dispatch(request, {
				onAdmitted(admission) {
					if (ownership === null) throw new Error(`compete ${group} has no active ownership claim`);
					registerCompeteGroupRun(ownership, admission);
				},
			});
			const owned: OwnedCompeteRun = {
				runId: handle.runId,
				settled: false,
				abortRequested: false,
				settlement: Promise.resolve(null as never),
			};
			ownedRuns.push(owned);
			owned.settlement = (async () => {
				try {
					return await settleCompeteRun(deps, gateTelemetry, requestedRoot, handle, request);
				} catch (err) {
					requestStop({ message: `${label} failed to settle: ${competeErrorMessage(err)}` });
					throw err;
				} finally {
					owned.settled = true;
					if (ownership !== null) settleCompeteGroupRun(ownership, owned.runId);
				}
			})();
			// A concurrent admission can fail before this settlement is awaited.
			// Attach a sink immediately while preserving the original promise for
			// the transaction's mandatory all-settled barrier.
			owned.settlement.catch(() => {});
			if (stop !== null) abortOwnedRun(owned);
			return owned;
		} catch (err) {
			requestStop({ message: `${label} admission failed: ${competeErrorMessage(err)}` });
			throw err;
		}
	};

	let outcome: CompeteOutcome | null = null;
	try {
		outcome = await (async (): Promise<CompeteOutcome> => {
			if (effectiveDeadlineAt !== undefined) {
				const remainingMs = Math.max(0, effectiveDeadlineAt - Date.now());
				timer = setTimeout(
					() =>
						requestStop({
							message: `compete dispatch timed out after ${effectiveTimeoutMs ?? 0}ms`,
							reason: { cause: "timeout", detail: `timed out after ${effectiveTimeoutMs ?? 0}ms` },
						}),
					remainingMs,
				);
			}
			signal?.addEventListener("abort", onSignalAbort, { once: true });
			signalListenerInstalled = signal !== undefined;
			if (signal?.aborted) onSignalAbort();
			throwIfStopped();

			// The owner manifest is the transaction's first group-specific mutation;
			// every branch and worktree created below is covered by finalization.
			ownership = claimCompeteGroup(requestedRoot, group);
			const root = ownership.root;
			const baseline = git(root, ["rev-parse", "--verify", "HEAD^{commit}"]);
			const createCandidate = deps.competeWorktrees?.createCandidate ?? createCandidateWorktree;
			const members: ReadonlyArray<number | undefined> =
				teamSize > 1 ? Array.from({ length: teamSize }, (_, i) => i + 1) : [undefined];
			for (let index = 1; index <= compete.candidates; index += 1) {
				for (const member of members) {
					throwIfStopped();
					worktrees.push(await createCandidate(ownership, index, baseline, member));
				}
			}
			throwIfStopped();

			// Candidates run concurrently through the normal per-run admission path;
			// every admission promise is observed to settlement. The first rejection
			// aborts known siblings, and any sibling accepted later sees `stop` and is
			// aborted before it can escape the transaction.
			// Declared checks run in each candidate's own worktree at its own settlement, never across candidates (M10a).
			// They move after the plan pin, which reseals the checks admission resolved in the checkout.
			const candidateRequests = buildCompeteCandidateRequests({
				deps,
				base,
				compete,
				group,
				root,
				baseline,
				teamSize,
				board,
				worktrees,
			});
			const admissionResults = await Promise.allSettled(
				worktrees.map((worktree, position) =>
					admitOwnedRun(
						candidateRequests[position] as DispatchRequest,
						`candidate ${competeCandidateTag(worktree.index, worktree.member)}`,
					),
				),
			);
			const admissionFailures = rejectedReasons(admissionResults);
			if (admissionFailures.length > 0) {
				const admissionMessage = `compete candidate admission failed: ${admissionFailures
					.map(competeErrorMessage)
					.join("; ")}`;
				requestStop({ message: admissionMessage });
				// All admission promises have now settled, including late accepts. Wait
				// for every accepted run before finalization removes any path.
				await Promise.allSettled(ownedRuns.map((run) => run.settlement));
				throw new Error(admissionMessage);
			}
			const candidateOwned = admissionResults.map((result) => {
				if (result.status !== "fulfilled") throw new Error("compete candidate admission produced no handle");
				return result.value;
			});
			const candidateRuns = await settledCompletedRuns(candidateOwned, "candidate settlement");
			runs.push(...candidateRuns);
			recordCandidateBoardSettlement(board, worktrees, candidateRuns);
			const observedIsolation = contestIsolationOf(candidateRuns.map((run) => ({ sandbox: run.receipt.safety?.sandbox })));
			effectiveIsolation = deps.getSandboxIsolation
				? configuredIsolation === "enforced" && observedIsolation === "enforced"
					? "enforced"
					: "unenforced"
				: observedIsolation;
			const stoppedCandidates = stoppedOutcome();
			if (stoppedCandidates !== null) return stoppedCandidates;
			const { stats, candidateEvidence, preservedDiffs, outsideRootsByCandidate, commitsByCandidate } =
				captureCompeteCandidates({ deps, base, group, root, worktrees, candidateRuns });
			const judgePacket = buildCompeteJudgePacket(
				worktrees.map((worktree, position) => ({ ...worktree, index: position + 1 })),
				candidateEvidence,
			);
			const scoreEval =
				compete.select !== undefined
					? await scoreCompeteCandidates(
							compete.select,
							worktrees,
							candidateRuns,
							{ root, baseline, protectedPaths, outsideRoots: outsideRootsByCandidate, commits: commitsByCandidate },
							deps.competeWorktrees?.measureCandidate,
							stopController.signal,
							() => stop !== null,
						)
					: null;
			const stoppedScore = stoppedOutcome();
			if (stoppedScore !== null) return stoppedScore;
			const scoreboard = scoreEval?.scoreboard;
			const finishOutcome = (nextWinner: CompeteOutcome["winner"], needsDecision?: string): CompeteOutcome => {
				boardCloseOutcome = nextWinner !== null ? "succeeded" : "failed";
				return {
					runs,
					decisions,
					group,
					winner: nextWinner,
					isolation: effectiveIsolation,
					board: board?.renderBoard(effectiveIsolation) ?? null,
					...(scoreboard !== undefined ? { scoreboard } : {}),
					...(needsDecision !== undefined ? { needsDecision } : {}),
					...(nextWinner === null && preservedDiffs.length > 0 ? { preservedDiffs } : {}),
				};
			};
			const decisionSubjects = scoreEval?.subjects ?? candidateRuns.map((run) => subjectRef(run.receipt));
			const gateBase = { group, topology: "compete" as const, cycle: 1 };
			const recordVerdictDecision = async (
				outcome: "winner" | "no-winner" | "exhausted",
				detail: string,
				packet: string,
				winnerRef?: NonNullable<GateDecisionArtifact["winner"]>,
				judge?: CompeteJudgeDecisionRef,
			) => {
				const recorded = await recordDecision(
					{
						...gateBase,
						outcome,
						subjects: [...(judge?.subjects ?? decisionSubjects)],
						...(judge
							? { decider: subjectRef(judge.receipt), correlation: competeCorrelation(candidateRuns, judge.receipt) }
							: {}),
						...(winnerRef ? { winner: winnerRef } : {}),
						detail,
					},
					judge?.pending,
				);
				const verdictId = board?.recordVerdict({
					outcome,
					...(outcome === "winner" && winnerRef ? { winnerSlot: winnerRef.index } : {}),
					...(outcome === "winner" && winnerRef?.member !== undefined ? { winnerMember: winnerRef.member } : {}),
					decision: recorded.artifact.id,
					packet,
					...(scoreEval && scoreEval.verdictScores.length > 0 ? { scores: scoreEval.verdictScores } : {}),
				});
				return { recorded, verdictId };
			};
			const landWinner = async (
				pickedWorktree: CandidateWorktree,
				subject: RunGateSubjectRef,
				detail: string,
				packet: string,
				judge?: CompeteJudgeDecisionRef,
			): Promise<CompeteOutcome> => {
				const { index: pick, member, branch } = pickedWorktree;
				const identity = { index: pick, ...(member !== undefined ? { member } : {}), branch };
				const winnerRef = { ...identity, subject };
				const { recorded, verdictId } = await recordVerdictDecision("winner", detail, packet, winnerRef, judge);
				winner = { ...identity, applied: false };
				if (autonomy !== "yolo") return finishOutcome(winner);
				const merge = (deps.competeWorktrees?.mergeWinner ?? mergeWinnerBranch)(root, branch);
				if (!merge.ok)
					return finishOutcome(
						winner,
						`winner candidate ${competeCandidateTag(pick, member)} merge was refused (${merge.reason}); its branch ${branch} is preserved`,
					);
				try {
					await recordDecision({
						...gateBase,
						outcome: "yolo-applied",
						subjects: [winnerRef.subject],
						winner: winnerRef,
						confirmation: { id: recorded.artifact.id, digest: recorded.artifact.integrity.digest },
						detail: `yolo applied ${branch} under dispatch plan ${base.plan?.hash ?? "unavailable"}`,
					});
					if (verdictId) board?.recordDecision(verdictId, "apply");
				} catch (error) {
					throw new Error(
						`winner ${branch} merged but yolo application evidence failed: ${competeErrorMessage(error)}; branch preserved for recovery`,
					);
				}
				winner = { ...identity, applied: true };
				return finishOutcome(winner);
			};
			const noWinner = async (detail: string) => {
				await recordVerdictDecision("no-winner", detail, judgePacket.digest);
				return finishOutcome(null, detail);
			};
			if (candidateRuns.every((run) => isPipelineStepFailure(run.receipt)))
				return noWinner("every candidate builder failed; nothing to judge");
			if (scoreEval !== null) {
				if (scoreEval.bestPositions.length === 0) return noWinner("no candidate survived gate and score measurement");
				if (scoreEval.bestPositions.length === 1) {
					const best = scoreEval.bestPositions[0] as number;
					const subject = decisionSubjects[best] as RunGateSubjectRef;
					return landWinner(
						worktrees[best] as CandidateWorktree,
						subject,
						`selected by score ${scoreEval.select.check}.${scoreEval.select.metric}=${subject.score?.value} (${scoreEval.select.direction})`,
						judgePacket.digest,
					);
				}
				if (scoreEval.bestPositions.length > COMPETE_MAX_CANDIDATES)
					return noWinner(
						`${scoreEval.bestPositions.length} candidates tied on ${scoreEval.select.check}.${scoreEval.select.metric}=${scoreEval.bestValue}, exceeding the judge limit of ${COMPETE_MAX_CANDIDATES}; the operator decides`,
					);
			}
			const { judgedPositions, judgeWorktrees, judgeEvidence, judgeSubjects, activeJudgePacket, tiePrefix } =
				competeJudgeTieInputs(scoreEval, worktrees, candidateEvidence, decisionSubjects);
			const judgeRequest = buildCompeteJudgeRequest({
				base,
				compete,
				group,
				root,
				worktrees: judgeWorktrees,
				stats: judgedPositions.map((p) => stats[p] ?? "unavailable"),
				candidateEvidence: judgeEvidence,
				subjects: judgeSubjects,
				judgePacket: activeJudgePacket,
			});
			throwIfStopped();
			const judgeTask = compete.resolvedTasks?.find((task) => task.role === "judge");
			const judgeOwned = await admitOwnedRun(
				withResolvedPlanTaskPin(judgeRequest, judgeTask, { pinTask: false }),
				"judge",
			);
			const judgeRun = (await settledCompletedRuns([judgeOwned], "judge settlement"))[0];
			if (judgeRun === undefined) throw new Error("judge produced no completed run");
			runs.push(judgeRun);
			const stoppedJudge = stoppedOutcome();
			if (stoppedJudge !== null) return stoppedJudge;
			const judgeReceipt = judgeRun.receipt;
			const judgeRef = {
				receipt: judgeReceipt,
				subjects: judgeSubjects,
				...(judgeRun.pendingGate ? { pending: judgeRun.pendingGate } : {}),
			};
			const judgeFail = async (
				detail: string,
				needsDecision: string,
				outcome: "no-winner" | "exhausted" = "no-winner",
			) => {
				await recordVerdictDecision(outcome, `${tiePrefix}${detail}`, activeJudgePacket.digest, undefined, judgeRef);
				return finishOutcome(null, needsDecision);
			};
			if (isPipelineStepFailure(judgeReceipt)) {
				// A verdict citing none of its evidence packet is not a verdict: the gate is exhausted (M10).
				if (reviewerInspectionOf(judgeReceipt).obligationUnmet) {
					const reason = judgeReceipt.outcomeDetail ?? "obligation cited-evidence unmet";
					return judgeFail(
						reason,
						`compete gate exhausted: judge run ${judgeReceipt.runId} ${reason}; candidate worktrees were cleaned, their run records remain; the operator decides`,
						"exhausted",
					);
				}
				return judgeFail(
					`judge ended ${pipelineFailureReason(judgeReceipt)}`,
					`judge run ${judgeReceipt.runId} ended ${pipelineFailureReason(judgeReceipt)}; candidate worktrees were cleaned, their run records remain; re-run compete or build directly`,
				);
			}
			const judged = parseCompeteGateResult(normalizedAssistantText(judgeRun.summary), judgeWorktrees.length);
			if (!judged.ok) {
				return judgeFail(
					judged.reason,
					`${judged.reason}; candidate worktrees were cleaned, their run records remain; re-run compete or build directly`,
				);
			}
			const pickedPosition = judgedPositions[judged.result.winner - 1];
			const pickedWorktree = pickedPosition !== undefined ? worktrees[pickedPosition] : undefined;
			const pickedRun = pickedPosition !== undefined ? candidateRuns[pickedPosition] : undefined;
			if (pickedWorktree === undefined || pickedRun === undefined) {
				return judgeFail(
					`judge picked failed or missing candidate ${judged.result.winner}`,
					`judge picked candidate ${judged.result.winner}, whose builder failed; the operator decides`,
				);
			}
			const pickTag = competeCandidateTag(pickedWorktree.index, pickedWorktree.member);
			const gateFailure = candidateGateFailure(
				pickedWorktree,
				pickedRun,
				outsideRootsByCandidate.get(pickTag) ?? [],
				root,
				protectedPaths,
				scoreEval !== null,
			);
			if (gateFailure !== null) {
				return judgeFail(
					`judge picked candidate ${pickTag}: ${gateFailure}`,
					`judge picked candidate ${pickTag} (${gateFailure}); the operator decides`,
				);
			}
			const winnerEntry = scoreboard?.entries.find(
				(entry) => entry.candidate === pickedWorktree.index && entry.member === pickedWorktree.member,
			);
			if (winnerEntry !== undefined) winnerEntry.winner = true;
			const verdictDetail = verdictCitesDetail(judged.result.checks);
			return landWinner(
				pickedWorktree,
				decisionSubjects[pickedPosition as number] ?? subjectRef(pickedRun.receipt),
				tiePrefix.length > 0 ? `${tiePrefix}judge resolved: ${verdictDetail}` : verdictDetail,
				activeJudgePacket.digest,
				judgeRef,
			);
		})();
	} catch (err) {
		primaryError = err;
	}
	if (timer) clearTimeout(timer);
	if (signalListenerInstalled) signal?.removeEventListener("abort", onSignalAbort);

	// No path may be removed while a worker can still write through it. On
	// every exceptional exit, abort all accepted runs (including late
	// admissions) and await the settlement promise that drains both events
	// and final receipt completion.
	if (ownedRuns.some((run) => !run.settled)) {
		requestStop({ message: "compete lifecycle exited before every worker settled" });
	}
	const finalizationErrors: unknown[] = [];
	await Promise.allSettled(ownedRuns.map((run) => run.settlement));
	finalizationErrors.push(...abortErrors);

	// Losers are always cleaned; the winner's worktree and branch survive
	// only while an operator decision is pending (supervised pick or a
	// failed merge). Every removed candidate is archived under a durable recovery ref. The durable state transition happens after the worker
	// barrier and before deletion, defining the safe restart boundary.
	if (ownership !== null) await releaseCompeteWorktrees(ownership, currentWinner(), worktrees, deps, finalizationErrors);
	await board?.close(boardCloseOutcome, group).catch((err) => {
		finalizationErrors.push(err);
	});

	if (finalizationErrors.length > 0) {
		const suffix = [...new Set(finalizationErrors)].map(competeErrorMessage).join("; ");
		throw new Error(
			primaryError !== null
				? `${competeErrorMessage(primaryError)}; compete finalization also failed: ${suffix}`
				: `compete finalization failed: ${suffix}`,
		);
	}
	if (primaryError !== null) throw primaryError;
	if (outcome === null) throw new Error("compete lifecycle produced no outcome");
	return outcome;
}

/**
 * Apply a preserved compete winner. Plan-scale by definition, so default
 * autonomy parks this call for operator confirmation; the approval IS
 * the winner confirmation. After a successful merge scratch worktrees are cleaned up; candidate recovery refs remain.
 */
export async function runApplyWinner(
	input: { branch: string; cwd: string },
	planHash: string,
	authority:
		| { outcome: "operator-confirmed"; requestId: string; requestedBy: string }
		| { outcome: "yolo-applied" }
		| null,
	gateTelemetry: TelemetryContext | undefined,
	mergeWinner: typeof mergeWinnerBranch = mergeWinnerBranch,
	protectedPaths: ReadonlyArray<string> = [],
): Promise<ToolResult> {
	if (authority === null) {
		return {
			kind: "error",
			message: "dispatch: apply_winner requires a registry-authenticated operator approval or yolo authority",
		};
	}
	const branch = input.branch;
	const parsedBranch = parseCompeteBranch(branch);
	if (parsedBranch === null) {
		return {
			kind: "error",
			message: "dispatch: apply_winner.branch must be a pancode/compete/<group>/<n> or <slot>.<member> branch",
		};
	}
	const { group, index: winnerIndex, member: winnerMember } = parsedBranch;
	const root = input.cwd;
	if (!isGitRepository(root)) {
		return { kind: "error", message: `dispatch: apply_winner requires a git repository at ${root}` };
	}
	await recoverCleanupReadyCompeteGroups(root);
	const ownership = loadCompeteGroup(root, group);
	if (ownership === null) {
		return {
			kind: "error",
			message: `dispatch: winner branch ${branch} has no matching compete ownership manifest; refusing to merge or delete unproven state`,
		};
	}
	if (
		ownership.state !== "winner-preserved" ||
		ownership.winnerIndex !== winnerIndex ||
		ownership.winnerMember !== winnerMember
	) {
		return {
			kind: "error",
			message: `dispatch: winner branch ${branch} does not match the preserved winner recorded for compete group ${group}`,
		};
	}
	const winnerDecision = readGateDecisionArtifacts(group)
		.filter(
			(entry) =>
				entry.artifact.outcome === "winner" &&
				entry.artifact.winner?.index === winnerIndex &&
				entry.artifact.winner.member === winnerMember &&
				entry.artifact.winner.branch === branch,
		)
		.sort(
			(left, right) =>
				left.artifact.createdAt.localeCompare(right.artifact.createdAt) ||
				left.artifact.id.localeCompare(right.artifact.id),
		)
		.at(-1);
	if (winnerDecision === undefined || winnerDecision.artifact.winner === undefined) {
		return {
			kind: "error",
			message: `dispatch: winner branch ${branch} has no integrity-valid judge decision; refusing an unauditable confirmation`,
		};
	}
	const winnerRef = winnerDecision.artifact.winner;
	const protectedChanges = protectedPathsChangedByCompeteBranch(root, branch, protectedPaths);
	if (protectedChanges.length > 0) {
		return {
			kind: "error",
			message: `dispatch: winner branch ${branch} changes protected artifact(s) and cannot be merged: ${protectedChanges.join(", ")}`,
		};
	}
	const writeConfirmation = (): Promise<{ artifact: GateDecisionArtifact; path: string }> =>
		materializePendingGateDecision(
			stagePendingGateDecision(
				{
					group,
					topology: "compete",
					cycle: 1,
					outcome: authority.outcome,
					subjects: [winnerRef.subject],
					winner: winnerRef,
					confirmation: {
						id: winnerDecision.artifact.id,
						digest: winnerDecision.artifact.integrity.digest,
					},
					detail:
						authority.outcome === "operator-confirmed"
							? `operator confirmation ${authority.requestId} (${authority.requestedBy}) approved ${branch} under dispatch plan ${planHash}`
							: `yolo applied ${branch} under dispatch plan ${planHash}`,
				},
				{ ...(gateTelemetry === undefined ? {} : { telemetry: gateTelemetry }) },
			),
		);
	let confirmation: { artifact: GateDecisionArtifact; path: string } | null = null;
	if (authority.outcome === "operator-confirmed") {
		try {
			confirmation = await writeConfirmation();
		} catch (err) {
			return {
				kind: "error",
				message: `dispatch: could not persist operator confirmation for ${branch}: ${competeErrorMessage(err)}`,
			};
		}
	}
	const merge = mergeWinner(root, branch);
	if (!merge.ok) {
		return {
			kind: "error",
			message: `dispatch: merge of winner branch ${branch} was refused: ${merge.reason}; the branch is preserved`,
			...(confirmation !== null
				? { details: { confirmationPath: confirmation.path, confirmationId: confirmation.artifact.id } }
				: {}),
		};
	}
	if (authority.outcome === "yolo-applied") {
		try {
			confirmation = await writeConfirmation();
		} catch (err) {
			return {
				kind: "error",
				message: `dispatch: winner branch ${branch} was merged, but yolo application evidence failed: ${competeErrorMessage(err)}; branch is preserved for recovery`,
				details: { mode: "apply_winner", branch, group, applied: true, evidencePending: true },
			};
		}
	}
	if (confirmation === null) {
		return { kind: "error", message: `dispatch: winner branch ${branch} was merged without confirmation evidence` };
	}
	try {
		const cleanupOwnership = markCompeteGroupCleanupReady(ownership);
		cleanupCompeteGroup(cleanupOwnership);
	} catch (err) {
		return {
			kind: "error",
			message: `dispatch: winner branch ${branch} was merged, but compete cleanup failed: ${competeErrorMessage(err)}`,
			details: {
				mode: "apply_winner",
				branch,
				group,
				applied: true,
				cleanupPending: true,
				confirmationPath: confirmation.path,
				confirmationId: confirmation.artifact.id,
			},
		};
	}
	return {
		kind: "ok",
		output: `winner ${branch} merged into the current branch; compete group ${group} scratch cleaned up; candidate states remain under refs/pancode/compete/ (list with git for-each-ref)`,
		details: {
			mode: "apply_winner",
			branch,
			group,
			confirmationPath: confirmation.path,
			confirmationId: confirmation.artifact.id,
		},
	};
}

export function competeResult(
	deps: DispatchToolDeps,
	outcome: CompeteOutcome,
	autonomy: AutonomyLevel,
	maxOutputBytes: number,
	form: DispatchResultForm,
): ToolResult {
	const body = formatDispatchOutput(
		"compete",
		outcome.runs,
		maxOutputBytes,
		null,
		form,
		deps.dispatch.agentTraits?.bind(deps.dispatch),
	);
	const details: ToolResultDetails = {
		...dispatchDetails(deps, "compete", outcome.runs),
		compete: {
			group: outcome.group,
			winner: outcome.winner,
			isolation: outcome.isolation,
			...(outcome.board ? { board: outcome.board } : {}),
			...(outcome.scoreboard !== undefined ? { scoreboard: outcome.scoreboard } : {}),
			decisions: outcome.decisions.map(({ artifact, path }) => ({
				id: artifact.id,
				outcome: artifact.outcome,
				path,
				digest: artifact.integrity.digest,
			})),
			...(outcome.needsDecision !== undefined ? { needsDecision: outcome.needsDecision } : {}),
			...(outcome.preservedDiffs !== undefined && outcome.preservedDiffs.length > 0
				? { preservedDiffs: outcome.preservedDiffs }
				: {}),
		},
	};
	const isolationNotice =
		outcome.isolation === "unenforced" ? "\nisolation: unenforced (sandbox off or unavailable)" : "";
	const scoreboardNote = outcome.scoreboard !== undefined ? `\n${formatScoreboard(outcome.scoreboard)}` : "";
	const winnerLabel = (w: NonNullable<CompeteOutcome["winner"]>): string => {
		const tag = competeCandidateTag(w.index, w.member);
		return w.member !== undefined ? `candidate ${tag} (team ${w.index}, member ${w.member})` : `candidate ${tag}`;
	};
	if (outcome.winner?.applied === true) {
		return {
			kind: "ok",
			output: `compete winner ${winnerLabel(outcome.winner)} applied (branch ${outcome.winner.branch} merged); candidate states remain under refs/pancode/compete/ (list with git for-each-ref)${isolationNotice}${scoreboardNote}\n\n${body}`,
			details,
		};
	}
	if (outcome.winner !== null && outcome.needsDecision === undefined) {
		const lines = [
			`compete winner: ${winnerLabel(outcome.winner)} (branch ${outcome.winner.branch}), preserved for confirmation at autonomy ${autonomy}`,
			`Apply it with dispatch apply_winner={branch: "${outcome.winner.branch}"}; the approval prompt is the winner confirmation. Losing candidate states remain under refs/pancode/compete/; list them with git for-each-ref.`,
			...(outcome.isolation === "unenforced" ? ["isolation: unenforced (sandbox off or unavailable)"] : []),
			...(outcome.scoreboard !== undefined ? [formatScoreboard(outcome.scoreboard)] : []),
		];
		return { kind: "ok", output: `${lines.join("\n")}\n\n${body}`, details };
	}
	const preservedNote = formatPreservedCandidateDiffs(outcome.preservedDiffs ?? []);
	return {
		kind: "error",
		message: `dispatch: compete needs an operator decision: ${outcome.needsDecision ?? "no winner"}${isolationNotice}${scoreboardNote}${preservedNote}\n\n${body}`,
		details,
	};
}
