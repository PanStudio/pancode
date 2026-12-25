// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { isPartialWorkOutcomeCode, PARTIAL_WORK_LABEL } from "../../core/views/run-lifecycle.js";
import {
	type AssignmentAttemptStartEvent,
	type AssignmentEventStream,
	createAssignmentEventStream,
} from "./assignment-events.js";
import type { RunHostIdentity, RunOutcome, RunResult } from "./types.js";
import type { DispatchFailoverCandidate, DispatchFailoverMode } from "./validation.js";

declare const assignmentIdBrand: unique symbol;

/** Logical dispatch identity. The value is always the first attempt's rootRunId. */
export type AssignmentId = string & { readonly [assignmentIdBrand]: "dispatch-assignment" };

export function asAssignmentId(rootRunId: string): AssignmentId {
	return rootRunId as AssignmentId;
}

export interface AttemptRef {
	runId: string;
	attempt: number;
	outcome: RunOutcome;
	host: RunHostIdentity | null;
	runDigest: string;
	retryReason: string | null;
}

/** `running` until the last attempt's record is in, then the outcome that ended the assignment. */
export type AssignmentStatus = "running" | RunOutcome;

type AssignmentState =
	/** `cancelRequested` starts no further attempt; the current one still has to end. */
	| { readonly phase: "running"; readonly cancelRequested: boolean }
	| { readonly phase: "settled"; readonly outcome: RunOutcome };

/** `reject` is a last attempt that left no record. */
type AssignmentEvent =
	| { readonly type: "cancel" | "reject" }
	| { readonly type: "settle"; readonly outcome: RunOutcome };

/**
 * Must never: an assignment reads settled while its last attempt still runs, or a settled one changes its outcome.
 *
 *                              cancel               settle   reject
 *     running                  running, requested   settled  settled `failed`
 *     running, requested       -                    settled  settled `canceled`
 *     settled                  -                    -        -
 *
 * `-` refuses the event and returns the state itself.
 */
function nextAssignmentState(state: AssignmentState, event: AssignmentEvent): AssignmentState {
	if (state.phase === "settled") return state;
	switch (event.type) {
		case "cancel":
			return state.cancelRequested ? state : { phase: "running", cancelRequested: true };
		case "settle":
			return { phase: "settled", outcome: event.outcome };
		case "reject":
			return { phase: "settled", outcome: state.cancelRequested ? "canceled" : "failed" };
	}
}

export interface AssignmentPolicy {
	maxRetries: number;
	failover: DispatchFailoverMode;
	allowedCandidates: ReadonlyArray<DispatchFailoverCandidate>;
}

export interface DispatchAssignment {
	id: AssignmentId;
	policy: AssignmentPolicy;
	attempts: ReadonlyArray<AttemptRef>;
	status: AssignmentStatus;
	terminalReceipt: RunResult | null;
	/**
	 * Why the assignment ended here when the terminal receipt does not say so
	 * itself: a retry denied at admission leaves the previous attempt's sealed
	 * receipt as terminal evidence, and that receipt cannot record the denial.
	 */
	outcomeDetail: string | null;
	terminal: Promise<RunResult>;
	/**
	 * Every attempt's frames in order, separated by `attempt_start`. Shared
	 * single-consumer iterator: the snapshot hands out the same stream the
	 * assignment owns, exactly as it hands out the same terminal promise.
	 */
	events: AsyncIterableIterator<unknown>;
}

interface MutableAssignment {
	id: AssignmentId;
	policy: AssignmentPolicy;
	attempts: AttemptRef[];
	state: AssignmentState;
	terminalReceipt: RunResult | null;
	outcomeDetail: string | null;
	terminal: Promise<RunResult>;
	stream: AssignmentEventStream;
	resolve: (receipt: RunResult) => void;
	reject: (reason: unknown) => void;
}

/**
 * Why a failed assignment ran no further attempt, for every surface that reports its terminal receipt: the cause its
 * settlement named, bounded, or the policy line (outcome and retries used against maxRetries) when it named none.
 * Null for a receipt that succeeded or an assignment that did not settle failed.
 */
export function assignmentNotRetried(
	assignment: Pick<DispatchAssignment, "status" | "outcomeDetail" | "attempts" | "policy"> | null | undefined,
	receipt: Pick<RunResult, "exitCode" | "outcome" | "outcomeCode">,
): string | null {
	if (receipt.exitCode === 0 || !assignment || ["running", "succeeded", "canceled"].includes(assignment.status))
		return null;
	const detail = assignment.outcomeDetail;
	if (detail) return detail.length > 240 ? `${detail.slice(0, 239)}…` : detail;
	const used = Math.max(0, assignment.attempts.length - 1);
	if (isPartialWorkOutcomeCode(receipt.outcomeCode)) {
		return `${PARTIAL_WORK_LABEL} (worker_partial_work); the host did not retry so its edits stay intact (${used} of maxRetries ${assignment.policy.maxRetries} retries used)`;
	}
	const code = receipt.outcomeCode ? ` (${receipt.outcomeCode})` : "";
	return `the host did not retry this ${receipt.outcome} run${code}; ${used} of maxRetries ${assignment.policy.maxRetries} retries used`;
}

