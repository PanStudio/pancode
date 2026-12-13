// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { TelemetryTopic } from "../../../core/telemetry/dto-refs.js";
import type { TelemetryRecord } from "../../../core/telemetry/envelope.js";
import type { EventPayload } from "../../../core/telemetry/events.js";
import { subscribePersistedTelemetry } from "../call-journal.js";
import { telemetryProcessId } from "../process-journal.js";
import type { AccountQuota } from "../read-model-quota.js";
import { foldAccountQuota, quotaAccount } from "../read-model-quota.js";
import type { QuotaWindowScan } from "../read-model-sources.js";
import { sessionAccountQuotaWindow } from "../read-model-sources.js";
import { repeatsNewestReading } from "./reports.js";

type QuotaReadRecord = Extract<TelemetryRecord, { k: "quota.read" }>;

/**
 * Two newest readings per identity preserve foldAccountQuota's newest + previous delta; the per-account cap bounds
 * memory under identity churn.
 */
const MAX_READINGS_PER_IDENTITY = 2;
const MAX_READINGS_PER_ACCOUNT = 16;
const QUOTA_RESET_DRIFT_MS = 5 * 60_000;

const compareString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const compareQuotaRecord = (a: QuotaReadRecord, b: QuotaReadRecord): number =>
	compareString(a.data.observedAt, b.data.observedAt) || compareString(a.t, b.t) || compareString(a.id, b.id);

const quotaIdentityKey = (record: QuotaReadRecord): string => {
	const pseudonym = record.data.accountPseudonym ?? "";
	return `${pseudonym.length}:${pseudonym}:${record.data.account ?? ""}`;
};

function sameQuotaIdentity(a: QuotaReadRecord["data"], b: QuotaReadRecord["data"]): boolean {
	if (a.accountPseudonym !== undefined || b.accountPseudonym !== undefined)
		return (
			a.accountPseudonym === b.accountPseudonym &&
			(a.account === undefined || b.account === undefined || a.account === b.account)
		);
	return a.account !== undefined && a.account === b.account;
}

function hasActiveQuotaWindow(record: QuotaReadRecord, newestObservedMs: number): boolean {
	if (!Number.isFinite(newestObservedMs)) return false;
	const cutoff = newestObservedMs - QUOTA_RESET_DRIFT_MS;
	const rootReset = record.data.resetsAt !== undefined ? Date.parse(record.data.resetsAt) : Number.NaN;
	if (Number.isFinite(rootReset) && rootReset >= cutoff) return true;
	return record.data.windows.some((window) => {
		if (window.resetsAt === undefined) return false;
		const resetMs = Date.parse(window.resetsAt);
		return Number.isFinite(resetMs) && resetMs >= cutoff;
	});
}

/** The newest health window this process journaled, while a reader follows its process journal (#434 §14). */
interface ProcessFollowState {
	off: () => void;
	health: { at: string; data: EventPayload<"health.sampled"> } | null;
	/** Bounded per-account quota readings, sorted oldest-to-newest by observedAt, t, and id (#434). */
	quotaByAccount: Map<string, QuotaReadRecord[]>;
	/** Monotonic revision incremented whenever a quota reading is admitted. */
	quotaVersion: number;
	accounts: { version: number; folded: Map<string, AccountQuota> } | null;
	/** Whether the host's earlier process journals were asked for; only a quota reader needs them. */
	hostSeeded: boolean;
}

function admitQuotaReading(follow: ProcessFollowState, record: QuotaReadRecord): boolean {
	const account = quotaAccount(record.data);
	const existing = follow.quotaByAccount.get(account);
	if (existing?.some((held) => held.id === record.id)) return false;
	const candidates = existing ? [...existing, record] : [record];
	candidates.sort(compareQuotaRecord);
	const newest = candidates.at(-1) as QuotaReadRecord;
	const newestObservedMs = Date.parse(newest.data.observedAt);
	const perIdentity = new Map<string, number>();
	const keptSet = new Set<QuotaReadRecord>();
	const keep = (candidate: QuotaReadRecord): void => {
		if (keptSet.has(candidate)) return;
		keptSet.add(candidate);
		const identity = quotaIdentityKey(candidate);
		perIdentity.set(identity, (perIdentity.get(identity) ?? 0) + 1);
	};
	// Keep the account's newest reading and its matching predecessor so live and cold folds compute the same delta.
	keep(newest);
	for (let index = candidates.length - 2; index >= 0; index -= 1) {
		const candidate = candidates[index] as QuotaReadRecord;
		if (sameQuotaIdentity(candidate.data, newest.data)) {
			keep(candidate);
			break;
		}
	}
	for (let index = candidates.length - 1; index >= 0 && keptSet.size < MAX_READINGS_PER_ACCOUNT; index -= 1) {
		const candidate = candidates[index] as QuotaReadRecord;
		if (keptSet.has(candidate)) continue;
		const identity = quotaIdentityKey(candidate);
		if ((perIdentity.get(identity) ?? 0) >= MAX_READINGS_PER_IDENTITY) continue;
		keep(candidate);
	}
	// Preserve one baseline per identity whose reset window is still active so identity churn cannot erase a delta.
	for (let index = candidates.length - 1; index >= 0; index -= 1) {
		const candidate = candidates[index] as QuotaReadRecord;
		const identity = quotaIdentityKey(candidate);
		if ((perIdentity.get(identity) ?? 0) > 0) continue;
		if (hasActiveQuotaWindow(candidate, newestObservedMs)) keep(candidate);
	}
	if (!keptSet.has(record)) return false;
	const kept = candidates.filter((candidate) => keptSet.has(candidate));
	follow.quotaByAccount.set(account, kept);
	follow.quotaVersion += 1;
	return true;
}

