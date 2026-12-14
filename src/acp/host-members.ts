// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The ACP host's members for the allowlisted commands that need more than a
 * reply: the worker runs `/share` picks from, the record `/oracle` briefs on,
 * and the tool calls `/council` makes on the operator's behalf.
 *
 * `/council` is a plan-scale dispatch, and supervised autonomy parks it for
 * approval. The ACP permission bridge binds an approval to a `tool_call` the
 * client has already been shown, so a dispatch the host starts is announced
 * through the same engine-shaped events the chat emits, under one call id, and
 * the registry is invoked under that id. Nothing here builds a request,
 * resolves a route, or touches the dispatch domain; the registry admits the
 * call exactly as it admits a model's.
 *
 * It also holds the interview channel: the host's `ask_user` handler is
 * installed at boot, before the transport exists, so it asks through a binding
 * the server attaches once it is serving.
 *
 * Only the composition root imports this module (a declared seam in
 * tests/boundaries/check-boundaries.ts), so the worker-stream and oracle
 * modules it reaches stay off the ACP CLI's own import graph.
 */

import { randomUUID } from "node:crypto";
import { DEFAULT_DELEGATION_PERMISSION_TIMEOUT_MS } from "../core/settings-schema.js";
import { ToolNames } from "../core/tool-names.js";
import type { TurnConstraints } from "../core/turn-constraints.js";
import { isRecord } from "../core/type-guards.js";
import type { AttachQuestionViewInput } from "../domains/attach/protocol.js";
import type { McpElicitationHost, McpElicitResult, McpElicitValue } from "../domains/mcp/index.js";
import { proposeTaskBankPromotion, type TaskMemorySnapshot } from "../domains/memory/index.js";
import type { DecisionBoardStore } from "../domains/session/decision-board.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import type { AttachQuestionScreenPort } from "../session-control/attach-host.js";
import { formatDecisionCorrectionTurn } from "../session-control/decision-correction.js";
import { councilShortfall, councilSkippedSeats, voteTally } from "../session-control/poll.js";
import type { CouncilDispatchOutcome } from "../session-control/slash-command-types.js";
import {
	type AskUserHandler,
	type AskUserQuestion,
	type AskUserResult,
	recommendedOptionIndex,
} from "../tools/ask-user.js";
import type { ToolRegistry } from "../tools/registry/contract.js";
import { AcpTimeoutError } from "./errors.js";
import type {
	AcpBoardActions,
	AcpElicitationChannel,
	AcpInterviewBinding,
	AcpInterviewChannel,
} from "./server-options.js";
import {
	ACP_ELICITATION_CANCEL_METHOD,
	ACP_ELICITATION_REQUEST_METHOD,
	ACP_INTERVIEW_CANCEL_METHOD,
	ACP_INTERVIEW_META_KEY,
	ACP_INTERVIEW_REQUEST_METHOD,
} from "./types.js";

export { oracleBriefingFromEntries } from "../session-control/oracle.js";
export { followWorkerRuns } from "../session-control/worker-run-ledger.js";

interface HostToolEvents {
	emit(event: Record<string, unknown>): void;
	onEvent(handler: (event: unknown) => void): () => void;
}

export function createHostToolEvents(): HostToolEvents {
	const handlers = new Set<(event: unknown) => void>();
	return {
		emit: (event) => {
			for (const handler of handlers) handler(event);
		},
		onEvent: (handler) => {
			handlers.add(handler);
			return () => handlers.delete(handler);
		},
	};
}

/** A vote council's tally, so `/poll` over ACP prints the distribution the TUI prints. */
function tallyOf(details: Readonly<Record<string, unknown>> | undefined): { tally?: Record<string, number> } {
	const tally = voteTally(details);
	return tally !== undefined ? { tally } : {};
}

