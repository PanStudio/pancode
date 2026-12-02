// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { accessSync, existsSync, constants as fsConstants } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { startedUnderPancodeAgent } from "./agent-environment.js";
import { resolvePancodeDirs } from "./xdg.js";

/** True when `dir` (or its nearest existing ancestor) is mounted read-only or not writable by this process. */
export function isDirectoryReadOnly(dir: string): boolean {
	let cursor = resolve(dir);
	while (!existsSync(cursor)) {
		const parent = dirname(cursor);
		if (parent === cursor) return false;
		cursor = parent;
	}
	try {
		accessSync(cursor, fsConstants.W_OK);
		return false;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		return code === "EROFS" || code === "EACCES" || code === "EPERM";
	}
}

/**
 * When a nested PanCode process runs under an agent inside the sandbox and sees
 * its shared state root mounted read-only, redirect only state and cache to
 * per-run scratch under TMPDIR while keeping config and data at their original
 * read-only paths so settings and installed components (e.g. copilot-sdk) stay
 * readable.
 */
export function redirectNestedAgentScratchDirs(env: NodeJS.ProcessEnv = process.env): void {
	if (!startedUnderPancodeAgent(env)) return;
	const dirs = resolvePancodeDirs();
	if (!isDirectoryReadOnly(dirs.state)) return;
	const rawTmp = env.TMPDIR?.trim();
	const scratchBase = rawTmp && rawTmp.length > 0 ? rawTmp : tmpdir();
	const runRoot = join(resolve(scratchBase), `pancode-agent-${process.pid}`);
	env.PANCODE_STATE_DIR = join(runRoot, "state");
	env.PANCODE_CACHE_DIR = join(runRoot, "cache");
}
