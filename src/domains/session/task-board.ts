// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import { TASK_BOARD_COMPLETION_CLAIM_PREFIX } from "../../core/task-board-claims.js";
import {
	isSessionEntry,
	type TaskLedgerGoal,
	type TaskLedgerStatus,
	type TaskLedgerValidationEvidence,
} from "./entries.js";

/**
 * The session task board: the live state behind the `tasks` tool, the footer
 * tasks row, and the /tasks overlay. Every mutation persists a full-snapshot
 * `taskLedger` entry, so the board is replayable from the JSONL alone and
 * survives resume/fork without any side-car state.
 *
 * Shape mapping onto TaskLedgerEntry:
 *   - the board title is the single top-level goal
 *   - tasks are subgoals with parentGoalId pointing at that goal
 *   - a completion note is a claim on the completed subgoal; validation rows
 *     remain separate from the agent's account of the work
 */

const TASK_BOARD_GOAL_ID = "board";

export interface TaskBoardTask {
	id: string;
	title: string;
	status: TaskLedgerStatus;
	origin?: "agent" | "user";
	userTaskId?: string;
	/** Operator requirements are declarations, not projected verifier execution results. */
	requiredValidationEvidence?: TaskLedgerValidationEvidence[];
	/** Block or drop reason; empty for pending/active/completed tasks. */
	reason?: string;
	/** Free-text completion claim, not an observed validation result. */
	evidence?: string;
	/** Dispatch runs linked to this task (see {@link TaskBoardStore.attachRun}), each with how it ended once it has. */
	runs?: TaskLedgerGoal["runs"];
}

/** A run of the task has not ended yet; a refold marks every run of an old entry ended. */
export function hasRunInFlight(task: TaskBoardTask): boolean {
	return task.runs?.some((run) => !run.outcome) === true;
}

/** A row's dispatched runs in a few words, such as "runs: 1 running, 2 succeeded". */
export function taskRunsSummary(task: TaskBoardTask): string | null {
	if (!task.runs?.length) return null;
	const counts = new Map<string, number>();
	for (const run of task.runs) counts.set(run.outcome ?? "running", (counts.get(run.outcome ?? "running") ?? 0) + 1);
	return `runs: ${[...counts].map(([state, count]) => `${count} ${state}`).join(", ")}`;
}

export interface TaskBoardSnapshot {
	/** Stable identity for this plan generation; task display ids are reusable. */
	boardId: string;
	title: string;
	tasks: ReadonlyArray<TaskBoardTask>;
	/**
	 * Dispatch runs currently in flight while this board is live, attached by
	 * the orchestrator from the dispatch bus. Process-local linkage: it is
	 * persisted on every snapshot so the JSONL records which runs served the
	 * board, but a refold after resume/fork restores it empty because those
	 * runs belong to the process that dispatched them.
	 */
	activeRunIds: ReadonlyArray<string>;
	/**
	 * The row the agent started last, where a new dispatch call's first run links. Process-local like the run links and
	 * never persisted: a refold after resume, fork or a session switch leaves it unset, because which row was started
	 * last is not on record. Read it through {@link focusTask}.
	 */
	focusId?: string;
}

interface TaskBoardCounts {
	total: number;
	completed: number;
	active: number;
	pending: number;
	blocked: number;
	cancelled: number;
	/** Tasks still owed work: pending + active. */
	open: number;
}

/** A check PanCode saw finish, as opposed to what a completion note says about it. */
export interface ObservedCheck {
	name: string;
	/** The package script or verifier id this ran, when it ran in the workspace root. */
	check?: string;
	passed: boolean;
	observedAt: string;
}

/** How a completed task stands: a check backs it, nothing but its note does, or a check is failed or owed. */
type TaskCompletionStanding = "checked" | "claim only" | "unverified";

/** The checks observed behind a task, for reading apart from its note. */
export function observedTaskChecks(task: TaskBoardTask): { passed: ObservedCheck[]; failed: ObservedCheck[] } {
	const passed: ObservedCheck[] = [];
	const failed: ObservedCheck[] = [];
	for (const row of task.requiredValidationEvidence ?? []) {
		if (!row.observedAt || (row.status !== "passed" && row.status !== "failed")) continue;
		const item = { name: row.command ?? row.description, passed: row.status === "passed", observedAt: row.observedAt };
		(item.passed ? passed : failed).push(item);
	}
	return { passed, failed };
}

