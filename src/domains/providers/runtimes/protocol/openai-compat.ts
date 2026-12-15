// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { PANCODE_MIN_CONTEXT_WINDOW, PANCODE_MIN_MAX_OUTPUT_TOKENS } from "../../../../core/context-floor.js";
import type { Api, Model } from "../../../../engine/types.js";
import { probeOpenAICompatReasoning } from "../../probe/reasoning.js";
import type { CapabilityFlags } from "../../types/capability-flags.js";
import type { ConnectionDescriptor } from "../../types/connection-descriptor.js";
import type { KnowledgeBaseHit } from "../../types/knowledge-base.js";
import type { ModelRoute } from "../../types/model-route.js";
import type {
	ProbeContext,
	ProbeResult,
	ReasoningProbeResult,
	RuntimeApiFamily,
	RuntimeAuth,
	RuntimeDescriptor,
	RuntimeTier,
} from "../../types/runtime-descriptor.js";
import { connectionBaseUrl, connectionRootUrl, synthLocalModel, withAsIs, withV1 } from "../common/local-synth.js";
import { probeOpenAIModelCatalog, probeOpenAIModels, probeUrl, probeUrlWithListing } from "../common/probe-helpers.js";

interface OpenAICompatSpec {
	id: string;
	displayName: string;
	provider: string;
	auth: RuntimeAuth;
	tier: RuntimeTier;
	defaultCapabilities: CapabilityFlags;
	healthPath?: string;
	modelsPath?: string;
	apiFamily?: RuntimeApiFamily;
	baseUrlStyle?: "v1" | "asIs";
}

interface OpenAICompatSynthesisInput {
	connection: ConnectionDescriptor;
	wireModelId: string;
	kb: KnowledgeBaseHit | null;
	defaultCapabilities: CapabilityFlags;
	apiFamily?: RuntimeApiFamily;
	provider: string;
	baseUrlForConnection?: (connectionUrl: string) => string;
	route?: Partial<ModelRoute>;
}

export function synthesizeOpenAICompatModel(input: OpenAICompatSynthesisInput): Model<Api> {
	return synthLocalModel({
		connection: input.connection,
		wireModelId: input.wireModelId,
		kb: input.kb,
		defaultCapabilities: input.defaultCapabilities,
		apiFamily: input.apiFamily ?? "openai-completions",
		provider: input.provider,
		baseUrlForConnection: input.baseUrlForConnection ?? withV1,
		...(input.route !== undefined ? { route: input.route } : {}),
	});
}

