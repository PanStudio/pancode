// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Layout-independent Sidebar C data model and contextual menu specifications.
 *
 * Projects PanCode's own project history, live bound-host tabs, fleet runs, and
 * Settings destination into one neutral snapshot. Makes no assumption about
 * persistent rail versus on-demand drawer presentation, process-tab placement,
 * or host-level pointer menus: every surface (rail, drawer, keyboard, or menu)
 * reads the same items and dispatches the same {@link SidebarMenuAction} values.
 */
import path from "node:path";
import { GLYPH } from "../core/glyphs.js";
import { workspaceConcern } from "../core/workspace-concern.js";
import { displayProjectPath, type RecentProjectRecord } from "../domains/session/recent-projects.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import {
	completedRunFailure,
	type DispatchBoardRow,
	type DispatchBoardStatus,
	dispatchStatusPresentation,
	isTerminalStatus,
} from "./dispatch-row-model.js";
import type { SettingsSectionId } from "./overlays/settings.js";

/** Default cap on project rows shown in a navigation rail or drawer. */
const DEFAULT_PROJECT_LIMIT = 8;
/** Default cap on fleet run rows shown in a navigation rail or drawer. */
const DEFAULT_RUN_LIMIT = 8;

const SIDEBAR_OPEN_PROJECT_TAB_LABEL = "Open in new tab";
const SIDEBAR_FOCUS_PROJECT_TAB_LABEL = "Switch to tab";
const SIDEBAR_INSPECT_RUN_LABEL = "Inspect run";

/** One live PanCode-owned peer pane in the bound private pane host matched to a canonical directory. */
export interface SidebarLiveProjectTab {
	dir: string;
	tabId: string;
	paneId: string;
	name: string;
	focused: boolean;
	isSelf: boolean;
}

/** Attention-first grouping for fleet runs, matching the in-TUI Agents hub order. */
export type SidebarRunGroup = "needs-input" | "running" | "completed";

/** Shared action union dispatched identically by keyboard paths and PanCode menus. */
export type SidebarMenuAction =
	| { kind: "focus-or-open-project"; dir: string; label: string }
	| { kind: "focus-project-tab"; dir: string; tabId: string; paneId: string | null; isSelf: boolean }
	| { kind: "open-project-tab"; dir: string; label: string }
	| { kind: "inspect-run"; runId: string }
	| { kind: "open-settings"; area?: SettingsSectionId };

/** One PanCode-owned menu entry attached to a project row, a run row, or the app rail. */
export interface SidebarMenuItem {
	id: string;
	label: string;
	enabled: boolean;
	disabledReason?: string;
	action: SidebarMenuAction;
}

export interface SidebarProjectItem {
	dir: string;
	label: string;
	display: string;
	current: boolean;
	openTab: SidebarLiveProjectTab | null;
	sessions: number | null;
	lastActivityAt: string | null;
	/** Default activation (Enter / primary click): focus known live pane or recheck live tabs before opening a new tab. */
	primaryAction: SidebarMenuAction;
	/** Explicit row actions for menus and keyboard action pickers. */
	menu: ReadonlyArray<SidebarMenuItem>;
}

export interface SidebarRunItem {
	runId: string;
	label: string;
	group: SidebarRunGroup;
	status: DispatchBoardStatus;
	needsInput: boolean;
	live: boolean;
	detail: string;
	earlier: boolean;
	primaryAction: SidebarMenuAction;
	menu: ReadonlyArray<SidebarMenuItem>;
}

export interface SidebarNavSnapshot {
	currentCwd: string;
	panesAvailable: boolean;
	projects: ReadonlyArray<SidebarProjectItem>;
	runs: ReadonlyArray<SidebarRunItem>;
	needsInputCount: number;
	runningCount: number;
	appActions: ReadonlyArray<SidebarMenuItem>;
}

export interface SidebarNavSnapshotInput {
	/** Canonical current session workspace path. */
	currentCwd: string;
	/** Canonical user home path. */
	home: string;
	/** Whether PanCode's bound private pane host is currently reachable. */
	panesAvailable: boolean;
	/** Whether PanCode's Settings overlay can open in this session. */
	settingsAvailable: boolean;
	/** Whether the Fleet Runs board supports exact run selection by run id. */
	runSelectionAvailable: boolean;
	/** Metadata-only recent projects collected from session history. */
	recentProjects: ReadonlyArray<RecentProjectRecord>;
	/** Live tabs in the bound pane host matched to canonical project directories. */
	liveTabs: ReadonlyArray<SidebarLiveProjectTab>;
	/** Live and recent fleet runs from the dispatch board store. */
	rows: ReadonlyArray<DispatchBoardRow>;
	/** Optional extra run ids awaiting operator input (for example blocked interactive peers). */
	needsInputRunIds?: ReadonlySet<string>;
	projectLimit?: number;
	runLimit?: number;
}

const RUN_GROUP_ORDER: Readonly<Record<SidebarRunGroup, number>> = {
	"needs-input": 0,
	running: 1,
	completed: 2,
};

