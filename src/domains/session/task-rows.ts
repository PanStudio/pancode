// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { GLYPH } from "../../core/glyphs.js";
import {
	hasRunInFlight,
	observedTaskChecks,
	type TaskBoardTask,
	taskCompletionStanding,
	taskRunsSummary,
} from "./task-board.js";

const STATUS_PRESENTATION = {
	pending: { glyph: GLYPH.queued, token: "annotation", label: "pending" },
	active: { glyph: GLYPH.running, token: "activity", label: "active" },
	completed: { glyph: GLYPH.ok, token: "success", label: "done" },
	blocked: { glyph: GLYPH.warn, token: "warning", label: "blocked" },
	cancelled: { glyph: GLYPH.cancelled, token: "annotation", label: "dropped" },
} as const;

export function taskIsWaiting(task: TaskBoardTask): boolean {
	return task.status === "active" && hasRunInFlight(task);
}

function taskReadingRank(task: TaskBoardTask): number {
	if (task.status === "active") return taskIsWaiting(task) ? 1 : 0;
	if (task.status === "blocked") return 2;
	if (task.status === "pending") return 3;
	if (task.status === "cancelled") return 7;
	const standing = taskCompletionStanding(task);
	return standing === "unverified" ? 4 : standing === "claim only" ? 5 : 6;
}

export function taskIsLive(task: TaskBoardTask): boolean {
	return task.status === "pending" || task.status === "active" || task.status === "blocked";
}

export function tasksInReadingOrder(tasks: ReadonlyArray<TaskBoardTask>): TaskBoardTask[] {
	return [...tasks].sort((a, b) => taskReadingRank(a) - taskReadingRank(b));
}

function waitingWords(task: TaskBoardTask): string {
	const running = (task.runs ?? []).filter((run) => !run.outcome);
	const agents = new Set(running.map((run) => run.agent));
	const [only] = agents;
	const who = agents.size === 1 && only ? `${only} ` : "";
	return `waiting on ${running.length} ${who}${running.length === 1 ? "run" : "runs"}`;
}

export function taskStateClause(task: TaskBoardTask): string {
	const standing = taskCompletionStanding(task);
	const contradicted = standing === "unverified" && observedTaskChecks(task).failed.length > 0;
	const waiting = taskIsWaiting(task);
	return [
		waiting ? waitingWords(task) : standing === "unverified" ? "claimed done" : STATUS_PRESENTATION[task.status].label,
		standing === "checked"
			? "checked"
			: standing === "unverified"
				? contradicted
					? "check failed"
					: "unverified"
				: null,
		task.origin === "user" ? `operator ${task.userTaskId ?? "step"}` : null,
		waiting || (!taskIsLive(task) && (task.runs ?? []).every((run) => run.outcome === "succeeded"))
			? null
			: taskRunsSummary(task),
	]
		.filter(Boolean)
		.join(` ${GLYPH.sep} `);
}

export function taskPresentation(task: TaskBoardTask) {
	const base = STATUS_PRESENTATION[task.status];
	const standing = taskCompletionStanding(task);
	if (standing === "unverified") return { ...base, glyph: GLYPH.warn, token: "warning" } as const;
	if (standing === "claim only") return { ...base, token: "annotation" } as const;
	return base;
}
