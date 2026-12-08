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

/**
 * Overlays that hold read-only inspection state with no hidden text-input or
 * confirmation sub-prompts. Overlays that can hold active edits or armed prompts
 * (`tasks`, `memory`, `view`, `settings`, and all modal prompts) are never left
 * unless the caller explicitly certifies them safe via `isOverlaySafeToLeave`.
 */
const DEFAULT_SAFE_READONLY_OVERLAYS: ReadonlySet<OverlayState> = new Set<OverlayState>([
	"board",
	"collectives",
	"context-view",
	"usage",
]);

const PANCODE_HANDOFF_LABEL = `pancode${PANE_HANDOFF_LABEL_SUFFIX}`;
const OUTSIDE_PANE_HOST_REASON = "PanCode is not running inside its pane host";
const DEFAULT_PROJECT_LIMIT = 8;

export type SidebarProjectActionResult =
	| { status: "opened"; dir: string; paneId: string | null; tab?: string; name?: string; focused: boolean }
	| { status: "focused"; kind: "self" | "pane"; dir: string; tabId?: string; paneId?: string; name?: string }
	| { status: "closed"; dir: string; tabId: string; paneId: string; reason: string }
	| { status: "stale"; reason: string }
	| { status: "blocked"; reason: string }
	| { status: "refused"; reason: string }
	| { status: "unavailable"; reason: string };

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
	| { kind: "project"; outcome: SidebarProjectActionResult }
	| { kind: "run"; outcome: SidebarInspectRunResult }
	| { kind: "settings"; outcome: SidebarSettingsActionResult };

export interface SidebarNavControllerDeps {
	getCwd: () => string;
	getHome?: () => string;
	getRows: () => ReadonlyArray<DispatchBoardRow>;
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
	panes?: Pick<PanesOperations, "handoff">;
	mux?: Pick<
		MuxContract,
		"available" | "detection" | "ownedTabs" | "list" | "isParked" | "liveSnapshot" | "focusPane" | "focusSelf"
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
	/** Open a foreground sibling PanCode tab for `dir` in the bound pane host without replacing this session. */
	openProjectInNewTab(dir: string): Promise<SidebarProjectActionResult>;
	/** Focus a verified live PanCode pane for `dir`, or open a new tab only when a fresh snapshot confirms none is open. */
	focusOrOpenProject(dir: string): Promise<SidebarProjectActionResult>;
	/** Select and inspect exact `runId` in PanCode's Fleet Runs view, failing closed if exact selection is unavailable. */
	inspectRun(runId: string): SidebarInspectRunResult;
	/** Open PanCode's existing Settings overlay without duplicating settings or bypassing active prompts. */
	openSettings(area?: SettingsSectionId): SidebarSettingsActionResult;
	/** Single dispatcher shared by keyboard paths and PanCode contextual menus. */
	runAction(action: SidebarMenuAction): Promise<SidebarActionResult>;
}

/** Expand leading `~` without trimming path bytes (POSIX directories may differ by leading/trailing spaces). */
function expandHomePath(raw: string, home: string, platform: NodeJS.Platform = process.platform): string {
	if (raw === "~") return home;
	if (raw.startsWith("~/") || (platform === "win32" && raw.startsWith("~\\"))) {
		const rest = raw.slice(2).replace(platform === "win32" ? /^[/\\]+/u : /^\/+/u, "");
		return rest.length > 0 ? path.resolve(home, rest) : home;
	}
	return raw;
}

/** Strict peer identity check: only PanCode-owned `pancode handoff` peer panes match. */
function isPancodePeerRecord(record: MuxPaneRecord): boolean {
	return record.label === PANCODE_HANDOFF_LABEL && (record.kind === undefined || record.kind === "peer");
}

function canonicalOrResolved(dir: string): string {
	return existingProjectDir(dir) ?? path.resolve(dir);
}

function noHostProjectReason(dir: string, home: string): string {
	const shown = sanitizeCallTargetText(displayProjectPath(dir, home));
	return `No pane host is active in this session. Open another terminal in ${shown} and run \`pancode\`.`;
}

/**
 * True only when this session has no bound pane host at all (plain terminal,
 * editor, SSH, tmux, or panes-off). A session bound to PanCode's pane host
 * whose transport degraded or failed boot ping returns false so actions never
 * misreport host unavailability as a focused local pane.
 */
