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
import { buildHint, cutRowWithEllipsis, fitRow, selectionMark, showPancodeOverlayFrame } from "./overlay-frame.js";
import { confirmOnceRail } from "./overlays/confirm-once.js";
import type { PancodeToken } from "./theme/index.js";
import { fitUnits, GLYPH, onRaisedTheme, pancodeTheme, positionRow, sectionRule } from "./theme/index.js";
import { skinEpoch } from "./theme/tokens.js";
import { roomyWorkPage, WORK_CARD_GAP, workPageDeck, workPageTop } from "./work-page.js";

/**
 * The `/tasks` overlay: one reopenable board for current agent work, prior
 * terminal work, workspace artifacts, and project-scoped operator tasks.
 * Expensive session/disk folds are captured once on open and only refreshed
 * explicitly; the one-second repaint reads only the cheap current-board getter.
 */

const DEFAULT_CONTENT_WIDTH = 84;
const REFRESH_MS = 1000;

const TASKS_OVERLAY_WIDTH = DEFAULT_CONTENT_WIDTH + 4;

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

/** Only an operator's task says whose it is; on the agent's own board every other row would repeat `agent`. */
function taskOriginLabel(task: TaskBoardTask): string | null {
	return task.origin === "user" ? `operator ${task.userTaskId ?? "step"}` : null;
}

/**
 * Current work first, then what stands in its way and what is next, then what
 * settled, with a claim the record does not back above one it does. Ids keep the
 * plan's order, so a row can still be placed in it.
 */