export function taskCompletionStanding(task: TaskBoardTask): TaskCompletionStanding | null {
	if (task.status !== "completed") return null;
	if (unverifiedTaskChecks(task)) return "unverified";
	return observedTaskChecks(task).passed.length > 0 ? "checked" : "claim only";
}

/** A completed row can describe delivered work while its required checks remain open. */
export function unverifiedTaskChecks(task: TaskBoardTask): { failed: string[]; noRecordedPass: string[] } | null {
	if (task.status !== "completed") return null;
	const checks = task.requiredValidationEvidence ?? [];
	if (checks.length === 0) return null;
	const failed: string[] = [];
	const noRecordedPass: string[] = [];
	for (const check of checks) {
		const name = check.command ?? check.description;
		if (check.status === "passed" && check.observedAt) continue;
		if (check.status === "failed" && check.observedAt) failed.push(name);
		else noRecordedPass.push(name);
	}
	return failed.length > 0 || noRecordedPass.length > 0 ? { failed, noRecordedPass } : null;
}

interface TaskBoardInitialState {
	/** A proposal can be recorded without briefly creating runnable work. */
	initialStatus?: "pending" | "blocked";
	reason?: string;
}

export type TaskBoardMutation =
	| ({ op: "plan"; title: string; tasks: ReadonlyArray<string> } & TaskBoardInitialState)
	/** `after` inserts behind that row instead of appending; `origin: "user"` is a step the operator put on the board. */
	| ({ op: "add"; tasks: ReadonlyArray<string>; after?: string; origin?: "user" } & TaskBoardInitialState)
	/** Swap a pending task with the pending one before (-1) or after (1) it: the order of what is next. */
	| { op: "move"; id: string; by: -1 | 1 }
	| { op: "pick"; title: string; userTaskId: string; verification?: ReadonlyArray<{ check: string; timeoutMs: number }> }
	| { op: "start"; id: string }
	| { op: "done"; id: string; evidence: string }
	| { op: "block"; id: string; reason: string }
	| { op: "drop"; id: string; reason?: string };

export type TaskBoardMutationResult =
	| { ok: true; board: TaskBoardSnapshot; notes: ReadonlyArray<string> }
	| { ok: false; message: string };

/**
 * The fields a `taskLedger` entry carries beyond the BaseSessionEntry
 * envelope. `appendEntry` fills turnId/timestamp; parentTurnId stays null
 * because ledger snapshots are side-car bookkeeping (like label entries)
 * that never project into the derived turn tree.
 */
export interface TaskLedgerEntryFields {
	kind: "taskLedger";
	parentTurnId: null;
	boardId: string;
	goals: TaskLedgerGoal[];
	subgoals: TaskLedgerGoal[];
	activeRunIds: string[];
	requiredValidationEvidence: TaskLedgerValidationEvidence[];
}

interface TaskBoardStoreDeps {
	/**
	 * Current session id, or null when no session is bound. The store keys its
	 * in-memory board on this: a resume/fork/new-session switch invalidates the
	 * cache and the next read refolds the board from the session's entries.
	 */
	getSessionId?: () => string | null;
	/** Session entries for refolding after a session switch. */
	readEntries?: () => ReadonlyArray<unknown>;
	/** Persist one full-snapshot taskLedger entry. Absent means in-memory only. */
	appendEntry?: (entry: TaskLedgerEntryFields) => void;
	/** The checks standing behind a task on the session path, stamped on it as it closes or blocks. */
	observeChecks?: (boardId: string, taskId: string) => ReadonlyArray<ObservedCheck>;
	/** Stable board-id source; injectable for deterministic contract tests. */
	createBoardId?: () => string;
	now?: () => Date;
}

export interface SessionTaskHistoryBoard {
	boardId: string;
	title: string;
	tasks: ReadonlyArray<TaskBoardTask>;
	lastSnapshotAt: string;
}

