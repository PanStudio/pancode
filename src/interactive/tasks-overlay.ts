// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { isAbsolute, relative, resolve } from "node:path";
import { tierPolicy, tierRevision } from "../core/presentation-tier.js";
import type { SessionArtifact } from "../domains/session/session-artifacts.js";
import type {
	SessionTaskHistoryBoard,
	TaskBoardMutation,
	TaskBoardMutationResult,
	TaskBoardSnapshot,
	TaskBoardTask,
} from "../domains/session/task-board.js";
import {
	hasRunInFlight,
	observedTaskChecks,
	taskBoardCounts,
	taskCompletionStanding,
	taskRunsSummary,
	unverifiedTaskChecks,
} from "../domains/session/task-board.js";
import type { UserTask } from "../domains/user-tasks/store.js";
import type { Component, OverlayHandle, TUI } from "../engine/tui.js";
import { Input, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../engine/tui.js";
import { stampLocal } from "./format-time.js";
import type { RowBudgetedBody } from "./overlay-frame.js";
import {
	buildHint,
	cutRowWithEllipsis,
	fitRow,
	pageVerb,
	selectionMark,
	showPancodeOverlayFrame,
} from "./overlay-frame.js";
import { confirmOnceRail } from "./overlays/confirm-once.js";
import type { PancodeToken } from "./theme/index.js";
import { GLYPH, onRaisedTheme, pancodeTheme, positionRow, sectionRule } from "./theme/index.js";
import { skinEpoch } from "./theme/tokens.js";
import { roomyWorkPage, WORK_CARD_GAP, WORK_CARD_MIN_WIDTH, workPageDeck, workPageTop } from "./work-page.js";

/**
 * The `/tasks` overlay: one reopenable board for current agent work, prior
 * terminal work, workspace artifacts, and project-scoped operator tasks.
 * Expensive session/disk folds are captured once on open and only refreshed
 * explicitly; the one-second repaint reads only the cheap current-board getter.
 */

const REFRESH_MS = 1000;

const STATUS_PRESENTATION: Record<TaskBoardTask["status"], { glyph: string; token: PancodeToken; label: string }> = {
	pending: { glyph: GLYPH.queued, token: "annotation", label: "pending" },
	active: { glyph: GLYPH.running, token: "activity", label: "active" },
	completed: { glyph: GLYPH.ok, token: "success", label: "done" },
	blocked: { glyph: GLYPH.warn, token: "warning", label: "blocked" },
	cancelled: { glyph: GLYPH.cancelled, token: "annotation", label: "dropped" },
};

function dim(text: string): string {
	return pancodeTheme().fg("annotation", text);
}

function muted(text: string): string {
	return pancodeTheme().fg("menuOption", text);
}

/** An active row whose dispatched runs are still going: its work is with them until they report. */
function taskIsWaiting(task: TaskBoardTask): boolean {
	return task.status === "active" && hasRunInFlight(task);
}

/**
 * Current work first, then work waiting on its runs, what stands in its way and what is next, then what settled,
 * with a claim the record does not back above one it does. Ids keep the plan's order, so a row can still be placed
 * in it.
 */
function taskReadingRank(task: TaskBoardTask): number {
	if (task.status === "active") return taskIsWaiting(task) ? 1 : 0;
	if (task.status === "blocked") return 2;
	if (task.status === "pending") return 3;
	if (task.status === "cancelled") return 7;
	const standing = taskCompletionStanding(task);
	return standing === "unverified" ? 4 : standing === "claim only" ? 5 : 6;
}

/** A row the operator can still drop: not yet settled. */
function taskIsLive(task: TaskBoardTask): boolean {
	return task.status === "pending" || task.status === "active" || task.status === "blocked";
}

function tasksInReadingOrder(tasks: ReadonlyArray<TaskBoardTask>): TaskBoardTask[] {
	return tasks
		.map((task, index) => ({ task, index }))
		.sort((left, right) => taskReadingRank(left.task) - taskReadingRank(right.task) || left.index - right.index)
		.map(({ task }) => task);
}

/** `waiting on 2 scout runs`: what an active row waits for while its dispatched runs are still going. */
function waitingWords(task: TaskBoardTask): string {
	const running = (task.runs ?? []).filter((run) => !run.outcome);
	const agents = new Set(running.map((run) => run.agent));
	const [only] = agents;
	const who = agents.size === 1 && only ? `${only} ` : "";
	return `waiting on ${running.length} ${who}${running.length === 1 ? "run" : "runs"}`;
}

/** A live row's runs in a few words; a settled row names them only when one ended other than succeeded. */
function taskRunsClause(task: TaskBoardTask): string | null {
	if (!taskIsLive(task) && (task.runs ?? []).every((run) => run.outcome === "succeeded")) return null;
	return taskRunsSummary(task);
}

/**
 * The words after a task's title: its state, a check that backs or contradicts a done one, and whose it is. A done
 * row no check backs says only `done`: on a board whose checks run elsewhere every row would repeat `not checked`,
 * and the selected row's receipt still says no check is on record.
 */
function taskStateClause(task: TaskBoardTask): string {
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
		// Only an operator's task says whose it is; on the agent's own board every other row would repeat `agent`.
		task.origin === "user" ? `operator ${task.userTaskId ?? "step"}` : null,
		waiting ? null : taskRunsClause(task),
	]
		.filter((part): part is string => part !== null)
		.join(` ${GLYPH.sep} `);
}

/**
 * The status word renders beside the glyph so state never rests on shape or
 * color alone (NO_COLOR, screen readers). A done task only keeps the success
 * ink when a check backs it: a note alone is quiet, and an unverified one warns.
 */
function taskPresentation(task: TaskBoardTask): { glyph: string; token: PancodeToken; label: string } {
	const base = STATUS_PRESENTATION[task.status];
	const standing = taskCompletionStanding(task);
	if (standing === "unverified") return { ...base, glyph: GLYPH.warn, token: "warning" };
	if (standing === "claim only") return { ...base, token: "annotation" };
	return base;
}

/** A row a tight width cuts in its title, so the state beside the title stays readable. */
const TASK_TITLE_FLOOR = 12;

/** Where the rows under a task start: under its title, past the selection mark, the glyph and the id. */
const UNDER_ROW = " ".repeat(9);

function taskTitle(text: string, selected: boolean, settled = false): string {
	if (selected) return pancodeTheme().style("selectedOption", text, { bold: true, bg: "selectionBackground" });
	return settled ? dim(text) : muted(text);
}

/** Wrap entries that exceed the viewport width so narrow boards reflow instead of clipping off the right edge. */
function entryRows(prefix: string, value: string, width: number, _page: boolean): string[] {
	const row = `${prefix}${value}`;
	if (!row.includes("\n") && visibleWidth(row) <= width) return [row];
	return visibleWidth(prefix) < width ? wrapTaskProse(prefix, value, width) : wrapTextWithAnsi(row, width);
}

interface TaskRowParts {
	/** The state glyph, already inked. */
	glyph: string;
	id: string;
	title: string;
	/** The plain words after the title. */
	clause: string;
	selected: boolean;
	settled: boolean;
}

/**
 * One row for every kind of task: agent, operator and history. Selected rows wrap in full; unselected rows stay
 * single-line when title and state clause fit comfortably, and reflow onto indented lines when narrow so neither
 * title nor state clips off the right edge.
 */
function taskRow({ glyph, id, title, clause, selected, settled }: TaskRowParts, width: number): string[] {
	const lead = `${selectionMark(selected)} ${glyph} ${dim(id.padEnd(4))} `;
	const after = dim(` ${GLYPH.sep} ${clause}`);
	if (selected) return wrapTaskProse(lead, `${taskTitle(title, true)}${after}`, width);
	const single = `${lead}${taskTitle(title, false, settled)}${after}`;
	if (visibleWidth(single) <= width) return [single];
	const room = width - visibleWidth(lead) - visibleWidth(after);
	const minTitleRoom = width < 72 ? Math.min(24, visibleWidth(title)) : TASK_TITLE_FLOOR;
	if (room < minTitleRoom) {
		return [
			...wrapTaskProse(lead, taskTitle(title, false, settled), width),
			...wrapTaskProse(UNDER_ROW, dim(clause), width),
		];
	}
	const cut = truncateToWidth(title, room, GLYPH.ellipsis, false);
	return [fitRow(`${lead}${taskTitle(cut, false, settled)}${after}`, width)];
}

