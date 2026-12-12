// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The newest quota reading this process holds for each provider.
 *
 * Every surface builds its own quota service and cache, so no single cache
 * answers "what does PanCode know about this account right now". Each cache
 * reports its reads here, and the background memory budget reads the result
 * without ever spending a usage read of its own. Nothing here fetches.
 */

import type { AnthropicResponseObservation, CodexQuotaObservation } from "../../engine/types.js";
import { parseAnthropicHeaders } from "./anthropic-headers.js";
import { accountPseudonym, codexAccess, withAnthropicEvidence } from "./pool-reading.js";
import { anthropicRateLimitSeverity } from "./severity.js";
import type { UsageSnapshot } from "./types.js";
import { formatPlan } from "./types.js";

interface ObservedEntry {
	/** Last successful read, or null when every read so far failed. */
	snapshot: UsageSnapshot | null;
	latest?: UsageSnapshot;
	storedAtMs: number;
	/** Freshness window of the cache that made the read. */
	ttlMs: number;
	/** Epoch instant a 429 from the usage endpoint said to wait until. */
	retryUntilMs: number | null;
}

/** What one provider's newest reading says, as of the instant asked about. */
interface ObservedQuota {
	snapshot: UsageSnapshot | null;
	/** True when the reading is older than the freshness window of the cache that made it. */
	stale: boolean;
	/** ISO instant a live 429 asked callers to wait until, or null. */
	retryUntil: string | null;
}

const observed = new Map<string, ObservedEntry>();

/** Record one usage read as a cache made it. A failed read keeps the last good snapshot. */
export function noteQuotaRead(snapshot: UsageSnapshot, ttlMs: number, nowMs: number): void {
	const previous = observed.get(snapshot.providerId);
	const readAtMs = Date.parse(snapshot.fetchedAt ?? "");
	if (snapshot.status === "ok") {
		// A cache can receive an older observation. Its poll clock does not renew the evidence.
		observed.set(snapshot.providerId, { snapshot, storedAtMs: readAtMs, ttlMs, retryUntilMs: null });
		return;
	}
	const retryAfterSeconds = snapshot.retryAfterSeconds;
	observed.set(snapshot.providerId, {
		snapshot: previous?.snapshot ?? null,
		latest: snapshot,
		storedAtMs: previous?.storedAtMs ?? nowMs,
		ttlMs: previous?.ttlMs ?? ttlMs,
		retryUntilMs:
			retryAfterSeconds !== null && retryAfterSeconds !== undefined && Number.isFinite(retryAfterSeconds)
				? (Number.isFinite(readAtMs) ? readAtMs : nowMs) + retryAfterSeconds * 1000
				: null,
	});
}

/** The newest reading under one key (a provider id or a Codex account key), or null when this process never read it. */
export function observedQuota(key: string, nowMs: number): ObservedQuota | null {
	const entry = observed.get(key);
	if (entry === undefined) return null;
	const ageMs = nowMs - entry.storedAtMs;
	return {
		snapshot: entry.snapshot,
		stale: entry.snapshot === null || entry.snapshot.stale === true || !(ageMs >= 0 && ageMs < entry.ttlMs),
		retryUntil:
			entry.retryUntilMs !== null && entry.retryUntilMs > nowMs ? new Date(entry.retryUntilMs).toISOString() : null,
	};
}

const codexConnections = new Map<string, string>();
/** How long a stream or response observation reads as current; a journaled reading ages the same way (#434). */
export const STREAM_QUOTA_TTL_MS = 5 * 60_000;

const anthropicConnections = new Map<string, { key: string; authProfile: string | null }>();
const anthropicListeners = new Set<(connectionId: string, snapshot: UsageSnapshot) => void>();

/** #423: consumers share observations without coupling quota storage to an operator surface. */
export function onAnthropicQuotaChange(listener: (connectionId: string, snapshot: UsageSnapshot) => void): () => void {
	anthropicListeners.add(listener);
	return () => {
		anthropicListeners.delete(listener);
	};
}

