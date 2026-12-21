// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `pancode acp --guardian` (#103): a read-only observer of the work in one granted repository.
 *
 * Rows are computed from records PanCode already keeps, the live session records and the run ledger, so no session
 * publishes for it or pays for it. An update is the difference between two reads. Sequence numbers belong to the
 * connection: a client that reconnects takes a fresh snapshot and matches rows by id, state and `since`.
 *
 * Deleting a linked worktree outside the main checkout reports its rows as removed, since nothing left on disk names its
 * repository. A run waiting on a permission answer reads `working`, since the ledger does not record the wait.
 */

import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readPancodeVersionLabel } from "../core/build-info.js";
import { grantedRepository, repositoryOf } from "../core/guardian-scope.js";
import { sha256Hex } from "../core/hash.js";
import { type OwnerIdentity, ownerIdentity, ownerState, processIsZombie } from "../core/process-identity.js";
import { pancodeStatePath } from "../core/xdg.js";
import { type LedgerSnapshot, readLedgerSnapshot } from "../domains/dispatch/state.js";
import type { RunEnvelope } from "../domains/dispatch/types.js";
import {
	type LiveSessionRecord,
	type LiveSessionView,
	listLiveSessions,
	ownerOnThisHost,
} from "../lib/heartbeat/heartbeat.js";
import type { AcpJsonRpcPeerTransport } from "./transport.js";

const GUARDIAN_META_KEY = "pancode/guardian";
const GUARDIAN_SNAPSHOT_METHOD = "_pancode/guardian/snapshot";
const GUARDIAN_SUBSCRIBE_METHOD = "_pancode/guardian/subscribe";
const GUARDIAN_UPDATED_NOTIFICATION = "_pancode/guardian/updated";

const POLL_INTERVAL_MS = 1_000;

/**
 * `settled` finished, `cancelled` was stopped by the operator and `stopped` ended any other way. `stale` went silent:
 * its record is old or its process is gone, which says nothing about how the work ended. `unknown` is an open session
 * whose surface records no activity; only the terminal records it.
 */
type GuardianState = "queued" | "working" | "waiting" | "stopped" | "cancelled" | "settled" | "stale" | "unknown";

/** Everything the wire carries about one session or run. Records also hold prompts, paths and tool text: name fields. */
interface GuardianRow {
	/** `ses_` or `run_`, then a hash of the record's random id. */
	id: string;
	/** The session or run that started this one, unless its own record lies outside the grant. A closed one has no row. */
	parentId?: string;
	/** Runs only: 0 for the first attempt. */
	attempt?: number;
	state: GuardianState;
	/** When the state began, or for `stale` when the record was last known fresh. */
	since: string;
}

interface GuardianSnapshot {
	seq: number;
	rows: GuardianRow[];
}

function opaqueId(kind: "ses" | "run", id: string): string {
	return `${kind}_${sha256Hex(`pancode:guardian:${kind}\0${id}`).slice(0, 32)}`;
}

function sessionState(record: LiveSessionRecord, stale: boolean): Pick<GuardianRow, "state" | "since"> {
	const { activity } = record;
	if (stale) return { state: "stale", since: record.at };
	if (activity === undefined) return { state: "unknown", since: record.startedAt };
	const { since } = activity;
	if (activity.state === "working") return { state: "working", since };
	if (activity.state !== "idle") return { state: "waiting", since };
	const ended = activity.lastTurn?.stopReason;
	return { state: ended === "aborted" ? "cancelled" : ended === "error" ? "stopped" : "settled", since };
}

function runState(run: RunEnvelope, stale: boolean): Pick<GuardianRow, "state" | "since"> {
	const { status, startedAt, endedAt } = run;
	if (endedAt !== null) {
		const state = status === "completed" ? "settled" : status === "interrupted" ? "cancelled" : "stopped";
		return { state, since: endedAt };
	}
	if (!stale && status === "queued") return { state: "queued", since: startedAt };
	if (!stale && status === "running") return { state: "working", since: run.timing?.workerSpawnedAt ?? startedAt };
	return { state: "stale", since: run.heartbeatAt ?? startedAt };
}

/** An owner killed but not reaped yet still answers a pid probe; its pid means something only in our own namespace. */
function sessionOwnerGone(view: LiveSessionView): boolean {
	const state = ownerOnThisHost(view);
	return state === "gone" || (state === "alive" && processIsZombie(view.record.pid));
}

function runOwnerGone(owner: OwnerIdentity): boolean {
	const state = ownerState(owner);
	return state === "gone" || (state === "alive" && owner.pidNs === ownerIdentity().pidNs && processIsZombie(owner.pid));
}