/** In-memory assignment manager. Attempt receipts remain owned by the run ledger. */
export class AssignmentRegistry {
	readonly #assignments = new Map<AssignmentId, MutableAssignment>();
	readonly #onStreamError: ((error: unknown) => void) | undefined;
	readonly #settleListeners = new Set<() => void>();

	constructor(options: { onStreamError?: (error: unknown) => void } = {}) {
		this.#onStreamError = options.onStreamError;
	}

	open(rootRunId: string, policy: AssignmentPolicy): DispatchAssignment {
		const id = asAssignmentId(rootRunId);
		const existing = this.#assignments.get(id);
		if (existing) return this.#snapshot(existing);

		let resolve!: (receipt: RunResult) => void;
		let reject!: (reason: unknown) => void;
		const terminal = new Promise<RunResult>((resolvePromise, rejectPromise) => {
			resolve = resolvePromise;
			reject = rejectPromise;
		});
		const assignment: MutableAssignment = {
			id,
			policy: {
				...policy,
				allowedCandidates: policy.allowedCandidates.map((candidate) => ({ ...candidate })),
			},
			attempts: [],
			state: { phase: "running", cancelRequested: false },
			terminalReceipt: null,
			outcomeDetail: null,
			terminal,
			stream: createAssignmentEventStream(this.#onStreamError !== undefined ? { onError: this.#onStreamError } : {}),
			resolve,
			reject,
		};
		this.#assignments.set(id, assignment);
		return this.#snapshot(assignment);
	}

	/**
	 * Fold one attempt's frames into the assignment stream. The marker precedes
	 * the frames so a consumer resets accumulated state before the new attempt's
	 * output arrives; attempt 1 carries no marker.
	 */
	attachAttempt(id: AssignmentId, source: AsyncIterable<unknown>, marker?: AssignmentAttemptStartEvent): void {
		this.#require(id).stream.attach(source, marker);
	}

	recordAttempt(id: AssignmentId, attempt: AttemptRef): void {
		const assignment = this.#require(id);
		if (assignment.attempts.some((entry) => entry.runId === attempt.runId)) return;
		assignment.attempts.push({ ...attempt, host: attempt.host ? { ...attempt.host } : null });
	}

	/** No further attempt starts. The assignment settles when its current attempt does. */
	cancel(id: AssignmentId): void {
		const assignment = this.#require(id);
		if (!this.#move(assignment, { type: "cancel" })) return;
		// A canceled assignment produces no further attempts, so the stream ends
		// now rather than waiting on a worker that is being torn down.
		assignment.stream.abort();
	}

	settle(id: AssignmentId, terminalReceipt: RunResult, outcome: RunOutcome, outcomeDetail?: string): void {
		const assignment = this.#require(id);
		if (!this.#move(assignment, { type: "settle", outcome })) return;
		assignment.terminalReceipt = terminalReceipt;
		if (outcomeDetail !== undefined) assignment.outcomeDetail = outcomeDetail;
		assignment.stream.close();
		assignment.resolve(terminalReceipt);
		this.#settled();
	}

	/** Reject only when attempt finalization cannot produce an immutable receipt. */
	reject(id: AssignmentId, reason: unknown): void {
		const assignment = this.#require(id);
		if (!this.#move(assignment, { type: "reject" })) return;
		assignment.stream.close();
		assignment.reject(reason);
		this.#settled();
	}

	/** Wake `listener` whenever an assignment stops running. */
	onSettle(listener: () => void): () => void {
		this.#settleListeners.add(listener);
		return () => this.#settleListeners.delete(listener);
	}

	#settled(): void {
		for (const listener of this.#settleListeners) queueMicrotask(listener);
	}

	get(id: AssignmentId | string): DispatchAssignment | null {
		const assignment = this.#assignments.get(asAssignmentId(id));
		return assignment ? this.#snapshot(assignment) : null;
	}

	/** False when the assignment's state refused the event. */
	#move(assignment: MutableAssignment, event: AssignmentEvent): boolean {
		const next = nextAssignmentState(assignment.state, event);
		if (next === assignment.state) return false;
		assignment.state = next;
		return true;
	}

	#require(id: AssignmentId): MutableAssignment {
		const assignment = this.#assignments.get(id);
		if (!assignment) throw new Error(`unknown dispatch assignment '${id}'`);
		return assignment;
	}

	#snapshot(assignment: MutableAssignment): DispatchAssignment {
		return {
			id: assignment.id,
			policy: {
				...assignment.policy,
				allowedCandidates: assignment.policy.allowedCandidates.map((candidate) => ({ ...candidate })),
			},
			attempts: assignment.attempts.map((attempt) => ({
				...attempt,
				host: attempt.host ? { ...attempt.host } : null,
			})),
			status: assignment.state.phase === "running" ? "running" : assignment.state.outcome,
			terminalReceipt: assignment.terminalReceipt,
			outcomeDetail: assignment.outcomeDetail,
			terminal: assignment.terminal,
			events: assignment.stream.events,
		};
	}
}
