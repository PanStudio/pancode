// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * LiteLLM proxy: an OpenAI-compatible gateway that fronts a fleet.
 *
 * This is a separate runtime from `openai-compat` rather than a connection flag on
 * it, because a gateway answers two questions the generic protocol cannot.
 *
 * First, capability discovery. A gateway may publish aliases or truthful
 * physical names such as `node-b/qwen3.8-27b`. LiteLLM's `/v1/models` is the
 * plain OpenAI listing, so every row flattens to a bare id and the context
 * window, tool support, and modality of the model behind it are all erased.
 * Reached over
 * `openai-compat`, a 262k tool-calling coder is indistinguishable from a 4k
 * chat toy, and PanCode plans the session against its own assumed floor. LiteLLM
 * publishes the real numbers on `/v1/model/info` instead, which is what this
 * probe reads.
 *
 * Structured output is the one property worth stating explicitly, because
 * getting it wrong is silent. `src/core/response-schema.ts` deliberately keys
 * the schema dialect on runtime id and not on api family, since a generic
 * OpenAI-compatible gateway answers HTTP 200 to a `response_format` spelling it
 * does not implement and returns unconstrained JSON. LiteLLM earns its entry in
 * that table by measurement rather than by assumption: against a local LiteLLM
 * gateway on 2026-08-30, `{"type":"json_schema", json_schema:{...}}` was
 * grammar-enforced end to end on both a llama.cpp upstream and an LM Studio
 * upstream, `{"type":"json_object", schema:{...}}` was enforced on llama.cpp
 * and rejected HTTP 400 by LM Studio, and the same prompt with no
 * `response_format` returned plain prose. `drop_params: true` did not strip
 * either spelling. The standard `json_schema` dialect is therefore the one that
 * holds across every measured upstream, and a gateway must publish that fact
 * explicitly per route in `model_info` before PanCode relies on it.
 */

import { PANCODE_MIN_CONTEXT_WINDOW, PANCODE_MIN_MAX_OUTPUT_TOKENS } from "../../../../core/context-floor.js";
import { canonicalEndpointUrl } from "../../../../core/endpoint-key.js";
import { BOOLEAN_CAPABILITY_KEYS } from "../../../../core/runtime-vocabulary.js";
import type { Api, Model } from "../../../../engine/types.js";
import { probeJson } from "../../probe/http.js";
import {
	type CapabilityFlags,
	type OutputLimitSource,
	type RouteSamplingSpec,
	THINKING_LEVELS,
	type ThinkingLevel,
} from "../../types/capability-flags.js";
import type { ConnectionDescriptor } from "../../types/connection-descriptor.js";
import type { KnowledgeBaseHit } from "../../types/knowledge-base.js";
import type { ProbeContext, ProbeModelStatus, ProbeResult, RuntimeDescriptor } from "../../types/runtime-descriptor.js";
import {
	listLmStudioModels,
	lmStudioDeploymentFromModelInfo,
	type RoutedLmStudioDeployment,
} from "../common/lmstudio-http.js";
import { connectionRootUrl, synthLocalModel, withV1 } from "../common/local-synth.js";

const LITELLM_PROVIDER = "litellm";

/**
 * `tools` is on until a report says otherwise. A gateway that does not publish
 * `model_info`, or a first probe that failed, has told PanCode nothing, and unknown
 * must never mean "no tools": without the schemas the model prints raw
 * `<tool_call>` text instead of calling. A live `supports_function_calling:
 * false`, an operator value or a profile still turns tools off.
 */
const defaultCapabilities: CapabilityFlags = {
	chat: true,
	tools: true,
	reasoning: false,
	vision: false,
	audio: false,
	embeddings: false,
	rerank: false,
	fim: false,
	structuredOutputs: "none",
	contextWindow: PANCODE_MIN_CONTEXT_WINDOW,
	maxTokens: PANCODE_MIN_MAX_OUTPUT_TOKENS,
};

