// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Broker outcomes on the agent ledger (agentives D4). The grant broker and its bound private channel stay the authority
 * for every request; a run seated in a collective also has each outcome recorded on that collective, for the member it
 * asked for, so every view folds grant states from one place and a collective's pending requests are discoverable from
 * its ledger. The entry carries the request id, tool, action class and state only: never the attempt token, the
 * argument digest, the effect or a decision's reason.
 */
import { type GrantFact, recordGrant } from "../agentives/index.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import type { GrantRecord } from "./grant-broker.js";
import type { RunLedgerLocator } from "./types.js";

/**
 * The ledger state a broker record shows. Executing is not a ledger state; the request stays authorized until it ends.
 * Only an execution the worker confirmed is completed (spec 2.3); a completion it could not confirm is failed. A
 * cancellation (the run, session or channel went away) is revoked.
 */
function ledgerGrantState(record: Pick<GrantRecord, "state" | "execution">): GrantFact["state"] | null {
	switch (record.state) {
		case "pending":
		case "authorized":
		case "denied":
		case "expired":
			return record.state;
		case "executing":
			return null;
		case "completed":
			return record.execution === "executed" ? "completed" : "failed";
		case "canceled":
			return "revoked";
	}
}

/** Record one broker transition on the seat the run's registry row names. A run outside any collective records nothing. */
export function projectGrant(
	record: GrantRecord,
	locatorOf: (runId: string) => RunLedgerLocator | null | undefined,
): void {
	const state = ledgerGrantState(record);
	if (state === null) return;
	try {
		const seat = locatorOf(record.runId);
		if (seat === null || seat === undefined) return;
		recordGrant(seat, { request: record.requestId, tool: record.tool, actionClass: record.actionClass, state });
	} catch (error) {
		reportDispatchDiagnostic(`grant ${record.requestId} on the ledger`, error);
	}
}
