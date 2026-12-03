// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync } from "node:fs";
import { readLayeredSettings } from "../core/settings-layers.js";
import { factKnownValue } from "../core/telemetry/known.js";
import { pancodeStateDir } from "../core/xdg.js";
import {
	closeCollective,
	readCollective,
	recordSubmission,
	skipTasks,
	submissionCheckSummary,
	submissionGitFacts,
} from "../domains/agentives/index.js";
import {
	type LedgerBoardRef,
	projectLedgerAssignments,
	projectReceiptFindings,
	renderAgentLedgerSection,
	runOnBoard,
} from "../domains/dispatch/agent-ledger.js";
import { collectiveRunsUsed } from "../domains/dispatch/attempt-admit.js";
import { measureSubmissionSelect } from "../domains/dispatch/attempt-ledger.js";
import type { DispatchRequest, DispatchSelectRule } from "../domains/dispatch/contract.js";
import { reportDispatchDiagnostic } from "../domains/dispatch/dispatch-diagnostic.js";
import type { RunEnvelope } from "../domains/dispatch/types.js";
import { readVerifiedRun, type SettledRunRecord } from "../domains/telemetry/index.js";
import type { BodyOf } from "../lib/worker-wire/agentives.js";
import {
	fallbackProgressBus,
	newGateGroupId,
	PARENT_CANCEL,
	type RegisteredDispatchToolDeps,
	sessionLedgerId,
} from "./dispatch-call.js";
import { type BackgroundSwitch, DispatchBackgroundedError, watchGrantYield } from "./dispatch-detach.js";
import { isPipelineStepFailure, pipelineFailureReason } from "./dispatch-gate-runs.js";
import {
	closeWhenSettled,
	openPeerLedger,
	openSerializedLedger,
	seatRequests,
	seatSerialized,
} from "./dispatch-ledger.js";
import { type CompletedRun, completeRun } from "./dispatch-output.js";
import type { DispatchEnvelopeSettings, DispatchEnvelopeSummary, DispatchToolDeps } from "./dispatch-types.js";
import { configuredBranchBase, discardTaskLand, planTaskLand } from "./task-land.js";
import { gitHeadCommit, withWorktreeLandingOutcome } from "./task-worktree.js";
import { git } from "./worktree-git.js";

export class PipelineHaltError extends Error {
	constructor(
		message: string,
		readonly runs: ReadonlyArray<CompletedRun>,
	) {
		super(message);
		this.name = "PipelineHaltError";
	}
}

function ledgerProjectionFor(deps: DispatchToolDeps, board: LedgerBoardRef) {
	const runs = deps.dispatch.listRuns().filter((run) => runOnBoard(run, board));
	const settled = new Map<string, SettledRunRecord | null>();
	// S8: a run whose seal does not verify cannot appear as findings on the board.
	const readRun = (run: RunEnvelope): SettledRunRecord | null => {
		if (!settled.has(run.id)) settled.set(run.id, readVerifiedRun(pancodeStateDir(), run.id));
		return settled.get(run.id) ?? null;
	};
	return {
		assignments: projectLedgerAssignments(runs, readRun),
		// Each run's answer is printed above the board, so its findings are not repeated there.
		answered: projectReceiptFindings(runs, readRun),
	};
}

/**
 * One at a time: each run completes before the next dispatches. Also serves
 * single-task parallel calls, where batching adds nothing. The timeout and
 * abort signal cover the whole sequence; remaining tasks are skipped once
 * either fires and the skip is reported through the thrown error.
 */
