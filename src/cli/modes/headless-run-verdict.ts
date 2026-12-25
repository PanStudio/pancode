// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { EXPLORATION_STALLED_EXIT_CODE } from "../../core/exit-codes.js";
import { headlessRouteFailureText } from "../../core/model-router-routing.js";
import { relativeWithin } from "../../core/path-containment.js";
import { SESSION_COST_CEILING_EXIT_CODE, SESSION_COST_CEILING_REASON } from "../../core/session-cost-ceiling.js";
import { ToolNames } from "../../core/tool-names.js";
import { runCapStopCode } from "../../core/turn-constraints.js";
import type { RunResultOutput, ToolCallStat } from "../../domains/dispatch/types.js";
import {
	AUTONOMOUS_CAP_EXIT_CODE,
	AUTONOMY_JUDGE_STREAK_EXIT_CODE,
	type AutonomyHalt,
	autonomyHaltReason,
	headlessHaltNotice,
} from "../../domains/safety/autonomy-window.js";
import { redactFinalUrlCredentials, redactUrlCredentials } from "../../lib/secrets/redaction.js";
import {
	type StructuredVerdict,
	schemaMismatchMessage,
	THINKING_LENGTH_STOP_REASON,
} from "../../session-control/chat-loop/messages.js";
import type { ChatLoop, ChatLoopEvent } from "../../session-control/chat-loop.js";
import { type SealedCompletion, sealCompletion } from "../../tools/finish.js";
import { toolResultText } from "../../tools/result-disposition.js";
import { UNSCRIPTED_EXIT_CODE, unscriptedRunMessage } from "../run-answers.js";
import { runResultV2Active } from "../run-failure.js";
import { boundedOutcomeDetail, type DispatchedRunsSettlement, describeRuns } from "./headless-dispatched-runs.js";
import { printedAnswer } from "./headless-run-events.js";
import type { HeadlessTerminalOutcome } from "./headless-run-record.js";
import type {
	HeadlessMainAgentOptions,
	HeadlessMainAgentResult,
	HeadlessMainAgentRunStats,
	HeadlessShutdownHooks,
} from "./headless-run-types.js";
import type { RunJsonVerifyResult } from "./run-json-schema.js";
import { verifyNotImplicated } from "./run-json-schema-v2.js";

/** `--on-permission fail` (SPEC 6.4): the approval-required exit a worker's refused ask already uses. */
const PERMISSION_REQUIRED_EXIT_CODE = 3;

/**
 * Ticket #378: a run whose every write was denied, and whose model then wrote
 * an apology, used to read as a success. The terminal frame now says so in one bit.
 * A run is a no-op when a block remains unresolved and no mutating call succeeded, or
 * when it ran tools and none of them succeeded. A run that called no tool and
 * answered in prose is not a no-op; answering a question is a legitimate run.
 * Neither is a turn the operator marked `--turn-mode answer` or `proposal`:
 * it asked for no change, so a blocked call along the way left nothing unmet.
 * A failed dispatch whose workers ran is a failed worker, not a no-op: its
 * work can wait on a kept branch.
 */
export function headlessNoop(stats: HeadlessMainAgentRunStats): boolean {
	if (!stats.changeAsked) return false;
	if (unmetWithoutChange(stats)) return true;
	const totals = workTotals(stats);
	return stats.failedDispatch?.started !== true && totals.calls > 0 && totals.succeeded === 0;
}

/** A completion declaration is no work: a run whose every other call failed is still a no-op. */
function workTotals(stats: HeadlessMainAgentRunStats): ReturnType<typeof toolTotals> {
	return toolTotals(new Map([...stats.toolStats].filter(([tool]) => tool !== ToolNames.Finish)));
}

/**
 * A dispatch whose task worktree merged changed this workspace as surely as
 * an edit did. Counting only the main agent's own write calls failed a
 * delegated change that landed on the branch as a no-op, whenever an earlier
 * exploratory command had been denied.
 */
