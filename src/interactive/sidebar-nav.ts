// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared layout-independent Sidebar C controller: reads Projects/Fleet/Settings
 * state on demand and executes PanCode's project-tab, run-inspection, and
 * Settings actions without deciding persistent rail vs drawer layout, tab-bar
 * placement, or host pointer menus.
 *
 * Plain terminals, editor terminals, SSH, tmux, and panes-off sessions incur
 * zero startup I/O and never spawn a pane host or replace the current session.
 */
import { homedir } from "node:os";
import path from "node:path";
import type { MuxContract, MuxPaneRecord } from "../domains/panes/index.js";
import { PANE_HANDOFF_LABEL_SUFFIX, type PanesOperations } from "../domains/panes/operations.js";
import {
	collectRecentProjects,
	displayProjectPath,
	existingProjectDir,
	type RecentProjectRecord,
} from "../domains/session/recent-projects.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import type { DispatchBoardRow } from "./dispatch-row-model.js";
import type { OverlayState } from "./overlay-key-routing.js";
import type { SettingsSectionId } from "./overlays/settings.js";
import {
	buildSidebarNavSnapshot,
	type SidebarLiveProjectTab,
	type SidebarMenuAction,
	type SidebarNavSnapshot,
} from "./sidebar-nav-model.js";

/** Non-modal inspection surfaces that may yield cleanly without bypassing any confirmation prompt. */
const SWITCHABLE_PANEL_STATES: ReadonlySet<string> = new Set([
	"dispatch-board",
	"collectives",
	"tasks",
	"board",
	"view",
	"memory",
	"context-view",
	"usage",
]);

const PANCODE_HANDOFF_LABEL = `pancode${PANE_HANDOFF_LABEL_SUFFIX}`;
const DEFAULT_PROJECT_LIMIT = 8;

export type SidebarProjectActionResult =
	| { status: "opened"; dir: string; paneId: string | null; tab?: string; name?: string; focused: boolean }
	| { status: "focused"; kind: "self" | "tab"; dir: string; tabId?: string; name?: string }
	| { status: "refused"; reason: string }
	| { status: "unavailable"; reason: string };

export type SidebarInspectRunResult =
	| { status: "opened"; runId: string; selected: boolean }
	| { status: "not-found"; runId: string }
	| { status: "blocked"; reason: string }
	| { status: "unavailable"; reason: string };

export type SidebarSettingsActionResult =
	| { status: "opened"; area?: SettingsSectionId }
	| { status: "already-open"; area?: SettingsSectionId }
	| { status: "blocked"; reason: string }
	| { status: "unavailable"; reason: string };

export type SidebarActionResult =
	| { kind: "project"; outcome: SidebarProjectActionResult }
	| { kind: "run"; outcome: SidebarInspectRunResult }
	| { kind: "settings"; outcome: SidebarSettingsActionResult };

export interface SidebarNavControllerDeps {
	getCwd: () => string;
	getHome?: () => string;
	getRows: () => ReadonlyArray<DispatchBoardRow>;
	getNeedsInputRunIds?: () => ReadonlySet<string>;
	getOverlayState: () => OverlayState;
	closeOverlay: () => void;
	openFleetRuns: () => void;
	/** Optional direct-run focus hook once the Fleet/Agents panel exposes `selectRun`. */
	selectRun?: (runId: string, options?: { expandDetail?: boolean }) => boolean;
	/** Selected run id currently highlighted in the Fleet Runs view, if any. */
	getSelectedRunId?: () => string | null;
	openSettings: (area?: SettingsSectionId) => void;
	canOpenSettings: () => boolean;
	panes?: Pick<PanesOperations, "handoff" | "focus">;
	mux?: Pick<
		MuxContract,
		| "available"
		| "detection"
		| "ownedTabs"
		| "list"
		| "isParked"
		| "liveSnapshot"
		| "focusPane"
		| "focusTab"
		| "focusSelf"
	>;
	/** Injectable metadata-only recent-projects reader for callers or focused verification. */
	listRecentProjects?: (options: { home: string; limit: number }) => ReadonlyArray<RecentProjectRecord>;
	requestRender?: () => void;
	projectLimit?: number;
	runLimit?: number;
}

