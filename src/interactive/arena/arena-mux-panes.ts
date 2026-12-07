// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Opens and arranges 2 to 4 blind contender panes inside a dedicated PanCode-owned
 * `"arena"` mux tab when running under a pane host (herdr / PanTerm).
 *
 * Contender panes are opened in blind-slot order (A, B, C, D) and arranged via
 * `mux.arrangeTab` (`columns`, `grid`, or `rows`). PanCode owns only the panes it
 * created, tracks them across host `pane.move` ID rewrites and overlay reopens, and
 * closes only those panes on request.
 */
import { asciiOnly, colorDepth } from "../../core/terminal-preferences.js";
import type { MuxContract } from "../../domains/panes/contract.js";
import type { MuxPaneRecord, MuxTabLayout } from "../../domains/panes/types.js";
import { arenaPaneViewerCommand } from "../../domains/panes/viewer-command.js";
import { matchDir } from "../../lib/arena/store.js";
import { ARENA_LABELS } from "../../lib/arena/types.js";

const ARENA_TAB_NAME = "arena";
const ARENA_DOCK_KEY_PREFIX = "arena:";
const ARENA_PANE_NAMES = new Set(ARENA_LABELS.map((label) => `arena-${label.toLowerCase()}`));

type ArenaMuxLayout = "columns" | "grid" | "rows";

let openGeneration = 0;

function layoutCycleForCount(count: number): ReadonlyArray<ArenaMuxLayout> {
	if (count === 2) return ["columns", "rows"];
	if (count >= 4) return ["grid", "columns", "rows"];
	return ["columns", "grid", "rows"];
}

export interface ArenaMuxPanesController {
	available(): boolean;
	isOpen(): boolean;
	layout(): ArenaMuxLayout;
	open(
		dataDir: string,
		matchId: string,
		count: number,
	): Promise<{ ok: true; count: number; layout: ArenaMuxLayout; warning?: string } | { ok: false; reason: string }>;
	cycleLayout(): Promise<{ ok: true; layout: ArenaMuxLayout } | { ok: false; reason: string }>;
	close(): Promise<number>;
}