export interface TaskBoardStore {
	/** Current board, refolded from the session ledger after a session switch. */
	snapshot(): TaskBoardSnapshot | null;
	/**
	 * Current in-memory projection only. Unlike snapshot(), this never reads or
	 * folds the session ledger and returns null rather than leaking a stale board
	 * when the session id changed or invalidate() has marked the cache dirty.
	 */
	cachedSnapshot(): TaskBoardSnapshot | null;
	/** Durable board generations on the active session path, newest first. */
	historySnapshot(): ReadonlyArray<SessionTaskHistoryBoard>;
	/**
	 * Apply one mutation, persist the resulting snapshot, and return it. An operator's edit is also queued for
	 * {@link takeOperatorEdits}, so the model learns the board moved under it.
	 */
	apply(mutation: TaskBoardMutation, by?: "operator"): TaskBoardMutationResult;
	/** The operator's edits since the last call, in words for the model; the caller delivers them. */
	takeOperatorEdits(): string[];
	/**
	 * Link an in-flight dispatch run to the board and to a task: the row the first run of the same dispatch `call`
	 * linked to, else the row started last while it is active. A no-op without a board or such a row, and for a run
	 * whose root request `origin` is `internal`: a watchdog review, an `/oracle` answer or a retry of either is the
	 * harness's work, not the row's, and falling back to the focus would file it there.
	 */
	attachRun(runId: string, agent?: string, call?: string, origin?: string): void;
	/** Unlink a finished dispatch run and record its outcome on its task; a no-op when it was never attached. */
	detachRun(runId: string, outcome?: string): void;
	/**
	 * Force the next read to refold from the ledger even if `getSessionId()`
	 * reports the same id it did last time. A `/tree` switch moves the active
	 * append point without changing which session is open, so the id-keyed
	 * cache alone never noticed the branch change and kept showing the
	 * abandoned branch's board (issue #94). Callers invalidate on the bus
	 * signal that switch emits.
	 */
	invalidate(): void;
}

function isOpenUserTask(task: TaskBoardTask): boolean {
	return task.origin === "user" && task.status !== "cancelled" && task.status !== "completed";
}

export function taskBoardCounts(board: Pick<TaskBoardSnapshot, "tasks">): TaskBoardCounts {
	const counts: TaskBoardCounts = {
		total: board.tasks.length,
		completed: 0,
		active: 0,
		pending: 0,
		blocked: 0,
		cancelled: 0,
		open: 0,
	};
	for (const task of board.tasks) {
		if (task.status === "completed") counts.completed += 1;
		else if (task.status === "active") counts.active += 1;
		else if (task.status === "pending") counts.pending += 1;
		else if (task.status === "blocked") counts.blocked += 1;
		else counts.cancelled += 1;
	}
	counts.open = counts.pending + counts.active;
	return counts;
}

/**
 * The row the agent is on: the active row it started last, where a new dispatch call's first run links, and what the
 * footer, the deck and the watchdog name. A board with no recorded start (refolded after resume or fork) falls back
 * to its first active row. A focus row that has closed hands its place to no other row, so a later call links
 * nowhere rather than to work another lane or session is doing.
 */
export function focusTask(board: Pick<TaskBoardSnapshot, "tasks" | "focusId">): TaskBoardTask | null {
	const { focusId } = board;
	return board.tasks.find((task) => task.status === "active" && (focusId === undefined || task.id === focusId)) ?? null;
}

/** Board status for the ledger's top-level goal, derived from its tasks. */
function boardStatus(tasks: ReadonlyArray<TaskBoardTask>): TaskLedgerStatus {
	const counts = taskBoardCounts({ tasks });
	if (counts.total === 0) return "pending";
	if (counts.active > 0) return "active";
	if (counts.open === 0 && counts.blocked === 0) return "completed";
	if (counts.blocked > 0 && counts.open === 0) return "blocked";
	return "pending";
}