function wrapTaskProse(prefix: string, prose: string, width: number): string[] {
	const prefixWidth = visibleWidth(prefix);
	const proseWidth = Math.max(1, width - prefixWidth);
	return wrapTextWithAnsi(prose, proseWidth).map((line, index) =>
		fitRow(`${index === 0 ? prefix : " ".repeat(prefixWidth)}${line}`, width),
	);
}

/** What a tool recorded, before what the agent said: an outcome and when PanCode saw it. `passed` false keeps the failures. */
function observedCheckRows(task: TaskBoardTask, width: number, passed = true): string[] {
	const theme = pancodeTheme();
	const observed = observedTaskChecks(task);
	const facts = [
		...observed.failed.map((check) => theme.fg("warning", `${check.name} failed at ${stampLocal(check.observedAt)}`)),
		...(passed ? observed.passed : []).map((check) =>
			theme.fg("success", `${check.name} passed at ${stampLocal(check.observedAt)}`),
		),
	];
	return facts.flatMap((fact) => wrapTaskProse(`${UNDER_ROW}${dim("check")} `, fact, width));
}

/** A required check a done row has no recorded pass for; a failed one already reads on its own observed row. */
function owedCheckRows(task: TaskBoardTask, width: number): string[] {
	const owed = unverifiedTaskChecks(task)?.noRecordedPass ?? [];
	if (owed.length === 0) return [];
	const theme = pancodeTheme();
	const words = owed.map((check) => `${check} has no recorded pass`).join("; ");
	return wrapTaskProse(`${UNDER_ROW}${theme.fg("warning", "unverified")} `, theme.fg("warning", words), width);
}

/** A note as one line, its runs of whitespace one space. */
function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** The newest line of a note kept as a log: lines are appended, so the last one is the latest. */
function latestNote(note: string | undefined): TaskNote | null {
	const latest = (note ?? "")
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0)
		.at(-1);
	return latest === undefined ? null : { text: latest, blocked: false };
}

/** The latest word on a row: a blocked reason, which reads in warning ink, or any other note, which stays quiet. */
interface TaskNote {
	text: string;
	blocked: boolean;
}

const EMPTY_USER_TASKS_MAP: ReadonlyMap<string, UserTask> = new Map();

function userTasksMap(userTasks: ReadonlyArray<UserTask>): Map<string, UserTask> {
	return new Map(userTasks.map((item) => [item.id, item]));
}

/** Why a board row is blocked or dropped, what its done note says, or the newest line of its operator task's note. */
function boardTaskNote(task: TaskBoardTask, userTasksById: ReadonlyMap<string, UserTask>): TaskNote | null {
	if (task.status === "blocked") return task.reason ? { text: task.reason, blocked: true } : null;
	if (task.status === "completed") return task.evidence ? { text: task.evidence, blocked: false } : null;
	if (task.status === "cancelled") return task.reason ? { text: task.reason, blocked: false } : null;
	const linked = task.userTaskId === undefined ? undefined : userTasksById.get(task.userTaskId);
	return latestNote(linked?.note);
}

/** Why an operator task is blocked, or the newest line of its note. */
function userTaskNote(task: UserTask): TaskNote | null {
	if (task.status === "blocked" && task.blockedReason) return { text: task.blockedReason, blocked: true };
	return latestNote(task.note);
}

/** The note under a row: one line cut to the width, or all of it wrapped when the row shows its receipt. */
function noteRows(note: TaskNote | null, width: number, whole: boolean, label?: string): string[] {
	if (note === null) return [];
	const head = note.blocked ? "blocked" : label;
	const prefix = `${UNDER_ROW}${head ? `${dim(head)} ` : ""}`;
	const ink = (text: string): string => (note.blocked ? pancodeTheme().fg("warning", text) : muted(text));
	return whole ? wrapTaskProse(prefix, ink(note.text), width) : [fitRow(`${prefix}${ink(oneLine(note.text))}`, width)];
}

/** Each dispatched run of a task: its id, its agent and how it ended. */
function runRows(task: TaskBoardTask, width: number): string[] {
	return (task.runs ?? []).flatMap((run) =>
		wrapTaskProse(
			`${UNDER_ROW}${dim("run")} `,
			`${muted(run.id)} ${dim(`${run.agent} ${GLYPH.sep} ${run.outcome ?? "running"}`)}`,
			width,
		),
	);
}

/**
 * The receipt under a board task: the evidence a reader trusts the row by. Every check the tier's evidence budget
 * admits (a failed or owed one always shows), the agent's own words, why it was blocked or dropped, its operator
 * task's note and its runs.
 */
function boardTaskReceiptRows(
	task: TaskBoardTask,
	userTasksById: ReadonlyMap<string, UserTask>,
	width: number,
	passedChecks: boolean,
): string[] {
	const checks = [...observedCheckRows(task, width, passedChecks), ...owedCheckRows(task, width)];
	const recorded = observedTaskChecks(task);
	const noneRecorded =
		recorded.passed.length === 0 && recorded.failed.length === 0 && unverifiedTaskChecks(task) === null;
	const note = boardTaskNote(task, userTasksById);
	const rows: string[] = [];
	if (task.status === "completed") {
		rows.push(...checks);
		if (noneRecorded) rows.push(...wrapTaskProse(`${UNDER_ROW}${dim("check")} `, dim("none on record"), width));
		// The completion claim already carries any run id it mentions, so no derived
		// `evidence:<runId>` suffix is appended; it would repeat that id on one line.
		if (task.evidence) rows.push(...wrapTaskProse(`${UNDER_ROW}${dim("agent said")} `, muted(task.evidence), width));
	} else if (task.status === "blocked") rows.push(...noteRows(note, width, true), ...checks);
	else rows.push(...noteRows(note, width, true, task.status === "cancelled" ? "dropped" : "note"));
	return [...rows, ...runRows(task, width)];
}

type ReceiptScope = ReturnType<typeof receiptScope>;

/** How much shows under a row at this tier: whose receipt, and whether a passed check earns a row in it. */
interface RowDetail {
	scope: ReceiptScope;
	/** The tier's evidence budget; a failed or owed check is state and shows at every tier. */
	passedChecks: boolean;
}

function rowDetail(): RowDetail {
	return { scope: receiptScope(), passedChecks: tierPolicy().evidence };
}

/**
 * A board task and the rows under it. Its receipt shows by the tier's scope; without it the row keeps one line of its
 * latest note (at compact only while it is live) and what contradicts its record, because state is never tier-gated.
 */
function boardTaskRows(
	task: TaskBoardTask,
	userTasksById: ReadonlyMap<string, UserTask>,
	width: number,
	selected: boolean,
	{ scope, passedChecks }: RowDetail,
	overrides: boolean,
): string[] {
	const presentation = taskPresentation(task);
	const live = taskIsLive(task);
	const glyph = pancodeTheme().fg(presentation.token, presentation.glyph);
	const row = taskRow(
		{ glyph, id: task.id, title: task.title, clause: taskStateClause(task), selected, settled: !live },
		width,
	);
	const under =
		scope === "all" || (scope === "selected" && selected)
			? boardTaskReceiptRows(task, userTasksById, width, passedChecks)
			: [
					...(scope !== "adverse" || live ? noteRows(boardTaskNote(task, userTasksById), width, false) : []),
					...observedCheckRows(task, width, false),
					...owedCheckRows(task, width),
				];
	return [...row, ...(overrides ? overrideRows(task, userTasksById, width) : []), ...under];
}

/** An operator's call on a linked task that the agent's row has not caught up with: done or dropped while the row is still open. */
function operatorOverride(task: TaskBoardTask, userTasksById: ReadonlyMap<string, UserTask>): UserTask | null {
	if (!taskIsLive(task)) return null;
	const linked = task.userTaskId === undefined ? undefined : userTasksById.get(task.userTaskId);
	return linked?.status === "done" || linked?.status === "dropped" ? linked : null;
}

