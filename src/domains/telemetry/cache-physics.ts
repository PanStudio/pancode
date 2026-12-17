// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { BackendCompletionTimings, CacheRequestStructure } from "../../core/cache-telemetry.js";
import { backendCacheVerdict, firstChangedSection, uncachedPrefillTokens } from "../../core/cache-telemetry.js";
import type { Fact } from "../../core/telemetry/fact.js";
import { pricedUsd } from "../../core/telemetry/pricing.js";
import type { CallSettled } from "../../core/telemetry/schemas.js";
import type { EffectivePricing } from "../providers/catalog.js";
import { calculatePricingCostUsd } from "../providers/catalog.js";
import type { callSettlementFromMessage } from "./call-facts.js";

/** What the journal keeps of the last request sent on one cache key (#434). */
export interface CacheBaseline {
	structure: CacheRequestStructure;
	/** Prompt tokens (input + cacheRead + cacheWrite) its provider reported; null when any part went unreported. */
	promptTokens: number | null;
}

type CachePhysics = Pick<
	CallSettled["cache"],
	"firstDivergentSection" | "rePrefilledTokens" | "bill" | "firstChangedElement"
>;

const notApplicable = { kind: "absent", reason: "not-applicable" } as const;
const unobserved = { kind: "unknown", reason: "not-observed" } as const;
const counted = <T>(value: T) => ({ kind: "measured", value, source: "local-count" }) as const;
const measured = (fact: Fact<number> | undefined): number | null => (fact?.kind === "measured" ? fact.value : null);

/**
 * The usage a server that omits cache reads from its usage but reports them in its own timings (llama.cpp's cache_n)
 * is judged by: the prompt it evaluated is the uncached input and cache_n the read. Undefined when the provider
 * measured its own read, reported no displayable token count, or the timings report none, so the provider's usage
 * facts stand (#434).
 */
function serverTimedUsage(
	settlement: Pick<CallSettled, "disposition" | "usage">,
	backend: BackendCompletionTimings | null | undefined,
): NonNullable<CallSettled["usage"]> | undefined {
	const usage = settlement.usage;
	const hasTotalTokens =
		usage !== null &&
		(usage.input.kind === "measured" ||
			usage.output.kind === "measured" ||
			usage.cacheRead.kind === "measured" ||
			usage.cacheWrite.kind === "measured" ||
			usage.total?.kind === "measured");
	if (!usage || !hasTotalTokens || usage.cacheRead.kind === "measured" || settlement.disposition === "sent_unsettled")
		return undefined;
	const evaluated = uncachedPrefillTokens(backend);
	if (evaluated === null || !backend) return undefined;
	const server = (value: number) => ({ kind: "measured", value, source: "provider" }) as const;
	return {
		...usage,
		input: server(evaluated),
		cacheRead: server(backend.promptTokens - evaluated),
		cacheWrite: server(0),
	};
}

/** Index of the first entry where `current` parts from `previous`, or `Math.min(previous.length, current.length)`. */
function firstDifferentEntry(previous: readonly string[], current: readonly string[]): number {
	const shared = Math.min(previous.length, current.length);
	let index = 0;
	while (index < shared && previous[index] === current[index]) index += 1;
	return index;
}

/** Request order is the leading prompt, its tools, then the transcript; a shorter transcript diverges where it ends. */
export function firstDivergentSection(previous: CacheRequestStructure, current: CacheRequestStructure): string | null {
	if (previous.system !== current.system) {
		const section =
			previous.sections && current.sections ? firstChangedSection(previous.sections, current.sections) : undefined;
		return section ?? "system-prompt";
	}
	if (previous.tools !== current.tools) return "tools";
	return firstDifferentEntry(previous.entries, current.entries) < previous.entries.length ? "messages" : null;
}

/**
 * Cold attribution (F14): the first transcript element `current` changed against `previous`, by position and role.
 * Undefined when `current` keeps every element of `previous`; a shorter transcript changed the first one it dropped.
 */
