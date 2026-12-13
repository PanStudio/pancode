// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The worker runs `/share` chooses from, for a host with no chat panel.
 *
 * The terminal folds the dispatch lifecycle into worker blocks through
 * {@link createWorkerStream} and `/share` reads those blocks back. An ACP host
 * has the same bus and the same receipts but no transcript, so it folds the
 * same events into the same stream and keeps only the states, in the order
 * their runs started. Nothing is rendered and nothing is persisted here.
 */

import type { TelemetryHub } from "../core/telemetry/hub.js";
import { readWorkerRunResultFacts } from "./worker-run-results.js";
import {
	type AgentTraitLookup,
	createWorkerStream,
	type WorkerEntryState,
	type WorkerRunResultReader,
	type WorkerStreamChange,
} from "./worker-stream.js";

/** Runs older than this are dropped; `/share` picks from the most recent anyway. */
const MAX_TRACKED_RUNS = 256;

interface WorkerRunLedger {
	/** Settled and running assignments, oldest first, as the terminal's panel lists them. */
	list(): ReadonlyArray<WorkerEntryState>;
	dispose(): void;
}

export function followWorkerRuns(
	bus: TelemetryHub,
	readResult: WorkerRunResultReader = readWorkerRunResultFacts,
	agentTraits?: AgentTraitLookup,
): WorkerRunLedger {
	const stream = createWorkerStream({ readResult, ...(agentTraits !== undefined ? { agentTraits } : {}) });
	const states = new Map<string, WorkerEntryState>();
	const keep = (change: WorkerStreamChange | null): void => {
		if (change === null) return;
		// A Map keeps first-insertion order, which is the order the runs started.
		states.set(change.entry.assignmentId, change.entry);
		if (states.size <= MAX_TRACKED_RUNS) return;
		// Only settled runs leave: a run still going keeps its routing so its settlement still lands and can be shared.
		for (const [assignmentId, entry] of states) {
			if (states.size <= MAX_TRACKED_RUNS) break;
			if (entry.pending) continue;
			states.delete(assignmentId);
			// The stream holds the run's progress fold and output tail; an evicted run must leave it too.
			stream.forget(assignmentId);
		}
	};
	// `/share` picks from this session's runs: one ACP process serves `session/new` and resumes, and a run of the
	// session it left must not be shared into the next one.
	let currentSessionId: string | null = null;
	const sessionChanged = (sessionId: string | null): void => {
		currentSessionId = sessionId;
		stream.reset();
		states.clear();
	};
	const unsubscribers = [
		bus.subscribe("session.created", ({ sessionId }) => sessionChanged(sessionId)),
		bus.subscribe("session.reattached", ({ sessionId }) => sessionChanged(sessionId)),
		bus.subscribe("session.parked", () => sessionChanged(null)),
		bus.subscribe("run.started", (payload, context) => {
			// A run queued in a session the host has left can still start after it; it is that session's, not this one's.
			// Before any session event the host has not named its session, and every run is kept as before.
			const owner = payload.sessionId ?? context?.sessionId;
			if (owner != null && currentSessionId !== null && owner !== currentSessionId) return;
			keep(stream.started(payload));
		}),
		bus.subscribe("run.progressed", (payload) => keep(stream.progress(payload))),
		bus.subscribe("run.completed", (payload) => keep(stream.completed(payload))),
		bus.subscribe("run.failed", (payload) => keep(stream.failed(payload))),
		bus.subscribe("run.aborted", (payload) => keep(stream.aborted(payload))),
	];
	return {
		list: () => [...states.values()],
		dispose: () => {
			for (const unsubscribe of unsubscribers) unsubscribe();
		},
	};
}
