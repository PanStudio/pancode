// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Session accounting reads linked call-journal facts only, retries included (#434). The ledger is the conversation:
 * it says which calls a branch's turns made, and never what they used or cost, so a call no journal holds is not
 * measured.
 */

import type { ResponseModelIdObservation } from "../../core/response-model-id.js";
import type { EventPayload } from "../../core/telemetry/events.js";
import type { CallTotals } from "../telemetry/folds.js";

/** One attempt projected from the journal; every quantity is a fact sum (#434). */
export interface LedgerUsageCall {
	callId?: string;
	attemptId?: string;
	/** The attempt's fold. */
	facts?: CallTotals;
	usageFacts?: CallTotals["usage"];
	callOutcome?: "success" | "error" | "aborted";
	compactionOutcome?: EventPayload<"compaction.settled">["outcome"] | "unknown";
	providerId: string;
	/** Model id the accounting row uses, or `unknown` when an observed response omitted it. */
	attributedModelId: string;
	/** The id the session asked for (the configured model, or the message's own `model`). */
	requestedModelId: string;
	/** Direct presence observation, with the pre-#193 difference-only shape labeled separately. */
	responseModelIdObservation: ResponseModelIdObservation;
}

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
