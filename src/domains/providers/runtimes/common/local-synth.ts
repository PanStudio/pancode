// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { PANCODE_MIN_CONTEXT_WINDOW, PANCODE_MIN_MAX_OUTPUT_TOKENS } from "../../../../core/context-floor.js";
import type { AnthropicMessagesCompat, Api, Model, OpenAICompletionsCompat } from "../../../../engine/types.js";

import { hintCapabilities, mergeCapabilities } from "../../capabilities.js";
import type { CapabilityFlags } from "../../types/capability-flags.js";
import type { ConnectionDescriptor } from "../../types/connection-descriptor.js";
import type { KnowledgeBaseHit } from "../../types/knowledge-base.js";
import { extractLocalModelQuirks, type LocalModelQuirks } from "../../types/local-model-quirks.js";
import type { RuntimeApiFamily } from "../../types/runtime-descriptor.js";

type LocalModelLifecycle = "user-managed" | "pancode-managed";

interface PancodeLocalModelMetadata {
	pancode?: {
		connectionId: string;
		runtimeId: string;
		/**
		 * Present only when settings set the connection's lifecycle explicitly. An
		 * explicit "user-managed" forces the residency layer to observe-only;
		 * absent means the operator made no choice and PanCode manages by default.
		 */
		lifecycle?: LocalModelLifecycle;
		modelRouter?: boolean;
		family?: string;
		quirks?: LocalModelQuirks;
		chatTemplateKwargsUnsupported?: boolean;
		lmstudio?: ConnectionDescriptor["lmstudio"];
		litellm?: ConnectionDescriptor["litellm"];
		ollama?: ConnectionDescriptor["ollama"];
		cache?: ConnectionDescriptor["cache"];
	};
}

interface LocalSynthesisInput {
	connection: ConnectionDescriptor;
	wireModelId: string;
	kb: KnowledgeBaseHit | null;
	defaultCapabilities: CapabilityFlags;
	apiFamily: RuntimeApiFamily;
	provider: string;
	baseUrlForConnection: (connectionUrl: string) => string;
}

function openAIThinkingFormat(
	caps: CapabilityFlags,
): OpenAICompletionsCompat["thinkingFormat"] | "harmony" | undefined {
	switch (caps.thinkingFormat) {
		case "qwen-chat-template":
		case "openrouter":
		case "zai":
			return caps.thinkingFormat;
		case "deepseek-r1":
			return "deepseek";
		case "harmony":
			return "harmony";
		default:
			return undefined;
	}
}

function localOpenAICompat(caps: CapabilityFlags, runtimeId: string): OpenAICompletionsCompat {
	const compat: OpenAICompletionsCompat = {
		supportsStore: false,
		supportsDeveloperRole: false,
		supportsReasoningEffort: false,
		supportsUsageInStreaming: true,
		supportsFinishReason: false,
		maxTokensField: "max_tokens",
		...(runtimeId === "vllm" ? { thinkingTokenBudgetField: "thinking_token_budget" as const } : {}),
		supportsStrictMode: false,
		// Native and generic gateway schemas do not establish hosted 24h retention.
		supportsLongCacheRetention: false,
	};
	const thinkingFormat = openAIThinkingFormat(caps);
	if (thinkingFormat) (compat as unknown as { thinkingFormat?: string }).thinkingFormat = thinkingFormat;
	return compat;
}

function localAnthropicCompat(): AnthropicMessagesCompat {
	return {
		supportsEagerToolInputStreaming: false,
		supportsLongCacheRetention: false,
	};
}

