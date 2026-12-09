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
import type {
	MemberRef,
	RailSprite,
	Thread,
	ThreadLinks,
	ThreadRow,
	ThreadState,
} from "../domains/session/thread-contract.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import {
	completedRunFailure,
	type DispatchBoardRow,
	type DispatchBoardStatus,
	dispatchStatusPresentation,
	isTerminalStatus,
} from "./dispatch-row-model.js";
import type { SettingsSectionId } from "./overlays/settings.js";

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

/** Collapsible sections below the primary goal list. */
export type SidebarGoalSectionId = "sessions" | "settled" | "archived";

/** Shared action union dispatched identically by keyboard paths and PanCode menus. */
export type SidebarMenuAction =
	| { kind: "inspect-run"; runId: string }
	/** Resume this exact session. */
	| { kind: "resume-thread"; sessionId: string }
	| { kind: "browse-files" }
	| { kind: "open-settings"; area?: SettingsSectionId }
	/** Open the goal: its current member, else its most recently active resumable member. */
	| { kind: "open-goal"; threadId: string }
	/** Expand or collapse a goal's member detail. */
	| { kind: "toggle-goal"; threadId: string }
	| { kind: "goal-filter"; scope: SidebarGoalScope }
	/** Show or hide the Sessions, Settled, or Archived section. */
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
	detail: string;
	steps?: { done: number; total: number };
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
	sprite: RailSprite;
	/** Sanitized title. */
	label: string;
	/** State word and its reason, e.g. "Needs you: approve schema change". */
	detail: string;
	/** Recorded folders across members; a cross-folder goal appears once with this count. */
	folderCount: number;
	/** Goal-wide progress with a known denominator, e.g. "2/4 goal steps"; null when unknown. */
	progress: string | null;
	expanded: boolean;
	/** Present only while expanded. */
	members: readonly SidebarGoalMember[];
	/** Collapsible section this row belongs to when revealed (`sessions`, `settled`, or `archived`); absent for primary goals. */
	section?: SidebarGoalSectionId;
	primaryAction: SidebarMenuAction;
	toggleAction: SidebarMenuAction;
	menu: readonly SidebarMenuItem[];
}

/** The collapsed Sessions, Settled, and Archived sections below the primary goals. */
export interface SidebarGoalSection {
	section: SidebarGoalSectionId;
	count: number;
	shown: boolean;
	action: SidebarMenuAction;
}

export interface SidebarGoalFilter {
	scope: SidebarGoalScope;
	/** Folder label for the current scope, e.g. "api/" or "All folders". */
	label: string;
	/** Switches to the other scope. */
	toggle: SidebarMenuAction;
}

