// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Context } from "hono";
import { type SSEStreamingApi, streamSSE } from "hono/streaming";
import { type Event, EventCursor } from "../../contracts/events.js";
import type { EncodedEvent, EventHub } from "../services/event-hub.js";
import { MAX_RING_BYTES } from "../services/event-hub.js";
import { AppProblem } from "../services/problem.js";
import { parse } from "./validate.js";

const MAX_OBSERVE_QUEUED_BYTES = 2 * 1024 * 1024;

function createSseWriter(stream: SSEStreamingApi, maxQueuedBytes: number, onStop: () => void) {
	let queuedBytes = 0;
	let pending = Promise.resolve();
	let stopped = false;
	const stop = () => {
		if (stopped) return;
		stopped = true;
		onStop();
	};
	stream.onAbort(stop);
	const heartbeat = setInterval(() => {
		if (queuedBytes === 0 && !stopped) {
			pending = pending
				.then(async () => {
					await stream.write(": heartbeat\n\n");
				})
				.catch(stop);
		}
	}, 15_000);
	return {
		isStopped: () => stopped,
		stop,
		write(frame: { id?: string; event: string; data: string }, bytes: number): void {
			if (stopped) return;
			queuedBytes += bytes;
			if (queuedBytes > maxQueuedBytes) {
				stop();
				stream.abort();
				return;
			}
			pending = pending
				.then(async () => {
					if (!stopped) await stream.writeSSE(frame);
					queuedBytes -= bytes;
				})
				.catch(stop);
		},
		async finish(): Promise<void> {
			clearInterval(heartbeat);
			await pending.catch(() => undefined);
		},
	};
}

/**
 * Viewer-scoped SSE stream for a read-only live attach observer.
 * Writes only to this single HTTP stream (never to the global EventHub), bounds queued bytes,
 * and aborts the upstream ACP watch immediately when the viewer disconnects.
 */
export function observeStream(
	context: Context,
	run: (send: (event: string, data: unknown) => void, signal: AbortSignal) => Promise<void>,
	present?: (end: () => void) => () => void,
) {
	return streamSSE(context, async (stream) => {
		const abort = new AbortController();
		const writer = createSseWriter(stream, MAX_OBSERVE_QUEUED_BYTES, () => {
			abort.abort();
			stream.abort();
		});
		const release = present?.(writer.stop);
		context.req.raw.signal.addEventListener("abort", writer.stop, { once: true });
		const enqueue = (event: string, data: unknown): void => {
			const encoded = JSON.stringify(data);
			writer.write({ event, data: encoded }, Buffer.byteLength(encoded, "utf8"));
		};
		try {
			await run(enqueue, abort.signal);
		} catch (error) {
			if (!writer.isStopped() && !abort.signal.aborted) {
				const problem = error instanceof AppProblem ? error.problem : null;
				enqueue("attach.unavailable", {
					code: problem?.code ?? "unavailable",
					message: problem?.detail ?? "Live observation is unavailable for this session.",
				});
			}
		} finally {
			context.req.raw.signal.removeEventListener("abort", writer.stop);
			release?.();
			await writer.finish();
		}
	});
}

/**
 * `present` marks the client present while the stream is open and returns the call that ends it; the
 * server calls the `end` it is given to close the stream itself.
 */
export function events(context: Context, hub: EventHub, after?: string, present?: (end: () => void) => () => void) {
	const cursor = context.req.header("Last-Event-ID") ?? after;
	if (cursor !== undefined) parse(EventCursor, cursor);
	return streamSSE(context, async (stream) => {
		let finish: () => void = () => {};
		const done = new Promise<void>((resolve) => {
			finish = resolve;
		});
		// A retained replay can be the full 8 MiB ring before the first async
		// write drains. Reserve that burst plus 512 KiB for concurrent live work.
		const writer = createSseWriter(stream, MAX_RING_BYTES + 512 * 1024, () => finish());
		const release = present?.(writer.stop);
		const unsubscribe = hub.connect(cursor, (event: Event, encoded: EncodedEvent) => {
			writer.write({ id: `${event.epoch}:${event.seq}`, event: event.type, data: encoded.data }, encoded.bytes);
		});
		try {
			await done;
		} finally {
			await writer.finish();
			unsubscribe();
			release?.();
		}
	});
}
