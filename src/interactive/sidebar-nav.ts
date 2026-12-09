// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared layout-independent Sidebar C controller: reads Projects/Fleet/Settings
 * state on demand and executes PanCode's run-inspection and Settings actions
 * without deciding persistent rail vs drawer layout or host pointer menus.
 * Projects is a read-only list of this session's workspace and recent ones.
 */
import { homedir } from "node:os";
import path from "node:path";
import { factRef } from "../core/telemetry/dto-refs.js";
import type { SessionMeta } from "../domains/session/contract.js";
import {
	collectRecentProjects,
	existingProjectDir,
	type RecentProjectRecord,
} from "../domains/session/recent-projects.js";
import type { TelemetryView } from "../domains/telemetry/contract.js";
import { sessionLiveOwner } from "../lib/heartbeat/live-owner.js";
import type { DispatchBoardRow } from "./dispatch-row-model.js";
import type { OverlayState } from "./overlay-key-routing.js";
import type { SettingsSectionId } from "./overlays/settings.js";
import type { GoalNav } from "./sidebar-goals.js";
import { buildSidebarNavSnapshot, type SidebarMenuAction, type SidebarNavSnapshot } from "./sidebar-nav-model.js";

/**
 * Overlays that hold read-only inspection state with no hidden text-input or
 * confirmation sub-prompts. Overlays that can hold active edits or armed prompts
 * (`tasks`, `memory`, `view`, `settings`, and all modal prompts) are never left
 * unless the caller explicitly certifies them safe via `isOverlaySafeToLeave`.
 */
const DEFAULT_SAFE_READONLY_OVERLAYS: ReadonlySet<OverlayState> = new Set<OverlayState>([
	"collectives",
	"context-view",
	"usage",
]);

const DEFAULT_PROJECT_LIMIT = 8;

export type SidebarInspectRunResult =
	| { status: "inspected"; runId: string }
	| { status: "not-found"; runId: string }
	| { status: "blocked"; reason: string }
	| { status: "unavailable"; reason: string };

export type SidebarSettingsActionResult =
	| { status: "opened"; area?: SettingsSectionId }
	| { status: "already-open" }
	| { status: "blocked"; reason: string }
	| { status: "unavailable"; reason: string };

export type SidebarActionResult =
	| { kind: "run"; outcome: SidebarInspectRunResult }
	| { kind: "workspace"; outcome: { status: "opened" } | { status: "blocked"; reason: string } }
	| { kind: "settings"; outcome: SidebarSettingsActionResult }
	| { kind: "goal"; outcome: SidebarGoalActionResult };

/** A goal action's result: `done` re-reads the rail; `blocked` and `unavailable` carry the reason to show. */
export type SidebarGoalActionResult =
	| { status: "done" }
	| { status: "cancelled" }
	| { status: "blocked"; reason: string }
	| { status: "unavailable"; reason: string };

export type SidebarGoalAction = Exclude<
	SidebarMenuAction,
	{ kind: "inspect-run" | "resume-thread" | "browse-files" | "open-settings" }
>;

export interface SidebarNavControllerDeps {
	getCwd: () => string;
	getHome?: () => string;
	getRows: () => ReadonlyArray<DispatchBoardRow>;
	getCurrentSession: () => SessionMeta | null;
	listSessions: () => readonly SessionMeta[];
	getWaitingSessionId: () => string | null;
	parkedSessions: ReadonlySet<string>;
	getCurrentUsage: (sessionId: string) => string;
	openThread: (id: string) => void;
	browseFiles: () => void;
	workspaceActionBlocker: (action: "resume-thread" | "browse-files") => string | null;
	getNeedsInputRunIds?: () => ReadonlySet<string>;
	getOverlayState: () => OverlayState;
	/**
	 * True when fullscreen transcript search currently owns keyboard focus
	 * (even while overlay state is `"closed"`).
	 */
	isSearchFocused?: () => boolean;
	/**
	 * True when an active or parked modal input/approval (for example an ask_user
	 * round or parked tool-permission call) requires the operator's attention.
	 */
	hasPendingModalInput?: () => boolean;
	/**
	 * Certifies whether a currently open non-closed overlay holds no active prompt,
	 * draft, or armed confirmation (such as task add/remove or cancel/steer input).
	 * Omitted states outside {@link DEFAULT_SAFE_READONLY_OVERLAYS} fail closed.
	 */
	isOverlaySafeToLeave?: (state: OverlayState) => boolean;
	closeOverlay: () => void;
	openFleetRuns: () => void;
	/**
	 * Board-owned exact run selection seam (coordinated with `panels`). Must select
	 * the exact `runId` and return true only when `runId` is actually selected;
	 * when absent, `inspectRun` fails closed instead of exposing another run.
	 */
	selectRun?: (runId: string, options?: { expandDetail?: boolean }) => boolean;
	/** Selected run id currently highlighted in the Fleet Runs view, if any. */
	getSelectedRunId?: () => string | null;
	openSettings: (area?: SettingsSectionId) => void;
	canOpenSettings: () => boolean;
	/** Goal navigation and mutations; absent where goals are unavailable. */
	goals?: Pick<GoalNav, "read" | "scope" | "expanded" | "shownSections" | "run">;
	/** Injectable metadata-only recent-projects reader for callers or focused verification. */
	listRecentProjects?: (options: { home: string; limit: number }) => ReadonlyArray<RecentProjectRecord>;
	requestRender?: () => void;
	projectLimit?: number;
	runLimit?: number;
}

