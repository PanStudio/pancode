// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { telemetryRunDirectory } from "../../core/telemetry/paths.js";
import { sleep } from "../../core/timers.js";
import type { DispatchContract } from "../../domains/dispatch/contract.js";
import { withoutLandCardClause } from "../../domains/dispatch/merge-gate.js";
import { type RunCallUsage, runUsageFromCallRecords } from "../../domains/dispatch/run-call-usage.js";
import { isTerminalRunEnvelope, type RunEnvelope, type RunOutcome } from "../../domains/dispatch/types.js";
import { readCallJournalSync } from "../../domains/telemetry/call-journal.js";
import { READ_MODEL_FOLD } from "../../domains/telemetry/read-model/primitives.js";
import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import {
	type CollectivesViewScope,
	type CollectivesViewService,
	createCollectivesViewFollower,
	isCollectiveSettled,
	type ScopedCollectiveView,
	waitForCollectivesSettlement,
} from "../../session-control/collectives-view.js";
import type { RunJsonDispatchedRunOutcome } from "./run-json-schema.js";
import type { SettledRunEnvelope } from "./run-json-schema-v2.js";

const SETTLE_POLL_MS = 500;

/**
 * Event-driven settlement wiring for headless runs (spec §13 V1, R34): replaces the 500 ms `listRuns` polling loop
 * with the session-control collectives view (`ledger.appended`) plus terminal run events (`run.completed`,
 * `run.failed`, `run.settled`, `run.aborted`) and shutdown notification.
 */
export interface HeadlessCollectiveWaitOptions {
	readonly service: CollectivesViewService;
	readonly scope: CollectivesViewScope;
	readonly subscribeRunEnd?: (listener: (runId: string) => void) => () => void;
	readonly subscribeShutdown?: (listener: () => void) => () => void;
}

/** Terminal outcomes that mean a dispatched worker did not deliver. */
const UNDELIVERED_OUTCOMES: ReadonlySet<RunOutcome> = new Set([
	"failed",
	"timed_out",
	"stalled",
	"canceled",
	"denied_by_policy",
	"spawn_failed",
]);

export interface DispatchedRunsSettlement {
	/**
	 * Every run the headless turn dispatched, retried attempts included, oldest first: v2's `run_end.dispatch.runs`.
	 * A steer-canceled run reads as it does in `canceled`.
	 */
	runs: ReadonlyArray<RunEnvelope>;
	/** Runs still in flight when waiting stopped; shutdown drain cancels them. */
	live: ReadonlyArray<RunEnvelope>;
	/** Final attempts that ended without delivering (a retried attempt is not final). */
	undelivered: ReadonlyArray<RunEnvelope>;
	/**
	 * Final attempts of assignments the dispatching session canceled through steer (ns:61). The caller asked for the
	 * cancel, so they read canceled and do not fail the run. A cancel during a scheduled retry finds the last attempt
	 * already sealed failed; its entry here still reads canceled and names that attempt's ending in its detail.
	 */
	canceled: ReadonlyArray<RunEnvelope>;
	/**
	 * Schema v2 only (CLI-5): final attempts that did not deliver but a later dispatch of the same task by the same
	 * agent and parent did, so they no longer fail the run. Always empty unless the caller asks for it.
	 */
	superseded: ReadonlyArray<RunEnvelope>;
	/**
	 * Owned collectives in the session's agentives ledger at settlement time (spec §13 V1). Ancestor collectives
	 * inherited across a fork are excluded because they never block a forked session.
	 */
	collectives?: ReadonlyArray<ScopedCollectiveView>;
}

/** A steer-canceled run as it settles: canceled, with the sealed attempt's own ending kept when it was not one. */
function asSteerCanceled(run: RunEnvelope): RunEnvelope {
	if (run.outcome === "canceled") return { ...run, outcomeCode: null };
	const ended = run.outcomeCode ?? run.outcome ?? "unknown";
	return {
		...run,
		outcome: "canceled",
		outcomeCode: null,
		outcomeDetail: `canceled through steer by the dispatching session before its retry; the last attempt ended ${ended}`,
	};
}

