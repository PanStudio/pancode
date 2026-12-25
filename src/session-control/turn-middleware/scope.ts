// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The shared state of one turn middleware.
 *
 * createTurnMiddleware builds one scope and hands it to the turn-middleware modules: the pending-reminder buffer and
 * the settling firings held for the next request live here as plain fields.
 */

import type { MiddlewareHookInput, MiddlewareReminderSeverity } from "../../domains/middleware/index.js";
import type { TurnMiddlewareDeps } from "../turn-middleware.js";

export interface PendingReminder {
	message: string;
	severity: MiddlewareReminderSeverity;
	deferred: boolean;
	isCurrent?: (() => boolean) | undefined;
	/** The settling firings this text carries; a firing no remaining entry carries never entered a request. */
	firingIds?: string[];
}

export interface TurnMiddlewareScope {
	readonly deps: TurnMiddlewareDeps;
	readonly state: TurnMiddlewareDeps["state"];
	// Reminders accumulated from middleware `inject_reminder` effects
	// (turn_end advisories, hard-block recovery guidance, turn_start
	// injections). The next accepted prompt flushes them into the model
	// request as one system-reminder block. Completed background reminders
	// can also drain at a native tool-batch boundary; session switches clear all.
	readonly pendingReminders: PendingReminder[];
	/** The reminders the last projection took, and the ones its latest composition carried, until its request goes out. */
	taken: { entries: PendingReminder[]; carried: Set<PendingReminder> } | null;
	/** Settling firings whose effect is in place for the next main request: a tool choice, a flushed continuation. */
	readonly armed: Set<string>;
	/** The awaited turn_start gate's firings, from the gate until fireTurnStart applies their effects. */
	readonly gated: Set<string>;
	/**
	 * The started turn whose declared `turn_end` hooks have not run, and the event they get. A hook hears one end for
	 * each start: a request that failed, a nudge or a message the run carries on with ends no turn.
	 */
	owedEnd: { token: number; input: MiddlewareHookInput } | null;
}
