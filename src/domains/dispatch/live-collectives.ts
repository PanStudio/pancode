// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * In-process registry of live open collectives driven by `executePlan` (R3, spec 5.2).
 * `dispatch` adds tasks and `steer` revises, cancels, or admits/refuses `graph.propose` proposals through this handle,
 * which serializes edits and hands committed splices to the scheduler's one safe-point path.
 */
import type { CollectiveView, RefuseProposalResult } from "../agentives/index.js";
import type { DispatchRequest } from "./contract.js";
import type { ExecutionPlan, ExecutionPlanAgentStep } from "./execution-plan.js";

export interface LiveGraphAddTask {
	step: ExecutionPlanAgentStep;
	request?: DispatchRequest;
}

export interface LiveGraphReviseTask {
	/** Plan step id or ledger task id (`t1`, ...). */
	stepId: string;
	baseRev: number;
	task?: string;
	dependencies?: ReadonlyArray<string>;
	writes?: ReadonlyArray<string>;
	checks?: ReadonlyArray<string>;
	onRunning?: "refuse" | "restart";
}

export interface LiveGraphRewireTask {
	/** Plan step id or ledger task id (`t1`, ...). */
	stepId: string;
	baseRev: number;
	dependencies: ReadonlyArray<string>;
}

export interface LiveGraphEditApproval {
	basis: "operator" | "yolo" | "read-only";
	requestId?: string;
}

export interface LiveGraphCancelTask {
	/** Plan step id or ledger task id (`t1`, ...). */
	stepId: string;
	baseRev?: number;
}

export interface LiveGraphEditRequest {
	add?: ReadonlyArray<LiveGraphAddTask>;
	revise?: ReadonlyArray<LiveGraphReviseTask>;
	rewire?: ReadonlyArray<LiveGraphRewireTask>;
	/** Plan step ids or ledger task ids to cancel (optionally with expected base revision). */
	cancel?: ReadonlyArray<string | LiveGraphCancelTask>;
	/** Proposal entry ids cited in `graph.revise` `refs`. */
	refs?: ReadonlyArray<string>;
	approval?: LiveGraphEditApproval;
}

export type LiveGraphEditResult =
	| {
			ok: true;
			entryId: string;
			planHash: string;
			added: ReadonlyArray<{ stepId: string; taskId: string }>;
			revised: ReadonlyArray<{ stepId: string; taskId: string; rev: number; restarted: boolean }>;
			rewired: ReadonlyArray<{ stepId: string; taskId: string; rev: number }>;
			cancelled: ReadonlyArray<{ stepId: string; taskId: string }>;
	  }
	| { ok: false; reason: string };

export interface LiveCollectiveSnapshot {
	collectiveId: string;
	ledgerId: string;
	plan: ExecutionPlan;
	view: CollectiveView | undefined;
	taskByStep: ReadonlyMap<string, string>;
	stepByTask: ReadonlyMap<string, string>;
	runningSteps: ReadonlySet<string>;
	settledSteps: ReadonlySet<string>;
	readOnlyPlan: boolean;
}

export interface LiveCollectiveHandle {
	readonly collectiveId: string;
	readonly ledgerId: string;
	readonly readOnlyPlan: boolean;
	readonly ownerSessionId: string | null;
	planHash(): string;
	snapshot(): LiveCollectiveSnapshot;
	resolveStepId(stepOrTaskId: string): string | null;
	applyEdit(edit: LiveGraphEditRequest): Promise<LiveGraphEditResult>;
	refuseProposal(proposalId: string, reason: string, principal?: "main" | "operator"): Promise<RefuseProposalResult>;
}

export interface LiveCollectiveRegistry {
	register(handle: LiveCollectiveHandle): void;
	unregister(collectiveId: string, ledgerId?: string): void;
	/** Look up an open collective by collective id (`c1`), `ledger:collective`, `ledger/collective`, or unique ledger id. */
	get(id: string): LiveCollectiveHandle | null;
	findByRunId(runId: string): LiveCollectiveHandle | null;
	bindRun(collectiveKey: string, runId: string): void;
	unbindRun(runId: string): void;
	list(): ReadonlyArray<LiveCollectiveHandle>;
}

function keyOf(ledgerId: string, collectiveId: string): string {
	return `${ledgerId}:${collectiveId}`;
}

export function createLiveCollectiveRegistry(): LiveCollectiveRegistry {
	const handles = new Map<string, LiveCollectiveHandle>();
	const runToKey = new Map<string, string>();
	return {
		register(handle) {
			handles.set(keyOf(handle.ledgerId, handle.collectiveId), handle);
		},
		unregister(collectiveId, ledgerId) {
			if (ledgerId !== undefined) {
				const key = keyOf(ledgerId, collectiveId);
				handles.delete(key);
				for (const [runId, owner] of runToKey) if (owner === key) runToKey.delete(runId);
				return;
			}
			for (const [key, handle] of handles) {
				if (handle.collectiveId === collectiveId) {
					handles.delete(key);
					for (const [runId, owner] of runToKey) if (owner === key) runToKey.delete(runId);
				}
			}
		},
		get(rawId) {
			const id = rawId.trim();
			if (id.length === 0) return null;
			const exact = handles.get(id);
			if (exact !== undefined) return exact;
			const matches = [...handles.values()].filter(
				(handle) =>
					handle.collectiveId === id ||
					handle.ledgerId === id ||
					keyOf(handle.ledgerId, handle.collectiveId) === id ||
					`${handle.ledgerId}/${handle.collectiveId}` === id,
			);
			return matches.length === 1 ? (matches[0] ?? null) : null;
		},
		findByRunId(runId) {
			const key = runToKey.get(runId);
			return key === undefined ? null : (handles.get(key) ?? null);
		},
		bindRun(collectiveKey, runId) {
			if (handles.has(collectiveKey)) runToKey.set(runId, collectiveKey);
		},
		unbindRun(runId) {
			runToKey.delete(runId);
		},
		list() {
			return [...handles.values()];
		},
	};
}
