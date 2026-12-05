// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
	type Model,
} from "@earendil-works/pi-ai";
import { createAssistantProseFilter, sanitizeAssistantProse } from "../core/assistant-prose.js";
import { readDiffusionFrame } from "./apis/diffusion-frames.js";
import { zeroUsage } from "./types.js";

const projectedStreams = new WeakSet<AssistantMessageEventStream>();

/** All provider families share this authored-text policy, outside wire parsing. */
export function filterAssistantProseStream(
	source: AssistantMessageEventStream,
	model: Model<Api>,
): AssistantMessageEventStream {
	if (projectedStreams.has(source)) return source;
	const output = createAssistantMessageEventStream();
	projectedStreams.add(output);
	const filters = new Map<number, ReturnType<typeof createAssistantProseFilter>>();
	const text = new Map<number, string>();
	const rawText = new Map<number, string>();
	// Upstream wrappers such as `stripNeverReasoningFromStream` filter thinking blocks out of `partial.content`
	// without renumbering `event.contentIndex`, so array indices can shift below `event.contentIndex`. Bind each
	// streamed text block object to its `contentIndex` so `partial()` stays O(1) instead of re-sanitizing the
	// entire accumulated reply on every delta.
	const blockContentIndex = new WeakMap<object, number>();
	const shiftedSlot = new Map<number, number>();
	const fallbackSanitized = new WeakMap<object, { raw: string; sanitized: string }>();
	let lastPartial: AssistantMessage | undefined;

	const bindTextBlock = (message: AssistantMessage, contentIndex: number): void => {
		const direct = message.content[contentIndex];
		if (direct?.type === "text") {
			blockContentIndex.set(direct, contentIndex);
			return;
		}
		const knownSlot = shiftedSlot.get(contentIndex);
		if (knownSlot !== undefined) {
			const candidate = message.content[knownSlot];
			if (candidate?.type === "text") {
				blockContentIndex.set(candidate, contentIndex);
				return;
			}
		}
		for (let i = message.content.length - 1; i >= 0; i -= 1) {
			const candidate = message.content[i];
			if (candidate?.type !== "text") continue;
			const existing = blockContentIndex.get(candidate);
			if (existing === undefined || existing === contentIndex) {
				blockContentIndex.set(candidate, contentIndex);
				shiftedSlot.set(contentIndex, i);
				return;
			}
		}
	};

	const sanitizedBlockText = (block: { text: string }, index: number): string => {
		const mapped = blockContentIndex.get(block);
		if (mapped !== undefined) {
			const incremental = text.get(mapped);
			if (incremental !== undefined) return incremental;
		}
		if (mapped === undefined && shiftedSlot.size === 0) {
			const incremental = text.get(index);
			if (incremental !== undefined) return incremental;
		}
		const cached = fallbackSanitized.get(block);
		if (cached?.raw === block.text) return cached.sanitized;
		const sanitized = sanitizeAssistantProse(block.text);
		fallbackSanitized.set(block, { raw: block.text, sanitized });
		return sanitized;
	};

	const partial = (message: AssistantMessage): AssistantMessage => ({
		...message,
		// Tool arguments and signed thinking blocks are never rewritten.
		content: message.content.map((block, index) =>
			block.type === "text" ? { ...block, text: sanitizedBlockText(block, index) } : block,
		),
	});
	const final = (message: AssistantMessage): AssistantMessage => ({
		...message,
		content: message.content.map((block, index) => {
			if (block.type !== "text") return block;
			const mapped = blockContentIndex.get(block) ?? index;
			const incremental = text.get(mapped);
			if (incremental !== undefined && !filters.has(mapped) && rawText.get(mapped) === block.text) {
				return { ...block, text: incremental };
			}
			const cached = fallbackSanitized.get(block);
			if (cached?.raw === block.text) return { ...block, text: cached.sanitized };
			const sanitized = sanitizeAssistantProse(block.text);
			fallbackSanitized.set(block, { raw: block.text, sanitized });
			return { ...block, text: sanitized };
		}),
	});
	void (async () => {
		try {
			for await (const event of source) {
				if ("partial" in event) lastPartial = event.partial;
				// Some adapters keep a text block open while a tool call or reasoning
				// starts and close it only at the end of the message. The grapheme the
				// filter holds then landed after the tool rows as a stray bubble
				// ("project firs", tool rows, "t."), so it is released first.
				if ((event.type === "toolcall_start" || event.type === "thinking_start") && filters.size > 0) {
					for (const [index, filter] of filters) {
						const tail = filter.flush();
						if (!tail) continue;
						text.set(index, (text.get(index) ?? "") + tail);
						output.push({ type: "text_delta", contentIndex: index, delta: tail, partial: partial(event.partial) });
					}
				}
				if (event.type === "text_start") {
					filters.set(event.contentIndex, createAssistantProseFilter());
					text.set(event.contentIndex, "");
					rawText.set(event.contentIndex, "");
					bindTextBlock(event.partial, event.contentIndex);
				}
				if (event.type === "text_delta") {
					bindTextBlock(event.partial, event.contentIndex);
					const frame = readDiffusionFrame(event);
					if (frame) {
						const projected = sanitizeAssistantProse(frame.text);
						text.set(event.contentIndex, projected);
						rawText.set(event.contentIndex, frame.text);
						filters.delete(event.contentIndex);
						const projectedEvent = {
							...event,
							partial: partial(event.partial),
							diffusionFrame: { ...frame, text: projected },
						};
						output.push(projectedEvent);
						continue;
					}
					const filter = filters.get(event.contentIndex) ?? createAssistantProseFilter();
					filters.set(event.contentIndex, filter);
					rawText.set(event.contentIndex, (rawText.get(event.contentIndex) ?? "") + event.delta);
					const delta = filter.push(event.delta);
					text.set(event.contentIndex, (text.get(event.contentIndex) ?? "") + delta);
					if (delta) output.push({ ...event, delta, partial: partial(event.partial) });
					continue;
				}
				if (event.type === "text_end") {
					bindTextBlock(event.partial, event.contentIndex);
					const tail = filters.get(event.contentIndex)?.flush() ?? "";
					const content = text.has(event.contentIndex)
						? (text.get(event.contentIndex) ?? "") + tail
						: sanitizeAssistantProse(event.content);
					text.set(event.contentIndex, content);
					rawText.set(event.contentIndex, event.content);
					filters.delete(event.contentIndex);
					const projected = partial(event.partial);
					if (tail) output.push({ type: "text_delta", contentIndex: event.contentIndex, delta: tail, partial: projected });
					output.push({ ...event, content, partial: projected });
					continue;
				}
				if (event.type === "done" || event.type === "error") {
					// Flush any text blocks terminated without text_end before finalizing so `final()` can reuse them.
					const flushedDeltas: Array<{ index: number; tail: string }> = [];
					for (const [index, filter] of filters) {
						const tail = filter.flush();
						if (tail) {
							text.set(index, (text.get(index) ?? "") + tail);
							flushedDeltas.push({ index, tail });
						}
					}
					filters.clear();
					const message = final(event.type === "done" ? event.message : event.error);
					for (const { index, tail } of flushedDeltas) {
						output.push({ type: "text_delta", contentIndex: index, delta: tail, partial: message });
					}
					if (event.type === "done") output.push({ ...event, message });
					else output.push({ ...event, error: message });
				} else if ("partial" in event) output.push({ ...event, partial: partial(event.partial) });
				else output.push(event);
			}
			output.end(final(await source.result()));
		} catch (cause) {
			emitStreamCatchError(output, model, cause, lastPartial, final);
		}
	})();
	return output;
}

export function emitStreamCatchError(
	output: AssistantMessageEventStream,
	model: Model<Api>,
	cause: unknown,
	lastPartial?: AssistantMessage,
	project?: (message: AssistantMessage) => AssistantMessage,
): void {
	const reason = cause instanceof Error && cause.name === "AbortError" ? "aborted" : "error";
	const message: AssistantMessage = {
		...((project ? (lastPartial ? project(lastPartial) : undefined) : lastPartial) ?? {
			role: "assistant" as const,
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: zeroUsage(),
			timestamp: Date.now(),
		}),
		stopReason: reason,
		errorMessage: cause instanceof Error ? cause.message : String(cause),
	};
	output.push({ type: "error", reason, error: message });
	output.end(message);
}
