// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomBytes } from "node:crypto";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import { normalizeLedgerId } from "../domains/agentives/index.js";
import { AdmissionCanceledError } from "../domains/dispatch/admission-error.js";
import type { AbortReason, DispatchPreparationOptions } from "../domains/dispatch/contract.js";
import { dispatchOwnerOf } from "../domains/dispatch/ownership.js";
import type { DispatchRunEventRegistry } from "./dispatch-run-events.js";
import type { DispatchToolDeps } from "./dispatch-types.js";

/** The canceled tool call owns the dispatch; no operator command reached the run itself (#425). */
export const PARENT_CANCEL: AbortReason = { cause: "parent", detail: "parent tool call cancelled" };

export type RegisteredDispatchToolDeps = DispatchToolDeps & { runEvents: DispatchRunEventRegistry };

export function fallbackProgressBus(deps: DispatchToolDeps): TelemetryHub | undefined {
	return deps.dispatch.ownsProgressBus?.(deps.bus) === true ? undefined : deps.bus;
}

export function newGateGroupId(prefix: string): string {
	return `${prefix}-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
}

/** The ledger a dispatch's collectives sit on: its session's (spec D1), or one of its own when it has no session. */
export function sessionLedgerId(
	dispatch: Parameters<typeof dispatchOwnerOf>[0],
	sessionId: string | null | undefined,
): string {
	const session = sessionId ?? dispatchOwnerOf(dispatch).sessionId;
	return session === null ? newGateGroupId("ledger") : normalizeLedgerId(session);
}

/** True when an error came from canceling a queued dispatch before its worker started. */
export function isAdmissionCancellation(error: unknown): boolean {
	return error instanceof AdmissionCanceledError || (error instanceof Error && error.name === "AbortError");
}

/**
 * Combine tool-level admission bounds with per-call overrides so a guard's
 * abort signal reaches queued members alongside the invocation's own bounds.
 */
export function mergeDispatchPreparation(
	base: DispatchPreparationOptions,
	override?: DispatchPreparationOptions,
): DispatchPreparationOptions {
	if (override === undefined) return base;
	const signal =
		base.signal !== undefined && override.signal !== undefined
			? base.signal === override.signal
				? base.signal
				: AbortSignal.any([base.signal, override.signal])
			: (override.signal ?? base.signal);
	const deadlineAt =
		base.deadlineAt !== undefined && override.deadlineAt !== undefined
			? Math.min(base.deadlineAt, override.deadlineAt)
			: (override.deadlineAt ?? base.deadlineAt);
	return {
		...base,
		...override,
		...(signal !== undefined ? { signal } : {}),
		...(deadlineAt !== undefined ? { deadlineAt } : {}),
	};
}

/**
 * Forward a turn's abort signal only while a detached dispatch is still
 * admitting its initial members; detaching once startup settles leaves live
 * detached workers and later live-edited steps independent of the turn.
 */
export function createStartupAbortScope(signal: AbortSignal | undefined): {
	signal: AbortSignal | undefined;
	detach(): void;
} {
	if (signal === undefined) return { signal: undefined, detach: () => {} };
	const controller = new AbortController();
	const forward = (): void => {
		if (!controller.signal.aborted) controller.abort(signal.reason);
	};
	if (signal.aborted) forward();
	else signal.addEventListener("abort", forward, { once: true });
	return {
		signal: controller.signal,
		detach: () => {
			signal.removeEventListener("abort", forward);
		},
	};
}

/**
 * Abort active dispatch runs and queued admissions on operator cancellation or
 * a whole-dispatch timeout. The timer carries a timeout cause so each killed
 * run's receipt names it, and `signal` wakes queued members before they have an id.
 */
export function createDispatchAbortGuard(
	dispatch: Pick<DispatchToolDeps["dispatch"], "abort">,
	getRunIds: () => Iterable<string>,
	timeoutMs: number | undefined,
	signal: AbortSignal | undefined,
): { signal: AbortSignal; isExpired(): boolean; adopt(runId: string): void; dispose(): void } {
	let expiredReason: AbortReason | undefined;
	const controller = new AbortController();
	const aborted = new Set<string>();
	const abortOne = (runId: string, reason: AbortReason): void => {
		if (aborted.has(runId)) return;
		aborted.add(runId);
		dispatch.abort(runId, reason);
	};
	const abort = (bySignal: boolean): void => {
		// Keep the first expiry reason sticky because a second abort overwrites the receipt's cause.
		expiredReason ??= bySignal ? PARENT_CANCEL : { cause: "timeout", detail: `timed out after ${timeoutMs}ms` };
		const reason = expiredReason;
		// Wake queued members still waiting on writer-set or capacity slots before they have a run id.
		if (!controller.signal.aborted) controller.abort(new AdmissionCanceledError(reason.detail));
		for (const runId of getRunIds()) abortOne(runId, reason);
	};
	const onSignalAbort = (): void => abort(true);
	const timer = timeoutMs !== undefined ? setTimeout(() => abort(false), timeoutMs) : null;
	signal?.addEventListener("abort", onSignalAbort, { once: true });
	if (signal?.aborted) abort(true);
	return {
		signal: controller.signal,
		isExpired: () => expiredReason !== undefined,
		adopt: (runId: string) => {
			if (expiredReason !== undefined) abortOne(runId, expiredReason);
		},
		dispose: () => {
			if (timer !== null) clearTimeout(timer);
			signal?.removeEventListener("abort", onSignalAbort);
		},
	};
}
