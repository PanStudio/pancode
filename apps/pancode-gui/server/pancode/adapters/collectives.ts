// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Cold read-only collectives adapter for the GUI reads worker (spec 8, 13 V3).
 *
 * Reads ONLY through V1's `src/session-control/collectives-view.ts` contract and never imports or
 * touches `AgentLedger` or any ledger writer. Live open sessions read collectives over ACP; this
 * adapter backs closed/parked sessions and the standalone `/fleet` collectives list.
 */
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { resolvePancodeDirs } from "../../../../../src/core/xdg.js";
import {
	createCollectivesViewService,
	resolveSessionCollectivesScope,
	type ScopedCollectiveView,
	type CollectivesDeltas as V1Deltas,
	type CollectivesSnapshot as V1Snapshot,
} from "../../../../../src/session-control/collectives-view.js";
import type {
	CollectivesDeltas,
	CollectivesReadRequest,
	CollectivesSnapshot,
	FleetCollectivesResponse,
	ScopedCollective,
} from "../../../contracts/collectives.js";

const MAX_LIST_LEDGERS = 32;

function projectCollective(item: ScopedCollectiveView): ScopedCollective {
	const runLifecycles =
		item.runLifecycles === undefined
			? undefined
			: Object.fromEntries(
					Object.entries(item.runLifecycles).map(([runId, state]) => [
						runId,
						{
							phase: state.phase,
							terminal: state.phase === "ended" || state.phase === "settled",
							...(state.outcome !== null ? { outcome: state.outcome } : {}),
						},
					]),
				);
	return {
		id: item.id,
		ledger: item.ledger,
		status: item.status,
		policy: item.policy,
		opened: item.opened,
		tasks: item.tasks,
		members: item.members.map((member) => {
			const { join, ...rest } = member;
			return {
				...rest,
				...(join
					? {
							join: {
								...join,
								route: { connection: join.route.connection, model: join.route.model },
							},
						}
					: {}),
			};
		}),
		attempts: item.attempts,
		board: item.board,
		round: item.round,
		barriers: item.barriers,
		verdicts: item.verdicts,
		directives: item.directives,
		grants: item.grants,
		stops: item.stops,
		...(item.close !== undefined ? { close: item.close } : {}),
		...(item.collectedBy !== undefined ? { collectedBy: item.collectedBy } : {}),
		told: item.told,
		rights: item.rights,
		...(item.inheritedFrom !== undefined ? { inheritedFrom: item.inheritedFrom.ledger } : {}),
		...(runLifecycles !== undefined ? { runLifecycles } : {}),
	};
}

function projectSnapshot(snap: V1Snapshot): CollectivesSnapshot {
	return {
		ledger: snap.ledger,
		cursor: {
			ledger: snap.cursor.ledger,
			epoch: snap.cursor.epoch,
			seq: snap.cursor.seq,
			...(snap.cursor.inherited !== undefined ? { inherited: { ...snap.cursor.inherited } } : {}),
		},
		audience: "operator",
		collectives: snap.collectives.map(projectCollective),
		...(snap.damage !== undefined && Object.keys(snap.damage).length > 0 ? { damage: { ...snap.damage } } : {}),
	};
}

function projectDeltas(result: V1Deltas): CollectivesDeltas {
	if (result.resync) {
		return { resync: true, ledger: result.ledger, reason: result.reason };
	}
	return {
		resync: false,
		ledger: result.ledger,
		cursor: {
			ledger: result.cursor.ledger,
			epoch: result.cursor.epoch,
			seq: result.cursor.seq,
			...(result.cursor.inherited !== undefined ? { inherited: { ...result.cursor.inherited } } : {}),
		},
		entries: result.entries.map((entry) => ({
			v: entry.v,
			seq: entry.seq,
			id: entry.id,
			at: entry.at,
			ledger: result.ledger,
			collective: entry.collective,
			author: entry.author,
			aud: entry.aud,
			...(entry.task !== undefined ? { task: entry.task } : {}),
			...(entry.to !== undefined ? { to: entry.to } : {}),
			...(entry.refs !== undefined ? { refs: entry.refs } : {}),
			body: entry.body as Record<string, unknown> & { kind: string },
			...(entry.restricted === true ? { restricted: true as const } : {}),
		})),
		more: result.more,
	};
}

function listLedgerIds(root: string): string[] {
	try {
		const entries = readdirSync(root, { withFileTypes: true });
		const ranked: { id: string; mtimeMs: number }[] = [];
		for (const entry of entries) {
			if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
			try {
				const st = statSync(join(root, entry.name));
				ranked.push({ id: entry.name, mtimeMs: st.mtimeMs });
			} catch {
				// Ignore entries removed concurrently while scanning.
			}
		}
		ranked.sort((a, b) => b.mtimeMs - a.mtimeMs || a.id.localeCompare(b.id));
		return ranked.slice(0, MAX_LIST_LEDGERS).map((item) => item.id);
	} catch {
		return [];
	}
}

export function readCollectives(
	request: CollectivesReadRequest,
): CollectivesSnapshot | CollectivesDeltas | FleetCollectivesResponse {
	const stateDir = resolvePancodeDirs().state;
	const root = join(stateDir, "agentives");
	const service = createCollectivesViewService({ root });
	if (request.kind === "session") {
		const scope = resolveSessionCollectivesScope(stateDir, request.sessionId, { role: "coord" });
		return projectSnapshot(service.snapshot(scope));
	}
	if (request.kind === "deltas") {
		const scope = resolveSessionCollectivesScope(stateDir, request.sessionId, { role: "coord" });
		return projectDeltas(service.deltas(scope, request.cursor, request.maxBytes));
	}
	const items: CollectivesSnapshot[] = [];
	for (const ledger of listLedgerIds(root)) {
		try {
			const snap = projectSnapshot(service.snapshot({ ledger, reader: { role: "coord" } }));
			if (snap.collectives.length > 0 || (snap.damage && Object.keys(snap.damage).length > 0)) {
				items.push(snap);
			}
		} catch {
			// Skip malformed directory names that fail safe-id validation.
		}
	}
	return { items };
}
