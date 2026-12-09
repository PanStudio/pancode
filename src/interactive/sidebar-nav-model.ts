// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Layout-independent Sidebar C data model and contextual menu specifications.
 *
 * Projects PanCode's own project history, fleet runs, and the Settings
 * destination into one neutral snapshot. Projects is read-only. Makes no
 * assumption about persistent rail versus on-demand drawer presentation: every surface (rail, drawer, keyboard, or menu)
 * reads the same items and dispatches the same {@link SidebarMenuAction} values.
 */
import path from "node:path";
import { GLYPH } from "../core/glyphs.js";
import { workspaceConcern } from "../core/workspace-concern.js";
import type { SessionMeta } from "../domains/session/contract.js";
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

const SIDEBAR_INSPECT_RUN_LABEL = "Inspect run";

/** Attention-first grouping for fleet runs, matching the in-TUI Agents hub order. */
export type SidebarRunGroup = "needs-input" | "running" | "completed";

/** Shared action union dispatched identically by keyboard paths and PanCode menus. */
export type SidebarMenuAction =
	| { kind: "inspect-run"; runId: string }
	| { kind: "resume-thread"; sessionId: string }
	| { kind: "browse-files" }
	| { kind: "open-settings"; area?: SettingsSectionId };

/** One PanCode-owned menu entry attached to a run row or the app rail. */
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
	sessions: number | null;
	lastActivityAt: string | null;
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

export interface SidebarThread {
	id: string;
	title: string;
	state: "Active" | "Needs you" | "Parked" | "Settled" | "Recent";
	current: boolean;
}

export interface SidebarNavSnapshot {
	currentCwd: string;
	projects: ReadonlyArray<SidebarProjectItem>;
	threads: readonly SidebarThread[];
	currentUsage: string;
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
	/** Whether PanCode's Settings overlay can open in this session. */
	settingsAvailable: boolean;
	/** Whether the Fleet Runs board supports exact run selection by run id. */
	runSelectionAvailable: boolean;
	/** Metadata-only recent projects collected from session history. */
	recentProjects: ReadonlyArray<RecentProjectRecord>;
	/** Live and recent fleet runs from the dispatch board store. */
	rows: ReadonlyArray<DispatchBoardRow>;
	currentSession?: SessionMeta | null;
	sessions?: readonly SessionMeta[];
	waitingSessionId?: string | null;
	parkedSessions?: ReadonlySet<string>;
	liveSessions?: ReadonlySet<string>;
	currentUsage?: string;
	/** Optional extra run ids awaiting operator input. */
	needsInputRunIds?: ReadonlySet<string>;
	projectLimit?: number;
	runLimit?: number;
}

const RUN_GROUP_ORDER: Readonly<Record<SidebarRunGroup, number>> = {
	"needs-input": 0,
	running: 1,
	completed: 2,
};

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

function projectRowItem(input: {
	dir: string;
	home: string;
	current: boolean;
	sessions: number | null;
	lastActivityAt: string | null;
}): SidebarProjectItem {
	return {
		dir: input.dir,
		label: projectLabel(input.dir),
		display: sanitizeCallTargetText(displayProjectPath(input.dir, input.home)),
		current: input.current,
		sessions: input.sessions,
		lastActivityAt: input.lastActivityAt,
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
				sessions: history?.sessions ?? null,
				lastActivityAt: history?.lastActivityAt ?? null,
			}),
		);
	};

	// Always anchor on the active session workspace, then recent history.
	pushProject(input.currentCwd, true);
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
			label: sanitizeCallTargetText(row.plan?.name ?? row.taskSummary ?? row.phase?.stepId ?? "") || "Untitled task",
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
	const runs = classifiedRuns.slice(0, runLimit).map(({ item }) => item);
	const history = input.sessions ?? [];
	const current = input.currentSession;
	const listed = current ? history.find((session) => session.id === current.id) : undefined;
	const ordered = current
		? [{ ...listed, ...current }, ...history.filter((session) => session.id !== current.id)]
		: history;
	const threads = ordered.slice(0, 6).map((session): SidebarThread => {
		const isCurrent = current?.id === session.id;
		return {
			id: session.id,
			title:
				sanitizeCallTargetText(session.name ?? "") ||
				sanitizeCallTargetText(session.firstMessagePreview ?? "") ||
				"Untitled thread",
			current: isCurrent,
			state:
				input.waitingSessionId === session.id
					? "Needs you"
					: isCurrent || input.liveSessions?.has(session.id)
						? "Active"
						: input.parkedSessions?.has(session.id)
							? "Parked"
							: session.endedAt
								? "Settled"
								: "Recent",
		};
	});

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
		projects,
		threads,
		currentUsage: input.currentUsage ?? "",
		runs,
		needsInputCount,
		runningCount,
		appActions,
	};
}
