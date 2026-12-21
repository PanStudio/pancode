// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Bounded persistence of an ordered continuity group (CONTRACTS.md §5, §6).
 *
 * Everything is injected: append, an exact payload-comparing readback, the
 * barrier, removed-state and origin checks, and a bounded retry schedule. No
 * failure is logged by recursively persisting more records; a blocked group is
 * reported to its caller and stops there.
 *
 * Rules that drive the shape:
 *
 *   - An accepted append is never repeated because a later barrier failed. A
 *     failed barrier is retried with the same ids, within a finite bound.
 *   - A throwing append proves neither success nor absence. Only an
 *     authoritative `absent` readback licenses a re-append, under the original
 *     id; `conflicting` and `unresolved`, including a readback that itself
 *     throws, stop the group, because malformed or contradictory data cannot
 *     prove absence.
 *   - Removed state and origin are rechecked at every boundary that can be
 *     crossed by a wait or an await, not only at the ends of the group.
 *   - The supplied clock is treated as monotonic within one call. A reading
 *     that stops being a number, or that jumps backwards between two
 *     boundaries, makes the window unjudgeable rather than optimistic.
 *   - `durable` means the barrier reported success. Under §1's filesystem
 *     ceiling that is not a power-loss guarantee, and only a usable clock that
 *     stayed inside the window confirms it: persistence is not permission for
 *     dependent execution.
 */

import {
	type ContinuityAppendable,
	type ContinuityPersistBlockedReason,
	type ContinuityPersistencePorts,
	type ContinuityPersistRequest,
	type ContinuityPersistResult,
	type ContinuityReadback,
	type ContinuityRetrySchedule,
	HANDOFF_MAX_FLUSH_RETRIES,
} from "./contract.js";

function blocked(reason: ContinuityPersistBlockedReason): ContinuityPersistResult {
	return { status: "uncertain", reason };
}

/**
 * Establish what happened to one record whose append was ambiguous. This only reads: `persistContinuityGroup`
 * re-checks removed state, origin and the deadline before it re-appends.
 */
function readback(entry: ContinuityAppendable, ports: ContinuityPersistencePorts): ContinuityReadback["status"] {
	try {
		return ports.readExact(entry).status;
	} catch {
		// A readback that throws read nothing authoritative. It is unresolved, never absence.
		return "unresolved";
	}
}

/** A schedule that cannot bound the work is refused rather than run. */
function usableSchedule(retry: ContinuityRetrySchedule): boolean {
	return (
		Number.isSafeInteger(retry.limit) &&
		retry.limit >= 0 &&
		retry.limit <= HANDOFF_MAX_FLUSH_RETRIES &&
		Number.isFinite(retry.deadlineAtMs) &&
		Number.isFinite(retry.now())
	);
}

/**
 * A clock reading that is usable for this operation.
 *
 * The supplied clock is read many times across appends, awaits and a barrier.
 * Finiteness alone is not enough: a clock that jumps backwards mid-operation
 * cannot be used to judge a deadline either, and neither can one that stops
 * being a number. The guard is monotonic within one call and answers `null` the
 * moment it stops being usable; every caller then treats the window as
 * unconfirmed rather than assuming the optimistic reading.
 */
interface ClockGuard {
	read(): number | null;
}

function createClockGuard(retry: ContinuityRetrySchedule): ClockGuard {
	let observed = Number.NEGATIVE_INFINITY;
	let broken = false;
	return {
		read(): number | null {
			if (broken) return null;
			const now = retry.now();
			if (!Number.isFinite(now) || now < observed) {
				broken = true;
				return null;
			}
			observed = now;
			return now;
		},
	};
}

