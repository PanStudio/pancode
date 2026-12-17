// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * A compaction summary asked inside the live request prefix the provider already caches (T4).
 *
 * The portable summarizer sends its own system prompt and a serialized slice of history, so the provider cache the
 * session built holds none of it. This module rebuilds the request the next turn would send, confirms it still
 * extends the last request the turn actually sent while that request's cache entry can still serve it, and appends
 * the compaction instruction as the one new user message. Tool choice, thinking and every request option stay those
 * of the last request: a change there moves the prompt bytes (llama.cpp chat templates, OpenAI `prompt_cache_key`)
 * or, on Anthropic, drops the cached messages.
 *
 * Two kinds of cache qualify. A hosted cache (Anthropic, OpenAI Responses) keeps a prefix for a known lifetime and
 * bills a read at a fraction of input. A slot cache (llama-server's `cache_prompt`, also behind LiteLLM) declares no
 * lifetime and bills nothing: it keeps the last prompt's KV state until another request takes the slot. It is trusted
 * only on a route the caller knows bills nothing (a local-native runtime, or a connection declaring `pricing: free` or zero
 * rates) whose last request just reported reusing a prefix. Zero catalog rates alone prove nothing: an unpriced
 * gateway such as LiteLLM can front a paid backend whose cache neither behaves like a slot nor is free.
 *
 * Whether the request is worth sending is the caller's call; `inputCost` prices it in base-input tokens (prefill
 * tokens on a slot cache) so the caller can weigh it against the portable request.
 */

