// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Board views a plugin declares (`extensions["dev.pancode"].board.views`). Each runs its command from the workspace
 * root and reads one `pancode.board.view/v1` document from stdout. Only a loadable plugin whose install record
 * trusts it runs anything; every other outcome is a document with one failed row that says why, so the board never
 * shows half a view and never throws.
 */

import path from "node:path";
import { pancodeWorkspaceRoot } from "../../core/project-root.js";
import { runCommandVector, type SafeCommandResult } from "../../core/safe-exec.js";
import { type BoardViewSource, boardFailureDocument } from "../../core/views/board-source.js";
import { BOARD_VIEW_LIMITS, type BoardViewDocument, parseBoardView } from "../../core/views/board-view.js";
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

function runRefusal(plugin: InstalledPlugin): string | null {
	if (plugin.trust === "trusted") return null;
	return `plugin:${plugin.id} has ${plugin.trust ?? "no"} trust (imported from a path or another tool), so PanCode does not run its board command`;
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
	const refused = runRefusal(plugin);
	if (refused !== null) return boardFailureDocument(view.title, refused, "not run");
	const root = pancodeWorkspaceRoot(deps.cwd);
	const [program = "", ...rest] = view.command;
	// A workspace-relative program runs from the project, as a course folder's tools/check.py does.
	const file = program.includes("/") ? path.join(root, program) : program;
	try {
		const result = await (deps.run ?? runCommandVector)(file, [...rest, ...(arg === undefined ? [] : [arg])], {
			cwd: root,
			workspaceRoot: root,
			timeoutMs: BOARD_VIEW_TIMEOUT_MS,
			maxOutputBytes: BOARD_VIEW_OUTPUT_BYTES,
		});
		const failure = commandFailure(result);
		if (failure !== null) return boardFailureDocument(view.title, failure);
		const parsed = parseBoardView(result.stdout);
		return parsed.ok
			? parsed.document
			: boardFailureDocument(view.title, `the command printed no valid view: ${parsed.reason}`);
	} catch (error) {
		return boardFailureDocument(view.title, error instanceof Error ? error.message : String(error));
	}
}

/** The board views of every loadable plugin, in plugin then declaration order. */
export function pluginBoardViewSources(deps: PluginBoardViewDeps): BoardViewSource[] {
	const sources: BoardViewSource[] = [];
	for (const plugin of listInstalledPlugins(deps.cwd)) {
		// Loadable is the gate every other plugin resource passes: valid, compatible, enabled and the effective copy.
		const views = plugin.loadable ? plugin.manifest?.pancode.board?.views : undefined;
		for (const view of views ?? []) {
			sources.push({
				id: `plugin:${plugin.id}/${view.id}`,
				title: view.title,
				origin: `plugin:${plugin.id}`,
				refresh: view.refresh,
				load: (arg) => loadPluginView(plugin, view, deps, arg),
			});
		}
	}
	return sources;
}
