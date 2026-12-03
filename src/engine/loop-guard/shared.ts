// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { ownerTelemetryContext } from "../../core/telemetry/context.js";
import type { MiddlewareHookInput } from "../../domains/middleware/types.js";

/**
 * Blocks of one identical call in a row, with no other call run between them,
 * that end tool use however much run-wide budget is left. A worker's budget
 * scales with its run length so separate spirals in a long editing pass don't
 * end it, but that let a local model resend one blocked `git diff --stat` 14
 * times, a full model round and ~15k input tokens each, before the lockout.
 * Resending a call the guard has refused twice is not a spiral that recovers.
 */
export const CONSECUTIVE_IDENTICAL_BLOCK_LIMIT = 3;

/**
 * Post-lockout tool calls tolerated before the synthesis lockout falls back to
 * a hard turn stop. Once a turn reaches its loop-block budget the guard locks
 * tools for the rest of the turn and tells the model to answer from what it
 * gathered; a model that keeps calling tools instead of answering is stopped
 * after this many further denials so a degenerate model cannot spin forever.
 */
export const LOOP_SYNTHESIS_BACKSTOP_DENIALS = 2;

/**
 * Floor for the run-level denial budget, sized to cover one wide parallel
 * batch. The budget is otherwise the run's own tool-call cap, and a run whose
 * cap is tiny must still be able to steer a full batch of siblings rather than
 * die on it: the per-round bounds exist precisely so a wide batch gets one
 * synthesis round instead of a kill.
 */
export const WIDE_BATCH_DENIAL_FLOOR = 32;

/** Bounded turn-id memory, matching the registry's dispatch-guard policy. */
export const LOOP_GUARD_TURN_LIMIT = 32;

/** Direct `finish` attempts a turn may make past its spent tool-call budget (CLI-P43). */
export const FINISH_ATTEMPTS_PAST_BUDGET = 2;

/** Bounded per-fingerprint success memory for the block-reason evidence anchor. */
export const SUCCEEDED_FINGERPRINT_LIMIT = 128;

/** Bucket for calls arriving without a turn id (e.g. pre-session probes). */
export const NO_TURN_BUCKET = "no-turn";

/** Minimum time a pending collect must have blocked to earn another repeat epoch. */
export const COLLECT_BLOCKED_EPOCH_MS = 5_000;

/**
 * A bash call that ran this long spent real time rather than tokens, so a slow
 * identical command is a poll and not a spiral. The maintainer chose this for
 * every autonomy level knowing a slow identical command no longer trips the
 * guard; the tool budget and the cost ceiling still bound it (#445). The same
 * wait between two identical monitor or ledger reads earns them an epoch (307).
 */
export const BASH_REPEAT_CREDIT_MS = 5_000;

/**
 * Same-shape calls with byte-identical results tolerated before the next one
 * is blocked. Two identical results already prove the size knobs are not
 * adding information; the third attempt is never productive. Verbatim repeats
 * trip the identical-call detector first; this catches the escalation cycle
 * (limit: 10000 -> 20000 -> 50000 -> ...) that varies args enough to evade it.
 */
export const RESULT_STAGNATION_THRESHOLD = 3;
export const CROSS_ARGUMENT_RESULT_MIN_BYTES = 64;

/** The guard's events belong to the hook's own session or run, turn and tool call, whichever async context emits them. */
export function guardEventContext(input: MiddlewareHookInput) {
	return ownerTelemetryContext({
		sessionId: input.sessionId,
		runId: input.runId,
		turnId: input.turnId,
		toolCallId: input.toolCallId,
	});
}

export function setBoundedEntry<V>(store: Map<string, V>, key: string, value: V, limit = LOOP_GUARD_TURN_LIMIT): void {
	if (!store.has(key)) {
		while (store.size >= limit) {
			const oldest = store.keys().next().value;
			if (oldest === undefined) break;
			store.delete(oldest);
		}
	}
	store.set(key, value);
}

export function setBoundedLruEntry<V>(
	store: Map<string, V>,
	key: string,
	value: V,
	limit = LOOP_GUARD_TURN_LIMIT,
): void {
	store.delete(key);
	setBoundedEntry(store, key, value, limit);
}

export function getOrCreateBoundedMap<V>(
	store: Map<string, Map<string, V>>,
	key: string,
	limit = LOOP_GUARD_TURN_LIMIT,
): Map<string, V> {
	let entry = store.get(key);
	if (entry === undefined) {
		entry = new Map();
		setBoundedEntry(store, key, entry, limit);
	}
	return entry;
}

export function bumpBoundedCounter(store: Map<string, number>, key: string, limit = LOOP_GUARD_TURN_LIMIT): number {
	const next = (store.get(key) ?? 0) + 1;
	setBoundedEntry(store, key, next, limit);
	return next;
}

export function collectBlockedLongEnough(input: MiddlewareHookInput): boolean {
	const details = input.toolResultDetails;
	return (
		details?.timedOut === true && typeof details.waitedMs === "number" && details.waitedMs >= COLLECT_BLOCKED_EPOCH_MS
	);
}

// A result whose observation envelope shows a truncated body with zero
// items is a cap stub or a budget-exhausted notice: the call technically
// returned "ok" but the model saw none of the payload. Counting it as a
// success would make the block reason claim "this exact call already
// succeeded; re-read that result" about a result that holds nothing.
export function resultCarriesEvidence(details: MiddlewareHookInput["toolResultDetails"]): boolean {
	const observation = details?.observation;
	if (observation === null || typeof observation !== "object" || Array.isArray(observation)) return true;
	const record = observation as { truncated?: unknown; shownCount?: unknown };
	return !(record.truncated === true && record.shownCount === 0);
}