export function mergedTaskWorktreeCount(result: unknown): number {
	const runs = (result as { details?: { runs?: unknown } } | undefined)?.details?.runs;
	if (!Array.isArray(runs)) return 0;
	return runs.filter((run) => {
		const placement = (run as { placement?: { mode?: unknown; apply?: unknown; applied?: unknown } } | null)?.placement;
		return placement?.mode === "worktree" && placement.apply === "merge" && placement.applied === true;
	}).length;
}

/**
 * What dispatched runs placed in this checkout changed in it. A batch with a failed or canceled run settles as an
 * error, yet its siblings' edits are already in the workspace, so the run did change it.
 */
export function currentPlacementChangedPaths(result: unknown): string[] {
	const runs = (result as { details?: { runs?: unknown } } | undefined)?.details?.runs;
	if (!Array.isArray(runs)) return [];
	return runs.flatMap((run) => {
		const placement = (run as { placement?: { mode?: unknown; changedPaths?: unknown } } | null)?.placement;
		if (placement?.mode !== "current" || !Array.isArray(placement.changedPaths)) return [];
		return placement.changedPaths.filter((target): target is string => typeof target === "string");
	});
}

/** Distinct paths the run's successful calls wrote, an edit or a shell redirect alike (rcsmoke N2), less its report. */
export function writtenPaths(stats: HeadlessMainAgentRunStats): number {
	return [...stats.runEffects.snapshot().mutatedPaths].filter((target) => !stats.reportPaths.has(target)).length;
}

/** The files a write or edit failed on and nothing wrote since, as the run's directory names them. */
export function failedWrites(stats: HeadlessMainAgentRunStats): string[] {
	const failed = stats.runEffects.snapshot().failedWrites ?? [];
	return failed.map((target) => relativeWithin(target, process.cwd()) ?? target);
}

export function changedWorkspace(stats: HeadlessMainAgentRunStats): boolean {
	return writtenPaths(stats) > 0 || stats.mergedTaskWorktrees > 0 || stats.delegatedChangedPaths.size > 0;
}

/** A worker's mutating classes less dispatch, which the main run counts by its merged worktrees instead (C-37). */
export const MAIN_MUTATING_CLASSES: ReadonlySet<string> = new Set([
	"write",
	"execute",
	"system_modify",
	"git_destructive",
	"destructive",
]);

/** A blocked call or a dispatch that started no worker remains, and nothing changed the workspace. */
function unmetWithoutChange(stats: HeadlessMainAgentRunStats): boolean {
	return (stats.unresolvedBlocks.size > 0 || stats.failedDispatch?.started === false) && !changedWorkspace(stats);
}

/**
 * Whether a failed dispatch started any worker. A thrown tool error reaches this fold with its details replaced by
 * `{}`, so the dispatch summary's `runs=` line is the witness when the details carry no runs (bt-45 H6).
 */
export function dispatchStartedRuns(event: ChatLoopEvent): boolean {
	const result = (event as { result?: { details?: { runs?: unknown }; content?: unknown } }).result;
	const runs = result?.details?.runs;
	if (Array.isArray(runs) && runs.length > 0) return true;
	return /^runs=\S/mu.test(toolResultText(result?.content));
}

/**
 * The first line of a failed dispatch's reason, bounded. A worker that did not deliver is described from its own
 * record (`describeRuns`), so this names only a dispatch that started none or a gate its delivered workers failed.
 */
export function dispatchFailureReason(event: ChatLoopEvent): string {
	const reason = (event as { reason?: unknown }).reason;
	const content = (event as { result?: { content?: unknown } }).result?.content;
	const text = typeof reason === "string" ? reason : toolResultText(content);
	return boundedOutcomeDetail(text.trim().split("\n", 1)[0] ?? "") || "dispatch failed";
}

