// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { AssistantMessage, Context, Message, ToolResultMessage, Usage } from "@earendil-works/pi-ai";
import {
	createAssistantMessageEventStream,
	createInitialSystemMessage,
	getSystemMessageText,
} from "@earendil-works/pi-ai";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { createHostPolicyMessage, isHostPolicyMessage } from "../core/host-policy-message.js";
import { onceForTools } from "../core/once-for-tools.js";
import { ProviderCompactionError, providerCheckpointFromMessage } from "../core/provider-checkpoint-handle.js";
import type { ModelRouteRefusal } from "../core/response-model-id.js";
import { modelRouteRefusalMessage, servedModelMismatch } from "../core/response-model-id.js";
import { acceptsImageInput } from "../domains/providers/image-input.js";
import { compactOpenAI, providerCheckpointCompatibility } from "./apis/openai-compaction.js";
import { normalizeContext, resolvedRequestContext } from "./context.js";
import { omitImageBlocks } from "./image-context.js";
import { toolDeclaration, withLiveToolDeclarations } from "./live-declarations.js";
import { createRequestStructures } from "./request-structure.js";
import type {
	AgentMessage,
	AgentOptions,
	AgentState,
	BeforeToolCallContext,
	EngineAgent,
	ProviderCheckpointHandle,
	StreamFn,
} from "./types.js";

/**
 * The engine agent: PanCode's loop (`loop.ts`) behind the request adapters every turn sends through.
 *
 * The loop owns its state (`agent.state`), derived from `initialState`. Production adapters wrap PanCode's default
 * dispatcher with transcriptStreamFn, which sees the normalized transcript; custom and test delegates receive the
 * resolved prompt and tool request view through streamFn.
 */

export { bindCodexUserTurn as setEngineCodexUserTurn } from "./apis/codex-turn-state.js";

import { settleEngineTerminalTurn } from "./ai.js";
import { engineMainStreamSimple, engineStreamSimple } from "./api-registry.js";
import type { PinnedPromptPrefix } from "./apis/anthropic-system-split.js";
import { proseStage } from "./assistant-prose-stream.js";
import { LoopAgent } from "./loop.js";
import type { RelayStage } from "./stream-relay.js";
import { relayStream, retryOnce } from "./stream-relay.js";
import { toolArgumentStage } from "./tool-argument-stream.js";
import { LLM_MESSAGE_ROLES, zeroUsage } from "./types.js";
import { unattachedStage } from "./unattached-tool-call.js";

type EngineStreamFn = (...args: Parameters<typeof engineStreamSimple>) => ReturnType<StreamFn>;

/** Pi's settled-turn port, after all awaited result listeners. Replace context, not operator messages. */
export type EnginePrepareNextTurnUpdate = Awaited<ReturnType<NonNullable<AgentOptions["prepareNextTurnWithContext"]>>>;
type EngineToolBatchContext = Pick<BeforeToolCallContext, "assistantMessage" | "context">;
interface EngineToolBatchRejection {
	reason: string;
}
interface EngineStreamRequest {
	model: Parameters<StreamFn>[0];
	/** Actual normalized transcript, after conversion and the final steering drain. Inspect only. */
	context: Parameters<StreamFn>[1];
	options: Parameters<StreamFn>[2];
}
type EngineStreamAdmission =
	| { block: true; reason: string; modelRouteRefusal?: ModelRouteRefusal }
	| { block: false; correlationId?: string };

