// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * PanCode's agent loop: one run at a time over a transcript, each turn one model request and the tool calls it asks
 * for, with steering and follow-up queues drained where the turn engine expects them.
 *
 * It keeps the run semantics pi-agent-core 1.7.0's Agent gave PanCode: the event order, when each queue drains, the
 * hook points, sequential and parallel tool batches, and the tool-result wording the model reads. A run snapshots
 * the transcript, tools, model, stream function and hooks when it starts; only a turn update changes them mid-run.
 * Messages and events keep the key order persisted records and their digests were written with.
 */

import type {
	Api,
	AssistantMessage,
	ImageContent,
	Message,
	Model,
	SimpleStreamOptions,
	SystemMessage,
	ToolResultMessage,
} from "@earendil-works/pi-ai";
import {
	createInitialSystemMessage,
	getCurrentSystemPrompt,
	getCurrentTools,
	getToolStateChanges,
	normalizeContext,
	toToolDeclaration,
	validateToolArguments,
} from "@earendil-works/pi-ai";
import { isMcpResourceCapability, isMcpToolName, ToolNames } from "../core/tool-names.js";
import { effectiveToolCall } from "../core/tool-surface.js";
import { isRecord } from "../core/type-guards.js";
import { classify, STEER_CANCEL_REASON } from "../domains/safety/action-classifier.js";
import { isPureCheckCommand } from "../domains/safety/check-command-shape.js";
import { shellCommandVerdict } from "../domains/safety/shell-command-verdict.js";
import { checkGitFields, isGitInspectOp } from "../tools/git-inspect.js";
import { pancodeClientIdentity } from "./client-identity.js";
import { shellCommandOnlyReads } from "./loop-guard-repeat.js";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopTurnUpdate,
	AgentMessage,
	AgentOptions,
	AgentState,
	AgentToolCall,
	AgentToolResult,
	AgentTurnContext,
	AnyAgentTool,
	EngineAgent,
	FinishTurn,
	PrepareNextTurnWithContext,
	StreamFn,
	ToolExecutionMode,
} from "./types.js";
import { LLM_MESSAGE_ROLES, zeroUsage } from "./types.js";

/** The model an agent built without one names until it is given one. */
const NO_MODEL: Model<Api> = {
	id: "unknown",
	name: "unknown",
	api: "unknown",
	provider: "unknown",
	baseUrl: "",
	reasoning: false,
	input: [],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 0,
	maxTokens: 0,
};

type LoopState = { -readonly [K in keyof AgentState]: AgentState[K] };

/** What every request of a run carries besides its key, reasoning level and signal. */
type RequestOptions = Pick<SimpleStreamOptions, "sessionId" | "onPayload" | "transport" | "maxRetryDelayMs">;

/** What a run reads when it starts. */
interface RunConfig {
	model: Model<Api>;
	reasoning: SimpleStreamOptions["reasoning"];
	request: RequestOptions;
	toolExecution: ToolExecutionMode;
	beforeToolCall: AgentOptions["beforeToolCall"];
	finishTurn: FinishTurn | undefined;
	prepareNextTurn: ((turn: AgentTurnContext) => Promise<AgentLoopTurnUpdate | undefined>) | undefined;
	convertToLlm: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;
	transformContext: AgentOptions["transformContext"];
	getApiKey: AgentOptions["getApiKey"];
	steering: () => Promise<AgentMessage[]>;
	followUps: () => Promise<AgentMessage[]>;
}

type Emit = (event: AgentEvent) => Promise<void>;

interface FinalizedToolCall {
	toolCall: AgentToolCall;
	result: AgentToolResult<unknown>;
	isError: boolean;
	durationMs?: number;
}

type ToolCallPreparation =
	| { kind: "immediate"; result: AgentToolResult<unknown>; isError: boolean; blockedByHook?: true }
	| { kind: "prepared"; toolCall: AgentToolCall; tool: AnyAgentTool; args: unknown };

/** The provider messages of a transcript, when no `convertToLlm` is given. */
function providerMessages(messages: AgentMessage[]): Message[] {
	return messages.filter((message) => LLM_MESSAGE_ROLES.has(message.role));
}

