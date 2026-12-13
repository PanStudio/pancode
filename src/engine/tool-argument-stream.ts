// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Api, AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import { assistantOutputBlockChars } from "../core/assistant-output.js";
import { readDiffusionFrame } from "./apis/diffusion-frames.js";
import { remainingContextMaxTokens } from "./apis/output-budget.js";
import type { RelayControl, RelayStage } from "./stream-relay.js";
import { zeroUsage } from "./types.js";

// CLB-1: silence timers cannot bound an actively repeating argument stream.
// A long, short-cycle run must also persist for a minute: ordinary repeated
// file content delivered in a burst does not qualify, nor does slow new content.
const MAX_REPEAT_PERIOD = 64;
const MIN_REPEAT_CHARS = 16 * 1024;
const MIN_REPEAT_MS = 60_000;
// This is a transport safety ceiling, not a character-derived token limit.
// Leave ample room for UTF-8 and JSON escaping within the request's allowance.
const ARGUMENT_BYTES_PER_OUTPUT_TOKEN = 32;

class RepeatedArgumentRun {
	private readonly tail: number[] = [];
	private readonly matches = new Array<number>(MAX_REPEAT_PERIOD + 1).fill(0);
	private readonly since = new Array<number>(MAX_REPEAT_PERIOD + 1).fill(0);
	private chars = 0;

	observe(delta: string, at: number): { period: number; chars: number; elapsedMs: number } | null {
		for (let index = 0; index < delta.length; index++) {
			const char = delta.charCodeAt(index);
			for (let period = 1; period <= MAX_REPEAT_PERIOD; period++) {
				if (this.chars >= period && char === this.tail[(this.chars - period) % MAX_REPEAT_PERIOD]) {
					this.matches[period] = (this.matches[period] ?? 0) + 1;
				} else {
					this.matches[period] = 0;
					this.since[period] = at;
				}
			}
			this.tail[this.chars % MAX_REPEAT_PERIOD] = char;
			this.chars++;
		}
		for (let period = 1; period <= MAX_REPEAT_PERIOD; period++) {
			const chars = (this.matches[period] ?? 0) + period;
			const elapsedMs = Math.max(0, at - (this.since[period] ?? at));
			if (chars >= MIN_REPEAT_CHARS && elapsedMs >= MIN_REPEAT_MS) return { period, chars, elapsedMs };
		}
		return null;
	}
}

// Pi's argument parser stops reading at the end of the first complete JSON value, so a model that keeps decoding
// after it closed the object streams text nobody reads; one ran 190 KB past a 1.9 KB call for 23 minutes, under the
// repeat and byte bounds. Whitespace or a stray newline after the value fits well inside this slack. A model that
// emits two concatenated JSON values in one call is stopped too once the second passes the slack; Pi used to run the
// first and drop the rest.
const TRAILING_ARGUMENT_SLACK_BYTES = 4 * 1024;

/**
 * Bytes a tool call's arguments streamed after they already formed one complete JSON object or array. The value ends
 * where its outermost bracket closes outside a string, the point where Pi's streaming parser stops reading. One linear
 * scan, nothing buffered and nothing re-parsed.
 */
class TrailingArguments {
	private depth = 0;
	private inString = false;
	private escaped = false;
	private state: "before" | "open" | "complete" | "unchecked" = "before";
	private trailing = 0;

	observe(delta: string): number {
		if (this.state === "unchecked") return 0;
		let tail = delta;
		if (this.state !== "complete") {
			const end = this.closingIndex(delta);
			if (end < 0) return 0;
			this.state = "complete";
			tail = delta.slice(end);
		}
		this.trailing += Buffer.byteLength(tail, "utf8");
		return this.trailing;
	}

	/** The index just past the character that closes the top-level value, or -1 while none has closed. */
	private closingIndex(delta: string): number {
		for (let index = 0; index < delta.length; index++) {
			const char = delta[index];
			if (this.state === "before") {
				if (char === " " || char === "\t" || char === "\n" || char === "\r") continue;
				if (char !== "{" && char !== "[") {
					this.state = "unchecked";
					return -1;
				}
				this.state = "open";
				this.depth = 1;
			} else if (this.inString) {
				if (this.escaped) this.escaped = false;
				else if (char === "\\") this.escaped = true;
				else if (char === '"') this.inString = false;
			} else if (char === '"') this.inString = true;
			else if (char === "{" || char === "[") this.depth++;
			else if ((char === "}" || char === "]") && --this.depth === 0) return index + 1;
		}
		return -1;
	}
}

function argumentBytes(message: AssistantMessage): number {
	return message.content.reduce((sum, block) => {
		if (block.type !== "toolCall") return sum;
		const args = typeof block.arguments === "string" ? block.arguments : JSON.stringify(block.arguments);
		return sum + Buffer.byteLength(args ?? "", "utf8");
	}, 0);
}

