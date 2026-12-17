// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { sha256Hex } from "./hash.js";
import { cacheBreakLoss } from "./telemetry/cache-break.js";
import type { CacheReadField } from "./token-split.js";
import type { BackendCacheVerdict } from "./views/usage-words.js";

export type { BackendCacheVerdict };

/** Backend timing source that directly reports local prefill work. */
export type BackendTimingsSource = "llamacpp-timings" | "lmstudio-timings";

/** Normalized prefill and prediction timings reported by the serving backend. */
export interface BackendCompletionTimings {
	promptTokens: number;
	cachedTokens: number | null;
	predictedTokens: number;
	promptMs: number;
	predictedMs: number;
	source: BackendTimingsSource;
}

/** Return newly evaluated prefill tokens when the backend reports cache reads. */
export function uncachedPrefillTokens(backend: BackendCompletionTimings | null | undefined): number | null {
	if (backend === null || backend === undefined || backend.cachedTokens === null) return null;
	if (
		!Number.isFinite(backend.promptTokens) ||
		backend.promptTokens < 0 ||
		!Number.isFinite(backend.cachedTokens) ||
		backend.cachedTokens < 0 ||
		backend.cachedTokens > backend.promptTokens
	) {
		return null;
	}
	return backend.promptTokens - backend.cachedTokens;
}

function classifyCacheUsage(
	uncachedPrefill: number,
	cacheRead: number,
	rePrefilled?: number | null,
): BackendCacheVerdict {
	if (cacheRead > 0) {
		if (rePrefilled !== undefined && rePrefilled !== null) {
			return cacheBreakLoss(rePrefilled, cacheRead + rePrefilled) ? "partial" : "hot";
		}
		return uncachedPrefill >= 2000 ? "partial" : "hot";
	}
	return uncachedPrefill >= 2000 ? "cold" : "small";
}

/**
 * Classify one API call's provider-reported usage. When normalized provider
 * usage reports no cache read but the serving backend supplies cache_n, use
 * that direct observation instead. This is the single definition of a cache
 * verdict; the ledger, the overlay, and any forensics reader all consume the
 * persisted value rather than reclassifying. Uncached prefill is normalized
 * input plus cacheWrite, which already includes the 1h write bucket. When
 * `rePrefilled` is known, a call with `cacheRead > 0` is `hot` while its
 * re-prefill stays within the cache-break band (`cacheBreakLoss`), whatever
 * new tokens were appended, and `partial` past that band:
 *   hot      cacheRead > 0  and rePrefilled within cache-break band (or uncached < 2000 when unknown)
 *   partial  cacheRead > 0  and rePrefilled past cache-break band (or uncached >= 2000 when unknown)
 *   cold     reported cacheRead == 0 and uncached >= 2000
 *   unknown  no cache-read count was supplied on the wire
 *   small    cacheRead == 0 and uncached < 2000   (too small to judge)
 */
export function backendCacheVerdict(
	input: number,
	cacheRead: number,
	cacheWrite: number,
	backend?: BackendCompletionTimings | null,
	cacheReadField?: CacheReadField,
	rePrefilled?: number | null,
): BackendCacheVerdict {
	if (
		cacheRead === 0 &&
		cacheReadField !== "sent" &&
		backend?.cachedTokens !== null &&
		backend?.cachedTokens !== undefined
	) {
		const backendInput = uncachedPrefillTokens(backend);
		if (backendInput !== null) return classifyCacheUsage(backendInput, backend.cachedTokens, rePrefilled);
	}
	if (cacheRead === 0 && cacheReadField === "omitted") return "unknown";
	return classifyCacheUsage(input + cacheWrite, cacheRead, rePrefilled);
}

/** A request's cacheable structure, kept as digests so the journal can compare calls without holding text (#434). */
export interface CacheRequestStructure {
	/** The leading system prompt text. */
	system: string;
	/** The compiled prompt's ordered sections, present only when the leading prompt is exactly that compile. */
	sections?: ReadonlyArray<{ id: string; contentHash?: string }>;
	/** The leading tool declarations. */
	tools: string;
	/** Every later transcript entry, in the order the provider sends them. */
	entries: string[];
	/** Each entry's message role, in the same order. */
	roles?: string[];
	/** An earlier call's reply rides in this request, so some call on this history came before it. */
	answered: boolean;
}

