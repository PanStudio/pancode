// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The time a person has to answer a worker's permission ask, owned by the
 * process that dispatched the worker.
 *
 * The parent runs the visible window here and answers with the existing
 * `permission_decision` line, marked as a timeout so fallback deny and fallback
 * fail behave exactly as the worker's own timer does. The worker's timer stays
 * armed as a backstop past the parent's latest possible answer, which bounds an
 * ask whose parent is wedged rather than gone. A parent that is gone closes the
 * worker's stdin, and the worker aborts on that without waiting for any timer.
 *
 * A first hold runs to the ceiling, inside the backstop the worker started
 * with. A person still at the card can renew the hold past it only when the
 * worker honors the `permission_hold` frame, which moves its backstop; every
 * renewal stays within WORKER_PERMISSION_HOLD_LIMIT_MS of the ask opening.
 *
 * Must never: an ask whose window ended is approved or held open again. The
 * window alone holds the deadline, the grant broker asks it, and its clock
 * counts the time the machine slept: a card left open over a night is refused
 * on waking, as every attached client already shows it.
 */

import { uptime } from "node:os";
import { onceClockReaches } from "../../core/timers.js";
import { WORKER_APPROVAL_BACKSTOP_MARGIN_MS, WORKER_PERMISSION_HOLD_LIMIT_MS } from "../../lib/worker-wire/protocol.js";

let lastUptimeMs = uptime() * 1000;
let lastWallMs = Date.now();
let frozenMs = 0;

/**
 * Milliseconds that keep counting while the machine sleeps. `performance.now()` stands still through a suspend on
 * Linux, and the uptime of a WSL2 or paused virtual machine stands still while its host sleeps, where only the wall
 * clock catches up. So a second or more that the wall clock gained on the uptime since the last read counts as time
 * asleep. A wall clock set forward ends an ask early, never late; one set back changes nothing.
 */
export function bootClock(): number {
	const uptimeMs = uptime() * 1000;
	const wallMs = Date.now();
	const gainedMs = wallMs - lastWallMs - (uptimeMs - lastUptimeMs);
	if (gainedMs >= 1000) frozenMs += gainedMs;
	lastUptimeMs = uptimeMs;
	lastWallMs = wallMs;
	return uptimeMs + frozenMs;
}

/** The longest a first hold waits, counted from when the ask was opened; a renewal waits this long from the key that renewed it. */
const WORKER_APPROVAL_HOLD_CEILING_MS = 15 * 60_000;

/** A renewal that would gain less than this changes nothing, so a person typing at a card sends at most one hold frame a minute. */
const WORKER_APPROVAL_RENEW_STEP_MS = 60_000;

/** The whole wait a hold can reach, counted from when the ask was opened. */
export function workerApprovalCeilingMs(windowMs: number): number {
	return Math.max(windowMs, WORKER_APPROVAL_HOLD_CEILING_MS);
}

/** The worker's own timer for an ask whose parent owns the window. */
export function workerApprovalBackstopMs(windowMs: number): number {
	return workerApprovalCeilingMs(windowMs) + WORKER_APPROVAL_BACKSTOP_MARGIN_MS;
}

/** Who an ask waits on now. A brokered ask reaches the person only if the judge or the main agent passes it on. */
export type WorkerApprovalDecider = "operator" | "main" | "judge";

export interface WorkerApprovalWindowView {
	held: boolean;
	decider: WorkerApprovalDecider;
	remainingMs: number;
	/** The whole wait a hold can reach, from when the ask was opened. */
	ceilingMs: number;
	/** Time left until that ceiling, however the window stands now. */
	ceilingRemainingMs: number;
	fallback: "deny" | "fail";
}

interface WorkerApprovalWindowInput {
	runId: string | null;
	agentId: string;
	requestId: string;
	windowMs: number;
	fallback: "deny" | "fail";
	/** Absent reads as the operator. */
	decider?: WorkerApprovalDecider;
	/** Send the timeout denial; false when the worker's channel is gone. */
	deny(): boolean;
	/**
	 * Tell the worker the parent answers within `holdMs`, so its backstop moves
	 * past that. False when the worker does not honor the frame or its channel
	 * is gone; absent when the ask cannot be held past its ceiling.
	 */
	extend?(holdMs: number): boolean;
}

interface WorkerApprovalWindowsDeps {
	/** `bootClock`: time asleep counts, the host's sleep under a virtual machine included. */
	now(): number;
	onChange?(ask: { runId: string; agentId: string; requestId: string }, view: WorkerApprovalWindowView): void;
}

interface WorkerApprovalWindows {
	open(input: WorkerApprovalWindowInput): void;
	read(requestId: string): WorkerApprovalWindowView | null;
	/**
	 * The person is present: the ask waits until its ceiling. A later hold renews
	 * it to a ceiling away from now, within the hold limit, when the worker can
	 * extend its backstop; otherwise it changes nothing.
	 */
	hold(requestId: string): boolean;
	/** The person is present but looking at another card: a running window starts again, never past its ceiling. */
	restart(requestId: string): boolean;
	/** The ask reached the person's card: the whole window starts there, never past its ceiling. */
	handToOperator(requestId: string): boolean;
	/** The window ended, so an answer now is refused. */
	isExpired(requestId: string): boolean;
	/** The current session changed: every open ask states its window again, so its surfaces learn whose it is now. */
	republish(): void;
	settle(requestId: string): void;
	settleRun(runId: string): void;
	dispose(): void;
}

