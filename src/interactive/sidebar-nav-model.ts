// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Layout-independent Sidebar C data model and contextual menu specifications.
 *
 * Projects goals, fleet runs, and the Settings destination into one neutral snapshot. Makes no
 * assumption about persistent rail versus on-demand drawer presentation: every surface (rail, drawer, keyboard, or menu)
 * reads the same items and dispatches the same {@link SidebarMenuAction} values.
 */
import path from "node:path";
import { GLYPH } from "../core/glyphs.js";
import type { SessionMeta } from "../domains/session/contract.js";
import type { MemberRef, Thread, ThreadLinks, ThreadRow, ThreadState } from "../domains/session/thread-contract.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import {
	completedRunFailure,
	type DispatchBoardRow,
	type DispatchBoardStatus,
	dispatchStatusPresentation,
	isTerminalStatus,
} from "./dispatch-row-model.js";
import type { SettingsSectionId } from "./overlays/settings.js";
import type { RailMark } from "./theme/glyphs.js";

/** Default cap on fleet run rows shown in a navigation rail or drawer. */
const DEFAULT_RUN_LIMIT = 8;

const SIDEBAR_INSPECT_RUN_LABEL = "Inspect run";

/** Attention-first grouping for fleet runs, matching the in-TUI Agents hub order. */
export type SidebarRunGroup = "needs-input" | "running" | "completed";

/** Goal verbs offered on a goal row's menu; each persists through the goal store after its confirmation. */
export type SidebarGoalEdit = "rename" | "settle" | "reopen" | "park" | "archive" | "restore";
/** Evidence a goal can be linked to: a fleet plan root, a local branch, or a forge PR or issue. */
export type SidebarGoalLink = "plan" | "local" | "forge";
/** Folder filter of the goal list. View-local: never a settings key, never a cwd change. */
export type SidebarGoalScope = "current" | "all";

/** The Settled and Archived groups, listed after the open threads while the rail menu shows them. */
export type SidebarGoalSectionId = "settled" | "archived";

/** Shared action union dispatched identically by keyboard paths and PanCode menus. */
export type SidebarMenuAction =
	| { kind: "inspect-run"; runId: string }
	/** Resume this exact session. */
	| { kind: "resume-thread"; sessionId: string }
	| { kind: "open-settings"; area?: SettingsSectionId }
	/** Open the goal: its current member, else its most recently active resumable member. */
	| { kind: "open-goal"; threadId: string }
	/** Expand or collapse a goal's member detail. */
	| { kind: "toggle-goal"; threadId: string }
	| { kind: "goal-filter"; scope: SidebarGoalScope }
	/** Show or hide the Settled or Archived section. */
	| { kind: "goal-section"; section: SidebarGoalSectionId }
	| { kind: "goal-edit"; member: MemberRef; edit: SidebarGoalEdit }
	/** Move this one session to another goal. */
	| { kind: "goal-move"; member: MemberRef }
	/** Start a fresh session in this goal. */
	| { kind: "goal-continue"; member: MemberRef }
	| { kind: "goal-link"; member: MemberRef; link: SidebarGoalLink }
	| { kind: "goal-unlink"; member: MemberRef; link: SidebarGoalLink };

/** One PanCode-owned menu entry attached to a run row or the app rail. */
export interface SidebarMenuItem {
	id: string;
	label: string;
	enabled: boolean;
	disabledReason?: string;
	action: SidebarMenuAction;
}

export interface SidebarRunItem {
	runId: string;
	label: string;
	group: SidebarRunGroup;
	status: DispatchBoardStatus;
	needsInput: boolean;
	live: boolean;
	mark: RailMark;
	/** `role · state`, e.g. `coder · running`. */
	subtitle: string;
	earlier: boolean;
	primaryAction: SidebarMenuAction;
	menu: ReadonlyArray<SidebarMenuItem>;
}

