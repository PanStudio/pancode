// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { join } from "node:path";
import { readDispatchScopeNotice } from "../../core/dispatch-scope-notice.js";
import { reminderGist } from "../../core/reminder-gist.js";
import { runOverrides, withRunOverrides } from "../../core/run-overrides.js";
import { isUnreportedUsageNotice } from "../../core/telemetry/pricing.js";
import { getTerminationCoordinator } from "../../core/termination.js";
import { ToolNames } from "../../core/tool-names.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { runStatusForOutcome } from "../../domains/dispatch/outcome.js";
import { runUsageFromCalls } from "../../domains/dispatch/run-call-usage.js";
import { newRunId } from "../../domains/dispatch/state.js";
import type { ToolCallStat } from "../../domains/dispatch/types.js";
import { readToolRounds } from "../../domains/dispatch/types.js";
import { standingDispatchRuns } from "../../domains/safety/observed-checks.js";
import { createRunEffectsRecorder, notRunCheckIds, type RunEffectsRecorder } from "../../domains/safety/run-effects.js";
import { formatStatedWait } from "../../domains/session/retry.js";
import { createRedactionTally, redactSecretsText } from "../../lib/secrets/redact.js";
import { redactFinalUrlCredentials, redactSecretString, redactUrlCredentials } from "../../lib/secrets/redaction.js";
import {
	messageCallSpends,
	type StructuredVerdict,
	structuredRepairConstraints,
	structuredRepairPrompt,
	validateStructuredAnswer,
} from "../../session-control/chat-loop/messages.js";
import type { ChatLoop } from "../../session-control/chat-loop.js";
import { openSteerChannel } from "../headless-steer.js";
import { flushRawStdout, writeRawStdout } from "../output-guard.js";
import { unscriptedRunMessage } from "../run-answers.js";
import {
	noteDispatchRunsV2,
	noteDispatchSupersededV2,
	noteMainRunV2,
	noteRunCompletion,
	noteStructuredV2,
	noteTextAnswer,
	runResultV2Active,
	runTextSummaryRequested,
	unpricedRoutesRefusalMessage,
	writeRunRefusal,
} from "../run-failure.js";
import { sealedFactsNotVerified } from "../run-output.js";
import {
	type DispatchedRunsSettlement,
	projectDispatchedRunOutcome,
	settleDispatchedRuns,
	settledRunEnvelopes,
	settledRunUsage,
} from "./headless-dispatched-runs.js";
import { createHeadlessJsonStream } from "./headless-json-stream.js";
import { formatHeadlessObservedLine, observeHeadlessRun } from "./headless-observed.js";
import {
	printedAnswer,
	recordRunEffect,
	recordToolEnd,
	resultFromEvent,
	turnEndAfterCitationCheck,
} from "./headless-run-events.js";
import {
	closeForcedMainAgentRow,
	countToolStats,
	type HeadlessStoredAnswer,
	type HeadlessTerminalOutcome,
	openRunningMainAgentRow,
	recordHeadlessMainAgentRun,
} from "./headless-run-record.js";
import type {
	HeadlessMainAgentOptions,
	HeadlessMainAgentResult,
	HeadlessMainAgentRunStats,
	HeadlessShutdownHooks,
} from "./headless-run-types.js";
import { noteRunUsageV2, runTextSummaryLine, runTextSummaryUsage } from "./headless-run-usage.js";
import { failedWrites, resolveHeadlessTerminalVerdict, toolTotals, writtenPaths } from "./headless-run-verdict.js";
import { createHeadlessJsonProjector } from "./json-stream.js";
import type { RunJsonVerifyResult } from "./run-json-schema.js";
import { formatHeadlessVerifyResult, runHeadlessVerifyChecks, verifyBaseOf } from "./run-verify.js";

function defaultShutdownHooks(): HeadlessShutdownHooks {
	const coordinator = getTerminationCoordinator();
	return {
		onDrain: (hook, drainOptions) => coordinator.onDrain(hook, drainOptions),
		onForceExit: (hook) => coordinator.onForceExit(hook),
		getExitCode: () => coordinator.getExitCode(),
		isShuttingDown: () => coordinator.getPhase() !== "idle",
	};
}

