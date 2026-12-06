// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pure timing math and the single lazy animation clock shared across TUI motion surfaces.
 *
 * Zero ANSI escapes or color math live here; SGR emitters belong under `src/interactive/theme/motion.ts`.
 * Idle surfaces hold zero active tasks, so the clock clears its timer and emits zero frames at rest.
 */

import type { FrameClock, FrameClockTimerHandle } from "../core/frame-clock.js";
import { motionEnabled } from "../core/terminal-preferences.js";

/** Canonical PanCode motion timings (`MOTION_BASE_MS` / `MOTION_ENTER_MS` match `site/design-system.json`; `MOTION_FLOW_MS` deliberately paces all continuous TUI brand-shimmer and activity-mark loops at a calmer 3.6 s). */
export const MOTION_BASE_MS = 220;
export const MOTION_ENTER_MS = 560;
export const MOTION_FLOW_MS = 3_600;
export const MOTION_SWEEP_MS = 260;
/** Wall-clock 20 Hz cadence for the calm 3.6 s brand-shimmer gradient, independent of display refresh rate. */
export const MOTION_SHIMMER_STEP_MS = 50;
/** Wall-clock 5 Hz cadence for draining the multi-second unattended-wait bar, independent of display refresh rate. */
export const MOTION_COUNTDOWN_STEP_MS = 200;

/** Wall-clock 50 ms post-stall clamp for closed-form exponential spring decay so a pause cannot teleport a transition. */
const MAX_DT_SECONDS = 0.05;
const SPRING_REST_DELTA = 0.04;
const SPRING_REST_VELOCITY = 0.1;

function cubicBezier(x1: number, y1: number, x2: number, y2: number): (t: number) => number {
	const sampleX = (u: number): number => ((1 - 3 * x2 + 3 * x1) * u + (3 * x2 - 6 * x1)) * u * u + 3 * x1 * u;
	const sampleY = (u: number): number => ((1 - 3 * y2 + 3 * y1) * u + (3 * y2 - 6 * y1)) * u * u + 3 * y1 * u;
	const slopeX = (u: number): number => (3 * (1 - 3 * x2 + 3 * x1) * u + 2 * (3 * x2 - 6 * x1)) * u + 3 * x1;
	return (t: number): number => {
		const clamped = Math.max(0, Math.min(1, t));
		if (clamped === 0 || clamped === 1) return clamped;
		let u = clamped;
		for (let step = 0; step < 6; step += 1) {
			const error = sampleX(u) - clamped;
			const derivative = slopeX(u);
			if (Math.abs(error) < 1e-6 || Math.abs(derivative) < 1e-6) break;
			u -= error / derivative;
		}
		return Math.max(0, Math.min(1, sampleY(Math.max(0, Math.min(1, u)))));
	};
}

/** Canonical PanCode easing: `cubic-bezier(0.2, 0.7, 0.2, 1)`. */
export const easePancode = cubicBezier(0.2, 0.7, 0.2, 1);

export interface SpringState {
	value: number;
	velocity: number;
}

/**
 * Advance a critically damped spring one step toward `target`. Returns `true` while still moving and
 * snaps cleanly to `target` with zero velocity once settled.
 */
export function stepSpring(
	state: SpringState,
	target: number,
	dtSeconds: number,
	visualDurationSeconds = MOTION_BASE_MS / 1_000,
): boolean {
	const dt = Math.max(0, Math.min(MAX_DT_SECONDS, dtSeconds));
	if (dt === 0)
		return Math.abs(state.value - target) > SPRING_REST_DELTA || Math.abs(state.velocity) > SPRING_REST_VELOCITY;
	const omega = (2 * Math.PI) / (Math.max(0.001, visualDurationSeconds) * 1.2);
	const offset = state.value - target;
	const decay = Math.exp(-omega * dt);
	const nextVelocity = state.velocity + omega * offset;
	state.value = target + (offset + nextVelocity * dt) * decay;
	state.velocity = (state.velocity - omega * nextVelocity * dt) * decay;
	if (Math.abs(state.value - target) <= SPRING_REST_DELTA && Math.abs(state.velocity) <= SPRING_REST_VELOCITY) {
		state.value = target;
		state.velocity = 0;
		return false;
	}
	return true;
}

/** Motion (one-shot and continuous) stays off under reduced motion, NO_COLOR, screen reader, ASCII, dumb TERM, or SSH. */
export function tuiMotionAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
	if (!motionEnabled(env)) return false;
	if (env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT) return false;
	return true;
}

/** Continuous loops (shimmer) also stay off in CI in addition to all `tuiMotionAllowed` gates. */
export function continuousMotionAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
	if (!tuiMotionAllowed(env)) return false;
	if (env.CI) return false;
	return true;
}

/** macOS Terminal.app lacks DEC 2026 synchronized output, so pace continuous ticks to avoid tearing. */
export function continuousStepMs(baseMs = MOTION_SHIMMER_STEP_MS, env: NodeJS.ProcessEnv = process.env): number {
	const safe = Math.max(1, Math.floor(baseMs));
	if (process.platform === "darwin" && env.TERM_PROGRAM === "Apple_Terminal") return Math.max(safe, 100);
	return safe;
}

export type MotionTaskKind = "oneshot" | "continuous";

export interface MotionTaskOptions {
	/** Omit to tick on every frame of the shared FrameClock; set milliseconds for slower wall-clock cadences. */
	intervalMs?: number;
	kind: MotionTaskKind;
	/** Called on each tick with monotonic `nowMs` and clamped `dtSeconds`. Return `false` to finish. */
	onTick(nowMs: number, dtSeconds: number): boolean;
	/** Called when the task is forced to settle (for example on window blur). */
	onFinish?(): void;
}

interface MotionClockDeps {
	frameClock: FrameClock;
	requestRender: () => void;
}

