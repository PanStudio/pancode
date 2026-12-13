// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomBytes } from "node:crypto";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import { normalizeLedgerId } from "../domains/agentives/index.js";
import type { AbortReason } from "../domains/dispatch/contract.js";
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

/**
 * Abort active dispatch runs on operator cancellation or a whole-dispatch
 * timeout. The timer carries a timeout cause so each killed run's receipt names it.
 */
export function createDispatchAbortGuard(
	dispatch: Pick<DispatchToolDeps["dispatch"], "abort">,
	getRunIds: () => Iterable<string>,
	timeoutMs: number | undefined,
	signal: AbortSignal | undefined,
): { isExpired(): boolean; adopt(runId: string): void; dispose(): void } {
	let expiredReason: AbortReason | undefined;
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
		for (const runId of getRunIds()) abortOne(runId, reason);
	};
	const onSignalAbort = (): void => abort(true);
	const timer = timeoutMs !== undefined ? setTimeout(() => abort(false), timeoutMs) : null;
	signal?.addEventListener("abort", onSignalAbort, { once: true });
	if (signal?.aborted) abort(true);
	return {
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