/** A council where some members answered and some failed, so `/council` over ACP says partial as the TUI does. */
function partialOf(details: Readonly<Record<string, unknown>> | undefined): {
	partial?: { answered: number; total: number; failed: string[] };
} {
	const partial = councilShortfall(details);
	return partial !== undefined ? { partial } : {};
}

/** Seats skipped because their connection was down, named as the TUI names them rather than counted as failures. */
function skippedOf(details: Readonly<Record<string, unknown>> | undefined): {
	skipped?: { answered: number; ran: number; labels: string[] };
} {
	const skipped = councilSkippedSeats(details);
	return skipped !== undefined ? { skipped } : {};
}

/** One dispatch the operator asked for by command, announced, admitted and settled as a model's call is. */
export async function runHostDispatch(
	registry: Pick<ToolRegistry, "invoke">,
	events: HostToolEvents,
	args: Readonly<Record<string, unknown>>,
	turnConstraints?: TurnConstraints,
): Promise<CouncilDispatchOutcome> {
	const toolCallId = `host-${randomUUID()}`;
	events.emit({ type: "tool_execution_start", toolCallId, toolName: ToolNames.Dispatch, args: { ...args } });
	const startedAt = performance.now();
	const verdict = await registry.invoke(
		{ tool: ToolNames.Dispatch, args: { ...args } },
		{ toolCallId, operatorStarted: true, ...(turnConstraints !== undefined ? { turnConstraints } : {}) },
	);
	const outcome: CouncilDispatchOutcome =
		verdict.kind === "blocked"
			? { status: "blocked", reason: verdict.reason }
			: verdict.kind === "not_visible"
				? { status: "error", message: verdict.reason }
				: verdict.result.kind === "error"
					? {
							status: "error",
							message: verdict.result.message,
							...tallyOf(verdict.result.details),
							...partialOf(verdict.result.details),
							...skippedOf(verdict.result.details),
						}
					: { status: "ok", ...tallyOf(verdict.result.details), ...skippedOf(verdict.result.details) };
	const text =
		verdict.kind === "ok" && verdict.result.kind === "ok"
			? verdict.result.output
			: outcome.status === "blocked"
				? outcome.reason
				: outcome.status === "error"
					? outcome.message
					: "";
	events.emit({
		type: "tool_execution_end",
		toolCallId,
		toolName: ToolNames.Dispatch,
		result: { content: [{ type: "text", text }] },
		isError: outcome.status !== "ok",
		durationMs: Math.round(performance.now() - startedAt),
	});
	return outcome;
}

/**
 * The board panel's writes with the terminal overlays' semantics. Superseding
 * a decision keeps it in the record, marked superseded; a correction also
 * yields the exact turn the terminal submits, for the client to send as a
 * visible prompt. A decision already superseded is left alone, so a retried
 * press writes nothing. A proposal goes through the same memory-domain
 * function the /memory overlay uses, whose derived ids make a retry find the
 * existing candidate.
 */
export function bindBoardActions(deps: {
	decisionBoard: Pick<DecisionBoardStore, "snapshot" | "supersede">;
	taskBank: () => TaskMemorySnapshot;
	currentSession: () => { id: string; cwd: string } | null | undefined;
	dataDir: string;
	sessionFlowRestricted?: (sessionId: string) => boolean;
}): AcpBoardActions {
	return {
		supersedeDecision: (interviewId, key, correction) => {
			const decision = deps.decisionBoard
				.snapshot()
				.find((entry) => entry.interviewId === interviewId)
				?.decisions.find((row) => row.key === key);
			if (decision === undefined) throw new Error(`decision ${key} is not on the board`);
			if (decision.status !== "active") return { status: "already_superseded" };
			deps.decisionBoard.supersede(interviewId, key, correction);
			return {
				status: "superseded",
				...(correction === undefined
					? {}
					: {
							correctionTurn: formatDecisionCorrectionTurn(
								{ interviewId, key, label: decision.label ?? decision.key, value: decision.value },
								correction,
							),
						}),
			};
		},
		proposeMemory: async (entryId, scope) => {
			const session = deps.currentSession();
			if (!session) throw new Error("memory promotion requires an active session");
			if (deps.sessionFlowRestricted?.(session.id) === true)
				throw new Error("this session carries an information-flow restriction, and a record reaches every later route");
			const bank = deps.taskBank();
			const entry = [...bank.knowledge, ...bank.procedural].find((row) => row.id === entryId);
			if (entry === undefined) throw new Error(`task-bank entry ${entryId} is not in this session`);
			const result = await proposeTaskBankPromotion(deps.dataDir, { id: session.id, cwd: session.cwd }, entry, scope);
			return { created: result.created, recordId: result.record.id };
		},
	};
}

