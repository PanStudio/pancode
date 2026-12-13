// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Every board view a session offers, and the `/views` provider that lists them. The in-process Board panel, `/views` and the GUI
 * read this one list, so a view shows the same document on every surface.
 */

import { BUILTIN_TOOLS } from "../core/builtin-tools.js";
import { GLYPH } from "../core/glyphs.js";
import type { BuiltinToolName } from "../core/tool-names.js";
import type { BoardViewSource } from "../core/views/board-source.js";
import type { BoardViewDocument } from "../core/views/board-view.js";
import { boardFactViews } from "../domains/board-facts/index.js";
import type { ArtifactProvider, ViewArtifact } from "./view-artifacts.js";

interface BoardViewContext {
	cwd: string;
	stateDir: string;
	sessionId: string | null;
}

export function boardViewSources(context: BoardViewContext): BoardViewSource[] {
	return boardFactViews({ cwd: context.cwd, sessionId: context.sessionId });
}

/**
 * Whether a call to this tool may have changed workspace files, so the board reruns its shown view after the turn.
 * Built-in observe, retrieve and interact tools cannot; anything else (writes, shell, MCP and extension tools) may.
 */
export function toolMayChangeFiles(tool: string): boolean {
	const plane = Object.hasOwn(BUILTIN_TOOLS, tool) ? BUILTIN_TOOLS[tool as BuiltinToolName].plane : undefined;
	return plane !== "observe" && plane !== "retrieve" && plane !== "interact";
}

/** Rows `/views` keeps for search and copy; the preview draws through `render` at its own width. */
const PLAIN_WIDTH = 100;

/** One board view, or one of its rows one level down, as a `/views` artifact. */
function boardArtifact(
	source: BoardViewSource,
	deps: { render: (document: BoardViewDocument, width: number) => string[] },
	timestamp: number,
	open?: { word: string; label: string; parentId: string },
): ViewArtifact {
	const id = open === undefined ? `board:${source.id}` : `${open.parentId}>${open.word}`;
	return {
		id,
		category: "board",
		title: open === undefined ? source.title : `${source.title} ${GLYPH.crumb} ${open.label}`,
		timestamp,
		description: "board view",
		searchText: [source.id, ...(open === undefined ? [] : [open.word])],
		load: async () => {
			const document = await source.load(open?.word);
			const rows = document.sections.flatMap((section): Array<{ word: string; label: string }> => {
				if (section.kind === "status")
					return section.rows.flatMap((row) => (row.open === undefined ? [] : [{ word: row.open, label: row.label }]));
				if (section.kind === "table")
					return section.rows.flatMap((row, index) => {
						const word = section.open?.[index] ?? null;
						return word === null ? [] : [{ word, label: String(row[0] ?? word) }];
					});
				return [];
			});
			// One child per word: two rows opening the same level are one destination.
			const children = rows
				.filter((row, index) => row.word !== open?.word && rows.findIndex((other) => other.word === row.word) === index)
				.map((row) => boardArtifact(source, deps, timestamp, { ...row, parentId: id }));
			return {
				lines: deps.render(document, PLAIN_WIDTH),
				format: "text",
				render: (width: number) => deps.render(document, width),
				children,
			};
		},
	};
}

/**
 * Board views as `/views` artifacts: listing names the views and runs nothing; opening one loads its document, the
 * same load the dock runs, and lists its drill-down rows under it. The surface supplies the renderer, so the layout
 * and its colors are that surface's.
 */
export function boardArtifactProvider(deps: {
	sources: () => ReadonlyArray<BoardViewSource>;
	render: (document: BoardViewDocument, width: number) => string[];
}): ArtifactProvider {
	return {
		category: "board",
		async list(): Promise<ViewArtifact[]> {
			const now = Date.now();
			// One millisecond apart, newest first: the list sorts by time, and this keeps the board's own view order.
			return deps.sources().map((source, index) => boardArtifact(source, deps, now - index));
		},
	};
}