export async function runSequential(
	deps: RegisteredDispatchToolDeps,
	requests: ReadonlyArray<DispatchRequest>,
	mode: string,
	timeoutMs: number | undefined,
	signal: AbortSignal | undefined,
	background: BackgroundSwitch,
	sessionId: string | null | undefined,
): Promise<CompletedRun[]> {
	const collective = await openSerializedLedger(
		sessionLedgerId(deps.dispatch, sessionId),
		requests,
		`dispatch ${mode}`,
		false,
	);
	requests = seatSerialized(collective, requests);
	let backgrounded = false;
	const runs: CompletedRun[] = [];
	let expired = false;
	let activeRunId: string | null = null;
	// The operator signal is a cancel; the timer is a timeout. Both stop the
	// sequence, but the timeout carries a cause so the receipt names it.
	const abortActive = (bySignal: boolean): void => {
		expired = true;
		if (activeRunId !== null) {
			deps.dispatch.abort(
				activeRunId,
				bySignal ? PARENT_CANCEL : { cause: "timeout", detail: `timed out after ${timeoutMs}ms` },
			);
		}
	};
	const onSignalAbort = (): void => abortActive(true);
	const timer = timeoutMs !== undefined ? setTimeout(() => abortActive(false), timeoutMs) : null;
	signal?.addEventListener("abort", onSignalAbort, { once: true });
	try {
		let chainedWorktreeBase: string | undefined;
		let chainedLandBase: string | undefined;
		for (const [index, request] of requests.entries()) {
			if (expired || signal?.aborted) {
				throw new Error(
					`${mode} dispatch stopped after ${runs.length}/${requests.length} task(s): ${signal?.aborted ? "aborted" : `timed out after ${timeoutMs}ms`}`,
				);
			}
			if (request.worktree === true && chainedLandBase === undefined) {
				chainedLandBase = gitHeadCommit(request.cwd ?? process.cwd());
			}
			const stageRequest =
				chainedWorktreeBase !== undefined && request.worktree === true
					? {
							...request,
							taskWorktreeBase: chainedWorktreeBase,
							...(chainedLandBase !== undefined ? { taskWorktreeLandBase: chainedLandBase } : {}),
						}
					: request;
			const handle = await deps.dispatch.dispatch(stageRequest);
			activeRunId = handle.runId;
			const registered = deps.runEvents.registerSingle(handle, request.agentId, fallbackProgressBus(deps));
			const completion = registered.completion.then((value) => ({ kind: "completed" as const, value }));
			const grantYield = watchGrantYield(deps.dispatch, () => [handle.runId]);
			const settled = await Promise.race([
				completion,
				background.requested.then(() => ({ kind: "background" as const })),
				grantYield.requested,
			]).finally(() => grantYield.dispose());
			if (settled.kind === "background" || settled.kind === "yield") {
				// activeRunId stays set on purpose: the finally below only clears the
				// timer and the abort listener, and the live step must survive both.
				completion.catch(() => {});
				backgrounded = true;
				if (collective !== null) closeWhenSettled(collective, completion, collective.tasks.slice(index + 1));
				const collectiveRef = collective !== null ? { ledger: collective.ledger, collective: collective.collective } : null;
				throw new DispatchBackgroundedError(
					collectiveRef !== null ? `${collectiveRef.ledger}/${collectiveRef.collective}` : newGateGroupId("batch"),
					[{ runId: handle.runId, assignmentId: handle.runId, agentId: request.agentId }],
					[...runs],
					requests.slice(index + 1).map((later) => later.agentId),
					null,
					settled.kind === "yield" ? settled.views : [],
					collectiveRef,
				);
			}
			activeRunId = null;
			const completed = completeRun(deps, settled.value.receipt, settled.value.summary);
			runs.push(completed);
			if (mode === "sequential" && requests.length > 1) {
				const receipt = completed.receipt;
				if (isPipelineStepFailure(receipt)) {
					if (index + 1 < requests.length) {
						const skipped = requests.length - (index + 1);
						const reason = pipelineFailureReason(receipt);
						const keptBranch = receipt.worktree?.branch ? `; preserved branch ${receipt.worktree.branch}` : "";
						if (collective !== null) {
							try {
								skipTasks(collective.ledger, collective.collective, collective.tasks.slice(index + 1), "upstream-failed");
							} catch (error) {
								reportDispatchDiagnostic("record the sequential dispatch's skipped steps", error);
							}
						}
						throw new PipelineHaltError(
							`sequential dispatch halted at step ${index + 1}/${requests.length} (run ${receipt.runId}, ${reason}${keptBranch}); skipped ${skipped} later step(s)`,
							[...runs],
						);
					}
				} else if (receipt.worktree?.applied !== true && receipt.worktree?.commit !== undefined) {
					chainedWorktreeBase = receipt.worktree.commit;
				} else if (receipt.worktree?.applied === true) {
					chainedWorktreeBase = undefined;
				}
			}
		}
		return runs;
	} finally {
		if (timer) clearTimeout(timer);
		signal?.removeEventListener("abort", onSignalAbort);
		if (collective !== null && !backgrounded)
			await closeCollective(collective.ledger, collective.collective, signal?.aborted === true);
	}
}

