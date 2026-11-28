// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Api, Model } from "../../../../engine/types.js";

import { synthesizeCatalogBackedModel } from "../../catalog.js";
import { probeJson } from "../../probe/http.js";
import type { CapabilityFlags } from "../../types/capability-flags.js";
import type { ConnectionDescriptor } from "../../types/connection-descriptor.js";
import type { KnowledgeBaseHit } from "../../types/knowledge-base.js";
import type { ProbeContext, ProbeResult, RuntimeDescriptor } from "../../types/runtime-descriptor.js";

const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const OPENROUTER_HEADERS = {
	"HTTP-Referer": "https://github.com/PanStudio/pancode",
	"X-OpenRouter-Title": "PanCode",
	"X-OpenRouter-Categories": "cli-agent",
};

const defaultCapabilities: CapabilityFlags = {
	chat: true,
	tools: true,
	toolCallFormat: "openai",
	reasoning: false,
	thinkingFormat: "openrouter",
	vision: false,
	audio: false,
	embeddings: false,
	rerank: false,
	fim: false,
	contextWindow: 128000,
	maxTokens: 8192,
};

interface OpenRouterModelsResponse {
	data?: Array<{ id?: unknown }>;
}

function trimTrailingSlash(value: string): string {
	return value.endsWith("/") && value.length > 1 ? value.slice(0, -1) : value;
}

function connectionBaseUrl(connection: ConnectionDescriptor): string {
	return trimTrailingSlash(connection.url ?? OPENROUTER_BASE_URL);
}

function modelsUrl(connection: ConnectionDescriptor): string {
	return `${connectionBaseUrl(connection)}/models`;
}

function probeHeaders(connection: ConnectionDescriptor, ctx: ProbeContext): Record<string, string> {
	const headers: Record<string, string> = { ...OPENROUTER_HEADERS, ...(connection.auth?.headers ?? {}) };
	const envName = connection.auth?.apiKeyEnvVar ?? "OPENROUTER_API_KEY";
	const key = ctx.authToken ?? (ctx.credentialsPresent.has(envName) ? process.env[envName]?.trim() : undefined);
	if (key) headers.authorization = `Bearer ${key}`;
	return headers;
}

/**
 * `/models` is public, so it says nothing about the key. `/key` describes the
 * calling key and refuses one that is invalid or expired.
 */
async function checkKey(connection: ConnectionDescriptor, ctx: ProbeContext, headers: Record<string, string>) {
	const opts = { url: `${connectionBaseUrl(connection)}/key`, timeoutMs: ctx.httpTimeoutMs, headers } as const;
	const result = await (ctx.signal ? probeJson({ ...opts, signal: ctx.signal }) : probeJson(opts));
	if (result.ok || (result.status !== 401 && result.status !== 403)) return null;
	const out: ProbeResult = {
		ok: false,
		authFailed: true,
		failureKind: "authentication",
		error: `OpenRouter refused the API key (${result.error})`,
	};
	if (result.latencyMs !== undefined) out.latencyMs = result.latencyMs;
	return out;
}

async function fetchModels(connection: ConnectionDescriptor, ctx: ProbeContext): Promise<ProbeResult> {
	const headers = probeHeaders(connection, ctx);
	if (headers.authorization) {
		const refused = await checkKey(connection, ctx, headers);
		if (refused) return refused;
	}
	const opts = {
		url: modelsUrl(connection),
		timeoutMs: ctx.httpTimeoutMs,
		headers,
	} as const;
	const result = await (ctx.signal
		? probeJson<OpenRouterModelsResponse>({ ...opts, signal: ctx.signal })
		: probeJson<OpenRouterModelsResponse>(opts));
	if (!result.ok) return result;
	const models = (result.data?.data ?? [])
		.map((row) => (typeof row?.id === "string" ? row.id : null))
		.filter((id): id is string => id !== null);
	const out: ProbeResult = { ok: true, models };
	if (result.latencyMs !== undefined) out.latencyMs = result.latencyMs;
	const configured = connection.defaultModel?.trim();
	if (configured && models.length > 0 && !models.includes(configured)) {
		out.ok = false;
		out.error = `configured model '${configured}' was not returned by OpenRouter`;
	}
	return out;
}

const openrouterRuntime: RuntimeDescriptor = {
	id: "openrouter",
	displayName: "OpenRouter",
	kind: "http",
	tier: "cloud",
	// Runtime fallback and explicit-URL contract; dispatch uses each synthesized model.api.
	apiFamily: "openai-completions",
	auth: "api-key",
	credentialsEnvVar: "OPENROUTER_API_KEY",
	reportsCallCost: true,
	defaultCapabilities,
	probe(connection: ConnectionDescriptor, ctx: ProbeContext): Promise<ProbeResult> {
		return fetchModels(connection, ctx);
	},
	async probeModels(connection: ConnectionDescriptor, ctx: ProbeContext): Promise<string[]> {
		const result = await fetchModels(connection, ctx);
		return result.ok && result.models ? [...result.models] : [];
	},
	synthesizeModel(connection: ConnectionDescriptor, wireModelId: string, kb: KnowledgeBaseHit | null): Model<Api> {
		return synthesizeCatalogBackedModel({
			connection,
			wireModelId,
			kb,
			defaultCapabilities,
			runtimeId: "openrouter",
			api: "openai-completions",
			preferCatalogTransport: true,
			provider: "openrouter",
			defaultBaseUrl: OPENROUTER_BASE_URL,
			defaultHeaders: OPENROUTER_HEADERS,
		});
	},
};

export default openrouterRuntime;
