// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { AgentStatusChangedPayload } from "./telemetry/live-events.js";
import { ToolNames } from "./tool-names.js";

/** PanCode's own agent state, mapped from the interactive status machine: herdr's pane state (SA-3) and OSC 7501. */
export function selfStateFor(
	phase: AgentStatusChangedPayload["phase"],
	toolName?: string,
): "working" | "blocked" | "idle" {
	// `ended` is the settle step on the way back to idle, so both read idle.
	if (phase === "idle" || phase === "ended") return "idle";
	if (phase === "tool_blocked" || toolName === ToolNames.AskUser) return "blocked";
	return "working";
}