function dispatchedBy(dispatch: Pick<DispatchContract, "listRuns">, rootRunId: string): RunEnvelope[] {
	// The ledger selects before it copies rows; a fake that ignores `where` is still filtered here.
	const ours = (run: Readonly<RunEnvelope>): boolean => run.id !== rootRunId && run.lineage?.rootRunId === rootRunId;
	return dispatch.listRuns(undefined, ours).filter(ours);
}

/**
 * Whether a later run of the same task delivered: same agent, same parent, byte-identical task, started after it and
 * sealed `succeeded`. A reworded task is a different task, so its failure still counts.
 */
function supersededBy(failed: RunEnvelope, runs: ReadonlyArray<RunEnvelope>): boolean {
	return runs.some(
		(later) =>
			later.id !== failed.id &&
			later.outcome === "succeeded" &&
			later.agentId === failed.agentId &&
			later.task === failed.task &&
			(later.lineage?.parentRunId ?? null) === (failed.lineage?.parentRunId ?? null) &&
			later.startedAt > failed.startedAt,
	);
}

function ownedCollectivesOf(collectives: ReadonlyArray<ScopedCollectiveView>): ScopedCollectiveView[] {
	return collectives.filter((collective) => collective.inheritedFrom === undefined);
}

/**
 * Wait for both owned collectives in `scope` and any dispatched runs of `rootRunId` using event-driven view and bus
 * signals — never a 500 ms `listRuns` poll (R34).
 */
async function waitForHeadlessSettlement(
	dispatch: Pick<DispatchContract, "listRuns">,
	rootRunId: string,
	isShuttingDown: () => boolean,
	wait: HeadlessCollectiveWaitOptions,
): Promise<ScopedCollectiveView[]> {
	let settled = false;
	let latestOwned: ScopedCollectiveView[] = [];
	const unsubs: Array<() => void> = [];

	const allDone = (collectives: ReadonlyArray<ScopedCollectiveView>): boolean => {
		if (isShuttingDown()) return true;
		const collectivesSettled = collectives.every((collective) => isCollectiveSettled(collective));
		const runsSettled = !dispatchedBy(dispatch, rootRunId).some((run) => !isTerminalRunEnvelope(run));
		return collectivesSettled && runsSettled;
	};

	return await new Promise<ScopedCollectiveView[]>((resolve) => {
		const cleanup = (): void => {
			for (const off of unsubs.splice(0)) off();
		};
		const finish = (owned: ScopedCollectiveView[]): void => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(owned);
		};

		const follower = createCollectivesViewFollower(wait.service, wait.scope, {
			onUpdate: (update) => {
				latestOwned = ownedCollectivesOf(update.snapshot.collectives);
				if (allDone(latestOwned)) finish(latestOwned);
			},
		});
		unsubs.push(() => follower.stop());

		const check = (): void => {
			if (settled) return;
			follower.pull();
			latestOwned = ownedCollectivesOf(follower.snapshot().collectives);
			if (allDone(latestOwned)) finish(latestOwned);
		};

		if (wait.subscribeShutdown !== undefined) {
			unsubs.push(wait.subscribeShutdown(() => check()));
		}
		if (wait.subscribeRunEnd !== undefined) {
			unsubs.push(
				wait.subscribeRunEnd(() => {
					check();
					if (!settled) queueMicrotask(check);
				}),
			);
		}

		latestOwned = ownedCollectivesOf(follower.snapshot().collectives);
		if (allDone(latestOwned)) {
			finish(latestOwned);
			return;
		}
		// Only fall back to polling if the caller wired no run-end subscription and a non-collective run is still live.
		if (
			wait.subscribeRunEnd === undefined &&
			dispatchedBy(dispatch, rootRunId).some((run) => !isTerminalRunEnvelope(run))
		) {
			const timer = setInterval(check, SETTLE_POLL_MS);
			timer.unref?.();
			unsubs.push(() => clearInterval(timer));
		}
	});
}

