// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Startup recovery of runs whose host died (Symphony P10: restart resumes from durable artifacts, not in-memory
 * state). A run's record is its journal's run.settled: a row that still claims a live run whose worker is gone is
 * settled from that record when it holds one, and closed as stalled when it does not, since a run with no settled
 * record did not finish (#434).
 */

import { hostname } from "node:os";
import {
	hasVerifiedLocalBirth,
	isProcessGroupLeader,
	ownerIdentity,
	ownerInSameEnvironment,
	ownerIsThisProcess,
	ownerState,
	processAlive,
	processIdentityAlive,
	processIsZombie,
	processStartedAtMs,
} from "../../core/process-identity.js";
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
	hostId: string;
	pid: number;
	processGroupId: number | null;
}

export interface LocalOrphanTarget {
	runId: string;
	row: RunEnvelope;
	pid: number;
}

interface RunRecoverySummary {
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

interface RunRecoveryOptions {
	stateDir?: string;
	/** Whether a run's journal exists without its sealed bundle; without it no terminal row is offered. */
	journalUnsealed?: (runId: string) => boolean;
	/** Run IDs owned by durable v1 SSH delivery recovery (`runs/<runId>/delivery.json`); never abandoned or reaped (#41). */
	reservedRunIds?: ReadonlySet<string>;
}

const NON_TERMINAL_STATUSES: ReadonlySet<string> = new Set(["queued", "running", "stale", "dead"]);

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
 * own records carry the worker's clock, which on a fleet host is not the host's.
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

function workerPidAlive(row: RunEnvelope, localHost: string, localPidNs: string | null): boolean {
	if (row.pid === null) return false;
	if (row.owner !== undefined) {
		const state = ownerState({ ...row.owner, pid: row.pid, birthToken: row.pidBirthToken ?? null });
		if (state === "gone") return false;
		if (state === "unknown") return true;
		const samePidNs = !row.owner.pidNs || localPidNs === null || row.owner.pidNs === localPidNs;
		if (samePidNs && processIsZombie(row.pid)) return false;
		if (row.pidBirthToken == null && samePidNs) {
			const startedAtMs = processStartedAtMs(row.pid);
			const anchorMs = Date.parse(row.heartbeatAt ?? row.startedAt);
			if (startedAtMs !== null && Number.isFinite(anchorMs) && startedAtMs > anchorMs + 5_000) return false;
		}
		return true;
	}
	if (row.pidBirthToken !== undefined && row.pidBirthToken !== null) {
		return (
			processIdentityAlive({ host: localHost, pid: row.pid, birthToken: row.pidBirthToken }) === true &&
			!processIsZombie(row.pid)
		);
	}
	if (!processAlive(row.pid) || processIsZombie(row.pid)) return false;
	const startedAtMs = processStartedAtMs(row.pid);
	const anchorMs = Date.parse(row.heartbeatAt ?? row.startedAt);
	if (startedAtMs !== null && Number.isFinite(anchorMs) && startedAtMs > anchorMs + 5_000) return false;
	return true;
}

const LOCAL_ORPHAN_SIGKILL_GRACE_MS = 1_500;
const LOCAL_ORPHAN_TEARDOWN_BOUND_MS = 2_000;
const LOCAL_ORPHAN_POLL_MS = 25;

/**
 * Strict proof required before signaling a local orphan PID: the row's recorded owner must be
 * in this host/PID namespace and confirmed gone, and the worker PID itself must carry a real
 * kernel-backed birth token matching the live non-zombie process. Refuses whenever unsure.
 */
function verifiedLocalOrphanAlive(row: RunEnvelope, localHost: string, localPidNs: string | null): boolean {
	if (row.host?.kind === "ssh" || row.owner === undefined || row.pid === null) return false;
	if (row.pid === row.owner.pid || row.pid === process.pid) return false;
	if (!ownerInSameEnvironment(row.owner) || ownerState(row.owner) !== "gone") return false;
	const samePidNs = !row.owner.pidNs || localPidNs === null || row.owner.pidNs === localPidNs;
	if (!samePidNs) return false;
	if (!hasVerifiedLocalBirth({ host: localHost, pid: row.pid, birth: row.pidBirthToken })) return false;
	return !processIsZombie(row.pid);
}

/**
 * Local workers that outlived a dead parent orchestrator in this host and PID namespace.
 * Only rows whose recorded owner is confirmed `gone` and whose worker PID has a verified
 * real birth token matching the live process are returned; unproven PIDs are left alone.
 */
export function findLocalOrphans(ledger: RunRegistry): LocalOrphanTarget[] {
	const localHost = hostname();
	const localPidNs = ownerIdentity().pidNs;
	const orphans: LocalOrphanTarget[] = [];
	for (const row of ledger.list({ where: isOpenRunRow })) {
		if (row.pid === null || !verifiedLocalOrphanAlive(row, localHost, localPidNs)) continue;
		orphans.push({ runId: row.id, row, pid: row.pid });
	}
	return orphans;
}

function signalLocalOrphan(target: LocalOrphanTarget, signal: NodeJS.Signals): boolean {
	const localHost = hostname();
	const localPidNs = ownerIdentity().pidNs;
	// Re-verify exact real birth identity immediately before every signal so PID reuse cannot hit a stranger.
	if (!verifiedLocalOrphanAlive(target.row, localHost, localPidNs)) return false;
	const killTarget = process.platform !== "win32" && isProcessGroupLeader(target.pid) ? -target.pid : target.pid;
	try {
		process.kill(killTarget, signal);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
		// Fall back to signaling the worker pid alone if the group could not be signaled.
		if (killTarget < 0) {
			try {
				process.kill(target.pid, signal);
				return true;
			} catch {
				return false;
			}
		}
		return false;
	}
}

async function waitUntilLocalOrphanGone(target: LocalOrphanTarget, boundMs: number): Promise<boolean> {
	const localHost = hostname();
	const localPidNs = ownerIdentity().pidNs;
	const deadline = Date.now() + boundMs;
	while (verifiedLocalOrphanAlive(target.row, localHost, localPidNs)) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) return false;
		await new Promise<void>((resolve) => setTimeout(resolve, Math.min(LOCAL_ORPHAN_POLL_MS, remaining)));
	}
	return true;
}

