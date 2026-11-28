// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { heldLedger, openCollectives, readLedgerSource, workerPage } from "../domains/agentives/index.js";
import type { DispatchContract } from "../domains/dispatch/contract.js";
import { dispatchOwnerOf, dispatchOwnership } from "../domains/dispatch/ownership.js";
import { mergeFlowRestrictions } from "../domains/safety/index.js";
import { createLedgerTool } from "./ledger.js";
import type { RegistryDeps } from "./registry/contract.js";
import type { ToolSpec } from "./tool-spec.js";

/** The newest open collective on a ledger this process holds, which is where main's posts go. */
function openCollectiveOf(id: string): string | null {
	const ledger = heldLedger(id);
	return ledger === undefined ? null : (openCollectives(ledger)[0] ?? null);
}

export function createSessionLedgerTool(dispatch: DispatchContract, flow?: RegistryDeps["flow"]): ToolSpec {
	return createLedgerTool({
		resolveLedger(runId) {
			const owner = dispatchOwnerOf(dispatch);
			const ownership = dispatchOwnership(owner);
			const runs = dispatch.listRuns().filter((run) => ownership.ownsRun(run) && run.projection?.ledgerId);
			const selected = runId === undefined ? undefined : runs.find((run) => run.id === runId);
			const active = [
				...new Set(runs.flatMap((run) => (run.projection?.ledgerId ? [run.projection.ledgerId] : []))),
			].filter((id) => openCollectiveOf(id) !== null);
			const id = runId === undefined ? (active.length === 1 ? active[0] : undefined) : selected?.projection?.ledgerId;
			if (!id) return null;
			return {
				scope() {
					const collective = openCollectiveOf(id);
					return collective === null ? null : { collective };
				},
				read() {
					const source = readLedgerSource(id);
					if (source.entries.length === 0) return null;
					const page = workerPage(source, { role: "coord", flowAdmits: () => true }, 0, Number.POSITIVE_INFINITY);
					return {
						open: openCollectiveOf(id) !== null,
						watermark: page.head,
						entries: page.entries,
						flows: page.flows,
						self: "main",
					};
				},
				post(proposal, flowRestrictions) {
					const refusal = flow?.refusal();
					if (refusal) return { ok: false, reason: "unavailable", detail: refusal };
					const ledger = heldLedger(id);
					if (ledger === undefined) return { ok: false, reason: "closed", detail: `agent ledger ${id} is not held` };
					const carried = mergeFlowRestrictions(flow?.carried(), flowRestrictions);
					const admitted = ledger.propose({ principal: "main" }, proposal, carried ?? undefined);
					return admitted.ok
						? { ok: true, id: admitted.entry.id }
						: { ok: false, reason: admitted.code, detail: admitted.reason };
				},
			};
		},
	});
}