export function makeOpenAICompatRuntime(spec: OpenAICompatSpec): RuntimeDescriptor {
	const apiFamily = spec.apiFamily ?? "openai-completions";
	const asIs = spec.baseUrlStyle === "asIs";
	const baseUrlForConnection = asIs ? withAsIs : withV1;
	const healthPath = spec.healthPath ?? "/v1/models";
	const modelsPath = spec.modelsPath ?? "/v1/models";
	// The default paths carry their own `/v1`, so they are relative to the server
	// root and a connection naming the `/v1` mount point has to be reduced to it. An
	// `asIs` spec sends the URL verbatim, so it keeps whatever the user typed.
	const probeBase = asIs ? connectionBaseUrl : connectionRootUrl;
	const headers = (connection: ConnectionDescriptor, ctx: ProbeContext): Record<string, string> => ({
		...(ctx.authToken ? { Authorization: `Bearer ${ctx.authToken}` } : {}),
		...connection.auth?.headers,
	});
	return {
		id: spec.id,
		displayName: spec.displayName,
		kind: "http",
		tier: spec.tier,
		apiFamily,
		auth: spec.auth,
		defaultCapabilities: spec.defaultCapabilities,
		async probe(connection: ConnectionDescriptor, ctx: ProbeContext): Promise<ProbeResult> {
			const base = probeBase(connection);
			if (!base) return { ok: false, error: "connection has no url" };
			// When the health path is the models path, one GET is both the liveness check and the listing.
			const both =
				healthPath === modelsPath
					? await probeUrlWithListing(`${base}${healthPath}`, ctx, headers(connection, ctx))
					: undefined;
			const health = both?.health ?? (await probeUrl(`${base}${healthPath}`, ctx, "GET", headers(connection, ctx)));
			if (!health.ok) return health;
			// Reuse a usable listing; only refetch when a body arrived without a data array, never after a body timeout/abort.
			const listing =
				both && (Array.isArray(both.listing.data?.data) || both.listing.bodyAborted === true) ? both.listing : undefined;
			const catalog = await probeOpenAIModelCatalog(base, ctx, modelsPath, headers(connection, ctx), listing);
			// Carry the parser's explicit listing outcome so a verified empty `data: []` replaces stale inventory (#66).
			const result: ProbeResult = {
				...health,
				modelsSource: catalog.modelsSource,
				...(catalog.modelsSource === "probe" ? { models: catalog.models } : {}),
			};
			if (catalog.modelsSource === "probe" && Object.keys(catalog.modelStates).length > 0) {
				result.modelStates = catalog.modelStates;
			}
			if (catalog.modelsSource === "probe" && Object.keys(catalog.modelCapabilities).length > 0) {
				result.modelCapabilities = catalog.modelCapabilities;
				const selected = connection.defaultModel?.trim();
				const selectedCaps = selected ? catalog.modelCapabilities[selected] : undefined;
				if (selected && selectedCaps) {
					result.discoveredCapabilities = selectedCaps;
					result.capabilityModelId = selected;
				}
			}
			return result;
		},
		async probeModels(connection: ConnectionDescriptor, ctx: ProbeContext): Promise<string[]> {
			const base = probeBase(connection);
			if (!base) return [];
			return probeOpenAIModels(base, ctx, modelsPath, headers(connection, ctx));
		},
		async probeReasoning(
			connection: ConnectionDescriptor,
			modelId: string,
			ctx: ProbeContext,
		): Promise<ReasoningProbeResult> {
			const base = probeBase(connection);
			if (!base) return { reasoning: false, latencyMs: 0, error: "connection has no url" };
			const apiKeyEnv = connection.auth?.apiKeyEnvVar;
			const apiKey =
				ctx.authToken ?? (apiKeyEnv && ctx.credentialsPresent.has(apiKeyEnv) ? process.env[apiKeyEnv] : undefined);
			const probeOpts: Parameters<typeof probeOpenAICompatReasoning>[0] = {
				baseUrl: base,
				modelId,
				timeoutMs: Math.max(ctx.httpTimeoutMs, 8000),
			};
			if (apiKey) probeOpts.apiKey = apiKey;
			if (connection.auth?.headers) probeOpts.headers = connection.auth.headers;
			if (ctx.signal) probeOpts.signal = ctx.signal;
			return probeOpenAICompatReasoning(probeOpts);
		},
		synthesizeModel(connection: ConnectionDescriptor, wireModelId: string, kb: KnowledgeBaseHit | null): Model<Api> {
			return synthesizeOpenAICompatModel({
				connection,
				wireModelId,
				kb,
				defaultCapabilities: spec.defaultCapabilities,
				apiFamily,
				provider: spec.provider,
				baseUrlForConnection,
			});
		},
	};
}

// `tools` is on until a report says otherwise: an arbitrary server has told PanCode nothing, and
// unknown must never mean "no tools" (the model then prints raw `<tool_call>` text).
const defaultCapabilities: CapabilityFlags = {
	chat: true,
	tools: true,
	reasoning: false,
	vision: false,
	audio: false,
	embeddings: false,
	rerank: false,
	fim: false,
	contextWindow: PANCODE_MIN_CONTEXT_WINDOW,
	maxTokens: PANCODE_MIN_MAX_OUTPUT_TOKENS,
};

export default makeOpenAICompatRuntime({
	id: "openai-compat",
	displayName: "Generic OpenAI-compatible",
	provider: "openai-compat",
	auth: "api-key",
	tier: "protocol",
	defaultCapabilities,
});