/** The run's effects recorder; its one git helper answer is handed to the host for its finish contract. */
function headlessRunEffects(options: HeadlessMainAgentOptions): RunEffectsRecorder {
	const runEffects = createRunEffectsRecorder(process.cwd(), {
		scratchRoots: options.scratchRoots ?? [],
		...(options.verify ? { sessionVerifiers: options.verify.checks } : {}),
	});
	options.onRunGitHelpers?.(process.cwd(), runEffects.gitHelpers);
	return runEffects;
}

/** The dispatch runs whose checks stand at the end of the run, read with the run's own git helper answer. */
function headlessDispatchRuns(
	options: HeadlessMainAgentOptions,
	entriesBefore: number,
	runEffects: RunEffectsRecorder,
): string[] {
	if (options.readEntries === undefined) return [];
	const entries = options.readEntries();
	return standingDispatchRuns(entries, entriesBefore, process.cwd(), options.scratchRoots ?? [], runEffects.gitHelpers);
}

/** How every line this run writes to stderr starts. */
const RUN_STDERR_PREFIX = "pancode run: ";
/** Drain allowance for sealing an interrupted run (usage lookup, locked ledger write, stdout flush). */
const SEAL_SHUTDOWN_MS = 5_000;

function createInitialHeadlessResult(): HeadlessMainAgentResult {
	return {
		outputExhausted: false,
		text: "",
		narration: "",
		answerEntries: [],
		error: null,
		sawTerminatingToolResult: false,
		completion: null,
		abortReason: null,
		lastNotice: null,
		operatorMemory: null,
		noAnswer: null,
		callsNotRun: null,
		admissionRefused: false,
		harnessStopped: false,
		contextOverflow: null,
		modelRouteRefusal: null,
		thinkingOnlyLength: false,
		citationCheckedAnswer: null,
	};
}

function createInitialHeadlessStats(options: HeadlessMainAgentOptions): HeadlessMainAgentRunStats {
	return {
		toolRounds: [],
		toolStats: new Map<string, ToolCallStat>(),
		pendingCapabilities: new Map(),
		readingCalls: new Set(),
		pendingVerifyCalls: new Map(),
		verifyCalls: [],
		runEffects: headlessRunEffects(options),
		skillActivations: [],
		calls: [],
		seenAttempts: new Set(),
		decisions: { allowed: 0, blocked: 0, guardBlocked: 0, permissionRequested: 0 },
		blockedAttempts: [],
		blockedAttemptsTruncated: 0,
		guardBlockedAttempts: [],
		permissionRequestedAttempts: [],
		permissionRequestedByTool: new Map<string, number>(),
		judgeAllowedAttempts: [],
		reportPaths: new Set(),
		mergedTaskWorktrees: 0,
		delegatedChangedPaths: new Set(),
		mutatingSucceeded: false,
		readOnly: options.constraints?.readOnly === true,
		unresolvedBlocks: new Set<string>(),
		failedDispatch: null,
		// A read-only run can change nothing, so like an answer turn it asked for no change (C-1).
		changeAsked:
			options.constraints?.readOnly !== true &&
			options.constraints?.mode !== "answer" &&
			options.constraints?.mode !== "proposal",
		incompleteLimitations: 0,
	};
}

