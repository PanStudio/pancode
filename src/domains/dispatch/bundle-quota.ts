// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { codexAccountScope } from "../../core/codex-account.js";
import { mainRoute } from "../../core/route-layers.js";
import { resolveAuthConnection, resolveRuntimeAuthConnection } from "../providers/auth/index.js";
import type { ConnectionDescriptor, ProvidersContract, RuntimeDescriptor } from "../providers/index.js";
import { createQuotaCache, DEFAULT_QUOTA_CACHE_TTL_MS, type QuotaCache } from "../quota/cache.js";
import { credentialFingerprint, windowAtWarning } from "../quota/index.js";
import { observedAnthropicQuota, observedCodexQuota, STREAM_QUOTA_TTL_MS } from "../quota/observed.js";
import { buildQuotaProviders, quotaProviderIdForRuntime } from "../quota/registry.js";
import { quotaSharedStatePath, readSharedQuotaState, type SharedQuotaState } from "../quota/shared-state.js";
import type { QuotaProvider, UsageSnapshot, UsageWindow } from "../quota/types.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import { ROUTE_QUOTA_POLL_WAIT_MS } from "./bundle-support.js";
import type { BudgetPoolView } from "./contract.js";
import { budgetPoolView } from "./economics-view.js";
import { freshQuotaDenial } from "./quota-denial.js";
import type { LiveQuotaFact } from "./route-smart-order.js";

/**
 * The newest quota this process's own requests on the route reported in band, under the credential the route spends
 * now: a Codex stream event for the request's ChatGPT account, Anthropic headers for the OAuth profile (#423).
 */
function streamedRouteQuotaFor(
	providers: Pick<ProvidersContract, "auth">,
	connection: ConnectionDescriptor,
	runtime: RuntimeDescriptor,
	nowMs: number,
	requireBoundProfile: boolean,
): { snapshot: UsageSnapshot; source: BudgetPoolView["source"] } | null {
	if (runtime.id !== "openai-codex" && runtime.id !== "anthropic-max") return null;
	const status = providers.auth.statusForConnection(connection, runtime);
	if (runtime.id === "anthropic-max") {
		const profile = status.source === "stored-oauth" ? status.providerId : null;
		if (requireBoundProfile && (profile === null || profile.length === 0)) return null;
		const snapshot = observedAnthropicQuota(connection.id, nowMs, profile)?.snapshot;
		return snapshot ? { snapshot, source: "response-headers" } : null;
	}
	const stored = status.source === "stored-oauth" ? providers.auth.getStored(status.providerId) : null;
	const scope = stored?.type === "oauth" ? codexAccountScope(stored.access) : null;
	const snapshot = observedCodexQuota(connection.id, scope, nowMs)?.snapshot;
	return snapshot ? { snapshot, source: "stream-event" } : null;
}

function windowAppliesToModel(window: UsageWindow, wireModelId: string): boolean {
	const rawScope = window.scope?.trim();
	if (rawScope === undefined || rawScope.length === 0) return true;
	const model = wireModelId.trim().toLowerCase();
	if (model.length === 0) return false;
	const scope = rawScope.toLowerCase();
	if (model === scope) return true;
	const scopeTokens = scope.split(/[^a-z0-9]+/u).filter((token) => token.length > 0);
	if (scopeTokens.length === 0) return false;
	const modelTokens = new Set(model.split(/[^a-z0-9]+/u).filter((token) => token.length > 0));
	return scopeTokens.every((token) => modelTokens.has(token));
}

function futureResetMs(resetsAt: string | null | undefined, nowMs: number): number | null {
	if (typeof resetsAt !== "string" || resetsAt.trim().length === 0) return null;
	const parsed = Date.parse(resetsAt);
	return Number.isFinite(parsed) && parsed > nowMs ? parsed : null;
}

interface EvaluatedQuotaObservation {
	state: "clear" | "warning" | "denied";
	usedPct?: number;
	fetchedMs: number;
	source: "poll" | "stream";
	hardDenial: boolean;
}