function loopState(initial: AgentOptions["initialState"]): LoopState {
	let tools = initial?.tools?.slice() ?? [];
	let messages = initial?.messages?.slice() ?? [];
	const leading = createInitialSystemMessage(initial?.systemPrompt, tools.map(toToolDeclaration));
	if (messages[0]?.role !== "system" && leading) messages.unshift(leading);
	return {
		get systemPrompt() {
			return getCurrentSystemPrompt(messages);
		},
		model: initial?.model ?? NO_MODEL,
		thinkingLevel: initial?.thinkingLevel ?? "off",
		get tools() {
			return tools;
		},
		set tools(next) {
			tools = next.slice();
		},
		get messages() {
			return messages;
		},
		set messages(next) {
			messages = next.slice();
		},
		isStreaming: false,
		streamingMessage: undefined,
		errorMessage: undefined,
	};
}

/** Messages waiting for a drain point; every poll drains all queued messages in order. */
class MessageQueue {
	private messages: AgentMessage[] = [];

	enqueue(message: AgentMessage): void {
		this.messages.push(message);
	}

	hasItems(): boolean {
		return this.messages.length > 0;
	}

	drain(): AgentMessage[] {
		const drained = this.messages;
		this.messages = [];
		return drained;
	}

	clear(): void {
		this.messages = [];
	}
}

interface ActiveRun {
	promise: Promise<void>;
	resolve: () => void;
	abortController: AbortController;
}

export class LoopAgent implements EngineAgent {
	private readonly loopState: LoopState;
	private readonly listeners = new Set<(event: AgentEvent, signal: AbortSignal) => Promise<void> | void>();
	private readonly steeringQueue = new MessageQueue();
	private readonly followUpQueue = new MessageQueue();
	private readonly beforeToolCall: AgentOptions["beforeToolCall"];
	private readonly toolExecution: ToolExecutionMode;
	private activeRun: ActiveRun | undefined;
	convertToLlm: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;
	transformContext: AgentOptions["transformContext"];
	streamFunction: StreamFn;
	getApiKey: AgentOptions["getApiKey"];
	onPayload: SimpleStreamOptions["onPayload"];
	finishTurn: FinishTurn | undefined;
	prepareNextTurnWithContext: PrepareNextTurnWithContext | undefined;
	sessionId: string | undefined;
	maxRetryDelayMs: number | undefined;

	constructor(options: AgentOptions) {
		this.loopState = loopState(options.initialState);
		this.convertToLlm = options.convertToLlm ?? providerMessages;
		this.transformContext = options.transformContext;
		this.streamFunction = options.streamFn;
		this.getApiKey = options.getApiKey;
		this.onPayload = options.onPayload;
		this.beforeToolCall = options.beforeToolCall;
		this.finishTurn = options.finishTurn;
		this.prepareNextTurnWithContext = options.prepareNextTurnWithContext;
		this.sessionId = options.sessionId;
		this.maxRetryDelayMs = options.maxRetryDelayMs;
		this.toolExecution = options.toolExecution ?? "parallel";
	}

