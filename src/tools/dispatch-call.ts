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
): { isExpired(): boolean; dispose(): void } {
	let expired = false;
	const abort = (bySignal: boolean): void => {
		expired = true;
		const reason = bySignal ? PARENT_CANCEL : ({ cause: "timeout", detail: `timed out after ${timeoutMs}ms` } as const);
		for (const runId of getRunIds()) dispatch.abort(runId, reason);
	};
	const onSignalAbort = (): void => abort(true);
	const timer = timeoutMs !== undefined ? setTimeout(() => abort(false), timeoutMs) : null;
	signal?.addEventListener("abort", onSignalAbort, { once: true });
	if (signal?.aborted) abort(true);
	return {
		isExpired: () => expired,
		dispose: () => {
			if (timer !== null) clearTimeout(timer);
			signal?.removeEventListener("abort", onSignalAbort);
		},
	};
}
