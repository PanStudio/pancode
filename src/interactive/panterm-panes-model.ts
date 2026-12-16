// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pure data model for the Panes & Tabs manager overlay: builds the visible and hidden
 * surface tree, resolves session/run/side metadata, and guards hide, move, rename, and close actions.
 */

import type { SurfaceState } from "../core/views/surface-state.js";
import { decodePrintableKey, matchesKey } from "../engine/tui.js";
import type { PantermPaneRect, PantermSurface, PantermWindowSurface } from "../lib/panterm/control-types.js";
import { liveWindowFacts, type PaneSide, paneSides, type WindowMapFacts } from "../tools/window-map.js";

export type PanesManagerRowKind = "panos" | "worker" | "shell" | "dashboard" | "view" | "command" | "pane" | "tab";

export interface PanesManagerSurfaceRow {
	readonly kind: "surface";
	readonly surfaceId: string;
	readonly tabId: string;
	readonly paneId: string;
	readonly isTabRow: boolean;
	readonly nested: boolean;
	readonly treeGuide: "" | "├─ " | "└─ ";
	readonly role: PanesManagerRowKind;
	readonly title: string;
	readonly tabTitle: string;
	readonly cwd: string;
	readonly status: SurfaceState;
	readonly focused: boolean;
	readonly hidden: boolean;
	readonly floating: boolean;
	readonly exited: boolean;
	readonly exitCode?: number;
	readonly isSelf: boolean;
	readonly tabContainsSelf: boolean;
	readonly isPanosSession: boolean;
	readonly tabHasPanosSession: boolean;
	readonly side?: PaneSide;
}

export interface PanesManagerSectionRow {
	readonly kind: "section";
	readonly label: string;
}

export type PanesManagerRow = PanesManagerSurfaceRow | PanesManagerSectionRow;

export interface PanesManagerSummary {
	readonly tabCount: number;
	readonly paneCount: number;
	readonly hiddenTabCount: number;
}

export interface PanesManagerModel {
	readonly rows: ReadonlyArray<PanesManagerRow>;
	readonly selectableIndices: ReadonlyArray<number>;
	readonly selfPaneId: string | null;
	readonly selfTabId: string | null;
	readonly summary: PanesManagerSummary;
}

export interface BuildPanesManagerContext {
	readonly selfPaneId: string | null;
	readonly layout?: ReadonlyArray<PantermPaneRect>;
	readonly facts?: WindowMapFacts;
}

export type MoveDestinationId = "tab" | "right" | "down" | "float" | "parked";

export interface MoveDestinationOption {
	readonly id: MoveDestinationId;
	readonly key: string;
	readonly label: string;
	readonly disabledReason?: string;
}

export interface RenameBufferState {
	readonly tabId: string;
	readonly originalTitle: string;
	readonly value: string;
}

export type ActionGuardResult = { readonly allowed: true } | { readonly allowed: false; readonly reason: string };

type AnyPantermSurface = PantermSurface | PantermWindowSurface;

function isWindowSurface(surface: AnyPantermSurface): surface is PantermWindowSurface {
	return "place" in surface && "status" in surface;
}

function roleFromTag(tag: string | undefined): PanesManagerRowKind | null {
	if (!tag) return null;
	const parts = tag.split("/");
	if (parts[0] === "panterm" && parts[1] === "shell") return "shell";
	switch (parts[1]) {
		case "panos":
			return "panos";
		case "worker-view":
			return "worker";
		case "dashboard":
			return "dashboard";
		case "pancode-view":
			return "view";
		case "command":
			return "command";
		default:
			return null;
	}
}

function sessionFromFacts(
	pane: AnyPantermSurface,
	facts: WindowMapFacts,
): { readonly id: string; readonly state: SurfaceState } | null {
	if (pane.exited !== undefined) return null;
	const entry = { pid: pane.pid, cwd: pane.cwd } as Parameters<WindowMapFacts["sessionInPane"]>[1];
	return facts.sessionInPane(pane.id, entry);
}

const STATE_URGENCY: Readonly<Record<SurfaceState, number>> = {
	waiting: 4,
	failed: 3,
	working: 2,
	done: 1,
	idle: 0,
};

