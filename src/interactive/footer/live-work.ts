// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { AgentStatus } from "../status/index.js";

/** Whole elapsed milliseconds of the current phase; a tool's elapsed is its own call's. */
export function phaseElapsedMs(status: AgentStatus, now: number): number {
	// The phase's own start: `is writing · 23s` once carried the whole turn's time into a reply under a second old.
	const start =
		status.phase === "tool_running"
			? (status.toolStartedAt ?? status.phaseSince ?? status.since)
			: (status.phaseSince ?? status.since);
	return start > 0 ? Math.max(0, now - start) : 0;
}
