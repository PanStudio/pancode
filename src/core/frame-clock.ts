// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Single drift-free frame clock for interactive terminal rendering.
 *
 * Under sustained demand, frames emit on an exact `1000 / frameRate` ms deadline grid so the
 * achieved rate matches `frameRate` even when the period is not a whole number of milliseconds.
 * An isolated request after at least one full period of idle emits on the next tick with no timer
 * delay. Producers attach `beforeFrame` hooks so state flushes run right before each painted frame.
 */

import { performance } from "node:perf_hooks";

export const MIN_FRAME_RATE = 1;
/** Node timers resolve in whole milliseconds, so 1000 Hz (1 ms period) is the upper scheduling limit. */
const TIMER_RESOLUTION_MS = 1;
export const MAX_FRAME_RATE = 1_000 / TIMER_RESOLUTION_MS;
export const DEFAULT_FRAME_RATE = 60;

/** Longest a scheduled frame waits for a command to start or a request to leave, and how soon it asks again. */
const FRAME_HOLD_MAX_MS = 24;
const FRAME_HOLD_POLL_MS = 2;
let heldUntil = 0;

/**
 * The model waits for PanCode: no scheduled frame is drawn until `releaseFrames`, or for `FRAME_HOLD_MAX_MS`. A frame
 * takes 2 ms of the thread the command or the request needs; after either has left, the same frame costs nobody anything.
 * A keystroke draws at once as always.
 */
export function holdFrames(): void {
	heldUntil = performance.now() + FRAME_HOLD_MAX_MS;
}

export function releaseFrames(): void {
	heldUntil = 0;
}

export interface FrameClockTimerHandle {
	unref?(): void;
}

interface FrameClockOptions {
	frameRate?: number;
	now?: () => number;
	setTimeout?: (callback: () => void, delayMs: number) => FrameClockTimerHandle;
	clearTimeout?: (handle: FrameClockTimerHandle) => void;
	scheduleNextTick?: (callback: () => void) => void;
}

export interface FrameClock {
	readonly rate: number;
	/** Exact real-number frame period in milliseconds (`1000 / rate`). */
	readonly periodMs: number;
	/** Monotonic count of frames emitted through or observed by this clock. */
	readonly frameCount: number;
	/** Count of grid slots skipped because render work or stalls exceeded one period. */
	readonly overrunCount: number;
	/** Most frames emitted within one second since the rate last changed: the rate the renderer reached under load. */
	readonly peakRate: number;
	readonly now: () => number;
	readonly setTimeout: (callback: () => void, delayMs: number) => FrameClockTimerHandle;
	readonly clearTimeout: (handle: FrameClockTimerHandle) => void;
	/** Bind the single frame render sink owned by the TUI screen. */
	setSink(sink: ((nowMs: number) => void) | null): void;
	/** Update the target refresh rate live and re-anchor the deadline grid. */
	setRate(frameRate: number): void;
	/** Mark a frame needed. Idempotent while a frame is already pending. */
	requestFrame(): void;
	/** Schedule a one-shot pre-frame hook and request a frame. Deduplicated by callback reference. */
	requestBeforeFrame(callback: (nowMs: number) => void): void;
	/**
	 * Execute an external immediate render (keystroke preemption, forced redraw, or synchronous
	 * `renderNow`). Cancels any pending scheduled timer, runs queued pre-frame hooks, re-anchors the
	 * grid on `now()`, and invokes `render`.
	 */
	runExternalFrame(render: () => void): void;
	/** Cancel any armed timer and pending flag without dropping hooks (used across stop/start). */
	cancel(): void;
}

function assertFrameRate(value: number): number {
	if (!Number.isInteger(value) || value < MIN_FRAME_RATE || value > MAX_FRAME_RATE) {
		throw new RangeError(`frameRate must be an integer from ${MIN_FRAME_RATE} to ${MAX_FRAME_RATE}, got ${value}`);
	}
	return value;
}