const VERIFICATION_OR_REVIEW_AGENTS = new Set(["tester", "verifier", "reviewer"]);

function isVerificationOrReviewStep(req: DispatchRequest): boolean {
	return (
		req.executionRole === "checker" || req.executionRole === "reviewer" || VERIFICATION_OR_REVIEW_AGENTS.has(req.agentId)
	);
}

function receiptHasChanges(receipt: CompletedRun["receipt"]): boolean {
	return (
		(receipt.checkoutChanges?.changedPaths.length ?? 0) > 0 ||
		(receipt.worktree?.changedPaths?.length ?? 0) > 0 ||
		receipt.worktree?.commit !== undefined
	);
}

/**
 * Chain worker outputs: each step runs to completion, then its final assistant
 * text is threaded to the next step as `pipelineInput` (data, not instruction
 * text). Step 1 receives none. A failed step halts the chain and the thrown
 * error names the step and how many later steps were skipped, mirroring
 * runSequential's "stopped after N/M" phrasing. Whole-sequence timeout and
 * abort handling match runSequential.
 */
export async function runPipeline(
	deps: RegisteredDispatchToolDeps,
	requests: ReadonlyArray<DispatchRequest>,
	timeoutMs: number | undefined,
	signal: AbortSignal | undefined,
	sessionId: string | null | undefined,
	options: { explicitPreserve?: boolean } = {},
): Promise<CompletedRun[]> {
	const collective = await openSerializedLedger(
		sessionLedgerId(deps.dispatch, sessionId),
		requests,
		"dispatch pipeline",
		true,
	);
	requests = seatSerialized(collective, requests);
	const runs: CompletedRun[] = [];
	let expired = false;
	let activeRunId: string | null = null;
	// The operator signal is a cancel; the timer is a timeout. Both stop the
	// chain, but the timeout carries a cause so the receipt names it.
	const abortActive = (bySignal: boolean): void => {
		expired = true;
		if (activeRunId !== null) {
			deps.dispatch.abort(
				activeRunId,
				bySignal ? PARENT_CANCEL : { cause: "timeout", detail: `timed out after ${timeoutMs}ms` },
			);
		}
	};
	const onSignalAbort = (): void => abortActive(true);
	const timer = timeoutMs !== undefined ? setTimeout(() => abortActive(false), timeoutMs) : null;
	signal?.addEventListener("abort", onSignalAbort, { once: true });
	try {
		let previous: { runId: string; text: string } | null = null;
		let chainedWorktreeBase: string | undefined;
		let chainedLandBase: string | undefined;
		const advanceChainedBase = (receipt: CompletedRun["receipt"]): void => {
			if (receipt.worktree?.applied !== true && receipt.worktree?.commit !== undefined) {
				chainedWorktreeBase = receipt.worktree.commit;
			} else if (receipt.worktree?.applied === true) {
				chainedWorktreeBase = undefined;
				chainedLandBase = undefined;
			}
		};
		for (const [index, base] of requests.entries()) {
			if (expired || signal?.aborted) {
				throw new Error(
					`pipeline dispatch stopped after ${runs.length}/${requests.length} task(s): ${signal?.aborted ? "aborted" : `timed out after ${timeoutMs}ms`}`,
				);
			}
			if (base.worktree === true && chainedLandBase === undefined) {
				chainedLandBase = gitHeadCommit(base.cwd ?? process.cwd());
			}
			// Thread the previous step's output as data and chain writing stages onto the
			// previous writing stage's preserved commit (125 reopened), recording the root
			// operator HEAD as the land base so landing the final stage lands the whole chain (208).
			const stageBase =
				chainedWorktreeBase !== undefined && base.worktree === true
					? {
							...base,
							taskWorktreeBase: chainedWorktreeBase,
							...(chainedLandBase !== undefined ? { taskWorktreeLandBase: chainedLandBase } : {}),
						}
					: base;
			const request: DispatchRequest =
				previous === null
					? stageBase
					: { ...stageBase, pipelineInput: { fromRunId: previous.runId, position: index + 1, text: previous.text } };
			const handle = await deps.dispatch.dispatch(request);
			activeRunId = handle.runId;
			const registered = deps.runEvents.registerSingle(handle, request.agentId, fallbackProgressBus(deps));
			const { receipt, summary } = await registered.completion;
			activeRunId = null;
			runs.push(completeRun(deps, receipt, summary));
			// Execution can succeed while a conforming report records a failed
			// check. Keep that receipt truthful, but do not feed failed quality
			// into a dependent step. Review/compete use failure to drive their
			// own repair loops, so this condition belongs only to the pipeline.
			const failedQuality = receipt.quality.resultContract?.quality === "fail";
			if (isPipelineStepFailure(receipt) || failedQuality) {
				const nextStep = requests[index + 1];
				// A partial step with real changes handed to a tester/verifier/reviewer lets that stage
				// judge the partial work instead of halting the pipeline prematurely.
				if (
					receipt.outcomeCode === "worker_partial_work" &&
					receiptHasChanges(receipt) &&
					nextStep !== undefined &&
					isVerificationOrReviewStep(nextStep)
				) {
					advanceChainedBase(receipt);
					const detail = receipt.outcomeDetail ?? receipt.failureMessage ?? "worker_partial_work";
					const rawText = receipt.output?.state === "final" ? receipt.output.text : "";
					previous = {
						runId: receipt.runId,
						text: `[partial upstream result: step ${index + 1}/${requests.length} (${request.agentId}, run ${receipt.runId}) ended worker_partial_work — ${detail}]\n\n${rawText}`,
					};
					continue;
				}
				const skipped = requests.length - (index + 1);
				const reason = isPipelineStepFailure(receipt) ? pipelineFailureReason(receipt) : "result quality=fail";
				const keptBranch = receipt.worktree?.branch ? `; preserved branch ${receipt.worktree.branch}` : "";
				if (collective !== null) {
					try {
						skipTasks(collective.ledger, collective.collective, collective.tasks.slice(index + 1), "upstream-failed");
					} catch (error) {
						reportDispatchDiagnostic("record the pipeline's skipped steps", error);
					}
				}
				throw new PipelineHaltError(
					`pipeline dispatch halted at step ${index + 1}/${requests.length} (run ${receipt.runId}, ${reason}${keptBranch}); skipped ${skipped} later step(s)`,
					[...runs],
				);
			}
			advanceChainedBase(receipt);
			previous = {
				runId: receipt.runId,
				text: receipt.output?.state === "final" ? receipt.output.text : "",
			};
		}
		// Writing stages default to preserve so intermediate commits never land mid-pipeline;
		// when the caller did not explicitly ask for preserve, end at the Land task branch? card.
		if (options.explicitPreserve !== true && deps.dispatch.landKeptTask !== undefined) {
			let lastPreservedIndex = -1;
			for (let i = runs.length - 1; i >= 0; i -= 1) {
				const wt = runs[i]?.receipt.worktree;
				if (wt !== undefined && wt.applied !== true && wt.commit !== undefined && (wt.changedPaths?.length ?? 0) > 0) {
					lastPreservedIndex = i;
					break;
				}
			}
			const preservedRun = lastPreservedIndex === -1 ? undefined : runs[lastPreservedIndex];
			const preservedWorktree = preservedRun?.receipt.worktree;
			if (preservedRun !== undefined && preservedWorktree !== undefined && preservedWorktree.branch !== undefined) {
				const landCwd = requests[lastPreservedIndex]?.cwd ?? process.cwd();
				const landing = await deps.dispatch.landKeptTask({
					ref: preservedWorktree.branch,
					cwd: landCwd,
					...(signal !== undefined ? { signal } : {}),
				});
				runs[lastPreservedIndex] = {
					...preservedRun,
					receipt: {
						...preservedRun.receipt,
						worktree: withWorktreeLandingOutcome(preservedWorktree, landing),
					},
				};
				// When the final chained stage lands the whole chain, clean up earlier stage branches/worktrees (208).
				if (landing.outcome === "landed") {
					for (let i = 0; i < lastPreservedIndex; i += 1) {
						const earlierWt = runs[i]?.receipt.worktree;
						if (earlierWt === undefined || earlierWt.applied === true || earlierWt.branch === undefined) continue;
						try {
							discardTaskLand(planTaskLand({ root: requests[i]?.cwd ?? landCwd, ref: earlierWt.branch, mode: "merge" }));
						} catch (error) {
							reportDispatchDiagnostic(`clean up earlier pipeline branch ${earlierWt.branch}`, error);
						}
					}
				}
			}
		}
		return runs;
	} finally {
		if (timer) clearTimeout(timer);
		signal?.removeEventListener("abort", onSignalAbort);
		if (collective !== null) await closeCollective(collective.ledger, collective.collective, signal?.aborted === true);
	}
}

