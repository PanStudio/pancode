// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The host's hold on the ledgers this process writes: one `AgentLedger` per ledger id and root per process, opened
 * once, followed by the live view services, and released once it holds no open collective. A surface in another
 * process reads the files (`readLedgerSource`); only this registry writes.
 */
import { rmSync } from "node:fs";
import type { LedgerDelivery } from "../../lib/worker-wire/peer-data.js";
import { createPeerDelivery, type PeerDelivery } from "./delivery.js";
import { type CollectiveView, foldLedger } from "./fold.js";
import { AgentLedger } from "./ledger.js";
import { agentivesRoot, ledgerDir, listLedgerIds } from "./segment.js";
import type { LedgerSource } from "./store.js";
import { readAgentLedgerFiles } from "./store.js";

const opened = new Map<string, Promise<AgentLedger>>();
const live = new Map<string, AgentLedger>();
/** Writers still flushing their close; a reopen waits for them, since a second writer on the files fences the first. */
const closing = new Map<string, Promise<void>>();
/** Called with each writer this process opens; the handler it returns runs on every append to that writer. */
type LedgerFollower = (id: string, ledger: AgentLedger) => () => void;
const followers = new Set<LedgerFollower>();

function attachFollower(follow: LedgerFollower, ledger: AgentLedger): void {
	const onAppend = follow(ledger.source.ledger, ledger);
	const stop = ledger.onAppend(() => {
		if (followers.has(follow)) onAppend();
		else stop();
	});
}

/** Subscribe to every host-owned ledger append burst in this process (wakes live view services). */
export function onHostLedgerAppend(listener: (ledger: string, seq: number) => void): () => void {
	const follow: LedgerFollower = (id, ledger) => () => {
		const seq = ledger.source.entries.at(-1)?.seq ?? 0;
		try {
			listener(id, seq);
		} catch {
			// Listener errors stay isolated from the ledger writer.
		}
	};
	followers.add(follow);
	for (const ledger of live.values()) attachFollower(follow, ledger);
	return () => {
		followers.delete(follow);
	};
}

function registryKey(id: string, root: string | undefined): string {
	return `${root ?? agentivesRoot()}\n${id}`;
}

/** This process's writer for a ledger, opened once. `root` overrides `<state>/agentives` for tests. */
export function hostLedger(id: string, root?: string): Promise<AgentLedger> {
	const key = registryKey(id, root);
	let pending = opened.get(key);
	if (pending === undefined) {
		pending = (closing.get(key)?.catch(() => undefined) ?? Promise.resolve())
			.then(() => AgentLedger.open({ ledger: id, owned: () => true, ...(root === undefined ? {} : { root }) }))
			.then(
				(ledger) => {
					live.set(key, ledger);
					for (const follow of followers) attachFollower(follow, ledger);
					return ledger;
				},
				(error: unknown) => {
					opened.delete(key);
					throw error;
				},
			);
		opened.set(key, pending);
	}
	return pending;
}

/** The writer this process already holds, if any. */
export function heldLedger(id: string, root?: string): AgentLedger | undefined {
	return live.get(registryKey(id, root));
}

/**
 * Hand main the messages addressed to it on the ledger `ledgerId` names now, its session's (spec 5.3, bind c). A ledger
 * is followed from the head its first writer here opened at, so nothing an earlier process left is replayed, and each
 * message is offered at most once; `push` decides whether a run is going to take it. Every writer this process holds or
 * later opens is followed, across releases and reopens. Returns the unsubscribe.
 */
export function followMainPeerData(
	ledgerId: () => string | null,
	push: (deliveries: LedgerDelivery[]) => void,
): () => void {
	const followed = new Map<string, { cursor: number; delivery: PeerDelivery }>();
	const follow: LedgerFollower = (id, ledger) => {
		let state = followed.get(id);
		if (state === undefined) {
			const cursor = ledger.source.entries.at(-1)?.seq ?? 0;
			state = { cursor, delivery: createPeerDelivery({ recipient: { kind: "main" }, after: cursor }) };
			followed.set(id, state);
		}
		const current = state;
		return () => {
			const entries = ledger.source.entries;
			let from = entries.length;
			while (from > 0 && (entries[from - 1]?.seq ?? 0) > current.cursor) from -= 1;
			const fresh = entries.slice(from);
			current.cursor = fresh.at(-1)?.seq ?? current.cursor;
			if (id !== ledgerId()) return;
			const deliveries = current.delivery.select(fresh);
			if (deliveries.length > 0) push(deliveries);
		};
	};
	followers.add(follow);
	for (const ledger of live.values()) attachFollower(follow, ledger);
	return () => {
		followers.delete(follow);
	};
}

/** What a reader in any process sees: the live writer's log when this process holds it, otherwise the files. */
export function readLedgerSource(id: string, root?: string): LedgerSource {
	return live.get(registryKey(id, root))?.source ?? readAgentLedgerFiles(id, root);
}

/**
 * One collective as this process sees it: folded from the held writer's source when there is no root, from the files
 * under `root` when there is one.
 */
export function readCollective(id: string, collective: string, root?: string): CollectiveView | undefined {
	const source = root === undefined ? readLedgerSource(id) : readAgentLedgerFiles(id, root);
	return foldLedger(source.entries).collectives.find((entry) => entry.id === collective);
}

/** Every ledger id visible to this process: on disk under `root`, plus any writer held in memory. */
export function listHostLedgerIds(root?: string): string[] {
	const resolvedRoot = root ?? agentivesRoot();
	const prefix = `${resolvedRoot}\n`;
	const ids = new Set(listLedgerIds(resolvedRoot));
	for (const key of live.keys()) {
		if (key.startsWith(prefix)) ids.add(key.slice(prefix.length));
	}
	return [...ids].sort();
}

/** Flush and drop this process's writer once nothing it holds is still open. */
export async function releaseHostLedger(id: string, root?: string): Promise<void> {
	const key = registryKey(id, root);
	const ledger = live.get(key);
	if (ledger === undefined) return;
	// A caller already resumed with this writer records its collective within the current tick; wait that out.
	await new Promise<void>((resolve) => setImmediate(resolve));
	if (live.get(key) !== ledger || (ledger.state === "open" && holdsOpenCollective(ledger))) return;
	const fenced = ledger.state === "fenced";
	live.delete(key);
	opened.delete(key);
	const done = ledger
		.close()
		.catch((error: unknown) => {
			if (!fenced) throw error;
		})
		.finally(() => {
			if (closing.get(key) === done) closing.delete(key);
		});
	closing.set(key, done);
	await done;
}

/** Remove a ledger's files once this process's writer on it is released. False, keeping them, while it holds an open collective. */
export async function deleteLedger(id: string, root?: string): Promise<boolean> {
	const key = registryKey(id, root);
	await releaseHostLedger(id, root);
	if (live.has(key) || opened.has(key)) return false;
	await closing.get(key);
	rmSync(ledgerDir(id, root), { recursive: true, force: true, maxRetries: 3 });
	return true;
}

function holdsOpenCollective(ledger: AgentLedger): boolean {
	return ledger.source.entries.some(
		(entry) => entry.body.kind === "collective.open" && ledger.collective(entry.collective)?.close === undefined,
	);
}
