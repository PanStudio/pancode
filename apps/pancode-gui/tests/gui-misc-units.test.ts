// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { FrameClock } from "../client/api/frame-buffer.js";
import { FrameEventBuffer } from "../client/api/frame-buffer.js";
import type { Event } from "../contracts/events.js";

describe("frame buffer", () => {
	/** Manual clocks keep the paint cadence deterministic without a browser. */
	class ManualClock implements FrameClock {
		#next = 1;
		readonly callbacks = new Map<number, () => void>();
		readonly canceled: number[] = [];
		request(callback: () => void) {
			const handle = this.#next++;
			this.callbacks.set(handle, callback);
			return handle;
		}
		cancel(handle: number) {
			this.canceled.push(handle);
			this.callbacks.delete(handle);
		}
		paint() {
			const callbacks = [...this.callbacks.values()];
			this.callbacks.clear();
			for (const callback of callbacks) callback();
		}
	}

	const base = { v: 1 as const, epoch: "e1", at: "2026-01-01T00:00:00.000Z" };
	const text = (seq: number, value: string): Event => ({
		...base,
		seq,
		type: "turn.text",
		payload: { resource: "s1", revision: seq, turnId: "t1", text: value, origin: "live" },
	});
	const tool = (seq: number): Event => ({
		...base,
		seq,
		type: "turn.tool",
		payload: {
			resource: "s1",
			revision: seq,
			item: {
				id: "tool-1",
				turnId: "t1",
				sequence: seq,
				kind: "tool",
				text: "Read note",
				status: "in_progress",
				origin: "live",
			},
		},
	});
	const sequences = (deliveries: (readonly Event[])[]) => deliveries.map((batch) => batch.map((event) => event.seq));

	test("a control event immediately flushes preceding stream deltas in one ordered delivery", () => {
		const clock = new ManualClock();
		const deliveries: (readonly Event[])[] = [];
		const buffer = new FrameEventBuffer((events) => deliveries.push(events), { paint: clock, isHidden: () => false });
		buffer.push(text(1, "before tool"));
		buffer.push(tool(2));
		assert.deepEqual(sequences(deliveries), [[1, 2]]);
		assert.equal(clock.callbacks.size, 0);
		assert.equal(clock.canceled.length, 1);
	});
});
