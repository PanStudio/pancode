// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { SessionContract, SessionEntryInput } from "./contract.js";

/** Initial `thinkingLevelChange` entry written into a fresh session's ledger. */
export function initialThinkingLevelEntry(thinkingLevel: string, effectiveLevel?: string): SessionEntryInput {
	const clamped = effectiveLevel !== undefined && effectiveLevel !== thinkingLevel;
	return {
		kind: "thinkingLevelChange",
		parentTurnId: null,
		thinkingLevel: clamped ? effectiveLevel : thinkingLevel,
		configurationInitial: true,
		...(clamped ? { requestedThinkingLevel: thinkingLevel } : {}),
	};
}

/**
 * Record thinking-level transitions once per effective change (#423). The session's first row records `effectiveLevel`,
 * the level the route clamped the selection to, so replay, `sessions` and fork never start the session at a level its
 * route does not support; the selection rides along so repeating it adds no row (bt-37).
 */
export function appendSessionThinkingLevel(
	session: SessionContract | undefined,
	thinkingLevel: string,
	parentTurnId: string | null,
	effectiveLevel?: string,
): void {
	if (!session?.current()) return;
	const previous = session
		.readEntries()
		.filter((entry) => entry.kind === "thinkingLevelChange")
		.at(-1);
	if (
		previous?.kind === "thinkingLevelChange" &&
		(previous.thinkingLevel === thinkingLevel || previous.requestedThinkingLevel === thinkingLevel)
	)
		return;
	session.appendEntry(
		previous === undefined
			? { ...initialThinkingLevelEntry(thinkingLevel, effectiveLevel), parentTurnId }
			: { kind: "thinkingLevelChange", parentTurnId, thinkingLevel },
	);
	session.flushAppends?.();
}
