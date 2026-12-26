// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync } from "node:fs";
import { type OwnerIdentity, type OwnerState, ownerIsThisProcess, ownerState } from "../../core/process-identity.js";
import { yieldToEventLoop } from "../../core/timers.js";
import { runRecordEnded } from "../../core/views/run-lifecycle.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { registeredLiveOwner } from "../../lib/heartbeat/live-owner.js";
import {
	type AgentLedger,
	type CollectiveView,
	closeCollective,
	endSeat,
	foldLedger,
	hostLedger,
	ledgerDir,
	normalizeLedgerId,
	readCollective,
	readLedgerSource,
	releaseHostLedger,
} from "../agentives/index.js";
import { readSettledRun, telemetryRunDirectory } from "../telemetry/index.js";
import { SETTLEMENT_DIGEST } from "./attempt-ledger.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import {
	fleetRootState,
	listFleetRootRecords,
	ownerGoneFleetDocument,
	readFleetResult,
	readFleetRootRecord,
	writeFleetResult,
} from "./fleet-root-record.js";
import { sealTerminalRunJournal } from "./run-telemetry.js";
import type { RunRegistry } from "./state.js";

/**
 * End the agent-ledger attempts of the runs startup recovery settled, each with its run's settled outcome and the
 * digest of that record, and close every collective they sat on once none of its runs is still open: the host that
 * opened it died, so nothing else ever would. A session another live process holds is left to that process, and a
 * sessionless ledger to whoever opened it, since a second writer on a ledger fences the first.
 */
export async function endRecoveredAttempts(
	runs: RunRegistry,
	runIds: Iterable<string>,
	stateDir: string,
): Promise<void> {
	const ownerStates = new Map<string, OwnerState>();
	const stateOf = (owner: OwnerIdentity): OwnerState => {
		const key = `${owner.host}\0${owner.env ?? ""}\0${owner.pid}\0${owner.birthToken ?? ""}\0${owner.pidNs ?? ""}\0${owner.bootId ?? ""}`;
		let state = ownerStates.get(key);
		if (state === undefined) {
			state = ownerState(owner);
			ownerStates.set(key, state);
		}
		return state;
	};
	const liveRegistryOwners = new Map<string, boolean>();
	const sessionHasRegisteredOwner = (sessionId: string): boolean => {
		let live = liveRegistryOwners.get(sessionId);
		if (live === undefined) {
			live = registeredLiveOwner(sessionId) !== null;
			liveRegistryOwners.set(sessionId, live);
		}
		return live;
	};
	// Refuse any session that still has a row owned by another live or indeterminate process (e.g. stale heartbeat after
	// sleep/SIGSTOP). A row of this process says the session is its own: a resumed headless run opens one before this scan.
	const liveOwnerSessions = new Set(
		runs
			.list({
				where: (row) =>
					row.sessionId !== null &&
					row.owner !== undefined &&
					!ownerIsThisProcess(row.owner) &&
					stateOf(row.owner) !== "gone",
			})
			.map(({ sessionId }) => sessionId),
	);
	const seatsByLedger = new Map<string, { sessions: Set<string>; collectives: Set<string> }>();
	for (const runId of runIds) {
		const row = runs.get(runId) ?? undefined;
		const locator = row?.ledgerLocator;
		if (
			row === undefined ||
			!locator ||
			!runRecordEnded(row) ||
			row.sessionId === null ||
			(row.owner !== undefined && stateOf(row.owner) !== "gone") ||
			liveOwnerSessions.has(row.sessionId) ||
			sessionHasRegisteredOwner(row.sessionId)
		)
			continue;
		let seats = seatsByLedger.get(locator.ledger);
		if (seats === undefined) {
			seats = { sessions: new Set(), collectives: new Set() };
			seatsByLedger.set(locator.ledger, seats);
		}
		seats.sessions.add(row.sessionId);
		seats.collectives.add(locator.collective);
	}
	const needsWriter = (view: CollectiveView | undefined): boolean =>
		view !== undefined && view.close === undefined && view.attempts.some((attempt) => attempt.end === undefined);
	for (const [ledgerId, { sessions, collectives: collectiveIds }] of seatsByLedger) {
		// Every settled session's ledger is read again at boot, up to 20 ms each: keys and frames go between them.
		await yieldToEventLoop();
		if (!existsSync(ledgerDir(ledgerId))) continue;
		const openCollectives: string[] = [];
		try {
			// Fold read-only first (once per ledger) so closed collectives and collectives with no open attempt never acquire a writer.
			if (collectiveIds.size === 1) {
				const [only] = collectiveIds;
				if (only !== undefined && needsWriter(readCollective(ledgerId, only))) openCollectives.push(only);
			} else {
				const folded = foldLedger(readLedgerSource(ledgerId).entries).collectives;
				const byId = new Map(folded.map((entry) => [entry.id, entry]));
				for (const collective of collectiveIds) {
					if (needsWriter(byId.get(collective))) openCollectives.push(collective);
				}
			}
		} catch (error) {
			reportDispatchDiagnostic(`read agent ledger ${ledgerId} during recovery`, error);
			continue;
		}
		for (const collective of openCollectives) {
			try {
				// Another process may have resumed the session since the first answer, and a second writer would fence it.
				if ([...sessions].some((sessionId) => registeredLiveOwner(sessionId) !== null)) break;
				const ledger = await hostLedger(ledgerId);
				const view = ledger.collective(collective);
				const closable = view !== undefined && view.close === undefined && ledger.state === "open";
				const live = closable && endSettledAttempts(ledger, view, runs, stateDir);
				// Fleet-root collectives belong to their root's owner (when running) or sealOrphanedFleetRoots (when orphaned),
				// which closes them failed with the owner-gone reason instead of a verdictless close here.
				const ownedByFleet = closable && ownedByActiveOrOrphanedFleetRoot(view.policy.root);
				await (closable && !live && !ownedByFleet ? closeCollective(ledgerId, collective) : releaseHostLedger(ledgerId));
			} catch (error) {
				reportDispatchDiagnostic(`end the recovered attempts on agent ledger ${ledgerId}`, error);
			}
		}
	}
}

