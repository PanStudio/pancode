// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The worker's bulk lane on the orchestrator side: one bounded queue between
 * the stdout reader and the event consumer. Pressure on the queue pauses the
 * pipe; a frame the queue must refuse, or a consumer that leaves, turns the
 * rest of the lane into an unretained drain and marks the trail incomplete.
 */

import {
	type BoundedEventQueue,
	createBoundedEventQueue,
	WORKER_EVENT_QUEUE_HARD_BYTES,
	WORKER_EVENT_QUEUE_HARD_FRAMES,
} from "../worker-protocol.js";
import type { WorkerChannelScope } from "./scope.js";

export interface BulkLane {
	readonly queue: BoundedEventQueue;
	readonly events: AsyncIterableIterator<unknown>;
	push(value: unknown, bytes?: number): void;
	end(): void;
	overflowBulkLane(reason: string): void;
}

export type BulkLaneScope = Pick<
	WorkerChannelScope,
	| "child"
	| "bulkHeld"
	| "bulkPauses"
	| "finishing"
	| "bulkDiscarding"
	| "bulkOverflowed"
	| "settled"
	| "stdoutReader"
	| "abort"
	| "stampHeartbeat"
	| "markEvidenceIncomplete"
	| "forceOwnedKill"
>;

export function createBulkLane(scope: BulkLaneScope): BulkLane {
	const { child, stampHeartbeat, markEvidenceIncomplete, forceOwnedKill } = scope;

	const queue = createBoundedEventQueue();
	const waiters: Array<(r: IteratorResult<unknown>) => void> = [];
	let finished = false;
	let bulkReleaseScheduled = false;

	function holdBulkLane(): void {
		if (scope.bulkHeld || scope.finishing || scope.bulkDiscarding) return;
		scope.bulkHeld = true;
		scope.bulkPauses += 1;
		child.stdout?.pause();
	}

	function releaseBulkLane(): void {
		if (!scope.bulkHeld) return;
		scope.bulkHeld = false;
		// Held bytes precede anything still in the pipe, so they are split
		// first, and a backlog they rebuild keeps the pipe paused.
		scope.stdoutReader.resume();
		if (!scope.bulkHeld) child.stdout?.resume();
	}

	/** Resume off the consumer's own `next()` call, so no frame handler runs inside it. */
	function scheduleBulkRelease(): void {
		if (!scope.bulkHeld || bulkReleaseScheduled || !queue.relieved) return;
		bulkReleaseScheduled = true;
		queueMicrotask(() => {
			bulkReleaseScheduled = false;
			if (queue.relieved) releaseBulkLane();
		});
	}

	/**
	 * Pressure could not hold the bulk lane inside its hard bound, so a frame
	 * the receipt needs was refused. Nothing after that gap can seal as a
	 * complete trail: the worker is stopped through its process owner and the
	 * rest of the pipe drains unretained so its close still arrives.
	 */
	function overflowBulkLane(reason: string): void {
		markEvidenceIncomplete(reason);
		if (scope.bulkOverflowed) return;
		scope.bulkOverflowed = true;
		scope.bulkDiscarding = true;
		forceOwnedKill();
		releaseBulkLane();
	}

	/** The consumer stopped reading. Unread frames are released and the pipe drains unretained. */
	function detachConsumer(live: boolean): void {
		if (scope.bulkDiscarding) return;
		scope.bulkDiscarding = true;
		const unread = queue.size > 0;
		queue.clear();
		if ((unread || live) && !scope.settled)
			markEvidenceIncomplete("the event consumer detached before the bulk lane ended");
		releaseBulkLane();
	}

	function push(value: unknown, bytes = 0): void {
		stampHeartbeat();
		if (scope.bulkDiscarding) return;
		const w = waiters.shift();
		if (w) {
			w({ value, done: false });
			return;
		}
		if (queue.push(value, bytes) === "overflow") {
			overflowBulkLane(
				`the bulk lane reached its ${WORKER_EVENT_QUEUE_HARD_FRAMES} frame / ${WORKER_EVENT_QUEUE_HARD_BYTES} byte retention bound`,
			);
			return;
		}
		if (queue.pressured) holdBulkLane();
	}

	function end(): void {
		if (finished) return;
		finished = true;
		while (waiters.length > 0) {
			const w = waiters.shift();
			if (w) w({ value: undefined, done: true });
		}
	}

	const events: AsyncIterableIterator<unknown> = {
		next(): Promise<IteratorResult<unknown>> {
			if (queue.size > 0) {
				const value = queue.shift();
				scheduleBulkRelease();
				return Promise.resolve({ value, done: false });
			}
			if (finished) return Promise.resolve({ value: undefined, done: true });
			return new Promise<IteratorResult<unknown>>((resolve) => {
				waiters.push(resolve);
			});
		},
		return(): Promise<IteratorResult<unknown>> {
			// A consumer leaving a live stream would orphan the worker's provider
			// and tool work, so the run stops through the process owner.
			const live = !finished;
			end();
			detachConsumer(live);
			if (live) scope.abort();
			return Promise.resolve({ value: undefined, done: true });
		},
		[Symbol.asyncIterator](): AsyncIterableIterator<unknown> {
			return this;
		},
	};

	return { queue, events, push, end, overflowBulkLane };
}
