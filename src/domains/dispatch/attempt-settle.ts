// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { moveActiveRun } from "./active-run-state.js";
import { gradeAttemptResult } from "./attempt-grade.js";
import { landAttemptWorktree } from "./attempt-land.js";
import { sealAttemptReceipt } from "./attempt-seal.js";
import type { AttemptSettlementState, FinalizingAttempt } from "./attempt-state.js";
import { verifyAttemptOnHost } from "./attempt-verify.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import type { RunResult } from "./types.js";

export async function startAttemptSettlement(rt: DispatchRuntime, attempt: FinalizingAttempt) {
	const { activeRun, closeRunJournal, envelope, eventPump, finalPromise, finalizing, launch, req, runningRowPersisted } =
		attempt;

	(async (): Promise<RunResult> => {
		try {
			// Filled phase by phase; each phase reads only what an earlier one set.
			const settling = {} as AttemptSettlementState;
			const gradedSettlement = Object.assign(settling, await gradeAttemptResult(rt, attempt, settling));
			const verifiedSettlement = Object.assign(gradedSettlement, await verifyAttemptOnHost(rt, attempt, gradedSettlement));
			verifiedSettlement.refreshCancellation();
			const landedSettlement = Object.assign(
				verifiedSettlement,
				await landAttemptWorktree(rt, attempt, verifiedSettlement),
			);
			landedSettlement.refreshCancellation();
			moveActiveRun(activeRun, { type: "seal" });
			return await sealAttemptReceipt(rt, attempt, landedSettlement);
		} catch (error) {
			await rt.runs.failFinalization(finalizing, attempt, error);
			throw error;
		} finally {
			// A terminal seal that did not land fails the run, after its slot is released (#434).
			try {
				await closeRunJournal();
			} finally {
				attempt.unsubscribeAgentLedger?.();
				launch.release();
			}
		}
	})().then(attempt.resolveFinal, attempt.rejectFinal);

	// Return the handle once the running row is durable (#428).
	await rt.runs.activateRun(activeRun, launch.lease.leaseId, runningRowPersisted);
	attempt.enforceEnvelopeTokenShare();

	return {
		runId: envelope.id,
		events: eventPump.events,
		finalPromise,
		effectiveRequest: req,
	};
}
