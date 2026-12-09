// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { isDeepStrictEqual } from "node:util";
import { ToolNames } from "../../core/tool-names.js";
import { type TaskBoardSnapshot, type TaskBoardTask, taskBoardCounts, taskRunsSummary } from "../session/task-board.js";
import type { UserTask } from "../user-tasks/store.js";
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

interface CreateTaskNudgeRegistrationOptions {
	/** Live board snapshot, or null when no board has been declared. */
	getBoard: () => TaskBoardSnapshot | null;
	/** The operator's board edits not yet told to the model, drained by the digest rule. */
	takeOperatorEdits?: () => string[];
	/** The project's operator inbox; the digest states what waits for this session and what changed. */
	getUserTasks?: () => ReadonlyArray<UserTask>;
	/** The session the inbox is read for; a change reseeds the inbox digest. */
	getSessionId?: () => string | null;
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

function buildOpenTasksMessage(board: TaskBoardSnapshot): string {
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
function taskBoardDigest(board: TaskBoardSnapshot): string {
	const counts = taskBoardCounts(board);
	const active = board.tasks
		.filter((task) => task.status === "active")
		.map((task) => `${task.id} ${task.title}${task.runs?.length ? ` (${taskRunsSummary(task)})` : ""}`);
	const pending = board.tasks.filter((task) => task.status === "pending");
	const next = pending.slice(0, 2).map((task) => `${task.id} ${task.title}`);
	const more = pending.length > next.length ? `, +${pending.length - next.length} more` : "";
	const otherRuns = board.tasks
		.filter((task) => task.status !== "active" && task.runs?.length)
		.map((task) => `${task.id} ${taskRunsSummary(task)}`);
	return (
		`[Tasks] Board "${board.title}" ${counts.completed}/${counts.total} done; ` +
		`${active.length > 0 ? `on ${active.join(", ")}` : "no task started"}` +
		`${next.length > 0 ? `; next ${next.join(", ")}${more}` : ""}${otherRuns.length ? `; ${otherRuns.join("; ")}` : ""}.`
	).replace(/\s+/gu, " ");
}

/** Operator inbox rows the digest names before `+N more`. */
const INBOX_NAMED = 3;

/** Another session's handed, picked, or blocked work is never this session's to see. */
function inboxVisible(task: UserTask, sessionId: string | null): boolean {
	if (task.status !== "handed" && task.status !== "picked" && task.status !== "blocked") return true;
	return task.handedSessionId === undefined || task.handedSessionId === sessionId;
}

/** The same predicate as `waitingOperatorTasks` in src/domains/user-tasks/watch.ts, which middleware reaches by type only. */
function inboxWaiting(tasks: ReadonlyArray<UserTask>, sessionId: string | null): UserTask[] {
	return tasks.filter(
		(task) =>
			task.status === "open" ||
			(task.status === "handed" && (task.handedSessionId === undefined || task.handedSessionId === sessionId)),
	);
}

function sameInboxText(left: UserTask, right: UserTask): boolean {
	return (
		left.title === right.title &&
		left.note === right.note &&
		left.blockedReason === right.blockedReason &&
		isDeepStrictEqual(left.acceptance, right.acceptance)
	);
}

/** A linked board row the agent completed: its own recordDone, not the operator's word. */
function completedOnBoard(board: TaskBoardSnapshot | null, userTaskId: string): boolean {
	return board?.tasks.some((row) => row.userTaskId === userTaskId && row.status === "completed") === true;
}

/** A linked board row the agent blocked: its own recordBlocked, not the operator's word. */
function blockedOnBoard(board: TaskBoardSnapshot | null, userTaskId: string): boolean {
	return board?.tasks.some((row) => row.userTaskId === userTaskId && row.status === "blocked") === true;
}

/** What the operator changed in the inbox since the last read; the agent's own picks and completions are not news. */
function inboxChanges(
	prev: ReadonlyArray<UserTask>,
	next: ReadonlyArray<UserTask>,
	sessionId: string | null,
	board: TaskBoardSnapshot | null,
): string[] {
	const before = new Map(prev.map((task) => [task.id, task]));
	const changes: string[] = [];
	for (const task of next) {
		const old = before.get(task.id);
		const visible = inboxVisible(task, sessionId);
		if (!old) {
			if (visible && (task.status === "open" || task.status === "handed")) changes.push(`added ${task.id} ${task.title}`);
		} else if (old.status === "open" && task.status === "handed") {
			if (visible) changes.push(`handed ${task.id}${task.handedSessionId === sessionId ? " to this session" : ""}`);
		} else if (old.status === task.status) {
			if (visible && !sameInboxText(old, task)) changes.push(`edited ${task.id}`);
		} else if (task.status === "blocked") {
			if (visible && !blockedOnBoard(board, task.id)) {
				changes.push(`operator blocked ${task.id}${task.blockedReason ? `: ${task.blockedReason}` : ""}`);
			}
		} else if (
			old.status === "blocked" &&
			(task.status === "open" || task.status === "handed" || task.status === "picked")
		) {
			if (visible) changes.push(`operator unblocked ${task.id}`);
		} else if (
			(old.status === "open" || old.status === "handed" || old.status === "blocked") &&
			(task.status === "done" || task.status === "dropped")
		) {
			// A waiting task closed is the operator's word unless a linked board row the agent completed recorded it as done;
			// a drop is always the operator's word.
			if (inboxVisible(old, sessionId) && (task.status === "dropped" || !completedOnBoard(board, task.id)))
				changes.push(`operator marked ${task.id} ${task.status}`);
		} else if (
			old.status === "picked" &&
			old.handedSessionId === sessionId &&
			// A linked board row the agent completed is its own recordDone, not the operator's word; a drop always is.
			(task.status === "dropped" || (task.status === "done" && !completedOnBoard(board, task.id)))
		) {
			changes.push(`operator marked ${task.id} ${task.status}`);
		}
	}
	const present = new Set(next.map((task) => task.id));
	for (const old of prev) {
		if (!present.has(old.id) && (old.status === "open" || old.status === "handed") && inboxVisible(old, sessionId))
			changes.push(`removed ${old.id}`);
	}
	const after = new Set(next.filter((task) => inboxVisible(task, sessionId)).map((task) => task.id));
	const common = prev.filter((task) => inboxVisible(task, sessionId) && after.has(task.id)).map((task) => task.id);
	const commonSet = new Set(common);
	const reordered = next.filter((task) => commonSet.has(task.id)).map((task) => task.id);
	if (reordered.some((id, index) => common[index] !== id)) changes.push("reordered the inbox");
	return changes;
}

function inboxNote(waiting: ReadonlyArray<UserTask>, changes: ReadonlyArray<string>, sessionId: string | null): string {
	const named = waiting
		.slice(0, INBOX_NAMED)
		.map(
			(task) =>
				`${task.id} ${task.title} (${task.status === "open" ? "open" : task.handedSessionId === sessionId ? "handed here" : "handed"})`,
		);
	const more = waiting.length > named.length ? `, +${waiting.length - named.length} more` : "";
	const head = waiting.length > 0 ? `${waiting.length} waiting: ${named.join(", ")}${more}.` : "none waiting.";
	const changed = changes.length > 0 ? ` Changed: ${changes.join("; ")}.` : "";
	return `[Operator inbox] ${head}${changed} Pick an operator task only when an operator turn hands it to you.`.replace(
		/\s+/gu,
		" ",
	);
}

/** Reminders ride the uncached tail; nested calls and harness observations have no model result of their own. */
export function createTaskBoardDigestRegistration(
	options: CreateTaskNudgeRegistrationOptions,
): MiddlewareHookRegistration {
	let seen: TaskBoardSnapshot | null = null;
	let calls = 0;
	let inboxSeen: ReadonlyArray<UserTask> | null = null;
	let inboxSid: string | null = null;

	/** The board digest, with the same bookkeeping as before the inbox joined it. */
	const boardMessage = (start: boolean, board: TaskBoardSnapshot | null): string | null => {
		// The store returns the same immutable snapshot on reads; equal-content writes aren't progress either.
		const changed = board !== seen && !isDeepStrictEqual(board, seen);
		seen = board;
		if (start || changed) calls = 0;
		if (!board) return null;
		const edits = options.takeOperatorEdits?.() ?? [];
		if (!edits.length && !start && (changed || ++calls < STALE_BOARD_CALLS)) return null;
		calls = 0;
		if (!edits.length && !openTasks(board).length) return null;
		let message = taskBoardDigest(board);
		if (edits.length)
			message += ` The operator edited the board: ${edits.join("; ").replace(/\s+/gu, " ")}. Work the board as it now stands.`;
		else if (!start)
			message += ` ${STALE_BOARD_CALLS} tool calls ran since the board last changed: close what its check has shown finished, add steps the work revealed and drop moot ones.`;
		return message;
	};

	/** At turn start what waits and what changed; after a tool only what changed. */
	const inboxMessage = (start: boolean, board: TaskBoardSnapshot | null): string | null => {
		if (!options.getUserTasks) return null;
		let tasks: ReadonlyArray<UserTask>;
		try {
			tasks = options.getUserTasks();
		} catch {
			return null;
		}
		const sessionId = options.getSessionId?.() ?? null;
		const changes = inboxSeen === null || sessionId !== inboxSid ? [] : inboxChanges(inboxSeen, tasks, sessionId, board);
		inboxSeen = tasks;
		inboxSid = sessionId;
		const waiting = inboxWaiting(tasks, sessionId);
		if (changes.length === 0 && (!start || waiting.length === 0)) return null;
		return inboxNote(waiting, changes, sessionId);
	};

	return {
		id: "observer.task-board-digest",
		description: "states the open task board at each turn start and after a run of tool calls that left it unchanged",
		hooks: ["turn_start", "after_tool"],
		evidence: "count:calls-since-change@task-board",
		evaluate(input: MiddlewareHookInput): ReadonlyArray<MiddlewareEffect> {
			const start = input.hook === "turn_start";
			const { turnMode, nested, origin } = input.metadata ?? {};
			if (
				turnMode === "proposal" ||
				turnMode === "answer" ||
				(!start && (!input.toolName || nested || origin === "harness"))
			)
				return [];
			let board: TaskBoardSnapshot | null;
			try {
				board = options.getBoard();
			} catch {
				return [];
			}
			const parts = [boardMessage(start, board), inboxMessage(start, board)].filter(
				(part): part is string => part !== null,
			);
			if (parts.length === 0) return [];
			return [{ kind: start ? "inject_reminder" : "annotate_tool_result", severity: "info", message: parts.join(" ") }];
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
				// Bookkeeping for the model: the ledger keeps it for /views, the operator's transcript shows no row. A declared turn
				// is over, so it gets none: the sealed fact and the next turn's board digest carry the open tasks.
				...(input.metadata?.completionState === undefined
					? [{ kind: "inject_reminder", message, severity: "warn", audience: "model" } as const]
					: []),
			];
		},
	};
}
