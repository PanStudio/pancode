// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { basename } from "node:path";
import { Type } from "typebox";
import { ToolNames } from "../core/tool-names.js";
import type { SessionMeta } from "../domains/session/contract.js";
import {
	type TaskBoardMutation,
	type TaskBoardSnapshot,
	type TaskBoardStore,
	type TaskBoardTask,
	taskBoardCounts,
	unverifiedTaskChecks,
} from "../domains/session/task-board.js";
import type { Evidence, MemberRef, Thread, ThreadRow } from "../domains/session/thread-contract.js";
import { type UserTask, type UserTasksStore, UserTasksStoreError } from "../domains/user-tasks/store.js";
import { StringEnum } from "../engine/ai.js";
import type { AskUserHandler, AskUserQuestion, AskUserResult } from "./ask-user.js";
import type { ToolInvokeOptions } from "./registry/contract.js";
import type { ToolResult, ToolSpec } from "./tool-spec.js";

/**
 * The tasks tool: the session task board. The agent declares what it is
 * about to do (action="plan"), names its current focus ("start"), and closes
 * each task with a completion claim ("done" + note) or an honest reason
 * ("block"/"drop"). Every mutation persists a full taskLedger snapshot to the
 * session, so the board is replayable, survives resume, and feeds the footer
 * tasks row, the /tasks overlay, and the turn-end open-tasks nudge.
 *
 * Every action returns the whole rendered board, not just an ack: local
 * models keep the current state in the tool result instead of having to
 * track it across turns.
 */

const TASKS_ACTIONS = ["plan", "add", "pick", "start", "done", "block", "drop", "list"] as const;
type TasksAction = (typeof TASKS_ACTIONS)[number];

/** Plain-text status markers for model-facing output; the TUI owns glyphs. */
const STATUS_MARK: Record<TaskBoardTask["status"], string> = {
	pending: "[ ]",
	active: "[>]",
	completed: "[x]",
	blocked: "[!]",
	cancelled: "[-]",
};

/** The goal thread the current session belongs to; the host wires it so this tool never imports the store. */
export interface TasksThreadPort {
	/** The current session's bound goal, its visible members, its row projected with linked evidence and the caller's MemberRef; null without a session. Rejects on a malformed record. */
	read(): Promise<{
		thread: Thread;
		members: readonly SessionMeta[];
		row: ThreadRow;
		evidence: Evidence | null;
		member: MemberRef;
		/** The thread's folders in order (home first), each with why it cannot be a root now, or null. */
		folders: ReadonlyArray<{ path: string; problem: string | null }>;
		/** Where a session of a thread with no folder runs. */
		scratch: string;
	} | null>;
	/** Why settling now is refused (live work, operator input outstanding, another member busy), or null. */
	busy(row: ThreadRow): string | null;
	/** Persist Settled for `expected`; revalidates under the store lock and throws when stale. */
	settle(expected: MemberRef): Thread;
}

interface TasksToolDeps {
	board: TaskBoardStore;
	userTasks?: UserTasksStore;
	getSessionId?: () => string | null;
	thread?: TasksThreadPort;
	askUser?: AskUserHandler;
	/** True only when a human operator is attached; headless runs are false even with scripted answers. */
	interactive?: boolean;
}

/**
 * Operator tasks this session may pick; a task handed to another session is that session's to deliver.
 * Matches `waitingOperatorTasks`: without a session, a task addressed to any session is not advertised.
 */
function waitingTrailer(tasks: ReadonlyArray<UserTask>, sessionId?: string | null): string[] {
	return tasks
		.filter(
			(task) =>
				task.status === "open" ||
				(task.status === "handed" && (task.handedSessionId === undefined || task.handedSessionId === (sessionId ?? null))),
		)
		.map(
			(task) =>
				`operator tasks waiting: ${task.id} ${JSON.stringify(task.title)} — durable status=${task.status}; ` +
				`not completed; pick only if this is the intended operator task, with action="pick" id="${task.id}" before work`,
		);
}

