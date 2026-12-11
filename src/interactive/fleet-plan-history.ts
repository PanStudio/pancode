// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { sumRunSpend } from "../core/telemetry/pricing.js";
import { renderPricingSum } from "../core/telemetry/render.js";
import { pancodeStateDir } from "../core/xdg.js";
import { readFleetEventJournal } from "../domains/dispatch/fleet-event-journal.js";
import { inspectFleetRootSeal } from "../domains/dispatch/fleet-root-seal.js";
import { dispatchOwnership } from "../domains/dispatch/ownership.js";
import type { FleetRunRecord, RunRegistry } from "../domains/dispatch/state.js";
import { listFleetRuns, openRunRegistry } from "../domains/dispatch/state.js";
import type { FleetPlanRunView, FleetPlanStepView } from "./fleet-plan-runs.js";

/** Plans a restarted board shows. The record directory holds every root the machine ever ran. */
const DURABLE_PLAN_LIMIT = 12;
/** Matches listFleetRuns's scan window so presence never scans further than the board itself. */
const DURABLE_PLAN_SCAN_LIMIT = 64;

type RecordedStep = FleetRunRecord["steps"][number]["result"];

function textField(step: Record<string, unknown>, field: string): string | null {
	const value = step[field];
	return typeof value === "string" && value.length > 0 ? value : null;
}

/** The loop a planned step belongs to, as the compiled plan records it, so history counts steps as the live run does. */
function plannedLoopOf(entry: unknown): { loopId: string; role: string } | null {
	if (typeof entry !== "object" || entry === null) return null;
	const loop = (entry as Record<string, unknown>).loop;
	if (typeof loop !== "object" || loop === null) return null;
	const loopId = textField(loop as Record<string, unknown>, "loopId");
	const role = textField(loop as Record<string, unknown>, "role");
	return loopId === null || role === null ? null : { loopId, role };
}

function plannedStepOf(entry: unknown): { id: string; kind: "agent" | "code"; label: string } | null {
	if (typeof entry !== "object" || entry === null) return null;
	const step = entry as Record<string, unknown>;
	const id = textField(step, "id");
	if (id === null) return null;
	const argv = Array.isArray(step.argv) ? step.argv.filter((part) => typeof part === "string").join(" ") : "";
	const kind = step.kind === "code" ? "code" : "agent";
	const label =
		kind === "code"
			? argv || (textField(step, "commandId") ?? "command")
			: (textField(step, "agentId") ?? textField(step, "agent") ?? textField(step, "kind") ?? "agent");
	return { id, kind, label };
}

/** The sealed code step's exit code, which is all its record keeps of the settled facts a live plan folds. */
function recordedDetail(result: RecordedStep): string | undefined {
	if (result.failureReason !== undefined) return result.failureReason;
	try {
		const output = JSON.parse(result.output ?? "") as { exitCode?: unknown };
		return typeof output.exitCode === "number" ? `exit ${output.exitCode}` : undefined;
	} catch {
		return undefined;
	}
}

function recordedCost(
	record: FleetRunRecord,
	steps: ReadonlyArray<FleetPlanStepView>,
	readLedger: () => RunRegistry,
): string | null {
	if (!steps.some((step) => step.kind === "agent")) return null;
	const ledger = readLedger();
	const runs = record.steps.flatMap((entry) => {
		const run = typeof entry.result.terminalRunId === "string" ? ledger.get(entry.result.terminalRunId) : null;
		return run === null ? [] : [run];
	});
	return runs.length === 0 ? null : renderPricingSum(sumRunSpend(runs));
}

/**
 * One durable root as the board's plan row. The journal's seal is the verdict
 * the run itself reached, so it outranks a guess from the step results. A root
 * with neither a seal nor an end stamp reads as unsettled rather than running:
 * its process may be gone, and nothing here can see that.
 */
