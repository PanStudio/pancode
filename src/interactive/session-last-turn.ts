// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Rebuild the footer's last-turn line from the newest turn on the active branch.
 *
 * The line is a live accumulator: it describes whatever turn this process last
 * ran. current.jsonl is append-only, so after a `/tree` switch that turn can sit
 * on a branch the reader just left, and the line kept describing it while the Σ
 * total and `/usage` beside it had already been rescoped by the usage reseed. One
 * footer, two branches, no way to tell which line belonged to which.
 *
 * The fold reads the same lineage the reseed does, through
 * `filterEntriesToActivePath`, and reports only what the ledger recorded: the
 * persisted stop reason, the tool result rows the turn produced, and the duration
 * the live run recorded, else the wall time between the user message that opened
 * the turn and the last row it wrote.
 * Fields the ledger does not carry are left at their neutral value rather than
 * reconstructed: the watchdog peak is zero. The turn's tokens and reasoning are
 * the read model's, which the footer reads beside this line.
 */

import { outputLimitCutOffToolCallIds } from "../core/assistant-output.js";
import { type ResponseModelIdObservation, responseModelIdObservationFromRecord } from "../core/response-model-id.js";
import { rawDurationMs } from "../core/timers.js";
import type { MessageEntry, SessionEntry, SessionUsageDefaults } from "../domains/session/index.js";
import { filterEntriesToActivePath } from "../domains/session/tree/active-path.js";
import type { AgentMessage } from "../engine/types.js";
import { classifyTurnEnding, endedOnCancelledInterview } from "../session-control/chat-loop/messages.js";
import { displayToolCall, gatewayChainSteps } from "../tools/gateway-display.js";
import { recordedTurnTimings } from "./command-output.js";
import type { ToolTallySnapshot } from "./footer/widgets.js";
import type { TurnStopReason, TurnSummary } from "./status/index.js";
import { isGenerationGuardAbort, turnFailureFacts } from "./status/summary.js";

function payloadRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function nonEmptyString(source: Record<string, unknown>, ...keys: string[]): string | null {
	for (const key of keys) {
		const value = source[key];
		if (typeof value === "string" && value.trim().length > 0) return value;
	}
	return null;
}

function stopReasonOf(value: unknown): TurnStopReason | null {
	switch (value) {
		case "stop":
		case "length":
		case "toolUse":
		case "error":
		case "aborted":
		case "cancelled":
			return value;
		default:
			return null;
	}
}

function millisBetween(startIso: string, endIso: string): number {
	const start = Date.parse(startIso);
	const end = Date.parse(endIso);
	if (!Number.isFinite(start) || !Number.isFinite(end)) return 0;
	return Math.max(0, rawDurationMs(start, end));
}

/** The message rows of the newest turn on the branch, plus the connection it ran under. */
interface BranchTurn {
	rows: MessageEntry[];
	/** The turn id of the user message that opened the turn; null for a turn with none. */
	promptTurnId: string | null;
	startedAt: string;
	connectionId: string | null;
	modelId: string | null;
}

/**
 * Everything after the last user message on the active path. That is the same
 * window the live summary folds: one submit, the assistant calls it took, and
 * the tool rows between them.
 */
function newestTurnOnBranch(entries: ReadonlyArray<SessionEntry>, defaults: SessionUsageDefaults): BranchTurn | null {
	let connection = defaults.connection ?? null;
	let model = defaults.model ?? null;
	let turn: BranchTurn | null = null;
	for (const entry of entries) {
		if (entry.kind === "modelChange") {
			const change = entry as { connection?: unknown; provider?: unknown; modelId?: unknown };
			if (typeof change.connection === "string" && change.connection.length > 0) connection = change.connection;
			else if (typeof change.provider === "string" && change.provider.length > 0) connection = change.provider;
			if (typeof change.modelId === "string" && change.modelId.length > 0) model = change.modelId;
			continue;
		}
		if (entry.kind !== "message") continue;
		if (entry.role === "user") {
			turn = {
				rows: [],
				promptTurnId: entry.turnId,
				startedAt: entry.timestamp,
				connectionId: connection,
				modelId: model,
			};
			continue;
		}
		if (entry.role !== "assistant" && entry.role !== "tool_call" && entry.role !== "tool_result") continue;
		// A ledger whose first rows predate any user message (an imported or
		// repaired session) still has a turn to report; it just starts where the
		// assistant does.
		if (!turn)
			turn = { rows: [], promptTurnId: null, startedAt: entry.timestamp, connectionId: connection, modelId: model };
		if (entry.role === "assistant") {
			turn.connectionId = connection;
			turn.modelId = model;
		}
		turn.rows.push(entry);
	}
	return turn;
}

/**
 * The newest turn on the active path, in the shape the footer's last-turn line
 * renders. Null when the branch holds no assistant reply, which is the honest
 * answer for a leaf whose turn never produced one.
 *
 * `activeLeafTurnId` pins the branch, exactly as it does for the usage reseed.
 * Omitted, the fold follows the newest message's ancestry.
 */