function toTaskLedgerEntryFields(board: TaskBoardSnapshot, _now: Date): TaskLedgerEntryFields {
	const evidence: TaskLedgerValidationEvidence[] = [];
	const subgoals: TaskLedgerGoal[] = board.tasks.map((task) => {
		evidence.push(...(task.requiredValidationEvidence ?? []).map((item) => ({ ...item })));
		const goal: TaskLedgerGoal = {
			id: task.id,
			title: task.title,
			status: task.status,
			parentGoalId: TASK_BOARD_GOAL_ID,
		};
		if (task.origin) goal.origin = task.origin;
		if (task.userTaskId) goal.userTaskId = task.userTaskId;
		if (task.runs?.length) goal.runs = task.runs;
		if (task.status === "completed" && task.evidence) {
			goal.description = `${TASK_BOARD_COMPLETION_CLAIM_PREFIX}${task.evidence}`;
		} else if (task.reason) {
			goal.description = task.reason;
		}
		return goal;
	});
	return {
		kind: "taskLedger",
		parentTurnId: null,
		boardId: board.boardId,
		goals: [{ id: TASK_BOARD_GOAL_ID, title: board.title, status: boardStatus(board.tasks) }],
		subgoals,
		activeRunIds: [...board.activeRunIds],
		requiredValidationEvidence: evidence,
	};
}

function isTaskLedgerShaped(value: unknown): value is {
	kind: "taskLedger";
	boardId: string;
	timestamp?: string;
	goals: TaskLedgerGoal[];
	subgoals: TaskLedgerGoal[];
	requiredValidationEvidence: TaskLedgerValidationEvidence[];
} {
	return isSessionEntry(value) && value.kind === "taskLedger";
}

/**
 * Fold a session's entries back into a board. Each taskLedger entry is a full
 * snapshot, so the last one wins; earlier entries are history, not deltas.
 */
export function foldTaskBoard(entries: ReadonlyArray<unknown>): TaskBoardSnapshot | null {
	let last: ReturnType<typeof toEntryView> = null;
	for (const raw of entries) {
		if (isTaskLedgerShaped(raw)) last = toEntryView(raw);
	}
	return last;
}

/** Fold every board generation in a session, keyed by boardId. */
export function foldSessionTaskHistory(entries: ReadonlyArray<unknown>): SessionTaskHistoryBoard[] {
	type MutableHistoryBoard = {
		boardId: string;
		title: string;
		tasks: Map<string, TaskBoardTask>;
		lastSnapshotAt: string;
		lastIndex: number;
	};
	const boards = new Map<string, MutableHistoryBoard>();
	for (const [index, raw] of entries.entries()) {
		if (!isTaskLedgerShaped(raw)) continue;
		const view = toEntryView(raw);
		if (!view) continue;
		const boardId = raw.boardId;
		const timestamp = typeof raw.timestamp === "string" ? raw.timestamp : "";
		const existing = boards.get(boardId);
		if (!existing) {
			boards.set(boardId, {
				boardId,
				title: view.title,
				tasks: new Map(view.tasks.map((task) => [task.id, task])),
				lastSnapshotAt: timestamp,
				lastIndex: index,
			});
			continue;
		}
		existing.title = view.title;
		for (const task of view.tasks) existing.tasks.set(task.id, task);
		existing.lastSnapshotAt = timestamp;
		existing.lastIndex = index;
	}
	return [...boards.values()]
		.sort((left, right) => right.lastIndex - left.lastIndex)
		.map(({ lastIndex: _lastIndex, tasks, ...board }) => ({ ...board, tasks: [...tasks.values()] }));
}

function acceptanceRequirementDescription(check: string): string {
	return `Operator acceptance requirement: ${check} (declaration only; see verification receipts for execution status)`;
}