export type EngineAgentOptions = Omit<AgentOptions, "streamFn"> & {
	/** Custom request view. Explicit overrides also replace the native hook in tests. */
	streamFn?: EngineStreamFn;
	/** Native Pi transcript hook for production request adapters. */
	transcriptStreamFn?: StreamFn;
	/**
	 * The delegate sends through the engine registry, whose own stages project prose and bound tool arguments against
	 * the request it actually sends. A second guard here would price the transcript without the delegate's rewrite or
	 * its measured input count: a worker past its window before eviction, and a main turn whose chars/4 estimate
	 * overshot the provider's count, got a 32-byte ceiling and lost the next tool call (cf1h-D3).
	 */
	delegateGuardsStream?: boolean;
	/** Called immediately before each native stream delegate invocation. */
	onStreamInvocation?: () => void;
	/** One fail-closed decision per assistant batch, before any valid sibling's per-call guard. */
	beforeToolBatch?: (
		context: EngineToolBatchContext,
		signal?: AbortSignal,
	) => EngineToolBatchRejection | undefined | Promise<EngineToolBatchRejection | undefined>;
	/** Final admission before invoking the model; an interactive budget gate may wait for the operator. */
	beforeStreamRequest?: (request: EngineStreamRequest) => EngineStreamAdmission | Promise<EngineStreamAdmission>;
	/** `getApiKey` resolves through PanCode's own auth (env included), so the engine adds no env key of its own. */
	authResolvedByHost?: boolean;
	/**
	 * Whether this route's provider-reported served model id is held against the requested one (row 384). True turns a
	 * response whose served id names another model into an error before any of its tool calls run.
	 */
	refuseServedModelMismatch?: (model: Parameters<StreamFn>[0]) => boolean;
	/** Keep the provider client's load out of the next second, which belongs to the keys of a surface that just opened. */
	deferClientLoad?: boolean;
};

export interface EngineAgentHandle {
	agent: EngineAgent;
	state(): AgentState;
	/** Exact emitted assistant object only. In-memory attribution, never proof of success or durability. */
	requestCorrelationId(message: AgentMessage): string | undefined;
}

function batchAwareBeforeToolCall(
	batch: NonNullable<EngineAgentOptions["beforeToolBatch"]>,
	delegate: AgentOptions["beforeToolCall"],
): NonNullable<AgentOptions["beforeToolCall"]> {
	const decisions = new WeakMap<AssistantMessage, Promise<EngineToolBatchRejection | undefined>>();
	return async (context, signal) => {
		let decision = decisions.get(context.assistantMessage);
		if (!decision) {
			decision = Promise.resolve()
				.then(() => batch({ assistantMessage: context.assistantMessage, context: context.context }, signal))
				.catch(() => ({ reason: "Tool batch admission failed" }));
			decisions.set(context.assistantMessage, decision);
		}
		const rejection = await decision;
		if (rejection) return { block: true, reason: rejection.reason.slice(0, 1024) || "Tool batch rejected" };
		return delegate?.(context, signal);
	};
}

function refusedMessage(
	request: EngineStreamRequest,
	reason: string,
	aborted = false,
	modelRouteRefusal?: ModelRouteRefusal,
): AssistantMessage {
	const message: AssistantMessage = {
		role: "assistant",
		content: [],
		api: request.model.api,
		provider: request.model.provider,
		model: request.model.id,
		usage: zeroUsage(),
		stopReason: aborted ? "aborted" : "error",
		errorMessage: reason.slice(0, 1024) || "Request admission refused",
		timestamp: Date.now(),
	};
	if (modelRouteRefusal !== undefined) Object.assign(message, { modelRouteRefusal });
	return message;
}

function refusedStream(
	request: EngineStreamRequest,
	reason: string,
	aborted = false,
	modelRouteRefusal?: ModelRouteRefusal,
): ReturnType<StreamFn> {
	const stream = createAssistantMessageEventStream();
	const message = refusedMessage(request, reason, aborted, modelRouteRefusal);
	stream.push({ type: "error", reason: aborted ? "aborted" : "error", error: message });
	return stream;
}

const providerCompactionPolicies = new WeakMap<EngineAgent, () => boolean>();
const providerReplayFallbacks = new WeakMap<EngineAgent, (reason: string) => Promise<void>>();

/** A rejected replay is resolved through the owning turn path before one fresh invocation (#423). */
export function setEngineProviderReplayFallback(agent: EngineAgent, resolve: (reason: string) => Promise<void>): void {
	providerReplayFallbacks.set(agent, resolve);
}

function portableReplayReason(error: string): string | null {
	if (error.includes("native-setting-or-route-disabled")) return "setting-off";
	if (error.includes("provider checkpoint requires portable replay")) return "non-codex-route";
	return (
		error.match(
			/native-replay-(?:checkpoint-unreadable|provider-or-model-changed|account-changed-or-unknown|non-codex-route)/u,
		)?.[0] ?? null
	);
}
const providerCheckpointObservers = new WeakMap<
	EngineAgent,
	(handle: ProviderCheckpointHandle, inputTokens: number) => void