export async function runHeadlessMainAgent(chat: ChatLoop, options: HeadlessMainAgentOptions): Promise<number> {
	/** The unscripted question that stopped the turn, and whether its cancel notice already told the operator. */
	let unscriptedStop = null as { text: string; told: boolean } | null;
	if (runOverrides().requirePriced === true) {
		const delegating = options.constraints?.delegation !== "forbidden";
		const unpriced = options.unpricedRoutes?.(delegating ? "delegating" : "main") ?? [];
		if (unpriced.length > 0) {
			writeRunRefusal(unpricedRoutesRefusalMessage(unpriced, delegating), "not_configured");
			return 2;
		}
	}
	// Children need the authoritative parent before submit can invoke dispatch.
	// The terminal writer reuses this identity whichever settlement path wins.
	const runId = newRunId();
	noteMainRunV2({
		runId,
		sessionReady: true,
		...(options.sessionCostCeilingUsd ? { sessionCeilingUsd: options.sessionCostCeilingUsd() } : {}),
	});
	if (options.costCap !== undefined) noteMainRunV2({ unpricedRoutes: options.costCap.unpricedRoutes });
	const mode = options.mode ?? "text";
	const startedAt = new Date().toISOString();
	// CLI-4: the commit the run starts from is the base a failing `--verify` check is replayed on.
	const verifyBase = options.verify !== undefined ? verifyBaseOf(process.cwd()) : null;
	let result: HeadlessMainAgentResult = createInitialHeadlessResult();
	// Schema v2's `result.text` and `-o` read the one printed answer text mode prints (CLI-P43).
	noteMainRunV2({
		answer: () =>
			redactFinalUrlCredentials(printedAnswer(result), result.sawTerminatingToolResult || !result.outputExhausted),
	});
	const runStats: HeadlessMainAgentRunStats = createInitialHeadlessStats(options);
	// The ledger row is this run's accounting, so it has to exist on the costly
	// failure paths too. Two callers can reach it: the turn's own completion
	// path, and the coordinated shutdown a SIGINT/SIGTERM starts. The signal
	// handler exits the process from inside shutdown, strictly before the
	// awaited submit resumes, so an interrupted run seals here in the drain
	// phase instead of losing the whole run's usage. Whichever caller arrives
	// first seals; the other awaits that same seal.
	let sealed: Promise<void> | null = null;
	/** How the seal says the run ended; a forced exit closes the row with it. */
	let sealedTerminal: HeadlessTerminalOutcome | null = null;
	let entriesBefore = 0;
	// The running ledger row, opened at the first loop event after the route resolved (C-13).
	let runningRow: Promise<void> | null = null;
	const recordRun = (
		terminal: HeadlessTerminalOutcome,
		acceptance: ReadonlyArray<RunJsonVerifyResult> | null = null,
		stoppedChecks: ReadonlyArray<{ id: string; command: string }> = [],
		answer: HeadlessStoredAnswer | null = null,
	): Promise<void> => {
		if (sealed !== null) return sealed;
		sealedTerminal = terminal;
		const endedAt = new Date().toISOString();
		sealed = (async () => {
			// Settlement updates the running row, so it waits for that row to be on disk.
			await runningRow;
			// A read model that cannot answer leaves the message fold for the row; the run still settles (#434).
			const calls = (await options.runUsage?.(startedAt).catch(() => null)) ?? null;
			if (calls !== null && runResultV2Active()) await noteRunUsageV2(options, startedAt, calls);
			if (runTextSummaryRequested()) {
				const summary = await runTextSummaryUsage(options, startedAt);
				const usage = summary.total ?? calls ?? runUsageFromCalls(runStats.calls);
				process.stderr.write(runTextSummaryLine(chat.getSessionId(), terminal.outcome, usage, summary.workers));
			}
			const dispatchRuns = headlessDispatchRuns(options, entriesBefore, runStats.runEffects);
			await recordHeadlessMainAgentRun({
				runId,
				chat,
				task: options.prompt,
				startedAt,
				endedAt,
				terminal,
				stats: runStats,
				calls,
				...(options.costCap !== undefined ? { costCap: options.costCap } : {}),
				acceptance,
				stoppedChecks,
				dispatchRuns,
				...(answer !== null ? { answer } : {}),
			});
		})().catch((error: unknown) => {
			process.stderr.write(
				`pancode run: run ledger write failed: ${error instanceof Error ? error.message : String(error)}\n`,
			);
		});
		return sealed;
	};
	const termination = options.shutdown ?? defaultShutdownHooks();
	// A shutdown that aborts the turn also resolves the awaited submit, so the
	// completion path and this hook race. Interruption is a fact both read from
	// the coordinator rather than a winner of that race: whichever seals first
	// seals the same canceled outcome.
	const interruptedTerminal = (): HeadlessTerminalOutcome =>
		options.deadline?.expired() === true
			? {
					exitCode: termination.getExitCode(),
					outcome: "timed_out",
					// The status a dispatched worker's timed_out run settles with.
					status: runStatusForOutcome("timed_out"),
					failureMessage: `pancode run: timed out after ${options.deadline.seconds}s (--timeout)`,
				}
			: {
					exitCode: termination.getExitCode(),
					outcome: "canceled",
					status: "interrupted",
					failureMessage: result.abortReason ?? "pancode run: interrupted before the turn completed",
				};
	const jsonStream = createHeadlessJsonStream({ mode, startedAt, options, chat, runStats });
	const { segmentFrame, writeMainFrame, writeJsonHeader, writeVerifyFrame, writeRunEnd, flushFrames } = jsonStream;

	let unusedAnswersWritten = false;
	const writeUnusedAnswers = (): void => {
		if (unusedAnswersWritten || options.answers === undefined) return;
		unusedAnswersWritten = true;
		for (const entry of options.answers.unused()) {
			process.stderr.write(`${RUN_STDERR_PREFIX}--answers unused rule: ${entry.rule}\n`);
		}
	};

	// A shutdown seals the `--verify` checks that finished with their results and the rest as stopped by it. The checks
	// run in flag order and stop at a shutdown, so the finished ones are a prefix. Null: the checks' drain overran its
	// budget, so which finished is unknown and none is sealed.
	const sealInterruptedRun = async (finished: ReadonlyArray<RunJsonVerifyResult> | null = []): Promise<void> => {
		await flushFrames();
		const interrupted = interruptedTerminal();
		writeUnusedAnswers();
		writeRunEnd(interrupted);
		await flushFrames();
		await recordRun(interrupted, finished, finished === null ? [] : stoppedVerifyChecks(finished));
		// A timeout or signal exits after this hook, so a reader that is behind still gets whole lines and the run_end.
		await flushRawStdout();
	};
	// `run --verify` checks, once started; a shutdown during them seals from a hook behind their own drain (CLI-P8).
	let verifyRun: Promise<RunJsonVerifyResult[]> | null = null;
	const stoppedVerifyChecks = (finished: ReadonlyArray<RunJsonVerifyResult>) =>
		options.verify?.checks.slice(finished.length) ?? [];
	// Registered after the composition root's chat drain hook, which disposes
	// the loop and awaits settlement, so the stats folded below are final by
	// the time this runs. Queued frames reach stdout before the seal.
	termination.onDrain(
		async () => {
			if (verifyRun === null) await sealInterruptedRun();
		},
		{ timeoutMs: SEAL_SHUTDOWN_MS },
	);
	// A second signal exits before that hook has settled the run, or between a finished run's record and its row.
	termination.onForceExit?.(() =>
		closeForcedMainAgentRow(runId, sealedTerminal ?? interruptedTerminal(), runStats.calls),
	);

	if (mode === "json" && options.routeNotice) {
		writeMainFrame({ type: "notice", level: "info", surface: "transcript", text: options.routeNotice });
	}
	// A text-mode run has no `session` event, so the id a later `--session`
	// would name is written to stderr the moment it exists. Stdout stays the
	// assistant's answer alone.
	let textSessionIdWritten = false;
	const writeTextSessionId = (): void => {
		if (textSessionIdWritten || mode !== "text") return;
		const sessionId = chat.getSessionId();
		if (sessionId === null) return;
		textSessionIdWritten = true;
		process.stderr.write(`pancode run: session ${sessionId}\n`);
	};
	const jsonProjector = createHeadlessJsonProjector();
	// The cost cap's no-usage notice, repeated once in the exit summary when it fired this run.
	let unreportedUsage: string | null = null;
	/** `--on-permission fail`: the message of the first ask this headless run refused. */
	let permissionStop: string | null = null;
	const unsubscribe = chat.onEvent((event) => {
		writeTextSessionId();
		if (runningRow === null && chat.lastRunSnapshot?.()) {
			runningRow = openRunningMainAgentRow(runId, chat, options.prompt, startedAt).catch((error: unknown) => {
				process.stderr.write(
					`pancode run: running ledger row write failed: ${error instanceof Error ? error.message : String(error)}\n`,
				);
			});
		}
		if (mode === "json") {
			const messages = event.type === "agent_end" ? event.messages : [];
			const frames = jsonProjector
				.project(event)
				.map((frame) => segmentFrame(turnEndAfterCitationCheck(frame, result.citationCheckedAnswer), messages));
			writeJsonHeader(true);
			for (const frame of frames) writeMainFrame(frame);
		}
		if (mode === "text" && event.type === "retry_status" && event.status.phase === "scheduled") {
			const { attempt, delayMs = 0, retryAfterMs } = event.status;
			if (delayMs >= 5000 || attempt % 5 === 0) {
				const wait = formatStatedWait(delayMs);
				const what = retryAfterMs !== undefined ? `provider asked to wait ${wait}` : `waiting ${wait}`;
				process.stderr.write(`pancode run: ${what}, retrying (${attempt})\n`);
			}
		}
		if (mode === "text" && event.type === "notice" && event.surface === "transcript") {
			// A reminder is written to the model; the operator gets the one-line gist the TUI shows.
			const text =
				event.source === "reminder"
					? `reminder to the model: ${reminderGist(event.text.replace(/^\s*\[PanCode\]\s*/u, ""))}`
					: event.text;
			// A stop reason this run wrote, such as an unscripted question, already carries the prefix.
			const line = text.startsWith(RUN_STDERR_PREFIX) ? text.slice(RUN_STDERR_PREFIX.length) : text;
			if (unscriptedStop !== null && text.trim() === unscriptedStop.text) unscriptedStop.told = true;
			process.stderr.write(`${RUN_STDERR_PREFIX}${redactUrlCredentials(line)}\n`);
		}
		if (event.type === "notice" && unreportedUsage === null && isUnreportedUsageNotice(event.text))
			unreportedUsage = event.text;
		recordRunEffect(runStats.runEffects, event);
		const asksBefore = runStats.decisions.permissionRequested;
		recordToolEnd(runStats, event);
		// `--on-permission fail`: the first refused ask stops the turn once that call settles (SPEC 6.4).
		if (
			options.onPermission === "fail" &&
			permissionStop === null &&
			runStats.decisions.permissionRequested > asksBefore
		) {
			const tool = (event as { toolName?: unknown }).toolName;
			permissionStop = `pancode run: --on-permission fail: ${typeof tool === "string" ? tool : "a tool call"} needed approval that a headless run cannot give`;
			chat.cancel({ reason: permissionStop, atToolBoundary: true });
		}
		if (event.type === "message_end") {
			if (event.message.role === "assistant") runStats.toolRounds.push(...readToolRounds(event.message));
			// Usage is accrued per completed assistant message, the one place a
			// token count appears exactly once. Accruing at `agent_end` instead
			// loses everything the process was told when a run is interrupted
			// mid-segment, and a headless turn spans several agent segments
			// (middleware nudges and finish-contract reprompts start new agent
			// runs), so nothing here may key on the last segment alone.
			for (const call of messageCallSpends(event.message, chat.lastRunSnapshot?.()?.pricedBy ?? "none")) {
				if (call.attemptId !== undefined) {
					if (runStats.seenAttempts.has(call.attemptId)) continue;
					runStats.seenAttempts.add(call.attemptId);
				}
				if (call.disposition !== "never_sent") runStats.calls.push(call);
			}
		}
		result = resultFromEvent(event, result);
		// A judge can interrupt a partial response immediately. Its footer notice is then the only interrupt notice:
		// settlement keeps the aborted assistant instead of writing a synthetic transcript closure.
		if (
			event.type === "notice" &&
			event.key === "turn.interrupted" &&
			event.surface === "footer" &&
			options.autonomyHalt?.()?.kind === "judge"
		)
			result.abortReason = redactUrlCredentials(event.text);
	});

	const unsubscribeScopeNotices = options.scopeNotices?.((payload) => {
		const notice = readDispatchScopeNotice(payload);
		if (notice === null) return;
		if (mode === "json") {
			writeJsonHeader(true);
			writeMainFrame({ type: "dispatch_scope_notice", ...notice });
			return;
		}
		process.stderr.write(`pancode run: ${notice.message}\n`);
	});

	// The first question the answers file does not script stops the turn once the call that asked it settles,
	// so an extension still hears its step cancelled as unscripted before the run ends.
	const scripted = options.answers;
	const unsubscribeUnscripted = scripted?.onUnscripted((question) => {
		unscriptedStop = { text: unscriptedRunMessage(scripted, question), told: false };
		chat.cancel({ reason: unscriptedStop.text, atToolBoundary: true });
	});
	const cleanupSteer = options.steerChannel ? openSteerChannel(options.steerChannel, chat, options.reload) : undefined;
	// `--output-schema`: null until judged, and when the turn ended in a way that already has its own cause.
	// Assigned inside the submit callback, so the declared type is kept rather than narrowed to its initial null.
	let structuredVerdict = null as StructuredVerdict | null;
	const structuredCandidate = (): string => redactFinalUrlCredentials(printedAnswer(result), true);
	const structuredAnswerReady = (): boolean =>
		!termination.isShuttingDown() &&
		permissionStop === null &&
		result.abortReason === null &&
		result.error === null &&
		!(result.outputExhausted && !result.sawTerminatingToolResult) &&
		result.noAnswer === null &&
		(result.text.length > 0 || result.sawTerminatingToolResult);
	try {
		const submitOptions = {
			...(options.display ? { display: options.display } : {}),
			...(options.constraints ? { constraints: options.constraints } : {}),
			hostRun: { runId, lineage: { parentRunId: null, rootRunId: runId, depth: 0, attempt: 0 } },
			...(options.images && options.images.length > 0 ? { images: options.images } : {}),
			...(options.workingContextPaths && options.workingContextPaths.length > 0
				? { workingContextPaths: options.workingContextPaths }
				: {}),
			...(options.pendingSkillRequests && options.pendingSkillRequests.length > 0
				? { pendingSkillRequests: options.pendingSkillRequests }
				: {}),
		};
		// Sampling flags ride the scoped run-overrides transport for the turn;
		// see core/run-overrides.ts.
		entriesBefore = options.readEntries?.().length ?? 0;
		await withRunOverrides(
			options.sampling && Object.keys(options.sampling).length > 0 ? { sampling: { ...options.sampling } } : {},
			async () => {
				await chat.submit(options.prompt, Object.keys(submitOptions).length > 0 ? submitOptions : undefined);
				// A triage stop interrupts this submit and delivers its message as a run of its own (bt-41).
				await chat.whenIdle();
				const schema = options.outputSchema;
				if (schema === undefined) return;
				// SPEC 6.8: the host judges only an answer the run would otherwise print; any other ending keeps its cause.
				structuredVerdict = structuredAnswerReady() ? await validateStructuredAnswer(schema, structuredCandidate()) : null;
				if (structuredVerdict === null || structuredVerdict.ok || (options.autonomyHalt?.() ?? null) !== null) return;
				// One repair turn in the same run and session, under a tool ceiling of none; its requests count toward
				// --max-requests and its spend toward --max-cost-usd like any other turn of the run.
				await chat.submit(structuredRepairPrompt(structuredVerdict.errors), {
					...submitOptions,
					requestContinuation: true,
					constraints: structuredRepairConstraints(options.constraints),
				});
				await chat.whenIdle();
				structuredVerdict = structuredAnswerReady() ? await validateStructuredAnswer(schema, structuredCandidate()) : null;
			},
		);
	} finally {
		if (mode === "json") writeJsonHeader(true, true);
		if (cleanupSteer) {
			cleanupSteer();
		}
		unsubscribeScopeNotices?.();
		unsubscribeUnscripted?.();
		unsubscribe();
	}
	// Detached workers and the collectives this run opened outlive the turn but not the process, so wait for them via the
	// event-driven collectives view + terminal run events while a deadline can still fire (R34).
	const collectivesWait = options.collectives?.() ?? null;
	const settlement: DispatchedRunsSettlement = options.dispatch
		? await settleDispatchedRuns(options.dispatch, runId, startedAt, () => termination.isShuttingDown(), {
				supersede: runResultV2Active(),
				...(collectivesWait !== null ? { collectives: collectivesWait } : {}),
			})
		: { runs: [], live: [], undelivered: [], canceled: [], superseded: [] };
	const settledIds = runResultV2Active() ? settlement.runs.map((run) => run.id) : [];
	noteDispatchRunsV2(
		settlement.runs.map(projectDispatchedRunOutcome),
		settledIds.length > 0 ? settledRunEnvelopes(settledIds, pancodeStateDir()) : new Map(),
		settledIds.length > 0 ? settledRunUsage(settledIds, pancodeStateDir()) : new Map(),
	);
	if (settlement.superseded.length > 0) noteDispatchSupersededV2(settlement.superseded.map(projectDispatchedRunOutcome));
	if (mode === "json" && (settlement.live.length > 0 || settlement.undelivered.length > 0)) {
		writeJsonHeader(true);
		writeMainFrame({
			type: "dispatch_settlement",
			live: settlement.live.map(projectDispatchedRunOutcome),
			undelivered: settlement.undelivered.map(projectDispatchedRunOutcome),
		});
	}
	// An interrupted turn has nothing to accept, and a shutdown stops the checks. The deadline stays armed
	// through them: its expiry starts the shutdown, whose drain aborts the check in flight (CLI-P6).
	let verify: RunJsonVerifyResult[] | null = null;
	if (options.verify !== undefined && !termination.isShuttingDown() && result.abortReason === null) {
		const onForceExit = termination.onForceExit?.bind(termination);
		verifyRun = runHeadlessVerifyChecks(
			{ ...options.verify, base: verifyBase, scratchDir: join(pancodeStateDir(), "scratch", runId) },
			{
				onDrain: (hook, drainOptions) => {
					termination.onDrain(hook, drainOptions);
					// That drain has stopped the check in flight, so the frame lists the checks that finished, before
					// run_end (CLI-P8). A drain past its budget leaves the frame out rather than the run_end.
					termination.onDrain(
						async () => {
							const stopped = new Promise<null>((resolve) => setImmediate(() => resolve(null)));
							const finished = await Promise.race([(verifyRun ?? stopped).catch(() => null), stopped]);
							writeVerifyFrame(finished);
							await sealInterruptedRun(finished);
						},
						{ timeoutMs: SEAL_SHUTDOWN_MS },
					);
				},
				...(onForceExit !== undefined ? { onForceExit } : {}),
			},
		);
		verify = await verifyRun;
	}
	// The turn, any repair turn and the checks have settled. Nothing between here and the seal yields to a
	// timer, so a deadline that has not fired by now never will, and one that
	// did has already put the coordinator into shutdown, which the first branch
	// below reads.
	options.deadline?.settle();
	if (verify !== null && mode === "text") {
		for (const check of verify) process.stderr.write(`${formatHeadlessVerifyResult(check)}\n`);
	}

	const observed =
		options.readEntries !== undefined
			? observeHeadlessRun({
					entries: options.readEntries(),
					start: entriesBefore,
					effects: runStats.runEffects.snapshot(),
					toolCalls: countToolStats(runStats.toolStats),
					refused: toolTotals(runStats.toolStats).blocked,
					failed: toolTotals(runStats.toolStats).failed,
					failedWrites: failedWrites(runStats),
					writes: writtenPaths(runStats),
					workspaceRoot: process.cwd(),
					scratchRoots: options.scratchRoots ?? [],
					gitHelpers: runStats.runEffects.gitHelpers,
				})
			: null;
	const resolvedVerdict = resolveHeadlessTerminalVerdict({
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
	});
	const { terminal, stderrMessage, answerState, sealedCompletion } = resolvedVerdict;
	let { answerMessage } = resolvedVerdict;
	const exitCode = terminal.exitCode;
	// A verify check whose latest receipt sealed could-not-run judged nothing: the run lists it as not run (L10).
	const notRunLines = notRunCheckIds(runStats.runEffects.snapshot()).map(
		(check) =>
			`not run: ${ToolNames.Verify} ${redactSecretsText(redactSecretString(redactUrlCredentials(check)), createRedactionTally())}`,
	);
	// Fleet design 4.3: the envelope carries the host's seal of the typed declaration, never a reading of the answer:
	// the claim, its assessment from the turn's facts, and state = assessed.
	noteRunCompletion({
		declared: sealedCompletion.declared,
		claimed: sealedCompletion.claimed,
		assessed: sealedCompletion.assessed,
		state: sealedCompletion.assessed,
		...(sealedCompletion.facts.length > 0 ? { facts: sealedCompletion.facts } : {}),
		limitations: sealedCompletion.limitations,
		unverified: [...new Set([...sealedCompletion.unverified, ...notRunLines])],
		...(sealedCompletion.remaining !== undefined ? { remaining: sealedCompletion.remaining } : {}),
	});
	if (options.outputSchema !== undefined) {
		noteStructuredV2({
			enforcedBy: "host",
			...(structuredVerdict?.ok === true && (exitCode === 0 || terminal.outcomeDetail === "incomplete")
				? { structured: structuredVerdict.value, json: structuredVerdict.json }
				: {}),
			...(structuredVerdict !== null && !structuredVerdict.ok ? { errors: structuredVerdict.errors } : {}),
		});
	}
	const autonomy = mode === "json" ? (options.autonomy?.() ?? null) : null;
	if (autonomy !== null) {
		writeJsonHeader(true);
		writeMainFrame({ type: "autonomy", ...autonomy });
	}
	writeVerifyFrame(verify);

	if (answerMessage !== null) {
		// CLI-P42: a run the observation pool stopped says so after its answer, as `run --agent` prints its limits.
		const notVerified = options.outputSchema === undefined ? sealedFactsNotVerified(sealedCompletion.facts) : "";
		if (notVerified.length > 0) answerMessage = `${answerMessage}\n${notVerified.replace(/\n$/u, "")}`;
	}
	const storedAnswer = answerMessage !== null ? { text: answerMessage, state: answerState } : null;

	await flushFrames();
	// A shutdown seals what the drain would, whichever of this path and the drain arrives first.
	if (termination.isShuttingDown())
		await recordRun(terminal, verify ?? [], stoppedVerifyChecks(verify ?? []), storedAnswer);
	else await recordRun(terminal, verify, [], storedAnswer);

	if (stderrMessage !== null) {
		process.stderr.write(`${stderrMessage}\n`);
	}
	if (answerMessage !== null && mode === "text") {
		// CLI-P22: text mode's `-o` holds exactly these bytes; a v1 or v2 JSON run reads its answer from its frames.
		noteTextAnswer(answerMessage);
		writeRawStdout(`${answerMessage}\n`);
	}
	// What the harness saw, beside the model's account; stdout stays the answer and the exit code is unchanged.
	const observedLine =
		observed !== null && mode === "text"
			? formatHeadlessObservedLine({
					...observed,
					noChecksDeclared: sealedCompletion.facts.includes("no_checks_declared"),
					unvalidated: sealedCompletion.facts.includes("unvalidated_mutation"),
					...(sealedCompletion.assessed !== "unknown" ? { completion: sealedCompletion.assessed } : {}),
				})
			: null;
	if (observedLine !== null) process.stderr.write(`${observedLine}\n`);
	if (unreportedUsage !== null && mode === "text")
		process.stderr.write(`pancode run: ${redactUrlCredentials(unreportedUsage)}\n`);
	writeUnusedAnswers();
	if (mode === "json") writeJsonHeader(true, true);
	writeRunEnd(terminal, answerState);
	await flushFrames();
	await flushRawStdout();
	return exitCode;
}