function overrideRows(task: TaskBoardTask, userTasksById: ReadonlyMap<string, UserTask>, width: number): string[] {
	const override = operatorOverride(task, userTasksById);
	if (override === null) return [];
	const words = `you marked ${override.id} ${override.status === "done" ? "done" : "dropped"}; this row is the agent's and stays open until it acts`;
	return wrapTaskProse(
		`${UNDER_ROW}${pancodeTheme().fg("warning", "overridden")} `,
		pancodeTheme().fg("warning", words),
		width,
	);
}

/**
 * Where one selectable row sits in the body. `line` is the row itself;
 * `[start, end)` is what has to be on screen with it: its receipt rows, the
 * section heading when the row opens a section, and the rest of the body when
 * it is the last row, so an empty section below it is still reached.
 */
interface TasksRowSpan {
	line: number;
	start: number;
	end: number;
}

interface TasksOverlayLayout {
	lines: string[];
	/** One span per `selectableRows` entry, in the same order. */
	spans: TasksRowSpan[];
}

function boardHeaderLines(board: TaskBoardSnapshot, width: number, page: boolean): string[] {
	const theme = pancodeTheme();
	const policy = tierPolicy();
	const counts = taskBoardCounts(board);
	let unverifiedCount = 0;
	let checkedCount = 0;
	let waitingCount = 0;
	for (const task of board.tasks) {
		const standing = taskCompletionStanding(task);
		if (standing === "unverified") unverifiedCount += 1;
		else if (standing === "checked") checkedCount += 1;
		if (taskIsWaiting(task)) waitingCount += 1;
	}
	// Live work first, in the board's reading order, each count only when it is not zero; then what settled.
	const chips = [
		counts.active > waitingCount ? theme.fg("activity", `${counts.active - waitingCount} active`) : null,
		waitingCount > 0 ? theme.fg("activity", `${waitingCount} waiting`) : null,
		counts.blocked > 0 ? theme.fg("warning", `${counts.blocked} blocked`) : null,
		counts.pending > 0 ? theme.fg("menuDescription", `${counts.pending} pending`) : null,
		theme.fg(
			counts.open > 0 || unverifiedCount > 0 ? "menuDescription" : "success",
			`${counts.completed}/${counts.total} done`,
		),
		unverifiedCount > 0 ? theme.fg("warning", `${unverifiedCount} unverified`) : null,
		counts.cancelled > 0 ? dim(`${counts.cancelled} dropped`) : null,
		policy.provenance && checkedCount > 0 ? theme.fg("success", `${checkedCount} checked`) : null,
	].filter((chip): chip is string => chip !== null);
	const sep = dim(` ${GLYPH.sep} `);
	const chipsText = chips.join(sep);
	// Compact omits the board title and keeps counts inline; standard and detailed include the board title.
	const headerSummary = policy.evidence ? `${theme.fg("sectionHeading", board.title)}${sep}${chipsText}` : chipsText;
	const inlineHeading = page
		? headerSummary
		: `${theme.style("sectionHeading", "Agent board", { bold: true })}${sep}${headerSummary}`;
	// A tight width gives the title and counts their own rows, because a cut would hide the blocked one.
	return visibleWidth(inlineHeading) <= width
		? [fitRow(inlineHeading, width)]
		: [
				...(page ? [] : sectionHeading("Agent board", width)),
				...(visibleWidth(headerSummary) + SECTION_GUTTER.length <= width
					? [fitRow(`${SECTION_GUTTER}${headerSummary}`, width)]
					: wrapTextWithAnsi(
							policy.evidence ? `${theme.fg("sectionHeading", board.title)}\n${chipsText}` : chipsText,
							Math.max(1, width - SECTION_GUTTER.length),
						).map((line) => fitRow(`${SECTION_GUTTER}${line}`, width))),
			];
}

type TasksOverlaySelection =
	| { kind: "current"; boardId: string; task: TaskBoardTask }
	| { kind: "history"; board: SessionTaskHistoryBoard; task: TaskBoardTask }
	| { kind: "artifact"; artifact: SessionArtifact }
	| { kind: "user"; task: UserTask }
	/** The one row that folds the done and dropped operator tasks; Enter opens or closes it. */
	| { kind: "settled" };

export interface CompositeTasksOverlayState {
	board: TaskBoardSnapshot | null;
	history: ReadonlyArray<SessionTaskHistoryBoard>;
	artifacts: ReadonlyArray<SessionArtifact>;
	userTasks: ReadonlyArray<UserTask>;
	selectedIndex?: number;
	workspace?: string;
	/** Whether the done and dropped operator tasks list under their folded row. */
	showSettled?: boolean;
}

function terminalHistoryRows(
	board: TaskBoardSnapshot | null,
	history: ReadonlyArray<SessionTaskHistoryBoard>,
): ReadonlyArray<{ board: SessionTaskHistoryBoard; task: TaskBoardTask }> {
	return history.flatMap((historyBoard) =>
		historyBoard.boardId === board?.boardId
			? []
			: historyBoard.tasks
					.filter((task) => task.status === "completed" || task.status === "blocked" || task.status === "cancelled")
					.map((task) => ({ board: historyBoard, task })),
	);
}

/** Live operator tasks by state, each state in the order the operator gave it; done and dropped fold below them. */
const USER_TASK_RANK: Readonly<Record<UserTask["status"], number>> = {
	open: 0,
	handed: 1,
	picked: 2,
	blocked: 3,
	done: 4,
	dropped: 4,
};

function userTaskIsSettled(task: UserTask): boolean {
	return task.status === "done" || task.status === "dropped";
}

type OperatorRow = Extract<TasksOverlaySelection, { kind: "user" | "settled" }>;

/**
 * The operator's tasks as their section lists them: the live ones first, then one row that folds the done and dropped
 * ones, which list newest first while it is open. The sort is stable, so the operator's own order holds within a state.
 */
function operatorRows(tasks: ReadonlyArray<UserTask>, showSettled: boolean): OperatorRow[] {
	const live: OperatorRow[] = tasks
		.filter((task) => !userTaskIsSettled(task))
		.sort((left, right) => USER_TASK_RANK[left.status] - USER_TASK_RANK[right.status])
		.map((task) => ({ kind: "user", task }));
	const settled = tasks.filter(userTaskIsSettled);
	if (settled.length === 0) return live;
	const newest = showSettled
		? settled.sort((left, right) => (left.updatedAt < right.updatedAt ? 1 : left.updatedAt > right.updatedAt ? -1 : 0))
		: [];
	return [...live, { kind: "settled" }, ...newest.map((task): OperatorRow => ({ kind: "user", task }))];
}

interface ProjectedTasks {
	orderedBoardTasks: TaskBoardTask[];
	operatorList: OperatorRow[];
	historyRows: ReadonlyArray<{ board: SessionTaskHistoryBoard; task: TaskBoardTask }>;
	selectable: TasksOverlaySelection[];
	userTasksById: ReadonlyMap<string, UserTask>;
}

function projectTasks(state: CompositeTasksOverlayState): ProjectedTasks {
	const orderedBoardTasks = tasksInReadingOrder(state.board?.tasks ?? []);
	const operatorList = operatorRows(state.userTasks, state.showSettled === true);
	const historyRows = terminalHistoryRows(state.board, state.history);
	const boardId = state.board?.boardId ?? "";
	const selectable: TasksOverlaySelection[] = [
		...orderedBoardTasks.map((task) => ({ kind: "current" as const, boardId, task })),
		// Current work first, the agent's and then the operator's own, then what earlier boards and runs left.
		...operatorList,
		...historyRows.map(({ board, task }) => ({ kind: "history" as const, board, task })),
		...state.artifacts.map((artifact) => ({ kind: "artifact" as const, artifact })),
	];
	return {
		orderedBoardTasks,
		operatorList,
		historyRows,
		selectable,
		userTasksById: userTasksMap(state.userTasks),
	};
}

/**
 * A section is a bold heading, its rows under a two-cell gutter that matches
 * the selection mark, and a blank row before the next heading. An empty section
 * says so in its own row rather than vanishing, so the operator sees what the
 * surface covers before anything is in it.
 */
const SECTION_GUTTER = "  ";