function evaluateQuotaSnapshot(
	snapshot: UsageSnapshot,
	nowMs: number,
	ttlMs: number,
	wireModelId: string,
	source: "poll" | "stream",
): EvaluatedQuotaObservation | null {
	if (snapshot.stale === true || snapshot.fetchedAt === null) return null;
	const fetchedMs = Date.parse(snapshot.fetchedAt);
	const ageMs = nowMs - fetchedMs;
	if (!Number.isFinite(fetchedMs) || !Number.isFinite(ageMs) || ageMs < 0 || ageMs >= ttlMs) return null;

	const denial = freshQuotaDenial(snapshot, nowMs, ttlMs);
	if (denial !== null) {
		const bindingWindow =
			denial.window === null
				? undefined
				: snapshot.windows.find((w) => w.label === denial.window || w.key === denial.window);
		const windowApplicable = bindingWindow === undefined || windowAppliesToModel(bindingWindow, wireModelId);
		if (windowApplicable && futureResetMs(denial.resetsAt, nowMs) !== null) {
			const pct =
				denial.usedPct !== null && Number.isFinite(denial.usedPct) && denial.usedPct >= 0 && denial.usedPct <= 100
					? denial.usedPct
					: undefined;
			return {
				state: "denied",
				...(pct !== undefined ? { usedPct: pct } : {}),
				fetchedMs,
				source,
				hardDenial: source === "poll",
			};
		}
	}

	// An explicit in-band denial without utilization windows (or non-ok header rejection) still qualifies with a binding future reset.
	if (source === "stream" && snapshot.access === "denied") {
		const deniedWindows = snapshot.windows.filter((w) => w.access === "denied");
		const applicableDenied = deniedWindows.filter((w) => windowAppliesToModel(w, wireModelId));
		if (deniedWindows.length === 0 || applicableDenied.length > 0) {
			const windowResets = applicableDenied
				.map((w) => futureResetMs(w.resetsAt, nowMs))
				.filter((ms): ms is number => ms !== null);
			const poolReset = futureResetMs(snapshot.resetsAt, nowMs);
			if (windowResets.length > 0 || (deniedWindows.length === 0 && poolReset !== null)) {
				const maxPct = applicableDenied.reduce<number | undefined>((best, w) => {
					if (!Number.isFinite(w.usedPct) || w.usedPct < 0 || w.usedPct > 100) return best;
					return best === undefined ? w.usedPct : Math.max(best, w.usedPct);
				}, undefined);
				return {
					state: "denied",
					...(maxPct !== undefined ? { usedPct: maxPct } : {}),
					fetchedMs,
					source,
					hardDenial: false,
				};
			}
		}
		return null;
	}

	if (snapshot.status !== "ok") return null;

	let warningPct: number | undefined;
	let warned = false;
	for (const window of snapshot.windows) {
		if (!windowAppliesToModel(window, wireModelId)) continue;
		if (
			typeof window.usedPct !== "number" ||
			!Number.isFinite(window.usedPct) ||
			window.usedPct < 0 ||
			window.usedPct > 100
		)
			continue;
		if (futureResetMs(window.resetsAt, nowMs) === null) continue;
		if (windowAtWarning(window) || window.usedPct >= 80) {
			warned = true;
			warningPct = warningPct === undefined ? window.usedPct : Math.max(warningPct, window.usedPct);
		}
	}

	if (warned) {
		return {
			state: "warning",
			...(warningPct !== undefined ? { usedPct: warningPct } : {}),
			fetchedMs,
			source,
			hardDenial: false,
		};
	}

	return { state: "clear", fetchedMs, source, hardDenial: false };
}

export interface LiveQuotaLookupOptions {
	providers: Pick<ProvidersContract, "auth">;
	nowMs: number;
	quotaProviders?: () => ReadonlyArray<QuotaProvider>;
	sharedStatePath?: string;
}

/**
 * Per-decision read-only synchronous quota fact lookup shared by dispatch ordering, route hints, and CLI `--why`.
 * Never initiates network calls, polls, refreshes, CLI runs, or SDK discovery; strictly requires matching credential
 * scope, freshness, and a strictly future window or denial reset.
 */
