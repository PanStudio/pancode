// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { HealthV1, QuotaStateV1 } from "../../../core/telemetry/dto.js";
import { TELEMETRY_DTO_VERSION } from "../../../core/telemetry/dto-refs.js";
import type { EconomyUnit } from "../../../core/telemetry/economy.js";
import type { TelemetryRecord } from "../../../core/telemetry/envelope.js";
import type { EventPayload } from "../../../core/telemetry/events.js";
import type { Fact } from "../../../core/telemetry/fact.js";
import { telemetryProducerHealth } from "../../../core/telemetry/producer.js";
import { renderFact } from "../../../core/telemetry/render.js";
import type { QuotaAccess, QuotaQualification } from "../../../core/telemetry/schemas.js";
import { observedQuotaReadings, STREAM_QUOTA_TTL_MS } from "../../quota/observed.js";
import { quotaReadingFingerprint, quotaReadingFromSnapshot } from "../../quota/reading.js";
import { openCallJournalHealth } from "../call-journal.js";
import { TELEMETRY_FOLD_VERSION } from "../folds.js";
import type { AccountQuota } from "../read-model-quota.js";
import { quotaAccount, quotaAccountDetails, reconcileQuotaAccounts } from "../read-model-quota.js";

type QuotaRow = QuotaStateV1["providers"][number];
type QuotaReadRecord = Extract<TelemetryRecord, { k: "quota.read" }>;

/** True when a failed reading says exactly what its account's newest held reading said (#434). */
export function repeatsNewestReading(held: Iterable<TelemetryRecord>, record: QuotaReadRecord): boolean {
	if (record.data.status === "ok") return false;
	const account = quotaAccount(record.data);
	let newest: QuotaReadRecord | undefined;
	for (const candidate of held)
		if (
			candidate.k === "quota.read" &&
			quotaAccount(candidate.data) === account &&
			(newest === undefined || candidate.data.observedAt >= newest.data.observedAt)
		)
			newest = candidate;
	return newest !== undefined && quotaReadingFingerprint(newest.data) === quotaReadingFingerprint(record.data);
}

const utc = (value: string | null | undefined): string | null => {
	const ms = value ? Date.parse(value) : Number.NaN;
	return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};

const localCount = (value: number) => {
	const fact: Fact<number> = { kind: "measured", value, source: "local-count" };
	return { fact, display: renderFact(fact) };
};

/** A quota window's label with its model or product scope, as the v1 usage read's surfaces word it. */
function scopedQuotaLabel(label: string, scope: string | undefined): string {
	return scope ? `${label} (${scope})` : label;
}