function fleetPlanFromRecord(record: FleetRunRecord): FleetPlanRunView {
	const results = new Map(record.steps.map((entry) => [entry.stepId, entry.result]));
	let ledger: RunRegistry | null = null;
	const readLedger = (): RunRegistry => {
		ledger ??= openRunRegistry();
		return ledger;
	};
	const steps = (record.planSteps ?? []).flatMap((entry): FleetPlanStepView[] => {
		const planned = plannedStepOf(entry);
		if (planned === null) return [];
		const result = results.get(planned.id);
		const detail = result === undefined ? undefined : recordedDetail(result);
		// The route the step's run recorded, so an earlier plan reads the model each step called.
		const run =
			planned.kind === "agent" && typeof result?.terminalRunId === "string"
				? readLedger().get(result.terminalRunId)
				: null;
		return [
			{
				stepId: planned.id,
				kind: planned.kind,
				label: planned.label,
				state: result === undefined ? "pending" : result.succeeded ? "passed" : "failed",
				...(detail !== undefined ? { detail } : {}),
				...(run !== null ? { route: { connectionId: run.connectionId, model: run.wireModelId } } : {}),
			},
		];
	});
	let journal: ReturnType<typeof readFleetEventJournal> = null;
	try {
		journal = readFleetEventJournal(record.id);
	} catch {
		// An unreadable journal costs the seal, not the row.
	}
	const lastLine = journal?.lines.at(-1);
	let rootSeal: ReturnType<typeof inspectFleetRootSeal> = null;
	try {
		rootSeal = inspectFleetRootSeal(record.id);
	} catch {
		// As above: an unreadable seal reads as none.
	}
	const seal = rootSeal?.state === "verified" ? rootSeal : null;
	// The live run counts steps outside loops and reports each loop as resolved when one of its checks passed; a step a
	// resolved loop never needed is not a step the run failed to run.
	const loopOf = new Map<string, { loopId: string; role: string }>();
	for (const entry of record.planSteps ?? []) {
		const id = plannedStepOf(entry)?.id;
		const loop = plannedLoopOf(entry);
		if (id !== undefined && loop !== null) loopOf.set(id, loop);
	}
	const required = steps.filter((step) => !loopOf.has(step.stepId));
	const succeededStepCount = required.filter((step) => step.state === "passed").length;
	const loopIds = [...new Set([...loopOf.values()].map((loop) => loop.loopId))];
	const resolvedLoops = loopIds.filter((loopId) =>
		steps.some((step) => {
			const loop = loopOf.get(step.stepId);
			return loop?.loopId === loopId && loop.role === "check" && step.state === "passed";
		}),
	).length;
	const ended = seal !== null || record.endedAt !== null;
	const cancelled = seal?.outcome === "aborted";
	const passed =
		seal !== null
			? seal.outcome === "succeeded"
			: succeededStepCount === required.length && resolvedLoops === loopIds.length;
	const lastAt = Date.parse(record.endedAt ?? lastLine?.at ?? record.startedAt);
	return {
		rootId: record.id,
		name: record.fleet,
		startedAtMs: Date.parse(record.startedAt),
		finishedAtMs: Number.isFinite(lastAt) ? lastAt : Date.parse(record.startedAt),
		state: cancelled ? "cancelled" : !ended ? "unsettled" : passed ? "passed" : "failed",
		// A step the stop cut short records a failure whose reason is the cancel; it reads as stopped, as it did live.
		...(cancelled
			? {
					stoppedStepIds: steps
						.filter((step) => step.state === "failed" && /cancel/iu.test(step.detail ?? ""))
						.map((step) => step.stepId),
				}
			: {}),
		steps,
		requiredStepCount: required.length,
		succeededStepCount,
		...(loopIds.length > 0 ? { loops: { resolved: resolvedLoops, total: loopIds.length } } : {}),
		costText: recordedCost(record, steps, readLedger),
		...(!ended ? { failure: "no end recorded" } : {}),
		earlier: true,
	};
}

/** This project's newest fleet roots. A malformed record costs its own row, never the board. */
export function readDurableFleetPlans(cwd: string, worktreeRoot?: string): FleetPlanRunView[] {
	const ownership = dispatchOwnership({ sessionId: null, cwd, ...(worktreeRoot !== undefined ? { worktreeRoot } : {}) });
	const plans: FleetPlanRunView[] = [];
	for (const record of listFleetRuns()) {
		if (plans.length >= DURABLE_PLAN_LIMIT) break;
		// Old roots recorded no cwd, so nothing places them in this project.
		if (record.cwd === undefined || !ownership.inProject(record.cwd)) continue;
		try {
			plans.push(fleetPlanFromRecord(record));
		} catch {
			// Written by another build; the listing goes on without it.
		}
	}
	return plans;
}

/** Durable plan presence for this project, probed asynchronously off the render turn. */
export interface DurableFleetPlanPresence {
	present: boolean;
	complete: boolean;
}

async function idleTurn(): Promise<void> {
	await new Promise<void>((resolve) => setImmediate(resolve).unref());
	await new Promise<void>((resolve) => setImmediate(resolve).unref());
}

let planPresence: {
	stateDir: string;
	cwd: string;
	worktreeRoot: string | undefined;
	present: boolean;
	complete: boolean;
} | null = null;

/**
 * Whether this project has at least one durable fleet-run root on disk, never probed synchronously on the
 * caller's turn. Stops on the first project match and calls `onArrive` when the probe settles.
 */
export function readDurableFleetPlanPresence(
	cwd: string,
	worktreeRoot?: string,
	onArrive?: () => void,
	nextTurn: () => Promise<void> = idleTurn,
): DurableFleetPlanPresence {
	const stateDir = pancodeStateDir();
	const current = planPresence;
	if (
		current !== null &&
		current.stateDir === stateDir &&
		current.cwd === cwd &&
		current.worktreeRoot === worktreeRoot
	) {
		return { present: current.present, complete: current.complete };
	}
	const load = { stateDir, cwd, worktreeRoot, present: false, complete: false };
	planPresence = load;
	void (async () => {
		try {
			await nextTurn();
			if (planPresence !== load) return;
			const dir = join(stateDir, "fleet-runs");
			const entries = (await readdir(dir)).filter((name) => name.endsWith(".json"));
			if (entries.length > 0) {
				const ownership = dispatchOwnership({
					sessionId: null,
					cwd,
					...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
				});
				const stamped: Array<{ name: string; at: number }> = [];
				for (const name of entries) {
					if (planPresence !== load) return;
					try {
						const info = await stat(join(dir, name));
						stamped.push({ name, at: info.mtimeMs });
					} catch {
						stamped.push({ name, at: 0 });
					}
				}
				stamped.sort((a, b) => b.at - a.at);
				for (const entry of stamped.slice(0, DURABLE_PLAN_SCAN_LIMIT)) {
					if (planPresence !== load) return;
					try {
						const parsed = JSON.parse(await readFile(join(dir, entry.name), "utf8")) as { cwd?: unknown };
						if (typeof parsed.cwd === "string" && ownership.inProject(parsed.cwd)) {
							load.present = true;
							break;
						}
					} catch {
						// Written by another build or removed mid-scan; skip this root only.
					}
				}
			}
		} catch {
			// Absent or unreadable fleet-runs directory means no durable plans.
		}
		if (planPresence !== load) return;
		load.complete = true;
		if (load.present) onArrive?.();
	})();
	return { present: false, complete: false };
}
