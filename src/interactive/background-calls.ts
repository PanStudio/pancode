// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Side-agent model calls in flight, from their journaled start to their settle.
 *
 * Memory review ran for seconds after a turn ended with nothing but a footer tag
 * that arrived late or never, and a judge's review of a call looked like the call
 * itself running (F23). The start and settle events are the evidence, so this
 * never claims work the journal did not record.
 */

import type { TelemetryHub } from "../core/telemetry/hub.js";

export interface BackgroundCall {
	callId: string;
	/** What the call is for, in the operator's words. */
	purpose: string;
	/** The model it runs on. */
	model: string;
	startedAt: number;
	/** The turn cannot continue until this settles; otherwise the session stays free. */
	blocksTurn: boolean;
}

/**
 * The side agents with no surface of their own. Compaction, side questions,
 * handoff and helpers each draw their own card or overlay, so they stay out.
 * The judge's verdict gates the call it reviews; memory and prewarm hold nothing.
 */
const PURPOSES: Readonly<Record<string, { purpose: string; blocksTurn: boolean }>> = {
	memory: { purpose: "memory review", blocksTurn: false },
	"safety-judge": { purpose: "safety judge", blocksTurn: true },
	prewarm: { purpose: "prewarm", blocksTurn: false },
};

/**
 * A call that starts this soon after one of its purpose settled continues that run: the memory guardian chains its
 * calls back to back, and a per-call clock showed a minutes-long burst as one job stuck at "81ms".
 */
const RUN_GAP_MS = 1_500;

export interface BackgroundCallTracker {
	/** Oldest first; a blocking call leads because the turn is waiting on it. */
	active(): ReadonlyArray<BackgroundCall>;
	dispose(): void;
}

export function createBackgroundCallTracker(
	bus: Pick<TelemetryHub, "subscribe">,
	onChange: () => void,
	now: () => number = Date.now,
): BackgroundCallTracker {
	const calls = new Map<string, BackgroundCall>();
	const lastSettled = new Map<string, { at: number; startedAt: number }>();
	// A presentation built without a live bus has nothing to track.
	if (typeof bus?.subscribe !== "function") return { active: () => [], dispose: () => {} };
	const unsubscribe = [
		bus.subscribe("call.started", (payload, context) => {
			const known = context ? PURPOSES[context.agent.role] : undefined;
			if (!known || calls.has(payload.callId)) return;
			const at = now();
			const run = lastSettled.get(known.purpose);
			calls.set(payload.callId, {
				callId: payload.callId,
				model: payload.connection.requestedModel,
				startedAt: run !== undefined && at - run.at <= RUN_GAP_MS ? run.startedAt : at,
				...known,
			});
			onChange();
		}),
		bus.subscribe("call.settled", (payload) => {
			const call = calls.get(payload.callId);
			if (call === undefined) return;
			calls.delete(payload.callId);
			lastSettled.set(call.purpose, { at: now(), startedAt: call.startedAt });
			onChange();
		}),
	];
	return {
		active: () => [...calls.values()].sort((left, right) => Number(right.blocksTurn) - Number(left.blocksTurn)),
		dispose: () => {
			for (const off of unsubscribe) off();
			calls.clear();
		},
	};
}