function retainedQuota(follow: ProcessFollowState): QuotaReadRecord[] {
	const records: QuotaReadRecord[] = [];
	for (const group of follow.quotaByAccount.values()) records.push(...group);
	return records;
}

interface ProcessFollowDeps {
	loadHostQuotaRecords: () => Promise<TelemetryRecord[] | undefined>;
	onQuotaUpdated: (records?: Iterable<TelemetryRecord>) => void;
	markDirty: (topics: Iterable<TelemetryTopic>) => void;
}

interface ProcessFollower {
	ensure(): void;
	quotaValues(): Iterable<TelemetryRecord>;
	journaledAccounts(): Map<string, AccountQuota>;
	loopLag(): EventPayload<"health.sampled">["loopLag"] | undefined;
	stop(): void;
}

export function createProcessFollower(deps: ProcessFollowDeps): ProcessFollower {
	let current: ProcessFollowState | null = null;

	const followProcess = (): ProcessFollowState => {
		if (current) return current;
		const follow: ProcessFollowState = {
			off: () => {},
			health: null,
			quotaByAccount: new Map(),
			quotaVersion: 0,
			accounts: null,
			hostSeeded: false,
		};
		follow.off = subscribePersistedTelemetry(`process:${telemetryProcessId()}`, (_owner, event) => {
			if (event.kind !== "appended") return;
			for (const record of event.records) {
				if (record.k === "quota.read") {
					// A failed poll that repeats its account's newest reading changes no view; admitting it marked the
					// session dirty, and a surface that re-reads quota on that update polled in a closed loop.
					const account = quotaAccount(record.data);
					if (repeatsNewestReading(follow.quotaByAccount.get(account)?.at(-1), record)) continue;
					const admitted = admitQuotaReading(follow, record);
					deps.onQuotaUpdated([record]);
					if (admitted) deps.markDirty(["quota"]);
				} else if (record.k === "health.sampled") {
					if (!follow.health || record.t >= follow.health.at) follow.health = { at: record.t, data: record.data };
					deps.markDirty(["health"]);
				}
			}
		});
		current = follow;
		return follow;
	};

	/**
	 * Earlier processes on this host saw the account too; their readings are the baseline a delta needs (#434). The seed
	 * reads every process journal this host kept, so it waits for the first quota reader: a headless run or an ACP turn
	 * that never shows quota would otherwise read and validate the whole process history on every launch. A session's
	 * own account readings come from its seed's journals, which `withAccountQuota` bounds to the session's window.
	 */
	const seedHostQuota = (follow: ProcessFollowState): void => {
		if (follow.hostSeeded) return;
		follow.hostSeeded = true;
		void deps
			.loadHostQuotaRecords()
			.then((records) => {
				if (current !== follow || !records) return;
				let admitted = false;
				for (const record of records) {
					if (record.k === "quota.read" && admitQuotaReading(follow, record)) admitted = true;
				}
				if (!admitted) return;
				deps.onQuotaUpdated();
				deps.markDirty(["quota"]);
			})
			.catch(() => {
				// An unreadable process journal leaves the process's own observations, which quota() always shows.
			});
	};

	return {
		ensure() {
			followProcess();
		},
		quotaValues() {
			return current ? retainedQuota(current) : [];
		},
		/** Each account's newest journaled reading and its window deltas, refolded only when a reading arrived. */
		journaledAccounts() {
			const follow = followProcess();
			seedHostQuota(follow);
			if (follow.accounts?.version !== follow.quotaVersion)
				follow.accounts = { version: follow.quotaVersion, folded: foldAccountQuota(retainedQuota(follow)) };
			return follow.accounts.folded;
		},
		loopLag() {
			return followProcess().health?.data.loopLag;
		},
		stop() {
			current?.off();
			current = null;
		},
	};
}

interface QuotaWindowNode {
	journal: {
		records: TelemetryRecord[];
		windowScan?: { records: TelemetryRecord[]; scan: QuotaWindowScan };
	};
	accountQuota: readonly TelemetryRecord[];
}

export function mergeNodeAccountQuota(node: QuotaWindowNode, processQuota: Iterable<TelemetryRecord>): boolean {
	const journal = node.journal;
	// A live journal grows by pushing onto the same array; a seed merge replaces it and the scan starts over.
	if (journal.windowScan?.records !== journal.records)
		journal.windowScan = {
			records: journal.records,
			scan: { scanned: 0, from: Number.POSITIVE_INFINITY, last: undefined },
		};
	const window = sessionAccountQuotaWindow(journal.records, journal.windowScan.scan);
	const records = new Map(node.accountQuota.map((record) => [record.id, record]));
	for (const record of processQuota) {
		const at = Date.parse(record.t);
		if (window && at >= window.from && at <= window.to) records.set(record.id, record);
	}
	const next = [...records.values()].filter((record) => {
		const at = Date.parse(record.t);
		return window && at >= window.from && at <= window.to;
	});
	if (next.length === node.accountQuota.length && next.every((record, index) => record === node.accountQuota[index]))
		return false;
	node.accountQuota = next;
	return true;
}