export function toolTotals(stats: Map<string, ToolCallStat>) {
	const totals = { calls: 0, succeeded: 0, blocked: 0, failed: 0 };
	for (const stat of stats.values()) {
		// A notice the spent observation pool returned in a call's place ran nothing, so it is no call here (C-17).
		totals.calls += stat.count - (stat.withheld ?? 0);
		totals.succeeded += stat.ok;
		totals.blocked += stat.blocked;
		totals.failed += stat.errors;
	}
	return totals;
}

/** Names an answer turn's blocked calls, which the run's exit code no longer reports. */
function blockedCallsNotice(stats: HeadlessMainAgentRunStats): string | null {
	// A refused ask is a blocked call the operator would have decided, so it is named here too.
	const listed = [...stats.blockedAttempts, ...stats.permissionRequestedAttempts];
	const total = listed.length + stats.blockedAttemptsTruncated;
	if (total === 0) return null;
	const named = listed
		.slice(0, 5)
		.map((attempt) => {
			const why = attempt.ruleId ?? attempt.reasonCode;
			return why === undefined ? attempt.tool : `${attempt.tool} (${why})`;
		})
		.join(", ");
	const rest = total > 5 ? `, and ${total - 5} more` : "";
	return `pancode run: answered with ${total} blocked call${total === 1 ? "" : "s"}: ${named}${rest}`;
}

function noopFailureMessage(stats: HeadlessMainAgentRunStats, failOnNoop: boolean): string {
	const totals = workTotals(stats);
	const besidesFinish = stats.toolStats.has(ToolNames.Finish) ? " besides finish" : "";
	const cause = !unmetWithoutChange(stats)
		? `${totals.calls} tool call${totals.calls === 1 ? "" : "s"} ran${besidesFinish} and none succeeded`
		: stats.unresolvedBlocks.size > 0
			? `${totals.blocked} tool call${totals.blocked === 1 ? " was" : "s were"} blocked without recovery and no write succeeded`
			: `the delegated task never started (${stats.failedDispatch?.reason}) and no write succeeded`;
	return `pancode run: no-op${failOnNoop ? " under --fail-on-noop" : ""}: ${cause}`;
}

/** Name the route a failure came from; a refusal before the request or a harness stop came from no route. */
export function prefixHeadlessFailure(
	chat: Pick<ChatLoop, "lastRunSnapshot">,
	message: string,
	notFromRoute = false,
): string {
	if (notFromRoute || message.startsWith(`${SESSION_COST_CEILING_REASON}:`) || runCapStopCode(message) !== undefined)
		return message;
	const snapshot = chat.lastRunSnapshot?.();
	const detail = headlessRouteFailureText(message) ?? message;
	const prefix = snapshot
		? `connection '${snapshot.connectionId}' (${[snapshot.runtimeId, snapshot.connectionUrl].filter(Boolean).join(" ")}): `
		: "";
	// Only stderr is a single line. The run_end cause retains the provider's structured detail.
	return redactUrlCredentials(prefix + detail).replace(/[\r\n]+[ \t]*/gu, " ");
}

/**
 * Reconcile the pre-verify `turn_end` completion seal against settled host `--verify` results.
 * Every `--verify` check executes after the turn and its dispatched runs settle, so a full pass
 * clears `unvalidated_mutation` and `no_checks_declared`, while any failing check replaces it with `failed_check`.
 * A check that could not run settles nothing: what was open stays open, beside `unavailable_check`.
 * Reuses `sealCompletion` so `assessed` follows the single completion assessment rule.
 */
