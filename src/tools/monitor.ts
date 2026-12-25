// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import {
	cloneRunToolBudgetEnvelope,
	formatBudgetPolicy,
	formatBudgetReasons,
	formatBudgetRequest,
	formatEffectiveBudget,
} from "../core/run-budget-envelope.js";
import { renderFactField, renderPricing } from "../core/telemetry/render.js";
import {
	isPartialWorkOutcomeCode,
	PARTIAL_WORK_LABEL,
	PARTIAL_WORK_SHORT_LABEL,
	runRecordEnded,
	runRecordWord,
} from "../core/views/run-lifecycle.js";
import { pancodeStateDir } from "../core/xdg.js";
import { collectiveGrants, pendingGrants } from "../domains/agentives/index.js";
import type { DispatchContract } from "../domains/dispatch/contract.js";
import { isFleetRootId } from "../domains/dispatch/fleet-root-record.js";
import type { FleetRunLauncher } from "../domains/dispatch/fleet-run-launcher.js";
import { shownAnswerBytes } from "../domains/dispatch/handback.js";
import { type DispatchOwnership, dispatchOwnerOf, dispatchOwnership } from "../domains/dispatch/ownership.js";
import type { RunEnvelope } from "../domains/dispatch/types.js";
import { summarizeTrustStatus, trustStateWord } from "../domains/evidence/trust-projection.js";
import { inspectRunTrustStatus } from "../domains/evidence/trust-status.js";
import { readRunRecord } from "../domains/telemetry/index.js";
import type { BackgroundWork } from "./background-work.js";
import { BACKGROUND_SHELL_PREFIX, backgroundShellLabel } from "./background-work.js";
import type { BuiltinToolSurface } from "./builtin-tool-catalog.js";
import type { DispatchRunEventRegistry } from "./dispatch-run-events.js";
import {
	collectiveRequestsAwaitingMain,
	grantRequestLines,
	pendingRequestsFor,
	requestsAwaitingMain,
} from "./grant-request-text.js";
import type { JobOperations } from "./job-types.js";
import { collectBackgroundShell, collectRuns, durableRunEvidence } from "./monitor-collect.js";
import { monitorFleetRoot } from "./monitor-fleet.js";
import { listJobMonitor, runJobMonitor } from "./monitor-jobs.js";
import { monitorToolSurface } from "./monitor-surface.js";
import {
	cacheWaitSliceMs,
	OPERATOR_MAIL_YIELD_TEXT,
	type OperatorMailChannel,
	type ToolInvokeOptions,
} from "./registry/contract.js";
import type { ToolResult } from "./tool-spec.js";
import { truncateUtf8 } from "./truncate-utf8.js";
import type { FinishedRun } from "./worker-evidence.js";

/**
 * The monitor tool: read-only visibility into known synchronous and detached
 * dispatched runs. The interactive operator/TUI can inspect an active sync
 * run through the dispatch contract; parent-model mid-run observation requires
 * detach because a sequential synchronous dispatch call auto-waits. mode=list
 * enumerates this session's runs, status reports one run's state and progress counters, peek
 * returns the bounded tail of a run's recent events buffered in this process,
 * tools answers what a run executed (its tool calls with outcomes, plus the
 * per-tool totals it settled),
 * record returns the run's settled record and seal verdict, wait observes one run for a bounded
 * time until it is terminal or the timeout fires (it never cancels anything;
 * steer action=cancel stops a run), collect is the batch barrier: a pending
 * snapshot while runs are in flight, full results once every run is terminal.
 * Built strictly on the dispatch domain's ledger, live snapshot, durable
 * batch records, and sealed run records, so wait and collect work
 * across session resume.
 *
 * Those stores are machine-wide, so every mode checks the row against this
 * session first (ownership.ts): list and collect see only what this session
 * dispatched, and the single-run modes read runs of this session or this
 * project. A run another project dispatched is refused by name rather than
 * reported unknown, so the model stops asking about it.
 */

const LIST_LIMIT = 20;
const PEEK_MAX_BYTES = 8 * 1024;
const RECORD_MAX_BYTES = 14 * 1024;
/** The answer leads a record and the JSON takes what is left, so the whole stays under the 16 KiB summary bound. */
const WAIT_DEFAULT_TIMEOUT_MS = 60_000;
const WAIT_MAX_TIMEOUT_MS = 10 * 60_000;
/**
 * Collect blocks while its runs are in flight. A non-blocking collect answered
 * "collect again later" instantly, so a coordinator polling it tripped the
 * identical-call loop guard on the third call and lost its tools for the turn
 * (D3). It waits as long as a blocking dispatch would: workers ran 234 s at the
 * median and 460 s at p90 overnight, so a 30 s default sent a model back to
 * collect eight times for a median run, one model round each.
 */
const COLLECT_DEFAULT_TIMEOUT_MS = WAIT_MAX_TIMEOUT_MS;

export interface MonitorToolDeps {
	dispatch: DispatchContract;
	runEvents?: Pick<DispatchRunEventRegistry, "eventTail">;
	jobs?: JobOperations;
	/** The session's fleet launcher, told when a model-started root's result is collected. */
	fleetRuns?: Pick<FleetRunLauncher, "markCollected">;
	/** Background `bash` commands owned by this session (#58). */
	backgroundWork?: BackgroundWork;
}