function bearerHeaders(connection: ConnectionDescriptor, ctx: ProbeContext): Record<string, string> {
	const headers: Record<string, string> = { ...(connection.auth?.headers ?? {}) };
	const envName = connection.auth?.apiKeyEnvVar;
	const fromEnv = envName && ctx.credentialsPresent.has(envName) ? process.env[envName]?.trim() : undefined;
	const token = ctx.authToken?.trim() || fromEnv;
	if (token) headers.authorization = `Bearer ${token}`;
	return headers;
}

interface LiteLLMModelInfoRow {
	model_name?: unknown;
	litellm_params?: { model?: unknown; api_base?: unknown; allowed_openai_params?: unknown };
	model_info?: Record<string, unknown>;
}

interface LiteLLMModelInfoResponse {
	data?: ReadonlyArray<LiteLLMModelInfoRow>;
}

interface LiteLLMModelsResponse {
	data?: ReadonlyArray<{ id?: unknown }>;
}

function positiveInteger(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function boolean(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

const THINKING_LEVEL_SET = new Set<string>(THINKING_LEVELS);

function normalizeThinkingLevelToken(value: unknown): ThinkingLevel | undefined {
	if (typeof value !== "string") return undefined;
	const lower = value.trim().toLowerCase();
	if (lower === "none" || lower === "off") return "off";
	if (THINKING_LEVEL_SET.has(lower)) return lower as ThinkingLevel;
	return undefined;
}

function stringList(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const items = value
		.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
		.map((entry) => entry.trim());
	return items.length > 0 ? [...new Set(items)] : undefined;
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseSamplingSpec(raw: unknown): RouteSamplingSpec | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const obj = raw as Record<string, unknown>;
	const out: RouteSamplingSpec = {};
	const temperature = finiteNumber(obj.temperature);
	if (temperature !== undefined && temperature >= 0) out.temperature = temperature;
	const topP = finiteNumber(obj.top_p ?? obj.topP);
	if (topP !== undefined && topP >= 0) out.topP = topP;
	const topK = finiteNumber(obj.top_k ?? obj.topK);
	if (topK !== undefined && topK >= 0 && Number.isInteger(topK)) out.topK = topK;
	const minP = finiteNumber(obj.min_p ?? obj.minP);
	if (minP !== undefined && minP >= 0) out.minP = minP;
	const repeatPenalty = finiteNumber(obj.repeat_penalty ?? obj.repetition_penalty ?? obj.repeatPenalty);
	if (repeatPenalty !== undefined) out.repeatPenalty = repeatPenalty;
	const presencePenalty = finiteNumber(obj.presence_penalty ?? obj.presencePenalty);
	if (presencePenalty !== undefined) out.presencePenalty = presencePenalty;
	const frequencyPenalty = finiteNumber(obj.frequency_penalty ?? obj.frequencyPenalty);
	if (frequencyPenalty !== undefined) out.frequencyPenalty = frequencyPenalty;
	return Object.keys(out).length > 0 ? out : undefined;
}

function parseOutputLimitSource(value: unknown): OutputLimitSource | undefined {
	if (typeof value !== "string") return undefined;
	const lower = value.trim().toLowerCase();
	if (lower === "shared-context-ceiling" || lower === "shared_context_ceiling") return "shared-context-ceiling";
	if (lower === "explicit" || lower === "model-limit" || lower === "server-limit") return "explicit";
	if (lower === "unknown") return "unknown";
	return undefined;
}

/**
 * Project one LiteLLM `model_info` block onto PanCode's capability flags.
 *
 * Only fields the gateway actually filled in are returned. A `model_info` that
 * declares nothing leaves the whole record empty rather than reporting zeros,
 * so the caller can tell "the gateway says this model has no vision" apart from
 * "the gateway did not say", and merge accordingly.
 */
export function capabilitiesFromLiteLLMModelInfo(
	info: Record<string, unknown>,
	litellmParams?: { allowed_openai_params?: unknown },
): Partial<CapabilityFlags> {
	const caps: Partial<CapabilityFlags> = {};
	// This is a deployment declaration, never inferred from a URL, port or alias.
	const controlRuntime = info.thinking_control_runtime ?? info.runtime;
	if (controlRuntime === "lmstudio" || controlRuntime === "lm-studio") caps.thinkingControlRuntime = "lmstudio";
	else if (controlRuntime === "llamacpp" || controlRuntime === "llama.cpp") caps.thinkingControlRuntime = "llamacpp";
	else if (controlRuntime === "flm") caps.thinkingControlRuntime = "flm";
	// max_tokens may be catalog training metadata. The gateway's route-specific
	// max_input_tokens is the serving limit PanCode can admit a request against.
	const contextWindow = positiveInteger(info.max_input_tokens);
	if (contextWindow !== undefined) caps.contextWindow = contextWindow;
	const outputLimitSource = parseOutputLimitSource(info.output_limit_source);
	if (outputLimitSource !== undefined) caps.outputLimitSource = outputLimitSource;
	// An output limit as large as the whole window (or explicitly tagged as a
	// shared-context ceiling) is not a distinct per-request output limit; the
	// model's known or default output limit then holds (PV-7).
	const maxTokens = positiveInteger(info.max_output_tokens);
	if (
		maxTokens !== undefined &&
		outputLimitSource !== "shared-context-ceiling" &&
		(contextWindow === undefined || maxTokens < contextWindow)
	) {
		caps.maxTokens = maxTokens;
	}
	const tools = boolean(info.supports_function_calling);
	if (tools !== undefined) caps.tools = tools;
	const vision = boolean(info.supports_vision);
	if (vision !== undefined) caps.vision = vision;
	const reasoning = boolean(info.supports_reasoning);
	if (reasoning !== undefined) caps.reasoning = reasoning;
	const audio = boolean(info.supports_audio_input);
	if (audio !== undefined) caps.audio = audio;
	// Optional route-declared reasoning/control metadata when a gateway publishes it.
	const rawLevels = info.supported_reasoning_efforts ?? info.reasoning_levels;
	if (Array.isArray(rawLevels)) {
		const levels = [
			...new Set(
				rawLevels.map(normalizeThinkingLevelToken).filter((level): level is ThinkingLevel => level !== undefined),
			),
		];
		if (levels.length > 0) caps.reasoningLevels = levels;
	}
	const defaultLevel = normalizeThinkingLevelToken(info.default_reasoning_effort ?? info.reasoning_default_level);
	if (defaultLevel !== undefined) caps.reasoningDefaultLevel = defaultLevel;
	const offBool = boolean(info.supports_thinking_off);
	const offRaw = info.reasoning_off_reachable;
	if (offRaw === "supported" || offRaw === "unattainable" || offRaw === "unknown") {
		caps.reasoningOffReachable = offRaw;
	} else if (offBool !== undefined) {
		caps.reasoningOffReachable = offBool ? "supported" : "unattainable";
	}
	const numericEffort = boolean(info.supports_thinking_budget ?? info.reasoning_numeric_effort);
	if (numericEffort !== undefined) caps.reasoningNumericEffort = numericEffort;
	const budgetCap = positiveInteger(info.reasoning_budget_cap ?? info.max_thinking_tokens);
	if (budgetCap !== undefined) caps.reasoningBudgetCap = budgetCap;
	const preserveThinking = boolean(info.preserve_thinking);
	if (preserveThinking !== undefined) caps.preserveThinking = preserveThinking;
	if (info.tool_call_arguments_format === "object" || info.tool_call_arguments_format === "json-string") {
		caps.toolCallArgumentsFormat = info.tool_call_arguments_format;
	}
	const allowedParams = stringList(
		litellmParams?.allowed_openai_params ?? info.allowed_openai_params ?? info.supported_openai_params,
	);
	if (allowedParams !== undefined) caps.allowedOpenAIParams = allowedParams;
	const servedDefaults = parseSamplingSpec(info.served_sampling_defaults ?? info.default_sampling);
	if (servedDefaults !== undefined) caps.servedSamplingDefaults = servedDefaults;
	if (
		info.recommended_sampling &&
		typeof info.recommended_sampling === "object" &&
		!Array.isArray(info.recommended_sampling)
	) {
		const rec = info.recommended_sampling as Record<string, unknown>;
		const thinking = parseSamplingSpec(rec.thinking);
		const instruct = parseSamplingSpec(rec.instruct ?? rec.non_thinking);
		if (thinking !== undefined || instruct !== undefined) {
			caps.recommendedSampling = {
				...(thinking !== undefined ? { thinking } : {}),
				...(instruct !== undefined ? { instruct } : {}),
			};
		}
	}
	// `mode` is LiteLLM's own surface discriminator. An embedding deployment is
	// not a chat deployment, and admitting it as one produces a run that fails
	// at the first completion rather than at selection.
	if (info.mode === "embedding") {
		caps.chat = false;
		caps.embeddings = true;
	}
	if (info.mode === "rerank") {
		caps.chat = false;
		caps.rerank = true;
	}
	if (info.mode === "chat") caps.chat = true;
	// Measured, not inferred: see the module header. An explicit false must
	// override this runtime's measured default for an upstream that cannot
	// preserve the schema contract.
	const responseSchema = boolean(info.supports_response_schema);
	if (responseSchema !== undefined) caps.structuredOutputs = responseSchema ? "json-schema" : "none";
	return caps;
}

/**
 * One alias may load-balance across heterogeneous deployments. PanCode can only
 * promise what every possible route supports: numerical limits take the
 * smallest fully-published value, booleans require unanimous publication, and
 * one explicit false defeats a true. Missing data never becomes a capability.
 */
export function aggregateLiteLLMCapabilities(rows: ReadonlyArray<Partial<CapabilityFlags>>): Partial<CapabilityFlags> {
	if (rows.length === 0) return {};
	const aggregate: Partial<CapabilityFlags> = {};
	for (const key of ["contextWindow", "maxTokens", "reasoningBudgetCap"] as const) {
		const values = rows.map((row) => row[key]);
		if (values.every((value): value is number => typeof value === "number")) {
			aggregate[key] = Math.min(...values);
		}
	}
	for (const key of BOOLEAN_CAPABILITY_KEYS) {
		const values = rows.map((row) => row[key]);
		if (values.some((value) => value === false)) aggregate[key] = false;
		else if (values.every((value) => value === true)) aggregate[key] = true;
	}
	const controlRuntime = rows[0]?.thinkingControlRuntime;
	if (controlRuntime !== undefined && rows.every((row) => row.thinkingControlRuntime === controlRuntime)) {
		aggregate.thinkingControlRuntime = controlRuntime;
	}
	const outputLimitSource = rows[0]?.outputLimitSource;
	if (outputLimitSource !== undefined && rows.every((row) => row.outputLimitSource === outputLimitSource)) {
		aggregate.outputLimitSource = outputLimitSource;
	} else if (rows.some((row) => row.outputLimitSource === "shared-context-ceiling")) {
		aggregate.outputLimitSource = "shared-context-ceiling";
	}
	const offStates = rows.map((row) => row.reasoningOffReachable).filter((v) => v !== undefined);
	if (offStates.length === rows.length && offStates.length > 0) {
		if (offStates.some((v) => v === "unattainable")) aggregate.reasoningOffReachable = "unattainable";
		else if (offStates.every((v) => v === "supported")) aggregate.reasoningOffReachable = "supported";
		else aggregate.reasoningOffReachable = "unknown";
	}
	const levelRows = rows.map((row) => row.reasoningLevels);
	if (levelRows.every((list): list is ReadonlyArray<ThinkingLevel> => Array.isArray(list) && list.length > 0)) {
		const first = levelRows[0] ?? [];
		const intersected = first.filter((level) => levelRows.every((list) => list.includes(level)));
		if (intersected.length > 0) aggregate.reasoningLevels = intersected;
	}
	const defaultLevel = rows[0]?.reasoningDefaultLevel;
	if (defaultLevel !== undefined && rows.every((row) => row.reasoningDefaultLevel === defaultLevel)) {
		aggregate.reasoningDefaultLevel = defaultLevel;
	}
	const paramRows = rows.map((row) => row.allowedOpenAIParams);
	if (paramRows.every((list): list is ReadonlyArray<string> => Array.isArray(list))) {
		const first = paramRows[0] ?? [];
		const intersected = first.filter((param) => paramRows.every((list) => list.includes(param)));
		if (intersected.length > 0) aggregate.allowedOpenAIParams = intersected;
	}
	const argFormat = rows[0]?.toolCallArgumentsFormat;
	if (argFormat !== undefined && rows.every((row) => row.toolCallArgumentsFormat === argFormat)) {
		aggregate.toolCallArgumentsFormat = argFormat;
	}
	const preserveThinking = rows.map((row) => row.preserveThinking);
	if (preserveThinking.some((v) => v === false)) aggregate.preserveThinking = false;
	else if (preserveThinking.every((v) => v === true)) aggregate.preserveThinking = true;
	const numericEffort = rows.map((row) => row.reasoningNumericEffort);
	if (numericEffort.some((v) => v === false)) aggregate.reasoningNumericEffort = false;
	else if (numericEffort.every((v) => v === true)) aggregate.reasoningNumericEffort = true;
	const structuredOutputs = rows.map((row) => row.structuredOutputs);
	if (structuredOutputs.some((value) => value === "none")) aggregate.structuredOutputs = "none";
	else if (structuredOutputs.every((value) => value === "json-schema")) aggregate.structuredOutputs = "json-schema";
	if (rows.length === 1) {
		if (rows[0]?.servedSamplingDefaults !== undefined) {
			aggregate.servedSamplingDefaults = rows[0].servedSamplingDefaults;
		}
		if (rows[0]?.recommendedSampling !== undefined) {
			aggregate.recommendedSampling = rows[0].recommendedSampling;
		}
	}
	return aggregate;
}

interface LiteLLMCatalog {
	/** Whether the authenticated inference listing returned a valid catalog. */
	listed: boolean;
	models: string[];
	modelCapabilities: Record<string, Partial<CapabilityFlags>>;
	modelStates: Record<string, ProbeModelStatus>;
	/** Physical deployment behind each alias, for display. */
	deployments: Record<string, Array<{ model: string; apiBase?: string }>>;
	/** The LM Studio server and key behind each alias the gateway declares as one lm-studio deployment. */
	lmStudio: Record<string, RoutedLmStudioDeployment>;
	/** Whether the empty catalog is specifically because the gateway rejected the key. */
	authFailed: boolean;
	notes?: string[];
}

const EMPTY_CATALOG: LiteLLMCatalog = {
	listed: false,
	models: [],
	modelCapabilities: {},
	modelStates: {},
	deployments: {},
	lmStudio: {},
	authFailed: false,
};

/** Whether a failed probe leg failed specifically on the credential, not on reachability. */
function isAuthError(leg: { ok: boolean; error?: string }): boolean {
	return !leg.ok && /^HTTP 40[13]\b/u.test(leg.error ?? "");
}

/**
 * The inference listing controls alias availability; detail only enriches exact
 * aliases. Detail access may be restricted independently of inference access.
 */
async function fetchCatalog(base: string, ctx: ProbeContext, headers: Record<string, string>): Promise<LiteLLMCatalog> {
	const options = { timeoutMs: ctx.httpTimeoutMs, headers, ...(ctx.signal ? { signal: ctx.signal } : {}) };
	const list = await probeJson<LiteLLMModelsResponse>({ ...options, url: `${base}/v1/models` });
	if (isAuthError(list)) return { ...EMPTY_CATALOG, authFailed: true };
	const listed = list.ok && Array.isArray(list.data?.data);
	const models = listed
		? [...new Set(list.data?.data?.flatMap((row) => (typeof row?.id === "string" && row.id.length > 0 ? [row.id] : [])))]
		: [];
	// An explicitly empty inference listing must not be broadened by admin metadata.
	if (listed && models.length === 0) return { ...EMPTY_CATALOG, listed: true };

	let detail = await probeJson<LiteLLMModelInfoResponse>({ ...options, url: `${base}/v1/model/info` });
	if (
		(!detail.ok && /^HTTP (404|405|501)\b/u.test(detail.error ?? "")) ||
		(detail.ok && !Array.isArray(detail.data?.data))
	) {
		detail = await probeJson<LiteLLMModelInfoResponse>({ ...options, url: `${base}/model/info` });
	}
	const catalog: LiteLLMCatalog = {
		listed,
		models,
		modelCapabilities: {},
		modelStates: {},
		deployments: {},
		lmStudio: {},
		authFailed: false,
	};
	if (!detail.ok || !Array.isArray(detail.data?.data)) {
		catalog.notes = ["Gateway detail metadata is unavailable; route capabilities are unknown."];
		return catalog;
	}
	if (!listed) {
		catalog.notes = [
			"Inference model listing is unavailable; aliases come from gateway detail metadata and availability is unverified.",
		];
	}
	const available = new Set(models);
	const capabilityRows: Record<string, Array<Partial<CapabilityFlags>>> = {};
	for (const row of detail.data.data) {
		if (typeof row?.model_name !== "string" || row.model_name.length === 0) continue;
		const alias = row.model_name;
		if (listed && !available.has(alias)) continue;
		if (catalog.deployments[alias] === undefined) {
			if (!listed) catalog.models.push(alias);
			catalog.deployments[alias] = [];
			capabilityRows[alias] = [];
		}
		capabilityRows[alias]?.push(
			row.model_info ? capabilitiesFromLiteLLMModelInfo(row.model_info, row.litellm_params) : {},
		);
		const upstream = row.litellm_params?.model;
		const apiBase = row.litellm_params?.api_base;
		catalog.deployments[alias]?.push({
			model: typeof upstream === "string" ? upstream : alias,
			...(typeof apiBase === "string" ? { apiBase } : {}),
		});
	}
	for (const alias of catalog.models) {
		const caps = aggregateLiteLLMCapabilities(capabilityRows[alias] ?? []);
		if (Object.keys(caps).length > 0) catalog.modelCapabilities[alias] = caps;
		const lmStudio = lmStudioDeploymentFromModelInfo(detail.data, alias);
		if (lmStudio) catalog.lmStudio[alias] = lmStudio;
	}
	return catalog;
}

/**
 * Residency and per-model parallelism of each lm-studio alias, read from its
 * declared upstream: once per server, bounded by the probe's timeout and
 * signal, never with the gateway's credential. State, load config and parallel
 * slot count only; a loaded window would re-rank the route's window. An
 * upstream that does not answer leaves its aliases without a state.
 */
async function upstreamModelStates(
	connection: ConnectionDescriptor,
	routes: Readonly<Record<string, RoutedLmStudioDeployment>>,
	ctx: ProbeContext,
): Promise<{ states: Record<string, ProbeModelStatus>; parallelSlots: Record<string, number> }> {
	const servers = [...new Set(Object.values(routes).map((route) => route.controlUrl))];
	const upstreamCtx: ProbeContext = {
		credentialsPresent: new Set(),
		httpTimeoutMs: ctx.httpTimeoutMs,
		...(ctx.signal ? { signal: ctx.signal } : {}),
	};
	const listings = new Map(
		await Promise.all(
			servers.map(
				async (url) =>
					[
						url,
						await listLmStudioModels({ id: `${connection.id}@${url}`, runtime: "lmstudio", url }, upstreamCtx).catch(
							() => null,
						),
					] as const,
			),
		),
	);
	const states: Record<string, ProbeModelStatus> = {};
	const parallelSlots: Record<string, number> = {};
	for (const [alias, route] of Object.entries(routes)) {
		const listing = listings.get(route.controlUrl);
		if (!listing?.ok) continue;
		const model = listing.models.find(
			(entry) => entry.key === route.modelKey || entry.loadedInstances.some((instance) => instance.id === route.modelKey),
		);
		const instance = model?.loadedInstances.find((entry) => entry.id === route.modelKey) ?? model?.loadedInstances[0];
		if (instance) {
			const parallel = instance.config.parallel;
			if (typeof parallel === "number" && Number.isInteger(parallel) && parallel > 0) {
				parallelSlots[alias] = parallel;
			}
			states[alias] = {
				state: "loaded",
				detail: `loaded on ${route.controlUrl}`,
				loadConfig: instance.config,
			};
		} else {
			states[alias] = { state: "unloaded", detail: `not loaded on ${route.controlUrl}` };
		}
	}
	return { states, parallelSlots };
}

const litellmRuntime: RuntimeDescriptor = {
	id: "litellm",
	displayName: "LiteLLM gateway",
	kind: "http",
	tier: "protocol",
	apiFamily: "openai-completions",
	auth: "api-key",
	defaultCapabilities,

	async probe(connection: ConnectionDescriptor, ctx: ProbeContext): Promise<ProbeResult> {
		const base = connectionRootUrl(connection);
		if (!base) return { ok: false, error: "connection has no url" };
		const headers = bearerHeaders(connection, ctx);

		// Liveness is supplementary: a reverse proxy may restrict this public
		// endpoint while the authenticated inference listing remains usable.
		const liveOpts = { url: `${base}/health/liveliness`, timeoutMs: ctx.httpTimeoutMs } as const;
		const live = await (ctx.signal
			? probeJson<unknown>({ ...liveOpts, signal: ctx.signal })
			: probeJson<unknown>(liveOpts));

		const catalog = await fetchCatalog(base, ctx, headers);
		if (!catalog.listed || catalog.models.length === 0) {
			const result: ProbeResult = {
				ok: false,
				error: catalog.authFailed
					? "gateway rejected model-list access"
					: "gateway inference model catalog is unavailable or empty",
				failureKind: catalog.authFailed
					? "authentication"
					: live.ok || catalog.listed || catalog.models.length > 0
						? "catalog-unavailable"
						: "generic",
				...(catalog.models.length > 0 ? { models: catalog.models } : {}),
				...(catalog.notes ? { notes: catalog.notes } : {}),
			};
			if (catalog.authFailed) result.authFailed = true;
			if (live.latencyMs !== undefined) result.latencyMs = live.latencyMs;
			return result;
		}

		const result: ProbeResult = { ok: true, models: catalog.models };
		if (live.latencyMs !== undefined) result.latencyMs = live.latencyMs;
		const upstream = await upstreamModelStates(connection, catalog.lmStudio, ctx);
		if (Object.keys(upstream.states).length > 0) result.modelStates = upstream.states;
		for (const [alias, slots] of Object.entries(upstream.parallelSlots)) {
			catalog.modelCapabilities[alias] = { ...(catalog.modelCapabilities[alias] ?? {}), parallelSlots: slots };
		}
		const modelEndpoints: Record<string, string> = {};
		for (const [alias, deployments] of Object.entries(catalog.deployments)) {
			const bases = [
				...new Set(
					deployments
						.map((deployment) => (deployment.apiBase ? canonicalEndpointUrl(deployment.apiBase) : null))
						.filter((endpoint): endpoint is string => endpoint !== null),
				),
			];
			if (bases.length === 1 && bases[0] !== undefined) modelEndpoints[alias] = bases[0];
		}
		if (Object.keys(modelEndpoints).length > 0) result.modelEndpoints = modelEndpoints;
		if (Object.keys(catalog.modelCapabilities).length > 0) {
			result.modelCapabilities = catalog.modelCapabilities;
			const selected = connection.defaultModel?.trim();
			const selectedCaps = selected ? catalog.modelCapabilities[selected] : undefined;
			if (selected && selectedCaps) {
				// Per-model upstream parallelism never sets a router-wide connection limit.
				const { parallelSlots: _modelSlots, ...connectionCaps } = selectedCaps;
				if (Object.keys(connectionCaps).length > 0) {
					result.discoveredCapabilities = connectionCaps;
					result.capabilityModelId = selected;
				}
			}
		}
		const notes: string[] = [...(catalog.notes ?? [])];
		if (!live.ok) notes.push("Unauthenticated liveness check failed; authenticated model listing succeeded.");
		const configured = connection.defaultModel?.trim();
		if (configured && !catalog.models.includes(configured)) {
			notes.push(`configured model '${configured}' is not in the gateway catalog`);
		}
		// A node/model catalog already names placement. Summarize those one-to-one
		// routes instead of flooding connection diagnostics with dozens of tautologies;
		// retain the explicit mapping for genuine aliases and multi-deployments.
		const routeEntries = Object.entries(catalog.deployments);
		const physical = routeEntries.filter(([alias, deployments]) => {
			const slash = alias.indexOf("/");
			if (slash <= 0 || deployments.length !== 1) return false;
			const upstream = deployments[0]?.model.replace(/^openai\//u, "");
			return upstream === alias.slice(slash + 1);
		});
		if (physical.length > 0) notes.push(`physical routes: ${physical.length} node/model names map one-to-one`);
		const routed = routeEntries
			.filter(([alias]) => !physical.some(([physicalAlias]) => physicalAlias === alias))
			.map(([alias, deployments]) => {
				const models = [...new Set(deployments.map((deployment) => deployment.model))];
				return `${alias}=${models.join("|")}`;
			})
			.sort();
		if (routed.length > 0) notes.push(`routes: ${routed.join(", ")}`);
		if (notes.length > 0) result.notes = notes;
		return result;
	},

	async probeModels(connection: ConnectionDescriptor, ctx: ProbeContext): Promise<string[]> {
		const base = connectionRootUrl(connection);
		if (!base) return [];
		const catalog = await fetchCatalog(base, ctx, bearerHeaders(connection, ctx));
		// This string-array surface cannot distinguish hints from live IDs.
		return catalog.listed ? catalog.models : [];
	},

	synthesizeModel(connection: ConnectionDescriptor, wireModelId: string, kb: KnowledgeBaseHit | null): Model<Api> {
		return synthLocalModel({
			// A LiteLLM connection is a model router whether or not settings said so. The
			// residency layer reads this to stay observe-only: the models behind an
			// alias are the proxy's to load and evict, and a PanCode stream that tried
			// to manage them would be issuing load commands to a host that does not
			// take them. The one exception is an operator's `lmstudio.load` profile:
			// PanCode then loads on the LM Studio server the gateway declares for the
			// route (engine/apis/lmstudio.ts), never on the gateway itself.
			connection: { ...connection, modelRouter: true },
			wireModelId,
			kb,
			defaultCapabilities,
			apiFamily: "openai-completions",
			provider: LITELLM_PROVIDER,
			baseUrlForConnection: withV1,
		});
	},
};

export default litellmRuntime;
