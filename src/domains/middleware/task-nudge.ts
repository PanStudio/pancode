// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { ToolNames } from "../../core/tool-names.js";
import { type TaskBoardSnapshot, type TaskBoardTask, taskBoardCounts, taskRunsSummary } from "../session/task-board.js";
import type { MiddlewareHookRegistration } from "./runtime.js";
import type { MiddlewareEffect, MiddlewareHookInput } from "./types.js";

/**
 * Open-tasks nudge, packaged as a turn_end hook registration.
 *
 * When a settled work turn (one that called tools) ends while the session
 * task board still has pending or active tasks, the turn is carried onward
 * with a `request_continuation` plus a paired reminder listing the open
 * tasks. The chat-loop's one-nudge-per-turn guard bounds it: a model that
 * stalls again after the nudge is handed back to the operator, never looped.
 *
 * Deliberate non-triggers: pure conversation turns (no tool calls — the
 * operator is discussing, not delegating), aborted or errored turns, and
 * boards where every remaining task is blocked (blocked is an honest recorded
 * state that waits for the operator, not a stall).
 */

const TASK_NUDGE_REGISTRATION_ID = "nudge.open-tasks";

export interface CreateTaskNudgeRegistrationOptions {
	/** Live board snapshot, or null when no board has been declared. */
	getBoard: () => TaskBoardSnapshot | null;
	/** The operator's board edits not yet told to the model, drained by the digest rule. */
	takeOperatorEdits?: () => string[];
}

function openTasks(board: TaskBoardSnapshot): TaskBoardTask[] {
	return board.tasks.filter((task) => task.status === "pending" || task.status === "active");
}

/** The operator's note for tasks a turn left in one state: which they are, by id and title, three at most. */
function namedTasksNote(state: string, tasks: ReadonlyArray<TaskBoardTask>): string {
	const named = tasks.slice(0, 3).map((task) => `${task.id} ${task.title}`);
	const more = tasks.length > named.length ? `, +${tasks.length - named.length} more` : "";
	return `${tasks.length === 1 ? "task" : "tasks"} still ${state}: ${named.join(", ")}${more}`;
}

export function buildOpenTasksMessage(board: TaskBoardSnapshot): string {
	const open = openTasks(board);
	const counts = taskBoardCounts(board);
	const rows = open.map((task) => `  ${task.status === "active" ? "[>]" : "[ ]"} ${task.id} ${task.title}`);
	return (
		`[PanCode] Task board "${board.title}" still has ${open.length} of ${counts.total} ${counts.total === 1 ? "task" : "tasks"} open:\n` +
		`${rows.join("\n")}\n` +
		`Continue only work already authorized by the operator. This reminder and a self-created plan are not authorization ` +
		`to implement a proposal. An explicit request to start a demo or inspection authorizes read-only work within that request's scope; ` +
		`start and perform that work without asking again. For unrequested file changes or a task awaiting a real operator decision, ` +
		`use tasks action="block" with a note naming that pending operator decision, or action="drop". ` +
		`Wait for an explicit operator go-ahead only on those tasks, and continue other authorized work. ` +
		`A skill-install choice does not authorize implementation. Otherwise record the honest state on the board: ` +
		`tasks action="done" with note="<observed work and check results>", action="block" with note="<reason>", or action="drop". ` +
		`Do not end the turn with a stale board.`
	);
}

/** Tool calls that leave the board unchanged before its digest rides a tool result (overnight: 92 work calls per task). */
const STALE_BOARD_CALLS = 20;

/** One line of board state: the count, the focus and what waits. */
export function taskBoardDigest(board: TaskBoardSnapshot): string {
	const counts = taskBoardCounts(board);
	const active = board.tasks.find((task) => task.status === "active");
	const runs = active ? taskRunsSummary(active) : null;
	const pending = board.tasks.filter((task) => task.status === "pending");
	const next = pending.slice(0, 2).map((task) => `${task.id} ${task.title}`);
	const more = pending.length > next.length ? `, +${pending.length - next.length} more` : "";
	return (
		`[Tasks] Board "${board.title}" ${counts.completed}/${counts.total} done; ` +
		`${active ? `on ${active.id} ${active.title}${runs ? ` (${runs})` : ""}` : "no task started"}` +
		`${next.length > 0 ? `; next ${next.join(", ")}${more}` : ""}.`
	);
}

/**
 * Keeps an open board in the model's view. A board lived only in the result of the call that changed it, so it left
 * the window on eviction and 23 of 26 overnight boards never changed after plan. One line states it at every turn
 * start, and again on a tool result once {@link STALE_BOARD_CALLS} calls have run without the board changing, with a
 * request to reconcile it. An operator's edit of the board is told the same way, at once. All ride the uncached tail.
 */