/**
 * `ask_user` and the harness cards (the merge card) for an ACP client that
 * advertised `pancode/interviews`. The host's handler is installed once at
 * boot, before the transport exists, so it asks through a binding the server
 * attaches when it starts serving. With no binding, or a client that did not
 * opt in, every round reads as the operator's cancel, which is what a surface
 * with nobody to ask has always answered.
 */
// The client's own request contract bounds a round; a longer string is cut
// rather than refused, because a refused round parks the model on a cancel.
const MAX_QUESTIONS = 4;
const MAX_OPTIONS = 16;
const MAX_QUESTION_CHARS = 8192;
const MAX_HEADER_CHARS = 128;
const MAX_LABEL_CHARS = 512;
const MAX_DESCRIPTION_CHARS = 2048;
const MAX_ANSWER_CHARS = 16 * 1024;

interface WireQuestion {
	question: string;
	header?: string;
	options?: Array<{ label: string; description?: string }>;
	multi_select?: boolean;
}

function cancelled(): AskUserResult {
	return { answers: [], cancelled: true };
}

function cut(value: string, max: number): string {
	return value.length > max ? value.slice(0, max) : value;
}

/**
 * The client's request shape, and the wire index of the option the host
 * recommends: the harness's `defaultOption` when it set one, else the question's
 * marked recommended option (`recommendedOptionIndex`). Null when that option
 * did not survive to the wire or the question has none.
 */
function wireQuestion(question: AskUserQuestion): { wire: WireQuestion; recommended: number | null } | null {
	const text = cut(sanitizeCallTargetText(question.question), MAX_QUESTION_CHARS);
	if (text.length === 0) return null;
	const source = question.options ?? [];
	const preferred =
		question.defaultOption !== undefined && source[question.defaultOption] !== undefined
			? question.defaultOption
			: recommendedOptionIndex(question);
	const kept = source
		.map((option, index) => ({
			index,
			label: cut(sanitizeCallTargetText(option.label), MAX_LABEL_CHARS),
			description: option.description,
		}))
		.filter((option) => option.label.length > 0)
		.slice(0, MAX_OPTIONS);
	const recommendedAt = kept.findIndex((option) => option.index === preferred);
	const options = kept.map((option) => ({
		label: option.label,
		...(option.description !== undefined && option.description.length > 0
			? { description: cut(sanitizeCallTargetText(option.description), MAX_DESCRIPTION_CHARS) }
			: {}),
	}));
	const header = question.header !== undefined ? cut(sanitizeCallTargetText(question.header), MAX_HEADER_CHARS) : "";
	return {
		wire: {
			question: text,
			...(header.length > 0 ? { header } : {}),
			...(options.length > 0 ? { options } : {}),
			...(question.multi_select === true ? { multi_select: true } : {}),
		},
		recommended: recommendedAt < 0 ? null : recommendedAt,
	};
}

