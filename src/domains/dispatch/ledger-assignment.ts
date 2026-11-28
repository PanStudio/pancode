// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * A logical dispatch read from the agent ledger (agentives D3, spec 10 R13). The assignment is the chain of attempts
 * one task took under one id: the first attempt's run, which every retry names as its `member.join.alias`. A retry
 * held for its launch is an attempt on that task with no run yet, so the chain stays running until its last attempt
 * ends, whether a run ended it or nothing ever ran.
 */
import { type AttemptView, type CollectiveView, foldLedger, heldLedger, readLedgerSource } from "../agentives/index.js";
import type { AssignmentStatus } from "./assignment.js";
import { assignmentStatusForOutcome } from "./outcome.js";
import type { RunLedgerLocator } from "./types.js";

export interface LedgerAssignment {
	assignmentId: string;
	/** Run ids of the attempts that ended, in order. */
	attempts: string[];
	/** The run that answers for the assignment; null while it runs. */
	terminalRunId: string | null;
	status: AssignmentStatus;
}

/** The collective a run's locator names, from this process's held ledger or else the ledger on disk. */
export function ledgerCollective(locator: RunLedgerLocator): CollectiveView | undefined {
	const held = heldLedger(locator.ledger);
	if (held !== undefined) return held.collective(locator.collective);
	return foldLedger(readLedgerSource(locator.ledger).entries).collectives.find((view) => view.id === locator.collective);
}

function endedStatus(end: NonNullable<AttemptView["end"]>): AssignmentStatus {
	if (end.noRun === "queue-timeout") return "timed_out";
	return end.outcome === "abandoned" ? "failed" : assignmentStatusForOutcome(end.outcome);
}

/**
 * The assignment the run or queued id `id` belongs to, from the collective its run's locator names. Null when the run
 * never joined a ledger seat, so a caller reads the run itself.
 */
export function ledgerAssignment(id: string, locator: RunLedgerLocator | null | undefined): LedgerAssignment | null {
	if (!locator) return null;
	const view = ledgerCollective(locator);
	const hit = view?.attempts.find((attempt) => attempt.run === id || attempt.alias === id);
	if (view === undefined || hit === undefined) return null;
	const assignmentId = hit.alias ?? (hit.run as string);
	// A contest seats every candidate on one task, each in its own slot, and a retry keeps its candidate's slot.
	const chain = view.attempts.filter((attempt) =>
		attempt.run === undefined
			? hit.task !== undefined && attempt.task === hit.task && attempt.slot === hit.slot
			: (attempt.alias ?? attempt.run) === assignmentId,
	);
	const attempts = chain.flatMap((attempt) =>
		attempt.end !== undefined && attempt.run !== undefined ? [attempt.run] : [],
	);
	const last = chain.at(-1);
	if (last?.end === undefined || chain.some((attempt) => attempt.end === undefined)) {
		return { assignmentId, attempts, terminalRunId: null, status: "running" };
	}
	return { assignmentId, attempts, terminalRunId: attempts.at(-1) ?? assignmentId, status: endedStatus(last.end) };
}
