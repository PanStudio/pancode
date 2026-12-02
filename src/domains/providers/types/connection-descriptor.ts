// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { FundingBinding } from "../../../core/funding-config.js";
import type { CapabilityFlags } from "./capability-flags.js";

export interface ConnectionAuth {
	apiKeyEnvVar?: string;
	apiKeyRef?: string;
	oauthProfile?: string;
	headers?: Record<string, string>;
}

export interface ConnectionPricing {
	input: number;
	output: number;
	cacheRead?: number;
	cacheWrite?: number;
}

/** Request policy interpreted by the selected Pi API; it does not authorize cache administration or paid warming. */
export interface ConnectionCacheSettings {
	retention?: "none" | "short" | "long";
	/** Explicit read-only deployment binding; never grants administrative authority. */
	deployment?: {
		backend: "llamacpp" | "vllm" | "lmstudio";
		controlUrl: string;
		model: string;
		/** Required for build-pinned llama.cpp/vLLM deployments. */
		build?: string;
		/** Required for a model-router binding; compared with its current route inventory. */
		routerDeploymentId?: string;
	};
	/** Local warm bounds. Paid routes remain ineligible. */
	warm?: { startup?: boolean; maxInputTokens?: number; maxDurationMs?: number; cooldownMs?: number };
}

export type ConnectionLifecycle = "user-managed" | "pancode-managed";

/**
 * Load-time settings PanCode sends to LM Studio's `POST /api/v1/models/load`. Each maps
 * one-to-one onto the load body key of the same name in snake case. `parallel` and
 * `speculativeDraftMaxTokens` are absent from LM Studio's published load reference, but
 * the server validates keys strictly and applies both (measured on dynamo, 2026-09-24).
 */
export interface LmStudioLoadSettings {
	contextLength?: number;
	flashAttention?: boolean;
	evalBatchSize?: number;
	numExperts?: number;
	offloadKvCacheToGpu?: boolean;
	/** Max concurrent predictions (continuous-batching slots). */
	parallel?: number;
	/** Most tokens a speculative draft, MTP heads included, proposes per step. */
	speculativeDraftMaxTokens?: number;
}

export type LmStudioReasoningSetting = "auto" | "off" | "on" | "low" | "medium" | "high";

export interface LmStudioRequestSettings {
	ttlSeconds?: number;
	draftModel?: string;
	reasoning?: LmStudioReasoningSetting;
}

export interface LmStudioConnectionSettings {
	/** Load profile for every model PanCode loads through this connection. */
	load?: LmStudioLoadSettings;
	/** Per-model load overrides, keyed by the model id PanCode selects on this connection. */
	models?: Record<string, { load?: LmStudioLoadSettings }>;
	request?: LmStudioRequestSettings;
}

/** Per-request controls understood by a LiteLLM proxy. Values are optional so server policy remains authoritative by default. */
export interface LiteLLMRequestSettings {
	/** Extra LiteLLM request tags. PanCode always adds `pancode`. */
	tags?: string[];
	/** Forward PanCode's stable session id as `x-litellm-session-id`. Defaults to true. */
	sendSessionId?: boolean;
	/** Override the proxy/upstream request timeout through `x-litellm-timeout`. */
	timeoutSeconds?: number;
	/** Override LiteLLM's streamed-response timeout through `x-litellm-stream-timeout`. */
	streamTimeoutSeconds?: number;
	/** Override LiteLLM router retries for this request; this does not enable client-side SDK retries. */
	numRetries?: number;
}

export interface LiteLLMConnectionSettings {
	request?: LiteLLMRequestSettings;
}

/** Ollama request options PanCode sends only when the operator sets them. */
export interface OllamaConnectionSettings {
	/**
	 * Context window requested as `options.num_ctx` on every chat request, and
	 * the window PanCode plans against. Ollama reloads a model whose `num_ctx`
	 * changes, so on a server other clients share this evicts their load.
	 */
	numCtx?: number;
}

/**
 * Persisted connection specification from settings.yaml (`connections:`). It binds a
 * user-facing connection id to a RuntimeDescriptor id, connection URL/auth metadata,
 * model defaults, and capability overrides. Runtime resolution combines this
 * spec with the registry/catalog to produce a ResolvedRuntimeConnection.
 */
export interface ConnectionDescriptor {
	id: string;
	runtime: string;
	url?: string;
	auth?: ConnectionAuth;
	defaultModel?: string;
	wireModels?: string[];
	capabilities?: Partial<CapabilityFlags>;
	lifecycle?: ConnectionLifecycle;
	modelRouter?: boolean;
	pricing?: ConnectionPricing | "free";
	funding?: FundingBinding;
	cache?: ConnectionCacheSettings;
	lmstudio?: LmStudioConnectionSettings;
	litellm?: LiteLLMConnectionSettings;
	ollama?: OllamaConnectionSettings;
	/** Explicit request-slot limit for this inference endpoint. It overrides live discovery. */
	maxConcurrentRequests?: number;
	/**
	 * Operator opt-in that lets a runtime PanCode cannot mediate per call (a
	 * subprocess CLI) take write-capable worker runs. Without it such runs are
	 * refused; with it the receipt records that the runtime's own authority
	 * governed the run (operator decision Q6).
	 */
	trustedUnmediated?: boolean;
	/**
	 * Copilot SDK context tier for a copilot-sdk connection. Absent means `long_context`, which asks the runtime for
	 * the model's long-context prompt budget and its long-context prices; `default` opts out to the standard tier.
	 */
	contextTier?: CopilotContextTier;
}

export type CopilotContextTier = "default" | "long_context";

/** Per-model context windows by Copilot context tier, from the runtime's listing or model cache. */
export type CopilotModelContextWindows = Readonly<
	Record<string, Readonly<Partial<Record<CopilotContextTier, number>>>>
>;

/**
 * The tier a connection's Copilot sessions run on: `long_context` by default for a copilot-sdk connection unless
 * `contextTier: "default"` opts out.
 */
export function copilotContextTierOf(
	connection: Pick<ConnectionDescriptor, "runtime" | "contextTier"> | null | undefined,
): CopilotContextTier {
	return connection?.runtime === "copilot-sdk" && connection.contextTier !== "default" ? "long_context" : "default";
}

/**
 * Short label for surfaces (footer, /model, doctor), or null on the default tier or when the active model's listing
 * publishes no `long_context` tier. When `model` is provided, the label appears only if `model.modelId` has a listed
 * `long_context` window; when omitted, returns the connection-level tier label.
 */
export function copilotContextTierLabel(
	connection: Pick<ConnectionDescriptor, "runtime" | "contextTier"> | null | undefined,
	model?: {
		modelId?: string | null | undefined;
		modelContextWindows?: CopilotModelContextWindows | null | undefined;
	},
): string | null {
	if (copilotContextTierOf(connection) !== "long_context") return null;
	if (model === undefined) return "long context";
	if (!model.modelId) return null;
	return model.modelContextWindows?.[model.modelId]?.long_context !== undefined ? "long context" : null;
}