interface BatchOutcome {
	runs: CompletedRun[];
	/** Rendered board of the batch's shared ledger, null when nothing was posted. */
	board: string | null;
	/** Spend recorded against the batch's collective envelope, when one was declared. */
	envelope?: DispatchEnvelopeSummary;
}

type EnvelopeLimits = Pick<BodyOf<"collective.open">["limits"], "deadlineAt" | "tokens" | "runs">;
type CloseEnvelope = NonNullable<BodyOf<"collective.close">["envelope"]>;

function envelopeLimitsFor(
	envelope: DispatchEnvelopeSettings | undefined,
	startedAtMs: number,
): EnvelopeLimits | undefined {
	if (envelope === undefined) return undefined;
	return {
		...(envelope.deadlineMs !== undefined ? { deadlineAt: startedAtMs + envelope.deadlineMs } : {}),
		...(envelope.tokens !== undefined ? { tokens: envelope.tokens } : {}),
		...(envelope.runs !== undefined ? { runs: envelope.runs } : {}),
	};
}

function hasLocalBranch(gitCwd: string, branch: string): boolean {
	try {
		git(gitCwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]);
		return true;
	} catch {
		return false;
	}
}

function batchDeadlineAt(
	startedAtMs: number,
	timeoutMs: number | undefined,
	envelope?: DispatchEnvelopeSettings,
): number | undefined {
	const ms =
		timeoutMs !== undefined && envelope?.deadlineMs !== undefined
			? Math.min(timeoutMs, envelope.deadlineMs)
			: (timeoutMs ?? envelope?.deadlineMs);
	return ms === undefined ? undefined : startedAtMs + ms;
}