export interface SidebarNavController {
	/** Read a fresh Projects/Fleet/Settings snapshot on demand (zero work at startup). */
	readSnapshot(refreshHistory?: boolean): Promise<SidebarNavSnapshot>;
	/** Select and inspect exact `runId` in PanCode's Fleet Runs view, failing closed if exact selection is unavailable. */
	inspectRun(runId: string): SidebarInspectRunResult;
	/** Open PanCode's existing Settings overlay without duplicating settings or bypassing active prompts. */
	openSettings(area?: SettingsSectionId): SidebarSettingsActionResult;
	/** Single dispatcher shared by keyboard paths and PanCode contextual menus. */
	runAction(action: SidebarMenuAction): Promise<SidebarActionResult>;
}

function canonicalOrResolved(dir: string): string {
	return existingProjectDir(dir) ?? path.resolve(dir);
}

export function sidebarThreadUsage(view: TelemetryView | null, id: string): string {
	if (!view || view.sessionId !== id) return "";
	const cost = view.quantity(factRef({ scope: "session", owner: id, metric: "usd" }));
	const context = view.quantity(factRef({ scope: "context", owner: id, metric: "contextShare" }));
	return [
		...(context && "kind" in context.fact && (context.fact.kind === "measured" || context.fact.kind === "estimated")
			? [`ctx ${context.display}`]
			: []),
		...(cost && "coverage" in cost.fact && cost.fact.coverage.measured + cost.fact.coverage.estimated > 0
			? [cost.display]
			: []),
	].join("  ");
}