/** The client's reply, or null when it does not carry the AskUserResult shape. */
function readResult(value: unknown, wire: WireQuestion[], original: AskUserQuestion[]): AskUserResult | null {
	if (!isRecord(value)) return null;
	if (value.cancelled === true) return cancelled();
	if (value.cancelled !== undefined && value.cancelled !== false) return null;
	if (!Array.isArray(value.answers) || value.answers.length !== wire.length) return null;
	const answers: AskUserResult["answers"] = [];
	for (const [index, raw] of value.answers.entries()) {
		const question = wire[index];
		const source = original[index];
		if (
			question === undefined ||
			source === undefined ||
			!isRecord(raw) ||
			raw.question !== question.question ||
			typeof raw.answer !== "string" ||
			raw.answer.trim().length === 0 ||
			raw.answer.length > MAX_ANSWER_CHARS ||
			(raw.value !== undefined && (typeof raw.value !== "string" || raw.value.length > MAX_ANSWER_CHARS))
		)
			return null;
		const offered = question.options ?? [];
		if (new Set(offered.map((option) => option.label)).size !== offered.length) return null;
		const canonical = (source.options ?? [])
			.filter((option) => sanitizeCallTargetText(option.label).length > 0)
			.slice(0, MAX_OPTIONS);
		let selected: string[] | undefined;
		if (raw.options !== undefined) {
			if (
				!Array.isArray(raw.options) ||
				raw.options.some((label) => typeof label !== "string") ||
				new Set(raw.options).size !== raw.options.length ||
				(question.multi_select !== true && raw.options.length > 1)
			)
				return null;
			const text = typeof raw.value === "string" ? raw.value.trim() : "";
			if (raw.options.length > 0 && raw.answer !== [...raw.options, ...(text ? [text] : [])].join("; ")) return null;
			selected = [];
			for (const label of raw.options) {
				const position = offered.findIndex((option) => option.label === label);
				const option = canonical[position];
				if (position < 0 || option === undefined) return null;
				selected.push(option.label);
			}
		}
		answers.push({
			question: source.question,
			answer: raw.answer,
			...(selected !== undefined && selected.length > 0 ? { options: selected } : {}),
			...(typeof raw.value === "string" ? { value: raw.value } : {}),
		});
	}
	return { answers };
}

/**
 * `unattendedWindowMs` is the operator's `safety.unattendedAfterMs` (0 for none). An ask_user round
 * (`unattendedFallback`) waits the smaller of it and the client's request timeout, and a round nobody answered
 * comes back `timedOut`, so the tool closes it with no answer as the terminal does, instead of ending the turn.
 */