export interface MotionClock {
	start(id: string, options: MotionTaskOptions): () => void;
	stop(id: string): void;
	setFocused(focused: boolean): void;
	activeCount(): number;
	frameCount(): number;
	dispose(): void;
}

interface ActiveTask {
	readonly id: string;
	readonly intervalMs: number | null;
	readonly kind: MotionTaskKind;
	readonly onTick: (nowMs: number, dtSeconds: number) => boolean;
	readonly onFinish: (() => void) | undefined;
	lastTickAt: number;
	nextDueAt: number;
}

/**
 * Single lazy animation coordinator driven by the shared `FrameClock`.
 *
 * Per-frame tasks (omitting `intervalMs` or shorter than one frame period) run in `beforeFrame`
 * with zero separate timers. Slower wall-clock loops (such as 50 ms shimmer) arm one lazy wake
 * timer only while active so an idle screen does not wake at the display's full refresh rate.
 */
function createMotionClock(deps: MotionClockDeps): MotionClock {
	const { frameClock } = deps;
	const tasks = new Map<string, ActiveTask>();
	let slowTimer: FrameClockTimerHandle | null = null;
	let focused = true;
	let disposed = false;

	const clearSlowTimer = (): void => {
		if (slowTimer === null) return;
		frameClock.clearTimeout(slowTimer);
		slowTimer = null;
	};

	const isRunnable = (task: ActiveTask): boolean => focused || task.kind === "oneshot";
	const isPerFrame = (task: ActiveTask): boolean => task.intervalMs === null || task.intervalMs <= frameClock.periodMs;

	const onSlowWake = (): void => {
		slowTimer = null;
		if (disposed || tasks.size === 0) return;
		frameClock.requestBeforeFrame(runDue);
	};

	const armNext = (): void => {
		clearSlowTimer();
		if (disposed || tasks.size === 0) return;
		let earliest = Number.POSITIVE_INFINITY;
		for (const task of tasks.values()) {
			if (!isRunnable(task)) continue;
			if (isPerFrame(task)) {
				frameClock.requestBeforeFrame(runDue);
				return;
			}
			if (task.nextDueAt < earliest) earliest = task.nextDueAt;
		}
		if (!Number.isFinite(earliest)) return;
		const remaining = earliest - frameClock.now();
		if (remaining <= 0) {
			frameClock.requestBeforeFrame(runDue);
			return;
		}
		slowTimer = frameClock.setTimeout(onSlowWake, Math.ceil(remaining));
	};

	const runDue = (tickAt: number): void => {
		clearSlowTimer();
		if (disposed || tasks.size === 0) return;
		let ticked = false;
		for (const task of [...tasks.values()]) {
			if (!tasks.has(task.id) || !isRunnable(task)) continue;
			if (!isPerFrame(task) && task.nextDueAt > tickAt + 1) continue;
			const dtSeconds = Math.min(MAX_DT_SECONDS, Math.max(0, (tickAt - task.lastTickAt) / 1_000));
			task.lastTickAt = tickAt;
			ticked = true;
			let keepGoing = false;
			try {
				keepGoing = task.onTick(tickAt, dtSeconds);
			} catch {
				// A failing task stops itself rather than leaving a broken animation timer running.
				keepGoing = false;
			}
			if (!keepGoing) {
				tasks.delete(task.id);
				task.onFinish?.();
			} else if (tasks.has(task.id) && task.intervalMs !== null) {
				task.nextDueAt = tickAt + task.intervalMs;
			}
		}
		if (ticked && !disposed) deps.requestRender();
		armNext();
	};

	const stop = (id: string): void => {
		if (!tasks.delete(id)) return;
		armNext();
	};

	return {
		start(id, options) {
			if (disposed) return () => {};
			const startedAt = frameClock.now();
			const intervalMs = options.intervalMs === undefined ? null : Math.max(1, Math.floor(options.intervalMs));
			tasks.set(id, {
				id,
				intervalMs,
				kind: options.kind,
				onTick: options.onTick,
				onFinish: options.onFinish,
				lastTickAt: startedAt,
				nextDueAt: intervalMs === null ? startedAt : startedAt + intervalMs,
			});
			armNext();
			return () => stop(id);
		},
		stop,
		setFocused(nextFocused) {
			if (focused === nextFocused) return;
			focused = nextFocused;
			if (!focused) {
				// Let finite transitions finish cleanly when blurred instead of hanging half-tinted.
				let settledAny = false;
				for (const task of [...tasks.values()]) {
					if (task.kind !== "oneshot") continue;
					tasks.delete(task.id);
					task.onFinish?.();
					settledAny = true;
				}
				if (settledAny && !disposed) deps.requestRender();
				armNext();
				return;
			}
			const resumedAt = frameClock.now();
			for (const task of tasks.values()) {
				task.lastTickAt = resumedAt;
				task.nextDueAt = task.intervalMs === null ? resumedAt : resumedAt + task.intervalMs;
			}
			armNext();
		},
		activeCount: () => tasks.size,
		frameCount: () => frameClock.frameCount,
		dispose() {
			if (disposed) return;
			disposed = true;
			clearSlowTimer();
			tasks.clear();
		},
	};
}

export interface FrameClockHost {
	readonly frameClock: FrameClock;
	requestRender(): void;
}

const clocksByTui = new WeakMap<object, MotionClock>();

/** Return the single shared `MotionClock` bound to `tui.frameClock`. */
export function motionClockFor(tui: FrameClockHost): MotionClock {
	let clock = clocksByTui.get(tui);
	if (clock === undefined) {
		clock = createMotionClock({ frameClock: tui.frameClock, requestRender: () => tui.requestRender() });
		clocksByTui.set(tui, clock);
	}
	return clock;
}
