// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Detached batches on the ledger (D2): marking a collective detached, the first collector, and telling the owning
 * session that another one collected it. Each write takes the host writer for one flush and releases it again.
 */
import type { BodyOf } from "../../lib/worker-wire/agentives.js";
import type { CollectiveView } from "./fold.js";
import { oneLine } from "./host.js";
import type { AgentLedger } from "./ledger.js";
import { AgentLedgerError } from "./store.js";
import { heldLedger, hostLedger, readCollective, releaseHostLedger } from "./writer-registry.js";

/** Marker written in `collective.collect.session` when a sessionless process (e.g. `pancode fleet`) collects. */
export const SESSIONLESS_COLLECTOR = "(sessionless)";

type DetachCollectiveInput = Omit<BodyOf<"collective.detach">, "kind">;

async function withCollectiveWrite<T>(ledgerId: string, action: (ledger: AgentLedger) => T, root?: string): Promise<T> {
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const ledger = await hostLedger(ledgerId, root);
		let flushed = false;
		try {
			const result = action(ledger);
			await ledger.flush();
			flushed = true;
			return result;
		} catch (error) {
			const fenced = error instanceof AgentLedgerError && error.code === "fenced";
			if (!fenced || attempt === 1) throw error;
		} finally {
			// Release only when no open collective remains; a fenced writer is always dropped by releaseHostLedger.
			if (flushed || heldLedger(ledgerId, root)?.state !== "open") {
				await releaseHostLedger(ledgerId, root);
			}
		}
	}
	throw new Error(`unreachable: ledger write retry exhausted for ${ledgerId}`);
}

/**
 * Mark a collective as a detached batch (either detached from the start or converted mid-flight). Idempotent: an
 * already-detached collective keeps its original detachment facts.
 */
export async function detachCollective(
	ledgerId: string,
	collective: string,
	input: DetachCollectiveInput = {},
	root?: string,
): Promise<CollectiveView | undefined> {
	await withCollectiveWrite(
		ledgerId,
		(ledger) => {
			const view = ledger.collective(collective);
			if (view === undefined || view.detached !== undefined || ledger.state !== "open") return;
			ledger.record({
				collective,
				body: {
					kind: "collective.detach",
					...(input.batchId !== undefined ? { batchId: oneLine(input.batchId, 128) } : {}),
					...(input.session !== undefined ? { session: oneLine(input.session, 128) } : {}),
					...(input.cwd !== undefined ? { cwd: oneLine(input.cwd, 400) } : {}),
					...(input.runs !== undefined
						? {
								runs: input.runs.slice(0, 64).map((run) => ({
									runId: oneLine(run.runId, 128),
									assignmentId: oneLine(run.assignmentId, 128),
									agentId: oneLine(run.agentId, 200),
								})),
							}
						: {}),
				},
			});
		},
		root,
	);
	return readCollective(ledgerId, collective, root);
}

/**
 * Record `collective.collect` (first collector wins). If the owning session re-collects a collective that another
 * session (a fork) already collected, record `collective.told` so the owner is not reminded again.
 */
export async function collectCollective(
	ledgerId: string,
	collective: string,
	collectorSessionId?: string | null,
	root?: string,
	delivery?: { prepare: boolean; canReplace(session: string): boolean },
): Promise<CollectiveView | undefined> {
	const collector =
		collectorSessionId !== undefined && collectorSessionId !== null && collectorSessionId.length > 0
			? oneLine(collectorSessionId, 128)
			: null;
	await withCollectiveWrite(
		ledgerId,
		(ledger) => {
			const view = ledger.collective(collective);
			if (view === undefined || ledger.state !== "open") return;
			const session = collector ?? SESSIONLESS_COLLECTOR;
			if (view.collectedBy === undefined) {
				// Recheck inside the writer: two forks may both have seen an abandoned preparation (#16).
				if (view.pendingCollector === session && delivery?.prepare) return;
				if (
					view.pendingCollector !== undefined &&
					view.pendingCollector !== session &&
					!delivery?.canReplace(view.pendingCollector)
				)
					return;
				ledger.record({
					collective,
					body: { kind: "collective.collect", session, ...(delivery?.prepare ? { pending: true } : {}) },
				});
				return;
			}
			if (delivery?.prepare) return;
			const ownerSession = view.detached?.session ?? null;
			if (
				collector !== null &&
				ownerSession !== null &&
				collector === ownerSession &&
				view.collectedBy !== collector &&
				!view.told
			) {
				ledger.record({ collective, body: { kind: "collective.told" } });
			}
		},
		root,
	);
	return readCollective(ledgerId, collective, root);
}

/** Record `collective.told` once the owning session has learned that another session collected the collective. */
export async function tellCollectiveOwner(ledgerId: string, collective: string, root?: string): Promise<void> {
	await withCollectiveWrite(
		ledgerId,
		(ledger) => {
			const view = ledger.collective(collective);
			if (view === undefined || view.told || ledger.state !== "open") return;
			ledger.record({ collective, body: { kind: "collective.told" } });
		},
		root,
	);
}