export function synthLocalModel(input: LocalSynthesisInput): Model<Api> {
	const { connection, wireModelId, kb, defaultCapabilities, apiFamily, provider } = input;
	const caps = mergeCapabilities(
		defaultCapabilities,
		hintCapabilities(kb?.entry),
		null,
		connection.capabilities ?? null,
	);
	const rawUrl = connection.url ?? "";
	const baseUrl = rawUrl.length > 0 ? input.baseUrlForConnection(rawUrl) : "";
	const pricing = connection.pricing === "free" ? undefined : connection.pricing;
	const headers = connection.auth?.headers;
	const quirks = extractLocalModelQuirks(kb?.entry.quirks);
	const model: Model<Api> & PancodeLocalModelMetadata = {
		id: wireModelId,
		name: `${wireModelId} (${connection.id})`,
		api: apiFamily,
		provider,
		baseUrl,
		reasoning: caps.reasoning,
		input: caps.vision ? ["text", "image"] : ["text"],
		cost: {
			input: pricing?.input ?? 0,
			output: pricing?.output ?? 0,
			cacheRead: pricing?.cacheRead ?? pricing?.input ?? 0,
			cacheWrite: pricing?.cacheWrite ?? 0,
		},
		contextWindow: caps.contextWindow,
		maxTokens: caps.maxTokens,
		pancode: {
			connectionId: connection.id,
			runtimeId: connection.runtime,
			...(connection.lifecycle ? { lifecycle: connection.lifecycle } : {}),
			...(connection.modelRouter === true ? { modelRouter: true } : {}),
			...(kb?.entry.family ? { family: kb.entry.family } : {}),
			...(quirks ? { quirks } : {}),
			...(connection.lmstudio ? { lmstudio: connection.lmstudio } : {}),
			...(connection.litellm ? { litellm: connection.litellm } : {}),
			...(connection.ollama ? { ollama: connection.ollama } : {}),
			...(connection.cache ? { cache: structuredClone(connection.cache) } : {}),
		},
	};
	if (headers) model.headers = headers;
	if (apiFamily === "openai-completions") {
		(model as Model<"openai-completions">).compat = localOpenAICompat(caps, connection.runtime);
	}
	if (apiFamily === "anthropic-messages") {
		(model as Model<"anthropic-messages">).compat = localAnthropicCompat();
	}
	return model;
}

function stripTrailingSlash(url: string): string {
	return url.endsWith("/") ? url.slice(0, -1) : url;
}

/**
 * Drop a redundant trailing `/v1` from a connection URL.
 *
 * Every OpenAI-compatible client documents its base URL as the `/v1` mount
 * point, so `http://host:8080/v1` is what users type and what `pancode configure`
 * accepts. PanCode's own request paths already carry `/v1`, so the two compose
 * into `/v1/v1/chat/completions` and the server answers 404. Reducing the URL
 * to the server root here makes `http://host:8080` and `http://host:8080/v1`
 * the same connection.
 *
 * A gateway mounted at a path that ends in `/v1`, such as
 * `https://gateway.example.com/openai/v1`, is unharmed: stripping the suffix
 * and appending it again is the identity on that path.
 */
function stripRedundantV1(url: string): string {
	return url.endsWith("/v1") ? url.slice(0, -"/v1".length) : url;
}

export const withV1 = (url: string): string => `${stripRedundantV1(stripTrailingSlash(url))}/v1`;
export const withAsIs = (url: string): string => stripTrailingSlash(url);

export function connectionBaseUrl(connection: ConnectionDescriptor): string | null {
	return connection.url ? stripTrailingSlash(connection.url) : null;
}

/**
 * The server root, for runtimes whose own request paths carry `/v1`.
 *
 * Their probes ask for `/health`, `/props`, and `/v1/models` relative to this
 * value, so a connection naming the `/v1` mount point has to be reduced to the root
 * or each of those lands one segment too deep. llama.cpp aliases `/v1/health`
 * and nothing else, which is why the health check passed and every other read
 * silently returned nothing.
 */
export function localOpenAICapabilities(): CapabilityFlags {
	return {
		chat: true,
		tools: true,
		toolCallFormat: "openai",
		reasoning: false,
		vision: false,
		audio: false,
		embeddings: false,
		rerank: false,
		fim: false,
		contextWindow: PANCODE_MIN_CONTEXT_WINDOW,
		maxTokens: PANCODE_MIN_MAX_OUTPUT_TOKENS,
	};
}

export function connectionRootUrl(connection: ConnectionDescriptor): string | null {
	return connection.url ? stripRedundantV1(stripTrailingSlash(connection.url)) : null;
}
