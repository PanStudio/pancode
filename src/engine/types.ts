// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The engine-boundary types the rest of the codebase consumes.
 *
 * Importing engine package types from anywhere else in the codebase violates the engine boundary.
 * Add new re-exports here when domains need additional engine types, and update the audit
 * document in the same commit.
 *
 * The agent types are PanCode's own: the transcript, events, tools, state and the agent surface
 * the turn loop (`loop.ts`) works in, declared as far as PanCode uses them.
 */

import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	ImageContent,
	JsonValue,
	Message,
	Model,
	SimpleStreamOptions,
	TextContent,
	ThinkingBudgets,
	Tool,
	ToolCall,
	ToolResultMessage,
	TranscriptContext,
	Transport,
	Usage,
} from "@earendil-works/pi-ai";
import type { Static } from "typebox";
import type { CacheRecoveryOutcome } from "../core/telemetry/session-vocabulary.js";
import type { ThinkingLevel } from "../core/views/thinking-levels.js";

/** A transcript entry: one of pi-ai's provider messages. PanCode declares no custom roles. */
export type AgentMessage = Message;

/** One tool call block of an assistant message. */
export type AgentToolCall = ToolCall;

/** How the tool calls of one assistant message run: one at a time, or prepared in order and then run together. */
export type ToolExecutionMode = "sequential" | "parallel";

/** How many queued messages one drain point takes: every one, or only the oldest. */
export type QueueMode = "all" | "one-at-a-time";

/** A tool's final or partial result. */
export interface AgentToolResult<T = JsonValue | undefined> {
	/** What the model reads. */
	content: (TextContent | ImageContent)[];
	/** Structured details for logs and the UI. */
	details: T;
	/** A machine-readable result for programmatic callers; never sent to the model. */
	structuredContent?: JsonValue;
	/** The tool execution's own usage, outside the main context accounting. */
	usage?: Usage;
	/** A failure reported without throwing: the model reads `content` as an error result. */
	isError?: boolean;
	/** Stop after this batch, when every finalized result in it says so. */
	terminate?: boolean;
}

/** Streams partial results of one `execute()`; a call after it settles is ignored. */
// biome-ignore lint/suspicious/noExplicitAny: a tool's details are its own; the loop forwards them unread.
export type AgentToolUpdateCallback<T = any> = (partialResult: AgentToolResult<T>) => void;

type IsAny<T> = boolean extends (T extends never ? true : false) ? true : false;

/** The arguments `execute` receives: TypeBox's static type of the tool's parameter schema, any for `AnyAgentTool`. */
// biome-ignore lint/suspicious/noExplicitAny: a tool the loop holds without its schema type takes any arguments.
export type AgentToolParams<TParameters extends object> = IsAny<TParameters> extends true ? any : Static<TParameters>;

/** A tool the loop runs, typed by its parameter schema and the details its results carry. */
// biome-ignore lint/suspicious/noExplicitAny: a tool's details are its own; the loop forwards them unread.
export interface AgentTool<TParameters extends object = object, TDetails = any> extends Tool<TParameters> {
	/** Human-readable label for the UI. */
	label: string;
	/** Rewrites raw call arguments before schema validation. */
	prepareArguments?: (args: unknown) => AgentToolParams<TParameters>;
	/** Runs the call. Throws on failure, or returns a result with `isError: true`. */
	execute: (
		toolCallId: string,
		params: AgentToolParams<TParameters>,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<TDetails>,
	) => Promise<AgentToolResult<TDetails>>;
	/** Overrides the agent's execution mode for this tool. */
	executionMode?: ToolExecutionMode;
}

/** A tool as the loop holds it, whatever its schema. */
// biome-ignore lint/suspicious/noExplicitAny: the loop validates arguments at run time, not by the schema's type.
export type AnyAgentTool = AgentTool<any>;

/** The transcript and tools one request is prepared from. */
export interface AgentContext {
	messages: AgentMessage[];
	tools?: AnyAgentTool[];
}

/**
 * What the agent emits, in order, for each run. `agent_end` is last, but the run is idle only once every awaited
 * listener for it has settled. Tool arguments and results stay untyped here: each consumer reads them through its
 * own guard.
 */