/**
 * Terminate a local worker that outlived its dead parent orchestrator: SIGTERM first,
 * escalating to SIGKILL if it does not exit within the grace window.
 */
export async function reapLocalOrphan(
	target: LocalOrphanTarget,
	graceMs = LOCAL_ORPHAN_SIGKILL_GRACE_MS,
): Promise<boolean> {
	if (!signalLocalOrphan(target, "SIGTERM")) return true;
	if (await waitUntilLocalOrphanGone(target, graceMs)) return true;
	if (!signalLocalOrphan(target, "SIGKILL")) return true;
	return await waitUntilLocalOrphanGone(target, LOCAL_ORPHAN_TEARDOWN_BOUND_MS);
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
	const reservedRunIds = options.reservedRunIds;
	let abandoned = 0;
	let sealed = 0;
	const unsettled: RunRecoverySummary["unsettled"] = [];
	const remoteOrphans: RemoteOrphanTarget[] = [];
	const localHost = hostname();
	const localPidNs = ownerIdentity().pidNs;
	// Only open rows can be abandoned; selecting them first spares cloning every finished row in the ring.
	for (const row of ledger.list({ where: isOpenRunRow })) {
		if (reservedRunIds?.has(row.id) === true) continue;
		// Transport-scoped liveness: the recorded pid is always a process on
		// the orchestrator host that created the row (for ssh runs it is the
		// local ssh client, i.e. the channel itself). On a shared filesystem
		// the ledger is visible from other hosts, where a local pid probe would
		// adjudicate the wrong process; rows created by another host or pid
		// namespace are left for that environment's own recovery pass.
		if (row.owner !== undefined) {
			const state = ownerState(row.owner);
			if (state === "unknown") continue;
			const samePidNs = !row.owner.pidNs || localPidNs === null || row.owner.pidNs === localPidNs;
			const ownerAlive = state === "alive" && (!samePidNs || !processIsZombie(row.owner.pid));
			// Spare rows owned by a live sibling orchestrator, and any row owned by this live process that has no worker pid yet.
			// When this process tests recovery on its own row with a dead worker pid patched in, fall through to the worker pid check.
			if (ownerAlive && (row.pid === null || !ownerIsThisProcess(row.owner))) continue;
		} else if (row.identity !== undefined && row.identity.host !== localHost) {
			continue;
		}
		if (workerPidAlive(row, localHost, localPidNs)) continue;
		if (sealRowFromSettledRun(ledger, row.id, stateDir)) {
			sealed += 1;
			continue;
		}
		const detail =
			row.host?.kind === "ssh"
				? `abandoned: orchestrator exited while remote worker on host '${row.host.id}' was running`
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
		if (row.host?.kind === "ssh" && row.remotePid != null) {
			remoteOrphans.push({
				runId: row.id,
				hostId: row.host.id,
				pid: row.remotePid,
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
	const terminalUnsealed = (row: RunEnvelope): boolean => {
		if (reservedRunIds?.has(row.id) === true) return false;
		const sameHost =
			row.owner !== undefined
				? ownerInSameEnvironment(row.owner)
				: row.identity === undefined || row.identity.host === localHost;
		return !isOpenRunRow(row) && !settling.has(row.id) && sameHost && journalUnsealed(row.id);
	};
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
