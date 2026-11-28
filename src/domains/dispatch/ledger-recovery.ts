// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { registeredLiveOwner } from "../../lib/heartbeat/live-owner.js";
import { closeCollective, endSeat, hostLedger, releaseHostLedger } from "../agentives/index.js";
import { readSettledRun } from "../telemetry/index.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import { isOpenRunRow } from "./orphan-recovery.js";
import type { RunRegistry } from "./state.js";

const SETTLEMENT_DIGEST = /^[0-9a-f]{64}$/u;

/**
 * End the agent-ledger attempts of the runs startup recovery settled, each with its run's settled outcome and the
 * digest of that record, and close every collective they sat on once none of its runs is still open: the host that
 * opened it died, so nothing else ever would. A session another live process holds is left to that process, and a
 * sessionless ledger to whoever opened it, since a second writer on a ledger fences the first.
 */
export async function endRecoveredAttempts(
	runs: RunRegistry,
	runIds: Iterable<string>,
	stateDir: string,
): Promise<void> {
	const collectives = new Map<string, { ledger: string; collective: string }>();
	for (const runId of runIds) {
		const row = runs.get(runId) ?? undefined;
		const locator = row?.ledgerLocator;
		if (
			row === undefined ||
			!locator ||
			isOpenRunRow(row) ||
			row.sessionId === null ||
			registeredLiveOwner(row.sessionId) !== null
		)
			continue;
		collectives.set(`${locator.ledger}\n${locator.collective}`, locator);
	}
	for (const { ledger: ledgerId, collective } of collectives.values()) {
		try {
			const ledger = await hostLedger(ledgerId);
			const view = ledger.collective(collective);
			const closable = view !== undefined && view.close === undefined && ledger.state === "open";
			let live = false;
			for (const attempt of closable ? view.attempts : []) {
				if (attempt.end !== undefined || attempt.run === undefined) continue;
				const row = runs.get(attempt.run) ?? undefined;
				if (row !== undefined && isOpenRunRow(row)) {
					live = true;
					continue;
				}
				const settled = readSettledRun(stateDir, attempt.run)?.settled;
				endSeat(ledger, collective, {
					member: attempt.member,
					attempt: attempt.id,
					run: attempt.run,
					outcome: settled?.outcome ?? row?.outcome ?? "abandoned",
					...(settled !== undefined && SETTLEMENT_DIGEST.test(settled.digest) ? { settlement: settled.digest } : {}),
				});
			}
			await (closable && !live ? closeCollective(ledgerId, collective) : releaseHostLedger(ledgerId));
		} catch (error) {
			reportDispatchDiagnostic(`end the recovered attempts on agent ledger ${ledgerId}`, error);
		}
	}
}