>();

export function setEngineProviderCheckpointObserver(
	agent: EngineAgent,
	observer: (handle: ProviderCheckpointHandle, inputTokens: number) => void,
): void {
	providerCheckpointObservers.set(agent, observer);
}

/** Read the live setting at payload time, including config reloads during preparation (#423). */
export function setEngineProviderCompactionPolicy(agent: EngineAgent, enabled: () => boolean): void {
	providerCompactionPolicies.set(agent, enabled);
}

/** Snapshot public Pi transforms and the live transcript without running the agent loop (#423). */
export async function compactEngineCodex(
	agent: EngineAgent,
	options: {
		signal?: AbortSignal;
		sessionId?: string;
		onUsage?: Parameters<typeof compactOpenAI>[0]["onUsage"];
		callTelemetry?: Parameters<typeof compactOpenAI>[0]["callTelemetry"];
	},
) {
	let messages = structuredClone(agent.state.messages);
	if (agent.transformContext) messages = await agent.transformContext(messages, options.signal);
	const converted = await agent.convertToLlm(messages);
	// Cutting an in-flight tool batch would orphan its eventual results (#423).
	const pending = new Set<string>();
	for (const message of converted) {
		if (message.role === "assistant") {
			for (const block of message.content) if (block.type === "toolCall") pending.add(block.id);
		} else if (message.role === "toolResult") pending.delete(message.toolCallId);
	}
	if (pending.size > 0) throw new ProviderCompactionError("native-pending-tools");
	const apiKey = await agent.getApiKey?.(agent.state.model.provider);
	options.signal?.throwIfAborted();
	// Native compaction reads the turns' prompt prefix from cache, so it splits the prompt as they do (#423).
	const pinned = pinnedPrefixes.get(agent);
	const sessionId = options.sessionId ?? agent.sessionId;
	const context = { messages: converted };
	options.callTelemetry?.noteRequestStructure?.(() => createRequestStructures()(agent.state.model, context));
	return compactOpenAI({
		...(options.callTelemetry ? { callTelemetry: options.callTelemetry } : {}),
		stream: engineMainStreamSimple,
		model: agent.state.model,
		context,
		options: {
			pancodeProviderCompaction: () => providerCompactionPolicies.get(agent)?.() === true,
			pancodeProviderCheckpointObserved: (handle, tokens) => providerCheckpointObservers.get(agent)?.(handle, tokens),
			...(apiKey === undefined ? {} : { apiKey }),
			...(options.signal === undefined ? {} : { signal: options.signal }),
			...(pinned ? { pancodePinnedPrefix: pinned } : {}),
			...(agent.state.thinkingLevel === "off" ? {} : { reasoning: agent.state.thinkingLevel }),
			...(sessionId === undefined ? {} : { sessionId }),
			transport: "auto",
			...(agent.onPayload === undefined ? {} : { onPayload: agent.onPayload }),
		},
		...(options.onUsage ? { onUsage: options.onUsage } : {}),
	});
}

/**
 * Pi loads an API's client on that API's first request, which put 55 ms of module loading between the operator's Enter
 * and the first request. An agent is built while a session resumes or its cache warms, so the load starts there; the
 * request imports the same module and shares its outcome, failure included. No runtime here speaks Vertex, and the
 * clients left out load in 10 ms or less. The import holds the thread for its whole length, so an interactive surface
 * defers it until the resume that built the agent has settled, and a prompt that comes first starts it.
 */
const API_CLIENTS = new Map<string | undefined, () => Promise<unknown>>([
	["anthropic-messages", () => import("@earendil-works/pi-ai/api/anthropic-messages")],
	["openai-completions", () => import("@earendil-works/pi-ai/api/openai-completions")],
	["openai-responses", () => import("@earendil-works/pi-ai/api/openai-responses")],
	["google-generative-ai", () => import("@earendil-works/pi-ai/api/google-generative-ai")],
]);
const API_CLIENT_DELAY_MS = 1000;