function taskReadingRank(task: TaskBoardTask): number {
	if (task.status === "active") return 0;
	if (task.status === "blocked") return 1;
	if (task.status === "pending") return 2;
	if (task.status === "cancelled") return 6;
	const standing = taskCompletionStanding(task);
	return standing === "unverified" ? 3 : standing === "claim only" ? 4 : 5;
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

/** A done task's standing in the words a person reads: whether a check PanCode saw backs it, not the record's term. */
const STANDING_WORDS: Readonly<Record<ReturnType<typeof taskCompletionStanding> & string, string>> = {
	checked: "checked",
	"claim only": "not checked",
	unverified: "unverified",
};

/** The words after a task's title: its state, what the record says of a done one, and whose it is. */
function taskStateClause(task: TaskBoardTask): string {
	const standing = taskCompletionStanding(task);
	const contradicted = standing === "unverified" && observedTaskChecks(task).failed.length > 0;
	return [
		standing === "unverified" ? "claimed done" : STATUS_PRESENTATION[task.status].label,
		contradicted ? "check failed" : standing === null ? null : STANDING_WORDS[standing],
		taskOriginLabel(task),
		taskRunsSummary(task),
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

function taskTitle(text: string, selected: boolean, settled = false): string {
	if (selected) return pancodeTheme().style("selectedOption", text, { bold: true, bg: "selectionBackground" });
	return settled ? dim(text) : muted(text);
}

/** A page wraps the whole entry; the compact list keeps its single-row reading order. */
function entryRows(prefix: string, value: string, width: number, page: boolean): string[] {
	const row = `${prefix}${value}`;
	if (!page) return [fitRow(row, width)];
	if (!row.includes("\n") && visibleWidth(row) <= width) return [row];
	return visibleWidth(prefix) < width ? wrapTaskProse(prefix, value, width) : wrapTextWithAnsi(row, width);
}

function taskRows(task: TaskBoardTask, width: number, selected: boolean, page: boolean): string[] {
	const presentation = taskPresentation(task);
	const glyph = pancodeTheme().fg(presentation.token, presentation.glyph);
	const lead = `${selectionMark(selected)} ${glyph} ${dim(task.id.padEnd(4))} `;
	const clause = ` ${GLYPH.sep} ${taskStateClause(task)}`;
	const room = Math.max(TASK_TITLE_FLOOR, width - visibleWidth(lead) - visibleWidth(clause));
	const title = page ? task.title : truncateToWidth(task.title, room, GLYPH.ellipsis, false);
	const value = taskTitle(title, selected, task.status === "completed" || task.status === "cancelled");
	return entryRows(lead, `${value}${dim(clause)}`, width, page);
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
	return facts.flatMap((fact) => wrapTaskProse(`       ${dim("check")} `, fact, width));
}

/**
 * The rows under a task. `full` is the evidence a reader trusts the row by: passed checks, the agent's own words, why
 * it was dropped. Without it only what stands in the way stays, because state is never tier-gated: a failed check, a
 * claim no check backs, and the reason a task is blocked.
 */
function taskReceiptRows(task: TaskBoardTask, width: number, full = true, showPassedChecks = full): string[] {
	const theme = pancodeTheme();
	if (task.status === "completed") {
		const rows = observedCheckRows(task, width, showPassedChecks);
		const unverified = unverifiedTaskChecks(task);
		// A failed check already reads on its own observed row with its time.
		if (unverified && unverified.noRecordedPass.length > 0) {
			const owed = unverified.noRecordedPass.map((check) => `${check} has no recorded pass`).join("; ");
			rows.push(...wrapTaskProse(`       ${theme.fg("warning", "unverified")} `, theme.fg("warning", owed), width));
		}
		if (!full) return rows;
		if (!unverified && rows.length === 0)
			rows.push(...wrapTaskProse(`       ${dim("check")} `, dim("none on record"), width));
		// The completion claim already carries any run id it mentions, so no derived
		// `evidence:<runId>` suffix is appended; it would repeat that id on one line.
		if (task.evidence) rows.push(...wrapTaskProse(`       ${dim("agent said")} `, muted(task.evidence), width));
		return rows;
	}
	if (task.status === "blocked" && task.reason) {
		return [
			...wrapTaskProse(`       ${dim("blocked")} `, theme.fg("warning", task.reason), width),
			...observedCheckRows(task, width, showPassedChecks),
		];
	}
	if (task.status === "cancelled" && task.reason && full) {
		return wrapTaskProse(`       ${dim("dropped")} `, muted(task.reason), width);
	}
	return [];
}

/** An operator's call on a linked task that the agent's row has not caught up with: done or dropped while the row is still open. */
function operatorOverride(task: TaskBoardTask, userTasks: ReadonlyArray<UserTask>): UserTask | null {
	if (task.status !== "active" && task.status !== "pending" && task.status !== "blocked") return null;
	const linked = userTasks.find((item) => item.id === task.userTaskId);
	return linked?.status === "done" || linked?.status === "dropped" ? linked : null;
}

function overrideRows(task: TaskBoardTask, userTasks: ReadonlyArray<UserTask>, width: number): string[] {
	const override = operatorOverride(task, userTasks);
	if (override === null) return [];
	const words = `you marked ${override.id} ${override.status === "done" ? "done" : "dropped"}; this row is the agent's and stays open until it acts`;
	return wrapTaskProse(
		`       ${pancodeTheme().fg("warning", "overridden")} `,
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

function formatTasksOverlayBodyLines(
	board: TaskBoardSnapshot | null,
	width: number,
	selectedTaskId: string | null,
	userTasks: ReadonlyArray<UserTask>,
	page: boolean,
): TasksOverlayLayout {
	const theme = pancodeTheme();
	if (!board || board.tasks.length === 0) {
		return { lines: [], spans: [] };
	}
	const policy = tierPolicy();
	const counts = taskBoardCounts(board);
	const standingCount = (standing: ReturnType<typeof taskCompletionStanding>): number =>
		board.tasks.filter((task) => taskCompletionStanding(task) === standing).length;
	const unverifiedCount = standingCount("unverified");
	const checkedCount = standingCount("checked");
	const claimCount = standingCount("claim only");
	const chips = [
		theme.fg(
			counts.open > 0 || unverifiedCount > 0 ? "menuDescription" : "success",
			`${counts.completed}/${counts.total} done`,
		),
		unverifiedCount > 0 ? theme.fg("warning", `${unverifiedCount} unverified`) : null,
		counts.active > 0 ? theme.fg("activity", `${counts.active} active`) : null,
		counts.blocked > 0 ? theme.fg("warning", `${counts.blocked} blocked`) : null,
		counts.cancelled > 0 ? dim(`${counts.cancelled} dropped`) : null,
		policy.provenance && checkedCount > 0 ? theme.fg("success", `${checkedCount} checked`) : null,
		policy.provenance && claimCount > 0 ? dim(`${claimCount} ${STANDING_WORDS["claim only"]}`) : null,
	].filter((chip): chip is string => chip !== null);
	const sep = dim(` ${GLYPH.sep} `);
	const chipsText = chips.join(sep);
	// Compact omits the board title and keeps counts inline; standard and detailed include the board title.
	const headerSummary = policy.evidence ? `${theme.fg("sectionHeading", board.title)}${sep}${chipsText}` : chipsText;
	const inlineHeading = page
		? headerSummary
		: `${theme.style("sectionHeading", "Agent board", { bold: true })}${sep}${headerSummary}`;
	// A tight width gives the title and counts their own rows, because a cut would hide the blocked one.
	const lines: string[] =
		visibleWidth(inlineHeading) <= width
			? [fitRow(inlineHeading, width)]
			: [
					...(page ? [] : [sectionHeading("Agent board", width)]),
					...(visibleWidth(headerSummary) + SECTION_GUTTER.length <= width
						? [fitRow(`${SECTION_GUTTER}${headerSummary}`, width)]
						: wrapTextWithAnsi(
								policy.evidence ? `${theme.fg("sectionHeading", board.title)}\n${chipsText}` : chipsText,
								Math.max(1, width - SECTION_GUTTER.length),
							).map((line) => fitRow(`${SECTION_GUTTER}${line}`, width))),
				];
	// The in-flight run ids render once, right under the title: full ids
	// in muted, fitted so overflow drops whole ids behind a dim ellipsis.
	const activeRuns = board.activeRunIds.map((runId) => runId.trim()).filter((runId) => runId.length > 0);
	if (activeRuns.length > 0) {
		lines.push(fitUnits(theme, `${dim("in flight")} `, activeRuns.map(muted), width));
	}
	const spans: TasksRowSpan[] = [];
	const scope = receiptScope();
	for (const task of tasksInReadingOrder(board.tasks)) {
		const line = lines.length;
		const isSelected = selectedTaskId === task.id;
		lines.push(...taskRows(task, width, isSelected, page));
		lines.push(
			...overrideRows(task, userTasks, width),
			...taskReceiptRows(task, width, scope === "all" || (scope === "selected" && isSelected), policy.evidence),
		);
		// The first task carries the board's title, counts and proof above it.
		spans.push({ line, start: spans.length === 0 ? 0 : line, end: lines.length });
	}
	return { lines, spans };
}

type TasksOverlaySelection =
	| { kind: "current"; boardId: string; task: TaskBoardTask }
	| { kind: "history"; board: SessionTaskHistoryBoard; task: TaskBoardTask }
	| { kind: "artifact"; artifact: SessionArtifact }
	| { kind: "user"; task: UserTask };

export interface CompositeTasksOverlayState {
	board: TaskBoardSnapshot | null;
	history: ReadonlyArray<SessionTaskHistoryBoard>;
	artifacts: ReadonlyArray<SessionArtifact>;
	userTasks: ReadonlyArray<UserTask>;
	selectedIndex?: number;
	workspace?: string;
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

function selectableRows(state: CompositeTasksOverlayState): TasksOverlaySelection[] {
	return [
		...tasksInReadingOrder(state.board?.tasks ?? []).map((task) => ({
			kind: "current" as const,
			boardId: state.board?.boardId ?? "",
			task,
		})),
		// Current work first, the agent's and then the operator's own, then what earlier boards and runs left.
		...state.userTasks.map((task) => ({ kind: "user" as const, task })),
		...terminalHistoryRows(state.board, state.history).map(({ board, task }) => ({
			kind: "history" as const,
			board,
			task,
		})),
		...state.artifacts.map((artifact) => ({ kind: "artifact" as const, artifact })),
	];
}

/**
 * A section is a bold heading, its rows under a two-cell gutter that matches
 * the selection mark, and a blank row before the next heading. An empty section
 * says so in its own row rather than vanishing, so the operator sees what the
 * surface covers before anything is in it.
 */
const SECTION_GUTTER = "  ";

function sectionHeading(label: string, width: number, summary?: string): string {
	const head = pancodeTheme().style("sectionHeading", label, { bold: true });
	return fitRow(summary ? `${head}${dim(` ${GLYPH.sep} ${summary}`)}` : head, width);
}

function userTasksSummary(tasks: ReadonlyArray<UserTask>): string {
	let open = 0;
	let active = 0;
	let blocked = 0;
	let done = 0;
	let dropped = 0;
	for (const task of tasks) {
		if (task.status === "open") open += 1;
		else if (task.status === "handed" || task.status === "picked") active += 1;
		else if (task.status === "blocked") blocked += 1;
		else if (task.status === "done") done += 1;
		else if (task.status === "dropped") dropped += 1;
	}
	return [
		open > 0 ? `${open} open` : null,
		active > 0 ? `${active} active` : null,
		blocked > 0 ? `${blocked} blocked` : null,
		done > 0 ? `${done} done` : null,
		dropped > 0 ? `${dropped} dropped` : null,
	]
		.filter((part): part is string => part !== null)
		.join(` ${GLYPH.sep} `);
}

/** A section with nothing in it: its name, what is missing, then what fills it; a narrow row keeps the remedy. */
function collapsedSection({ label, missing, remedy }: TaskSectionInfo, width: number): string {
	const head = pancodeTheme().style("sectionHeading", label, { bold: true });
	const full = `${head}${dim(` ${GLYPH.sep} ${missing} ${GLYPH.sep} ${remedy}`)}`;
	return fitRow(visibleWidth(full) <= width ? full : `${head}${dim(` ${GLYPH.sep} ${remedy}`)}`, width);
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
	return left.kind === "user" && right.kind === "user" && left.task.id === right.task.id;
}

function displayArtifactPath(path: string, workspace: string): string {
	const root = resolve(workspace);
	const target = isAbsolute(path) ? resolve(path) : resolve(root, path);
	const display = relative(root, target);
	return display.length > 0 ? display : ".";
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
} satisfies Record<TasksOverlaySelection["kind"], TaskSectionInfo>;

interface TaskSection extends TasksOverlayLayout {
	info: TaskSectionInfo;
	summary?: string;
}

function emptyTaskDeck(sections: readonly TaskSection[], width: number): string[] {
	const theme = pancodeTheme();
	const ink = onRaisedTheme(theme);
	const room = width - (sections.length - 1) * WORK_CARD_GAP;
	return workPageDeck(
		theme,
		sections.map(({ info }, index) => {
			const cells = Math.floor((room * (index + 1)) / sections.length) - Math.floor((room * index) / sections.length);
			return {
				title: info.label,
				width: cells,
				lines: [
					ink.style("fieldValue", info.missing, { bold: true }),
					...wrapTextWithAnsi(ink.fg(info === TASK_SECTIONS.user ? "commandHint" : "annotation", info.remedy), cells - 4),
				],
			};
		}),
	);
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
		else lines.push(...stubs.map((section) => collapsedSection(section.info, width)));
	}
	const last = spans.at(-1);
	if (last) last.end = lines.length;
	return { lines, spans };
}

function formatTaskSections(
	state: CompositeTasksOverlayState,
	selected: TasksOverlaySelection | undefined,
	width: number,
	page: boolean,
): TaskSection[] {
	const theme = pancodeTheme();
	const currentSelected = selected?.kind === "current" ? selected.task.id : null;
	const current = formatTasksOverlayBodyLines(state.board, width, currentSelected, state.userTasks, page);
	const sections: TaskSection[] = [{ info: TASK_SECTIONS.current, ...current }];
	const openSection = (info: TaskSectionInfo, summary?: string): TaskSection => {
		const section: TaskSection = {
			info,
			...(summary ? { summary } : {}),
			lines: summary && !page ? [sectionHeading(info.label, width, summary)] : [],
			spans: [],
		};
		sections.push(section);
		return section;
	};
	const pushRow = (section: TaskSection, rowLines: ReadonlyArray<string>, headingRows = 0): void => {
		const start = section.lines.length;
		section.lines.push(...rowLines);
		section.spans.push({ line: start + headingRows, start: section.spans.length ? start : 0, end: section.lines.length });
	};

	const policy = tierPolicy();
	const user = openSection(TASK_SECTIONS.user, userTasksSummary(state.userTasks));
	const scope = receiptScope();
	for (const task of state.userTasks) {
		const rowSelection: TasksOverlaySelection = { kind: "user", task };
		const presentation = USER_TASK_PRESENTATION[task.status];
		const isSelected = isSameSelection(selected, rowSelection);
		pushRow(user, [
			...entryRows(
				`${selectionMark(isSelected)} ${theme.fg(presentation.token, presentation.glyph)} ${dim(task.id.padEnd(4))} `,
				`${taskTitle(task.title, isSelected)} ${dim(`${GLYPH.sep} ${task.status}`)}`,
				width,
				page,
			),
			...(task.status === "blocked" && task.blockedReason
				? wrapTaskProse(`       ${dim("blocked")} `, theme.fg("warning", task.blockedReason), width)
				: []),
			...(task.note && (scope === "all" || (scope === "selected" && isSelected))
				? wrapTaskProse(`       ${dim("note")} `, muted(task.note), width)
				: []),
		]);
	}

	const historyRows = terminalHistoryRows(state.board, state.history);
	const boardCount = new Set(historyRows.map((row) => row.board.boardId)).size;
	const history = openSection(TASK_SECTIONS.history, `${boardCount} settled ${boardCount === 1 ? "board" : "boards"}`);
	// Each earlier board's tasks sit under that board's title once, rather than repeating it on every row.
	let lastBoard: SessionTaskHistoryBoard | null = null;
	for (const row of historyRows) {
		const rowSelection: TasksOverlaySelection = { kind: "history", board: row.board, task: row.task };
		const presentation = taskPresentation(row.task);
		const isSelected = isSameSelection(selected, rowSelection);
		const boardTitle =
			row.board === lastBoard ? [] : entryRows(SECTION_GUTTER, theme.fg("sectionHeading", row.board.title), width, page);
		lastBoard = row.board;
		pushRow(
			history,
			[
				...boardTitle,
				...entryRows(
					`${selectionMark(isSelected)} ${theme.fg(presentation.token, presentation.glyph)} ${dim(row.task.id.padEnd(4))} `,
					`${taskTitle(row.task.title, isSelected)} ${dim(`${GLYPH.sep} ${taskStateClause(row.task)}`)}`,
					width,
					page,
				),
				...taskReceiptRows(row.task, width, scope === "all" || (scope === "selected" && isSelected), policy.evidence),
			],
			boardTitle.length,
		);
	}

	const artifacts = openSection(TASK_SECTIONS.artifact, `${state.artifacts.length} recorded`);
	const workspace = state.workspace ?? process.cwd();
	for (const artifact of state.artifacts) {
		const rowSelection: TasksOverlaySelection = { kind: "artifact", artifact };
		const kind = artifact.artifactKind ? `:${artifact.artifactKind}` : "";
		const isSelected = isSameSelection(selected, rowSelection);
		pushRow(
			artifacts,
			entryRows(
				`${selectionMark(isSelected)} ${theme.fg("menuDescription", GLYPH.toolHeader)} `,
				`${taskTitle(displayArtifactPath(artifact.path, workspace), isSelected)} ${dim(`${GLYPH.sep} ${artifact.tool}${kind} ${GLYPH.sep} ${stampLocal(artifact.timestamp)}`)}`,
				width,
				page,
			),
		);
	}

	return sections;
}

function layoutCompositeTasksOverlay(
	state: CompositeTasksOverlayState,
	contentWidth: number,
	budget = 0,
): TasksOverlayLayout {
	const width = Math.max(1, Math.floor(contentWidth));
	const page = roomyWorkPage(width, budget);
	const rows = selectableRows(state);
	const selected = rows[Math.max(0, Math.min(state.selectedIndex ?? 0, rows.length - 1))];
	let layout: TasksOverlayLayout | undefined;
	if (page && rows.length < budget) {
		// Wrap first, including each full title, at the width between the two rails and pads.
		const sections = formatTaskSections(state, selected, width - 4, true);
		if (sections.reduce((count, section) => count + section.lines.length, 0) < budget) {
			const boxed = composeTaskSections(sections, width, "boxed");
			if (boxed.lines.length <= budget) layout = boxed;
		}
	}
	// If the cards would force a scroll, reflow at the real unboxed width, spans included.
	layout ??= composeTaskSections(formatTaskSections(state, selected, width, page), width, page ? "ruled" : "compact");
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
	const kinds = [...new Set(rows.map((row) => row.kind))];
	const at = Math.max(0, kinds.indexOf(rows[selected]?.kind ?? "current"));
	const target = kinds[(at + direction + kinds.length) % kinds.length];
	const index = rows.findIndex((row) => row.kind === target);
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
		board.activeRunIds.join(","),
		board.tasks
			.map((task) => {
				const checks = task.requiredValidationEvidence
					?.map(
						(entry) =>
							`${entry.id}:${entry.status}:${entry.description}:${entry.command ?? ""}:${entry.artifactPath ?? ""}:${entry.notes ?? ""}`,
					)
					.join(",");
				return `${task.id}:${task.status}:${task.title}:${task.origin ?? ""}:${task.userTaskId ?? ""}:${task.reason ?? ""}:${task.evidence ?? ""}:${checks ?? ""}:${taskRunsSummary(task) ?? ""}`;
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

	get keyboardScope(): "edit" | "browse" {
		return this.addInput !== null ? "edit" : "browse";
	}

	get hasPendingInput(): boolean {
		return this.addInput !== null || this.armedDrop !== undefined;
	}

	undoInput(): boolean {
		if (!this.addInput) return false;
		this.addInput.applyEdit("undo");
		this.requestRender();
		return true;
	}

	render(width: number): string[] {
		const safeWidth = Math.max(1, Math.floor(width));
		const state = this.state();
		const boardKey = this.addInput === null ? boardRenderKey(state.board) : "";
		const cacheKey = (offset: number, followFlag: number): string =>
			[
				safeWidth,
				this.bodyRows,
				skinEpoch(),
				tierRevision(),
				this.capturedEpoch,
				this.selectedIndex,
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
		const layout = layoutCompositeTasksOverlay(state, safeWidth, this.bodyRows - pinned.length);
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
		const rows = selectableRows(state);
		this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, Math.max(0, rows.length - 1)));
		if (matchesKey(data, "pageUp") || matchesKey(data, "pageDown")) {
			this.page(matchesKey(data, "pageDown") ? 1 : -1);
			return;
		}
		if (rows.length === 0) return;
		if (matchesKey(data, "up") || data === "k") {
			this.select(this.selectedIndex - 1, rows.length);
			return;
		}
		if (matchesKey(data, "down") || data === "j") {
			this.select(this.selectedIndex + 1, rows.length);
			return;
		}
		if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
			this.select(sectionJumpIndex(rows, this.selectedIndex, matchesKey(data, "tab") ? 1 : -1), rows.length);
			return;
		}
		const selected = rows[this.selectedIndex];
		if (selected?.kind === "artifact" && this.options.onOpenArtifact && (matchesKey(data, "enter") || data === "\n")) {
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
		this.addInput?.invalidate();
	}

	footerHint(): string {
		if (this.addInput) return buildHint([{ key: "Enter", verb: "add" }], "back, keeps draft");
		// Only the keys the selected row answers: Enter opens an artifact, and h, d and x act on operator tasks.
		const selected = selectableRows(this.state())[this.selectedIndex];
		if ((selected?.kind === "user" || selected?.kind === "current") && isSameSelection(this.armedDrop, selected))
			return buildHint(confirmOnceRail("x", "remove", selected.task.title));
		const current = selected?.kind === "current" && this.options.onEditBoard ? selected.task : null;
		return buildHint([
			{ key: GLYPH.upDown, verb: "select" },
			...(this.windowRows > 0 ? [{ key: "PgUp/PgDn", verb: "page" }] : []),
			{ key: "Tab", verb: "section" },
			...(selected?.kind === "artifact" && this.options.onOpenArtifact ? [{ key: "Enter", verb: "view" }] : []),
			{ key: "a", verb: keptDraft ? "resume draft" : "add" },
			...(current ? [{ key: "i", verb: "insert step" }] : []),
			...(current?.status === "pending" ? [{ key: "J/K", verb: "reorder" }] : []),
			...(current && taskIsLive(current) ? [{ key: "x", verb: "drop" }] : []),
			...(selected?.kind === "user" && (selected.task.status === "open" || selected.task.status === "handed")
				? [{ key: "h", verb: "hand" }]
				: []),
			...(selected?.kind === "user" && selected.task.status !== "done" && selected.task.status !== "dropped"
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
		const before = selectableRows(this.state())[this.selectedIndex];
		try {
			this.userTasks = this.options.getUserTasks?.() ?? [];
		} catch (error) {
			this.status = error instanceof Error ? error.message : String(error);
		}
		const rows = selectableRows(this.state());
		const kept = before ? rows.findIndex((row) => isSameSelection(before, row)) : -1;
		this.selectedIndex = kept >= 0 ? kept : Math.max(0, Math.min(this.selectedIndex, rows.length - 1));
		const armed = this.armedDrop;
		if (armed && !rows.some((row) => isSameSelection(armed, row))) this.armedDrop = undefined;
		this.capturedEpoch += 1;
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
	}

	private refreshUserTasks(): void {
		if (this.options.getUserTasks) {
			this.userTasks = this.options.getUserTasks();
			this.capturedEpoch += 1;
		}
	}

	/** Apply the operator's edit to the live board; the status line says it landed and that the agent hears of it. */
	private editBoard(mutation: TaskBoardMutation, landed: string): boolean {
		const result = this.options.onEditBoard?.(mutation);
		this.status =
			result === undefined ? "Board edits are unavailable." : result.ok ? `${landed} The agent is told.` : result.message;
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
			const stillOpen = linked !== undefined && operatorOverride(linked, this.userTasks) !== null;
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
		anchor: "center",
		width: TASKS_OVERLAY_WIDTH,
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
