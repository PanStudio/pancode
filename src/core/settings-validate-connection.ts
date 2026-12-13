// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** One `connections[]` entry: capabilities, auth, pricing, the LM Studio and LiteLLM blocks, and the funding pools and bindings it draws on. */

import type { PancodeSettings } from "./config.js";
import { DATA_CLASSES, type DataClass, type DataDeclaration } from "./data-class.js";
import type { FundingBinding, FundingPool } from "./funding-config.js";
import {
	FUNDING_ID_PATTERN,
	FUNDING_PAYERS,
	FUNDING_PERIODS,
	FUNDING_SCHEMES,
	FUNDING_SIGNALS,
	FUNDING_STAMP_PATTERN,
	FUNDING_UNIT_PATTERN,
	isFundingCurrency,
	isFundingInstant,
	isInstitutionalPool,
} from "./funding-config.js";
import { RESERVED_ROUTE_NAMES } from "./routes.js";
import { BOOLEAN_CAPABILITY_KEYS } from "./runtime-vocabulary.js";
import {
	describe,
	expectEnum,
	expectMap,
	expectNumber,
	expectString,
	expectStringArray,
	expectStringRecord,
	fieldReader,
	type Issues,
} from "./settings-issues.js";
import { isRecord } from "./type-guards.js";

/** Copilot SDK context tiers a copilot-sdk connection may opt into; absent means `default`. */
const COPILOT_CONTEXT_TIERS = ["default", "long_context"] as const;
const TOOL_CALL_FORMATS = ["openai", "anthropic", "hermes", "llama3-json", "mistral", "qwen", "xml"] as const;
const THINKING_FORMATS = [
	"qwen-chat-template",
	"openrouter",
	"zai",
	"anthropic-extended",
	"deepseek-r1",
	"openai-codex",
	"harmony",
] as const;
const STRUCTURED_OUTPUTS = ["json-schema", "gbnf", "xgrammar", "none"] as const;
export const TOOL_GOVERNANCE = ["pancode-policy", "agent-managed", "deny-all"] as const;

type ConnectionCapabilities = NonNullable<PancodeSettings["connections"][number]["capabilities"]>;

function validateCapabilities(issues: Issues, path: string, value: unknown): ConnectionCapabilities | undefined {
	const raw = expectMap(issues, path, value, [
		"chat",
		"tools",
		"toolCallFormat",
		"reasoning",
		"thinkingFormat",
		"structuredOutputs",
		"vision",
		"audio",
		"embeddings",
		"rerank",
		"fim",
		"contextWindow",
		"maxTokens",
	]);
	if (!raw) return undefined;
	const out: ConnectionCapabilities = {};
	const read = fieldReader(issues, path, raw, out);
	read.bool(...BOOLEAN_CAPABILITY_KEYS);
	read.oneOf("toolCallFormat", TOOL_CALL_FORMATS);
	read.oneOf("thinkingFormat", THINKING_FORMATS);
	read.oneOf("structuredOutputs", STRUCTURED_OUTPUTS);
	read.int("contextWindow", { min: 0 });
	read.int("maxTokens", { min: 0 });
	return Object.keys(out).length > 0 ? out : undefined;
}