function firstChangedElement(
	previous: CacheRequestStructure,
	current: CacheRequestStructure,
): CallSettled["cache"]["firstChangedElement"] {
	const index = firstDifferentEntry(previous.entries, current.entries);
	if (index === previous.entries.length) return undefined;
	const role = (index < current.entries.length ? current.roles : previous.roles)?.[index];
	return { index, role: role === "user" || role === "assistant" || role === "toolResult" ? role : "entry" };
}

const short = (digest: string) => digest.slice(0, 16);

/**
 * What the journal keeps of a request's structure: short digests, all of the transcript's entries for the process's
 * first request on its route, then only those past where it parts from the previous one (`base`), so the journal
 * grows with the transcript rather than with every request.
 */
function journaledStructure(
	structure: CacheRequestStructure,
	previous: CacheRequestStructure | undefined,
	/** The attempt that sent `previous`, named so a reader can chain the `base` entries. */
	previousAttemptId?: string,
): NonNullable<CallSettled["cache"]["structure"]> {
	const base = previous ? firstDifferentEntry(previous.entries, structure.entries) : 0;
	return {
		system: short(structure.system),
		tools: short(structure.tools),
		...(previous ? { base } : {}),
		...(previous && previousAttemptId ? { baseAttempt: previousAttemptId } : {}),
		entries: structure.entries
			.slice(base)
			.map((entry, index) => `${structure.roles?.[base + index] ?? "entry"}:${short(entry)}`),
	};
}

/**
 * rePrefilledTokens × (input rate − cache-read rate), labelled the way the call's own cost is (#434). Both sides keep
 * the whole prompt, so a tiered rate map prices them on one tier. The re-prefilled tokens are priced as input even when
 * the provider billed them as a cache write, so the figure never depends on a cache-write rate the connection left out.
 */
function bill(
	rePrefilled: Fact<number>,
	pricing: EffectivePricing,
	promptTokens: number | null,
): NonNullable<CachePhysics["bill"]> {
	if (rePrefilled.kind !== "measured") return { usd: rePrefilled, pricedBy: "none" };
	if (pricing.pricedBy === "free")
		return {
			usd: counted(0),
			pricedBy: "free",
			...(pricing.freeRule !== undefined ? { freeRule: pricing.freeRule } : {}),
		};
	if (pricing.rates === null || pricing.pricedBy === "none" || promptTokens === null)
		return { usd: { kind: "unknown", reason: "provider-omitted" }, pricedBy: "none" };
	const actual = { input: rePrefilled.value, output: 0, cacheRead: promptTokens - rePrefilled.value };
	const cached = { input: 0, output: 0, cacheRead: promptTokens };
	const usd = Math.max(
		0,
		calculatePricingCostUsd(pricing.rates, actual) - calculatePricingCostUsd(pricing.rates, cached),
	);
	return pricedUsd(pricing.pricedBy, usd);
}

/**
 * The already-seen prefix charged again and its bill, observed against the previous request on the same cache key
 * and never predicted from a TTL (D7). With no earlier request in view, a request that carries no earlier reply had
 * nothing seen before it; one that does follows a call this process never saw, so both facts stay unknown (#434).
 */