export function createLiveQuotaLookup(
	options: LiveQuotaLookupOptions,
): (connection: ConnectionDescriptor, runtime: RuntimeDescriptor, wireModelId: string) => LiveQuotaFact | null {
	const { providers, nowMs } = options;
	const sharedPath = options.sharedStatePath ?? quotaSharedStatePath();
	let sharedState: SharedQuotaState | undefined;
	let adapters: ReadonlyArray<QuotaProvider> | undefined;
	const scopeCache = new Map<string, string | null>();

	const getAdapters = (): ReadonlyArray<QuotaProvider> => {
		if (adapters === undefined) {
			try {
				adapters = (options.quotaProviders ?? buildQuotaProviders)();
			} catch {
				adapters = [];
			}
		}
		return adapters;
	};

	const getSharedState = (): SharedQuotaState => {
		if (sharedState === undefined) {
			try {
				sharedState = readSharedQuotaState(sharedPath, nowMs);
			} catch {
				sharedState = { entries: new Map(), misses: new Map() };
			}
		}
		return sharedState;
	};

	const localScopeFor = (
		provider: QuotaProvider,
		providerId: string,
		connection: ConnectionDescriptor,
		runtime: RuntimeDescriptor,
	): string | null => {
		const authProviderId = resolveAuthConnection(connection, runtime).providerId;
		const cacheKey = `${provider.id}\0${runtime.id}\0${connection.id}\0${authProviderId}`;
		if (scopeCache.has(cacheKey)) return scopeCache.get(cacheKey) ?? null;

		let scope: string | null = null;
		try {
			if (provider.localCredentialScope !== undefined) {
				scope = provider.localCredentialScope();
			} else if (
				(runtime.id === "anthropic-max" && providerId === "anthropic-max") ||
				(runtime.id === "openai-codex" && providerId === "codex")
			) {
				const status = providers.auth.statusForConnection(connection, runtime);
				const defaultAuthProviderId = resolveRuntimeAuthConnection(runtime).providerId;
				if (status.source === "stored-oauth" && status.providerId === defaultAuthProviderId) {
					const stored = providers.auth.getStored(status.providerId);
					if (stored?.type === "oauth" && typeof stored.access === "string" && stored.access.length > 0) {
						scope = credentialFingerprint(providerId, stored.access);
					}
				}
			}
		} catch {
			scope = null;
		}
		const normalized = typeof scope === "string" && scope.length > 0 ? scope : null;
		scopeCache.set(cacheKey, normalized);
		return normalized;
	};

	return (connection, runtime, wireModelId) => {
		let pollObs: EvaluatedQuotaObservation | null = null;
		const providerId = quotaProviderIdForRuntime(runtime.id);
		if (providerId !== null) {
			try {
				if (resolveAuthConnection(connection, runtime).providerId === resolveRuntimeAuthConnection(runtime).providerId) {
					const provider = getAdapters().find((candidate) => candidate.id === providerId);
					if (provider !== undefined) {
						const entry = getSharedState().entries.get(providerId);
						const entryAge = entry === undefined ? Number.NaN : nowMs - entry.storedAtMs;
						if (
							entry !== undefined &&
							entry.snapshot.providerId === providerId &&
							Number.isFinite(entryAge) &&
							entryAge >= 0 &&
							entryAge < DEFAULT_QUOTA_CACHE_TTL_MS &&
							typeof entry.scope === "string" &&
							entry.scope.length > 0
						) {
							const currentScope = localScopeFor(provider, providerId, connection, runtime);
							if (currentScope !== null && entry.scope === currentScope) {
								pollObs = evaluateQuotaSnapshot(entry.snapshot, nowMs, DEFAULT_QUOTA_CACHE_TTL_MS, wireModelId, "poll");
							}
						}
					}
				}
			} catch {
				pollObs = null;
			}
		}

		let streamObs: EvaluatedQuotaObservation | null = null;
		try {
			const streamed = streamedRouteQuotaFor(providers, connection, runtime, nowMs, true);
			if (streamed !== null) {
				streamObs = evaluateQuotaSnapshot(streamed.snapshot, nowMs, STREAM_QUOTA_TTL_MS, wireModelId, "stream");
			}
		} catch {
			streamObs = null;
		}

		const chosen =
			pollObs === null
				? streamObs
				: streamObs === null
					? pollObs
					: pollObs.hardDenial
						? pollObs
						: streamObs.fetchedMs >= pollObs.fetchedMs
							? streamObs
							: pollObs;
		if (chosen === null) return null;
		return {
			state: chosen.state,
			...(chosen.usedPct !== undefined ? { usedPct: chosen.usedPct } : {}),
		};
	};
}