function validateAuth(
	issues: Issues,
	path: string,
	value: unknown,
): PancodeSettings["connections"][number]["auth"] | undefined {
	const raw = expectMap(issues, path, value, ["apiKeyEnvVar", "apiKeyRef", "oauthProfile", "headers"]);
	if (!raw) return undefined;
	const out: NonNullable<PancodeSettings["connections"][number]["auth"]> = {};
	fieldReader(issues, path, raw, out).str("apiKeyEnvVar", "apiKeyRef", "oauthProfile");
	if ("headers" in raw) {
		const v = expectStringRecord(issues, `${path}.headers`, raw.headers);
		if (v !== undefined && Object.keys(v).length > 0) out.headers = v;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function validatePricing(
	issues: Issues,
	path: string,
	value: unknown,
): PancodeSettings["connections"][number]["pricing"] | undefined {
	if (value === "free") return value;
	if (!isRecord(value)) {
		issues.add(path, `expected 'free' or a map, got ${describe(value)}`);
		return undefined;
	}
	issues.unknownKeys(path, value, ["input", "output", "cacheRead", "cacheWrite"]);
	const input = expectNumber(issues, `${path}.input`, value.input, { min: 0 });
	const output = expectNumber(issues, `${path}.output`, value.output, { min: 0 });
	if (input === undefined || output === undefined) return undefined;
	const out: Exclude<NonNullable<PancodeSettings["connections"][number]["pricing"]>, "free"> = { input, output };
	const read = fieldReader(issues, path, value, out);
	read.num("cacheRead", { min: 0 });
	read.num("cacheWrite", { min: 0 });
	return out;
}

function validateData(issues: Issues, path: string, value: unknown): DataDeclaration | undefined {
	const expected = `${DATA_CLASSES.map((item) => `'${item}'`).join(", ")} or a map of model id to data class`;
	if (typeof value === "string") {
		if ((DATA_CLASSES as readonly string[]).includes(value)) return value as DataClass;
		issues.add(path, `expected ${expected}, got ${describe(value)}`);
		return undefined;
	}
	if (!isRecord(value)) {
		issues.add(path, `expected ${expected}, got ${describe(value)}`);
		return undefined;
	}
	const entries = Object.entries(value);
	if (entries.length === 0) {
		issues.add(path, "expected at least one model entry");
		return undefined;
	}
	const out: Record<string, DataClass> = {};
	for (const [modelId, rawClass] of entries) {
		if (!modelId.trim() || modelId === "__proto__" || modelId === "constructor" || modelId === "prototype") {
			issues.add(`${path}.${modelId}`, "expected a nonempty model id");
			continue;
		}
		const parsed = expectEnum(issues, `${path}.${modelId}`, rawClass, DATA_CLASSES);
		if (parsed !== undefined) out[modelId] = parsed;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

type LmStudioLoadSetting = NonNullable<NonNullable<PancodeSettings["connections"][number]["lmstudio"]>["load"]>;

function validateLmStudioLoad(issues: Issues, path: string, value: unknown): LmStudioLoadSetting | undefined {
	const raw = expectMap(issues, path, value, [
		"contextLength",
		"flashAttention",
		"evalBatchSize",
		"numExperts",
		"offloadKvCacheToGpu",
		"parallel",
		"speculativeDraftMaxTokens",
	]);
	if (!raw) return undefined;
	const load: LmStudioLoadSetting = {};
	const read = fieldReader(issues, path, raw, load);
	for (const key of ["contextLength", "evalBatchSize", "numExperts", "parallel", "speculativeDraftMaxTokens"] as const)
		read.int(key, { min: 1 });
	read.bool("flashAttention", "offloadKvCacheToGpu");
	return Object.keys(load).length > 0 ? load : undefined;
}

function validateLmStudioSettings(
	issues: Issues,
	path: string,
	value: unknown,
): PancodeSettings["connections"][number]["lmstudio"] | undefined {
	const raw = expectMap(issues, path, value, ["load", "models", "request"]);
	if (!raw) return undefined;
	const out: NonNullable<PancodeSettings["connections"][number]["lmstudio"]> = {};
	fieldReader(issues, path, raw, out).custom("load", (p, v) => validateLmStudioLoad(issues, p, v));
	if ("models" in raw) {
		const rawModels = expectMap(issues, `${path}.models`, raw.models);
		if (rawModels) {
			const models: NonNullable<typeof out.models> = {};
			for (const [modelId, rawEntry] of Object.entries(rawModels)) {
				const entryPath = `${path}.models.${modelId}`;
				const entry = expectMap(issues, entryPath, rawEntry, ["load"]);
				if (!entry) continue;
				const load = "load" in entry ? validateLmStudioLoad(issues, `${entryPath}.load`, entry.load) : undefined;
				if (load !== undefined) models[modelId] = { load };
			}
			if (Object.keys(models).length > 0) out.models = models;
		}
	}
	if ("request" in raw) {
		const rawReq = expectMap(issues, `${path}.request`, raw.request, ["ttlSeconds", "draftModel", "reasoning"]);
		if (rawReq) {
			const request: NonNullable<typeof out.request> = {};
			const reqRead = fieldReader(issues, `${path}.request`, rawReq, request);
			reqRead.int("ttlSeconds", { min: 1 });
			reqRead.str("draftModel");
			reqRead.oneOf("reasoning", ["auto", "off", "on", "low", "medium", "high"] as const);
			if (Object.keys(request).length > 0) out.request = request;
		}
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function validateLiteLLMSettings(
	issues: Issues,
	path: string,
	value: unknown,
): PancodeSettings["connections"][number]["litellm"] | undefined {
	const raw = expectMap(issues, path, value, ["request"]);
	if (!raw) return undefined;
	const out: NonNullable<PancodeSettings["connections"][number]["litellm"]> = {};
	if ("request" in raw) {
		const rawReq = expectMap(issues, `${path}.request`, raw.request, [
			"tags",
			"sendSessionId",
			"timeoutSeconds",
			"streamTimeoutSeconds",
			"numRetries",
		]);
		if (rawReq) {
			const request: NonNullable<typeof out.request> = {};
			if ("tags" in rawReq) {
				const parsed = expectStringArray(issues, `${path}.request.tags`, rawReq.tags);
				if (parsed !== undefined) {
					const invalidTag = parsed.find((tag) => tag.includes(","));
					if (invalidTag) issues.add(`${path}.request.tags`, "tags may not contain commas");
					else if (parsed.length > 0) request.tags = [...new Set(parsed)];
				}
			}
			const reqRead = fieldReader(issues, `${path}.request`, rawReq, request);
			reqRead.bool("sendSessionId");
			reqRead.num("timeoutSeconds", { min: 0.001, max: 86_400 });
			reqRead.num("streamTimeoutSeconds", { min: 0.001, max: 86_400 });
			reqRead.int("numRetries", { min: 0, max: 100 });
			if (Object.keys(request).length > 0) out.request = request;
		}
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

export function fundingMap(issues: Issues, path: string, value: unknown): Record<string, unknown> | undefined {
	if (isRecord(value)) return value;
	issues.add(path, "expected a map");
	return undefined;
}

function fundingString(
	issues: Issues,
	path: string,
	value: unknown,
	accept: (text: string) => boolean,
	expected: string,
): string | undefined {
	if (typeof value === "string" && accept(value)) return value;
	issues.add(path, expected);
	return undefined;
}

export function validateFundingPool(issues: Issues, path: string, value: unknown): FundingPool | undefined {
	const raw = fundingMap(issues, path, value);
	if (!raw) return undefined;
	issues.unknownKeys(path, raw, ["scheme", "payer", "nativeUnit", "fee", "grant", "local"]);
	const scheme = expectEnum(issues, `${path}.scheme`, raw.scheme, FUNDING_SCHEMES);
	if (scheme === undefined) return undefined;
	const pool: FundingPool = { scheme };
	if ("payer" in raw) {
		const payer = expectEnum(issues, `${path}.payer`, raw.payer, FUNDING_PAYERS);
		if (payer !== undefined) pool.payer = payer;
	}
	if ("nativeUnit" in raw) {
		const nativeUnit = fundingString(
			issues,
			`${path}.nativeUnit`,
			raw.nativeUnit,
			(v) => FUNDING_UNIT_PATTERN.test(v),
			"expected a unit identifier",
		);
		if (nativeUnit !== undefined) pool.nativeUnit = nativeUnit;
	}
	if ("fee" in raw) {
		const p = `${path}.fee`;
		const fee = fundingMap(issues, p, raw.fee);
		if (fee) {
			issues.unknownKeys(p, fee, ["amount", "currency", "period"]);
			const amount = expectNumber(issues, `${p}.amount`, fee.amount, { min: 0 });
			const currency = fundingString(
				issues,
				`${p}.currency`,
				fee.currency,
				isFundingCurrency,
				"expected an ISO 4217 currency",
			);
			const period = expectEnum(issues, `${p}.period`, fee.period, FUNDING_PERIODS);
			if (amount !== undefined && currency !== undefined && period !== undefined) pool.fee = { amount, currency, period };
		}
	}
	if ("grant" in raw) {
		const p = `${path}.grant`;
		const grant = fundingMap(issues, p, raw.grant);
		if (grant) {
			issues.unknownKeys(p, grant, ["amount", "expiresAt"]);
			const expiresAt = fundingString(
				issues,
				`${p}.expiresAt`,
				grant.expiresAt,
				isFundingInstant,
				"expected an ISO UTC timestamp",
			);
			const amount = "amount" in grant ? expectNumber(issues, `${p}.amount`, grant.amount, { min: 0 }) : undefined;
			if (amount !== undefined && pool.nativeUnit === undefined)
				issues.add(`${path}.nativeUnit`, "required when a grant amount is declared");
			if (expiresAt !== undefined)
				pool.grant = { expiresAt, ...(amount !== undefined && pool.nativeUnit !== undefined ? { amount } : {}) };
		}
	}
	if ("local" in raw) {
		const p = `${path}.local`;
		const local = fundingMap(issues, p, raw.local);
		if (local) {
			issues.unknownKeys(p, local, ["activeWatts", "idleWatts", "tariff"]);
			const power: NonNullable<FundingPool["local"]> = {};
			for (const key of ["activeWatts", "idleWatts"] as const) {
				if (!(key in local)) continue;
				const watts = expectNumber(issues, `${p}.${key}`, local[key], { min: 0 });
				if (watts !== undefined) power[key] = watts;
			}
			if (power.activeWatts !== undefined && power.idleWatts !== undefined && power.activeWatts < power.idleWatts) {
				issues.add(`${p}.activeWatts`, "must be at least idleWatts");
				delete power.activeWatts;
				delete power.idleWatts;
			}
			if ("tariff" in local) {
				const tariff = fundingMap(issues, `${p}.tariff`, local.tariff);
				if (tariff) {
					issues.unknownKeys(`${p}.tariff`, tariff, ["ratePerKwh", "currency"]);
					const ratePerKwh = expectNumber(issues, `${p}.tariff.ratePerKwh`, tariff.ratePerKwh, { min: 0 });
					const currency = fundingString(
						issues,
						`${p}.tariff.currency`,
						tariff.currency,
						isFundingCurrency,
						"expected an ISO 4217 currency",
					);
					if (ratePerKwh !== undefined && currency !== undefined) power.tariff = { ratePerKwh, currency };
				}
			}
			pool.local = power;
		}
	}
	return pool;
}

function validateFundingBinding(
	issues: Issues,
	path: string,
	value: unknown,
	definitions: PancodeSettings["funding"],
): FundingBinding | undefined {
	const raw = fundingMap(issues, path, value);
	if (!raw) return undefined;
	issues.unknownKeys(path, raw, ["pool", "detection"]);
	const id = fundingString(
		issues,
		`${path}.pool`,
		raw.pool,
		(v) => FUNDING_ID_PATTERN.test(v),
		"expected a funding pool identifier",
	);
	if (id === undefined) return undefined;
	const pool = Object.hasOwn(definitions, id) ? definitions[id] : undefined;
	if (pool === undefined) {
		issues.add(`${path}.pool`, `no funding pool '${id}' is defined in user settings`);
		return undefined;
	}
	if (isInstitutionalPool(pool) && (pool.scheme !== "declared" || pool.grant === undefined)) {
		issues.add(`${path}.pool`, "an institutional binding requires a declared pool with a grant expiry");
		return undefined;
	}
	const binding: FundingBinding = { pool: id };
	if ("detection" in raw) {
		const p = `${path}.detection`;
		const detection = fundingMap(issues, p, raw.detection);
		if (detection) {
			issues.unknownKeys(p, detection, ["signal", "loginStamp", "verifiedAt"]);
			const signal = expectEnum(issues, `${p}.signal`, detection.signal, FUNDING_SIGNALS);
			const loginStamp = fundingString(
				issues,
				`${p}.loginStamp`,
				detection.loginStamp,
				(v) => FUNDING_STAMP_PATTERN.test(v),
				"expected an opaque login stamp",
			);
			const verifiedAt = fundingString(
				issues,
				`${p}.verifiedAt`,
				detection.verifiedAt,
				isFundingInstant,
				"expected an ISO UTC timestamp",
			);
			if (signal !== undefined && loginStamp !== undefined && verifiedAt !== undefined)
				binding.detection = { signal, loginStamp, verifiedAt };
		}
	}
	return binding;
}

export function validateConnection(
	issues: Issues,
	path: string,
	value: unknown,
	funding: PancodeSettings["funding"],
): PancodeSettings["connections"][number] | null {
	const raw = expectMap(issues, path, value, [
		"id",
		"runtime",
		"url",
		"auth",
		"defaultModel",
		"wireModels",
		"capabilities",
		"lifecycle",
		"modelRouter",
		"pricing",
		"data",
		"funding",
		"cache",
		"lmstudio",
		"litellm",
		"ollama",
		"maxConcurrentRequests",
		"trustedUnmediated",
		"contextTier",
	]);
	if (!raw) return null;
	const id = "id" in raw ? expectString(issues, `${path}.id`, raw.id) : undefined;
	const runtime = "runtime" in raw ? expectString(issues, `${path}.runtime`, raw.runtime) : undefined;
	if (!("id" in raw)) issues.add(`${path}.id`, "required");
	if (!("runtime" in raw)) issues.add(`${path}.runtime`, "required");
	if (id === undefined || runtime === undefined) return null;
	if (RESERVED_ROUTE_NAMES.has(id)) {
		issues.add(`${path}.id`, `'${id}' is a reserved route name and cannot name a connection`);
		return null;
	}
	const connection: PancodeSettings["connections"][number] = { id, runtime };
	const read = fieldReader(issues, path, raw, connection);
	read.str("url");
	read.custom("auth", (p, v) => validateAuth(issues, p, v));
	if ("wireModels" in raw) {
		const v = expectStringArray(issues, `${path}.wireModels`, raw.wireModels);
		if (v !== undefined && v.length > 0) connection.wireModels = v;
	}
	if ("defaultModel" in raw) read.str("defaultModel");
	else if (connection.wireModels?.[0]) connection.defaultModel = connection.wireModels[0];
	read.custom("capabilities", (p, v) => validateCapabilities(issues, p, v));
	read.oneOf("lifecycle", ["user-managed", "pancode-managed"] as const);
	read.bool("modelRouter");
	read.custom("pricing", (p, v) => validatePricing(issues, p, v));
	read.custom("data", (p, v) => validateData(issues, p, v));
	read.custom("funding", (p, v) => validateFundingBinding(issues, p, v, funding));
	if ("cache" in raw) {
		if (!isRecord(raw.cache)) issues.add(`${path}.cache`, "expected a map");
		else {
			issues.unknownKeys(`${path}.cache`, raw.cache, ["retention", "deployment", "warm"]);
			connection.cache = {};
			fieldReader(issues, `${path}.cache`, raw.cache, connection.cache).oneOf("retention", [
				"none",
				"short",
				"long",
			] as const);
			if ("deployment" in raw.cache) {
				const binding = raw.cache.deployment;
				const bindingPath = `${path}.cache.deployment`;
				if (!isRecord(binding)) issues.add(bindingPath, "expected a map");
				else {
					issues.unknownKeys(bindingPath, binding, ["backend", "controlUrl", "model", "build", "routerDeploymentId"]);
					const backend = expectEnum(issues, `${bindingPath}.backend`, binding.backend, [
						"llamacpp",
						"vllm",
						"lmstudio",
					] as const);
					for (const key of ["controlUrl", "model", "build"] as const) {
						if (key === "build" && backend === "lmstudio" && binding[key] === undefined) continue;
						if (typeof binding[key] !== "string" || !binding[key].trim())
							issues.add(`${bindingPath}.${key}`, "expected a nonempty string");
					}
					if (typeof binding.controlUrl === "string") {
						try {
							const url = new URL(binding.controlUrl);
							if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
								throw new Error("invalid URL");
						} catch {
							issues.add(`${bindingPath}.controlUrl`, "expected an HTTP(S) URL without credentials, query, or fragment");
						}
					}
					if (
						binding.routerDeploymentId !== undefined &&
						(typeof binding.routerDeploymentId !== "string" || !binding.routerDeploymentId.trim())
					)
						issues.add(`${bindingPath}.routerDeploymentId`, "expected a nonempty string");
					if (
						backend &&
						typeof binding.controlUrl === "string" &&
						typeof binding.model === "string" &&
						(typeof binding.build === "string" || backend === "lmstudio")
					) {
						connection.cache.deployment = {
							backend,
							controlUrl: binding.controlUrl,
							model: binding.model,
							...(typeof binding.build === "string" ? { build: binding.build } : {}),
							...(typeof binding.routerDeploymentId === "string" ? { routerDeploymentId: binding.routerDeploymentId } : {}),
						};
					}
				}
			}
			if ("warm" in raw.cache) {
				if (!isRecord(raw.cache.warm)) issues.add(`${path}.cache.warm`, "expected a map");
				else {
					issues.unknownKeys(`${path}.cache.warm`, raw.cache.warm, [
						"startup",
						"maxInputTokens",
						"maxDurationMs",
						"cooldownMs",
					]);
					connection.cache.warm = {};
					fieldReader(issues, `${path}.cache.warm`, raw.cache.warm, connection.cache.warm).bool("startup");
					for (const key of ["maxInputTokens", "maxDurationMs", "cooldownMs"] as const) {
						const bound = raw.cache.warm[key];
						if (bound === undefined) continue;
						if (typeof bound !== "number" || !Number.isSafeInteger(bound) || bound < 1)
							issues.add(`${path}.cache.warm.${key}`, "expected a positive safe integer");
						else connection.cache.warm[key] = bound;
					}
				}
			}
		}
	}
	read.custom("lmstudio", (p, v) => validateLmStudioSettings(issues, p, v));
	read.custom("litellm", (p, v) => validateLiteLLMSettings(issues, p, v));
	if ("ollama" in raw) {
		const rawOllama = expectMap(issues, `${path}.ollama`, raw.ollama, ["numCtx"]);
		if (rawOllama) {
			const ollama: NonNullable<PancodeSettings["connections"][number]["ollama"]> = {};
			fieldReader(issues, `${path}.ollama`, rawOllama, ollama).int("numCtx", { min: 1 });
			if (Object.keys(ollama).length > 0) connection.ollama = ollama;
		}
	}
	read.int("maxConcurrentRequests", { min: 1 });
	read.bool("trustedUnmediated");
	if ("contextTier" in raw) {
		if (runtime !== "copilot-sdk") {
			issues.add(`${path}.contextTier`, `applies only to copilot-sdk connections, not runtime ${describe(runtime)}`);
		} else {
			read.oneOf("contextTier", COPILOT_CONTEXT_TIERS);
		}
	}
	return connection;
}
