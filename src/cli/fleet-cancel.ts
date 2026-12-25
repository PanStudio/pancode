// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `pancode fleet cancel <runId>` and `pancode fleet stop <fleetRootId>`:
 *
 * - `fleet cancel <runId>` cancels one worker run from any terminal. When its
 *   owning process is alive this command leaves a cancel request that the
 *   owner's reconciler tick turns into an abort so the run seals `canceled`.
 *   When the owner is gone it terminates the orphaned worker's process group
 *   and settles the ledger row itself.
 * - `fleet stop <fleetRootId>`, or `fleet cancel` given a root id, stops a
 *   fleet root so no further step starts and its running steps are canceled,
 *   leaving the root resumable with `fleet run --resume`.
 *
 * Exit codes (C19): 0 when the action applied or the target had already sealed,
 * 75 while accepted and still settling, 1 when it failed or nothing matched,
 * 2 usage (including passing a worker run id to `fleet stop`).
 */

import { hostname } from "node:os";
import { EXIT_CODES } from "../core/exit-codes.js";
import { type OwnerState, ownerState, processAlive, processStartedAtMs } from "../core/process-identity.js";
import { runRecordEnded, runRecordWord } from "../core/views/run-lifecycle.js";
import { killWin32ProcessTree, win32ProcessStartedAtMs } from "../core/win32-taskkill.js";
import { pancodeStateDir } from "../core/xdg.js";
import {
	cancelDetail,
	clearRunCancelRequest,
	isCancelableRunId,
	writeRootCancelRequest,
	writeRunCancelRequest,
} from "../domains/dispatch/cancel-requests.js";
import {
	FLEET_ROOT_PREFIX,
	fleetRootResultNotSavedMessage,
	fleetRootState,
	matchFleetRootIds,
	readFleetResult,
	readFleetRootRecord,
} from "../domains/dispatch/fleet-root-record.js";
import { inspectFleetRootSeal } from "../domains/dispatch/fleet-root-seal.js";
import { ledgerCollective } from "../domains/dispatch/ledger-assignment.js";
import { endRecoveredAttempts, sealOrphanedFleetRoots } from "../domains/dispatch/ledger-recovery.js";
import { sealRowFromSettledRun } from "../domains/dispatch/orphan-recovery.js";
import { runStatusForOutcome } from "../domains/dispatch/outcome.js";
import type { RunRegistry } from "../domains/dispatch/state.js";
import { openRunRegistry } from "../domains/dispatch/state.js";
import type { RunEnvelope } from "../domains/dispatch/types.js";
import { ensurePancodeState } from "../domains/install/index.js";
import { liveSessionView, ownerOnThisHost } from "../lib/heartbeat/heartbeat.js";
import { leafUsage } from "./lib/help.js";
import { jsonDocument, writeCliFailure, writeJson } from "./lib/json-out.js";
import type { ErrorSlug } from "./lib/slugs.js";
import { leaves as fleetLeaves } from "./specs/fleet.js";

const CANCEL_USAGE = `usage: pancode ${leafUsage(fleetLeaves, "fleet cancel")}`;
const STOP_USAGE = `usage: pancode ${leafUsage(fleetLeaves, "fleet stop")}`;
const CANCEL_PATH = ["fleet", "cancel"] as const;
const STOP_PATH = ["fleet", "stop"] as const;
/** Owner ticks run about once a second; this covers a slow finalizer and receipt write. */
const OWNER_SETTLE_WAIT_MS = 15_000;
const POLL_MS = 250;
/** Matches a cooperative worker's SIGTERM flush before escalation. */
const ORPHAN_TERM_GRACE_MS = 3_000;
/** processStartedAtMs resolves to about a second; see its doc comment. */
const START_TIME_TOLERANCE_MS = 1_500;

interface CancelReport {
	runId: string;
	owner: OwnerState;
	ownerPid: number | null;
	action: "requested" | "terminated_orphan" | "sealed_orphan" | "already_sealed";
	state: "sealed" | "pending";
	outcome: string | null;
	outcomeDetail: string | null;
	note?: string;
}

interface ParsedArgs {
	runId: string;
	json: boolean;
	reason: string | null;
}

