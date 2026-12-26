// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Which failed workers still need the operator: what a retry or a clean turn settled, and what nobody has read yet. */

import type { RunValidation } from "../../core/run-row.js";
import { PARTIAL_WORK_SHORT_LABEL } from "../../core/views/run-lifecycle.js";
import { isCheckerValidationExempt } from "../../domains/dispatch/failure-headline.js";
import { type DispatchBoardRow, isPartialWorkRow, isTerminalStatus } from "../dispatch-row-model.js";
import type { HarnessFactsSource } from "../harness-facts.js";
import { GLYPH } from "../theme/index.js";
import { runIntegrityOf } from "../worker-activity.js";

export interface FleetAttentionCounts {
	readonly failures: number;
	readonly partials: number;
}

const FRESH_FAILURE_MS = 10_000;
const ZERO_ATTENTION: FleetAttentionCounts = { failures: 0, partials: 0 };

/** Plain-language summary of failure and partial-work counts with a shared leading word (`earlier`, `unread`). */
export function formatAttentionCounts(counts: FleetAttentionCounts, lead: string): string | null {
	if (counts.failures === 0 && counts.partials === 0) return null;
	const parts: string[] = [];
	if (counts.failures > 0) parts.push(`${counts.failures} ${lead} failure${counts.failures === 1 ? "" : "s"}`);
	if (counts.partials > 0) {
		const prefix = counts.failures === 0 ? `${lead} ` : "";
		parts.push(`${counts.partials} ${prefix}${PARTIAL_WORK_SHORT_LABEL} ${counts.partials === 1 ? "run" : "runs"}`);
	}
	return parts.join(` ${GLYPH.sep} `);
}

export interface FleetFailureReview {
	unreadAttention(): FleetAttentionCounts;
	/** A live run of this session, or an unread failure of the last ten seconds that no retry made good (#70). */
	hasCurrentRun(): boolean;
	acknowledgeFailure(row: DispatchBoardRow): void;
}

function validationOf(row: DispatchBoardRow): RunValidation {
	if (row.hostVerification === "rejected" || row.validationFailure !== undefined) return "failed";
	if (isCheckerValidationExempt(row, row.trust?.axes.validationGrounding)) return "none";
	switch (row.trust?.axes.validationGrounding) {
		case "validated":
			return "passed";
		case "failed":
			return "failed";
		case "ungrounded":
			return "self-reported";
		case "absent":
			return "none";
		default:
			return "unknown";
	}
}

function settledFailure(row: DispatchBoardRow): boolean {
	if (row.status === "failed" || row.status === "stalled") return true;
	return (
		row.status === "completed" &&
		(validationOf(row) === "failed" || runIntegrityOf(row.trust?.axes.artifactIntegrity) === "compromised")
	);
}

function workItemIdentity(row: DispatchBoardRow): string | null {
	if (typeof row.assignmentId !== "string" || row.assignmentId.length === 0) return null;
	if (row.phase?.stepId) return `${row.assignmentId}:step:${row.phase.stepId}`;
	if (row.council) {
		return `${row.assignmentId}:council:${row.council.group}:${row.council.label}:${row.council.round}`;
	}
	if (row.gate) return `${row.assignmentId}:gate:${row.gate.role}:${row.gate.cycle}`;
	// Only an explicitly single-work-item dispatch may use a bare assignmentId; a shared or unclassified root stays unresolved.
	return row.assignmentScope === "single" ? `single:${row.assignmentId}` : null;
}

/**
 * Highest and second-highest attempt per work-item identity (with distinct `runId`) so checking
 * whether another run has a strictly higher attempt is O(1) instead of O(N) per failure.
 */
interface RetryPeak {
	maxAttempt: number;
	maxRunId: string;
	secondAttempt: number;
}

function indexRetryAttempts(rows: ReadonlyArray<DispatchBoardRow>): Map<string, RetryPeak> {
	const index = new Map<string, RetryPeak>();
	for (const row of rows) {
		if (typeof row.attempt !== "number") continue;
		const work = workItemIdentity(row);
		if (work === null) continue;
		const peak = index.get(work);
		if (peak === undefined) {
			index.set(work, { maxAttempt: row.attempt, maxRunId: row.runId, secondAttempt: Number.NEGATIVE_INFINITY });
		} else if (row.runId === peak.maxRunId) {
			if (row.attempt > peak.maxAttempt) peak.maxAttempt = row.attempt;
		} else if (row.attempt > peak.maxAttempt) {
			peak.secondAttempt = peak.maxAttempt;
			peak.maxAttempt = row.attempt;
			peak.maxRunId = row.runId;
		} else if (row.attempt > peak.secondAttempt) {
			peak.secondAttempt = row.attempt;
		}
	}
	return index;
}

