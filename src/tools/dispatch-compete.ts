// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolve } from "node:path";
import { sha256Hex } from "../core/hash.js";
import { hostVerificationSandbox } from "../core/sandbox/host-verification-sandbox.js";
import type { TelemetryContext } from "../core/telemetry/context.js";
import {
	type ContestBoard,
	type ContestIsolation,
	contestIsolationOf,
	ledgerOutcomeOf,
	openContestBoard,
} from "../domains/agentives/index.js";
import type { AbortReason, DispatchContract, DispatchRequest } from "../domains/dispatch/contract.js";
import { packetProvenance } from "../domains/dispatch/evidence-packet.js";
import { gateDeciderAgentId, withRunRole } from "../domains/dispatch/execution-role.js";
import {
	finalizePendingGateDecision,
	type GateDecisionArtifact,
	type GateDecisionCorrelation,
	type GateDecisionDraft,
	type GateDecisionFunnel,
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
	createCandidateWorktree,
	isGitRepository,
	loadCompeteGroup,
	markCompeteGroupCleanupReady,
	markCompeteGroupWinnerPreserved,
	mergeWinnerBranch,
	protectedPathsChangedByCompeteBranch,
	recoverCleanupReadyCompeteGroups,
	registerCompeteGroupRun,
	removeCandidateWorktree,
	settleCompeteGroupRun,
} from "./compete-worktrees.js";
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
	DispatchCompeteSelect,
	DispatchCompeteSettings,
	DispatchResultForm,
	DispatchToolDeps,
} from "./dispatch-types.js";
import type { ToolResult, ToolResultDetails } from "./tool-spec.js";
import { measureDeclaredCheck } from "./verify/measure.js";
import { runResultPath } from "./worker-evidence.js";
import { leftUncommittedReport } from "./worktree-branch-diff.js";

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
	runId: string;
	ref: string;
	stat: string;
	diff: string;
}

interface ScoreboardEntry {
	candidate: number;
	runId: string;
	status: "scored" | "out";
	value?: number;
	receipt?: string;
	reason?: string;
	winner?: boolean;
	tied?: boolean;
}

interface CompeteScoreboard {
	check: string;
	metric: string;
	direction: "min" | "max";
	funnel: GateDecisionFunnel;
	entries: ScoreboardEntry[];
}

interface CompeteOutcome {
	runs: CompletedRun[];
	decisions: Array<{ artifact: GateDecisionArtifact; path: string }>;
	group: string;
	winner: { index: number; branch: string; applied: boolean } | null;
	isolation: ContestIsolation;
	board?: string | null;
	scoreboard?: CompeteScoreboard;
	needsDecision?: string;
	preservedDiffs?: PreservedCandidateDiff[];
}

function formatScoreboard(scoreboard: CompeteScoreboard): string {
	const { check, metric, direction, funnel, entries } = scoreboard;
	const lines = [
		`scoreboard (${check}.${metric}, direction=${direction}; produced=${funnel.produced}, verified=${funnel.verified}, tied=${funnel.tied}):`,
	];
	for (const entry of entries) {
		if (entry.status === "out") {
			lines.push(`- candidate ${entry.candidate} (${entry.runId}): out (${entry.reason ?? "ineligible"})`);
			continue;
		}
		const flags = [...(entry.tied ? ["tied"] : []), ...(entry.winner ? ["winner"] : [])];
		const suffix = flags.length > 0 ? ` (${flags.join(", ")})` : "";
		const receiptNote = entry.receipt !== undefined ? ` [receipt ${entry.receipt.slice(0, 12)}]` : "";
		lines.push(`- candidate ${entry.candidate} (${entry.runId}): ${entry.value}${receiptNote}${suffix}`);
	}
	return lines.join("\n");
}

interface CandidateGateFailure {
	scoreboardReason: string;
	judgeDetail: string;
	judgeNeedsDecision: string;
}

