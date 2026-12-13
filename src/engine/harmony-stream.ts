// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Harmony recovery for the OpenAI-compatible stream of a gpt-oss model (#435).
 *
 * pi parses `content`, the reasoning fields and `tool_calls` into blocks. A
 * server without Harmony parsers leaves the analysis channel and the tool call
 * inside `content`, so this stage runs `HarmonyResponseParser` over pi's text
 * blocks and projects the result into its own message: the final channel stays
 * text, analysis becomes thinking blocks with live `thinking_*` events, and a
 * `to=functions.<name>` body becomes a synthesized tool call once the text
 * block ends and no structured `tool_calls` arrived. Structured calls win; a
 * recovered duplicate, a provider-artifact name and an unparsable incomplete
 * call are dropped into thinking and recorded on `message.harmonyRecovery`.
 *
 * The projection never shares pi's block array: pi finalizes every block it
 * owns at stream end, and a foreign toolCall block there would have its
 * arguments re-parsed from an absent scratch buffer. Each forwarded event
 * carries a partial whose content is the projection, which is what
 * the engine loop stores for the message in flight.
 */

import { randomUUID } from "node:crypto";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	StopReason,
	ThinkingContent,
	ToolCall,
	Usage,
} from "@earendil-works/pi-ai";
import type { HarmonyRecoveryObservation } from "./harmony-failure.js";
import type { HarmonySegment } from "./harmony-response.js";
import { HarmonyResponseParser, normalizeHarmonyToolName } from "./harmony-response.js";
import type { RelayStage } from "./stream-relay.js";

declare module "@earendil-works/pi-ai" {
	interface AssistantMessage {
		/** What the Harmony recovery layer saw and changed on this response (#435). */
		harmonyRecovery?: HarmonyRecoveryObservation;
	}
}

export interface HarmonyStreamOptions {
	/**
	 * Replay field for thinking recovered from raw markers, from the resolved
	 * runtime capability (`response.recoveredReasoningField`). It applies only
	 * to a response whose reasoning came back inside `content`; a thinking block
	 * the server streamed in a reasoning field keeps pi's own signature.
	 */
	recoveredThinkingSignature: string;
}

export type HarmonyRetryReason = "server-error" | "incomplete";

type ContentBlock = AssistantMessage["content"][number];
type PartialEvent = Extract<AssistantMessageEvent, { partial: AssistantMessage }>;
type ToolSegment = Extract<HarmonySegment, { kind: "tool" }>;

interface TextState {
	parser: HarmonyResponseParser;
	/** pi's text block; adopted into the projection on the first text segment, so thinking precedes it. */
	block: ContentBlock;
	index: number | null;
	text: string;
	openThinking: { block: ThinkingContent; index: number } | null;
	pendingTools: ToolSegment[];
}

type DoneReason = Extract<AssistantMessageEvent, { type: "done" }>["reason"];

/** A projected stop reason is `stop` or `toolUse`; anything else keeps pi's reason. */
export function doneReason(stopReason: StopReason, fallback: DoneReason): DoneReason {
	return stopReason === "stop" || stopReason === "toolUse" ? stopReason : fallback;
}

function emptyObservation(): HarmonyRecoveryObservation {
	return {
		rawMarkers: false,
		recoveredThinking: false,
		recoveredAnalysis: false,
		synthesizedToolCalls: 0,
		structuredToolCalls: 0,
		structuredReasoning: false,
		droppedToolCalls: [],
		notes: [],
	};
}

function hasEvidence(observation: HarmonyRecoveryObservation): boolean {
	return (
		observation.rawMarkers ||
		observation.structuredToolCalls > 0 ||
		observation.structuredReasoning ||
		observation.droppedToolCalls.length > 0 ||
		observation.retry !== undefined
	);
}

type ToolArguments = ToolCall["arguments"];

function parseArguments(argsText: string): ToolArguments | null {
	try {
		const parsed: unknown = JSON.parse(argsText);
		return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as ToolArguments) : null;
	} catch {
		// The caller keeps the raw text so the tool layer can report it.
		return null;
	}
}