function toEntryView(entry: {
	boardId: string;
	goals: TaskLedgerGoal[];
	subgoals: TaskLedgerGoal[];
	requiredValidationEvidence: TaskLedgerValidationEvidence[];
}): TaskBoardSnapshot | null {
	const boardGoal = entry.goals[0];
	if (!boardGoal) return null;
	return {
		boardId: entry.boardId,
		title: boardGoal.title,
		tasks: entry.subgoals.map((goal) => {
			const task: TaskBoardTask = {
				id: goal.id,
				title: goal.title,
				status: goal.status,
				origin: goal.origin ?? "agent",
			};
			if (goal.userTaskId) task.userTaskId = goal.userTaskId;
			// A run still in flight in an old entry ended with the process that dispatched it, unseen.
			if (goal.runs?.length) task.runs = goal.runs.map((run) => (run.outcome ? run : { ...run, outcome: "unknown" }));
			const required = entry.requiredValidationEvidence.filter(
				(item) => item.id === goal.id || item.id.startsWith(`${goal.id}.`),
			);
			if (required.length > 0) task.requiredValidationEvidence = required.map((item) => ({ ...item }));
			if (goal.status === "completed" && goal.description?.startsWith(TASK_BOARD_COMPLETION_CLAIM_PREFIX)) {
				task.evidence = goal.description.slice(TASK_BOARD_COMPLETION_CLAIM_PREFIX.length);
			} else if (goal.description) {
				task.reason = goal.description;
			}
			return task;
		}),
		// Run linkage is process-live: the runs recorded in old entries ended
		// with the process that dispatched them, so a refold starts empty and
		// the historical linkage stays readable in the earlier entries.
		activeRunIds: [],
	};
}

function nextTaskId(tasks: ReadonlyArray<TaskBoardTask>): number {
	let max = 0;
	for (const task of tasks) {
		const match = /^t(\d+)$/.exec(task.id);
		if (match) max = Math.max(max, Number(match[1]));
	}
	return max + 1;
}

function normalizeTitles(titles: ReadonlyArray<string>): string[] {
	return titles.map((title) => title.trim()).filter((title) => title.length > 0);
}

