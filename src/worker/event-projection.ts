// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Worker-only event projection applied just before an event is serialized to
 * the worker subprocess NDJSON stdout channel.
 *
 * The engine loop's `message_update` event carries the full cumulative assistant
 * message twice: once at the top level (`message: AgentMessage`) and once
 * nested under `assistantMessageEvent.partial: AssistantMessage`. Only the
 * event's `delta` is incremental. Because both cumulative snapshots are
 * re-serialized on every streaming delta, a long worker response amplifies
 * stdout quadratically. Measured against the current emitter: ~72x for a 1KB
 * response, ~531x for 10KB, ~2570x for 100KB (matching the receipt
 * 2runue8q1v7q postmortem, which recorded ~4.67M tokens and 133 tool calls on
 * a canceled native worker run).
 *
 * No worker-stdout consumer reads either cumulative field:
 *   - the dispatch board reads only `assistantMessageEvent.type` to stamp the
 *     first-token latency (src/interactive/dispatch-board.ts),
 *   - the streamed answer and the finish contract are reconstructed from the
 *     last assistant `message_end` (src/tools/dispatch.ts,
 *     src/domains/dispatch/extension.ts), and
 *   - token accounting reads `message_end.message.usage`
 *     (src/domains/telemetry/projection.ts, dispatch-board.ts).
 *
 * The in-process orchestrator surfaces that DO render `assistantMessageEvent.partial`
 * live (chat-loop, ACP server, status state machine) subscribe to their own
 * in-process Agent and never cross this NDJSON seam, so slimming the worker
 * stream leaves interactive streaming untouched. That is why the fix lives here
 * at the worker stdout boundary rather than in the shared engine emit path.
 *
 * This projection drops the two per-delta cumulative snapshots and keeps the
 * incremental `delta` plus the structural discriminants (`type`,
 * `contentIndex`), collapsing worker stdout back to linear size while
 * preserving every consumer contract.
 *
 * Three boundary frames repeat what `message_end` and `tool_execution_end`
 * already carried, and `agent_end` repeats the whole transcript: it is a
 * worker's last frame and stood unsent when the exit drain began (444 KB after
 * twelve tool rounds), failing the run on a busy host (#425). They cross
 * without that content, keeping every field a host reader takes from them:
 *   - `message_start` keeps its message's role and stop reason, which the
 *     `--agent --json` URL scrub reads (src/cli/modes/json-stream.ts),
 *   - `turn_end` keeps its reply, the `run --agent` answer
 *     (src/cli/run-failure.ts), and drops only `toolResults`, and
 *   - `agent_end` keeps each message, which the dispatch `--json` segment
 *     account counts and sums (src/cli/modes/json-stream.ts).
 * A message keeps its thinking text, from which that account estimates
 * reasoning when a provider counts none (src/domains/telemetry/call-facts.ts).
 * No frame carries `details.textHunks`, which only an ACP client draws. Every other event passes through byte-identical.
 */

import { isRecord } from "../core/type-guards.js";
import type { AgentEvent } from "../engine/types.js";
import type { PancodeWorkerEvent } from "../engine/worker-events.js";
import { withoutTextHunks } from "../tools/gateway-display.js";

/** A message whose content is only its thinking text, without the signature. */
function withoutContent(source: unknown): unknown {
	const message = withoutTextHunks(source);
	if (!isRecord(message) || !("content" in message)) return message;
	const blocks: unknown[] = Array.isArray(message.content) ? message.content : [];
	const content = blocks.flatMap((block) =>
		isRecord(block) && block.type === "thinking" ? [{ type: "thinking", thinking: block.thinking }] : [],
	);
	return { ...message, content };
}

export function projectWorkerEventForStdout(event: AgentEvent | PancodeWorkerEvent): unknown {
	if (!isRecord(event)) return event;
	const frame: Record<string, unknown> = event;
	switch (frame.type) {
		case "message_update": {
			const { message: _message, assistantMessageEvent, ...rest } = frame;
			if (!isRecord(assistantMessageEvent)) return rest;
			// Drop the nested cumulative snapshot; `delta` and the once-per-block fields stay.
			const { partial: _partial, ...slim } = assistantMessageEvent;
			return { ...rest, assistantMessageEvent: slim };
		}
		case "message_start":
			return { ...frame, message: withoutContent(frame.message) };
		case "message_end":
		case "tool_execution_end": {
			const key = frame.type === "message_end" ? "message" : "result";
			const slim = withoutTextHunks(frame[key]);
			return slim === frame[key] ? event : { ...frame, [key]: slim };
		}
		case "turn_end": {
			const { toolResults: _toolResults, ...rest } = frame;
			return rest;
		}
		case "agent_end":
			return Array.isArray(frame.messages) ? { ...frame, messages: frame.messages.map(withoutContent) } : event;
		default:
			return event;
	}
}