/** One session of an expanded goal, already sanitized to one terminal-safe line. */
export interface SidebarGoalMember {
	sessionId: string;
	label: string;
	/** Basename of the recorded workspace. */
	folder: string;
	current: boolean;
	/** Context and cost of this member only, empty when unmeasured. Windows are never summed across members. */
	usage: string;
	action: SidebarMenuAction;
	menu: readonly SidebarMenuItem[];
}

/** One goal row, render-ready. The renderer never opens a store. */
export interface SidebarGoalItem {
	row: ThreadRow;
	mark: RailMark;
	/** Sanitized title. */
	label: string;
	/** Basename of the home folder, or `no folder`. */
	folder: string;
	/** The linked local branch, which the subtitle shows in place of the state word. */
	branch: string | null;
	/** Recorded folders across members; a cross-folder goal appears once with this count. */
	folderCount: number;
	/** Goal-wide progress with a known denominator, e.g. "2/4 goal steps"; null when unknown. */
	progress: string | null;
	expanded: boolean;
	/** Present only while expanded. */
	members: readonly SidebarGoalMember[];
	primaryAction: SidebarMenuAction;
	toggleAction: SidebarMenuAction;
	menu: readonly SidebarMenuItem[];
}

export interface SidebarNavSnapshot {
	currentCwd: string;
	/** Pinned current goal, then Needs you, Active, Parked; then Settled and Archived when their section is shown. */
	goals: readonly SidebarGoalItem[];
	runs: ReadonlyArray<SidebarRunItem>;
	needsInputCount: number;
	runningCount: number;
	/** The rail menu: the folder filter, the Settled and Archived sections, then Settings. */
	appActions: ReadonlyArray<SidebarMenuItem>;
}

export interface SidebarNavSnapshotInput {
	/** Canonical current session workspace path. */
	currentCwd: string;
	/** Whether PanCode's Settings overlay can open in this session. */
	settingsAvailable: boolean;
	/** Whether the Fleet Runs board supports exact run selection by run id. */
	runSelectionAvailable: boolean;
	/** Live and recent fleet runs from the dispatch board store. */
	rows: ReadonlyArray<DispatchBoardRow>;
	currentSession?: SessionMeta | null;
	/** Optional extra run ids awaiting operator input. */
	needsInputRunIds?: ReadonlySet<string>;
	/** Projected goals, unfiltered, with each goal's header and links. */
	goals?: ReadonlyArray<{ row: ThreadRow; thread?: Thread; links?: ThreadLinks }>;
	goalScope?: SidebarGoalScope;
	expandedGoals?: ReadonlySet<string>;
	shownSections?: ReadonlySet<SidebarGoalSectionId>;
	/** Per-member context and cost, empty when unmeasured. */
	memberUsage?: (sessionId: string) => string;
	runLimit?: number;
}

const GOAL_STATE_MARK: Readonly<Record<ThreadState, RailMark>> = {
	"Needs you": "needs",
	Active: "live",
	Parked: "parked",
	Settled: "settled",
	Archived: "archived",
};

/**
 * A goal's lead mark. Another goal is Active only while work runs in it; the current goal is Active by being open
 * here, so it reads as working only on a live run or `turn` in flight, as needs you while `turn` waits on the
 * operator, and otherwise as idle. Only the current goal's caller passes `turn`.
 */
export function goalMark(row: ThreadRow, turn: "waiting" | "live" | "idle" = "idle"): RailMark {
	if (turn === "waiting" || row.state === "Needs you") return "needs";
	if (turn === "live") return "live";
	if (row.state === "Active" && row.current && row.activeRuns === 0) return "idle";
	return GOAL_STATE_MARK[row.state];
}

const MARK_WORDS: Readonly<Record<RailMark, string>> = {
	live: "working",
	needs: "needs you",
	idle: "idle",
	parked: "parked",
	settled: "settled",
	failed: "failed",
	archived: "archived",
};