export interface SidebarNavController {
	/** Read a fresh Projects/Fleet/Settings snapshot on demand (zero work at startup). */
	readSnapshot(): Promise<SidebarNavSnapshot>;
	/** Open a sibling PanCode tab for `dir` in the bound pane host without replacing this session. */
	openProjectInNewTab(dir: string, options?: { focus?: boolean }): Promise<SidebarProjectActionResult>;
	/** Focus the current/open tab for `dir` when already open in this window, else open a new tab. */
	focusOrOpenProject(dir: string): Promise<SidebarProjectActionResult>;
	/** Open or focus PanCode's Fleet Runs view for `runId` without bypassing active confirmation modals. */
	inspectRun(runId: string): SidebarInspectRunResult;
	/** Open PanCode's existing Settings overlay without duplicating settings or bypassing active prompts. */
	openSettings(area?: SettingsSectionId): SidebarSettingsActionResult;
	/** Single dispatcher shared by keyboard paths and PanCode contextual menus. */
	runAction(action: SidebarMenuAction): Promise<SidebarActionResult>;
}

function expandHomePath(raw: string, home: string, platform: NodeJS.Platform = process.platform): string {
	const trimmed = raw.trim();
	if (trimmed === "~") return home;
	if (trimmed.startsWith("~/") || (platform === "win32" && trimmed.startsWith("~\\"))) {
		const rest = trimmed.slice(2).replace(platform === "win32" ? /^[/\\]+/u : /^\/+/u, "");
		return rest.length > 0 ? path.resolve(home, rest) : home;
	}
	return trimmed;
}

function isPancodePeerRecord(record: MuxPaneRecord): boolean {
	return record.label === PANCODE_HANDOFF_LABEL || (record.kind === "peer" && record.label.startsWith("pancode"));
}

function canonicalOrResolved(dir: string): string {
	return existingProjectDir(dir) ?? path.resolve(dir);
}

function noHostProjectReason(dir: string, home: string): string {
	const shown = sanitizeCallTargetText(displayProjectPath(dir, home));
	return `No pane host is active in this session. Open another terminal in ${shown} and run \`pancode\`.`;
}

