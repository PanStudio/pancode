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
	recordSubmission,
	submissionCheckSummary,
	submissionGitFacts,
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
import { recordRunLanding } from "../domains/dispatch/run-directory-records.js";
import type { RunGateSubjectRef, RunGateSubjectScore, RunResult } from "../domains/dispatch/types.js";
import { workspaceCheckpointRef } from "../domains/dispatch/workspace-checkpoint.js";
import type { AutonomyLevel } from "../lib/autonomy/autonomy.js";
import { buildCompeteJudgePacket, renderCompeteJudgeTask } from "./compete-judge-task.js";
import {
	type CandidateWorktree,
	type CompeteGroupOwnership,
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
	recoverCleanupReadyCompeteGroups,
	registerCompeteGroupRun,
	removeCandidateWorktree,
	settleCompeteGroupRun,
} from "./compete-worktrees.js";
import type { ContestUnit } from "./contest-unit.js";
import { COMPETE_MAX_CANDIDATES } from "./dispatch-admission/settings.js";
import { isAdmissionCancellation, newGateGroupId, type RegisteredDispatchToolDeps } from "./dispatch-call.js";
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
import {
	type DispatchCompeteSettings,
	type DispatchEnvelopeSettings,
	type DispatchResultForm,
	type DispatchToolDeps,
	effectiveDispatchTimeoutMs,
	envelopeLimitsFor,
} from "./dispatch-types.js";
import type { ToolResult, ToolResultDetails } from "./tool-spec.js";
import {
	measureCommitInCleanCheckout,
	measureCommitsInTurn,
	verifyCommitInCleanCheckout,
} from "./verify/measure-commit.js";
import { formatGain, gainImproves, median, PAIRED_TRIALS, type PairedGain, pairedGain } from "./verify/paired-grade.js";
import { runResultPath } from "./worker-evidence.js";
import {
	leftUncommittedReport,
	protectedPathsChangedByWorktreeBranch,
	worktreeBranchDiff,
	worktreeBranchDiffStat,
} from "./worktree-branch-diff.js";
import { git, gitErrorOutput, gitFailureReason } from "./worktree-git.js";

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
		host: any("host"),
		independent: each.every((entry) => entry.independent),
	};
}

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
	/** Why a candidate's folder is still there, one line each. */
	foldersLeft?: string[];
	/** The round was canceled or timed out before it could pick. */
	stopped?: true;
	/** A contest's winner: its commit, and in a climb its measured gain over the round's start. */
	kept?: { commit: string; gain?: PairedGain };
	/** What a climb round measured of the changes that lost to the kept one; empty without any. */
	others?: string;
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
	start?: string,
): string | null {
	if (isPipelineStepFailure(run.receipt)) return "builder failed";
	// A contest's gates ran on the commit, which holds nothing outside the roots; compete's ran in the candidate's tree.
	if (outsideRoots.length > 0 && (scoreMode || (start === undefined && run.receipt.hostVerification !== undefined))) {
		const outside = formatOutsideRootsSummary(outsideRoots);
		return scoreMode
			? `changes outside write roots (${outside})`
			: `changes outside write roots (${outside}); host verification ran on the wider worktree and is stale`;
	}
	if (scoreMode && run.leftUncommitted !== undefined) {
		return `left uncommitted changes (${run.leftUncommitted.count}: ${formatPathSummary(run.leftUncommitted)})`;
	}
	const host = run.receipt.hostVerification;
	if (host !== undefined && host.status !== "verified") return `declared host checks did not pass (${host.status})`;
	const protectedChanges = protectedPathsChangedByWorktreeBranch(root, worktree.branch, protectedPaths, start);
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
		contest: ContestRound | undefined;
	},
	signal: AbortSignal,
	isStopped: () => boolean,
) {
	const { check, metric, direction, resolved } = select;
	const { root, baseline, contest } = gate;
	const improve = contest?.pick === "improve";
	const baselineTree = git(root, ["rev-parse", `${baseline}^{tree}`]);
	const records = worktrees.map((worktree, position) => {
		const run = candidateRuns[position];
		if (run === undefined) throw new Error(`missing settled run for candidate ${worktree.index}`);
		const candidateKey = competeCandidateTag(worktree.index, worktree.member);
		const outsideRoots = gate.outsideRoots.get(candidateKey) ?? [];
		const failure = candidateGateFailure(worktree, run, outsideRoots, root, gate.protectedPaths, true, contest?.start);
		const commit = gate.commits.get(candidateKey) ?? git(root, ["rev-parse", "--verify", `${worktree.branch}^{commit}`]);
		const unchanged = failure === null && git(root, ["rev-parse", `${commit}^{tree}`]) === baselineTree;
		const entry: CompeteScoreboard["entries"][number] = {
			candidate: worktree.index,
			...(worktree.member !== undefined ? { member: worktree.member } : {}),
			runId: run.receipt.runId,
			status: "out",
			reason: failure ?? (unchanged ? "candidate produced no changes relative to baseline" : "not measured"),
		};
		const subject: RunGateSubjectRef = subjectRef(run.receipt);
		return { position, worktree, commit, eligible: failure === null && !unchanged, entry, subject };
	});
	const eligible = records.filter((record) => record.eligible);
	const scored: Array<{ record: (typeof records)[number]; score: RunGateSubjectScore; gain?: PairedGain }> = [];
	const measure = {
		root,
		check: resolved,
		metric,
		baseline: contest?.tooling ?? baseline,
		settings: readLayeredSettings(root).settings,
		signal,
	};
	/** The round's start and `commits`, measured in turn; null when the round was stopped meanwhile. */
	const againstStart = async (commits: ReadonlyArray<string>) => {
		const [base, ...measured] = await measureCommitsInTurn({
			...measure,
			commits: [baseline, ...commits],
			trials: contest?.trials ?? PAIRED_TRIALS,
		});
		if (isStopped()) return null;
		if (base?.ok !== true)
			throw new Error(`the round's start commit could not be measured: ${base?.reason ?? "no result"}`);
		return { base: base.values, measured };
	};
	if (eligible.length > 0) {
		const inTurn = improve ? await againstStart(eligible.map((record) => record.commit)) : undefined;
		if (inTurn === null) return null;
		for (const [index, record] of eligible.entries()) {
			if (isStopped()) return null;
			const measured =
				inTurn?.measured[index] ??
				(await measureCommitInCleanCheckout({ ...measure, commit: record.commit }).then(
					(once) => (once.ok ? { ok: true as const, values: [once.value], receipt: once.receipt } : once),
					(error: unknown) => ({ ok: false as const, reason: competeErrorMessage(error) }),
				));
			if (isStopped()) return null;
			if (!measured.ok) {
				record.entry.reason = `measure failed: ${measured.reason}`;
				continue;
			}
			const score: RunGateSubjectScore = { check, metric, value: median(measured.values), receipt: measured.receipt };
			record.subject = { ...record.subject, score };
			const { reason: _reason, ...tag } = record.entry;
			record.entry = { ...tag, status: "scored", value: score.value, receipt: score.receipt };
			scored.push({
				record,
				score,
				...(inTurn !== undefined ? { gain: pairedGain(direction, inTurn.base, measured.values) } : {}),
			});
		}
	}
	const bestValue = scored.length === 0 ? null : Math[direction](...scored.map(({ score }) => score.value));
	// Coders are numbered at random, so between equal gains the first is a fair draw.
	let best = improve
		? scored
				.filter(({ gain }) => gain !== undefined && gainImproves(gain, contest?.minGain))
				.sort((left, right) => (right.gain?.median ?? 0) - (left.gain?.median ?? 0))
				.slice(0, 1)
		: scored.filter(({ score }) => score.value === bestValue);
	const lead = improve ? best[0] : undefined;
	if (lead !== undefined) {
		// The largest of several noisy gains owes part of itself to luck: a second, fresh comparison decides.
		const second = await againstStart([lead.record.commit]);
		if (second === null) return null;
		const again = second.measured[0];
		const gain = again?.ok === true ? pairedGain(direction, second.base, again.values) : undefined;
		if (gain !== undefined && gainImproves(gain, contest?.minGain)) lead.gain = gain;
		else {
			best = [];
			const found = gain !== undefined ? formatGain(gain) : again?.ok === false ? again.reason : "no result";
			lead.record.entry.reason = `not confirmed when measured again: ${found}`;
		}
	}
	for (const { record } of best) record.entry[best.length === 1 ? "winner" : "tied"] = true;
	const funnel = { produced: candidateRuns.length, verified: scored.length, tied: best.length > 1 ? best.length : 0 };
	return {
		select,
		subjects: records.map((r) => r.subject),
		verdictScores: scored.map(({ record: { worktree }, score }) => ({
			slot: worktree.index,
			...(worktree.member !== undefined ? { member: worktree.member } : {}),
			...score,
		})),
		bestValue,
		bestPositions: best.map(({ record }) => record.position),
		gains: new Map(scored.flatMap(({ record, gain }) => (gain === undefined ? [] : [[record.position, gain] as const]))),
		scoreboard: { check, metric, direction, funnel, entries: records.map((r) => r.entry) },
	};
}