function renderTaskBoardText(
	board: TaskBoardSnapshot,
	userTasks: ReadonlyArray<UserTask> = [],
	after?: TasksAction,
	sessionId?: string | null,
): string {
	const counts = taskBoardCounts(board);
	const lines: string[] = [`board "${board.title}" ${counts.completed}/${counts.total} done`];
	for (const task of board.tasks) {
		let line = `${STATUS_MARK[task.status]} ${task.id} ${task.title}`;
		if (task.origin === "user" && !task.userTaskId) line += " (the operator's step)";
		if (task.status === "completed" && task.evidence) line += ` — completion claim: ${task.evidence}`;
		const unverified = unverifiedTaskChecks(task);
		if (unverified) {
			const reasons = [
				...(unverified.failed.length > 0 ? [`failed: ${unverified.failed.join(", ")}`] : []),
				...(unverified.noRecordedPass.length > 0 ? [`no recorded pass: ${unverified.noRecordedPass.join(", ")}`] : []),
			];
			line += ` — completion unverified (required checks ${reasons.join("; ")})`;
		}
		if (task.status === "blocked" && task.reason) line += ` — blocked: ${task.reason}`;
		if (task.status === "cancelled" && task.reason) line += ` — dropped: ${task.reason}`;
		lines.push(line);
		for (const run of task.runs ?? [])
			lines.push(`  dispatched run ${run.id} (${run.agent}): ${run.outcome ?? "running"}`);
		const operatorTask = userTasks.find((item) => item.id === task.userTaskId);
		if (task.userTaskId) {
			lines.push(
				`  operator task ${task.userTaskId}: durable status=${operatorTask?.status ?? "unavailable"}; ` +
					`session=${operatorTask?.handedSessionId ?? "unlinked"}; board task=${operatorTask?.boardTaskId ?? "unlinked"}` +
					`${operatorTask?.status === "blocked" && operatorTask.blockedReason ? `; blocked reason=${operatorTask.blockedReason}` : ""}`,
			);
		}
		const outputs = operatorTask?.acceptance?.expectedOutputs;
		if (outputs?.length) lines.push(`  expected outputs: ${outputs.join(", ")}`);
		for (const item of task.requiredValidationEvidence ?? []) {
			const acceptance = item.id.startsWith(`${task.id}.acceptance.`);
			const check = item.command ?? item.description;
			if (acceptance && item.status === "required") {
				lines.push(
					`  acceptance requirement: ${check} (${item.notes ?? "pending"}; declaration only; execution status is in verification receipts)`,
				);
			} else {
				const label = acceptance
					? "acceptance result"
					: item.status === "required"
						? "validation requirement"
						: "validation result";
				lines.push(`  ${label}: ${check} (${item.status}${item.notes ? `; ${item.notes}` : ""})`);
			}
		}
	}
	if (after === "done") {
		lines.push("next: review this board; add any newly needed authorized step and drop any that no longer apply.");
	} else if ((after === "plan" || after === "start") && counts.open > 0) {
		lines.push(
			`next: carry out only operator-authorized work; use action="start" before working a pending task. ` +
				`An explicit request to start a demo or inspection authorizes read-only work within that request's scope without another approval. ` +
				`Block only tasks that propose unrequested file changes or await a real operator decision, naming that decision; continue other authorized tasks.`,
		);
	}
	lines.push(...waitingTrailer(userTasks, sessionId));
	return lines.join("\n");
}

function boardDetails(action: TasksAction, board: TaskBoardSnapshot | null): Record<string, unknown> {
	if (!board) return { action };
	const counts = taskBoardCounts(board);
	return {
		action,
		boardId: board.boardId,
		title: board.title,
		counts,
		tasks: board.tasks.map((task) => ({ ...task })),
	};
}

const TASKS_KEYS: ReadonlySet<string> = new Set(["action", "scope", "title", "tasks", "initialStatus", "id", "note"]);

// Keys small models guessed in place of the real ones (bt-22). Dropping them
// silently left `done` without its note and `start` without its id, behind
// errors that never named the right key; the tool layer accepts no key
// aliases, so an unknown key is refused with the key to use instead.
const TASKS_KEY_HINTS: Readonly<Record<string, string>> = {
	task_id: "id",
	taskId: "id",
	task: "id",
	evidence: "note",
	verification: "note",
	summary: "note",
	reason: "note",
	notes: "note",
	comment: "note",
	result: "note",
	name: "title",
	steps: "tasks",
	items: "tasks",
	status: "initialStatus",
	initial_status: "initialStatus",
};

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

type BoardApplyResult = ReturnType<TaskBoardStore["apply"]>;

type LinkedCompletion = { result: BoardApplyResult; operatorDone: boolean; task?: UserTask } | { error: ToolResult };

function droppedRowError(userTaskId: string, rowId: string): { error: ToolResult } {
	return {
		error: {
			kind: "error",
			message: `tasks: the operator dropped ${userTaskId}; ${rowId} is unchanged. Drop it with action="drop" id="${rowId}" instead of completing it`,
		},
	};
}

/**
 * Complete board row `row`, linked to an operator task. The inbox check, the
 * board mutation and the inbox write run under one inbox lock, so a drop or a
 * re-hand to another session that lands after this call's reconcile still
 * leaves the row open and the inbox untouched.
 */
