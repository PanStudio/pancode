// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { BOARD_VIEW_LIMITS, BOARD_VIEW_SCHEMA, type BoardViewDocument } from "./board-view.js";

/**
 * One view the board can show. Core views and pack views both arrive through this shape, so the dock, `/view` and
 * the GUI never ask where a document came from.
 */
export interface BoardViewSource {
	/** Stable across sessions: a core view's word (`data`), a pack view's `plugin:<name>/<id>`. */
	id: string;
	title: string;
	/** `core`, or the plugin ref that declared it. */
	origin: string;
	/** `turn` reruns after a turn that changed workspace files; `manual` only on the refresh key. */
	refresh: "turn" | "manual";
	/**
	 * The document for this view, or one level down when `arg` is a status row's `open` word. A load never throws:
	 * a failure comes back as {@link boardFailureDocument}.
	 */
	load(arg?: string): Promise<BoardViewDocument>;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: A reason quotes stderr, which may carry terminal controls.
const CONTROL = /[\x00-\x1f\x7f-\x9f\u2028\u2029]+/gu;

// biome-ignore lint/suspicious/noControlCharactersInRegex: Workspace names and queries may carry terminal controls.
const CONTROL_CHARACTER = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/gu;

/**
 * `text` with tab, CR and LF as one space and every other control character as U+FFFD. A view built from workspace
 * names, data and queries shows an odd one in its row instead of failing the whole document's validation.
 */
export function plainBoardText(text: string): string {
	return text.replace(/[\t\r\n]+/gu, " ").replace(CONTROL_CHARACTER, "\uFFFD");
}

/**
 * Resolve a `/board <view>` argument to a source id: exact id wins; otherwise a case-insensitive match against a
 * view's short id (the segment after `/`) or title resolves when it names exactly one view. Several matches come back
 * as candidates so the operator is told which ids to use.
 */
export function resolveBoardViewId(
	sources: ReadonlyArray<Pick<BoardViewSource, "id" | "title">>,
	request: string,
): { id: string } | { ambiguous: string[] } | null {
	const exact = sources.find((source) => source.id === request);
	if (exact !== undefined) return { id: exact.id };
	const needle = request.trim().toLowerCase();
	if (needle.length === 0) return null;
	const matches = sources.filter((source) => {
		const slash = source.id.lastIndexOf("/");
		const shortId = slash >= 0 ? source.id.slice(slash + 1) : source.id;
		return shortId.toLowerCase() === needle || source.title.toLowerCase() === needle;
	});
	if (matches.length === 1 && matches[0] !== undefined) return { id: matches[0].id };
	return matches.length > 1 ? { ambiguous: matches.map((source) => source.id) } : null;
}

/** A view that could not be loaded: one failed status row that names why, valid whatever the reason holds. */
export function boardFailureDocument(title: string, reason: string, label = "not loaded"): BoardViewDocument {
	const plain = (text: string, max: number): string => text.replace(CONTROL, " ").trim().slice(0, max) || "unknown";
	return {
		schema: BOARD_VIEW_SCHEMA,
		title: plain(title, BOARD_VIEW_LIMITS.titleChars),
		updatedAt: new Date().toISOString(),
		sections: [
			{
				kind: "status",
				rows: [
					{
						label: plain(label, BOARD_VIEW_LIMITS.labelChars),
						state: "fail",
						detail: plain(reason, BOARD_VIEW_LIMITS.detailChars),
					},
				],
			},
		],
	};
}