function sectionHeading(label: string, width: number, summary?: string): string[] {
	const head = pancodeTheme().style("sectionHeading", label, { bold: true });
	if (!summary) return [fitRow(head, width)];
	const full = `${head}${dim(` ${GLYPH.sep} ${summary}`)}`;
	if (visibleWidth(full) <= width) return [full];
	return [fitRow(head, width), ...wrapTaskProse(SECTION_GUTTER, dim(summary), width)];
}

function userTasksSummary(tasks: ReadonlyArray<UserTask>): string {
	const counts = { open: 0, active: 0, blocked: 0, done: 0, dropped: 0 };
	for (const task of tasks) counts[task.status === "handed" || task.status === "picked" ? "active" : task.status] += 1;
	return Object.entries(counts)
		.flatMap(([word, count]) => (count > 0 ? [`${count} ${word}`] : []))
		.join(` ${GLYPH.sep} `);
}

/** A section with nothing in it: its name, what is missing, then what fills it; narrow widths wrap instead of clipping. */
function collapsedSection({ label, missing, remedy }: TaskSectionInfo, width: number): string[] {
	const head = pancodeTheme().style("sectionHeading", label, { bold: true });
	const full = `${head}${dim(` ${GLYPH.sep} ${missing} ${GLYPH.sep} ${remedy}`)}`;
	if (visibleWidth(full) <= width) return [full];
	const compact = `${head}${dim(` ${GLYPH.sep} ${remedy}`)}`;
	if (visibleWidth(compact) <= width) return [compact];
	return [fitRow(head, width), ...wrapTaskProse(SECTION_GUTTER, dim(`${missing} ${GLYPH.sep} ${remedy}`), width)];
}

/**
 * Which tasks show their evidence rows, by the tier's picker detail: at compact only what stands in the way,
 * at standard the selected row's, at detailed every row's.
 */
function receiptScope(): "adverse" | "selected" | "all" {
	const detail = tierPolicy().pickerDetail;
	return detail === "status" ? "adverse" : detail === "facts" ? "selected" : "all";
}

function isSameSelection(left: TasksOverlaySelection | undefined, right: TasksOverlaySelection): boolean {
	if (!left || left.kind !== right.kind) return false;
	if (left.kind === "current" && right.kind === "current") {
		return left.boardId === right.boardId && left.task.id === right.task.id;
	}
	if (left.kind === "history" && right.kind === "history") {
		return left.board.boardId === right.board.boardId && left.task.id === right.task.id;
	}
	if (left.kind === "artifact" && right.kind === "artifact") return left.artifact.path === right.artifact.path;
	if (left.kind === "settled") return true;
	return left.kind === "user" && right.kind === "user" && left.task.id === right.task.id;
}

const USER_TASK_PRESENTATION: Record<UserTask["status"], { glyph: string; token: PancodeToken }> = {
	open: { glyph: GLYPH.queued, token: "menuDescription" },
	handed: { glyph: GLYPH.running, token: "activity" },
	picked: { glyph: GLYPH.running, token: "activity" },
	blocked: { glyph: GLYPH.warn, token: "warning" },
	done: { glyph: GLYPH.ok, token: "success" },
	dropped: { glyph: GLYPH.cancelled, token: "annotation" },
};

interface TaskSectionInfo {
	label: string;
	missing: string;
	remedy: string;
}

/**
 * An operator task and the rows under it: its receipt (the blocked reason, a done task's completion claim and the whole
 * note) by the tier's scope, else one line of its claim or latest word, at compact only while it is live.
 */
function userTaskRows(task: UserTask, width: number, selected: boolean, scope: ReceiptScope): string[] {
	const presentation = USER_TASK_PRESENTATION[task.status];
	const settled = userTaskIsSettled(task);
	const glyph = pancodeTheme().fg(presentation.token, presentation.glyph);
	const row = taskRow({ glyph, id: task.id, title: task.title, clause: task.status, selected, settled }, width);
	// The session's own words, so the row says claimed: the GUI board labels the same field the same way.
	const claimed = task.status === "done" && task.evidence ? { text: task.evidence, blocked: false } : null;
	if (scope === "all" || (scope === "selected" && selected)) {
		const blocked = task.status === "blocked" && task.blockedReason ? { text: task.blockedReason, blocked: true } : null;
		const note = task.note ? { text: task.note, blocked: false } : null;
		return [
			...row,
			...noteRows(blocked, width, true),
			...noteRows(claimed, width, true, "claimed"),
			...noteRows(note, width, true, "note"),
		];
	}
	if (scope === "adverse" && settled) return row;
	return [
		...row,
		...(claimed ? noteRows(claimed, width, false, "claimed") : noteRows(userTaskNote(task), width, false)),
	];
}

/** The folded done and dropped operator tasks: how many, and the key that lists them. */
function settledRow(tasks: ReadonlyArray<UserTask>, open: boolean, selected: boolean, width: number): string[] {
	const done = tasks.filter((task) => task.status === "done").length;
	const dropped = tasks.filter((task) => task.status === "dropped").length;
	const facts = open
		? ["newest first", "Enter hides them"]
		: [...(done > 0 ? [`${done} done`] : []), ...(dropped > 0 ? [`${dropped} dropped`] : []), "Enter shows them"];
	const lead = `${selectionMark(selected)} ${dim(GLYPH.submenu)} `;
	const label = taskTitle(`${done + dropped} settled`, selected, true);
	const tail = dim(` ${GLYPH.sep} ${facts.join(` ${GLYPH.sep} `)}`);
	const full = `${lead}${label}${tail}`;
	if (visibleWidth(full) <= width) return [full];
	return wrapTaskProse(lead, `${label}${tail}`, width);
}

const TASK_SECTIONS = {
	current: {
		label: "Agent board",
		missing: "none yet",
		remedy: "the agent plans multi-step work here",
	},
	user: { label: "Operator tasks", missing: "none in this project", remedy: "[a] adds one" },
	history: { label: "Task history", missing: "none yet", remedy: "earlier boards settle here" },
	artifact: {
		label: "Artifacts",
		missing: "none recorded",
		remedy: "files the agent writes land here",
	},
} satisfies Record<Exclude<TasksOverlaySelection["kind"], "settled">, TaskSectionInfo>;

interface TaskSection extends TasksOverlayLayout {
	info: TaskSectionInfo;
	summary?: string;
}

function emptyTaskDeck(sections: readonly TaskSection[], width: number): string[] {
	if (sections.length === 0) return [];
	const theme = pancodeTheme();
	const ink = onRaisedTheme(theme);
	const columns = Math.max(
		1,
		Math.min(sections.length, Math.floor((width + WORK_CARD_GAP) / (WORK_CARD_MIN_WIDTH + WORK_CARD_GAP))),
	);
	const out: string[] = [];
	for (let start = 0; start < sections.length; start += columns) {
		const chunk = sections.slice(start, start + columns);
		if (out.length > 0) out.push("");
		const room = Math.max(chunk.length * 5, width - (chunk.length - 1) * WORK_CARD_GAP);
		out.push(
			...workPageDeck(
				theme,
				chunk.map(({ info }, index) => {
					const cells = Math.max(
						5,
						Math.floor((room * (index + 1)) / chunk.length) - Math.floor((room * index) / chunk.length),
					);
					const inner = Math.max(1, cells - 4);
					return {
						title: info.label,
						width: cells,
						lines: [
							...wrapTextWithAnsi(ink.style("fieldValue", info.missing, { bold: true }), inner),
							...wrapTextWithAnsi(ink.fg(info === TASK_SECTIONS.user ? "commandHint" : "annotation", info.remedy), inner),
						],
					};
				}),
				width,
			),
		);
	}
	return out;
}

