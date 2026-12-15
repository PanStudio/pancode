// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { PANCODE_MIN_CONTEXT_WINDOW, PANCODE_MIN_MAX_OUTPUT_TOKENS } from "../../../../core/context-floor.js";
import type { Api, Model } from "../../../../engine/types.js";
import type { CapabilityFlags } from "../../types/capability-flags.js";
import type { ConnectionDescriptor } from "../../types/connection-descriptor.js";
import type { KnowledgeBaseHit } from "../../types/knowledge-base.js";
import type {
	ProbeContext,
	ProbeResult,
	RuntimeAuth,
	RuntimeDescriptor,
	RuntimeTier,
} from "../../types/runtime-descriptor.js";
import { connectionBaseUrl, synthLocalModel, withAsIs } from "../common/local-synth.js";
import { probeOpenAIModelCatalog, probeOpenAIModels, probeUrl } from "../common/probe-helpers.js";

interface AnthropicCompatSpec {
	id: string;
	displayName: string;
	provider: string;
	auth: RuntimeAuth;
	tier: RuntimeTier;
	defaultCapabilities: CapabilityFlags;
	hidden?: boolean;
	messagesPath?: string;
	modelsPath?: string;
}

interface AnthropicCompatSynthesisInput {
	connection: ConnectionDescriptor;
	wireModelId: string;
	kb: KnowledgeBaseHit | null;
	defaultCapabilities: CapabilityFlags;
	provider: string;
	baseUrlForConnection?: (connectionUrl: string) => string;
}

function synthesizeAnthropicCompatModel(input: AnthropicCompatSynthesisInput): Model<Api> {
	return synthLocalModel({
		connection: input.connection,
		wireModelId: input.wireModelId,
		kb: input.kb,
		defaultCapabilities: input.defaultCapabilities,
		apiFamily: "anthropic-messages",
		provider: input.provider,
		baseUrlForConnection: input.baseUrlForConnection ?? withAsIs,
	});
}

export function makeAnthropicCompatRuntime(spec: AnthropicCompatSpec): RuntimeDescriptor {
	const messagesPath = spec.messagesPath ?? "/v1/messages";
	const modelsPath = spec.modelsPath ?? "/v1/models";
	const headers = (connection: ConnectionDescriptor, ctx: ProbeContext): Record<string, string> => ({
		"anthropic-version": "2023-06-01",
		...(ctx.authToken ? { "x-api-key": ctx.authToken } : {}),
		...connection.auth?.headers,
	});
	return {
		id: spec.id,
		displayName: spec.displayName,
		kind: "http",
		tier: spec.tier,
		apiFamily: "anthropic-messages",
		auth: spec.auth,
		defaultCapabilities: spec.defaultCapabilities,
		...(spec.hidden === true ? { hidden: true } : {}),
		async probe(connection: ConnectionDescriptor, ctx: ProbeContext): Promise<ProbeResult> {
			const base = connectionBaseUrl(connection);
			if (!base) return { ok: false, error: "connection has no url" };
			const reqHeaders = headers(connection, ctx);
			const health = await probeUrl(`${base}${messagesPath}`, ctx, "HEAD", reqHeaders);
			if (!health.ok) return health;
			// Fetch the catalog inside probe() so a verified empty `data: []` stays distinct from a failed or absent listing (#66).
			const catalog = await probeOpenAIModelCatalog(base, ctx, modelsPath, reqHeaders);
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
			const base = connectionBaseUrl(connection);
			if (!base) return [];
			return probeOpenAIModels(base, ctx, modelsPath, headers(connection, ctx));
		},
		synthesizeModel(connection: ConnectionDescriptor, wireModelId: string, kb: KnowledgeBaseHit | null): Model<Api> {
			return synthesizeAnthropicCompatModel({
				connection,
				wireModelId,
				kb,
				defaultCapabilities: spec.defaultCapabilities,
				provider: spec.provider,
			});
		},
	};
}

export function defaultAnthropicCompatCapabilities(): CapabilityFlags {
	return {
		chat: true,
		tools: true,
		toolCallFormat: "anthropic",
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

export default makeAnthropicCompatRuntime({
	id: "anthropic-compat",
	displayName: "Generic Anthropic-compatible",
	provider: "anthropic-compat",
	auth: "api-key",
	tier: "protocol",
	defaultCapabilities: defaultAnthropicCompatCapabilities(),
});
