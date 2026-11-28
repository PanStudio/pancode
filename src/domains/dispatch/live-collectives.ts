// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * In-process registry of live open collectives driven by `executePlan` (R3, spec 5.2).
 * `dispatch` adds tasks and `steer` revises, cancels, or admits/refuses `graph.propose` proposals through this handle,
 * which serializes edits and hands committed splices to the scheduler's one safe-point path.
 */
import type { RefuseProposalResult } from "../agentives/index.js";
import type { DispatchRequest } from "./contract.js";
import type { ExecutionPlanAgentStep } from "./execution-plan.js";
import { withDispatchIntentWriteRoots } from "./intent.js";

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

export interface LiveCollectiveHandle {
	readonly collectiveId: string;
	readonly ledgerId: string;
	readonly ownerSessionId: string | null;
	applyEdit(edit: LiveGraphEditRequest): Promise<LiveGraphEditResult>;
	refuseProposal(proposalId: string, reason: string, principal?: "main" | "operator"): Promise<RefuseProposalResult>;
}

export interface LiveCollectiveRegistry {
	register(handle: LiveCollectiveHandle): void;
	unregister(collectiveId: string, ledgerId: string): void;
	/** Look up an open collective by collective id (`c1`), `ledger:collective`, `ledger/collective`, or unique ledger id. */
	get(id: string): LiveCollectiveHandle | null;
	findByRunId(runId: string): LiveCollectiveHandle | null;
	bindRun(collectiveKey: string, runId: string): void;
	unbindRun(runId: string): void;
}

/**
 * The open collective `target` names, when the calling session may edit its graph. A collective started by another
 * session refuses; a caller with no session (a host-owned call) may edit any.
 */
export function editableCollective(
	registry: LiveCollectiveRegistry | undefined,
	target: { collective: string } | { runId: string },
	callerSession: string | null,
): { ok: true; handle: LiveCollectiveHandle } | { ok: false; reason: string } {
	if (registry === undefined)
		return { ok: false, reason: "live collective graph edits are not available in this context" };
	const handle = "collective" in target ? registry.get(target.collective) : registry.findByRunId(target.runId);
	if (handle === null) {
		const named = "collective" in target ? `collective '${target.collective}'` : `run '${target.runId}'`;
		return { ok: false, reason: `${named} is not an open editable collective in this session` };
	}
	if (handle.ownerSessionId !== null && callerSession !== null && handle.ownerSessionId !== callerSession) {
		return {
			ok: false,
			reason: `collective '${handle.collectiveId}' belongs to another session; only the owning session can edit its graph`,
		};
	}
	return { ok: true, handle };
}

type EditConfirmation = { actionClass: string; requestId: string } | undefined;

/**
 * Who approves a live edit: the operator's confirmation of this call, then yolo autonomy, then the read-only exemption
 * the controller re-checks against the edit's scope. Undefined leaves the edit unapproved.
 */
export function liveEditApproval(confirmed: EditConfirmation, autonomy: string, readOnly: true): LiveGraphEditApproval;
export function liveEditApproval(
	confirmed: EditConfirmation,
	autonomy: string,
	readOnly: boolean,
): LiveGraphEditApproval | undefined;
export function liveEditApproval(
	confirmed: EditConfirmation,
	autonomy: string,
	readOnly: boolean,
): LiveGraphEditApproval | undefined {
	if (confirmed?.actionClass === "dispatch") return { basis: "operator", requestId: confirmed.requestId };
	if (autonomy === "yolo") return { basis: "yolo" };
	return readOnly ? { basis: "read-only" } : undefined;
}

/** The request a live revise leaves for a step: its new brief, and the new write scope when the edit set one. */
export function revisedStepRequest(
	request: DispatchRequest,
	step: ExecutionPlanAgentStep,
	change: { task?: string; writes?: ReadonlyArray<string> },
): DispatchRequest {
	const next: DispatchRequest = { ...request, task: change.task ?? step.task };
	if (change.writes === undefined) return next;
	if (request.intent !== undefined) next.intent = withDispatchIntentWriteRoots(request.intent, change.writes);
	if (change.writes.length > 0) {
		next.writeRoots = [...change.writes];
	} else {
		delete next.writeRoots;
		next.readOnly = true;
	}
	return next;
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
			const key = keyOf(ledgerId, collectiveId);
			handles.delete(key);
			for (const [runId, owner] of runToKey) if (owner === key) runToKey.delete(runId);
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
	};
}
