// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * How a tool call left without a result is answered (GAP 1). The loop records a result for every call it runs,
 * blocked and aborted ones included, so a call has none only when PanCode stopped while it ran: a crash, a kill, a
 * closed terminal, or a run that threw between the answer and its results. It is answered as possibly partly run
 * rather than as failed, so the model checks before it repeats a half-run push, migration or edit, and the turn gets
 * one notice. A resumed session's replay and the retry ladder answer it alike, so both render the same bytes.
 */

import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { AgentMessage, AgentToolCall } from "./types.js";

export const UNRECORDED_TOOL_RESULT =
	"PanCode stopped while this tool was running, so it may have partly run. Check its effects before running it again.";

export const INTERRUPTED_TURN_NOTICE =
	"[PanCode] PanCode stopped during the turn above, so its unfinished tool calls may have partly run.";

/**
 * The answer to an unrecorded call, dated with the turn that asked for it so every replay of the session renders the
 * same bytes. It is an error result: the call never finished.
 */
export function unrecordedToolResult(
	toolCall: Pick<AgentToolCall, "id" | "name">,
	timestamp: number,
): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: toolCall.id,
		toolName: toolCall.name,
		content: [{ type: "text", text: UNRECORDED_TOOL_RESULT }],
		isError: true,
		timestamp,
	};
}

/** The notice for one interrupted turn, dated with that turn. */
export function interruptedTurnNotice(timestamp: number): AgentMessage {
	return { role: "user", content: [{ type: "text", text: INTERRUPTED_TURN_NOTICE }], timestamp };
}