const simpleDigest = (value: unknown): string => sha256Hex(JSON.stringify(value) ?? "");

/**
 * Pure request structure digest for direct-HTTP callers that do not pass through Pi's transcript normalizer.
 * Uses the same field semantics as `src/engine/request-structure.ts` without importing `@earendil-works/pi-*`.
 */
export function simpleRequestStructure(input: {
	systemPrompt: string;
	messages: ReadonlyArray<{ role: string; content: unknown }>;
	tools?: ReadonlyArray<unknown>;
}): CacheRequestStructure {
	return {
		system: simpleDigest(input.systemPrompt),
		tools: simpleDigest(input.tools ?? []),
		entries: input.messages.map((message) => simpleDigest({ role: message.role, content: message.content })),
		roles: input.messages.map((message) => message.role),
		answered: input.messages.some((message) => message.role === "assistant"),
	};
}

/**
 * #423: the first ordered prompt section whose id or bytes changed. Undefined when nothing changed or when the
 * earlier compile predates section hashes, which cannot attribute bytes.
 */
export function firstChangedSection(
	before: ReadonlyArray<{ id: string; contentHash?: string | undefined }>,
	after: ReadonlyArray<{ id: string; contentHash?: string | undefined }>,
): string | undefined {
	if (!before.every((section) => section.contentHash !== undefined)) return undefined;
	const count = Math.max(before.length, after.length);
	for (let index = 0; index < count; index += 1) {
		const prior = before[index];
		const next = after[index];
		if (prior?.id !== next?.id || prior?.contentHash !== next?.contentHash) return next?.id ?? prior?.id;
	}
	return undefined;
}

type CacheBreakCause =
	| "none"
	| "tool_choice_changed"
	| "prompt_recompiled"
	| "reasoning_changed"
	| "tools_changed"
	| "input_changed"
	| "compaction"
	| "working_set_evict"
	/** The superseded stage evicted tool results a later identical call replaced (WTF-P 0.8.3 C3, ContextFold CF-5). */
	| "observation_aging"
	| "model_changed"
	| "transport_reset"
	| "idle_expiry"
	/** A resumed session's first request replayed a transcript that departs from the one last journaled. */
	| "replay_mismatch"
	| "unknown";

interface CacheCallObservation {
	expectedCachedTokens: number | null;
	/** Null when the provider omitted its cache-read count; an omitted read is never a zero read. */
	cacheReadTokens: number | null;
	cacheWriteTokens: number;
	inclusiveInputTokens: number;
	shortfallTokens: number | null;
	/** #423: none is within the reuse band; unknown is an unattributed break. */
	cause: CacheBreakCause;
	causeBasis: "provider" | "host" | "inferred";
	idleMs: number | null;
	ttl: { ms: number | null; source: "declared" | "unknown" };
	providerDiagnostic?: { provider: string; type: string; missedInputTokens?: number };
	comparisonId?: string;
	changedSection?: string;
	requestFingerprint?: CacheRequestFingerprint;
	transport?: CacheCallTransport;
}

/** How the call physically reached the provider, as persisted on the observation (#423). */
export interface CacheCallTransport {
	mode: "websocket" | "sse" | "http" | "unknown";
	request: "full" | "delta" | "unknown";
	reason?: string;
}

/** What the route and the transport knew about the call before its usage arrived (#423). */
interface CacheCallRoute {
	/** The cache lifetime the route declares, null when none is known. */
	ttlMs: number | null;
	transport?: CacheCallTransport & {
		/** The call reset its transport session before sending, so its full frame is a recovery, not an append. */
		recovery?: boolean;
	};
}

export interface CacheRequestFingerprint {
	connectionId: string;
	modelId: string;
	thinkingLevel: string;
	toolChoice: string;
	replayTruncationHash?: string;
	/** SHA-256 of the compiled system prompt the request led with, so a resumed process can compare it (bt-10). */
	systemPromptHash?: string;
}

export interface CacheCallBaseline {
	inclusiveInputTokens: number;
	endedAt: number;
	requestFingerprint?: CacheRequestFingerprint;
	/** How the previous call reached the provider; a full frame after a delta is a continuation reset. */
	transportRequest?: CacheCallTransport["request"];
}

