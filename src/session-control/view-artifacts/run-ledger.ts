// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../core/type-guards.js";
import type { DispatchOwnership } from "../../domains/dispatch/ownership.js";
import { dispatchOwnership, sessionAncestorIds } from "../../domains/dispatch/ownership.js";
import type { RunEnvelope } from "../../domains/dispatch/types.js";
import { listRunEvidence } from "../../domains/evidence/run-evidence.js";
import type { RunEvidence } from "../../domains/evidence/types.js";
import { forkParentSessionId } from "../../domains/session/fork-journal.js";
import type { ArtifactProviderDeps } from "../view-artifacts.js";

export function runLedgerPath(stateDir: string): string {
	return join(stateDir, "runs.json");
}

function readRunLedger(stateDir: string): RunEnvelope[] {
	try {
		const raw = readFileSync(runLedgerPath(stateDir), "utf8").trim();
		if (raw.length === 0) return [];
		const parsed = JSON.parse(raw) as unknown;
		return Array.isArray(parsed) ? (parsed.filter(isRecord) as unknown as RunEnvelope[]) : [];
	} catch {
		return [];
	}
}

/**
 * The session the overlay was opened in, as ownership.ts reads it. The run
 * ledger, run journals, and evidence bundles are machine-wide, so every category
 * built from them keeps only what this session or this project produced.
 */
function viewOwnership(deps: ArtifactProviderDeps): DispatchOwnership {
	const sessionId = deps.sessionMeta?.id ?? null;
	// A fork lists what its ancestors dispatched, as monitor reads it (FL-14).
	const ancestorSessionIds =
		sessionId === null
			? []
			: sessionAncestorIds(sessionId, deps.sessionMeta?.parentSessionId, (id) => forkParentSessionId(deps.stateDir, id));
	return dispatchOwnership({
		sessionId,
		cwd: deps.sessionMeta?.cwd ?? process.cwd(),
		...(ancestorSessionIds.length > 0 ? { ancestorSessionIds } : {}),
	});
}

function allRunEnvelopes(deps: ArtifactProviderDeps): RunEnvelope[] {
	// The in-process dispatch ledger only sees runs created by this process.
	// A headless `pancode run` in another process writes runs.json and run journals
	// directly, so every listing re-reads the disk ledger and merges runs the
	// in-memory mirror has not hydrated.
	let fromMemory: RunEnvelope[] = [];
	try {
		fromMemory = [...(deps.dispatch?.listRuns() ?? [])];
	} catch {
		fromMemory = [];
	}
	const seen = new Set(fromMemory.map((env) => env.id));
	const fromDisk = readRunLedger(deps.stateDir).filter((env) => !seen.has(env.id));
	return [...fromMemory, ...fromDisk];
}

export function listRunEnvelopes(deps: ArtifactProviderDeps): RunEnvelope[] {
	const ownership = viewOwnership(deps);
	return allRunEnvelopes(deps).filter((env) => ownership.seesRun(env));
}

/**
 * Finished runs whose ledger rows the bounded run ledger has dropped while their sealed scopes remain (#434). Each is
 * visible by the session its journal names or the workspace its sealed assessment records, as a ledger row would be.
 */
export async function retainedRunEvidence(deps: ArtifactProviderDeps): Promise<RunEvidence[]> {
	const known = new Set(allRunEnvelopes(deps).map((env) => env.id));
	const ownership = viewOwnership(deps);
	let runs: RunEvidence[];
	try {
		runs = await listRunEvidence(deps.stateDir, (runId) => known.has(runId));
	} catch {
		// An unreadable run store retains nothing beyond what the ledger lists.
		return [];
	}
	return runs.filter(
		(run) =>
			(run.settled !== null || run.integrity.state === "failed") &&
			ownership.seesRun({ sessionId: run.sessionId, cwd: run.cwd ?? "" }),
	);
}
