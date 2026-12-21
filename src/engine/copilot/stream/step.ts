// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * One model step on a Copilot conversation: the SDK session events of one PanCode call, translated into Pi's
 * assistant message stream, with the step's billing and the tool calls it ends on.
 */

import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Model,
	type TextContent,
	type ThinkingContent,
	type ToolCall,
	ToolCallArgumentsStream,
} from "@earendil-works/pi-ai";
import type { SessionEvent } from "@microsoft/copilot-sdk";
import { COPILOT_REFUSAL_PREFIX } from "../../../core/copilot-refusal.js";
import type { NarrationSummaryMark } from "../../../core/narration-summary.js";
import type { CopilotSessionOrigin } from "../../../core/telemetry/session-vocabulary.js";
import { narrationOf, shownUntil, toolChannelMarker } from "./reply-text.js";
import { foldDigest } from "./transcript.js";

/** What one Copilot model step billed, as the runtime reported it; carried beside the message usage. */
export interface CopilotStepBilling {
	/**
	 * Premium requests this step added to the runtime's own session total (`usage.getMetrics()`
	 * `totalPremiumRequestCost`); null when the runtime gave no answer. PanCode never derives it.
	 */
	premiumRequests: number | null;
	/** AI credits in nano-AIU: the session total's growth, else the sum the calls reported. */
	nanoAiu: number | null;
	/** Model calls Copilot made for this step, root agent only. */
	modelCalls: number;
	/** The distinct models the step's calls reported serving them; more than one leaves the step unpriced. */
	servedModels?: string[];
}

/** Upper bound on waiting for a tool-requesting call's usage before handing the calls to PanCode. */
const DEFAULT_TOOL_USE_SETTLE_MS = 2_000;
let toolUseSettleMs = DEFAULT_TOOL_USE_SETTLE_MS;

export function setToolUseSettleMsForTesting(ms?: number): void {
	toolUseSettleMs = ms ?? DEFAULT_TOOL_USE_SETTLE_MS;
}

function refusalMessage(data: {
	errorType?: string;
	errorCode?: string;
	statusCode?: number;
	message?: string;
}): string {
	const type = data.errorType ?? "error";
	const detail = [data.errorCode, data.statusCode !== undefined ? `HTTP ${data.statusCode}` : undefined]
		.filter(Boolean)
		.join(", ");
	const text = data.message ?? "no detail";
	if (["authentication", "authorization", "policy", "quota", "rate_limit"].includes(type)) {
		return `${COPILOT_REFUSAL_PREFIX} (${type}${detail ? `: ${detail}` : ""}): ${text}`;
	}
	// Copilot reports its prompt budget as a "query" failure; it is an overflow all the same, so recovery compacts.
	if (type === "context_limit" || /exceeds the model's prompt budget/i.test(text))
		return `GitHub Copilot context limit: ${text} (the prompt exceeds the context window)`;
	return `GitHub Copilot ${type}${detail ? ` (${detail})` : ""}: ${text}`;
}

function emptyUsage(): AssistantMessage["usage"] {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		// The runtime computes no cost: the zero total is a placeholder, and totalUncomputed tells settlement to price the
		// counts at the route's declared rates instead (#434).
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
			totalUncomputed: true,
		} as AssistantMessage["usage"]["cost"],
	};
}

/**
 * A call whose input is still streaming. Copilot sends a call's arguments as input deltas and again whole with the
 * message; until the deltas parse, `partialJson` holds them and marks the arguments as not yet final, which the
 * tool-call flood check skips. The message replaces the block, so the mark never reaches the transcript.
 */
type StreamingToolCall = ToolCall & { partialJson?: string };

/**
 * A streaming call's input. Pi's parser reads each delta once for the live partial arguments; a scan of the same
 * characters finds where the root value closes, so the whole input is parsed once there instead of at every delta
 * that ends in a brace, which was quadratic in the input's length (Pi #9265).
 */
class StreamedInput {
	readonly arguments = new ToolCallArgumentsStream();
	private depth = 0;
	private inString = false;
	private escaped = false;

