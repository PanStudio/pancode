// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Live coding-peer pane rows for the in-process Agents hub.
 *
 * Projects PanCode-owned handoff panes (`kind === "peer"` or label ending in the handoff suffix)
 * into `DispatchBoardRow` entries so workers, collectives, and interactive peer panes share one
 * Needs input / Running / Completed view. When panes are inactive (plain terminal, editor
 * terminal, SSH, panes off), this returns an empty list with zero host calls.
 */

import type { MuxContract, MuxPaneRecord } from "../domains/panes/index.js";
import { PANE_HANDOFF_LABEL_SUFFIX } from "../domains/panes/operations.js";
import type { DispatchBoardRow, DispatchPeerView } from "./dispatch-row-model.js";

type PeerAgentState = NonNullable<Awaited<ReturnType<MuxContract["paneAgent"]>>>["state"];

const PEER_POLL_MIN_MS = 2_000;
const PEER_AGENT_RPC_MS = 800;

interface CachedPeerState {
	agent: string | null;
	state: DispatchPeerView["state"];
	checkedAt: number;
}

function isPeerPane(record: MuxPaneRecord): boolean {
	return record.kind === "peer" || record.label.endsWith(PANE_HANDOFF_LABEL_SUFFIX);
}

function peerShortLabel(record: MuxPaneRecord): string {
	const raw = record.name ?? record.label;
	return raw.endsWith(PANE_HANDOFF_LABEL_SUFFIX) ? raw.slice(0, -PANE_HANDOFF_LABEL_SUFFIX.length).trim() : raw;
}

function mapPeerState(state: PeerAgentState): DispatchPeerView["state"] {
	if (state === "blocked") return "blocked";
	if (state === "idle") return "idle";
	if (state === "working") return "running";
	return "unknown";
}

interface AgentsPeerRowsSource {
	rows(): DispatchBoardRow[];
	refresh(): void;
	hasLivePeers(): boolean;
	badgeCounts(): { running: number; needsInput: number };
	version(): number;
}

export function createAgentsPeerRowsSource(options: {
	mux?: MuxContract;
	requestRender: () => void;
}): AgentsPeerRowsSource {
	const cache = new Map<string, CachedPeerState>();
	const inFlight = new Set<string>();
	let changeVersion = 0;
	let lastPeerIdKey = "";

	const livePeers = (): ReadonlyArray<MuxPaneRecord> => {
		const mux = options.mux;
		if (!mux?.available()) return [];
		return mux.list().filter(isPeerPane);
	};

	const syncPeerKey = (peers: ReadonlyArray<MuxPaneRecord>): void => {
		const key = peers.map((record) => record.ref.paneId).join(",");
		if (key !== lastPeerIdKey) {
			lastPeerIdKey = key;
			changeVersion += 1;
		}
	};

	const refresh = (): void => {
		const mux = options.mux;
		if (!mux?.available()) return;
		const now = Date.now();
		const peers = livePeers();
		syncPeerKey(peers);
		const liveIds = new Set(peers.map((record) => record.ref.paneId));
		let pruned = false;
		for (const id of cache.keys()) {
			if (!liveIds.has(id)) {
				cache.delete(id);
				pruned = true;
			}
		}
		if (pruned) {
			changeVersion += 1;
			options.requestRender();
		}
		for (const record of peers) {
			const paneId = record.ref.paneId;
			const previous = cache.get(paneId);
			if (inFlight.has(paneId) || (previous !== undefined && now - previous.checkedAt < PEER_POLL_MIN_MS)) continue;
			inFlight.add(paneId);
			void mux
				.paneAgent(paneId, { timeoutMs: PEER_AGENT_RPC_MS })
				.then((result) => {
					const next: CachedPeerState = {
						agent: result?.agent ?? null,
						state: result === null ? "unknown" : mapPeerState(result.state),
						checkedAt: Date.now(),
					};
					const changed = previous?.state !== next.state || previous?.agent !== next.agent;
					cache.set(paneId, next);
					if (changed) {
						changeVersion += 1;
						options.requestRender();
					}
				})
				.catch(() => {
					// Pane closed or host busy while polling; leave last known state until next tick.
				})
				.finally(() => {
					inFlight.delete(paneId);
				});
		}
	};

	const rows = (): DispatchBoardRow[] => {
		const peers = livePeers();
		syncPeerKey(peers);
		if (peers.length === 0) return [];
		const now = Date.now();
		const labelCounts = new Map<string, number>();
		for (const record of peers) {
			const label = peerShortLabel(record);
			labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
		}
		return peers.map((record): DispatchBoardRow => {
			const paneId = record.ref.paneId;
			const cached = cache.get(paneId);
			const state = cached?.state ?? "running";
			const label = peerShortLabel(record);
			const duplicate = (labelCounts.get(label) ?? 0) > 1;
			const displayLabel = duplicate ? `${label} [${paneId}]` : label;
			return {
				runId: `peer:${paneId}`,
				agentId: `peer ${displayLabel}`,
				runtimeKind: "subprocess",
				runtimeId: "pane-peer",
				connectionId: "pane",
				wireModelId: cached?.agent ?? "peer",
				status: "running",
				elapsedMs: Math.max(0, now - record.openedAt),
				usage: { kind: "unavailable" },
				ttft: null,
				lastContextTokens: null,
				taskSummary: state === "blocked" ? "waiting on operator input in peer pane" : "interactive peer pane",
				peer: {
					paneId,
					label: displayLabel,
					agent: cached?.agent ?? null,
					state,
				},
			};
		});
	};

	const hasLivePeers = (): boolean => livePeers().length > 0;

	const badgeCounts = (): { running: number; needsInput: number } => {
		const peers = livePeers();
		syncPeerKey(peers);
		let running = 0;
		let needsInput = 0;
		for (const record of peers) {
			if (cache.get(record.ref.paneId)?.state === "blocked") needsInput += 1;
			else running += 1;
		}
		return { running, needsInput };
	};

	const version = (): number => {
		syncPeerKey(livePeers());
		return changeVersion;
	};

	return { rows, refresh, hasLivePeers, badgeCounts, version };
}
