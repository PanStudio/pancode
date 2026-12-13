// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Batch dispatch: admits each request of a batch through the bundle's dispatch, shares one verification
 * barrier and prompt-prefix stagger across them, and merges their event streams into one batch stream.
 * Lifted from createDispatchBundle; the bundle passes dispatch, its contract and the settings reader.
 */

import type {
	DispatchAdmissionObserver,
	DispatchContract,
	DispatchPrefixGroup,
	DispatchPreparationOptions,
	DispatchRequest,
} from "./contract.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import type { EffectiveSettings } from "./envelope-stage.js";
import { type BatchVerificationGate, createBatchVerificationGate } from "./host-verification.js";
import { releaseDispatchReservationMemberAsync } from "./reservation-store.js";
import type { RunResult } from "./types.js";

/** What a batch dispatch reads from the dispatch bundle; createDispatchBundle passes its own. */
interface DispatchBatchScope {
	getEffectiveSettings: () => EffectiveSettings;
	dispatch: (
		req: DispatchRequest,
		observer?: DispatchAdmissionObserver,
		preparation?: DispatchPreparationOptions,
		settlement?: BatchVerificationGate,
	) => Promise<{ runId: string; events: AsyncIterableIterator<unknown>; finalPromise: Promise<RunResult> }>;
	contract: DispatchContract;
}

function mergeBatchEvents(
	batchId: string,
	handles: ReadonlyArray<{
		runId: string;
		agentId: string;
		events: AsyncIterableIterator<unknown>;
		finalPromise: Promise<RunResult>;
	}>,
): AsyncIterableIterator<unknown> {
	return (async function* batchEvents(): AsyncIterableIterator<unknown> {
		const readers = new Map<
			string,
			{
				handle: (typeof handles)[number];
				next: Promise<IteratorResult<unknown>>;
			}
		>();
		for (const handle of handles) {
			readers.set(handle.runId, { handle, next: handle.events.next() });
		}
		while (readers.size > 0) {
			const race = [...readers.entries()].map(async ([runId, reader]) => ({
				runId,
				result: await reader.next,
			}));
			const { runId, result } = await Promise.race(race);
			const reader = readers.get(runId);
			if (!reader) continue;
			if (result.done) {
				readers.delete(runId);
				continue;
			}
			reader.next = reader.handle.events.next();
			yield {
				type: "batch_run_event",
				batchId,
				runId,
				agentId: reader.handle.agentId,
				event: result.value,
			};
		}
	})();
}

export async function dispatchBatch(
	{
		contract,
		dispatch,
		getEffectiveSettings,
	}: Pick<DispatchBatchScope, "contract" | "dispatch" | "getEffectiveSettings">,
	reqs: ReadonlyArray<DispatchRequest>,
	preparation?: DispatchPreparationOptions,
): Promise<{
	batchId: string;
	assignmentIds: ReadonlyArray<string>;
	events: AsyncIterableIterator<unknown>;
	finalPromise: Promise<ReadonlyArray<RunResult>>;
}> {
	if (reqs.length === 0) throw new Error("dispatch: batch requires at least one request");
	// Two or more concurrent workers share one checkout, so a declared check
	// run while a sibling is still editing judges a tree neither worker
	// authored. The barrier only exists when there is both something to verify
	// and something that could race it; a one-request batch and a batch with no
	// declared check keep today's per-run path exactly.
	const settlement =
		reqs.length > 1 && reqs.some((req) => (req.resolvedVerification?.length ?? 0) > 0)
			? createBatchVerificationGate()
			: undefined;
	// Workers that share a prompt prefix start after the first one streams, so they read its cache entry.
	const prefixGroups =
		reqs.length > 1 && getEffectiveSettings()?.fleet.staggerSharedPrefix === true
			? new Map<string, DispatchPrefixGroup>()
			: undefined;
	const staggered = prefixGroups === undefined ? preparation : { ...preparation, prefixGroups };
	const releaseGroups = (): void => {
		for (const group of prefixGroups?.values() ?? []) group.release();
	};
	// A follower's handle returns at admission and only its worker start holds, so admission never waits on a leader.
	const handles: Array<Awaited<ReturnType<typeof dispatch>> & { agentId: string }> = [];
	try {
		for (const req of reqs) {
			const handle = await dispatch(req, undefined, staggered, settlement);
			handles.push({ ...handle, agentId: req.agentId });
		}
	} catch (error) {
		// Held followers start (and are aborted unless detached) at once rather than waiting out the cap.
		releaseGroups();
		if (preparation?.detached === true) {
			// Detached workers that already started outlive the dispatching turn; leave them running.
			for (const handle of handles) {
				handle.finalPromise.catch(() => {});
			}
			// Release held reservation members for requests that were not started, because an earlier
			// sibling may have consumed its slot and prevented rollbackUnconsumed from rolling back.
			for (const unstarted of reqs.slice(handles.length)) {
				if (unstarted.reservation === undefined || unstarted.lineage !== undefined) continue;
				try {
					await releaseDispatchReservationMemberAsync(unstarted.reservation.ownerId, unstarted.reservation.memberId);
				} catch (releaseError) {
					reportDispatchDiagnostic(`release reservation member ${unstarted.reservation.memberId}`, releaseError);
				}
			}
		} else {
			for (const handle of handles) {
				try {
					contract.abort(handle.runId);
				} catch {
					// best-effort cleanup for partially admitted batches
				}
			}
		}
		throw error;
	}
	const batchId = `batch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
	const assignmentIds = handles.map((handle) => handle.runId);
	const finalPromise = Promise.all(handles.map((handle) => handle.finalPromise));
	// Only this batch's runs hold, so no group's cap timer outlives the batch's runs.
	if (prefixGroups !== undefined)
		void Promise.allSettled(handles.map((handle) => handle.finalPromise)).then(releaseGroups);
	return {
		batchId,
		assignmentIds,
		events: mergeBatchEvents(batchId, handles),
		finalPromise,
	};
}