/** A goal row's second line: `folder · branch`, or `folder · state` when no branch is linked. */
export function goalSubtitle(goal: SidebarGoalItem, mark: RailMark): string {
	return `${goal.folder} ${GLYPH.sep} ${goal.branch ?? MARK_WORDS[mark]}`;
}

const RUN_GROUP_ORDER: Readonly<Record<SidebarRunGroup, number>> = {
	"needs-input": 0,
	running: 1,
	completed: 2,
};

const NO_SETTINGS_REASON = "Settings is unavailable in this session";
const NO_RUN_SELECTION_REASON = "Direct run selection is unavailable on the Fleet Runs board";

/**
 * True only when a running worker is parked on an operator-owned approval/input
 * request (never a worker's quiet `waiting` model/inter-tool phase) or explicitly
 * flagged in `needsInputRunIds`.
 */
export function rowNeedsInput(
	row: Pick<DispatchBoardRow, "status" | "progress" | "runId">,
	needsInputRunIds?: ReadonlySet<string>,
): boolean {
	if (needsInputRunIds?.has(row.runId) === true) return true;
	if (row.status !== "running") return false;
	if (row.progress?.awaitingApproval !== true) return false;
	const window = row.progress.approvalWindow;
	return window === undefined || (window.decider === "operator" && window.owner === undefined);
}

function runGroup(row: DispatchBoardRow, needsInput: boolean): SidebarRunGroup {
	if (needsInput) return "needs-input";
	return isTerminalStatus(row.status) ? "completed" : "running";
}

function runDetail(row: DispatchBoardRow, needsInput: boolean): string {
	if (needsInput) return "needs input";
	if (row.status === "running") return sanitizeCallTargetText(row.currentTool ?? row.progress?.phase ?? "running");
	if (row.status === "completed") {
		const failure = completedRunFailure(row);
		return failure === null ? "done" : sanitizeCallTargetText(failure.words);
	}
	return dispatchStatusPresentation(row.status, { compact: true }).label;
}

function runMark(row: DispatchBoardRow, needsInput: boolean): RailMark {
	if (needsInput) return "needs";
	if (!isTerminalStatus(row.status)) return "live";
	return row.status === "completed" && completedRunFailure(row) === null ? "settled" : "failed";
}

const GOAL_STATE_ORDER: Readonly<Record<ThreadState, number>> = {
	"Needs you": 0,
	Active: 1,
	Parked: 2,
	Settled: 3,
	Archived: 4,
};

const LINK_WORDS: Readonly<Record<SidebarGoalLink, string>> = {
	plan: "fleet plan",
	local: "branch",
	forge: "PR or issue",
};

function menuItem(id: string, label: string, action: SidebarMenuAction, disabledReason?: string): SidebarMenuItem {
	return { id, label, enabled: disabledReason === undefined, ...(disabledReason ? { disabledReason } : {}), action };
}

function memberRefOf(row: ThreadRow, sessionId = row.sessionId): MemberRef {
	return { sessionId, threadId: row.id, revision: row.revision };
}

function goalMenu(row: ThreadRow, links: ThreadLinks | undefined, expanded: boolean): SidebarMenuItem[] {
	const member = memberRefOf(row);
	const toggleDetails = menuItem("goal-toggle-details", expanded ? "Hide details" : "Show details", {
		kind: "toggle-goal",
		threadId: row.id,
	});
	const edit = (edit: SidebarGoalEdit, label: string, blocked?: string) =>
		menuItem(`goal-${edit}`, label, { kind: "goal-edit", member, edit }, blocked);
	if (row.state === "Archived") return [toggleDetails, edit("restore", "Restore")];
	const busy =
		row.state === "Needs you"
			? "Answer the waiting request first"
			: row.activeRuns > 0
				? "Wait for the goal's live work to finish"
				: undefined;
	const items = [toggleDetails, edit("rename", `Rename${GLYPH.ellipsis}`)];
	if (row.state === "Settled") items.push(edit("reopen", "Reopen"));
	else {
		items.push(menuItem("goal-continue", "Continue in new session", { kind: "goal-continue", member }));
		if (row.state !== "Parked" && !row.current) items.push(edit("park", "Park"));
		items.push(edit("settle", `Settle${GLYPH.ellipsis}`, busy));
	}
	items.push(edit("archive", `Archive${GLYPH.ellipsis}`, busy));
	for (const link of ["plan", "local", "forge"] as const) {
		items.push(
			links?.[link]
				? menuItem(`goal-unlink-${link}`, `Unlink ${LINK_WORDS[link]}`, { kind: "goal-unlink", member, link })
				: menuItem(`goal-link-${link}`, `Link ${LINK_WORDS[link]}${GLYPH.ellipsis}`, { kind: "goal-link", member, link }),
		);
	}
	return items;
}