/** Bound tool generation before any surface or tool-dispatch barrier sees completion. */
export function toolArgumentStage(
	model: Model<Api>,
	context: Context,
	monotonicNow: () => number = () => performance.now(),
): RelayStage {
	let byteLimit = 0;
	let control: RelayControl | undefined;
	const repeats = new Map<number, RepeatedArgumentRun>();
	const trailing = new Map<number, TrailingArguments>();
	const generatedChars = new Map<number, number>();
	let totalChars = 0;
	let bytes = 0;
	let lastPartial: AssistantMessage | undefined;

	const counted = (message: AssistantMessage, final = false): AssistantMessage & { pancodeOutputChars: number } => ({
		...message,
		pancodeOutputChars: final
			? message.content.reduce(
					(sum, block, index) => sum + (generatedChars.get(index) ?? assistantOutputBlockChars(block)),
					0,
				)
			: totalChars,
	});
	const aborted = (reason: string): AssistantMessage => ({
		...(lastPartial
			? counted(structuredClone(lastPartial), true)
			: {
					role: "assistant" as const,
					content: [],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: zeroUsage(),
					timestamp: Date.now(),
				}),
		stopReason: "aborted",
		errorMessage: reason,
	});
	const stop = (detail: string, ctl: RelayControl): null => {
		const reason = `Tool argument generation stopped: ${detail}. No tools from this response were executed.`;
		const message = { ...aborted(reason), pancodeAbortReason: "tool_argument_generation" };
		// Settle immediately even if a provider ignores abort or sends a late
		// successful terminal event. "aborted" bypasses both Pi dispatch and the
		// host transient retry ladder; this is not a retryable stream timeout.
		ctl.settle(message);
		return null;
	};

	return {
		name: "toolArgument",
		options(options, ctl) {
			control = ctl;
			byteLimit = remainingContextMaxTokens(model, context, options) * ARGUMENT_BYTES_PER_OUTPUT_TOKEN;
			if (ctl.signal.aborted) {
				ctl.settle(aborted("Request was aborted."));
				return options;
			}
			return { ...options, signal: ctl.signal };
		},
		event(event, ctl) {
			if ("partial" in event) lastPartial = event.partial;
			if (event.type === "text_delta" || event.type === "thinking_delta" || event.type === "toolcall_delta") {
				const before = generatedChars.get(event.contentIndex) ?? 0;
				// Diffusion frames replace the current answer; repeated frames are
				// not additional output occupying the window or final tokens.
				const frame = event.type === "text_delta" ? readDiffusionFrame(event) : null;
				const after = frame ? frame.text.length : before + event.delta.length;
				generatedChars.set(event.contentIndex, after);
				totalChars += after - before;
			}
			if (event.type === "toolcall_delta") {
				bytes += Buffer.byteLength(event.delta, "utf8");
				if (bytes > byteLimit) {
					return stop(
						`arguments exceeded the ${byteLimit}-byte safety ceiling for this response's output allowance`,
						ctl,
					);
				}
				const run = repeats.get(event.contentIndex) ?? new RepeatedArgumentRun();
				repeats.set(event.contentIndex, run);
				const repeated = run.observe(event.delta, monotonicNow());
				if (repeated) {
					return stop(
						`arguments repeated a ${repeated.period}-character cycle for ${repeated.chars} characters over ${Math.round(repeated.elapsedMs / 1000)}s`,
						ctl,
					);
				}
				const tail = trailing.get(event.contentIndex) ?? new TrailingArguments();
				trailing.set(event.contentIndex, tail);
				const trailingBytes = tail.observe(event.delta);
				if (trailingBytes > TRAILING_ARGUMENT_SLACK_BYTES) {
					return stop(`arguments kept streaming ${trailingBytes} bytes after they formed a complete JSON value`, ctl);
				}
			}
			if (event.type === "toolcall_end") {
				repeats.delete(event.contentIndex);
				trailing.delete(event.contentIndex);
			}
			if (event.type === "done" || event.type === "error") {
				lastPartial = event.type === "done" ? event.message : event.error;
				if (argumentBytes(lastPartial) > byteLimit) {
					return stop(
						`arguments exceeded the ${byteLimit}-byte safety ceiling for this response's output allowance`,
						ctl,
					);
				}
				// A provider's late success must not execute a cancelled partial
				// batch. Retain its usage if it reported any before settlement.
				if (ctl.signal.aborted && event.type === "done") {
					ctl.settle(aborted("Request was aborted."));
					return null;
				}
				const message = counted(lastPartial, true);
				return event.type === "done" ? { ...event, message } : { ...event, error: message };
			}
			return "partial" in event ? { ...event, partial: counted(event.partial) } : event;
		},
		terminal(message, via, ctl) {
			if (via !== "result") return undefined;
			lastPartial = message;
			if (argumentBytes(lastPartial) > byteLimit) {
				stop(`arguments exceeded the ${byteLimit}-byte safety ceiling for this response's output allowance`, ctl);
				return undefined;
			}
			return ctl.signal.aborted ? aborted("Request was aborted.") : counted(lastPartial, true);
		},
		thrown(base) {
			const message = aborted(base.errorMessage ?? "");
			message.stopReason = control?.signal.aborted || base.stopReason === "aborted" ? "aborted" : "error";
			return message;
		},
	};
}
