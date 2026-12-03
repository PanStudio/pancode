// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * What the workers-view watch pane runs.
 *
 * The argv is `node <this install's dist CLI> fleet view --watch <file>`
 * rather than the `pancode` bin name. Resolving through PATH would run
 * whatever copy of PanCode the operator's PATH points at, which in a worktree or a
 * multi-install machine is routinely not the one that opened the pane, and the
 * viewer would then read a different install's state root. This is the same
 * self-invocation shape `worker-spawn.ts:589` uses for the same reason.
 *
 * The workers dock follows a selection file so the TUI can retarget it without
 * respawning anything. The logs pane follows one run's feed through the same
 * self-invocation (`fleet view <runId> --follow --pane`) on every platform.
 */

import { lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { resolvePackageRoot } from "../../core/package-root.js";
import type { ColorDepth } from "../../core/terminal-preferences.js";
import { type PancodeDirs, pancodeStatePath } from "../../core/xdg.js";

/** Built CLI entry point, matching the `bin` field in `package.json`. */
function pancodeCliEntryPath(): string {
	return join(resolvePackageRoot(), "dist/cli/index.js");
}

export interface ViewerCommandOptions {
	/** Override for tests and for a caller that already resolved the entry. */
	entryPath?: string;
	/** Node binary to run it with; defaults to the one running this process. */
	execPath?: string;
	/** Exact parent-process layout; pinned on argv so a new pane cannot re-resolve it. */
	dirs?: Readonly<PancodeDirs>;
	/** The file the dashboard reports `q` and Alt+W to; absent, `q` quits it. */
	tapPath?: string;
	/**
	 * The launching PanCode's color depth. A pane inherits the multiplexer's environment, not PanCode's, so `NO_COLOR` and
	 * the terminal's depth reach the dashboard only on argv.
	 */
	colorDepth?: ColorDepth;
}

/** The argv the workers dock executes: the dashboard, following a selection file. */
export function watchViewerCommand(selectionPath: string, options: ViewerCommandOptions = {}): ReadonlyArray<string> {
	return viewerCommand(
		"fleet",
		["--watch", selectionPath, ...(options.colorDepth === undefined ? [] : ["--color-depth", options.colorDepth])],
		options,
	);
}

/** The argv the logs pane executes: one run's events, one clipped row each, at the pane's width. */
export function logsViewerCommand(runId: string, options: ViewerCommandOptions = {}): ReadonlyArray<string> {
	return viewerCommand("fleet", [runId, "--follow", "--pane"], options);
}

function layoutArgs(dirs: Readonly<PancodeDirs> | undefined): ReadonlyArray<string> {
	if (dirs === undefined) return [];
	return ["--config-dir", dirs.config, "--data-dir", dirs.data, "--state-dir", dirs.state, "--cache-dir", dirs.cache];
}

function viewerCommand(
	command: "fleet" | "extensions" | "board",
	target: ReadonlyArray<string>,
	options: ViewerCommandOptions,
): ReadonlyArray<string> {
	return [
		options.execPath ?? process.execPath,
		options.entryPath ?? pancodeCliEntryPath(),
		command,
		"view",
		...layoutArgs(options.dirs),
		...target,
		...(options.tapPath === undefined ? [] : ["--dock-taps", options.tapPath]),
	];
}

/** The host-rendered extension dock, pinned to this installation and layout. */
export function extensionViewerCommand(frameFile: string, options: ViewerCommandOptions = {}): ReadonlyArray<string> {
	return viewerCommand("extensions", ["--watch", frameFile], options);
}

/**
 * The board dock: draws the documents PanCode writes and follows the selection file. It reads no state root of its
 * own, so no layout rides on argv; the color depth does, for the reason `watchViewerCommand` gives.
 */
export function boardViewerCommand(
	selectionPath: string,
	options: Omit<ViewerCommandOptions, "dirs"> = {},
): ReadonlyArray<string> {
	return viewerCommand(
		"board",
		["--watch", selectionPath, ...(options.colorDepth === undefined ? [] : ["--color-depth", options.colorDepth])],
		options,
	);
}

/** The argv a command pane executes: this install's own CLI running one-shot spec file `specPath`. */
export function paneCommandRunnerArgv(
	specPath: string,
	options: Pick<ViewerCommandOptions, "entryPath" | "execPath" | "dirs"> = {},
): ReadonlyArray<string> {
	return [
		options.execPath ?? process.execPath,
		options.entryPath ?? pancodeCliEntryPath(),
		"panes",
		"_run",
		...layoutArgs(options.dirs),
		specPath,
	];
}

export const PANE_RUN_SPEC_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/iu;
export const PANE_RUN_RECORD_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.record\.json$/iu;

const DEFAULT_STALE_SPEC_MAX_AGE_MS = 60_000;
const ownedPaneRunSpecs = new Set<string>();

/** Directory holding one-shot command-pane spec files and their companion launch records. */
export function paneRunSpecsDir(stateDir?: string): string {
	return join(stateDir ?? pancodeStatePath(), "mux", "runs");
}

/** Track a spec or record path written by this process so shutdown sweep can remove any leftover file. */
export function registerOwnedPaneRunSpec(specPath: string): void {
	ownedPaneRunSpecs.add(specPath);
}

/** Stop tracking a spec or record path once it has been consumed or cleaned up. */
export function unregisterOwnedPaneRunSpec(specPath: string): void {
	ownedPaneRunSpecs.delete(specPath);
}

/**
 * Remove stale UUID spec/record files from `<state>/mux/runs`, plus any paths owned by this process
 * when `includeOwned` is true. Returns the number of files deleted.
 */
export function sweepStalePaneRunSpecs(
	options: { stateDir?: string; maxAgeMs?: number; includeOwned?: boolean } = {},
): number {
	let removed = 0;
	if (options.includeOwned === true) {
		for (const filePath of [...ownedPaneRunSpecs]) {
			ownedPaneRunSpecs.delete(filePath);
			try {
				const st = lstatSync(filePath);
				if (st.isSymbolicLink() || !st.isFile()) continue;
				rmSync(filePath, { force: true });
				removed += 1;
			} catch {
				// Already consumed or inaccessible.
			}
		}
	}
	const dir = paneRunSpecsDir(options.stateDir);
	const maxAgeMs = options.maxAgeMs ?? DEFAULT_STALE_SPEC_MAX_AGE_MS;
	const cutoff = Date.now() - maxAgeMs;
	let entries: ReadonlyArray<string>;
	try {
		entries = readdirSync(dir);
	} catch {
		return removed;
	}
	for (const name of entries) {
		if (!PANE_RUN_SPEC_UUID_RE.test(name) && !PANE_RUN_RECORD_UUID_RE.test(name)) continue;
		const fullPath = join(dir, name);
		try {
			const st = lstatSync(fullPath);
			if (st.isSymbolicLink() || !st.isFile()) continue;
			if (st.mtimeMs > cutoff) continue;
			rmSync(fullPath, { force: true });
			ownedPaneRunSpecs.delete(fullPath);
			removed += 1;
		} catch {
			// Skip vanished or unreadable entries.
		}
	}
	return removed;
}
