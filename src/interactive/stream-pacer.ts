// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Ordered presentation slices. The frame clock owns scheduling; the transcript owns layout. */
import type { SmoothStreaming } from "../core/defaults.js";
import type { FrameClock } from "../core/frame-clock.js";

export interface StreamIngress {
	sequence: number;
	generation: number;
	ingressAt: number;
}

interface Delta {
	kind: "text" | "thinking";
	contentIndex: number;
	text: string;
}

interface Admission extends StreamIngress, Delta {
	folded: boolean;
}

export interface StreamPacerSlice extends Delta {
	sequence: number;
	finalForItem: boolean;
}

interface StreamPacerOptions {
	mode: SmoothStreaming;
	frameClock: FrameClock;
	onSlice(slice: StreamPacerSlice): void;
	onDiscard(sequence: number): void;
	isAutoPacingAllowed?: () => boolean;
	onPacingChange?: (active: boolean) => void;
}

interface QueueItem {
	delta: Admission;
	/** End offsets in the original string. ASCII and whole folded items need no index. */
	ends: number[] | null;
	offset: number;
	remaining: number;
	bytes: number;
}

const MIN_SPREAD_MS = 60;
const MAX_SPREAD_MS = 250;
const CADENCE_WEIGHT = 0.3;
const MAX_QUEUE_GRAPHEMES = 8192;
const MAX_QUEUE_BYTES = 512 * 1024;
const MAX_SLICE_GRAPHEMES = 64;
const MAX_SLICE_BYTES = 16 * 1024;
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function indexGraphemes(text: string): number[] | null {
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) >= 0x80 || text.charCodeAt(i) === 13) {
			return Array.from(segmenter.segment(text), ({ index, segment }) => index + segment.length);
		}
	}
	return null;
}

function position(item: QueueItem, offset: number): number {
	return offset === 0 ? 0 : (item.ends?.[offset - 1] ?? offset);
}

export function createStreamPacer(options: StreamPacerOptions) {
	const { frameClock, onSlice, onDiscard } = options;
	let mode = options.mode;
	let queue: QueueItem[] = [];
	let visibleGraphemes = 0;
	let queuedBytes = 0;
	let lastSequence = -Infinity;
	let firstFrame = true;
	let generation: Admission["generation"] | null = null;
	let lastBurstAt: number | null = null;
	let cadence = 0;

	let active: boolean | undefined;
	const pacingAllowed = (): boolean => {
		const next = mode === "on" || (mode === "auto" && options.isAutoPacingAllowed?.() === true);
		if (next !== active) {
			active = next;
			options.onPacingChange?.(next);
		}
		return next;
	};
	pacingAllowed();

	const release = (item: QueueItem, budget: number): number => {
		const { delta, offset, remaining } = item;
		if (delta.folded) {
			queue.shift();
			queuedBytes -= item.bytes;
			onSlice({ ...delta, finalForItem: true });
			return 0;
		}
		let take = Math.min(remaining, budget, MAX_SLICE_GRAPHEMES);
		const start = position(item, offset);
		let text = delta.text.slice(start, position(item, offset + take));
		let bytes = item.ends === null ? take : take === remaining ? item.bytes : Buffer.byteLength(text);
		// Only unusually large clusters can exceed the byte cap within 64
		// graphemes. Never split one, even when it alone exceeds the cap.
		if (bytes > MAX_SLICE_BYTES && take > 1) {
			const limit = take;
			take = 0;
			bytes = 0;
			while (take < limit) {
				const at = offset + take;
				const size = Buffer.byteLength(delta.text.slice(position(item, at), position(item, at + 1)));
				if (take > 0 && bytes + size > MAX_SLICE_BYTES) break;
				bytes += size;
				take++;
			}
			text = delta.text.slice(start, position(item, offset + take));
		}
		queuedBytes -= bytes;
		visibleGraphemes -= take;
		item.bytes -= bytes;
		item.offset += take;
		item.remaining -= take;
		if (item.remaining === 0) queue.shift();
		onSlice({ ...delta, text, finalForItem: item.remaining === 0 });
		return take;
	};

	const drain = (discard: boolean): void => {
		if (!queue.length) return;
		const detached = queue;
		queue = [];
		visibleGraphemes = 0;
		queuedBytes = 0;
		for (const item of detached) {
			if (discard) onDiscard(item.delta.sequence);
			else onSlice({ ...item.delta, text: item.delta.text.slice(position(item, item.offset)), finalForItem: true });
		}
	};

	const stepOnFrame = (now: number): void => {
		if (!queue.length) return;
		if (!pacingAllowed()) {
			drain(false);
			return;
		}
		// Deltas from the same network read share the first frame's immediate
		// slice. Only the rest of a burst is spread over the provider cadence.
		const window = Math.min(MAX_SPREAD_MS, Math.max(MIN_SPREAD_MS, cadence));
		while (queue[0] && now - queue[0].delta.ingressAt >= window) release(queue[0], MAX_SLICE_GRAPHEMES);
		const head = queue[0];
		if (!head) return;
		const left = window - Math.max(0, now - head.delta.ingressAt);
		const ticks = Math.max(1, Math.ceil(left / frameClock.periodMs));
		let budget = firstFrame ? MAX_SLICE_GRAPHEMES : Math.ceil(visibleGraphemes / ticks);
		firstFrame = false;
		while (queue[0] && (budget > 0 || queue[0].delta.folded)) budget -= release(queue[0], budget);
		if (queue.length) frameClock.requestBeforeFrame(stepOnFrame);
	};

	return {
		get mode() {
			return mode;
		},
		setMode(next: SmoothStreaming) {
			mode = next;
			if (!pacingAllowed()) drain(false);
		},
		enqueue(delta: Admission) {
			if (!Number.isFinite(delta.sequence) || delta.sequence <= lastSequence) {
				throw new Error(`stream pacer sequence must increase (received ${delta.sequence} after ${lastSequence})`);
			}
			if (generation !== delta.generation) {
				if (queue.length) throw new Error("stream pacer generation changed with queued content");
				// User think time between turns is not a provider delivery interval.
				generation = delta.generation;
				lastBurstAt = null;
				cadence = 0;
			}
			lastSequence = delta.sequence;
			if (!pacingAllowed()) {
				drain(false);
				onSlice({ ...delta, finalForItem: true });
				return;
			}
			const gap = lastBurstAt === null ? null : delta.ingressAt - lastBurstAt;
			if (gap === null || gap > frameClock.periodMs) {
				lastBurstAt = delta.ingressAt;
				if (gap !== null) cadence += (gap - cadence) * CADENCE_WEIGHT;
			}
			// Folded reasoning must keep its place but has no visible animation
			// budget. Bound its memory without segmenting it or rushing earlier text.
			const ends = delta.folded ? null : indexGraphemes(delta.text);
			const remaining = delta.folded ? 0 : (ends?.length ?? delta.text.length);
			const bytes = Buffer.byteLength(delta.text);
			if (!queue.length) {
				firstFrame = true;
				frameClock.requestBeforeFrame(stepOnFrame);
			}
			queue.push({ delta, ends, offset: 0, remaining, bytes });
			visibleGraphemes += remaining;
			queuedBytes += bytes;
			while (
				queue[0] &&
				(visibleGraphemes > MAX_QUEUE_GRAPHEMES || queue.length > MAX_QUEUE_GRAPHEMES || queuedBytes > MAX_QUEUE_BYTES)
			) {
				release(queue[0], MAX_SLICE_GRAPHEMES);
			}
		},
		flush: () => drain(false),
		reset() {
			generation = null;
			drain(true);
		},
	};
}
