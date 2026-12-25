// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Session-ledger persistence for the chat loop: assistant, user, tool-call,
 * tool-result, retry-status, and model-change rows, plus the queued-user-echo
 * handshake with the queue mirror. Owns the ledger cursor semantics: every
 * append advances `state.lastTurnId`.
 */

import type { BackendCompletionTimings } from "../core/cache-telemetry.js";
import type { PancodeSettings } from "../core/config.js";
import { messageUsageForAccounting } from "../core/message-accounting.js";
import type { PackIdentity } from "../core/pack-identity.js";
import { mainRoute } from "../core/route-layers.js";
import type { FactSum } from "../core/telemetry/fact.js";
import { sumFactSums, sumFacts } from "../core/telemetry/pricing.js";
import { asRecord } from "../core/type-guards.js";
import type { QueuedMemberView } from "../core/views/steering-format.js";
import type { MiddlewareToolChoiceControl } from "../domains/middleware/index.js";
import { noteAnthropicStreamQuota, noteCodexStreamQuota } from "../domains/quota/index.js";
import { endpointDigest } from "../domains/session/context-accounting.js";
import type { SessionContract, TurnInput } from "../domains/session/contract.js";
import type { BudgetBlockData, SessionEntry, TurnCollection } from "../domains/session/entries.js";
import { BUDGET_BLOCK_ENTRY, IN_RUN_CONTINUATION_ENTRY } from "../domains/session/entries.js";
import { appendSessionThinkingLevel } from "../domains/session/thinking-route.js";
import type { TelemetryContract } from "../domains/telemetry/contract.js";
import { replaceEngineMessages, setEngineCodexUserTurn } from "../engine/agent.js";
import type { PancodeTurnRecord } from "../engine/session.js";
import type {
	AgentEvent,
	AgentMessage,
	AnthropicResponseObservation,
	CodexQuotaObservation,
	CodexTransportObservation,
	ResponsesCacheDiagnostic,
	Usage,
} from "../engine/types.js";
import type { TurnTokens } from "../lib/turn-control/index.js";
import { type DisplayToolCall, displayToolCall, gatewayChainSteps, VIA_GATEWAY } from "../tools/gateway-display.js";
import {
	type AssistantCallTiming,
	assistantSessionPayload,
	explainInterruptedAssistant,
	extractUserText,
	hasPersistableAssistantContent,
	isEmptyAbortedAssistantMessage,
	isLengthStopAssistantMessage,
	sumRunUsage,
	terminalFailureFromAssistantMessage,
	toolResultSummary,
} from "./chat-loop/messages.js";
import type { HostInserts } from "./host-inserts.js";
import { newReasoningDrops, type ReasoningDrops, reasoningDropNotice } from "./reasoning-drops.js";
import { retireActiveUserContextForNextOperator } from "./session-replay-messages.js";
import { frameOrigin } from "./turn-queues/batch.js";
import type { QueuedMessageKind } from "./turn-queues.js";
import type { RetryStatusPayload } from "./turn-recovery.js";
import type { AgentRuntime, ChatLoopConnection, TurnPersistenceState } from "./turn-state.js";

/** What an injected message was in the queue: the lane it rode and, for a frame, its members' typed words. */
interface QueuedInjection {
	kind: QueuedMessageKind;
	origin?: string;
	operatorAuthored?: boolean;
	displayText?: string;
	queuedMembers?: ReadonlyArray<QueuedMemberView>;
}