/** Emit one host-authored submission per settled worktree member with a non-empty artifact before closing. */
async function recordBatchWorktreeSubmissions(
	board: { ledger: string; collective: string },
	runs: ReadonlyArray<CompletedRun>,
	select?: DispatchSelectRule,
	signal?: AbortSignal,
	deadlineAt?: number,
): Promise<void> {
	const view = readCollective(board.ledger, board.collective);
	if (view === undefined || view.close !== undefined) return;
	const deadlineController = deadlineAt !== undefined ? new AbortController() : null;
	const remainingMs = deadlineAt === undefined ? undefined : Math.max(0, deadlineAt - Date.now());
	const deadlineTimer =
		deadlineController !== null && remainingMs !== undefined
			? setTimeout(() => deadlineController.abort("batch deadline reached"), remainingMs)
			: null;
	const measureSignal =
		deadlineController !== null && signal !== undefined
			? AbortSignal.any([signal, deadlineController.signal])
			: (deadlineController?.signal ?? signal);
	const settingsByRoot = new Map<string, ReturnType<typeof readLayeredSettings>["settings"]>();
	try {
		for (const run of runs) {
			const worktree = run.receipt.worktree;
			if (worktree === undefined) continue;
			const attempt = view.attempts.find((entry) => entry.run === run.receipt.runId);
			const end = attempt?.end;
			if (attempt === undefined || end === undefined) continue;
			try {
				const gitCwd =
					worktree.root !== undefined && existsSync(worktree.root)
						? worktree.root
						: existsSync(worktree.path)
							? worktree.path
							: undefined;
				if (gitCwd === undefined) throw new Error(`checkout root unavailable for branch ${worktree.branch}`);
				const commit = worktree.commit ?? git(gitCwd, ["rev-parse", "--verify", "--quiet", `${worktree.branch}^{commit}`]);
				if (commit.length === 0) continue;
				const base =
					worktree.base !== undefined && worktree.base.length > 0
						? worktree.base
						: (configuredBranchBase(gitCwd, worktree.branch) ?? undefined);
				if (base === undefined || base.length === 0) throw new Error(`base commit unknown for branch ${worktree.branch}`);
				const facts = await submissionGitFacts(gitCwd, base, commit);
				if (facts === null) continue;
				let check = submissionCheckSummary(run.receipt.hostVerification);
				if (select !== undefined) {
					if (measureSignal?.aborted) {
						check = {
							id: select.check.slice(0, 128),
							status: "failed",
							metric: select.metric,
							direction: select.direction,
						};
					} else {
						let settings = settingsByRoot.get(gitCwd);
						if (settings === undefined) {
							settings = readLayeredSettings(gitCwd).settings;
							settingsByRoot.set(gitCwd, settings);
						}
						check = await measureSubmissionSelect({
							root: gitCwd,
							select,
							commit,
							baseline: base,
							settings,
							...(measureSignal === undefined ? {} : { signal: measureSignal }),
						});
					}
				}
				recordSubmission(
					{ ledger: board.ledger, collective: board.collective, member: attempt.member },
					{
						commit,
						tree: facts.tree,
						base,
						run: run.receipt.runId,
						end: end.entry,
						retention: hasLocalBranch(gitCwd, worktree.branch) ? "branch" : "unreferenced",
						...(end.seen === undefined ? {} : { seen: end.seen }),
						patch: facts.patch,
						hunks: facts.hunks,
						...(check === undefined ? {} : { check }),
					},
				);
			} catch (error) {
				reportDispatchDiagnostic(`record submission for worktree run ${run.receipt.runId}`, error);
			}
		}
	} finally {
		if (deadlineTimer !== null) clearTimeout(deadlineTimer);
	}
}

