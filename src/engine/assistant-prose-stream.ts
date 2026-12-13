// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Api, AssistantMessage, AssistantMessageEvent, Model } from "@earendil-works/pi-ai";
import { createAssistantProseFilter, sanitizeAssistantProse } from "../core/assistant-prose.js";
import { readDiffusionFrame } from "./apis/diffusion-frames.js";
import type { RelayStage } from "./stream-relay.js";
import { zeroUsage } from "./types.js";

/** All provider families share this authored-text policy, outside wire parsing. */
export function proseStage(model: Model<Api>): RelayStage {
	const filters = new Map<number, ReturnType<typeof createAssistantProseFilter>>();
	const text = new Map<number, string>();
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
	// Settled messages always sanitize `block.text` whole so mid-block interleave flushes and rewritten
	// `text_end` payloads settle byte-identical to one-shot `sanitizeAssistantProse`, memoized per block
	// so `done` and a terminal `result()` sanitize each block at most once.
	const final = (message: AssistantMessage): AssistantMessage => ({
		...message,
		content: message.content.map((block) => {
			if (block.type !== "text") return block;
			const cached = fallbackSanitized.get(block);
			if (cached?.raw === block.text) return { ...block, text: cached.sanitized };
			const sanitized = sanitizeAssistantProse(block.text);
			fallbackSanitized.set(block, { raw: block.text, sanitized });
			return { ...block, text: sanitized };
		}),
	});

	return {
		name: "prose",
		event(event) {
			if ("partial" in event) lastPartial = event.partial;
			// Some adapters keep a text block open while a tool call or reasoning
			// starts and close it only at the end of the message. The grapheme the
			// filter holds then landed after the tool rows as a stray bubble
			// ("project firs", tool rows, "t."), so it is released first.
			if (event.type === "toolcall_start" || event.type === "thinking_start") {
				if (filters.size === 0) return { ...event, partial: partial(event.partial) };
				const out: AssistantMessageEvent[] = [];
				for (const [index, filter] of filters) {
					const tail = filter.flush();
					if (!tail) continue;
					text.set(index, (text.get(index) ?? "") + tail);
					out.push({ type: "text_delta", contentIndex: index, delta: tail, partial: partial(event.partial) });
				}
				out.push({ ...event, partial: partial(event.partial) });
				return out;
			}
			if (event.type === "text_start") {
				filters.set(event.contentIndex, createAssistantProseFilter());
				text.set(event.contentIndex, "");
				bindTextBlock(event.partial, event.contentIndex);
				return { ...event, partial: partial(event.partial) };
			}
			if (event.type === "text_delta") {
				bindTextBlock(event.partial, event.contentIndex);
				const frame = readDiffusionFrame(event);
				if (frame) {
					const projected = sanitizeAssistantProse(frame.text);
					text.set(event.contentIndex, projected);
					filters.delete(event.contentIndex);
					const projectedEvent = {
						...event,
						partial: partial(event.partial),
						diffusionFrame: { ...frame, text: projected },
					};
					return projectedEvent;
				}
				const filter = filters.get(event.contentIndex) ?? createAssistantProseFilter();
				filters.set(event.contentIndex, filter);
				const delta = filter.push(event.delta);
				text.set(event.contentIndex, (text.get(event.contentIndex) ?? "") + delta);
				return delta ? { ...event, delta, partial: partial(event.partial) } : null;
			}
			if (event.type === "text_end") {
				bindTextBlock(event.partial, event.contentIndex);
				const tail = filters.get(event.contentIndex)?.flush() ?? "";
				const content = text.has(event.contentIndex)
					? (text.get(event.contentIndex) ?? "") + tail
					: sanitizeAssistantProse(event.content);
				text.set(event.contentIndex, content);
				filters.delete(event.contentIndex);
				const projected = partial(event.partial);
				const endEvent: AssistantMessageEvent = { ...event, content, partial: projected };
				return tail
					? [{ type: "text_delta", contentIndex: event.contentIndex, delta: tail, partial: projected }, endEvent]
					: endEvent;
			}
			if (event.type === "done" || event.type === "error") {
				const message = final(event.type === "done" ? event.message : event.error);
				const out: AssistantMessageEvent[] = [];
				// Some adapters terminate without text_end, including aborted streams.
				for (const [index, filter] of filters) {
					const tail = filter.flush();
					if (tail) out.push({ type: "text_delta", contentIndex: index, delta: tail, partial: message });
				}
				filters.clear();
				out.push(event.type === "done" ? { ...event, message } : { ...event, error: message });
				return out;
			}
			return "partial" in event ? { ...event, partial: partial(event.partial) } : event;
		},
		terminal(message, via) {
			return via === "result" ? final(message) : undefined;
		},
		thrown(base, phase) {
			if (phase === "open") return false;
			return {
				...(lastPartial
					? final(lastPartial)
					: {
							role: "assistant" as const,
							content: [],
							api: model.api,
							provider: model.provider,
							model: model.id,
							usage: zeroUsage(),
							timestamp: Date.now(),
						}),
				stopReason: base.stopReason,
				...(base.errorMessage !== undefined ? { errorMessage: base.errorMessage } : {}),
			};
		},
	};
}
