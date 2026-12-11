// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared layout-independent Sidebar C controller: reads goal, agent and Settings
 * state on demand and executes goal, run-inspection and Settings actions
 * without deciding persistent rail vs drawer layout or host pointer menus.
 */
import path from "node:path";
import { factRef } from "../core/telemetry/dto-refs.js";
import type { SessionMeta } from "../domains/session/contract.js";
import { existingProjectDir } from "../domains/session/recent-projects.js";
import type { TelemetryView } from "../domains/telemetry/contract.js";
import type { DispatchBoardRow } from "./dispatch-row-model.js";
import type { OverlayState } from "./overlay-key-routing.js";
import type { SettingsSectionId } from "./overlays/settings.js";
import type { AgentNav } from "./sidebar-agents.js";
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
	| { kind: "goal" | "agent"; outcome: SidebarGoalActionResult };

/** A goal action's result: `done` re-reads the rail; `blocked` and `unavailable` carry the reason to show. */
export type SidebarGoalActionResult =
	| { status: "done" }
	| { status: "cancelled" }
	| { status: "blocked"; reason: string }
	| { status: "unavailable"; reason: string };

export type SidebarGoalAction = Exclude<
	SidebarMenuAction,
	{ kind: "inspect-run" | "resume-thread" | "open-settings" | "agent" }
>;

export interface SidebarNavControllerDeps {
	getCwd: () => string;
	getRows: () => ReadonlyArray<DispatchBoardRow>;
	getCurrentSession: () => SessionMeta | null;
	getCurrentUsage: (sessionId: string) => string;
	openThread: (id: string) => void;
	/** Why the current conversation cannot be left for another session now, or null. */
	workspaceActionBlocker: () => string | null;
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
	/** The agents section and its verbs; absent where the rail has none. */
	agents?: Pick<AgentNav, "read" | "run">;
	requestRender?: () => void;
}

export interface SidebarNavController {
	/** Read a fresh goals/agents/Settings snapshot on demand (zero work at startup). */
	readSnapshot(refreshHistory?: boolean): Promise<SidebarNavSnapshot>;
	/** Current canonical workspace folder, when supplied by the controller. */
	getCwd?(): string;
	/** Current session id, when supplied by the controller. */
	getCurrentSessionId?(): string | null;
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
	return cost && "coverage" in cost.fact && cost.fact.coverage.measured + cost.fact.coverage.estimated > 0
		? cost.display
		: "";
}

/** Create the shared, layout-independent Sidebar C controller for one interactive session. */
export function createSidebarNavController(deps: SidebarNavControllerDeps): SidebarNavController {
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

	let activeDir: { cwd: string; dir: string } | null = null;
	const readSnapshot = async (refreshHistory = true): Promise<SidebarNavSnapshot> => {
		const cwd = deps.getCwd();
		if (activeDir?.cwd !== cwd) activeDir = { cwd, dir: currentCwd() };
		const currentSession = deps.getCurrentSession();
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
			...(deps.agents ? { agents: deps.agents.read(refreshHistory) } : {}),
			currentCwd: activeDir.dir,
			currentSession,
			settingsAvailable: deps.canOpenSettings(),
			runSelectionAvailable: deps.selectRun !== undefined,
			rows: deps.getRows(),
			...(needsInputRunIds !== undefined ? { needsInputRunIds } : {}),
		});
	};

	const runAction = async (action: SidebarMenuAction): Promise<SidebarActionResult> => {
		switch (action.kind) {
			case "resume-thread": {
				const reason = modalInputBlocker("opening workspace items") ?? deps.workspaceActionBlocker();
				if (reason || !yieldSafeOverlay()) {
					return { kind: "workspace", outcome: { status: "blocked", reason: reason ?? "Finish the active prompt first." } };
				}
				deps.openThread(action.sessionId);
				return { kind: "workspace", outcome: { status: "opened" } };
			}
			case "inspect-run":
				return { kind: "run", outcome: inspectRun(action.runId) };
			case "open-settings":
				return { kind: "settings", outcome: openSettings(action.area) };
			case "agent": {
				const blocked = action.op === "message" ? modalInputBlocker("messaging an agent") : null;
				if (blocked !== null) return { kind: "agent", outcome: { status: "blocked", reason: blocked } };
				if (deps.agents === undefined) {
					return { kind: "agent", outcome: { status: "unavailable", reason: "Agents are unavailable here." } };
				}
				return { kind: "agent", outcome: await deps.agents.run(action) };
			}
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
		getCwd: currentCwd,
		getCurrentSessionId: () => deps.getCurrentSession()?.id ?? null,
		inspectRun,
		openSettings,
		runAction,
	};
}