/** What a climb round measured of the candidates it did not keep, one clause each. */
function formatGains(scoreEval: NonNullable<Awaited<ReturnType<typeof scoreCompeteCandidates>>>): string {
	const rank = ({ entry, gain }: { entry: { reason?: string }; gain: PairedGain | undefined }): number =>
		gain === undefined ? 2 : entry.reason === undefined ? 0 : 1;
	return (
		scoreEval.scoreboard.entries
			.map((entry, position) => ({ entry, gain: scoreEval.gains.get(position) }))
			.filter(({ entry }) => entry.winner !== true)
			// The ledger holds these gains nowhere else, so they stand before the first reason, which may quote what a check
			// printed at any length: the round's entry cuts this text at its end, and `readGains` stops at a reason.
			.sort((left, right) => rank(left) - rank(right))
			.map(({ entry: { candidate, reason }, gain }) =>
				gain === undefined
					? `candidate ${candidate} out: ${reason ?? "ineligible"}`
					: `candidate ${candidate} ${formatGain(gain)}${reason !== undefined ? `, ${reason}` : ""}`,
			)
			.join("; ")
	);
}

/** The gains a round's text starts with, by candidate, and whether a second measurement did not confirm them. */
export function readGains(text: string): Map<number, { gain: PairedGain; unconfirmed: boolean }> {
	const clause = /(?:kept |; )?candidate (\d) ([+-][\d.]+)% \(95% ([+-][\d.]+)% to ([+-][\d.]+)%\)(, not confirmed)?/guy;
	return new Map(
		[...text.matchAll(clause)].map(([, candidate, median, low, high, unconfirmed]) => [
			Number(candidate),
			{
				gain: { median: Number(median) / 100, low: Number(low) / 100, high: Number(high) / 100 },
				unconfirmed: unconfirmed !== undefined,
			},
		]),
	);
}