interface OpenWindow extends WorkerApprovalWindowInput {
	openedAt: number;
	/** No renewal reaches past this. */
	limitAt: number;
	ceilingAt: number;
	ceilingMs: number;
	deadline: number;
	held: boolean;
	disarm: () => void;
}

export function createWorkerApprovalWindows(deps: WorkerApprovalWindowsDeps): WorkerApprovalWindows {
	const windows = new Map<string, OpenWindow>();

	const viewOf = (entry: OpenWindow): WorkerApprovalWindowView => {
		const at = deps.now();
		return {
			held: entry.held,
			decider: entry.decider ?? "operator",
			remainingMs: Math.max(0, entry.deadline - at),
			ceilingMs: entry.ceilingMs,
			ceilingRemainingMs: Math.max(0, entry.ceilingAt - at),
			fallback: entry.fallback,
		};
	};
	const expire = (entry: OpenWindow): void => {
		// The entry stays until the worker's resolution arrives, so an answer racing it is known to be late.
		if (!entry.deny()) windows.delete(entry.requestId);
	};
	const arm = (entry: OpenWindow): void => {
		entry.disarm();
		entry.disarm = onceClockReaches(deps.now, entry.deadline, () => expire(entry));
	};
	const changed = (entry: OpenWindow): void => {
		if (entry.runId === null) return;
		deps.onChange?.({ runId: entry.runId, agentId: entry.agentId, requestId: entry.requestId }, viewOf(entry));
	};
	const ended = (entry: OpenWindow): boolean => deps.now() >= entry.deadline;
	const live = (requestId: string): OpenWindow | null => {
		const entry = windows.get(requestId);
		return entry === undefined || ended(entry) ? null : entry;
	};

	return {
		open(input) {
			if (windows.has(input.requestId)) return;
			const at = deps.now();
			const ceilingMs = workerApprovalCeilingMs(input.windowMs);
			const entry: OpenWindow = {
				...input,
				openedAt: at,
				limitAt: at + Math.max(ceilingMs, WORKER_PERMISSION_HOLD_LIMIT_MS),
				ceilingAt: at + ceilingMs,
				ceilingMs,
				deadline: at + input.windowMs,
				held: false,
				disarm: () => {},
			};
			windows.set(input.requestId, entry);
			arm(entry);
			changed(entry);
		},
		read(requestId) {
			const entry = windows.get(requestId);
			return entry === undefined ? null : viewOf(entry);
		},
		hold(requestId) {
			const entry = live(requestId);
			if (entry === null) return false;
			if (!entry.held) {
				entry.held = true;
				entry.deadline = entry.ceilingAt;
				arm(entry);
				changed(entry);
				return true;
			}
			if (entry.extend === undefined) return false;
			const at = deps.now();
			const renewed = Math.min(at + WORKER_APPROVAL_HOLD_CEILING_MS, entry.limitAt);
			// The last renewal may gain less than a step, so a held ask reaches its limit exactly.
			if (renewed <= entry.deadline) return false;
			if (renewed - entry.deadline < WORKER_APPROVAL_RENEW_STEP_MS && renewed < entry.limitAt) return false;
			// The worker learns first: a deadline it was never told of would meet its backstop.
			if (!entry.extend(renewed - at)) return false;
			entry.deadline = renewed;
			entry.ceilingAt = renewed;
			entry.ceilingMs = renewed - entry.openedAt;
			arm(entry);
			changed(entry);
			return true;
		},
		restart(requestId) {
			const entry = live(requestId);
			if (entry === null || entry.held) return false;
			entry.deadline = Math.min(deps.now() + entry.windowMs, entry.ceilingAt);
			arm(entry);
			changed(entry);
			return true;
		},
		handToOperator(requestId) {
			const entry = live(requestId);
			if (entry === null) return false;
			entry.decider = "operator";
			if (!entry.held) {
				entry.deadline = Math.min(deps.now() + entry.windowMs, entry.ceilingAt);
				arm(entry);
			}
			changed(entry);
			return true;
		},
		isExpired(requestId) {
			const entry = windows.get(requestId);
			return entry !== undefined && ended(entry);
		},
		republish() {
			for (const entry of windows.values()) if (!ended(entry)) changed(entry);
		},
		settle(requestId) {
			windows.get(requestId)?.disarm();
			windows.delete(requestId);
		},
		settleRun(runId) {
			for (const entry of [...windows.values()]) {
				if (entry.runId !== runId) continue;
				entry.disarm();
				windows.delete(entry.requestId);
			}
		},
		dispose() {
			for (const entry of windows.values()) entry.disarm();
			windows.clear();
		},
	};
}