function goalMembers(row: ThreadRow, currentId: string | null, usage?: (id: string) => string): SidebarGoalMember[] {
	return row.members.map((meta) => {
		const action: SidebarMenuAction = { kind: "resume-thread", sessionId: meta.id };
		const current = meta.id === currentId;
		return {
			sessionId: meta.id,
			label:
				sanitizeCallTargetText(meta.name ?? "") ||
				sanitizeCallTargetText(meta.firstMessagePreview ?? "") ||
				meta.id.slice(0, 8),
			folder: sanitizeCallTargetText(meta.cwd ? path.basename(meta.cwd) : "") || "no folder",
			current,
			usage: usage?.(meta.id) ?? "",
			action,
			menu: [
				menuItem("resume", "Resume", action, current ? "This session is already open" : undefined),
				menuItem("goal-move", `Move to another goal${GLYPH.ellipsis}`, {
					kind: "goal-move",
					member: memberRefOf(row, meta.id),
				}),
			],
		};
	});
}

const GOAL_SECTION_ORDER: Readonly<Record<SidebarGoalSectionId, number>> = {
	settled: 1,
	archived: 2,
};

/** Every open thread is listed, implicit ones included; only Settled and Archived collapse (maintainer, 2026-12-09). */
function goalSectionOf(row: ThreadRow): SidebarGoalSectionId | undefined {
	if (row.state === "Settled") return "settled";
	if (row.state === "Archived") return "archived";
	return undefined;
}

function buildGoals(input: SidebarNavSnapshotInput): { goals: SidebarGoalItem[]; railMenu: SidebarMenuItem[] } {
	const scope = input.goalScope ?? "current";
	const currentId = input.currentSession?.id ?? null;
	const visible = (input.goals ?? []).filter(
		({ row }) => scope === "all" || row.current || row.folders.includes(input.currentCwd),
	);
	const shown = input.shownSections ?? new Set<SidebarGoalSectionId>();
	const counts: Record<SidebarGoalSectionId, number> = { settled: 0, archived: 0 };
	const classified: Array<{
		row: ThreadRow;
		links: ThreadLinks | undefined;
		section: SidebarGoalSectionId | undefined;
	}> = [];
	for (const entry of visible) {
		const section = goalSectionOf(entry.row);
		if (section !== undefined) {
			counts[section] += 1;
			if (!entry.row.current && !shown.has(section)) continue;
		}
		classified.push({ row: entry.row, links: entry.links ?? entry.thread?.links, section });
	}
	const goals = classified
		.sort(
			(a, b) =>
				Number(b.row.current) - Number(a.row.current) ||
				(a.section ? GOAL_SECTION_ORDER[a.section] : 0) - (b.section ? GOAL_SECTION_ORDER[b.section] : 0) ||
				GOAL_STATE_ORDER[a.row.state] - GOAL_STATE_ORDER[b.row.state],
		)
		.map(({ row, links }): SidebarGoalItem => {
			const expanded = input.expandedGoals?.has(row.id) === true;
			return {
				row,
				mark: goalMark(row),
				label: sanitizeCallTargetText(row.title) || "Untitled goal",
				folder: sanitizeCallTargetText(row.folders[0] ? path.basename(row.folders[0]) : "") || "no folder",
				branch: sanitizeCallTargetText(links?.local?.branch ?? "") || null,
				folderCount: row.folders.length,
				progress: row.steps && row.steps.total > 0 ? `${row.steps.done}/${row.steps.total} goal steps` : null,
				expanded,
				members: expanded ? goalMembers(row, currentId, input.memberUsage) : [],
				primaryAction: { kind: "open-goal", threadId: row.id },
				toggleAction: { kind: "toggle-goal", threadId: row.id },
				menu: goalMenu(row, links, expanded),
			};
		});
	const folder = `${sanitizeCallTargetText(path.basename(input.currentCwd) || input.currentCwd)}/`;
	const railMenu = [
		scope === "all"
			? menuItem("goal-filter", `Show only ${folder}`, { kind: "goal-filter", scope: "current" })
			: menuItem("goal-filter", "Show all folders", { kind: "goal-filter", scope: "all" }),
	];
	for (const section of ["settled", "archived"] as const) {
		if (counts[section] === 0) continue;
		const verb = shown.has(section) ? "Hide" : "Show";
		railMenu.push(
			menuItem(`goal-section-${section}`, `${verb} ${section} (${counts[section]})`, { kind: "goal-section", section }),
		);
	}
	return { goals, railMenu };
}

