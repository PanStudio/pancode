// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { TelemetryTopic } from "../../../core/telemetry/dto-refs.js";
import type { TelemetryRecord } from "../../../core/telemetry/envelope.js";
import type { EventPayload } from "../../../core/telemetry/events.js";
import type { CallJournalRead } from "../call-journal.js";
import { appendPersistedTelemetry, subscribePersistedTelemetry } from "../call-journal.js";
import { telemetryProcessId } from "../process-journal.js";
import type { AccountQuota } from "../read-model-quota.js";
import { foldAccountQuota } from "../read-model-quota.js";
import type { QuotaWindowScan } from "../read-model-sources.js";
import { sessionAccountQuotaWindow } from "../read-model-sources.js";
import { repeatsNewestReading } from "./reports.js";

/** The newest health window this process journaled, while a reader follows its process journal (#434 §14). */
interface ProcessFollowState {
	off: () => void;
	health: { at: string; data: EventPayload<"health.sampled"> } | null;
	/** Quota readings by record id: this host's process journals as the seed read them, then this process's appends. */
	quota: Map<string, TelemetryRecord>;
	accounts: { size: number; folded: Map<string, AccountQuota> } | null;
	/** Whether the host's earlier process journals were asked for; only a quota reader needs them. */
	hostSeeded: boolean;
}

export interface ProcessFollowDeps {
	loadHostQuotaRecords: () => Promise<TelemetryRecord[] | undefined>;
	onQuotaUpdated: () => void;
	markDirty: (topics: Iterable<TelemetryTopic>) => void;
}

export interface ProcessFollower {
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
			quota: new Map(),
			accounts: null,
			hostSeeded: false,
		};
		follow.off = subscribePersistedTelemetry(`process:${telemetryProcessId()}`, (_owner, event) => {
			if (event.kind !== "appended") return;
			const read: CallJournalRead = { records: [], skipped: 0, damaged: 0 };
			appendPersistedTelemetry(read, event);
			for (const { record } of read.records) {
				if (record.k === "quota.read") {
					// A failed poll that repeats its account's newest reading changes no view; admitting it marked the
					// session dirty, and a surface that re-reads quota on that update polled in a closed loop.
					if (repeatsNewestReading(follow.quota.values(), record)) continue;
					follow.quota.set(record.id, record);
					deps.onQuotaUpdated();
					deps.markDirty(["quota"]);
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
				for (const record of records) follow.quota.set(record.id, record);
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
			return current?.quota.values() ?? [];
		},
		/** Each account's newest journaled reading and its window deltas, refolded only when a reading arrived. */
		journaledAccounts() {
			const follow = followProcess();
			seedHostQuota(follow);
			if (follow.accounts?.size !== follow.quota.size)
				follow.accounts = { size: follow.quota.size, folded: foldAccountQuota([...follow.quota.values()]) };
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

export interface QuotaWindowNode {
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