function formatPathSummary({ count, paths }: NonNullable<ReturnType<typeof leftUncommittedReport>>): string {
	return `${paths.join(", ")}${count > paths.length ? `, +${count - paths.length} more` : ""}`;
}

function formatOutsideRootsSummary(paths: ReadonlyArray<string>): string {
	const report = leftUncommittedReport(paths);
	return report === undefined ? "" : `${report.count} (${formatPathSummary(report)})`;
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
	judgePacket: ReturnType<typeof buildCompeteJudgePacket>,
) {
	const judgedPositions = scoreEval !== null ? scoreEval.bestPositions : worktrees.map((_, p) => p);
	const judged = judgedPositions.map((p) => worktrees[p] as CandidateWorktree);
	// Re-index judged candidates 1..K so `gate.subjects` lists only the candidates the judge actually ranks
	// and `gateVerdictContract`'s `1..subjects.length` winner range matches the packet ordinals.
	const judgeWorktrees = judged.map((worktree, idx) => ({ ...worktree, index: idx + 1 }));
	const judgeEvidence = judgedPositions.map((p) => candidateEvidence[p] as (typeof candidateEvidence)[number]);
	const judgeSubjects = judgedPositions.map((p) => decisionSubjects[p] as RunGateSubjectRef);
	const activeJudgePacket = scoreEval === null ? judgePacket : buildCompeteJudgePacket(judgeWorktrees, judgeEvidence);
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
			host: run.receipt.host?.id ?? "local",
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

/**
 * What a contest changes in a round: the commit it starts from, how it is judged and where it is recorded. A contest
 * round lands nothing in the operator's checkout and keeps no worktree, whatever the autonomy level.
 */
export interface ContestRound {
	/** The contest's ledger, which the round's collective opens on. */
	id: string;
	/** The round's compete group, chosen by the contest so it can find the round's runs again. */
	group: string;
	/** Commit every coder starts from. */
	start: string;
	/** Commit whose check, test and configuration files every gate and score runs with. */
	tooling: string;
	/** Files no change may touch, beside the ones the session protects. */
	protectedPaths: ReadonlyArray<string>;
	/** `improve` is a score that must beat `start` in paired trials; `vote` and `none` end the round unjudged. */
	pick: "judge" | "score" | "improve" | "vote" | "none";
	/** What one candidate does without: its own copy loses it, or it is not offered that skill. */
	without?: (Pick<ContestUnit, "skill" | "removeFrom"> & { candidate: number }) | undefined;
	/** What earlier rounds tried, which ends each coder's task. */
	record?: string | undefined;
	/** What `improve` asks of a gain, when it is not the usual. */
	trials?: number | undefined;
	minGain?: number | undefined;
	/** Fires once no new coder may start; one already running finishes. */
	admission: AbortSignal;
	/** A coder that could not start, such as one whose connection is cooling down; the round goes on with the others. */
	onRefused: (candidate: string, reason: string) => void;
	onSettled: () => void;
}

/** One compete round: the task, who builds it, and the bounds it runs under. */
export interface CompeteInput {
	deps: RegisteredDispatchToolDeps;
	base: DispatchRequest;
	compete: DispatchCompeteSettings;
	autonomy: AutonomyLevel;
	timeoutMs?: number | undefined;
	signal?: AbortSignal | undefined;
	gateTelemetry?: TelemetryContext | undefined;
	sessionId?: string | null | undefined;
	envelope?: DispatchEnvelopeSettings | undefined;
	deadlineAt?: number | undefined;
	/** Absent for dispatch's own compete, which starts from HEAD and may merge its winner. */
	contest?: ContestRound | undefined;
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
	const message = err instanceof Error ? err.message : String(err);
	// A failed git command's message opens with the command, which alone can fill what a contest keeps of it.
	return gitErrorOutput(err, "stderr").trim() === ""
		? message
		: `${gitFailureReason(err, message)} (${message.split("\n", 1)[0]})`;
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
	finalizationErrors: unknown[],
): Promise<string[]> {
	const left: Array<string | null> = [];
	if (winnerAtFinalization !== null && !winnerAtFinalization.applied) {
		try {
			ownership = markCompeteGroupWinnerPreserved(ownership, winnerAtFinalization.index, winnerAtFinalization.member);
			for (const worktree of worktrees) {
				if (worktree.index === winnerAtFinalization.index && worktree.member === winnerAtFinalization.member) continue;
				try {
					left.push(await removeCandidateWorktree(ownership, worktree, true));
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
			left.push(await cleanupCompeteGroup(ownership));
		} catch (err) {
			finalizationErrors.push(err);
		}
	}
	return left.filter((why) => why !== null);
}

interface CompeteJudgeDecisionRef {
	receipt: RunResult;
	pending?: PendingGateDecisionHandle;
	subjects?: ReadonlyArray<RunGateSubjectRef>;
}

function buildCompeteCandidateRequests(input: {
	deps: RegisteredDispatchToolDeps;
	base: DispatchRequest;
	compete: DispatchCompeteSettings;
	group: string;
	root: string;
	baseline: string;
	teamSize: number;
	board: ContestBoard | null;
	worktrees: ReadonlyArray<CandidateWorktree>;
	contest: ContestRound | undefined;
}): DispatchRequest[] {
	const { deps, base, compete, group, root, baseline, teamSize, board, worktrees, contest } = input;
	const teamTask = renderCompeteTeamMemberTask(base.task, teamSize);
	const candidateTask = contest?.record === undefined ? teamTask : `${teamTask}\n\n${contest.record}`;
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
						...(contest?.pick === "vote" ? { blind: true as const } : {}),
						...(worktree.provenance ? { worktree: worktree.provenance } : {}),
					},
					// Coders that are compared get the same words; a stance of its own would count as a difference.
					...(contest?.pick === "none" ? {} : { competeStance: competeStanceFor(group, worktree.index) }),
					...(contest?.without?.skill !== undefined && contest.without.candidate === worktree.index
						? { withoutSkill: contest.without.skill }
						: {}),
					...competeMemberLedger(board, worktree),
				},
				dispatchRoleFacts(deps),
			),
			compete.resolvedTasks?.find((task) => task.role === "candidate" && task.position === position + 1),
		);
		if (contest !== undefined) {
			// A contest judges the commit in a clean checkout, never the tree its coder worked in.
			const { resolvedVerification: _gates, ...coder } = pinned;
			return coder;
		}
		const checks = pinned.resolvedVerification ?? [];
		return checks.length > 0 ? { ...pinned, ...candidateVerification(root, worktree, checks) } : pinned;
	});
}

