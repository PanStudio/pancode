// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import { jobExecutionTimeoutMs, jobHasUnresolvedCleanup, jobIsComplete, sameJobOwner } from "../job-model.js";
import type { JobExecutionContext, JobRunResult } from "../job-types.js";
import { executionTimeoutReason } from "./continuation.js";
import {
	copy,
	deadlineAdmits,
	deadlineMayEnd,
	errorText,
	eventJob,
	type JobRuntime,
	type LiveExecution,
	POLL_MS,
} from "./runtime.js";
import { type SettleRuntime, settle } from "./settle.js";

type LaunchRuntime = SettleRuntime &
	Pick<JobRuntime, "records" | "owned" | "isCommandCleanupBlocked" | "live" | "canStart" | "startExecution">;

function launch(rt: LaunchRuntime, id: string, kind: LiveExecution["kind"]): void {
	const {
		current,
		failAdmission,
		live,
		retryAt,
		spanNow,
		options,
		canStart,
		now,
		commit,
		dropDelivery,
		startExecution,
		report,
		schedule,
	} = rt;
	const job = current(id);
	// A bounded cleanup return cannot release its process capacity (#411).
	if (kind === "run" && job.spec.runner.kind === "command" && rt.isCommandCleanupBlocked()) {
		failAdmission(
			id,
			{ status: "denied", reason: "command capacity blocked by unresolved cleanup; termination unconfirmed" },
			kind,
		);
		return;
	}
	const main = kind === "delivery" ? job.delivery?.kind === "main_turn" : job.spec.runner.kind === "main";
	// Draining an event job's arrivals runs no process and no turn, so it waits on no capacity.
	const occupied =
		kind === "run" && eventJob(job)
			? 0
			: [...live.entries()].filter(([otherId, other]) => {
					const row = current(otherId);
					return main
						? sameJobOwner(row.owner, job.owner) &&
								(other.kind === "delivery" ? row.delivery?.kind === "main_turn" : row.spec.runner.kind === "main")
						: kind === "run" && other.kind === "run" && row.spec.runner.kind === "command";
				}).length;
	if (occupied >= (main ? 1 : 2)) {
		failAdmission(
			id,
			{ status: "wait", reason: main ? "main job turn is occupied" : "command job capacity is occupied" },
			kind,
		);
		retryAt.set(id, spanNow() + POLL_MS);
		return;
	}
	const executionId = kind === "delivery" ? job.delivery?.id : job.pending?.id;
	if (!executionId) return;
	const execution: LiveExecution = {
		abort: new AbortController(),
		kind,
		id: executionId,
		generation: job.generation,
		started: false,
		timeoutAt: spanNow() + jobExecutionTimeoutMs(job.spec, kind),
		forced: null,
		promise: Promise.resolve(),
	};
	live.set(id, execution);
	execution.promise = (async () => {
		let result: JobRunResult | null = null;
		try {
			const admission = await options.ports.admit({ job: copy(job), phase: kind, signal: execution.abort.signal });
			const latest = current(id);
			if (!canStart(latest, execution)) {
				// Past the deadline nothing makes this delivery admissible again; retrying it re-ran admission every poll.
				if (
					kind === "delivery" &&
					latest.persistenceError === null &&
					latest.delivery?.state === "pending" &&
					!deadlineAdmits(latest, kind, now())
				) {
					commit(latest, (draft) => dropDelivery(draft, "deadline"));
					return;
				}
				const refusal = options.ports.ownerRefusal(latest.owner);
				result = {
					outcome: "deferred",
					summary: refusal !== null ? `scope unavailable after admission: ${refusal}` : "scope unavailable after admission",
				};
				return;
			}
			if (admission.status !== "ready") {
				failAdmission(id, admission, kind);
				return;
			}
			const context: JobExecutionContext = {
				job: copy(current(id)),
				executionId,
				signal: execution.abort.signal,
				start: () => startExecution(id, execution),
			};
			result = await (kind === "delivery" ? options.ports.deliver(context) : options.ports.run(context));
		} catch (error) {
			result = { outcome: "failed", summary: errorText(error), errorClass: "infrastructure" };
			report(error);
		} finally {
			try {
				if (result !== null) settle(rt, id, execution, result);
			} catch (settleError) {
				report(settleError);
			}
			live.delete(id);
			// Settlement may have queued a longer wait for a failed continuation; the poll must not shorten it (#445).
			retryAt.set(id, Math.max(retryAt.get(id) ?? 0, spanNow() + POLL_MS));
			schedule();
		}
	})();
}

