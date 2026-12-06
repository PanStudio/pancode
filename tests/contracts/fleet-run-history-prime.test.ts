// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { openRunRegistry } from "../../src/domains/dispatch/state.js";
import type { RunEnvelope } from "../../src/domains/dispatch/types.js";
import { runTable } from "../../src/interactive/dispatch-run-table.js";
import { readDurableWorkerRuns } from "../../src/interactive/fleet-run-history.js";
import { GLYPH, pancodeTheme } from "../../src/interactive/theme/index.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

async function settledRun(cwd: string, agentId: string): Promise<void> {
	const ledger = openRunRegistry();
	const run = ledger.create({
		agentId,
		executionRole: "builder",
		task: `${agentId} task`,
		connectionId: "local",
		wireModelId: "model",
		runtimeId: "openai",
		runtimeKind: "http",
		sessionId: null,
		cwd,
	});
	ledger.update(run.id, { status: "completed", endedAt: new Date().toISOString() });
	await ledger.persist();
}

const ids = (rows: ReadonlyArray<{ runId: string }>): string[] => rows.map((row) => row.runId);

test("worker history loads a run per loop turn after the read that asks, and is taken once complete", async () => {
	const home = await isolatePancodeEnv("pancode-fleet-run-history-prime-");
	try {
		const project = join(home.dir, "project");
		const other = join(home.dir, "other");
		mkdirSync(project);
		mkdirSync(other);
		for (const agent of ["a", "b", "c"]) await settledRun(project, agent);

		// The first read reads nothing on the caller's turn; each later turn reads one run, newest first.
		let turns = 0;
		let release: () => void = () => {};
		const turn = () =>
			new Promise<void>((resolve) => {
				turns += 1;
				release = resolve;
			});
		let arrived = 0;
		deepStrictEqual(
			readDurableWorkerRuns(project, undefined, () => (arrived += 1), turn),
			{
				rows: [],
				complete: false,
			},
		);
		release();
		await new Promise((resolve) => setImmediate(resolve));
		strictEqual(readDurableWorkerRuns(project).rows.length, 0); // the ledger listing took this turn
		release();
		await new Promise((resolve) => setImmediate(resolve));
		const partial = readDurableWorkerRuns(project);
		deepStrictEqual([partial.rows.length, partial.complete], [1, false]);
		const newest = ids(partial.rows)[0];
		for (let i = 0; i < 2; i += 1) {
			release();
			await new Promise((resolve) => setImmediate(resolve));
		}
		strictEqual(turns, 4);
		strictEqual(arrived, 1);
		const loaded = readDurableWorkerRuns(project);
		deepStrictEqual([loaded.rows.length, loaded.complete, ids(loaded.rows)[0]], [3, true, newest]);

		// Taken once: the next read starts a fresh load that sees a run settled since.
		await settledRun(project, "d");
		strictEqual(readDurableWorkerRuns(project, undefined, undefined, async () => {}).complete, false);
		await new Promise((resolve) => setImmediate(resolve));
		strictEqual(readDurableWorkerRuns(project).rows.length, 4);

		// A read for another project or worktree root abandons a load for this one.
		const arrivals: string[] = [];
		readDurableWorkerRuns(
			project,
			undefined,
			() => arrivals.push("project"),
			async () => {},
		);
		readDurableWorkerRuns(
			other,
			undefined,
			() => arrivals.push("other"),
			async () => {},
		);
		await new Promise((resolve) => setImmediate(resolve));
		deepStrictEqual(arrivals, ["other"]);
		deepStrictEqual(readDurableWorkerRuns(other), { rows: [], complete: true });
	} finally {
		home.restore();
	}
});

