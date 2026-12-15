// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { PANCODE_MIN_CONTEXT_WINDOW, PANCODE_MIN_MAX_OUTPUT_TOKENS } from "../../../../core/context-floor.js";
import type { Api, Model } from "../../../../engine/types.js";
import { probeHttp } from "../../probe/http.js";
import type { CapabilityFlags } from "../../types/capability-flags.js";
import type { ConnectionDescriptor } from "../../types/connection-descriptor.js";
import type { KnowledgeBaseHit } from "../../types/knowledge-base.js";
import type { ProbeContext, ProbeResult, RuntimeDescriptor } from "../../types/runtime-descriptor.js";
import { connectionRootUrl, synthLocalModel, withV1 } from "../common/local-synth.js";
import {
	detectModelMismatch,
	probeLlamaCppModelStatus,
	probeLlamaCppProps,
	probeOpenAIModelCatalog,
	probeOpenAIModels,
} from "../common/probe-helpers.js";

/**
 * Default capabilities for the unified llamacpp runtime. The descriptor
 * targets llama-server's `/v1/chat/completions` surface, which every modern
 * llama-server build exposes when `--jinja` is set. Specialized surfaces
 * (anthropic-messages, embeddings, rerank, raw completion + infill) live
 * behind hidden surface-specific descriptors that ship alongside this one;
 * users select them explicitly via `pancode configure --list --all`.
 */
const defaultCapabilities: CapabilityFlags = {
	chat: true,
	tools: true,
	toolCallFormat: "openai",
	structuredOutputs: "json-schema",
	reasoning: false,
	vision: false,
	audio: false,
	embeddings: false,
	rerank: false,
	fim: false,
	contextWindow: PANCODE_MIN_CONTEXT_WINDOW,
	maxTokens: PANCODE_MIN_MAX_OUTPUT_TOKENS,
};

export function llamaCppRuntimeBase(
	defaultCapabilities: CapabilityFlags,
): Pick<
	RuntimeDescriptor,
	"kind" | "tier" | "apiFamily" | "auth" | "defaultCapabilities" | "probeModels" | "synthesizeModel"
> {
	return {
		kind: "http",
		tier: "local-native",
		apiFamily: "openai-completions",
		auth: "api-key",
		defaultCapabilities,
		async probeModels(connection: ConnectionDescriptor, ctx: ProbeContext): Promise<string[]> {
			const base = connectionRootUrl(connection);
			if (!base) return [];
			return probeOpenAIModels(base, ctx);
		},
		synthesizeModel(connection: ConnectionDescriptor, wireModelId: string, kb: KnowledgeBaseHit | null): Model<Api> {
			return synthLocalModel({
				connection,
				wireModelId,
				kb,
				defaultCapabilities,
				apiFamily: "openai-completions",
				provider: "llamacpp",
				baseUrlForConnection: withV1,
			});
		},
	};
}

export async function probeLlamaCppHealth(
	connection: ConnectionDescriptor,
	ctx: ProbeContext,
): Promise<{ ok: true; base: string; health: ProbeResult } | { ok: false; result: ProbeResult }> {
	const base = connectionRootUrl(connection);
	if (!base) return { ok: false, result: { ok: false, error: "connection has no url" } };
	const health = await probeHttp({
		url: `${base}/health`,
		timeoutMs: ctx.httpTimeoutMs,
		...(ctx.signal ? { signal: ctx.signal } : {}),
	});
	return health.ok ? { ok: true, base, health } : { ok: false, result: health };
}

export async function probeLlamaCppMetadataOnly(
	connection: ConnectionDescriptor,
	ctx: ProbeContext,
	note: string,
): Promise<ProbeResult> {
	const check = await probeLlamaCppHealth(connection, ctx);
	if (!check.ok) return check.result;
	// Inference POSTs can load a model. Even /props?model=<id> can load a
	// router worker, so ordinary discovery reads only the root metadata.
	const props = await probeLlamaCppProps(check.base, ctx);
	const result: ProbeResult = { ok: true, notes: [note] };
	if (check.health.latencyMs !== undefined) result.latencyMs = check.health.latencyMs;
	if (props.discoveredCapabilities) result.discoveredCapabilities = props.discoveredCapabilities;
	if (props.serverVersion) result.serverVersion = props.serverVersion;
	return result;
}

const llamacppRuntime: RuntimeDescriptor = {
	id: "llamacpp",
	displayName: "llama.cpp",
	...llamaCppRuntimeBase(defaultCapabilities),
	async probe(connection: ConnectionDescriptor, ctx: ProbeContext): Promise<ProbeResult> {
		const check = await probeLlamaCppHealth(connection, ctx);
		if (!check.ok) return check.result;
		const { base, health } = check;
		const status = await probeLlamaCppModelStatus(base, connection, ctx);
		// A router answers /props?model=<id> by loading that model, and with
		// --models-max 1 that evicts whatever is resident: every probe of a
		// fleet connection's default model unloaded the chat model, so the next turn
		// prefilled from zero (11,601 tokens, cache_n 0, on the round-3 resume
		// run on llama-server). The router's model list already carries the worker's
		// flags (--parallel, --ctx-size) for an unloaded model, so the worker is
		// asked only when it is resident.
		const resident = status.loadState === undefined || status.loadState === "loaded";
		const props = await probeLlamaCppProps(base, ctx, resident ? (status.modelId ?? connection.defaultModel) : undefined);
		const catalog = await probeOpenAIModelCatalog(base, ctx);
		// Propagate explicit listing provenance so a verified empty `data: []` clears stale inventory (#66).
		const result: ProbeResult = {
			ok: true,
			modelsSource: catalog.modelsSource,
			...(catalog.modelsSource === "probe" ? { models: catalog.models } : {}),
		};
		if (catalog.modelsSource === "probe" && Object.keys(catalog.modelCapabilities).length > 0) {
			result.modelCapabilities = catalog.modelCapabilities;
		}
		if (catalog.modelsSource === "probe" && Object.keys(catalog.modelStates).length > 0) {
			result.modelStates = catalog.modelStates;
		}
		if (typeof health.latencyMs === "number") result.latencyMs = health.latencyMs;
		const discoveredCapabilities = {
			...(props.discoveredCapabilities ?? {}),
			...(status.discoveredCapabilities ?? {}),
			...(props.discoveredCapabilities?.parallelSlots !== undefined
				? { parallelSlots: props.discoveredCapabilities.parallelSlots }
				: {}),
		};
		if (Object.keys(discoveredCapabilities).length > 0) {
			result.discoveredCapabilities = discoveredCapabilities;
			if (status.modelId) result.capabilityModelId = status.modelId;
		}
		if (props.serverVersion) result.serverVersion = props.serverVersion;
		const note = await detectModelMismatch(base, connection, ctx);
		const notes = [...(status.notes ?? []), ...(note ? [note] : [])];
		if (notes.length > 0) result.notes = notes;
		if (status.cacheAdvisories && status.cacheAdvisories.length > 0) result.cacheAdvisories = status.cacheAdvisories;
		return result;
	},
};

export default llamacppRuntime;