	/** Read a delta; true when it closed the root value. */
	append(delta: string): boolean {
		let closed = false;
		for (const char of delta) {
			if (this.inString) {
				if (this.escaped) this.escaped = false;
				else if (char === "\\") this.escaped = true;
				else if (char === '"') this.inString = false;
			} else if (char === '"') this.inString = true;
			else if (char === "{" || char === "[") this.depth += 1;
			else if ((char === "}" || char === "]") && this.depth > 0) {
				this.depth -= 1;
				if (this.depth === 0) closed = true;
			}
		}
		return closed;
	}
}

/** Drive one model step: forward root-agent output into the PanCode stream and end it at the step boundary. */
export class Step {
	readonly message: AssistantMessage & {
		copilotBilling?: CopilotStepBilling;
		copilotContinuation?: "delta" | "full";
		copilotSession?: CopilotSessionOrigin;
		/** Tools whose Harmony channel marker the reply text carried and this step dropped (M-47). */
		copilotDroppedToolMarkers?: string[];
		/** Set only when a host-summary delta was cleanly refused before any RPC check or send (safe for portable fallback). */
		copilotHostDeltaPreSendRefused?: true;
	};
	/** The tools this step declared, so a channel marker in the reply text that names one is recognized (M-47). */
	declaredTools: ReadonlySet<string> = new Set();
	/**
	 * The reply text not yet on the stream, behind the last character that is (a marker needs whitespace before it).
	 * Keeping the whole reply here made every delta rescan it. Empty only while Copilot has sent no text.
	 */
	private heldText = "";
	/** Where the unshown part of `heldText` starts: 0 before anything is shown, then 1. */
	private heldFrom = 0;
	/** Set once a channel marker is dropped; nothing after it is reply text. */
	private markerDropped = false;
	private textIndex: number | null = null;
	private thinkingIndex: number | null = null;
	/** Tool calls whose input is streaming, by Copilot's tool call id, before the message that requests them. */
	private readonly streamingToolCalls = new Map<string, number>();
	private readonly streamedInputs = new WeakMap<ToolCall, StreamedInput>();
	private started = false;
	private finished = false;
	private error: string | null = null;
	private billing: CopilotStepBilling = { premiumRequests: null, nanoAiu: null, modelCalls: 0 };
	private toolUse: string[] | null = null;
	private usageEvents = 0;
	private readonly fieldReports = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
	private reasoningReports = 0;
	private reasoningSum = 0;
	/** Whether this step ran with thinking off (a non-reasoning model, or effort `none` sent), so a reasoning 0 is true. */
	thinkingOff = false;
	private nanoReports = 0;
	private nanoSum = 0;
	/** The model the runtime reported serving this step's calls (`assistant.usage.model`). */
	private servedModel: string | null = null;
	private readonly servedModels = new Set<string>();
	/** Reads this step's premium requests and AI credits from the runtime's own session accounting. */
	settle: ((step: Step) => Promise<{ premiumRequests: number | null; nanoAiu: number | null }>) | null = null;
	/** Copilot's ids for this step's model calls, from its messages and usage. */
	readonly callIds = new Set<string>();
	/**
	 * The conversation's root SDK event digest with this step's events folded in as they arrive
	 * (`["u", content, transformed|null, reasoning|null]` / `["a", msgId, reasoningBlocks|null]`); undefined once one is
	 * invalid. Folding on arrival keeps a multi-MB prompt and its `<current_datetime>` copy out of the step.
	 */
	sdkMetaDigest: string | undefined;
	/** Set when a usage report that cannot be placed arrived during this step: its own counts are then uncertain. */
	private usageUncertain = false;
	/** Whether the tool-requesting call's own usage arrived before the step settled. */
	private toolUseUsageSeen = false;
	/** Whether Copilot answered this step at all (any root message, text or reasoning), so a usage report is due. */
	private answered = false;
	/** Runs when the step stops taking events, before any settling; later usage then waits for the next step. */
	onDetach: ((step: Step) => void) | null = null;
	/** Runs when Copilot reports strictly growing streaming response bytes so stall watchdogs observe wire progress. */
	onProgress: ((event: SessionEvent) => void) | null = null;
	/** Highest `totalResponseSizeBytes` seen on `assistant.streaming_delta`; non-increasing counts never count as progress. */
	private lastStreamingBytes = 0;
	/** Whether this step's request continued a session holding the transcript (delta) or carried all of it (full). */
	continuation: "delta" | "full" | null = null;
	/** Which Copilot session this step's request went to: one it opened, a pooled spare, one it continued or resumed. */
	session: CopilotSessionOrigin | null = null;
	private toolUseTimer: ReturnType<typeof setTimeout> | undefined;
	onFinish:
		| ((outcome: { stop: "stop" | "toolUse" | "aborted" | "error"; toolCallIds: string[]; toolNames: string[] }) => void)
		| null = null;