/** The section rows and their spans have already been measured at the width this layout grants. */
function composeTaskSections(
	sections: readonly TaskSection[],
	width: number,
	layout: "boxed" | "ruled" | "compact",
): TasksOverlayLayout {
	const theme = pancodeTheme();
	const filled = sections.filter((section) => section.spans.length > 0);
	const empty = sections.filter((section) => section.spans.length === 0);
	const boxed = layout === "boxed";
	if (boxed && filled.length === 0) {
		return {
			spans: [],
			lines: [
				sectionRule(theme, width, "Current work"),
				"",
				...emptyTaskDeck(empty.slice(0, 2), width),
				"",
				sectionRule(theme, width, "Session record"),
				"",
				...emptyTaskDeck(empty.slice(2), width),
			],
		};
	}
	const stubs = tierPolicy().evidence || filled.length === 0 ? empty : [];
	const lines: string[] = [];
	const spans: TasksRowSpan[] = [];
	for (const section of filled) {
		if (spans.length) lines.push("");
		const start = lines.length;
		// Both the card's top border and the unboxed section rule occupy exactly one row.
		const offset = start + (layout === "compact" ? 0 : 1);
		if (boxed) {
			lines.push(
				...workPageDeck(theme, [
					{
						title: section.info.label,
						width,
						lines: section.lines,
						...(section.summary ? { rightMeta: section.summary } : {}),
					},
				]),
			);
		} else {
			if (layout === "ruled")
				lines.push(sectionRule(theme, width, section.info.label, section.summary ? { meta: section.summary } : {}));
			lines.push(...section.lines);
		}
		for (const [index, span] of section.spans.entries()) {
			spans.push({ line: offset + span.line, start: index === 0 ? start : offset + span.start, end: offset + span.end });
		}
	}
	if (stubs.length) {
		if (lines.length) lines.push("");
		if (boxed) lines.push(sectionRule(theme, width, "Other sections"), ...emptyTaskDeck(stubs, width));
		else lines.push(...stubs.flatMap((section) => collapsedSection(section.info, width)));
	}
	const last = spans.at(-1);
	if (last) last.end = lines.length;
	return { lines, spans };
}

interface BaseSectionItem {
	selectionIndex: number;
	selection: TasksOverlaySelection;
	prefixLines: string[];
	unselectedLines: string[];
}

interface BaseTaskSection {
	info: TaskSectionInfo;
	summary?: string;
	headerLines: string[];
	items: BaseSectionItem[];
}

function formatArtifactRow(
	artifact: SessionArtifact,
	workspaceRoot: string,
	selected: boolean,
	width: number,
	page: boolean,
): string[] {
	const theme = pancodeTheme();
	const kind = artifact.artifactKind ? `:${artifact.artifactKind}` : "";
	const target = isAbsolute(artifact.path) ? resolve(artifact.path) : resolve(workspaceRoot, artifact.path);
	const display = relative(workspaceRoot, target) || ".";
	return entryRows(
		`${selectionMark(selected)} ${theme.fg("menuDescription", GLYPH.toolHeader)} `,
		`${taskTitle(display, selected)} ${dim(`${GLYPH.sep} ${artifact.tool}${kind} ${GLYPH.sep} ${stampLocal(artifact.timestamp)}`)}`,
		width,
		page,
	);
}

function formatSelectionRow(
	selection: TasksOverlaySelection,
	state: CompositeTasksOverlayState,
	projected: ProjectedTasks,
	workspaceRoot: string,
	width: number,
	page: boolean,
	detail: RowDetail,
	selected: boolean,
): string[] {
	switch (selection.kind) {
		case "current":
			return boardTaskRows(selection.task, projected.userTasksById, width, selected, detail, true);
		case "settled":
			return settledRow(state.userTasks, state.showSettled === true, selected, width);
		case "user":
			return userTaskRows(selection.task, width, selected, detail.scope);
		case "history":
			return boardTaskRows(selection.task, EMPTY_USER_TASKS_MAP, width, selected, detail, false);
		case "artifact":
			return formatArtifactRow(selection.artifact, workspaceRoot, selected, width, page);
	}
}

function buildBaseTaskSections(
	state: CompositeTasksOverlayState,
	projected: ProjectedTasks,
	width: number,
	page: boolean,
): BaseTaskSection[] {
	const theme = pancodeTheme();
	const detail = rowDetail();
	const workspaceRoot = resolve(state.workspace ?? process.cwd());
	let selectionIndex = 0;

	const currentSection: BaseTaskSection = {
		info: TASK_SECTIONS.current,
		headerLines: state.board && state.board.tasks.length > 0 ? boardHeaderLines(state.board, width, page) : [],
		items: [],
	};
	const boardId = state.board?.boardId ?? "";
	for (const task of projected.orderedBoardTasks) {
		const selection: TasksOverlaySelection = { kind: "current", boardId, task };
		currentSection.items.push({
			selectionIndex: selectionIndex++,
			selection,
			prefixLines: [],
			unselectedLines: formatSelectionRow(selection, state, projected, workspaceRoot, width, page, detail, false),
		});
	}

	const openBase = (info: TaskSectionInfo, summary?: string): BaseTaskSection => ({
		info,
		...(summary ? { summary } : {}),
		headerLines: summary && !page ? sectionHeading(info.label, width, summary) : [],
		items: [],
	});

	const userSection = openBase(TASK_SECTIONS.user, userTasksSummary(state.userTasks));
	for (const row of projected.operatorList) {
		userSection.items.push({
			selectionIndex: selectionIndex++,
			selection: row,
			prefixLines: [],
			unselectedLines: formatSelectionRow(row, state, projected, workspaceRoot, width, page, detail, false),
		});
	}

	const boardCount = new Set(projected.historyRows.map((row) => row.board.boardId)).size;
	const historySection = openBase(
		TASK_SECTIONS.history,
		`${boardCount} settled ${boardCount === 1 ? "board" : "boards"}`,
	);
	let lastBoard: SessionTaskHistoryBoard | null = null;
	for (const row of projected.historyRows) {
		const selection: TasksOverlaySelection = { kind: "history", board: row.board, task: row.task };
		const boardTitle =
			row.board === lastBoard ? [] : entryRows(SECTION_GUTTER, theme.fg("sectionHeading", row.board.title), width, page);
		lastBoard = row.board;
		historySection.items.push({
			selectionIndex: selectionIndex++,
			selection,
			prefixLines: boardTitle,
			unselectedLines: formatSelectionRow(selection, state, projected, workspaceRoot, width, page, detail, false),
		});
	}

	const artifactSection = openBase(TASK_SECTIONS.artifact, `${state.artifacts.length} recorded`);
	for (const artifact of state.artifacts) {
		const selection: TasksOverlaySelection = { kind: "artifact", artifact };
		artifactSection.items.push({
			selectionIndex: selectionIndex++,
			selection,
			prefixLines: [],
			unselectedLines: formatSelectionRow(selection, state, projected, workspaceRoot, width, page, detail, false),
		});
	}

	return [currentSection, userSection, historySection, artifactSection];
}

function materializeTaskSections(
	baseSections: readonly BaseTaskSection[],
	state: CompositeTasksOverlayState,
	projected: ProjectedTasks,
	selectedIndex: number,
	width: number,
	page: boolean,
): TaskSection[] {
	const detail = rowDetail();
	const workspaceRoot = resolve(state.workspace ?? process.cwd());
	return baseSections.map((base) => {
		const lines: string[] = [...base.headerLines];
		const spans: TasksRowSpan[] = [];
		for (const item of base.items) {
			const start = lines.length;
			for (const line of item.prefixLines) lines.push(line);
			const rowLines =
				item.selectionIndex === selectedIndex
					? formatSelectionRow(item.selection, state, projected, workspaceRoot, width, page, detail, true)
					: item.unselectedLines;
			for (const line of rowLines) lines.push(line);
			spans.push({
				line: start + item.prefixLines.length,
				start: spans.length ? start : 0,
				end: lines.length,
			});
		}
		return {
			info: base.info,
			...(base.summary ? { summary: base.summary } : {}),
			lines,
			spans,
		};
	});
}

