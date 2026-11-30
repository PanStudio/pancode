// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Board views a plugin declares (`extensions["dev.pancode"].board.views`). Each runs its command from the workspace
 * root and reads one `pancode.board.view/v1` document from stdout. A view command runs the folder's own files
 * (`uv run python tools/check.py` also builds the folder's pyproject), so it runs only for a loadable plugin whose
 * install record trusts it, in a workspace whose project plugins the operator trusted. Where the main session's own
 * bash runs sandboxed it runs in that sandbox with the network denied, as `pancode prepare` proves a project offline.
 * Every other outcome is a document with one failed row that says why, so the board never shows half a view and
 * never throws.
 */

import path from "node:path";
import { readSettings } from "../../core/config.js";
import { offlineCommandEnv, offlineCommandSandbox, uvDirectory } from "../../core/offline-command.js";
import { hasUvProject, isPythonProjectOfflineReady, uvPassthroughEnv } from "../../core/offline-readiness.js";
import { pancodeWorkspaceRoot } from "../../core/project-root.js";
import { runCommandVector, type SafeCommandResult } from "../../core/safe-exec.js";
import { sandboxAvailability } from "../../core/sandbox/availability.js";
import { type MainSandboxPolicy, mainShellContained } from "../../core/sandbox/main-session.js";
import type { SandboxMode } from "../../core/sandbox/types.js";
import { type BoardViewSource, boardFailureDocument } from "../../core/views/board-source.js";
import { BOARD_VIEW_LIMITS, type BoardViewDocument, parseBoardView } from "../../core/views/board-view.js";
import { projectPackagesTrusted } from "../../core/workspace-trust.js";
import { listInstalledPlugins } from "./state.js";
import type { InstalledPlugin, PluginBoardView } from "./types.js";

/** A view command that has not printed its document by then is stopped and its row says so. */
const BOARD_VIEW_TIMEOUT_MS = 30_000;
/** stdout holds the document; stderr (a uv resolve line, a warning) shares the combined ceiling. */
const BOARD_VIEW_OUTPUT_BYTES = BOARD_VIEW_LIMITS.documentBytes + 256 * 1024;

export interface PluginBoardViewDeps {
	cwd: string;
	run?: typeof runCommandVector;
}

function runRefusal(plugin: InstalledPlugin, root: string): string | null {
	if (plugin.trust !== "trusted")
		return `plugin:${plugin.id} has ${plugin.trust ?? "no"} trust (imported with hub import or from another tool), so PanCode does not run its board command`;
	// A user-scope copy is trusted everywhere, but its command runs this folder's files: the folder must be trusted too.
	if (!projectPackagesTrusted(root, "plugins"))
		return `plugin:${plugin.id}'s board command runs this folder's files, and you have not trusted this folder's plugins, so PanCode does not run it here. Trust them with /trust, or install the pack into this project: pancode hub install plugin:${plugin.id} --project`;
	return null;
}

let uvDirs: Promise<string[]> | undefined;

/** uv's cache, managed-Python and tool directories, asked of uv once per process; none when uv is not installed. */
function uvWritableDirs(root: string): Promise<string[]> {
	uvDirs ??= Promise.all(
		(["cache", "python", "tool"] as const).map((subcommand) =>
			uvDirectory("uv", subcommand, root, uvPassthroughEnv(process.env), undefined).catch(() => null),
		),
	).then((dirs) => dirs.filter((dir): dir is string => dir !== null));
	return uvDirs;
}

/**
 * The sandbox a view command runs in: the network-denied one prepare proves with, uv's own directories writable
 * (uv locks its cache even for an offline read), whenever `safety.sandbox` would contain the main session's bash on
 * this host. Null runs the command as before, behind the trust gates.
 */
async function viewSandbox(root: string): Promise<{ policy: MainSandboxPolicy; env: Record<string, string> } | null> {
	let mode: SandboxMode;
	try {
		mode = readSettings().safety.sandbox;
	} catch {
		// An unreadable settings file stops the session elsewhere; judge with the default meanwhile.
		mode = "auto";
	}
	if (!mainShellContained(mode, sandboxAvailability())) return null;
	const { policy } = offlineCommandSandbox(root, await uvWritableDirs(root));
	return policy === undefined ? null : { policy, env: offlineCommandEnv(process.env) };
}

/** Why a finished command gave no document, or null when stdout is the document to validate. */
function commandFailure(result: SafeCommandResult): string | null {
	if (result.launched === false) return `the command did not start: ${result.stderr.trim() || "no reason given"}`;
	if (result.timedOut) return `the command ran past ${BOARD_VIEW_TIMEOUT_MS / 1000} s and was stopped`;
	if (result.outputCapped || (result.stdoutBytes ?? 0) > BOARD_VIEW_LIMITS.documentBytes)
		return `the command printed more than ${BOARD_VIEW_LIMITS.documentBytes} bytes`;
	if (result.exitCode !== 0) {
		// The line naming the error: Python ends its traceback with it, Node prints its version after it.
		const lines = result.stderr
			.trim()
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line.length > 0);
		const tail = [...lines].reverse().find((line) => /error/iu.test(line)) ?? lines.at(-1) ?? "";
		return `the command exited ${result.exitCode ?? result.signal ?? "abnormally"}${tail ? `: ${tail}` : ""}`;
	}
	return null;
}