/** Create the shared, layout-independent Sidebar C controller for one interactive session. */
export function createSidebarNavController(deps: SidebarNavControllerDeps): SidebarNavController {
	// Remembers canonical dirs for PanCode tabs created via this controller when the host has not yet reported pane.cwd.
	const rememberedTabCwds = new Map<string, string>();
	const projectLimit = Math.max(1, Math.floor(deps.projectLimit ?? DEFAULT_PROJECT_LIMIT));

	const currentHome = (): string => canonicalOrResolved(deps.getHome?.() ?? homedir());
	const currentCwd = (): string => canonicalOrResolved(deps.getCwd());

	const resolveTargetDir = (rawDir: string): { ok: true; dir: string } | { ok: false; reason: string } => {
		const trimmed = rawDir.trim();
		if (trimmed.length === 0) return { ok: false, reason: "Folder path cannot be empty." };
		const expanded = expandHomePath(trimmed, currentHome());
		const candidate = path.isAbsolute(expanded) ? expanded : path.resolve(currentCwd(), expanded);
		const canonical = existingProjectDir(candidate);
		if (canonical === null) {
			return {
				ok: false,
				reason: `Folder does not exist or is not a directory: ${sanitizeCallTargetText(trimmed)}`,
			};
		}
		return { ok: true, dir: canonical };
	};

	const readLiveProjectTabs = async (activeDir: string): Promise<SidebarLiveProjectTab[]> => {
		const mux = deps.mux;
		if (!mux?.available()) {
			rememberedTabCwds.clear();
			return [];
		}
		const liveOwnedRecords = mux.list();
		const liveIds = new Set(liveOwnedRecords.map((record) => record.ref.paneId));
		for (const paneId of rememberedTabCwds.keys()) {
			if (!liveIds.has(paneId)) rememberedTabCwds.delete(paneId);
		}
		const snapshot = await mux.liveSnapshot();
		const self = mux.detection().self;
		const tabs: SidebarLiveProjectTab[] = [];
		const snapshotTabs = new Map(snapshot?.tabs.map((tab) => [tab.tabId, tab]) ?? []);
		const snapshotPanes = new Map(snapshot?.panes.map((pane) => [pane.paneId, pane]) ?? []);
		if (self.tabId !== null) {
			const selfTab = snapshotTabs.get(self.tabId);
			tabs.push({
				dir: activeDir,
				tabId: self.tabId,
				paneId: self.paneId,
				name: selfTab?.label || path.basename(activeDir) || activeDir,
				focused: selfTab?.focused ?? snapshot?.focusedTabId === self.tabId,
				isSelf: true,
			});
		}
		const ownedTabsById = new Map(mux.ownedTabs().map((tab) => [tab.tabId, tab]));
		for (const record of liveOwnedRecords) {
			if (!isPancodePeerRecord(record)) continue;
			const paneId = record.ref.paneId;
			if (mux.isParked(paneId)) continue;
			const livePane = snapshotPanes.get(paneId);
			const tabId = livePane?.tabId ?? record.ref.tabId;
			if (tabId === self.tabId) continue;
			const ownedTab = ownedTabsById.get(tabId);
			if (ownedTab === undefined) continue;
			const rawCwd = livePane?.cwd ?? rememberedTabCwds.get(paneId) ?? null;
			if (rawCwd === null) continue;
			const canonical = existingProjectDir(rawCwd);
			if (canonical === null) continue;
			const liveTab = snapshotTabs.get(tabId);
			tabs.push({
				dir: canonical,
				tabId,
				paneId,
				name: ownedTab.name || liveTab?.label || path.basename(canonical) || canonical,
				focused: liveTab?.focused ?? snapshot?.focusedTabId === tabId,
				isSelf: false,
			});
		}
		return tabs;
	};

	const openProjectInNewTab = async (
		dir: string,
		options?: { focus?: boolean },
	): Promise<SidebarProjectActionResult> => {
		const resolved = resolveTargetDir(dir);
		if (!resolved.ok) return { status: "refused", reason: resolved.reason };
		const mux = deps.mux;
		const panes = deps.panes;
		if (!panes || !mux?.available()) {
			return { status: "unavailable", reason: noHostProjectReason(resolved.dir, currentHome()) };
		}
		const result = await panes.handoff({
			peer: "pancode",
			cwd: resolved.dir,
			where: "tab",
		});
		if (result.status === "refused") return { status: "refused", reason: result.reason };
		if (result.status === "unavailable") return { status: "unavailable", reason: result.reason };
		if (result.status === "missing-binary") {
			return { status: "unavailable", reason: result.detail };
		}
		if (result.paneId !== null) rememberedTabCwds.set(result.paneId, resolved.dir);
		let focused = false;
		if (options?.focus !== false) {
			if (result.paneId !== null) {
				focused = await mux.focusPane(result.paneId);
			} else if (result.tab !== undefined) {
				focused = (await panes.focus(result.tab)).status === "focused";
			}
		}
		return {
			status: "opened",
			dir: resolved.dir,
			paneId: result.paneId,
			...(result.tab !== undefined ? { tab: result.tab } : {}),
			...(result.name !== undefined ? { name: result.name } : {}),
			focused,
		};
	};

	const focusProjectTab = async (
		target: Extract<SidebarMenuAction, { kind: "focus-project-tab" }>,
	): Promise<SidebarProjectActionResult> => {
		const resolved = resolveTargetDir(target.dir);
		if (!resolved.ok) return { status: "refused", reason: resolved.reason };
		const mux = deps.mux;
		if (target.isSelf || resolved.dir === currentCwd()) {
			if (mux?.available()) await mux.focusSelf();
			return { status: "focused", kind: "self", dir: resolved.dir };
		}
		if (!mux?.available()) {
			return { status: "unavailable", reason: noHostProjectReason(resolved.dir, currentHome()) };
		}
		const focused = target.paneId !== null ? await mux.focusPane(target.paneId) : await mux.focusTab(target.tabId);
		if (focused) {
			const owned = mux.ownedTabs().find((tab) => tab.tabId === target.tabId);
			return {
				status: "focused",
				kind: "tab",
				dir: resolved.dir,
				tabId: target.tabId,
				...(owned !== undefined ? { name: owned.name } : {}),
			};
		}
		// The previously seen tab closed concurrently; open a fresh sibling tab for the project.
		return openProjectInNewTab(resolved.dir);
	};

	const focusOrOpenProject = async (dir: string): Promise<SidebarProjectActionResult> => {
		const resolved = resolveTargetDir(dir);
		if (!resolved.ok) return { status: "refused", reason: resolved.reason };
		const activeDir = currentCwd();
		if (resolved.dir === activeDir) {
			if (deps.mux?.available()) await deps.mux.focusSelf();
			return { status: "focused", kind: "self", dir: resolved.dir };
		}
		if (deps.mux?.available()) {
			const liveTabs = await readLiveProjectTabs(activeDir);
			const match = liveTabs.find((tab) => !tab.isSelf && tab.dir === resolved.dir);
			if (match !== undefined) {
				return focusProjectTab({
					kind: "focus-project-tab",
					dir: resolved.dir,
					tabId: match.tabId,
					paneId: match.paneId,
					isSelf: false,
				});
			}
		}
		return openProjectInNewTab(resolved.dir);
	};

	const yieldSwitchablePanel = (keepState?: string): boolean => {
		const state = deps.getOverlayState();
		if (state === "closed" || (keepState !== undefined && state === keepState)) return true;
		if (!SWITCHABLE_PANEL_STATES.has(state)) return false;
		deps.closeOverlay();
		// Closing a panel retries any parked approval/ask_user card; never clobber a modal that surfaced.
		return deps.getOverlayState() === "closed";
	};

	const inspectRun = (runId: string): SidebarInspectRunResult => {
		const exists = deps.getRows().some((row) => row.runId === runId);
		if (!exists) return { status: "not-found", runId };
		if (!yieldSwitchablePanel("dispatch-board")) {
			return { status: "blocked", reason: "Finish the active prompt before inspecting a run." };
		}
		if (deps.getOverlayState() === "closed") {
			deps.openFleetRuns();
		}
		if (deps.getOverlayState() !== "dispatch-board") {
			return { status: "unavailable", reason: "Fleet Runs could not be opened." };
		}
		const selected =
			deps.selectRun !== undefined ? deps.selectRun(runId, { expandDetail: true }) : deps.getSelectedRunId?.() === runId;
		deps.requestRender?.();
		return { status: "opened", runId, selected };
	};

	const openSettings = (area?: SettingsSectionId): SidebarSettingsActionResult => {
		if (deps.getOverlayState() === "settings") {
			return { status: "already-open", ...(area !== undefined ? { area } : {}) };
		}
		if (!yieldSwitchablePanel()) {
			return { status: "blocked", reason: "Finish the active prompt before opening Settings." };
		}
		deps.openSettings(area);
		if (deps.getOverlayState() !== "settings") {
			return { status: "unavailable", reason: "Settings is unavailable in this session." };
		}
		return { status: "opened", ...(area !== undefined ? { area } : {}) };
	};

	const readSnapshot = async (): Promise<SidebarNavSnapshot> => {
		const home = currentHome();
		const activeDir = currentCwd();
		const panesAvailable = deps.panes !== undefined && deps.mux?.available() === true;
		const recentProjects =
			deps.listRecentProjects !== undefined
				? deps.listRecentProjects({ home, limit: projectLimit })
				: collectRecentProjects({ home, limit: projectLimit, sessionsPerWorkspace: 0 });
		const liveTabs = panesAvailable ? await readLiveProjectTabs(activeDir) : [];
		const needsInputRunIds = deps.getNeedsInputRunIds?.();
		return buildSidebarNavSnapshot({
			currentCwd: activeDir,
			home,
			panesAvailable,
			settingsAvailable: deps.canOpenSettings(),
			recentProjects,
			liveTabs,
			rows: deps.getRows(),
			...(needsInputRunIds !== undefined ? { needsInputRunIds } : {}),
			projectLimit,
			...(deps.runLimit !== undefined ? { runLimit: deps.runLimit } : {}),
		});
	};

	const runAction = async (action: SidebarMenuAction): Promise<SidebarActionResult> => {
		switch (action.kind) {
			case "open-project-tab":
				return { kind: "project", outcome: await openProjectInNewTab(action.dir) };
			case "focus-project-tab":
				return { kind: "project", outcome: await focusProjectTab(action) };
			case "inspect-run":
				return { kind: "run", outcome: inspectRun(action.runId) };
			case "open-settings":
				return { kind: "settings", outcome: openSettings(action.area) };
		}
	};

	return {
		readSnapshot,
		openProjectInNewTab,
		focusOrOpenProject,
		inspectRun,
		openSettings,
		runAction,
	};
}
