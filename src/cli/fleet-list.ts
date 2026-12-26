// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `pancode fleet list`: the fleet roots (playbook runs) this project ran, newest first, from the durable root records.
 * A run dispatched outside a playbook has no root; `fleet status` and `fleet view <run id>` see it, so an empty list
 * counts those runs instead of claiming the project ran nothing (row 362).
 *
 * Each row is read from disk alone, so the list answers from any terminal. A root's state comes from its seal
 * (`inspectFleetRootSeal`) and its owner record: `sealed` once the journal carries `fleet_sealed` and the seal
 * verifies, `seal-failed` when it carries one but the chain, the record or the root's scope seal does not verify,
 * `ended` when the record has an end time but no seal (the journal was off), `running` while the owning process is
 * alive, and `orphaned` when that process is gone without either.
 */

import { EXIT_CODES } from "../core/exit-codes.js";
import { fleetRootState, readFleetResult, readFleetRootRecord } from "../domains/dispatch/fleet-root-record.js";
import { type FleetRootSeal, inspectFleetRootSeal } from "../domains/dispatch/fleet-root-seal.js";
import { type FleetRunRecord, listFleetRuns, openRunRegistry } from "../domains/dispatch/state.js";
import { formatColumns } from "./argv.js";
import { fleetInspectionScope } from "./fleet-project-scope.js";
import { parseCommandFlags } from "./lib/flags.js";
import { jsonDocument, writeCliFailure, writeJson } from "./lib/json-out.js";

const LIST_PATH = ["fleet", "list"] as const;
const DEFAULT_LIMIT = 20;
/** `listFleetRuns` reads at most this many of the newest root records. */
const MAX_LIMIT = 64;

type FleetRootState = "sealed" | "seal-failed" | "result_not_saved" | "ended" | "running" | "orphaned";

interface FleetRootRow {
	readonly rootId: string;
	readonly playbook: string;
	readonly planHash: string;
	readonly cwd: string | null;
	readonly startedAt: string;
	readonly endedAt: string | null;
	readonly resumedFrom: string | null;
	readonly stepCount: number;
	readonly settledStepCount: number;
	readonly state: FleetRootState;
	/** The root's own verdict from `fleet_sealed`; null until the root seals. */
	readonly outcome: FleetRootSeal["outcome"];
	/** Why the seal did not verify, in `fleet verify`'s vocabulary; null when it verified or the root has none. */
	readonly sealReason: FleetRootSeal["reason"];
}

/** A root's state for `fleet list` and `fleet view`, with the seal it was read from. */
export function fleetRunState(record: FleetRunRecord): { state: FleetRootState; seal: FleetRootSeal | null } {
	const seal = inspectFleetRootSeal(record.id);
	const ownerRecord = readFleetRootRecord(record.id);
	const ownerState = ownerRecord !== null ? fleetRootState(ownerRecord, readFleetResult(record.id) !== null) : null;
	let state: FleetRootState;
	if (seal?.state === "failed") state = "seal-failed";
	else if (ownerState === "result_not_saved") state = "result_not_saved";
	else if (seal?.outcome != null) state = "sealed";
	else if (record.endedAt !== null) state = "ended";
	else state = ownerState === "running" ? "running" : "orphaned";
	return { state, seal };
}

function rootRow(record: FleetRunRecord): FleetRootRow {
	const { state, seal } = fleetRunState(record);
	return {
		rootId: record.id,
		playbook: record.fleet,
		planHash: record.planHash,
		cwd: record.cwd ?? null,
		startedAt: record.startedAt,
		endedAt: record.endedAt,
		resumedFrom: record.resumedFrom,
		stepCount: record.stepIds.length,
		settledStepCount: record.steps.length,
		state,
		outcome: seal?.outcome ?? null,
		sealReason: seal?.state === "failed" ? seal.reason : null,
	};
}

export function runFleetList(args: ReadonlyArray<string>): number {
	const parsed = parseCommandFlags(args, {
		json: { kind: "boolean" },
		"all-projects": { kind: "boolean" },
		limit: { kind: "value" },
	});
	const json = parsed.ok ? parsed.flags.json === true : args.includes("--json");
	if (!parsed.ok) {
		writeCliFailure({ path: LIST_PATH, slug: parsed.slug, message: parsed.message, json });
		return EXIT_CODES.notStarted;
	}
	const usage = (message: string): number => {
		writeCliFailure({ path: LIST_PATH, slug: "usage", message, json });
		return EXIT_CODES.notStarted;
	};
	if (parsed.positional.length > 0) return usage(`unexpected argument: ${parsed.positional[0]}`);
	let limit = DEFAULT_LIMIT;
	if (parsed.flags.limit !== undefined) {
		limit = Number(parsed.flags.limit);
		if (!/^\d+$/u.test(parsed.flags.limit) || limit < 1 || limit > MAX_LIMIT) {
			return usage(`--limit takes a whole number from 1 to ${MAX_LIMIT}`);
		}
	}
	const scope = fleetInspectionScope(parsed.flags["all-projects"] === true);
	const ledger = openRunRegistry();
	const records = listFleetRuns(MAX_LIMIT);
	const roots = records
		.filter((record) => scope.seesRoot(record))
		.slice(0, limit)
		.map(rootRow);
	if (json) {
		writeJson(process.stdout, jsonDocument({ roots }));
		return EXIT_CODES.success;
	}
	if (roots.length === 0) {
		const stepRuns = new Set(
			records.flatMap((record) => (record.steps ?? []).map((entry) => entry?.result?.terminalRunId)),
		);
		const looseRuns = ledger.list().filter((run) => scope.seesRun(run) && !stepRuns.has(run.id));
		// A headless `pancode run` records its own turn as agent `main-agent` (modes/headless-run-record.ts). It dispatched nothing, and
		// usage report's dispatch count leaves it out, so it is counted apart here too (dogfood F9).
		const mainRuns = looseRuns.filter((run) => run.agentId === "main-agent").length;
		const loose = looseRuns.length - mainRuns;
		const where = scope.all ? "" : " in this project";
		process.stdout.write(
			scope.all
				? "no fleet roots (a fleet root is one playbook run)\n"
				: "no fleet roots in this project (a fleet root is one playbook run; pass --all-projects for every project)\n",
		);
		if (loose + mainRuns > 0) {
			const counted = [
				...(loose > 0 ? [`${loose} dispatched run${loose === 1 ? "" : "s"}`] : []),
				...(mainRuns > 0 ? [`${mainRuns} headless main-agent run${mainRuns === 1 ? "" : "s"} (pancode run)`] : []),
			].join(" and ");
			process.stdout.write(`${counted}${where} ran outside a playbook; fleet status and fleet view <run id> show them\n`);
		}
		return EXIT_CODES.success;
	}
	process.stdout.write(
		formatColumns([
			["ROOT", "PLAYBOOK", "STATE", "OUTCOME", "STEPS", "STARTED"],
			...roots.map((row) => [
				row.rootId,
				row.playbook,
				row.state,
				row.outcome ?? "-",
				`${row.settledStepCount}/${row.stepCount}`,
				row.startedAt,
			]),
		]),
	);
	return EXIT_CODES.success;
}