function mostUrgentState(states: ReadonlyArray<SurfaceState>): SurfaceState {
	let best: SurfaceState = "idle";
	for (const state of states) {
		if (STATE_URGENCY[state] > STATE_URGENCY[best]) best = state;
	}
	return best;
}

function resolvePaneMetadata(
	pane: AnyPantermSurface,
	selfPaneId: string | null,
	facts: WindowMapFacts,
): {
	readonly role: PanesManagerRowKind;
	readonly status: SurfaceState;
	readonly isSelf: boolean;
	readonly isPanosSession: boolean;
	readonly floating: boolean;
} {
	const isSelf = selfPaneId !== null && pane.id === selfPaneId;
	const session = sessionFromFacts(pane, facts);
	const tagRole = roleFromTag(pane.tag);
	const ref = isWindowSurface(pane) ? pane.ref : undefined;
	const runStatus = ref !== undefined ? facts.runState(ref) : null;
	const isPanosSession = isSelf || session !== null || tagRole === "panos";

	let role: PanesManagerRowKind;
	if (isPanosSession) role = "panos";
	else if (tagRole !== null) role = tagRole;
	else if (runStatus !== null) role = "worker";
	else role = "pane";

	const reported = isWindowSurface(pane) ? pane.status : undefined;
	let status: SurfaceState;
	if (reported !== undefined && reported !== "idle") status = reported;
	else if (session !== null) status = session.state;
	else if (runStatus !== null) status = runStatus;
	else if (pane.exited !== undefined) status = pane.exited.code === 0 ? "done" : "failed";
	else if (role === "command") status = "working";
	else if (reported !== undefined) status = reported;
	else status = "idle";

	const floating = isWindowSurface(pane) && pane.place === "float";
	return { role, status, isSelf, isPanosSession, floating };
}

function sortSurfaces<T extends AnyPantermSurface>(items: ReadonlyArray<T>): T[] {
	return [...items].sort((a, b) => {
		const hiddenDiff = Number(a.hidden === true) - Number(b.hidden === true);
		if (hiddenDiff !== 0) return hiddenDiff;
		if (isWindowSurface(a) && isWindowSurface(b)) {
			const winDiff = a.windowId.localeCompare(b.windowId);
			if (winDiff !== 0) return winDiff;
			return a.order - b.order;
		}
		return 0;
	});
}

function fallbackTitle(surface: AnyPantermSurface, role: PanesManagerRowKind): string {
	const trimmed = surface.title.trim();
	if (trimmed.length > 0) return trimmed;
	switch (role) {
		case "panos":
			return "PanCode";
		case "shell":
			return "Shell";
		case "worker":
			return "Worker";
		case "dashboard":
			return "Dashboard";
		case "view":
			return "View";
		case "command":
			return "Command";
		case "tab":
			return `Tab ${surface.id}`;
		case "pane":
			return `Pane ${surface.id}`;
	}
}

