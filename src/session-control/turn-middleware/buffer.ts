// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { MiddlewareEffect, MiddlewareReminderSeverity } from "../../domains/middleware/index.js";
import type { PendingReminder, TurnMiddlewareScope } from "./scope.js";

/** The pending-reminder buffer, and settling the firings it and a request's holds still carry. */
export function createReminderBuffer(
	scope: Pick<TurnMiddlewareScope, "deps" | "pendingReminders" | "taken" | "armed" | "gated">,
) {
	const { deps, pendingReminders, armed, gated } = scope;
	const entryFirings = (entries: ReadonlyArray<PendingReminder>): string[] =>
		entries.flatMap((entry) => entry.firingIds ?? []);
	const heldFirings = (): Set<string> =>
		new Set([...entryFirings(pendingReminders), ...entryFirings(scope.taken?.entries ?? []), ...armed, ...gated]);
	/** Settle `suppressed` the firings of `ids` whose effect nothing holds any longer. */
	const releaseFirings = (ids: ReadonlyArray<string>): void => {
		if (ids.length === 0) return;
		const held = heldFirings();
		const released = [...new Set(ids)].filter((id) => !held.has(id));
		if (released.length > 0) deps.suppressFirings?.(released);
	};
	/** Settle the taken reminders: those `kept` rode the request, whose firings it returns; the rest entered none. */
	const settleTaken = (kept: ReadonlySet<PendingReminder>): string[] => {
		if (scope.taken === null) return [];
		const rode = new Set(entryFirings([...kept]));
		const dropped = entryFirings(scope.taken.entries.filter((entry) => !kept.has(entry)));
		scope.taken = null;
		// A firing whose reminder and continuation are separate entries entered the request if either did.
		releaseFirings(dropped.filter((id) => !rode.has(id)));
		return [...rode];
	};
	/** What the submits so far held for a request that never went out entered none; the buffer stays. */
	const abandonHeld = (): void => {
		const ids = [...armed, ...gated];
		armed.clear();
		gated.clear();
		settleTaken(new Set());
		releaseFirings(ids);
	};
	const dropStale = () => {
		const removed: PendingReminder[] = [];
		for (let index = pendingReminders.length - 1; index >= 0; index--) {
			if (pendingReminders[index]?.isCurrent?.() === false) removed.push(...pendingReminders.splice(index, 1));
		}
		releaseFirings(entryFirings(removed));
	};

	/** True when the message is in the buffer afterwards, its own entry or an identical one already there. */
	const bufferReminder = (
		message: string,
		severity: MiddlewareReminderSeverity,
		deferred = false,
		isCurrent?: () => boolean,
		firingId?: string,
	): boolean => {
		dropStale();
		// Memory text revalidates its own offer (cited facts, open failures) until the request carries it.
		isCurrent ??= message.startsWith("Memory:") ? deps.memoryContentGuard?.(message) : undefined;
		if (isCurrent?.() === false) return false;
		const existing = pendingReminders.find((entry) => entry.message === message && entry.severity === severity);
		if (existing !== undefined) {
			if (firingId !== undefined) existing.firingIds = [...(existing.firingIds ?? []), firingId];
			return true;
		}
		pendingReminders.push({
			message,
			severity,
			deferred,
			isCurrent,
			...(firingId !== undefined ? { firingIds: [firingId] } : {}),
		});
		return true;
	};

	/** Settle `suppressed` every firing of `firings` none of whose effects entered a request. */
	const suppressUnentered = (firings: ReadonlyMap<MiddlewareEffect, string>, entered: ReadonlySet<string>): void => {
		const ids = [...new Set(firings.values())].filter((id) => !entered.has(id));
		if (ids.length > 0) deps.suppressFirings?.(ids);
	};

	return {
		entryFirings,
		heldFirings,
		releaseFirings,
		settleTaken,
		abandonHeld,
		dropStale,
		bufferReminder,
		suppressUnentered,
	};
}