interface TurnPersistenceDeps {
	/** Runs before any turn is written, so a ledger fact can precede the text it describes. */
	beforeTurnRecorded?: (session: SessionContract) => void;
	getToolOwner?: (name: string) => PackIdentity | undefined;
	state: TurnPersistenceState;
	session?: SessionContract | undefined;
	/** Names the row ids recovery records reserved for the host-authored assistants they hold. */
	hostInserts?: Pick<HostInserts, "reservedRowId"> | undefined;
	readSessionEntries?: (() => ReadonlyArray<SessionEntry>) | undefined;
	getSettings: () => Readonly<PancodeSettings>;
	middlewareToolChoice: MiddlewareToolChoiceControl;
	/** Consume a user text the loop already persisted itself (echo dedupe). */
	consumePersistedEcho: (text: string) => boolean;
	/** Remove a queued-mirror entry once the engine injects it. */
	/** Returns the queue the delivery rode, its machine origin and a frame's members, when it was a queued delivery. */
	removeQueuedMirrorEntry: (message: AgentMessage, text: string) => QueuedInjection | undefined;
	/** Prompt-cache record for a persisted assistant call (T3.2 + cold stamp). */
	promptCachePayloadForAssistant: (
		usage: Usage,
		backend?: BackendCompletionTimings,
		anthropicResponse?: AnthropicResponseObservation,
		transport?: CodexTransportObservation,
		responsesDiagnostic?: ResponsesCacheDiagnostic,
		reasoningDrops?: ReasoningDrops,
	) => Record<string, unknown>;
	emitNotice?: (text: string, level?: "info" | "warning" | "error", key?: string) => void;
	/** Counts calls that never reached the provider; absent telemetry leaves every append as it was. */
	telemetry?: TelemetryContract | undefined;
}

export interface TurnPersistence {
	/**
	 * Provider-reported usage of every call since the user row `userTurnId`
	 * opened, or null once a later user row has opened another turn.
	 */
	turnUsage(userTurnId: string): TurnTokens | null;
	/** True when this exact assistant message object was already persisted. */
	wasPersisted(message: unknown): boolean;
	/** The ledger row this exact assistant message object was written as. */
	rowIdOf(message: unknown): string | undefined;
	appendAssistantTurn(
		message: AgentMessage,
		timing?: AssistantCallTiming | null,
		deliveryId?: string,
		interruptClosure?: { operatorCancel: boolean },
		onCommitted?: () => void,
	): string | undefined;
	appendQueuedUserTurn(message: AgentMessage): void;
	appendToolCallTurn(event: Extract<AgentEvent, { type: "tool_execution_start" }>): void;
	appendToolResultTurn(
		event: Extract<AgentEvent, { type: "tool_execution_end" }> & {
			durationMs?: number;
			resultSummary?: Record<string, unknown>;
			outcome?: string;
			ruleId?: string;
			blockReason?: string;
			actionClass?: string;
			autoApproved?: "yolo";
			unresolved?: true;
			protocolRetry?: true;
		},
	): void;
	/** Synthesized terminal row for a turn ended by a terminating tool result. */
	appendTerminalToolAssistantTurn(
		terminal: { toolCallId: string; toolName: string },
		deliveryId?: string,
	): string | undefined;
	/**
	 * Persist the user turn. `text` is the composed prompt the model receives
	 * (reminder block, skill preamble, handoff, then the operator's words);
	 * `operatorText`, when it differs, is what the operator actually typed and
	 * is what a transcript replay renders under the operator marker.
	 * `displayText` is the literal editor input when an expansion (a prompt
	 * template or command) replaced it; the session picker and replay show it,
	 * while compaction keeps reasserting the expanded `operatorText`.
	 */
	appendSubmittedUserTurn(
		agentRuntime: AgentRuntime,
		text: string,
		images: ReadonlyArray<unknown> | undefined,
		synthetic: boolean,
		operatorText?: string,
		displayText?: string,
		id?: string,
		/** Machine provenance, persisted as `origin` so a replay attributes the turn. */
		origin?: string,
		/** Persisted as `operatorAuthored` beside `origin` when the operator wrote the text. */
		operatorAuthored?: boolean,
		/** The framed batch's members, so a `/resume` draws each one as the live transcript did. */
		queuedMembers?: ReadonlyArray<QueuedMemberView>,
		collection?: TurnCollection,
	): string | null;
	appendBudgetBlock(block: BudgetBlockData): void;
	appendInRunContinuation(): void;
	appendRetryStatus(status: RetryStatusPayload): void;
	appendModelChangeEntry(connection: ChatLoopConnection): void;
	/** `effectiveLevel` is the level the route clamps `thinkingLevel` to; a session's first row records it (bt-37). */
	appendThinkingLevelChangeEntry(thinkingLevel: string, effectiveLevel?: string): void;
}

