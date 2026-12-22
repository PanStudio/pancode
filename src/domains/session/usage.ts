// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Session accounting reads linked call-journal facts only, retries included (#434). The ledger is the conversation:
 * it says which calls a branch's turns made, and never what they used or cost, so a call no journal holds is not
 * measured.
 */

/** The connection and model a session ran under before any modelChange row. */
export interface SessionUsageDefaults {
	/** The state root whose telemetry journal holds `sessionId`'s calls; without it nothing is measured. */
	journalStateDir?: string;
	connection?: string | null;
	model?: string | null;
	sessionId?: string | null;
}

/**
 * Coverage labels preserve the distinction between unknown and never sent (#430), in the one form every usage line
 * ends on: `2 calls had no usage data` (F4).
 */
export function usageCoverageLabel(unknownCalls: number, neverSentCalls = 0): string {
	const calls = (n: number) => `${n.toLocaleString("en-US")} call${n === 1 ? "" : "s"}`;
	const never = neverSentCalls > 0 ? `${calls(neverSentCalls)} never sent` : null;
	if (unknownCalls === 0) return never ?? "";
	return [`${calls(unknownCalls)} had no usage data`, never].filter((part) => part !== null).join(", ");
}