export interface SidebarNavSnapshot {
	currentCwd: string;
	/** Pinned current goal, then Needs you, Active, Parked; then Settled and Archived when their section is shown. */
	goals: readonly SidebarGoalItem[];
	goalFilter: SidebarGoalFilter;
	goalSections: readonly SidebarGoalSection[];
	currentUsage: string;
	runs: ReadonlyArray<SidebarRunItem>;
	needsInputCount: number;
	runningCount: number;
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
	currentUsage?: string;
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

/** Sprite for a goal row by state. */
export const GOAL_STATE_SPRITE: Readonly<Record<ThreadState, RailSprite>> = {
	"Needs you": "input",
	Active: "goal",
	Parked: "pause",
	Settled: "check",
	Archived: "archive",
};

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

/**
 * True only when the operator explicitly made this session into a goal: named it (`titleSource === "user"` or a
 * non-empty stated `goal`), continued it in a new session (multi-session thread), linked it to evidence, or
 * explicitly settled/archived it. Automatic semantic titles on a plain singleton session (which also populate
 * `meta.name`) do not promote it.
 */
function isMadeGoal(entry: { row: ThreadRow; thread?: Thread; links?: ThreadLinks }): boolean {
	const { row, thread } = entry;
	const links = entry.links ?? thread?.links;
	if (thread?.titleSource === "user") return true;
	if (thread?.goal !== null && thread?.goal !== undefined && thread.goal.trim().length > 0) return true;
	if (row.members.length > 1 || row.members.some((meta) => meta.threadId !== undefined)) return true;
	if (links?.local || links?.forge || links?.plan) return true;
	if (
		thread?.disposition === "settled" ||
		thread?.disposition === "archived" ||
		row.state === "Settled" ||
		row.state === "Archived"
	) {
		return true;
	}
	return false;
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
	sessions: 1,
	settled: 2,
	archived: 3,
};

function goalSectionOf(entry: {
	row: ThreadRow;
	thread?: Thread;
	links?: ThreadLinks;
}): SidebarGoalSectionId | undefined {
	const { row } = entry;
	if (row.state === "Settled") return "settled";
	if (row.state === "Archived") return "archived";
	if (!row.current && row.state !== "Active" && row.state !== "Needs you" && !isMadeGoal(entry)) {
		return "sessions";
	}
	return undefined;
}

function buildGoals(input: SidebarNavSnapshotInput): Pick<SidebarNavSnapshot, "goals" | "goalFilter" | "goalSections"> {
	const scope = input.goalScope ?? "current";
	const currentId = input.currentSession?.id ?? null;
	const visible = (input.goals ?? []).filter(
		({ row }) => scope === "all" || row.current || row.folders.includes(input.currentCwd),
	);
	const shown = input.shownSections ?? new Set<SidebarGoalSectionId>();
	const counts: Record<SidebarGoalSectionId, number> = { sessions: 0, settled: 0, archived: 0 };
	const classified: Array<{
		row: ThreadRow;
		links: ThreadLinks | undefined;
		section: SidebarGoalSectionId | undefined;
	}> = [];
	for (const entry of visible) {
		const section = goalSectionOf(entry);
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
		.map(({ row, links, section }): SidebarGoalItem => {
			const expanded = input.expandedGoals?.has(row.id) === true;
			return {
				row,
				sprite: GOAL_STATE_SPRITE[row.state],
				label: sanitizeCallTargetText(row.title) || "Untitled goal",
				// The projection's reason already leads with its state.
				detail: sanitizeCallTargetText(row.reason) || row.state,
				folderCount: row.folders.length,
				progress: row.steps && row.steps.total > 0 ? `${row.steps.done}/${row.steps.total} goal steps` : null,
				expanded,
				members: expanded ? goalMembers(row, currentId, input.memberUsage) : [],
				...(section !== undefined && !row.current ? { section } : {}),
				primaryAction: { kind: "open-goal", threadId: row.id },
				toggleAction: { kind: "toggle-goal", threadId: row.id },
				menu: goalMenu(row, links, expanded),
			};
		});
	return {
		goals,
		goalFilter: {
			scope,
			label:
				scope === "all" ? "All folders" : `${sanitizeCallTargetText(path.basename(input.currentCwd) || input.currentCwd)}/`,
			toggle: { kind: "goal-filter", scope: scope === "all" ? "current" : "all" },
		},
		goalSections: (["sessions", "settled", "archived"] as const).map((section) => ({
			section,
			count: counts[section],
			shown: shown.has(section),
			action: { kind: "goal-section", section },
		})),
	};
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
			detail: runDetail(row, needsInput),
			...(row.plan && row.plan.steps.length > 0
				? {
						steps: {
							done: row.plan.steps.filter((step) => ["passed", "failed", "replayed"].includes(step.state)).length,
							total: row.plan.steps.length,
						},
					}
				: {}),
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
	const settingsAction: SidebarMenuAction = { kind: "open-settings" };
	const appActions: SidebarMenuItem[] = [
		{
			id: "open-settings",
			label: `Settings${GLYPH.ellipsis}`,
			enabled: input.settingsAvailable,
			...(input.settingsAvailable ? {} : { disabledReason: NO_SETTINGS_REASON }),
			action: settingsAction,
		},
	];

	return {
		currentCwd: input.currentCwd,
		...buildGoals(input),
		currentUsage: input.currentUsage ?? "",
		runs,
		needsInputCount,
		runningCount,
		appActions,
	};
}