	/** Listeners are awaited in subscription order and count toward the run's settlement. */
	subscribe(listener: (event: AgentEvent, signal: AbortSignal) => Promise<void> | void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	get state(): AgentState {
		return this.loopState;
	}

	steer(message: AgentMessage): void {
		this.steeringQueue.enqueue(message);
	}

	followUp(message: AgentMessage): void {
		this.followUpQueue.enqueue(message);
	}

	clearAllQueues(): void {
		this.steeringQueue.clear();
		this.followUpQueue.clear();
	}

	hasQueuedMessages(): boolean {
		return this.steeringQueue.hasItems() || this.followUpQueue.hasItems();
	}

	get signal(): AbortSignal | undefined {
		return this.activeRun?.abortController.signal;
	}

	abort(): void {
		this.activeRun?.abortController.abort();
	}

	waitForIdle(): Promise<void> {
		return this.activeRun?.promise ?? Promise.resolve();
	}

	prompt(message: AgentMessage | AgentMessage[]): Promise<void>;
	prompt(input: string, images?: ImageContent[]): Promise<void>;
	async prompt(input: string | AgentMessage | AgentMessage[], images?: ImageContent[]): Promise<void> {
		if (this.activeRun) {
			throw new Error(
				"Agent is already processing a prompt. Use steer() or followUp() to queue messages, or wait for completion.",
			);
		}
		await this.runPrompts(promptMessages(input, images));
	}

	/**
	 * Continues from the transcript. After an assistant message a queued steer, else a queued follow-up, starts the
	 * next request; with nothing queued the request carries the transcript as it stands, which host recovery after a
	 * finished turn needs.
	 */
	async continue(): Promise<void> {
		if (this.activeRun) throw new Error("Agent is already processing. Wait for completion before continuing.");
		const messages = this.loopState.messages;
		const last = messages[messages.length - 1];
		if (!last || messages.every((message) => message.role === "system")) throw new Error("No messages to continue from");
		if (last.role === "assistant") {
			const steering = this.steeringQueue.drain();
			if (steering.length > 0) {
				await this.runPrompts(steering);
				return;
			}
			const followUps = this.followUpQueue.drain();
			if (followUps.length > 0) {
				await this.runPrompts(followUps);
				return;
			}
		}
		await this.runWithLifecycle((signal) =>
			runContinuation(this.contextSnapshot(), this.runConfig(), this.emitter(), signal, this.streamFunction),
		);
	}

	private async runPrompts(prompts: AgentMessage[]): Promise<void> {
		await this.runWithLifecycle((signal) =>
			runPrompts(prompts, this.contextSnapshot(), this.runConfig(), this.emitter(), signal, this.streamFunction),
		);
	}

	private contextSnapshot(): AgentContext {
		return { messages: this.loopState.messages.slice(), tools: this.loopState.tools.slice() };
	}

	private emitter(): Emit {
		return (event) => this.processEvent(event);
	}

	private runConfig(): RunConfig {
		return {
			model: this.loopState.model,
			reasoning: this.loopState.thinkingLevel === "off" ? undefined : this.loopState.thinkingLevel,
			request: {
				...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
				...(this.onPayload !== undefined ? { onPayload: this.onPayload } : {}),
				transport: "auto",
				...(this.maxRetryDelayMs !== undefined ? { maxRetryDelayMs: this.maxRetryDelayMs } : {}),
			},
			toolExecution: this.toolExecution,
			beforeToolCall: this.beforeToolCall,
			finishTurn: this.finishTurn,
			prepareNextTurn: this.prepareNextTurnWithContext
				? async (turn) => this.prepareNextTurnWithContext?.(turn, this.signal)
				: undefined,
			convertToLlm: this.convertToLlm,
			transformContext: this.transformContext,
			getApiKey: this.getApiKey,
			steering: async () => this.steeringQueue.drain(),
			followUps: async () => this.followUpQueue.drain(),
		};
	}

	private async runWithLifecycle(run: (signal: AbortSignal) => Promise<unknown>): Promise<void> {
		if (this.activeRun) throw new Error("Agent is already processing.");
		const abortController = new AbortController();
		let resolve: () => void = () => {};
		const promise = new Promise<void>((settle) => {
			resolve = settle;
		});
		this.activeRun = { promise, resolve, abortController };
		this.loopState.isStreaming = true;
		this.loopState.streamingMessage = undefined;
		this.loopState.errorMessage = undefined;
		try {
			await run(abortController.signal);
		} catch (error) {
			await this.endRunWithFailure(error, abortController.signal.aborted);
		} finally {
			this.loopState.isStreaming = false;
			this.loopState.streamingMessage = undefined;
			this.activeRun?.resolve();
			this.activeRun = undefined;
		}
	}

	/** A run that threw ends as a failed assistant turn, with the events a failed request emits. */
	private async endRunWithFailure(error: unknown, aborted: boolean): Promise<void> {
		const model = this.loopState.model;
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: zeroUsage(),
			stopReason: aborted ? "aborted" : "error",
			errorMessage: error instanceof Error ? error.message : String(error),
			timestamp: Date.now(),
		};
		await this.processEvent({ type: "message_start", message });
		await this.processEvent({ type: "message_end", message });
		await this.processEvent({ type: "turn_end", message, toolResults: [] });
		await this.processEvent({ type: "agent_end", messages: [message] });
	}