function cachePhysics(input: {
	settlement: Pick<CallSettled, "disposition" | "usage">;
	structure: CacheRequestStructure | undefined;
	previous: CacheBaseline | undefined;
	pricing: EffectivePricing;
}): { cache: CachePhysics; baseline: CacheBaseline | undefined } {
	const { settlement, structure, previous, pricing } = input;
	if (settlement.disposition === "never_sent") {
		return {
			cache: {
				firstDivergentSection: notApplicable,
				rePrefilledTokens: notApplicable,
				bill: { usd: notApplicable, pricedBy: "none" },
			},
			baseline: previous,
		};
	}
	const uncached = measured(settlement.usage?.input);
	const cacheRead = measured(settlement.usage?.cacheRead);
	const cacheWrite = measured(settlement.usage?.cacheWrite);
	const settled = settlement.disposition === "settled";
	const baseline = structure && {
		structure,
		promptTokens:
			settled && uncached !== null && cacheRead !== null && cacheWrite !== null ? uncached + cacheRead + cacheWrite : null,
	};
	let divergence: CachePhysics["firstDivergentSection"] = unobserved;
	let rePrefilled: Fact<number> = unobserved;
	let changed: CachePhysics["firstChangedElement"];
	if (structure && previous) {
		divergence = counted(firstDivergentSection(previous.structure, structure));
		changed = firstChangedElement(previous.structure, structure);
		if (!settled)
			rePrefilled = {
				kind: "unknown",
				reason: settlement.disposition === "sent_unsettled" ? "stream-dropped" : "provider-omitted",
			};
		else if (uncached === null || cacheRead === null) rePrefilled = { kind: "unknown", reason: "provider-omitted" };
		else if (previous.promptTokens !== null)
			// Anthropic bills a re-prefilled prefix as a cache write and reports only the tail past the last breakpoint as
			// input, so the prompt not read from cache is input plus cache write; OpenAI shapes report no write (#434).
			rePrefilled = counted(Math.max(0, Math.min(uncached + (cacheWrite ?? 0), previous.promptTokens - cacheRead)));
	} else if (structure && !structure.answered) {
		divergence = notApplicable;
		rePrefilled = counted(0);
	}
	return {
		cache: {
			firstDivergentSection: divergence,
			rePrefilledTokens: rePrefilled,
			bill: bill(
				rePrefilled,
				pricing,
				uncached === null || cacheRead === null ? null : uncached + cacheRead + (cacheWrite ?? 0),
			),
			...(changed ? { firstChangedElement: changed } : {}),
		},
		baseline,
	};
}

/** Route identity tuple for per-key prefix-cache baseline tracking (#434). */
export interface CacheBaselineKey {
	connectionId: string;
	runtimeId: string;
	tier: string;
	api: string;
	baseUrl: string;
	wireModelId: string;
}

export function cacheBaselineKey(parts: CacheBaselineKey): string {
	return JSON.stringify([parts.connectionId, parts.runtimeId, parts.tier, parts.api, parts.baseUrl, parts.wireModelId]);
}

/**
 * How a tracker compares consecutive calls on the same key:
 * - `"conversational"`: multi-turn prefix growth (main, native workers, live-prefix side calls); compares full prompt
 *   including transcript entries against `previous.promptTokens`.
 * - `"stateless-head"`: single-turn side calls sharing only `system` + `tools` across unrelated user prompts; compares
 *   only the shared head and tracks `headCacheFloor` rather than `previous.promptTokens`.
 */
export type CacheTrackerMode = "conversational" | "stateless-head";

export interface ApplyCachePhysicsInput {
	settlement: ReturnType<typeof callSettlementFromMessage>;
	key: CacheBaselineKey;
	pricing: EffectivePricing;
	/** Tracking mode; defaults to `"conversational"`. */
	mode?: CacheTrackerMode | undefined;
	/** Deferred or eager structure; wrapped in try/catch so telemetry never fails a call. */
	structure?: CacheRequestStructure | (() => CacheRequestStructure) | undefined;
	/** Backend timings from message.backendTimings (e.g. llama.cpp cache_n). */
	backend?: BackendCompletionTimings | null | undefined;
	/** Attempt id for journaledStructure chaining (baseAttempt). */
	attemptId?: string | undefined;
	/** Optional journal key prefix (e.g. sessionId) for structure delta chaining. */
	journalScope?: string | null | undefined;
	/** Optional generation counter (used by main session on branch/session switch). */
	generation?: number | undefined;
	/** Optional attempt generation; if !== generation, baseline is not read or updated. */
	attemptGeneration?: number | undefined;
	/** Expected cold reasons attributable to this sent attempt. */
	expectedColdReasons?: CallSettled["cache"]["expectedColdReasons"] | undefined;
	/**
	 * When true, an `answered: true` request with no prior baseline on this key forces `verdict = "unknown"` instead of
	 * guessing from the uncached-token heuristic. Default `false` for main so resumed sessions preserve `replay_mismatch`;
	 * set `true` for forked native workers and live-prefix side calls.
	 */
	unknownOnAnsweredWithoutBaseline?: boolean | undefined;
	/**
	 * When true (default), an absent/undigestible `structure` forces `verdict = "unknown"` (never `"hot"`).
	 * Main passes `false` only if legacy callers expect usage-only fallback when structure is absent.
	 */
	requireStructureForHot?: boolean | undefined;
}