function completeLinkedRow(
	store: UserTasksStore,
	row: { id: string; userTaskId: string },
	sessionId: string | null | undefined,
	reconciled: ReadonlyArray<UserTask>,
	evidence: string,
	apply: () => BoardApplyResult,
): LinkedCompletion {
	if (!sessionId) {
		// Without a session only a task the operator already finished may close; done is terminal, so nothing can race it.
		const durable = reconciled.find((task) => task.id === row.userTaskId);
		if (durable?.status === "dropped") return droppedRowError(durable.id, row.id);
		if (durable?.status !== "done") {
			return { error: { kind: "error", message: "tasks: durable completion requires an active session" } };
		}
		return { result: apply(), operatorDone: true };
	}
	const applied: { result?: BoardApplyResult } = {};
	try {
		const completion = store.recordDone(row.userTaskId, sessionId, row.id, evidence, () => {
			applied.result = apply();
			return applied.result.ok;
		});
		if (applied.result === undefined) {
			return {
				error: { kind: "error", message: `tasks: ${row.id} is unchanged; operator task ${row.userTaskId} was not checked` },
			};
		}
		return { result: applied.result, operatorDone: completion.alreadyDone, task: completion.task };
	} catch (error) {
		const durable = error instanceof UserTasksStoreError ? error.task : undefined;
		if (durable?.status === "dropped") return droppedRowError(durable.id, row.id);
		// A row left over after the operator re-handed its task stays open: completing it
		// would close work the other session now owns.
		if (durable && durable.handedSessionId !== undefined && durable.handedSessionId !== sessionId) {
			return {
				error: {
					kind: "error",
					message: `tasks: the operator reassigned ${durable.id} to session ${durable.handedSessionId}; ${row.id} is unchanged and ${durable.id} stays with that session. Drop it with action="drop" id="${row.id}" instead of completing it`,
				},
			};
		}
		if (applied.result?.ok) {
			return {
				error: {
					kind: "error",
					message: `tasks: ${row.id} completed durably, but operator task ${row.userTaskId} could not be updated: ${errorMessage(error)}`,
					details: boardDetails("done", applied.result.board),
				},
			};
		}
		return {
			error: {
				kind: "error",
				message: `tasks: ${row.id} is unchanged; operator task ${row.userTaskId} could not be checked: ${errorMessage(error)}`,
			},
		};
	}
}

type LinkedBlock = { result: BoardApplyResult; task?: UserTask } | { error: ToolResult };

/**
 * Block board row `row`, linked to an operator task. Runs under the same inbox
 * lock and ownership checks as `completeLinkedRow`, recording the session's
 * blocker on `.pancode/user-tasks.json` so CLI, `/tasks`, and ACP see it.
 */
function blockLinkedRow(
	store: UserTasksStore,
	row: { id: string; userTaskId: string },
	sessionId: string | null | undefined,
	reconciled: ReadonlyArray<UserTask>,
	reason: string,
	apply: () => BoardApplyResult,
): LinkedBlock {
	if (reason.trim().length === 0) return { result: apply() };
	if (!sessionId) {
		const durable = reconciled.find((task) => task.id === row.userTaskId);
		if (durable?.status === "dropped") return droppedRowError(durable.id, row.id);
		return { result: apply() };
	}
	const applied: { result?: BoardApplyResult } = {};
	try {
		const task = store.recordBlocked(row.userTaskId, sessionId, row.id, reason, () => {
			applied.result = apply();
			return applied.result.ok;
		});
		if (applied.result === undefined) {
			return {
				error: { kind: "error", message: `tasks: ${row.id} is unchanged; operator task ${row.userTaskId} was not checked` },
			};
		}
		return { result: applied.result, task };
	} catch (error) {
		const durable = error instanceof UserTasksStoreError ? error.task : undefined;
		if (durable?.status === "dropped") return droppedRowError(durable.id, row.id);
		if (durable?.status === "done") {
			return {
				error: {
					kind: "error",
					message: `tasks: the operator already marked ${durable.id} done; ${row.id} is unchanged. Close it with action="done" or drop it with action="drop" instead of blocking it`,
				},
			};
		}
		if (durable && durable.handedSessionId !== undefined && durable.handedSessionId !== sessionId) {
			return {
				error: {
					kind: "error",
					message: `tasks: the operator reassigned ${durable.id} to session ${durable.handedSessionId}; ${row.id} is unchanged and ${durable.id} stays with that session. Drop it with action="drop" id="${row.id}" instead of blocking it`,
				},
			};
		}
		if (applied.result?.ok) {
			return {
				error: {
					kind: "error",
					message: `tasks: ${row.id} blocked durably, but operator task ${row.userTaskId} could not be updated: ${errorMessage(error)}`,
					details: boardDetails("block", applied.result.board),
				},
			};
		}
		return {
			error: {
				kind: "error",
				message: `tasks: ${row.id} is unchanged; operator task ${row.userTaskId} could not be checked: ${errorMessage(error)}`,
			},
		};
	}
}

/**
 * Pick operator task `id` for `sessionId`. The inbox check, the board pickup
 * and the inbox write run under one inbox lock, so a re-hand to another session
 * that lands after this call's reconcile refuses the pickup before the board
 * moves and never leaves an orphan runnable row in this session.
 */
