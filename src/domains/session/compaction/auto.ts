// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { DEFAULT_SETTINGS } from "../../../core/defaults.js";
/**
 * Auto-compaction trigger.
 *
 * Pure pressure check + in-flight-debounced runner used by the chat-loop
 * before every assistant request. `shouldCompact` reports whether the current
 * context pressure crossed the single compaction threshold; the
 * `AutoCompactionTrigger` wraps the actual task so two concurrent chat
 * submissions cannot spawn overlapping compaction runs on the same session.
 *
 * Kept deliberately small so the chat-loop can call it on the hot path
 * without new allocations per turn. No I/O here. The caller injects the work
 * via `fire(task)`.
 */

export interface ContextCompactionVerdict {
	shouldCompact: boolean;
	pressure: number | null;
	contextTokens: number;
	contextWindow: number;
	threshold: number;
}

/** `context.compaction.threshold`'s schema default, read from the one source of truth (#66). */
export const DEFAULT_COMPACTION_THRESHOLD = DEFAULT_SETTINGS.context.compaction.threshold;

/**
 * Report whether `contextTokens / contextWindow` crossed `threshold`.
 * Defensive behavior:
 *   - non-positive or NaN contextWindow returns a no-op verdict.
 *   - thresholds outside (0, 1] disable the trigger.
 * `reserveOutputTokens` counts the summary output the compaction call will
 * request, so the trigger fires while that request still fits the window.
 * It counts only the part the threshold's own headroom does not already
 * leave free: the trigger is min(threshold × window, window − reserve). Adding
 * the whole reserve on top of the threshold fired a 0.9 threshold at 70% of a
 * 131K window (26K reserve), well before the summary needed the room.
 */
export function shouldCompact(
	contextTokens: number,
	threshold: number,
	contextWindow: number,
	reserveOutputTokens = 0,
): ContextCompactionVerdict {
	const base: ContextCompactionVerdict = {
		shouldCompact: false,
		pressure: null,
		contextTokens,
		contextWindow,
		threshold,
	};
	if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) return base;
	if (!Number.isFinite(contextTokens) || contextTokens <= 0) return base;
	if (!Number.isFinite(contextWindow) || contextWindow <= 0) return base;

	const reserve = Number.isFinite(reserveOutputTokens) && reserveOutputTokens > 0 ? reserveOutputTokens : 0;
	const uncovered = Math.max(0, reserve - (1 - threshold) * contextWindow);
	const pressure = (contextTokens + uncovered) / contextWindow;
	return {
		shouldCompact: pressure >= threshold,
		pressure,
		contextTokens,
		contextWindow,
		threshold,
	};
}

/**
 * The fraction of `contextWindow` where {@link shouldCompact} fires once the
 * summary reserve is counted: min(threshold, 1 − reserve / window). Surfaces
 * that print "autocompact at N%" show this, so a 0.9 threshold on a route whose
 * reserve fires it at 80% does not read as 90% (F-C2).
 */
export function effectiveCompactionThreshold(
	threshold: number,
	contextWindow: number,
	reserveOutputTokens = 0,
): number {
	if (!Number.isFinite(contextWindow) || contextWindow <= 0) return threshold;
	if (!Number.isFinite(reserveOutputTokens) || reserveOutputTokens <= 0) return threshold;
	return Math.max(0, Math.min(threshold, 1 - reserveOutputTokens / contextWindow));
}

const DEFAULT_PRECOMPACT_RATIO = 0.7;
const DEFAULT_PRECOMPACT_MIN_WINDOW = 32_768;
const DEFAULT_PRECOMPACT_MIN_TOKENS = 12_000;

interface PreCompactOptions {
	auto?: boolean;
	ratio?: number;
	minContextWindow?: number;
	minContextTokens?: number;
}

interface ContextPreCompactVerdict {
	shouldPreCompact: boolean;
	pressure: number | null;
	softThreshold: number;
	contextTokens: number;
	contextWindow: number;
}

function effectivePreCompactThreshold(
	threshold: number,
	contextWindow: number,
	reserveOutputTokens = 0,
	ratio = DEFAULT_PRECOMPACT_RATIO,
): number {
	if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) return 0;
	if (!Number.isFinite(contextWindow) || contextWindow <= 0) return 0;
	if (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) return 0;
	return effectiveCompactionThreshold(threshold, contextWindow, reserveOutputTokens) * ratio;
}

/**
 * Report whether context pressure crossed the soft pre-compaction trigger
 * (70% of the effective compaction threshold by default) while staying strictly
 * below the hard compaction threshold. Gated off on tiny windows/contexts and
 * when automatic compaction is disabled.
 */
export function shouldPreCompact(
	contextTokens: number,
	threshold: number,
	contextWindow: number,
	reserveOutputTokens = 0,
	options: PreCompactOptions = {},
): ContextPreCompactVerdict {
	const ratio = options.ratio ?? DEFAULT_PRECOMPACT_RATIO;
	const minContextWindow = options.minContextWindow ?? DEFAULT_PRECOMPACT_MIN_WINDOW;
	const minContextTokens = options.minContextTokens ?? DEFAULT_PRECOMPACT_MIN_TOKENS;
	const softThreshold = effectivePreCompactThreshold(threshold, contextWindow, reserveOutputTokens, ratio);
	const base: ContextPreCompactVerdict = {
		shouldPreCompact: false,
		pressure: null,
		softThreshold,
		contextTokens,
		contextWindow,
	};
	if (options.auto === false) return base;
	if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) return base;
	if (!Number.isFinite(contextTokens) || contextTokens <= 0) return base;
	if (!Number.isFinite(contextWindow) || contextWindow <= 0) return base;
	if (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) return base;
	if (softThreshold <= 0) return base;
	if (contextWindow < minContextWindow || contextTokens < minContextTokens) return base;

	const hard = shouldCompact(contextTokens, threshold, contextWindow, reserveOutputTokens);
	const pressure = contextTokens / contextWindow;
	if (hard.shouldCompact) {
		return {
			shouldPreCompact: false,
			pressure,
			softThreshold,
			contextTokens,
			contextWindow,
		};
	}
	return {
		shouldPreCompact: pressure >= softThreshold,
		pressure,
		softThreshold,
		contextTokens,
		contextWindow,
	};
}