export function createArenaMuxPanesController(mux: MuxContract | null, getCwd: () => string): ArenaMuxPanesController {
	let trackedPaneIds = new Set<string>();
	let trackedKeys = new Set<string>();
	let trackedNames = new Set<string>();
	let trackedTabId: string | null = null;
	let currentLayout: ArenaMuxLayout = "columns";
	let inFlight = false;

	const clearTracking = (): void => {
		trackedPaneIds = new Set<string>();
		trackedKeys = new Set<string>();
		trackedNames = new Set<string>();
		trackedTabId = null;
	};

	const findSurvivingArenaPanes = (entries: ReadonlyArray<MuxPaneRecord>): MuxPaneRecord[] => {
		if (mux === null) return [];
		const arenaTab = mux.ownedTabs().find((tab) => tab.name.toLowerCase() === ARENA_TAB_NAME) ?? null;
		return entries.filter(
			(entry) =>
				entry.dockKey?.startsWith(ARENA_DOCK_KEY_PREFIX) === true ||
				(arenaTab !== null &&
					entry.ref.tabId === arenaTab.tabId &&
					entry.kind === "view" &&
					entry.name !== undefined &&
					ARENA_PANE_NAMES.has(entry.name.toLowerCase())),
		);
	};

	const liveOwnedPanes = (): string[] => {
		if (mux === null) {
			clearTracking();
			return [];
		}
		const all = mux.list();
		if (trackedKeys.size > 0 || trackedPaneIds.size > 0) {
			const matched = all.filter(
				(entry) =>
					(entry.dockKey !== undefined && trackedKeys.has(entry.dockKey)) ||
					(trackedTabId !== null &&
						entry.ref.tabId === trackedTabId &&
						entry.name !== undefined &&
						trackedNames.has(entry.name)) ||
					trackedPaneIds.has(entry.ref.paneId),
			);
			if (matched.length === 0) {
				clearTracking();
				return [];
			}
			trackedPaneIds = new Set(matched.map((entry) => entry.ref.paneId));
			trackedTabId = matched[0]?.ref.tabId ?? trackedTabId;
			return matched.map((entry) => entry.ref.paneId);
		}
		const surviving = findSurvivingArenaPanes(all);
		if (surviving.length === 0) return [];
		trackedPaneIds = new Set(surviving.map((entry) => entry.ref.paneId));
		trackedKeys = new Set(surviving.map((entry) => entry.dockKey).filter((key): key is string => key !== undefined));
		trackedNames = new Set(surviving.map((entry) => entry.name).filter((name): name is string => name !== undefined));
		trackedTabId = surviving[0]?.ref.tabId ?? null;
		currentLayout = surviving.length >= 4 ? "grid" : "columns";
		return surviving.map((entry) => entry.ref.paneId);
	};

	const targetTabName = (): string => {
		if (mux !== null && trackedTabId !== null) {
			const owned = mux.ownedTabs().find((tab) => tab.tabId === trackedTabId);
			if (owned) return owned.name;
		}
		return ARENA_TAB_NAME;
	};

	const closeInternal = async (): Promise<number> => {
		if (mux === null) return 0;
		const ids = liveOwnedPanes();
		let closed = 0;
		for (const id of ids) {
			if (await mux.closePane(id)) closed += 1;
		}
		// Keep tracking accurate if any pane failed to close rather than silently dropping it.
		liveOwnedPanes();
		if (closed > 0) await mux.focusSelf();
		return closed;
	};

	const arrange = async (layout: MuxTabLayout): Promise<{ ok: true } | { ok: false; reason: string }> => {
		if (mux === null || !mux.available()) return { ok: false, reason: "pane host is not available" };
		const result = await mux.arrangeTab({ tab: targetTabName(), layout });
		// Refresh tracked pane IDs after pane.move rewrites during tab arrangement.
		liveOwnedPanes();
		return result.ok ? { ok: true } : { ok: false, reason: result.reason };
	};

	return {
		available: () => mux?.available() === true,
		isOpen: () => liveOwnedPanes().length > 0,
		layout: () => currentLayout,
		async open(dataDir: string, matchId: string, count: number) {
			if (mux === null || !mux.available()) {
				return { ok: false, reason: "no pane host is connected; arena is already running side by side in this TUI" };
			}
			if (count < 1) {
				return { ok: false, reason: "no contenders to open in mux panes" };
			}
			if (inFlight) {
				return { ok: false, reason: "arena mux panes are already updating" };
			}
			inFlight = true;
			try {
				// Replace any previous match's arena panes before opening the new ones.
				await closeInternal();
				const dir = matchDir(dataDir, matchId);
				openGeneration += 1;
				const batch = `${process.pid}-${openGeneration}`;
				const openedIds: string[] = [];
				const openedKeys: string[] = [];
				const openedNames: string[] = [];
				let openedTabId: string | null = null;
				let lastRefusal: string | null = null;
				for (let slot = 0; slot < count; slot += 1) {
					const label = ARENA_LABELS[slot] ?? String(slot + 1);
					const paneName = `arena-${label.toLowerCase()}`;
					const dockKey = `${ARENA_DOCK_KEY_PREFIX}${batch}:${slot}`;
					const ref = await mux.openUtilityPane({
						argv: arenaPaneViewerCommand(dir, slot, { colorDepth: colorDepth() }),
						cwd: getCwd(),
						where: "tab",
						tab: ARENA_TAB_NAME,
						name: paneName,
						label: `arena ${label}`,
						title: `Arena ${label}`,
						purpose: "utility",
						kind: "view",
						dockKey,
						...(asciiOnly() ? { env: { PANCODE_ASCII: "1" } } : {}),
						onFailure: (failure) => {
							lastRefusal = failure.message;
						},
					});
					if (ref === null) {
						for (const id of openedIds) await mux.closePane(id);
						liveOwnedPanes();
						return { ok: false, reason: lastRefusal ?? "the pane host refused to open an arena pane" };
					}
					openedIds.push(ref.paneId);
					openedKeys.push(dockKey);
					openedNames.push(paneName);
					openedTabId = ref.tabId;
				}
				trackedPaneIds = new Set(openedIds);
				trackedKeys = new Set(openedKeys);
				trackedNames = new Set(openedNames);
				trackedTabId = openedTabId;
				const desiredLayout: ArenaMuxLayout = openedIds.length >= 4 ? "grid" : "columns";
				let warning: string | undefined;
				if (openedIds.length >= 2) {
					const arranged = await arrange(desiredLayout);
					if (arranged.ok) {
						currentLayout = desiredLayout;
					} else {
						currentLayout = "columns";
						warning = arranged.reason;
					}
				} else {
					currentLayout = "columns";
				}
				if (trackedTabId !== null) await mux.focusTab(trackedTabId);
				return {
					ok: true,
					count: openedIds.length,
					layout: currentLayout,
					...(warning !== undefined ? { warning } : {}),
				};
			} finally {
				inFlight = false;
			}
		},
		async cycleLayout() {
			if (inFlight) return { ok: false, reason: "arena mux panes are already updating" };
			const live = liveOwnedPanes();
			if (live.length < 2) return { ok: false, reason: "open arena panes first" };
			const cycle = layoutCycleForCount(live.length);
			const idx = cycle.indexOf(currentLayout);
			const next = cycle[(idx + 1) % cycle.length] ?? "columns";
			inFlight = true;
			try {
				const arranged = await arrange(next);
				if (!arranged.ok) return arranged;
				currentLayout = next;
				return { ok: true, layout: next };
			} finally {
				inFlight = false;
			}
		},
		async close() {
			if (inFlight) return 0;
			inFlight = true;
			try {
				return await closeInternal();
			} finally {
				inFlight = false;
			}
		},
	};
}
