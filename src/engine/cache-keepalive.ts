// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Hosted prompt-cache keepalive: which requests can be replayed to refresh their cache entry, how long that entry
 * lives, what a refresh costs against the miss it prevents, and the replay itself (#423). Scheduling and admission
 * belong to the caller (`src/session-control/turn-keepalive.ts`).
 */

import {
	type Api,
	type Context,
	getCacheWarmingDelayMs,
	getPromptCacheTtlMs,
	isCacheWarmingReplayable,
	type Model,
	type SimpleStreamOptions,
	type Usage,
} from "@earendil-works/pi-ai";
import { calculateEngineCost } from "./ai.js";
import { engineMainStreamSimple } from "./api-registry.js";
import { type CopilotListingBilling, cachedCopilotModelBilling } from "./copilot/client.js";
import { replayCopilotCacheKeepalive } from "./copilot/stream/keepalive.js";
import { copilotContextTierFor } from "./copilot/stream/open.js";
import type { CopilotStepBilling } from "./copilot/stream/step.js";
import { effectiveCacheRetention } from "./provider-diagnostics.js";
import { zeroUsage } from "./types.js";

/** A main-turn request exactly as the turn sent it, which a keepalive replays to refresh its cache entry. */
export interface CacheKeepaliveRequest {
	model: Model<Api>;
	context: Context;
	options: SimpleStreamOptions | undefined;
}

export type CacheKeepaliveRefusal = "retention-none" | "lifetime-unknown" | "output-uncapped" | "budget-thinking";

type CacheKeepaliveRoute =
	| { ok: true; ttlMs: number; delayMs: number; outputTokens: number }
	| { ok: false; reason: CacheKeepaliveRefusal };

/** The parts of a provider reply the keepalive reads; an assistant message satisfies it. */
export interface CacheKeepaliveReply {
	stopReason: string;
	errorMessage?: string;
	usage: Usage;
	/** Seat units a copilot-sdk refresh reported; present when the route bills in nAIU. */
	copilotBilling?: CopilotStepBilling;
	/** Set when Copilot keepalive failed closed and disabled itself for the rest of this session. */
	copilotKeepaliveDisabled?: boolean;
}

/**
 * OpenAI documents that a cached prefix stays active for 5 to 10 minutes of inactivity, and for 24 hours under
 * extended retention. Pi 1.8's catalog declares no lifetime (`promptCache`) for OpenAI or Codex models, so Pi's
 * `getPromptCacheTtlMs` has none for them and the keepalive assumes the floor.
 */
const OPENAI_IN_MEMORY_CACHE_MS = 300_000;
const OPENAI_EXTENDED_CACHE_MS = 24 * 60 * 60_000;
/** Pi's Responses adapter asks a route in explicit prompt-cache mode for `prompt_cache: { ttl: "30m" }` under long retention. */
const OPENAI_EXPLICIT_LONG_CACHE_MS = 30 * 60_000;
/** Pi raises a smaller Responses output cap to 16, the API's minimum. */
const OPENAI_RESPONSES_MIN_OUTPUT_TOKENS = 16;
/** Measured on copilot/claude-haiku-5.5 (default tier), 2026-12-03: HOT at 280 s, COLD at 315 s, matching runtime `cacheExpiresAt`. */
const COPILOT_CACHE_MS = 300_000;

/** A USD refresh is worth sending only when it is expected to save at least this much. */
const CACHE_KEEPALIVE_MIN_SAVINGS_USD = 0.05;
/** A Copilot refresh is worth sending only when it is expected to save at least 1.25 AI credits (~$0.05 at $0.04/credit). */
const CACHE_KEEPALIVE_MIN_SAVINGS_NANO_AIU = 1_250_000_000;

function route(ttlMs: number | undefined, outputTokens: number): CacheKeepaliveRoute {
	const delayMs = ttlMs === undefined ? undefined : getCacheWarmingDelayMs(ttlMs);
	return ttlMs === undefined || delayMs === undefined
		? { ok: false, reason: "lifetime-unknown" }
		: { ok: true, ttlMs, delayMs, outputTokens };
}

/** The lifetime of a cached prefix on this route under `retention`, in milliseconds, or undefined when none is known. */
function lifetimeMs(model: Model<Api>, retention: "short" | "long"): number | undefined {
	const declared = getPromptCacheTtlMs(model, { cacheRetention: retention });
	switch (model.api) {
		case "openai-responses": {
			if (declared !== undefined) return declared;
			// The lifetime Pi's adapter asks for on the wire: 24 hours, or 30 minutes in explicit prompt-cache mode.
			const compat = (model as Model<"openai-responses">).compat;
			if (retention !== "long" || compat?.supportsLongCacheRetention === false) return OPENAI_IN_MEMORY_CACHE_MS;
			return compat?.supportsExplicitPromptCacheMode === true ? OPENAI_EXPLICIT_LONG_CACHE_MS : OPENAI_EXTENDED_CACHE_MS;
		}
		case "openai-codex-responses":
			// Measured on gpt-6-luna, 2026-10-30 (#423): the backend rejects prompt_cache_retention ("Unsupported
			// parameter"), so Codex has no retention path and declares no lifetime; OpenAI's documented floor holds.
			return OPENAI_IN_MEMORY_CACHE_MS;
		case "copilot-sdk":
			return COPILOT_CACHE_MS;
		default:
			return declared;
	}
}

/**
 * How long a cached prefix lives on `model`'s route for a main-turn request with `options`, in milliseconds.
 * Undefined when caching is off for the request or the route declares no lifetime. The keepalive and the per-call
 * cache telemetry read the same answer, so idle expiry is judged against the lifetime a refresh would have kept (#423).
 */
export function cacheLifetimeMs(model: Model<Api>, options: SimpleStreamOptions | undefined): number | undefined {
	const retention = effectiveCacheRetention(model, options, "main") ?? "short";
	return retention === "none" ? undefined : lifetimeMs(model, retention);
}

/** Whether a keepalive can replay `request` with a bounded output, and how long its cache entry lives. */
export function cacheKeepaliveRoute(request: CacheKeepaliveRequest): CacheKeepaliveRoute {
	const { model, options } = request;
	const retention = effectiveCacheRetention(model, options, "main") ?? "short";
	if (retention === "none") return { ok: false, reason: "retention-none" };
	const lifetime = lifetimeMs(model, retention);
	switch (model.api) {
		case "anthropic-messages":
			// Budget thinking needs max_tokens above its budget, so a one-token replay is rejected; adaptive has none.
			if (!isCacheWarmingReplayable(model, options)) return { ok: false, reason: "budget-thinking" };
			return route(lifetime, 1);
		case "openai-responses":
		case "openai-codex-responses":
			// Both send the replay's maxTokens as max_output_tokens unless the model's compat turns the field off. Codex
			// accepts it (the 16-token-capped request's unmodified follow-up read 1280 of its 1408 prompt tokens from
			// cache, 2026-10-30).
			if ((model as Model<"openai-responses">).compat?.supportsMaxOutputTokens === false)
				return { ok: false, reason: "output-uncapped" };
			return route(lifetime, OPENAI_RESPONSES_MIN_OUTPUT_TOKENS);
		case "copilot-sdk":
			// Copilot clone-and-resume replays drop reasoning on Gemini and reject a 1-token cap beside
			// reasoning effort on Claude; lifetimeMs still reports the 5-minute TTL for idle telemetry.
			return { ok: false, reason: "output-uncapped" };
		default:
			return route(lifetime, 1);
	}
}

type CacheKeepaliveUnit = "usd" | "nano-aiu";

export interface CacheKeepaliveEconomics {
	/** The route's billing unit for `warm`, `miss`, `spent`, and `expectedSavings`. */
	unit: CacheKeepaliveUnit;
	/** A cache read of the prompt plus the capped output. */
	warm: number;
	/** What the next request pays extra when the entry has expired. */
	miss: number;
	/** What earlier refreshes for the same awaited request already cost. */
	spent: number;
	expectedSavings: number;
	/** False when the prompt size or the route's prices are unknown. */
	available: boolean;
}

/** Minimum expected savings required to send a refresh in `unit`. */
export function cacheKeepaliveMinSavings(unit: CacheKeepaliveUnit): number {
	return unit === "nano-aiu" ? CACHE_KEEPALIVE_MIN_SAVINGS_NANO_AIU : CACHE_KEEPALIVE_MIN_SAVINGS_USD;
}

function priced(
	model: Model<Api>,
	tokens: Partial<Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite">>,
): number {
	return calculateEngineCost(model, { ...zeroUsage(), ...tokens }).total;
}

function copilotDiscountFactor(billing: CopilotListingBilling): number {
	const nowMs = Date.now();
	const discount = (percent: number | undefined) =>
		percent === undefined || percent <= 0 ? 1 : Math.max(0, 1 - Math.min(percent, 100) / 100);
	const base = discount(billing.discountPercent);
	const promo = billing.promo;
	let promoFactor = 1;
	if (promo?.discountPercent !== undefined && !(promo.discountPercent <= 0)) {
		const ends = promo.endsAt === undefined ? undefined : Date.parse(promo.endsAt);
		if (ends === undefined || (Number.isFinite(ends) && ends > nowMs)) promoFactor = discount(promo.discountPercent);
	}
	return base * promoFactor;
}

type CopilotBillingTierResult =
	| { kind: "ok"; billing: CopilotListingBilling; tier: NonNullable<CopilotListingBilling["tokenPrices"]> }
	| { kind: "missing" }
	| { kind: "indeterminate" };

/** Resolve the active Copilot listing billing tier, distinguishing an absent listing from an indeterminate long-context cutoff. */
export function copilotBillingTier(model: Model<Api>, promptTokens: number): CopilotBillingTierResult {
	const billing =
		(model as Model<Api> & { copilotListingBilling?: CopilotListingBilling }).copilotListingBilling ??
		cachedCopilotModelBilling(model.id);
	const prices = billing?.tokenPrices;
	if (!billing || !prices) return { kind: "missing" };
	// Live billing (2026-12-03, claude-haiku-5.5): prompts within default `maxPromptTokens` bill at the default tier
	// even on a `long_context` connection; `longContext` rates apply only above that cutoff.
	const longTier = prices.longContext;
	let tier = prices;
	if (copilotContextTierFor(model) === "long_context" && longTier !== undefined) {
		const cutoff = prices.maxPromptTokens;
		if (typeof cutoff !== "number" || !Number.isFinite(cutoff) || cutoff <= 0) return { kind: "indeterminate" };
		if (!(promptTokens <= cutoff)) tier = longTier;
	}
	return { kind: "ok", billing, tier };
}

function copilotNanoAiuRates(
	model: Model<Api>,
	promptTokens: number,
): { input: number; output: number; cacheRead: number; cacheWrite: number } | null {
	const resolved = copilotBillingTier(model, promptTokens);
	if (resolved.kind !== "ok") return null;
	const { billing, tier } = resolved;
	const batch = billing.tokenPrices?.batchSize;
	const unit = billing.priceUnit;
	if (
		(unit !== "ai_credits" && unit !== "nano_aiu") ||
		typeof batch !== "number" ||
		!Number.isFinite(batch) ||
		batch <= 0
	)
		return null;
	const factor = ((unit === "nano_aiu" ? 1 : 1e9) * copilotDiscountFactor(billing)) / batch;
	const rate = (price: number | undefined): number | null =>
		price !== undefined && Number.isFinite(price) && price >= 0 ? price * factor : null;
	const input = rate(tier.inputPrice);
	const output = rate(tier.outputPrice);
	const cacheRead = rate(tier.cacheReadPrice);
	const cacheWrite = tier.cacheWritePrice === undefined ? 0 : rate(tier.cacheWritePrice);
	if (input === null || output === null || cacheRead === null || cacheWrite === null) return null;
	return { input, output, cacheRead, cacheWrite };
}

/**
 * Price one refresh against the miss it prevents in the route's billed unit (`usd` or `nano-aiu`). The caller
 * supplies the chance that a real request arrives after the entry would have expired; a turn waiting on its own tools
 * will send one. That request can avoid only one miss however long it is awaited, so the refreshes already sent for it
 * (`spent`) come out of that value.
 */
export function cacheKeepaliveEconomics(
	model: Model<Api>,
	promptTokens: number,
	outputTokens: number,
	continuationProbability: number,
	spent = 0,
): CacheKeepaliveEconomics {
	const unit = model.api === "copilot-sdk" ? "nano-aiu" : "usd";
	let hit: number;
	let missTotal: number;
	let warm: number;
	if (unit === "nano-aiu") {
		const rates = copilotNanoAiuRates(model, promptTokens);
		if (rates === null || promptTokens <= 0) {
			return { unit, warm: 0, miss: 0, spent, expectedSavings: -spent, available: false };
		}
		hit = rates.cacheRead * promptTokens;
		missTotal = (rates.cacheWrite > 0 ? rates.cacheWrite : rates.input) * promptTokens;
		warm = hit + rates.output * outputTokens;
	} else {
		hit = priced(model, { cacheRead: promptTokens });
		missTotal = priced(model, model.cost.cacheWrite > 0 ? { cacheWrite: promptTokens } : { input: promptTokens });
		warm = priced(model, { cacheRead: promptTokens, output: outputTokens });
	}
	const miss = Math.max(0, missTotal - hit);
	return {
		unit,
		warm,
		miss,
		spent,
		expectedSavings: continuationProbability * miss - spent - warm,
		available: promptTokens > 0 && (hit > 0 || miss > 0),
	};
}

/** What a sent refresh cost in the route's billed unit (`nano-aiu` echo for Copilot, else USD at the route's rates). */
export function cacheKeepaliveReplySpend(model: Model<Api>, message: CacheKeepaliveReply): number {
	if (model.api === "copilot-sdk") {
		const echo = message.copilotBilling?.nanoAiu;
		if (typeof echo === "number" && Number.isFinite(echo) && echo >= 0) return echo;
		const rates = copilotNanoAiuRates(model, cacheKeepalivePromptTokens(message));
		if (rates === null) return 0;
		const u = message.usage;
		return (
			u.input * rates.input + u.output * rates.output + u.cacheRead * rates.cacheRead + u.cacheWrite * rates.cacheWrite
		);
	}
	return calculateEngineCost(model, message.usage).total;
}

/** The provider reported a cache read of zero: the entry was gone. An omitted read count is unknown, never zero. */
export function cacheKeepaliveMissed(message: CacheKeepaliveReply): boolean {
	const usage = message.usage as Usage & { cacheReadField?: unknown; reportedFields?: unknown };
	const reported =
		usage.cacheReadField === "sent" ||
		(Array.isArray(usage.reportedFields) && usage.reportedFields.includes("cacheRead"));
	return reported && message.usage.cacheRead === 0;
}

/** Prompt tokens a finished request processed, cached or not. */
export function cacheKeepalivePromptTokens(message: CacheKeepaliveReply): number {
	const usage = message.usage;
	return (usage?.input ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0);
}

/**
 * The replayed request's options: the route's output cap, no retries and the keepalive's own signal. The replay
 * repeats the turn's last request, so it must not use or replace the conversation's server-side continuation state
 * (Anthropic message threads since Pi 1.5.1), or the next real request could not continue from the real reply.
 * A Responses replay goes over HTTP: on the conversation's socket it would take the lane's continuation, so the next
 * request went in full after a capped reply or chained its tool results onto the keepalive's reply after a finished one.
 */
function cacheKeepaliveOptions(
	request: CacheKeepaliveRequest,
	outputTokens: number,
	signal: AbortSignal,
): SimpleStreamOptions {
	return {
		...request.options,
		maxTokens: outputTokens,
		disableContinuation: true,
		maxRetries: 0,
		signal,
		transport: "sse",
	};
}

/**
 * Replay `request` through the main-turn engine path with the route's output cap and no retries. Resolves with the
 * provider's message; a failure is an error message, never a throw, because a refresh must not break the turn.
 */
export async function replayCacheKeepalive(
	request: CacheKeepaliveRequest,
	outputTokens: number,
	signal: AbortSignal,
	reply?: CacheKeepaliveReply,
): Promise<CacheKeepaliveReply> {
	if (request.model.api === "copilot-sdk") {
		return replayCopilotCacheKeepalive(request.model, request.options?.sessionId, outputTokens, signal, reply?.usage);
	}
	return engineMainStreamSimple(
		request.model,
		request.context,
		cacheKeepaliveOptions(request, outputTokens, signal),
	).result();
}