export function buildPanesManagerRows(
	surfaces: ReadonlyArray<AnyPantermSurface>,
	ctx: BuildPanesManagerContext,
): PanesManagerModel {
	const facts = ctx.facts ?? liveWindowFacts(() => null);
	const selfPaneId = ctx.selfPaneId;
	// Always resolve selfTabId from the live snapshot, never from PANTERM_TAB, because moving a pane changes its tab.
	const selfSurface = selfPaneId !== null ? surfaces.find((s) => s.kind === "pane" && s.id === selfPaneId) : undefined;
	const selfTabId = selfSurface?.tabId ?? null;

	const tabs: AnyPantermSurface[] = [];
	const panesByTab = new Map<string, AnyPantermSurface[]>();
	let paneCount = 0;

	for (const surface of surfaces) {
		if (surface.kind === "tab") {
			tabs.push(surface);
		} else {
			paneCount += 1;
			const list = panesByTab.get(surface.tabId) ?? [];
			list.push(surface);
			panesByTab.set(surface.tabId, list);
		}
	}

	const sortedTabs = sortSurfaces(tabs);
	const hiddenTabCount = sortedTabs.filter((tab) => tab.hidden === true).length;

	// Build neighbour side badges for panes sharing selfTabId.
	const rects: PantermPaneRect[] = [];
	for (const surface of surfaces) {
		if (surface.kind === "pane" && isWindowSurface(surface) && surface.rect !== undefined) {
			rects.push(surface.rect);
		}
	}
	const effectiveRects = rects.length > 0 ? rects : (ctx.layout ?? []);
	const sameTabPaneIds = new Set(selfTabId !== null ? (panesByTab.get(selfTabId) ?? []).map((pane) => pane.id) : []);
	const sides =
		selfPaneId !== null && effectiveRects.length > 0
			? paneSides(selfPaneId, sameTabPaneIds, effectiveRects)
			: new Map<string, PaneSide>();

	const rows: PanesManagerRow[] = [];
	const selectableIndices: number[] = [];
	let hiddenHeaderInserted = false;

	for (const tab of sortedTabs) {
		const isTabHidden = tab.hidden === true;
		if (isTabHidden && !hiddenHeaderInserted) {
			hiddenHeaderInserted = true;
			rows.push({ kind: "section", label: "Hidden tabs" });
		}

		const panes = sortSurfaces(panesByTab.get(tab.id) ?? []);
		const paneMetas = panes.map((pane) => ({
			pane,
			meta: resolvePaneMetadata(pane, selfPaneId, facts),
		}));
		const tabHasPanosSession = paneMetas.some((entry) => entry.meta.isPanosSession);
		const tabContainsSelf = paneMetas.some((entry) => entry.meta.isSelf);
		const hasFloat = paneMetas.some((entry) => entry.meta.floating);
		const rawTabTitle = tab.title.trim();

		if (paneMetas.length === 1 && !hasFloat) {
			const sole = paneMetas[0];
			if (sole !== undefined) {
				const { pane, meta } = sole;
				const title = rawTabTitle.length > 0 ? rawTabTitle : fallbackTitle(pane, meta.role);
				const side = sides.get(pane.id);
				selectableIndices.push(rows.length);
				rows.push({
					kind: "surface",
					surfaceId: tab.id,
					tabId: tab.id,
					paneId: pane.id,
					isTabRow: true,
					nested: false,
					treeGuide: "",
					role: meta.role,
					title,
					tabTitle: rawTabTitle,
					cwd: pane.cwd,
					status: meta.status,
					focused: tab.focused || pane.focused,
					hidden: isTabHidden || pane.hidden === true,
					floating: false,
					exited: pane.exited !== undefined,
					...(pane.exited !== undefined ? { exitCode: pane.exited.code } : {}),
					isSelf: meta.isSelf,
					tabContainsSelf,
					isPanosSession: meta.isPanosSession,
					tabHasPanosSession,
					...(side !== undefined ? { side } : {}),
				});
				continue;
			}
		}

		// Multi-pane tab, tab with floating panes, or empty tab: render tab row + nested pane rows.
		const activePane = paneMetas.find((entry) => entry.pane.focused) ?? paneMetas[0];
		const tabStatus =
			isWindowSurface(tab) && tab.status !== "idle"
				? tab.status
				: mostUrgentState(paneMetas.map((entry) => entry.meta.status));
		const tabRole: PanesManagerRowKind = tabHasPanosSession ? "panos" : (activePane?.meta.role ?? "tab");
		const tabTitle = rawTabTitle.length > 0 ? rawTabTitle : fallbackTitle(tab, tabRole);

		selectableIndices.push(rows.length);
		rows.push({
			kind: "surface",
			surfaceId: tab.id,
			tabId: tab.id,
			paneId: activePane?.pane.id ?? tab.id,
			isTabRow: true,
			nested: false,
			treeGuide: "",
			role: tabRole,
			title: tabTitle,
			tabTitle: rawTabTitle,
			cwd: activePane?.pane.cwd ?? tab.cwd,
			status: tabStatus,
			focused: tab.focused,
			hidden: isTabHidden,
			floating: false,
			exited: paneMetas.length > 0 && paneMetas.every((entry) => entry.pane.exited !== undefined),
			isSelf: false,
			tabContainsSelf,
			isPanosSession: tabHasPanosSession,
			tabHasPanosSession,
		});

		for (let i = 0; i < paneMetas.length; i += 1) {
			const entry = paneMetas[i];
			if (entry === undefined) continue;
			const { pane, meta } = entry;
			const side = sides.get(pane.id);
			const paneTitle = fallbackTitle(pane, meta.role);
			selectableIndices.push(rows.length);
			rows.push({
				kind: "surface",
				surfaceId: pane.id,
				tabId: tab.id,
				paneId: pane.id,
				isTabRow: false,
				nested: true,
				treeGuide: i === paneMetas.length - 1 ? "└─ " : "├─ ",
				role: meta.role,
				title: paneTitle,
				tabTitle: rawTabTitle,
				cwd: pane.cwd,
				status: meta.status,
				focused: tab.focused && pane.focused,
				hidden: isTabHidden || pane.hidden === true,
				floating: meta.floating,
				exited: pane.exited !== undefined,
				...(pane.exited !== undefined ? { exitCode: pane.exited.code } : {}),
				isSelf: meta.isSelf,
				tabContainsSelf,
				isPanosSession: meta.isPanosSession,
				tabHasPanosSession,
				...(side !== undefined ? { side } : {}),
			});
		}
	}

	return {
		rows,
		selectableIndices,
		selfPaneId,
		selfTabId,
		summary: {
			tabCount: sortedTabs.length,
			paneCount,
			hiddenTabCount,
		},
	};
}