	/** Folds one event into the state, then awaits every listener. `agent_end` is idle only once they settle. */
	private async processEvent(event: AgentEvent): Promise<void> {
		const state = this.loopState;
		switch (event.type) {
			case "message_start":
			case "message_update":
				state.streamingMessage = event.message;
				break;
			case "message_end":
				state.streamingMessage = undefined;
				state.messages.push(event.message);
				break;
			case "turn_end":
				if (event.message.role === "assistant" && event.message.errorMessage)
					state.errorMessage = event.message.errorMessage;
				break;
			case "agent_end":
				state.streamingMessage = undefined;
				break;
		}
		const signal = this.activeRun?.abortController.signal;
		if (!signal) throw new Error("Agent listener invoked outside active run");
		for (const listener of this.listeners) await listener(event, signal);
	}
}

function promptMessages(input: string | AgentMessage | AgentMessage[], images?: ImageContent[]): AgentMessage[] {
	if (Array.isArray(input)) return input;
	if (typeof input !== "string") return [input];
	return [
		{
			role: "user",
			content: [{ type: "text", text: input }, ...(images ?? [])],
			timestamp: Date.now(),
		},
	];
}

async function runPrompts(
	prompts: AgentMessage[],
	context: AgentContext,
	config: RunConfig,
	emit: Emit,
	signal: AbortSignal,
	stream: StreamFn,
): Promise<void> {
	const initial = declareToolChanges(context, prompts);
	const newMessages = [...initial];
	const current: AgentContext = { ...context, messages: [...context.messages, ...initial] };
	await emit({ type: "agent_start" });
	await emit({ type: "turn_start" });
	for (const message of initial) {
		await emit({ type: "message_start", message });
		await emit({ type: "message_end", message });
	}
	await runTurns(current, newMessages, config, signal, emit, stream);
}

async function runContinuation(
	context: AgentContext,
	config: RunConfig,
	emit: Emit,
	signal: AbortSignal,
	stream: StreamFn,
): Promise<void> {
	await emit({ type: "agent_start" });
	await emit({ type: "turn_start" });
	await runTurns({ ...context }, [], config, signal, emit, stream);
}

/**
 * Turns until the run stops: each sends one request and runs its tool calls. Steering queued meanwhile lands
 * before the next request; follow-ups wait until the run would otherwise end. `finishTurn` can end the run or ask
 * for one more request; an error or aborted response ends it.
 */
async function runTurns(
	initialContext: AgentContext,
	newMessages: AgentMessage[],
	config: RunConfig,
	signal: AbortSignal,
	emit: Emit,
	stream: StreamFn,
): Promise<void> {
	let context = initialContext;
	let lastTurn: AgentTurnContext | undefined;
	let explicitContinuation = false;
	// The operator may have typed while the run was being set up.
	let pending = await config.steering();
	for (;;) {
		let moreToolCalls = true;
		while (moreToolCalls || pending.length > 0) {
			let prepared: AgentMessage[] = [];
			if (lastTurn) {
				const update = await config.prepareNextTurn?.(lastTurn);
				if (update) {
					context = update.context ?? context;
					prepared = update.messages ?? [];
				}
				// Preparing can take long (a compaction). Pick up steering queued meanwhile.
				pending.push(...(await config.steering()));
				await emit({ type: "turn_start" });
			}
			for (const message of declareToolChanges(context, [...prepared, ...pending])) {
				await emit({ type: "message_start", message });
				await emit({ type: "message_end", message });
				context.messages.push(message);
				newMessages.push(message);
			}
			pending = [];
			const message = await streamAssistantResponse(context, config, signal, emit, stream);
			newMessages.push(message);
			if (message.stopReason === "error" || message.stopReason === "aborted") {
				lastTurn = { message, toolResults: [], context, newMessages };
				await config.finishTurn?.(lastTurn, signal);
				await emit({ type: "turn_end", message, toolResults: [] });
				await emit({ type: "agent_end", messages: newMessages });
				return;
			}
			const toolCalls = message.content.filter((block): block is AgentToolCall => block.type === "toolCall");
			const toolResults: ToolResultMessage[] = [];
			moreToolCalls = false;
			if (toolCalls.length > 0) {
				// A `length` stop cut the output at the token limit, so every call may carry truncated arguments.
				const batch =
					message.stopReason === "length"
						? await failTruncatedToolCalls(toolCalls, emit)
						: await executeToolCalls(context, message, toolCalls, config, signal, emit);
				toolResults.push(...batch.messages);
				moreToolCalls = !batch.terminate;
				for (const result of toolResults) {
					context.messages.push(result);
					newMessages.push(result);
				}
			}
			lastTurn = { message, toolResults, context, newMessages };
			const decision = await config.finishTurn?.(lastTurn, signal);
			await emit({ type: "turn_end", message, toolResults });
			if (decision?.action === "end") {
				await emit({ type: "agent_end", messages: newMessages });
				return;
			}
			explicitContinuation = decision?.action === "continue";
			pending = await config.steering();
			if (moreToolCalls || pending.length > 0) explicitContinuation = false;
		}
		const followUps = await config.followUps();
		if (followUps.length > 0) {
			explicitContinuation = false;
			pending = followUps;
			continue;
		}
		// No request was scheduled on its own, so a `continue` decision gets one context-only turn.
		if (explicitContinuation) {
			explicitContinuation = false;
			continue;
		}
		break;
	}
	await emit({ type: "agent_end", messages: newMessages });
}