export function loadApiClient(api: string | undefined): void {
	// The request that needs the client reports why it cannot load.
	void API_CLIENTS.get(api)?.().catch(() => {});
}

export function createEngineAgent(options: EngineAgentOptions = {}): EngineAgentHandle {
	const {
		streamFn,
		transcriptStreamFn = engineStreamSimple,
		delegateGuardsStream = false,
		onStreamInvocation,
		beforeToolBatch,
		beforeStreamRequest,
		authResolvedByHost,
		refuseServedModelMismatch,
		deferClientLoad,
		...agentOptions
	} = options;
	const api = options.initialState?.model?.api;
	if (deferClientLoad) setTimeout(loadApiClient, API_CLIENT_DELAY_MS, api).unref();
	else setImmediate(loadApiClient, api).unref();
	const correlations = new WeakMap<AgentMessage, string>();
	let activeCorrelationId: string | undefined;
	const invoke: StreamFn = async (model, context, streamOptions) => {
		onStreamInvocation?.();
		streamOptions = {
			...streamOptions,
			pancodeProviderCheckpointObserved: (handle: ProviderCheckpointHandle, tokens: number) =>
				providerCheckpointObservers.get(agent)?.(handle, tokens),
			pancodeProviderCompaction: () => providerCompactionPolicies.get(agent)?.() === true,
			...(authResolvedByHost ? { pancodeAuthResolved: true } : {}),
		} as typeof streamOptions;
		// The engine registry's own stream functions already run the prose and tool-argument stages in their relay.
		const unguarded =
			!delegateGuardsStream &&
			(streamFn !== undefined ||
				(transcriptStreamFn !== engineStreamSimple && transcriptStreamFn !== engineMainStreamSimple));
		const delegate = (guarded: typeof streamOptions) =>
			streamFn ? streamFn(model, resolvedRequestContext(context), guarded) : transcriptStreamFn(model, context, guarded);
		const open = () =>
			relayStream(model, streamOptions, delegate, [
				refuseServedModelMismatch?.(model) === true && servedModelMismatchStage(model.id),
				unattachedStage(resolvedRequestContext(context).tools),
				unguarded && proseStage(model),
				unguarded && toolArgumentStage(model, context),
			]);
		const marker = normalizeContext(context)
			.messages.map(providerCheckpointFromMessage)
			.find((handle) => handle !== undefined);
		const resolve = providerReplayFallbacks.get(agent);
		if (!marker || !resolve) return open();
		const rebuild = async (reason: string): Promise<void> => {
			await resolve(reason);
			streamOptions?.signal?.throwIfAborted();
			let messages = structuredClone(agent.state.messages);
			if (agent.transformContext) messages = await agent.transformContext(messages, streamOptions?.signal);
			context = normalizeContext({ messages: await agent.convertToLlm(messages) });
			// The attempt's receipt names the fallback; its cursor must cover the record the resolver just wrote (F14).
			streamOptions = { ...streamOptions, [PROVIDER_FALLBACK]: reason } as typeof streamOptions;
		};
		const preflight =
			providerCompactionPolicies.get(agent)?.() === true
				? providerCheckpointCompatibility(marker, model, streamOptions?.apiKey)
				: "setting-off";
		if (preflight !== null) await rebuild(preflight);
		const alreadyRetried = preflight !== null;
		return retryOnce(
			open(),
			(event) => (!alreadyRetried && event.type === "error" ? portableReplayReason(event.error.errorMessage ?? "") : null),
			async (reason) => {
				await rebuild(reason);
				return open();
			},
			{
				thrown: (cause) =>
					alreadyRetried ? null : portableReplayReason(cause instanceof Error ? cause.message : String(cause)),
				failed: (cause, phase) =>
					phase === "attempt" || phase === "again"
						? refusedMessage(
								{ model, context, options: streamOptions },
								cause instanceof Error ? cause.message : String(cause),
								streamOptions?.signal?.aborted,
							)
						: undefined,
			},
		);
	};
	const admit: StreamFn = (model, context, streamOptions) => {
		if (!beforeStreamRequest) return invoke(model, context, streamOptions);
		activeCorrelationId = undefined;
		const request: EngineStreamRequest = { model, context, options: streamOptions };
		const complete = (admission: EngineStreamAdmission): ReturnType<StreamFn> => {
			if (streamOptions?.signal?.aborted) return refusedStream(request, "Request aborted before invocation", true);
			if (admission.block) return refusedStream(request, admission.reason, false, admission.modelRouteRefusal);
			activeCorrelationId = admission.correlationId;
			return invoke(model, context, streamOptions);
		};
		try {
			const admission = beforeStreamRequest(request);
			return admission instanceof Promise
				? admission.then(complete, () => refusedStream(request, "Request admission failed", streamOptions?.signal?.aborted))
				: complete(admission);
		} catch {
			return refusedStream(request, "Request admission failed", streamOptions?.signal?.aborted);
		}
	};
	const agent: EngineAgent = new LoopAgent({
		...agentOptions,
		streamFn: beforeStreamRequest ? admit : invoke,
		...(beforeToolBatch ? { beforeToolCall: batchAwareBeforeToolCall(beforeToolBatch, options.beforeToolCall) } : {}),
	});
	const terminalToolCallIds = new Set<string>();
	let lastTerminalToolResults: ToolResultMessage[] | null = null;
	agent.subscribe(async (event, signal) => {
		if (event.type === "agent_start" || event.type === "turn_start") {
			terminalToolCallIds.clear();
			lastTerminalToolResults = null;
			return;
		}
		if (event.type === "tool_execution_end") {
			if (event.result?.terminate === true) terminalToolCallIds.add(event.toolCallId);
			return;
		}
		if (event.type === "turn_end") {
			const toolResults = event.toolResults;
			if (
				event.message.role === "assistant" &&
				event.message.stopReason === "toolUse" &&
				toolResults.length > 0 &&
				toolResults.every((result) => terminalToolCallIds.has(result.toolCallId))
			) {
				lastTerminalToolResults = toolResults;
			} else {
				lastTerminalToolResults = null;
			}
			terminalToolCallIds.clear();
			return;
		}
		if (event.type === "agent_end") {
			const settled = lastTerminalToolResults;
			lastTerminalToolResults = null;
			terminalToolCallIds.clear();
			if (settled === null || signal.aborted) return;
			const normalized = acceptsImageInput({ modelInput: agent.state.model.input })
				? settled
				: omitImageBlocks(settled).filter((message): message is ToolResultMessage => message.role === "toolResult");
			await settleEngineTerminalTurn(agent.sessionId, normalized);
		}
	});
	if (beforeStreamRequest) {
		agent.subscribe((event) => {
			if (event.type === "message_end" && event.message.role === "assistant" && activeCorrelationId !== undefined) {
				correlations.set(event.message, activeCorrelationId);
			}
			if (event.type === "agent_start" || event.type === "turn_end" || event.type === "agent_end") {
				activeCorrelationId = undefined;
			}
		});
	}
	// Pi correctly drops aborted assistants at the provider boundary: partial
	// reasoning and tool calls are not valid provider history. Preserve the
	// lifecycle fact and visible text as a host record instead, including on
	// resume, without changing the durable stop reason or inventing tool results.
	const convertToLlm = agent.convertToLlm.bind(agent);
	agent.convertToLlm = async (messages) =>
		providerHistory(await convertToLlm(messages), acceptsImageInput({ modelInput: agent.state.model.input }));
	return {
		agent,
		state: () => agent.state,
		requestCorrelationId: (message) => correlations.get(message),
	};
}