/** A revision fence retains changes that land while a durable snapshot is being read. */
function observeDispatchChanges(
	dispatch: DispatchContract,
	operatorMail?: OperatorMailChannel,
): {
	revision(): number;
	mailPending(): boolean;
	wait(revision: number, timeoutMs: number, signal: AbortSignal | undefined): Promise<void>;
	dispose(): void;
} {
	let revision = 0;
	let wake: (() => void) | null = null;
	let mailWoken = false;
	const changed = (): void => {
		revision += 1;
		wake?.();
	};
	const onMail = (): void => {
		mailWoken = true;
		changed();
	};
	const unsubscribes: Array<() => void> = [];
	try {
		if (dispatch.subscribeChanges) unsubscribes.push(dispatch.subscribeChanges(changed));
		if (dispatch.grants) unsubscribes.push(dispatch.grants.onPending(changed));
		if (operatorMail) {
			unsubscribes.push(operatorMail.subscribe(onMail));
			if (operatorMail.hasPendingSteer()) mailWoken = true;
		}
	} catch (error) {
		for (const unsubscribe of unsubscribes) unsubscribe();
		throw error;
	}
	return {
		revision: () => revision,
		mailPending: () => mailWoken && (operatorMail?.hasPendingSteer() ?? true),
		wait(observed, timeoutMs, signal) {
			if (observed !== revision || signal?.aborted) return Promise.resolve();
			return new Promise<void>((resolve) => {
				const finish = (): void => {
					clearTimeout(timer);
					signal?.removeEventListener("abort", finish);
					wake = null;
					resolve();
				};
				const timer = setTimeout(finish, timeoutMs);
				wake = finish;
				signal?.addEventListener("abort", finish, { once: true });
				if (observed !== revision || signal?.aborted) finish();
			});
		},
		dispose() {
			for (const unsubscribe of unsubscribes.splice(0)) unsubscribe();
			wake?.();
		},
	};
}

function runLine(run: RunEnvelope): string {
	const state = isPartialWorkOutcomeCode(run.outcomeCode) ? PARTIAL_WORK_SHORT_LABEL : (run.outcome ?? run.status);
	return `- ${run.id} agent=${run.agentId} state=${state} host=${run.host?.id ?? "local"} started=${run.startedAt} tokens=${renderFactField(run.spend.totalTokens)}`;
}

function ownershipFor(deps: MonitorToolDeps, options: ToolInvokeOptions | undefined): DispatchOwnership {
	return dispatchOwnership(dispatchOwnerOf(deps.dispatch, options?.sessionId));
}

/** The refusal for a run this session may not read, or null when it may. */
function unseenRunError(ownership: DispatchOwnership, requestedId: string, run: RunEnvelope | null): ToolResult | null {
	if (run === null || ownership.seesRun(run)) return null;
	return {
		kind: "error",
		message: `monitor: run '${requestedId}' belongs to another project; only sessions in that project can inspect it`,
	};
}

/**
 * This session's runs only. It used to fall back to every session's runs when
 * this one had none, and because worker runs never recorded their session it
 * always did: a fresh session was handed another project's run ids and
 * receipt paths as if they were its own.
 */
function listRuns(deps: MonitorToolDeps, options: ToolInvokeOptions | undefined): ToolResult {
	let runs: ReadonlyArray<RunEnvelope>;
	try {
		runs = deps.dispatch.listRuns();
	} catch (err) {
		return { kind: "error", message: `monitor: ${err instanceof Error ? err.message : String(err)}` };
	}
	const ownership = ownershipFor(deps, options);
	const scoped = runs.filter((run) => ownership.readsRun(run));
	const shown = scoped.slice(0, LIST_LIMIT);
	if (shown.length === 0) {
		return {
			kind: "ok",
			output: "No dispatched runs recorded for this session.",
			details: { mode: "list", runCount: 0 },
		};
	}
	const lines = [`dispatched runs (this session, newest first, ${shown.length} of ${scoped.length}):`];
	for (const run of shown) lines.push(runLine(run));
	lines.push(
		"",
		'Use monitor(run_id=<id>) for state, mode="peek" for recent output, mode="record" for the settled run record.',
	);
	return {
		kind: "ok",
		output: lines.join("\n"),
		details: {
			mode: "list",
			runCount: scoped.length,
			runs: shown.map((run) => ({ runId: run.id, agentId: run.agentId, state: run.outcome ?? run.status })),
		},
	};
}

