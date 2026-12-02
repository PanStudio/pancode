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

import { join } from "node:path";
import { resolvePackageRoot } from "../../core/package-root.js";
import type { EgressBridgePlan } from "../../core/sandbox/egress/bridge.js";
import type { MainSandboxPolicy } from "../../core/sandbox/main-session.js";
import { UNIX_SOCKET_MODES } from "../../core/sandbox/types.js";
import type { ColorDepth } from "../../core/terminal-preferences.js";
import type { PancodeDirs } from "../../core/xdg.js";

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

function viewerCommand(
	command: "fleet" | "extensions" | "board",
	target: ReadonlyArray<string>,
	options: ViewerCommandOptions,
): ReadonlyArray<string> {
	const layout =
		options.dirs === undefined
			? []
			: [
					"--config-dir",
					options.dirs.config,
					"--data-dir",
					options.dirs.data,
					"--state-dir",
					options.dirs.state,
					"--cache-dir",
					options.dirs.cache,
				];
	return [
		options.execPath ?? process.execPath,
		options.entryPath ?? pancodeCliEntryPath(),
		command,
		"view",
		...layout,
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
	options: Pick<ViewerCommandOptions, "entryPath" | "execPath"> = {},
): ReadonlyArray<string> {
	return [options.execPath ?? process.execPath, options.entryPath ?? pancodeCliEntryPath(), "panes", "_run", specPath];
}

interface SerializedPaneEgressPlan extends Omit<EgressBridgePlan, "ask" | "grants"> {
	grants: { origins: ReadonlyArray<string>; session?: ReadonlyArray<string> };
}

/** JSON-safe representation of {@link MainSandboxPolicy} for one-shot pane runner specs. */
export type SerializedPaneSandboxPolicy = Omit<MainSandboxPolicy, "egress"> & {
	egress?: SerializedPaneEgressPlan;
};

/** Strip non-serializable `egress.ask` callbacks and convert `egress.grants` Sets to arrays. */
export function serializePaneSandboxPolicy(policy: MainSandboxPolicy): SerializedPaneSandboxPolicy {
	const { egress, ...rest } = policy;
	if (egress === undefined) return { ...rest };
	const { ask: _ask, grants, ...egressRest } = egress;
	return {
		...rest,
		egress: {
			...egressRest,
			grants: {
				origins: [...grants.origins],
				...(grants.session !== undefined ? { session: [...grants.session] } : {}),
			},
		},
	};
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isStringArray = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every((entry) => typeof entry === "string");

/** Restore a serialized {@link MainSandboxPolicy}, validating required fields and reconstructing `egress.grants` Sets. */
export function deserializePaneSandboxPolicy(raw: unknown): MainSandboxPolicy | null {
	if (
		!isRecord(raw) ||
		!isStringArray(raw.writableRoots) ||
		!isStringArray(raw.readOnlyPaths) ||
		!isStringArray(raw.absentGitHooks) ||
		!isStringArray(raw.absentGitFiles) ||
		!isStringArray(raw.pancodeDirs) ||
		typeof raw.network !== "boolean" ||
		typeof raw.unixSockets !== "string" ||
		!(UNIX_SOCKET_MODES as ReadonlyArray<string>).includes(raw.unixSockets) ||
		!isRecord(raw.secretRoots) ||
		typeof raw.secretRoots.workspace !== "string" ||
		!isStringArray(raw.secretRoots.scratchRoots) ||
		!isRecord(raw.env) ||
		!isStringArray(raw.env.passEnv) ||
		!isStringArray(raw.env.secretNames)
	) {
		return null;
	}
	const { egress: rawEgress, ...rest } = raw;
	if (rawEgress === undefined) return rest as unknown as MainSandboxPolicy;
	if (!isRecord(rawEgress) || typeof rawEgress.denyHint !== "string" || !isRecord(rawEgress.grants)) return null;
	const { origins, session } = rawEgress.grants;
	if (!isStringArray(origins) || (session !== undefined && !isStringArray(session))) return null;
	const { ask: _ask, grants: _grants, ...egressRest } = rawEgress;
	return {
		...(rest as unknown as Omit<MainSandboxPolicy, "egress">),
		egress: {
			...(egressRest as Omit<EgressBridgePlan, "ask" | "grants">),
			grants: {
				origins: new Set(origins),
				...(session !== undefined ? { session: new Set(session) } : {}),
			},
		},
	};
}