const NO_PANE_HOST_REASON = "No pane host is active in this session";
const NO_SETTINGS_REASON = "Settings is unavailable in this session";
const NO_RUN_SELECTION_REASON = "Direct run selection is unavailable on the Fleet Runs board";

function projectLabel(dir: string): string {
	return sanitizeCallTargetText(path.basename(dir) || dir);
}

/**
 * True only when a running worker is parked on an operator-owned approval/input
 * request (never a worker's quiet `waiting` model/inter-tool phase) or explicitly
 * flagged in `needsInputRunIds`.
 */
function rowNeedsInput(row: DispatchBoardRow, needsInputRunIds?: ReadonlySet<string>): boolean {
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
	if (row.status === "completed") {
		const failure = completedRunFailure(row);
		return failure === null ? "done" : sanitizeCallTargetText(failure.words);
	}
	return dispatchStatusPresentation(row.status, { compact: true }).label;
}

function projectRowItem(input: {
	dir: string;
	home: string;
	current: boolean;
	openTab: SidebarLiveProjectTab | null;
	sessions: number | null;
	lastActivityAt: string | null;
	panesAvailable: boolean;
}): SidebarProjectItem {
	const label = projectLabel(input.dir);
	const display = sanitizeCallTargetText(displayProjectPath(input.dir, input.home));
	const activateAction: SidebarMenuAction = { kind: "focus-or-open-project", dir: input.dir, label };
	const openTabAction: SidebarMenuAction = { kind: "open-project-tab", dir: input.dir, label };
	const focusAction: SidebarMenuAction | null =
		input.openTab !== null
			? {
					kind: "focus-project-tab",
					dir: input.dir,
					tabId: input.openTab.tabId,
					paneId: input.openTab.paneId,
					isSelf: input.openTab.isSelf,
				}
			: null;
	const menu: SidebarMenuItem[] = [];
	if (!input.current && focusAction !== null) {
		menu.push({
			id: "focus-project-tab",
			label: SIDEBAR_FOCUS_PROJECT_TAB_LABEL,
			enabled: input.panesAvailable,
			...(input.panesAvailable ? {} : { disabledReason: NO_PANE_HOST_REASON }),
			action: focusAction,
		});
	}
	menu.push({
		id: "open-project-tab",
		label: SIDEBAR_OPEN_PROJECT_TAB_LABEL,
		enabled: input.panesAvailable,
		...(input.panesAvailable ? {} : { disabledReason: NO_PANE_HOST_REASON }),
		action: openTabAction,
	});
	return {
		dir: input.dir,
		label,
		display,
		current: input.current,
		openTab: input.openTab,
		sessions: input.sessions,
		lastActivityAt: input.lastActivityAt,
		primaryAction: focusAction ?? activateAction,
		menu,
	};
}

/** Build a pure, layout-independent Projects/Fleet/Settings snapshot for Sidebar C surfaces. */
export function buildSidebarNavSnapshot(input: SidebarNavSnapshotInput): SidebarNavSnapshot {
	const projectLimit = Math.max(1, Math.floor(input.projectLimit ?? DEFAULT_PROJECT_LIMIT));
	const runLimit = Math.max(0, Math.floor(input.runLimit ?? DEFAULT_RUN_LIMIT));

	const recentByDir = new Map<string, RecentProjectRecord>();
	for (const record of input.recentProjects) {
		if (!recentByDir.has(record.dir)) recentByDir.set(record.dir, record);
	}
	const liveTabByDir = new Map<string, SidebarLiveProjectTab>();
	for (const tab of input.liveTabs) {
		const existing = liveTabByDir.get(tab.dir);
		if (existing === undefined || (tab.isSelf && !existing.isSelf) || (tab.focused && !existing.focused)) {
			liveTabByDir.set(tab.dir, tab);
		}
	}

	const projects: SidebarProjectItem[] = [];
	const seenDirs = new Set<string>();

	const pushProject = (dir: string, current: boolean): void => {
		if (seenDirs.has(dir) || projects.length >= projectLimit) return;
		if (!current && workspaceConcern(dir, input.home) !== null) return;
		seenDirs.add(dir);
		const history = recentByDir.get(dir);
		projects.push(
			projectRowItem({
				dir,
				home: input.home,
				current,
				openTab: liveTabByDir.get(dir) ?? null,
				sessions: history?.sessions ?? null,
				lastActivityAt: history?.lastActivityAt ?? null,
				panesAvailable: input.panesAvailable,
			}),
		);
	};

	// Always anchor on the active session workspace, followed by live sibling tabs, then recent history.
	pushProject(input.currentCwd, true);
	for (const tab of input.liveTabs) {
		if (tab.dir !== input.currentCwd) pushProject(tab.dir, false);
	}
	for (const record of input.recentProjects) {
		pushProject(record.dir, false);
	}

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
			label: sanitizeCallTargetText(row.agentId),
			group,
			status: row.status,
			needsInput,
			live: !isTerminalStatus(row.status),
			detail: runDetail(row, needsInput),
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
	const runs = classifiedRuns.slice(0, runLimit).map(({ item }) => item);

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
		panesAvailable: input.panesAvailable,
		projects,
		runs,
		needsInputCount,
		runningCount,
		appActions,
	};
}
