// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { admitAcpDelegation } from "./acp-attempt-admit.js";
import { openAcpRun } from "./acp-attempt-run.js";
import { settleAcpRun } from "./acp-attempt-settle.js";
import { spawnAcpPeer } from "./acp-attempt-spawn.js";
import type { AcpDelegationState } from "./acp-attempt-state.js";
import { asDispatchAdmissionError, DispatchAdmissionError } from "./admission-error.js";
import { failAttemptSeat, seatRequest } from "./attempt-ledger.js";
import type { AdmissionOrderTicket } from "./bundle-capacity.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import type { ProbeClaim } from "./bundle-types.js";
import type { DispatchAdmissionObserver, DispatchPreparationOptions, DispatchRequest } from "./contract.js";
import type { EffectiveSettings } from "./envelope-stage.js";
import type { RouteResolutionSummary } from "./route-decision.js";
import type { RunPhaseMarks, RunResult } from "./types.js";

export function createAcpDelegation(rt: DispatchRuntime) {
	async function dispatchAcpDelegation(
		req: DispatchRequest,
		settings: EffectiveSettings,
		timing: RunPhaseMarks,
		routeResolution: RouteResolutionSummary,
		probeClaims: ProbeClaim[],
		observer?: DispatchAdmissionObserver,
		hostRun?: DispatchPreparationOptions["hostRun"],
		signal?: AbortSignal,
		admissionTicket?: AdmissionOrderTicket,
	): Promise<{
		runId: string;
		events: AsyncIterableIterator<unknown>;
		finalPromise: Promise<RunResult>;
	}> {
		// Filled phase by phase; each phase reads only what an earlier one set.
		const delegation = {} as AcpDelegationState;
		delegation.ledgerSeat = await seatRequest(req);
		let running: Parameters<typeof settleAcpRun>[1];
		try {
			const limits = delegation.ledgerSeat?.ledger.collective(delegation.ledgerSeat.ref.collective)?.policy.limits;
			if (
				limits !== undefined &&
				(limits.deadlineAt !== undefined || limits.tokens !== undefined || limits.runs !== undefined)
			) {
				throw new DispatchAdmissionError(
					"dispatch: ACP delegation cannot join a collective with envelope limits (deadline_ms, tokens, or runs); use native workers",
				);
			}
			let admittedPayload: Awaited<ReturnType<typeof admitAcpDelegation>>;
			try {
				admittedPayload = await admitAcpDelegation(
					rt,
					delegation,
					req,
					settings,
					timing,
					routeResolution,
					probeClaims,
					observer,
					hostRun,
					signal,
					admissionTicket,
				);
			} catch (error) {
				throw asDispatchAdmissionError(error, signal?.aborted === true);
			}
			const admitted = Object.assign(delegation, admittedPayload);
			const spawned = Object.assign(admitted, await spawnAcpPeer(rt, admitted, signal));
			running = Object.assign(spawned, await openAcpRun(rt, spawned));
		} catch (error) {
			// Admission, spawn or run setup threw: no run will seal, so the seat's attempt ends here.
			failAttemptSeat(delegation.ledgerSeat, error, signal?.aborted);
			throw error;
		}
		return await settleAcpRun(rt, running);
	}

	return {
		dispatchAcpDelegation,
	};
}
