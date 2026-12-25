// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Largest delay Node can schedule without overflowing to an approximately 1 ms timer. */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * Normalize optional/disable-capable timer inputs. Nonpositive and NaN values
 * disable the timer; oversized and infinite values cap at Node's real limit.
 */
export function clampTimerDelayMs(value: number): number {
	if (Number.isNaN(value) || value <= 0) return 0;
	return value >= MAX_TIMER_DELAY_MS ? MAX_TIMER_DELAY_MS : Math.floor(value);
}

/**
 * Call `run` once `clock` reaches `at`; the returned function cancels it. A timer stands still while the machine
 * sleeps, so this looks at the clock every second. It never keeps a finished process alive.
 */
export function onceClockReaches(clock: () => number, at: number, run: () => void): () => void {
	let timer: ReturnType<typeof setTimeout>;
	const arm = (): void => {
		timer = setTimeout(() => (clock() >= at ? run() : arm()), Math.min(Math.max(0, at - clock()), 1_000));
		timer.unref?.();
	};
	arm();
	return () => clearTimeout(timer);
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason);
			return;
		}
		const onAbort = (): void => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			reject(signal?.reason);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, clampTimerDelayMs(ms));
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * Resolve after the event loop turns once. I/O callbacks that queued while the
 * caller held the loop, terminal input and signals among them, run first; this
 * resolves from the check phase that follows them.
 */
export function yieldToEventLoop(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Resolve after the loop has polled for input. An immediate queued from an I/O callback runs in that same iteration,
 * before any key is read; the second one is queued from the check phase and so follows a poll wherever the caller
 * began. `background` lets the process exit while it waits.
 */
export async function yieldToInput(background = false): Promise<void> {
	for (let immediates = 0; immediates < 2; immediates++) {
		await new Promise<void>((resolve) => {
			const immediate = setImmediate(resolve);
			if (background) immediate.unref();
		});
	}
}

/**
 * A queue that runs each task in its own event-loop iteration, in the order given.
 *
 * `setImmediate` callbacks queued together all run in the same check phase, so their costs add up to one block in
 * which no key is read: four after-paint tasks held a real session's first keystrokes for 640 ms. Chained, the loop
 * polls for input between every pair.
 */
export function immediateSequence(): (task: () => void) => void {
	const queue: Array<() => void> = [];
	let scheduled = false;
	const step = (): void => {
		const task = queue.shift();
		scheduled = queue.length > 0;
		// Queued before the task runs, so a task that throws does not strand the ones behind it.
		if (scheduled) setImmediate(step);
		task?.();
	};
	return (task) => {
		queue.push(task);
		if (scheduled) return;
		scheduled = true;
		setImmediate(step);
	};
}

let ownTurnSequence: ((task: () => void) => void) | null = null;

/**
 * Runs `task` in an event-loop iteration of its own, after every task handed here before it, and settles with its
 * result. For work that starts a child, syncs a file or links a module while the application is still being built:
 * started with a plain `yieldToEventLoop()` each, they would all land in the same check phase as one block.
 */
export function runInOwnTurn<T>(task: () => T | PromiseLike<T>): Promise<T> {
	ownTurnSequence ??= immediateSequence();
	const sequence = ownTurnSequence;
	return new Promise<T>((resolve, reject) => {
		sequence(() => {
			try {
				resolve(task());
			} catch (error) {
				reject(error);
			}
		});
	});
}

/**
 * Elapsed between two reads of the same clock, signed.
 *
 * A negative result means the clock moved backwards between the two reads —
 * an NTP correction, a resume, or a duration derived across two hosts — and it
 * is a bug in the caller, not a value to be silently swallowed. Clamping with
 * `Math.max(0, …)` hides that, so the clamp belongs at the render boundary and
 * nothing else.
 */
export function rawDurationMs(start: number, end: number): number {
	return end - start;
}