function runStatus(deps: MonitorToolDeps, runId: string, ownership: DispatchOwnership): ToolResult {
	const requestedRun = deps.dispatch.getRun(runId);
	const assignment = deps.dispatch.assignments?.getStored(runId) ?? null;
	const rootRunId = assignment?.assignmentId ?? requestedRun?.lineage?.rootRunId ?? runId;
	const resolvedRunId = assignment?.terminalRunId ?? runId;
	const run = deps.dispatch.getRun(resolvedRunId) ?? requestedRun;
	if (!run && !assignment) return { kind: "error", message: `monitor: unknown run or assignment '${runId}'` };
	if (!run) return { kind: "error", message: `monitor: assignment '${runId}' has no available attempt` };
	const unseen = unseenRunError(ownership, runId, run);
	if (unseen !== null) return unseen;
	const live =
		deps.dispatch
			.snapshot()
			.running.find(
				(entry) =>
					(deps.dispatch.assignments?.getStored(entry.runId)?.assignmentId ?? entry.lineage.rootRunId) === rootRunId,
			) ?? null;
	const reroutes =
		run.reroutes !== undefined && run.reroutes.length > 0
			? ` reroutes=${run.reroutes.map((hop) => `${hop.fromHost}>${hop.toHost}`).join(",")}`
			: "";
	const lines = [
		...(assignment
			? [
					`assignment ${assignment.assignmentId} status=${assignment.status} terminal=${assignment.terminalRunId ?? "pending"}`,
					`attempts: ${assignment.attempts.join(", ") || "none finalized"}`,
				]
			: []),
		`run ${run.id} (${run.agentId})`,
		`state: ${runRecordWord(run)}${run.outcome ? ` outcome=${run.outcome}` : ""}${isPartialWorkOutcomeCode(run.outcomeCode) ? ` (${PARTIAL_WORK_LABEL})` : ""}${run.outcomeDetail ? ` detail=${run.outcomeDetail}` : ""}`,
		`connection=${run.connectionId} model=${run.wireModelId} runtime=${run.runtimeKind} host=${run.host?.id ?? "local"}${reroutes}`,
		`started=${run.startedAt} ended=${run.endedAt ?? "n/a"} exit=${run.exitCode ?? "n/a"}`,
		`tokens=${renderFactField(run.spend.totalTokens)} cost=${renderPricing(run.spend.pricing)}`,
	];
	if (run.council !== undefined || run.gate?.role === "synthesis") {
		lines.push(
			`council: role=${run.gate?.role === "synthesis" ? "synthesis" : "member"} group=${run.council?.group ?? run.gate?.group ?? "unknown"}${run.council?.label ? ` label=${run.council.label}` : ""}`,
		);
	}
	// The ledger row is run history: its envelope renders as it was recorded.
	const budget = cloneRunToolBudgetEnvelope(run.budget);
	if (budget !== undefined) {
		lines.push(
			`recipe policy: ${formatBudgetPolicy(budget)}`,
			`requested envelope: ${formatBudgetRequest(budget)}`,
			`effective envelope: ${formatEffectiveBudget(budget)}`,
			`clamp or escalation reason: ${formatBudgetReasons(budget)}`,
		);
	}
	if (live) {
		lines.push(
			`live: phase=${live.outcomePhase} heartbeat=${live.heartbeat} elapsed=${Math.round(live.elapsedMs / 1000)}s tokens=${renderFactField(live.spend.totalTokens)}`,
		);
	}
	// A worker ask routed to the main agent waits here until it is answered (Phase D).
	const pendingPermissions = pendingRequestsFor(deps.dispatch, [run.id, rootRunId]);
	if (pendingPermissions.length > 0) {
		lines.push("pending permission requests:", ...pendingPermissions.flatMap((view) => grantRequestLines(view)));
	}
	const trust = runRecordEnded(run) ? summarizeTrustStatus(durableRunEvidence(run).trustStatus) : null;
	if (trust)
		lines.push(
			`quality: ${trustStateWord("validationGrounding", trust.axes.validationGrounding)}`,
			`trust: ${trust.text}`,
		);
	return {
		kind: "ok",
		output: lines.join("\n"),
		details: {
			mode: "status",
			...(trust ? { trust } : {}),
			...(assignment
				? {
						assignmentId: assignment.assignmentId,
						assignmentStatus: assignment.status,
						attemptRunIds: [...assignment.attempts],
						terminalRunId: assignment.terminalRunId,
					}
				: {}),
			runId: run.id,
			agentId: run.agentId,
			status: run.status,
			outcome: run.outcome ?? null,
			exitCode: run.exitCode,
			spend: run.spend,
			budget: run.budget ?? null,
			...(run.council !== undefined || run.gate?.role === "synthesis"
				? {
						council: {
							role: run.gate?.role === "synthesis" ? "synthesis" : "member",
							group: run.council?.group ?? run.gate?.group ?? null,
							...(run.council !== undefined ? { label: run.council.label, round: run.council.round } : {}),
						},
					}
				: {}),
			running: live !== null,
			...(pendingPermissions.length > 0 ? { pendingPermissions: pendingPermissions.map((view) => ({ ...view })) } : {}),
		},
	};
}

function runPeek(deps: MonitorToolDeps, runId: string, ownership: DispatchOwnership): ToolResult {
	const run = deps.dispatch.getRun(runId);
	const unseen = unseenRunError(ownership, runId, run);
	if (unseen !== null) return unseen;
	const tail = deps.runEvents?.eventTail(runId) ?? null;
	if (!tail || tail.entries.length === 0) {
		if (!run) return { kind: "error", message: `monitor: unknown run '${runId}'` };
		return {
			kind: "ok",
			output: `No buffered events for run ${runId} in this process. Use mode="record" for the settled run record or mode="status" for run state.`,
			details: { mode: "peek", runId, eventCount: 0 },
		};
	}
	const rendered = tail.entries.map((entry) => `${entry.at} ${entry.type}${entry.detail ? `: ${entry.detail}` : ""}`);
	// Keep the newest events: trim from the front until the tail fits.
	let body = rendered.join("\n");
	let dropped = 0;
	while (Buffer.byteLength(body, "utf8") > PEEK_MAX_BYTES && dropped < rendered.length - 1) {
		dropped += 1;
		body = rendered.slice(dropped).join("\n");
	}
	const lines = [
		`recent events for run ${runId} (${tail.agentId}), newest last${dropped > 0 ? `, ${dropped} older omitted` : ""}:`,
		body,
	];
	return {
		kind: "ok",
		output: lines.join("\n"),
		details: { mode: "peek", runId, eventCount: tail.entries.length, omitted: dropped },
	};
}

