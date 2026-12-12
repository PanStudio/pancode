// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The mid-stream silence bound for model calls that no stall watchdog owns.
 *
 * A main turn's watchdog (session-control/turn-runtime/watchdog.ts) and a compaction summary's (CLI-P9) already end a
 * stream that stops talking. Native worker rounds had only boundWorkerResponse's whole-response limit
 * (safety.limits.workerResponseTimeoutMs, 600 s by default), and side calls had nothing: a provider stream that went
 * quiet after its first token held a worker until that limit sealed it, and a side call forever. A caller opts in with
 * `streamIdle`, whose window is `chat.retry.streamStallMs` (180 s by default), the same setting with the same meaning;
 * absent or zero waits forever. A worker now fails that silence at the stall window as a retryable stall.
 *
 * Side rounds also bound the wait for a first generation delta (#23). Once it arrives every later event or raw
 * provider event pushes the idle deadline out. When it passes, the inner call is
 * aborted and this stream settles itself with the watchdog's own words, so a transport that ignores the abort cannot
 * hang the caller and the retry ladders read it as the transient timeout it is.
 */

import { performance } from "node:perf_hooks";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	Model,
	StreamOptions,
} from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { hasAssistantGenerationDelta } from "./generation-delta.js";
import { zeroUsage } from "./types.js";

/** The reason a stalled stream's message carries, read by the call journal as `stall_mid_stream`. */
const STREAM_STALL_ABORT_REASON = "stream_stall";

export interface StreamIdleBound {
	/** Only for rounds without a first-token watchdog; zero disables that phase. */
	firstTokenMs?: number;
	/** Silence allowed between stream events once output has begun; zero or less disables the bound. */
	ms: number;
	/** The connection named in the stall message, as the main turn's watchdog names it. */
	connectionId: string;
}

/** A PanCode-only stream option; it is removed before the options reach Pi. */
export interface StreamIdleOption {
	streamIdle?: StreamIdleBound;
}

