// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import type { Static, TSchema } from "typebox";
import { ACP_MAX_JOBS } from "../../../contracts/runtime.js";
import { ACP_JOBS_LIST_METHOD, type AcpJob, AcpJobList } from "../../../contracts/wire.js";
import { AppProblem } from "../../services/problem.js";
import type { Entry } from "../child-entry.js";
import { DROPPED_FRAMES_PER_TURN, TURN_UNREADABLE } from "../child-lifecycle.js";
import { JOB_QUIET_MS, jobChangeIsStructural } from "../jobs.js";
import { begin, failTurn, finish, type TurnSlotsHost } from "./turn-slots.js";

/** The Supervisor members the job projection reads and writes. */
export interface JobProjectionHost extends TurnSlotsHost {
	projected<S extends TSchema>(
		id: string,
		method: string,
		params: unknown,
		schema: S,
		timeoutMs?: number,
	): Promise<Static<S>>;
}

/**
 * Opens or closes a turn PanCode started, a loop's or mail's: its `session/update` frames have no `session/prompt`
 * around them. The prompt stays empty, since nobody asked: the first frame carries what was sent, and its heading.
 */
export function selfTurnChanged(
	host: TurnSlotsHost,
	entry: Entry,
	jobId: string,
	open: boolean,
	canceled = false,
	failure?: AppProblem,
) {
	if (open) {
		if (begin(host, entry, "", { kind: "scheduled", turnId: randomUUID(), jobId })) entry.activeAt = performance.now();
	} else if (entry.turn.kind === "scheduled" && entry.turn.jobId === jobId) {
		if ((entry.droppedFrames ?? 0) > DROPPED_FRAMES_PER_TURN)
			failTurn(host, entry, entry.turn.turnId, new AppProblem("upstream_acp", TURN_UNREADABLE));
		else if (failure !== undefined) failTurn(host, entry, entry.turn.turnId, failure);
		else {
			// The bracket closes before the run settles, so `last` still names the run before this one.
			const stopped = entry.turn.stop !== undefined || canceled;
			const stopReason = stopped ? "cancelled" : "end_turn";
			finish(host, entry, entry.turn.turnId, stopReason, null, null, new Date().toISOString());
		}
	}
}

/**
 * The engine opens a scheduled turn's bracket with `job.changed` carrying `turn`, before the first frame, and closes it
 * the same way after the last, so this entry's turn follows that flag. The job itself then enters the projection, held
 * back when it only moved a counter or a clock.
 */
export function jobChanged(host: JobProjectionHost, entry: Entry, job: AcpJob) {
	selfTurnChanged(host, entry, job.jobId, job.turn, job.cancelRequested);
	const held = host.snapshots.get(entry.id)?.jobs?.find((row) => row.jobId === job.jobId);
	const now = performance.now();
	const due = (entry.jobPublished?.get(job.jobId) ?? Number.NEGATIVE_INFINITY) + JOB_QUIET_MS;
	if (jobChangeIsStructural(held, job) || now >= due) {
		entry.jobPending?.delete(job.jobId);
		publishJob(host, entry, job, now);
		return;
	}
	const pending = entry.jobPending ?? new Map<string, AcpJob>();
	pending.set(job.jobId, job);
	entry.jobPending = pending;
	if (entry.jobTimer === undefined) {
		entry.jobTimer = setTimeout(() => flushJobs(host, entry), Math.max(1, due - now));
		entry.jobTimer.unref();
	}
}

function publishJob(host: JobProjectionHost, entry: Entry, job: AcpJob, now: number) {
	const published = entry.jobPublished ?? new Map<string, number>();
	entry.jobPublished = published;
	published.set(job.jobId, now);
	if (published.size > ACP_MAX_JOBS * 2) published.delete(published.keys().next().value as string);
	host.publish({ type: "job.changed", payload: { resource: entry.id, revision: host.revision(entry.id), job } });
}

function flushJobs(host: JobProjectionHost, entry: Entry) {
	delete entry.jobTimer;
	const pending = [...(entry.jobPending?.values() ?? [])];
	entry.jobPending?.clear();
	if (entry.closing || !host.snapshots.has(entry.id)) return;
	const now = performance.now();
	for (const job of pending) publishJob(host, entry, job, now);
}

/** The engine's own list after a bind or resume; events carry only what changes after it. Best effort, since the strip is auxiliary. */
export async function seedJobs(host: JobProjectionHost, id: string) {
	const entry = host.entries.get(id);
	if (entry?.client.capabilities.jobs?.list !== ACP_JOBS_LIST_METHOD) return;
	try {
		const list = await host.projected(id, ACP_JOBS_LIST_METHOD, { sessionId: id }, AcpJobList);
		host.publish({ type: "job.listed", payload: { resource: id, revision: host.revision(id), jobs: list.jobs } });
	} catch (error) {
		console.error(
			`[pancode:gui] session ${id} could not list its jobs: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

/** A job that is running, due again or being delivered lives in this child process, which parking would end. */
export function liveJobs(host: JobProjectionHost, id: string) {
	return (
		host.snapshots
			.get(id)
			?.jobs?.some(
				(job) =>
					job.state === "active" ||
					(job.state === "terminal" && !job.complete) ||
					job.running ||
					job.turn ||
					job.cancelRequested,
			) === true
	);
}