function parseArgs(
	args: ReadonlyArray<string>,
	targetLabel: "<runId|fleetRootId>" | "<fleetRootId>",
): ParsedArgs | string {
	let runId: string | undefined;
	let json = false;
	let reason: string | null = null;
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === "--json") json = true;
		else if (arg === "--reason") {
			const value = args[index + 1];
			if (value === undefined || value.trim().length === 0) return "--reason needs a value";
			reason = value;
			index += 1;
		} else if (arg?.startsWith("--reason=")) reason = arg.slice("--reason=".length);
		else if (arg?.startsWith("-")) return `unknown flag: ${arg}`;
		else if (runId === undefined && arg !== undefined) runId = arg;
		else return `unexpected argument: ${arg}`;
	}
	if (runId === undefined) return `missing ${targetLabel}`;
	return { runId, json, reason };
}

/** A command that cannot produce its report: the C3 line, and under --json the C6 failure document. Exits 1. */
function refuse(
	path: readonly string[],
	message: string,
	json: boolean,
	slug: ErrorSlug = "admission_refused",
): number {
	writeCliFailure({ path, slug, message, json });
	return EXIT_CODES.failed;
}

/** A report's exit agrees with its `state`: a sealed target exits 0, one still settling exits 75. */
function exitForState(state: "sealed" | "pending"): number {
	return state === "sealed" ? EXIT_CODES.success : EXIT_CODES.notReady;
}

