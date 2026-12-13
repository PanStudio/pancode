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
import { DEFAULT_DELEGATION_PERMISSION_TIMEOUT_MS } from "../core/defaults.js";
import { ToolNames } from "../core/tool-names.js";
import type { TurnConstraints } from "../core/turn-constraints.js";
import { isRecord } from "../core/type-guards.js";
import type { McpElicitationHost, McpElicitResult, McpElicitValue } from "../domains/mcp/index.js";
import { proposeTaskBankPromotion, type TaskMemorySnapshot } from "../domains/memory/index.js";
import type { DecisionBoardStore } from "../domains/session/decision-board.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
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
	const pendingById = new Map<
		string,
		{
			readonly requestId: string;
			readonly operatorOnly: boolean;
			readonly wire: WireQuestion[];
			readonly original: AskUserQuestion[];
			readonly settle: (result: AskUserResult) => void;
		}
	>();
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
		const original = questions.slice(0, MAX_QUESTIONS);
		const operatorOnly = questions.some((question) => question.operator_only === true);
		const fallback = options?.unattendedFallback === true;
		const requestTimeoutMs =
			(typeof bound.timeoutMs === "function" ? bound.timeoutMs() : bound.timeoutMs) ??
			DEFAULT_DELEGATION_PERMISSION_TIMEOUT_MS;
		// PanCode cannot answer an operator_only round, so the unattended window never closes it (F-C1).
		const unattendedMs = fallback && !operatorOnly ? (unattendedWindow() ?? 0) : 0;
		const timeoutMs = unattendedMs > 0 ? Math.min(unattendedMs, requestTimeoutMs) : requestTimeoutMs;
		let onAbort: (() => void) | undefined;
		let wasCancelled = false;
		const aborted = new Promise<"aborted">((resolve) => {
			onAbort = () => {
				wasCancelled = true;
				resolve("aborted");
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			pending.add(onAbort);
		});
		let resolveDirect: ((result: AskUserResult) => void) | null = null;
		const directAnswer = new Promise<{ kind: "direct"; result: AskUserResult }>((resolve) => {
			resolveDirect = (result) => resolve({ kind: "direct", result });
		});
		pendingById.set(interviewId, {
			requestId: interviewId,
			operatorOnly,
			wire,
			original,
			settle: (result) => resolveDirect?.(result),
		});
		bound.onPendingChanged?.();
		const capturedGrant = bound.captureDirectGrant?.() ?? null;
		const deadlineAt = performance.now() + timeoutMs;
		let remainingTimer: ReturnType<typeof setTimeout> | undefined;
		try {
			const reply = Promise.resolve()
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
					(value) => ({ kind: "reply" as const, value }),
					(err: unknown) => ({ kind: "failed" as const, err }),
				);
			let outcome = await Promise.race([reply, aborted, directAnswer]);
			if (
				typeof outcome === "object" &&
				outcome.kind === "reply" &&
				bound.authorizeDirectReply !== undefined &&
				!bound.authorizeDirectReply(outcome.value, { operatorOnly, capturedGrant })
			) {
				// Unauthorized direct reply must leave the exact same pending interview open with its remaining expiry window.
				const remainingMs = Math.max(0, Math.ceil(deadlineAt - performance.now()));
				const remainingTimeout = new Promise<{ kind: "failed"; err: AcpTimeoutError }>((resolve) => {
					remainingTimer = setTimeout(
						() => resolve({ kind: "failed", err: new AcpTimeoutError(ACP_INTERVIEW_REQUEST_METHOD, timeoutMs) }),
						remainingMs,
					);
				});
				outcome = await Promise.race([aborted, directAnswer, remainingTimeout]);
			}
			// Atomic first-close-wins guard: if another holder already settled via answerPending, honor that winner.
			if (typeof outcome === "object" && outcome.kind === "reply") {
				if (!pendingById.delete(interviewId)) {
					const won = await directAnswer;
					bound.transport.notify(ACP_INTERVIEW_CANCEL_METHOD, {
						sessionId,
						interviewId,
						settled: true,
						status: won.result.cancelled === true ? "cancelled" : "answered",
					});
					return won.result;
				}
			}
			if (outcome === "aborted" || wasCancelled) {
				// The parked request answers late into a promise nothing awaits; the
				// notification tells a client that supports it to drop the round.
				bound.transport.notify(ACP_INTERVIEW_CANCEL_METHOD, { sessionId, interviewId, status: "cancelled" });
				return cancelled();
			}
			if (outcome.kind === "direct") {
				bound.transport.notify(ACP_INTERVIEW_CANCEL_METHOD, {
					sessionId,
					interviewId,
					settled: true,
					status: outcome.result.cancelled === true ? "cancelled" : "answered",
				});
				return outcome.result;
			}
			if (outcome.kind === "failed") {
				bound.transport.notify(ACP_INTERVIEW_CANCEL_METHOD, {
					sessionId,
					interviewId,
					status: outcome.err instanceof AcpTimeoutError ? "expired" : "cancelled",
				});
				// A round nobody answered gets the TUI's outcome when its window
				// passes: an operator's own choice closes unanswered, and an ask_user
				// round closes with no answer. Any other round keeps the cancel below.
				if (outcome.err instanceof AcpTimeoutError && (operatorOnly || fallback)) {
					return { answers: [], timedOut: { afterSeconds: Math.round(timeoutMs / 1000) } };
				}
				// A client that refuses the round (no active turn, malformed) has not
				// answered it, so the caller sees the same cancel an Esc gives.
				bound.diagnostics?.(
					`interview request failed: ${outcome.err instanceof Error ? outcome.err.message : String(outcome.err)}`,
				);
				return cancelled();
			}
			const result = readResult(outcome.value, wire, original);
			if (result === null) {
				bound.diagnostics?.("interview reply did not match the answer contract");
				return cancelled();
			}
			return result;
		} finally {
			if (remainingTimer !== undefined) clearTimeout(remainingTimer);
			pendingById.delete(interviewId);
			bound.onPendingChanged?.();
			if (onAbort !== undefined) {
				signal?.removeEventListener("abort", onAbort);
				pending.delete(onAbort);
			}
		}
	};
	return {
		ask,
		cancel,
		pendingQuestions: () =>
			[...pendingById.values()].map((entry) => ({ requestId: entry.requestId, operatorOnly: entry.operatorOnly })),
		answerPending: (interviewId, submission) => {
			const entry = pendingById.get(interviewId);
			if (entry === undefined) {
				return { ok: false, code: "stale-request", reason: `interview ${interviewId} is not pending` };
			}
			const result = readResult(submission, entry.wire, entry.original);
			if (result === null) {
				return {
					ok: false,
					code: "invalid-input",
					reason: "interview reply did not match the answer contract",
				};
			}
			pendingById.delete(interviewId);
			entry.settle(result);
			return { ok: true };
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
	const pendingById = new Map<
		string,
		{
			readonly requestId: string;
			readonly mode: "form" | "url";
			readonly settle: (result: McpElicitResult) => void;
		}
	>();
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
		let stopped: "aborted" | "completed" | null = null;
		let wake = (): void => {};
		const woken = new Promise<null>((resolve) => {
			wake = () => resolve(null);
		});
		let resolveDirect: ((result: McpElicitResult) => void) | null = null;
		const directAnswer = new Promise<{ kind: "direct"; result: McpElicitResult }>((resolve) => {
			resolveDirect = (result) => resolve({ kind: "direct", result });
		});
		const onAbort = (): void => {
			stopped ??= "aborted";
			wake();
		};
		const onComplete = (): void => {
			stopped ??= "completed";
			wake();
		};
		context.signal.addEventListener("abort", onAbort, { once: true });
		context.completed?.addEventListener("abort", onComplete, { once: true });
		pending.add(onAbort);
		const capturedGrant = bound.captureDirectGrant?.() ?? null;
		const deadlineAt = performance.now() + timeoutMs;
		let remainingTimer: ReturnType<typeof setTimeout> | undefined;
		pendingById.set(elicitationId, {
			requestId: elicitationId,
			mode: request.mode,
			settle: (result) => resolveDirect?.(result),
		});
		bound.onPendingChanged?.();
		try {
			const reply = Promise.resolve()
				.then(() =>
					bound.transport.request<unknown>(
						ACP_ELICITATION_REQUEST_METHOD,
						{ sessionId, elicitationId, server: serverId, ...asked },
						timeoutMs,
					),
				)
				.then(
					(value) => ({ kind: "reply" as const, value }),
					(err: unknown) => ({ kind: "failed" as const, err }),
				);
			let outcome = await Promise.race([reply, woken, directAnswer]);
			if (
				outcome !== null &&
				outcome.kind === "reply" &&
				bound.authorizeDirectReply !== undefined &&
				!bound.authorizeDirectReply(outcome.value, { operatorOnly: false, capturedGrant })
			) {
				// Unauthorized direct reply must leave the exact same pending elicitation open with its remaining expiry window.
				const remainingMs = Math.max(0, Math.ceil(deadlineAt - performance.now()));
				const remainingTimeout = new Promise<{ kind: "failed"; err: AcpTimeoutError }>((resolve) => {
					remainingTimer = setTimeout(
						() => resolve({ kind: "failed", err: new AcpTimeoutError(ACP_ELICITATION_REQUEST_METHOD, timeoutMs) }),
						remainingMs,
					);
				});
				outcome = await Promise.race([woken, directAnswer, remainingTimeout]);
			}
			// Atomic first-close-wins guard: if an authorized control holder already settled via answerPending, honor that winner.
			if (outcome !== null && outcome.kind === "reply") {
				if (!pendingById.delete(elicitationId)) {
					const won = await directAnswer;
					bound.transport.notify(ACP_ELICITATION_CANCEL_METHOD, {
						sessionId,
						elicitationId,
						settled: true,
						action: won.result.action,
					});
					return won.result;
				}
			}
			if (outcome === null || stopped !== null) {
				bound.transport.notify(ACP_ELICITATION_CANCEL_METHOD, {
					sessionId,
					elicitationId,
					...(stopped === "completed"
						? { completed: true, settled: true, action: "accept" as const }
						: { status: "cancelled" as const }),
				});
				return { action: stopped === "completed" ? "accept" : "cancel" };
			}
			if (outcome.kind === "direct") {
				bound.transport.notify(ACP_ELICITATION_CANCEL_METHOD, {
					sessionId,
					elicitationId,
					settled: true,
					action: outcome.result.action,
				});
				return outcome.result;
			}
			if (outcome.kind === "failed") {
				bound.transport.notify(ACP_ELICITATION_CANCEL_METHOD, {
					sessionId,
					elicitationId,
					status: outcome.err instanceof AcpTimeoutError ? "expired" : "cancelled",
				});
				if (!(outcome.err instanceof AcpTimeoutError))
					bound.diagnostics?.(
						`elicitation request failed: ${outcome.err instanceof Error ? outcome.err.message : String(outcome.err)}`,
					);
				return { action: "cancel" };
			}
			const result = readElicitReply(outcome.value, request.mode);
			if (result === null) {
				bound.diagnostics?.("elicitation reply did not match the ElicitResult contract");
				return { action: "cancel" };
			}
			return result;
		} finally {
			if (remainingTimer !== undefined) clearTimeout(remainingTimer);
			pendingById.delete(elicitationId);
			bound.onPendingChanged?.();
			context.signal.removeEventListener("abort", onAbort);
			context.completed?.removeEventListener("abort", onComplete);
			pending.delete(onAbort);
		}
	};
	return {
		elicit,
		cancel,
		pendingElicitations: () =>
			[...pendingById.values()].map((entry) => ({ requestId: entry.requestId, mode: entry.mode })),
		answerPending: (elicitationId, submission) => {
			const entry = pendingById.get(elicitationId);
			if (entry === undefined) {
				return { ok: false, code: "stale-request", reason: `elicitation ${elicitationId} is not pending` };
			}
			const result = readElicitReply(submission, entry.mode);
			if (result === null) {
				return {
					ok: false,
					code: "invalid-input",
					reason: "elicitation reply did not match the ElicitResult contract",
				};
			}
			pendingById.delete(elicitationId);
			entry.settle(result);
			return { ok: true };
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
