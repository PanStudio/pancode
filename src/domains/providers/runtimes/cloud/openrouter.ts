// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type CatalogRow, parseCatalogRow } from "../../../../core/catalog-row.js";
import { personalizeOpenRouterModels } from "../../../../engine/ai.js";
import type { Api, Model } from "../../../../engine/types.js";

import { getCatalogModelForRuntime, synthesizeCatalogBackedModel } from "../../catalog.js";
import { probeJson } from "../../probe/http.js";
import type { CapabilityFlags } from "../../types/capability-flags.js";
import type { ConnectionDescriptor } from "../../types/connection-descriptor.js";
import type { KnowledgeBaseHit } from "../../types/knowledge-base.js";
import type { ProbeContext, ProbeResult, RuntimeDescriptor } from "../../types/runtime-descriptor.js";
import { probeWithModelListing, trimTrailingSlash } from "../common/probe-helpers.js";

const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const OPENROUTER_HEADERS = {
	"HTTP-Referer": "https://github.com/panmorphic/pancode",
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

function connectionBaseUrl(connection: ConnectionDescriptor): string {
	return trimTrailingSlash(connection.url ?? OPENROUTER_BASE_URL);
}

function modelsUrl(connection: ConnectionDescriptor): string {
	return `${connectionBaseUrl(connection)}/models`;
}

function probeKey(connection: ConnectionDescriptor, ctx: ProbeContext): string | undefined {
	const envName = connection.auth?.apiKeyEnvVar ?? "OPENROUTER_API_KEY";
	return ctx.authToken ?? (ctx.credentialsPresent.has(envName) ? process.env[envName]?.trim() : undefined);
}

function probeHeaders(connection: ConnectionDescriptor, ctx: ProbeContext): Record<string, string> {
	const headers: Record<string, string> = { ...OPENROUTER_HEADERS, ...(connection.auth?.headers ?? {}) };
	const key = probeKey(connection, ctx);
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

/** A listed id the bundled catalog does not know: a chat model with no price or limits of its own. */
function listedChatModel(connection: ConnectionDescriptor, id: string): Model<Api> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider: "openrouter",
		baseUrl: connectionBaseUrl(connection),
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 0,
		maxTokens: 0,
	};
}

type KeyCatalog = Pick<ProbeResult, "models" | "modelCapabilities" | "modelRates" | "notes">;

/**
 * The chat models this key may use, with the key's limits and prices (`GET /models/user`, through Pi). A key
 * the endpoint rejects, or an endpoint without it (a proxy), keeps the public list silently; any other failure keeps
 * it with one note.
 */
async function keyCatalog(
	connection: ConnectionDescriptor,
	ctx: ProbeContext,
	apiKey: string,
	ids: ReadonlyArray<string>,
): Promise<KeyCatalog> {
	// `personalizeOpenRouterModels` falls back to seed limits when `/models/user` omits them,
	// so zeroing seed limits ensures `modelCapabilities` and `modelRates` record only limits the
	// server actually reported (while `withConnectionRow` and catalog resolvers still apply the
	// bundled catalog base layer).
	const listed = ids.map((id) => {
		const catalog = getCatalogModelForRuntime("openrouter", id);
		return catalog ? { ...catalog, contextWindow: 0, maxTokens: 0 } : listedChatModel(connection, id);
	});
	const timeout = AbortSignal.timeout(ctx.httpTimeoutMs);
	let personalized: ReadonlyArray<Model<Api>>;
	try {
		personalized = await personalizeOpenRouterModels({
			models: listed,
			apiKey,
			baseUrl: connectionBaseUrl(connection),
			signal: ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout,
		});
	} catch (err) {
		if (ctx.signal?.aborted) return {};
		const reason = err instanceof Error ? err.message : String(err);
		return {
			notes: [`OpenRouter did not list this key's models (${reason}); showing every public model at public prices.`],
		};
	}
	if (personalized === listed) return {};
	const kept = new Set<string>();
	const modelCapabilities: Record<string, Partial<CapabilityFlags>> = {};
	const modelRates: Record<string, CatalogRow> = {};
	for (const model of personalized) {
		kept.add(model.id);
		if ((model as { type?: string }).type !== undefined && (model as { type?: string }).type !== "chat") continue;
		const limits: Partial<Pick<CapabilityFlags, "contextWindow" | "maxTokens">> = {};
		if (model.contextWindow > 0) limits.contextWindow = model.contextWindow;
		if (model.maxTokens > 0) limits.maxTokens = model.maxTokens;
		modelCapabilities[model.id] = limits;
		const row = parseCatalogRow({ cost: model.cost, ...limits });
		if (row) modelRates[model.id] = row;
	}
	return { models: ids.filter((id) => kept.has(id)), modelCapabilities, modelRates };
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
	const listed = (result.data?.data ?? [])
		.map((row) => (typeof row?.id === "string" ? row.id : null))
		.filter((id): id is string => id !== null);
	const apiKey = probeKey(connection, ctx);
	const personal = apiKey && listed.length > 0 ? await keyCatalog(connection, ctx, apiKey, listed) : {};
	const models = personal.models ?? listed;
	const out: ProbeResult = { ok: true, models, ...personal };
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
	// The key's listing carries each model's window and output limit.
	listsModelCapabilities: true,
	defaultCapabilities,
	...probeWithModelListing(fetchModels),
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
			// The anthropic runtime's main-thread 1-hour cache; it reaches only the `anthropic-messages` routes. Measured
			// on anthropic/claude-haiku-5.5, 2026-12-09: OpenRouter honors `ttl: "1h"`, reports the write as
			// `ephemeral_1h_input_tokens` and bills it at 2x input, as Anthropic does.
			mainThreadCacheRetention: "long",
		});
	},
};

export default openrouterRuntime;
