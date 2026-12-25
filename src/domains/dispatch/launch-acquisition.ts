// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { CapacityAdmissionController } from "./admission.js";
import { createLeaseSlotGuard } from "./admission.js";
import type { CapacityLease } from "./capacity-lease.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import type { RunRegistry } from "./state.js";

interface LaunchAcquisitionInput {
	admit(): Promise<CapacityLease>;
	controller: Pick<CapacityAdmissionController, "release" | "releaseAssignment">;
	requireLedger(): RunRegistry;
	/** False for an attempt with lineage: its assignment belongs to the root, and its lease to its member. */
	ownsAssignment: boolean;
	/** This attempt starts its member, so a launch failure releases the member's lease; a retry's chain settles it. */
	startsMember?: boolean;
	signal?: AbortSignal | undefined;
	/** The admission checks that the wait for the slot may have outdated. */
	recheck?: (() => Promise<void>) | undefined;
}

export interface LaunchAcquisition {
	readonly lease: CapacityLease;
	readonly ledger: RunRegistry;
	/** The assignment, under `assignmentId` after any rename, owns the lease; its settlement releases it. */
	adopt(assignmentId: string): void;
	/** Hand back a slot no assignment owns yet. Idempotent. */
	release(): void;
	/** Release what the launch holds, the slot its assignment adopted included. Never throws. */
	fail(): void;
}

/**
 * The capacity lease, its slot guard and the ledger for a native or ACP launch. Every failure from admission until the
 * run settles itself goes through `fail`, so no slot stays held with no run behind it.
 */
export async function acquireLaunch(input: LaunchAcquisitionInput): Promise<LaunchAcquisition> {
	const lease = await input.admit();
	const slot = createLeaseSlotGuard(input.controller, lease.leaseId, !input.ownsAssignment);
	let adoptedAs: string | null = null;
	let failed = false;
	const fail = (): void => {
		if (failed) return;
		failed = true;
		try {
			slot.release();
		} catch (releaseError) {
			reportDispatchDiagnostic(`release capacity for lease ${lease.leaseId}`, releaseError);
		}
		const owner = input.ownsAssignment ? adoptedAs : input.startsMember === true ? lease.assignmentId : null;
		if (owner !== null) {
			try {
				input.controller.releaseAssignment(owner);
			} catch (releaseError) {
				reportDispatchDiagnostic(`release capacity for assignment ${owner}`, releaseError);
			}
		}
	};
	let ledger: RunRegistry;
	try {
		await input.recheck?.();
		input.signal?.throwIfAborted();
		ledger = input.requireLedger();
	} catch (error) {
		fail();
		throw error;
	}
	return {
		lease,
		ledger,
		adopt: (assignmentId) => {
			adoptedAs = assignmentId;
			slot.transferToAssignment();
		},
		release: () => slot.release(),
		fail,
	};
}