const NO_TOOL_CHANGES = { toolsAdded: [], toolsRemoved: [] };

/**
 * Declares tool set changes before a request. `context.tools` is what can run; the transcript's system messages
 * declare what the model may call, so the difference goes on a system message. A pending system message has its
 * tool fields replaced with the difference from the committed transcript; otherwise a new one goes before the first
 * pending message that is not a system message.
 */
function declareToolChanges(context: AgentContext, pending: AgentMessage[]): AgentMessage[] {
	let systemIndex = -1;
	for (let index = pending.length - 1; index >= 0; index--) {
		if (pending[index]?.role === "system") {
			systemIndex = index;
			break;
		}
	}
	const system = pending[systemIndex] as SystemMessage | undefined;
	const baseline = system
		? pending.map((message, index) => (index === systemIndex ? withToolChanges(system, NO_TOOL_CHANGES) : message))
		: pending;
	const changes = getToolStateChanges(
		getCurrentTools([...context.messages, ...baseline]),
		(context.tools ?? []).map(toToolDeclaration),
	);
	const unchanged = changes.toolsAdded.length === 0 && changes.toolsRemoved.length === 0;
	if (system) {
		// The caller's message object stays when it already declares no change.
		if (unchanged && !system.toolsAdded?.length && !system.toolsRemoved?.length) return pending;
		return baseline.map((message, index) => (index === systemIndex ? withToolChanges(system, changes) : message));
	}
	if (unchanged) return pending;
	const update = withToolChanges({ role: "system", content: "", timestamp: Date.now() }, changes);
	const firstOther = pending.findIndex((message) => message.role !== "system");
	const at = firstOther === -1 ? pending.length : firstOther;
	return [...pending.slice(0, at), update, ...pending.slice(at)];
}

/** A copy of a system message with its tool fields replaced; an empty list leaves the field out. */
function withToolChanges(
	message: SystemMessage,
	{ toolsAdded, toolsRemoved }: ReturnType<typeof getToolStateChanges>,
): SystemMessage {
	const { toolsAdded: _added, toolsRemoved: _removed, ...rest } = message;
	return {
		...rest,
		...(toolsAdded.length > 0 ? { toolsAdded } : {}),
		...(toolsRemoved.length > 0 ? { toolsRemoved } : {}),
	};
}

