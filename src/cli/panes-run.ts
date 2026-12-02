// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFileSync, rmSync } from "node:fs";
import { runPaneBashCommand } from "../core/bash-exec.js";
import type { ResourceLimits } from "../core/sandbox/types.js";
import { deserializePaneSandboxPolicy } from "../domains/panes/viewer-command.js";

function parseResourceLimits(raw: unknown): ResourceLimits | null {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
	const record = raw as Record<string, unknown>;
	const limits: ResourceLimits = {};
	for (const key of ["memoryMiB", "tasks", "cpuPercent"] as const) {
		const value = record[key];
		if (value === undefined) continue;
		if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
		limits[key] = value;
	}
	return limits;
}

/**
 * Execute one command pane from its one-shot JSON spec file, removing the file
 * immediately after reading so sandbox policies and proxy settings never linger.
 */
export async function runPaneCommandRunner(argv: ReadonlyArray<string>): Promise<number> {
	const fail = (message: string): 1 => {
		process.stderr.write(`panes _run: ${message}\n`);
		return 1;
	};
	const specPath = argv[0];
	if (specPath === undefined || specPath.length === 0) return fail("missing spec path");
	let rawText: string;
	try {
		rawText = readFileSync(specPath, "utf8");
	} catch (error) {
		return fail(`failed to read spec (${error instanceof Error ? error.message : String(error)})`);
	} finally {
		try {
			rmSync(specPath, { force: true });
		} catch {
			// Best-effort cleanup of the one-shot spec file.
		}
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch (error) {
		return fail(`invalid spec JSON (${error instanceof Error ? error.message : String(error)})`);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return fail("spec must be a JSON object");
	const record = parsed as Record<string, unknown>;
	if (
		typeof record.command !== "string" ||
		record.command.length === 0 ||
		typeof record.cwd !== "string" ||
		record.cwd.length === 0
	) {
		return fail("spec requires non-empty string command and cwd");
	}
	const shellSandbox = record.shellSandbox === undefined ? undefined : deserializePaneSandboxPolicy(record.shellSandbox);
	if (shellSandbox === null) return fail("invalid shellSandbox in spec");
	const resourceLimits = record.resourceLimits === undefined ? undefined : parseResourceLimits(record.resourceLimits);
	if (resourceLimits === null) return fail("invalid resourceLimits in spec");
	return await runPaneBashCommand(record.command, {
		cwd: record.cwd,
		...(shellSandbox !== undefined ? { shellSandbox } : {}),
		...(resourceLimits !== undefined ? { resourceLimits } : {}),
	});
}