/** Shared pre-selection gate applied to every candidate before scoring, and to the judge's pick. */
function candidateGateFailure(input: {
	pick: number;
	worktree: CandidateWorktree | undefined;
	run: CompletedRun | undefined;
	outsideRoots: ReadonlyArray<string>;
	root: string;
	protectedPaths: ReadonlyArray<string>;
}): CandidateGateFailure | null {
	const { pick, worktree, run, outsideRoots, root, protectedPaths } = input;
	if (!worktree || run === undefined || isPipelineStepFailure(run.receipt)) {
		return {
			scoreboardReason: "builder failed",
			judgeDetail: `judge picked failed or missing candidate ${pick}`,
			judgeNeedsDecision: `judge picked candidate ${pick}, whose builder failed; the operator decides`,
		};
	}
	if (outsideRoots.length > 0 && run.receipt.hostVerification !== undefined) {
		const outsideSummary = formatOutsideRootsSummary(outsideRoots);
		return {
			scoreboardReason: `changes outside write roots (${outsideSummary}); host verification stale`,
			judgeDetail: `judge picked candidate ${pick}, whose worktree had changes outside write roots (${outsideSummary}); host verification ran on the wider worktree and is stale`,
			judgeNeedsDecision: `judge picked candidate ${pick}, whose worktree had changes outside write roots (${outsideSummary}); host verification is stale for the narrowed commit`,
		};
	}
	const hostVerification = run.receipt.hostVerification;
	if (hostVerification !== undefined && hostVerification.status !== "verified") {
		return {
			scoreboardReason: `declared host checks ${hostVerification.status}`,
			judgeDetail: `judge picked candidate ${pick}, whose declared host checks did not pass (${hostVerification.status})`,
			judgeNeedsDecision: `judge picked candidate ${pick}, whose declared host checks did not pass (${hostVerification.status}); refusing to land unverified work`,
		};
	}
	const protectedChanges = protectedPathsChangedByCompeteBranch(root, worktree.branch, protectedPaths);
	if (protectedChanges.length > 0) {
		return {
			scoreboardReason: `changes protected artifact(s): ${protectedChanges.join(", ")}`,
			judgeDetail: `judge-selected candidate ${pick} changes protected artifact(s): ${protectedChanges.join(", ")}`,
			judgeNeedsDecision: `candidate ${pick} changes protected artifact(s) and cannot be applied: ${protectedChanges.join(", ")}`,
		};
	}
	return null;
}

interface ScoredCandidate {
	position: number;
	worktree: CandidateWorktree;
	run: CompletedRun;
	score: RunGateSubjectScore;
}

interface CompeteScoreEvaluation {
	subjects: RunGateSubjectRef[];
	scoresByCandidate: Map<number, RunGateSubjectScore>;
	verdictScores: Array<{ slot: number } & RunGateSubjectScore>;
	funnel: GateDecisionFunnel;
	bestValue: number | null;
	best: ScoredCandidate[];
	scoreboard: CompeteScoreboard;
}

async function scoreCompeteCandidates(input: {
	deps: RegisteredDispatchToolDeps;
	select: DispatchCompeteSelect;
	root: string;
	configuredIsolation: ContestIsolation;
	protectedPaths: ReadonlyArray<string>;
	worktrees: ReadonlyArray<CandidateWorktree>;
	candidateRuns: ReadonlyArray<CompletedRun>;
	outsideRootsByCandidate: ReadonlyMap<number, string[]>;
	signal: AbortSignal | undefined;
	isStopped: () => boolean;
}): Promise<CompeteScoreEvaluation | null> {
	const {
		deps,
		select,
		root,
		configuredIsolation,
		protectedPaths,
		worktrees,
		candidateRuns,
		outsideRootsByCandidate,
		signal,
		isStopped,
	} = input;
	const measure = deps.competeWorktrees?.measureCandidate ?? measureDeclaredCheck;
	const entries: ScoreboardEntry[] = [];
	const scoresByCandidate = new Map<number, RunGateSubjectScore>();
	const scored: ScoredCandidate[] = [];
	for (let position = 0; position < worktrees.length; position += 1) {
		if (isStopped()) return null;
		const worktree = worktrees[position];
		const run = candidateRuns[position];
		if (worktree === undefined || run === undefined) continue;
		const gateFailure = candidateGateFailure({
			pick: worktree.index,
			worktree,
			run,
			outsideRoots: outsideRootsByCandidate.get(worktree.index) ?? [],
			root,
			protectedPaths,
		});
		if (gateFailure !== null) {
			entries.push({
				candidate: worktree.index,
				runId: run.receipt.runId,
				status: "out",
				reason: gateFailure.scoreboardReason,
			});
			continue;
		}
		const shellSandbox =
			configuredIsolation === "enforced" ? hostVerificationSandbox(undefined, { path: worktree.path, root }) : undefined;
		const measured = await measure({
			cwd: worktree.path,
			check: select.check,
			metric: select.metric,
			...(signal !== undefined ? { signal } : {}),
			...(shellSandbox !== undefined ? { shellSandbox } : {}),
		});
		if (isStopped()) return null;
		if (!measured.ok) {
			entries.push({
				candidate: worktree.index,
				runId: run.receipt.runId,
				status: "out",
				reason: `measure failed: ${measured.reason}`,
			});
			continue;
		}
		const score: RunGateSubjectScore = {
			check: select.check,
			metric: select.metric,
			value: measured.value,
			receipt: measured.receipt,
		};
		scoresByCandidate.set(worktree.index, score);
		scored.push({ position, worktree, run, score });
		entries.push({
			candidate: worktree.index,
			runId: run.receipt.runId,
			status: "scored",
			value: measured.value,
			receipt: measured.receipt,
		});
	}
	const bestValue =
		scored.length === 0
			? null
			: select.direction === "min"
				? Math.min(...scored.map((item) => item.score.value))
				: Math.max(...scored.map((item) => item.score.value));
	const best = bestValue === null ? [] : scored.filter((item) => item.score.value === bestValue);
	const funnel: GateDecisionFunnel = {
		produced: candidateRuns.length,
		verified: scored.length,
		tied: best.length > 1 ? best.length : 0,
	};
	if (best.length === 1 && best[0] !== undefined) {
		const winnerEntry = entries.find((entry) => entry.candidate === best[0]?.worktree.index);
		if (winnerEntry !== undefined) winnerEntry.winner = true;
	} else if (best.length > 1) {
		const tiedSet = new Set(best.map((item) => item.worktree.index));
		for (const entry of entries) {
			if (tiedSet.has(entry.candidate)) entry.tied = true;
		}
	}
	const subjects: RunGateSubjectRef[] = candidateRuns.map((run, position) => {
		const score = scoresByCandidate.get(worktrees[position]?.index ?? position + 1);
		return { ...subjectRef(run.receipt), ...(score !== undefined ? { score } : {}) };
	});
	const verdictScores = scored.map((item) => ({ slot: item.worktree.index, ...item.score }));
	return {
		subjects,
		scoresByCandidate,
		verdictScores,
		funnel,
		bestValue,
		best,
		scoreboard: { check: select.check, metric: select.metric, direction: select.direction, funnel, entries },
	};
}

