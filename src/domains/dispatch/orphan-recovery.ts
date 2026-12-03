// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Startup recovery of runs whose host died (Symphony P10: restart resumes from durable artifacts, not in-memory
 * state). A run's record is its journal's run.settled: a row that still claims a live run whose worker is gone is
 * settled from that record when it holds one, and closed as stalled when it does not, since a run with no settled
 * record did not finish (#434).
 */

import { hostname } from "node:os";
import { processAlive } from "../../core/process-identity.js";
import type { TelemetryRecord } from "../../core/telemetry/envelope.js";
import { spendSumsOf, unobservedRunUsageFacts } from "../../core/telemetry/pricing.js";
import { pancodeStateDir } from "../../core/xdg.js";
import type { SettledRunRecord } from "../telemetry/index.js";
import { readRunJournalRecords, readSettledRun } from "../telemetry/index.js";
import { mainAgentTerminalReason, runStatusForOutcome } from "./outcome.js";
import { runUsageFromJournal } from "./run-call-usage.js";
import type { RunSettlement } from "./run-settlement.js";
import { settleUnfinishedRun } from "./run-settlement.js";
import type { RunRegistry } from "./state.js";
import type { RunEnvelope, RunOutcome, RunStatus } from "./types.js";

export interface RemoteOrphanTarget {
	runId: string;
	nodeId: string;
	pid: number | null;
	processGroupId: number | null;
}

export interface RunRecoverySummary {
	/** Non-terminal rows whose worker process no longer exists and whose run never settled, closed as stalled. */
	abandoned: number;
	/** Non-terminal rows whose worker process is gone but whose run settled, closed from that record. */
	sealed: number;
	/** The run.settled each abandoned run's journal lacks because its host died first; the caller journals them. */
	unsettled: Array<{ runId: string; settlement: RunSettlement }>;
	/**
	 * Terminal rows of this host whose run journal is not sealed: the host persisted the terminal row and died before
	 * the journal's seal landed, or its run.settled never landed at all. A journal that holds run.settled keeps it and
	 * the row follows it; one that does not gets the correcting run.settled the row states. The caller journals and
	 * seals them (#434).
	 */
	unsealed: Array<{ runId: string; settlement: RunSettlement | null }>;
	/** Abandoned SSH rows that recorded a remote worker pid/pgid for startup recovery to reap over SSH. */
	remoteOrphans: RemoteOrphanTarget[];
}

export interface RunRecoveryOptions {
	stateDir?: string;
	/** Whether a run's journal exists without its sealed bundle; without it no terminal row is offered. */
	journalUnsealed?: (runId: string) => boolean;
}

const NON_TERMINAL_STATUSES: ReadonlySet<string> = new Set(["queued", "running", "stale", "dead"]);
/** Remote detached workers self-exit at 6 min; skip SSH reaping for older rows to avoid signalling a reused pgid. */
const REMOTE_ORPHAN_REAP_MAX_AGE_MS = 7 * 60_000;

/** The ledger row patch a run's run.settled states. */
export function settledRowPatch(
	settled: Pick<
		SettledRunRecord["settled"],
		"outcome" | "outcomeCode" | "outcomeDetail" | "endedAt" | "exitCode" | "processExitCode"
	>,
): Partial<RunEnvelope> {
	return {
		status: runStatusForOutcome(settled.outcome),
		outcome: settled.outcome,
		outcomeCode: settled.outcomeCode,
		outcomeDetail: settled.outcomeDetail,
		endedAt: settled.endedAt,
		exitCode: settled.exitCode ?? settled.processExitCode,
	};
}

/**
 * Settle `runId`'s row from its run's settled record. Returns false, leaving the row alone, when the run never
 * settled.
 */
export function sealRowFromSettledRun(ledger: RunRegistry, runId: string, stateDir = pancodeStateDir()): boolean {
	const run = readSettledRun(stateDir, runId);
	if (run === null) return false;
	ledger.update(runId, settledRowPatch(run.settled));
	return true;
}

/**
 * The last instant the owner host saw the worker alive in the run's journal: its newest display row, stamped on the
 * host's own clock like the row's heartbeat. The ledger keeps only a lifecycle-time heartbeat (FL-24), and a worker's
 * own records carry the worker's clock, which on a fleet node is not the host's.
 */
function lastJournaledAt(records: readonly TelemetryRecord[]): number {
	let last = Number.NaN;
	for (const record of records) {
		if (record.k !== "run.feed_appended") continue;
		const at = Date.parse(record.t);
		if (Number.isFinite(at) && !(at <= last)) last = at;
	}
	return last;
}

/** Row states that still claim a live run. */
export function isOpenRunRow(row: RunEnvelope): boolean {
	return row.endedAt === null && NON_TERMINAL_STATUSES.has(row.status);
}

/**
 * Close abandoned ledger rows: a non-terminal row whose recorded worker pid
 * no longer exists belongs to an orchestrator that died mid-run.
 *
 * Such a run may still have settled in its journal. A run settles before it
 * persists the terminal row, so a crash or a clobbered persist in that window
 * leaves a run.settled saying `succeeded`/0 next to a row that still says
 * `running`. Stamping the row dead without looking was how a finished dispatch
 * came to be recorded as a failure. So the settled record decides when there is
 * one, and only a row with nothing to settle it from is closed as "stalled"
 * rather than left as a permanent ghost in status output.
 *
 * `endedAt` is the last instant the run was observed alive, not the instant
 * recovery noticed it was gone. Stamping recovery time made every phase
 * duration derived from the row (`executionMs`, `totalEndToEndMs`) span the
 * whole orchestrator downtime, which is not a measurement of anything. The
 * later of the row's heartbeat and the journal's last display row is the
 * honest bound; a run with neither has only its own start, which reads as a
 * zero-length run rather than an invented one.
 *
 * A restart has no shared monotonic origin with the process that owned the
 * worker, so recovery never estimates heartbeat age. It first adjudicates the
 * host-scoped pid and uses the persisted wall-clock heartbeat only as this
 * display/evidence bound after that process is known to be gone.
 */
export function recoverAbandonedRuns(ledger: RunRegistry, options: RunRecoveryOptions = {}): RunRecoverySummary {
	const stateDir = options.stateDir ?? pancodeStateDir();
	let abandoned = 0;
	let sealed = 0;
	const unsettled: RunRecoverySummary["unsettled"] = [];
	const remoteOrphans: RemoteOrphanTarget[] = [];
	const localHost = hostname();
	// Only open rows can be abandoned; selecting them first spares cloning every finished row in the ring.
	for (const row of ledger.list({ where: isOpenRunRow })) {
		// Transport-scoped liveness: the recorded pid is always a process on
		// the orchestrator host that created the row (for ssh runs it is the
		// local ssh client, i.e. the channel itself). On a shared filesystem
		// the ledger is visible from other hosts, where a local pid probe would
		// adjudicate the wrong process; rows created by another host are left
		// for that host's own recovery pass.
		if (row.identity !== undefined && row.identity.host !== localHost) continue;
		if (row.pid !== null && processAlive(row.pid)) continue;
		if (sealRowFromSettledRun(ledger, row.id, stateDir)) {
			sealed += 1;
			continue;
		}
		const detail =
			row.node?.kind === "ssh"
				? `abandoned: orchestrator exited while remote worker on node '${row.node.id}' was running`
				: "abandoned: orchestrator exited before the run finalized";
		let records: readonly TelemetryRecord[] = [];
		try {
			records = readRunJournalRecords(stateDir, row.id);
		} catch {
			// An unreadable journal leaves the run what the row knew: its heartbeat bound and unobserved spend.
		}
		// The row's spend was only ever written at lifecycle points, so it closes at the journal's fold, the value
		// run.settled records and every other reader folds (FL-24).
		const usage = runUsageFromJournal(records);
		const spend = usage?.facts ?? unobservedRunUsageFacts();
		const rowSeenAt = Date.parse(row.heartbeatAt ?? row.startedAt);
		const journalSeenAt = lastJournaledAt(records);
		const endedAt =
			Number.isFinite(journalSeenAt) && !(journalSeenAt <= rowSeenAt)
				? new Date(journalSeenAt).toISOString()
				: (row.heartbeatAt ?? row.startedAt);
		const lastSeenMs = Date.parse(endedAt);
		if (
			row.node?.kind === "ssh" &&
			(row.remoteProcessGroupId != null || row.remotePid != null) &&
			Number.isFinite(lastSeenMs) &&
			Date.now() - lastSeenMs <= REMOTE_ORPHAN_REAP_MAX_AGE_MS
		) {
			remoteOrphans.push({
				runId: row.id,
				nodeId: row.node.id,
				pid: row.remotePid ?? null,
				processGroupId: row.remoteProcessGroupId ?? null,
			});
		}
		const closedRow = ledger.update(row.id, {
			status: "dead",
			outcome: "stalled",
			outcomeDetail: detail,
			endedAt,
			exitCode: row.exitCode ?? 1,
			spend,
			spendSums: usage?.sums ?? spendSumsOf(spend),
		});
		abandoned += 1;
		unsettled.push({
			runId: row.id,
			settlement: settleUnfinishedRun(closedRow ?? row, {
				terminal: { terminalReason: "stalled" },
				outcome: "stalled",
				detail,
				endedAt,
				processExitCode: row.exitCode ?? null,
				...(usage !== undefined ? { usage } : {}),
			}),
		});
	}
	const settling = new Set(unsettled.map(({ runId }) => runId));
	const unsealed: RunRecoverySummary["unsealed"] = [];
	const journalUnsealed = options.journalUnsealed;
	if (journalUnsealed === undefined) return { abandoned, sealed, unsettled, unsealed, remoteOrphans };
	const terminalUnsealed = (row: RunEnvelope): boolean =>
		!isOpenRunRow(row) &&
		!settling.has(row.id) &&
		(row.identity === undefined || row.identity.host === localHost) &&
		journalUnsealed(row.id);
	for (const row of ledger.list({ where: terminalUnsealed })) {
		const run = readSettledRun(stateDir, row.id);
		if (run !== null) {
			// The landed record stands: a row a failed finalization patched on its own follows it.
			if (row.outcome !== run.settled.outcome) {
				ledger.update(row.id, settledRowPatch(run.settled));
				sealed += 1;
			}
			unsealed.push({ runId: row.id, settlement: null });
			continue;
		}
		unsealed.push({ runId: row.id, settlement: terminalRowSettlement(row, stateDir) });
	}
	return { abandoned, sealed, unsettled, unsealed, remoteOrphans };
}

const ROW_OUTCOMES: Partial<Record<RunStatus, RunOutcome>> = {
	completed: "succeeded",
	interrupted: "canceled",
	dead: "stalled",
};

/**
 * The run.settled a terminal row states for a run whose own record never landed, as when a finalization failure could
 * not write its settlement: the late correcting record, so the journal ends the way the row and every live consumer
 * said the run ended.
 */
function terminalRowSettlement(row: RunEnvelope, stateDir: string): RunSettlement {
	let records: readonly TelemetryRecord[] = [];
	try {
		records = readRunJournalRecords(stateDir, row.id);
	} catch {
		// An unreadable journal leaves the settlement the row's own spend.
	}
	const usage = runUsageFromJournal(records);
	const outcome = row.outcome ?? ROW_OUTCOMES[row.status] ?? "failed";
	return settleUnfinishedRun(row, {
		terminal: mainAgentTerminalReason(outcome),
		outcome,
		detail: row.outcomeDetail ?? "settled from the run's terminal row: its run.settled never landed",
		endedAt: row.endedAt ?? row.heartbeatAt ?? row.startedAt,
		processExitCode: row.exitCode ?? null,
		...(usage !== undefined ? { usage } : {}),
	});
}