/** One request, streamed into the context as a partial assistant message that the final one replaces. */
async function streamAssistantResponse(
	context: AgentContext,
	config: RunConfig,
	signal: AbortSignal,
	emit: Emit,
	stream: StreamFn,
): Promise<AssistantMessage> {
	let messages = context.messages;
	if (config.transformContext) messages = await config.transformContext(messages, signal);
	const llmContext = normalizeContext({ messages: await config.convertToLlm(messages) });
	// Resolved per request: OAuth tokens expire during long tool phases.
	const apiKey = (config.getApiKey ? await config.getApiKey(config.model.provider) : undefined) || undefined;
	const response = await stream(config.model, llmContext, {
		...config.request,
		...(config.reasoning !== undefined ? { reasoning: config.reasoning } : {}),
		...(apiKey !== undefined ? { apiKey } : {}),
		identity: pancodeClientIdentity(),
		signal,
	});
	// The message records the level the run asked for, whichever stream function answered.
	const settle = async (): Promise<AssistantMessage> =>
		Object.assign(await response.result(), { thinkingLevel: config.reasoning ?? "off" });
	let partial: AssistantMessage | null = null;
	for await (const event of response) {
		switch (event.type) {
			case "start":
				partial = event.partial;
				context.messages.push(partial);
				await emit({ type: "message_start", message: { ...partial } });
				break;
			case "text_start":
			case "text_delta":
			case "text_end":
			case "thinking_start":
			case "thinking_delta":
			case "thinking_end":
			case "toolcall_start":
			case "toolcall_delta":
			case "toolcall_end":
				if (partial) {
					partial = event.partial;
					context.messages[context.messages.length - 1] = partial;
					await emit({ type: "message_update", assistantMessageEvent: event, message: { ...partial } });
				}
				break;
			case "done":
			case "error":
				return endResponse(context, await settle(), partial !== null, emit);
		}
	}
	return endResponse(context, await settle(), partial !== null, emit);
}

async function endResponse(
	context: AgentContext,
	message: AssistantMessage,
	streamed: boolean,
	emit: Emit,
): Promise<AssistantMessage> {
	if (streamed) context.messages[context.messages.length - 1] = message;
	else {
		context.messages.push(message);
		await emit({ type: "message_start", message: { ...message } });
	}
	await emit({ type: "message_end", message });
	return message;
}

/**
 * Fails every call of a response the output token limit cut off. Streamed arguments are finalized by a salvage
 * parser, so a cut call can parse and validate yet be incomplete; none is safe to run.
 */
async function failTruncatedToolCalls(
	toolCalls: AgentToolCall[],
	emit: Emit,
): Promise<{ messages: ToolResultMessage[]; terminate: boolean }> {
	const messages: ToolResultMessage[] = [];
	for (const toolCall of toolCalls) {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});
		const finalized: FinalizedToolCall = {
			toolCall,
			result: errorResult(
				`Tool call "${toolCall.name}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`,
			),
			isError: true,
		};
		await emitToolEnd(finalized, emit);
		messages.push(await emitToolResult(finalized, emit));
	}
	return { messages, terminate: false };
}

function bashCommandMutates(command: unknown): boolean {
	if (typeof command !== "string" || command.trim().length === 0 || shellCommandOnlyReads(command)) return false;
	const verdict = shellCommandVerdict(command, false);
	return verdict !== "inspection" && (verdict !== "check" || !isPureCheckCommand(command));
}

/**
 * Whether one tool call may change state (write, edit, mutating bash/git/panes, dispatch-class except steer cancel,
 * unclassified MCP tools, or a gateway chain with a mutating step). Reads, pure checks, ledger/tasks/finish, and steer
 * cancel return false so they still run after an earlier failed change in the same response.
 */
function isMutatingToolCall(toolName: string, rawArgs: unknown): boolean {
	const { toolName: name, args } = effectiveToolCall(toolName, rawArgs);
	if (name === ToolNames.Gateway) {
		return (
			args?.op === "chain" &&
			Array.isArray(args.steps) &&
			args.steps.some(
				(step) => isRecord(step) && typeof step.capability === "string" && isMutatingToolCall(step.capability, step.args),
			)
		);
	}
	if (name === ToolNames.Bash) return bashCommandMutates(args?.command);
	if (name === ToolNames.Git) {
		const fields = checkGitFields(args ?? {});
		return fields.ok && !isGitInspectOp(fields.op);
	}
	if (name === ToolNames.Verify) return false;
	if (name === ToolNames.Panes && args?.action === "open") return bashCommandMutates(args.command);
	const classified = classify({ tool: name, ...(args !== undefined ? { args } : {}) });
	if (classified.reasons.includes(STEER_CANCEL_REASON)) return false;
	// Every MCP tool except resource reads is held because the loop cannot see the operator's per-tool class.
	if (classified.actionClass === "unknown") {
		return isMcpToolName(name) && !isMcpResourceCapability(name.slice(name.lastIndexOf("__") + 2));
	}
	return classified.actionClass !== "read";
}