function layoutCompositeTasksOverlay(
	state: CompositeTasksOverlayState,
	projected: ProjectedTasks,
	baseSections: readonly BaseTaskSection[],
	contentWidth: number,
	budget = 0,
): TasksOverlayLayout {
	const width = Math.max(1, Math.floor(contentWidth));
	const page = roomyWorkPage(width, budget);
	const rows = projected.selectable;
	const selectedIndex = rows.length === 0 ? -1 : Math.max(0, Math.min(state.selectedIndex ?? 0, rows.length - 1));
	let layout: TasksOverlayLayout | undefined;
	if (page && rows.length < budget) {
		// Wrap first, including each full title, at the width between the two rails and pads.
		const boxedBase = buildBaseTaskSections(state, projected, width - 4, true);
		const sections = materializeTaskSections(boxedBase, state, projected, selectedIndex, width - 4, true);
		if (sections.reduce((count, section) => count + section.lines.length, 0) < budget) {
			const boxed = composeTaskSections(sections, width, "boxed");
			if (boxed.lines.length <= budget) layout = boxed;
		}
	}
	// If the cards would force a scroll, reflow at the real unboxed width, spans included.
	layout ??= composeTaskSections(
		materializeTaskSections(baseSections, state, projected, selectedIndex, width, page),
		width,
		page ? "ruled" : "compact",
	);
	if (page && workPageTop(layout.lines.length, budget)) {
		layout.lines.unshift("");
		for (const span of layout.spans) {
			span.line++;
			span.start++;
			span.end++;
		}
	}
	return layout;
}

/**
 * The first line of a `height`-row window that shows `span`, moved from
 * `offset` as little as possible. A tall span starts at its heading unless that would hide the cursor.
 */
function followTasksWindow(offset: number, span: TasksRowSpan, height: number, total: number): number {
	let next = offset;
	if (span.end - span.start > height) next = Math.max(span.start, span.line - height + 1);
	else if (span.start < next) next = span.start;
	else if (span.end > next + height) next = span.end - height;
	return Math.max(0, Math.min(next, total - height));
}

/**
 * The row a page move leaves selected: the current one while its line is still
 * in the window, else the first (paging down) or last (paging up) row whose
 * line is. A page with no row on it keeps the selection where it was.
 */
function selectionAfterPage(
	spans: ReadonlyArray<TasksRowSpan>,
	selected: number,
	offset: number,
	height: number,
	direction: 1 | -1,
): number {
	const inWindow = (span: TasksRowSpan | undefined): boolean =>
		span !== undefined && span.line >= offset && span.line < offset + height;
	if (inWindow(spans[selected])) return selected;
	const visible = spans.flatMap((span, index) => (inWindow(span) ? [index] : []));
	return (direction > 0 ? visible[0] : visible.at(-1)) ?? selected;
}

/** The first row of the next or previous section that has rows, wrapping around. */
function sectionJumpIndex(rows: ReadonlyArray<TasksOverlaySelection>, selected: number, direction: 1 | -1): number {
	// The folded settled row belongs to the operator tasks it folds.
	const sectionOf = (row: TasksOverlaySelection): string => (row.kind === "settled" ? "user" : row.kind);
	const kinds = [...new Set(rows.map(sectionOf))];
	const current = rows[selected];
	const at = Math.max(0, kinds.indexOf(current ? sectionOf(current) : "current"));
	const target = kinds[(at + direction + kinds.length) % kinds.length];
	const index = rows.findIndex((row) => sectionOf(row) === target);
	return index === -1 ? selected : index;
}

export interface OpenTasksOverlayOptions {
	onClose?: () => void;
	getSessionSnapshot?: () => {
		history: ReadonlyArray<SessionTaskHistoryBoard>;
		artifacts: ReadonlyArray<SessionArtifact>;
	};
	getUserTasks?: () => ReadonlyArray<UserTask>;
	onAddUserTask?: (title: string) => void;
	onHandUserTask?: (id: string) => void;
	onDoneUserTask?: (id: string) => void;
	onDropUserTask?: (id: string) => void;
	/** The operator's edit of the agent's live board: drop a row, reorder the pending ones, insert a step. */
	onEditBoard?: (mutation: TaskBoardMutation) => TaskBoardMutationResult;
	onOpenArtifact?: (path: string) => void;
	requestRender?: () => void;
	/** Follow the live inbox: another terminal's add, hand or edit reaches the open overlay without a key. */
	subscribeUserTasks?: (listener: () => void) => () => void;
	workspace?: string;
}

/** An operator task title typed and stepped out of with Esc, offered again by the next `a`. */
type CurrentRow = Extract<TasksOverlaySelection, { kind: "current" }>;
let keptDraft: { title: string; row: CurrentRow | undefined } | undefined;

function boardRenderKey(board: TaskBoardSnapshot | null): string {
	if (board === null) return "";
	return [
		board.boardId,
		board.title,
		board.tasks
			.map((task) => {
				const checks = task.requiredValidationEvidence
					?.map(
						(entry) =>
							`${entry.id}:${entry.status}:${entry.description}:${entry.command ?? ""}:${entry.artifactPath ?? ""}:${entry.notes ?? ""}`,
					)
					.join(",");
				const runs = task.runs?.map((run) => `${run.id}/${run.agent}/${run.outcome ?? ""}`).join(",");
				return `${task.id}:${task.status}:${task.title}:${task.origin ?? ""}:${task.userTaskId ?? ""}:${task.reason ?? ""}:${task.evidence ?? ""}:${checks ?? ""}:${runs ?? ""}`;
			})
			.join(";"),
	].join("|");
}

class TasksOverlayBody implements Component, RowBudgetedBody {
	private history: ReadonlyArray<SessionTaskHistoryBoard> = [];
	private artifacts: ReadonlyArray<SessionArtifact> = [];
	private userTasks: ReadonlyArray<UserTask> = [];
	private capturedEpoch = 0;
	private selectedIndex = 0;
	/** Whether the done and dropped operator tasks list under their folded row; Enter on that row flips it. */
	private showSettled = false;
	/** Includes the board generation: a replacement plan can reuse the same row id. */
	private armedDrop: TasksOverlaySelection | undefined;
	private addInput: Input | null = null;
	/** The board task a typed step goes after; null while the field takes an operator inbox task. */
	private insertAfter: CurrentRow | undefined;
	private status = "";
	/**
	 * The dock's fixed budget cut the board behind "… N more rows", so the
	 * operator tasks the footer keys act on were never reachable (BT-015). The
	 * board now windows itself: the window follows the selection, pages with
	 * PgUp/PgDn, and keeps the add field and the status pinned below it.
	 */
	private bodyRows = 0;
	private offset = 0;
	/** Rows in the window, or zero while the whole board fits. */
	private windowRows = 0;
	/** Set by a selection move; the next render, which knows the layout, scrolls to it. */
	private followSelection = false;
	private layout: TasksOverlayLayout | null = null;
	private projectedMemo: { key: string; projected: ProjectedTasks } | null = null;
	private baseSectionsMemo: { key: string; sections: BaseTaskSection[] } | null = null;
	private renderMemo: { key: string; lines: string[] } | null = null;

	constructor(
		private readonly getBoard: () => TaskBoardSnapshot | null,
		private readonly options: OpenTasksOverlayOptions,
	) {
		this.refreshCaptured();
	}

	setBodyRows(rows: number): void {
		this.bodyRows = Math.max(0, Math.floor(rows));
	}

	get hasPendingInput(): boolean {
		return this.addInput !== null || this.armedDrop !== undefined;
	}

	private projectedFor(state: CompositeTasksOverlayState, boardKey: string): { key: string; projected: ProjectedTasks } {
		const key = `${this.capturedEpoch}\0${this.showSettled ? 1 : 0}\0${boardKey}`;
		if (this.projectedMemo?.key === key) return this.projectedMemo;
		const projected = projectTasks(state);
		this.projectedMemo = { key, projected };
		return this.projectedMemo;
	}

	private baseSectionsFor(
		state: CompositeTasksOverlayState,
		projected: ProjectedTasks,
		projKey: string,
		width: number,
		page: boolean,
	): BaseTaskSection[] {
		const key = `${width}\0${page ? 1 : 0}\0${skinEpoch()}\0${tierRevision()}\0${projKey}`;
		if (this.baseSectionsMemo?.key === key) return this.baseSectionsMemo.sections;
		const sections = buildBaseTaskSections(state, projected, width, page);
		this.baseSectionsMemo = { key, sections };
		return sections;
	}

