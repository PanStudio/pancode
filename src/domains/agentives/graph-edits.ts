// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Host graph-edit helpers for R3 (spec 5.2): atomic `graph.revise` application and `graph.propose` refusal on a held
 * ledger without mutating existing `host.ts` helpers.
 */
import { sha256Hex } from "../../core/hash.js";
import type { BodyOf, LedgerEntry, LedgerTaskDef } from "../../lib/worker-wire/agentives.js";
import { checkGraphEdit } from "./admission.js";
import type { CollectiveView, GraphProposalView } from "./fold.js";
import { AgentLedgerError } from "./store.js";
import { hostLedger } from "./writer-registry.js";

export interface ReviseGraphInput {
	ledger: string;
	collective: string;
	add?: ReadonlyArray<{
		task?: string;
		title: string;
		dependsOn?: ReadonlyArray<string>;
		writes?: ReadonlyArray<string>;
		brief: string;
	}>;
	revise?: ReadonlyArray<{
		task: string;
		base: number;
		title: string;
		dependsOn: ReadonlyArray<string>;
		writes: ReadonlyArray<string>;
		brief: string;
		onRunning: "refuse" | "restart";
	}>;
	cancel?: ReadonlyArray<string>;
	rewire?: ReadonlyArray<{ task: string; base: number; dependsOn: ReadonlyArray<string> }>;
	refs?: ReadonlyArray<string>;
	approval?: string;
	plan?: string;
}

export type ReviseGraphResult =
	| { ok: true; entry: LedgerEntry; addedTasks: ReadonlyArray<string>; view: CollectiveView }
	| { ok: false; reason: string };

function briefDigest(brief: string): string {
	return /^[0-9a-f]{64}$/u.test(brief) ? brief : sha256Hex(brief);
}

/**
 * Validate and record one atomic `graph.revise` entry on an open collective.
 * Allocates fresh ledger task ids for any added tasks without explicit ids, checks whole-edit admission, and flushes.
 */
export async function reviseCollectiveGraph(input: ReviseGraphInput): Promise<ReviseGraphResult> {
	const ledger = await hostLedger(input.ledger);
	const view = ledger.collective(input.collective);
	if (view === undefined) return { ok: false, reason: `${input.collective} does not exist` };
	const rawAdd = input.add ?? [];
	const needIds = rawAdd.filter((item) => item.task === undefined).length;
	const freshIds = needIds > 0 ? ledger.nextTaskIds(needIds) : [];
	let freshCursor = 0;
	const add: BodyOf<"graph.revise">["add"] = rawAdd.map((item) => {
		const task = item.task ?? (freshIds[freshCursor++] as string);
		const def: LedgerTaskDef = {
			title: item.title,
			dependsOn: [...(item.dependsOn ?? [])],
			writes: [...(item.writes ?? [])],
			brief: briefDigest(item.brief),
		};
		return { task, def };
	});
	const revise: BodyOf<"graph.revise">["revise"] = (input.revise ?? []).map((item) => ({
		task: item.task,
		base: item.base,
		onRunning: item.onRunning,
		def: {
			title: item.title,
			dependsOn: [...item.dependsOn],
			writes: [...item.writes],
			brief: briefDigest(item.brief),
		},
	}));
	const rewire: BodyOf<"graph.revise">["rewire"] = (input.rewire ?? []).map((item) => ({
		task: item.task,
		base: item.base,
		dependsOn: [...item.dependsOn],
	}));
	const cancel = [...(input.cancel ?? [])];
	const body: BodyOf<"graph.revise"> = {
		kind: "graph.revise",
		add,
		revise,
		cancel,
		rewire,
		...(input.approval === undefined ? {} : { approval: input.approval }),
		...(input.plan === undefined ? {} : { plan: input.plan }),
	};
	const refusal = checkGraphEdit(view, body);
	if (refusal !== null) return { ok: false, reason: refusal };
	try {
		const entry = ledger.record({
			collective: input.collective,
			body,
			...(input.refs !== undefined && input.refs.length > 0 ? { refs: [...input.refs] } : {}),
		});
		await ledger.flush();
		const nextView = ledger.collective(input.collective) ?? view;
		return { ok: true, entry, addedTasks: add.map((item) => item.task), view: nextView };
	} catch (error) {
		if (error instanceof AgentLedgerError) return { ok: false, reason: error.message };
		throw error;
	}
}

export type RefuseProposalResult = { ok: true; entryId: string } | { ok: false; reason: string };

/**
 * Refuse a member's pending `graph.propose` with a reason from coordinator ingress (main or operator).
 * Recorded as a coord-authored failed review citing the proposal so the pending decision settles.
 */
export async function refuseGraphProposal(input: {
	ledger: string;
	collective: string;
	proposalId: string;
	reason: string;
	principal?: "main" | "operator";
}): Promise<RefuseProposalResult> {
	const reason = input.reason.trim();
	if (reason.length === 0) return { ok: false, reason: "refusing a graph.propose requires a non-empty reason" };
	const ledger = await hostLedger(input.ledger);
	const view = ledger.collective(input.collective);
	if (view === undefined) return { ok: false, reason: `${input.collective} does not exist` };
	if (view.close !== undefined) return { ok: false, reason: `collective ${input.collective} is closed` };
	const proposal = view.board.proposals.find((candidate) => candidate.id === input.proposalId);
	if (proposal === undefined) return { ok: false, reason: `${input.proposalId} does not exist` };
	if (proposal.status !== "pending") {
		return { ok: false, reason: `proposal ${input.proposalId} is already ${proposal.status}` };
	}
	const admitted = ledger.propose(
		{ principal: input.principal ?? "main" },
		{
			collective: input.collective,
			refs: [input.proposalId],
			body: { kind: "review", passed: false, evidence: reason },
		},
	);
	if (!admitted.ok) return { ok: false, reason: admitted.reason };
	await ledger.flush();
	return { ok: true, entryId: admitted.entry.id };
}

/** Pending `graph.propose` entries awaiting main or operator admission/refusal. */
export function pendingGraphProposals(view: CollectiveView): ReadonlyArray<GraphProposalView> {
	return view.board.proposals.filter((proposal) => proposal.status === "pending");
}
