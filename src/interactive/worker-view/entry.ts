// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Dedicated lazy `tsup` entry for the bounded read-only PanTerm worker view (#69).
 *
 * Keeps top-level imports minimal so Stage 0 chunk folding stays unaffected,
 * parses raw argv, and dynamically imports `./run.js`.
 */

import { PANTERM_CLOSE_AFTER_RUN_FLAG, PANTERM_LANE_FLAG, PANTERM_PARENT_TAB_FLAG } from "../../lib/panterm/control.js";
import { viewOwner } from "../../lib/panterm/view-owner.js";

interface ParsedWorkerViewArgv {
	runId?: string;
	all: boolean;
	pantermLane: boolean;
	closeAfterRun: boolean;
	parentTabId: string | null;
}

function parseArgv(args: readonly string[]): ParsedWorkerViewArgv | string {
	const parsed: ParsedWorkerViewArgv = {
		all: false,
		pantermLane: false,
		closeAfterRun: false,
		parentTabId: null,
	};
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg === undefined) continue;
		if (arg === "--all") {
			parsed.all = true;
			continue;
		}
		if (arg === PANTERM_LANE_FLAG) {
			parsed.pantermLane = true;
			continue;
		}
		if (arg === PANTERM_CLOSE_AFTER_RUN_FLAG) {
			parsed.closeAfterRun = true;
			continue;
		}
		if (arg === PANTERM_PARENT_TAB_FLAG) {
			const next = args[i + 1];
			if (next === undefined || next.length === 0 || next.startsWith("-")) {
				return `${PANTERM_PARENT_TAB_FLAG} requires a tab id`;
			}
			parsed.parentTabId = next;
			i += 1;
			continue;
		}
		if (arg.startsWith("-")) {
			return `unknown flag: ${arg}`;
		}
		if (parsed.runId !== undefined) {
			return `unexpected argument: ${arg}`;
		}
		parsed.runId = arg;
	}
	if (parsed.runId === undefined || parsed.runId.length === 0) {
		return "missing run id";
	}
	return parsed;
}

async function main(): Promise<void> {
	const controlToken = process.env.PANCODE_WORKER_CONTROL_TOKEN?.trim() || null;
	delete process.env.PANCODE_WORKER_CONTROL_TOKEN;

	const rawArgs = process.argv.slice(2);
	const owner = viewOwner(rawArgs);
	const parsed = parseArgv(owner ? rawArgs.slice(0, -1) : rawArgs);
	if (typeof parsed === "string") {
		process.stderr.write(`pancode worker-view: ${parsed}\n`);
		process.exitCode = 2;
		return;
	}
	const runId = parsed.runId;
	if (runId === undefined) {
		process.stderr.write("pancode worker-view: missing run id\n");
		process.exitCode = 2;
		return;
	}
	const { runWorkerView } = await import("./run.js");
	process.exitCode = await runWorkerView(
		{
			runId,
			all: parsed.all,
			pantermLane: parsed.pantermLane,
			closeAfterRun: parsed.closeAfterRun,
			parentTabId: parsed.parentTabId,
			owner,
		},
		controlToken,
	);
}

void main().catch((error: unknown) => {
	process.stderr.write(`pancode worker-view: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
});