	constructor(
		private readonly stream: AssistantMessageEventStream,
		private readonly model: Model<Api>,
	) {
		this.message = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: Date.now(),
		};
	}

	private start(): void {
		if (this.started) return;
		this.started = true;
		this.stream.push({ type: "start", partial: this.message });
	}

	/**
	 * Reply text from Copilot. A model trained on Harmony can write its tool call into the reply as a bare channel
	 * marker (`to=functions.finish, commentary {"state":"done"}`) that the runtime does not parse into a request, so it
	 * arrives as text (M-47). A marker naming a declared tool, at the start or after whitespace and followed by the call
	 * shape, and everything after it never reach the reply: the runtime ran no call, so none is synthesized, and the
	 * drop is stamped on the message. Prose that quotes a marker without that shape is kept (M-52).
	 */
	private text(delta: string): void {
		if (delta.length === 0 || this.markerDropped) return;
		this.heldText += delta;
		this.release(false);
	}

	/** Forwards the reply text no marker can still claim; `final` once Copilot has sent the call's whole text. */
	private release(final: boolean): void {
		if (this.markerDropped) return;
		const marker = toolChannelMarker(this.heldText, this.heldFrom, this.declaredTools, final);
		if (marker?.call === true) {
			this.markerDropped = true;
			this.message.copilotDroppedToolMarkers = [...(this.message.copilotDroppedToolMarkers ?? []), marker.tool];
		}
		const until = marker?.at ?? (final ? this.heldText.length : shownUntil(this.heldText, this.heldFrom));
		if (until <= this.heldFrom) return;
		const shown = this.heldText.slice(this.heldFrom, until);
		this.heldText = this.heldText.slice(until - 1);
		this.heldFrom = 1;
		this.emitText(shown);
	}

	private emitText(delta: string): void {
		if (delta.length === 0) return;
		this.start();
		if (this.textIndex === null) {
			this.textIndex = this.message.content.length;
			this.message.content.push({ type: "text", text: "" });
			this.stream.push({ type: "text_start", contentIndex: this.textIndex, partial: this.message });
		}
		const block = this.message.content[this.textIndex] as TextContent;
		block.text += delta;
		this.stream.push({ type: "text_delta", contentIndex: this.textIndex, delta, partial: this.message });
	}

	private thinking(delta: string): void {
		if (delta.length === 0) return;
		this.start();
		if (this.thinkingIndex === null) {
			this.thinkingIndex = this.message.content.length;
			this.message.content.push({ type: "thinking", thinking: "" });
			this.stream.push({ type: "thinking_start", contentIndex: this.thinkingIndex, partial: this.message });
		}
		const block = this.message.content[this.thinkingIndex] as ThinkingContent;
		block.thinking += delta;
		this.stream.push({ type: "thinking_delta", contentIndex: this.thinkingIndex, delta, partial: this.message });
	}

	private toolCallDelta(id: string, name: string | undefined, delta: string): void {
		this.start();
		let index = this.streamingToolCalls.get(id);
		if (index === undefined) {
			index = this.message.content.length;
			this.streamingToolCalls.set(id, index);
			const placeholder: StreamingToolCall = { type: "toolCall", id, name: name ?? "", arguments: {}, partialJson: "" };
			this.streamedInputs.set(placeholder, new StreamedInput());
			this.message.content.push(placeholder);
			this.stream.push({ type: "toolcall_start", contentIndex: index, partial: this.message });
		}
		const block = this.message.content[index] as StreamingToolCall;
		const named = !block.name && Boolean(name);
		if (named) block.name = name as string;
		if (delta.length === 0 && !named) return;
		// The call's arguments become its parsed input once that input is whole JSON; until then they are the partial
		// arguments and the block carries the text so far as `partialJson`, the mark of a call whose arguments are not
		// yet final.
		const input = this.streamedInputs.get(block);
		if (delta.length > 0 && block.partialJson !== undefined && input !== undefined) {
			const closed = input.append(delta);
			block.arguments = input.arguments.append(delta);
			block.partialJson = input.arguments.text;
			const whole = closed ? input.arguments.finish() : undefined;
			if (whole !== undefined && whole.argumentsError === undefined) {
				block.arguments = whole.arguments;
				delete block.partialJson;
			}
		}
		this.stream.push({ type: "toolcall_delta", contentIndex: index, delta, partial: this.message });
	}

	/** Text that arrives only with the message (narration, unstreamed content) still reads before the calls it introduces. */
	private textBeforeStreamedCalls(): void {
		if (this.textIndex === null || this.streamingToolCalls.size === 0) return;
		const first = Math.min(...this.streamingToolCalls.values());
		if (this.textIndex < first) return;
		const [block] = this.message.content.splice(this.textIndex, 1);
		if (block === undefined) return;
		this.message.content.splice(first, 0, block);
		for (const [id, index] of this.streamingToolCalls) if (index >= first) this.streamingToolCalls.set(id, index + 1);
		this.textIndex = first;
	}

	private closeOpenBlocks(): void {
		this.release(true);
		if (this.thinkingIndex !== null) {
			const block = this.message.content[this.thinkingIndex] as ThinkingContent;
			this.stream.push({
				type: "thinking_end",
				contentIndex: this.thinkingIndex,
				content: block.thinking,
				partial: this.message,
			});
			this.thinkingIndex = null;
		}
		if (this.textIndex !== null) {
			const block = this.message.content[this.textIndex] as TextContent;
			this.stream.push({ type: "text_end", contentIndex: this.textIndex, content: block.text, partial: this.message });
			this.textIndex = null;
		}
	}

	/**
	 * Claude's prose before a tool call can arrive as a thinking block whose signature names it narration. The
	 * runtime streams every thinking block as one reasoning, so that prose reached PanCode as thinking and the reply
	 * had no text (row 313). The message's own blocks say which is which: narration moves out of the thinking
	 * block into a reply text block of its own, ahead of any text the message itself carries and of its calls.
	 * Its readable text is only Anthropic's summary of the prose; the prose itself is not delivered (the message's
	 * content omits it and it carries no ordered blocks), so the block is marked a narration summary.
	 */
	private narration(reasoningBlocks: unknown): void {
		const said = narrationOf(reasoningBlocks);
		if (said.length === 0) return;
		if (this.thinkingIndex !== null) {
			const block = this.message.content[this.thinkingIndex] as ThinkingContent;
			for (const text of said) {
				const at = block.thinking.indexOf(text);
				if (at >= 0) block.thinking = block.thinking.slice(0, at) + block.thinking.slice(at + text.length);
			}
		}
		const summary = said.join("");
		this.start();
		const firstCall = this.streamingToolCalls.size > 0 ? Math.min(...this.streamingToolCalls.values()) : Infinity;
		const at = Math.min(this.textIndex ?? Infinity, firstCall, this.message.content.length);
		const block: TextContent & NarrationSummaryMark = { type: "text", text: "", pancodeNarrationSummary: true };
		this.message.content.splice(at, 0, block);
		if (this.textIndex !== null && this.textIndex >= at) this.textIndex++;
		if (this.thinkingIndex !== null && this.thinkingIndex >= at) this.thinkingIndex++;
		for (const [id, index] of this.streamingToolCalls) if (index >= at) this.streamingToolCalls.set(id, index + 1);
		this.stream.push({ type: "text_start", contentIndex: at, partial: this.message });
		block.text = summary;
		this.stream.push({ type: "text_delta", contentIndex: at, delta: summary, partial: this.message });
		this.stream.push({ type: "text_end", contentIndex: at, content: summary, partial: this.message });
	}

	get isFinished(): boolean {
		return this.finished;
	}

	markUsageUncertain(): void {
		this.usageUncertain = true;
	}

	/** The step's own calls all reported usage, and none of it is mixed with a report it cannot place. */
	get usageComplete(): boolean {
		if (this.usageUncertain || this.usageEvents === 0) return false;
		return this.toolUse === null || this.toolUseUsageSeen;
	}

	/** The step answered (it made a model call) but settled before any usage report for it arrived. */
	get owesUsage(): boolean {
		return this.answered && this.usageEvents === 0;
	}

	private usage(data: Extract<SessionEvent, { type: "assistant.usage" }>["data"]): void {
		if (typeof data.apiCallId === "string") this.callIds.add(data.apiCallId);
		const usage = this.message.usage;
		const count = (value: unknown): number | undefined =>
			typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
		const inputTokens = count(data.inputTokens);
		const outputTokens = count(data.outputTokens);
		const cacheRead = count(data.cacheReadTokens);
		const cacheWrite = count(data.cacheWriteTokens);
		// Copilot's inputTokens counts the whole prompt, cache reads and cache writes included.
		if (inputTokens !== undefined) usage.input += Math.max(0, inputTokens - (cacheRead ?? 0) - (cacheWrite ?? 0));
		usage.output += outputTokens ?? 0;
		usage.cacheRead += cacheRead ?? 0;
		usage.cacheWrite += cacheWrite ?? 0;
		usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
		// A field counts as reported only when every call of the step sent it; an omitted field is never zero.
		// The uncached input needs both cached parts too, so it is reported only beside a cache-read and a
		// cache-write count. Without the write count the split may still hold writes; the prompt total stays.
		this.usageEvents += 1;
		if (inputTokens !== undefined && cacheRead !== undefined && cacheWrite !== undefined) this.fieldReports.input += 1;
		if (outputTokens !== undefined) this.fieldReports.output += 1;
		if (cacheRead !== undefined) this.fieldReports.cacheRead += 1;
		if (cacheWrite !== undefined) this.fieldReports.cacheWrite += 1;
		// The whole prompt plus the output is known whether or not its cached parts were split out.
		if (inputTokens !== undefined && outputTokens !== undefined) this.fieldReports.totalTokens += 1;
		// Reasoning is part of the output; like the fields above it counts only when every call of the step sent it.
		const reasoning = count(data.reasoningTokens);
		if (reasoning !== undefined) {
			this.reasoningReports += 1;
			this.reasoningSum += reasoning;
		}
		if (this.reasoningReports === this.usageEvents) usage.reasoning = this.reasoningSum;
		else delete usage.reasoning;
		this.billing.modelCalls += 1;
		const nano = count(data.copilotUsage?.totalNanoAiu);
		if (nano !== undefined) {
			this.nanoReports += 1;
			this.nanoSum += nano;
		}
		if (typeof data.model === "string" && data.model.trim().length > 0) {
			this.servedModel = data.model.trim();
			this.servedModels.add(this.servedModel);
			// As on the other adapters, the response model names only a model other than the one requested.
			if (this.servedModel !== this.model.id) this.message.responseModel = this.servedModel;
		}
		if (typeof data.apiCallId === "string") this.message.responseId = data.apiCallId;
		// A step is one model call (Copilot's built-ins are off), and the router keeps settled calls' reports
		// out, so usage reaching the open step is this call's own, whatever id format it carries. Once the tool
		// request has also arrived, the step is complete (see the tool-request case for the other order).
		if (this.toolUse) {
			this.toolUseUsageSeen = true;
			this.finish("toolUse", this.toolUse);
		}
	}

	private foldMeta(entry: readonly unknown[] | null): void {
		if (this.sdkMetaDigest === undefined) return;
		this.sdkMetaDigest = entry === null ? undefined : (foldDigest(this.sdkMetaDigest, entry) ?? undefined);
	}

	handle(event: SessionEvent): void {
		if (this.finished) return;
		// Sub-agent output never reaches PanCode's transcript; Copilot's task tool is excluded anyway.
		if (event.agentId) return;
		switch (event.type) {
			case "user.message": {
				const tc = event.data.transformedContent;
				this.foldMeta(
					event.data.source === undefined &&
						typeof event.data.content === "string" &&
						(tc === undefined || typeof tc === "string")
						? ["u", event.data.content, tc ?? null, event.data.responsesReasoning ?? null]
						: null,
				);
				return;
			}
			case "assistant.message_start":
				this.start();
				return;
			case "assistant.message_delta":
				this.answered = true;
				this.text(event.data.deltaContent);
				return;
			case "assistant.reasoning_delta":
				// Reasoning is model output too: a call that only reasoned still owes its usage report.
				this.answered = true;
				this.thinking(event.data.deltaContent);
				return;
			case "assistant.tool_call_delta":
				// A reply that is only a tool call streams too, so its first token is seen when it arrives, not when the
				// whole call settles (a held shared-prefix follower starts on it). The arguments land with the message.
				this.answered = true;
				this.toolCallDelta(event.data.toolCallId, event.data.toolName, event.data.inputDelta);
				return;
			case "assistant.streaming_delta": {
				const bytes = event.data.totalResponseSizeBytes;
				if (typeof bytes === "number" && Number.isFinite(bytes) && bytes > this.lastStreamingBytes) {
					this.lastStreamingBytes = bytes;
					this.onProgress?.(event);
				}
				return;
			}
			case "assistant.usage":
				this.usage(event.data);
				return;
			case "assistant.message": {
				this.answered = true;
				const msgId = typeof event.data.messageId === "string" ? event.data.messageId : "";
				this.foldMeta(msgId ? ["a", msgId, event.data.reasoningBlocks ?? null] : null);
				if (typeof event.data.apiCallId === "string") this.callIds.add(event.data.apiCallId);
				const streamed = this.heldText.length > 0;
				this.narration(event.data.reasoningBlocks);
				if (!streamed && event.data.content) this.text(event.data.content);
				// The message holds the call's whole text, so a held tail is either a marker or reply text now.
				this.release(true);
				this.textBeforeStreamedCalls();
				const requests = event.data.toolRequests ?? [];
				if (requests.length === 0) return;
				this.closeOpenBlocks();
				const ids: string[] = [];
				for (const request of requests) {
					const toolCall: ToolCall = {
						type: "toolCall",
						id: request.toolCallId,
						name: request.name,
						arguments:
							typeof request.arguments === "object" && request.arguments !== null && !Array.isArray(request.arguments)
								? (request.arguments as ToolCall["arguments"])
								: {},
					};
					const streamed = this.streamingToolCalls.get(request.toolCallId);
					this.streamingToolCalls.delete(request.toolCallId);
					const index = streamed ?? this.message.content.length;
					if (streamed === undefined) {
						this.message.content.push(toolCall);
						this.stream.push({ type: "toolcall_start", contentIndex: index, partial: this.message });
					} else this.message.content[index] = toolCall;
					this.stream.push({ type: "toolcall_end", contentIndex: index, toolCall, partial: this.message });
					ids.push(request.toolCallId);
				}
				// The step ends with this call's usage, so its tokens and seat units settle on this call. Without
				// usage by the deadline it settles them as unreported; a later report is not moved to another call.
				this.toolUse = ids;
				// The live runtime can report the call's usage before this message: the step is then already complete.
				if (this.usageEvents > 0) {
					this.toolUseUsageSeen = true;
					this.finish("toolUse", ids);
					return;
				}
				this.toolUseTimer = setTimeout(() => this.finish("toolUse", ids), toolUseSettleMs);
				return;
			}
			case "session.error":
				this.error = refusalMessage(event.data);
				return;
			case "session.idle":
				if (this.toolUse) this.finish("toolUse", this.toolUse);
				else if (event.data && (event.data as { aborted?: boolean }).aborted) this.finish("aborted", []);
				else this.finish(this.error ? "error" : "stop", []);
				return;
			default:
				return;
		}
	}

	finish(stop: "stop" | "toolUse" | "aborted" | "error", toolCallIds: string[], errorText?: string): void {
		if (this.finished) return;
		this.finished = true;
		if (this.toolUseTimer) clearTimeout(this.toolUseTimer);
		this.onDetach?.(this);
		const settle = this.settle;
		if ((stop === "stop" || stop === "toolUse") && settle && this.billing.modelCalls > 0) {
			void settle(this)
				.then((settled) => {
					this.billing.premiumRequests = settled.premiumRequests;
					this.billing.nanoAiu = settled.nanoAiu;
				})
				.catch(() => {
					// No accounting answer leaves both quantities unknown; the step itself succeeded.
				})
				.finally(() => this.complete(stop, toolCallIds, errorText));
			return;
		}
		this.complete(stop, toolCallIds, errorText);
	}

	private complete(stop: "stop" | "toolUse" | "aborted" | "error", toolCallIds: string[], errorText?: string): void {
		this.start();
		this.closeOpenBlocks();
		// A tool call that streamed but was never requested is not a call: the step keeps only requested ones.
		if (this.streamingToolCalls.size > 0) {
			const unrequested = new Set(this.streamingToolCalls.values());
			this.streamingToolCalls.clear();
			const kept = this.message.content.filter((_, index) => !unrequested.has(index));
			this.message.content.splice(0, this.message.content.length, ...kept);
		}
		// A step that reached no model call billed nothing and records no seat units.
		if (this.billing.modelCalls > 0) {
			// AI credits: the step's own reports when every call sent them, else the runtime total's growth.
			if (!this.usageUncertain && this.nanoReports === this.usageEvents) this.billing.nanoAiu = this.nanoSum;
			if (this.usageUncertain) this.billing = { premiumRequests: null, nanoAiu: null, modelCalls: this.usageEvents };
			this.message.copilotBilling = {
				...this.billing,
				...(this.servedModels.size > 0 ? { servedModels: [...this.servedModels] } : {}),
			};
		}
		// A count is reported only when every call of the step sent it and no unplaceable report was mixed in.
		// Copilot sends reasoningTokens 0 as a placeholder even while the model thinks, so a reasoning 0 is a
		// measurement only when thinking was off; a nonzero count every call sent is one either way (PV-4).
		const reported = (reports: number) => this.usageEvents > 0 && reports === this.usageEvents;
		const reasoningMeasured = reported(this.reasoningReports) && (this.reasoningSum > 0 || this.thinkingOff);
		(this.message.usage as { reportedFields?: string[] }).reportedFields = this.usageUncertain
			? []
			: [
					...Object.entries(this.fieldReports)
						.filter(([, reports]) => reported(reports))
						.map(([field]) => field),
					...(reasoningMeasured ? ["reasoning"] : []),
				];
		if (this.billing.modelCalls > 0) {
			(this.message as { responseModelIdObservation?: unknown }).responseModelIdObservation = this.servedModel
				? { state: "reported", reportedModelId: this.servedModel }
				: { state: "not-reported" };
		}
		// Read by the prompt-cache record: a full request after a continued one explains the cache it re-wrote.
		if (this.continuation !== null) this.message.copilotContinuation = this.continuation;
		// Read by the call's transport facts (`src/domains/telemetry/call-facts.ts`).
		if (this.session !== null) this.message.copilotSession = this.session;
		if (stop === "stop" || stop === "toolUse") {
			this.message.stopReason = stop;
			this.stream.push({ type: "done", reason: stop, message: this.message });
		} else {
			this.message.stopReason = stop;
			this.message.errorMessage =
				errorText ?? this.error ?? (stop === "aborted" ? "Request was aborted" : "GitHub Copilot run failed");
			this.stream.push({ type: "error", reason: stop, error: this.message });
		}
		this.stream.end(this.message);
		const toolNames = this.message.content
			.filter((block): block is ToolCall => block.type === "toolCall")
			.map((block) => block.name);
		this.onFinish?.({ stop, toolCallIds, toolNames });
	}
}