export function buildQuotaState(accounts: Map<string, AccountQuota>, provider?: string): QuotaStateV1 {
	const now = Date.now();
	const windows = (
		readings: ReadonlyArray<{
			key: string;
			label?: string;
			scope?: string;
			usedPct: Fact<number>;
			resetsAt?: string | null;
			unit?: EconomyUnit;
			durationSeconds?: number;
			access?: QuotaAccess;
			unlimited?: true;
			qualification?: QuotaQualification;
		}>,
		labels: ReadonlyMap<string, string>,
		consumed: ReadonlyMap<string, Fact<number>> | undefined,
	): QuotaRow["windows"] =>
		readings.map((window) => {
			const value = "value" in window.usedPct ? window.usedPct.value : 0;
			const fact: Fact<number> =
				Number.isFinite(value) && value >= 0 && value <= 100 ? window.usedPct : { kind: "unknown", reason: "unsupported" };
			const delta = consumed?.get(window.key);
			return {
				key: window.key,
				label: window.label ? scopedQuotaLabel(window.label, window.scope) : (labels.get(window.key) ?? null),
				scope: window.scope ?? null,
				usedPct: { fact, display: renderFact(fact, "percent") },
				resetsAt: utc(window.resetsAt),
				unit: window.unit ?? null,
				durationSeconds: window.durationSeconds ?? null,
				access: window.access ?? "unknown",
				...(window.unlimited ? { unlimited: true as const } : {}),
				...(window.qualification === undefined ? {} : { qualification: window.qualification }),
				...(delta ? { consumedPct: { fact: delta, display: renderFact(delta, "percent") } } : {}),
			};
		});
	// The process's own readings: every quota cache reports here, and stream observations land here (#423).
	let rows: QuotaRow[] = observedQuotaReadings(now).map(({ snapshot, stale, source, validForMs }) => {
		const reading = quotaReadingFromSnapshot(
			stale ? { ...snapshot, stale } : snapshot,
			utc(snapshot.fetchedAt) ?? new Date(now).toISOString(),
			validForMs,
		);
		return {
			provider: snapshot.providerId,
			...quotaAccountDetails(reading),
			source,
			observedAt: utc(snapshot.fetchedAt),
			stale,
			// The journaled shape, so a percent-less allowance reads here as it does from the journal.
			windows: windows(reading.windows, new Map(), accounts.get(snapshot.providerId)?.consumed),
		};
	});
	// This host's journaled readings: an earlier process's last sight of an account, and any reading newer than
	// what this process holds. The newer observation of an account wins (#434).
	for (const [account, { reading, consumed }] of accounts) {
		const observedAt = utc(reading.observedAt);
		const held = rows.filter((row) => row.provider === account);
		if (observedAt === null || held.some((row) => row.observedAt !== null && row.observedAt >= observedAt)) continue;
		const labels = new Map(
			held.flatMap((row) => row.windows.flatMap((window) => (window.label ? [[window.key, window.label]] : []))),
		);
		rows = [
			...rows.filter((row) => row.provider !== account),
			{
				provider: account,
				...quotaAccountDetails(reading),
				source: reading.source,
				observedAt,
				stale: reading.stale === true || now - Date.parse(observedAt) >= STREAM_QUOTA_TTL_MS,
				windows: windows(reading.windows, labels, consumed),
			},
		];
	}
	return {
		v: TELEMETRY_DTO_VERSION,
		foldVersion: TELEMETRY_FOLD_VERSION,
		generatedAt: new Date(now).toISOString(),
		kind: "quota",
		providers: reconcileQuotaAccounts(rows.sort((a, b) => a.provider.localeCompare(b.provider)))
			.filter((row) => row.status !== "no_credentials" && (provider === undefined || row.credentials.includes(provider)))
			.sort((a, b) => a.provider.localeCompare(b.provider) || a.source.localeCompare(b.source)),
	} satisfies QuotaStateV1;
}

export function buildHealthState(window: EventPayload<"health.sampled">["loopLag"] | undefined): HealthV1 {
	const producer = telemetryProducerHealth();
	const lag = (ms: number | undefined) => {
		const fact: Fact<number> =
			ms === undefined
				? { kind: "unknown", reason: "not-observed" }
				: { kind: "measured", value: ms, source: "local-clock" };
		return { fact, display: renderFact(fact, "duration") };
	};
	return {
		v: TELEMETRY_DTO_VERSION,
		foldVersion: TELEMETRY_FOLD_VERSION,
		generatedAt: new Date().toISOString(),
		kind: "health",
		journals: openCallJournalHealth()
			.sort((a, b) => a.owner.localeCompare(b.owner))
			.map(({ owner, health }) => ({
				owner,
				queueDepth: localCount(health.queueDepth),
				persisted: localCount(health.persisted),
				dropped: localCount(health.dropped),
				invalid: localCount(health.invalid),
				filtered: localCount(health.filtered),
				writeErrors: localCount(health.writeErrors),
			})),
		producer: {
			unownedRecords: localCount(producer.unownedRecords),
			sinkFailures: localCount(producer.sinkFailures),
		},
		loopLag: {
			p50: lag(window?.p50Ms),
			p99: lag(window?.p99Ms),
			max: lag(window?.maxMs),
			...(window?.longest !== undefined ? { longest: { label: window.longest.label, ms: lag(window.longest.ms) } } : {}),
		},
	} satisfies HealthV1;
}
