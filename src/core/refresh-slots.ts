// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The frame slots of a screen whose terminal ticks once per refresh (PanTerm, `CSI ? 7702`). A slot is 1, 2, 4 or
 * more whole refreshes and holds one frame, so no frame is lost and frames stay evenly apart. A key may add one more
 * while the slot has time left: the terminal paints the latest, so the key shows a refresh sooner. When frames do not
 * fit, the slot doubles; when they would fit half of it for a while, it halves again.
 */

/** Without a tick for this long the terminal has stopped ticking, and the clock runs on its own timers again. */
export const TICKS_LOST_MS = 25;
/** The share of a slot a frame may use. PanTerm still has to read it and paint before the next refresh. */
const SLOT_BUDGET = 0.65;
/** Frames judged together, and how many of them may be late before the slot doubles. */
const WINDOW = 32;
const LATE_ALLOWED = WINDOW / 8;
const SLOWEST_RATE = 30;

export class RefreshSlots {
	private refreshMs = 0;
	private tickAt = Number.NEGATIVE_INFINITY;
	private count = 0;
	/** The refresh count the next slot opens at: a drawn frame uses up the slot it is in. */
	private opensAt = 0;
	private extraDrawn = false;
	private fewest = 1;
	private every = 1;
	private frames = 0;
	private late = 0;
	private roomy = 0;
	/** Windows in a row with too many late frames, with room for twice the rate, and since the slot last changed. */
	private strained = 0;
	private calm = 0;
	private held = 8;
	private patience = 1;

	/** The time between frames. */
	get periodMs(): number {
		return this.refreshMs * this.every;
	}

	live(nowMs: number): boolean {
		return nowMs - this.tickAt < TICKS_LOST_MS;
	}

	/** Refresh `count` of a screen at `refreshHz` began; `rate` is the most frames a second the settings allow. */
	tick(count: number, refreshHz: number, rate: number, nowMs: number): void {
		const refreshMs = 1_000 / refreshHz;
		const fewest = Math.max(1, Math.round(refreshHz / rate));
		if (refreshMs !== this.refreshMs || fewest !== this.fewest) {
			this.refreshMs = refreshMs;
			this.fewest = this.every = fewest;
		}
		if (count < this.count) this.opensAt = 0;
		// Ticks leave the terminal evenly, so one read late says the event loop was busy, not that the refresh moved.
		const lateMs = nowMs - (this.tickAt + (count - this.count) * refreshMs);
		this.tickAt = lateMs > 0 && this.live(nowMs) ? nowMs - lateMs * 0.9 : nowMs;
		this.count = count;
	}

	/** Whether the current slot can still take a frame: always on its tick, later only while there is time to show it. */
	open(nowMs: number, onTick: boolean, key: boolean): boolean {
		if (this.count < this.opensAt && (!key || this.extraDrawn)) return false;
		return onTick || nowMs - this.slotStart() <= SLOT_BUDGET * this.periodMs;
	}

	/** A frame ended at `endMs`. Only frames begun on a tick say whether a frame fits its slot. */
	drew(endMs: number, onTick: boolean): void {
		const used = (endMs - this.slotStart()) / this.periodMs;
		this.extraDrawn = this.count < this.opensAt;
		this.opensAt = (Math.floor(this.count / this.every) + 1) * this.every;
		if (!onTick) return;
		this.frames += 1;
		if (used > SLOT_BUDGET) this.late += 1;
		else if (used <= SLOT_BUDGET / 2) this.roomy += 1;
		if (this.frames < WINDOW) return;
		this.held += 1;
		this.strained = this.late > LATE_ALLOWED ? this.strained + 1 : 0;
		this.calm = this.roomy >= WINDOW - LATE_ALLOWED ? this.calm + 1 : 0;
		// One bad stretch is a busy moment; two in a row are frames that do not fit.
		if (this.strained === 2 && 500 / this.periodMs >= SLOWEST_RATE - 1) {
			// A return to the faster rate that did not last makes the next one wait longer.
			this.patience = this.held < 8 ? Math.min(16, this.patience * 2) : 1;
			this.resize(this.every * 2);
		} else if (this.calm >= this.patience && this.every > this.fewest) this.resize(this.every / 2);
		this.frames = this.late = this.roomy = 0;
	}

	stop(): void {
		this.tickAt = Number.NEGATIVE_INFINITY;
	}

	private resize(every: number): void {
		this.every = every;
		this.strained = this.calm = this.held = 0;
	}

	private slotStart(): number {
		return this.tickAt - (this.count % this.every) * this.refreshMs;
	}
}