function pickOperatorTask(
	store: UserTasksStore,
	board: TaskBoardStore,
	id: string,
	sessionId: string,
): { result: Extract<BoardApplyResult, { ok: true }> } | { error: ToolResult } {
	const picked: { result?: BoardApplyResult; rowId?: string } = {};
	try {
		store.recordPicked(id, sessionId, (task) => {
			picked.result = board.apply({
				op: "pick",
				title: task.title,
				userTaskId: task.id,
				...(task.acceptance ? { verification: task.acceptance.verification } : {}),
			});
			if (!picked.result.ok) return null;
			const row = picked.result.board.tasks.find(
				(candidate) => candidate.userTaskId === task.id && candidate.status === "pending",
			);
			if (row === undefined) return null;
			picked.rowId = row.id;
			return row.id;
		});
	} catch (error) {
		const durable = error instanceof UserTasksStoreError ? error.task : undefined;
		if (durable && durable.status !== "open" && durable.status !== "handed") {
			return { error: { kind: "error", message: `tasks: operator task ${id} is ${durable.status}; it cannot be picked` } };
		}
		if (durable?.handedSessionId !== undefined && durable.handedSessionId !== sessionId) {
			return {
				error: {
					kind: "error",
					message: `tasks: operator task ${id} is handed to session ${durable.handedSessionId}; only that session picks it`,
				},
			};
		}
		if (error instanceof UserTasksStoreError && error.code === "not_found") {
			return { error: { kind: "error", message: `tasks: operator task ${id} was not found` } };
		}
		if (picked.result?.ok && picked.rowId !== undefined) {
			return {
				error: {
					kind: "error",
					message: `tasks: ${picked.rowId} durably picked up ${id}, but the operator inbox update failed: ${errorMessage(error)}`,
					details: boardDetails("pick", picked.result.board),
				},
			};
		}
		return { error: { kind: "error", message: `tasks: could not pick operator task ${id}: ${errorMessage(error)}` } };
	}
	if (picked.result === undefined) {
		return { error: { kind: "error", message: `tasks: operator task ${id} was not checked; nothing was picked` } };
	}
	if (!picked.result.ok) return { error: { kind: "error", message: `tasks: ${picked.result.message}` } };
	if (picked.rowId === undefined) {
		return { error: { kind: "error", message: `tasks: durable pickup for ${id} did not produce a board row` } };
	}
	return { result: picked.result };
}

function unknownKeyError(args: Record<string, unknown>): string | null {
	const unknown = Object.keys(args).find((key) => !TASKS_KEYS.has(key));
	if (unknown === undefined) return null;
	const hint = TASKS_KEY_HINTS[unknown];
	return hint
		? `tasks: unknown key "${unknown}"; use ${hint}`
		: `tasks: unknown key "${unknown}"; tasks takes only action, scope, title, tasks, initialStatus, id and note`;
}

