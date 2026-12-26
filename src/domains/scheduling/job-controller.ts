// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import { JobClockExpired } from "../../core/job-types.js";
import { processBirthToken } from "../../core/process-identity.js";
import { queueContinuation } from "./job-controller/continuation.js";
import { tick } from "./job-controller/launch.js";
import { assertOwnerCurrent, authorization, CONTROLLER_CLOSED_MESSAGE, recover } from "./job-controller/recover.js";
import {
	copy,
	deadlineAdmits,
	deadlineMayEnd,
	errorText,
	eventJob,
	type JobRuntime,
	type LiveExecution,
} from "./job-controller/runtime.js";
import {
	clipJobText,
	JOB_SESSION_LIMIT,
	jobExecutionTimeoutMs,
	jobHasUnresolvedCleanup,
	jobIsComplete,
	jobSpecHash,
	normalizeJobOwner,
	normalizeJobSpec,
	sameJobOwner,
} from "./job-model.js";
import { createJobStore } from "./job-store.js";
import type {
	JobAdmission,
	JobController,
	JobControllerOptions,
	JobEvidence,
	JobOwner,
	JobRecord,
} from "./job-types.js";

export function createJobController(options: JobControllerOptions): JobController {
	const now = options.now ?? Date.now;
	const spanNow = options.monotonicNow ?? options.now ?? (() => performance.now());
	const store = options.store ?? createJobStore();
	const instanceId = randomUUID();
	const processOwner = { pid: process.pid, birthToken: processBirthToken(), instanceId };
	const records = new Map<string, JobRecord>();
	const live = new Map<string, LiveExecution>();
	const retryAt = new Map<string, number>();
	const creating = new Set<Promise<unknown>>();
	const lifetime = new AbortController();
	let timer: ReturnType<typeof setTimeout> | null = null;
	let closed = false;
	let pumping = false;
	let cleanupBlocked = false;

	function report(error: unknown): void {
		try {
			options.onError?.(error instanceof Error ? error : new Error(String(error)));
		} catch {
			/* Observers cannot turn a persisted transition into a failed launch (#411). */
		}
	}
	function publish(job: JobRecord): void {
		try {
			options.onChange?.({ job: copy(job), complete: jobIsComplete(job) });
		} catch (error) {
			report(error);
		}
	}
	function owned(job: JobRecord): boolean {
		return job.process.instanceId === instanceId;
	}
	function isCommandCleanupBlocked(): boolean {
		return cleanupBlocked || [...records.values()].some((row) => owned(row) && jobHasUnresolvedCleanup(row));
	}
	/** An edit that waits for the next commit to reach the store and the observers. */
	function amend(job: JobRecord, edit: (draft: JobRecord) => void): JobRecord {
		const draft = copy(job);
		edit(draft);
		records.set(job.id, draft);
		return draft;
	}
	function commit(job: JobRecord, edit: (draft: JobRecord) => void): JobRecord {
		const draft = copy(job);
		edit(draft);
		draft.revision = job.revision + 1;
		draft.updatedAt = now();
		draft.persistenceError = null;
		try {
			store.write(draft, job.revision);
		} catch (error) {
			// Keep the durable revision. Failed settlement is never retried as an execution (#411).
			job.persistenceError = clipJobText(errorText(error));
			job.pendingReason = "persistence failed; execution suspended";
			records.set(job.id, job);
			publish(job);
			throw error;
		}
		records.set(job.id, draft);
		publish(draft);
		return draft;
	}
	function current(id: string): JobRecord {
		const job = records.get(id);
		if (!job) throw new Error("job: unknown job");
		return job;
	}
	function scoped(id: string, owner: JobOwner): JobRecord {
		const job = current(id);
		if (!sameJobOwner(job.owner, normalizeJobOwner(owner)))
			throw new Error("job: job belongs to another session or workspace");
		return job;
	}
	function dropDelivery(job: JobRecord, reason: string): void {
		if (job.delivery?.state === "pending") {
			job.delivery.state = "dropped";
			job.delivery.reason = reason;
			job.delivery.endedAt = now();
		}
	}
	function abortLive(id: string, reason: string, outcome: JobEvidence["outcome"]): void {
		const execution = live.get(id);
		if (!execution || execution.abort.signal.aborted) return;
		execution.forced = outcome;
		execution.abort.abort(outcome === "timed_out" ? new JobClockExpired(reason) : new Error(reason));
	}
	function terminal(id: string, reason: "canceled" | "deadline", abortNow = reason === "deadline"): JobRecord {
		const job = current(id);
		if (jobHasUnresolvedCleanup(job)) return job;
		// Like running out of starts, the turn that made this job ended waiting on its match (#450).
		const wake =
			reason === "deadline" &&
			job.state === "active" &&
			job.spec.runner.kind !== "main" &&
			(job.spec.until !== null || eventJob(job)) &&
			job.spec.onMatch.kind === "main_turn" &&
			job.delivery?.state !== "running" &&
			options.continuation?.allowed(job) === true;
		let result: JobRecord;
		try {
			result = commit(job, (draft) => {
				draft.state = "terminal";
				draft.reason = reason;
				draft.pending = null;
				draft.nextDueAt = null;
				draft.pendingReason = null;
				dropDelivery(draft, reason);
				draft.cancelRequested = abortNow && live.has(id);
				if (abortNow) draft.generation += 1;
				const last = draft.history.at(-1);
				if (wake && last?.evidence) queueContinuation(rt, draft, last.id, "job_deadline", last.evidence);
			});
		} finally {
			// A failed cancel receipt must not leave effects running (#411).
			if (abortNow) abortLive(id, reason, reason === "deadline" ? "timed_out" : "canceled");
		}
		// Only the call that queued the wake announces it; a later cancel or close keeps the old delivery.
		if (wake && result.delivery?.continuation === "job_deadline")
			try {
				options.continuation?.resumed(copy(result), jobExecutionTimeoutMs(result.spec, "delivery"), "job_deadline");
			} catch (error) {
				report(error);
			}
		return result;
	}
	function pauseForNavigation(id: string, reason: string): void {
		const job = current(id);
		if (jobHasUnresolvedCleanup(job)) return;
		try {
			commit(job, (draft) => {
				if (draft.state !== "terminal") draft.state = "paused";
				draft.generation += 1;
				draft.pending = null;
				draft.nextDueAt = null;
				draft.pendingReason = clipJobText(reason);
				dropDelivery(draft, reason);
				if (live.has(id) && (draft.spec.runner.kind === "main" || live.get(id)?.kind === "delivery"))
					draft.cancelRequested = true;
			});
		} finally {
			if (job.spec.runner.kind === "main" || live.get(id)?.kind === "delivery") abortLive(id, reason, "canceled");
		}
	}
	function schedule(): void {
		if (timer !== null) clearTimeout(timer);
		timer = null;
		if (closed || options.automatic === false) return;
		let due = Number.POSITIVE_INFINITY;
		for (const job of records.values()) {
			if (!owned(job) || jobHasUnresolvedCleanup(job)) continue;
			const execution = live.get(job.id);
			if (execution && !execution.abort.signal.aborted) due = Math.min(due, now() + execution.timeoutAt - spanNow());
			if (
				!jobIsComplete(job) &&
				deadlineMayEnd(job) &&
				job.spec.deadlineAt !== null &&
				job.reason !== "deadline" &&
				(job.persistenceError === null || (execution && !execution.abort.signal.aborted))
			)
				due = Math.min(due, job.spec.deadlineAt);
			if (job.persistenceError !== null) continue;
			if (job.state === "active" && job.nextDueAt !== null) due = Math.min(due, job.nextDueAt);
			if (job.state !== "paused" && !execution && (job.pending !== null || job.delivery?.state === "pending"))
				due = Math.min(due, now() + (retryAt.get(job.id) ?? spanNow()) - spanNow());
		}
		if (!Number.isFinite(due)) return;
		timer = setTimeout(() => tick(rt), Math.max(1, Math.min(2_147_483_647, due - now())));
		timer.unref();
	}
	function failAdmission(
		id: string,
		admission: Exclude<JobAdmission, { status: "ready" }>,
		kind: LiveExecution["kind"],
	): void {
		const job = current(id);
		if (admission.status === "wait" && job.pendingReason === clipJobText(admission.reason)) return;
		commit(job, (draft) => {
			draft.pendingReason = clipJobText(admission.reason);
			if (admission.status === "denied") {
				if (kind === "delivery" && draft.delivery) {
					draft.delivery.state = "failed";
					draft.delivery.endedAt = now();
					draft.delivery.reason = clipJobText(admission.reason);
				} else {
					draft.state = "paused";
					draft.nextDueAt = null;
				}
			}
		});
	}
	function canStart(job: JobRecord, execution: LiveExecution): boolean {
		return (
			!closed &&
			!execution.abort.signal.aborted &&
			spanNow() < execution.timeoutAt &&
			job.persistenceError === null &&
			job.generation === execution.generation &&
			options.ports.ownerRefusal(job.owner) === null &&
			deadlineAdmits(job, execution.kind, now()) &&
			(execution.kind === "delivery"
				? job.state !== "paused" && job.delivery?.state === "pending"
				: job.state === "active" && job.pending !== null)
		);
	}
	function startExecution(id: string, execution: LiveExecution): boolean {
		if (execution.started) throw new Error("job: execution start acknowledged twice");
		const job = current(id);
		if (!canStart(job, execution)) return false;
		commit(job, (draft) => {
			draft.pendingReason = null;
			if (execution.kind === "delivery") {
				if (!draft.delivery) throw new Error("job: delivery disappeared");
				draft.delivery.state = "running";
				draft.delivery.startedAt = now();
			} else {
				if (!draft.pending) throw new Error("job: occurrence disappeared");
				draft.active = { ...draft.pending, state: "running", startedAt: now() };
				draft.pending = null;
				draft.starts += 1;
				if (draft.spec.count !== null && draft.starts >= draft.spec.count) draft.nextDueAt = null;
			}
		});
		execution.started = true;
		execution.startedMono = spanNow();
		execution.timeoutAt = execution.startedMono + jobExecutionTimeoutMs(job.spec, execution.kind);
		schedule();
		return true;
	}
	function blockUnresolvedCleanup(job: JobRecord): void {
		job.state = "paused";
		job.reason = "failure";
		job.nextDueAt = null;
		job.pending = null;
		job.pendingReason = "cleanup unresolved; termination unconfirmed; replacement execution and resume are blocked";
		dropDelivery(job, job.pendingReason);
	}
	function track<T>(operation: Promise<T>): Promise<T> {
		creating.add(operation);
		void operation.then(
			() => creating.delete(operation),
			() => creating.delete(operation),
		);
		return operation;
	}
	const rt: JobRuntime = {
		options,
		now,
		current,
		get cleanupBlocked() {
			return cleanupBlocked;
		},
		set cleanupBlocked(value) {
			cleanupBlocked = value;
		},
		terminal,
		spanNow,
		abortLive,
		amend,
		commit,
		dropDelivery,
		failAdmission,
		blockUnresolvedCleanup,
		retryAt,
		schedule,
		report,
		records,
		owned,
		isCommandCleanupBlocked,
		live,
		canStart,
		startExecution,
		get closed() {
			return closed;
		},
		get pumping() {
			return pumping;
		},
		set pumping(value) {
			pumping = value;
		},
		pauseForNavigation,
		store,
		instanceId,
		processOwner,
		lifetime,
	};

	const api: JobController = {
		create(input, ownerInput) {
			return track(
				(async () => {
					if (closed) throw new Error(CONTROLLER_CLOSED_MESSAGE);
					const owner = normalizeJobOwner(ownerInput);
					recover(rt, owner);
					const createdAt = now();
					const spec = normalizeJobSpec(input, createdAt);
					const job: JobRecord = {
						version: 1,
						id: `job-${randomUUID()}`,
						revision: 0,
						spec,
						specHash: jobSpecHash(spec),
						owner,
						generation: 0,
						process: { ...processOwner },
						createdAt,
						updatedAt: createdAt,
						state: "active",
						reason: null,
						cancelRequested: false,
						nextDueAt: createdAt,
						starts: 0,
						settled: 0,
						consecutiveFailures: 0,
						pendingReason: null,
						active: null,
						pending: null,
						history: [],
						delivery: null,
						costUsd: 0,
						persistenceError: null,
					};
					await authorization(rt, job, "create");
					assertOwnerCurrent(rt, owner, "job: owner changed during admission");
					// First run is due immediately after admission (#417), never before it (#411). An event job waits for an arrival.
					job.nextDueAt = eventJob(job) ? null : now();
					store.write(job, null);
					const sessionRows = [...records.values()].filter((row) => sameJobOwner(row.owner, owner));
					if (sessionRows.length >= JOB_SESSION_LIMIT) {
						const oldest = sessionRows.filter(jobIsComplete).sort((a, b) => a.updatedAt - b.updatedAt)[0];
						if (oldest) {
							records.delete(oldest.id);
							retryAt.delete(oldest.id);
						}
					}
					records.set(job.id, job);
					publish(job);
					schedule();
					return copy(job);
				})(),
			);
		},
		control(id, action, ownerInput, controlOptions) {
			return track(
				(async () => {
					if (closed) throw new Error(CONTROLLER_CLOSED_MESSAGE);
					const owner = normalizeJobOwner(ownerInput);
					let job = scoped(id, owner);
					if (jobHasUnresolvedCleanup(job)) {
						if (action === "resume") throw new Error("job: cleanup unresolved; termination unconfirmed; resume is blocked");
						return copy(job);
					}
					if (!owned(job)) throw new Error("job: another live host owns this job; recover only after it exits");
					if (action === "cancel") {
						if (jobIsComplete(job)) return copy(job);
						job = terminal(id, "canceled", controlOptions?.now === true);
					} else if (action === "pause") {
						if (jobIsComplete(job) || (job.state === "terminal" && job.reason !== "condition")) return copy(job);
						job = commit(job, (draft) => {
							draft.state = "paused";
							draft.pending = null;
							draft.nextDueAt = null;
							draft.pendingReason = "paused by owner";
						});
					} else if (action === "resume") {
						if (jobIsComplete(job) || (job.reason !== null && job.reason !== "condition"))
							throw new Error("job: terminal recurrence cannot resume");
						if (live.has(id)) throw new Error("job: wait for active execution to settle before resume");
						if (job.persistenceError !== null)
							throw new Error("job: persistence failed; recover in a fresh host before resuming");
						if (job.spec.count !== null && job.starts >= job.spec.count && job.delivery?.state !== "pending")
							throw new Error("job: count exhausted");
						const revision = job.revision;
						await authorization(rt, { ...copy(job), owner }, "resume");
						assertOwnerCurrent(rt, owner, "job: owner changed during admission");
						job = current(id);
						if (job.revision !== revision || live.has(id)) throw new Error("job: job changed during resume admission");
						job = commit(job, (draft) => {
							draft.owner = owner;
							draft.generation += 1;
							draft.state = draft.reason === "condition" ? "terminal" : "active";
							draft.nextDueAt = draft.state === "active" && !eventJob(draft) ? now() + draft.spec.intervalMs : null;
							draft.pending = null;
							draft.pendingReason = null;
							draft.consecutiveFailures = 0;
						});
					} else throw new Error("job: unsupported control action");
					schedule();
					return copy(job);
				})(),
			);
		},
		list(ownerInput) {
			const owner = normalizeJobOwner(ownerInput);
			return [...records.values()].filter((job) => sameJobOwner(job.owner, owner)).map(copy);
		},
		get(id, owner) {
			return records.has(id) ? copy(scoped(id, owner)) : null;
		},
		recover: (ownerInput) => recover(rt, ownerInput),
		async retire(ownerInput, reason = "session navigation") {
			const owner = normalizeJobOwner(ownerInput);
			const pending: Promise<void>[] = [];
			for (const job of records.values()) {
				if (
					!owned(job) ||
					!sameJobOwner(job.owner, owner) ||
					job.owner.generation !== owner.generation ||
					jobIsComplete(job)
				)
					continue;
				try {
					pauseForNavigation(job.id, reason);
				} catch (error) {
					report(error);
				}
				const execution = live.get(job.id);
				if (execution?.abort.signal.aborted) pending.push(execution.promise);
			}
			schedule();
			await Promise.all(pending);
		},
		async close() {
			closed = true;
			lifetime.abort(new Error(CONTROLLER_CLOSED_MESSAGE));
			if (timer !== null) clearTimeout(timer);
			timer = null;
			for (const job of records.values()) {
				if (!owned(job) || jobIsComplete(job)) continue;
				try {
					// Paused as a crash leaves it, so the conversation can resume it. Only its owner cancels a job.
					pauseForNavigation(job.id, "PanCode ended");
				} catch (error) {
					report(error);
				}
			}
			await Promise.all([...live.values()].map((execution) => execution.promise));
			await Promise.allSettled([...creating]);
		},
		tick: () => tick(rt),
		commandCleanupBlocked: isCommandCleanupBlocked,
		wake(id) {
			const job = records.get(id);
			if (
				closed ||
				job === undefined ||
				!owned(job) ||
				!eventJob(job) ||
				job.state !== "active" ||
				job.persistenceError !== null ||
				job.pending !== null ||
				job.nextDueAt !== null
			)
				return;
			const last = job.active?.startedAt ?? job.history.at(-1)?.startedAt ?? null;
			try {
				commit(job, (draft) => {
					draft.nextDueAt = Math.max(now(), last === null ? 0 : last + draft.spec.intervalMs);
				});
			} catch (error) {
				report(error);
			}
			schedule();
		},
		recordEventCursor(id, cursor) {
			const job = records.get(id);
			if (
				closed ||
				job === undefined ||
				!owned(job) ||
				!eventJob(job) ||
				job.state !== "active" ||
				job.persistenceError !== null ||
				job.eventCursor === cursor
			)
				return;
			try {
				commit(job, (draft) => {
					draft.eventCursor = cursor;
				});
			} catch (error) {
				report(error);
			}
		},
	};
	return api;
}
