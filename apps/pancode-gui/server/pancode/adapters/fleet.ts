// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Static, TSchema } from "typebox";
import { Type } from "typebox";
import { Compile } from "typebox/compile";
import {
	readDispatchHistory,
	readFleetHistory,
	readFleetHistoryRoot,
	readRunInspection,
	runHistoryCouncils,
	runHistoryGates,
} from "../../../../../src/domains/dispatch/index.js";
import {
	Councils,
	DispatchRun,
	FleetGates,
	type FleetRequest,
	FleetRoot,
	FleetRootDetail,
} from "../../../contracts/fleet.js";
import { AppProblem, projected } from "../../services/problem.js";
import { artifactPage } from "./storage.js";

const checked = <S extends TSchema>(schema: S, raw: unknown) =>
	projected(schema, raw, "unavailable", "Fleet storage returned an invalid record.", { clone: true });
function rootSummary(record: NonNullable<ReturnType<typeof readFleetHistoryRoot>>): FleetRoot {
	return checked(FleetRoot, { ...record, stepCount: record.stepIds.length, completedCount: record.steps.length });
}
/** A ledger row's own token and cost columns are not shown; its journal is, through the read model (#434). */
const DispatchIdentity = Type.Omit(DispatchRun, ["telemetry", "evidence"]);
const checkDispatchIdentity = Compile(DispatchIdentity);
type DispatchIdentityValue = Static<typeof DispatchIdentity>;
type DispatchRow = ReturnType<typeof readDispatchHistory>["rows"][number];

function extractDispatchIdentity(row: DispatchRow): DispatchIdentityValue | null {
	const candidate = {
		id: row.id,
		agentId: row.agentId,
		executionRole: row.executionRole,
		task: row.task,
		connectionId: row.connectionId,
		wireModelId: row.wireModelId,
		runtimeId: row.runtimeId,
		startedAt: row.startedAt,
		endedAt: row.endedAt,
		status: row.status,
		outcome: row.outcome ?? null,
		outcomeDetail: row.outcomeDetail ?? null,
		cwd: row.cwd,
		sessionId: row.sessionId,
		parentRunId: row.lineage?.parentRunId ?? null,
		rootRunId: row.lineage?.rootRunId ?? null,
	};
	return checkDispatchIdentity.Check(candidate) && Number.isFinite(Date.parse(candidate.startedAt)) ? candidate : null;
}

function dispatchSummary(identity: DispatchIdentityValue): DispatchRun {
	const { telemetry, evidence } = readRunInspection(identity.id);
	return projected(
		DispatchRun,
		{ ...identity, telemetry, evidence },
		"unavailable",
		"Fleet storage returned an invalid record.",
	);
}

function sortValidRows(rows: readonly DispatchRow[]): DispatchRow[] {
	const valid: Array<{ row: DispatchRow; ms: number }> = [];
	for (const row of rows) {
		if (!extractDispatchIdentity(row)) continue;
		valid.push({ row, ms: Date.parse(row.startedAt) });
	}
	valid.sort((a, b) => b.ms - a.ms || b.row.id.localeCompare(a.row.id));
	return valid.map((entry) => entry.row);
}

function history<T>(read: () => T): T {
	try {
		return read();
	} catch (error) {
		throw new AppProblem("unavailable", error instanceof Error ? error.message : String(error));
	}
}
export function readFleet(input: FleetRequest): unknown {
	if (input.kind === "roots") {
		const roots = history(readFleetHistory);
		const rows = roots.rows.flatMap((record) => {
			try {
				return [rootSummary(record)];
			} catch {
				return [];
			}
		});
		return { ...artifactPage(rows, input.limit, input.cursor), present: roots.present };
	}

	if (input.kind === "run-record") {
		const run = readRunInspection(input.id);
		return { evidence: run.evidence, record: input.full ? run.record : null };
	}
	if (input.kind === "gates") return checked(FleetGates, runHistoryGates());
	if (input.kind === "dispatch") {
		const ledger = history(readDispatchHistory);
		let best: { identity: DispatchIdentityValue; ms: number } | null = null;
		for (const row of ledger.rows) {
			if (row.id !== input.id) continue;
			const identity = extractDispatchIdentity(row);
			if (!identity) continue;
			const ms = Date.parse(identity.startedAt);
			if (!best || ms > best.ms) best = { identity, ms };
		}
		if (!best) throw new AppProblem("not_found", "Dispatch run was not found.");
		return dispatchSummary(best.identity);
	}
	if (input.kind === "dispatches") {
		const ledger = history(readDispatchHistory);
		const identities: DispatchIdentityValue[] = [];
		for (const row of ledger.rows) {
			const identity = extractDispatchIdentity(row);
			if (identity) identities.push(identity);
		}
		const page = artifactPage(identities, input.limit, input.cursor);
		return { ...page, items: page.items.map(dispatchSummary), present: ledger.present };
	}
	if (input.kind === "councils") {
		const ledger = history(readDispatchHistory);
		return checked(Councils, runHistoryCouncils(sortValidRows(ledger.rows)));
	}
	if (input.kind !== "root") throw new AppProblem("unsupported", "Unknown fleet read.");
	const record = history(() => readFleetHistoryRoot(input.id));
	if (!record) throw new AppProblem("not_found", "Fleet run was not found.");
	const run = rootSummary(record);
	const ledger = history(readDispatchHistory);
	const ids = new Set([record.id, ...record.steps.map((step) => step.result.terminalRunId)]);
	const groups = new Set<string>();
	for (const row of ledger.rows) {
		if (!ids.has(row.id) || !row.council?.group) continue;
		if (extractDispatchIdentity(row)) groups.add(row.council.group);
	}
	const councilRows =
		groups.size === 0 ? [] : sortValidRows(ledger.rows.filter((row) => row.council && groups.has(row.council.group)));
	const councils = runHistoryCouncils(councilRows);
	const gates = runHistoryGates();
	return checked(FleetRootDetail, {
		run,
		evidence: readRunInspection(record.id).evidence,
		councils,
		gates: {
			...gates,
			decisions: gates.decisions.filter(
				(gate) => gate.subjects.some((id) => ids.has(id)) || (gate.decider && ids.has(gate.decider)),
			),
		},
		steps: record.steps.map((step) => ({
			stepId: step.stepId,
			terminalRunId: step.result.terminalRunId || null,
			assignmentId: step.result.assignmentId || null,
			succeeded: step.result.succeeded,
			integrityValid: step.result.integrityValid,
			failureReason: step.result.failureReason ?? null,
			output: step.result.output,
		})),
	});
}