async function applyOrPreserveWinner(input: {
	deps: RegisteredDispatchToolDeps;
	autonomy: AutonomyLevel;
	root: string;
	group: string;
	base: DispatchRequest;
	pick: number;
	pickedWorktree: CandidateWorktree;
	winnerRef: NonNullable<GateDecisionArtifact["winner"]>;
	winnerDecision: { artifact: GateDecisionArtifact; path: string };
	verdictEntryId: string | null | undefined;
	board: ContestBoard | null;
	recordDecision: (
		draft: GateDecisionDraft,
		pending?: PendingGateDecisionHandle,
	) => Promise<{ artifact: GateDecisionArtifact; path: string }>;
	setWinner: (next: CompeteOutcome["winner"]) => void;
	finishOutcome: (nextWinner: CompeteOutcome["winner"], needsDecision?: string) => CompeteOutcome;
}): Promise<CompeteOutcome> {
	const {
		deps,
		autonomy,
		root,
		group,
		base,
		pick,
		pickedWorktree,
		winnerRef,
		winnerDecision,
		verdictEntryId,
		board,
		recordDecision,
		setWinner,
		finishOutcome,
	} = input;
	if (autonomy === "yolo") {
		const merge = (deps.competeWorktrees?.mergeWinner ?? mergeWinnerBranch)(root, pickedWorktree.branch);
		if (!merge.ok) {
			const preserved = { index: pick, branch: pickedWorktree.branch, applied: false };
			setWinner(preserved);
			return finishOutcome(
				preserved,
				`winner candidate ${pick} merge was refused (${merge.reason}); its branch ${pickedWorktree.branch} is preserved`,
			);
		}
		try {
			await recordDecision({
				group,
				topology: "compete",
				cycle: 1,
				outcome: "yolo-applied",
				subjects: [winnerRef.subject],
				winner: winnerRef,
				confirmation: {
					id: winnerDecision.artifact.id,
					digest: winnerDecision.artifact.integrity.digest,
				},
				detail: `yolo applied ${pickedWorktree.branch} under dispatch plan ${base.plan?.hash ?? "unavailable"}`,
			});
			if (verdictEntryId) board?.recordDecision(verdictEntryId, "apply");
		} catch (error) {
			setWinner({ index: pick, branch: pickedWorktree.branch, applied: false });
			throw new Error(
				`winner ${pickedWorktree.branch} merged but yolo application evidence failed: ${competeErrorMessage(error)}; branch preserved for recovery`,
			);
		}
		const applied = { index: pick, branch: pickedWorktree.branch, applied: true };
		setWinner(applied);
		return finishOutcome(applied);
	}
	const preserved = { index: pick, branch: pickedWorktree.branch, applied: false };
	setWinner(preserved);
	return finishOutcome(preserved);
}