function buildCompeteJudgeRequest(input: {
	base: DispatchRequest;
	compete: DispatchCompeteSettings;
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
		...(base.turnConstraints === undefined ? {} : { turnConstraints: base.turnConstraints }),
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
		...(compete.judge?.route !== undefined ? { route: compete.judge.route } : {}),
		...(compete.judge?.host !== undefined ? { host: compete.judge.host } : {}),
		...(compete.judge?.hosts !== undefined ? { hosts: [...compete.judge.hosts] } : {}),
		...(base.plan !== undefined ? { plan: base.plan } : {}),
		...(base.parentToolCallId !== undefined ? { parentToolCallId: base.parentToolCallId } : {}),
		...(base.rootRequestOrigin !== undefined ? { rootRequestOrigin: base.rootRequestOrigin } : {}),
		...(base.decisionRefs !== undefined ? { decisionRefs: base.decisionRefs } : {}),
		...(base.reservation !== undefined
			? { reservation: { ownerId: base.reservation.ownerId, memberId: base.reservation.memberId } }
			: {}),
	};
}

async function captureCompeteCandidates(input: {
	deps: RegisteredDispatchToolDeps;
	base: DispatchRequest;
	group: string;
	root: string;
	worktrees: ReadonlyArray<CandidateWorktree>;
	candidateRuns: ReadonlyArray<CompletedRun>;
	contest: ContestRound | undefined;
	signal: AbortSignal;
}) {
	const { deps, base, group, root, worktrees, candidateRuns, contest, signal } = input;
	const gates = contest === undefined ? [] : (base.resolvedVerification ?? []);
	const outsideRootsByCandidate = new Map<string, string[]>();
	const commitsByCandidate = new Map<string, string>();
	const stats: string[] = [];
	// One candidate at a time: the commits write worktrees of one repository.
	for (const [index, worktree] of worktrees.entries()) {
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
			const baseWriteRoots = base.intent?.writeRoots;
			const mergeRoots =
				baseWriteRoots !== undefined && baseWriteRoots.length > 0
					? baseWriteRoots.map((entry) => resolve(worktree.path, entry))
					: undefined;
			const candidateAgentId =
				candidate.receipt.executionRole === "builder" || candidate.receipt.executionRole === "recovery"
					? candidate.receipt.agentId
					: undefined;
			const committed = await commitCandidateWork(worktree, commitMessage, recorded, mergeRoots, candidateAgentId);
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
		const commit = commitsByCandidate.get(candidateTag);
		if (contest !== undefined && candidate !== undefined && commit !== undefined && !failed && gates.length > 0) {
			const hostVerification = await verifyCommitInCleanCheckout({
				root,
				commit,
				baseline: contest.tooling,
				checks: gates,
				settings: readLayeredSettings(root).settings,
				runId: `${candidate.receipt.runId}-gate-${commit.slice(0, 12)}`,
				signal,
			});
			candidate.receipt = { ...candidate.receipt, ...(hostVerification !== undefined ? { hostVerification } : {}) };
		}
		const diffStat = worktreeBranchDiffStat(root, worktree.branch, contest?.start);
		stats.push(failed ? `builder failed (${diffStat}${outsideNote})` : `${diffStat}${outsideNote}`);
	}
	const candidateEvidence = candidateRuns.map((run, index) => {
		const worktree = worktrees[index];
		return {
			receipt: run.receipt,
			resultPath: runResultPath(run.receipt),
			diff: worktree === undefined ? null : worktreeBranchDiff(root, worktree.branch, contest?.start),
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

/** What one round holds while it runs; finalization reads it however the round ended. */
interface CompeteRound {
	readonly group: string;
	readonly board: ContestBoard | null;
	readonly worktrees: CandidateWorktree[];
	readonly candidateRuns: CompletedRun[];
	/** Every settled run of the round, the judge's included. */
	readonly runs: CompletedRun[];
	readonly decisions: CompeteOutcome["decisions"];
	winner: CompeteOutcome["winner"];
	isolation: ContestIsolation;
	boardOutcome: "succeeded" | "failed" | "canceled" | "partial";
	stop: CompeteStop | null;
}

/**
 * A stopped phase still has terminal receipts worth reporting. Keep the ordinary error result and no winner, without
 * discarding those identities through the generic exception path after the settlement barrier.
 */
function stoppedOutcome(round: CompeteRound): CompeteOutcome | null {
	if (round.stop === null) return null;
	round.boardOutcome = "canceled";
	return {
		stopped: true,
		runs: round.runs,
		decisions: round.decisions,
		group: round.group,
		winner: null,
		isolation: round.isolation,
		board: round.board?.renderBoard(round.isolation) ?? null,
		needsDecision: round.stop.message,
	};
}

/**
 * Record each candidate's commit in a contest round, with whether it may be kept: what a vote names after the round's
 * worktrees are gone. The commit stays reachable through the recovery ref its worktree's removal pins.
 */
async function recordRoundSubmissions(
	board: ContestBoard,
	round: CompeteRound,
	captured: Awaited<ReturnType<typeof captureCompeteCandidates>>,
	place: { root: string; baseline: string; protectedPaths: ReadonlyArray<string>; contest: ContestRound },
): Promise<void> {
	const { root, baseline, protectedPaths, contest } = place;
	const attempts = board.ledger.collective(board.collective)?.attempts ?? [];
	for (const [position, worktree] of round.worktrees.entries()) {
		const run = round.candidateRuns[position];
		const commit = captured.commitsByCandidate.get(competeCandidateTag(worktree.index));
		const end = attempts.find((attempt) => attempt.run === run?.receipt.runId)?.end;
		if (run === undefined || commit === undefined || end === undefined) continue;
		const facts = await submissionGitFacts(root, baseline, commit);
		if (facts === null) continue;
		const failure = candidateGateFailure(worktree, run, [], root, protectedPaths, false, contest.start);
		const host = run.receipt.hostVerification;
		const summary = submissionCheckSummary(host);
		// A climb's record names a gate to later coders, so only one that failed: not each declared one, and none for a
		// change ruled out for another reason.
		const gates =
			contest.pick === "improve"
				? host?.checks
						.filter((each) => each.exitCode !== 0)
						.map((each) => each.check)
						.join(",")
						.slice(0, 128)
				: summary?.id;
		const check = failure === null ? summary : { id: gates || "candidate", status: "failed" as const };
		recordSubmission(
			{ ledger: board.ledger, collective: board.collective, member: board.seatForSlot(worktree.index) },
			{
				...facts,
				commit,
				base: baseline,
				run: run.receipt.runId,
				end: end.entry,
				...(check !== undefined ? { check } : {}),
			},
		);
	}
}

/** Pick a winner from the settled, committed candidates by score or by the judge, and land it when autonomy allows. */
async function pickCompeteWinner(
	input: CompeteInput,
	round: CompeteRound,
	captured: Awaited<ReturnType<typeof captureCompeteCandidates>>,
	stages: {
		recordDecision: (
			draft: GateDecisionDraft,
			pending?: PendingGateDecisionHandle,
		) => Promise<CompeteOutcome["decisions"][number]>;
		runJudge: (request: DispatchRequest) => Promise<CompletedRun>;
		stopSignal: AbortSignal;
		root: string;
		baseline: string;
		protectedPaths: ReadonlyArray<string>;
	},
): Promise<CompeteOutcome> {
	const { base, compete, contest } = input;
	const { group, board, worktrees, candidateRuns } = round;
	const { root, baseline, protectedPaths } = stages;
	const { stats, candidateEvidence, preservedDiffs, outsideRootsByCandidate, commitsByCandidate } = captured;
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
					{ root, baseline, protectedPaths, outsideRoots: outsideRootsByCandidate, commits: commitsByCandidate, contest },
					stages.stopSignal,
					() => round.stop !== null,
				)
			: null;
	const stoppedScore = stoppedOutcome(round);
	if (stoppedScore !== null) return stoppedScore;
	const scoreboard = scoreEval?.scoreboard;
	const finishOutcome = (nextWinner: CompeteOutcome["winner"], needsDecision?: string): CompeteOutcome => {
		round.boardOutcome = nextWinner !== null ? "succeeded" : "failed";
		return {
			runs: round.runs,
			decisions: round.decisions,
			group,
			winner: nextWinner,
			isolation: round.isolation,
			board: board?.renderBoard(round.isolation) ?? null,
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
		const recorded = await stages.recordDecision(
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
		round.winner = { ...identity, applied: false };
		if (contest !== undefined) {
			const gain = scoreEval?.gains.get(worktrees.indexOf(pickedWorktree));
			const commit = commitsByCandidate.get(competeCandidateTag(pick, member)) ?? git(root, ["rev-parse", branch]);
			return {
				...finishOutcome(round.winner),
				kept: { commit, ...(gain !== undefined ? { gain } : {}) },
				...(contest.pick === "improve" && scoreEval !== null ? { others: formatGains(scoreEval) } : {}),
			};
		}
		if (input.autonomy !== "yolo") return finishOutcome(round.winner);
		const winnerRun = candidateRuns[worktrees.indexOf(pickedWorktree)];
		const winnerAgentId =
			winnerRun !== undefined &&
			winnerRun.readOnly !== true &&
			(winnerRun.receipt.executionRole === "builder" || winnerRun.receipt.executionRole === "recovery")
				? winnerRun.receipt.agentId
				: undefined;
		const merge = mergeWinnerBranch(root, branch, winnerAgentId);
		if (!merge.ok)
			return finishOutcome(
				round.winner,
				`winner candidate ${competeCandidateTag(pick, member)} merge was refused (${merge.reason}); its branch ${branch} is preserved`,
			);
		recordRunLanding(subject.runId, merge.landing);
		try {
			await stages.recordDecision({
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
		round.winner = { ...identity, applied: true };
		return finishOutcome(round.winner);
	};
	const noWinner = async (detail: string) => {
		await recordVerdictDecision("no-winner", detail, judgePacket.digest);
		return finishOutcome(null, detail);
	};
	if (candidateRuns.every((run) => isPipelineStepFailure(run.receipt)))
		return noWinner(
			contest === undefined ? "every candidate builder failed; nothing to judge" : "no coder finished a change",
		);
	if (contest?.pick === "vote" || contest?.pick === "none") {
		const unjudged = finishOutcome(null);
		round.boardOutcome = "succeeded";
		return unjudged;
	}
	if (scoreEval !== null) {
		if (scoreEval.bestPositions.length === 0)
			return noWinner(
				contest?.pick === "improve" ? formatGains(scoreEval) : "no candidate survived gate and score measurement",
			);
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
		competeJudgeTieInputs(scoreEval, worktrees, candidateEvidence, decisionSubjects, judgePacket);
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
	const judgeRun = await stages.runJudge(judgeRequest);
	const stoppedJudge = stoppedOutcome(round);
	if (stoppedJudge !== null) return stoppedJudge;
	const judgeReceipt = judgeRun.receipt;
	const judgeRef = {
		receipt: judgeReceipt,
		subjects: judgeSubjects,
		...(judgeRun.pendingGate ? { pending: judgeRun.pendingGate } : {}),
	};
	const judgeFail = async (detail: string, needsDecision: string, outcome: "no-winner" | "exhausted" = "no-winner") => {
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
		contest?.start,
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
}

/**
 * Best-of-N compete: N candidate builders run the same task in isolated
 * scratch git worktrees, each candidate's work is committed on its branch, a
 * read-only judge ranks them, and the winner is applied (yolo) or handed
 * to the operator (supervised: the winner's branch and worktree survive; the
 * apply_winner action routes through plan approval). Losers are always
 * cleaned, including on abort and on any thrown error.
 */
export async function runCompete(input: CompeteInput): Promise<CompeteOutcome> {
	const { deps, base, compete, autonomy, timeoutMs, signal, gateTelemetry, sessionId, envelope, deadlineAt, contest } =
		input;
	const startedAtMs = Date.now();
	const effectiveTimeoutMs = effectiveDispatchTimeoutMs(timeoutMs, envelope);
	const timeoutStop: CompeteStop = {
		message: `compete dispatch timed out after ${effectiveTimeoutMs ?? 0}ms`,
		reason: { cause: "timeout", detail: `timed out after ${effectiveTimeoutMs ?? 0}ms` },
	};
	const requestedRoot = base.cwd !== undefined && base.cwd.length > 0 ? base.cwd : process.cwd();
	if (!isGitRepository(requestedRoot)) {
		throw new Error(`compete requires a git repository at ${requestedRoot}; scratch worktrees isolate the candidates`);
	}
	const protectedPaths = [
		...(deps.dispatch.protectedArtifactState?.().artifacts.map((artifact) => artifact.path) ?? []),
		...(contest?.protectedPaths ?? []),
	];
	// Startup recovery intentionally sweeps only groups that another lifecycle
	// durably marked cleanup-ready after all of its workers settled. Active groups
	// (one may hold a judged winner recorded under another root), preserved and
	// malformed crash leftovers remain untouched; boot recovery sweeps the rest.
	await recoverCleanupReadyCompeteGroups(requestedRoot, { preserveAllActive: true });
	const group = contest?.group ?? newGateGroupId("compete");
	// G1: open a slot-audience `competitors` collective so candidate entries are
	// isolated per seat and attempt previews are stripped. The judge receives no
	// ledger binding and sees only the blinded evidence packet (D7). Isolation is
	// recorded honestly as `unenforced` whenever the OS sandbox is off (D15).
	const configuredIsolation: ContestIsolation = deps.getSandboxIsolation?.() ?? "unenforced";
	const teamSize = compete.team ?? 1;
	const contestLimits = envelopeLimitsFor(envelope, startedAtMs);
	const board = await openContestBoard({
		ledgerId: contest?.id ?? sessionId ?? base.ownerSessionId ?? group,
		collectiveRoot: group,
		teamSize,
		origin: `compete:${group}`,
		confirm: autonomy === "yolo" || contest !== undefined ? "policy" : "operator",
		...(compete.select !== undefined ? { select: "score" as const } : {}),
		isolation: configuredIsolation,
		candidateCount: compete.candidates,
		...(contestLimits !== undefined ? { limits: contestLimits } : {}),
		writes: base.intent?.writeRoots,
		title: base.task,
		brief: base.task,
		plan: base.plan?.hash,
	});
	if (contest !== undefined && board === null) throw new Error(`contest ${contest.id}: its ledger takes no more rounds`);
	const round: CompeteRound = {
		group,
		board,
		worktrees: [],
		candidateRuns: [],
		runs: [],
		decisions: [],
		winner: null,
		isolation: configuredIsolation,
		boardOutcome: "failed",
		stop: null,
	};
	const { worktrees } = round;
	let ownership: CompeteGroupOwnership | null = null;
	const recordDecision = async (draft: GateDecisionDraft, pending?: PendingGateDecisionHandle) => {
		const decision = pending
			? await finalizePendingGateDecision(pending, draft)
			: await materializePendingGateDecision(
					stagePendingGateDecision(draft, {
						...(gateTelemetry === undefined ? {} : { telemetry: gateTelemetry }),
						resourceRoot: ownership?.root ?? requestedRoot,
					}),
				);
		round.decisions.push(decision);
		return decision;
	};
	const ownedRuns: OwnedCompeteRun[] = [];
	const abortErrors: unknown[] = [];
	let primaryError: unknown = null;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let signalListenerInstalled = false;

	const abortOwnedRun = (run: OwnedCompeteRun): void => {
		if (run.settled || run.abortRequested || round.stop === null) return;
		run.abortRequested = true;
		try {
			deps.dispatch.abort(run.runId, round.stop.reason);
		} catch (err) {
			abortErrors.push(err);
		}
	};
	const stopController = new AbortController();
	const requestStop = (next: CompeteStop): void => {
		round.stop ??= next;
		if (!stopController.signal.aborted) stopController.abort(next.message);
		for (const run of ownedRuns) abortOwnedRun(run);
	};
	const onSignalAbort = (): void => requestStop({ message: "compete dispatch aborted" });
	const throwIfStopped = (): void => {
		if (round.stop !== null) throw new Error(round.stop.message);
	};
	const refusals: unknown[] = [];
	/** Null when a contest goes on without this coder: it closed admission first, or the coder could not start. */
	const admitOwnedRun = async (request: DispatchRequest, label: string): Promise<OwnedCompeteRun | null> => {
		// The judge of a round already paid for still runs past the cost cap; only new coders do not.
		const coderAdmission = request.gate?.role === "candidate" ? contest?.admission : undefined;
		try {
			const handle = await deps.dispatch.dispatch(
				request,
				{
					onAdmitted(admission) {
						if (ownership === null) throw new Error(`compete ${group} has no active ownership claim`);
						registerCompeteGroupRun(ownership, admission);
					},
				},
				contest === undefined
					? undefined
					: {
							signal:
								coderAdmission === undefined ? stopController.signal : AbortSignal.any([stopController.signal, coderAdmission]),
							...(deadlineAt !== undefined ? { deadlineAt } : {}),
						},
			);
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
					contest?.onSettled();
				}
			})();
			// A concurrent admission can fail before this settlement is awaited.
			// Attach a sink immediately while preserving the original promise for
			// the transaction's mandatory all-settled barrier.
			owned.settlement.catch(() => {});
			if (round.stop !== null) abortOwnedRun(owned);
			return owned;
		} catch (err) {
			if (contest !== undefined && coderAdmission !== undefined && round.stop === null) {
				if (!coderAdmission.aborted || !isAdmissionCancellation(err)) {
					refusals.push(err);
					contest.onRefused(label, competeErrorMessage(err));
				}
				return null;
			}
			requestStop({ message: `${label} admission failed: ${competeErrorMessage(err)}` });
			throw err;
		}
	};

	let outcome: CompeteOutcome | null = null;
	try {
		outcome = await (async (): Promise<CompeteOutcome> => {
			if (deadlineAt !== undefined) {
				timer = setTimeout(() => requestStop(timeoutStop), Math.max(0, deadlineAt - Date.now()));
			}
			signal?.addEventListener("abort", onSignalAbort, { once: true });
			signalListenerInstalled = signal !== undefined;
			if (signal?.aborted) onSignalAbort();
			throwIfStopped();

			// The owner manifest is the transaction's first group-specific mutation;
			// every branch and worktree created below is covered by finalization.
			ownership = claimCompeteGroup(requestedRoot, group);
			const root = ownership.root;
			const baseline = git(root, ["rev-parse", "--verify", `${contest?.start ?? "HEAD"}^{commit}`]);
			const members: ReadonlyArray<number | undefined> =
				teamSize > 1 ? Array.from({ length: teamSize }, (_, i) => i + 1) : [undefined];
			for (let index = 1; index <= compete.candidates; index += 1) {
				for (const member of members) {
					throwIfStopped();
					const worktree = createCandidateWorktree(ownership, index, baseline, member);
					worktrees.push(worktree);
					if (contest?.without?.candidate === index) contest.without.removeFrom?.(worktree.path);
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
				contest,
			});
			const admissionResults = await Promise.allSettled(
				worktrees.map((worktree, position) =>
					admitOwnedRun(
						candidateRequests[position] as DispatchRequest,
						`candidate ${competeCandidateTag(worktree.index, worktree.member)}`,
					),
				),
			);
			const admissionFailure = (reasons: ReadonlyArray<unknown>): string =>
				`compete candidate admission failed: ${reasons.map(competeErrorMessage).join("; ")}`;
			const admissionFailures = rejectedReasons(admissionResults);
			if (admissionFailures.length > 0) {
				const admissionMessage = admissionFailure(admissionFailures);
				requestStop({ message: admissionMessage });
				// All admission promises have now settled, including late accepts. Wait
				// for every accepted run before finalization removes any path.
				await Promise.allSettled(ownedRuns.map((run) => run.settlement));
				throw new Error(admissionMessage);
			}
			const admitted = admissionResults.map((result) => {
				if (result.status !== "fulfilled") throw new Error("compete candidate admission produced no handle");
				return result.value;
			});
			worktrees.splice(0, worktrees.length, ...worktrees.filter((_, position) => admitted[position] !== null));
			const candidateOwned = admitted.filter((run) => run !== null);
			round.candidateRuns.push(...(await settledCompletedRuns(candidateOwned, "candidate settlement")));
			const { candidateRuns } = round;
			round.runs.push(...candidateRuns);
			recordCandidateBoardSettlement(board, worktrees, candidateRuns);
			// With nothing built and a coder that never started, this is an outage: the contest stops and plays the round again.
			if (refusals.length > 0 && candidateRuns.every((run) => isPipelineStepFailure(run.receipt)))
				throw new Error(admissionFailure(refusals));
			const observedIsolation = contestIsolationOf(candidateRuns.map((run) => ({ sandbox: run.receipt.safety?.sandbox })));
			round.isolation = deps.getSandboxIsolation
				? configuredIsolation === "enforced" && observedIsolation === "enforced"
					? "enforced"
					: "unenforced"
				: observedIsolation;
			// A coder's own time limit is the contest's: one that ran into it was cut off with the round, it did not fail.
			if (contest !== undefined && deadlineAt !== undefined && Date.now() >= deadlineAt) requestStop(timeoutStop);
			const stoppedCandidates = stoppedOutcome(round);
			if (stoppedCandidates !== null) return stoppedCandidates;
			const captured = await captureCompeteCandidates({
				deps,
				base,
				group,
				root,
				worktrees,
				candidateRuns,
				contest,
				signal: stopController.signal,
			});
			if (contest !== undefined && board !== null) {
				await recordRoundSubmissions(board, round, captured, { root, baseline, protectedPaths, contest });
			}
			return pickCompeteWinner(input, round, captured, {
				recordDecision,
				runJudge: async (request) => {
					throwIfStopped();
					const judgeTask = compete.resolvedTasks?.find((task) => task.role === "judge");
					const judgeOwned = await admitOwnedRun(withResolvedPlanTaskPin(request, judgeTask, { pinTask: false }), "judge");
					if (judgeOwned === null) throw new Error("judge produced no handle");
					const judgeRun = (await settledCompletedRuns([judgeOwned], "judge settlement"))[0];
					if (judgeRun === undefined) throw new Error("judge produced no completed run");
					round.runs.push(judgeRun);
					return judgeRun;
				},
				stopSignal: stopController.signal,
				root,
				baseline,
				protectedPaths,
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
	const foldersLeft =
		ownership === null
			? []
			: await releaseCompeteWorktrees(
					ownership,
					contest === undefined ? round.winner : null,
					worktrees,
					finalizationErrors,
				);
	await board?.close(round.boardOutcome, group).catch((err) => {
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
	return { ...outcome, foldersLeft };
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
	protectedPaths: ReadonlyArray<string>,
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
	// Active groups stay, as in runCompete: the group this call applies may be one.
	await recoverCleanupReadyCompeteGroups(root, { preserveAllActive: true });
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
	const protectedChanges = protectedPathsChangedByWorktreeBranch(root, branch, protectedPaths);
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
				{
					...(gateTelemetry === undefined ? {} : { telemetry: gateTelemetry }),
					resourceRoot: ownership.root,
				},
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
	const merge = mergeWinnerBranch(root, branch);
	if (!merge.ok) {
		return {
			kind: "error",
			message: `dispatch: merge of winner branch ${branch} was refused: ${merge.reason}; the branch is preserved`,
			...(confirmation !== null
				? { details: { confirmationPath: confirmation.path, confirmationId: confirmation.artifact.id } }
				: {}),
		};
	}
	recordRunLanding(winnerRef.subject.runId, merge.landing);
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
	let left: string | null;
	try {
		left = await cleanupCompeteGroup(markCompeteGroupCleanupReady(ownership));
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
		output: `winner ${branch} merged into the current branch; compete group ${group} scratch cleaned up; candidate states remain under refs/pancode/compete/ (list with git for-each-ref)${left !== null ? `\n${left}` : ""}`,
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
	const scoreboardNote = [
		...(outcome.scoreboard !== undefined ? [formatScoreboard(outcome.scoreboard)] : []),
		...(outcome.foldersLeft ?? []),
	]
		.map((note) => `\n${note}`)
		.join("");
	const winnerLabel = (w: NonNullable<CompeteOutcome["winner"]>): string =>
		`candidate ${competeCandidateTag(w.index, w.member)}${w.member !== undefined ? ` (team ${w.index}, member ${w.member})` : ""}`;
	if (outcome.winner?.applied === true) {
		return {
			kind: "ok",
			output: `compete winner ${winnerLabel(outcome.winner)} applied (branch ${outcome.winner.branch} merged); candidate states remain under refs/pancode/compete/ (list with git for-each-ref)${isolationNotice}${scoreboardNote}\n\n${body}`,
			details,
		};
	}
	if (outcome.winner !== null && outcome.needsDecision === undefined) {
		return {
			kind: "ok",
			output: `compete winner: ${winnerLabel(outcome.winner)} (branch ${outcome.winner.branch}), preserved for confirmation at autonomy ${autonomy}\nApply it with dispatch apply_winner={branch: "${outcome.winner.branch}"}; the approval prompt is the winner confirmation. Losing candidate states remain under refs/pancode/compete/; list them with git for-each-ref.${isolationNotice}${scoreboardNote}\n\n${body}`,
			details,
		};
	}
	const preservedNote = formatPreservedCandidateDiffs(outcome.preservedDiffs ?? []);
	return {
		kind: "error",
		message: `dispatch: compete needs an operator decision: ${outcome.needsDecision ?? "no winner"}${isolationNotice}${scoreboardNote}${preservedNote}\n\n${body}`,
		details,
	};
}