async function executeToolCalls(
	context: AgentContext,
	message: AssistantMessage,
	toolCalls: AgentToolCall[],
	config: RunConfig,
	signal: AbortSignal,
	emit: Emit,
): Promise<{ messages: ToolResultMessage[]; terminate: boolean }> {
	const mutatingFlags = toolCalls.map((call) => isMutatingToolCall(call.name, call.arguments));
	const sequential =
		config.toolExecution === "sequential" ||
		mutatingFlags.some(Boolean) ||
		toolCalls.some((call) => context.tools?.find((tool) => tool.name === call.name)?.executionMode === "sequential");
	return sequential
		? executeSequentially(context, message, toolCalls, mutatingFlags, config, signal, emit)
		: executeInParallel(context, message, toolCalls, config, signal, emit);
}

async function executeSequentially(
	context: AgentContext,
	message: AssistantMessage,
	toolCalls: AgentToolCall[],
	mutatingFlags: ReadonlyArray<boolean>,
	config: RunConfig,
	signal: AbortSignal,
	emit: Emit,
): Promise<{ messages: ToolResultMessage[]; terminate: boolean }> {
	const finalized: FinalizedToolCall[] = [];
	const messages: ToolResultMessage[] = [];
	let priorMutationFailed = false;
	for (const [index, toolCall] of toolCalls.entries()) {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});
		const mutating = mutatingFlags[index] === true;
		let done: FinalizedToolCall;
		if (priorMutationFailed && mutating && !signal.aborted) {
			done = { toolCall, result: errorResult("held: an earlier change in this response failed"), isError: true };
		} else {
			const preparation = await prepareToolCall(context, message, toolCall, config, signal);
			done =
				preparation.kind === "immediate"
					? { toolCall, result: preparation.result, isError: preparation.isError }
					: await executePrepared(preparation, signal, toolUpdates(toolCall, emit));
			// A structured refusal (`details.refusal.kind`) changed nothing, so it holds nothing (item 342).
			const details = done.result.details;
			const refused = isRecord(details) && isRecord(details.refusal) && typeof details.refusal.kind === "string";
			if (done.isError && mutating && !refused && !(preparation.kind === "immediate" && preparation.blockedByHook)) {
				priorMutationFailed = true;
			}
		}
		await emitToolEnd(done, emit);
		messages.push(await emitToolResult(done, emit));
		finalized.push(done);
	}
	return { messages, terminate: terminatesBatch(finalized) };
}

/**
 * Prepares the calls in order, then runs the admitted ones together. `tool_execution_end` follows completion order;
 * the result messages follow the assistant's order.
 */
async function executeInParallel(
	context: AgentContext,
	message: AssistantMessage,
	toolCalls: AgentToolCall[],
	config: RunConfig,
	signal: AbortSignal,
	emit: Emit,
): Promise<{ messages: ToolResultMessage[]; terminate: boolean }> {
	const calls: Array<FinalizedToolCall | (() => Promise<FinalizedToolCall>)> = [];
	for (const toolCall of toolCalls) {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});
		const preparation = await prepareToolCall(context, message, toolCall, config, signal);
		if (preparation.kind === "immediate") {
			const done: FinalizedToolCall = { toolCall, result: preparation.result, isError: preparation.isError };
			await emitToolEnd(done, emit);
			calls.push(done);
			continue;
		}
		calls.push(async () => {
			const done = signal.aborted
				? { toolCall, result: errorResult("Operation aborted"), isError: true }
				: await executePrepared(preparation, signal, toolUpdates(toolCall, emit));
			await emitToolEnd(done, emit);
			return done;
		});
	}
	const finalized = await Promise.all(
		calls.map((call) => (typeof call === "function" ? call() : Promise.resolve(call))),
	);
	const messages: ToolResultMessage[] = [];
	for (const done of finalized) messages.push(await emitToolResult(done, emit));
	return { messages, terminate: terminatesBatch(finalized) };
}

function terminatesBatch(finalized: FinalizedToolCall[]): boolean {
	return finalized.length > 0 && finalized.every((done) => done.result.terminate === true);
}