async function settleCompeteJudge(input: {
	deps: RegisteredDispatchToolDeps;
	autonomy: AutonomyLevel;
	base: DispatchRequest;
	compete: CompeteSettings;
	group: string;
	root: string;
	worktrees: ReadonlyArray<CandidateWorktree>;
	candidateRuns: ReadonlyArray<CompletedRun>;
	outsideRootsByCandidate: ReadonlyMap<number, string[]>;
	protectedPaths: ReadonlyArray<string>;
	judgeWorktrees: ReadonlyArray<CandidateWorktree>;
	judgeStats: ReadonlyArray<string>;
	judgeEvidence: Parameters<typeof buildCompeteJudgePacket>[1];
	activeJudgePacket: ReturnType<typeof buildCompeteJudgePacket>;
	decisionSubjects: RunGateSubjectRef[];
	scoreEval: CompeteScoreEvaluation | null;
	scoreboard: CompeteScoreboard | undefined;
	tiedIndices: ReadonlySet<number> | undefined;
	tieDetailPrefix: string | undefined;
	board: ContestBoard | null;
	runs: CompletedRun[];
	recordDecision: (
		draft: GateDecisionDraft,
		pending?: PendingGateDecisionHandle,
	) => Promise<{ artifact: GateDecisionArtifact; path: string }>;
	admitOwnedRun: (request: DispatchRequest, label: string) => Promise<OwnedCompeteRun>;
	throwIfStopped: () => void;
	stoppedOutcome: () => CompeteOutcome | null;
	setWinner: (next: CompeteOutcome["winner"]) => void;
	finishOutcome: (nextWinner: CompeteOutcome["winner"], needsDecision?: string) => CompeteOutcome;
}): Promise<CompeteOutcome> {
	const {
		deps,
		autonomy,
		base,
		compete,
		group,
		root,
		worktrees,
		candidateRuns,
		outsideRootsByCandidate,
		protectedPaths,
		judgeWorktrees,
		judgeStats,
		judgeEvidence,
		activeJudgePacket,
		decisionSubjects,
		scoreEval,
		scoreboard,
		tiedIndices,
		tieDetailPrefix,
		board,
		runs,
		recordDecision,
		admitOwnedRun,
		throwIfStopped,
		stoppedOutcome,
		setWinner,
		finishOutcome,
	} = input;
	const funnelField = scoreEval !== null ? { funnel: scoreEval.funnel } : {};
	const verdictScoresField =
		scoreEval !== null && scoreEval.verdictScores.length > 0 ? { scores: scoreEval.verdictScores } : {};
	const verdictPacket =
		scoreEval !== null && scoreEval.verdictScores.length > 0
			? sha256Hex(JSON.stringify({ packet: activeJudgePacket.digest, scores: scoreEval.verdictScores }))
			: activeJudgePacket.digest;
	const judgeRequest = buildCompeteJudgeRequest({
		base,
		compete,
		group,
		root,
		worktrees: judgeWorktrees,
		stats: judgeStats,
		candidateEvidence: judgeEvidence,
		candidateRuns,
		subjects: decisionSubjects,
		judgePacket: activeJudgePacket,
	});
	throwIfStopped();
	const judgeOwned = await admitOwnedRun(
		withResolvedPlanTaskPin(
			judgeRequest,
			compete.resolvedTasks?.find((task) => task.role === "judge"),
			{ pinTask: false },
		),
		"judge",
	);
	const judgeRun = (await settledCompletedRuns([judgeOwned], "judge settlement"))[0];
	if (judgeRun === undefined) throw new Error("judge produced no completed run");
	runs.push(judgeRun);
	const stoppedJudge = stoppedOutcome();
	if (stoppedJudge !== null) return stoppedJudge;
	const judgeReceipt = judgeRun.receipt;
	const judgeSummary = judgeRun.summary;
	// Every judged outcome names the same subjects, decider, and correlation;
	// only the reason the gate produced no applicable winner differs.
	const noWinner = (detail: string, outcome: "no-winner" | "exhausted" = "no-winner"): GateDecisionDraft => ({
		group,
		topology: "compete",
		cycle: 1,
		outcome,
		subjects: decisionSubjects,
		...funnelField,
		decider: subjectRef(judgeReceipt),
		correlation: competeCorrelation(candidateRuns, judgeReceipt),
		detail: tieDetailPrefix !== undefined ? `${tieDetailPrefix}${detail}` : detail,
	});
	if (isPipelineStepFailure(judgeReceipt)) {
		// A verdict citing none of its evidence packet is not a verdict: the gate is exhausted (M10).
		if (reviewerInspectionOf(judgeReceipt).obligationUnmet) {
			const reason = judgeReceipt.outcomeDetail ?? "obligation cited-evidence unmet";
			const recorded = await recordDecision(noWinner(reason, "exhausted"), judgeRun.pendingGate);
			board?.recordVerdict({
				outcome: "exhausted",
				decision: recorded.artifact.id,
				packet: verdictPacket,
				...verdictScoresField,
			});
			return finishOutcome(
				null,
				`compete gate exhausted: judge run ${judgeReceipt.runId} ${reason}; candidate worktrees were cleaned, their run records remain; the operator decides`,
			);
		}
		const recorded = await recordDecision(
			noWinner(`judge ended ${pipelineFailureReason(judgeReceipt)}`),
			judgeRun.pendingGate,
		);
		board?.recordVerdict({
			outcome: "no-winner",
			decision: recorded.artifact.id,
			packet: verdictPacket,
			...verdictScoresField,
		});
		return finishOutcome(
			null,
			`judge run ${judgeReceipt.runId} ended ${pipelineFailureReason(judgeReceipt)}; candidate worktrees were cleaned, their run records remain; re-run compete or build directly`,
		);
	}
	const judged = parseCompeteGateResult(normalizedAssistantText(judgeSummary), compete.candidates);
	if (!judged.ok) {
		const recorded = await recordDecision(noWinner(judged.reason), judgeRun.pendingGate);
		board?.recordVerdict({
			outcome: "no-winner",
			decision: recorded.artifact.id,
			packet: verdictPacket,
			...verdictScoresField,
		});
		return finishOutcome(
			null,
			`${judged.reason}; candidate worktrees were cleaned, their run records remain; re-run compete or build directly`,
		);
	}
	const pick = judged.result.winner;
	if (tiedIndices !== undefined && !tiedIndices.has(pick)) {
		const reason = `judge picked candidate ${pick}, which is not among the tied candidates (${[...tiedIndices].join(", ")})`;
		const recorded = await recordDecision(noWinner(reason), judgeRun.pendingGate);
		board?.recordVerdict({
			outcome: "no-winner",
			decision: recorded.artifact.id,
			packet: verdictPacket,
			...verdictScoresField,
		});
		return finishOutcome(null, `${reason}; the operator decides`);
	}
	const pickedWorktree = worktrees.find((worktree) => worktree.index === pick);
	const pickedRun = candidateRuns[pick - 1];
	const gateFailure = candidateGateFailure({
		pick,
		worktree: pickedWorktree,
		run: pickedRun,
		outsideRoots: outsideRootsByCandidate.get(pick) ?? [],
		root,
		protectedPaths,
	});
	if (gateFailure !== null || !pickedWorktree || pickedRun === undefined) {
		const detail = gateFailure?.judgeDetail ?? `judge picked failed or missing candidate ${pick}`;
		const needsDecision =
			gateFailure?.judgeNeedsDecision ?? `judge picked candidate ${pick}, whose builder failed; the operator decides`;
		const recorded = await recordDecision(noWinner(detail), judgeRun.pendingGate);
		board?.recordVerdict({
			outcome: "no-winner",
			decision: recorded.artifact.id,
			packet: verdictPacket,
			...verdictScoresField,
		});
		return finishOutcome(null, needsDecision);
	}
	if (scoreboard !== undefined) {
		const winnerEntry = scoreboard.entries.find((entry) => entry.candidate === pick);
		if (winnerEntry !== undefined) winnerEntry.winner = true;
	}
	const pickedScore = scoreEval?.scoresByCandidate.get(pick);
	const winnerRef = {
		index: pick,
		subject: { ...subjectRef(pickedRun.receipt), ...(pickedScore !== undefined ? { score: pickedScore } : {}) },
		branch: pickedWorktree.branch,
	};
	const winnerDecision = await recordDecision(
		{
			group,
			topology: "compete",
			cycle: 1,
			outcome: "winner",
			subjects: decisionSubjects,
			...funnelField,
			decider: subjectRef(judgeReceipt),
			correlation: competeCorrelation(candidateRuns, judgeReceipt),
			winner: winnerRef,
			detail:
				tieDetailPrefix !== undefined
					? `${tieDetailPrefix}judge resolved: ${verdictCitesDetail(judged.result.checks)}`
					: verdictCitesDetail(judged.result.checks),
		},
		judgeRun.pendingGate,
	);
	const verdictEntryId = board?.recordVerdict({
		outcome: "winner",
		winnerSlot: pick,
		decision: winnerDecision.artifact.id,
		packet: verdictPacket,
		...verdictScoresField,
	});
	return applyOrPreserveWinner({
		deps,
		autonomy,
		root,
		group,
		base,
		pick,
		pickedWorktree,
		winnerRef,
		winnerDecision,
		verdictEntryId,
		board,
		recordDecision,
		setWinner,
		finishOutcome,
	});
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
		lines.push(`- candidate ${entry.candidate} (${entry.runId}): ${entry.stat} · ref ${entry.ref}`);
		if (entry.diff.length > 0) {
			lines.push("```diff", entry.diff.trimEnd(), "```");
		}
	}
	return `\n\n${lines.join("\n")}`;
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
		const attempt = board.assignCandidate(worktree.index);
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
			ownership = markCompeteGroupWinnerPreserved(ownership, winnerAtFinalization.index);
			for (const worktree of worktrees) {
				if (worktree.index === winnerAtFinalization.index) continue;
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

function buildCompeteJudgeRequest(input: {
	base: DispatchRequest;
	compete: CompeteSettings;
	group: string;
	root: string;
	worktrees: ReadonlyArray<CandidateWorktree>;
	stats: ReadonlyArray<string>;
	candidateEvidence: Parameters<typeof buildCompeteJudgePacket>[1];
	candidateRuns: ReadonlyArray<CompletedRun>;
	subjects?: RunGateSubjectRef[];
	judgePacket: ReturnType<typeof buildCompeteJudgePacket>;
}): DispatchRequest {
	const { base, compete, group, root, worktrees, stats, candidateEvidence, candidateRuns, subjects, judgePacket } =
		input;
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
			subjects: subjects ?? candidateRuns.map((run) => subjectRef(run.receipt)),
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
	const outsideRootsByCandidate = new Map<number, string[]>();
	const stats = worktrees.map((worktree, index) => {
		const candidate = candidateRuns[index];
		const receipt = candidate?.receipt;
		const failed = receipt !== undefined && isPipelineStepFailure(receipt);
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
				}) ?? `pancode compete ${group} candidate ${worktree.index}`;
			const baseWriteRoots = base.writeRoots ?? base.intent?.writeRoots;
			const mergeRoots =
				baseWriteRoots !== undefined && baseWriteRoots.length > 0
					? baseWriteRoots.map((entry) => resolve(worktree.path, entry))
					: undefined;
			const committed = commitCandidateWork(worktree, commitMessage, recorded, mergeRoots);
			const left = leftUncommittedReport(committed.leftUncommitted);
			if (left !== undefined) candidate.leftUncommitted = left;
			if (committed.outsideRoots.length > 0) {
				outsideRootsByCandidate.set(worktree.index, committed.outsideRoots);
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
			runId: run.receipt.runId,
			ref: workspaceCheckpointRef("compete", `${group}:${worktree.index}`),
			stat: diff.stat,
			diff: diffText,
		});
	}
	return { stats, candidateEvidence, preservedDiffs, outsideRootsByCandidate };
}