function isUnboundPlainTerminal(mux: SidebarNavControllerDeps["mux"]): boolean {
	if (mux === undefined) return true;
	const detection = mux.detection();
	const hasHostBinding =
		(detection.socketPath ?? null) !== null ||
		(detection.server ?? null) !== null ||
		(detection.self?.paneId ?? null) !== null ||
		(detection.self?.tabId ?? null) !== null ||
		(detection.self?.workspaceId ?? null) !== null;
	if (hasHostBinding) return false;
	return detection.reason === OUTSIDE_PANE_HOST_REASON;
}

function unavailableHostReason(mux: SidebarNavControllerDeps["mux"], dir: string, home: string): string {
	return isUnboundPlainTerminal(mux) ? noHostProjectReason(dir, home) : "The pane host is no longer reachable.";
}

type LiveTabsReadResult = { status: "ok"; tabs: SidebarLiveProjectTab[] } | { status: "unreachable" };

/** Create the shared, layout-independent Sidebar C controller for one interactive session. */
export function createSidebarNavController(deps: SidebarNavControllerDeps): SidebarNavController {
	// Remembers canonical dirs for PanCode tabs created via this controller only while the host reports pane.cwd === null.
	const rememberedTabCwds = new Map<string, string>();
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

	const resolveTargetDir = (rawDir: string): { ok: true; dir: string } | { ok: false; reason: string } => {
		if (rawDir.length === 0 || rawDir.includes("\0")) {
			return { ok: false, reason: "Folder path cannot be empty." };
		}
		const expanded = expandHomePath(rawDir, currentHome());
		const candidate = path.isAbsolute(expanded) ? expanded : path.resolve(currentCwd(), expanded);
		const canonical = existingProjectDir(candidate);
		if (canonical === null) {
			return {
				ok: false,
				reason: `Folder does not exist or is not a directory: ${sanitizeCallTargetText(rawDir)}`,
			};
		}
		return { ok: true, dir: canonical };
	};

	const livePaneCanonicalDir = (paneId: string, liveCwd: string | null): string | null => {
		if (liveCwd !== null) {
			rememberedTabCwds.delete(paneId);
			return existingProjectDir(liveCwd);
		}
		const remembered = rememberedTabCwds.get(paneId);
		return remembered === undefined ? null : existingProjectDir(remembered);
	};

	const readLiveProjectTabs = async (activeDir: string): Promise<LiveTabsReadResult> => {
		const mux = deps.mux;
		if (!mux?.available()) {
			rememberedTabCwds.clear();
			return { status: "unreachable" };
		}
		const snapshot = await mux.liveSnapshot();
		if (snapshot === null) return { status: "unreachable" };
		const liveOwnedRecords = mux.list();
		const liveIds = new Set(liveOwnedRecords.map((record) => record.ref.paneId));
		for (const paneId of rememberedTabCwds.keys()) {
			if (!liveIds.has(paneId)) rememberedTabCwds.delete(paneId);
		}
		const self = mux.detection().self;
		const tabs: SidebarLiveProjectTab[] = [];
		const snapshotTabs = new Map(snapshot.tabs.map((tab) => [tab.tabId, tab]));
		const snapshotPanes = new Map(snapshot.panes.map((pane) => [pane.paneId, pane]));
		const selfPane = self.paneId !== null ? snapshotPanes.get(self.paneId) : undefined;
		if (self.tabId !== null && self.paneId !== null && selfPane !== undefined && selfPane.tabId === self.tabId) {
			const selfTab = snapshotTabs.get(self.tabId);
			tabs.push({
				dir: activeDir,
				tabId: self.tabId,
				paneId: self.paneId,
				name: selfTab?.label || path.basename(activeDir) || activeDir,
				focused: selfTab?.focused ?? snapshot.focusedTabId === self.tabId,
				isSelf: true,
			});
		}
		const ownedTabsById = new Map(mux.ownedTabs().map((tab) => [tab.tabId, tab]));
		for (const record of liveOwnedRecords) {
			if (!isPancodePeerRecord(record)) continue;
			const paneId = record.ref.paneId;
			if (mux.isParked(paneId)) continue;
			const livePane = snapshotPanes.get(paneId);
			if (livePane === undefined) continue;
			const tabId = livePane.tabId;
			if (tabId === self.tabId) continue;
			const ownedTab = ownedTabsById.get(tabId);
			if (ownedTab === undefined) continue;
			const canonical = livePaneCanonicalDir(paneId, livePane.cwd);
			if (canonical === null) continue;
			const liveTab = snapshotTabs.get(tabId);
			tabs.push({
				dir: canonical,
				tabId,
				paneId,
				name: ownedTab.name || liveTab?.label || path.basename(canonical) || canonical,
				focused: liveTab?.focused ?? snapshot.focusedTabId === tabId,
				isSelf: false,
			});
		}
		return { status: "ok", tabs };
	};

	const focusSelfVerified = async (
		dir: string,
		expected?: { tabId: string; paneId: string | null },
	): Promise<SidebarProjectActionResult> => {
		const mux = deps.mux;
		if (!mux?.available()) {
			if (
				!isUnboundPlainTerminal(mux) ||
				(expected !== undefined && (expected.tabId !== "self" || expected.paneId !== null))
			) {
				return { status: "unavailable", reason: "The pane host is no longer reachable." };
			}
			return { status: "focused", kind: "self", dir };
		}
		const snapshot = await mux.liveSnapshot();
		if (snapshot === null) {
			return { status: "unavailable", reason: "Could not reach the pane host to verify the current PanCode pane." };
		}
		const self = mux.detection().self;
		const selfPane = self.paneId !== null ? snapshot.panes.find((pane) => pane.paneId === self.paneId) : undefined;
		if (self.paneId === null || selfPane === undefined || (self.tabId !== null && selfPane.tabId !== self.tabId)) {
			return { status: "stale", reason: "Current PanCode pane is not present in its expected tab." };
		}
		if (
			expected !== undefined &&
			((expected.tabId !== "self" && self.tabId !== expected.tabId) ||
				(expected.paneId !== null && self.paneId !== expected.paneId))
		) {
			return { status: "stale", reason: "Current PanCode pane identity changed." };
		}
		const postAwaitBlocked = modalInputBlocker("focusing the current PanCode pane");
		if (postAwaitBlocked !== null) return { status: "blocked", reason: postAwaitBlocked };
		const focused = await mux.focusSelf();
		return focused
			? {
					status: "focused",
					kind: "self",
					dir,
					...(self.tabId !== null ? { tabId: self.tabId } : {}),
					paneId: self.paneId,
				}
			: { status: "unavailable", reason: "Could not focus the current PanCode pane." };
	};

	const openProjectInNewTab = async (dir: string): Promise<SidebarProjectActionResult> => {
		const blocked = modalInputBlocker("opening a project tab");
		if (blocked !== null) return { status: "blocked", reason: blocked };
		const resolved = resolveTargetDir(dir);
		if (!resolved.ok) return { status: "refused", reason: resolved.reason };
		const mux = deps.mux;
		const panes = deps.panes;
		if (!mux?.available()) {
			return { status: "unavailable", reason: unavailableHostReason(mux, resolved.dir, currentHome()) };
		}
		if (!panes) {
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
		// Focus only the owned PanCode pane id we created, never a whole tab by name, and never steal focus from a modal that arrived mid-handoff.
		const canFocusNow = result.paneId !== null && modalInputBlocker("focusing the new project tab") === null;
		const focused = canFocusNow && result.paneId !== null ? await mux.focusPane(result.paneId) : false;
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
		const blocked = modalInputBlocker("switching tabs");
		if (blocked !== null) return { status: "blocked", reason: blocked };
		const resolved = resolveTargetDir(target.dir);
		if (!resolved.ok) return { status: "refused", reason: resolved.reason };
		if (target.isSelf) {
			if (resolved.dir !== currentCwd()) {
				return { status: "stale", reason: "Current session workspace changed." };
			}
			return focusSelfVerified(resolved.dir, { tabId: target.tabId, paneId: target.paneId });
		}
		const mux = deps.mux;
		if (!mux?.available()) {
			return { status: "unavailable", reason: unavailableHostReason(mux, resolved.dir, currentHome()) };
		}
		if (target.paneId === null) {
			return { status: "stale", reason: "Target project tab has no owned PanCode pane id to focus." };
		}
		const snapshot = await mux.liveSnapshot();
		if (snapshot === null) {
			return { status: "unavailable", reason: "Could not reach the pane host to verify the target pane." };
		}
		const record = mux.list().find((entry) => entry.ref.paneId === target.paneId);
		if (record === undefined) {
			rememberedTabCwds.delete(target.paneId);
			return {
				status: "closed",
				dir: resolved.dir,
				tabId: target.tabId,
				paneId: target.paneId,
				reason: "Target project pane is no longer open.",
			};
		}
		if (!isPancodePeerRecord(record)) {
			return { status: "stale", reason: "Target pane is not an owned PanCode peer pane." };
		}
		const livePane = snapshot.panes.find((pane) => pane.paneId === target.paneId);
		if (livePane === undefined) {
			rememberedTabCwds.delete(target.paneId);
			return {
				status: "closed",
				dir: resolved.dir,
				tabId: target.tabId,
				paneId: target.paneId,
				reason: "Target project pane is no longer live.",
			};
		}
		if (mux.isParked(target.paneId)) {
			return { status: "stale", reason: "Target PanCode pane is parked." };
		}
		const selfTabId = mux.detection().self.tabId;
		const ownedTab = mux.ownedTabs().find((tab) => tab.tabId === livePane.tabId);
		if (ownedTab === undefined || livePane.tabId !== target.tabId || livePane.tabId === selfTabId) {
			return { status: "stale", reason: "Target PanCode pane moved out of its owned project tab." };
		}
		const liveDir = livePaneCanonicalDir(target.paneId, livePane.cwd);
		if (liveDir !== resolved.dir) {
			return { status: "stale", reason: "Target PanCode pane workspace changed." };
		}
		const postAwaitBlocked = modalInputBlocker("switching tabs");
		if (postAwaitBlocked !== null) return { status: "blocked", reason: postAwaitBlocked };
		// Focus only the verified matching PanCode pane; never focus a whole mixed tab or spawn a duplicate on failure.
		const focused = await mux.focusPane(target.paneId);
		return focused
			? {
					status: "focused",
					kind: "pane",
					dir: resolved.dir,
					tabId: ownedTab.tabId,
					paneId: target.paneId,
					name: ownedTab.name,
				}
			: { status: "unavailable", reason: `Could not focus the PanCode pane in tab '${ownedTab.name}'.` };
	};

	const focusOrOpenProject = async (dir: string): Promise<SidebarProjectActionResult> => {
		const blocked = modalInputBlocker("opening or switching project tabs");
		if (blocked !== null) return { status: "blocked", reason: blocked };
		const resolved = resolveTargetDir(dir);
		if (!resolved.ok) return { status: "refused", reason: resolved.reason };
		const activeDir = currentCwd();
		if (resolved.dir === activeDir) {
			return focusSelfVerified(resolved.dir);
		}
		const mux = deps.mux;
		if (!mux?.available()) {
			return { status: "unavailable", reason: unavailableHostReason(mux, resolved.dir, currentHome()) };
		}
		const live = await readLiveProjectTabs(activeDir);
		if (live.status === "unreachable") {
			// Never spawn a duplicate tab when the host did not answer whether one is already open.
			return { status: "unavailable", reason: "Could not reach the pane host to check open project tabs." };
		}
		const postAwaitBlocked = modalInputBlocker("opening or switching project tabs");
		if (postAwaitBlocked !== null) return { status: "blocked", reason: postAwaitBlocked };
		const matches = live.tabs.filter((tab) => !tab.isSelf && tab.dir === resolved.dir);
		const match = matches.find((tab) => tab.focused) ?? matches[0];
		if (match !== undefined) {
			const focused = await mux.focusPane(match.paneId);
			return focused
				? {
						status: "focused",
						kind: "pane",
						dir: resolved.dir,
						tabId: match.tabId,
						paneId: match.paneId,
						name: match.name,
					}
				: { status: "unavailable", reason: `Could not focus the PanCode pane in tab '${match.name}'.` };
		}
		return openProjectInNewTab(resolved.dir);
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

	const readSnapshot = async (): Promise<SidebarNavSnapshot> => {
		const home = currentHome();
		const activeDir = currentCwd();
		const muxAvailable = deps.mux?.available() === true;
		const recentProjects =
			deps.listRecentProjects !== undefined
				? deps.listRecentProjects({ home, limit: projectLimit })
				: collectRecentProjects({ home, limit: projectLimit, sessionsPerWorkspace: 0 });
		const live = muxAvailable ? await readLiveProjectTabs(activeDir) : null;
		const panesAvailable = deps.panes !== undefined && live?.status === "ok";
		const needsInputRunIds = deps.getNeedsInputRunIds?.();
		return buildSidebarNavSnapshot({
			currentCwd: activeDir,
			home,
			panesAvailable,
			settingsAvailable: deps.canOpenSettings(),
			runSelectionAvailable: deps.selectRun !== undefined,
			recentProjects,
			liveTabs: live?.status === "ok" ? live.tabs : [],
			rows: deps.getRows(),
			...(needsInputRunIds !== undefined ? { needsInputRunIds } : {}),
			projectLimit,
			...(deps.runLimit !== undefined ? { runLimit: deps.runLimit } : {}),
		});
	};

	const runAction = async (action: SidebarMenuAction): Promise<SidebarActionResult> => {
		switch (action.kind) {
			case "focus-or-open-project":
				return { kind: "project", outcome: await focusOrOpenProject(action.dir) };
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