/** Finds, validates and admits one call; anything that keeps it from running is its immediate error result. */
async function prepareToolCall(
	context: AgentContext,
	message: AssistantMessage,
	toolCall: AgentToolCall,
	config: RunConfig,
	signal: AbortSignal,
): Promise<ToolCallPreparation> {
	// An aborted run skips preparation and the hooks, but the call still gets a result.
	if (signal.aborted) return { kind: "immediate", result: errorResult("Operation aborted"), isError: true };
	const tool = context.tools?.find((candidate) => candidate.name === toolCall.name);
	if (!tool) return { kind: "immediate", result: errorResult(`Tool ${toolCall.name} not found`), isError: true };
	try {
		const prepared = tool.prepareArguments ? tool.prepareArguments(toolCall.arguments) : toolCall.arguments;
		const args = validateToolArguments(
			tool,
			prepared === toolCall.arguments ? toolCall : { ...toolCall, arguments: prepared },
		);
		if (config.beforeToolCall) {
			const verdict = await config.beforeToolCall({ assistantMessage: message, toolCall, args, context }, signal);
			if (signal.aborted) return { kind: "immediate", result: errorResult("Operation aborted"), isError: true };
			if (verdict?.block) {
				const result = errorResult(verdict.reason || "Tool execution was blocked");
				if (verdict.terminate === true) result.terminate = true;
				return { kind: "immediate", result, isError: true, blockedByHook: true };
			}
		}
		return { kind: "prepared", toolCall, tool, args };
	} catch (error) {
		return {
			kind: "immediate",
			result: errorResult(error instanceof Error ? error.message : String(error)),
			isError: true,
		};
	}
}

function toolUpdates(toolCall: AgentToolCall, emit: Emit): (partialResult: AgentToolResult<unknown>) => Promise<void> {
	return (partialResult) =>
		emit({
			type: "tool_execution_update",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
			partialResult,
		});
}

/** Runs a prepared call. A throw becomes an error result; updates after it settles are dropped. */
async function executePrepared(
	prepared: Extract<ToolCallPreparation, { kind: "prepared" }>,
	signal: AbortSignal,
	onUpdate: (partialResult: AgentToolResult<unknown>) => Promise<void>,
): Promise<FinalizedToolCall> {
	const updates: Promise<void>[] = [];
	let accepting = true;
	const startedAt = performance.now();
	const elapsed = (): number => Math.round(performance.now() - startedAt);
	try {
		const result = await prepared.tool.execute(prepared.toolCall.id, prepared.args, signal, (partialResult) => {
			if (accepting) updates.push(Promise.resolve(onUpdate(partialResult)));
		});
		const durationMs = elapsed();
		accepting = false;
		await Promise.all(updates);
		return { toolCall: prepared.toolCall, result, isError: result.isError === true, durationMs };
	} catch (error) {
		const durationMs = elapsed();
		accepting = false;
		await Promise.all(updates);
		return {
			toolCall: prepared.toolCall,
			result: errorResult(error instanceof Error ? error.message : String(error)),
			isError: true,
			durationMs,
		};
	} finally {
		accepting = false;
	}
}

function errorResult(text: string): AgentToolResult<unknown> {
	return { content: [{ type: "text", text }], details: {} };
}

async function emitToolEnd(done: FinalizedToolCall, emit: Emit): Promise<void> {
	await emit({
		type: "tool_execution_end",
		toolCallId: done.toolCall.id,
		toolName: done.toolCall.name,
		result: done.result,
		isError: done.isError,
		...(done.durationMs === undefined ? {} : { durationMs: done.durationMs }),
	});
}

async function emitToolResult(done: FinalizedToolCall, emit: Emit): Promise<ToolResultMessage> {
	// `details` and `usage` stay own keys even when undefined, in the order persisted results were written with.
	const message = {
		role: "toolResult",
		toolCallId: done.toolCall.id,
		toolName: done.toolCall.name,
		// A tool from a JS extension may return no content; no null enters the transcript.
		content: done.result.content ?? [],
		details: done.result.details,
		usage: done.result.usage,
		isError: done.isError,
		...(done.durationMs === undefined ? {} : { durationMs: done.durationMs }),
		timestamp: Date.now(),
	} as ToolResultMessage;
	await emit({ type: "message_start", message });
	await emit({ type: "message_end", message });
	return message;
}
