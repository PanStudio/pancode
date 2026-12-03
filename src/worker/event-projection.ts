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
 * Three boundary frames repeat messages `message_end` and `tool_execution_end`
 * already carried: `message_start`, `turn_end`, and `agent_end` with the whole
 * transcript. The dispatch host reads only their type, so they cross bare.
 * `agent_end` is a worker's last frame and stood unsent when the exit drain
 * began (444 KB after twelve tool rounds), failing the run on a busy host
 * (#425). Every other event passes through byte-identical.
 */

import type { AgentEvent } from "../engine/types.js";
import type { PancodeWorkerEvent } from "../engine/worker-events.js";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/** Per frame type, the message copies no worker-stdout consumer reads. */
const UNREAD_COPIES = new Map<unknown, ReadonlyArray<string>>([
	["message_update", ["message"]],
	["message_start", ["message"]],
	["turn_end", ["message", "toolResults"]],
	["agent_end", ["messages"]],
]);

export function projectWorkerEventForStdout(event: AgentEvent | PancodeWorkerEvent): unknown {
	const unread = isRecord(event) ? UNREAD_COPIES.get(event.type) : undefined;
	if (unread === undefined) return event;
	const slim = Object.fromEntries(Object.entries(event).filter(([key]) => !unread.includes(key)));
	if (!isRecord(slim.assistantMessageEvent)) return slim;
	// Drop the nested cumulative snapshot; `delta` and the once-per-block fields stay.
	const { partial: _partial, ...slimAssistantMessageEvent } = slim.assistantMessageEvent;
	return { ...slim, assistantMessageEvent: slimAssistantMessageEvent };
}