/** Close once with the batch's envelope spend; idempotent once the collective is closed. */
async function closeBatchCollective(
	board: { ledger: string; collective: string },
	canceled: boolean,
	envelope: DispatchEnvelopeSettings | undefined,
	startedAtMs: number,
	runs: ReadonlyArray<CompletedRun>,
): Promise<DispatchEnvelopeSummary | undefined> {
	if (envelope === undefined) {
		await closeCollective(board.ledger, board.collective, canceled);
		return undefined;
	}
	const view = readCollective(board.ledger, board.collective);
	if (view === undefined || view.close !== undefined) return undefined;
	const elapsedMs = Math.max(0, Math.round(Date.now() - startedAtMs));
	const receiptsByRun = new Map(runs.map((run) => [run.receipt.runId, run.receipt]));
	const runIds = new Set<string>(receiptsByRun.keys());
	for (const attempt of view.attempts) if (attempt.run !== undefined) runIds.add(attempt.run);
	let totalTokens = 0;
	let seatCreditsNanoAiu: number | undefined;
	for (const runId of runIds) {
		const receipt = receiptsByRun.get(runId);
		const verified = readVerifiedRun(pancodeStateDir(), runId);
		const usage = receipt?.spendSums.usage ?? verified?.settled.usage;
		if (usage !== undefined) totalTokens += factKnownValue(usage.input) + factKnownValue(usage.output);
		const credits = verified?.settled.economics.additive.seatCredits.nanoAiu;
		if (credits?.kind === "estimated") seatCreditsNanoAiu = (seatCreditsNanoAiu ?? 0) + credits.value;
	}
	const deadlineAt = view.policy.limits.deadlineAt;
	const timedOut =
		runs.some((run) => run.receipt.outcome === "timed_out") ||
		view.attempts.some((attempt) => attempt.end?.outcome === "timed_out");
	const endedBy: CloseEnvelope["endedBy"] =
		view.stops.find((stop) => stop.limit !== undefined)?.limit ??
		(deadlineAt !== undefined && Date.now() >= deadlineAt && timedOut ? "deadline" : undefined);
	const spend: CloseEnvelope["spend"] = {
		...(envelope.deadlineMs !== undefined ? { elapsedMs } : {}),
		...(envelope.tokens !== undefined || totalTokens > 0 ? { tokens: Math.max(0, Math.round(totalTokens)) } : {}),
		...(envelope.runs !== undefined ? { runs: collectiveRunsUsed(view.attempts) } : {}),
		...(seatCreditsNanoAiu !== undefined ? { seatCreditsNanoAiu: Math.max(0, Math.round(seatCreditsNanoAiu)) } : {}),
	};
	const closeEnvelope: CloseEnvelope = { spend, ...(endedBy === undefined ? {} : { endedBy }) };
	await closeCollective(board.ledger, board.collective, canceled, undefined, closeEnvelope);
	return {
		limits: {
			...(envelope.deadlineMs !== undefined ? { deadlineMs: envelope.deadlineMs } : {}),
			...(deadlineAt !== undefined ? { deadlineAt } : {}),
			...(envelope.tokens !== undefined ? { tokens: envelope.tokens } : {}),
			...(envelope.runs !== undefined ? { runs: envelope.runs } : {}),
		},
		...closeEnvelope,
	};
}