interface FleetCancelOptions {
	/** How long to wait for the owner to seal after the request; tests pass 0 to observe the pending report. */
	settleWaitMs?: number;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

interface RunOwner {
	state: OwnerState;
	pid: number | null;
	/** The fleet root whose owner drives the run, when it is a fleet step. */
	fleetRoot: string | null;
}

/**
 * The process that drives this run: a fleet step's root owner, read from its collective's root record, or else the
 * session that dispatched it, read from that session's live record. A session that left no live record is unknown.
 */
function runOwner(row: RunEnvelope): RunOwner {
	const root = row.ledgerLocator ? ledgerCollective(row.ledgerLocator)?.policy.root : undefined;
	const record = root === undefined ? null : readFleetRootRecord(root);
	if (record !== null) return { state: ownerState(record.owner), pid: record.pid, fleetRoot: record.rootId };
	const view = row.sessionId === null ? null : liveSessionView(row.sessionId);
	if (view === null) return { state: "unknown", pid: null, fleetRoot: null };
	const owner = ownerOnThisHost(view);
	return { state: owner === "foreign" ? "unknown" : owner, pid: view.record.pid, fleetRoot: null };
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
	try {
		// Workers lead their own process group (worker-spawn.ts), so the group
		// signal also reaches whatever the runtime spawned beneath them.
		process.kill(-pid, signal);
		return;
	} catch {
		// No such group; fall back to the process itself.
	}
	try {
		process.kill(pid, signal);
	} catch {
		// Already exited between the probe and the signal.
	}
}

/** End an orphaned worker and what it runs. */
async function endWorker(pid: number): Promise<void> {
	if (process.platform === "win32") {
		// Windows has no process group and no SIGTERM, and the closed stdin that asks a worker to stop has gone unanswered.
		const worker = { pid, exitCode: null, signalCode: null, kill: () => process.kill(pid) };
		await killWin32ProcessTree(worker, "SIGKILL");
	} else signalGroup(pid, "SIGTERM");
	if (await waitForExit(pid, ORPHAN_TERM_GRACE_MS)) return;
	signalGroup(pid, "SIGKILL");
	await waitForExit(pid, 1_000);
}

async function waitForExit(pid: number, graceMs: number): Promise<boolean> {
	const deadline = performance.now() + graceMs;
	while (performance.now() < deadline) {
		if (!processAlive(pid)) return true;
		await sleep(100);
	}
	return !processAlive(pid);
}

/**
 * Whether the live process at `row.pid` is still this run's worker. The ledger
 * keeps no birth token for the worker, but a pid reused after the worker died
 * started after the worker's last heartbeat, while the worker itself started
 * before it.
 */
async function workerIdentity(pid: number, row: RunEnvelope): Promise<"same" | "recycled" | "unverifiable"> {
	const startedAt = process.platform === "win32" ? await win32ProcessStartedAtMs(pid) : processStartedAtMs(pid);
	const lastSeen = row.heartbeatAt === null ? Number.NaN : Date.parse(row.heartbeatAt);
	if (startedAt === null || !Number.isFinite(lastSeen)) return "unverifiable";
	return startedAt <= lastSeen + START_TIME_TOLERANCE_MS ? "same" : "recycled";
}

async function waitForOwnerSeal(ledger: RunRegistry, runId: string, waitMs: number): Promise<RunEnvelope | null> {
	const deadline = performance.now() + waitMs;
	while (performance.now() < deadline) {
		await sleep(POLL_MS);
		ledger.reload();
		const row = ledger.get(runId);
		if (row !== null && runRecordEnded(row)) return row;
	}
	return null;
}

async function cancelOrphan(
	ledger: RunRegistry,
	row: RunEnvelope,
	owner: RunOwner,
	reason: string | null,
): Promise<CancelReport | string> {
	let action: CancelReport["action"] = "sealed_orphan";
	if (row.pid !== null && processAlive(row.pid)) {
		const identity = await workerIdentity(row.pid, row);
		if (identity === "unverifiable") {
			return `worker pid ${row.pid} is alive but cannot be confirmed as this run's worker on this platform; stop it manually after checking it`;
		}
		if (identity === "same") {
			await endWorker(row.pid);
			action = "terminated_orphan";
		}
	}
	// The dead owner may have settled the run before it went down; that
	// record is the truth and outranks an operator cancel.
	if (!sealRowFromSettledRun(ledger, row.id)) {
		ledger.update(row.id, {
			status: runStatusForOutcome("canceled"),
			outcome: "canceled",
			outcomeDetail: cancelDetail("operator cancel (owner process gone)", reason),
			endedAt: new Date().toISOString(),
			exitCode: row.exitCode ?? 1,
		});
	}
	await ledger.persist();
	await (owner.fleetRoot === null
		? endRecoveredAttempts(ledger, [row.id], pancodeStateDir())
		: sealOrphanedFleetRoots(ledger, pancodeStateDir()));
	const sealed = ledger.get(row.id);
	return {
		runId: row.id,
		owner: "gone",
		ownerPid: owner.pid,
		action,
		state: "sealed",
		outcome: sealed?.outcome ?? null,
		outcomeDetail: sealed?.outcomeDetail ?? null,
		note: "no run result is settled for an orphan the owner never finalized; the ledger row carries the outcome",
	};
}

function render(report: CancelReport, json: boolean): void {
	if (json) {
		writeJson(process.stdout, jsonDocument(report));
		return;
	}
	if (report.state === "pending") {
		process.stdout.write(
			`cancel requested for run ${report.runId}; owner pid ${report.ownerPid ?? "unknown"} has not sealed it yet. The request stays pending and is applied on the owner's next reconciler tick.\n`,
		);
		return;
	}
	process.stdout.write(
		`run ${report.runId} ${report.action === "already_sealed" ? "had already sealed" : "sealed"} ${report.outcome ?? "unknown"}${report.outcomeDetail ? `: ${report.outcomeDetail}` : ""}\n`,
	);
	if (report.action === "terminated_orphan") {
		process.stdout.write("owner process was gone; the orphaned worker was terminated\n");
	}
}

export async function runFleetCancel(args: ReadonlyArray<string>, options: FleetCancelOptions = {}): Promise<number> {
	const settleWaitMs = options.settleWaitMs ?? OWNER_SETTLE_WAIT_MS;
	const parsed = parseArgs(args, "<runId|fleetRootId>");
	if (typeof parsed === "string") {
		const json = args.includes("--json");
		writeCliFailure({
			path: CANCEL_PATH,
			slug: parsed.startsWith("unknown flag") ? "unknown_flag" : "usage",
			message: parsed,
			json,
		});
		if (!json) process.stderr.write(`${CANCEL_USAGE}\n`);
		return EXIT_CODES.notStarted;
	}
	const { runId, json, reason } = parsed;
	if (runId.startsWith(FLEET_ROOT_PREFIX)) return stopRoot(CANCEL_PATH, runId, json, reason, settleWaitMs);
	if (!isCancelableRunId(runId)) {
		// A malformed id is a usage error like any other bad argument: nothing was looked up or requested.
		writeCliFailure({ path: CANCEL_PATH, slug: "usage", message: `invalid run id '${runId}'`, json });
		return EXIT_CODES.notStarted;
	}
	ensurePancodeState();
	const ledger = openRunRegistry();
	const row = ledger.get(runId);
	if (row === null) {
		return refuse(CANCEL_PATH, `unknown run '${runId}'; run 'pancode fleet status' to list runs`, json, "not_found");
	}
	// Idempotent, as a sealed root is: the run is already where a cancel would take it, so nothing is requested.
	if (runRecordEnded(row)) {
		render(
			{
				runId,
				owner: "unknown",
				ownerPid: null,
				action: "already_sealed",
				state: "sealed",
				outcome: runRecordWord(row),
				outcomeDetail: row.outcomeDetail ?? null,
			},
			json,
		);
		return EXIT_CODES.success;
	}
	// Pids and birth tokens only mean something on the host that recorded them.
	if (row.identity !== undefined && row.identity.host !== hostname()) {
		return refuse(CANCEL_PATH, `run ${runId} belongs to host ${row.identity.host}; run fleet cancel there`, json);
	}
	const owner = runOwner(row);
	if (owner.state === "gone") {
		try {
			const result = await cancelOrphan(ledger, row, owner, reason);
			if (typeof result === "string") return refuse(CANCEL_PATH, result, json);
			render(result, json);
			return exitForState(result.state);
		} catch (error) {
			return refuse(CANCEL_PATH, error instanceof Error ? error.message : String(error), json, "io");
		}
	}
	// An unknown owner may still be alive, so it gets a request and never a kill.
	writeRunCancelRequest(runId, reason);
	const sealed = await waitForOwnerSeal(ledger, runId, settleWaitMs);
	const report: CancelReport = {
		runId,
		owner: owner.state,
		ownerPid: owner.pid,
		action: "requested",
		state: sealed === null ? "pending" : "sealed",
		outcome: sealed?.outcome ?? null,
		outcomeDetail: sealed?.outcomeDetail ?? null,
		...(owner.state === "unknown"
			? {
					note: "no live owner is recorded for this run; only a process still holding it can apply the request",
				}
			: {}),
	};
	if (sealed !== null) clearRunCancelRequest(runId);
	render(report, json);
	return exitForState(report.state);
}

export async function runFleetStop(args: ReadonlyArray<string>, options: FleetCancelOptions = {}): Promise<number> {
	const settleWaitMs = options.settleWaitMs ?? OWNER_SETTLE_WAIT_MS;
	const parsed = parseArgs(args, "<fleetRootId>");
	if (typeof parsed === "string") {
		const json = args.includes("--json");
		writeCliFailure({
			path: STOP_PATH,
			slug: parsed.startsWith("unknown flag") ? "unknown_flag" : "usage",
			message: parsed,
			json,
		});
		if (!json) process.stderr.write(`${STOP_USAGE}\n`);
		return EXIT_CODES.notStarted;
	}
	const { runId, json, reason } = parsed;
	if (!runId.startsWith(FLEET_ROOT_PREFIX)) {
		writeCliFailure({
			path: STOP_PATH,
			slug: "usage",
			message: `'${runId}' is not a fleet root id (expected '${FLEET_ROOT_PREFIX}...'); use 'pancode fleet cancel ${runId}' to cancel a worker run`,
			json,
		});
		if (!json) process.stderr.write(`${STOP_USAGE}\n`);
		return EXIT_CODES.notStarted;
	}
	return stopRoot(STOP_PATH, runId, json, reason, settleWaitMs);
}

interface RootStopReport {
	rootId: string;
	action: "requested" | "already_sealed";
	state: "sealed" | "pending";
	ownerPid: number | null;
	/** The sealed verdict as `fleet list` shows it, or the fleet result's `completion.state` when no seal landed. */
	outcome: string | null;
	/** From the persisted fleet result, as is the exit code the root returned. */
	stopReason: string | null;
	exitCode: number | null;
}

function rootReport(
	rootId: string,
	action: RootStopReport["action"],
	ownerPid: number | null,
	result: Record<string, unknown> | null,
): RootStopReport {
	const completion = result?.completion as { state?: unknown; stopReason?: unknown } | undefined;
	return {
		rootId,
		action,
		state: result === null ? "pending" : "sealed",
		ownerPid,
		outcome: inspectFleetRootSeal(rootId)?.outcome ?? (typeof completion?.state === "string" ? completion.state : null),
		stopReason: typeof completion?.stopReason === "string" ? completion.stopReason : null,
		exitCode: typeof result?.exitCode === "number" ? result.exitCode : null,
	};
}

function renderRoot(report: RootStopReport, json: boolean): void {
	if (json) {
		writeJson(process.stdout, jsonDocument(report));
		return;
	}
	if (report.state === "pending") {
		process.stdout.write(
			`stop requested for fleet root ${report.rootId}; owner pid ${report.ownerPid ?? "unknown"} has not sealed it yet. No further step starts; the request stays until the root seals.\n`,
		);
		return;
	}
	process.stdout.write(
		`fleet root ${report.rootId} ${report.action === "already_sealed" ? "had already sealed" : "sealed"} ${report.outcome ?? "unknown"}${report.stopReason !== null && report.stopReason !== report.outcome ? ` (${report.stopReason})` : ""} exit=${report.exitCode ?? "unknown"}\n`,
	);
}

/**
 * Stop a fleet root: a durable request its owner checks before every step admission and between waves, and fans out
 * to the steps it is running so the root stays resumable with `fleet run --resume`. Idempotent: a root that already
 * sealed exits 0 with its recorded outcome.
 */
async function stopRoot(
	path: typeof CANCEL_PATH | typeof STOP_PATH,
	token: string,
	json: boolean,
	reason: string | null,
	settleWaitMs: number,
): Promise<number> {
	ensurePancodeState();
	const matches = matchFleetRootIds(token);
	if (matches.length > 1) {
		writeCliFailure({
			path,
			slug: "ambiguous",
			message: `'${token}' matches ${matches.length} fleet roots: ${matches.slice(0, 5).join(", ")}`,
			json,
		});
		return 1;
	}
	const rootId = matches[0];
	if (rootId === undefined) {
		writeCliFailure({
			path,
			slug: "not_found",
			message: `no fleet root matches '${token}'; run 'pancode fleet status' to list runs`,
			json,
		});
		return 1;
	}
	const prior = readFleetResult(rootId);
	const record = readFleetRootRecord(rootId);
	if (prior !== null) {
		renderRoot(rootReport(rootId, "already_sealed", record?.pid ?? null, prior), json);
		return EXIT_CODES.success;
	}
	if (record === null) {
		writeCliFailure({
			path,
			slug: "not_found",
			message: `fleet root ${rootId} has no readable root record to stop`,
			json,
		});
		return 1;
	}
	if (record.host !== hostname()) {
		return refuse(path, `fleet root ${rootId} belongs to host ${record.host}; run ${path.join(" ")} there`, json);
	}
	const initialState = fleetRootState(record, false);
	if (initialState === "result_not_saved") {
		return refuse(path, fleetRootResultNotSavedMessage(rootId, record.resultError), json);
	}
	if (initialState === "orphaned") {
		return refuse(
			path,
			`fleet root ${rootId}'s owner (pid ${record.pid}) is gone and the root never sealed (owner_gone); cancel its runs by run id`,
			json,
		);
	}
	writeRootCancelRequest(rootId, reason);
	const deadline = Date.now() + settleWaitMs;
	let result: Record<string, unknown> | null = null;
	for (;;) {
		result = readFleetResult(rootId);
		if (result !== null || Date.now() >= deadline) break;
		const current = readFleetRootRecord(rootId);
		const currentState = current !== null ? fleetRootState(current, false) : null;
		if (currentState === "result_not_saved") {
			return refuse(path, fleetRootResultNotSavedMessage(rootId, current?.resultError), json);
		}
		if (currentState === "orphaned") {
			// The owner died after the request and before sealing: nothing will apply it, so the stop failed.
			return refuse(
				path,
				`fleet root ${rootId}'s owner (pid ${record.pid}) exited before it sealed (owner_gone); cancel its runs by run id`,
				json,
			);
		}
		await sleep(POLL_MS);
	}
	const report = rootReport(rootId, "requested", record.pid, result);
	renderRoot(report, json);
	return exitForState(report.state);
}
