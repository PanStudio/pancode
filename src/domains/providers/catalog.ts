// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { CatalogRow } from "../../core/catalog-row.js";
import type { FreeRule, PricedBy } from "../../core/telemetry/schemas.js";
import { createEngineAi, getEngineSupportedThinkingLevels } from "../../engine/ai.js";
import type { Api, KnownProvider, Model, Usage } from "../../engine/types.js";
import { hintCapabilities, mergeCapabilities } from "./capabilities.js";
import {
	type ConnectionIdentity,
	connectionCatalogRow,
	resolveConnectionCatalogModelId,
} from "./connection-catalog-rows.js";
import { acceptsImageInput } from "./image-input.js";
import { referenceTierBoundaries } from "./reference-tariff.js";
import type { CapabilityFlags, ThinkingLevel } from "./types/capability-flags.js";
import type { ConnectionDescriptor } from "./types/connection-descriptor.js";
import type { KnowledgeBaseHit } from "./types/knowledge-base.js";
import type { ModelRoute, RoutedModel } from "./types/model-route.js";
import type { RuntimeDescriptor } from "./types/runtime-descriptor.js";

const engineAi = createEngineAi();

// Inception /v1/models, 2026-10-20: Pi has no Inception catalog, so PanCode carries these rows.
// Mercury 3 list rates (USD per MTok), https://www.inceptionlabs.ai/blog/introducing-mercury-3:
// list, not the launch discount, so a cost cap never under-counts a run.
const MERCURY_3: Model<"openai-completions"> = {
	id: "mercury-3",
	name: "Inception: Mercury 3",
	api: "openai-completions",
	provider: "inception",
	baseUrl: "https://api.inceptionlabs.ai/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0.2, output: 0.7, cacheRead: 0.02, cacheWrite: 0 },
	contextWindow: 1000000,
	maxTokens: 131072,
};