const TOOLS_MAX_CALL_LINES = 60;
const TOOLS_MAX_BYTES = 8 * 1024;

/**
 * Tail event types that describe one tool call. `pancode_tool_finish` is the
 * authoritative per-call outcome (it distinguishes a permission block from a
 * command that ran and exited nonzero); the engine's own `tool_execution_end`
 * is kept only when the tail recorded a detail for it, since a bare type line
 * says nothing the finish event does not.
 */
const TOOL_CALL_EVENT_TYPES: ReadonlySet<string> = new Set([
	"pancode_tool_finish",
	"pancode_permission_resolved",
	"pancode_permission_escalated",
]);

function toolCallLines(entries: ReadonlyArray<{ at: string; type: string; detail?: string }>): string[] {
	const lines: string[] = [];
	for (const entry of entries) {
		const detailed = entry.detail !== undefined && entry.detail.length > 0;
		if (!TOOL_CALL_EVENT_TYPES.has(entry.type) && !(entry.type === "tool_execution_end" && detailed)) continue;
		lines.push(`  ${entry.at} ${entry.type}${detailed ? `: ${entry.detail}` : ""}`);
	}
	return lines;
}

function settledToolLines(facts: FinishedRun["facts"]): string[] {
	const lines: string[] = [];
	const activity = facts.toolActivity;
	if (activity) {
		lines.push(
			`  totals: calls=${activity.calls} succeeded=${activity.succeeded} failed=${activity.failed} blocked=${activity.blocked}${(activity.withheld ?? 0) > 0 ? ` withheld=${activity.withheld}` : ""} mutating_succeeded=${activity.mutatingSucceeded}`,
		);
	} else {
		lines.push(`  totals: calls=${facts.toolCalls}`);
	}
	for (const stat of facts.tools)
		lines.push(
			`  ${stat.tool}: count=${stat.calls} ok=${stat.ok} errors=${stat.errors} blocked=${stat.blocked}${(stat.withheld ?? 0) > 0 ? ` withheld=${stat.withheld}` : ""}`,
		);
	// The totals count a tool guard's blocks and refused asks too, so they are listed beside the safety refusals.
	for (const attempt of [
		...facts.blockedAttempts,
		...(facts.guardBlockedAttempts ?? []),
		...(facts.permissionRequestedAttempts ?? []),
	]) {
		const parts = [
			`  blocked: ${attempt.tool}`,
			attempt.actionClass !== null ? `class=${attempt.actionClass}` : "",
			attempt.ruleId !== null ? `rule=${attempt.ruleId}` : "",
			attempt.reasonCode !== null ? `reason_code=${attempt.reasonCode}` : "",
		].filter((part) => part.length > 0);
		lines.push(parts.join(" "));
	}
	return lines;
}

/**
 * What a run actually executed, call by call. It exists because the question
 * "did this run really run the validation it claims" had no in-session answer:
 * an orchestrator checking a worker's claimed `npm run typecheck` had to crawl
 * dozens of unrelated calls to find out, and the settled `toolCalls` is an
 * integer (REPORT-dispatch-drive-1.md R2).
 *
 * Two sources, both already in this process's hands: the same bounded event
 * tail `mode="peek"` reads, and the run's sealed settled record. Neither
 * carries a command line for an ordinary worker call, so this mode does not
 * pretend to: it reports tool name and outcome per call, aggregates per tool,
 * and the arguments only where the source actually recorded them, which today
 * is the ACP delegation log.
 */
function runTools(deps: MonitorToolDeps, runId: string, ownership: DispatchOwnership): ToolResult {
	const requestedRun = deps.dispatch.getRun(runId);
	const assignment = deps.dispatch.assignments?.getStored(runId) ?? null;
	const resolvedRunId = assignment?.terminalRunId ?? runId;
	const run = deps.dispatch.getRun(resolvedRunId) ?? requestedRun ?? null;
	if (run === null && assignment === null) return { kind: "error", message: `monitor: unknown run '${runId}'` };
	const unseen = unseenRunError(ownership, runId, run);
	if (unseen !== null) return unseen;
	const tail = deps.runEvents?.eventTail(resolvedRunId) ?? null;
	const callLines = tail ? toolCallLines(tail.entries) : [];
	const evidence = durableRunEvidence(run);
	const settledLines = evidence.run !== null ? settledToolLines(evidence.run.facts) : [];

	const lines = [`tool calls for run ${resolvedRunId}${run ? ` (${run.agentId})` : ""}:`];
	let omitted = 0;
	if (callLines.length > 0) {
		// Keep the newest calls: an orchestrator asking what a run executed is
		// usually asking about its last moves.
		const shown = callLines.length > TOOLS_MAX_CALL_LINES ? callLines.slice(-TOOLS_MAX_CALL_LINES) : callLines;
		omitted = callLines.length - shown.length;
		lines.push(
			`executed calls from this process's event buffer (newest last, ${shown.length} of ${callLines.length}${omitted > 0 ? `, ${omitted} older omitted` : ""}):`,
			...shown,
		);
	} else {
		lines.push(
			tail === null
				? "executed calls: no event buffer for this run in this process (it ran in another process, or its tail was evicted)."
				: "executed calls: the event buffer holds no tool-call events for this run.",
		);
	}
	if (settledLines.length > 0) {
		lines.push("settled totals (run seal verified):", ...settledLines);
	} else if (evidence.integrityNote !== null) {
		lines.push(`settled totals: unavailable. ${evidence.integrityNote}`);
	}
	lines.push(
		"note: the event buffer records tool name and outcome, not command arguments; absent argv is not evidence that no command ran.",
	);
	const body = truncateUtf8(lines.join("\n"), TOOLS_MAX_BYTES, "\n[tool list truncated]");
	return {
		kind: "ok",
		output: body,
		details: {
			mode: "tools",
			runId: resolvedRunId,
			callCount: callLines.length,
			omitted,
			bufferAvailable: tail !== null,
			settledAvailable: evidence.run !== null,
			...(evidence.run !== null
				? {
						toolCalls: evidence.run.facts.toolCalls,
						toolActivity: evidence.run.facts.toolActivity,
						tools: evidence.run.facts.tools,
					}
				: {}),
		},
	};
}