function ownedByActiveOrOrphanedFleetRoot(rootId: string | undefined): boolean {
	if (rootId === undefined) return false;
	const record = readFleetRootRecord(rootId);
	if (record === null) return false;
	const state = fleetRootState(record, readFleetResult(rootId) !== null);
	return state === "running" || state === "orphaned";
}

/**
 * End each open attempt on a collective whose run is no longer open, with that run's settled outcome, or abandoned when
 * none landed. Returns whether any attempt's run is still open.
 */
function endSettledAttempts(ledger: AgentLedger, view: CollectiveView, runs: RunRegistry, stateDir: string): boolean {
	let live = false;
	for (const attempt of view.attempts) {
		if (attempt.end !== undefined) continue;
		if (attempt.run === undefined) {
			// Seat was assigned (seatRequest / holdRetrySeat) before the owner died without joining a run.
			endSeat(ledger, view.id, {
				member: attempt.member,
				attempt: attempt.id,
				noRun: "cancelled-before-spawn",
				outcome: "abandoned",
			});
			continue;
		}
		const row = runs.get(attempt.run) ?? undefined;
		if (row !== undefined && !runRecordEnded(row)) {
			live = true;
			continue;
		}
		const settled = readSettledRun(stateDir, attempt.run)?.settled;
		endSeat(ledger, view.id, {
			member: attempt.member,
			attempt: attempt.id,
			run: attempt.run,
			outcome: settled?.outcome ?? row?.outcome ?? "abandoned",
			...(settled !== undefined && SETTLEMENT_DIGEST.test(settled.digest) ? { settlement: settled.digest } : {}),
		});
	}
	return live;
}

/**
 * Seal the journal of one fleet root whose owner is gone, once: a resume takes over a command only when this seal proves
 * it. A PanCode that was already open when the owner died calls it before it plans the resume, since no start of its own
 * comes in between. The rest of the root's end stays with the next start.
 */
export async function sealGoneFleetRootJournal(rootId: string, stateDir = pancodeStateDir()): Promise<void> {
	const record = readFleetRootRecord(rootId);
	if (record === null || fleetRootState(record, readFleetResult(rootId) !== null) !== "orphaned") return;
	try {
		await sealTerminalRunJournal(telemetryRunDirectory(stateDir, rootId), null);
	} catch (error) {
		reportDispatchDiagnostic(`seal the journal of the orphaned fleet root ${rootId}`, error);
	}
}

/**
 * Seal every fleet root whose owner died before its verdict: its collective closes failed, saying so, its journal gets
 * its seal, and its root record seals with the owner-gone result `fleet wait` prints. Nothing else would, since only
 * the owner seals a root. A root with a run still open, or on a session another live process holds, is left alone.
 */
export async function sealOrphanedFleetRoots(runs: RunRegistry, stateDir: string): Promise<number> {
	let sealed = 0;
	for (const record of listFleetRootRecords()) {
		if (fleetRootState(record, readFleetResult(record.rootId) !== null) !== "orphaned") continue;
		const session = record.session ?? null;
		const ledgerId = normalizeLedgerId(session ?? record.rootId);
		let deferred = false;
		if (session !== null && registeredLiveOwner(session) !== null) {
			deferred = true;
		} else if (existsSync(ledgerDir(ledgerId))) {
			try {
				const ledger = await hostLedger(ledgerId);
				const views = ledger
					.collectiveViews()
					.filter((view) => view.policy.root === record.rootId && view.close === undefined);
				let closed = false;
				if (ledger.state !== "open" && views.length > 0) {
					deferred = true;
				} else {
					for (const view of views) {
						if (endSettledAttempts(ledger, view, runs, stateDir)) {
							deferred = true;
							continue;
						}
						await closeCollective(ledgerId, view.id, false, {
							outcome: "failed",
							reason: `owner pid ${record.pid} on ${record.host} exited before fleet root ${record.rootId} reached a verdict`,
						});
						closed = true;
					}
				}
				if (!closed) await releaseHostLedger(ledgerId);
			} catch (error) {
				reportDispatchDiagnostic(`close the orphaned fleet root ${record.rootId} on agent ledger ${ledgerId}`, error);
			}
		}
		if (deferred) continue;
		// Before the result, which ends the root: no later start looks at it again.
		await sealGoneFleetRootJournal(record.rootId, stateDir);
		try {
			writeFleetResult(record.rootId, ownerGoneFleetDocument(record));
			sealed += 1;
		} catch (error) {
			reportDispatchDiagnostic(`seal the orphaned fleet root ${record.rootId}`, error);
		}
	}
	return sealed;
}
