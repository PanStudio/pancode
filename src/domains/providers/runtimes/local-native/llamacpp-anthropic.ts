// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { PANCODE_MIN_CONTEXT_WINDOW, PANCODE_MIN_MAX_OUTPUT_TOKENS } from "../../../../core/context-floor.js";
import type { Api, Model } from "../../../../engine/types.js";
import { probeHttp, probeJson } from "../../probe/http.js";
import type { CapabilityFlags } from "../../types/capability-flags.js";
import type { ConnectionDescriptor } from "../../types/connection-descriptor.js";
import type { KnowledgeBaseHit } from "../../types/knowledge-base.js";
import type { ProbeContext, ProbeResult, RuntimeDescriptor } from "../../types/runtime-descriptor.js";
import { stripTrailingSlash, synthLocalModel, withAsIs } from "../common/local-synth.js";
import { detectModelMismatch, probeLlamaCppProps } from "../common/probe-helpers.js";

const defaultCapabilities: CapabilityFlags = {
	chat: true,
	tools: true,
	toolCallFormat: "anthropic",
	reasoning: false,
	vision: false,
	audio: false,
	embeddings: false,
	rerank: false,
	fim: true,
	contextWindow: PANCODE_MIN_CONTEXT_WINDOW,
	maxTokens: PANCODE_MIN_MAX_OUTPUT_TOKENS,
};

interface OpenAIModelsResponse {
	data?: Array<{ id?: unknown }>;
}

function url(connection: ConnectionDescriptor): string | null {
	return connection.url ? stripTrailingSlash(connection.url) : null;
}

const llamacppAnthropicRuntime: RuntimeDescriptor = {
	id: "llamacpp-anthropic",
	displayName: "llama.cpp (Anthropic-compat)",
	kind: "http",
	tier: "local-native",
	apiFamily: "anthropic-messages",
	auth: "api-key",
	defaultCapabilities,
	hidden: true,
	async probe(connection: ConnectionDescriptor, ctx: ProbeContext): Promise<ProbeResult> {
		const base = url(connection);
		if (!base) return { ok: false, error: "connection has no url" };
		const healthOpts = { url: `${base}/health`, timeoutMs: ctx.httpTimeoutMs } as const;
		const health = await (ctx.signal ? probeHttp({ ...healthOpts, signal: ctx.signal }) : probeHttp(healthOpts));
		if (!health.ok) return health;
		const headOpts = {
			url: `${base}/v1/messages`,
			method: "HEAD" as const,
			timeoutMs: ctx.httpTimeoutMs,
		};
		const head = await (ctx.signal ? probeHttp({ ...headOpts, signal: ctx.signal }) : probeHttp(headOpts));
		if (!head.ok) return head;
		const props = await probeLlamaCppProps(base, ctx, connection.defaultModel);
		const enriched: ProbeResult = { ...head };
		if (props.discoveredCapabilities) enriched.discoveredCapabilities = props.discoveredCapabilities;
		if (props.serverVersion) enriched.serverVersion = props.serverVersion;
		const note = await detectModelMismatch(base, connection, ctx);
		if (note) enriched.notes = [note];
		return enriched;
	},
	async probeModels(connection: ConnectionDescriptor, ctx: ProbeContext): Promise<string[]> {
		const base = url(connection);
		if (!base) return [];
		const opts = { url: `${base}/v1/models`, timeoutMs: ctx.httpTimeoutMs } as const;
		const result = await (ctx.signal
			? probeJson<OpenAIModelsResponse>({ ...opts, signal: ctx.signal })
			: probeJson<OpenAIModelsResponse>(opts));
		if (!result.ok || !result.data?.data) return [];
		return result.data.data
			.map((row) => (typeof row?.id === "string" ? row.id : null))
			.filter((id): id is string => id !== null);
	},
	synthesizeModel(connection: ConnectionDescriptor, wireModelId: string, kb: KnowledgeBaseHit | null): Model<Api> {
		return synthLocalModel({
			connection,
			wireModelId,
			kb,
			defaultCapabilities,
			apiFamily: "anthropic-messages",
			provider: "llamacpp",
			baseUrlForConnection: withAsIs,
		});
	},
};

export default llamacppAnthropicRuntime;