export function createQuotaPolling(rt: DispatchRuntime) {
	const { options } = rt;
	const { getEffectiveSettings, now, providers } = rt.core;

	/** The quota adapter that reads the credential a route spends now, or why none does. */
	function routeQuotaProvider(connection: ConnectionDescriptor, runtime: RuntimeDescriptor): QuotaProvider | string {
		const providerId = quotaProviderIdForRuntime(runtime.id);
		if (providerId === null) return `runtime ${runtime.id} reports no quota`;
		if (resolveAuthConnection(connection, runtime).providerId !== resolveRuntimeAuthConnection(runtime).providerId)
			return "the route spends a credential the quota reader does not read";
		return (
			(options?.quotaProviders ?? buildQuotaProviders)().find((candidate) => candidate.id === providerId) ??
			`no quota reader for ${providerId} here`
		);
	}

	/** The credential a quota adapter reads now: undefined when it names none, null when it cannot be read. */
	async function quotaCredentialScope(provider: QuotaProvider): Promise<string | null | undefined> {
		return provider.credentialScope === undefined ? undefined : await provider.credentialScope().catch(() => null);
	}

	/**
	 * The shared poll reading of a route's pool, made with the credential that route spends now. The quota adapter reads
	 * the runtime's own login, so a connection naming another credential has no reading, and an unknown identity on either
	 * side matches nothing. Reads the shared cache file only, never the network.
	 */
	function sharedRouteQuota(
		provider: QuotaProvider,
		scope: string | null | undefined,
		nowMs: number,
	): BudgetPoolView | string {
		const shared = readSharedQuotaState(quotaSharedStatePath(), nowMs);
		const entry = shared.entries.get(provider.id);
		if (entry === undefined) return "no cached quota reading";
		if (scope === null || scope === undefined || entry.scope !== scope)
			return "no quota reading for the route's current credential";
		const view = budgetPoolView(entry.snapshot, nowMs, DEFAULT_QUOTA_CACHE_TTL_MS, "poll");
		return view.status === "reading" ? view : view.reason;
	}

	/**
	 * The newest quota this process's own requests on the route reported in band, under the credential the route spends
	 * now: a Codex stream event for the request's ChatGPT account, Anthropic headers for the OAuth profile (#423).
	 */
	function streamedRouteQuota(
		connection: ConnectionDescriptor,
		runtime: RuntimeDescriptor,
		nowMs: number,
	): { snapshot: UsageSnapshot; source: BudgetPoolView["source"] } | null {
		return streamedRouteQuotaFor(providers, connection, runtime, nowMs, false);
	}

	/** The running usage poll per quota adapter and credential, and when it began: its wait bound runs from there. */
	const routeQuotaPolls = new Map<string, { startedAtMs: number; answer: Promise<UsageSnapshot | null> }>();
	let routeQuotaCache: QuotaCache | null = null;
	const routeQuotaPollKey = (provider: QuotaProvider, scope: string | null | undefined): string =>
		JSON.stringify([provider.id, scope ?? null]);

	/**
	 * The usage poll for the credential a route spends now: the one already running for that credential, else one new
	 * read through the shared quota cache, which honours its holds and publishes the reading to every process. Keyed by
	 * credential, so a caller after a login change never joins the previous account's poll.
	 */
	function routeQuotaPoll(
		provider: QuotaProvider,
		scope: string | null | undefined,
	): { startedAtMs: number; answer: Promise<UsageSnapshot | null> } {
		const key = routeQuotaPollKey(provider, scope);
		const running = routeQuotaPolls.get(key);
		if (running !== undefined) return running;
		routeQuotaCache ??= createQuotaCache({
			ttlMs: DEFAULT_QUOTA_CACHE_TTL_MS,
			now,
			sharedStatePath: quotaSharedStatePath(),
		});
		const poll = { startedAtMs: now(), answer: routeQuotaCache.resolve(provider).catch(() => null) };
		routeQuotaPolls.set(key, poll);
		void poll.answer.then(() => {
			if (routeQuotaPolls.get(key) === poll) routeQuotaPolls.delete(key);
		});
		return poll;
	}

	/**
	 * The route's poll answer, waiting only out the rest of its ROUTE_QUOTA_POLL_WAIT_MS bound counted from the poll's
	 * own start, so a poll primed at run start costs a later read nothing and no read waits a second full bound. The
	 * answer counts only while the route still spends the credential the poll read for; the poll runs on past the bound.
	 */
	async function awaitRouteQuotaPoll(
		provider: QuotaProvider,
		scope: string | null | undefined,
	): Promise<UsageSnapshot | string> {
		const poll = routeQuotaPoll(provider, scope);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<"late">((resolve) => {
			timer = setTimeout(() => resolve("late"), Math.max(0, poll.startedAtMs + ROUTE_QUOTA_POLL_WAIT_MS - now()));
			timer.unref?.();
		});
		let answer: UsageSnapshot | null | "late";
		try {
			answer = await Promise.race([poll.answer, late]);
		} finally {
			clearTimeout(timer);
		}
		if (answer === "late") return `the quota poll did not answer within ${ROUTE_QUOTA_POLL_WAIT_MS / 1000}s`;
		if (answer === null) return "the quota poll failed";
		if ((await quotaCredentialScope(provider)) !== scope) return "the route's credential changed during the quota poll";
		return answer;
	}

	/** The chat route by the effective settings, or null when there is none. */
	function chatQuotaRoute(): { connection: ConnectionDescriptor; runtime: RuntimeDescriptor } | null {
		const effective = getEffectiveSettings();
		const connection = providers.getConnection(effective ? (mainRoute(effective)?.connection ?? "") : "");
		const runtime = connection === null ? null : providers.getRuntime(connection.runtime);
		return connection === null || runtime === null ? null : { connection, runtime };
	}

	/**
	 * S16: start the chat route's one bounded usage poll off the turn path when its shared reading is not fresh, so a
	 * headless run's first budget read finds the answer held or waits only out the rest of the bound. Never a model call.
	 */
	function primeRouteQuota(): void {
		const route = chatQuotaRoute();
		const provider = route === null ? "no chat route" : routeQuotaProvider(route.connection, route.runtime);
		if (typeof provider === "string") return;
		void quotaCredentialScope(provider).then((scope) => {
			const shared = sharedRouteQuota(provider, scope, now());
			if (typeof shared === "string" || !shared.fresh) routeQuotaPoll(provider, scope);
		});
	}

	/**
	 * The chat route's pool as `context(scope="budget")` shows it: a fresh shared poll reading first, else this
	 * process's own fresh in-band reading (a headless run that just heard from the provider, a denial included), and
	 * only with neither the route's usage poll (the one primed at run start, else one started here) within the rest of
	 * its bound. With none fresh, the newest held reading marked not fresh. Age and freshness come from each reading's
	 * own as-of time, never from this read.
	 */
	async function routeQuotaPool(
		connection: ConnectionDescriptor,
		runtime: RuntimeDescriptor,
	): Promise<BudgetPoolView | { status: "none"; reason: string }> {
		const provider = routeQuotaProvider(connection, runtime);
		const held: BudgetPoolView[] = [];
		let reason = typeof provider === "string" ? provider : "no quota reading";
		const hold = (view: BudgetPoolView | string): BudgetPoolView | null => {
			if (typeof view === "string") reason = view;
			else if (view.fresh) return view;
			else held.push(view);
			return null;
		};
		const scope = typeof provider === "string" ? undefined : await quotaCredentialScope(provider);
		if (typeof provider !== "string") {
			const shared = hold(sharedRouteQuota(provider, scope, now()));
			if (shared !== null) return shared;
		}
		const streamed = streamedRouteQuota(connection, runtime, now());
		if (streamed !== null) {
			const view = budgetPoolView(streamed.snapshot, now(), STREAM_QUOTA_TTL_MS, streamed.source);
			const fresh = hold(view.status === "reading" ? view : view.reason);
			if (fresh !== null) return fresh;
		}
		if (typeof provider !== "string") {
			const answer = await awaitRouteQuotaPoll(provider, scope);
			const view = typeof answer === "string" ? answer : budgetPoolView(answer, now(), DEFAULT_QUOTA_CACHE_TTL_MS, "poll");
			const polled = hold(typeof view === "string" || view.status === "reading" ? view : view.reason);
			if (polled !== null) return polled;
		}
		held.sort((left, right) => Date.parse(right.observedAt) - Date.parse(left.observedAt));
		return held[0] ?? { status: "none", reason };
	}

	return {
		chatQuotaRoute,
		primeRouteQuota,
		routeQuotaPool,
	};
}