export interface AppliedCachePhysics {
	settlement: ReturnType<typeof callSettlementFromMessage>;
	structure: CacheRequestStructure | undefined;
	journaled: CallSettled["cache"]["structure"] | undefined;
	rePrefilled: number | undefined;
	/**
	 * Commit baseline and journaled-structure updates. Callers MUST invoke this ONLY after `call.settle()` confirms
	 * `disposition !== "never_sent"`, so pre-send failures never poison baselines.
	 */
	commit: () => void;
}

export interface CacheBaselineTracker {
	apply(input: ApplyCachePhysicsInput): AppliedCachePhysics;
	clear(): void;
}

interface HeadBaseline {
	structure: CacheRequestStructure;
	headCacheFloor: number | undefined;
}

function resolveStructure(
	input: CacheRequestStructure | (() => CacheRequestStructure) | undefined,
): CacheRequestStructure | undefined {
	if (input === undefined) return undefined;
	if (typeof input !== "function") return input;
	try {
		return input();
	} catch {
		// A request PanCode cannot digest leaves its cache facts unobserved; telemetry never fails the call (#434).
		return undefined;
	}
}

function statelessHeadDivergence(previous: CacheRequestStructure, current: CacheRequestStructure): string | null {
	if (previous.system !== current.system) {
		const section =
			previous.sections && current.sections ? firstChangedSection(previous.sections, current.sections) : undefined;
		return section ?? "system-prompt";
	}
	if (previous.tools !== current.tools) return "tools";
	return null;
}

