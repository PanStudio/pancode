// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { cacheBreakLoss } from "../../../core/telemetry/cache-break.js";
import type { Fact, FactSum } from "../../../core/telemetry/fact.js";
import { type Attempt, byStart, edit, invoked, routeOf, unknownSum, unobserved } from "./primitives.js";

/** Side and worker calls carry no main-loop prefix baseline, so they neither infer unknown-re-prefill breaks nor teach engine floors. */
const isMainAttempt = (attempt: Attempt): boolean => attempt.ctx === null || attempt.ctx.agent.role === "main";

const knownCount = (fact: Fact<number> | undefined): number | null =>
	fact && (fact.kind === "measured" || fact.kind === "estimated") ? fact.value : null;

/**
 * A cache break re-prefilled what the cache had served past the shared band: more than 1,024 tokens and a tenth of the
 * previous request's prefix, which is what this call read plus what it prefilled again. A server whose usage omits
 * its read can report it in its timings instead. An unknown re-prefill breaks only on a main call whose verdict
 * says the cache missed (#423, #434).
 */
export function isBreak(attempt: Attempt): boolean {
	const settled = attempt.settled;
	if (!settled || settled.disposition === "never_sent") return false;
	const re = settled.cache.rePrefilledTokens;
	if (re.kind === "measured" || re.kind === "estimated") {
		const prompt = knownCount(settled.usage?.input);
		const uncached = knownCount(settled.cache.uncachedPrefillTokens);
		const served =
			knownCount(settled.usage?.cacheRead) ??
			settled.cache.timedReadTokens ??
			(prompt !== null && uncached !== null ? Math.max(0, prompt - uncached) : 0);
		return cacheBreakLoss(re.value, served + re.value);
	}
	return (
		re.kind === "unknown" &&
		isMainAttempt(attempt) &&
		(settled.cache.verdict === "cold" || settled.cache.verdict === "partial")
	);
}

export function coldKeys(attempt: Attempt): string[] {
	const reasons = attempt.settled?.cache.expectedColdReasons ?? [];
	if (reasons.length > 0) return [...new Set(reasons)];
	return [attempt.replay === null ? "unattributed" : "replay_mismatch"];
}

/** The journaled divergence, or a replay's when the process had no earlier request to compare against. */
export function divergence(attempt: Attempt): Fact<string | null> {
	const fact = attempt.settled?.cache.firstDivergentSection ?? unobserved;
	return attempt.replay !== null && fact.kind === "unknown"
		? { kind: "measured", value: attempt.replay, source: "local-count" }
		: fact;
}

export const COLD_SELECTION = "cold\u0000";

/**
 * One sent call's cache read, cache write and uncached input, or null when its read went unreported: an omitted read
 * is never a zero read. A server that omits the read from usage but timed its uncached prefill read the rest (#434).
 */
export function promptParts(attempt: Attempt): { read: number; write: number; input: number } | null {
	const settled = attempt.settled;
	if (!invoked(attempt) || !settled?.usage) return null;
	const read = knownCount(settled.usage.cacheRead);
	const uncached = knownCount(settled.cache.uncachedPrefillTokens);
	if (read === null && uncached !== null && settled.cache.timedReadTokens !== undefined)
		return { read: settled.cache.timedReadTokens, write: 0, input: uncached };
	const input = knownCount(settled.usage.input);
	if (input === null) return null;
	const write = knownCount(settled.usage.cacheWrite) ?? 0;
	if (read !== null) return { read, write, input };
	return uncached === null || uncached > input ? null : { read: input - uncached, write, input: uncached };
}

/** A cached share's tokens and the sent calls behind them: read, derived from the uncached prefill, or unreported. */
export interface ShareParts {
	read: number;
	total: number;
	measured: number;
	derived: number;
	unknown: number;
}

export const emptyShare = (): ShareParts => ({ read: 0, total: 0, measured: 0, derived: 0, unknown: 0 });

/**
 * An unreported read adds the call's known prompt tokens and no read, so the share stays a lower bound: a read it
 * missed can only raise it.
 */
export function addShare(share: ShareParts, attempt: Attempt): void {
	if (!invoked(attempt)) return;
	const parts = promptParts(attempt);
	if (parts) {
		share.read += parts.read;
		share.total += parts.read + parts.write + parts.input;
		if (knownCount(attempt.settled?.usage?.cacheRead) === null) share.derived += 1;
		else share.measured += 1;
		return;
	}
	const usage = attempt.settled?.usage;
	const input = usage ? knownCount(usage.input) : null;
	if (usage && input !== null) share.total += input + (knownCount(usage.cacheWrite) ?? 0);
	share.unknown += 1;
}

export function mergeShare(share: ShareParts, add: ShareParts): void {
	share.read += add.read;
	share.total += add.total;
	share.measured += add.measured;
	share.derived += add.derived;
	share.unknown += add.unknown;
}

export function shareOf(attempts: readonly Attempt[]): ShareParts {
	const share = emptyShare();
	for (const attempt of attempts) addShare(share, attempt);
	return share;
}

/**
 * C-05: the cached share of the prompts the calls sent. It reads `~` when a read was derived from the server's
 * uncached prefill and `≥` while some call's read went unreported, never a bare measured figure for either (R1, R3).
 */
export function shareFact(share: ShareParts): Fact<number> | FactSum {
	if (share.total <= 0) return share.unknown > 0 ? unknownSum(share.unknown) : unobserved;
	const percent = (100 * share.read) / share.total;
	const derived = share.derived > 0;
	return {
		measured: derived ? 0 : percent,
		estimated: derived ? percent : 0,
		unknownCount: share.unknown,
		absentCount: 0,
		coverage: { measured: share.measured, estimated: share.derived, unknown: share.unknown },
	};
}