/** #423: scope inference quota to the connection and sanitized account, independently of sibling CLI logins. */
export function noteAnthropicStreamQuota(
	connectionId: string,
	observation: AnthropicResponseObservation,
	authProfile: string | null,
): void {
	const parsed = parseAnthropicHeaders(observation);
	const storedAtMs = Date.parse(observation.observedAt);
	if (parsed === null || !Number.isFinite(storedAtMs)) return;
	const snapshot = withAnthropicEvidence(parsed, observation.accountScope);
	const key = JSON.stringify(["anthropic-stream", connectionId, authProfile, observation.accountScope]);
	const previous = observed.get(key);
	const previousConnection = observed.get(anthropicConnections.get(connectionId)?.key ?? "");
	if (previous !== undefined && previous.storedAtMs > storedAtMs) return;
	observed.set(key, {
		snapshot,
		storedAtMs,
		ttlMs: STREAM_QUOTA_TTL_MS,
		retryUntilMs:
			snapshot.rateLimit?.status === "rejected"
				? storedAtMs + Math.max(1, observation.retryAfterSeconds ?? STREAM_QUOTA_TTL_MS / 1000) * 1000
				: null,
	});
	if (previousConnection !== undefined && previousConnection.storedAtMs > storedAtMs) return;
	anthropicConnections.set(connectionId, { key, authProfile });
	if (previousConnection?.snapshot?.rateLimit?.status === snapshot.rateLimit?.status) return;
	for (const listener of anthropicListeners) {
		try {
			listener(connectionId, snapshot);
		} catch {
			// #423: an operator notice cannot prevent persistence of provider evidence.
		}
	}
}

export function observedAnthropicQuota(
	connectionId: string,
	nowMs: number,
	authProfile: string | null,
	accountScope?: string,
): ObservedQuota | null {
	const connection = anthropicConnections.get(connectionId);
	const key =
		accountScope === undefined
			? connection?.authProfile === authProfile
				? connection.key
				: undefined
			: JSON.stringify(["anthropic-stream", connectionId, authProfile, accountScope]);
	return key === undefined ? null : observedQuota(key, nowMs);
}

/** #423: only inference using the polled OAuth profile may supersede its cached usage. */
export function anthropicStreamSnapshot(nowMs = Date.now(), authProfile = "anthropic-max"): UsageSnapshot | null {
	let newest: UsageSnapshot | null = null;
	for (const { key, authProfile: observedProfile } of anthropicConnections.values()) {
		if (observedProfile !== authProfile) continue;
		const reading = observedQuota(key, nowMs);
		if (reading?.stale || !reading?.snapshot) continue;
		if (newest === null || Date.parse(reading.snapshot.fetchedAt ?? "") > Date.parse(newest.fetchedAt ?? ""))
			newest = reading.snapshot;
	}
	return newest;
}

export function withAnthropicStreamSnapshot(
	snapshots: ReadonlyArray<UsageSnapshot>,
	nowMs = Date.now(),
): UsageSnapshot[] {
	const streamed = anthropicStreamSnapshot(nowMs);
	return streamed === null
		? [...snapshots]
		: [...snapshots.filter((snapshot) => snapshot.providerId !== "anthropic-max"), streamed];
}

/** #423: notices use the same provider severity as quota presentation and admission. */
export function anthropicQuotaNotice(snapshot: UsageSnapshot): { level: "warning" | "error"; message: string } | null {
	const severity = anthropicRateLimitSeverity(snapshot.rateLimit?.status);
	if (severity !== "warning" && severity !== "critical") return null;
	return {
		level: severity === "critical" ? "error" : "warning",
		message: `Anthropic Max quota: ${snapshot.message ?? snapshot.rateLimit?.status}. Background memory waits for quota to recover.`,
	};
}

function codexKey(connectionId: string, accountScope: string): string {
	return JSON.stringify(["codex-stream", connectionId, accountScope]);
}

/**
 * One codex.rate_limits event as the quota views read it; the journal's quota reading shares its window keys. The pool
 * is the ChatGPT account the request's token names, the same pseudonym the usage poll stamps.
 */