function reconcileCompletionWithVerify(
	sealed: SealedCompletion,
	verify: ReadonlyArray<RunJsonVerifyResult> | null,
	requestedCount: number,
): SealedCompletion {
	if (verify === null || verify.length === 0 || requestedCount <= 0) return sealed;
	const unavailable = verify.some((check) => check.unavailable !== undefined);
	const anyFailed = verify.some((check) => !check.passed && check.unavailable === undefined);
	const settled = anyFailed || (!unavailable && verify.length >= requestedCount);
	const nextFacts = [
		...new Set([
			...sealed.facts.filter((fact) => !settled || (fact !== "unvalidated_mutation" && fact !== "no_checks_declared")),
			...(anyFailed ? ["failed_check" as const] : []),
			...(unavailable ? ["unavailable_check" as const] : []),
		]),
	];
	if (nextFacts.length === sealed.facts.length && nextFacts.every((fact, index) => fact === sealed.facts[index])) {
		return sealed;
	}
	const declaration =
		sealed.declared && sealed.claimed !== null
			? {
					state: sealed.claimed,
					limitations: sealed.limitations,
					unverified: sealed.unverified,
					...(sealed.remaining !== undefined ? { remaining: sealed.remaining } : {}),
				}
			: null;
	const resealed = sealCompletion(declaration, nextFacts);
	return declaration === null ? { ...resealed, unverified: sealed.unverified } : resealed;
}

interface HeadlessResolvedVerdict {
	terminal: HeadlessTerminalOutcome;
	stderrMessage: string | null;
	answerMessage: string | null;
	answerState: RunResultOutput["state"];
	sealedCompletion: ReturnType<typeof sealCompletion>;
}

