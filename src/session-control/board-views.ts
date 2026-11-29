// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Every board view a session offers, and the `/view` provider that lists them. The board dock, `/view` and the GUI
 * read this one list, so a view a pack declares shows the same document on every surface. Core views (the board
 * facts builders) come first, then each loadable plugin's views in declaration order.
 */

import type { BoardViewSource } from "../core/views/board-source.js";
import type { BoardViewDocument } from "../core/views/board-view.js";
import { boardFactViews } from "../domains/board-facts/index.js";
import { pluginBoardViewSources } from "../domains/plugins/index.js";
import { TOOL_PLANES } from "../tools/policy.js";
import type { ArtifactProvider, ViewArtifact } from "./view-artifacts.js";

export interface BoardViewContext {
	cwd: string;
	stateDir: string;
	sessionId: string | null;
}

export function boardViewSources(context: BoardViewContext): BoardViewSource[] {
	return [
		...boardFactViews({ cwd: context.cwd, sessionId: context.sessionId }),
		...pluginBoardViewSources({ cwd: context.cwd }),
	];
}

/**
 * Whether a call to this tool may have changed workspace files, so the board reruns its shown view after the turn.
 * Built-in observe, retrieve and interact tools cannot; anything else (writes, shell, MCP and extension tools) may.
 */
export function toolMayChangeFiles(tool: string): boolean {
	const plane = (TOOL_PLANES as Readonly<Record<string, { plane: string }>>)[tool]?.plane;
	return plane !== "observe" && plane !== "retrieve" && plane !== "interact";
}

/** Rows `/view` keeps for search and copy; the preview draws through `render` at its own width. */
const PLAIN_WIDTH = 100;

/**
 * Board views as `/view` artifacts: listing names the views and runs nothing; opening one loads its document, the
 * same load the dock runs. The surface supplies the renderer, so the layout and its colors are that surface's.
 */
export function boardArtifactProvider(deps: {
	sources: () => ReadonlyArray<BoardViewSource>;
	render: (document: BoardViewDocument, width: number) => string[];
}): ArtifactProvider {
	return {
		category: "board",
		async list(): Promise<ViewArtifact[]> {
			const now = Date.now();
			return deps.sources().map((source) => ({
				id: `board:${source.id}`,
				category: "board",
				title: source.title,
				timestamp: now,
				description: source.origin === "core" ? "board view" : `board view from ${source.origin}`,
				searchText: [source.id, source.origin],
				load: async () => {
					const document = await source.load();
					return {
						lines: deps.render(document, PLAIN_WIDTH),
						format: "text",
						render: (width: number) => deps.render(document, width),
					};
				},
			}));
		},
	};
}