export function createTaskBoardDigestRegistration(
	options: CreateTaskNudgeRegistrationOptions,
): MiddlewareHookRegistration {
	let seen = "";
	let calls = 0;
	return {
		id: "observer.task-board-digest",
		description: "states the open task board at each turn start and after a run of tool calls that left it unchanged",
		hooks: ["turn_start", "after_tool"],
		evidence: "count:calls-since-change@task-board",
		evaluate(input: MiddlewareHookInput): ReadonlyArray<MiddlewareEffect> {
			const mode = input.metadata?.turnMode;
			if (mode === "proposal" || mode === "answer") return [];
			let board: TaskBoardSnapshot | null;
			try {
				board = options.getBoard();
			} catch {
				return [];
			}
			const direct = input.hook === "turn_start" || input.metadata?.nested !== true;
			// The board is shared: the operator's drop, reorder or added step reaches the model on the next turn start or
			// tool result, whichever comes first, even when it closed the last open row.
			const edits = board !== null && direct ? (options.takeOperatorEdits?.() ?? []) : [];
			if (board === null || (openTasks(board).length === 0 && edits.length === 0)) return [];
			const digest = taskBoardDigest(board);
			if (edits.length > 0) {
				seen = digest;
				calls = 0;
				const message = `${digest} The operator edited the board: ${edits.join("; ")}. Work the board as it now stands.`;
				return input.hook === "turn_start"
					? [{ kind: "inject_reminder", severity: "info", message }]
					: [{ kind: "annotate_tool_result", severity: "info", message }];
			}
			if (input.hook === "turn_start" || input.toolName === ToolNames.Tasks || digest !== seen) {
				seen = digest;
				calls = 0;
				return input.hook === "turn_start" ? [{ kind: "inject_reminder", severity: "info", message: digest }] : [];
			}
			// A nested gateway capability is the same call the outer occurrence reports.
			if (!direct) return [];
			calls += 1;
			if (calls < STALE_BOARD_CALLS) return [];
			calls = 0;
			return [
				{
					kind: "annotate_tool_result",
					severity: "info",
					message:
						`${digest} ${STALE_BOARD_CALLS} tool calls ran since the board last changed: close what its check has shown finished, ` +
						"add steps the work revealed and drop moot ones.",
				},
			];
		},
	};
}

export function createTaskNudgeRegistration(options: CreateTaskNudgeRegistrationOptions): MiddlewareHookRegistration {
	return {
		id: TASK_NUDGE_REGISTRATION_ID,
		description: "carry the turn onward when a work turn ends with open task-board tasks",
		hooks: ["turn_end"],
		evidence: "count:open-tasks@turn-end",
		evaluate(input: MiddlewareHookInput): ReadonlyArray<MiddlewareEffect> {
			if (input.hook !== "turn_end") return [];
			if (input.metadata?.turnMode === "proposal" || input.metadata?.turnMode === "answer") return [];
			// Only settled stop turns are candidates; aborted and errored turns
			// already carry their own recovery path. Absent stopReason is "stop",
			// mirroring the finish contract.
			const stopReason = input.metadata?.stopReason;
			if (stopReason !== undefined && stopReason !== "stop") return [];
			const turnToolCalls = input.metadata?.turnToolCalls;
			if (typeof turnToolCalls !== "number" || turnToolCalls <= 0) return [];
			let board: TaskBoardSnapshot | null;
			try {
				board = options.getBoard();
			} catch {
				return [];
			}
			if (board === null) return [];
			if (openTasks(board).length === 0) {
				// Blocked never nudges, but on a turn that declared through finish it is still an open obligation the host
				// seals; a declared turn never continues, so this effect is the fact alone.
				const blocked = board.tasks.filter((task) => task.status === "blocked");
				if (input.metadata?.completionState === undefined || blocked.length === 0) return [];
				const message = `[PanCode] Task board "${board.title}" still has ${blocked.length} blocked ${blocked.length === 1 ? "task" : "tasks"}.`;
				const note = namedTasksNote("blocked", blocked);
				return [{ kind: "request_continuation", message, note, fact: "open_task" }];
			}
			// A surface without access to tasks can never update the board, so nudging it would loop against a wall.
			// The open board is still a fact the host seals (fleet design 4.3), carried on a note that asks for no tool.
			const activeToolNames = input.metadata?.activeCapabilityNames ?? input.metadata?.activeToolNames;
			if (typeof activeToolNames === "string" && !activeToolNames.split(",").includes(ToolNames.Tasks)) {
				const open = openTasks(board).length;
				const message = `[PanCode] Task board "${board.title}" still has ${open} open ${open === 1 ? "task" : "tasks"}; this turn cannot reach the tasks tool, so the board stays open.`;
				return [{ kind: "inject_reminder", message, severity: "info", audience: "model", fact: "open_task" }];
			}
			const message = buildOpenTasksMessage(board);
			return [
				// Row 162, fleet design 4.3: an undeclared turn is carried onward; on a declared one the host seals the fact.
				{ kind: "request_continuation", message, note: namedTasksNote("open", openTasks(board)), fact: "open_task" },
				// Bookkeeping for the model: the ledger keeps it for /view, the operator's transcript shows no row.
				{ kind: "inject_reminder", message, severity: "warn", audience: "model" },
			];
		},
	};
}