/**
 * Best-of-N compete: N candidate builders run the same task in isolated
 * scratch git worktrees, each candidate's work is committed on its branch, a
 * read-only judge ranks them, and the winner is applied (yolo) or handed
 * to the operator (supervised: the winner's branch and worktree survive; the
 * apply_winner action routes through plan approval). Losers are always
 * cleaned, including on abort and on any thrown error.
 */
export async function runCompete(
	deps: RegisteredDispatchToolDeps,
	base: DispatchRequest,
	compete: CompeteSettings,
	autonomy: AutonomyLevel,
	timeoutMs: number | undefined,
	signal: AbortSignal | undefined,
	gateTelemetry: TelemetryContext | undefined,
	sessionId?: string | null,
): Promise<CompeteOutcome> {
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
	const board = await openContestBoard({
		ledgerId: sessionId ?? base.ownerSessionId ?? group,
		origin: `compete:${group}`,
		confirm: autonomy === "yolo" ? "policy" : "operator",
		...(compete.select !== undefined ? { select: "score" as const } : {}),
		isolation: configuredIsolation,
		candidateCount: compete.candidates,
		writes: base.intent?.writeRoots,
		title: base.task,
		brief: base.task,
		plan: base.plan?.hash,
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
	const requestStop = (next: CompeteStop): void => {
		if (stop === null) stop = next;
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
			// The owner manifest is the transaction's first group-specific mutation;
			// every branch and worktree created below is covered by finalization.
			ownership = claimCompeteGroup(requestedRoot, group);
			const root = ownership.root;
			const createCandidate = deps.competeWorktrees?.createCandidate ?? createCandidateWorktree;
			for (let index = 1; index <= compete.candidates; index += 1) {
				throwIfStopped();
				worktrees.push(await createCandidate(ownership, index, "HEAD"));
			}

			if (timeoutMs !== undefined) {
				timer = setTimeout(
					() =>
						requestStop({
							message: `compete dispatch timed out after ${timeoutMs}ms`,
							reason: { cause: "timeout", detail: `timed out after ${timeoutMs}ms` },
						}),
					timeoutMs,
				);
			}
			signal?.addEventListener("abort", onSignalAbort, { once: true });
			signalListenerInstalled = signal !== undefined;
			if (signal?.aborted) onSignalAbort();
			throwIfStopped();

			// Candidates run concurrently through the normal per-run admission path;
			// every admission promise is observed to settlement. The first rejection
			// aborts known siblings, and any sibling accepted later sees `stop` and is
			// aborted before it can escape the transaction.
			// Declared checks run in each candidate's own worktree at its own settlement, never across candidates (M10a).
			// They move after the plan pin, which reseals the checks admission resolved in the checkout.
			const candidateRequests = worktrees.map((worktree) => {
				const pinned = withResolvedPlanTaskPin(
					withRunRole(
						{
							...withCompeteCandidateRoute(base, compete.candidateRoutes, worktree.index),
							cwd: worktree.path,
							protectedArtifactRemap: { sourceRoot: root, workerRoot: worktree.path },
							gate: {
								role: "candidate",
								group,
								cycle: worktree.index,
								...(worktree.provenance ? { worktree: worktree.provenance } : {}),
							},
							competeStance: competeStanceFor(group, worktree.index),
							...(board !== null
								? {
										ledger: {
											id: board.ledgerId,
											collective: board.collective,
											task: board.task,
											member: board.seatForSlot(worktree.index),
											slot: worktree.index,
										},
									}
								: {}),
						},
						dispatchRoleFacts(deps),
					),
					compete.resolvedTasks?.find((task) => task.role === "candidate" && task.position === worktree.index),
				);
				const checks = pinned.resolvedVerification ?? [];
				return checks.length > 0 ? { ...pinned, ...candidateVerification(root, worktree, checks) } : pinned;
			});
			const admissionResults = await Promise.allSettled(
				worktrees.map((worktree, position) =>
					admitOwnedRun(candidateRequests[position] as DispatchRequest, `candidate ${worktree.index}`),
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
			const { stats, candidateEvidence, preservedDiffs, outsideRootsByCandidate } = captureCompeteCandidates({
				deps,
				base,
				group,
				root,
				worktrees,
				candidateRuns,
			});
			const judgePacket = buildCompeteJudgePacket(worktrees, candidateEvidence);
			let scoreboard: CompeteScoreboard | undefined;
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
			if (candidateRuns.every((run) => isPipelineStepFailure(run.receipt))) {
				const allFailedFunnel =
					compete.select !== undefined ? { produced: candidateRuns.length, verified: 0, tied: 0 } : undefined;
				if (compete.select !== undefined && allFailedFunnel !== undefined) {
					scoreboard = {
						check: compete.select.check,
						metric: compete.select.metric,
						direction: compete.select.direction,
						funnel: allFailedFunnel,
						entries: worktrees.flatMap((worktree, index) => {
							const run = candidateRuns[index];
							return run === undefined
								? []
								: [{ candidate: worktree.index, runId: run.receipt.runId, status: "out" as const, reason: "builder failed" }];
						}),
					};
				}
				const allFailed = await recordDecision({
					group,
					topology: "compete",
					cycle: 1,
					outcome: "no-winner",
					subjects: candidateRuns.map((run) => subjectRef(run.receipt)),
					...(allFailedFunnel !== undefined ? { funnel: allFailedFunnel } : {}),
					detail: "every candidate builder failed; nothing to judge",
				});
				board?.recordVerdict({
					outcome: "no-winner",
					decision: allFailed.artifact.id,
					packet: judgePacket.digest,
				});
				return finishOutcome(null, "every candidate builder failed; nothing to judge");
			}
			let scoreEval: CompeteScoreEvaluation | null = null;
			let judgeWorktrees = worktrees;
			let judgeStats = stats;
			let judgeEvidence = candidateEvidence;
			let activeJudgePacket = judgePacket;
			let tiedIndices: ReadonlySet<number> | undefined;
			let tieDetailPrefix: string | undefined;
			if (compete.select !== undefined) {
				scoreEval = await scoreCompeteCandidates({
					deps,
					select: compete.select,
					root,
					configuredIsolation,
					protectedPaths,
					worktrees,
					candidateRuns,
					outsideRootsByCandidate,
					signal,
					isStopped: () => stop !== null,
				});
				const stoppedScore = stoppedOutcome();
				if (stoppedScore !== null) return stoppedScore;
				if (scoreEval === null) throw new Error("compete score evaluation produced no result");
				scoreboard = scoreEval.scoreboard;
				const scoreVerdictPacket =
					scoreEval.verdictScores.length > 0
						? sha256Hex(JSON.stringify({ packet: judgePacket.digest, scores: scoreEval.verdictScores }))
						: judgePacket.digest;
				if (scoreEval.best.length === 0) {
					const detail = "no candidate survived gate and score measurement";
					const recorded = await recordDecision({
						group,
						topology: "compete",
						cycle: 1,
						outcome: "no-winner",
						subjects: scoreEval.subjects,
						funnel: scoreEval.funnel,
						detail,
					});
					board?.recordVerdict({
						outcome: "no-winner",
						decision: recorded.artifact.id,
						packet: scoreVerdictPacket,
						...(scoreEval.verdictScores.length > 0 ? { scores: scoreEval.verdictScores } : {}),
					});
					return finishOutcome(null, detail);
				}
				if (scoreEval.best.length === 1 && scoreEval.best[0] !== undefined) {
					const chosen = scoreEval.best[0];
					const pick = chosen.worktree.index;
					const winnerRef = {
						index: pick,
						subject: { ...subjectRef(chosen.run.receipt), score: chosen.score },
						branch: chosen.worktree.branch,
					};
					const winnerDecision = await recordDecision({
						group,
						topology: "compete",
						cycle: 1,
						outcome: "winner",
						subjects: scoreEval.subjects,
						funnel: scoreEval.funnel,
						winner: winnerRef,
						detail: `selected by score ${compete.select.check}.${compete.select.metric}=${chosen.score.value} (${compete.select.direction})`,
					});
					const verdictEntryId = board?.recordVerdict({
						outcome: "winner",
						winnerSlot: pick,
						decision: winnerDecision.artifact.id,
						packet: scoreVerdictPacket,
						scores: scoreEval.verdictScores,
					});
					return applyOrPreserveWinner({
						deps,
						autonomy,
						root,
						group,
						base,
						pick,
						pickedWorktree: chosen.worktree,
						winnerRef,
						winnerDecision,
						verdictEntryId,
						board,
						recordDecision,
						setWinner: (next) => {
							winner = next;
						},
						finishOutcome,
					});
				}
				// Exact tie: restrict the judge packet to the tied candidates so it breaks only the tie.
				const tiedPositions = scoreEval.best.map((item) => item.position);
				judgeWorktrees = tiedPositions.map((position) => worktrees[position] as CandidateWorktree);
				judgeStats = tiedPositions.map((position) => stats[position] ?? "unavailable");
				judgeEvidence = tiedPositions.map((position) => candidateEvidence[position] as (typeof candidateEvidence)[number]);
				activeJudgePacket = buildCompeteJudgePacket(judgeWorktrees, judgeEvidence);
				tiedIndices = new Set(scoreEval.best.map((item) => item.worktree.index));
				const tiedList = scoreEval.best.map((item) => item.worktree.index).join(", ");
				tieDetailPrefix = `tied on ${compete.select.check}.${compete.select.metric}=${scoreEval.bestValue} (candidates ${tiedList}); `;
			}
			const decisionSubjects = scoreEval?.subjects ?? candidateRuns.map((run) => subjectRef(run.receipt));
			return settleCompeteJudge({
				deps,
				autonomy,
				base,
				compete,
				group,
				root,
				worktrees,
				candidateRuns,
				outsideRootsByCandidate,
				protectedPaths,
				judgeWorktrees,
				judgeStats,
				judgeEvidence,
				activeJudgePacket,
				decisionSubjects,
				scoreEval,
				scoreboard,
				tiedIndices,
				tieDetailPrefix,
				board,
				runs,
				recordDecision,
				admitOwnedRun,
				throwIfStopped,
				stoppedOutcome,
				setWinner: (next) => {
					winner = next;
				},
				finishOutcome,
			});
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
	const winnerAtFinalization = currentWinner();
	if (ownership !== null)
		await releaseCompeteWorktrees(ownership, winnerAtFinalization, worktrees, deps, finalizationErrors);
	await board?.close(boardCloseOutcome, group);

	if (finalizationErrors.length > 0) {
		const unique = [...new Set(finalizationErrors)];
		const suffix = unique.map(competeErrorMessage).join("; ");
		if (primaryError !== null) {
			throw new Error(`${competeErrorMessage(primaryError)}; compete finalization also failed: ${suffix}`);
		}
		throw new Error(`compete finalization failed: ${suffix}`);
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
	const match = /^(?:pancode|pancode)\/compete\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/([1-9]\d*)$/.exec(branch);
	if (!match) {
		return {
			kind: "error",
			message: "dispatch: apply_winner.branch must be a pancode/compete/<group>/<n> branch",
		};
	}
	const group = match[1] ?? "";
	const winnerIndex = Number.parseInt(match[2] ?? "", 10);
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
	if (ownership.state !== "winner-preserved" || ownership.winnerIndex !== winnerIndex) {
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
	if (outcome.winner?.applied === true) {
		return {
			kind: "ok",
			output: `compete winner candidate ${outcome.winner.index} applied (branch ${outcome.winner.branch} merged); candidate states remain under refs/pancode/compete/ (list with git for-each-ref)${isolationNotice}${scoreboardNote}\n\n${body}`,
			details,
		};
	}
	if (outcome.winner !== null && outcome.needsDecision === undefined) {
		const lines = [
			`compete winner: candidate ${outcome.winner.index} (branch ${outcome.winner.branch}), preserved for confirmation at autonomy ${autonomy}`,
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