export function createFrameClock(options: FrameClockOptions = {}): FrameClock {
	const getNow = options.now ?? (() => performance.now());
	const scheduleTimer =
		options.setTimeout ??
		((callback: () => void, delayMs: number): FrameClockTimerHandle => {
			const handle = setTimeout(callback, delayMs);
			handle.unref?.();
			return handle;
		});
	const cancelTimerHandle =
		options.clearTimeout ?? ((handle: FrameClockTimerHandle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
	const scheduleNextTick = options.scheduleNextTick ?? ((callback: () => void) => process.nextTick(callback));
	const trackLoopTurn = options.scheduleNextTick === undefined;

	let rate = assertFrameRate(options.frameRate ?? DEFAULT_FRAME_RATE);
	let periodMs = 1_000 / rate;
	let sink: ((nowMs: number) => void) | null = null;
	let frameCount = 0;
	let overrunCount = 0;
	let peakRate = 0;
	let secondStart = Number.NEGATIVE_INFINITY;
	let secondFrames = 0;
	let lastEmitAt = Number.NEGATIVE_INFINITY;
	let lastEmitEndAt = Number.NEGATIVE_INFINITY;
	let emittedThisTurn = false;
	let yieldHandle: ReturnType<typeof setImmediate> | null = null;
	let gridOrigin = 0;
	let nextSlot = 1;
	let scheduledDeadline = 0;
	let pending = false;
	let nextTickQueued = false;
	let timer: FrameClockTimerHandle | null = null;
	let phase: "idle" | "beforeFrame" | "render" = "idle";
	let oneShotBeforeFrame = new Set<(nowMs: number) => void>();

	const markEmitted = (): void => {
		if (!trackLoopTurn) return;
		emittedThisTurn = true;
		if (yieldHandle !== null) return;
		yieldHandle = setImmediate(() => {
			yieldHandle = null;
			emittedThisTurn = false;
		});
		yieldHandle.unref?.();
	};

	const slotDeadline = (): number => gridOrigin + (nextSlot * 1_000) / rate;

	const anchor = (origin: number): void => {
		gridOrigin = origin;
		nextSlot = 1;
	};

	const clearScheduledTimer = (): void => {
		if (timer === null) return;
		cancelTimerHandle(timer);
		timer = null;
	};

	const advanceSlot = (nowMs: number, deadline: number): void => {
		const missed = nowMs >= deadline ? Math.floor((nowMs - deadline) / periodMs) : 0;
		if (missed > 0) overrunCount += missed;
		nextSlot += missed + 1;
	};

	const emit = (nowMs: number, render?: () => void): void => {
		pending = false;
		lastEmitAt = nowMs;
		markEmitted();
		frameCount += 1;
		if (nowMs - secondStart >= 1_000) {
			secondStart = nowMs;
			secondFrames = 0;
		}
		secondFrames += 1;
		if (secondFrames > peakRate) peakRate = secondFrames;
		phase = "beforeFrame";
		try {
			if (oneShotBeforeFrame.size > 0) {
				const batch = oneShotBeforeFrame;
				oneShotBeforeFrame = new Set<(nowMs: number) => void>();
				for (const callback of batch) callback(nowMs);
			}
			phase = "render";
			if (render) render();
			else sink?.(nowMs);
		} finally {
			lastEmitEndAt = getNow();
			phase = "idle";
		}
		if (pending) arm(true);
	};

	const onTimer = (): void => {
		timer = null;
		if (!pending) return;
		if (performance.now() < heldUntil) {
			timer = scheduleTimer(onTimer, FRAME_HOLD_POLL_MS);
			return;
		}
		const nowMs = getNow();
		if (scheduledDeadline - nowMs >= TIMER_RESOLUTION_MS) {
			// Early timer wakeup: keep the deadline grid intact and wait out the remainder.
			timer = scheduleTimer(onTimer, Math.ceil(scheduledDeadline - nowMs));
			return;
		}
		advanceSlot(nowMs, scheduledDeadline);
		emit(nowMs);
	};

	const onNextTick = (): void => {
		nextTickQueued = false;
		if (!pending) return;
		const nowMs = getNow();
		if (!emittedThisTurn && nowMs - lastEmitEndAt >= periodMs) {
			anchor(nowMs);
			if (performance.now() >= heldUntil) {
				emit(nowMs);
				return;
			}
		}
		arm(true);
	};

	const arm = (fromEmit = false): void => {
		if (!pending || nextTickQueued || timer !== null) return;
		const nowMs = getNow();
		// Only an idle clock that has yielded a real loop turn may emit on nextTick; otherwise yield via timer.
		if (!fromEmit && !emittedThisTurn && nowMs - lastEmitEndAt >= periodMs) {
			nextTickQueued = true;
			scheduleNextTick(onNextTick);
			return;
		}
		let deadline = slotDeadline();
		if (nowMs >= deadline) {
			const missed = Math.floor((nowMs - deadline) / periodMs) + 1;
			overrunCount += missed;
			nextSlot += missed;
			deadline = slotDeadline();
		}
		scheduledDeadline = deadline;
		timer = scheduleTimer(onTimer, Math.max(TIMER_RESOLUTION_MS, Math.ceil(deadline - nowMs)));
	};

	return {
		get rate() {
			return rate;
		},
		get periodMs() {
			return periodMs;
		},
		get frameCount() {
			return frameCount;
		},
		get overrunCount() {
			return overrunCount;
		},
		get peakRate() {
			return peakRate;
		},
		now: getNow,
		setTimeout: scheduleTimer,
		clearTimeout: cancelTimerHandle,
		setSink(nextSink) {
			sink = nextSink;
		},
		setRate(frameRate) {
			const next = assertFrameRate(frameRate);
			if (next === rate) return;
			rate = next;
			periodMs = 1_000 / rate;
			peakRate = 0;
			secondStart = Number.NEGATIVE_INFINITY;
			if (Number.isFinite(lastEmitAt)) anchor(lastEmitAt);
			if (timer !== null) {
				clearScheduledTimer();
				if (pending && phase === "idle") arm();
			}
		},
		requestFrame() {
			// A call during beforeFrame marks content dirty for the frame about to paint, not a second frame.
			if (phase === "beforeFrame") return;
			pending = true;
			if (phase === "idle") arm();
		},
		requestBeforeFrame(callback) {
			oneShotBeforeFrame.add(callback);
			pending = true;
			if (phase === "idle") arm();
		},
		runExternalFrame(render) {
			if (phase !== "idle") {
				render();
				return;
			}
			clearScheduledTimer();
			const nowMs = getNow();
			anchor(nowMs);
			emit(nowMs, render);
		},
		cancel() {
			pending = false;
			clearScheduledTimer();
		},
	};
}