interface BackgroundTriggerOptions<T> {
	onAbort?: () => void;
	onDiscard?: (value: T) => void;
	isReady?: (value: T) => boolean;
}

interface BackgroundRun<T> {
	readonly id: number;
	readonly promise: Promise<T>;
	readonly markPromoted: () => void;
	readonly markDiscarded: () => void;
	readonly onAbort?: () => void;
}

interface ReadyBackground<T> {
	readonly id: number;
	readonly value: T;
	readonly onDiscard?: (value: T) => void;
}

/**
 * Coalesces concurrent `fire(task)` calls onto a single in-flight Promise, and
 * coordinates an optional background pre-compaction slot that can be coalesced,
 * promoted to foreground when the hard threshold is reached, taken once ready
 * at a clean boundary, or discarded/aborted without blocking a fresh run.
 */
export class AutoCompactionTrigger<T> {
	private nextId = 1;
	private inFlight: Promise<T> | null = null;
	private background: BackgroundRun<T> | null = null;
	private ready: ReadyBackground<T> | null = null;

	/** True while a foreground task is in flight. Callers can short-circuit on this. */
	isBusy(): boolean {
		return this.inFlight !== null;
	}

	/** True while a background pre-compaction task is in flight. */
	isBackgroundInFlight(): boolean {
		return this.background !== null;
	}

	/** True when a settled background result is waiting to be committed at a clean boundary. */
	hasReadyBackground(): boolean {
		return this.ready !== null;
	}

	/**
	 * Run `task` unless one is already in flight. Returns the Promise the
	 * task is running under. Callers always get the eventual result of the
	 * first task, never a second call. Rejections clear the slot so a later
	 * fire can start fresh.
	 */
	fire(task: () => Promise<T>): Promise<T> {
		if (this.inFlight) return this.inFlight;
		const run = task().finally(() => {
			if (this.inFlight === run) this.inFlight = null;
		});
		this.inFlight = run;
		return run;
	}

	/**
	 * Start a background pre-compaction task unless a foreground run is busy or
	 * a ready background result is already waiting. Coalesces onto an existing
	 * in-flight background run. Rejections are absorbed on the background chain
	 * so an un-promoted failure never surfaces as an unhandled rejection.
	 */
	fireBackground(task: () => Promise<T>, options?: BackgroundTriggerOptions<T>): Promise<T> | null {
		if (this.inFlight !== null || this.ready !== null) return null;
		if (this.background !== null) return this.background.promise;
		const id = this.nextId++;
		let promoted = false;
		let discarded = false;
		let raw: Promise<T>;
		try {
			raw = task();
		} catch (error) {
			raw = Promise.reject(error);
		}
		const entry: BackgroundRun<T> = {
			id,
			promise: raw,
			markPromoted: () => {
				promoted = true;
			},
			markDiscarded: () => {
				discarded = true;
			},
			...(options?.onAbort ? { onAbort: options.onAbort } : {}),
		};
		this.background = entry;
		void raw.then(
			(value) => {
				if (this.background?.id === id) this.background = null;
				if (promoted) return;
				if (discarded) {
					options?.onDiscard?.(value);
					return;
				}
				const ready = options?.isReady ? options.isReady(value) : value !== null && value !== undefined;
				if (ready) {
					this.ready = {
						id,
						value,
						...(options?.onDiscard ? { onDiscard: options.onDiscard } : {}),
					};
				}
			},
			() => {
				if (this.background?.id === id) this.background = null;
			},
		);
		return raw;
	}

	/**
	 * Promote an in-flight background run into the foreground slot so a hard-threshold
	 * compaction awaits the already-running summary instead of starting a second one.
	 */
	promoteBackground(): Promise<T> | null {
		if (this.inFlight !== null || this.background === null) return null;
		const entry = this.background;
		this.background = null;
		entry.markPromoted();
		const promotedRun = entry.promise.finally(() => {
			if (this.inFlight === promotedRun) this.inFlight = null;
		});
		this.inFlight = promotedRun;
		return promotedRun;
	}

	/** Take and clear a ready settled background result, transferring ownership to the caller. */
	takeReadyBackground(): T | null {
		const entry = this.ready;
		if (entry === null) return null;
		this.ready = null;
		return entry.value;
	}

	/**
	 * Abort any in-flight background run and discard any ready background result,
	 * immediately freeing the slot so a fresh compaction can start without coalescing.
	 */
	discardBackground(): void {
		const running = this.background;
		const ready = this.ready;
		this.background = null;
		this.ready = null;
		if (running !== null) {
			running.markDiscarded();
			running.onAbort?.();
		}
		if (ready !== null) {
			ready.onDiscard?.(ready.value);
		}
	}
}