	render(width: number): string[] {
		const safeWidth = Math.max(1, Math.floor(width));
		const state = this.state();
		const boardKey = boardRenderKey(state.board);
		const { key: projKey, projected } = this.projectedFor(state, boardKey);
		const cacheKey = (offset: number, followFlag: number): string =>
			[
				safeWidth,
				this.bodyRows,
				skinEpoch(),
				tierRevision(),
				this.capturedEpoch,
				this.selectedIndex,
				this.showSettled ? 1 : 0,
				this.armedDrop ? 1 : 0,
				this.status,
				offset,
				followFlag,
				boardKey,
			].join("\0");
		const memoKey = this.addInput === null ? cacheKey(this.offset, this.followSelection ? 1 : 0) : null;
		if (memoKey !== null && this.renderMemo?.key === memoKey) return this.renderMemo.lines;
		const pinned: string[] = [];
		if (this.addInput) {
			const heading = this.insertAfter ? `New step after ${this.insertAfter.task.id}` : "New operator task";
			pinned.push("", fitRow(pancodeTheme().fg("sectionHeading", heading), safeWidth));
			pinned.push(...this.addInput.render(safeWidth).map((line) => fitRow(line, safeWidth)));
		}
		if (this.status) pinned.push("", ...wrapTextWithAnsi(pancodeTheme().fg("warning", this.status), safeWidth));
		const budget = this.bodyRows - pinned.length;
		const page = roomyWorkPage(safeWidth, budget);
		const baseSections = this.baseSectionsFor(state, projected, projKey, safeWidth, page);
		const layout = layoutCompositeTasksOverlay(state, projected, baseSections, safeWidth, budget);
		const follow = this.followSelection || this.layout === null;
		this.layout = layout;
		const total = layout.lines.length;
		const room = this.bodyRows - pinned.length - 1;
		const span = layout.spans[Math.min(this.selectedIndex, layout.spans.length - 1)];
		this.followSelection = false;
		// With no known budget, or no room left for a window, the board renders
		// whole and the frame's cut still marks what is missing.
		if (this.bodyRows <= 0 || total + pinned.length <= this.bodyRows || room < 1) {
			this.windowRows = 0;
			this.offset = 0;
			const lines = [...layout.lines, ...pinned];
			this.renderMemo = this.addInput === null ? { key: cacheKey(0, 0), lines } : null;
			return lines;
		}
		this.windowRows = room;
		this.offset =
			follow && span
				? followTasksWindow(this.offset, span, room, total)
				: Math.max(0, Math.min(this.offset, total - room));
		const end = this.offset + room;
		// The position counts tasks, which a reader can check against the board, not the wrapped lines they fill. The
		// rail names PgUp/PgDn while the board windows, so the row does not repeat it.
		const shown = layout.spans.flatMap((taskSpan, index) =>
			taskSpan.line < end && taskSpan.end > this.offset ? [index + 1] : [],
		);
		const first = shown[0];
		const last = shown.at(-1);
		const position =
			first === undefined || last === undefined
				? positionRow(pancodeTheme(), { start: this.offset + 1, end, total, unit: "lines" }, safeWidth)
				: positionRow(pancodeTheme(), { start: first, end: last, total: layout.spans.length, unit: "tasks" }, safeWidth);
		const window = layout.lines.slice(this.offset, end);
		// A task the window ends inside reads as cut, not as finished mid-sentence.
		const cut = layout.spans.some((taskSpan) => taskSpan.line < end && taskSpan.end > end);
		const lastShown = window.at(-1);
		const next = layout.lines[end];
		if (cut && lastShown !== undefined && next !== undefined && next.trim().length > 0) {
			window[window.length - 1] = cutRowWithEllipsis(lastShown, safeWidth);
		}
		const lines = [...window, fitRow(position, safeWidth), ...pinned];
		// Save under the settled offset and followSelection=false so the next 1s tick hits immediately.
		this.renderMemo = this.addInput === null ? { key: cacheKey(this.offset, 0), lines } : null;
		return lines;
	}