/** Build a pure, layout-independent Projects/Fleet/Settings snapshot for Sidebar C surfaces. */
export function buildSidebarNavSnapshot(input: SidebarNavSnapshotInput): SidebarNavSnapshot {
	const runLimit = Math.max(0, Math.floor(input.runLimit ?? DEFAULT_RUN_LIMIT));
	let needsInputCount = 0;
	let runningCount = 0;
	const classifiedRuns = input.rows.map((row, index) => {
		const needsInput = rowNeedsInput(row, input.needsInputRunIds);
		const group = runGroup(row, needsInput);
		if (group === "needs-input") needsInputCount += 1;
		else if (group === "running") runningCount += 1;
		const inspectAction: SidebarMenuAction = { kind: "inspect-run", runId: row.runId };
		const item: SidebarRunItem = {
			runId: row.runId,
			label:
				sanitizeCallTargetText(row.plan?.name ?? row.taskSummary ?? row.phase?.stepId ?? "") ||
				sanitizeCallTargetText(row.agentId) ||
				"Untitled task",
			group,
			status: row.status,
			needsInput,
			live: !isTerminalStatus(row.status),
			mark: runMark(row, needsInput),
			subtitle: `${sanitizeCallTargetText(row.agentId) || "worker"} ${GLYPH.sep} ${runDetail(row, needsInput)}`,
			earlier: row.earlier === true,
			primaryAction: inspectAction,
			menu: [
				{
					id: "inspect-run",
					label: SIDEBAR_INSPECT_RUN_LABEL,
					enabled: input.runSelectionAvailable,
					...(input.runSelectionAvailable ? {} : { disabledReason: NO_RUN_SELECTION_REASON }),
					action: inspectAction,
				},
			],
		};
		return { item, index };
	});

	classifiedRuns.sort((a, b) => RUN_GROUP_ORDER[a.item.group] - RUN_GROUP_ORDER[b.item.group] || a.index - b.index);
	const effectiveLimit = runLimit === 0 ? 0 : Math.max(runLimit, needsInputCount + runningCount);
	const runs = classifiedRuns.slice(0, effectiveLimit).map(({ item }) => item);
	const { goals, railMenu } = buildGoals(input);
	return {
		currentCwd: input.currentCwd,
		goals,
		runs,
		needsInputCount,
		runningCount,
		appActions: [
			...railMenu,
			menuItem(
				"open-settings",
				`Settings${GLYPH.ellipsis}`,
				{ kind: "open-settings" },
				input.settingsAvailable ? undefined : NO_SETTINGS_REASON,
			),
		],
	};
}
