// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { DomainContext } from "../../core/domain-loader.js";
import { resolveGuardrail } from "../../core/guardrails.js";
import { useMainCacheLaneStore } from "../../engine/ai.js";
import { createStartupRecovery } from "./bundle-recovery.js";
import type { DispatchBundleOptions } from "./bundle-types.js";
import { mainCacheLaneStore } from "./capacity-lease.js";
import { flushDeferredWrites } from "./deferred-writes.js";
import type { EffectiveSettings } from "./envelope-stage.js";
import { agentRoleFactsResolver, agentRunRoles } from "./execution-role.js";
import { sweepDispatchReservationsAtStartup } from "./reservation-store.js";
import { openRunRegistry, type RunRegistry } from "./state.js";

/**
 * What the dispatch domain owns from boot, before its engine (extension.ts) exists: the durable-write tracker, the run
 * ledger, and restart recovery over it. One boot state backs one engine, so recovery has one owner however late the
 * engine loads: createDispatchBundle takes the boot state it is given, and starting it again is a no-op.
 */
export function createDispatchBoot(context: DomainContext, options?: DispatchBundleOptions) {
	// Main sessions claim their cache lanes in the admission store beside the workers' leases (M-11).
	useMainCacheLaneStore(mainCacheLaneStore);
	const config = context.getContract("config");
	const agents = context.getContract("agents");
	const getEffectiveSettings = (): EffectiveSettings => options?.getSettings?.() ?? config?.get();
	const now = options?.now ?? (() => Date.now());
	const durableWrites = new Set<Promise<unknown>>();
	function trackDurableWrite<T>(operation: Promise<T>): Promise<T> {
		durableWrites.add(operation);
		operation.finally(() => durableWrites.delete(operation)).catch(() => {});
		return operation;
	}
	/** A settlement can queue a reservation release as it lands, so loop until none is pending (#428). */
	async function flushDurableWrites(): Promise<void> {
		while (durableWrites.size > 0) await Promise.allSettled([...durableWrites]);
		await flushDeferredWrites();
	}
	const recovery = createStartupRecovery({ options, trackDurableWrite, openRunLedger });
	let ledger: RunRegistry | null = null;
	let ledgerFailure: unknown;
	let started: Promise<void> | null = null;

	/**
	 * Opened by its first reader, at a TUI launch the recovery after the first frame: every row of it is read and
	 * checked. A file that does not read is not tried again in this process; every call throws why.
	 */
	function openRunLedger(): RunRegistry {
		if (ledgerFailure !== undefined) throw ledgerFailure;
		try {
			ledger ??= openRunRegistry({
				get maxRuns() {
					return getEffectiveSettings()?.fleet?.history?.maxRuns ?? resolveGuardrail("maxDispatchRuns");
				},
				agentRoles: (agentId) =>
					agentRunRoles(
						agentId,
						agentRoleFactsResolver((id) => agents?.getSpec(id) ?? null),
					),
			});
		} catch (error) {
			ledgerFailure = error;
			throw error;
		}
		return ledger;
	}

	/** Sweeps orphaned reservations and begins recovery over the ledger once; the promise settles when recovery has. */
	function start(): Promise<void> {
		if (started !== null) return started;
		// No in-memory executor survives a process restart, so every active
		// side-store lease from an earlier bundle is orphaned and must expire. Boot never waits on the admission lock
		// for it (M-35): a held lock leaves the sweep to the first plan admission.
		sweepDispatchReservationsAtStartup(now());
		started = recovery.beginStartupRecovery();
		return started;
	}

	return {
		flushDurableWrites,
		/** Null before start(), and in a TUI whose ledger does not read: no run is live there, so no reader misses a row. */
		get ledger() {
			try {
				return started === null ? null : openRunLedger();
			} catch {
				// The recovery told the person, and openRunLedger() refuses each dispatch with the reason.
				return null;
			}
		},
		openRunLedger,
		recovery,
		start,
		trackDurableWrite,
	};
}

export type DispatchBoot = ReturnType<typeof createDispatchBoot>;