/** A settled run's record when this session may read it, else the error to return. */
function settledRunRecord(
	deps: MonitorToolDeps,
	runId: string,
	ownership: DispatchOwnership,
):
	| { error: ToolResult }
	| {
			run: RunEnvelope;
			record: NonNullable<ReturnType<typeof readRunRecord>>;
			settled: NonNullable<NonNullable<ReturnType<typeof readRunRecord>>["settled"]>;
	  } {
	const run = deps.dispatch.getRun(runId);
	if (!run) return { error: { kind: "error", message: `monitor: unknown run '${runId}'` } };
	const unseen = unseenRunError(ownership, runId, run);
	if (unseen !== null) return { error: unseen };
	const record = readRunRecord(pancodeStateDir(), run.id);
	if (record?.settled == null) {
		return {
			error: {
				kind: "error",
				message: `monitor: run '${runId}' has not settled (state=${run.outcome ?? run.status}); try mode="status" or mode="peek"`,
			},
		};
	}
	return { run, record, settled: record.settled };
}

/** The sealed answer text alone, paged by UTF-8 byte offset within RECORD_MAX_BYTES per page (M3). */
function runAnswer(
	deps: MonitorToolDeps,
	runId: string,
	ownership: DispatchOwnership,
	rawOffset?: unknown,
): ToolResult {
	let requestedOffset = 0;
	if (rawOffset !== undefined) {
		if (typeof rawOffset !== "number" || !Number.isSafeInteger(rawOffset) || rawOffset < 0) {
			return { kind: "error", message: "monitor: offset must be an integer >= 0" };
		}
		requestedOffset = rawOffset;
	}
	const settled = settledRunRecord(deps, runId, ownership);
	if ("error" in settled) return settled.error;
	const { record } = settled;
	const inspection = inspectRunTrustStatus(record);
	// The deliverable is shown only under a seal that verifies; an open or failed seal vouches for none of it.
	const answer =
		inspection.integrity.state === "verified" && record.result?.state === "resolved" ? record.result.value.output : null;
	if (answer === null) {
		return {
			kind: "error",
			message: `monitor: run '${runId}' has no sealed answer to show (seal ${inspection.integrity.state}); mode="record" shows what it recorded`,
		};
	}
	const buf = Buffer.from(answer.text, "utf8");
	const total = buf.byteLength;
	if ((total === 0 && requestedOffset > 0) || (total > 0 && requestedOffset >= total)) {
		return {
			kind: "error",
			message: `monitor: offset ${requestedOffset} is past the end of run '${runId}' answer (${total} bytes)`,
		};
	}
	// Snap backward off UTF-8 continuation bytes so an offset never splits or skips a code point.
	let start = requestedOffset;
	while (start > 0 && ((buf[start] ?? 0) & 0xc0) === 0x80) start -= 1;
	let end = Math.min(total, start + RECORD_MAX_BYTES);
	while (end > start && end < total && ((buf[end] ?? 0) & 0xc0) === 0x80) end -= 1;
	const chunk = buf.subarray(start, end).toString("utf8");
	const hasMore = end < total;
	const parts = [`answer bytes ${start}-${end} of ${total}`];
	if (chunk.length > 0) parts.push(chunk);
	if (answer.truncated) parts.push(`[stored truncated; the run's full text was ${answer.bytes} bytes]`);
	if (hasMore) parts.push(`more remains: monitor(mode="answer", run_id=${JSON.stringify(runId)}, offset=${end})`);
	return {
		kind: "ok",
		output: parts.join("\n"),
		details: {
			mode: "answer",
			runId,
			bytes: answer.bytes,
			state: answer.state,
			offset: start,
			end,
			totalBytes: total,
			hasMore,
			...(hasMore ? { nextOffset: end } : {}),
		},
	};
}