function applyMutation(
	board: TaskBoardSnapshot | null,
	mutation: TaskBoardMutation,
	observed: ReadonlyArray<ObservedCheck> = [],
): { board: TaskBoardSnapshot; notes: string[] } | { error: string } {
	if (mutation.op === "plan" || mutation.op === "add") {
		const reason = mutation.reason?.trim();
		if (mutation.initialStatus === "blocked" && !reason)
			return { error: 'initialStatus="blocked" requires note="<the pending operator decision or dependency>"' };
		const notes: string[] = [];
		const title = mutation.op === "plan" ? mutation.title.trim() : (board?.title ?? "Tasks");
		if (!title) return { error: 'plan requires title="<board name>"' };
		const titles = normalizeTitles(mutation.tasks);
		if (!titles.length)
			return {
				error:
					mutation.op === "plan"
						? 'plan requires tasks=["<first task>", "<second task>"]'
						: 'add requires tasks=["<task title>"]',
			};
		// Keep the owner of a live dispatch addressable even when it closes before collection and the agent replans.
		const tasks =
			mutation.op === "plan"
				? (board?.tasks.filter((task) => isOpenUserTask(task) || hasRunInFlight(task)) ?? [])
				: [...(board?.tasks ?? [])];
		if (mutation.op === "plan" && board) {
			const replaced = taskBoardCounts(board).open - taskBoardCounts({ tasks }).open;
			if (replaced)
				notes.push(
					`replaced board "${board.title}" with ${replaced} agent ${replaced === 1 ? "task" : "tasks"} still open`,
				);
			if (tasks.length)
				notes.push(`preserved operator work or in-flight dispatches on ${tasks.map((task) => task.id).join(", ")}`);
		}
		const after = mutation.op === "add" ? mutation.after : undefined;
		const at = after === undefined ? tasks.length : tasks.findIndex((task) => task.id === after) + 1;
		if (after !== undefined && !at) return { error: `task ${after} not found on the board` };
		const start = nextTaskId(tasks);
		// The focus survives only with its own row, checked before new rows can take a replaced row's id.
		const kept = board?.focusId;
		const focusId = kept !== undefined && tasks.some((task) => task.id === kept) ? kept : undefined;
		const added = titles.map(
			(title, i): TaskBoardTask => ({
				id: `t${start + i}`,
				title,
				status: mutation.initialStatus ?? "pending",
				...(mutation.initialStatus === "blocked" && reason ? { reason } : {}),
				origin: mutation.op === "add" && mutation.origin ? mutation.origin : "agent",
			}),
		);
		tasks.splice(at, 0, ...added);
		return {
			board: {
				boardId: mutation.op === "plan" ? "" : (board?.boardId ?? ""),
				title,
				tasks,
				activeRunIds: board?.activeRunIds ?? [],
				...(focusId !== undefined ? { focusId } : {}),
			},
			notes,
		};
	}
	if (mutation.op === "pick") {
		const title = mutation.title.trim();
		if (title.length === 0) return { error: "pick requires a non-empty operator task title" };
		if (!/^u[1-9]\d*$/.test(mutation.userTaskId)) return { error: "pick requires an operator task id like u3" };
		if (
			board?.tasks.some(
				(task) =>
					task.userTaskId === mutation.userTaskId &&
					(task.status === "pending" || task.status === "active" || task.status === "completed"),
			)
		) {
			return { error: `operator task ${mutation.userTaskId} is already linked to durable board work` };
		}
		const tasks = board?.tasks ?? [];
		const picked: TaskBoardTask = {
			id: `t${nextTaskId(tasks)}`,
			title,
			status: "pending",
			origin: "user",
			userTaskId: mutation.userTaskId,
		};
		if (mutation.verification && mutation.verification.length > 0) {
			picked.requiredValidationEvidence = mutation.verification.map((item, index) => ({
				id: `${picked.id}.acceptance.${index}`,
				description: acceptanceRequirementDescription(item.check),
				command: item.check,
				status: "required",
				notes: `timeoutMs=${item.timeoutMs}`,
			}));
		}
		return {
			board: {
				boardId: board?.boardId ?? "",
				title: board?.title ?? "Operator tasks",
				tasks: [...tasks, picked],
				activeRunIds: board?.activeRunIds ?? [],
				...(board?.focusId !== undefined ? { focusId: board.focusId } : {}),
			},
			notes: [],
		};
	}
	if (board === null) return { error: 'no task board yet; declare one with action="plan" first' };
	const target = board.tasks.find((task) => task.id === mutation.id);
	if (!target) return { error: `task ${mutation.id} not found on the board` };
	if (mutation.op === "move") {
		const pending = board.tasks.flatMap((task, index) => (task.status === "pending" ? [index] : []));
		const from = board.tasks.indexOf(target);
		const to = pending[pending.indexOf(from) + mutation.by];
		const other = to === undefined ? undefined : board.tasks[to];
		if (target.status !== "pending" || to === undefined || other === undefined) {
			return {
				error: `task ${target.id} has no pending task ${mutation.by < 0 ? "before" : "after"} it to trade places with`,
			};
		}
		const tasks = [...board.tasks];
		tasks[from] = other;
		tasks[to] = target;
		return { board: { ...board, tasks }, notes: [] };
	}
	if (mutation.op === "block" && mutation.reason.trim().length === 0) {
		return { error: 'block requires note="<why work stopped>" so the ledger records the reason' };
	}
	// Completion needs a note describing the work, but that note does not
	// establish whether validation ran or passed. Work that did not happen is
	// closed with block or drop, which record a reason.
	if (mutation.op === "done" && !mutation.evidence.trim()) {
		return {
			error:
				'done requires note="<what was done and what checks showed>". If the work did not happen, use action="block" with note="<why>" or action="drop".',
		};
	}
	const notes: string[] = [];
	if (mutation.op === "done" && target.status !== "active" && target.status !== "completed") {
		notes.push(`${target.id} was closed from ${target.status}, not active: start a step before working it.`);
	}
	// A start leaves every other active row active: a lane, another session or a worker may still be on it, and
	// PanCode sees only its own dispatched runs, so active means started and not yet closed (319).
	const tasks = board.tasks.map(
		(task): TaskBoardTask => (task.id === target.id ? applyStatusMutation(task, mutation, observed) : task),
	);
	return { board: { ...board, tasks, ...(mutation.op === "start" ? { focusId: target.id } : {}) }, notes };
}

/**
 * Record what was observed at the moment a task closes or blocks. An acceptance
 * declaration takes the result of the check it names; anything else gets its own
 * row. Rows stay apart from the note, so the ledger keeps claim and check separate.
 */
