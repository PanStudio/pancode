// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import type { Event, EventInput } from "../../contracts/events.js";

export interface EncodedEvent {
	readonly data: string;
	readonly bytes: number;
}

type RingEntry = { event: Event; data: string; bytes: number };

const MAX_RING_ENTRIES = 4096;
const MAX_RING_BYTES = 8 * 1024 * 1024;
const COMPACT_HEAD = 2048;

export class EventHub {
	readonly epoch = randomUUID();
	seq = 0;
	private ring: RingEntry[] = [];
	private head = 0;
	private bytes = 0;
	private listeners = new Set<(event: Event, encoded: EncodedEvent) => void>();
	get size() {
		return this.ring.length - this.head;
	}
	get byteSize() {
		return this.bytes;
	}
	publish(input: EventInput): Event {
		const event = { ...input, v: 1 as const, epoch: this.epoch, seq: ++this.seq, at: new Date().toISOString() } as Event;
		const data = JSON.stringify(event);
		const bytes = Buffer.byteLength(data);
		const entry: RingEntry = { event, data, bytes };
		this.ring.push(entry);
		this.bytes += bytes;
		while (this.size > MAX_RING_ENTRIES || this.bytes > MAX_RING_BYTES) {
			const oldest = this.ring[this.head];
			if (!oldest) break;
			this.head += 1;
			this.bytes -= oldest.bytes;
		}
		if (this.head === this.ring.length) {
			this.ring = [];
			this.head = 0;
		} else if (this.head >= COMPACT_HEAD) {
			this.ring = this.ring.slice(this.head);
			this.head = 0;
		}
		for (const listener of this.listeners) listener(event, entry);
		return event;
	}
	connect(cursor: string | undefined, receive: (event: Event, encoded: EncodedEvent) => void): () => void {
		const [epoch, sequence] = cursor?.split(":") ?? [];
		const seq = Number(sequence);
		const oldestSeq = this.ring[this.head]?.event.seq ?? this.seq + 1;
		const reason =
			cursor && epoch !== this.epoch
				? "epoch"
				: cursor && (!Number.isSafeInteger(seq) || seq > this.seq || seq < oldestSeq - 1)
					? "evicted"
					: undefined;
		// Subscribe and replay in one synchronous step; no event can fall between them.
		this.listeners.add(receive);
		if (reason) this.emitControl(receive, "resync", reason);
		else if (cursor) {
			for (let index = this.head; index < this.ring.length; index += 1) {
				const entry = this.ring[index];
				if (entry && entry.event.seq > seq) receive(entry.event, entry);
			}
		}
		this.emitControl(receive, "hello");
		return () => this.listeners.delete(receive);
	}
	private emitControl(
		receive: (event: Event, encoded: EncodedEvent) => void,
		type: "hello" | "resync",
		reason: "epoch" | "evicted" = "epoch",
	) {
		const event = this.control(type, reason);
		const data = JSON.stringify(event);
		receive(event, { data, bytes: Buffer.byteLength(data) });
	}
	private control(type: "hello" | "resync", reason: "epoch" | "evicted" = "epoch"): Event {
		const base = { v: 1 as const, epoch: this.epoch, seq: this.seq, at: new Date().toISOString() };
		return type === "hello"
			? { ...base, type, payload: { epoch: this.epoch, seq: this.seq } }
			: { ...base, type, payload: { epoch: this.epoch, seq: this.seq, reason } };
	}
}