export function resolveHeadlessTerminalVerdict(params: {
	chat: ChatLoop;
	mode: "text" | "json";
	options: HeadlessMainAgentOptions;
	result: HeadlessMainAgentResult;
	runStats: HeadlessMainAgentRunStats;
	settlement: DispatchedRunsSettlement;
	verify: RunJsonVerifyResult[] | null;
	structuredVerdict: StructuredVerdict | null;
	termination: HeadlessShutdownHooks;
	interruptedTerminal: () => HeadlessTerminalOutcome;
	permissionStop: string | null;
	unscriptedStop: { text: string; told: boolean } | null;
}): HeadlessResolvedVerdict {
	const {
		chat,
		mode,
		options,
		result,
		runStats,
		settlement,
		verify,
		structuredVerdict,
		termination,
		interruptedTerminal,
		permissionStop,
		unscriptedStop,
	} = params;
	const scripted = options.answers;
	// Every exit of the answer. A reply the token limit stopped can end inside a URL, which a terminating tool's result cannot (#446).
	const settledAnswer = (answer: string): string =>
		redactFinalUrlCredentials(answer, result.sawTerminatingToolResult || !result.outputExhausted);
	let terminal: HeadlessTerminalOutcome = {
		exitCode: 0,
		outcome: "succeeded",
		status: "completed",
		failureMessage: null,
	};
	let stderrMessage: string | null = null;
	// The answer a text run prints, computed once: stdout prints it and the result object stores it (C-12).
	let answerMessage: string | null = null;
	let answerState: RunResultOutput["state"] = "final";
	const failed = (
		failureMessage: string,
		outcomeDetail?: string,
		exitCode = 1,
		causeCode?: HeadlessTerminalOutcome["causeCode"],
	): HeadlessTerminalOutcome => ({
		exitCode,
		outcome: "failed",
		status: "failed",
		failureMessage,
		...(outcomeDetail !== undefined ? { outcomeDetail } : {}),
		...(causeCode !== undefined ? { causeCode } : {}),
	});
	const appendStderr = (line: string | null): void => {
		if (line) stderrMessage = stderrMessage ? `${stderrMessage}\n${line}` : line;
	};
	if (termination.isShuttingDown()) {
		// The turn did not fail; a signal ended it. Both this path and the drain
		// hook read interruption from the coordinator, so whichever seals first
		// seals the same canceled outcome with the status the process exits with.
		terminal = interruptedTerminal();
		// The deadline timer reports expiry even if shutdown precedes chat boot.
		// Keep the outcome detail, but emit that diagnostic only at the timer.
		stderrMessage =
			settlement.live.length > 0
				? `pancode run: canceling ${settlement.live.length} dispatched run(s) still in flight: ${describeRuns(settlement.live)}`
				: null;
		// Ctrl-C already has a signal notice from the coordinator; keep its cause in the record, not a second line.
		if (options.deadline?.expired() !== true && terminal.exitCode !== 130) {
			stderrMessage = [terminal.failureMessage, stderrMessage].filter(Boolean).join("\n") || null;
		}
	} else if (result.abortReason !== null) {
		// An interrupted turn never answered, no matter what partial text or
		// internal error the abort left behind: nonzero exit, abort reason. It
		// was canceled, not failed, and its ledger row says so.
		terminal = { exitCode: 1, outcome: "canceled", status: "interrupted", failureMessage: result.abortReason };
		stderrMessage = result.abortReason;
	} else if (result.error) {
		const budgetCeiling = result.error.startsWith(`${SESSION_COST_CEILING_REASON}:`);
		// `--max-requests`/`--max-tool-calls` fired: a limit exit, as the cost ceiling is.
		const runCap = runCapStopCode(result.error);
		const limitDetail = budgetCeiling ? SESSION_COST_CEILING_REASON : runCap;
		// The window, not the route, ended the run: its own cause (FX-22a). A refused model route names its own (row 384).
		const detail =
			limitDetail ?? result.modelRouteRefusal?.code ?? (result.contextOverflow !== null ? "context_overflow" : undefined);
		terminal = failed(result.error, detail, limitDetail !== undefined ? SESSION_COST_CEILING_EXIT_CODE : 1);
		// Text mode printed the refusal's notice as it arrived; saying it twice
		// reads as two failures.
		stderrMessage =
			mode === "text" && result.admissionRefused
				? null
				: prefixHeadlessFailure(
						chat,
						result.error,
						result.admissionRefused || result.harnessStopped || result.contextOverflow === "guard",
					);
	} else if (result.outputExhausted && !result.sawTerminatingToolResult) {
		// The provider returned normally, but generation exhausted its budget.
		// Earlier chatter and partial prose cannot turn that terminal cause into
		// success. A later assistant message or terminating tool supersedes it.
		const failureMessage = result.thinkingOnlyLength
			? `pancode run: ${THINKING_LENGTH_STOP_REASON}`
			: "pancode run: output token limit reached (stopReason=length); generation incomplete. Consider resuming with a narrower task, lower reasoning effort, or a larger output budget.";
		terminal = failed(failureMessage);
		// Text mode printed the chat loop's notice for a thinking-only stop as it arrived.
		stderrMessage = mode === "text" && result.thinkingOnlyLength ? null : failureMessage;
		if (printedAnswer(result).length > 0) {
			answerMessage = settledAnswer(printedAnswer(result));
			answerState = "partial";
		}
	} else if (result.noAnswer !== null) {
		// Earlier chatter or a line of markup is not the answer the caller asked for, whatever it reads like.
		// Any narration written beside a tool call goes to stderr for a reader of the log, never stdout.
		const failureMessage = `pancode run: the turn ended without an answer. ${result.noAnswer}`;
		terminal = failed(failureMessage, "no_answer");
		const narration = Array.from(settledAnswer(result.narration));
		stderrMessage =
			narration.length > 0
				? `${failureMessage}\npancode run: last text before the tools ran: ${narration.length > 400 ? `${narration.slice(0, 399).join("")}…` : narration.join("")}`
				: failureMessage;
	} else if (result.operatorMemory !== null && result.text.length === 0 && !result.sawTerminatingToolResult) {
		// The prompt was only a remember or forget statement: it was stored (or refused) and no model was asked.
		if (result.operatorMemory.refused) {
			const failureMessage = `pancode run: ${result.operatorMemory.text}`;
			terminal = failed(failureMessage);
			stderrMessage = mode === "text" ? null : failureMessage;
		}
	} else if (result.text.length === 0 && !result.sawTerminatingToolResult) {
		const failureMessage = "pancode run: provider stream ended without an assistant response or terminal tool result";
		terminal = failed(failureMessage);
		stderrMessage = failureMessage;
	} else {
		// A normal provider stop does not erase an explicit limitation or a
		// block with no applied change. Judge settled tool outcomes, not prose
		// or the presence of a validation contract. Recovered failures may succeed.
		// A no-runner limitation stays in the declaration's limitations and fails nothing (row 382).
		const limited = runStats.incompleteLimitations > 0;
		const blockedWithoutChange = runStats.changeAsked && unmetWithoutChange(runStats);
		if (limited || blockedWithoutChange || (options.failOnNoop === true && headlessNoop(runStats))) {
			const failureMessage = limited
				? "pancode run: the agent recorded an explicit limitation; the task is incomplete"
				: noopFailureMessage(runStats, options.failOnNoop === true);
			terminal = failed(failureMessage, limited ? "limitation" : "noop");
			stderrMessage = failureMessage;
		}
		// CLI-13, schema v2 only: an answer that ends on calls it only wrote out did not finish (the turn-ending reading
		// `call_not_run`), so it fails as `no_answer`, which outranks noop and limitation (SPEC 6.5). v1 keeps exit 0.
		const callsNotRunFail = result.callsNotRun !== null && !result.sawTerminatingToolResult && runResultV2Active();
		if (callsNotRunFail) {
			const failureMessage = `pancode run: ${result.callsNotRun}`;
			terminal = failed(failureMessage, "no_answer");
			stderrMessage = failureMessage;
		}
		// The delegation failed after its workers ran. An earlier cause keeps the exit; this line still says where their
		// work is and how to land it. A run canceled through steer never explains the failure: steer runs between the main
		// agent's calls, so it reaches a detached run and not one a failed call waited for.
		const workerFailure =
			settlement.undelivered.length > 0
				? `pancode run: ${settlement.undelivered.length} dispatched worker(s) did not deliver: ${describeRuns(settlement.undelivered)}`
				: runStats.changeAsked && runStats.failedDispatch?.started === true && !changedWorkspace(runStats)
					? `pancode run: the delegated task failed (${runStats.failedDispatch.reason})`
					: null;
		if (workerFailure !== null && terminal.exitCode === 0) terminal = failed(workerFailure, "dispatched_worker_failed");
		appendStderr(workerFailure);
		if (terminal.exitCode === 0 && options.failOnVerify === true && verify?.some((check) => !check.passed)) {
			// The operator declared these checks as the run's acceptance gate, so a red one fails the run whoever broke it;
			// the base comparison (CLI-4) only says it was already red at the start.
			const failedChecks = verify
				.filter((check) => !check.passed)
				.map((check) =>
					check.unavailable !== undefined
						? `${check.command} (could not run: ${check.unavailable})`
						: verifyNotImplicated(check)
							? `${check.command} (already failing at the run's start)`
							: check.command,
				);
			const failureMessage = `pancode run: --fail-on-verify: ${failedChecks.length} check(s) did not pass: ${failedChecks.join("; ")}`;
			terminal = failed(failureMessage, "verify_failed");
			stderrMessage = failureMessage;
		}
		// The printed answer is the turn's replies; `finish` closes them without replacing them.
		const answer = printedAnswer(result);
		answerMessage = answer.length > 0 ? settledAnswer(answer) : null;
		// SPEC 6.8: an answer that still does not match outranks verify, noop and limitation (6.5 order); nothing
		// reaches stdout or `-o`. A match prints the validated JSON alone.
		if (structuredVerdict !== null && !structuredVerdict.ok) {
			const failureMessage = schemaMismatchMessage(structuredVerdict.errors);
			terminal = failed(failureMessage, "schema_mismatch");
			stderrMessage = failureMessage;
			answerMessage = null;
		} else if (structuredVerdict?.ok === true && terminal.exitCode === 0) {
			answerMessage = structuredVerdict.json;
		}
		if (terminal.exitCode === 0 && !runStats.changeAsked) appendStderr(blockedCallsNotice(runStats));
		// The answer stands, so the run still succeeds; the caller still learns that its last calls never ran.
		if (result.callsNotRun !== null && !result.sawTerminatingToolResult && !callsNotRunFail) {
			appendStderr(`pancode run: ${result.callsNotRun}`);
		}
		// ns:61: a worker the run canceled through steer did not fail it, but stderr still names it.
		if (settlement.canceled.length > 0) {
			appendStderr(
				`pancode run: ${settlement.canceled.length} dispatched worker(s) canceled through steer: ${describeRuns(settlement.canceled)}`,
			);
		}
	}
	// A yolo pause explains a cancelled turn, not a post-turn failure of an already finished answer.
	const halt =
		result.abortReason !== null && terminal.exitCode !== 0 && !termination.isShuttingDown()
			? (options.autonomyHalt?.() ?? null)
			: null;
	if (halt !== null) {
		const failureMessage = `pancode run: ${headlessHaltNotice(halt, options.autonomy?.() ?? null)}`;
		terminal = failed(
			failureMessage,
			autonomyHaltReason(halt),
			halt.kind === "judge"
				? AUTONOMY_JUDGE_STREAK_EXIT_CODE
				: halt.kind === "exploration"
					? EXPLORATION_STALLED_EXIT_CODE
					: AUTONOMOUS_CAP_EXIT_CODE,
			autonomyHaltCause(halt),
		);
		stderrMessage = failureMessage;
	}
	// The run stopped on a question nobody scripted, whatever the stopped turn left behind; a signal still outranks it.
	if (permissionStop !== null && !termination.isShuttingDown()) {
		terminal = failed(permissionStop, "permission_required", PERMISSION_REQUIRED_EXIT_CODE);
		stderrMessage = permissionStop;
		answerMessage = null;
		answerState = "final";
	}
	const unscripted = scripted !== undefined && !termination.isShuttingDown() ? scripted.unscripted() : null;
	if (scripted !== undefined && unscripted !== null) {
		const failureMessage = unscriptedRunMessage(scripted, unscripted);
		terminal = failed(failureMessage, "unscripted", UNSCRIPTED_EXIT_CODE);
		// The stop's own notice already told the operator, so the closing line does not say it again.
		stderrMessage = unscriptedStop?.told === true && unscriptedStop.text === failureMessage ? null : failureMessage;
		answerMessage = null;
		answerState = "final";
	}
	const preVerifyCompletion = chat.lastTurnCompletion?.() ?? sealCompletion(result.completion, []);
	const sealedCompletion =
		options.verify !== undefined
			? reconcileCompletionWithVerify(preVerifyCompletion, verify, options.verify.checks.length)
			: preVerifyCompletion;
	// M-4: an output the operator named is still absent at the seal, so the run did not succeed, whatever it claimed.
	if (terminal.exitCode === 0 && sealedCompletion.facts.includes("missing_output")) {
		const missing = sealedCompletion.unverified.filter((line) => line.startsWith("missing output: "));
		const failureMessage = `pancode run: ${missing.length > 0 ? missing.join("; ") : "missing output"}`;
		terminal = failed(failureMessage, "missing_output");
		appendStderr(failureMessage);
	}
	// SPEC C19, ruling 7: `done` and an undeclared run keep 0. Failed here, the closing line, the run record and the
	// envelope all say so.
	const { assessed } = sealedCompletion;
	if (
		terminal.exitCode === 0 &&
		options.exitCodeVerdict === true &&
		(assessed === "partly_done" || assessed === "not_done")
	) {
		const failureMessage = `pancode run: --exit-code: completion is ${assessed}`;
		terminal = failed(failureMessage, "incomplete");
		appendStderr(failureMessage);
	}
	return { terminal, stderrMessage, answerMessage, answerState, sealedCompletion };
}

/** Map a safety-layer autonomy halt to its headless CLI/JSON cause code (one naming convention per layer). */
function autonomyHaltCause(halt: AutonomyHalt): "judge_streak" | "exploration_stalled" | "autonomous_cap" {
	return halt.kind === "judge" ? "judge_streak" : halt.kind === "exploration" ? "exploration_stalled" : "autonomous_cap";
}