const PROVIDER_FALLBACK = "pancodeProviderFallback";

/**
 * The served-model backstop (row 384): a terminal response whose provider-reported model id names another model than
 * the one requested ends as an error carrying the typed refusal, with its tool calls removed, so the loop runs none of them
 * and no surface grades the turn done. Ids are compared after `sameServedModel`'s canonicalization; a response that
 * reports no id passes unchanged.
 */
function servedModelMismatchStage(requestedModelId: string): RelayStage {
	const refuseMismatch = (message: AssistantMessage): AssistantMessage | null => {
		const served = servedModelMismatch(
			requestedModelId,
			(message as { responseModelIdObservation?: unknown }).responseModelIdObservation,
		);
		if (served === null) return null;
		const refusal: ModelRouteRefusal = { code: "served_model_mismatch", requested: requestedModelId, served };
		const error = {
			...message,
			content: message.content.filter((block) => block.type !== "toolCall"),
			stopReason: "error" as const,
			errorMessage: modelRouteRefusalMessage(refusal),
			modelRouteRefusal: refusal,
			// The call itself completed: its settlement records this stop and the usage kept above, not an unsettled error.
			settledStopReason: message.stopReason,
		};
		return error;
	};
	return {
		name: "served-model-mismatch",
		event(event) {
			if (event.type !== "done") return event;
			const error = refuseMismatch(event.message);
			return error ? { type: "error", reason: "error", error } : event;
		},
		terminal(message, via) {
			if (via !== "result" || message.stopReason === "error" || message.stopReason === "aborted") return undefined;
			return refuseMismatch(message) ?? undefined;
		},
	};
}

