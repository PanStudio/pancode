// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { WriterSetBusyError } from "./writer-set.js";

/** A dispatch request was refused during admission: no worker started and no model was called. */
export class DispatchAdmissionError extends Error {
	readonly code = "admission_refused" as const;

	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "DispatchAdmissionError";
	}
}

/** A queued assignment was intentionally canceled before it acquired capacity. */
export class AdmissionCanceledError extends Error {
	readonly code = "admission_canceled" as const;

	constructor(message = "dispatch: canceled before a worker slot opened") {
		super(message);
		this.name = "AdmissionCanceledError";
	}
}

/** The shared plan returned this member's still-held slot before its worker started. */
export class ReservationRolledBackError extends AdmissionCanceledError {
	constructor(ownerId: string, memberId: string) {
		super(`dispatch: reservation '${ownerId}' was rolled back before member '${memberId}' started`);
		this.name = "ReservationRolledBackError";
	}
}

/**
 * A queued assignment's caller deadline passed before it acquired capacity,
 * including a deadline that had already passed when it reached the queue.
 * Waits without a caller deadline are advisory and never end this way.
 */
export class AdmissionTimedOutError extends Error {
	readonly code = "admission_timed_out" as const;

	constructor(message: string) {
		super(message);
		this.name = "AdmissionTimedOutError";
	}
}

/**
 * Admission waited its bounded budget for the shared admission store lock while another process held it (M-35). The
 * message names the holder and says to wait for it or stop it; the dispatch is refused, the process carries on.
 */
export class AdmissionLockBusyError extends Error {
	readonly code = "admission_lock_busy" as const;

	constructor(detail: string) {
		super(`dispatch: admission denied: the shared admission store is busy; ${detail}`);
		this.name = "AdmissionLockBusyError";
	}
}

/** What binds the local host under `fleet.concurrency: "auto"`, when known. */
export type LocalCapacityWaitBound = "cpu" | "memory";

/** Structured facts on the capacity dimension that kept a queued request waiting. */
export type CapacityRefusal =
	| { dimension: "total"; used: number; limit: number }
	| { dimension: "host"; hostId: string; used: number; limit: number; localBound?: LocalCapacityWaitBound }
	| { dimension: "endpoint"; endpointKey: string; used: number; limit: number };

/** Transient capacity saturation on global, host, or endpoint slots; keeps the assignment queued. */
export class CapacityReachedError extends Error {
	readonly code = "capacity_reached" as const;
	readonly refusal?: CapacityRefusal;

	constructor(message: string, refusal?: CapacityRefusal) {
		super(message);
		this.name = "CapacityReachedError";
		if (refusal !== undefined) this.refusal = refusal;
	}
}

/**
 * Tag an admission-phase failure as {@link DispatchAdmissionError} while
 * preserving cancellation, session cost ceiling, and already-typed admission errors.
 */
export function asDispatchAdmissionError(error: unknown, aborted = false): unknown {
	if (
		aborted ||
		error instanceof DispatchAdmissionError ||
		error instanceof AdmissionCanceledError ||
		error instanceof AdmissionTimedOutError ||
		error instanceof AdmissionLockBusyError ||
		error instanceof CapacityReachedError ||
		error instanceof WriterSetBusyError
	) {
		return error;
	}
	if (error instanceof Error && (error.name === "AbortError" || error.name === "SessionCostCeilingError")) return error;
	const message = error instanceof Error ? error.message : String(error);
	return new DispatchAdmissionError(message, error instanceof Error ? { cause: error } : undefined);
}

/** Whether `error` is a typed dispatch admission refusal: no worker started and no model was called. */
export function isDispatchAdmissionRefusal(error: unknown): boolean {
	return (
		error instanceof DispatchAdmissionError ||
		error instanceof AdmissionTimedOutError ||
		error instanceof AdmissionLockBusyError ||
		error instanceof CapacityReachedError ||
		error instanceof WriterSetBusyError
	);
}