/**
 * C-05: per route, the block size its engine resumes a prefix at, learned from at least three cached counts that are
 * all multiples of one power of two of 256 or more (Radiance resumes at 2,048-token blocks less one). The largest
 * common power of two, not the gcd: repeated equal counts would otherwise learn the count itself.
 */
const ENGINE_FLOOR_MIN_CALLS = 3;

const ENGINE_FLOOR_MIN_TOKENS = 256;

/**
 * What the engine floors and cache breaks need of a session's calls, moved by each call that lands so a live read
 * never rescans the session: copying every route's reads on each call made a long session quadratic.
 */
export interface CacheState {
	/** Per route, its cached reads counted by the exponent of the largest power of two dividing each. */
	readonly reads: Map<string, number[]>;
	/** The calls `isBreak` holds for, in the read model's order; a route's engine floor clears some of them. */
	readonly candidates: Attempt[];
	/** The candidates past the floors last read, and the candidates that moved since. */
	breaks: { floors: string; attempts: Attempt[]; pending: [Attempt | undefined, Attempt | undefined][] } | null;
	/** When true (used by standalone `runCacheReport`), non-main attempts also teach and match engine floors. */
	readonly includeAllRoles: boolean;
}

export function cacheState(attempts: readonly Attempt[], options?: { includeAllRoles?: boolean }): CacheState {
	const state: CacheState = {
		reads: new Map(),
		candidates: [],
		breaks: null,
		includeAllRoles: options?.includeAllRoles === true,
	};
	for (const attempt of attempts) noteCache(state, undefined, attempt);
	return state;
}

export function noteCache(state: CacheState, before: Attempt | undefined, after: Attempt | undefined): void {
	for (const [attempt, sign] of [
		[before, -1],
		[after, 1],
	] as const) {
		const read = attempt && (state.includeAllRoles || isMainAttempt(attempt)) ? (promptParts(attempt)?.read ?? 0) : 0;
		if (!attempt || read <= 0 || !Number.isSafeInteger(read)) continue;
		const route = routeOf(attempt);
		const slots = state.reads.get(route) ?? [];
		const exponent = lowestExponent(read);
		slots[exponent] = (slots[exponent] ?? 0) + sign;
		state.reads.set(route, slots);
	}
	const leaving = before && isBreak(before) ? before : undefined;
	const joining = after && isBreak(after) ? after : undefined;
	if (!leaving && !joining) return;
	edit(state.candidates, byStart, leaving, joining);
	const breaks = state.breaks;
	if (!breaks) return;
	breaks.pending.push([leaving, joining]);
	if (breaks.pending.length > state.candidates.length) state.breaks = null;
}

export function engineFloors(state: CacheState): Map<string, number> {
	const floors = new Map<string, number>();
	for (const [route, slots] of state.reads) {
		let calls = 0;
		let lowest = -1;
		for (let exponent = 0; exponent < slots.length; exponent += 1) {
			const count = slots[exponent] ?? 0;
			calls += count;
			if (count > 0 && lowest < 0) lowest = exponent;
		}
		const granularity = 2 ** lowest;
		if (lowest >= 0 && calls >= ENGINE_FLOOR_MIN_CALLS && granularity >= ENGINE_FLOOR_MIN_TOKENS)
			floors.set(route, granularity);
	}
	return floors;
}

/** The exponent of the largest power of two dividing a positive integer. */
const lowestExponent = (value: number): number => {
	let exponent = 0;
	while (value % 2 ** (exponent + 1) === 0) exponent += 1;
	return exponent;
};

/** Each call that hit its route's engine floor, with that floor. */
export function engineFloorCalls(
	attempts: readonly Attempt[],
	floors: ReadonlyMap<string, number>,
	options?: { includeAllRoles?: boolean },
): Map<Attempt, number> {
	const includeAllRoles = options?.includeAllRoles === true;
	const calls = new Map<Attempt, number>();
	for (const attempt of attempts) {
		const granularity = floorGranularity(attempt, floors, includeAllRoles);
		if (granularity !== null) calls.set(attempt, granularity);
	}
	return calls;
}

/**
 * The cache breaks `telemetry cache`, the exit summary and the session DTO all count: an engine-floor call is hot.
 * While the floors hold, only the candidates that moved since the last read are filtered again. Callers must not keep
 * the list past the next batch.
 */
export function cacheBreaks(state: CacheState): readonly Attempt[] {
	const floors = engineFloors(state);
	const key = [...floors].join(";");
	const memo = state.breaks;
	if (memo?.floors === key) {
		const kept = (attempt: Attempt | undefined) =>
			attempt && floorGranularity(attempt, floors, state.includeAllRoles) === null ? attempt : undefined;
		for (const [leaving, joining] of memo.pending) edit(memo.attempts, byStart, kept(leaving), kept(joining));
		memo.pending = [];
		return memo.attempts;
	}
	const attempts = state.candidates.filter(
		(attempt) => floorGranularity(attempt, floors, state.includeAllRoles) === null,
	);
	state.breaks = { floors: key, attempts, pending: [] };
	return attempts;
}

/** A partial call that read whole blocks and fell short by under two of them hit the engine's floor, not a break. */
function floorGranularity(
	attempt: Attempt,
	floors: ReadonlyMap<string, number>,
	includeAllRoles = false,
): number | null {
	if ((!includeAllRoles && !isMainAttempt(attempt)) || attempt.settled?.cache.verdict !== "partial") return null;
	const granularity = floors.get(routeOf(attempt));
	const parts = promptParts(attempt);
	if (granularity === undefined || !parts || parts.read <= 0 || parts.read % granularity !== 0) return null;
	return parts.input + parts.write < 2 * granularity ? granularity : null;
}