function hasProvenRetry(index: ReadonlyMap<string, RetryPeak>, work: string | null, failed: DispatchBoardRow): boolean {
	if (work === null || typeof failed.attempt !== "number") return false;
	const peak = index.get(work);
	if (peak === undefined) return false;
	const bestOther = peak.maxRunId !== failed.runId ? peak.maxAttempt : peak.secondAttempt;
	return bestOther > failed.attempt;
}

export interface SettledFailureClassification {
	readonly unresolved: DispatchBoardRow[];
	/** Failures superseded by a terminally successful retry of the same work item (matches `/fleet` recovered). */
	readonly succeededRetryCount: number;
	/** Failures currently being retried by an active same-work-item attempt. */
	readonly retryingCount: number;
	/** Hard failures and partial-work runs with no retry, quieted only because the parent moved on cleanly (`/fleet` still lists them). */
	readonly earlier: FleetAttentionCounts;
}

/**
 * Partition settled worker failures into unresolved vs. quieted failures, preserving the exact reason
 * breakdown so callers can distinguish `/fleet`-recovered retries from in-flight retries or earlier turns:
 *   - `succeededRetryCount`: terminally successful retry of the same work item (exact `/fleet` recovery predicate)
 *   - `retryingCount`: same-work-item retry still in flight (`enqueued` / `running` / `cancelling` / `retrying` / `stale`)
 *   - `earlier`: hard failures and partial-work runs with no retry, quieted only because `lastCleanTurnSettledAt > settledAtMs`
 * Never infers recovery from equal attempts, shared fleet roots alone, or matching task summaries.
 */
export function classifySettledFailures(
	liveRows: ReadonlyArray<DispatchBoardRow>,
	settledRows: ReadonlyArray<DispatchBoardRow>,
	lastCleanTurnSettledAt: number | null = null,
): SettledFailureClassification {
	const failed = settledRows.filter(settledFailure);
	if (failed.length === 0) {
		return {
			unresolved: [],
			succeededRetryCount: 0,
			retryingCount: 0,
			earlier: ZERO_ATTENTION,
		};
	}

	const succeededIndex = indexRetryAttempts(
		settledRows.filter((row) => row.status === "completed" && !settledFailure(row)),
	);
	const activeIndex = indexRetryAttempts(liveRows.filter((row) => !isTerminalStatus(row.status)));
	const unresolved: DispatchBoardRow[] = [];
	let succeededRetryCount = 0;
	let retryingCount = 0;
	let earlierFailures = 0;
	let earlierPartials = 0;

	for (const row of failed) {
		const failedAt = row.settledAtMs ?? 0;
		const work = workItemIdentity(row);
		if (hasProvenRetry(succeededIndex, work, row)) {
			succeededRetryCount += 1;
		} else if (hasProvenRetry(activeIndex, work, row)) {
			retryingCount += 1;
		} else if (lastCleanTurnSettledAt !== null && failedAt > 0 && lastCleanTurnSettledAt > failedAt) {
			if (isPartialWorkRow(row)) earlierPartials += 1;
			else earlierFailures += 1;
		} else {
			unresolved.push(row);
		}
	}
	return {
		unresolved,
		succeededRetryCount,
		retryingCount,
		earlier: { failures: earlierFailures, partials: earlierPartials },
	};
}

function isOwnRow(row: DispatchBoardRow): boolean {
	return row.foreign !== true && row.earlier !== true;
}

export function createFleetFailureReview(
	facts: Pick<HarnessFactsSource, "liveDispatchRows" | "settledWorkerRows" | "currentRevision">,
): FleetFailureReview {
	const acknowledged = new Set<string>();
	let unread: { revision: number; counts: FleetAttentionCounts } | null = null;
	const isUnread = (row: DispatchBoardRow): boolean =>
		isOwnRow(row) && settledFailure(row) && !acknowledged.has(row.runId);
	return {
		unreadAttention() {
			const revision = facts.currentRevision;
			if (unread?.revision === revision) return unread.counts;
			const rows = facts.settledWorkerRows().filter(isUnread);
			const partials = rows.filter(isPartialWorkRow).length;
			unread = { revision, counts: { failures: rows.length - partials, partials } };
			return unread.counts;
		},
		hasCurrentRun() {
			if (facts.liveDispatchRows().length > 0) return true;
			const oldest = Date.now() - FRESH_FAILURE_MS;
			const fresh = (row: DispatchBoardRow): boolean => (row.settledAtMs ?? 0) > oldest && isUnread(row);
			const settled = facts.settledWorkerRows();
			return settled.some(fresh) && classifySettledFailures([], settled).unresolved.some(fresh);
		},
		acknowledgeFailure(row) {
			if (!isUnread(row)) return;
			acknowledged.add(row.runId);
			unread = null;
		},
	};
}
