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
	const job = rt.current(id);
	// A bounded cleanup return cannot release its process capacity (#411).
	if (kind === "run" && job.spec.runner.kind === "command" && rt.isCommandCleanupBlocked()) {
		rt.failAdmission(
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
			: [...rt.live.entries()].filter(([otherId, other]) => {
					const row = rt.current(otherId);
					return main
						? sameJobOwner(row.owner, job.owner) &&
								(other.kind === "delivery" ? row.delivery?.kind === "main_turn" : row.spec.runner.kind === "main")
						: kind === "run" && other.kind === "run" && row.spec.runner.kind === "command";
				}).length;
	if (occupied >= (main ? 1 : 2)) {
		rt.failAdmission(
			id,
			{ status: "wait", reason: main ? "main job turn is occupied" : "command job capacity is occupied" },
			kind,
		);
		rt.retryAt.set(id, rt.spanNow() + POLL_MS);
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
		timeoutAt: rt.spanNow() + jobExecutionTimeoutMs(job.spec, kind),
		forced: null,
		promise: Promise.resolve(),
	};
	rt.live.set(id, execution);
	execution.promise = (async () => {
		let result: JobRunResult | null = null;
		try {
			const admission = await rt.options.ports.admit({ job: copy(job), phase: kind, signal: execution.abort.signal });
			const latest = rt.current(id);
			if (!rt.canStart(latest, execution)) {
				// Past the deadline nothing makes this delivery admissible again; retrying it re-ran admission every poll.
				if (
					kind === "delivery" &&
					latest.persistenceError === null &&
					latest.delivery?.state === "pending" &&
					!deadlineAdmits(latest, kind, rt.now())
				) {
					rt.commit(latest, (draft) => rt.dropDelivery(draft, "deadline"));
					return;
				}
				const refusal = rt.options.ports.ownerRefusal(latest.owner);
				result = {
					outcome: "deferred",
					summary: refusal !== null ? `scope unavailable after admission: ${refusal}` : "scope unavailable after admission",
				};
				return;
			}
			if (admission.status !== "ready") {
				rt.failAdmission(id, admission, kind);
				return;
			}
			const context: JobExecutionContext = {
				job: copy(rt.current(id)),
				executionId,
				signal: execution.abort.signal,
				start: () => rt.startExecution(id, execution),
			};
			result = await (kind === "delivery" ? rt.options.ports.deliver(context) : rt.options.ports.run(context));
		} catch (error) {
			result = { outcome: "failed", summary: errorText(error), errorClass: "infrastructure" };
			rt.report(error);
		} finally {
			try {
				if (result !== null) settle(rt, id, execution, result);
			} catch (settleError) {
				rt.report(settleError);
			}
			rt.live.delete(id);
			// Settlement may have queued a longer wait for a failed continuation; the poll must not shorten it (#445).
			rt.retryAt.set(id, Math.max(rt.retryAt.get(id) ?? 0, rt.spanNow() + POLL_MS));
			rt.schedule();
		}
	})();
}

export function tick(
	rt: LaunchRuntime & Pick<JobRuntime, "amend" | "closed" | "pumping" | "pauseForNavigation">,
): void {
	if (rt.closed || rt.pumping) return;
	rt.pumping = true;
	try {
		for (const initial of rt.records.values()) {
			if (!rt.owned(initial) || jobHasUnresolvedCleanup(initial)) continue;
			const id = initial.id;
			try {
				let job = rt.current(id);
				const execution = rt.live.get(id);
				if (
					!jobIsComplete(job) &&
					deadlineMayEnd(job) &&
					job.spec.deadlineAt !== null &&
					rt.now() >= job.spec.deadlineAt &&
					job.reason !== "deadline"
				) {
					if (job.persistenceError === null) rt.terminal(id, "deadline");
					else rt.abortLive(id, "deadline", "timed_out");
					continue;
				}
				if (execution && rt.spanNow() >= execution.timeoutAt && !execution.abort.signal.aborted) {
					try {
						if (job.persistenceError === null)
							rt.commit(job, (draft) => {
								draft.cancelRequested = true;
								draft.pendingReason = "execution timeout; awaiting settlement";
							});
					} finally {
						execution.clockExpired = true;
						rt.abortLive(id, executionTimeoutReason(job, execution.kind), "timed_out");
					}
					job = rt.current(id);
				}
				if (job.persistenceError !== null) continue;
				if (job.state === "active" || job.delivery?.state === "pending") {
					const refusal = rt.options.ports.ownerRefusal(job.owner);
					if (refusal !== null) {
						rt.pauseForNavigation(id, `owning session is no longer current: ${refusal}`);
						continue;
					}
				}
				const waits = execution !== undefined || rt.spanNow() < (rt.retryAt.get(id) ?? 0);
				if (job.state === "active" && job.nextDueAt !== null && job.nextDueAt <= rt.now()) {
					// The commit of the start, or of what keeps it from starting, carries the slot of a job that launches below.
					const reserve = waits || job.pending !== null || job.pendingReason !== null ? rt.commit : rt.amend;
					job = reserve(job, (draft) => {
						const due = draft.nextDueAt as number;
						const newest = due + Math.floor((rt.now() - due) / draft.spec.intervalMs) * draft.spec.intervalMs;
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
				rt.report(error);
			}
		}
	} finally {
		rt.pumping = false;
		rt.schedule();
	}
}