export function createCacheBaselineTracker(): CacheBaselineTracker {
	const baselines = new Map<string, CacheBaseline>();
	const headBaselines = new Map<string, HeadBaseline>();
	const journaledStructures = new Map<string, { structure: CacheRequestStructure; attemptId?: string }>();
	let currentGeneration: number | undefined;

	const clear = (): void => {
		baselines.clear();
		headBaselines.clear();
		journaledStructures.clear();
	};

	const apply = (input: ApplyCachePhysicsInput): AppliedCachePhysics => {
		const { settlement, pricing, backend, attemptId } = input;
		const mode: CacheTrackerMode = input.mode ?? "conversational";
		const sent = settlement.disposition !== "never_sent";
		if (input.generation !== undefined && input.generation !== currentGeneration) {
			baselines.clear();
			headBaselines.clear();
			currentGeneration = input.generation;
		}
		const sameGeneration =
			input.generation === undefined ||
			input.attemptGeneration === undefined ||
			input.attemptGeneration === input.generation;
		const key = cacheBaselineKey(input.key);
		const journalKey = JSON.stringify([input.journalScope ?? null, key]);
		const structure = resolveStructure(input.structure);
		const timed = settlement.cache.timedReadTokens === undefined ? undefined : serverTimedUsage(settlement, backend);
		const effectiveUsage = timed ?? settlement.usage;
		const settled = settlement.disposition === "settled";
		const uncached = measured(effectiveUsage?.input);
		const cacheRead = measured(effectiveUsage?.cacheRead);
		const cacheWrite = measured(effectiveUsage?.cacheWrite);
		const promptTokens = uncached === null || cacheRead === null ? null : uncached + cacheRead + (cacheWrite ?? 0);
		const priorJournaled = sameGeneration ? journaledStructures.get(journalKey) : undefined;
		const journaled = structure
			? journaledStructure(structure, priorJournaled?.structure, priorJournaled?.attemptId)
			: undefined;
		const expectedColdReasons = sent ? (input.expectedColdReasons ?? settlement.cache.expectedColdReasons) : [];
		const requireStructure = input.requireStructureForHot ?? true;

		if (mode === "stateless-head") {
			const previous = sameGeneration ? headBaselines.get(key) : undefined;
			let cache: CachePhysics;
			let verdict: CallSettled["cache"]["verdict"] = "unknown";
			let nextHead: HeadBaseline | undefined;

			if (!sent) {
				cache = {
					firstDivergentSection: notApplicable,
					rePrefilledTokens: notApplicable,
					bill: { usd: notApplicable, pricedBy: "none" },
				};
				verdict = "unknown";
			} else if (!structure) {
				cache = {
					firstDivergentSection: unobserved,
					rePrefilledTokens: unobserved,
					bill: { usd: unobserved, pricedBy: "none" },
				};
				verdict = "unknown";
			} else {
				const observedHead =
					settled && cacheRead !== null && cacheRead > 0
						? cacheRead
						: settled && cacheWrite !== null && cacheWrite > 0
							? cacheWrite
							: undefined;
				if (!previous) {
					const rePrefilledFact: Fact<number> = !settled
						? {
								kind: "unknown",
								reason: settlement.disposition === "sent_unsettled" ? "stream-dropped" : "provider-omitted",
							}
						: uncached === null || cacheRead === null
							? { kind: "unknown", reason: "provider-omitted" }
							: counted(0);
					cache = {
						firstDivergentSection: notApplicable,
						rePrefilledTokens: rePrefilledFact,
						bill: bill(rePrefilledFact, pricing, promptTokens),
					};
					verdict =
						settled && uncached !== null && cacheRead !== null
							? backendCacheVerdict(uncached, cacheRead, cacheWrite ?? 0, undefined, undefined, 0)
							: "unknown";
					nextHead = { structure, headCacheFloor: observedHead };
				} else {
					const headDiff = statelessHeadDivergence(previous.structure, structure);
					const divergence: CachePhysics["firstDivergentSection"] = headDiff === null ? notApplicable : counted(headDiff);
					let rePrefilledFact: Fact<number>;
					if (!settled) {
						rePrefilledFact = {
							kind: "unknown",
							reason: settlement.disposition === "sent_unsettled" ? "stream-dropped" : "provider-omitted",
						};
						verdict = "unknown";
					} else if (uncached === null || cacheRead === null) {
						rePrefilledFact = { kind: "unknown", reason: "provider-omitted" };
						verdict = "unknown";
					} else if (previous.headCacheFloor !== undefined) {
						const rePrefilledVal = Math.max(0, Math.min(uncached + (cacheWrite ?? 0), previous.headCacheFloor - cacheRead));
						rePrefilledFact = counted(rePrefilledVal);
						verdict = backendCacheVerdict(uncached, cacheRead, cacheWrite ?? 0, undefined, undefined, rePrefilledVal);
					} else {
						rePrefilledFact = unobserved;
						const uncachedTotal = uncached + (cacheWrite ?? 0);
						verdict = cacheRead > 0 ? "hot" : uncachedTotal >= 2000 ? "cold" : "small";
					}
					cache = {
						firstDivergentSection: divergence,
						rePrefilledTokens: rePrefilledFact,
						bill: bill(rePrefilledFact, pricing, promptTokens),
					};
					if (headDiff === null) {
						const nextFloor =
							observedHead !== undefined
								? previous.headCacheFloor !== undefined
									? Math.min(previous.headCacheFloor, observedHead)
									: observedHead
								: previous.headCacheFloor;
						nextHead = { structure, headCacheFloor: nextFloor };
					} else {
						nextHead = { structure, headCacheFloor: observedHead };
					}
				}
			}

			const rePrefilled = cache.rePrefilledTokens.kind === "measured" ? cache.rePrefilledTokens.value : undefined;
			const commit = (): void => {
				if (!sent || !sameGeneration) return;
				if (nextHead) headBaselines.set(key, nextHead);
				if (structure) journaledStructures.set(journalKey, { structure, ...(attemptId ? { attemptId } : {}) });
			};
			return {
				settlement: {
					...settlement,
					cache: {
						...settlement.cache,
						...cache,
						expectedColdReasons,
						verdict,
						...(journaled ? { structure: journaled } : {}),
					},
				},
				structure,
				journaled,
				rePrefilled,
				commit,
			};
		}

		// Conversational mode
		const previous = sameGeneration ? baselines.get(key) : undefined;
		const physics = cachePhysics({
			settlement: { disposition: settlement.disposition, usage: effectiveUsage },
			structure,
			previous,
			pricing,
		});
		const rePrefilled =
			physics.cache.rePrefilledTokens.kind === "measured" ? physics.cache.rePrefilledTokens.value : undefined;
		const answeredWithoutBaseline =
			input.unknownOnAnsweredWithoutBaseline === true &&
			previous === undefined &&
			structure?.answered === true &&
			rePrefilled === undefined;
		const verdict: CallSettled["cache"]["verdict"] =
			!sent || (requireStructure && !structure) || answeredWithoutBaseline
				? "unknown"
				: settled && effectiveUsage?.input.kind === "measured" && effectiveUsage.cacheRead.kind === "measured"
					? backendCacheVerdict(
							effectiveUsage.input.value,
							effectiveUsage.cacheRead.value,
							effectiveUsage.cacheWrite.kind === "measured" ? effectiveUsage.cacheWrite.value : 0,
							undefined,
							undefined,
							rePrefilled,
						)
					: "unknown";
		const commit = (): void => {
			if (!sent || !sameGeneration) return;
			if (physics.baseline) baselines.set(key, physics.baseline);
			else baselines.delete(key);
			if (structure) journaledStructures.set(journalKey, { structure, ...(attemptId ? { attemptId } : {}) });
		};
		return {
			settlement: {
				...settlement,
				cache: {
					...settlement.cache,
					...physics.cache,
					expectedColdReasons,
					verdict,
					...(journaled ? { structure: journaled } : {}),
				},
			},
			structure,
			journaled,
			rePrefilled,
			commit,
		};
	};

	return { apply, clear };
}

const MAX_SCOPED_TRACKERS = 256;
const scopedTrackers = new Map<string, CacheBaselineTracker>();

/**
 * Process-scoped bounded LRU registry (max 256 scopes) of independent CacheBaselineTrackers
 * for side-call families and extension completions, keyed by scopeId.
 */
export function getScopedCacheBaselineTracker(scopeId: string): CacheBaselineTracker {
	const existing = scopedTrackers.get(scopeId);
	if (existing) {
		scopedTrackers.delete(scopeId);
		scopedTrackers.set(scopeId, existing);
		return existing;
	}
	if (scopedTrackers.size >= MAX_SCOPED_TRACKERS) {
		const oldest = scopedTrackers.keys().next().value;
		if (oldest !== undefined) scopedTrackers.delete(oldest);
	}
	const created = createCacheBaselineTracker();
	scopedTrackers.set(scopeId, created);
	return created;
}

export function clearScopedCacheBaselineTrackers(prefix?: string): void {
	if (prefix === undefined) {
		scopedTrackers.clear();
		return;
	}
	for (const key of scopedTrackers.keys()) {
		if (key.startsWith(prefix)) scopedTrackers.delete(key);
	}
}