/**
 * Wait for every run the headless turn dispatched (and every owned collective in the session's agentives ledger) to
 * settle, then report the runs that did not deliver. Detached runs are children of this process, so exiting while they
 * run drains and cancels them; before D3 a coordinator that ended its turn early silently discarded its whole fan-out.
 * Waiting stops when the process starts shutting down (a signal or `--timeout`), and whatever is still live is
 * returned so the caller can name it. With `supersede` (schema v2), a failure a later dispatch of the same task made
 * good moves to `superseded`.
 */
export async function settleDispatchedRuns(
	dispatch: Pick<DispatchContract, "listRuns" | "canceledBySteer">,
	rootRunId: string,
	isShuttingDown: () => boolean,
	options: { supersede?: boolean; collectives?: HeadlessCollectiveWaitOptions } = {},
): Promise<DispatchedRunsSettlement> {
	let settledCollectives: ScopedCollectiveView[] | undefined;
	if (options.collectives !== undefined) {
		settledCollectives = await waitForHeadlessSettlement(dispatch, rootRunId, isShuttingDown, options.collectives);
	} else {
		while (!isShuttingDown() && dispatchedBy(dispatch, rootRunId).some((run) => !isTerminalRunEnvelope(run))) {
			await sleep(SETTLE_POLL_MS);
		}
	}
	const runs = dispatchedBy(dispatch, rootRunId);
	const retried = new Set(
		runs.flatMap((run) => ((run.lineage?.attempt ?? 0) > 0 && run.lineage?.parentRunId ? [run.lineage.parentRunId] : [])),
	);
	const failed = runs.filter(
		(run) =>
			isTerminalRunEnvelope(run) &&
			!retried.has(run.id) &&
			run.outcome !== undefined &&
			run.outcome !== null &&
			UNDELIVERED_OUTCOMES.has(run.outcome),
	);
	// The dispatch domain's typed marker, never the outcome text: only a cancel the steer tool issued leaves the list.
	const steerCanceled = failed.filter((run) => dispatch.canceledBySteer?.(run.id) === true);
	const undeliveredCandidates = failed.filter((run) => !steerCanceled.includes(run));
	const superseded = options.supersede === true ? undeliveredCandidates.filter((run) => supersededBy(run, runs)) : [];
	const canceled = steerCanceled.map(asSteerCanceled);
	// Oldest first; the sort is stable, so runs that started together keep the ledger's order.
	const ordered = [...runs].sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0));
	return {
		runs: ordered.map((run) => canceled.find((entry) => entry.id === run.id) ?? run),
		live: runs.filter((run) => !isTerminalRunEnvelope(run)),
		undelivered: undeliveredCandidates.filter((run) => !superseded.includes(run)),
		canceled,
		superseded,
		...(settledCollectives !== undefined ? { collectives: settledCollectives } : {}),
	};
}

/** Wait for owned collectives to settle when a headless turn has no legacy dispatch ledger bound. */
export async function settleHeadlessCollectives(
	wait: HeadlessCollectiveWaitOptions,
	isShuttingDown: () => boolean,
): Promise<ReadonlyArray<ScopedCollectiveView>> {
	const result = await waitForCollectivesSettlement(wait.service, wait.scope, {
		isShuttingDown,
		...(wait.subscribeShutdown !== undefined ? { onShutdown: wait.subscribeShutdown } : {}),
	});
	return result.collectives;
}

/** Roomy enough for a branch name plus the merge recovery hint, small enough for one stderr line. */
const OUTCOME_DETAIL_MAX_CHARS = 600;

export function boundedOutcomeDetail(detail: string): string {
	const clean = sanitizeCallTargetText(detail);
	return clean.length <= OUTCOME_DETAIL_MAX_CHARS ? clean : `${clean.slice(0, OUTCOME_DETAIL_MAX_CHARS - 1)}…`;
}