export function lastTurnSummaryFromLedger(
	entries: ReadonlyArray<SessionEntry>,
	defaults: SessionUsageDefaults = {},
	activeLeafTurnId?: string | null,
): TurnSummary | null {
	const scoped = filterEntriesToActivePath(entries, activeLeafTurnId ?? undefined);
	const turn = newestTurnOnBranch(scoped, defaults);
	if (!turn || turn.rows.length === 0) return null;

	let sawAssistant = false;
	const settled: AgentMessage[] = [];
	let stopReason: TurnStopReason = "stop";
	let failure: TurnSummary["failure"];
	let toolCount = 0;
	let toolErrorCount = 0;
	// The calls of a reply the output limit cut off, which never ran and count as no call and no error (bt-39 a).
	let notRun = new Set<string>();
	let connectionId = turn.connectionId;
	let modelId = turn.modelId;
	let responseModelIdObservation: ResponseModelIdObservation = { state: "not-observed" };

	for (const row of turn.rows) {
		const record = payloadRecord(row.payload);
		// The live tally counts a tool by its result, so a call still in flight
		// when the branch was left contributes nothing here either.
		if (row.role === "tool_result") {
			const failed = record?.isError === true || record?.error === true;
			if (typeof record?.toolCallId !== "string" || !notRun.has(record.toolCallId)) {
				toolCount += 1;
				if (failed) toolErrorCount += 1;
			}
			const result = payloadRecord(record?.result);
			settled.push({
				role: "toolResult",
				toolName: record?.toolName,
				isError: failed,
				details: result?.details,
			} as unknown as AgentMessage);
			continue;
		}
		if (row.role !== "assistant" || !record) continue;
		// The ledger's closing row for a terminating tool is no reply from the
		// model, and reading it as one called a cancelled interview "no answer".
		if (record.terminalToolResult === true) continue;
		sawAssistant = true;
		settled.push({ role: "assistant", ...record } as unknown as AgentMessage);
		notRun = new Set(outputLimitCutOffToolCallIds(record));
		const reason = stopReasonOf(record.stopReason);
		// The last reply decides how the turn ended, matching the live summary and transcript receipt.
		stopReason =
			reason === null
				? "stop"
				: reason === "aborted" && isGenerationGuardAbort(record.pancodeAbortReason)
					? "generation_guard"
					: reason;
		failure = turnFailureFacts(record);
		connectionId = connectionId ?? nonEmptyString(record, "provider", "api");
		modelId = modelId ?? nonEmptyString(record, "model");
		responseModelIdObservation = responseModelIdObservationFromRecord(record);
	}
	if (!sawAssistant) return null;
	if ((stopReason === "stop" || stopReason === "toolUse") && classifyTurnEnding(settled)?.kind === "no_answer")
		stopReason = "no_answer";
	if ((stopReason === "stop" || stopReason === "toolUse") && endedOnCancelledInterview(settled))
		stopReason = "cancelled";

	const lastRow = turn.rows[turn.rows.length - 1];
	const timing = turn.promptTurnId === null ? undefined : recordedTurnTimings(scoped).get(turn.promptTurnId);
	return {
		elapsedMs: timing?.elapsedMs ?? (lastRow ? millisBetween(turn.startedAt, lastRow.timestamp) : 0),
		...(timing?.humanWaitMs === undefined ? {} : { humanWaitMs: timing.humanWaitMs }),
		modelId: modelId ?? "unknown",
		connectionId: connectionId ?? "unknown",
		toolCount,
		toolErrorCount,
		stopReason,
		...(stopReason === "error" && failure !== undefined ? { failure } : {}),
		watchdogPeak: 0,
		truncated: false,
		responseModelIdObservation,
	};
}

/**
 * Whole-session (active-path) tool and error tally folded from already-loaded session entries
 * so resumed and branch-switched sessions report accurate `SESSION` counts with zero extra file read.
 * Mirrors `interactive-event-projection.ts`: counts gateway capability names, expands settled chain steps,
 * and excludes tool calls cut off by output limits (`outputLimitCutOffToolCallIds`).
 */
export function toolCountsFromLedger(
	entries: ReadonlyArray<SessionEntry>,
	activeLeafTurnId?: string | null,
): ToolTallySnapshot {
	const scoped = filterEntriesToActivePath(entries, activeLeafTurnId ?? undefined);
	const tools: Record<string, number> = {};
	let errors = 0;
	let truncatedResults = 0;
	let notRun = new Set<string>();

	const bumpTool = (name: string, isError: boolean, isTruncated: boolean): void => {
		if (!name) return;
		tools[name] = (tools[name] ?? 0) + 1;
		if (isError) errors += 1;
		if (isTruncated) truncatedResults += 1;
	};

	for (const entry of scoped) {
		if (entry.kind !== "message") continue;
		const record = payloadRecord(entry.payload);
		if (!record) continue;
		if (entry.role === "assistant") {
			if (record.terminalToolResult === true) continue;
			notRun = new Set(outputLimitCutOffToolCallIds(record));
			continue;
		}
		if (entry.role !== "tool_result") continue;
		if (typeof record.toolCallId === "string" && notRun.has(record.toolCallId)) continue;
		const rawName = typeof record.toolName === "string" ? record.toolName.trim() : "";
		if (rawName.length === 0) continue;
		const resultObj = payloadRecord(record.result);
		const details = payloadRecord(resultObj?.details);
		const steps = gatewayChainSteps(rawName, record.result);
		if (steps.length > 0) {
			for (const step of steps) {
				const stepDetails = payloadRecord(step.result.details);
				const stepTruncated =
					payloadRecord(stepDetails?.resultSize)?.truncated === true ||
					payloadRecord(stepDetails?.observation)?.truncated === true;
				bumpTool(step.capability, step.isError, stepTruncated);
			}
			continue;
		}
		const displayed = displayToolCall(rawName, undefined, details).toolName;
		const isError = record.isError === true || record.error === true;
		const isTruncated =
			record.truncated === true ||
			resultObj?.truncated === true ||
			payloadRecord(details?.resultSize)?.truncated === true ||
			payloadRecord(details?.observation)?.truncated === true;
		bumpTool(displayed, isError, isTruncated);
	}

	return { tools, errors, active: 0, truncatedResults };
}