export function tick(
	rt: LaunchRuntime & Pick<JobRuntime, "amend" | "closed" | "pumping" | "pauseForNavigation">,
): void {
	const {
		records,
		owned,
		current,
		live,
		now,
		terminal,
		abortLive,
		spanNow,
		amend,
		commit,
		options,
		pauseForNavigation,
		retryAt,
		report,
		schedule,
	} = rt;
	if (rt.closed || rt.pumping) return;
	rt.pumping = true;
	try {
		for (const initial of records.values()) {
			if (!owned(initial) || jobHasUnresolvedCleanup(initial)) continue;
			const id = initial.id;
			try {
				let job = current(id);
				const execution = live.get(id);
				if (
					!jobIsComplete(job) &&
					deadlineMayEnd(job) &&
					job.spec.deadlineAt !== null &&
					now() >= job.spec.deadlineAt &&
					job.reason !== "deadline"
				) {
					if (job.persistenceError === null) terminal(id, "deadline");
					else abortLive(id, "deadline", "timed_out");
					continue;
				}
				if (execution && spanNow() >= execution.timeoutAt && !execution.abort.signal.aborted) {
					try {
						if (job.persistenceError === null)
							commit(job, (draft) => {
								draft.cancelRequested = true;
								draft.pendingReason = "execution timeout; awaiting settlement";
							});
					} finally {
						execution.clockExpired = true;
						abortLive(id, executionTimeoutReason(job, execution.kind), "timed_out");
					}
					job = current(id);
				}
				if (job.persistenceError !== null) continue;
				if (job.state === "active" || job.delivery?.state === "pending") {
					const refusal = options.ports.ownerRefusal(job.owner);
					if (refusal !== null) {
						pauseForNavigation(id, `owning session is no longer current: ${refusal}`);
						continue;
					}
				}
				const waits = execution !== undefined || spanNow() < (retryAt.get(id) ?? 0);
				if (job.state === "active" && job.nextDueAt !== null && job.nextDueAt <= now()) {
					// The commit of the start, or of what keeps it from starting, carries the slot of a job that launches below.
					const reserve = waits || job.pending !== null || job.pendingReason !== null ? commit : amend;
					job = reserve(job, (draft) => {
						const due = draft.nextDueAt as number;
						const newest = due + Math.floor((now() - due) / draft.spec.intervalMs) * draft.spec.intervalMs;
						// An event job runs only when an arrival wakes it.
						draft.nextDueAt = eventJob(draft) ? null : newest + draft.spec.intervalMs;
						if (draft.spec.count === null || draft.starts < draft.spec.count) {
							// A reserved pending occurrence keeps its identity until admission settles (#411).
							if (!draft.pending)
								draft.pending = {
									id: `${id}:occurrence:${randomUUID()}`,
									scheduledAt: newest,
									startedAt: null,
									endedAt: null,
									state: "pending",
									evidence: null,
								};
							else if (!execution || execution.started) draft.pending.scheduledAt = newest;
						}
					});
				}
				if (waits || job.state === "paused") continue;
				if (job.delivery?.state === "pending") launch(rt, id, "delivery");
				else if (job.state === "active" && job.pending) launch(rt, id, "run");
			} catch (error) {
				report(error);
			}
		}
	} finally {
		rt.pumping = false;
		schedule();
	}
}