/**
 * #423: keep provider usage unchanged and compare only within one context generation. A cache read the provider
 * omitted leaves the shortfall unknown and infers no break (#434).
 */
export function buildCacheCallObservation(
	usage: { input: number; cacheRead: number | null; cacheWrite: number },
	previous: CacheCallBaseline | null,
	hostColdReasons: readonly string[],
	now: number,
	requestFingerprint?: CacheRequestFingerprint,
	route?: CacheCallRoute,
): CacheCallObservation {
	const hostCauses: Readonly<Record<string, CacheBreakCause>> = {
		model_changed: "model_changed",
		tool_choice_change: "tool_choice_changed",
		input_changed: "input_changed",
		thinking_change: "reasoning_changed",
		tool_surface_change: "tools_changed",
		prompt_recompiled: "prompt_recompiled",
		system_prompt_changed: "prompt_recompiled",
		compaction: "compaction",
		// A step-boundary checkpoint replaces the history like a compaction does (WTF-P 0.8.3 C5).
		step_checkpoint: "compaction",
		working_set_evict: "working_set_evict",
		observation_aging: "observation_aging",
	};
	const expected = previous?.inclusiveInputTokens ?? null;
	const read = usage.cacheRead;
	const shortfall = expected === null || read === null ? null : Math.max(0, expected - read);
	const broke = expected !== null && shortfall !== null && cacheBreakLoss(shortfall, expected);
	const prior = previous?.requestFingerprint;
	const fingerprintCause =
		prior && requestFingerprint
			? prior.connectionId !== requestFingerprint.connectionId || prior.modelId !== requestFingerprint.modelId
				? "model_changed"
				: prior.systemPromptHash !== undefined &&
						requestFingerprint.systemPromptHash !== undefined &&
						prior.systemPromptHash !== requestFingerprint.systemPromptHash
					? "prompt_recompiled"
					: prior.thinkingLevel !== requestFingerprint.thinkingLevel
						? "reasoning_changed"
						: prior.replayTruncationHash !== requestFingerprint.replayTruncationHash
							? "input_changed"
							: prior.toolChoice !== requestFingerprint.toolChoice
								? "tool_choice_changed"
								: undefined
			: undefined;
	const reason = hostColdReasons.find((candidate) => hostCauses[candidate] !== undefined);
	const hostCause = fingerprintCause ?? (reason === undefined ? undefined : hostCauses[reason]);
	const idleMs = previous === null ? null : Math.max(0, now - previous.endedAt);
	const ttlMs = route?.ttlMs !== undefined && route.ttlMs !== null && route.ttlMs > 0 ? route.ttlMs : null;
	// A host-known change is certain; the entry outliving its lifetime is likely; a full frame after a delta or a
	// transport recovery means the continuation was rebuilt, which is all the host can say about the bytes it sent.
	const idleExpired = idleMs !== null && ttlMs !== null && idleMs >= ttlMs;
	const transportReset =
		route?.transport?.request === "full" && (previous?.transportRequest === "delta" || route.transport.recovery === true);
	const cause: CacheBreakCause | undefined =
		hostCause ?? (idleExpired ? "idle_expiry" : transportReset ? "transport_reset" : undefined);
	const transport = route?.transport
		? {
				mode: route.transport.mode,
				request: route.transport.request,
				...(route.transport.reason ? { reason: route.transport.reason } : {}),
			}
		: undefined;
	return {
		expectedCachedTokens: expected,
		cacheReadTokens: usage.cacheRead,
		cacheWriteTokens: usage.cacheWrite,
		inclusiveInputTokens: usage.input + (read ?? 0) + usage.cacheWrite,
		shortfallTokens: shortfall,
		cause: broke ? (cause ?? "unknown") : "none",
		causeBasis: broke && cause !== undefined && cause !== "idle_expiry" ? "host" : "inferred",
		...(requestFingerprint ? { requestFingerprint } : {}),
		idleMs,
		ttl: ttlMs === null ? { ms: null, source: "unknown" } : { ms: ttlMs, source: "declared" },
		...(transport ? { transport } : {}),
	};
}
