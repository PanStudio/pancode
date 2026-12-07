// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * Named timeout abort reasons for deadline timers, so a timer expiry is distinguishable from an operator or parent
 * cancellation on `signal.reason` and in caught errors.
 */
export function timeoutAbortReason(operation: string, timeoutMs: number): DOMException {
	const ms = Math.max(0, Math.round(timeoutMs));
	return new DOMException(`${operation} timed out after ${ms}ms`, "TimeoutError");
}

/** True when a caught error or `AbortSignal.reason` is a `TimeoutError` (from `timeoutAbortReason` or `AbortSignal.timeout`). */
export function isTimeoutError(error: unknown): boolean {
	return error instanceof Error && error.name === "TimeoutError";
}
