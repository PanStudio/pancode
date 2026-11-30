// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type PrepareProjectResult, type PrepareStepEvent, prepareProject } from "../domains/prepare/index.js";
import { printError, printOk } from "./argv.js";
import { writeCliFailure } from "./lib/json-out.js";

const HELP = `pancode prepare [--json]

Prepare the project in the working directory while online so it starts and runs
with no network afterwards.

Steps:
  1. Provision the pinned Python from .python-version (uv python install).
  2. Sync every locked wheel from uv.lock into .venv (uv sync --frozen).
  3. Pre-fetch each declared stdio MCP server launched through uvx or uv tool run.
  4. Verify project Python and each pre-fetched MCP server with network denied
     (UV_OFFLINE=1, and the OS network sandbox where available).
  5. Record offline readiness for this folder on this machine (in PanCode's
     state directory) for pancode doctor and offline MCP server startup.

Missing uv is reported with the install command for this platform and is never
installed silently.
`;

export function writePrepareStep(event: PrepareStepEvent): void {
	if (event.status === "failed") {
		printError(event.message);
		return;
	}
	const prefix =
		event.status === "running" ? "..." : event.status === "skipped" ? "skip" : event.status === "ready" ? "ready" : "ok";
	process.stdout.write(`[${prefix}] ${event.message}\n`);
}

export function writePrepareOutcome(result: PrepareProjectResult): void {
	if (result.nothingToPrepare) {
		printOk(`nothing to prepare in ${result.projectRoot} (no uv.lock or uvx MCP servers)`);
		return;
	}
	if (result.uvMissing !== undefined) return;
	if (result.ok) {
		const ready = result.items.map((item) => item.item).join(", ");
		printOk(`offline readiness verified for ${result.projectRoot} (${ready})`);
		return;
	}
	const problems = [
		...result.items.filter((item) => !item.ready).map((item) => `${item.item}: ${item.reason ?? "failed"}`),
		...result.skippedUntrusted.map((item) => `mcp:${item.id} skipped (untrusted)`),
	];
	printError(
		`project is not offline-ready (${problems.join("; ")}); resolve the items above and rerun \`pancode prepare\``,
	);
}

export async function runPrepareCommand(args: ReadonlyArray<string> = []): Promise<number> {
	if (args.includes("--help") || args.includes("-h")) {
		process.stdout.write(HELP);
		return 0;
	}
	let json = false;
	for (const arg of args) {
		if (arg === "--json") {
			json = true;
		} else {
			const message = arg.startsWith("-") ? `unknown flag: ${arg}` : `prepare takes no positional arguments: ${arg}`;
			writeCliFailure({
				path: ["prepare"],
				slug: arg.startsWith("-") ? "unknown_flag" : "usage",
				message,
				json: args.includes("--json"),
			});
			return 2;
		}
	}
	const result = await prepareProject({
		cwd: process.cwd(),
		...(json ? {} : { onStep: writePrepareStep }),
	});
	if (json) {
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	} else {
		writePrepareOutcome(result);
	}
	return result.ok ? 0 : 1;
}