async function runBarrier(
	{ barrier }: ContinuityPersistRequest,
	ports: ContinuityPersistencePorts,
	retry: ContinuityRetrySchedule,
	clock: ClockGuard,
): Promise<ContinuityPersistResult> {
	// A SessionContract without the barrier is an unsupported persistence port. Treating a missing barrier as success
	// would report durability that was never attempted.
	if ((barrier.kind === "flush" ? ports.flushAppends : ports.checkpoint) === undefined)
		return blocked("unsupported_barrier_port");

	for (let round = 0; round <= retry.limit; round += 1) {
		// Read before every attempt, round 0 included: the appends that just ran
		// can have taken the clock past the deadline or broken it outright. A late
		// barrier still runs, because it can establish persistence for records
		// already accepted; what it cannot do is confirm the window.
		let before = clock.read();
		if (round > 0) {
			if (before === null || before >= retry.deadlineAtMs) break;
			try {
				await retry.wait(round);
			} catch {
				break;
			}
			// The wait is an await, so every fact can have changed across it,
			// including the clock going backwards or stopping being a number.
			before = clock.read();
			if (before === null) return blocked("invalid_retry_schedule");
			if (ports.isStateRemoved()) return blocked("state_removed");
			if (!ports.isOriginCurrent()) return blocked("origin_changed");
			if (before >= retry.deadlineAtMs) break;
		}
		try {
			if (barrier.kind === "flush") ports.flushAppends?.();
			else await ports.checkpoint?.(barrier.reason);
		} catch {
			continue;
		}
		// The barrier itself can be an await. Confirmation needs a clock that
		// is still usable afterwards and still inside the window.
		const after = clock.read();
		return {
			status: "durable",
			confirmedWithinDeadline: before !== null && after !== null && after < retry.deadlineAtMs,
		};
	}
	return blocked("barrier_failed");
}

/** Append an ordered group and run one barrier after the complete group. */
export async function persistContinuityGroup(
	request: ContinuityPersistRequest,
	ports: ContinuityPersistencePorts,
	retry: ContinuityRetrySchedule,
): Promise<ContinuityPersistResult> {
	if (new Set(request.entries.map((entry) => entry.turnId)).size !== request.entries.length)
		return blocked("duplicate_group_entry");
	if (!usableSchedule(retry)) return blocked("invalid_retry_schedule");

	// One monotonic clock reading for the whole call. Every boundary goes
	// through it, so a clock that jumps backwards between two of them is caught
	// rather than believed.
	const clock = createClockGuard(retry);

	const ownershipLost = (): ContinuityPersistBlockedReason | null =>
		ports.isStateRemoved() ? "state_removed" : ports.isOriginCurrent() ? null : "origin_changed";

	/** Every guard a write must clear, rechecked immediately before it. */
	const writeBlocked = (): ContinuityPersistBlockedReason | null => {
		const now = clock.read();
		if (now === null) return "invalid_retry_schedule";
		return now >= retry.deadlineAtMs ? "deadline_expired" : ownershipLost();
	};

	for (const entry of request.entries) {
		// Rechecked per record: a slow append can cross the deadline, and a long
		// group can straddle a removal or a branch switch.
		const guard = writeBlocked();
		if (guard) return blocked(guard);
		try {
			ports.append(entry);
			continue;
		} catch {
			// The throw proves neither success nor absence; the readback decides.
		}
		const found = readback(entry, ports);
		if (found === "matching") continue;
		if (found !== "absent") return blocked(found === "conflicting" ? "append_conflicting" : "append_unresolved");

		// Proven absent, so the original id may be written once more. The readback
		// itself can have observed or caused a removal, so the guards run again
		// before the re-append.
		const reguard = writeBlocked();
		if (reguard) return blocked(reguard);
		try {
			ports.append(entry);
		} catch {
			const second = readback(entry, ports);
			if (second !== "matching") {
				return blocked(second === "absent" ? "append_absent_after_retry" : "append_unresolved");
			}
		}
	}

	const lost = ownershipLost();
	if (lost) return blocked(lost);

	const result = await runBarrier(request, ports, retry, clock);
	if (result.status !== "durable") return result;

	// Both checks run again: an asynchronous checkpoint can resolve after the
	// state root was removed or the origin moved, and resolution alone never
	// licenses execution or recreation of deleted state.
	const lostAfter = ownershipLost();
	return lostAfter ? blocked(lostAfter) : result;
}
