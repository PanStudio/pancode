// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Value } from "typebox/value";
import {
	type RunLifecycleView,
	runRecordLifecycle,
	runRecordWord,
} from "../../../../../src/core/views/run-lifecycle.js";
import {
	readDispatchHistory,
	readRunHistoryEntries,
	readRunHistoryEntry,
	readRunInspection,
} from "../../../../../src/domains/dispatch/index.js";
import { Id } from "../../../contracts/common.js";
import type { TraceIdentity, TraceRequest, TraceRun, TraceRunStatus } from "../../../contracts/traces.js";
import { AppProblem } from "../../services/problem.js";
import { type EncodedRunListCursor as Entry, parseRunListCursor } from "./storage.js";

/**
 * Trace history over the run journals (#434 §11.3). A run is listed by its journal's last write, newest first, the
 * same key `/api/telemetry/runs` pages by, and joined to the dispatch ledger for the identity a content-free journal
 * does not carry. Every number is the read model's run row.
 */
const writeKey = (writtenMs: number | null) => writtenMs ?? -1;
/** Newest write first, then the higher id: the run journal listing's own order, so both histories agree. */
function newestFirst(a: Entry, b: Entry) {
	return writeKey(b.writtenMs) - writeKey(a.writtenMs) || (a.runId < b.runId ? 1 : a.runId > b.runId ? -1 : 0);
}
function entries(): Entry[] {
	try {
		return readRunHistoryEntries()
			.filter((entry) => Value.Check(Id, entry.runId))
			.map(({ runId, writtenMs }) => ({ runId, writtenMs }))
			.sort(newestFirst);
	} catch {
		throw new AppProblem("unavailable", "The run journal directory cannot be read.");
	}
}

const VIEW_STATUS: Record<RunLifecycleView, TraceRunStatus> = {
	queued: "queued",
	running: "running",
	cancelling: "running",
	done: "success",
	failed: "fail",
	stopped: "fail",
};
function identityOf(row: ReturnType<typeof readDispatchHistory>["rows"][number]): TraceIdentity {
	return {
		agentId: row.agentId,
		task: row.task,
		connectionId: row.connectionId,
		model: row.wireModelId,
		runtimeId: row.runtimeId,
		host: row.host?.id ?? null,
		status: row.status,
		outcome: row.outcome ?? null,
		startedAt: row.startedAt,
		endedAt: row.endedAt,
		sessionId: row.sessionId,
		parentRunId: row.lineage?.parentRunId ?? null,
		rootRunId: row.lineage?.rootRunId ?? null,
	};
}
/** The ledger's status when it holds the run; otherwise the journal's settlement, and unknown until there is one. */
function statusOf(runId: string, identity: TraceIdentity | null, row: TraceRun["telemetry"] | null): TraceRunStatus {
	if (identity) {
		const run = { id: runId, ...identity };
		return runRecordWord(run) === "unknown" ? "unknown" : VIEW_STATUS[runRecordLifecycle(run).view];
	}
	const reason = row?.terminalReason ?? null;
	return reason === null ? "unknown" : reason === "completed" ? "success" : "fail";
}
function matches(query: string, runId: string, identity: TraceIdentity | null): boolean {
	const needle = query.trim().toLowerCase();
	if (!needle) return true;
	const fields = identity
		? [runId, identity.task, identity.agentId, identity.connectionId, identity.model, identity.runtimeId]
		: [runId];
	return fields.some((field) => field.toLowerCase().includes(needle));
}

export class TraceAdapter {
	private historyRows() {
		try {
			return readDispatchHistory().rows;
		} catch (error) {
			throw new AppProblem("unavailable", error instanceof Error ? error.message : String(error));
		}
	}
	private identities(): Map<string, TraceIdentity> {
		return new Map(
			this.historyRows()
				.filter((row) => typeof row.id === "string" && typeof row.task === "string")
				.map((row) => [row.id, identityOf(row)]),
		);
	}
	private identityFor(runId: string): TraceIdentity | null {
		const rows = this.historyRows();
		// Last matching row wins, matching Map construction from the full history.
		for (let i = rows.length - 1; i >= 0; i--) {
			const row = rows[i];
			if (row && row.id === runId && typeof row.task === "string") return identityOf(row);
		}
		return null;
	}
	private run(entry: Entry, identity: TraceIdentity | null): TraceRun {
		const { telemetry, evidence } = readRunInspection(entry.runId);
		return {
			runId: entry.runId,
			status: statusOf(entry.runId, identity, telemetry),
			writtenAt: entry.writtenMs === null ? null : new Date(entry.writtenMs).toISOString(),
			identity,
			telemetry,
			evidence,
		};
	}
	read(input: TraceRequest): unknown {
		// Parse caller-controlled cursors and ids before opening storage, including on an empty installation.
		const cursor =
			input.kind === "runs" ? parseRunListCursor(input.query.cursor, "Invalid trace pagination cursor.") : null;
		if ("runId" in input && !Value.Check(Id, input.runId))
			throw new AppProblem("validation", "Invalid trace run identifier.");
		if (input.kind === "run-record") return this.record(input.runId, input.full ?? false);
		if (input.kind === "run") {
			const identity = this.identityFor(input.runId);
			let historyEntry: { present: boolean; writtenMs: number | null };
			try {
				historyEntry = readRunHistoryEntry(input.runId);
			} catch {
				historyEntry = { present: false, writtenMs: null };
			}
			if (!identity && !historyEntry.present) throw new AppProblem("not_found", "Trace run was not found.");
			return this.run({ runId: input.runId, writtenMs: historyEntry.writtenMs }, identity);
		}
		const ledger = this.identities();
		const { status, q, limit = 50 } = input.query;
		const listed = entries();
		const runs: TraceRun[] = [];
		let last: Entry | null = null;
		let more = false;
		for (const entry of cursor ? listed.filter((item) => newestFirst(item, cursor) > 0) : listed) {
			if (runs.length >= limit) {
				more = true;
				break;
			}
			const identity = ledger.get(entry.runId) ?? null;
			// A ledger row decides status and text without reading the journal; only a ledger-less run is read to filter.
			if (q && !matches(q, entry.runId, identity)) continue;
			if (status && identity && statusOf(entry.runId, identity, null) !== status) continue;
			const run = this.run(entry, identity);
			if (status && run.status !== status) continue;
			runs.push(run);
			last = entry;
		}
		// The cursor keeps the journal's exact write time; an ISO string would round it and reorder same-millisecond runs.
		return { runs, nextCursor: more && last ? Buffer.from(JSON.stringify(last)).toString("base64url") : null };
	}
	/**
	 * A run's evidence through the read model, which checks the run seal and states only what a verified seal vouches
	 * for (#434 §11.3); the settled record and result object only when the full record is asked for.
	 */
	private record(runId: string, full: boolean) {
		const run = readRunInspection(runId);
		return { evidence: run.evidence, record: full ? run.record : null };
	}
}