function stringArg(args: Record<string, unknown>, key: string): string | null {
	const value = args[key];
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function taskTitlesArg(args: Record<string, unknown>): string[] {
	const value = args.tasks;
	if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
	if (typeof value === "string" && value.trim().length > 0) return [value];
	return [];
}

function mutationFromArgs(action: TasksAction, args: Record<string, unknown>): TaskBoardMutation | { error: string } {
	const initialStatus = args.initialStatus;
	if (initialStatus !== undefined && initialStatus !== "pending" && initialStatus !== "blocked") {
		return { error: 'tasks: initialStatus must be pending or blocked, e.g. initialStatus="blocked"' };
	}
	if (initialStatus !== undefined && action !== "plan" && action !== "add") {
		return { error: `tasks: initialStatus applies only to plan and add; omit it for action="${action}"` };
	}
	const initial: { initialStatus?: "pending" | "blocked"; reason?: string } = {
		...(initialStatus ? { initialStatus } : {}),
		...(initialStatus === "blocked" ? { reason: stringArg(args, "note") ?? "" } : {}),
	};
	switch (action) {
		case "plan": {
			const title = stringArg(args, "title");
			if (!title) return { error: 'tasks: plan requires title (the board name), e.g. title="Fix the flaky test"' };
			return { op: "plan", title, tasks: taskTitlesArg(args), ...initial };
		}
		case "add": {
			const after = stringArg(args, "id");
			return { op: "add", tasks: taskTitlesArg(args), ...(after ? { after } : {}), ...initial };
		}
		case "pick":
			return { error: "pick is resolved from the durable operator task inbox" };
		case "start":
		case "done":
		case "block":
		case "drop": {
			const id = stringArg(args, "id");
			if (!id) return { error: `tasks: ${action} requires id (e.g. id="t2")` };
			const note = stringArg(args, "note");
			if (action === "start") return { op: "start", id };
			if (action === "done") return { op: "done", id, evidence: note ?? "" };
			if (action === "block") return { op: "block", id, reason: note ?? "" };
			return note ? { op: "drop", id, reason: note } : { op: "drop", id };
		}
		case "list":
			return { error: "unreachable" };
	}
}

/** `ids` is one action per id, in order, stopping at the first failure (C-24). */
async function runForEachId(
	args: Record<string, unknown>,
	options: ToolInvokeOptions | undefined,
	runOne: ToolSpec["run"],
): Promise<ToolResult> {
	const { ids, ...rest } = args;
	const action = typeof rest.action === "string" ? rest.action : "";
	if (!Array.isArray(ids) || ids.length === 0 || ids.some((id) => typeof id !== "string")) {
		return { kind: "error", message: 'tasks: ids must be a list of task ids, e.g. ids=["t1","t2"]' };
	}
	if (rest.id !== undefined) return { kind: "error", message: "tasks: send id or ids, not both" };
	if (action !== "done" && action !== "block" && action !== "drop") {
		return {
			kind: "error",
			message: `tasks: ids applies to done, block and drop; ${action || "this action"} takes one id`,
		};
	}
	let last: ToolResult = { kind: "error", message: "tasks: ids named no task" };
	for (const [index, id] of (ids as string[]).entries()) {
		last = await runOne({ ...rest, id }, options);
		if (last.kind !== "error") continue;
		const applied = ids.slice(0, index).join(", ");
		const skipped = ids.slice(index + 1).join(", ");
		const parts = [...(applied ? [`${applied} already applied`] : []), ...(skipped ? [`${skipped} not attempted`] : [])];
		return parts.length > 0 ? { ...last, message: `${last.message} (${parts.join("; ")})` } : last;
	}
	return last;
}

const THREAD_KEYS: ReadonlySet<string> = new Set(["action", "scope", "note"]);
const NO_GOAL = "tasks: no goal is bound to this session";
const SETTLE_OPTIONS = { settle: "Settle this goal", keep: "Keep it open" } as const;

type ThreadRead = NonNullable<Awaited<ReturnType<TasksThreadPort["read"]>>>;

function threadDetails(action: "list" | "done", thread: Thread, state: string): Record<string, unknown> {
	return { scope: "thread", action, threadId: thread.id, revision: thread.revision, state };
}

function linksSummary(thread: Thread): string | null {
	const { plan, local, forge } = thread.links ?? {};
	const parts = [
		...(plan ? [`plan root ${plan.rootId} in session ${plan.sessionId}`] : []),
		...(local ? [`branch ${local.branch} -> ${local.targetRef}`] : []),
		...(forge ? [`${forge.host}/${forge.owner}/${forge.repo} ${forge.kind} #${forge.number}`] : []),
	];
	return parts.length > 0 ? parts.join("; ") : null;
}

function evidenceReasons(evidence: Evidence | null): string {
	return evidence && evidence.reasons.length > 0 ? evidence.reasons.join("; ") : "no recorded evidence";
}

function foldersSummary({ thread, folders, scratch }: ThreadRead): string {
	if (thread.resources === undefined) return "folders: none recorded; each session keeps its own folder";
	if (folders.length === 0) return `folders: none; sessions run in the scratch folder ${scratch}`;
	const described = folders.map(
		({ path, problem }, index) =>
			`${path} (${index === 0 ? "home" : "root"}${problem === null ? "" : `, refused: ${problem}`})`,
	);
	return `folders: ${described.join(", ")}`;
}

function configSummary(thread: Thread): string {
	const { routes, autonomy, agents } = thread.config ?? {};
	const set = [
		...Object.entries(routes ?? {}).map(([slot, route]) => `route ${slot} ${route}`),
		...(autonomy !== undefined ? [`autonomy ${autonomy}`] : []),
		...Object.entries(agents ?? {}).map(([agent, slot]) => `agent ${agent} on ${slot}`),
	];
	return set.length === 0
		? "config: none from this goal; settings come from project local, then user settings"
		: `config: this goal sets ${set.join(", ")}; anything unset comes from project local, then user settings`;
}

function renderThreadText(read: ThreadRead): string {
	const { thread, members, row, evidence, member } = read;
	const links = linksSummary(thread);
	const lines = [
		`goal ${JSON.stringify(row.title)} revision ${thread.revision}`,
		...(thread.goal ? [`stated goal: ${thread.goal}`] : []),
		`disposition: ${thread.disposition}`,
		`state: ${row.state}${row.reason ? ` (${row.reason})` : ""}`,
		...(links ? [`links: ${links}`] : []),
		foldersSummary(read),
		configSummary(thread),
		"members:",
		...members.map(
			(meta) =>
				`  ${meta.id} ${meta.name ?? "unnamed"} ${basename(meta.cwd) || "unknown"}${meta.id === member.sessionId ? " (this session)" : ""}`,
		),
		`progress: ${row.activeRuns} active runs, ${row.completedRuns} completed runs` +
			(row.steps ? `, ${row.steps.done}/${row.steps.total} goal steps` : ""),
		evidence ? `evidence: plan ${evidence.plan}, git ${evidence.git}; ${evidenceReasons(evidence)}` : "evidence: unknown",
	];
	return lines.join("\n");
}

/** Only the operator's own pick of the settle option confirms; scripted, automatic or timed-out rounds never do. */
function settleAnswer(result: AskUserResult): "confirmed" | "kept" | { refused: string } {
	if (result.unavailable || result.unscripted || result.noOperator) return { refused: "no operator could be asked" };
	if (result.timedOut) return { refused: "nobody answered in time" };
	if (result.cancelled) return "kept";
	const answer = result.answers.length === 1 ? result.answers[0] : undefined;
	if (answer?.auto || answer?.scripted) return { refused: "the answer was not the operator's own" };
	return answer?.options?.length === 1 && answer.options[0] === SETTLE_OPTIONS.settle ? "confirmed" : "kept";
}

/**
 * Goal-thread scope: list reads the bound goal; done proposes settling it. Settling persists only on the attached
 * operator's one-shot confirmation and a fresh read showing the same goal, revision and member, still not busy.
 */
async function runThreadScope(
	deps: TasksToolDeps,
	args: Record<string, unknown>,
	options: ToolInvokeOptions | undefined,
): Promise<ToolResult> {
	const action = typeof args.action === "string" ? args.action : "";
	const extra = Object.keys(args).find((key) => !THREAD_KEYS.has(key));
	if ((action !== "list" && action !== "done") || extra !== undefined) {
		const culprit = extra !== undefined ? `key "${extra}"` : `action "${action}"`;
		return {
			kind: "error",
			message: `tasks: scope="thread" takes only action="list" or action="done" with note; ${culprit} is not accepted`,
		};
	}
	const port = deps.thread;
	if (!port) return { kind: "error", message: NO_GOAL };
	const note = stringArg(args, "note");
	if (action === "done" && !note) {
		return { kind: "error", message: 'tasks: scope="thread" done requires note, the reason the goal is complete' };
	}
	let first: ThreadRead | null;
	try {
		first = await port.read();
	} catch (error) {
		return { kind: "error", message: `tasks: could not read the goal: ${errorMessage(error)}` };
	}
	if (!first) return { kind: "error", message: NO_GOAL };
	if (action === "list") {
		return { kind: "ok", output: renderThreadText(first), details: threadDetails("list", first.thread, first.row.state) };
	}
	const title = JSON.stringify(first.row.title);
	if (first.row.state === "Settled" || first.row.state === "Archived") {
		return { kind: "error", message: `tasks: goal ${title} is already ${first.row.state}; nothing changed` };
	}
	const refusal = (read: ThreadRead): ToolResult | null => {
		const busy = port.busy(read.row);
		return busy ? { kind: "error", message: `tasks: goal ${title} cannot settle now: ${busy}; nothing changed` } : null;
	};
	try {
		const busy = refusal(first);
		if (busy) return busy;
	} catch (error) {
		return { kind: "error", message: `tasks: could not check the goal: ${errorMessage(error)}` };
	}
	if (!deps.interactive || !deps.askUser) {
		return {
			kind: "error",
			message:
				"tasks: settling a goal needs the operator's confirmation, and no operator can confirm here; tell the operator instead",
		};
	}
	const question: AskUserQuestion = {
		header: "Settle goal",
		question: [
			`Settle goal ${title} (revision ${first.thread.revision})?`,
			`Stated goal: ${first.thread.goal ?? "none"}`,
			`Evidence: ${evidenceReasons(first.evidence)}`,
			`Agent's reason: ${note}`,
		].join("\n"),
		options: [{ label: SETTLE_OPTIONS.settle }, { label: SETTLE_OPTIONS.keep }],
		fixedChoices: true,
	};
	let answer: ReturnType<typeof settleAnswer>;
	try {
		answer = settleAnswer(await deps.askUser([question], options));
	} catch (error) {
		return { kind: "error", message: `tasks: the operator could not be asked: ${errorMessage(error)}; nothing changed` };
	}
	if (answer === "kept") return { kind: "ok", output: "the operator kept the goal open; nothing changed" };
	if (answer !== "confirmed") {
		return { kind: "error", message: `tasks: goal ${title} was not settled: ${answer.refused}; nothing changed` };
	}
	try {
		const fresh = await port.read();
		const same =
			fresh !== null &&
			fresh.thread.id === first.thread.id &&
			fresh.thread.revision === first.thread.revision &&
			fresh.member.sessionId === first.member.sessionId &&
			fresh.member.threadId === first.member.threadId &&
			fresh.member.revision === first.member.revision;
		if (!same) return { kind: "error", message: "tasks: goal changed while waiting; nothing changed" };
		const busy = refusal(fresh);
		if (busy) return busy;
		const settled = port.settle(fresh.member);
		return {
			kind: "ok",
			output: `goal ${title} settled on the operator's confirmation; revision ${settled.revision}`,
			details: threadDetails("done", settled, "Settled"),
		};
	} catch (error) {
		return { kind: "error", message: `tasks: goal ${title} was not settled: ${errorMessage(error)}` };
	}
}

export function createTasksTool(deps: TasksToolDeps): ToolSpec {
	const reconcileUserTasks = (): ReadonlyArray<UserTask> => {
		if (!deps.userTasks) return [];
		const sessionId = deps.getSessionId?.();
		if (!sessionId) return deps.userTasks.snapshot();
		const links =
			deps.board
				.snapshot()
				?.tasks.flatMap((task) =>
					task.userTaskId ? [{ userTaskId: task.userTaskId, boardTaskId: task.id, status: task.status }] : [],
				) ?? [];
		return deps.userTasks.reconcile(links, sessionId);
	};

	const spec: ToolSpec = {
		name: ToolNames.Tasks,
		description:
			"Live session task board for three or more authorized steps or any dispatched work. plan replaces the board; " +
			"add appends or inserts after id. Each row is one checkable step, including a dispatch and its collection. " +
			"start one row before work. As soon as you check the result, mark it done with a note of what you observed, naming failed or unrun checks. " +
			"At most one done per model response. It may share the next known start and work call; never predict a result. " +
			"Read the returned board: add newly needed steps, drop moot ones. Use list if state is missing or stale, e.g. after a dispatch. " +
			"block unfinished work with a reason or drop it; a done note is a claim, not a verification receipt. " +
			"For operator handoff, pick the intended uN before work, no others, and use its linked tN; CLI hand alone does not pick it. " +
			"Confirm the returned row is completed and the operator task done on the same session/board link; report IDs and states. " +
			"Reconcile failed or partial updates before claiming completion. A self-created plan is not operator authorization. " +
			"For proposal-only work, plan/add with initialStatus=blocked and a note naming the decision; wait for explicit operator go-ahead. " +
			"A skill choice is not approval. Continue authorized work, including a requested read-only demo or inspection, without asking again. " +
			"scope=\"thread\" lists this session's goal, or proposes settling it with done and a note; only the operator's confirmation persists it.",
		parameters: Type.Object({
			action: StringEnum(TASKS_ACTIONS, { description: "Board action." }),
			scope: Type.Optional(
				StringEnum(["board", "thread"], {
					description: "board (default), or thread for this session's goal (list, done).",
				}),
			),
			title: Type.Optional(Type.String({ description: "Board title (plan)." })),
			tasks: Type.Optional(Type.Array(Type.String(), { description: "Task titles (plan, add)." })),
			initialStatus: Type.Optional(
				StringEnum(["pending", "blocked"], {
					description: "Initial state for plan/add; use blocked plus note for proposals awaiting a decision.",
				}),
			),
			id: Type.Optional(
				Type.String({ description: 'Task id like "t2"; for add, the task to insert after; operator id "u2" for pick.' }),
			),
			note: Type.Optional(
				Type.String({
					description: "Completion claim with failed/unrun checks (done), or reason (block, drop).",
				}),
			),
		}),
		baseActionClass: "read",
		executionMode: "sequential",
		prepareArguments(args) {
			const prepared = { ...args };
			if (prepared.scope === "thread") return prepared;
			// Weak-model shapes: a numeric or bare-number id becomes "tN", and a
			// JSON-string tasks array is parsed back into a real array.
			const idPrefix = prepared.action === "pick" ? "u" : "t";
			const taskId = (id: unknown): unknown => {
				if (typeof id === "number" && Number.isFinite(id)) return `${idPrefix}${id}`;
				if (typeof id === "string" && /^\d+$/.test(id.trim())) return `${idPrefix}${id.trim()}`;
				return id;
			};
			if (prepared.id !== undefined) prepared.id = taskId(prepared.id);
			if (Array.isArray(prepared.ids)) prepared.ids = prepared.ids.map(taskId);
			// `create` with `items` is a plan with tasks under other names (C-24); `complete` aliases `done` (272).
			if (prepared.action === "complete") prepared.action = "done";
			if (prepared.action === "create") {
				prepared.action = "plan";
				if (prepared.tasks === undefined && prepared.items !== undefined) {
					prepared.tasks = prepared.items;
					delete prepared.items;
				}
			}
			if (typeof prepared.tasks === "string" && prepared.tasks.trim().startsWith("[")) {
				try {
					const parsed = JSON.parse(prepared.tasks);
					if (Array.isArray(parsed)) prepared.tasks = parsed;
				} catch {
					// leave the raw string; taskTitlesArg treats it as one title
				}
			}
			if (Array.isArray(prepared.tasks)) {
				prepared.tasks = prepared.tasks.map((task: unknown) =>
					task !== null && typeof task === "object" && "title" in task && typeof task.title === "string" ? task.title : task,
				);
			}
			return prepared;
		},
		async run(args, options): Promise<ToolResult> {
			if (options?.turnConstraints?.mode === "proposal" && (args.action === "plan" || args.action === "add")) {
				args = {
					...args,
					initialStatus: "blocked",
					note: stringArg(args, "note") ?? "Awaiting the operator's decision on this proposal.",
				};
			}
			const action = typeof args.action === "string" ? args.action : "";
			if (!(TASKS_ACTIONS as ReadonlyArray<string>).includes(action)) {
				return {
					kind: "error",
					message: `tasks: unknown action '${action}'; to create a board use action="plan" with title="..." and tasks=["first task", "second task"]`,
				};
			}
			const keyError = unknownKeyError(args);
			if (keyError) return { kind: "error", message: keyError };
			const typedAction = action as TasksAction;
			let userTasks: ReadonlyArray<UserTask>;
			try {
				userTasks = reconcileUserTasks();
			} catch (error) {
				return { kind: "error", message: `tasks: could not reconcile the operator task inbox: ${errorMessage(error)}` };
			}
			const currentSessionId = deps.getSessionId?.() ?? null;
			if (typedAction === "list") {
				const board = deps.board.snapshot();
				const output = board
					? renderTaskBoardText(board, userTasks, undefined, currentSessionId)
					: [
							'no task board yet; for an operator handoff, pick the intended uN before work; otherwise declare one with action="plan"',
							...waitingTrailer(userTasks, currentSessionId),
						].join("\n");
				return { kind: "ok", output, details: boardDetails("list", board) };
			}
			if (typedAction === "pick") {
				if (!deps.userTasks) return { kind: "error", message: "tasks: operator task inbox is unavailable" };
				const sessionId = deps.getSessionId?.();
				if (!sessionId) return { kind: "error", message: "tasks: pick requires an active session" };
				const id = stringArg(args, "id");
				if (!id || !/^u[1-9]\d*$/.test(id)) {
					return { kind: "error", message: 'tasks: pick requires an operator task id (e.g. id="u3")' };
				}
				const pickup = pickOperatorTask(deps.userTasks, deps.board, id, sessionId);
				if ("error" in pickup) return pickup.error;
				const result = pickup.result;
				try {
					userTasks = deps.userTasks.snapshot();
				} catch (error) {
					return {
						kind: "error",
						message: `tasks: ${id} was durably picked up, but the operator inbox could not be read back: ${errorMessage(error)}`,
						details: boardDetails("pick", result.board),
					};
				}
				return {
					kind: "ok",
					output: renderTaskBoardText(result.board, userTasks, undefined, sessionId),
					details: boardDetails("pick", result.board),
				};
			}
			const before = deps.board.snapshot();
			const mutation = mutationFromArgs(typedAction, args);
			if ("error" in mutation) return { kind: "error", message: mutation.error };
			const completedUserTask =
				typedAction === "done" && mutation.op === "done"
					? before?.tasks.find((task) => task.id === mutation.id && task.userTaskId)
					: undefined;
			const blockedUserTask =
				typedAction === "block" && mutation.op === "block"
					? before?.tasks.find((task) => task.id === mutation.id && task.userTaskId)
					: undefined;
			let result: BoardApplyResult;
			let operatorDone = false;
			const linkedUserTaskId = completedUserTask?.userTaskId;
			const linkedBlockedUserTaskId = blockedUserTask?.userTaskId;
			if (completedUserTask && linkedUserTaskId && deps.userTasks) {
				const row = { id: completedUserTask.id, userTaskId: linkedUserTaskId };
				const evidence = mutation.op === "done" ? mutation.evidence : "";
				const completion = completeLinkedRow(deps.userTasks, row, deps.getSessionId?.(), userTasks, evidence, () =>
					deps.board.apply(mutation),
				);
				if ("error" in completion) return completion.error;
				result = completion.result;
				operatorDone = completion.operatorDone;
				if (!result.ok) return { kind: "error", message: `tasks: ${result.message}` };
				const recorded = completion.task;
				if (recorded) userTasks = userTasks.map((task) => (task.id === recorded.id ? recorded : task));
			} else if (blockedUserTask && linkedBlockedUserTaskId && deps.userTasks && mutation.op === "block") {
				const row = { id: blockedUserTask.id, userTaskId: linkedBlockedUserTaskId };
				const blocked = blockLinkedRow(deps.userTasks, row, deps.getSessionId?.(), userTasks, mutation.reason, () =>
					deps.board.apply(mutation),
				);
				if ("error" in blocked) return blocked.error;
				result = blocked.result;
				if (!result.ok) return { kind: "error", message: `tasks: ${result.message}` };
				const recorded = blocked.task;
				if (recorded) userTasks = userTasks.map((task) => (task.id === recorded.id ? recorded : task));
			} else {
				result = deps.board.apply(mutation);
				if (!result.ok) return { kind: "error", message: `tasks: ${result.message}` };
			}
			const noteLines = [
				...(operatorDone && completedUserTask
					? [
							`note: the operator already marked ${completedUserTask.userTaskId} done; ${completedUserTask.id} is closed and the operator task is unchanged`,
						]
					: []),
				...result.notes.map((note) => `note: ${note}`),
			];
			const output = [...noteLines, renderTaskBoardText(result.board, userTasks, typedAction, currentSessionId)].join(
				"\n",
			);
			return { kind: "ok", output, details: boardDetails(typedAction, result.board) };
		},
	};
	return {
		...spec,
		run: (args, options) => {
			if (args.scope === "thread") return runThreadScope(deps, args, options);
			if (args.scope !== undefined && args.scope !== "board") {
				return Promise.resolve({ kind: "error", message: 'tasks: scope must be "board" or "thread"' });
			}
			return args.ids === undefined ? spec.run(args, options) : runForEachId(args, options, spec.run);
		},
	};
}