function withObservedChecks(task: TaskBoardTask, observed: ReadonlyArray<ObservedCheck>): TaskBoardTask {
	const declared = task.requiredValidationEvidence ?? [];
	const prefix = `${task.id}.observed.`;
	const answered = new Set<ObservedCheck>();
	const rows = declared
		.filter((row) => !row.id.startsWith(prefix))
		.map((row) => {
			const match = observed.find((item) => item.check !== undefined && item.check === row.command);
			if (!match || !row.id.startsWith(`${task.id}.acceptance.`)) return row;
			answered.add(match);
			return { ...row, status: match.passed ? ("passed" as const) : ("failed" as const), observedAt: match.observedAt };
		});
	observed
		.filter((item) => !answered.has(item))
		.forEach((item, index) => {
			rows.push({
				id: `${prefix}${index}`,
				description: item.name,
				command: item.name,
				status: item.passed ? "passed" : "failed",
				observedAt: item.observedAt,
			});
		});
	if (rows.length === 0) return task;
	return { ...task, requiredValidationEvidence: rows };
}

function applyStatusMutation(
	task: TaskBoardTask,
	mutation: Extract<TaskBoardMutation, { op: "start" | "done" | "block" | "drop" }>,
	observed: ReadonlyArray<ObservedCheck>,
): TaskBoardTask {
	switch (mutation.op) {
		case "start":
			return { ...task, status: "active" };
		case "done": {
			const done: TaskBoardTask = {
				...withObservedChecks(task, observed),
				status: "completed",
				evidence: mutation.evidence.trim(),
			};
			delete done.reason;
			return done;
		}
		case "block":
			return { ...withObservedChecks(task, observed), status: "blocked", reason: mutation.reason.trim() };
		case "drop": {
			const dropped: TaskBoardTask = { ...task, status: "cancelled" };
			if (mutation.reason?.trim()) dropped.reason = mutation.reason.trim();
			return dropped;
		}
	}
}

/** An operator's edit in the words the model is told: which rows, and the order of what is next when it changed. */
function describeOperatorEdit(
	mutation: TaskBoardMutation,
	before: TaskBoardSnapshot | null,
	after: TaskBoardSnapshot,
): string {
	const row = (task: TaskBoardTask): string => `${task.id} ${JSON.stringify(task.title)}`;
	if (mutation.op === "add") {
		const existing = new Set(before?.tasks);
		const added = after.tasks.filter((task) => !existing.has(task));
		return `added ${added.map(row).join(", ")}${mutation.after ? ` after ${mutation.after}` : ""}`;
	}
	if (mutation.op === "move") {
		const pending = after.tasks.filter((task) => task.status === "pending").map((task) => task.id);
		return `moved ${mutation.id} ${mutation.by < 0 ? "earlier" : "later"}; pending order is now ${pending.join(", ")}`;
	}
	const target = "id" in mutation ? after.tasks.find((task) => task.id === mutation.id) : undefined;
	return target ? `${mutation.op === "drop" ? "dropped" : mutation.op} ${row(target)}` : mutation.op;
}