const MERCURY_DECIDE: Model<"openai-completions"> = {
	...MERCURY_3,
	id: "mercury-decide",
	name: "Inception: Mercury Decide",
	cost: { input: 0.02, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 65536,
	maxTokens: 0,
};

interface PancodeCatalogRow {
	model: Model<Api>;
	capabilities?: Partial<CapabilityFlags>;
}

const PANCODE_CATALOG_ROWS = new Map<string, PancodeCatalogRow>([
	["inception/mercury-3", { model: MERCURY_3 }],
	[
		"inception/mercury-decide",
		{
			model: MERCURY_DECIDE,
			capabilities: { chat: false, tools: false, fim: false, structuredOutputs: "none", decisions: true },
		},
	],
]);

const CATALOG_PROVIDER_BY_RUNTIME_ID = new Map<string, KnownProvider>([
	["anthropic", "anthropic"],
	["anthropic-max", "anthropic"],
	["claude-code", "anthropic"],
	["claude-sdk", "anthropic"],
	["deepseek", "deepseek"],
	["google", "google"],
	["groq", "groq"],
	["mistral", "mistral"],
	["openai", "openai"],
	["openai-codex", "openai-codex"],
	["openrouter", "openrouter"],
]);

/**
 * Claude Code opens these two at 200K unless the id carries `[1m]`, whatever Anthropic's API serves:
 * https://code.claude.com/docs/en/model-config#extended-context, read 2026-12-22.
 */
const CLAUDE_CODE_RUNTIMES: ReadonlySet<string> = new Set(["claude-code", "claude-sdk"]);
const CLAUDE_CODE_200K_MODELS: ReadonlySet<string> = new Set(["claude-opus-4-6", "claude-sonnet-4-6"]);

export function catalogProviderForRuntime(runtimeId: string): KnownProvider | undefined {
	return CATALOG_PROVIDER_BY_RUNTIME_ID.get(runtimeId);
}

export function listCatalogModelsForRuntime(runtimeId: string): Model<Api>[] {
	const provider = catalogProviderForRuntime(runtimeId);
	if (!provider) return [];
	try {
		return engineAi.listModels(provider);
	} catch {
		return [];
	}
}

/** The rates a connection prices calls at and who stands behind them; `none` has no rates (#434). */
export interface EffectivePricing {
	rates: Model<Api>["cost"] | null;
	pricedBy: Exclude<PricedBy, "provider">;
	/** Set exactly when `pricedBy` is `free`: the rule that made the route free, which receipts name. */
	freeRule?: FreeRule;
}

export function calculatePricingCostUsd(
	rates:
		| (Pick<Model<Api>["cost"], "input" | "output" | "tiers"> &
				Partial<Pick<Model<Api>["cost"], "cacheRead" | "cacheWrite">>)
		| null,
	usage: Pick<Usage, "input" | "output"> & Partial<Pick<Usage, "cacheRead" | "cacheWrite" | "cacheWrite1h">>,
): number {
	if (rates === null) return 0;
	const cacheRead = usage.cacheRead ?? 0;
	const cacheWrite = usage.cacheWrite ?? 0;
	const inputTokens = usage.input + cacheRead + cacheWrite;
	let selected = rates;
	let threshold = -1;
	for (const tier of rates.tiers ?? []) {
		if (inputTokens > tier.inputTokensAbove && tier.inputTokensAbove > threshold) {
			selected = tier;
			threshold = tier.inputTokensAbove;
		}
	}
	const longWrite = usage.cacheWrite1h ?? 0;
	return (
		(usage.input * selected.input +
			usage.output * selected.output +
			cacheRead * (selected.cacheRead ?? 0) +
			(cacheWrite - longWrite) * (selected.cacheWrite ?? 0) +
			longWrite * selected.input * 2) /
		1_000_000
	);
}

/**
 * C1 / #423: tier boundaries price the whole input, including cache reads/writes.
 * Prefer Pi's tier schedule. A synthesized flat-price row falls back to the shipped reference tariff
 * (`models/economy-rates.json`), so no model id is named here (#66).
 */
export function compactionBudget(
	contextWindow: number,
	threshold: number,
	maxTokens = 400_000,
	model?: Pick<Model<Api>, "id" | "cost"> | null,
): { ceilingTokens: number; threshold: number; fractionScale: number; budgetWindow: number; triggerWindow: number } {
	const boundaries = (model?.cost?.tiers ?? [])
		.filter((tier) => tier.inputTokensAbove > 0 && tier.input > (model?.cost?.input ?? 0))
		.map((tier) => tier.inputTokensAbove);
	if (boundaries.length === 0 && model?.id) boundaries.push(...referenceTierBoundaries(model.id));
	// A 2% estimation margin stays below the price boundary; it is not a fit guarantee.
	const tierCeiling = boundaries.length > 0 ? Math.floor(Math.min(...boundaries) * 0.98) : Infinity;
	const ceilingTokens = Math.min(maxTokens, tierCeiling);
	// Working-set fractions use min(window, ceiling); the trigger keeps min(threshold × window, ceiling).
	const knownWindow = Number.isFinite(contextWindow) && contextWindow > 0;
	const fractionScale = knownWindow ? Math.min(1, ceilingTokens / contextWindow) : 1;
	return {
		ceilingTokens,
		threshold: knownWindow ? Math.min(threshold, fractionScale) : 1,
		fractionScale,
		budgetWindow: knownWindow ? contextWindow * fractionScale : ceilingTokens,
		// #423: this denominator drives reduction only, never request-fit admission.
		triggerWindow: knownWindow ? contextWindow : ceilingTokens,
	};
}

/** The runtime facts pricing reads: its id for the catalog, its tier for locality. */
type PricingRuntime = Pick<RuntimeDescriptor, "id" | "tier">;

const FREE_RATES = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const;

function hasNonZeroRate(cost: Model<Api>["cost"]): boolean {
	return [cost, ...(cost.tiers ?? [])].some((rates) =>
		[rates.input, rates.output, rates.cacheRead, rates.cacheWrite].some((rate) => (rate ?? 0) !== 0),
	);
}

/** Resolve rates and who priced them together so callers cannot price from a different source. */
export function resolveEffectivePricing(
	connection: ConnectionDescriptor,
	runtime: PricingRuntime,
	wireModelId: string,
): EffectivePricing {
	if (connection.pricing && connection.pricing !== "free") {
		const rates = {
			input: connection.pricing.input,
			output: connection.pricing.output,
			cacheRead: connection.pricing.cacheRead ?? connection.pricing.input,
			cacheWrite: connection.pricing.cacheWrite ?? 0,
		};
		return Object.values(rates).every((rate) => rate === 0)
			? { rates, pricedBy: "free", freeRule: "zero-rates" }
			: { rates, pricedBy: "connection-rates" };
	}
	if (connection.pricing === "free") return { rates: { ...FREE_RATES }, pricedBy: "free", freeRule: "declared" };
	// A runtime that is local by kind (LM Studio, llama.cpp, Ollama, vLLM, SGLang)
	// bills nothing: 109 of 142 campaign receipts read "unknown" only
	// because those connections declare no price. Proxies such as LiteLLM are protocol
	// tier and can front paid cloud models, so they stay unknown until priced.
	if (runtime.tier === "local-native") return { rates: { ...FREE_RATES }, pricedBy: "free", freeRule: "local-native" };
	// The connection's own listing (OpenRouter `/models/user` for its key) outranks both catalogs.
	const ownRow = connectionCatalogRow(connection, wireModelId);
	const catalogModel = ownRow ? undefined : getCatalogModelForRuntime(runtime.id, wireModelId, connection);
	const cost = ownRow?.cost ?? catalogModel?.cost;
	if (!cost) return { rates: null, pricedBy: "none" };
	// An all-zero catalog row is an unpriced placeholder, not a published $0 price (bt-32),
	// except an OpenRouter `:free` id, whose zero is the published price.
	if (!hasNonZeroRate(cost) && !(catalogModel?.id ?? wireModelId).endsWith(":free"))
		return { rates: null, pricedBy: "none" };
	return {
		rates: structuredClone(cost),
		pricedBy: "catalog",
	};
}

/** The catalog row with the connection's own price and limits laid over it, so a synthesized model agrees with pricing. */
function withConnectionRow(model: Model<Api> | undefined, row: CatalogRow | undefined): Model<Api> | undefined {
	if (!model || !row) return model;
	return {
		...model,
		cost: structuredClone(row.cost),
		contextWindow: row.contextWindow ?? model.contextWindow,
		maxTokens: row.maxTokens ?? model.maxTokens,
	};
}

export function getCatalogModelForRuntime(
	runtimeId: string,
	wireModelId: string,
	connection?: ConnectionIdentity,
): Model<Api> | undefined {
	const resolvedId = resolveConnectionCatalogModelId(connection, wireModelId);
	const pancodeRow = PANCODE_CATALOG_ROWS.get(`${runtimeId}/${resolvedId}`);
	if (pancodeRow) return structuredClone(pancodeRow.model);
	const provider = catalogProviderForRuntime(runtimeId);
	if (!provider) return undefined;
	try {
		if (!CLAUDE_CODE_RUNTIMES.has(runtimeId)) return engineAi.getModel(provider, resolvedId);
		// The tag may be on the id asked for or on the one its alias names; Pi lists only the plain id.
		const baseId = resolvedId.replace(/\[1m\]$/u, "");
		const model = engineAi.getModel(provider, baseId);
		const heldAt200K = CLAUDE_CODE_200K_MODELS.has(baseId) && baseId === resolvedId && !wireModelId.endsWith("[1m]");
		return model && heldAt200K ? { ...model, contextWindow: 200_000 } : model;
	} catch {
		return undefined;
	}
}

export function capabilitiesFromCatalogModel(
	defaultCapabilities: CapabilityFlags,
	model: Model<Api> | undefined,
	runtimeId?: string,
): CapabilityFlags {
	if (!model) return defaultCapabilities;
	return {
		...defaultCapabilities,
		reasoning: model.reasoning,
		vision: model.input.includes("image"),
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
		...(PANCODE_CATALOG_ROWS.get(`${runtimeId ?? model.provider}/${model.id}`)?.capabilities ?? {}),
	};
}

export function catalogThinkingLevelsForRuntime(
	runtimeId: string,
	wireModelId: string,
): ReadonlyArray<ThinkingLevel> | undefined {
	const model = getCatalogModelForRuntime(runtimeId, wireModelId);
	return model ? (getEngineSupportedThinkingLevels(model) as ThinkingLevel[]) : undefined;
}

interface CatalogBackedSynthesisInput {
	connection: ConnectionDescriptor;
	wireModelId: string;
	kb: KnowledgeBaseHit | null;
	defaultCapabilities: CapabilityFlags;
	runtimeId: string;
	provider: string;
	api: Api;
	/** Use the catalog transport and its endpoint when no explicit connection URL is configured. */
	preferCatalogTransport?: boolean;
	defaultBaseUrl: string;
	defaultHeaders?: Record<string, string>;
	/**
	 * Wire quirks the runtime knows about its own endpoint, merged over whatever
	 * the catalog entry declares. Needed where a provider is OpenAI-compatible
	 * in shape but not in vocabulary — Inception rejects the `developer` role,
	 * so without this every request carrying a system prompt is a 400.
	 */
	compat?: Model<"openai-completions">["compat"];
	/** The same for an `anthropic-messages` endpoint, merged over the catalog entry's flags. */
	anthropicCompat?: Model<"anthropic-messages">["compat"];
	/** Default request-body params for every call to this runtime; per-request keys still win. */
	samplingParams?: Record<string, unknown>;
	/**
	 * Cache retention for the session's own turn requests when neither the
	 * connection nor PANCODE_ANTHROPIC_CACHE_RETENTION names one. Workers and
	 * side calls keep the provider default (#422).
	 */
	mainThreadCacheRetention?: "long";
	/** Route facts a runtime adds to what synthesis writes, so the model is built once (#39). */
	route?: Partial<ModelRoute>;
}

export function synthesizeCatalogBackedModel(input: CatalogBackedSynthesisInput): Model<Api> {
	const ownRow = connectionCatalogRow(input.connection, input.wireModelId);
	const builtin = withConnectionRow(
		getCatalogModelForRuntime(input.runtimeId, input.wireModelId, input.connection),
		ownRow,
	);
	const catalogCaps = { ...capabilitiesFromCatalogModel(input.defaultCapabilities, builtin, input.runtimeId) };
	// A model the key may use that the bundled catalog does not know yet still takes the key's limits.
	if (!builtin && ownRow?.contextWindow !== undefined) catalogCaps.contextWindow = ownRow.contextWindow;
	if (!builtin && ownRow?.maxTokens !== undefined) catalogCaps.maxTokens = ownRow.maxTokens;
	const caps = mergeCapabilities(
		catalogCaps,
		hintCapabilities(input.kb?.entry),
		null,
		input.connection.capabilities ?? null,
	);
	const api =
		input.preferCatalogTransport && input.connection.url === undefined ? (builtin?.api ?? input.api) : input.api;
	// A catalog endpoint, compatibility flags, and effort map describe one API.
	// Explicit endpoints keep the runtime's API contract, even when a catalog
	// model has moved to another transport (for example OpenRouter Claude).
	const sameTransport = builtin?.api === api;
	const catalogFields = { ...builtin };
	if (input.preferCatalogTransport && !sameTransport) {
		delete catalogFields.compat;
		delete catalogFields.thinkingLevelMap;
	}
	const pricing = input.connection.pricing === "free" ? FREE_RATES : input.connection.pricing;
	const connectionHeaders = input.connection.auth?.headers;
	const route: ModelRoute = {
		...(input.connection.cache === undefined ? {} : { cache: structuredClone(input.connection.cache) }),
		...(input.mainThreadCacheRetention === undefined ? {} : { mainThreadCacheRetention: input.mainThreadCacheRetention }),
		...input.route,
	};
	const model: RoutedModel = {
		...catalogFields,
		id: input.wireModelId,
		name: `${input.wireModelId} (${input.connection.id})`,
		api,
		provider: input.provider,
		baseUrl:
			input.connection.url ??
			(input.preferCatalogTransport && !sameTransport ? undefined : builtin?.baseUrl) ??
			input.defaultBaseUrl,
		reasoning: caps.reasoning,
		input: acceptsImageInput({ runtimeId: input.runtimeId, vision: caps.vision })
			? builtin?.input.includes("image")
				? builtin.input
				: ["text", "image"]
			: ["text"],
		// Catalog tiers belong to the catalog rates. An explicit connection price
		// replaces that schedule, using the same defaults as resolveEffectivePricing.
		cost: pricing
			? {
					input: pricing.input,
					output: pricing.output,
					cacheRead: pricing.cacheRead ?? pricing.input,
					cacheWrite: pricing.cacheWrite ?? 0,
				}
			: structuredClone(builtin?.cost ?? ownRow?.cost ?? FREE_RATES),
		contextWindow: caps.contextWindow,
		maxTokens: caps.maxTokens,
		...(Object.keys(route).length === 0 ? {} : { pancode: route }),
	};
	const headers = { ...(input.defaultHeaders ?? {}), ...(builtin?.headers ?? {}), ...(connectionHeaders ?? {}) };
	if (Object.keys(headers).length > 0) {
		model.headers = headers;
	}
	if (input.compat && api === "openai-completions") {
		const merged = { ...(model.compat as object | undefined), ...input.compat };
		(model as Model<"openai-completions">).compat = merged;
	}
	if (input.anthropicCompat && api === "anthropic-messages") {
		const merged = { ...(model.compat as object | undefined), ...input.anthropicCompat };
		(model as Model<"anthropic-messages">).compat = merged;
	}
	if (input.samplingParams) {
		model.samplingParams = { ...input.samplingParams, ...(model.samplingParams ?? {}) };
	}
	return model;
}