export type AgentEvent =
	| { type: "agent_start" }
	| { type: "agent_end"; messages: AgentMessage[] }
	| { type: "turn_start" }
	| { type: "turn_end"; message: AgentMessage; toolResults: ToolResultMessage[] }
	| { type: "message_start"; message: AgentMessage }
	| { type: "message_update"; message: AgentMessage; assistantMessageEvent: AssistantMessageEvent }
	| { type: "message_end"; message: AgentMessage }
	// biome-ignore lint/suspicious/noExplicitAny: consumers read a tool's own argument shape off this event.
	| { type: "tool_execution_start"; toolCallId: string; toolName: string; args: any }
	| {
			type: "tool_execution_update";
			toolCallId: string;
			toolName: string;
			// biome-ignore lint/suspicious/noExplicitAny: consumers read a tool's own argument shape off this event.
			args: any;
			// biome-ignore lint/suspicious/noExplicitAny: consumers read a tool's own partial result off this event.
			partialResult: any;
	  }
	| {
			type: "tool_execution_end";
			toolCallId: string;
			toolName: string;
			// biome-ignore lint/suspicious/noExplicitAny: consumers read a tool's own result shape off this event.
			result: any;
			isError: boolean;
			/** Monotonic milliseconds `execute()` took; absent when the tool did not run. */
			durationMs?: number;
	  };

/** The agent's live state. Assigning `tools` or `messages` stores a copy of the array. */
export interface AgentState {
	/** The system prompt the transcript's leading system message carries. */
	readonly systemPrompt: string;
	/** The model for later requests. */
	model: Model<Api>;
	/** The reasoning level for later requests. */
	thinkingLevel: ThinkingLevel;
	/** Executable tools; a change is declared to the model before the next request. */
	tools: AnyAgentTool[];
	/** The transcript. */
	messages: AgentMessage[];
	/** True from the start of a run until its `agent_end` listeners settle. */
	readonly isStreaming: boolean;
	/** The partial assistant message being streamed, if any. */
	readonly streamingMessage?: AgentMessage | undefined;
	/** Ids of the tool calls running now. */
	readonly pendingToolCalls: ReadonlySet<string>;
	/** The error of the latest failed or aborted assistant turn, if any. */
	readonly errorMessage?: string | undefined;
}

/**
 * Writable view onto the engine AgentState. The public typings mark
 * `errorMessage` as readonly because the agent itself is the canonical
 * mutator, but the chat-loop legitimately needs to clear it before retrying
 * after a recoverable failure (overflow recovery, transient retry chains).
 * Pi's runtime assigns to `_state.errorMessage = undefined` in the same
 * shape, so the field is writable in practice. Exposing the writable view
 * here keeps the engine boundary clean and lets call sites avoid `as unknown`
 * casts on the private surface.
 */
export type MutableAgentState = Omit<AgentState, "errorMessage"> & {
	errorMessage?: string | undefined;
};

/**
 * Sends one request. Never throws or rejects for a request, model or runtime failure: a failure ends the returned
 * stream with an assistant message whose stop reason is `error` or `aborted`.
 */
export type StreamFn = (
	model: Model<Api>,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
) => AssistantMessageEventStream | Promise<AssistantMessageEventStream>;

/** What `beforeToolCall` sees for one validated call. */
export interface BeforeToolCallContext {
	assistantMessage: AssistantMessage;
	toolCall: AgentToolCall;
	args: unknown;
	context: AgentContext;
}

/** `block` keeps the call from running; the model reads `reason` as its error result. */
export interface BeforeToolCallResult {
	block?: boolean;
	reason?: string;
	/** Stop after this batch, when every finalized result in it says so. */
	terminate?: boolean;
}

/** One completed assistant turn and the tool results it produced. */
export interface AgentTurnContext {
	message: AssistantMessage;
	toolResults: ToolResultMessage[];
	/** The context after the turn's message and results were appended. */
	context: AgentContext;
	/** What the run returns if it ends here; a continuation leaves out the messages it started from. */
	newMessages: AgentMessage[];
}

/** `continue` asks for one more request; `end` ends the run. Undefined keeps the normal scheduling. */
export type AgentTurnDecision = { action: "continue" } | { action: "end" };

/** Runs after a turn's message and tool results, before `turn_end`. Error and aborted turns end the run regardless. */
export type FinishTurn = (
	turn: AgentTurnContext,
	signal?: AbortSignal,
) => AgentTurnDecision | void | Promise<AgentTurnDecision | undefined> | Promise<void>;

/** What a continuing run replaces or appends before its next request. */
export interface AgentLoopTurnUpdate {
	context?: AgentContext;
	/** Appended with the normal message events. */
	messages?: AgentMessage[];
	model?: Model<Api>;
	thinkingLevel?: ThinkingLevel;
}