export async function runBatch(
	deps: RegisteredDispatchToolDeps,
	requests: ReadonlyArray<DispatchRequest>,
	timeoutMs: number | undefined,
	signal: AbortSignal | undefined,
	background: BackgroundSwitch,
	sessionId: string | null | undefined,
	envelope?: DispatchEnvelopeSettings,
	select?: DispatchSelectRule,
): Promise<BatchOutcome> {
	// This arm is the concurrent parallel fan-out, so its peers can see each
	// other. The ledger opens before admission and every request carries it, so
	// no worker spawns into a dispatch whose board it cannot reach.
	const startedAtMs = Date.now();
	const collective = await openPeerLedger(
		sessionLedgerId(deps.dispatch, sessionId),
		requests,
		"dispatch parallel batch",
		undefined,
		envelopeLimitsFor(envelope, startedAtMs),
	);
	const board = { ledger: collective.ledger, collective: collective.collective };
	const ledgered = seatRequests(collective, requests);
	let timer: ReturnType<typeof setTimeout> | null = null;
	let onSignalAbort: (() => void) | undefined;
	// The board closes when the batch settles, in this call or, once
	// backgrounded, when its still-live runs do; the converted record carries
	// the board so a later collect can render it.
	let backgrounded = false;
	try {
		const handle = await deps.dispatch.dispatchBatch(ledgered);
		const registered = deps.runEvents.registerBatch(
			handle,
			ledgered.map((request) => request.agentId),
			fallbackProgressBus(deps),
		);
		// The operator signal is a cancel; the timer is a timeout. The timeout
		// carries a cause so each killed run's receipt names it.
		const abort = (bySignal: boolean): void => {
			const reason = bySignal ? PARENT_CANCEL : ({ cause: "timeout", detail: `timed out after ${timeoutMs}ms` } as const);
			for (const runId of handle.assignmentIds) deps.dispatch.abort(runId, reason);
		};
		onSignalAbort = (): void => abort(true);
		timer = timeoutMs !== undefined ? setTimeout(() => abort(false), timeoutMs) : null;
		signal?.addEventListener("abort", onSignalAbort, { once: true });
		const completion = registered.completion.then((value) => ({ kind: "completed" as const, value }));
		const grantYield = watchGrantYield(deps.dispatch, () => handle.assignmentIds);
		const settled = await Promise.race([
			completion,
			background.requested.then(() => ({ kind: "background" as const })),
			grantYield.requested,
		]).finally(() => grantYield.dispose());
		if (settled.kind === "background" || settled.kind === "yield") {
			// The batch drain keeps metering; only this await unwinds. Every run in
			// a parallel batch is already live, so the whole batch converts.
			completion.catch(() => {});
			backgrounded = true;
			closeWhenSettled(collective, completion);
			throw new DispatchBackgroundedError(
				`${board.ledger}/${board.collective}`,
				handle.assignmentIds.map((runId, index) => ({
					runId,
					assignmentId: runId,
					agentId: ledgered[index]?.agentId ?? "unknown",
				})),
				[],
				[],
				board,
				settled.kind === "yield" ? settled.views : [],
				board,
			);
		}
		const { summaries, receipts } = settled.value;
		const runs = receipts.map((receipt) =>
			completeRun(
				deps,
				receipt,
				summaries.get(receipt.runId) ?? {
					count: 0,
					types: [],
					lastAssistantText: "",
					terminalAttemptRunId: receipt.runId,
				},
			),
		);
		await recordBatchWorktreeSubmissions(board, runs, select, signal, batchDeadlineAt(startedAtMs, timeoutMs, envelope));
		const envelopeSummary = await closeBatchCollective(board, false, envelope, startedAtMs, runs);
		// Closing flushes the ledger before the final snapshot is rendered.
		return {
			runs,
			board: renderAgentLedgerSection(board, ledgerProjectionFor(deps, board)),
			...(envelopeSummary === undefined ? {} : { envelope: envelopeSummary }),
		};
	} finally {
		if (timer) clearTimeout(timer);
		if (onSignalAbort) signal?.removeEventListener("abort", onSignalAbort);
		if (!backgrounded) {
			await closeBatchCollective(board, signal?.aborted === true, envelope, startedAtMs, []);
		}
	}
}

