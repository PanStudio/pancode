// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Ledger seams for the dispatch modes. Each call opens one collective on its session's ledger: a serialized one whose
 * attempts take coord-only seats, or a peers one whose members share a board. A collective whose runs outlive the call
 * (backgrounded or detached) closes when they settle, so none stays open after its work is done.
 */
import {
	closeCollective,
	openCollective,
	openPeerCollective,
	type PeerCollective,
	skipTasks,
} from "../domains/agentives/index.js";
import type { DispatchRequest } from "../domains/dispatch/contract.js";
import { reportDispatchDiagnostic } from "../domains/dispatch/dispatch-diagnostic.js";

/**
 * The serialized forms (sequential, pipeline, a lone task): the host records the collective, its graph and each
 * attempt, and no member reads a board. A ledger that cannot be opened leaves the runs unseated; requests that already
 * sit in a collective keep theirs.
 */
export async function openSerializedLedger(
	ledger: string,
	requests: ReadonlyArray<DispatchRequest>,
	origin: string,
	pipeline: boolean,
): Promise<PeerCollective | null> {
	if (requests.some((request) => request.ledger !== undefined || request.seat !== undefined)) return null;
	try {
		return await openCollective({
			ledger,
			origin,
			tasks: requests.map((request, index) => ({
				title: request.agentId,
				brief: request.task,
				...(pipeline && index > 0 ? { dependsOn: [index - 1] } : {}),
			})),
			policy: {
				form: "serialized",
				audience: "all",
				carry: pipeline ? "output" : "none",
				failure: pipeline ? "halt-on-quality" : "continue",
				settle: { kind: "all" },
				workers: 1,
			},
		});
	} catch (error) {
		reportDispatchDiagnostic(`open the ${origin} collective`, error);
		return null;
	}
}

export function seatSerialized(
	collective: PeerCollective | null,
	requests: ReadonlyArray<DispatchRequest>,
): DispatchRequest[] {
	if (collective === null) return [...requests];
	return requests.map((request, index) => ({
		...request,
		seat: { id: collective.ledger, collective: collective.collective, task: collective.tasks[index] as string },
	}));
}

/** The peers collective a concurrent fan-out shares: one task per request, its agent names it, its task is the brief. */
export function openPeerLedger(
	ledger: string,
	requests: ReadonlyArray<DispatchRequest>,
	origin: string,
	writers?: number,
	envelope?: Parameters<typeof openPeerCollective>[0]["envelope"],
): Promise<PeerCollective> {
	return openPeerCollective({
		ledger,
		origin,
		tasks: requests.map((request) => ({ title: request.agentId, brief: request.task })),
		...(writers === undefined ? {} : { writers }),
		...(envelope === undefined ? {} : { envelope }),
	});
}

/** Each request carries its own task on the collective; its attempts take seats on admission. */
export function seatRequests(collective: PeerCollective, requests: ReadonlyArray<DispatchRequest>): DispatchRequest[] {
	return requests.map((request, index) => ({
		...request,
		ledger: { id: collective.ledger, collective: collective.collective, task: collective.tasks[index] as string },
	}));
}

/**
 * Close a collective whose runs settle after the call returns. Tasks the call will never start are skipped now, so
 * the close records the collective as the partial work it was.
 */
export function closeWhenSettled(
	collective: PeerCollective,
	settled: Promise<unknown>,
	unstarted: ReadonlyArray<string> = [],
): void {
	try {
		skipTasks(collective.ledger, collective.collective, unstarted, "unneeded");
	} catch (error) {
		reportDispatchDiagnostic("record a backgrounded collective's unstarted tasks", error);
	}
	void settled
		.then(
			() => undefined,
			() => undefined,
		)
		.then(() => closeCollective(collective.ledger, collective.collective))
		.catch((error: unknown) => reportDispatchDiagnostic("close a backgrounded collective", error));
}
