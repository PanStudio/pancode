// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { type CheckoutRootLookup, createAsyncCheckoutRootLookup } from "../../tools/task-worktree.js";
import { asDispatchAdmissionError } from "./admission-error.js";
import { admitAttemptRoute, delegateToAcpPeer, openAttemptAdmission } from "./attempt-admit.js";
import { createAttemptFold } from "./attempt-fold.js";
import { failAttemptSeat, seatRequest } from "./attempt-ledger.js";
import { prepareAttemptWorker } from "./attempt-prepare.js";
import { createAttemptReceiptDraft } from "./attempt-receipt.js";
import { openAttemptRun } from "./attempt-run.js";
import { startAttemptSettlement } from "./attempt-settle.js";
import { spawnAttemptWorker } from "./attempt-spawn.js";
import type { NativeAttemptState } from "./attempt-state.js";
import type { AdmissionOrderTicket } from "./bundle-capacity.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import type { ProbeClaim } from "./bundle-types.js";
import type { DispatchAdmissionObserver, DispatchPreparationOptions, DispatchRequest } from "./contract.js";
import type { BatchVerificationGate } from "./host-verification.js";
import type { RunResult } from "./types.js";
import { prelaunchNativeWorker, spawnNativeWorker } from "./worker-spawn.js";

export function createNativeAttempt(rt: DispatchRuntime) {
	async function admitDispatchAttempt(
		req: DispatchRequest,
		probeClaims: ProbeClaim[],
		observer?: DispatchAdmissionObserver,
		preparation?: DispatchPreparationOptions,
		settlement?: BatchVerificationGate,
		checkoutRoot?: CheckoutRootLookup,
		admissionTicket?: AdmissionOrderTicket,
	): Promise<{
		runId: string;
		events: AsyncIterableIterator<unknown>;
		finalPromise: Promise<RunResult>;
		effectiveRequest: DispatchRequest;
	}> {
		// Filled phase by phase; each phase reads only what an earlier one set.
		const attempt = {} as NativeAttemptState;
		attempt.admissionTicket = admissionTicket;
		attempt.checkoutRoot = checkoutRoot ?? (await createAsyncCheckoutRootLookup([req.cwd ?? process.cwd()]));
		let openedAttempt: ReturnType<typeof openAttemptAdmission> & NativeAttemptState;
		try {
			openedAttempt = Object.assign(
				attempt,
				openAttemptAdmission(rt, attempt, req, probeClaims, observer, preparation, settlement),
			);
		} catch (error) {
			throw asDispatchAdmissionError(error, preparation?.signal?.aborted === true);
		}
		const delegated = await delegateToAcpPeer(rt, openedAttempt);
		if (delegated !== undefined) return delegated;
		// Seated before capacity admission, so a request that times out in the queue ends its attempt there.
		attempt.ledgerSeat = await seatRequest(openedAttempt.req);
		const runningAttempt = await (async () => {
			try {
				let admittedRoute: Awaited<ReturnType<typeof admitAttemptRoute>>;
				try {
					admittedRoute = await admitAttemptRoute(rt, openedAttempt);
				} catch (error) {
					throw asDispatchAdmissionError(error, preparation?.signal?.aborted === true);
				}
				const admittedAttempt = Object.assign(openedAttempt, admittedRoute);
				// The run holds its capacity lease, so its process may start; a local one loads its modules meanwhile.
				if (
					rt.core.spawnWorker === spawnNativeWorker &&
					admittedAttempt.placed.kind === "local" &&
					admittedAttempt.placement?.spawn === undefined &&
					admittedAttempt.lifecycle.settings?.safety.workerIsolation !== "process"
				)
					attempt.prelaunched = prelaunchNativeWorker(admittedAttempt.lifecycle.cwd);
				const preparedAttempt = Object.assign(admittedAttempt, await prepareAttemptWorker(rt, admittedAttempt));
				const spawnedAttempt = Object.assign(preparedAttempt, await spawnAttemptWorker(rt, preparedAttempt));
				const foldingAttempt = Object.assign(spawnedAttempt, createAttemptFold(rt, spawnedAttempt));
				return Object.assign(foldingAttempt, await openAttemptRun(rt, foldingAttempt));
			} catch (error) {
				attempt.prelaunched?.discard();
				// The seat has no run that will seal; its attempt ends here.
				failAttemptSeat(attempt.ledgerSeat, error, preparation?.signal?.aborted);
				throw error;
			}
		})();
		const finalizingAttempt = Object.assign(runningAttempt, createAttemptReceiptDraft(rt, runningAttempt));
		return await startAttemptSettlement(rt, finalizingAttempt);
	}

	return {
		admitDispatchAttempt,
	};
}
