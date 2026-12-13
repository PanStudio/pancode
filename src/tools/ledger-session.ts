// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { heldLedger, readLedgerSource, workerPage } from "../domains/agentives/index.js";
import type { LedgerBoardRef } from "../domains/dispatch/agent-ledger.js";
import type { DispatchContract } from "../domains/dispatch/contract.js";
import { dispatchOwnerOf, dispatchOwnership } from "../domains/dispatch/ownership.js";
import { mergeFlowRestrictions } from "../domains/safety/index.js";
import type { BuiltinToolSurface } from "./builtin-tool-catalog.js";
import { createLedgerTool } from "./ledger.js";
import type { RegistryDeps } from "./registry/contract.js";

/** Whether this process holds the board's ledger with that collective still open, which is where main's posts go. */
function boardOpen(board: LedgerBoardRef): boolean {
	const view = heldLedger(board.ledger)?.collective(board.collective);
	return view !== undefined && view.close === undefined;
}

export function createSessionLedgerTool(dispatch: DispatchContract, flow?: RegistryDeps["flow"]): BuiltinToolSurface {
	return createLedgerTool({
		resolveLedger(runId) {
			const owner = dispatchOwnerOf(dispatch);
			const ownership = dispatchOwnership(owner);
			const boards = dispatch.listRuns().flatMap((run) => {
				const board = run.projection?.board;
				return board && ownership.ownsRun(run) ? [{ run: run.id, board }] : [];
			});
			const active = [
				...new Map(
					boards.filter(({ board }) => boardOpen(board)).map(({ board }) => [`${board.ledger}:${board.collective}`, board]),
				).values(),
			];
			const board =
				runId === undefined
					? active.length === 1
						? active[0]
						: undefined
					: boards.find((candidate) => candidate.run === runId)?.board;
			if (board === undefined) return null;
			const id = board.ledger;
			return {
				scope() {
					return boardOpen(board) ? { collective: board.collective } : null;
				},
				read() {
					const source = readLedgerSource(id);
					const page = workerPage(source, { role: "coord", flowAdmits: () => true }, 0, Number.POSITIVE_INFINITY);
					const entries = page.entries.filter((entry) => entry.collective === board.collective);
					if (entries.length === 0) return null;
					return { open: boardOpen(board), watermark: page.head, entries, flows: page.flows, self: "main" };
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