/** The completed turn a continuing run is about to follow. */
export type PrepareNextTurnContext = AgentTurnContext;

/** Runs after `turn_end` when the run continues, before the next turn starts. */
export type PrepareNextTurnWithContext = (
	context: PrepareNextTurnContext,
	signal?: AbortSignal,
) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;

/** Runs after `turn_end` when the run continues; the same hook without the completed turn. */
export type PrepareNextTurn = (
	signal?: AbortSignal,
) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;

/** The state a new agent starts from; `systemPrompt` and `tools` become the leading system message. */
export type AgentInitialState = Partial<
	Pick<AgentState, "systemPrompt" | "model" | "thinkingLevel" | "tools" | "messages">
>;

/** What PanCode configures an agent with. */
export interface AgentOptions {
	initialState?: AgentInitialState;
	/** Called for each request with the prepared transcript; must not throw. */
	convertToLlm?: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;
	transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>;
	streamFn: StreamFn;
	/** Resolves a key for each request; must not throw, and answers undefined when there is none. */
	getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
	beforeToolCall?: (context: BeforeToolCallContext, signal?: AbortSignal) => Promise<BeforeToolCallResult | undefined>;
	finishTurn?: FinishTurn;
	prepareNextTurn?: PrepareNextTurn;
	prepareNextTurnWithContext?: PrepareNextTurnWithContext;
	steeringMode?: QueueMode;
	followUpMode?: QueueMode;
	/** Forwarded to providers for cache-aware backends. */
	sessionId?: string;
	/** The longest provider-requested retry delay a request sits out. */
	maxRetryDelayMs?: number;
	onPayload?: SimpleStreamOptions["onPayload"];
	toolExecution?: ToolExecutionMode;
}

/**
 * The agent surface PanCode drives: its transcript and hooks, the queues a steer or follow-up waits in, and one run
 * at a time.
 */