function readRows(repository: string, stateDir: string, ledger: LedgerSnapshot): Map<string, GuardianRow> {
	const repositories = new Map<string, string | null>();
	const inRepository = (cwd: string): boolean => {
		if (!repositories.has(cwd)) repositories.set(cwd, repositoryOf(cwd));
		return repositories.get(cwd) === repository;
	};
	const rows = new Map<string, GuardianRow>();
	const outside = new Set<string>();
	const staleSessions = new Set<string>();
	for (const view of listLiveSessions(Date.now(), join(stateDir, "live")).sessions) {
		const { record } = view;
		const stale = view.stale || sessionOwnerGone(view);
		if (stale) staleSessions.add(record.id);
		const id = opaqueId("ses", record.id);
		if (!inRepository(record.cwd)) {
			outside.add(id);
			continue;
		}
		const parent = record.createdBy?.slice("session:".length);
		rows.set(id, {
			id,
			...(parent !== undefined ? { parentId: opaqueId("ses", parent) } : {}),
			...sessionState(record, stale),
		});
	}
	for (const run of ledger.runs) {
		const id = opaqueId("run", run.id);
		if (!inRepository(run.cwd)) {
			outside.add(id);
			continue;
		}
		const parentRunId = run.lineage?.parentRunId ?? null;
		const stale =
			run.endedAt === null &&
			((run.sessionId !== null && staleSessions.has(run.sessionId)) ||
				(run.owner !== undefined && runOwnerGone(run.owner)));
		rows.set(id, {
			id,
			...(parentRunId !== null
				? { parentId: opaqueId("run", parentRunId) }
				: run.sessionId !== null
					? { parentId: opaqueId("ses", run.sessionId) }
					: {}),
			attempt: run.lineage?.attempt ?? 0,
			...runState(run, stale),
		});
	}
	for (const row of rows.values()) {
		if (row.parentId !== undefined && outside.has(row.parentId)) delete row.parentId;
	}
	return rows;
}

/** Serve one connection until the client closes it (true) or the grant stops covering `cwd` (false). */
export async function serveGuardianAcp(options: {
	transport: AcpJsonRpcPeerTransport;
	cwd: string;
	grantFile: string;
}): Promise<boolean> {
	const { transport, cwd, grantFile } = options;
	const stateDir = pancodeStatePath();
	let ledger: LedgerSnapshot | null = null;
	let rows = new Map<string, GuardianRow>();
	let seq = 0;
	let subscribed = false;
	let granted = true;

	/**
	 * Read the records again, tell a subscriber what changed, and return the new snapshot. Without a grant it closes the
	 * connection instead, so its null never reaches the wire.
	 */
	const refresh = (): GuardianSnapshot | null => {
		const repository = grantedRepository(grantFile, cwd);
		if (repository === null) {
			granted = false;
			transport.close();
			return null;
		}
		ledger = readLedgerSnapshot(ledger, stateDir);
		const previous = rows;
		rows = readRows(repository, stateDir, ledger);
		const changed = [...rows.values()].filter((row) => !isDeepStrictEqual(row, previous.get(row.id)));
		const removed = [...previous.keys()].filter((id) => !rows.has(id));
		if (changed.length > 0 || removed.length > 0) {
			seq += 1;
			if (subscribed) transport.notify(GUARDIAN_UPDATED_NOTIFICATION, { seq, rows: changed, removed });
		}
		return { seq, rows: [...rows.values()] };
	};

	if (refresh() === null) return false;
	transport.onRequest("initialize", () => ({
		protocolVersion: 1,
		agentInfo: { name: "pancode", title: "PanCode Guardian", version: readPancodeVersionLabel() },
		agentCapabilities: {
			_meta: {
				[GUARDIAN_META_KEY]: {
					version: 1,
					snapshot: GUARDIAN_SNAPSHOT_METHOD,
					subscribe: GUARDIAN_SUBSCRIBE_METHOD,
					notification: GUARDIAN_UPDATED_NOTIFICATION,
				},
			},
		},
	}));
	transport.onRequest(GUARDIAN_SNAPSHOT_METHOD, refresh);
	transport.onRequest(GUARDIAN_SUBSCRIBE_METHOD, () => {
		const current = refresh();
		subscribed = true;
		return current;
	});
	const timer = setInterval(refresh, POLL_INTERVAL_MS);
	await new Promise<void>((resolve) => transport.onClose(resolve));
	clearInterval(timer);
	return granted;
}