/**
 * One entry per run: `id (agent, <outcomeCode or outcome>): <detail>`. A
 * receipt's outcomeCode and outcomeDetail carry the reason (a rejected host
 * check, a withheld merge and its recovery hint), so a headless operator who
 * sees only stderr gets them for every run that has them.
 */
export function describeRuns(runs: ReadonlyArray<RunEnvelope>): string {
	return runs
		.map((run) => {
			const outcome = run.outcomeCode ?? run.outcome;
			const detail = run.outcomeDetail ? `: ${boundedOutcomeDetail(withoutLandCardClause(run.outcomeDetail))}` : "";
			return `${run.id} (${run.agentId}${outcome ? `, ${outcome}` : ""})${detail}`;
		})
		.join(", ");
}

/**
 * The sealed envelope (staticHead included) each run's journal settled with, by run id (M-18), so `run
 * --output-format json` names what a dispatched run was allowed. A run whose journal holds no envelope, or cannot be
 * read, is left out rather than guessed. The read is synchronous: the caller runs it between the turn and the v2
 * envelope, where a yielded tick lets other writers into stdout ahead of the envelope.
 */
export function settledRunEnvelopes(runIds: ReadonlyArray<string>, stateDir: string): Map<string, SettledRunEnvelope> {
	const envelopes = new Map<string, SettledRunEnvelope>();
	for (const runId of runIds) {
		try {
			const read = readCallJournalSync(telemetryRunDirectory(stateDir, runId), ["run.settled"]);
			for (const { record } of read.records) {
				if (record.k === "run.settled" && record.data.envelope !== undefined) envelopes.set(runId, record.data.envelope);
			}
		} catch {
			// An unreadable journal leaves the run without an envelope in the report; the run's own outcome stands.
		}
	}
	return envelopes;
}

/**
 * Each dispatched run's own calls, folded from its run journal as `run_end.usage.children` folds them, so the
 * per-run rows of `run_end.dispatch.runs` add up to the children's scope. A run whose journal holds neither a call nor a
 * reported aggregate, or cannot be read, is left out. Synchronous for the same reason as {@link settledRunEnvelopes}.
 */
export function settledRunUsage(runIds: ReadonlyArray<string>, stateDir: string): Map<string, RunCallUsage> {
	const usage = new Map<string, RunCallUsage>();
	for (const runId of runIds) {
		try {
			const read = readCallJournalSync(telemetryRunDirectory(stateDir, runId));
			const records = read.records.map(({ record }) => record);
			const folded = runUsageFromCallRecords(records, READ_MODEL_FOLD);
			// An ACP delegation reports one run-scope aggregate and no call of its own; that aggregate is the run's usage.
			if (folded.callIds.length > 0 || records.some((record) => record.k === "run.usage_reported"))
				usage.set(runId, folded);
		} catch {
			// An unreadable journal leaves the run without usage in the report; the children's scope still counts it.
		}
	}
	return usage;
}

export function projectDispatchedRunOutcome(run: RunEnvelope): RunJsonDispatchedRunOutcome {
	const route =
		typeof run.connectionId === "string" &&
		run.connectionId.length > 0 &&
		typeof run.wireModelId === "string" &&
		run.wireModelId.length > 0 &&
		typeof run.runtimeId === "string" &&
		run.runtimeId.length > 0
			? { connectionId: run.connectionId, wireModelId: run.wireModelId, runtimeId: run.runtimeId }
			: undefined;
	const routeWarning =
		typeof run.routeWarning === "string" && run.routeWarning.trim().length > 0
			? boundedOutcomeDetail(run.routeWarning)
			: undefined;
	return {
		runId: run.id,
		agentId: run.agentId,
		outcome: run.outcome ?? null,
		outcomeCode: run.outcomeCode ?? null,
		outcomeDetail: run.outcomeDetail ? boundedOutcomeDetail(run.outcomeDetail) : null,
		...(route !== undefined ? { route } : {}),
		...(routeWarning !== undefined ? { routeWarning } : {}),
	};
}