test("restarted fleet history restores retry identity to mute superseded failures while missing scope stays red", async () => {
	const home = await isolatePancodeEnv("pancode-fleet-run-history-recovery-");
	try {
		const project = join(home.dir, "project");
		mkdirSync(project);
		const recordRun = async (patch: Partial<RunEnvelope>) => {
			const ledger = openRunRegistry();
			const run = ledger.create({
				agentId: "coder",
				executionRole: "builder",
				task: "repair export",
				connectionId: "local",
				wireModelId: "model",
				runtimeId: "openai",
				runtimeKind: "http",
				sessionId: "sess-1",
				cwd: project,
			});
			ledger.update(run.id, { endedAt: new Date().toISOString(), ...patch });
			await ledger.persist();
			return run.id;
		};

		// Pair 1: persisted assignmentScope + lineage allows retry muting after restart.
		const recoveredFailId = await recordRun({
			status: "failed",
			outcome: "failed",
			outcomeDetail: "transient timeout",
			lineage: { rootRunId: "root-recovered", parentRunId: null, attempt: 0, depth: 0 },
			assignmentScope: "single",
		});
		await recordRun({
			status: "completed",
			outcome: "succeeded",
			lineage: { rootRunId: "root-recovered", parentRunId: null, attempt: 1, depth: 0 },
			assignmentScope: "single",
		});

		// Pair 2: missing assignmentScope (older row) must stay red after restart.
		const unscopeFailId = await recordRun({
			status: "failed",
			outcome: "failed",
			outcomeDetail: "legacy failure",
			lineage: { rootRunId: "root-legacy", parentRunId: null, attempt: 0, depth: 0 },
		});
		await recordRun({
			status: "completed",
			outcome: "succeeded",
			lineage: { rootRunId: "root-legacy", parentRunId: null, attempt: 1, depth: 0 },
		});

		// Drain durable history load as on restart.
		let loaded = readDurableWorkerRuns(project, undefined, undefined, async () => {});
		for (let i = 0; i < 20 && !loaded.complete; i += 1) {
			await new Promise((resolve) => setImmediate(resolve));
			loaded = readDurableWorkerRuns(project);
		}
		strictEqual(loaded.complete, true);
		const rows = loaded.rows;
		strictEqual(rows.length, 4);

		const recoveredFail = rows.find((row) => row.runId === recoveredFailId);
		const unscopeFail = rows.find((row) => row.runId === unscopeFailId);
		ok(recoveredFail !== undefined);
		ok(unscopeFail !== undefined);
		strictEqual(recoveredFail.assignmentId, "root-recovered");
		strictEqual(recoveredFail.assignmentScope, "single");
		strictEqual(recoveredFail.attempt, 0);
		strictEqual(unscopeFail.assignmentScope, undefined);
		strictEqual(unscopeFail.assignmentId, undefined);

		const theme = pancodeTheme();
		const mutedStatus = theme.fg("annotation", `${GLYPH.error} failed`);
		const redStatus = `${theme.fg("error", GLYPH.error)} ${theme.fg("error", "failed")}`;
		const table = runTable(
			rows.map((row) => ({ kind: "run" as const, row })),
			120,
			{ now: Date.now() },
		);
		const renderedRecovered = table.rows[rows.indexOf(recoveredFail)] ?? "";
		const renderedLegacy = table.rows[rows.indexOf(unscopeFail)] ?? "";

		ok(renderedRecovered.includes(mutedStatus), `expected recovered row muted:\n${JSON.stringify(renderedRecovered)}`);
		ok(renderedRecovered.includes(theme.fg("annotation", "transient timeout")), JSON.stringify(renderedRecovered));
		ok(!renderedRecovered.includes(redStatus), JSON.stringify(renderedRecovered));

		ok(renderedLegacy.includes(redStatus), `expected missing-scope row red:\n${JSON.stringify(renderedLegacy)}`);
		ok(renderedLegacy.includes(theme.fg("error", "legacy failure")), JSON.stringify(renderedLegacy));
		ok(!renderedLegacy.includes(mutedStatus), JSON.stringify(renderedLegacy));
	} finally {
		home.restore();
	}
});
