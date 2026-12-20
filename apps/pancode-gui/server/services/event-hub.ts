// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import type { Event, EventInput } from "../../contracts/events.js";

export interface SseFrame {
	readonly id: string;
	readonly event: string;
	readonly data: string;
}

export interface EncodedEvent {
	readonly data: string;
	readonly bytes: number;
	readonly frame: SseFrame;
}

type RingEntry = EncodedEvent & { event: Event };

const MAX_RING_ENTRIES = 4096;
export const MAX_RING_BYTES = 8 * 1024 * 1024;

export class EventHub {
	readonly epoch = randomUUID();
	seq = 0;
	private readonly ring = new Map<number, RingEntry>();
	private bytes = 0;
	private listeners = new Set<(event: Event, encoded: EncodedEvent) => void>();
	get size() {
		return this.ring.size;
	}
	get byteSize() {
		return this.bytes;
	}
	publish(input: EventInput): Event {
		const event = {
			...input,
			v: 1 as const,
			epoch: this.epoch,
			seq: this.seq + 1,
			at: new Date().toISOString(),
		} as Event;
		const data = JSON.stringify(event);
		const bytes = Buffer.byteLength(data);
		const frame: SseFrame = { id: `${event.epoch}:${event.seq}`, event: event.type, data };
		const entry: RingEntry = { event, data, bytes, frame };
		this.seq = event.seq;
		this.ring.set(event.seq, entry);
		this.bytes += bytes;
		while (this.size > MAX_RING_ENTRIES || this.bytes > MAX_RING_BYTES) {
			const oldest = this.ring.get(this.seq - this.size + 1);
			if (!oldest) break;
			this.ring.delete(oldest.event.seq);
			this.bytes -= oldest.bytes;
		}
		for (const listener of this.listeners) listener(event, entry);
		return event;
	}
	connect(cursor: string | undefined, receive: (event: Event, encoded: EncodedEvent) => void): () => void {
		const [epoch, sequence] = cursor?.split(":") ?? [];
		const seq = Number(sequence);
		const floor = this.seq - this.size;
		// Subscribe and replay in one synchronous step; no event can fall between them.
		this.listeners.add(receive);
		if (cursor && epoch !== this.epoch) this.emitControl(receive, this.seq, "epoch");
		else if (cursor && (!Number.isSafeInteger(seq) || seq > this.seq || seq < 0))
			this.emitControl(receive, this.seq, "evicted");
		else if (cursor) {
			// A snapshot cannot recreate transient events such as app.launch. The resync id must resume
			// before the retained suffix even if the transport breaks immediately after this frame.
			if (seq < floor) this.emitControl(receive, floor, "evicted");
			for (let next = Math.max(seq, floor) + 1; next <= this.seq; next++) {
				const entry = this.ring.get(next);
				if (entry) receive(entry.event, entry);
			}
		}
		this.emitControl(receive, this.seq);
		return () => this.listeners.delete(receive);
	}
	private emitControl(
		receive: (event: Event, encoded: EncodedEvent) => void,
		seq: number,
		reason?: "epoch" | "evicted",
	) {
		const cursor = { epoch: this.epoch, seq };
		const base = { v: 1 as const, ...cursor, at: new Date().toISOString() };
		const event: Event = reason
			? { ...base, type: "resync", payload: { ...cursor, reason } }
			: { ...base, type: "hello", payload: cursor };
		const data = JSON.stringify(event);
		const frame: SseFrame = { id: `${event.epoch}:${event.seq}`, event: event.type, data };
		receive(event, { data, bytes: Buffer.byteLength(data), frame });
	}
}