export function createAcpInterviewChannel(
	channelOptions: { unattendedWindowMs?: () => number } = {},
): AcpInterviewChannel {
	let binding: AcpInterviewBinding | null = null;
	const unattendedWindow = (): number | undefined => channelOptions.unattendedWindowMs?.();
	const pending = new Set<() => void>();
	interface PendingInterview {
		readonly view: AttachQuestionViewInput;
		readonly interviewId: string;
		readonly operatorOnly: boolean;
		readonly answer: (
			submission: unknown,
		) => { readonly ok: true } | { readonly ok: false; readonly code: string; readonly reason: string };
	}
	const openInterviews = new Map<string, PendingInterview>();
	const opened = new Set<Parameters<AttachQuestionScreenPort["onQuestionOpened"]>[0]>();
	const closed = new Set<Parameters<AttachQuestionScreenPort["onQuestionClosed"]>[0]>();
	const cancel = (): void => {
		for (const abort of pending) abort();
	};
	const ask: AskUserHandler = async (questions, options) => {
		const bound = binding;
		if (bound === null || !bound.enabled()) return cancelled();
		const sessionId = bound.sessionId();
		const shown = questions.slice(0, MAX_QUESTIONS).map(wireQuestion);
		const projected = shown.filter((question) => question !== null);
		const wire = projected.map((question) => question.wire);
		if (sessionId === null || wire.length === 0 || wire.length !== shown.length) return cancelled();
		const signal = options?.signal;
		if (signal?.aborted === true) return cancelled();
		const interviewId = `interview-${randomUUID()}`;
		const operatorOnly = questions.some((question) => question.operator_only === true);
		const fallback = options?.unattendedFallback === true;
		const requestTimeoutMs =
			(typeof bound.timeoutMs === "function" ? bound.timeoutMs() : bound.timeoutMs) ??
			DEFAULT_DELEGATION_PERMISSION_TIMEOUT_MS;
		// PanCode cannot answer an operator_only round, so the unattended window never closes it (F-C1).
		const unattendedMs = fallback && !operatorOnly ? (unattendedWindow() ?? 0) : 0;
		const timeoutMs = unattendedMs > 0 ? Math.min(unattendedMs, requestTimeoutMs) : requestTimeoutMs;
		const captured = bound.captureControl?.() ?? null;
		let settled = false;
		let resolveFinal: (
			outcome:
				| { readonly kind: "answered"; readonly result: AskUserResult; readonly notifyWithdraw: boolean }
				| { readonly kind: "aborted" }
				| { readonly kind: "timeout" }
				| { readonly kind: "failed"; readonly message: string },
		) => void = () => {};
		const finalPromise = new Promise<
			| { readonly kind: "answered"; readonly result: AskUserResult; readonly notifyWithdraw: boolean }
			| { readonly kind: "aborted" }
			| { readonly kind: "timeout" }
			| { readonly kind: "failed"; readonly message: string }
		>((resolve) => {
			resolveFinal = resolve;
		});
		const deadlineTimer = setTimeout(() => {
			if (settled) return;
			settled = true;
			resolveFinal({ kind: "timeout" });
		}, timeoutMs);
		deadlineTimer.unref?.();
		const onAbort = (): void => {
			if (settled) return;
			settled = true;
			resolveFinal({ kind: "aborted" });
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		pending.add(onAbort);
		const originalSlice = questions.slice(0, MAX_QUESTIONS);
		const view = {
			requestId: interviewId,
			operatorOnly,
			questions: wire.map(({ multi_select, ...item }, index) => ({
				...item,
				allowFreeText: !item.options?.length || originalSlice[index]?.fixedChoices !== true,
				multiSelect: multi_select === true,
			})),
		};
		openInterviews.set(interviewId, {
			view,
			interviewId,
			operatorOnly,
			answer(submission) {
				if (settled) return { ok: false, code: "stale-request", reason: "interview round is already settled" };
				const parsed = readResult(submission, wire, originalSlice);
				if (parsed === null) {
					return { ok: false, code: "invalid-input", reason: "interview reply did not match the answer contract" };
				}
				settled = true;
				resolveFinal({ kind: "answered", result: parsed, notifyWithdraw: true });
				return { ok: true };
			},
		});
		for (const listener of opened) listener(view);
		bound.onPendingChanged?.();
		let status: "answered" | "cancelled" | "expired" = "cancelled";
		try {
			void Promise.resolve()
				.then(() =>
					bound.transport.request<unknown>(
						ACP_INTERVIEW_REQUEST_METHOD,
						{
							sessionId,
							interviewId,
							questions: wire,
							_meta: {
								[ACP_INTERVIEW_META_KEY]: {
									version: 1,
									operatorOnly,
									recommended: projected.map((question) => question.recommended),
								},
							},
						},
						timeoutMs,
					),
				)
				.then(
					(value) => {
						if (settled) return;
						const auth = bound.authorizeReply?.(value, captured, { operatorOnly });
						if (auth !== undefined && !auth.ok) {
							bound.diagnostics?.(`ignored unauthorized interview reply (${auth.code}): ${auth.reason}`);
							return;
						}
						const parsed = readResult(value, wire, originalSlice);
						if (parsed === null) {
							bound.diagnostics?.("interview reply did not match the answer contract");
							settled = true;
							resolveFinal({ kind: "failed", message: "malformed interview reply" });
							return;
						}
						settled = true;
						resolveFinal({ kind: "answered", result: parsed, notifyWithdraw: false });
					},
					(err: unknown) => {
						if (settled) return;
						if (err instanceof AcpTimeoutError) {
							settled = true;
							resolveFinal({ kind: "timeout" });
							return;
						}
						settled = true;
						resolveFinal({
							kind: "failed",
							message: err instanceof Error ? err.message : String(err),
						});
					},
				);
			const outcome = await finalPromise;
			if (outcome.kind === "answered") {
				status = outcome.result.cancelled ? "cancelled" : "answered";
				if (outcome.notifyWithdraw) {
					bound.transport.notify(ACP_INTERVIEW_CANCEL_METHOD, {
						sessionId,
						interviewId,
						settled: true,
						status: outcome.result.cancelled === true ? "cancelled" : "answered",
					});
				}
				return outcome.result;
			}
			if (outcome.kind === "timeout") {
				status = "expired";
				bound.transport.notify(ACP_INTERVIEW_CANCEL_METHOD, { sessionId, interviewId, status: "expired" });
				if (operatorOnly || fallback) {
					return { answers: [], timedOut: { afterSeconds: Math.round(timeoutMs / 1000) } };
				}
				return cancelled();
			}
			bound.transport.notify(ACP_INTERVIEW_CANCEL_METHOD, { sessionId, interviewId, status: "cancelled" });
			if (outcome.kind === "failed") {
				bound.diagnostics?.(`interview request failed: ${outcome.message}`);
			}
			return cancelled();
		} finally {
			clearTimeout(deadlineTimer);
			openInterviews.delete(interviewId);
			for (const listener of closed) listener({ requestId: interviewId, status });
			signal?.removeEventListener("abort", onAbort);
			pending.delete(onAbort);
			bound.onPendingChanged?.();
		}
	};
	return {
		ask,
		cancel,
		questions: {
			questionOnScreen: () => openInterviews.values().next().value?.view ?? null,
			onQuestionOpened(listener) {
				opened.add(listener);
				return () => opened.delete(listener);
			},
			onQuestionClosed(listener) {
				closed.add(listener);
				return () => closed.delete(listener);
			},
			answerOnScreen(id, replies) {
				const entry = openInterviews.get(id);
				if (!entry) return { status: "stale" };
				if (
					replies.some(
						(reply, index) => !entry.view.questions[index]?.allowFreeText && (reply.text?.trim() || !reply.options?.length),
					)
				) {
					return { status: "refused", detail: "choose one of the offered options" };
				}
				const answers = replies.map(({ options, text }, index) => ({
					question: entry.view.questions[index]?.question,
					answer: [...(options ?? []), ...(text?.trim() ? [text.trim()] : [])].join("; "),
					options,
					value: text,
				}));
				const result = entry.answer({ answers });
				if (result.ok) return { status: "resolved", answers: answers.map((item) => item.answer) };
				return result.code === "stale-request" ? { status: "stale" } : { status: "refused", detail: result.reason };
			},
		},
		pendingIds: () =>
			[...openInterviews.values()].map((entry) => ({
				requestId: entry.interviewId,
				operatorOnly: entry.operatorOnly,
			})),
		answerPending: (interviewId, submission) => {
			const entry = openInterviews.get(interviewId);
			if (!entry) return { ok: false, code: "stale-request", reason: "no pending interview round matches this id" };
			return entry.answer(submission);
		},
		attach(next) {
			cancel();
			binding = next;
			return () => {
				if (binding === next) {
					cancel();
					binding = null;
				}
			};
		},
	};
}

/** The most form values a client reply may carry, past the 24 fields a form shows. */
const MAX_ELICIT_KEYS = 32;

/** A client's ElicitResult, or null when it does not carry that shape. The form is checked against its schema later. */
function readElicitReply(value: unknown, mode: "form" | "url"): McpElicitResult | null {
	if (!isRecord(value)) return null;
	const { action } = value;
	if (action === "decline" || action === "cancel") return { action };
	if (action !== "accept") return null;
	if (mode === "url") return { action };
	if (!isRecord(value.content)) return null;
	const entries = Object.entries(value.content);
	if (entries.length > MAX_ELICIT_KEYS) return null;
	const content: Record<string, McpElicitValue> = {};
	for (const [key, item] of entries) {
		const fits =
			typeof item === "string" ||
			typeof item === "boolean" ||
			(typeof item === "number" && Number.isFinite(item)) ||
			(Array.isArray(item) && item.every((entry) => typeof entry === "string"));
		if (!fits || key.length > MAX_LABEL_CHARS) return null;
		content[key] = item as McpElicitValue;
	}
	return { action, content };
}

/**
 * MCP elicitations for an ACP client that advertised `pancode/elicitation`,
 * bound like the interview channel. The wire carries the request PanCode
 * already read (fields bounded, the link inspected), never the server's raw
 * schema. With no binding, no opt-in or no session, every elicitation reads as
 * the operator's cancel. A link the server reports finished ends the client's
 * card as its Retry would.
 */
export function createAcpElicitationChannel(): AcpElicitationChannel {
	let binding: AcpInterviewBinding | null = null;
	const pending = new Set<() => void>();
	interface PendingElicitation {
		readonly elicitationId: string;
		readonly answer: (
			response: unknown,
		) => { readonly ok: true } | { readonly ok: false; readonly code: string; readonly reason: string };
	}
	const openElicitations = new Map<string, PendingElicitation>();
	const cancel = (): void => {
		for (const abort of [...pending]) abort();
	};
	const elicit: McpElicitationHost = async (serverId, request, context) => {
		const bound = binding;
		if (bound === null || !bound.enabled()) return { action: "cancel" };
		const sessionId = bound.sessionId();
		if (sessionId === null || context.signal.aborted) return { action: "cancel" };
		if (context.completed?.aborted === true) return { action: "accept" };
		const elicitationId = `elicitation-${randomUUID()}`;
		const timeoutMs =
			(typeof bound.timeoutMs === "function" ? bound.timeoutMs() : bound.timeoutMs) ??
			DEFAULT_DELEGATION_PERMISSION_TIMEOUT_MS;
		const asked =
			request.mode === "form"
				? { mode: "form", message: request.message, fields: request.fields }
				: {
						mode: "url",
						message: request.message,
						url: request.url,
						host: request.host,
						domain: request.domain,
						warnings: request.warnings,
						awaitCompletion: context.awaitCompletion,
						consented: context.consented,
					};
		const captured = bound.captureControl?.() ?? null;
		let settled = false;
		let resolveFinal: (
			outcome:
				| { readonly kind: "answered"; readonly result: McpElicitResult; readonly notifyWithdraw: boolean }
				| { readonly kind: "completed" }
				| { readonly kind: "aborted" }
				| { readonly kind: "timeout" }
				| { readonly kind: "failed"; readonly message: string },
		) => void = () => {};
		const finalPromise = new Promise<
			| { readonly kind: "answered"; readonly result: McpElicitResult; readonly notifyWithdraw: boolean }
			| { readonly kind: "completed" }
			| { readonly kind: "aborted" }
			| { readonly kind: "timeout" }
			| { readonly kind: "failed"; readonly message: string }
		>((resolve) => {
			resolveFinal = resolve;
		});
		const deadlineTimer = setTimeout(() => {
			if (settled) return;
			settled = true;
			resolveFinal({ kind: "timeout" });
		}, timeoutMs);
		deadlineTimer.unref?.();
		const onAbort = (): void => {
			if (settled) return;
			settled = true;
			resolveFinal({ kind: "aborted" });
		};
		const onComplete = (): void => {
			if (settled) return;
			settled = true;
			resolveFinal({ kind: "completed" });
		};
		context.signal.addEventListener("abort", onAbort, { once: true });
		context.completed?.addEventListener("abort", onComplete, { once: true });
		pending.add(onAbort);
		openElicitations.set(elicitationId, {
			elicitationId,
			answer(response) {
				if (settled) return { ok: false, code: "stale-request", reason: "elicitation prompt is already settled" };
				const parsed = readElicitReply(response, request.mode);
				if (parsed === null) {
					return { ok: false, code: "invalid-input", reason: "elicitation reply did not match the ElicitResult contract" };
				}
				settled = true;
				resolveFinal({ kind: "answered", result: parsed, notifyWithdraw: true });
				return { ok: true };
			},
		});
		bound.onPendingChanged?.();
		try {
			void Promise.resolve()
				.then(() =>
					bound.transport.request<unknown>(
						ACP_ELICITATION_REQUEST_METHOD,
						{ sessionId, elicitationId, server: serverId, ...asked },
						timeoutMs,
					),
				)
				.then(
					(value) => {
						if (settled) return;
						const auth = bound.authorizeReply?.(value, captured, { requireHuman: true });
						if (auth !== undefined && !auth.ok) {
							bound.diagnostics?.(`ignored unauthorized elicitation reply (${auth.code}): ${auth.reason}`);
							return;
						}
						const parsed = readElicitReply(value, request.mode);
						if (parsed === null) {
							bound.diagnostics?.("elicitation reply did not match the ElicitResult contract");
							settled = true;
							resolveFinal({ kind: "failed", message: "malformed elicitation reply" });
							return;
						}
						settled = true;
						resolveFinal({ kind: "answered", result: parsed, notifyWithdraw: false });
					},
					(err: unknown) => {
						if (settled) return;
						if (err instanceof AcpTimeoutError) {
							settled = true;
							resolveFinal({ kind: "timeout" });
							return;
						}
						settled = true;
						resolveFinal({
							kind: "failed",
							message: err instanceof Error ? err.message : String(err),
						});
					},
				);
			const outcome = await finalPromise;
			if (outcome.kind === "answered") {
				if (outcome.notifyWithdraw) {
					bound.transport.notify(ACP_ELICITATION_CANCEL_METHOD, {
						sessionId,
						elicitationId,
						settled: true,
						action: outcome.result.action,
					});
				}
				return outcome.result;
			}
			if (outcome.kind === "completed") {
				bound.transport.notify(ACP_ELICITATION_CANCEL_METHOD, {
					sessionId,
					elicitationId,
					completed: true,
					settled: true,
					action: "accept",
				});
				return { action: "accept" };
			}
			if (outcome.kind === "timeout") {
				bound.transport.notify(ACP_ELICITATION_CANCEL_METHOD, { sessionId, elicitationId, status: "expired" });
				return { action: "cancel" };
			}
			bound.transport.notify(ACP_ELICITATION_CANCEL_METHOD, { sessionId, elicitationId, status: "cancelled" });
			if (outcome.kind === "failed") {
				bound.diagnostics?.(`elicitation request failed: ${outcome.message}`);
			}
			return { action: "cancel" };
		} finally {
			clearTimeout(deadlineTimer);
			openElicitations.delete(elicitationId);
			context.signal.removeEventListener("abort", onAbort);
			context.completed?.removeEventListener("abort", onComplete);
			pending.delete(onAbort);
			bound.onPendingChanged?.();
		}
	};
	return {
		elicit,
		cancel,
		pendingIds: () => [...openElicitations.values()].map((entry) => ({ requestId: entry.elicitationId })),
		answerPending: (elicitationId, response) => {
			const entry = openElicitations.get(elicitationId);
			if (!entry) return { ok: false, code: "stale-request", reason: "no pending elicitation matches this id" };
			return entry.answer(response);
		},
		attach(next) {
			cancel();
			binding = next;
			return () => {
				if (binding === next) {
					cancel();
					binding = null;
				}
			};
		},
	};
}