/** Admit one checkout writer at a time while every read-only peer remains concurrent. */
export async function runWriterLimitedBatch(
	deps: RegisteredDispatchToolDeps,
	requests: ReadonlyArray<DispatchRequest>,
	timeoutMs: number | undefined,
	signal: AbortSignal | undefined,
	sessionId: string | null | undefined,
	envelope?: DispatchEnvelopeSettings,
	select?: DispatchSelectRule,
): Promise<BatchOutcome> {
	const specs = new Map(deps.getAgentSpecs().map((spec) => [spec.id, spec]));
	const readers = requests.filter((request) => specs.get(request.agentId)?.capabilityClass === "read-only");
	const writers = requests.filter((request) => specs.get(request.agentId)?.capabilityClass !== "read-only");
	const ordered = [...readers, ...writers];
	const startedAtMs = Date.now();
	const collective = await openPeerLedger(
		sessionLedgerId(deps.dispatch, sessionId),
		ordered,
		"dispatch writer-limited batch",
		1,
		envelopeLimitsFor(envelope, startedAtMs),
	);
	const withSeats = seatRequests(collective, ordered);
	const seated = new Map(ordered.map((request, index) => [request, withSeats[index] ?? request]));
	const board = { ledger: collective.ledger, collective: collective.collective };
	const activeIds = new Set<string>();
	const completed = new Map<DispatchRequest, CompletedRun>();
	const start = async (request: DispatchRequest): Promise<CompletedRun> => {
		const ledgered = seated.get(request) ?? request;
		const handle = await deps.dispatch.dispatch(ledgered);
		activeIds.add(handle.runId);
		const registered = deps.runEvents.registerSingle(handle, request.agentId, fallbackProgressBus(deps));
		const value = await registered.completion;
		activeIds.delete(handle.runId);
		const run = completeRun(deps, value.receipt, value.summary);
		completed.set(request, run);
		return run;
	};
	const abort = (bySignal: boolean): void => {
		const reason = bySignal ? PARENT_CANCEL : ({ cause: "timeout", detail: `timed out after ${timeoutMs}ms` } as const);
		for (const runId of activeIds) deps.dispatch.abort(runId, reason);
	};
	const onSignalAbort = (): void => abort(true);
	const timer = timeoutMs === undefined ? null : setTimeout(() => abort(false), timeoutMs);
	signal?.addEventListener("abort", onSignalAbort, { once: true });
	try {
		const readerPromises = readers.map((request) => start(request));
		for (const writer of writers) await start(writer);
		await Promise.all(readerPromises);
		const runs = requests.flatMap((request) => {
			const run = completed.get(request);
			return run === undefined ? [] : [run];
		});
		await recordBatchWorktreeSubmissions(board, runs, select, signal, batchDeadlineAt(startedAtMs, timeoutMs, envelope));
		const envelopeSummary = await closeBatchCollective(board, false, envelope, startedAtMs, runs);
		return {
			runs,
			board: renderAgentLedgerSection(board, ledgerProjectionFor(deps, board)),
			...(envelopeSummary === undefined ? {} : { envelope: envelopeSummary }),
		};
	} finally {
		if (timer !== null) clearTimeout(timer);
		signal?.removeEventListener("abort", onSignalAbort);
		await closeBatchCollective(board, signal?.aborted === true, envelope, startedAtMs, [...completed.values()]);
	}
}
