// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { join } from "node:path";
import { GLYPH, SURFACE_GLYPH } from "../core/glyphs.js";
import { sessionSurfaceState, surfaceStateWords } from "../core/views/surface-state.js";
import { SessionEntriesIndex } from "../domains/session/entries-index.js";
import { foldTaskBoard, taskBoardCounts } from "../domains/session/task-board.js";
import { taskPresentation, taskStateClause, tasksInReadingOrder } from "../domains/session/task-rows.js";
import { filterEntriesToActivePath } from "../domains/session/tree/active-path.js";
import { findSessionDir, readSessionMetaFile } from "../engine/session.js";
import { liveSessionView } from "../lib/heartbeat/heartbeat.js";
import type { ViewOwner } from "../lib/panterm/view-owner.js";
import { followBoard } from "./fleet-view-collective.js";
import { sanitizeBounded } from "./fleet-view-model.js";

/** Only the opener writes the ledger. The view follows its selected branch, even across /tree and compaction. */
export function followTaskBoard(owner: ViewOwner): Promise<number> {
	const { id } = owner;
	const dir = findSessionDir(id);
	const index = new SessionEntriesIndex(join(dir, "current.jsonl"));
	let prior: ReturnType<SessionEntriesIndex["read"]> | undefined;
	let leaf: string | undefined;
	let rows: string[] = [];
	let activity = "";
	let lastPoll = -Infinity;
	function pull(): boolean {
		if (performance.now() - lastPoll < 900) return false;
		lastPoll = performance.now();
		const live = liveSessionView(id)?.record.activity;
		const next = JSON.stringify(live ?? null);
		try {
			const meta = readSessionMetaFile(join(dir, "meta.json"));
			if (!meta.ok) throw new Error(meta.message);
			const selected =
				"pinnedLeafTurnId" in meta.meta && typeof meta.meta.pinnedLeafTurnId === "string"
					? meta.meta.pinnedLeafTurnId
					: undefined;
			const entries = index.read();
			if (entries === prior && selected === leaf && next === activity) return false;
			const board = foldTaskBoard(filterEntriesToActivePath(entries, selected));
			const state = sessionSurfaceState(live?.state);
			const decisions = live?.decisions ?? (live?.waitingOn ? [live.waitingOn] : []);
			rows = [
				`Task board ${GLYPH.sep} ${SURFACE_GLYPH[state]} ${live ? surfaceStateWords(state) : "connecting"}`,
				...decisions.map((d) => `${SURFACE_GLYPH.waiting} ${d.tool}: ${d.text || d.reason || d.target || "needs input"}`),
			];
			if (board) {
				const counts = taskBoardCounts(board);
				rows.push(`${counts.completed}/${counts.total} done ${GLYPH.sep} ${board.title}`);
				for (const task of tasksInReadingOrder(board.tasks)) {
					rows.push(`${taskPresentation(task).glyph} ${task.id} ${task.title} ${GLYPH.sep} ${taskStateClause(task)}`);
				}
			} else rows.push("No session tasks yet");
			prior = entries;
			leaf = selected;
			activity = next;
		} catch (error) {
			prior = undefined;
			rows = ["Task board", `Cannot read session: ${error instanceof Error ? error.message : String(error)}`];
		}
		return true;
	}
	pull();
	return followBoard({
		owner,
		title: "Task board",
		closeOnLeft: true,
		pull,
		render(width) {
			const limit = Math.max(1, (process.stdout.rows || 24) - 1);
			const tail = rows.length > limit ? `+${rows.length - limit} more ${GLYPH.sep} q to close` : "q to close";
			return [...rows.slice(0, limit), tail].map((line) => sanitizeBounded(line.replace(/\s+/gu, " "), width));
		},
	});
}