export interface StreamIdleClock {
	now(): number;
	setTimeout(callback: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
}

const systemClock: StreamIdleClock = {
	now: () => performance.now(),
	setTimeout: (callback, ms) => {
		const handle = setTimeout(callback, ms);
		// The in-flight request holds the event loop open; this timer must not on its own.
		handle.unref?.();
		return handle;
	},
	clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Prefix shared by every PanCode stream-stall timeout message. */
const STREAM_STALL_MESSAGE_PREFIX = "stream stalled:";

/** The words every PanCode stall stop uses for a stream that went quiet, so one retry rule reads them all. */
export function streamStallMessage(connectionId: string, idleMs: number, awaitingFirstToken: boolean): string {
	const seconds = Math.round(idleMs / 1000);
	return `${STREAM_STALL_MESSAGE_PREFIX} no ${awaitingFirstToken ? "first token" : "output"} from ${connectionId} for ${seconds}s, aborting (stream timeout)`;
}

/** True when `errorMessage` came from PanCode's stream-stall watchdog rather than a provider error. */
export function isStreamStallMessage(errorMessage: string | null | undefined): boolean {
	return typeof errorMessage === "string" && errorMessage.startsWith(STREAM_STALL_MESSAGE_PREFIX);
}

/**
 * True when a raw provider stream event proves new response bytes arrived on the wire (Copilot's
 * `assistant.streaming_delta` with a positive byte count, forwarded only on strictly growing counts).
 */
export function isStreamProgressEvent(event: unknown): boolean {
	if (typeof event !== "object" || event === null) return false;
	const record = event as { type?: unknown; data?: unknown };
	if (record.type !== "assistant.streaming_delta" || typeof record.data !== "object" || record.data === null) {
		return false;
	}
	const bytes = (record.data as { totalResponseSizeBytes?: unknown }).totalResponseSizeBytes;
	return typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0;
}

/** Run `invoke` under the caller's idle bound, if it asked for one; the bound option never reaches the provider. */
export function boundStreamIdle<T extends StreamOptions>(
	model: Model<Api>,
	options: (T & StreamIdleOption) | undefined,
	invoke: (options: T | undefined) => AssistantMessageEventStream,
	clock: StreamIdleClock = systemClock,
): AssistantMessageEventStream {
	if (options === undefined || !("streamIdle" in options)) return invoke(options);
	const { streamIdle: bound, ...rest } = options;
	const inner = rest as unknown as T;
	if (bound === undefined || (!(bound.ms > 0) && bound.firstTokenMs === undefined)) return invoke(inner);

	const output = createAssistantMessageEventStream();
	const controller = new AbortController();
	const signal = inner.signal ? AbortSignal.any([inner.signal, controller.signal]) : controller.signal;
	let lastPartial: AssistantMessage | undefined;
	let lastEventAt = clock.now();
	let awaitingFirst = true;
	let settled = false;
	let timer: unknown = null;

	const basis = (): Omit<AssistantMessage, "stopReason"> =>
		lastPartial
			? structuredClone(lastPartial)
			: {
					role: "assistant",
					content: [],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: zeroUsage(),
					timestamp: Date.now(),
				};
	const clear = (): void => {
		if (timer !== null) clock.clearTimeout(timer);
		timer = null;
	};
	const stop = (reason: "aborted" | "error", errorMessage: string): void => {
		if (settled) return;
		settled = true;
		clear();
		inner.signal?.removeEventListener("abort", cancel);
		const message = {
			...basis(),
			stopReason: reason,
			errorMessage,
			...(reason === "error"
				? { pancodeAbortReason: awaitingFirst ? "stream_stall_first_token" : STREAM_STALL_ABORT_REASON }
				: {}),
		};
		output.push({ type: "error", reason, error: message });
		output.end(message);
		controller.abort(new Error(errorMessage));
	};
	const cancel = () => stop("aborted", "Request canceled");
	const schedule = (delayMs: number): void => {
		timer = clock.setTimeout(
			() => {
				timer = null;
				if (settled) return;
				const idleMs = clock.now() - lastEventAt;
				const limit = awaitingFirst ? (bound.firstTokenMs ?? 0) : bound.ms;
				if (idleMs < limit) schedule(limit - idleMs);
				else stop("error", streamStallMessage(bound.connectionId, idleMs, awaitingFirst));
			},
			Math.max(1, delayMs),
		);
	};
	const touch = (event?: AssistantMessageEvent): void => {
		if (awaitingFirst) {
			if (!event || !hasAssistantGenerationDelta(event)) return;
			awaitingFirst = false;
			clear();
			if (bound.ms > 0) schedule(bound.ms);
		}
		lastEventAt = clock.now();
	};

	void (async () => {
		try {
			if (bound.firstTokenMs !== undefined) {
				if (inner.signal?.aborted) return cancel();
				inner.signal?.addEventListener("abort", cancel, { once: true });
				if (bound.firstTokenMs > 0) schedule(bound.firstTokenMs);
			}
			const source = invoke({
				...inner,
				signal,
				onProviderStreamEvent: async (data, eventModel) => {
					if (!settled) touch();
					await inner.onProviderStreamEvent?.(data, eventModel);
				},
			} as T);
			for await (const event of source) {
				if (settled) return;
				touch(event);
				if ("partial" in event) lastPartial = event.partial;
				output.push(event);
				if (event.type === "done" || event.type === "error") return;
			}
			if (settled) return;
			const result = await source.result();
			if (!settled) output.end(result);
		} catch (cause) {
			if (settled) return;
			const message: AssistantMessage = {
				...basis(),
				stopReason: signal.aborted ? "aborted" : "error",
				errorMessage: cause instanceof Error ? cause.message : String(cause),
			};
			output.push({ type: "error", reason: message.stopReason as "aborted" | "error", error: message });
			output.end(message);
		} finally {
			settled = true;
			inner.signal?.removeEventListener("abort", cancel);
			clear();
		}
	})();
	return output;
}
