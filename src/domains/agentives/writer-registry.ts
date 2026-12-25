// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The host's hold on the ledgers this process writes: one `AgentLedger` per ledger id and root per process, opened
 * once, followed by the live view services, and released once it holds no open collective. A surface in another
 * process reads the files (`readLedgerSource`); only this registry writes.
 */
import { rmSync } from "node:fs";
import type { FlowRestrictionSet } from "../../core/flow-restrictions.js";
import { liveSessionView } from "../../lib/heartbeat/heartbeat.js";
import type { LedgerEntry } from "../../lib/worker-wire/agentives.js";
import type { LedgerDelivery } from "../../lib/worker-wire/peer-data.js";
import type { LedgerReader } from "./audience.js";
import { boardContributions } from "./board.js";
import { createPeerDelivery, type PeerDelivery } from "./delivery.js";
import { type CollectiveView, foldLedger } from "./fold.js";
import { AgentLedger } from "./ledger.js";
import { agentivesRoot, ledgerDir, ledgerFilesVersion, listLedgerIds } from "./segment.js";
import type { LedgerSource } from "./store.js";
import { readAgentLedgerFiles } from "./store.js";
import { visibleEntries } from "./view.js";
import { workspaceKeyOf } from "./workspace.js";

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
export function hostLedger(id: string, root?: string, cwd?: string): Promise<AgentLedger> {
	const key = registryKey(id, root);
	const effectiveCwd = cwd ?? (root === undefined ? liveSessionView(id)?.record.cwd : undefined);
	const workspace = workspaceKeyOf(effectiveCwd) ?? undefined;
	let pending = opened.get(key);
	if (pending === undefined) {
		pending = (closing.get(key)?.catch(() => undefined) ?? Promise.resolve())
			.then(() =>
				AgentLedger.open({
					ledger: id,
					owned: () => true,
					...(root === undefined ? {} : { root }),
					...(workspace === undefined ? {} : { workspace }),
				}),
			)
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
		return pending;
	}
	if (effectiveCwd === undefined) return pending;
	const existing = live.get(key);
	if (existing !== undefined) {
		existing.bindWorkspace(effectiveCwd);
		return pending;
	}
	return pending.then((ledger) => {
		ledger.bindWorkspace(effectiveCwd);
		return ledger;
	});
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

/** One ledger's files as last read for a workspace; `source` is null when they name another workspace. */
interface WorkspaceRead {
	version: string;
	source: LedgerSource | null;
}
/** What each ledger last read as for one workspace: every worker prompt asks again, and nearly every ledger is finished. */
let workspaceReads = { key: "", ledgers: new Map<string, WorkspaceRead>() };

/** Ledger `id` as it reads for the workspace `target`, from its last read while its files are unchanged. */
function readForWorkspace(id: string, root: string, target: string): LedgerSource | null {
	const key = `${root}\n${target}`;
	if (workspaceReads.key !== key) workspaceReads = { key, ledgers: new Map() };
	const version = ledgerFilesVersion(ledgerDir(id, root));
	let read = workspaceReads.ledgers.get(id);
	if (read?.version !== version) {
		const scan = readAgentLedgerFiles(id, root);
		read = { version, source: (scan.workspace ?? target) === target ? scan : null };
		workspaceReads.ledgers.set(id, read);
	}
	return read.source;
}

/** Read the workspace's ledgers ahead of the prompt that shows them, one per turn of the event loop so keys get through. */
export async function warmWorkspaceLedgers(cwd: string): Promise<void> {
	const target = workspaceKeyOf(cwd);
	if (target === null) return;
	const root = agentivesRoot();
	for (const id of listHostLedgerIds(root)) {
		await new Promise<void>((resolve) => setImmediate(resolve));
		try {
			if (heldLedger(id, root) === undefined) readForWorkspace(id, root, target);
		} catch {
			// The prompt's own read meets the same ledger and skips it.
		}
	}
}

/**
 * Read-only ledgers belonging to the same canonical workspace as `options.cwd`, excluding `options.excludeLedger`.
 * Fails closed when `options.cwd` resolves to no trusted workspace or a candidate ledger has no matching workspace.
 */
export function readWorkspaceLedgers(options: { cwd: string; excludeLedger?: string; root?: string }): LedgerSource[] {
	const target = workspaceKeyOf(options.cwd);
	if (target === null) return [];
	const root = options.root ?? agentivesRoot();
	const matched: LedgerSource[] = [];
	const ids = new Set(listHostLedgerIds(root));
	for (const id of workspaceReads.ledgers.keys()) if (!ids.has(id)) workspaceReads.ledgers.delete(id);
	for (const id of ids) {
		if (id === options.excludeLedger) continue;
		let source: LedgerSource | null = heldLedger(id, root)?.source ?? null;
		if (source === null) {
			try {
				source = readForWorkspace(id, root, target);
			} catch {
				continue;
			}
			if (source === null) continue;
		}
		const sourceWorkspace: string | null =
			source.workspace ?? (options.root === undefined ? workspaceKeyOf(liveSessionView(id)?.record.cwd) : null);
		if (sourceWorkspace === target) matched.push(source);
	}
	return matched;
}

/**
 * Shared board entries visible across workspace sessions for each source that has at least one shown contribution.
 * Omitting `flowAdmits` excludes every flow-restricted entry.
 */
export function workspaceSharedEntries(
	sources: ReadonlyArray<LedgerSource>,
	flowAdmits?: (set: FlowRestrictionSet) => boolean,
): Array<{ ledger: string; entries: LedgerEntry[] }> {
	const reader: LedgerReader = {
		role: "member",
		collective: "__workspace__",
		member: "m0",
		...(flowAdmits === undefined ? {} : { flowAdmits }),
	};
	const shared: Array<{ ledger: string; entries: LedgerEntry[] }> = [];
	for (const source of sources) {
		const entries = visibleEntries(source, reader);
		if (boardContributions(entries) > 0) shared.push({ ledger: source.ledger, entries });
	}
	return shared;
}

/**
 * Flush and drop this process's writer once nothing it holds is still open. One that never appended holds nothing: an
 * open collective is then another process's, and keeping the writer would show this process old facts.
 */
export async function releaseHostLedger(id: string, root?: string): Promise<void> {
	const key = registryKey(id, root);
	const ledger = live.get(key);
	if (ledger === undefined) return;
	// A caller already resumed with this writer records its collective within the current tick; wait that out.
	await new Promise<void>((resolve) => setImmediate(resolve));
	const holds = ledger.state === "open" && ledger.appended && holdsOpenCollective(ledger);
	if (live.get(key) !== ledger || holds) return;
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
	return ledger.collectiveViews().some((view) => view.close === undefined);
}
