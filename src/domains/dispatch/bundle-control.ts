// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { resolveGuardrail } from "../../core/guardrails.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { forkParentSessionId } from "../session/fork-journal.js";
import { activeRunAborted } from "./active-run-state.js";
import { AdmissionCanceledError } from "./admission-error.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import type { ActiveRun } from "./bundle-types.js";
import type { AbortReason, DispatchRequest } from "./contract.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import { ledgerAssignment } from "./ledger-assignment.js";
import { sessionAncestorIds } from "./ownership.js";
import type { RunLineage, RunResult } from "./types.js";

interface ControlAttempt {
	id: string;
	root: string;
	chain: ControlAttempt[];
	lineage: RunLineage;
	reservation: DispatchRequest["reservation"];
	maxRetries: number;
	receipt?: RunResult;
}

export function createControlRoots(rt: DispatchRuntime) {
	const { options } = rt;
	const { assignments } = rt.core;
	const controlAttempts = new Map<string, ControlAttempt>();
	// A shared lineage stays ambiguous even after one of its members is collected (#26).
	const lineages = new Map<string, { sole: string | null; members: number }>();
	/** Late steering needs identities, not the receipts or reservation objects (#26). */
	const recent = new Map<string, string | null>();
	const remember = (id: string, root: string | null): void => {
		recent.delete(id);
		recent.set(id, root);
		if (recent.size > resolveGuardrail("maxDispatchRuns")) {
			const oldest = recent.keys().next().value;
			if (oldest !== undefined) {
				recent.delete(oldest);
				steerCanceledRoots.delete(oldest);
			}
		}
	};
	const cancellations = new Map<string, AbortController>();
	const cancellationReasons = new Map<string, AbortReason>();
	function cancellationFor(root: string): AbortController {
		let controller = cancellations.get(root);
		if (!controller) {
			controller = new AbortController();
			cancellations.set(root, controller);
		}
		return controller;
	}
	function recordCancellation(root: string, reason?: AbortReason): void {
		if (reason !== undefined && !cancellationReasons.has(root)) cancellationReasons.set(root, reason);
		cancellationFor(root).abort(new AdmissionCanceledError(reason?.detail));
	}
	function cancellationReason(root: string): AbortReason | undefined {
		return cancellationReasons.get(root);
	}
	function clearCancellation(root: string): void {
		if (!controlAttempts.has(root)) {
			cancellations.delete(root);
			cancellationReasons.delete(root);
		}
	}
	/** Control roots the dispatching session canceled through the steer tool (ns:61). */
	const steerCanceledRoots = new Set<string>();
	const memberWork = new Map<string, Set<Promise<unknown>>>();
	const controlRootOf = (runId: string, fallback = runId): string =>
		controlAttempts.get(runId)?.root ?? recent.get(runId) ?? fallback;

	function retireMember(root: string): void {
		const first = controlAttempts.get(root);
		if (!first || memberWork.has(root) || first.chain.some((attempt) => rt.runs.active.has(attempt.id))) return;
		const assignment = first.lineage.rootRunId;
		const lineage = lineages.get(assignment);
		if (lineage) lineage.members--;
		if (lineage?.members === 0) {
			lineages.delete(assignment);
			if (assignment !== root) remember(assignment, lineage.sole);
		}
		for (const attempt of first.chain) {
			if (attempt.id !== root) remember(attempt.id, root);
			controlAttempts.delete(attempt.id);
		}
		cancellations.delete(root);
		cancellationReasons.delete(root);
		if (steerCanceledRoots.has(root)) remember(root, root);
	}

	function trackMemberWork(runId: string, operation: Promise<unknown>): void {
		const root = controlRootOf(runId);
		const work = memberWork.get(root) ?? new Set<Promise<unknown>>();
		memberWork.set(root, work);
		work.add(operation);
		const settled = (): void => {
			work.delete(operation);
			if (work.size !== 0) return;
			memberWork.delete(root);
			const first = controlAttempts.get(root);
			if (first?.lineage.depth === 0 && assignments.get(first.lineage.rootRunId)?.terminalReceipt) retireMember(root);
		};
		operation.then(settled, settled);
	}

	/** The attempt `lineage` continues, if any. */
	function continuedAttempt(req: DispatchRequest, lineage: RunLineage) {
		const parent = lineage.parentRunId === null ? undefined : controlAttempts.get(lineage.parentRunId);
		// Repair ordinals and fleet ancestry do not establish a retry. Only a
		// known consecutive attempt of the same reservation member can do so.
		const continuesParent =
			parent !== undefined &&
			parent.lineage.rootRunId === lineage.rootRunId &&
			parent.lineage.depth === lineage.depth &&
			parent.lineage.attempt + 1 === lineage.attempt &&
			parent.reservation?.ownerId === req.reservation?.ownerId &&
			parent.reservation?.memberId === req.reservation?.memberId;
		return continuesParent ? parent : undefined;
	}

	/**
	 * The control root attempt `runId` of `req` runs under, known before it launches: its parent's when it continues
	 * a member, else its own id. A member's capacity lease is keyed by it.
	 */
	function controlRootForAttempt(req: DispatchRequest, runId: string): string {
		return req.lineage ? (continuedAttempt(req, req.lineage)?.root ?? runId) : runId;
	}

	function lineageFor(req: DispatchRequest, runId: string): RunLineage {
		const lineage = req.lineage ? { ...req.lineage } : { parentRunId: null, rootRunId: runId, attempt: 0, depth: 0 };
		const parent = continuedAttempt(req, lineage);
		if (!parent) {
			const group = lineages.get(lineage.rootRunId);
			if (group) {
				group.members++;
				group.sole = null;
			} else {
				lineages.set(lineage.rootRunId, { sole: recent.has(lineage.rootRunId) ? null : runId, members: 1 });
			}
		}
		const attempt: ControlAttempt = {
			id: runId,
			root: parent?.root ?? runId,
			chain: parent?.chain ?? [],
			lineage,
			reservation: req.reservation,
			maxRetries: parent !== undefined ? parent.maxRetries : rt.retry.assignmentPolicyFor(req).maxRetries,
		};
		attempt.chain.push(attempt);
		controlAttempts.set(runId, attempt);
		return lineage;
	}

	function assignmentRootFor(id: string): string {
		if (assignments.get(id) !== null) return id;
		const live = rt.runs.active.get(id);
		if (live) return live.lineage.rootRunId;
		const local = controlAttempts.get(id)?.lineage.rootRunId ?? recent.get(id);
		if (local != null) return local;
		// After restart the ledger's attempt chain identifies the logical
		// assignment; a receipt's root may instead name its main host run.
		const row = rt.runs.ledger?.get(id) ?? null;
		return ledgerAssignment(id, row?.ledgerLocator)?.assignmentId ?? row?.lineage?.rootRunId ?? id;
	}

	/**
	 * A renewal found a member's lease gone from the shared store, so its slot
	 * may already run someone else's worker. The lease is keyed by the member's
	 * control root, which reaches its live attempt, its queued retry and a retry
	 * still in admission, and leaves finalization, receipts and settlement to
	 * their usual owners; its siblings hold leases of their own and keep running.
	 * A run that starts after this is stopped where it enters `active`, through
	 * `lostLeaseDetail`.
	 */
	function stopLostCapacityOwner(controlRoot: string, detail: string): void {
		// A member whose first attempt never reached a run has nothing to stop.
		if (!controlAttempts.has(controlRoot)) return;
		// An aborted run already carries its cause and its retries are refused; a run on its merge card has no worker
		// left. Aborting again would relabel or cancel work that holds no endpoint slot. A run that is sealing or was
		// killed for a stall cannot be stopped again and keeps its own outcome, but the abort refuses its retries.
		const current = currentAssignmentRun(controlRoot);
		if (current !== null && (activeRunAborted(current.state) || current.state.at === "card")) return;
		try {
			rt.contract.contract.abort(controlRoot, { cause: "capacity", detail });
		} catch (error) {
			reportDispatchDiagnostic(`stop member ${controlRoot} after lost capacity`, error);
		}
	}

	function controlRootFor(id: string): string {
		const exact = controlAttempts.get(id);
		if (exact) return exact.root;
		const group = lineages.get(id);
		const root = group ? group.sole : recent.get(id);
		if (root === null) {
			throw new Error(`dispatch: '${id}' names multiple fleet members; use a concrete member or assignment id`);
		}
		if (root !== undefined) return root;
		// A finished member without a ledger seat must never target another member via its published fleet ancestry.
		const row = rt.runs.ledger?.get(id);
		if (row?.lineage && row.lineage.depth > 0) return ledgerAssignment(id, row.ledgerLocator)?.assignmentId ?? id;
		return assignmentRootFor(id);
	}

	function currentAssignmentRun(id: string): ActiveRun | null {
		// An exact live attempt is authoritative even if a sibling has a higher
		// attempt ordinal. Completed IDs may follow only their own retry chain.
		const exact = rt.runs.active.get(id);
		if (exact !== undefined) return exact;
		const rootRunId = controlRootFor(id);
		const chain = controlAttempts.get(rootRunId)?.chain;
		if (!chain) return null;
		for (let i = chain.length - 1; i >= 0; i--) {
			const attempt = chain[i];
			const run = attempt && rt.runs.active.get(attempt.id);
			if (run) return run;
		}
		return null;
	}

	// A fork's lineage never changes once stamped, so each complete chain is read
	// from disk once; owner() runs on every turn end and wake poll.
	const ancestorChains = new Map<string, string[]>();
	const ownerAncestors = (sessionId: string): string[] => {
		const parentSessionId = options?.getSessionParentId?.() ?? null;
		if (parentSessionId === null) return [];
		const key = `${sessionId}\0${parentSessionId}`;
		const cached = ancestorChains.get(key);
		if (cached !== undefined) return cached;
		// Through a deleted ancestor too, by its telemetry journal's fork record (FL-14).
		const chain = sessionAncestorIds(sessionId, parentSessionId, (id) => forkParentSessionId(pancodeStateDir(), id));
		ancestorChains.set(key, chain);
		return chain;
	};

	return {
		assignmentRootFor,
		cancellationFor,
		cancellationReason,
		clearCancellation,
		controlAttempts,
		controlRootFor,
		controlRootForAttempt,
		controlRootOf,
		recordCancellation,
		retireMember,
		currentAssignmentRun,
		lineageFor,
		memberWork,
		ownerAncestors,
		steerCanceledRoots,
		stopLostCapacityOwner,
		trackMemberWork,
	};
}