async function loadPluginView(
	plugin: InstalledPlugin,
	view: PluginBoardView,
	deps: PluginBoardViewDeps,
	arg: string | undefined,
): Promise<BoardViewDocument> {
	const root = pancodeWorkspaceRoot(deps.cwd);
	const refused = runRefusal(plugin, root);
	if (refused !== null) return boardFailureDocument(view.title, refused, "not run");
	const [program = "", ...rest] = view.command;
	// A workspace-relative program runs from the project, as a course folder's tools/check.py does.
	const file = program.includes("/") ? path.join(root, program) : program;
	const sandbox = await viewSandbox(root);
	try {
		const result = await (deps.run ?? runCommandVector)(file, [...rest, ...(arg === undefined ? [] : [arg])], {
			cwd: root,
			workspaceRoot: root,
			timeoutMs: BOARD_VIEW_TIMEOUT_MS,
			maxOutputBytes: BOARD_VIEW_OUTPUT_BYTES,
			...(sandbox !== null ? { shellSandbox: sandbox.policy, env: sandbox.env } : {}),
		});
		const failure = commandFailure(result);
		// With the network denied a uv project that was never prepared cannot resolve; say what fixes it.
		if (failure !== null && sandbox !== null && hasUvProject(root) && !isPythonProjectOfflineReady(root))
			return boardFailureDocument(
				view.title,
				"board commands run with the network denied, and this project is not prepared for that: run pancode prepare",
				"not prepared",
			);
		if (failure !== null) return boardFailureDocument(view.title, failure);
		const parsed = parseBoardView(result.stdout);
		return parsed.ok
			? parsed.document
			: boardFailureDocument(view.title, `the command printed no valid view: ${parsed.reason}`);
	} catch (error) {
		return boardFailureDocument(view.title, error instanceof Error ? error.message : String(error));
	}
}

/** Why a project copy the workspace no longer approves runs nothing: the plugin listing's own trust diagnostic. */
function trustBlockedReason(plugin: InstalledPlugin): string {
	return (
		plugin.diagnostics.find((diagnostic) => diagnostic.message.includes("/trust"))?.message ??
		`project plugin ${plugin.id} is not approved for this workspace; review it with /trust`
	);
}

/**
 * The board views of every loadable plugin, in plugin then declaration order. A project copy the workspace no longer
 * approves (its install record changed since /trust) keeps its views listed, each loading as one 'not run' row that
 * says why, unless a loadable copy of the same plugin supplies them; nothing of it runs.
 */
export function pluginBoardViewSources(deps: PluginBoardViewDeps): BoardViewSource[] {
	const sources: BoardViewSource[] = [];
	const plugins = listInstalledPlugins(deps.cwd);
	const loaded = new Set(plugins.filter((plugin) => plugin.loadable).map((plugin) => plugin.id));
	for (const plugin of plugins) {
		// Loadable is the gate every other plugin resource passes: valid, compatible, enabled and the effective copy.
		const blocked =
			plugin.trustBlocked === true && plugin.valid && plugin.compatible && plugin.enabled && !loaded.has(plugin.id);
		if (!plugin.loadable && !blocked) continue;
		for (const view of plugin.manifest?.pancode.board?.views ?? []) {
			sources.push({
				id: `plugin:${plugin.id}/${view.id}`,
				title: view.title,
				origin: `plugin:${plugin.id}`,
				refresh: view.refresh,
				load: blocked
					? async () => boardFailureDocument(view.title, trustBlockedReason(plugin), "not run")
					: (arg) => loadPluginView(plugin, view, deps, arg),
			});
		}
	}
	return sources;
}