export function buildMoveDestinations(
	row: PanesManagerSurfaceRow,
	selfPaneId: string | null,
	selfTabId: string | null,
): ReadonlyArray<MoveDestinationOption> {
	const isSelfPane = selfPaneId !== null && row.paneId === selfPaneId;
	const canSplitSelf = selfPaneId !== null && !isSelfPane;
	const canFloatSelf = selfTabId !== null && !isSelfPane;
	const hideBlocked = row.isPanosSession || (row.isTabRow && row.tabHasPanosSession);

	return [
		{ id: "tab", key: "1", label: "New tab" },
		{
			id: "right",
			key: "2",
			label: "Split right of current pane",
			...(!canSplitSelf
				? {
						disabledReason: selfPaneId === null ? "Current pane unknown" : "Cannot split current pane beside itself",
					}
				: {}),
		},
		{
			id: "down",
			key: "3",
			label: "Split below current pane",
			...(!canSplitSelf
				? {
						disabledReason: selfPaneId === null ? "Current pane unknown" : "Cannot split current pane below itself",
					}
				: {}),
		},
		{
			id: "float",
			key: "4",
			label: "Float over current tab",
			...(!canFloatSelf
				? {
						disabledReason: selfTabId === null ? "Current tab unknown" : "Cannot float current pane over itself",
					}
				: {}),
		},
		{
			id: "parked",
			key: "5",
			label: "Hidden (parked tab)",
			...(hideBlocked ? { disabledReason: "PanCode sessions stay visible" } : {}),
		},
	];
}

export function guardHideToggle(row: PanesManagerSurfaceRow): ActionGuardResult {
	if (row.hidden) return { allowed: true };
	if (row.isPanosSession || (row.isTabRow && row.tabHasPanosSession)) {
		return {
			allowed: false,
			reason: "Cannot hide a PanCode session tab — sessions stay visible so they can ask for input.",
		};
	}
	return { allowed: true };
}

export function guardCloseSurface(row: PanesManagerSurfaceRow): ActionGuardResult {
	if (row.isSelf) {
		return { allowed: false, reason: "Cannot close your current PanCode pane from here." };
	}
	if (row.isTabRow && row.tabContainsSelf) {
		return { allowed: false, reason: "Cannot close the tab containing your current PanCode pane." };
	}
	return { allowed: true };
}

export function createRenameBuffer(row: PanesManagerSurfaceRow): RenameBufferState {
	return {
		tabId: row.tabId,
		originalTitle: row.tabTitle,
		value: row.tabTitle,
	};
}

export function applyRenameInput(state: RenameBufferState, data: string): RenameBufferState | null {
	if (matchesKey(data, "backspace")) {
		if (state.value.length === 0) return state;
		const chars = [...state.value];
		chars.pop();
		return { ...state, value: chars.join("") };
	}
	if (matchesKey(data, "ctrl+u")) {
		return { ...state, value: "" };
	}
	const printable = decodePrintableKey(data);
	if (printable !== undefined) {
		return { ...state, value: state.value + printable };
	}
	if (data.length > 0 && [...data].every((ch) => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127)) {
		return { ...state, value: state.value + data };
	}
	return null;
}