	handleInput(data: string): void {
		if (this.addInput) {
			// Esc leaves the field and keeps what was typed; `a` brings it back, even after the board closes.
			if (matchesKey(data, "esc")) {
				const title = this.addInput.getValue();
				keptDraft = title.trim() ? { title, row: this.insertAfter } : undefined;
				this.addInput = null;
				this.status = keptDraft ? `Draft kept ${GLYPH.sep} a reopens it` : "";
				this.requestRender();
				return;
			}
			this.addInput.handleInput(data);
			return;
		}
		if (matchesKey(data, "esc")) {
			this.options.onClose?.();
			return;
		}
		// A drop asks once: the first `x` arms the row, a second drops it, and any other key keeps it.
		const armed = this.armedDrop;
		this.armedDrop = undefined;
		if (armed && !matchesKey(data, "x")) {
			this.requestRender();
			return;
		}
		if (matchesKey(data, "r")) {
			this.refreshCaptured();
			this.requestRender();
			return;
		}
		if (matchesKey(data, "a")) {
			this.beginAdd(keptDraft?.row);
			return;
		}
		const state = this.state();
		const rows = this.projectedFor(state, boardRenderKey(state.board)).projected.selectable;
		this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, Math.max(0, rows.length - 1)));
		const verb = pageVerb(data);
		if (verb === "pageUp" || verb === "pageDown") {
			this.page(verb === "pageDown" ? 1 : -1);
			return;
		}
		if (rows.length === 0) return;
		const step = { up: this.selectedIndex - 1, down: this.selectedIndex + 1, first: 0, last: rows.length - 1 };
		if (verb === "up" || verb === "down" || verb === "first" || verb === "last") {
			this.select(step[verb], rows.length);
			return;
		}
		if (verb === "next" || verb === "previous") {
			this.select(sectionJumpIndex(rows, this.selectedIndex, verb === "next" ? 1 : -1), rows.length);
			return;
		}
		const selected = rows[this.selectedIndex];
		const enter = verb === "select" || verb === "in" || data === "\n";
		if (selected?.kind === "settled" && enter) {
			this.showSettled = !this.showSettled;
			this.projectedMemo = null;
			this.followSelection = true;
			this.requestRender();
			return;
		}
		if (selected?.kind === "artifact" && this.options.onOpenArtifact && enter) {
			this.options.onClose?.();
			this.options.onOpenArtifact(selected.artifact.path);
			return;
		}
		if (
			matchesKey(data, "x") &&
			(selected?.kind === "user" ||
				(selected?.kind === "current" && this.options.onEditBoard && taskIsLive(selected.task)))
		) {
			if (!isSameSelection(armed, selected)) this.armedDrop = selected;
			else if (selected.kind === "user") this.mutateUserTask("dropped", selected.task.id, this.options.onDropUserTask);
			else
				this.editBoard(
					{ op: "drop", id: selected.task.id, reason: "dropped by the operator" },
					`Dropped ${selected.task.id}.`,
				);
			this.requestRender();
			return;
		}
		if (selected?.kind === "current" && this.options.onEditBoard) {
			const { task } = selected;
			const by = data === "K" || matchesKey(data, "shift+k") ? -1 : data === "J" || matchesKey(data, "shift+j") ? 1 : 0;
			if (matchesKey(data, "i")) this.beginAdd(selected);
			else if (by !== 0) {
				if (this.editBoard({ op: "move", id: task.id, by }, `Moved ${task.id}.`))
					this.select(this.selectedIndex + by, rows.length);
			}
			return;
		}
		if (selected?.kind !== "user") return;
		if (matchesKey(data, "h")) this.mutateUserTask("handed", selected.task.id, this.options.onHandUserTask);
		else if (matchesKey(data, "d")) this.mutateUserTask("done", selected.task.id, this.options.onDoneUserTask);
	}

	invalidate(): void {
		this.renderMemo = null;
		this.projectedMemo = null;
		this.baseSectionsMemo = null;
		this.addInput?.invalidate();
	}

	footerHint(): string {
		if (this.addInput) return buildHint([{ key: "Enter", verb: "add" }], "back, keeps draft");
		// Reuse the rows already projected by render() on this frame; only project on demand if render() has not run yet.
		const rows =
			this.projectedMemo?.projected.selectable ??
			(() => {
				const state = this.state();
				return this.projectedFor(state, boardRenderKey(state.board)).projected.selectable;
			})();
		// Only the keys the selected row answers: Enter opens an artifact, and h, d and x act on operator tasks.
		const selected = rows[this.selectedIndex];
		if ((selected?.kind === "user" || selected?.kind === "current") && isSameSelection(this.armedDrop, selected))
			return buildHint(confirmOnceRail("x", "remove", selected.task.title));
		const current = selected?.kind === "current" && this.options.onEditBoard ? selected.task : null;
		return buildHint([
			{ key: GLYPH.upDown, verb: "select" },
			...(this.windowRows > 0 ? [{ key: "PgUp/PgDn", verb: "page" }] : []),
			{ key: "Tab", verb: "section" },
			...(selected?.kind === "artifact" && this.options.onOpenArtifact ? [{ key: "Enter", verb: "view" }] : []),
			...(selected?.kind === "settled"
				? [{ key: "Enter", verb: this.showSettled ? "hide settled" : "show settled" }]
				: []),
			{ key: "a", verb: keptDraft ? "resume draft" : "add" },
			...(current ? [{ key: "i", verb: "insert step" }] : []),
			...(current?.status === "pending" ? [{ key: "J/K", verb: "reorder" }] : []),
			...(current && taskIsLive(current) ? [{ key: "x", verb: "drop" }] : []),
			...(selected?.kind === "user" && (selected.task.status === "open" || selected.task.status === "handed")
				? [{ key: "h", verb: "hand" }]
				: []),
			...(selected?.kind === "user" && !userTaskIsSettled(selected.task)
				? [
						{ key: "d", verb: "done" },
						{ key: "x", verb: "remove" },
					]
				: []),
			{ key: "r", verb: "refresh" },
		]);
	}

	/** The inbox changed under the open overlay: reread it, keep the selected row where it still exists, and repaint. */
	reloadUserTasks(): void {
		const beforeState = this.state();
		const before = this.projectedFor(beforeState, boardRenderKey(beforeState.board)).projected.selectable[
			this.selectedIndex
		];
		try {
			this.userTasks = this.options.getUserTasks?.() ?? [];
		} catch (error) {
			this.status = error instanceof Error ? error.message : String(error);
		}
		this.capturedEpoch += 1;
		this.projectedMemo = null;
		const afterState = this.state();
		const rows = this.projectedFor(afterState, boardRenderKey(afterState.board)).projected.selectable;
		const kept = before ? rows.findIndex((row) => isSameSelection(before, row)) : -1;
		this.selectedIndex = kept >= 0 ? kept : Math.max(0, Math.min(this.selectedIndex, rows.length - 1));
		const armed = this.armedDrop;
		if (armed && !rows.some((row) => isSameSelection(armed, row))) this.armedDrop = undefined;
		this.followSelection = true;
		this.requestRender();
	}

	private state(): CompositeTasksOverlayState {
		return {
			board: this.readBoard(),
			history: this.history,
			artifacts: this.artifacts,
			userTasks: this.userTasks,
			selectedIndex: this.selectedIndex,
			showSettled: this.showSettled,
			...(this.options.workspace ? { workspace: this.options.workspace } : {}),
		};
	}

	/** Move the selection; the next render brings its row, with what belongs to it, into the window. */
	private select(index: number, rowCount: number): void {
		this.selectedIndex = Math.max(0, Math.min(index, rowCount - 1));
		this.followSelection = true;
		this.requestRender();
	}

	private page(direction: 1 | -1): void {
		if (!this.layout || this.windowRows <= 0) return;
		const step = Math.max(1, this.windowRows - 1);
		this.offset = Math.max(0, Math.min(this.offset + direction * step, this.layout.lines.length - this.windowRows));
		this.selectedIndex = selectionAfterPage(
			this.layout.spans,
			this.selectedIndex,
			this.offset,
			this.windowRows,
			direction,
		);
		this.requestRender();
	}

	private readBoard(): TaskBoardSnapshot | null {
		try {
			return this.getBoard();
		} catch (error) {
			this.status = error instanceof Error ? error.message : String(error);
			return null;
		}
	}

	private refreshCaptured(): void {
		const errors: string[] = [];
		try {
			const snapshot = this.options.getSessionSnapshot?.();
			this.history = snapshot?.history ?? [];
			this.artifacts = snapshot?.artifacts ?? [];
		} catch (error) {
			errors.push(error instanceof Error ? error.message : String(error));
		}
		try {
			this.userTasks = this.options.getUserTasks?.() ?? [];
		} catch (error) {
			errors.push(error instanceof Error ? error.message : String(error));
		}
		this.status = errors.join("; ");
		this.capturedEpoch += 1;
		this.projectedMemo = null;
	}

	private refreshUserTasks(): void {
		if (this.options.getUserTasks) {
			this.userTasks = this.options.getUserTasks();
			this.capturedEpoch += 1;
			this.projectedMemo = null;
		}
	}

	/** Apply the operator's edit to the live board; the status line says it landed and that the agent hears of it. */
	private editBoard(mutation: TaskBoardMutation, landed: string): boolean {
		const result = this.options.onEditBoard?.(mutation);
		this.status =
			result === undefined ? "Board edits are unavailable." : result.ok ? `${landed} The agent is told.` : result.message;
		this.projectedMemo = null;
		this.requestRender();
		return result?.ok === true;
	}

	private beginAdd(row?: CurrentRow): void {
		if (!row && !this.options.onAddUserTask) {
			this.status = "Operator task actions are unavailable.";
			this.requestRender();
			return;
		}
		this.insertAfter = row;
		const input = new Input();
		if (keptDraft && (row ? isSameSelection(keptDraft.row, row) : !keptDraft.row)) input.setValue(keptDraft.title);
		input.onSubmit = (value) => {
			const title = value.trim();
			if (title.length === 0) {
				this.status = "Enter a task title.";
				this.requestRender();
				return;
			}
			try {
				if (row) {
					if (this.readBoard()?.boardId !== row.boardId) throw new Error("Board replaced; select the row again.");
					if (!this.editBoard({ op: "add", tasks: [title], after: row.task.id, origin: "user" }, "Step added.")) return;
				} else {
					this.options.onAddUserTask?.(title);
					this.refreshUserTasks();
					this.status = "Operator task added.";
				}
				this.addInput = null;
				keptDraft = undefined;
			} catch (error) {
				this.status = error instanceof Error ? error.message : String(error);
			}
			this.requestRender();
		};
		this.addInput = input;
		this.status = "";
		this.requestRender();
	}

	private mutateUserTask(
		status: "handed" | "done" | "dropped",
		id: string,
		mutation: ((id: string) => void) | undefined,
	): void {
		if (!mutation) {
			this.status = "Operator task actions are unavailable.";
			this.requestRender();
			return;
		}
		try {
			mutation(id);
			this.refreshUserTasks();
			const linked = status === "handed" ? undefined : this.readBoard()?.tasks.find((task) => task.userTaskId === id);
			const stillOpen = linked !== undefined && operatorOverride(linked, userTasksMap(this.userTasks)) !== null;
			this.status = `Operator task ${id} ${status}.${stillOpen ? ` ${linked.id} stays open on the agent's board, so steer the turn if it should stop.` : ""}`;
		} catch (error) {
			this.status = error instanceof Error ? error.message : String(error);
		}
		this.requestRender();
	}

	private requestRender(): void {
		this.options.requestRender?.();
	}
}

/** Mount the `/tasks` overlay backed by the live task-board snapshot. */
export function openTasksOverlay(
	tui: TUI,
	getBoard: () => TaskBoardSnapshot | null,
	options: OpenTasksOverlayOptions = {},
): OverlayHandle {
	const body = new TasksOverlayBody(getBoard, options);
	const handle = showPancodeOverlayFrame(tui, body, {
		markerId: "tasks",
		title: () => "Tasks",
		footerHint: () => body.footerHint(),
		canvas: true,
	});
	// The board mutates mid-turn as the agent works; a coarse ticker keeps the
	// open overlay live without wiring a dedicated event channel.
	const timer = setInterval(() => tui.requestRender(), REFRESH_MS);
	timer.unref?.();
	const unsubscribe = options.subscribeUserTasks?.(() => body.reloadUserTasks());
	return {
		...handle,
		hide(): void {
			clearInterval(timer);
			unsubscribe?.();
			handle.hide();
		},
	};
}