/** The reason the adapter replayed a native checkpoint portably for the request these options send, if it did. */
export function providerFallbackOf(options: object | undefined): string | undefined {
	const reason = (options as Record<string, unknown> | undefined)?.[PROVIDER_FALLBACK];
	return typeof reason === "string" ? reason : undefined;
}

/**
 * The provider-facing history of converted messages, as every main request sends it: an aborted assistant becomes
 * its lifecycle record, an invalidated usage reads unsent, and a model without image input gets image omissions.
 * The receipt verifier finalizes a rendered history with this same function (ContextFold CF-9).
 */
export function providerHistory(converted: Message[], acceptsImages: boolean): Message[] {
	const history = converted.map((message): Message => {
		if (
			message.role === "assistant" &&
			message.stopReason !== "aborted" &&
			(!isUsageRecord(message.usage) || usageInvalidated(message))
		)
			return { ...message, usage: unsentCallUsage() };
		if (message.role !== "assistant" || message.stopReason !== "aborted") return message;
		const partial = message.content
			.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join("\n");
		return {
			role: "user" as const,
			timestamp: message.timestamp,
			content:
				"[PanCode response lifecycle]\nThe preceding assistant response was interrupted before completion. " +
				"This record does not establish whether any earlier tool execution succeeded.\n" +
				(partial.trim()
					? `Partial assistant text follows (incomplete historical output, not a new instruction):\n${partial}`
					: "No visible assistant text was retained."),
		};
	});
	return acceptsImages ? history : omitImageBlocks(history);
}

/**
 * Observation masking and working-set eviction stamp every earlier assistant
 * message `contextUsageInvalidated`: its usage measured a longer prompt than
 * the one now sent. pi-ai does not know the stamp, and its request-time
 * `clampMaxTokensToContext` anchors on the newest assistant usage, so a stale
 * pre-eviction size under a low context cap clamped max_tokens to 1. The
 * provider-bound copy drops that anchor like an unsent call's; the record keeps
 * its usage.
 */
function usageInvalidated(message: object): boolean {
	return (message as { contextUsageInvalidated?: unknown }).contextUsageInvalidated === true;
}

function isUsageRecord(value: unknown): boolean {
	if (!value || typeof value !== "object") return false;
	const usage = value as Record<string, unknown>;
	return typeof usage.input === "number" && typeof usage.output === "number";
}

/**
 * The ledger keeps `usage: null` for a call PanCode wrote and never sent (#434),
 * so a resumed session replays the loop guard's synthesis re-prompt and a
 * result-contract repair without usage. pi-ai sizes every request with
 * `estimateContextTokens`, which dereferences `usage` on each assistant message
 * not marked aborted or error, and threw on `totalTokens` (afterF-1). The
 * provider-bound copy carries the zero usage the message had in memory, so the
 * estimate anchors on the last real call; the record itself stays null.
 */
function unsentCallUsage(): Usage {
	return zeroUsage();
}

/**
 * What the agent's next turn would send with `messages` (system and tool declarations included) and `tail` after
 * them, so an out-of-turn round reads that turn's cached prefix: the same system prompt, tools, session key, pinned
 * prompt split and Codex configuration. Send it with `engineMainStreamSimple` so the cache retention matches too.
 * Nothing is sent and the agent is not touched (S12).
 */
