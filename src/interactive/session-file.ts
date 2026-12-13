// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { dirname } from "node:path";
import { readBuildProvenance, runningBuildId } from "../core/build-info.js";
import { makeDirectorySync } from "../core/make-directory.js";
import { safeResourceWrite } from "../core/safe-resource-write.js";
import type { Quantity } from "../core/telemetry/dto-quantities.js";
import type { PermissionRequestedPayload, PermissionResolvedPayload } from "../core/telemetry/live-events.js";
import { isRecord } from "../core/type-guards.js";
import { describeCallTarget, sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import type {
	LiveSessionActivity,
	LiveSessionLaneState,
	LiveSessionLastTurn,
	LiveWaitingOn,
} from "../lib/heartbeat/heartbeat.js";
import { redactSecretString } from "../lib/secrets/redaction.js";
import type { ApprovalRequestView } from "../session-control/approval-request-view.js";
import type { ChatLoopEvent } from "../session-control/chat-loop.js";
import type { AskUserQuestion } from "../tools/ask-user.js";
import type { ExitSummarySnapshot } from "./exit-summary-collector.js";

/** How the session ended: `/quit`, ctrl+c or a terminating signal, or anything else that ended the process. */
type SessionFileOutcome = "quit" | "interrupted" | "crashed";

/** One usage figure as the telemetry read model reports it: its words and its fact, never re-added here. */
interface SessionFileQuantity {
	display: string;
	fact: Quantity["fact"];
}

/** The `--session-file` exit record. Version 1; a consumer should reject a version it does not know. */
interface SessionFileRecord {
	version: 1;
	/** Null when the session never reached a model turn, so no session was created. */
	sessionId: string | null;
	sessionName: string | null;
	outcome: SessionFileOutcome;
	exitCode: number | null;
	usage: { tokens: SessionFileQuantity; cost: SessionFileQuantity } | null;
	/** The last model the session used, or null when it used none. */
	model: { connection: string; model: string } | null;
	models: ReadonlyArray<{ connection: string; model: string }>;
	turns: number;
	cwd: string;
	endedAt: string;
	state: "ended";
}

/** Where the session's lane stands: in a turn, between turns, parked on the operator, or over. */
type SessionLaneState = LiveSessionLaneState | "ended";

/** The live `--session-file` record, rewritten at every turn boundary and wait transition until the exit record replaces it. */
interface SessionFileLiveRecord {
	version: 1;
	sessionId: string | null;
	sessionName: string | null;
	state: Exclude<SessionLaneState, "ended">;
	/** ISO time of the last state transition. */
	since: string;
	turns: number;
	lastTurn: LiveSessionLastTurn | null;
	/** Awaiting states only: sanitized, bounded facts for the pending approval or ask_user card. */
	waitingOn?: LiveWaitingOn;
	/**
	 * Input the operator submitted that has not reached the model yet: queued
	 * messages, and of those the prompt templates waiting to start their own
	 * turn when the run ends. A driver reads it to tell a sent line from one
	 * still pending (WTF-P, 2026-11-15).
	 */
	pendingInput: { queued: number; queuedTurns: number };
	build: { id: string | null; commit: string | null };
	cwd: string;
}

const SIGNAL_EXIT_CODES: ReadonlySet<number> = new Set([129, 130, 143]);

/** The outcome a process exit code stands for when no clean exit recorded one first. */
export function sessionFileOutcomeForExitCode(code: number): SessionFileOutcome {
	if (code === 0) return "quit";
	return SIGNAL_EXIT_CODES.has(code) ? "interrupted" : "crashed";
}

function sessionFileRecord(input: {
	snapshot: ExitSummarySnapshot | null;
	outcome: SessionFileOutcome;
	exitCode: number | null;
	cwd: string;
	endedAt: Date;
}): SessionFileRecord {
	const { snapshot } = input;
	const spend = snapshot?.spend;
	const models = snapshot?.models ?? [];
	return {
		version: 1,
		sessionId: snapshot?.sessionId ?? null,
		sessionName: snapshot?.sessionName ?? null,
		outcome: input.outcome,
		exitCode: input.exitCode,
		usage:
			spend?.kind === "ready"
				? {
						tokens: { display: spend.totals.tokens.display, fact: spend.totals.tokens.fact },
						cost: { display: spend.totals.usd.display, fact: spend.totals.usd.fact },
					}
				: null,
		model: models.at(-1) ?? null,
		models: [...models],
		turns: snapshot?.turns ?? 0,
		cwd: input.cwd,
		endedAt: input.endedAt.toISOString(),
		state: "ended",
	};
}

/**
 * Write the record through a temp file renamed into place, so a polling reader sees a whole record or the previous one.
 * The path is the caller's; only its missing parent directories are created.
 */
function writeSessionFile(path: string, record: SessionFileRecord | SessionFileLiveRecord): void {
	makeDirectorySync(dirname(path), 0o700);
	safeResourceWrite(path, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
}

const WAITING_TEXT_LIMIT = 200;
const WAITING_OPTION_LIMIT = 120;
const WAITING_MAX_OPTIONS = 12;
const ASK_USER_TOOL = "ask_user";
const GATEWAY_TOOL = "gateway";
const DEFAULT_APPROVAL_KEY = "__default__";
const DEFAULT_APPROVAL_OPTIONS: ReadonlyArray<string> = ["approve", "deny"];
const SESSION_APPROVAL_OPTIONS: ReadonlyArray<string> = ["approve", "approve-session", "deny"];

function boundedSanitized(text: string | undefined, limit = WAITING_TEXT_LIMIT): string | undefined {
	if (typeof text !== "string") return undefined;
	const cleaned = sanitizeCallTargetText(redactSecretString(text)).slice(0, limit).trim();
	return cleaned.length > 0 ? cleaned : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/** The question, command or first string argument a parked call shows the operator, redacted and cut to 200 characters. */
function waitingText(args: unknown): string {
	let text = "";
	if (typeof args === "string") text = args;
	else if (args && typeof args === "object") {
		const fields = args as Record<string, unknown>;
		if (Array.isArray(fields.questions) && fields.questions.length > 0) {
			const first = fields.questions[0] as { question?: unknown } | string;
			text = typeof first === "string" ? first : typeof first?.question === "string" ? first.question : "";
		}
		for (const key of ["command", "question", "prompt", "path", "url"]) {
			if (text) break;
			const value = fields[key];
			if (typeof value === "string") text = value;
		}
		if (!text) text = Object.values(fields).find((value): value is string => typeof value === "string") ?? "";
	}
	return redactSecretString(text).slice(0, WAITING_TEXT_LIMIT);
}

function extractAskUserOptions(rawOptions: unknown): string[] | undefined {
	if (!Array.isArray(rawOptions)) return undefined;
	const labels: string[] = [];
	for (const entry of rawOptions.slice(0, WAITING_MAX_OPTIONS)) {
		const label =
			typeof entry === "string"
				? boundedSanitized(entry, WAITING_OPTION_LIMIT)
				: isRecord(entry)
					? boundedSanitized(typeof entry.label === "string" ? entry.label : undefined, WAITING_OPTION_LIMIT)
					: undefined;
		if (label !== undefined) labels.push(label);
	}
	return labels.length > 0 ? labels : undefined;
}

function unwrapGatewayAskUserArgs(toolName: string, args: unknown): unknown | null {
	if (toolName === ASK_USER_TOOL) return args;
	if (toolName !== GATEWAY_TOOL || !isRecord(args)) return null;
	if (args.op === "call" && args.capability === ASK_USER_TOOL) return args.args;
	return null;
}

function waitingOnFromAskUserArgs(args: unknown, origin: "main" | "harness" = "main"): LiveWaitingOn | null {
	if (isRecord(args) && args.action === "complete") return null;
	let target: string | undefined;
	let options: string[] | undefined;
	if (isRecord(args) && Array.isArray(args.questions) && args.questions.length > 0) {
		const first = args.questions[0];
		if (isRecord(first)) {
			target = boundedSanitized(typeof first.header === "string" ? first.header : undefined);
			options = extractAskUserOptions(first.options);
		}
	}
	return {
		tool: ASK_USER_TOOL,
		text: boundedSanitized(waitingText(args)) ?? "",
		kind: "ask_user",
		origin,
		...(target !== undefined ? { target } : {}),
		...(options !== undefined ? { options } : {}),
	};
}

function waitingOnFromAskUserQuestions(
	questions: ReadonlyArray<AskUserQuestion>,
	origin: "main" | "harness",
): LiveWaitingOn {
	const first = questions[0];
	const text = first ? (boundedSanitized(first.question) ?? "") : "";
	const target = first ? boundedSanitized(first.header) : undefined;
	const options = first ? extractAskUserOptions(first.options) : undefined;
	return {
		tool: ASK_USER_TOOL,
		text,
		kind: "ask_user",
		origin,
		...(target !== undefined ? { target } : {}),
		...(options !== undefined ? { options } : {}),
	};
}

function waitingOnFromApproval(payload: PermissionRequestedPayload, args: unknown): LiveWaitingOn {
	const requestId = nonEmptyString(payload.requestId);
	const actionClass = nonEmptyString(payload.actionClass);
	const origin = nonEmptyString(payload.origin);
	const agentId = nonEmptyString(payload.agentId);
	const requestedBy = nonEmptyString(payload.requestedBy);
	const reason =
		boundedSanitized(payload.rejection?.short) ??
		boundedSanitized(payload.summary) ??
		boundedSanitized(payload.reasonCode);
	const derivedTarget =
		boundedSanitized(payload.target) ??
		(isRecord(args) ? boundedSanitized(describeCallTarget(payload.tool, args)) : undefined);
	const rawText = boundedSanitized(waitingText(args));
	const text = rawText ?? derivedTarget ?? reason ?? "";
	return {
		tool: payload.tool,
		text,
		kind: "approval",
		...(requestId !== undefined ? { requestId } : {}),
		...(actionClass !== undefined ? { actionClass } : {}),
		...(origin !== undefined ? { origin } : {}),
		...(agentId !== undefined ? { agentId } : {}),
		...(requestedBy !== undefined ? { requestedBy } : {}),
		...(reason !== undefined ? { reason } : {}),
		...(derivedTarget !== undefined ? { target: derivedTarget } : {}),
		options: DEFAULT_APPROVAL_OPTIONS,
	};
}

function waitingOnFromApprovalView(view: ApprovalRequestView, previous?: LiveWaitingOn): LiveWaitingOn {
	const origin = view.origin.kind === "worker" ? `worker:${view.origin.runId}` : "main";
	const reason = boundedSanitized(view.netReason ?? view.reason) ?? previous?.reason;
	const target = boundedSanitized(view.target) ?? previous?.target;
	const text = target ?? boundedSanitized(previous?.text) ?? reason ?? "";
	return {
		tool: view.tool,
		text,
		kind: "approval",
		requestId: view.requestId,
		actionClass: view.actionClass,
		origin,
		...(view.origin.kind === "worker" ? { agentId: view.origin.agentId, requestedBy: view.origin.runId } : {}),
		...(reason !== undefined ? { reason } : {}),
		...(target !== undefined ? { target } : {}),
		options: view.escapeScope !== undefined ? SESSION_APPROVAL_OPTIONS : DEFAULT_APPROVAL_OPTIONS,
	};
}

function sameWaitingOn(a: LiveWaitingOn | undefined, b: LiveWaitingOn | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	if (
		a.tool !== b.tool ||
		a.text !== b.text ||
		a.kind !== b.kind ||
		a.requestId !== b.requestId ||
		a.actionClass !== b.actionClass ||
		a.origin !== b.origin ||
		a.agentId !== b.agentId ||
		a.requestedBy !== b.requestedBy ||
		a.reason !== b.reason ||
		a.target !== b.target
	)
		return false;
	const aOpts = a.options ?? [];
	const bOpts = b.options ?? [];
	return aOpts.length === bOpts.length && aOpts.every((value, index) => value === bOpts[index]);
}

function pendingArgsForApproval(pending: ReadonlyMap<string, { tool: string; args: unknown }>, tool: string): unknown {
	let matched: unknown;
	for (const call of pending.values()) {
		if (call.tool === tool) matched = call.args;
		else if (call.tool === GATEWAY_TOOL && isRecord(call.args) && call.args.capability === tool) {
			matched = call.args.args;
		}
	}
	return matched;
}

interface SessionFileRecorder {
	/** Write the exit record once; later calls do nothing. False when this call did not write it. */
	record(outcome: SessionFileOutcome, exitCode: number | null): boolean;
	/** Follow a chat event: turn start and end, and an ask_user question opening and closing. */
	observeChat(event: ChatLoopEvent): void;
	/** Follow a permission card opening for the operator. */
	observeApprovalRequested(payload: PermissionRequestedPayload): void;
	/** Enrich a pending approval card with the sanitized ApprovalRequestView shown on screen. */
	observeApprovalCardShown(view: ApprovalRequestView): void;
	/** Follow a permission card closing. */
	observeApprovalResolved(payload?: PermissionResolvedPayload): void;
	/** Follow an interactive ask_user round (model or harness) opening on screen. */
	observeAskUserOpened(roundId: number, questions: ReadonlyArray<AskUserQuestion>, origin: "main" | "harness"): void;
	/** Follow an interactive ask_user round closing. */
	observeAskUserClosed(roundId: number): void;
	/** Reset per-session counters and publish idle activity after `/new`, `/resume`, or `/fork`. */
	observeSessionChanged(): void;
	/** Publish current activity to the per-session live record without triggering an early `--session-file` write. */
	publishLive(): void;
}

/**
 * The exit paths race (clean exit, signal drain, process exit), so the first to arrive writes and the rest are no-ops.
 * Until then each turn boundary and each wait transition rewrites the live record.
 */
export function createSessionFileRecorder(deps: {
	path?: string;
	snapshot: () => ExitSummarySnapshot | null;
	cwd: string;
	now?: () => Date;
	warn?: (line: string) => void;
	onLiveChange?: (sessionId: string | null, activity: LiveSessionActivity, sessionName: string | null) => void;
}): SessionFileRecorder {
	let done = false;
	let warned = false;
	let inTurn = false;
	let state: LiveSessionLaneState = "idle";
	let since = "";
	let turns = 0;
	let lastTurn: LiveSessionLastTurn | null = null;
	let waitingOn: LiveWaitingOn | undefined;
	const pendingApprovals = new Map<string, LiveWaitingOn>();
	let onScreenApprovalId: string | undefined;
	const askToolCalls = new Map<string, LiveWaitingOn>();
	const askRounds = new Map<number, LiveWaitingOn>();
	let stopReason: string | null = null;
	let toolCalls = 0;
	let failedToolCalls = 0;
	let pendingInput: LiveSessionActivity["pendingInput"] = { queued: 0, queuedTurns: 0 };
	const pending = new Map<string, { tool: string; args: unknown }>();
	const now = (): Date => deps.now?.() ?? new Date();
	const warn = (error: unknown): void => {
		const targetPath = deps.path ?? "live session record";
		(deps.warn ?? ((line) => process.stderr.write(`${line}\n`)))(
			`PanCode: could not write the session record to ${targetPath}: ${error instanceof Error ? error.message : String(error)}`,
		);
	};
	const readSnapshot = (): ExitSummarySnapshot | null => {
		try {
			return deps.snapshot();
		} catch {
			// A session that cannot be read still gets its state and outcome on record.
			return null;
		}
	};
	const currentApprovalWaiting = (): LiveWaitingOn | undefined =>
		(onScreenApprovalId !== undefined ? pendingApprovals.get(onScreenApprovalId) : undefined) ??
		pendingApprovals.values().next().value;
	const currentAskWaiting = (): LiveWaitingOn | undefined => {
		let latest: LiveWaitingOn | undefined;
		for (const round of askRounds.values()) latest = round;
		if (latest !== undefined) return latest;
		for (const call of askToolCalls.values()) latest = call;
		return latest;
	};
	const buildActivity = (effectiveSince: string): LiveSessionActivity => ({
		state,
		since: effectiveSince,
		turns,
		lastTurn,
		...(waitingOn ? { waitingOn } : {}),
		pendingInput: { queued: pendingInput.queued, queuedTurns: pendingInput.queuedTurns },
	});
	const notifyLive = (snapshot: ExitSummarySnapshot | null, effectiveSince: string): void => {
		deps.onLiveChange?.(snapshot?.sessionId ?? null, buildActivity(effectiveSince), snapshot?.sessionName ?? null);
	};
	const writeLive = (): void => {
		const snapshot = readSnapshot();
		notifyLive(snapshot, since);
		if (deps.path === undefined) return;
		const provenance = readBuildProvenance();
		const record: SessionFileLiveRecord = {
			version: 1,
			sessionId: snapshot?.sessionId ?? null,
			sessionName: snapshot?.sessionName ?? null,
			state,
			since,
			turns,
			lastTurn,
			...(waitingOn ? { waitingOn } : {}),
			pendingInput,
			build: {
				id: runningBuildId,
				commit: provenance ? `${provenance.commit}${provenance.dirty ? "-dirty" : ""}` : null,
			},
			cwd: deps.cwd,
		};
		try {
			writeSessionFile(deps.path, record);
		} catch (error) {
			// One warning per session: the live record retries at every transition.
			if (!warned) warn(error);
			warned = true;
		}
	};
	/** Settle the state the waits and the turn add up to; a change rewrites the record, a turn boundary always does. */
	const settle = (boundary = false): void => {
		const approvalWaiting = currentApprovalWaiting();
		const askWaiting = currentAskWaiting();
		const next: LiveSessionLaneState = approvalWaiting
			? "awaiting-approval"
			: askWaiting
				? "awaiting-answer"
				: inTurn
					? "working"
					: "idle";
		const nextWaiting = approvalWaiting ?? askWaiting;
		if (!boundary && next === state && since !== "" && sameWaitingOn(nextWaiting, waitingOn)) return;
		if (next !== state || since === "") since = now().toISOString();
		state = next;
		waitingOn = nextWaiting;
		writeLive();
	};
	return {
		record(outcome, exitCode) {
			if (done) return false;
			done = true;
			if (deps.path === undefined) return false;
			try {
				const snapshot = readSnapshot();
				writeSessionFile(deps.path, sessionFileRecord({ snapshot, outcome, exitCode, cwd: deps.cwd, endedAt: now() }));
				return true;
			} catch (error) {
				warn(error);
				return false;
			}
		},
		observeChat(event) {
			if (done) return;
			if (event.type === "agent_start") {
				if (!inTurn) {
					stopReason = null;
					toolCalls = 0;
					failedToolCalls = 0;
				}
				inTurn = true;
				settle();
			} else if (event.type === "message_end" && event.message.role === "assistant") {
				const reason = (event.message as { stopReason?: unknown }).stopReason;
				stopReason = typeof reason === "string" ? reason : null;
			} else if (event.type === "tool_execution_start") {
				toolCalls += 1;
				pending.set(event.toolCallId, { tool: event.toolName, args: event.args });
				const askArgs = unwrapGatewayAskUserArgs(event.toolName, event.args);
				if (askArgs !== null) {
					const waiting = waitingOnFromAskUserArgs(askArgs, "main");
					if (waiting !== null) {
						askToolCalls.set(event.toolCallId, waiting);
						settle();
					}
				}
			} else if (event.type === "tool_execution_end") {
				// A call the output limit cut off never ran: no call and no failure (bt-39 a).
				if ((event as { notRun?: unknown }).notRun !== undefined) toolCalls = Math.max(0, toolCalls - 1);
				else if (event.isError) failedToolCalls += 1;
				pending.delete(event.toolCallId);
				if (askToolCalls.delete(event.toolCallId)) {
					settle();
				}
			} else if (event.type === "queue_update") {
				const next = {
					queued: event.messages.length,
					queuedTurns: event.messages.filter((entry) => entry.constraints !== undefined).length,
				};
				if (next.queued === pendingInput.queued && next.queuedTurns === pendingInput.queuedTurns) return;
				pendingInput = next;
				// Before the first transition there is no `--session-file` live record to amend; still update live heartbeat.
				if (since !== "") writeLive();
				else notifyLive(readSnapshot(), now().toISOString());
			} else if (event.type === "agent_end" && !event.retryPending) {
				// An attempt that recovery will retry ends no turn.
				inTurn = false;
				askToolCalls.clear();
				for (const [key, entry] of pendingApprovals) {
					if (!entry.origin?.startsWith("worker:")) {
						pendingApprovals.delete(key);
						if (onScreenApprovalId === key) onScreenApprovalId = undefined;
					}
				}
				pending.clear();
				turns += 1;
				lastTurn = { endedAt: now().toISOString(), stopReason, toolCalls, failedToolCalls };
				settle(true);
			}
		},
		observeApprovalRequested(payload) {
			// A worker ask with the safety judge or the main agent is not waiting on the person yet.
			if (done || payload.escalation === false) return;
			const args = pendingArgsForApproval(pending, payload.tool);
			const key = nonEmptyString(payload.requestId) ?? DEFAULT_APPROVAL_KEY;
			pendingApprovals.set(key, waitingOnFromApproval(payload, args));
			settle();
		},
		observeApprovalCardShown(view) {
			if (done) return;
			const previous = pendingApprovals.get(view.requestId);
			pendingApprovals.set(view.requestId, waitingOnFromApprovalView(view, previous));
			onScreenApprovalId = view.requestId;
			settle();
		},
		observeApprovalResolved(payload) {
			if (done || pendingApprovals.size === 0) return;
			const requestId = nonEmptyString(payload?.requestId);
			if (requestId !== undefined) {
				if (onScreenApprovalId === requestId) onScreenApprovalId = undefined;
				if (!pendingApprovals.delete(requestId) && pendingApprovals.size === 1) {
					pendingApprovals.delete(DEFAULT_APPROVAL_KEY);
				}
			} else {
				onScreenApprovalId = undefined;
				pendingApprovals.clear();
			}
			settle();
		},
		observeAskUserOpened(roundId, questions, origin) {
			if (done) return;
			askRounds.set(roundId, waitingOnFromAskUserQuestions(questions, origin));
			settle();
		},
		observeAskUserClosed(roundId) {
			if (done) return;
			if (!askRounds.delete(roundId)) return;
			settle();
		},
		observeSessionChanged() {
			if (done) return;
			inTurn = false;
			stopReason = null;
			toolCalls = 0;
			failedToolCalls = 0;
			turns = 0;
			lastTurn = null;
			pending.clear();
			pendingApprovals.clear();
			onScreenApprovalId = undefined;
			askToolCalls.clear();
			const askWaiting = currentAskWaiting();
			state = askWaiting ? "awaiting-answer" : "idle";
			waitingOn = askWaiting;
			const effectiveSince = now().toISOString();
			if (since !== "") {
				since = effectiveSince;
				writeLive();
			} else {
				notifyLive(readSnapshot(), effectiveSince);
			}
		},
		publishLive() {
			if (done) return;
			const snapshot = readSnapshot();
			if (!snapshot?.sessionId) return;
			notifyLive(snapshot, since || now().toISOString());
		},
	};
}