export function createTurnPersistence(deps: TurnPersistenceDeps): TurnPersistence {
	const { state } = deps;
	const persistedAssistantMessages = new WeakSet<object>();
	const assistantRowIds = new WeakMap<object, string>();
	const toolOwners = new Map<string, PackIdentity>();

	// --- ledger appends -------------------------------------------------------
	// Every turn this loop writes parents onto `state.lastTurnId`, the loop's own
	// copy of the session leaf. session.append refuses a parent that is not the
	// session's current leaf, and a refusal used to leave that copy stale, so
	// every later submit failed the same way until the operator ran /resume.
	// A stale copy has one known producer: a caller of resetForSession that
	// passed a leaf captured before another turn landed. Whatever produced it,
	// the right parent is the session's real leaf, so re-sync to it and append
	// once more; a second refusal is a genuine session fault and propagates.
	const appendTurn = (
		session: SessionContract,
		turn: Omit<TurnInput, "parentId">,
		onAppend?: () => void,
	): PancodeTurnRecord => {
		deps.beforeTurnRecorded?.(session);
		const opts = onAppend ? { onAppend } : undefined;
		try {
			return session.append({ ...turn, parentId: state.lastTurnId } as TurnInput, opts);
		} catch (err) {
			const current = session.current();
			if (!current) throw err;
			const leaf = session.leafId(current.id);
			if (leaf === state.lastTurnId) throw err;
			state.lastTurnId = leaf;
			return session.append({ ...turn, parentId: leaf } as TurnInput, opts);
		}
	};

	// --- turn usage -----------------------------------------------------------
	// One usage total per operator turn, opened by the user row that starts it.
	// Calls after the final row of a run, such as a middleware continuation,
	// still belong to that turn, so the total stays open until the next user row.
	let usageTurnId: string | null = null;
	let turnUsage: TurnTokens | null = null;
	// The terminal row names the capability a gateway op=call ran. Its result
	// may not name it (a refused capability), so the call's own reading is kept
	// until the call settles.
	const shownToolCalls = new Map<string, DisplayToolCall>();
	let terminalToolShown: { toolCallId: string; toolName: string; viaGateway: boolean } | null = null;

	const startTurnUsage = (userTurnId: string): void => {
		usageTurnId = userTurnId;
		turnUsage = null;
		shownToolCalls.clear();
		toolOwners.clear();
	};

	/** Fold one assistant message's calls into the turn total, each call one contribution (#434). */
	const accumulateTurnUsage = (message: AgentMessage): void => {
		if (usageTurnId === null) return;
		const { totals, hadUsage } = sumRunUsage([message]);
		if (!hadUsage) return;
		const add = (prior: FactSum | undefined, next: FactSum) => (prior ? sumFactSums([prior, next]) : next);
		turnUsage = {
			input: add(turnUsage?.input, totals.usage.input),
			output: add(turnUsage?.output, totals.usage.output),
			cacheRead: add(turnUsage?.cacheRead, totals.usage.cacheRead),
			total: add(turnUsage?.total, totals.totalTokens),
		};
	};

	/** The diagnostics of every assistant row on the branch this loop writes onto, newest first. */
	function* earlierAssistantDiagnostics(): Generator<unknown> {
		const entries = deps.readSessionEntries?.() ?? [];
		const byId = new Map(entries.map((entry) => [entry.turnId, entry]));
		for (let entry = byId.get(state.lastTurnId ?? ""); entry; entry = byId.get(entry.parentTurnId ?? "")) {
			if (entry.kind === "message" && entry.role === "assistant") yield asRecord(entry.payload)?.diagnostics;
		}
	}

	const appendAssistantTurn = (
		message: AgentMessage,
		timing?: AssistantCallTiming | null,
		deliveryId?: string,
		interruptClosure?: { operatorCancel: boolean },
		onCommitted?: () => void,
	): string | undefined => {
		if (message?.role !== "assistant") return;
		if (persistedAssistantMessages.has(message)) return;
		// Keep hollow-call accounting on the warning closure without rendering a second turn (#430).
		if (state.activeInterruptReason !== null && isEmptyAbortedAssistantMessage(message)) {
			state.interruptedCall = { message, timing: timing ?? null };
			return;
		}
		if (explainInterruptedAssistant(message, state.activeInterruptReason)) state.interruptedAssistantMessage = message;
		const failure = terminalFailureFromAssistantMessage(message);
		const payload = assistantSessionPayload(message, failure);
		const endpoint = endpointDigest(state.runtime?.agent?.state.model?.baseUrl);
		if (endpoint !== undefined) payload.baseUrlDigest = endpoint;
		const failureRoute = (message as { failureRoute?: unknown }).failureRoute;
		if (failure && failureRoute !== undefined) payload.failureRoute = failureRoute;
		// Only the host argument can mark a closure; provider fields cannot opt into this presentation (#430).
		if (interruptClosure !== undefined) payload.interruptClosure = interruptClosure;
		const transport = (message as { codexTransport?: CodexTransportObservation }).codexTransport;
		if (transport) payload.codexTransport = transport;
		// The Copilot SDK route says whether its request continued a session holding the transcript (bt-10), so a
		// full request after a continued one is explained as a transport reset.
		const continuation = (message as { copilotContinuation?: unknown }).copilotContinuation;
		const cacheTransport: CodexTransportObservation | undefined =
			transport ??
			(continuation === "delta" || continuation === "full"
				? {
						mode: "unknown",
						request: continuation,
						attribution: "no_session",
						counters: null,
						lastInputItems: null,
						fallbackActive: false,
					}
				: undefined);
		const quota = (message as { codexQuota?: CodexQuotaObservation }).codexQuota;
		if (quota && state.runtime?.runtimeId === "openai-codex") {
			noteCodexStreamQuota(state.runtime.connectionId, quota);
			payload.codexQuota = quota;
		}
		const anthropicResponse = (message as { anthropicResponse?: AnthropicResponseObservation }).anthropicResponse;
		if (message.api === "anthropic-messages" && anthropicResponse) payload.anthropicResponse = anthropicResponse;
		if (anthropicResponse && state.runtime?.runtimeId === "anthropic-max") {
			const auth = state.runtime.lastAuthResolution;
			noteAnthropicStreamQuota(
				state.runtime.connectionId,
				anthropicResponse,
				auth?.source === "stored-oauth" ? auth.providerId : null,
			);
		}
		if (timing) {
			payload.timing = timing;
			payload.apiMs = timing.apiMs;
		} else if (messageUsageForAccounting(message)?.callInvoked === false || payload.callInvoked === false) {
			payload.apiMs = 0;
		}
		if (deliveryId) {
			payload.continuityDeliveryId = deliveryId;
			payload.stopReason = message.stopReason;
		}
		if (isLengthStopAssistantMessage(message) && state.runtime) {
			const contextExhaustion = asRecord(payload.contextExhaustion);
			const contextWindow = state.runtime.runtimeResolution.capabilityDecisions.contextWindow;
			if (contextExhaustion && contextWindow > 0) contextExhaustion.contextWindow = contextWindow;
		}
		accumulateTurnUsage(message);
		if (!deps.session || !hasPersistableAssistantContent(payload, failure)) return;
		const reasoningDrops = newReasoningDrops(payload.diagnostics, earlierAssistantDiagnostics());
		if (reasoningDrops) deps.emitNotice?.(reasoningDropNotice(reasoningDrops), "warning");
		// #423: only persisted calls advance the cache comparison baseline.
		const usage = (message as { usage?: Usage }).usage;
		if (usage && typeof usage === "object") {
			const backendTimings = (message as { backendTimings?: BackendCompletionTimings }).backendTimings;
			const responsesDiagnostic = (message as { responsesCacheDiagnostic?: ResponsesCacheDiagnostic })
				.responsesCacheDiagnostic;
			payload.promptCache = deps.promptCachePayloadForAssistant(
				usage,
				backendTimings,
				anthropicResponse,
				cacheTransport,
				responsesDiagnostic,
				reasoningDrops,
			);
		}
		if (message && typeof message === "object") persistedAssistantMessages.add(message as object);
		// A recovery exchange's record already holds this message and names the row it reserved for it.
		const reserved = deps.hostInserts?.reservedRowId(message);
		const turn = appendTurn(
			deps.session,
			{
				kind: "assistant",
				payload,
				...(reserved !== undefined ? { id: reserved } : {}),
			},
			onCommitted,
		);
		assistantRowIds.set(message as object, turn.id);
		state.lastTurnId = turn.id;
		return turn.id;
	};

	return {
		turnUsage(userTurnId) {
			if (usageTurnId !== userTurnId) return null;
			const empty = sumFacts([]);
			return turnUsage ?? { input: empty, output: empty, cacheRead: empty, total: empty };
		},
		rowIdOf(message: unknown): string | undefined {
			return message !== null && typeof message === "object" ? assistantRowIds.get(message) : undefined;
		},
		wasPersisted(message: unknown): boolean {
			return !!message && typeof message === "object" && persistedAssistantMessages.has(message as object);
		},

		appendAssistantTurn,

		appendQueuedUserTurn(message: AgentMessage): void {
			if (message?.role !== "user") return;
			// Byte-exact. Trimming here wrote a second, shortened row that the
			// assistant then parented to, so the model's parent turn disagreed with
			// the expansion the operator actually submitted: `/raw   bar` produced a
			// correct 5-byte row and a 3-byte one, and the 3-byte one won (issue
			// #244). Only the emptiness test reads the trimmed form, and the
			// echo/mirror lookups match on the same bytes the engine was given, so a
			// payload with edge whitespace is recognized as the echo it is instead
			// of being persisted a second time.
			const text = extractUserText(message);
			if (deps.consumePersistedEcho(text)) {
				if (state.activeUserTurnId) setEngineCodexUserTurn(message, state.activeUserTurnId);
				return;
			}
			if (text.trim().length === 0) return;
			const queued = deps.removeQueuedMirrorEntry(message, text);
			const origin = queued?.origin;
			const operatorAuthored = origin !== undefined && queued?.operatorAuthored === true;
			// FX-40: the handed-over message starts its sender's turn, so a continuation or job run it lands in is attended
			// from here when the operator sent it; a peer's message keeps its own origin.
			const template = state.currentTurnOrigin?.template;
			state.currentTurnOrigin = {
				origin: origin === undefined || operatorAuthored ? "operator" : "peer",
				...(template !== undefined ? { template } : {}),
			};
			state.finishOutputRefused = false;
			state.turnReplied = false;
			state.turnCompletion = null;
			if (!deps.session) return;
			const main = mainRoute(deps.getSettings());
			if (!deps.session.current()) {
				const input: { cwd: string; connection?: string; model?: string } = { cwd: process.cwd() };
				if (main?.connection) input.connection = main.connection;
				if (main?.model) input.model = main.model;
				deps.session.create(input);
			}
			this.appendThinkingLevelChangeEntry(
				main?.thinkingLevel ?? "off",
				state.runtime?.runtimeResolution.effectiveThinkingLevel,
			);
			const rowOrigin = origin ?? frameOrigin(queued?.queuedMembers);
			// `queued` names the queue that carried the message into the running run, so a replay keeps it inside the
			// prompt that run answered (ACP-5).
			const userTurn = appendTurn(deps.session, {
				kind: "user",
				payload: {
					text,
					...(rowOrigin !== undefined ? { origin: rowOrigin } : {}),
					...(operatorAuthored ? { operatorAuthored: true } : {}),
					...(queued !== undefined ? { queued: queued.kind } : {}),
					...(queued?.displayText !== undefined ? { displayText: queued.displayText } : {}),
					...(queued?.queuedMembers !== undefined && queued.queuedMembers.length > 0
						? { queuedMembers: queued.queuedMembers.map((member) => ({ ...member })) }
						: {}),
				},
			});
			state.lastTurnId = userTurn.id;
			state.activeUserTurnId = userTurn.id;
			setEngineCodexUserTurn(message, userTurn.id);
			if (state.runtime && deps.readSessionEntries) {
				const prior = state.runtime.agent.state.messages;
				const retired = retireActiveUserContextForNextOperator(prior, deps.readSessionEntries(), {
					activeLeafTurnId: userTurn.id,
				});
				if (retired.length < prior.length) replaceEngineMessages(state.runtime.agent, retired);
			}
			state.synthesisToolLock = false;
			state.toolBudgetLock = false;
			deps.middlewareToolChoice.reset();
			startTurnUsage(userTurn.id);
		},

		appendToolCallTurn(event): void {
			if (!deps.session) return;
			const shown = displayToolCall(event.toolName, event.args);
			const owner = deps.getToolOwner?.(shown.toolName);
			if (owner) toolOwners.set(event.toolCallId, owner);
			const turn = appendTurn(deps.session, {
				kind: "tool_call",
				payload: {
					toolCallId: event.toolCallId,
					name: event.toolName,
					args: event.args,
					...(owner ? { owner } : {}),
				},
			});
			state.lastTurnId = turn.id;
			shownToolCalls.set(event.toolCallId, shown);
		},

		appendToolResultTurn(event): void {
			if (!deps.session) return;
			const owner = toolOwners.get(event.toolCallId);
			toolOwners.delete(event.toolCallId);
			const payload: Record<string, unknown> = {
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				result: event.result,
				isError: event.isError,
				resultSummary: event.resultSummary ?? toolResultSummary(event.result),
				...(owner ? { owner } : {}),
			};
			if (event.durationMs !== undefined) payload.durationMs = event.durationMs;
			// The admission verdict, so a resumed session and an exported
			// transcript label a blocked call the same way the live panel did
			// instead of re-deriving it from result text.
			if (event.outcome !== undefined) payload.outcome = event.outcome;
			if (event.ruleId !== undefined) payload.ruleId = event.ruleId;
			if (event.blockReason !== undefined) payload.blockReason = event.blockReason;
			// Admission's action class, so a resumed session classifies an unknown
			// dynamic tool by the same rule the live row used.
			if (event.actionClass !== undefined) payload.actionClass = event.actionClass;
			if (event.autoApproved !== undefined) payload.autoApproved = event.autoApproved;
			// The typed could-not-run marker, which the engine drops from an error result's details: the finish contract's
			// replay reads it so a check that never ran is not a red one (L10).
			if (event.unresolved === true) payload.unresolved = true;
			// A finish the completion protocol refused, so a replay keeps its row out of the transcript as the live panel did (R2-F15).
			if (event.protocolRetry === true) payload.protocolRetry = true;
			const turn = appendTurn(deps.session, {
				kind: "tool_result",
				payload,
			});
			state.lastTurnId = turn.id;
			const result = event.result as { details?: unknown; terminate?: unknown } | undefined;
			const shown = shownToolCalls.get(event.toolCallId) ?? displayToolCall(event.toolName, undefined, result?.details);
			shownToolCalls.delete(event.toolCallId);
			const steps = gatewayChainSteps(event.toolName, event.result);
			const terminalStep = steps.find((step) => step.terminate === true);
			terminalToolShown =
				result?.terminate === true
					? {
							toolCallId: event.toolCallId,
							toolName: terminalStep?.capability ?? shown.toolName,
							viaGateway: terminalStep !== undefined || shown.viaGateway,
						}
					: null;
		},

		appendTerminalToolAssistantTurn(terminal, deliveryId): string | undefined {
			if (!deps.session) return undefined;
			// The synthesized row names the capability that ended the turn. It is
			// no provider message, so the wire name `gateway` has nothing to replay.
			const shown =
				terminalToolShown?.toolCallId === terminal.toolCallId
					? terminalToolShown
					: { toolName: terminal.toolName, viaGateway: false };
			terminalToolShown = null;
			const named = {
				toolName: shown.toolName,
				...(shown.viaGateway ? { via: VIA_GATEWAY } : {}),
			};
			const turn = appendTurn(deps.session, {
				kind: "assistant",
				payload: {
					text: "",
					stopReason: "stop",
					terminalToolResult: true,
					toolCallId: terminal.toolCallId,
					...named,
					...(deliveryId ? { continuityDeliveryId: deliveryId } : {}),
				},
			});
			state.lastTurnId = turn.id;
			return turn.id;
		},

		appendSubmittedUserTurn(
			agentRuntime,
			text,
			images,
			synthetic,
			operatorText,
			displayText,
			id,
			origin,
			operatorAuthored,
			queuedMembers,
			collection,
		): string | null {
			if (!deps.session) return null;
			if (!deps.session.current()) {
				deps.session.create({
					cwd: process.cwd(),
					connection: agentRuntime.connectionId,
					model: agentRuntime.wireModelId,
				});
			}
			this.appendThinkingLevelChangeEntry(
				agentRuntime.runtimeResolution.requestedThinkingLevel,
				agentRuntime.runtimeResolution.effectiveThinkingLevel,
			);
			const payload: Record<string, unknown> = images ? { content: [{ type: "text", text }, ...images] } : { text };
			if (operatorText !== undefined && operatorText !== text) payload.operatorText = operatorText;
			if (displayText !== undefined && displayText !== (operatorText ?? text)) payload.displayText = displayText;
			// A fresh-prompt batch never sets `queued`: its row opens a new turn on replay.
			if (queuedMembers !== undefined && queuedMembers.length > 0) {
				payload.queuedMembers = queuedMembers.map((member) => ({ ...member }));
			}
			const rowOrigin = origin ?? frameOrigin(queuedMembers);
			if (rowOrigin !== undefined) payload.origin = rowOrigin;
			if (origin !== undefined && operatorAuthored === true) payload.operatorAuthored = true;
			if (collection) payload.collection = collection;
			if (synthetic) {
				payload.synthetic = true;
				payload.source = "middleware_request_continuation";
			}
			const userTurn = appendTurn(deps.session, {
				...(id === undefined ? {} : { id }),
				kind: "user",
				payload,
			});
			state.lastTurnId = userTurn.id;
			state.activeUserTurnId = userTurn.id;
			if (collection) deps.session.flushAppends?.();
			state.synthesisToolLock = false;
			state.toolBudgetLock = false;
			const sessionId = deps.session.current()?.id ?? null;
			if (sessionId) {
				agentRuntime.agent.sessionId = sessionId;
			}
			startTurnUsage(userTurn.id);
			return userTurn.id;
		},

		appendBudgetBlock(block): void {
			if (!deps.session?.current()) return;
			deps.session.appendEntry({
				kind: "custom",
				parentTurnId: state.lastTurnId,
				customType: BUDGET_BLOCK_ENTRY,
				display: true,
				data: block,
			});
		},

		appendInRunContinuation(): void {
			if (!deps.session?.current()) return;
			deps.session.appendEntry({
				kind: "custom",
				parentTurnId: state.lastTurnId,
				customType: IN_RUN_CONTINUATION_ENTRY,
				display: false,
				data: { version: 1 },
			});
		},

		appendRetryStatus(status): void {
			if (!deps.session?.current()) return;
			deps.session.appendEntry({
				kind: "custom",
				parentTurnId: state.lastTurnId,
				customType: "retryStatus",
				display: true,
				data: status,
			});
		},

		/**
		 * Append a `modelChange` session entry so /resume and /fork can replay the
		 * sequence of models a long-running session ran under. Silent no-op when
		 * the session contract is absent or no session is current. The
		 * orchestrator's chat-loop is the only writer; chat-renderer.ts already
		 * knows how to display the entry.
		 */
		appendModelChangeEntry(connection): void {
			if (!deps.session?.current()) return;
			try {
				deps.session.appendEntry({
					kind: "modelChange",
					parentTurnId: state.lastTurnId,
					provider: connection.runtime.id,
					modelId: connection.wireModelId,
					connection: connection.connection.id,
				});
			} catch {
				// Persistence failures must not break chat. The marker is a
				// best-effort breadcrumb; absence falls back to current behavior.
			}
		},

		/**
		 * Append a `thinkingLevelChange` entry for the requested level, the
		 * thinking half of the route /resume restores (see
		 * domains/session/resumed-route.ts). Same best-effort contract as
		 * appendModelChangeEntry.
		 */
		appendThinkingLevelChangeEntry(thinkingLevel, effectiveLevel): void {
			if (!deps.session?.current()) return;
			try {
				appendSessionThinkingLevel(deps.session, thinkingLevel, state.lastTurnId, effectiveLevel);
			} catch {
				// Same as appendModelChangeEntry: a lost marker only means resume
				// falls back to its recorded level or configured default.
			}
		},
	};
}
