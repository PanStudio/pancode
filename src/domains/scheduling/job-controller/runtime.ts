// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { JobAdmission, JobControllerOptions, JobEvidence, JobRecord, JobStore } from "../job-types.js";

export interface LiveExecution {
	abort: AbortController;
	kind: "run" | "delivery";
	id: string;
	generation: number;
	started: boolean;
	/** Monotonic `spanNow()` captured when `startExecution` acknowledged the run or delivery. */
	startedMono?: number;
	timeoutAt: number;
	forced: JobEvidence["outcome"] | null;
	/** The running turn was stopped by this execution's clock; a deadline or a race with settlement does not count. */
	clockExpired?: true;
	promise: Promise<void>;
}
export const POLL_MS = 250;
/**
 * A met condition's follow-up, or the deadline's own wake, that stopped (tool budget, failure) queues its
 * continuation as pending; it is the same follow-up and the deadline must neither drop it and relabel the job
 * nor refuse to start it.
 */
const followUpContinuationPending = (job: JobRecord): boolean =>
	(job.reason === "condition" || job.reason === "deadline") &&
	job.delivery?.state === "pending" &&
	job.delivery.continuation !== undefined;
/**
 * for_ms bounds polling and when a follow-up may start. A follow-up turn already running has its own clock;
 * cancelling it at the deadline stopped the work it was doing and relabelled a met condition as a deadline (#450).
 */
export const deadlineMayEnd = (job: JobRecord): boolean =>
	job.delivery?.state !== "running" && !followUpContinuationPending(job);
// The deadline's own wake starts after it by definition (#450).
export const deadlineAdmits = (job: JobRecord, kind: "run" | "delivery", nowMs: number): boolean =>
	job.spec.deadlineAt === null ||
	nowMs < job.spec.deadlineAt ||
	(kind === "delivery" && followUpContinuationPending(job));
export const eventJob = (job: JobRecord): boolean => job.spec.runner.kind === "mcp_event";
/**
 * An event job's server refused its subscription for a reason a retry cannot fix: an unknown event, a forbidden
 * subscription or invalid arguments. A refused admission is not one; it pauses the job like any other.
 */
export const eventJobFailed = (job: JobRecord, evidence: JobEvidence): boolean =>
	eventJob(job) &&
	evidence.outcome === "failed" &&
	evidence.errorClass !== "infrastructure" &&
	evidence.json !== null &&
	typeof evidence.json === "object" &&
	(evidence.json as Record<string, unknown>).subscription === "failed";
export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
export const copy = <T>(value: T): T => structuredClone(value);

/**
 * The controller state and transitions its scheduling, settlement and recovery read. The three flags are live views
 * of the controller's own; a write through `pumping` or `cleanupBlocked` lands there.
 */
export interface JobRuntime {
	readonly options: JobControllerOptions;
	readonly now: () => number;
	readonly spanNow: () => number;
	readonly store: JobStore;
	readonly records: Map<string, JobRecord>;
	readonly live: Map<string, LiveExecution>;
	readonly retryAt: Map<string, number>;
	readonly instanceId: string;
	readonly processOwner: JobRecord["process"];
	readonly lifetime: AbortController;
	readonly closed: boolean;
	pumping: boolean;
	cleanupBlocked: boolean;
	current(id: string): JobRecord;
	amend(job: JobRecord, edit: (draft: JobRecord) => void): JobRecord;
	commit(job: JobRecord, edit: (draft: JobRecord) => void): JobRecord;
	terminal(id: string, reason: "canceled" | "deadline", abortNow?: boolean): JobRecord;
	abortLive(id: string, reason: string, outcome: JobEvidence["outcome"]): void;
	dropDelivery(job: JobRecord, reason: string): void;
	failAdmission(id: string, admission: Exclude<JobAdmission, { status: "ready" }>, kind: LiveExecution["kind"]): void;
	blockUnresolvedCleanup(job: JobRecord): void;
	schedule(): void;
	report(error: unknown): void;
	owned(job: JobRecord): boolean;
	isCommandCleanupBlocked(): boolean;
	canStart(job: JobRecord, execution: LiveExecution): boolean;
	startExecution(id: string, execution: LiveExecution): boolean;
	pauseForNavigation(id: string, reason: string): void;
}
