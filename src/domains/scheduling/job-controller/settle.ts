// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import {
	continuationCountsAgainstCap,
	TURN_CONTINUATION_CAP,
	turnContinuationDelayMs,
} from "../../../core/job-types.js";
import {
	clipJobText,
	JOB_EVENT_IDS_LIMIT,
	JOB_HISTORY_LIMIT,
	jobConditionsMet,
	jobEvidence,
	jobExecutionTimeoutMs,
} from "../job-model.js";
import type { JobRunResult } from "../job-types.js";
import { continuationCause, executionTimeoutReason, pollFailed, queueContinuation } from "./continuation.js";
import { errorText, eventJob, eventJobFailed, type JobRuntime, type LiveExecution } from "./runtime.js";

export type SettleRuntime = Pick<
	JobRuntime,
	| "current"
	| "cleanupBlocked"
	| "now"
	| "terminal"
	| "spanNow"
	| "abortLive"
	| "commit"
	| "dropDelivery"
	| "failAdmission"
	| "blockUnresolvedCleanup"
	| "options"
	| "retryAt"
	| "schedule"
	| "report"
>;

export function settle(rt: SettleRuntime, id: string, execution: LiveExecution, result: JobRunResult): void {
	const {
		current,
		now,
		terminal,
		spanNow,
		abortLive,
		commit,
		dropDelivery,
		failAdmission,
		blockUnresolvedCleanup,
		options,
		retryAt,
		schedule,
		report,
	} = rt;
	let job = current(id);
	if (result.cleanupUnresolved === true) rt.cleanupBlocked = true;
	if (job.persistenceError !== null) return;
	// A completion microtask may run before an already-due timer callback (#411).
	if (
		!execution.abort.signal.aborted &&
		execution.kind === "run" &&
		job.spec.deadlineAt !== null &&
		now() >= job.spec.deadlineAt
	) {
		job = terminal(id, "deadline");
	} else if (!execution.abort.signal.aborted && spanNow() >= execution.timeoutAt) {
		abortLive(id, executionTimeoutReason(job, execution.kind), "timed_out");
	}
	if (!execution.started) {
		if (execution.abort.signal.aborted || job.generation !== execution.generation) {
			commit(job, (draft) => {
				draft.cancelRequested = false;
				if (execution.kind === "delivery" && draft.delivery?.state === "pending")
					dropDelivery(draft, errorText(execution.abort.signal.reason ?? "scope changed"));
			});
		} else if (result.outcome === "deferred") {
			failAdmission(id, { status: "wait", reason: result.summary ?? "host unavailable" }, execution.kind);
		} else {
			failAdmission(
				id,
				{ status: "denied", reason: result.summary ?? "runner did not acknowledge execution start" },
				execution.kind,
			);
		}
		return;
	}
	const normalized =
		result.outcome === "deferred"
			? {
					outcome: "failed" as const,
					summary: "runner deferred after acknowledging execution",
					...(result.cleanupUnresolved === true ? { cleanupUnresolved: true } : {}),
					errorClass: "execution" as const,
				}
			: result;
	const evidence = jobEvidence(normalized, execution.forced ?? undefined);
	const previous = job.history.at(-1)?.evidence;
	if (
		execution.kind === "run" &&
		job.spec.runner.kind === "command" &&
		evidence.outcome === "succeeded" &&
		previous &&
		evidence.jsonComplete &&
		!evidence.truncated &&
		!previous.truncated &&
		["succeeded", "noop"].includes(previous.outcome) &&
		previous.summary === evidence.summary &&
		previous.jsonComplete === evidence.jsonComplete &&
		JSON.stringify(previous.json) === JSON.stringify(evidence.json)
	)
		evidence.outcome = "noop";
	const resuming = continuationCause(rt, job, execution, evidence, result);
	const rawDurationMs = execution.startedMono !== undefined ? Math.round(spanNow() - execution.startedMono) : undefined;
	const durationMs =
		rawDurationMs !== undefined && Number.isSafeInteger(rawDurationMs) ? Math.max(0, rawDurationMs) : undefined;
	commit(job, (draft) => {
		if (!evidence.cleanupUnresolved) draft.cancelRequested = false;
		draft.costUsd = draft.costUsd === null || evidence.costUsd === null ? null : draft.costUsd + evidence.costUsd;
		if (execution.kind === "delivery") {
			if (!draft.delivery || draft.delivery.id !== execution.id) throw new Error("job: mismatched delivery settlement");
			draft.delivery.evidence = evidence;
			draft.delivery.endedAt = now();
			if (durationMs !== undefined) draft.delivery.durationMs = durationMs;
			draft.delivery.state = evidence.cleanupUnresolved
				? "failed"
				: execution.forced !== null
					? "dropped"
					: ["succeeded", "noop"].includes(evidence.outcome)
						? "delivered"
						: "failed";
			draft.delivery.reason = evidence.summary || execution.forced;
			if (draft.reason === "condition") draft.state = "terminal";
			draft.pendingReason = null;
			if (evidence.cleanupUnresolved) blockUnresolvedCleanup(draft);
			else if (resuming !== null) queueContinuation(rt, draft, draft.delivery.occurrenceId, resuming, evidence);
			return;
		}
		if (!draft.active || draft.active.id !== execution.id) throw new Error("job: mismatched occurrence settlement");
		const occurrence = {
			...draft.active,
			state: "terminal" as const,
			endedAt: now(),
			...(durationMs !== undefined ? { durationMs } : {}),
			evidence,
		};
		draft.history = [...draft.history, occurrence].slice(-JOB_HISTORY_LIMIT);
		draft.active = null;
		// Evidence and counters cross one durable commit barrier (#411).
		draft.settled += 1;
		if (draft.spec.runner.kind === "command") draft.failedPolls = pollFailed(evidence) ? (draft.failedPolls ?? 0) + 1 : 0;
		if (eventJob(draft) && draft.generation === execution.generation) {
			if (result.eventCursor !== undefined) draft.eventCursor = result.eventCursor;
			if (result.eventIds !== undefined) draft.eventIds = result.eventIds.slice(-JOB_EVENT_IDS_LIMIT);
		}
		if (evidence.cleanupUnresolved) {
			blockUnresolvedCleanup(draft);
			return;
		}
		if (draft.state === "active") draft.pendingReason = null;
		if (draft.state === "terminal") return;
		const matched =
			draft.generation === execution.generation &&
			(draft.spec.until !== null || eventJob(draft)) &&
			jobConditionsMet(draft.spec, evidence).every(Boolean);
		if (matched) {
			draft.reason = "condition";
			if (draft.state !== "paused") draft.state = "terminal";
			draft.nextDueAt = null;
			draft.pending = null;
			draft.delivery = {
				id: `${draft.id}:delivery:${draft.starts}`,
				occurrenceId: occurrence.id,
				kind: draft.spec.onMatch.kind,
				state: "pending",
				createdAt: now(),
				startedAt: null,
				endedAt: null,
				reason: null,
				evidence: null,
			};
		} else if (draft.generation === execution.generation && eventJobFailed(draft, evidence)) {
			// Retrying cannot fix an unknown event, a refused subscription or invalid arguments.
			draft.state = "terminal";
			draft.reason = "failure";
			draft.pending = null;
			draft.nextDueAt = null;
			draft.pendingReason = evidence.summary;
			if (resuming !== null) queueContinuation(rt, draft, occurrence.id, resuming, evidence);
		} else if (draft.spec.count !== null && draft.starts >= draft.spec.count) {
			draft.state = "terminal";
			draft.reason = "count";
			draft.pending = null;
			draft.nextDueAt = null;
			if (resuming !== null) queueContinuation(rt, draft, occurrence.id, resuming, evidence);
		} else if (draft.generation !== execution.generation) {
			return;
		} else if (evidence.errorClass === "permission") {
			draft.state = "paused";
			draft.nextDueAt = null;
			draft.pending = null;
			draft.pendingReason = evidence.summary;
		} else if (evidence.errorClass === "infrastructure" || evidence.outcome === "timed_out") {
			draft.consecutiveFailures += 1;
			draft.pending = null;
			// At yolo nobody is there to resume it, so it backs off until its count or deadline ends it (#445).
			// A job that runs until stopped backs off the same way instead of pausing, so an outage does not end hours of work (#450).
			if (
				draft.consecutiveFailures >= 3 &&
				draft.spec.untilStopped !== true &&
				options.continuation?.allowed(draft) !== true
			) {
				draft.state = "paused";
				draft.nextDueAt = null;
				// The operator reads this after the fact, so it carries the failure and not only the count (#445).
				const last = evidence.summary.slice(0, 200);
				draft.pendingReason = `three consecutive infrastructure failures${last ? `; last: ${last}` : ""}`;
			} else if (draft.state === "active" && eventJob(draft)) {
				// The subscription reconnects on its own clock; this run only recorded that it failed.
				draft.pendingReason = clipJobText(`subscription failing; reconnecting: ${evidence.summary.slice(0, 200)}`);
			} else if (draft.state === "active") {
				const retryAfter =
					typeof result.retryAfterMs === "number" && Number.isFinite(result.retryAfterMs)
						? Math.max(0, result.retryAfterMs)
						: 0;
				draft.nextDueAt =
					now() +
					Math.max(draft.spec.intervalMs, Math.min(300_000, 1000 * 2 ** (draft.consecutiveFailures - 1)), retryAfter);
			}
		} else draft.consecutiveFailures = 0;
		// The job stays active behind this wake. Only one execution per job runs at a time, so polls wait for it (#445).
		if (resuming === "polls_failing" && draft.state === "active") {
			draft.pollFailureWoken = true;
			queueContinuation(rt, draft, occurrence.id, resuming, evidence);
		}
	});
	// The commit is the authority: a branch that returned early queued nothing to announce.
	const queued = current(id).delivery;
	if (resuming !== null && queued?.continuation !== undefined && queued.id !== job.delivery?.id) {
		const attempt = current(id).clockResumes ?? 1;
		if (resuming === "failure") {
			retryAt.set(id, spanNow() + turnContinuationDelayMs(attempt, result.retryAfterMs));
			schedule();
		} else if (
			job.spec.untilStopped === true &&
			continuationCountsAgainstCap(resuming) &&
			attempt > TURN_CONTINUATION_CAP
		) {
			// Past the cap only the cost ceiling bounds a job that runs until stopped, and a free route has none.
			retryAt.set(id, spanNow() + turnContinuationDelayMs(attempt - TURN_CONTINUATION_CAP, result.retryAfterMs));
			schedule();
		}
		try {
			options.continuation?.resumed(current(id), jobExecutionTimeoutMs(job.spec, execution.kind), resuming);
		} catch (error) {
			report(error);
		}
	}
}
