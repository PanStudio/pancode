// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Agent ledger fan-out inside one orchestrator process.
 *
 * Each live worker has a pager that pulls its view from the board under a
 * credit window (protocol 3). The hub only tells pagers the board moved: local
 * commits wake them immediately, and a background refresh observes other
 * processes. It keeps the last board it read so a wake costs no file read per
 * pager.
 *
 * This registry is in-memory and deliberately not persisted. The store holds
 * the durable board; the hub only knows which live subscribers to wake.
 */

import type { AgentLedgerEntry } from "../../lib/worker-wire/protocol.js";
import { readAgentLedger } from "./agent-ledger-store.js";

/** Returns false when the worker can take no more pages, which retires the subscriber. */
export type AgentLedgerWake = () => boolean;

const subscribers = new Map<string, Set<AgentLedgerWake>>();
const boards = new Map<string, { head: number; entries: ReadonlyArray<AgentLedgerEntry> }>();

/** The board as the hub last read it; read now when no subscriber keeps it. */
export function agentLedgerBoard(ledgerId: string): { head: number; entries: ReadonlyArray<AgentLedgerEntry> } {
	const cached = boards.get(ledgerId);
	if (cached !== undefined) return cached;
	const record = readAgentLedger(ledgerId);
	return { head: record?.sequence ?? 0, entries: record?.entries ?? [] };
}

/**
 * Subscribe one run and wake it at once, so its pager starts on the current
 * board regardless of when it spawned. Returns the unsubscribe.
 */
export function subscribeAgentLedger(ledgerId: string, wake: AgentLedgerWake): () => void {
	const existing = subscribers.get(ledgerId) ?? new Set<AgentLedgerWake>();
	existing.add(wake);
	subscribers.set(ledgerId, existing);
	refreshLedger(ledgerId);
	wakeOne(ledgerId, wake);
	startRefresh();

	return () => {
		const set = subscribers.get(ledgerId);
		if (set === undefined) return;
		set.delete(wake);
		if (set.size === 0) {
			subscribers.delete(ledgerId);
			boards.delete(ledgerId);
		}
		stopRefreshIfIdle();
	};
}

/** Wake every subscriber after a local commit, the author's own run included. */
export function publishAgentLedgerEntry(ledgerId: string, _entry: AgentLedgerEntry): void {
	refreshLedger(ledgerId);
}

let refreshTimer: ReturnType<typeof setInterval> | undefined;

function stopRefreshIfIdle(): void {
	if (subscribers.size === 0 && refreshTimer !== undefined) {
		clearInterval(refreshTimer);
		refreshTimer = undefined;
	}
}

function startRefresh(): void {
	if (refreshTimer !== undefined || subscribers.size === 0) return;
	refreshTimer = setInterval(() => {
		for (const id of subscribers.keys()) refreshLedger(id);
	}, 500);
	refreshTimer.unref();
}

function wakeOne(ledgerId: string, wake: AgentLedgerWake): void {
	let alive = false;
	try {
		alive = wake();
	} catch {
		// Broken transports are retired; durable entries remain replayable.
	}
	if (alive) return;
	const set = subscribers.get(ledgerId);
	set?.delete(wake);
	if (set !== undefined && set.size === 0) {
		subscribers.delete(ledgerId);
		boards.delete(ledgerId);
	}
	stopRefreshIfIdle();
}

function refreshLedger(ledgerId: string): void {
	const set = subscribers.get(ledgerId);
	if (set === undefined) return;
	let record: ReturnType<typeof readAgentLedger>;
	try {
		record = readAgentLedger(ledgerId);
	} catch {
		// A transient read failure retries on the next background refresh.
		return;
	}
	const head = record?.sequence ?? 0;
	if (boards.get(ledgerId)?.head === head) return;
	boards.set(ledgerId, { head, entries: record?.entries ?? [] });
	for (const wake of [...set]) wakeOne(ledgerId, wake);
}