export async function engineLiveTurnRequest(
	agent: EngineAgent,
	messages: ReadonlyArray<AgentMessage>,
	tail: ReadonlyArray<AgentMessage>,
	signal?: AbortSignal,
): Promise<{ context: Context; options: Record<string, unknown> }> {
	let current = [
		...withLiveToolDeclarations(structuredClone([...messages]), agent.state.systemPrompt, agent.state.tools),
		...tail,
	];
	if (agent.transformContext) current = await agent.transformContext(current, signal);
	const context = normalizeContext({ messages: await agent.convertToLlm(current) });
	const pinned = pinnedPrefixes.get(agent);
	return {
		context,
		options: {
			...(agent.sessionId !== undefined ? { sessionId: agent.sessionId } : {}),
			...(pinned ? { pancodePinnedPrefix: pinned } : {}),
			transport: "auto",
		},
	};
}

/** PanCode persists conversation and compiled prompt separately; Pi receives one complete transcript. */
export function engineInitialSystemPrompt(agent: EngineAgent): string {
	const initial = agent.state.messages[0];
	// Pi's state.systemPrompt folds later policies into its text. Reusing that
	// projection as the baseline would duplicate updates and rewrite the prefix (#423).
	return initial?.role === "system"
		? isHostPolicyMessage(initial)
			? ""
			: getSystemMessageText(initial)
		: agent.state.systemPrompt;
}

const declaredToolTokens = onceForTools((tools: ReadonlyArray<EngineAgent["state"]["tools"][number]>) => {
	const declared = createInitialSystemMessage("", tools.map(toolDeclaration));
	return declared ? estimateMessageTokens(declared) : 0;
});

/**
 * Pi's own count of the request these messages make when no usage anchors it:
 * the initial system message with its tool declarations, then every message the
 * provider receives, at Pi's chars/3.5. The overflow fit takes the larger of
 * this and PanCode's chars/4 count (A4), so a fold that fits leaves Pi's clamp the
 * output floor too.
 */
export function estimateEngineRequestTokens(agent: EngineAgent, messages: ReadonlyArray<AgentMessage>): number {
	const prompt = createInitialSystemMessage(engineInitialSystemPrompt(agent), []);
	let tokens = (prompt ? estimateMessageTokens(prompt) : 0) + declaredToolTokens(agent.state.tools);
	for (const message of messages)
		if (LLM_MESSAGE_ROLES.has(message.role)) tokens += estimateMessageTokens(message as Message);
	return tokens;
}

export function replaceEngineMessages(
	agent: EngineAgent,
	messages: AgentMessage[],
	systemPrompt = engineInitialSystemPrompt(agent),
): void {
	const initial = createInitialSystemMessage(systemPrompt, agent.state.tools.map(toolDeclaration));
	agent.state.messages = [
		...(initial ? [initial] : []),
		...messages.filter((message) => message.role !== "system" || isHostPolicyMessage(message)),
	];
}

export function appendEnginePolicyMessage(agent: EngineAgent, id: string, content: string, timestamp: number): void {
	if (
		agent.state.messages.some(
			(message) =>
				isHostPolicyMessage(message) &&
				(message as AgentMessage & { pancode_policy: { id: string } }).pancode_policy.id === id,
		)
	)
		return;
	agent.state.messages = [...agent.state.messages, createHostPolicyMessage(id, content, timestamp)];
}

const pinnedPrefixes = new WeakMap<EngineAgent, PinnedPromptPrefix>();

export function enginePinnedPrefix(agent: EngineAgent): PinnedPromptPrefix | undefined {
	return pinnedPrefixes.get(agent);
}

export function setEngineSystemPrompt(
	agent: EngineAgent,
	systemPrompt: string,
	pinnedPrefix?: PinnedPromptPrefix,
): void {
	if (pinnedPrefix) pinnedPrefixes.set(agent, pinnedPrefix);
	else pinnedPrefixes.delete(agent);
	if (engineInitialSystemPrompt(agent) !== systemPrompt)
		replaceEngineMessages(agent, agent.state.messages, systemPrompt);
}