export function codexStreamSnapshot(observation: CodexQuotaObservation): UsageSnapshot {
	const pool = accountPseudonym("chatgpt", observation.accountScope);
	return {
		providerId: "codex",
		displayName: "Codex",
		status: "ok",
		fetchedAt: observation.observedAt,
		plan: formatPlan(observation.plan),
		windows: observation.windows.map((window) => ({
			key:
				window.windowMinutes === 300
					? "session"
					: window.windowMinutes === 10_080
						? "weekly"
						: `minutes-${window.windowMinutes}`,
			label: window.windowMinutes === 300 ? "5h" : window.windowMinutes === 10_080 ? "Weekly" : `${window.windowMinutes}m`,
			usedPct: window.usedPercent,
			resetsAt: window.resetsAt,
			unit: "percent" as const,
			...(Math.round(window.windowMinutes * 60) >= 1 ? { durationSeconds: Math.round(window.windowMinutes * 60) } : {}),
		})),
		credits: observation.credits?.unlimited
			? { display: "Unlimited", usedPct: null, unit: "provider-credits" }
			: observation.credits?.hasCredits && observation.credits.balance !== null
				? { display: observation.credits.balance, usedPct: null, unit: "provider-credits" }
				: null,
		...codexAccess(observation),
		...(pool === undefined ? {} : { accountPseudonym: pool }),
	};
}

/** OAI-1 / #423: keep sibling CLI reads and other connection/account observations separate. */
export function noteCodexStreamQuota(connectionId: string, observation: CodexQuotaObservation): void {
	const key = codexKey(connectionId, observation.accountScope);
	const storedAtMs = Date.parse(observation.observedAt);
	const previous = observed.get(key);
	if (!Number.isFinite(storedAtMs) || (previous && previous.storedAtMs > storedAtMs)) return;
	const current = observed.get(codexConnections.get(connectionId) ?? "");
	observed.set(key, {
		snapshot: codexStreamSnapshot(observation),
		storedAtMs,
		ttlMs: STREAM_QUOTA_TTL_MS,
		retryUntilMs: null,
	});
	if (!current || current.storedAtMs <= storedAtMs) codexConnections.set(connectionId, key);
}

export function observedCodexQuota(
	connectionId: string,
	accountScope: string | null,
	nowMs: number,
): ObservedQuota | null {
	return accountScope === null ? null : observedQuota(codexKey(connectionId, accountScope), nowMs);
}

interface ObservedQuotaReading {
	snapshot: UsageSnapshot;
	stale: boolean;
	source: "poll" | "response-headers" | "stream-event";
	/** The freshness window of the cache or stream that made the reading. */
	validForMs: number;
}

/** Every reading this process holds and how it arrived, for the telemetry read model's quota view (#434 §11). */
export function observedQuotaReadings(nowMs = Date.now()): ObservedQuotaReading[] {
	const anthropicKeys = new Set([...anthropicConnections.values()].map((connection) => connection.key));
	const codexKeys = new Map([...codexConnections].map(([connectionId, key]) => [key, connectionId]));
	return [...observed.keys()].flatMap((key): ObservedQuotaReading[] => {
		const reading = observedQuota(key, nowMs);
		const entry = observed.get(key);
		const latest = entry?.latest;
		if (!reading || !entry || (!reading.snapshot && !latest)) return [];
		const snapshot = latest
			? {
					...latest,
					windows: reading.snapshot?.windows ?? latest.windows,
					credits: reading.snapshot?.credits ?? latest.credits ?? null,
					plan: reading.snapshot?.plan ?? latest.plan ?? null,
					stale: reading.snapshot !== null,
				}
			: (reading.snapshot as UsageSnapshot);
		const codexConnectionId = codexKeys.get(key);
		return codexConnectionId === undefined
			? [
					{
						snapshot,
						stale: snapshot.stale === true || reading.stale,
						source: anthropicKeys.has(key) ? "response-headers" : "poll",
						validForMs: entry.ttlMs,
					},
				]
			: [
					{
						snapshot: { ...snapshot, providerId: `codex:${codexConnectionId}` },
						stale: reading.stale,
						source: "stream-event",
						validForMs: entry.ttlMs,
					},
				];
	});
}

/** Quota views show PanCode stream accounts separately from the sibling Codex CLI login. */
export function codexStreamSnapshots(nowMs = Date.now()): UsageSnapshot[] {
	return [...codexConnections].flatMap(([connectionId, key]) => {
		const reading = observedQuota(key, nowMs);
		return reading?.snapshot
			? [
					{
						...reading.snapshot,
						providerId: `codex:${connectionId}`,
						displayName: `Codex (${connectionId})`,
						stale: reading.stale,
					},
				]
			: [];
	});
}