/** Create the shared, layout-independent Sidebar C controller for one interactive session. */
export function createSidebarNavController(deps: SidebarNavControllerDeps): SidebarNavController {
	const projectLimit = Math.max(1, Math.floor(deps.projectLimit ?? DEFAULT_PROJECT_LIMIT));

	const currentHome = (): string => canonicalOrResolved(deps.getHome?.() ?? homedir());
	const currentCwd = (): string => canonicalOrResolved(deps.getCwd());

	const isOverlaySafe = (state: OverlayState): boolean => {
		if (state === "closed") return true;
		if (deps.isOverlaySafeToLeave !== undefined) return deps.isOverlaySafeToLeave(state);
		return DEFAULT_SAFE_READONLY_OVERLAYS.has(state);
	};

	const pendingModalInputBlocker = (actionWords: string): string | null => {
		if (deps.isSearchFocused?.() === true) {
			return `Close transcript search before ${actionWords}.`;
		}
		if (deps.hasPendingModalInput?.() === true) {
			return `Finish the active or pending prompt before ${actionWords}.`;
		}
		return null;
	};

	const modalInputBlocker = (actionWords: string): string | null => {
		const pending = pendingModalInputBlocker(actionWords);
		if (pending !== null) return pending;
		const state = deps.getOverlayState();
		if (state !== "closed" && !isOverlaySafe(state)) {
			return `Finish the active prompt before ${actionWords}.`;
		}
		return null;
	};

	const yieldSafeOverlay = (keepState?: OverlayState): boolean => {
		const state = deps.getOverlayState();
		if (state === "closed" || (keepState !== undefined && state === keepState)) {
			return deps.isSearchFocused?.() !== true && deps.hasPendingModalInput?.() !== true;
		}
		if (!isOverlaySafe(state)) return false;
		deps.closeOverlay();
		// Closing an overlay retries any parked approval/ask_user card; never clobber a modal or search focus that surfaced.
		return (
			deps.getOverlayState() === "closed" && deps.isSearchFocused?.() !== true && deps.hasPendingModalInput?.() !== true
		);
	};

	const inspectRun = (runId: string): SidebarInspectRunResult => {
		const blocked = modalInputBlocker("inspecting a run");
		if (blocked !== null) return { status: "blocked", reason: blocked };
		const exists = deps.getRows().some((row) => row.runId === runId);
		if (!exists) return { status: "not-found", runId };
		if (deps.selectRun === undefined) {
			return { status: "unavailable", reason: "Direct run selection is unavailable on the Fleet Runs board." };
		}
		if (!yieldSafeOverlay("dispatch-board")) {
			return { status: "blocked", reason: "Finish the active prompt before inspecting a run." };
		}
		let openedNow = false;
		if (deps.getOverlayState() === "closed") {
			deps.openFleetRuns();
			const afterOpen = deps.getOverlayState();
			if (afterOpen !== "dispatch-board") {
				return afterOpen === "closed"
					? { status: "unavailable", reason: "Fleet Runs could not be opened." }
					: { status: "blocked", reason: "Finish the active prompt before inspecting a run." };
			}
			openedNow = true;
		}
		const selected = deps.selectRun(runId, { expandDetail: true });
		const exactMatch = selected && (deps.getSelectedRunId === undefined || deps.getSelectedRunId() === runId);
		if (!exactMatch) {
			// Never leave a freshly opened board exposing a different run to steering or cancel.
			if (openedNow && deps.getOverlayState() === "dispatch-board") deps.closeOverlay();
			return { status: "not-found", runId };
		}
		deps.requestRender?.();
		return { status: "inspected", runId };
	};

	const openSettings = (area?: SettingsSectionId): SidebarSettingsActionResult => {
		if (!deps.canOpenSettings()) {
			return { status: "unavailable", reason: "Settings is unavailable in this session." };
		}
		const pendingModal = pendingModalInputBlocker("opening Settings");
		if (pendingModal !== null) return { status: "blocked", reason: pendingModal };
		if (deps.getOverlayState() === "settings") {
			if (area !== undefined) {
				return {
					status: "blocked",
					reason: "Settings is already open; close it before navigating to a specific Settings section.",
				};
			}
			return { status: "already-open" };
		}
		const blocked = modalInputBlocker("opening Settings");
		if (blocked !== null) return { status: "blocked", reason: blocked };
		if (!yieldSafeOverlay()) {
			return { status: "blocked", reason: "Finish the active prompt before opening Settings." };
		}
		deps.openSettings(area);
		if (deps.getOverlayState() !== "settings") {
			return { status: "unavailable", reason: "Settings is unavailable in this session." };
		}
		return { status: "opened", ...(area !== undefined ? { area } : {}) };
	};

	let history: {
		cwd: string;
		currentId: string | null;
		home: string;
		activeDir: string;
		recentProjects: readonly RecentProjectRecord[];
		sessions: readonly SessionMeta[];
		liveSessions: Set<string>;
	} | null = null;
	const readSnapshot = async (refreshHistory = true): Promise<SidebarNavSnapshot> => {
		const cwd = deps.getCwd();
		const currentSession = deps.getCurrentSession();
		const currentId = currentSession?.id ?? null;
		if (!history || refreshHistory || history.cwd !== cwd || history.currentId !== currentId) {
			const home = currentHome();
			const all = deps.listSessions();
			const recent = all.slice(0, 6);
			const sessions = currentSession
				? [
						all.find((session) => session.id === currentId) ?? currentSession,
						...recent.filter((session) => session.id !== currentId).slice(0, 5),
					]
				: recent;
			history = {
				cwd,
				currentId,
				home,
				activeDir: currentCwd(),
				sessions,
				liveSessions: new Set(
					sessions
						.filter((session) => session.id !== currentId && sessionLiveOwner(session) !== null)
						.map((session) => session.id),
				),
				recentProjects: deps.listRecentProjects
					? deps.listRecentProjects({ home, limit: projectLimit })
					: collectRecentProjects({ home, limit: projectLimit, sessionsPerWorkspace: 0 }),
			};
		}
		const needsInputRunIds = deps.getNeedsInputRunIds?.();
		const goals = deps.goals;
		return buildSidebarNavSnapshot({
			...(goals
				? {
						goals: goals.read(refreshHistory),
						goalScope: goals.scope,
						expandedGoals: goals.expanded,
						shownSections: goals.shownSections,
						memberUsage: deps.getCurrentUsage,
					}
				: {}),
			...history,
			currentCwd: history.activeDir,
			currentSession,
			currentUsage: currentSession ? deps.getCurrentUsage(currentSession.id) : "",
			waitingSessionId: deps.getWaitingSessionId(),
			parkedSessions: deps.parkedSessions,
			settingsAvailable: deps.canOpenSettings(),
			runSelectionAvailable: deps.selectRun !== undefined,
			rows: deps.getRows(),
			...(needsInputRunIds !== undefined ? { needsInputRunIds } : {}),
			projectLimit,
			...(deps.runLimit !== undefined ? { runLimit: deps.runLimit } : {}),
		});
	};

	const runAction = async (action: SidebarMenuAction): Promise<SidebarActionResult> => {
		switch (action.kind) {
			case "resume-thread":
			case "browse-files": {
				const reason = modalInputBlocker("opening workspace items") ?? deps.workspaceActionBlocker(action.kind);
				if (reason || !yieldSafeOverlay()) {
					return { kind: "workspace", outcome: { status: "blocked", reason: reason ?? "Finish the active prompt first." } };
				}
				if (action.kind === "resume-thread") deps.openThread(action.sessionId);
				else deps.browseFiles();
				return { kind: "workspace", outcome: { status: "opened" } };
			}
			case "inspect-run":
				return { kind: "run", outcome: inspectRun(action.runId) };
			case "open-settings":
				return { kind: "settings", outcome: openSettings(action.area) };
			default: {
				const blocked = modalInputBlocker("changing goals");
				if (blocked !== null) return { kind: "goal", outcome: { status: "blocked", reason: blocked } };
				if (deps.goals === undefined) {
					return { kind: "goal", outcome: { status: "unavailable", reason: "Goals are unavailable in this session." } };
				}
				return { kind: "goal", outcome: await deps.goals.run(action) };
			}
		}
	};

	return {
		readSnapshot,
		inspectRun,
		openSettings,
		runAction,
	};
}
