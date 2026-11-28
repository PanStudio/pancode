// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import {
	continuationCountsAgainstCap,
	JOB_FAILED_POLL_WAKE,
	TURN_CONTINUATION_CAP,
	type TurnContinuationCause,
} from "../../../core/job-types.js";
import { jobExecutionTimeoutMs, jobPendingConditions } from "../job-model.js";
import type { JobEvidence, JobRecord, JobRunResult } from "../job-types.js";
import { eventJob, eventJobFailed, type JobRuntime, type LiveExecution } from "./runtime.js";

/** Reaches the running turn as its stop reason, so it names the bound that fired and the field that sets it (#445). */
export function executionTimeoutReason(job: JobRecord, kind: LiveExecution["kind"]): string {
	const bound = jobExecutionTimeoutMs(job.spec, kind);
	return `execution timeout after ${bound}ms (${job.spec.timeoutDefaulted === true ? "the job's default" : "the job's timeout_ms"})`;
}

/**
 * A later occurrence already continues a stopped run, so this answers only
 * for the turn nothing would pick up: a main job's final occurrence or a
 * follow-up. An explicit timeout is a bound someone chose and never resumes,
 * and a person's cancel is forced without a clock, so it never does either.
 */
export function pollFailed(evidence: JobEvidence): boolean {
	return evidence.outcome === "failed" || evidence.outcome === "timed_out";
}

export function continuationCause(
	rt: Pick<JobRuntime, "options">,
	job: JobRecord,
	execution: LiveExecution,
	evidence: JobEvidence,
	result: JobRunResult,
): TurnContinuationCause | null {
	const { options } = rt;
	if (evidence.cleanupUnresolved || job.generation !== execution.generation) return null;
	if (execution.kind === "run" && job.spec.runner.kind !== "main") {
		// The turn that made this job ended waiting on its match, so without this nothing ever wakes it (#445).
		const waited =
			(job.spec.until !== null || eventJob(job)) &&
			job.spec.onMatch.kind === "main_turn" &&
			job.state === "active" &&
			(execution.forced === null || execution.clockExpired === true) &&
			options.continuation?.allowed(job) === true;
		if (!waited) return null;
		if (eventJobFailed(job, evidence)) return "polls_failing";
		if (job.spec.count !== null && job.starts >= job.spec.count) return "job_exhausted";
		if (eventJob(job)) return null;
		return pollFailed(evidence) && (job.failedPolls ?? 0) + 1 >= JOB_FAILED_POLL_WAKE && job.pollFailureWoken !== true
			? "polls_failing"
			: null;
	}
	let cause: TurnContinuationCause | null = null;
	if (execution.clockExpired === true) cause = job.spec.timeoutDefaulted === true ? "clock" : null;
	else if (execution.forced !== null) cause = null;
	else if (result.stoppedBy !== undefined) cause = result.stoppedBy;
	else if (evidence.errorClass === "infrastructure") cause = "failure";
	if (cause === null) return null;
	// The operator asked this job to keep going until they stop it, so the continuation cap does not end it (#450).
	if (
		job.spec.untilStopped !== true &&
		continuationCountsAgainstCap(cause) &&
		(job.clockResumes ?? 0) >= TURN_CONTINUATION_CAP
	)
		return null;
	const uncontinued =
		execution.kind === "delivery"
			? job.delivery?.kind === "main_turn"
			: job.state === "active" &&
				job.spec.runner.kind === "main" &&
				job.spec.count !== null &&
				job.starts >= job.spec.count;
	return uncontinued && options.continuation?.allowed(job) === true ? cause : null;
}

export const CONTINUATION_REASON: Record<TurnContinuationCause, string> = {
	clock: "the job's default timeout ended it",
	failure: "it failed",
	tool_budget: "it reached the per-turn tool budget",
	step: "it ran one step of a template that runs one step per turn",
	loop_guard: "the loop guard locked its tools",
	retries_exhausted: "provider retries ran out",
	compaction: "context compaction failed",
	job_exhausted: "it ran out of its starts before its condition matched",
	job_deadline: "it reached its for_ms deadline before its condition matched",
	polls_failing: "its polls keep failing",
};

export function queueContinuation(
	rt: Pick<JobRuntime, "now">,
	draft: JobRecord,
	occurrenceId: string,
	cause: TurnContinuationCause,
	evidence: JobEvidence,
): void {
	const { now } = rt;
	const counted = continuationCountsAgainstCap(cause);
	if (counted) draft.clockResumes = (draft.clockResumes ?? 0) + 1;
	const pending =
		cause === "job_exhausted" || cause === "job_deadline" ? jobPendingConditions(draft.spec, evidence) : [];
	const failed = cause === "polls_failing" && eventJob(draft);
	const detail =
		(cause === "failure" || failed) && evidence.summary
			? `: ${evidence.summary.slice(0, 200)}`
			: pending.length > 0
				? `; still pending: ${pending.join("; ")}`
				: "";
	draft.delivery = {
		id: `${draft.id}:clock-resume:${counted ? draft.clockResumes : randomUUID()}`,
		occurrenceId,
		kind: "main_turn",
		state: "pending",
		createdAt: now(),
		startedAt: null,
		endedAt: null,
		reason: `${failed ? "its event subscription failed" : CONTINUATION_REASON[cause]}${detail}`,
		evidence: null,
		continuation: cause,
	};
}
