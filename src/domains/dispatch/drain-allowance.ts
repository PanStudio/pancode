// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import {
	DEFAULT_CANCEL_GRACE_MS,
	DEFAULT_TERMINATION_GRACE_MS,
	DEFAULT_TERMINATION_WAIT_MS,
} from "../../acp/transport.js";
import { REMOTE_STOP_BOUND_MS } from "./remote-worker-state.js";
import { WORKER_PROCESS_CLEANUP_BOUND_MS } from "./worker-spawn.js";

/**
 * Grace window finalization grants the domain event pump after the worker
 * ends. Token meters, tool stats, finish-contract text, and output capture
 * fold inside the pump, so the receipt waits for it to drain the source
 * stream; the bound exists so a source channel that misbehaves after process
 * exit cannot stall finalization forever.
 */
export const DISPATCH_DRAIN_GRACE_MS = 2000;

export function dispatchDrainAllowanceMs(): number {
	return (
		Math.max(
			WORKER_PROCESS_CLEANUP_BOUND_MS,
			REMOTE_STOP_BOUND_MS,
			DEFAULT_CANCEL_GRACE_MS + DEFAULT_TERMINATION_GRACE_MS + DEFAULT_TERMINATION_WAIT_MS,
		) + DISPATCH_DRAIN_GRACE_MS
	);
}