import type {
	Api,
	AssistantMessageEventStream,
	Context,
	Message,
	Model,
	SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { CacheRequestStructure } from "../core/cache-telemetry.js";
import { engineMainStreamSimple } from "./api-registry.js";
import { estimateInputTokensFromContext } from "./apis/output-budget.js";
import { type CacheKeepaliveRequest, cacheLifetimeMs, copilotBillingTier } from "./cache-keepalive.js";
import { normalizeContext } from "./context.js";
import { hasIdleCopilotConversation } from "./copilot/stream.js";
import type { CopilotBillableOption } from "./provider-diagnostics.js";
import { createRequestStructures, wireFields } from "./request-structure.js";
import type { EngineAgent } from "./types.js";

/** Anthropic's documented price multipliers on base input, used when the catalog row carries no cache prices. */
const ANTHROPIC_CACHE_READ_WEIGHT = 0.1;
const ANTHROPIC_CACHE_WRITE_WEIGHT = 1.25;
/** OpenAI's smallest documented cached-input discount (half price); newer models discount more. No write premium. */
const OPENAI_CACHE_READ_WEIGHT = 0.5;
/**
 * A slot cache reuses a prefix only up to its last saved checkpoint, then prefills the rest again. Measured through
 * LiteLLM on llama-server (a local 27B model, 2026-11-06): an unchanged prefix reused 10,240 of 12,454 prompt
 * tokens and 49,152 of 53,054, so up to this many cached tokens are counted as prefilled again.
 */
const SLOT_RESTORE_SLACK_TOKENS = 4096;
/** A request sent this close to the entry's expiry may reach the provider after it lapses. */
const EXPIRY_MARGIN_MS = 30_000;

/** The last main-turn request a runtime sent, as the keepalive also follows it, with its provider prompt size. */
export interface MainRequestRecord {
	request: CacheKeepaliveRequest;
	sentAt: number;
	/** Prompt tokens the provider reported for it, cached or not; null until it settles or when it failed. */
	promptTokens: number | null;
	/** Of those, the tokens the provider reported reading from its prefix cache; null until it settles. */
	cachedTokens: number | null;
}

type InPrefixRefusal =
	| "unsupported-api"
	| "no-request"
	| "prompt-unknown"
	| "expired"
	| "lifetime-unknown"
	| "pricing-unknown"
	| "no-cache-reuse"
	| "tool-choice"
	| "pending-tools"
	| "prefix-moved";

interface InPrefixSummary {
	/** The route the request goes to; a compaction resolved to any other model cannot use it. */
	model: { id: string; provider: string };
	/** True for strict host-owned deltas (Copilot SDK): portable fallback is permitted only on an explicit clean pre-send refusal. */
	strictHostDelta?: true;
	/** Base-input-equivalent tokens this request costs before output, with `tail` as the appended message. */
	inputCost(tail: string): number;
	/** Estimated input tokens of the whole request, for the window fit check. */
	inputTokens(tail: string): number;
	/** The same request's input as Pi's output clamp counts it: the newest usage plus chars/3.5 past it. */
	clampInputTokens(tail: string): number;
	/** Request-structure digest for live-prefix cache telemetry (#434). */
	requestStructure(tail: string): CacheRequestStructure;
	stream(
		tail: string,
		options: { maxTokens?: number; signal?: AbortSignal; fetch?: typeof globalThis.fetch },
	): AssistantMessageEventStream;
}

function tailMessage(text: string): Context["messages"][number] {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

/** What one token costs on the route, in base-input tokens: a cache read, a fresh token, and the reuse shortfall. */
interface PrefixPricing {
	read: number;
	write: number;
	slack: number;
}

function hostedPricing(model: Model<Api>, promptTokens: number): PrefixPricing | null {
	if (model.api === "copilot-sdk") {
		const resolved = copilotBillingTier(model, promptTokens);
		if (resolved.kind === "indeterminate") return null;
		if (resolved.kind === "ok") {
			const input = resolved.tier.inputPrice;
			const cacheRead = resolved.tier.cacheReadPrice;
			const cacheWrite = resolved.tier.cacheWritePrice;
			if (
				typeof input === "number" &&
				Number.isFinite(input) &&
				input > 0 &&
				typeof cacheRead === "number" &&
				Number.isFinite(cacheRead) &&
				cacheRead >= 0
			) {
				const write =
					typeof cacheWrite === "number" && Number.isFinite(cacheWrite) && cacheWrite > 0 ? cacheWrite / input : 1;
				return { read: cacheRead / input, write, slack: 0 };
			}
			return null;
		}
		if (model.cost.input > 0 && model.cost.cacheRead > 0) {
			const write = model.cost.cacheWrite > 0 ? model.cost.cacheWrite / model.cost.input : 1;
			return { read: model.cost.cacheRead / model.cost.input, write, slack: 0 };
		}
		// Never apply a speculative cache discount when Copilot SDK pricing is unknown.
		return null;
	}
	const anthropic = model.api === "anthropic-messages";
	const { input, cacheRead, cacheWrite } = model.cost;
	if (input > 0 && cacheRead > 0) {
		const write = cacheWrite > 0 ? cacheWrite / input : anthropic ? ANTHROPIC_CACHE_WRITE_WEIGHT : 1;
		return { read: cacheRead / input, write, slack: 0 };
	}
	return anthropic
		? { read: ANTHROPIC_CACHE_READ_WEIGHT, write: ANTHROPIC_CACHE_WRITE_WEIGHT, slack: 0 }
		: { read: OPENAI_CACHE_READ_WEIGHT, write: 1, slack: 0 };
}

/** What the caller knows about the route beyond the model row. */
interface InPrefixRoute {
	/**
	 * The route's billing resolved free: a local-native runtime, or a connection declaring `pricing: free` or zero rates.
	 * An unpriced gateway is not free; its pricing is unknown.
	 */
	free: boolean;
}

/** Routes whose live prefix can serve an appended summary (full-transcript APIs plus idle Copilot SDK sessions). */
const PREFIX_APIS: ReadonlySet<string> = new Set([
	"anthropic-messages",
	"openai-responses",
	"openai-codex-responses",
	"openai-completions",
	"copilot-sdk",
]);

/**
 * The request-level half of `prepareInPrefixSummary`: whether the last request this route sent can carry an
 * in-prefix summary at all, read without rebuilding the transcript. Null when it can. The transcript checks (pending
 * tools, a moved prefix) and the planner's price and fit comparison still decide at the fold.
 */
export function inPrefixRequestRefusal(
	model: Pick<Model<Api>, "api" | "id" | "provider">,
	last: MainRequestRecord | undefined,
	route: InPrefixRoute,
	now = Date.now(),
): InPrefixRefusal | null {
	if (!PREFIX_APIS.has(model.api)) return "unsupported-api";
	if (!last || last.request.model.id !== model.id || last.request.model.provider !== model.provider) return "no-request";
	if (last.promptTokens === null || last.promptTokens <= 0) return "prompt-unknown";
	const lifetime = cacheLifetimeMs(last.request.model, last.request.options);
	if (lifetime !== undefined) {
		if (now - last.sentAt > lifetime - EXPIRY_MARGIN_MS) return "expired";
		if (hostedPricing(last.request.model, last.promptTokens) === null) return "pricing-unknown";
	} else {
		// Without a declared lifetime only a route known to bill nothing is read as a slot cache; any other route
		// (priced, or an unpriced gateway in front of an unknown backend) may have dropped the entry and bill the miss.
		if (!route.free) return "lifetime-unknown";
		// A slot cache has no clock: the last request reading from it is the evidence that it holds this prefix.
		if (!last.cachedTokens || last.cachedTokens <= 0) return "no-cache-reuse";
	}
	// A forced or suppressed tool choice keys a different message cache than the auto request sent here.
	const choice = last.request.options?.toolChoice;
	if (choice !== undefined && choice !== "auto") return "tool-choice";
	return null;
}

/** The working set's marker for an evicted tool body; its fields are fixed and in order (working-set/marker.ts). */
const EVICTION_MARKER = /^\[evicted ref=\S+ reason=\S+ [\s\S]*\]$/u;

/**
 * Whether `live` sends what `sent` sent: equal on the wire, or the working set's projection of it, a tool body replaced
 * by its marker or a closed turn's thinking dropped (src/domains/context/working-set/project.ts).
 */
function sentAs(sent: Message, live: Message | undefined): boolean {
	if (!live) return false;
	const before = wireFields(sent);
	const after = JSON.stringify(wireFields(live));
	if (JSON.stringify(before) === after) return true;
	if (sent.role === "toolResult" && live.role === "toolResult")
		return (
			live.content.length === 1 &&
			live.content[0]?.type === "text" &&
			EVICTION_MARKER.test(live.content[0].text) &&
			JSON.stringify({ ...before, content: live.content }) === after
		);
	return (
		sent.role === "assistant" &&
		JSON.stringify({ ...before, content: sent.content.filter((block) => block.type !== "thinking") }) === after
	);
}

/**
 * Rebuild the live request and check it can be served from the last request's cache entry. A refusal names why;
 * any refusal means the portable summary is the only honest route.
 */
export async function prepareInPrefixSummary(
	agent: EngineAgent,
	last: MainRequestRecord | undefined,
	route: InPrefixRoute,
	signal?: AbortSignal,
	now = Date.now(),
): Promise<InPrefixSummary | InPrefixRefusal> {
	const model = agent.state.model;
	const refusal = inPrefixRequestRefusal(model, last, route, now);
	if (refusal !== null || !last || last.promptTokens === null) return refusal ?? "no-request";
	const hosted =
		cacheLifetimeMs(last.request.model, last.request.options) !== undefined
			? hostedPricing(last.request.model, last.promptTokens)
			: { read: 0, write: 1, slack: Math.min(last.promptTokens, SLOT_RESTORE_SLACK_TOKENS) };
	if (hosted === null) return "pricing-unknown";
	const pricing: PrefixPricing = hosted;

	let messages = structuredClone(agent.state.messages);
	if (agent.transformContext) messages = await agent.transformContext(messages, signal);
	const live = normalizeContext({ messages: await agent.convertToLlm(messages) }).messages;
	signal?.throwIfAborted();
	// A tool call without its result is a request Anthropic and OpenAI reject (#423).
	const pending = new Set<string>();
	for (const message of live) {
		if (message.role === "assistant") {
			for (const block of message.content) if (block.type === "toolCall") pending.add(block.id);
		} else if (message.role === "toolResult") pending.delete(message.toolCallId);
	}
	if (pending.size > 0) return "pending-tools";
	// The cache serves only a byte-identical prefix. Anything the last request carried that the live transcript no
	// longer starts with (a recompiled prompt, a locked synthesis round) is a miss, not a discount. A working-set
	// eviction since then is not: the summary replaces that history, so the request resends what the cache holds.
	const sent = normalizeContext(last.request.context).messages;
	if (sent.length > live.length || sent.some((message, index) => !sentAs(message, live[index]))) return "prefix-moved";
	const prefix = [...sent, ...live.slice(sent.length)];
	if (
		model.api === "copilot-sdk" &&
		!hasIdleCopilotConversation({
			key: last.request.options?.sessionId ?? "",
			model: last.request.model,
			options: last.request.options,
			messages: live,
		})
	) {
		return "prefix-moved";
	}

	// The turn's credential may have been refreshed since; the stored one is only a fallback.
	const apiKey = (await agent.getApiKey?.(model.provider)) ?? last.request.options?.apiKey;
	signal?.throwIfAborted();
	const cached = last.promptTokens;
	const context = (tail: string): Context => ({ messages: [...prefix, tailMessage(tail)] });
	const appended = (tail: string): number =>
		estimateInputTokensFromContext({ messages: [...prefix.slice(sent.length), tailMessage(tail)] });
	const { read, write, slack } = pricing;
	const digestStructure = createRequestStructures();
	return {
		model: { id: last.request.model.id, provider: last.request.model.provider },
		...(last.request.model.api === "copilot-sdk" ? { strictHostDelta: true as const } : {}),
		inputCost: (tail) => read * cached + slack + write * appended(tail),
		inputTokens: (tail) => cached + appended(tail),
		clampInputTokens: (tail) => estimateContextTokens(context(tail).messages).tokens,
		requestStructure: (tail) => digestStructure(last.request.model, context(tail)),
		stream: (tail, options) => {
			// The turn's signal, output cap and transport hooks belong to that turn; everything that shapes the
			// prompt bytes is kept.
			const { signal: _turn, maxTokens: _cap, fetch: _fetch, apiKey: _key, ...shape } = last.request.options ?? {};
			const requested: SimpleStreamOptions & { pancodeCopilotBillable?: CopilotBillableOption } = {
				...shape,
				// Pi's Codex adapter does not read this flag (only Anthropic thread sessions do), so on a WebSocket transport
				// this request can still ride the turn's continuation; it states the intent for a transport that honors it.
				...(last.request.model.api === "openai-codex-responses" ? { disableContinuation: true } : {}),
				...(last.request.model.api === "copilot-sdk" ? { pancodeCopilotBillable: "host-summary" as const } : {}),
				...(apiKey !== undefined ? { apiKey } : {}),
				...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
				...(options.signal !== undefined ? { signal: options.signal } : {}),
				...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
			};
			return engineMainStreamSimple(last.request.model, context(tail), requested);
		},
	};
}
