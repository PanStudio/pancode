// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import { type Event, EventCursor } from "../../contracts/events.js";
import type { EncodedEvent, EventHub } from "../services/event-hub.js";
import { MAX_RING_BYTES } from "../services/event-hub.js";
import { AppProblem } from "../services/problem.js";
import { parse } from "./validate.js";

const MAX_OBSERVE_QUEUED_BYTES = 2 * 1024 * 1024;

/**
 * Viewer-scoped SSE stream for a read-only live attach observer.
 * Writes only to this single HTTP stream (never to the global EventHub), bounds queued bytes,
 * and aborts the upstream ACP watch immediately when the viewer disconnects.
 */
export function observeStream(
	context: Context,
	run: (send: (event: string, data: unknown) => void, signal: AbortSignal) => Promise<void>,
) {
	return streamSSE(context, async (stream) => {
		const abort = new AbortController();
		let queuedBytes = 0;
		let pending = Promise.resolve();
		let stopped = false;
		const stop = () => {
			if (stopped) return;
			stopped = true;
			abort.abort();
		};
		stream.onAbort(stop);
		context.req.raw.signal.addEventListener("abort", stop, { once: true });
		const enqueue = (event: string, data: unknown): void => {
			if (stopped) return;
			const encoded = JSON.stringify(data);
			const bytes = Buffer.byteLength(encoded, "utf8");
			queuedBytes += bytes;
			if (queuedBytes > MAX_OBSERVE_QUEUED_BYTES) {
				stop();
				stream.abort();
				return;
			}
			pending = pending
				.then(async () => {
					if (!stopped) await stream.writeSSE({ event, data: encoded });
					queuedBytes -= bytes;
				})
				.catch(stop);
		};
		const heartbeat = setInterval(() => {
			if (queuedBytes === 0 && !stopped) {
				pending = pending
					.then(async () => {
						await stream.write(": heartbeat\n\n");
					})
					.catch(stop);
			}
		}, 15_000);
		try {
			await run(enqueue, abort.signal);
		} catch (error) {
			if (!stopped && !abort.signal.aborted) {
				const problem = error instanceof AppProblem ? error.problem : null;
				enqueue("attach.unavailable", {
					code: problem?.code ?? "unavailable",
					message: problem?.detail ?? "Live observation is unavailable for this session.",
				});
			}
		} finally {
			clearInterval(heartbeat);
			context.req.raw.signal.removeEventListener("abort", stop);
			await pending.catch(() => undefined);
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
		let queuedBytes = 0;
		let pending = Promise.resolve();
		let finish: () => void = () => {};
		const done = new Promise<void>((resolve) => {
			finish = resolve;
		});
		let stopped = false;
		const stop = () => {
			stopped = true;
			finish();
		};
		stream.onAbort(stop);
		const release = present?.(stop);
		const receive = (event: Event, encoded: EncodedEvent) => {
			if (stopped) return;
			const { data, bytes } = encoded;
			queuedBytes += bytes;
			// A retained replay can be the full 8 MiB ring before the first async
			// write drains. Reserve that burst plus 512 KiB for concurrent live work.
			if (queuedBytes > MAX_RING_BYTES + 512 * 1024) {
				stop();
				stream.abort();
				return;
			}
			pending = pending
				.then(async () => {
					if (!stopped) await stream.writeSSE({ id: `${event.epoch}:${event.seq}`, event: event.type, data });
					queuedBytes -= bytes;
				})
				.catch(stop);
		};
		const unsubscribe = hub.connect(cursor, receive);
		const heartbeat = setInterval(() => {
			if (queuedBytes === 0 && !stopped)
				pending = pending
					.then(async () => {
						await stream.write(": heartbeat\n\n");
					})
					.catch(stop);
		}, 15_000);
		try {
			await done;
		} finally {
			clearInterval(heartbeat);
			unsubscribe();
			release?.();
		}
	});
}