export interface EngineAgent {
	readonly state: AgentState;
	convertToLlm: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;
	transformContext?: ((messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>) | undefined;
	streamFunction: StreamFn;
	getApiKey?: ((provider: string) => Promise<string | undefined> | string | undefined) | undefined;
	onPayload?: SimpleStreamOptions["onPayload"] | undefined;
	onResponse?: SimpleStreamOptions["onResponse"] | undefined;
	onProviderStreamEvent?: SimpleStreamOptions["onProviderStreamEvent"] | undefined;
	finishTurn?: FinishTurn | undefined;
	prepareNextTurn?: PrepareNextTurn | undefined;
	prepareNextTurnWithContext?: PrepareNextTurnWithContext | undefined;
	sessionId?: string | undefined;
	thinkingBudgets?: ThinkingBudgets | undefined;
	transport: Transport;
	maxRetryDelayMs?: number | undefined;
	steeringMode: QueueMode;
	followUpMode: QueueMode;
	/** The current run's abort signal, if a run is active. */
	readonly signal: AbortSignal | undefined;
	/** Listeners are awaited in subscription order and count toward the run's settlement. */
	subscribe(listener: (event: AgentEvent, signal: AbortSignal) => Promise<void> | void): () => void;
	/** Queued for after the current assistant turn's tool calls. */
	steer(message: AgentMessage): void;
	/** Queued for when the agent would otherwise stop. */
	followUp(message: AgentMessage): void;
	clearAllQueues(): void;
	hasQueuedMessages(): boolean;
	abort(): void;
	/** Resolves once the current run and its awaited listeners have finished. */
	waitForIdle(): Promise<void>;
	/** Clears the transcript and queues, keeping the prompt and tool baseline. */
	reset(): void;
	prompt(message: AgentMessage | AgentMessage[]): Promise<void>;
	prompt(input: string, images?: ImageContent[]): Promise<void>;
	/** Continues from the transcript, whose last message must be a user or tool result message. */
	continue(): Promise<void>;
}

export type {
	AnthropicMessagesCompat,
	Api,
	AuthOperationOptions,
	ImageContent,
	KnownProvider,
	Model,
	OpenAICompletionsCompat,
	Usage,
} from "@earendil-works/pi-ai";

/**
 * The one PanCode-facing model shape. Runtime descriptors synthesize
 * `Model<Api>` values and every consumer (chat loop, orchestrator, worker
 * runtime, payload patchers) holds this erased view; `Model<never>` and the
 * `as unknown as` casts it forced are banned.
 */
export type EngineModel = Model<Api>;

/** Sanitized same-request Codex plan windows. No credential or raw account identity. */
export interface CodexQuotaObservation {
	accountScope: string;
	observedAt: string;
	windows: Array<{ windowMinutes: number; usedPercent: number; resetsAt: string | null }>;
	plan: string | null;
	credits: { hasCredits: boolean; unlimited: boolean; balance: string | null } | null;
	allowed: boolean | null;
	limitReached: boolean | null;
}

/** Sanitized per-call Anthropic response facts for #423. No credential or raw org/workspace id. */
export interface AnthropicResponseObservation {
	observedAt: string;
	status: number | null;
	attempts: number;
	requestId: string | null;
	accountScope: string | null;
	retryAfterSeconds: number | null;
	/** Unified rate-limit headers retain provider extensions for consumers (#423). */
	rateLimit: Record<string, string>;
	/** Preserve message_start diagnostics without response content (#423). */
	messageStart: Record<string, unknown> | null;
	/**
	 * What each request of this call asked of Pi's Anthropic message threads, in send order. Absent when none carried
	 * a thread. A `continue` followed by anything else is Pi resending after the API rejected the continuation.
	 */
	threadRequests?: Array<"create" | "continue" | "none">;
}

/** Private opaque state is addressed by integrity hash, never embedded in a ledger or prompt (#423). */
export interface ProviderCheckpointHandle {
	version: 1;
	digest: string;
	/** Provider-measured output tokens of the compaction call; never inferred from encrypted bytes. */
	outputTokens: number;
	/** Inclusive measured first-replay input is a conservative bound for its opaque contribution (#423). */
	replayInputTokens?: number;
}

export interface ProviderCompactionResult {
	outputJson: string;
	usage: Usage;
	compatibility: {
		accountScope: string;
		provider: string;
		model: string;
		protocol: "codex-responses-trigger-v1";
	};
	initialEffort: string;
	effectiveEffort: string;
	policyDigest: string;
}

/** Effective routing attempts retained in existing run records and receipts (#426). */
export interface ToolRoundRecord {
	kind: "required" | "text-only" | "tools-removed";
	toolName?: string;
	choice: unknown;
	attempt: 0 | 1;
	downgradeReason?: string;
	/** Host enforcement of an auto-routed requirement, separate from routing retries (#423). */
	enforcement?: "follow-up" | "unmet";
}

/** #423: physical WebSocket sends, not provider usage or SSE HTTP retry counts. */
export interface CodexTransportCounters {
	requests: number;
	connectionsCreated: number;
	connectionsReused: number;
	fullContextRequests: number;
	deltaRequests: number;
	websocketFailures: number;
	sseFallbacks: number;
}

/**
 * The public Responses API's verdict on one request's prompt cache against the previous response of the same
 * conversation (`prompt_cache_options.comparison_response_id`), as the provider stated it. `unavailable` and
 * `comparison_response_not_found` say nothing about a hit or a miss.
 */
export interface ResponsesCacheDiagnostic {
	provider: "openai";
	type: string;
	reason?: string;
	missedInputTokens?: number;
	comparisonReusableTokens?: number;
}

/**
 * #423 / #427 AC4: sanitized per-call transport attribution and safe-boundary recovery, for Codex and public
 * Responses calls alike (`src/engine/apis/responses-transport.ts`). Each call counts its own sends, so a call with a
 * session is `exclusive`; `overlap` and `counter_reset` appear only in records from before PanCode owned the socket.
 */
export interface CodexTransportObservation {
	mode: "websocket" | "sse" | "unknown";
	request: "full" | "delta" | "unknown";
	attribution: "exclusive" | "overlap" | "no_session" | "counter_reset";
	counters: CodexTransportCounters | null;
	lastInputItems: number | null;
	fallbackActive: boolean;
	reason?: string;
	cooldownMs?: number | null;
	retryAt?: string | null;
	recovery?: {
		action: "cooldown_reset" | "auth_reset";
		countersBeforeReset: CodexTransportCounters;
		outcome: CacheRecoveryOutcome;
	};
}

/** The Pi message roles a provider request carries; the agent keeps other roles in its own list. */
export const LLM_MESSAGE_ROLES: ReadonlySet<string> = new Set(["system", "user", "assistant", "toolResult"]);

/** A fresh all-zero usage block, for messages no provider call produced. */
export function zeroUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}
