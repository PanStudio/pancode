// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { AgentStatusChangedPayload } from "./telemetry/live-events.js";

/** PanCode's own agent state, mapped from the interactive status machine: herdr's pane state (SA-3) and OSC 7501. */
export function selfStateFor(phase: AgentStatusChangedPayload["phase"]): "working" | "blocked" | "idle" {
	if (phase === "tool_blocked") return "blocked";
	// `ended` is the settle step on the way back to idle, so both read idle.
	return phase === "idle" || phase === "ended" ? "idle" : "working";
}