export function harmonyStage(options: HarmonyStreamOptions): RelayStage {
	const projected: ContentBlock[] = [];
	/** pi content index to projected index; null when the block was dropped. */
	const indexMap = new Map<number, number | null>();
	const texts = new Map<number, TextState>();
	/** Finished text states whose raw tool segments wait for `done`, when every structured call is known. */
	const finishedTexts: TextState[] = [];
	/**
	 * A structured tool call is classified as soon as its name is known:
	 * at `toolcall_start` in the normal case, so its arguments still stream
	 * live. A gateway may stream the name in a later delta, and pi then
	 * opens the block with an empty name; only such a block has its start
	 * and delta events held until the first event that supplies the name.
	 */
	const heldToolEvents = new Map<number, PartialEvent[]>();
	const artifacts: ToolCall[] = [];
	const observation = emptyObservation();

	const partialOf = (event: PartialEvent): AssistantMessage => ({ ...event.partial, content: projected });
	const adopt = (event: PartialEvent & { contentIndex: number }): number => {
		const existing = indexMap.get(event.contentIndex);
		if (existing !== undefined) return existing ?? -1;
		const block = event.partial.content[event.contentIndex];
		if (block === undefined) return -1;
		projected.push(block);
		const index = projected.length - 1;
		indexMap.set(event.contentIndex, index);
		return index;
	};
	const ensureText = (
		state: TextState,
		piIndex: number,
		partial: AssistantMessage,
		out: AssistantMessageEvent[],
	): number => {
		if (state.index !== null) return state.index;
		projected.push(state.block);
		state.index = projected.length - 1;
		indexMap.set(piIndex, state.index);
		out.push({ type: "text_start", contentIndex: state.index, partial });
		return state.index;
	};
	const closeThinking = (state: TextState, partial: AssistantMessage, out: AssistantMessageEvent[]): void => {
		if (state.openThinking === null) return;
		const { block, index } = state.openThinking;
		state.openThinking = null;
		out.push({ type: "thinking_end", contentIndex: index, content: block.thinking, partial });
	};
	const appendThinking = (
		state: TextState,
		text: string,
		partial: AssistantMessage,
		out: AssistantMessageEvent[],
	): void => {
		if (text.length === 0) return;
		if (state.openThinking === null) {
			const block: ThinkingContent = {
				type: "thinking",
				thinking: "",
				thinkingSignature: options.recoveredThinkingSignature,
			};
			projected.push(block);
			state.openThinking = { block, index: projected.length - 1 };
			out.push({ type: "thinking_start", contentIndex: state.openThinking.index, partial });
		}
		state.openThinking.block.thinking += text;
		out.push({ type: "thinking_delta", contentIndex: state.openThinking.index, delta: text, partial });
	};
	const applySegments = (
		state: TextState,
		segments: HarmonySegment[],
		piIndex: number,
		partial: AssistantMessage,
		out: AssistantMessageEvent[],
	): void => {
		for (const segment of segments) {
			if (segment.kind === "text") {
				closeThinking(state, partial, out);
				const index = ensureText(state, piIndex, partial, out);
				state.text += segment.text;
				if (state.block.type === "text") state.block.text = state.text;
				out.push({ type: "text_delta", contentIndex: index, delta: segment.text, partial });
				continue;
			}
			if (segment.kind === "thinking") {
				observation.recoveredThinking = true;
				if (segment.channel === "analysis") observation.recoveredAnalysis = true;
				if (segment.note !== undefined && !observation.notes.includes(segment.note)) {
					observation.notes.push(segment.note);
				}
				appendThinking(state, segment.text, partial, out);
				continue;
			}
			closeThinking(state, partial, out);
			state.pendingTools.push(segment);
		}
		if (state.parser.markersSeen) observation.rawMarkers = true;
	};
	const materializeTools = (state: TextState, partial: AssistantMessage, out: AssistantMessageEvent[]): void => {
		for (const segment of state.pendingTools) {
			const normalized = normalizeHarmonyToolName(segment.name);
			const args = parseArguments(segment.argsText);
			if ("artifact" in normalized) {
				observation.droppedToolCalls.push({ name: segment.name, reason: "artifact" });
				observation.notes.push(normalized.artifact);
				appendThinking(state, segment.argsText, partial, out);
				continue;
			}
			if (observation.structuredToolCalls > 0) {
				observation.droppedToolCalls.push({ name: normalized.name, reason: "duplicate" });
				continue;
			}
			if (segment.incomplete && args === null) {
				observation.droppedToolCalls.push({ name: normalized.name, reason: "incomplete" });
				appendThinking(state, segment.argsText, partial, out);
				continue;
			}
			closeThinking(state, partial, out);
			const block: ToolCall = {
				type: "toolCall",
				id: `harmony_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
				name: normalized.name,
				arguments: args ?? { raw: segment.argsText },
			};
			projected.push(block);
			const index = projected.length - 1;
			observation.synthesizedToolCalls += 1;
			out.push({ type: "toolcall_start", contentIndex: index, partial });
			out.push({ type: "toolcall_delta", contentIndex: index, delta: segment.argsText, partial });
			out.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial });
		}
		state.pendingTools = [];
		closeThinking(state, partial, out);
	};
	const finalize = (message: AssistantMessage, synthesize: boolean, out: AssistantMessageEvent[]): AssistantMessage => {
		const partial: AssistantMessage = { ...message, content: projected };
		if (synthesize) for (const state of finishedTexts) materializeTools(state, partial, out);
		for (const artifact of artifacts) {
			const text = Object.keys(artifact.arguments).length > 0 ? JSON.stringify(artifact.arguments) : "";
			if (text.length === 0) continue;
			projected.push({ type: "thinking", thinking: text, thinkingSignature: options.recoveredThinkingSignature });
		}
		const content = [...projected];
		const hasToolCall = content.some((block) => block.type === "toolCall");
		let stopReason = message.stopReason;
		if (stopReason === "toolUse" && !hasToolCall) stopReason = "stop";
		if (stopReason === "stop" && hasToolCall) stopReason = "toolUse";
		const final: AssistantMessage = { ...message, content, stopReason };
		if (hasEvidence(observation)) final.harmonyRecovery = observation;
		return final;
	};

	return {
		name: "harmony",
		event(event) {
			switch (event.type) {
				case "start":
					return { ...event, partial: partialOf(event) };
				case "text_start": {
					const block = event.partial.content[event.contentIndex];
					if (block === undefined) return null;
					texts.set(event.contentIndex, {
						parser: new HarmonyResponseParser(),
						block,
						index: null,
						text: "",
						openThinking: null,
						pendingTools: [],
					});
					return null;
				}
				case "text_delta": {
					const state = texts.get(event.contentIndex);
					if (state === undefined) return null;
					const out: AssistantMessageEvent[] = [];
					applySegments(state, state.parser.push(event.delta), event.contentIndex, partialOf(event), out);
					// pi appended the raw delta to its block; a delta that yielded no
					// text segment (a held or consumed marker) must not leave it there.
					if (state.block.type === "text") state.block.text = state.text;
					return out.length > 0 ? out : null;
				}
				case "text_end": {
					const state = texts.get(event.contentIndex);
					if (state === undefined) return null;
					const out: AssistantMessageEvent[] = [];
					const partial = partialOf(event);
					applySegments(state, state.parser.flush(), event.contentIndex, partial, out);
					closeThinking(state, partial, out);
					if (state.index !== null) {
						if (state.block.type === "text") state.block.text = state.text;
						out.push({ ...event, contentIndex: state.index, content: state.text, partial });
					}
					if (state.pendingTools.length > 0) finishedTexts.push(state);
					texts.delete(event.contentIndex);
					return out.length > 0 ? out : null;
				}
				case "thinking_start":
				case "thinking_delta":
				case "thinking_end": {
					observation.structuredReasoning = true;
					const index = event.type === "thinking_start" ? adopt(event) : (indexMap.get(event.contentIndex) ?? -1);
					if (index === -1) return null;
					return { ...event, contentIndex: index, partial: partialOf(event) };
				}
				case "toolcall_start":
				case "toolcall_delta":
				case "toolcall_end": {
					const known = indexMap.get(event.contentIndex);
					if (known === null) return null;
					if (known !== undefined) {
						if (event.type === "toolcall_end") {
							const normalized = normalizeHarmonyToolName(event.toolCall.name);
							if ("name" in normalized) event.toolCall.name = normalized.name;
						}
						return { ...event, contentIndex: known, partial: partialOf(event) };
					}
					const block = event.type === "toolcall_end" ? event.toolCall : event.partial.content[event.contentIndex];
					if (block?.type !== "toolCall") return null;
					if (block.name.length === 0 && event.type !== "toolcall_end") {
						const held = heldToolEvents.get(event.contentIndex) ?? [];
						held.push(event);
						heldToolEvents.set(event.contentIndex, held);
						return null;
					}
					const held = heldToolEvents.get(event.contentIndex) ?? [];
					heldToolEvents.delete(event.contentIndex);
					const normalized = normalizeHarmonyToolName(block.name);
					if ("artifact" in normalized) {
						indexMap.set(event.contentIndex, null);
						artifacts.push(block);
						observation.droppedToolCalls.push({ name: block.name, reason: "artifact" });
						observation.notes.push(normalized.artifact);
						return null;
					}
					block.name = normalized.name;
					observation.structuredToolCalls += 1;
					const index = adopt(event);
					const partial = partialOf(event);
					const out: AssistantMessageEvent[] = [];
					for (const pending of held) out.push({ ...pending, contentIndex: index, partial } as AssistantMessageEvent);
					out.push({ ...event, contentIndex: index, partial });
					return out;
				}
				case "done": {
					const out: AssistantMessageEvent[] = [];
					const message = finalize(event.message, true, out);
					out.push({ type: "done", reason: doneReason(message.stopReason, event.reason), message });
					return out;
				}
				case "error": {
					const out: AssistantMessageEvent[] = [];
					const error = finalize(event.error, false, out);
					out.push({ type: "error", reason: event.reason, error });
					return out;
				}
			}
		},
		terminal(message, via) {
			return via === "result" ? finalize(message, false, []) : undefined;
		},
		thrown() {
			return undefined;
		},
	};
}

function sumUsage(first: Usage, second: Usage): Usage {
	return {
		...second,
		input: first.input + second.input,
		output: first.output + second.output,
		cacheRead: first.cacheRead + second.cacheRead,
		cacheWrite: first.cacheWrite + second.cacheWrite,
		totalTokens: first.totalTokens + second.totalTokens,
		cost: {
			input: first.cost.input + second.cost.input,
			output: first.cost.output + second.cost.output,
			cacheRead: first.cost.cacheRead + second.cost.cacheRead,
			cacheWrite: first.cost.cacheWrite + second.cost.cacheWrite,
			total: first.cost.total + second.cost.total,
		},
	};
}

export function isVisibleContent(event: AssistantMessageEvent): boolean {
	return (
		(event.type === "text_delta" && event.delta.length > 0) ||
		event.type === "toolcall_start" ||
		event.type === "toolcall_delta" ||
		event.type === "toolcall_end"
	);
}

/** A Harmony stop that answered nothing: no text, no tool call (vllm#45736). */
export function isHarmonyIncompleteStop(message: AssistantMessage): boolean {
	if (message.stopReason !== "stop") return false;
	return !message.content.some(
		(block) => (block.type === "text" && block.text.trim().length > 0) || block.type === "toolCall",
	);
}

/** Combine the retried attempt's usage and recovery record into the final message (#435). */
export function annotateHarmonyRetry(
	message: AssistantMessage,
	firstAttempt: { reason: HarmonyRetryReason; usage: Usage },
): AssistantMessage {
	const recovery = message.harmonyRecovery ?? emptyObservation();
	return {
		...message,
		usage: sumUsage(firstAttempt.usage, message.usage),
		harmonyRecovery: { ...recovery, retry: { reason: firstAttempt.reason, firstAttemptUsage: firstAttempt.usage } },
	};
}