function runRecord(deps: MonitorToolDeps, runId: string, ownership: DispatchOwnership): ToolResult {
	const settled = settledRunRecord(deps, runId, ownership);
	if ("error" in settled) return settled.error;
	const { record } = settled;
	const inspection = inspectRunTrustStatus(record);
	const verified = inspection.integrity.state === "verified";
	// The deliverable is shown only under a seal that verifies; an open or failed seal vouches for none of it.
	const result = verified ? record.result : null;
	const answer = result?.state === "resolved" ? result.value.output : null;
	// The answer leads as plain text at the budget sealed at dispatch (M3), and the JSON below carries a stand-in
	// instead of a second, escaped copy (WTF-P 0.8.3 C3).
	const answerBytes = shownAnswerBytes(settled.settled.answerBudgetBytes);
	const answerSection =
		answer === null
			? ""
			: `answer (${answer.state}, ${answer.bytes} bytes${answer.truncated ? ", stored truncated" : ""}):\n${truncateUtf8(
					answer.text,
					answerBytes,
					`\n[answer cut at ${answerBytes} bytes, this run's answer budget; the rest is in monitor(mode="answer", run_id=${JSON.stringify(runId)})]`,
				)}\n\nrun record:\n`;
	const shown = {
		seal: record.seal,
		settled: record.settled,
		result:
			answer === null || result?.state !== "resolved"
				? result
				: { ...result, value: { ...result.value, output: { ...answer, text: "[the answer above]" } } },
	};
	const recordBytes = Math.max(2048, RECORD_MAX_BYTES - Buffer.byteLength(answerSection, "utf8"));
	const body = `${answerSection}${truncateUtf8(
		JSON.stringify(shown, null, 2),
		recordBytes,
		`\n[run record truncated; mode="record" shows the first ${recordBytes} bytes]`,
	)}`;
	return {
		kind: "ok",
		output: body,
		details: {
			mode: "record",
			runId,
			runIntegrity: inspection.integrity,
			trustStatus: inspection.status,
			trust: summarizeTrustStatus(inspection.status),
			...(verified
				? {
						evidenceVerification: settled.settled.verification,
						hostVerification: settled.settled.hostVerification,
						context: settled.settled.context,
					}
				: {}),
		},
	};
}

/**
 * Observe one run until it is terminal, the timeout fires, or the tool call
 * is aborted. Purely a bounded observation: the run is never cancelled or
 * otherwise affected (steer action=cancel stops a run). Elapsed time uses the
 * monotonic clock: a wall-clock step (NTP sync, VM resume) must not shrink or
 * inflate the timeout window.
 */
async function runWait(
	deps: MonitorToolDeps,
	runId: string,
	timeoutMs: number,
	signal: AbortSignal | undefined,
	ownership: DispatchOwnership,
	operatorMail?: OperatorMailChannel,
	waitSliceMs?: number,
): Promise<ToolResult> {
	const changes = observeDispatchChanges(deps.dispatch, operatorMail);
	try {
		const startedAt = performance.now();
		let revision = changes.revision();
		let run = deps.dispatch.getRun(runId);
		if (!run) return { kind: "error", message: `monitor: unknown run '${runId}'` };
		const unseen = unseenRunError(ownership, runId, run);
		if (unseen !== null) return unseen;
		let assignment = deps.dispatch.assignments?.getStored(runId) ?? null;
		const rootRunId = assignment?.assignmentId ?? runId;
		while (assignment?.status === "running" || (assignment === null && !runRecordEnded(run))) {
			if (signal?.aborted) return { kind: "error", message: "monitor: wait aborted" };
			const elapsed = Math.round(performance.now() - startedAt);
			// Waiting on a run whose worker waits on this caller would only run the
			// request out, so the wait stops and says what to answer (Phase D).
			const awaiting = requestsAwaitingMain(deps.dispatch, [runId, rootRunId, run.id]);
			if (awaiting.length > 0) {
				return {
					kind: "ok",
					output: [
						`wait stopped after ${elapsed}ms: run ${runId} is waiting for your permission decision and keeps running.`,
						...awaiting.flatMap((view) => grantRequestLines(view)),
					].join("\n"),
					details: {
						mode: "wait",
						runId,
						timedOut: false,
						permissionPending: true,
						state: assignment?.status ?? runRecordWord(run),
						waitedMs: elapsed,
						pendingPermissions: awaiting.map((view) => ({ ...view })),
					},
				};
			}
			if (changes.mailPending()) {
				return {
					kind: "ok",
					output: OPERATOR_MAIL_YIELD_TEXT,
					details: {
						mode: "wait",
						runId,
						complete: false,
						timedOut: false,
						operatorMailPending: true,
						state: assignment?.status ?? runRecordWord(run),
						waitedMs: elapsed,
					},
				};
			}
			if (elapsed >= timeoutMs) {
				const state = assignment?.status ?? runRecordWord(run);
				if (waitSliceMs !== undefined) {
					const kindLabel = assignment ? "assignment" : "run";
					return {
						kind: "ok",
						output: `${kindLabel} ${runId} is still ${state} after ${elapsed}ms. Waiting yielded at the ${waitSliceMs}ms cache-TTL wait slice to keep the provider prompt cache warm; it keeps running normally. Continue waiting with monitor(mode="wait", run_id=${JSON.stringify(runId)}). Only steer(action="cancel") if the result is no longer needed: canceling discards its work.`,
						details: {
							mode: "wait",
							runId,
							timedOut: true,
							state,
							waitedMs: elapsed,
							waitSliced: true,
							waitSliceMs,
						},
					};
				}
				return {
					kind: "ok",
					output: `wait timed out after ${timeoutMs}ms: ${assignment ? "assignment" : "run"} ${runId} is still ${state} and keeps running normally. Wait again or collect later. Only steer(action="cancel") if the result is no longer needed: canceling discards its work.`,
					details: {
						mode: "wait",
						runId,
						timedOut: true,
						state,
						waitedMs: elapsed,
					},
				};
			}
			await changes.wait(revision, timeoutMs - elapsed, signal);
			if (signal?.aborted) return { kind: "error", message: "monitor: wait aborted" };
			revision = changes.revision();
			assignment = deps.dispatch.assignments?.getStored(rootRunId) ?? null;
			const resolvedRunId = assignment?.terminalRunId ?? runId;
			run = deps.dispatch.getRun(resolvedRunId) ?? run;
			if (!run) return { kind: "error", message: `monitor: run '${runId}' disappeared from the ledger while waiting` };
		}
		const status = runStatus(deps, runId, ownership);
		if (status.kind !== "ok") return status;
		const waitedMs = Math.round(performance.now() - startedAt);
		return {
			kind: "ok",
			output: `wait complete after ${waitedMs}ms:\n${status.output}`,
			details: { ...status.details, mode: "wait", timedOut: false, waitedMs },
		};
	} finally {
		changes.dispose();
	}
}

function boundedTimeout(raw: unknown, fallback: number): number {
	return typeof raw === "number" && Number.isFinite(raw) && raw > 0
		? Math.min(Math.floor(raw), WAIT_MAX_TIMEOUT_MS)
		: fallback;
}

function effectiveWaitTimeout(
	raw: unknown,
	fallback: number,
	cacheTtlMs: number | undefined,
): { timeoutMs: number; waitSliceMs: number | undefined } {
	const requested = boundedTimeout(raw, fallback);
	const slice = cacheWaitSliceMs(cacheTtlMs);
	if (slice !== undefined && requested > slice) {
		return { timeoutMs: slice, waitSliceMs: slice };
	}
	return { timeoutMs: requested, waitSliceMs: undefined };
}

async function runCollect(
	deps: MonitorToolDeps,
	batchId: string,
	runIds: ReadonlyArray<string>,
	timeoutMs: number,
	signal: AbortSignal | undefined,
	ownership: DispatchOwnership,
	operatorMail?: OperatorMailChannel,
	waitSliceMs?: number,
): Promise<ToolResult> {
	const changes = observeDispatchChanges(deps.dispatch, operatorMail);
	try {
		const startedAt = performance.now();
		const collectOnce = () => collectRuns(deps, batchId, runIds, ownership);
		let revision = changes.revision();
		let result = await collectOnce();
		while (result.kind === "ok" && result.details?.complete === false) {
			if (signal?.aborted) return { kind: "error", message: "monitor: collect aborted" };
			const elapsed = Math.round(performance.now() - startedAt);
			const pendingRunIds = Array.isArray(result.details?.pendingRunIds)
				? result.details.pendingRunIds.filter((entry): entry is string => typeof entry === "string")
				: [];
			const board = batchId.length > 0 ? (deps.dispatch.detached?.get(batchId)?.board ?? null) : null;
			const awaiting =
				board !== null
					? collectiveRequestsAwaitingMain(
							deps.dispatch,
							pendingGrants({ grants: collectiveGrants(board.ledger, board.collective) }).map((grant) => grant.request),
						)
					: requestsAwaitingMain(deps.dispatch, pendingRunIds);
			if (awaiting.length > 0) {
				return {
					...result,
					output: [
						result.output,
						"",
						"A worker in this batch is waiting for your permission decision; collect stopped so you can answer it:",
						...awaiting.flatMap((view) => grantRequestLines(view)),
					].join("\n"),
					details: {
						...result.details,
						timedOut: false,
						permissionPending: true,
						waitedMs: elapsed,
						pendingPermissions: awaiting.map((view) => ({ ...view })),
					},
				};
			}
			const pendingProposals = Array.isArray(result.details?.pendingProposals) ? result.details.pendingProposals : [];
			const pendingTaskIds = Array.isArray(result.details?.pendingTaskIds) ? result.details.pendingTaskIds : [];
			if (pendingRunIds.length === 0 && pendingTaskIds.length === 0 && pendingProposals.length > 0) {
				return {
					...result,
					details: {
						...result.details,
						timedOut: false,
						proposalPending: true,
						waitedMs: elapsed,
					},
				};
			}
			if (changes.mailPending()) {
				return {
					...result,
					output: `${result.output}\n\n${OPERATOR_MAIL_YIELD_TEXT}`,
					details: {
						...result.details,
						complete: false,
						timedOut: false,
						operatorMailPending: true,
						waitedMs: elapsed,
					},
				};
			}
			if (elapsed >= timeoutMs) {
				if (waitSliceMs !== undefined) {
					const handle =
						batchId.length > 0
							? `monitor(mode="collect", batch_id=${JSON.stringify(batchId)})`
							: `monitor(mode="collect", run_ids=${JSON.stringify(runIds)})`;
					return {
						...result,
						output: `${result.output}\n\ncollect waited ${elapsed}ms and yielded at the ${waitSliceMs}ms cache-TTL wait slice to keep the provider prompt cache warm; the runs keep running normally. Continue waiting with ${handle}.`,
						details: { ...result.details, timedOut: true, waitedMs: elapsed, waitSliced: true, waitSliceMs },
					};
				}
				return {
					...result,
					output: `${result.output}\n\ncollect waited ${elapsed}ms; the runs keep running normally.`,
					details: { ...result.details, timedOut: true, waitedMs: elapsed },
				};
			}
			await changes.wait(revision, timeoutMs - elapsed, signal);
			if (signal?.aborted) return { kind: "error", message: "monitor: collect aborted" };
			revision = changes.revision();
			result = await collectOnce();
		}
		if (result.kind !== "ok") return result;
		return {
			...result,
			details: { ...result.details, timedOut: false, waitedMs: Math.round(performance.now() - startedAt) },
		};
	} finally {
		changes.dispose();
	}
}

export function createMonitorTool(deps: MonitorToolDeps): BuiltinToolSurface {
	return {
		...monitorToolSurface,
		async run(args, options): Promise<ToolResult> {
			const jobResult = await runJobMonitor(deps.jobs, args, options);
			if (jobResult !== null) return jobResult;
			const explicitRunId = typeof args.run_id === "string" ? args.run_id.trim() : "";
			const rawRunIds = Array.isArray(args.run_ids) ? args.run_ids : null;
			const singletonRunId = rawRunIds?.length === 1 && typeof rawRunIds[0] === "string" ? rawRunIds[0].trim() : "";
			const runId = explicitRunId.length > 0 ? explicitRunId : singletonRunId;
			const mode = typeof args.mode === "string" ? args.mode : runId.length > 0 ? "status" : "list";
			if (
				mode !== "status" &&
				mode !== "peek" &&
				mode !== "record" &&
				mode !== "answer" &&
				mode !== "list" &&
				mode !== "wait" &&
				mode !== "collect" &&
				mode !== "tools"
			) {
				return {
					kind: "error",
					message: `monitor: mode must be status, peek, record, answer, list, wait, collect, or tools; got '${mode}'`,
				};
			}
			const batchArg = typeof args.batch_id === "string" ? args.batch_id.trim() : "";
			if (mode !== "list" && isFleetRootId(runId) && batchArg.length === 0) {
				const fallback = mode === "collect" ? COLLECT_DEFAULT_TIMEOUT_MS : WAIT_DEFAULT_TIMEOUT_MS;
				const waitTimeout =
					mode === "wait" || mode === "collect"
						? effectiveWaitTimeout(args.timeout_ms, fallback, options?.promptCacheTtlMs)
						: { timeoutMs: boundedTimeout(args.timeout_ms, fallback), waitSliceMs: undefined };
				return monitorFleetRoot({
					rootId: runId,
					mode,
					timeoutMs: waitTimeout.timeoutMs,
					...(waitTimeout.waitSliceMs !== undefined ? { waitSliceMs: waitTimeout.waitSliceMs } : {}),
					signal: options?.signal,
					ownership: ownershipFor(deps, options),
					...(deps.fleetRuns !== undefined ? { onCollected: deps.fleetRuns.markCollected } : {}),
					...(options?.operatorMail !== undefined ? { operatorMail: options.operatorMail } : {}),
				});
			}
			if (mode === "list") {
				let listed = listRuns(deps, options);
				if (listed.kind === "error") return listed;
				if (deps.jobs) {
					const jobs = listJobMonitor(deps.jobs);
					if (jobs.kind === "ok") {
						listed = {
							kind: "ok",
							output: `${listed.output}\n\n${jobs.output}`,
							details: { ...listed.details, ...jobs.details },
						};
					}
				}
				const shells = deps.backgroundWork?.list(options?.sessionId) ?? [];
				if (shells.length > 0) {
					const shellLines = shells.map((shell) => `${shell.id} ${shell.state}  ${backgroundShellLabel(shell.command)}`);
					listed = {
						kind: "ok",
						output: `${listed.output}\n\nbackground commands:\n${shellLines.join("\n")}`,
						details: {
							...listed.details,
							shellCount: shells.length,
							shells: shells.map((shell) => ({ id: shell.id, state: shell.state, command: shell.command })),
						},
					};
				}
				return listed;
			}
			if (mode === "collect") {
				const batchId = batchArg;
				const runIds = rawRunIds
					? rawRunIds.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
					: [];
				if (batchId.length === 0 && runIds.length === 0) {
					return { kind: "error", message: "monitor: mode=collect requires batch_id or a non-empty run_ids array" };
				}
				const { timeoutMs, waitSliceMs } = effectiveWaitTimeout(
					args.timeout_ms,
					COLLECT_DEFAULT_TIMEOUT_MS,
					options?.promptCacheTtlMs,
				);
				if (batchId.startsWith(BACKGROUND_SHELL_PREFIX)) {
					return collectBackgroundShell(
						deps.backgroundWork,
						batchId,
						timeoutMs,
						options?.signal,
						options?.operatorMail,
						waitSliceMs,
					);
				}
				return runCollect(
					deps,
					batchId,
					runIds,
					timeoutMs,
					options?.signal,
					ownershipFor(deps, options),
					options?.operatorMail,
					waitSliceMs,
				);
			}
			if (runId.length === 0) {
				if (rawRunIds !== null) {
					const entryLabel = rawRunIds.length === 1 ? "entry" : "entries";
					return {
						kind: "error",
						message: `monitor: mode=${mode} observes one run; got run_ids with ${rawRunIds.length} ${entryLabel}. Pass run_id=<one id>, or use mode=collect run_ids=[...] for a batch`,
					};
				}
				return {
					kind: "error",
					message: `monitor: mode=${mode} observes one run and needs run_id; call monitor(mode="list") first to see the run ids this session knows about`,
				};
			}
			if (mode === "wait") {
				const { timeoutMs, waitSliceMs } = effectiveWaitTimeout(
					args.timeout_ms,
					WAIT_DEFAULT_TIMEOUT_MS,
					options?.promptCacheTtlMs,
				);
				return runWait(
					deps,
					runId,
					timeoutMs,
					options?.signal,
					ownershipFor(deps, options),
					options?.operatorMail,
					waitSliceMs,
				);
			}
			const ownership = ownershipFor(deps, options);
			if (mode === "status") return runStatus(deps, runId, ownership);
			if (mode === "peek") return runPeek(deps, runId, ownership);
			if (mode === "tools") return runTools(deps, runId, ownership);
			if (mode === "answer") return runAnswer(deps, runId, ownership, args.offset);
			return runRecord(deps, runId, ownership);
		},
	};
}