export function createTaskBoardStore(deps: TaskBoardStoreDeps = {}): TaskBoardStore {
	const operatorEdits: string[] = [];
	let cachedSessionId: string | null | undefined;
	let dirty = true;
	let board: TaskBoardSnapshot | null = null;
	// A playbook's later steps and a held batch's followers start after the agent has moved on, so every later run of
	// one call follows the call's first run to its row instead of to the focus by then (319).
	const firstRunOfCall = new Map<string, string>();

	const syncToSession = (): void => {
		const sessionId = deps.getSessionId?.() ?? null;
		if (!dirty && cachedSessionId === sessionId) return;
		operatorEdits.length = 0;
		dirty = false;
		cachedSessionId = sessionId;
		try {
			board = deps.readEntries ? foldTaskBoard(deps.readEntries()) : null;
		} catch {
			board = null;
		}
	};

	const checksFor = (current: TaskBoardSnapshot | null, mutation: TaskBoardMutation): ReadonlyArray<ObservedCheck> => {
		if (!current || !deps.observeChecks || (mutation.op !== "done" && mutation.op !== "block")) return [];
		try {
			return deps.observeChecks(current.boardId, mutation.id);
		} catch {
			// A failed fold costs the observation, and the task then reads as a claim only.
			return [];
		}
	};

	const persist = (next: TaskBoardSnapshot): string | null => {
		if (!deps.appendEntry) return "durable task-ledger persistence is unavailable for operator-linked work";
		try {
			deps.appendEntry(toTaskLedgerEntryFields(next, deps.now?.() ?? new Date()));
			return null;
		} catch (error) {
			return `could not persist operator-linked task board: ${error instanceof Error ? error.message : String(error)}`;
		}
	};

	const mutationRequiresAcknowledgement = (current: TaskBoardSnapshot | null, mutation: TaskBoardMutation): boolean => {
		if (mutation.op === "pick") return true;
		if (mutation.op === "plan") return current?.tasks.some((task) => task.userTaskId && isOpenUserTask(task)) ?? false;
		if (mutation.op !== "done") return false;
		return current?.tasks.some((task) => task.id === mutation.id && task.userTaskId) ?? false;
	};

	return {
		snapshot(): TaskBoardSnapshot | null {
			syncToSession();
			return board;
		},
		cachedSnapshot(): TaskBoardSnapshot | null {
			const sessionId = deps.getSessionId?.() ?? null;
			return !dirty && cachedSessionId === sessionId ? board : null;
		},
		historySnapshot(): ReadonlyArray<SessionTaskHistoryBoard> {
			syncToSession();
			try {
				return deps.readEntries ? foldSessionTaskHistory(deps.readEntries()) : [];
			} catch {
				return [];
			}
		},
		apply(mutation: TaskBoardMutation, by?: "operator"): TaskBoardMutationResult {
			syncToSession();
			if (by === "operator" && mutation.op === "add") mutation = { ...mutation, origin: "user" };
			const result = applyMutation(board, mutation, checksFor(board, mutation));
			if ("error" in result) return { ok: false, message: result.error };
			const nextBoard = result.board.boardId
				? result.board
				: { ...result.board, boardId: deps.createBoardId?.() ?? randomUUID() };
			const operator = by === "operator" || (mutation.op === "add" && mutation.origin === "user");
			const error = persist(nextBoard);
			if (error && ((operator && deps.appendEntry) || mutationRequiresAcknowledgement(board, mutation)))
				return { ok: false, message: error };
			if (operator) operatorEdits.push(describeOperatorEdit(mutation, board, nextBoard));
			board = nextBoard;
			return { ok: true, board: nextBoard, notes: result.notes };
		},
		attachRun(runId: string, agent = "worker", call?: string, origin?: string): void {
			if (origin === "internal") return;
			syncToSession();
			if (!board || !runId || board.activeRunIds.includes(runId)) return;
			const first = call ? firstRunOfCall.get(call) : undefined;
			if (call && first === undefined) firstRunOfCall.set(call, runId);
			// A finished focus row does not hand a new call to another row that is active only for its own run.
			const row =
				first === undefined ? focusTask(board) : board.tasks.find((task) => task.runs?.some((run) => run.id === first));
			if (!row) return;
			const tasks = board.tasks.map((task) =>
				task === row ? { ...task, runs: [...(task.runs ?? []), { id: runId, agent }] } : task,
			);
			board = { ...board, tasks, activeRunIds: [...board.activeRunIds, runId] };
			persist(board);
		},
		detachRun(runId: string, outcome = "ended"): void {
			syncToSession();
			if (board === null || !board.activeRunIds.includes(runId)) return;
			const tasks = board.tasks.map((task) =>
				task.runs?.some((run) => run.id === runId)
					? { ...task, runs: task.runs.map((run) => (run.id === runId ? { ...run, outcome } : run)) }
					: task,
			);
			board = { ...board, tasks, activeRunIds: board.activeRunIds.filter((id) => id !== runId) };
			persist(board);
		},
		takeOperatorEdits(): string[] {
			syncToSession();
			return operatorEdits.splice(0);
		},
		invalidate(): void {
			dirty = true;
		},
	};
}
