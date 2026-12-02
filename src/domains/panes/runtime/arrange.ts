// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Live-process-preserving tab arrangement.
 *
 * herdr's `layout.apply` destroys a tab's panes and spawns fresh shells, which
 * would kill running processes (including PanCode itself). Arranging instead
 * moves every pane after the first into a temporary tab and back into the
 * target tab with exact split directions and ratios, so every PID survives.
 */

import { clampPaneShare, PARKING_TAB_LABEL } from "../dock-controller.js";
import type { MuxClient } from "../socket-client.js";
import {
	findOwnedTabByName,
	MuxError,
	type MuxOwnedTab,
	type MuxPaneKind,
	type MuxPaneRef,
	type MuxSnapshot,
	type MuxTabLayout,
} from "../types.js";
import { METADATA_SOURCE, type MuxRuntimeContext, pruneOwnedTabs } from "./context.js";

const ARRANGE_STAGING_LABEL = "pancode arrange";
const MAIN_SHARE = 0.55;

export interface ArrangeMoveStep {
	paneId: string;
	targetPaneId: string;
	direction: "right" | "down";
	/** Wire ratio for `pane.move`: share the target (first child) keeps. */
	ratio: number;
}

/**
 * Pure placement plan for panes `[p0, p1, ..., p_{n-1}]` once `p0` is alone in
 * the target tab. Each move splits an already-placed pane so every step builds
 * the target tree in one pass with equal shares across siblings.
 */
function planTabArrange(paneIds: ReadonlyArray<string>, layout: MuxTabLayout): ArrangeMoveStep[] {
	const n = paneIds.length;
	if (n < 2) return [];
	const p0 = paneIds[0] as string;
	const steps: ArrangeMoveStep[] = [];
	if (layout === "columns" || layout === "rows") {
		const direction = layout === "columns" ? "right" : "down";
		for (let i = 1; i < n; i += 1) {
			steps.push({
				paneId: paneIds[i] as string,
				targetPaneId: paneIds[i - 1] as string,
				direction,
				ratio: 1 / (n - i + 1),
			});
		}
		return steps;
	}
	if (layout === "main-left" || layout === "main-top") {
		const mainDir = layout === "main-left" ? "right" : "down";
		const stackDir = layout === "main-left" ? "down" : "right";
		steps.push({ paneId: paneIds[1] as string, targetPaneId: p0, direction: mainDir, ratio: MAIN_SHARE });
		for (let i = 2; i < n; i += 1) {
			steps.push({
				paneId: paneIds[i] as string,
				targetPaneId: paneIds[i - 1] as string,
				direction: stackDir,
				ratio: 1 / (n - i + 1),
			});
		}
		return steps;
	}
	// grid: partition into rows of ceil(sqrt(n)) columns, stack row anchors vertically, then split each row horizontally.
	const cols = Math.ceil(Math.sqrt(n));
	const rows: string[][] = [];
	for (let offset = 0; offset < n; offset += cols) rows.push(paneIds.slice(offset, offset + cols));
	for (let r = 1; r < rows.length; r += 1) {
		steps.push({
			paneId: rows[r]?.[0] as string,
			targetPaneId: rows[r - 1]?.[0] as string,
			direction: "down",
			ratio: 1 / (rows.length - r + 1),
		});
	}
	for (const row of rows) {
		for (let c = 1; c < row.length; c += 1) {
			steps.push({
				paneId: row[c] as string,
				targetPaneId: row[c - 1] as string,
				direction: "right",
				ratio: 1 / (row.length - c + 1),
			});
		}
	}
	return steps;
}

export type ArrangeTabResult = { ok: true; count: number; tab: string } | { ok: false; reason: string };

/**
 * Rearrange all live panes in `tabId` (or PanCode's own tab when omitted).
 * Refuses any tab that holds panes PanCode neither is nor created.
 */
async function arrangeTabImpl(
	ctx: MuxRuntimeContext,
	live: MuxClient,
	target: { tabId: string; tabName: string; samplePaneId: string; layout: MuxTabLayout },
): Promise<ArrangeTabResult> {
	const { anchorPaneId, registry, followMove, log } = ctx;
	const geometry = await live.paneLayout(target.samplePaneId);
	const liveIds = geometry.panes.map((entry) => entry.paneId);
	for (const paneId of liveIds) {
		if (paneId !== anchorPaneId && !registry.owns(paneId)) {
			return { ok: false, reason: "cannot arrange a tab containing panes PanCode did not open" };
		}
	}
	if (liveIds.length < 2) {
		return { ok: true, count: liveIds.length, tab: target.tabName };
	}
	// Anchor pane comes first so PanCode stays main in main-left/main-top and never leaves its tab.
	const registryOrder = new Map(registry.list().map((entry, idx) => [entry.ref.paneId, idx]));
	const ordered = [...liveIds].sort((a, b) => {
		if (a === anchorPaneId) return -1;
		if (b === anchorPaneId) return 1;
		return (registryOrder.get(a) ?? Number.MAX_SAFE_INTEGER) - (registryOrder.get(b) ?? Number.MAX_SAFE_INTEGER);
	});
	const keep = ordered[0] as string;
	const moving = ordered.slice(1);
	if (geometry.zoomed) {
		await live.paneZoom(keep, "off").catch(() => undefined);
	}
	const currentId = new Map<string, string>(ordered.map((id) => [id, id]));
	const staged = new Set<string>();
	let stagingTabId: string | null = null;
	const trackMove = (orig: string, ref: MuxPaneRef, previousPaneId: string): void => {
		currentId.set(orig, ref.paneId);
		if (orig !== anchorPaneId) followMove(previousPaneId, ref);
	};
	try {
		for (const orig of moving) {
			const moved = await live.paneMove({
				paneId: currentId.get(orig) as string,
				destination:
					stagingTabId === null
						? { type: "new_tab", label: ARRANGE_STAGING_LABEL }
						: { type: "tab", tabId: stagingTabId, split: "down" },
				focus: false,
			});
			if (!moved.changed) {
				log("debug", `mux arrange stage declined: ${moved.reason ?? "no reason given"}`);
				throw new Error("could not arrange the tab");
			}
			stagingTabId ??= moved.pane.tabId;
			trackMove(orig, moved.pane, moved.previousPaneId);
			staged.add(orig);
		}
		for (const step of planTabArrange(ordered, target.layout)) {
			const paneId = currentId.get(step.paneId) as string;
			const targetPaneId = currentId.get(step.targetPaneId) as string;
			const moved = await live.paneMove({
				paneId,
				destination: {
					type: "tab",
					tabId: geometry.tabId,
					split: step.direction,
					targetPaneId,
					ratio: step.ratio,
				},
				focus: false,
			});
			if (!moved.changed) {
				log("debug", `mux arrange place declined: ${moved.reason ?? "no reason given"}`);
				throw new Error("could not arrange the tab");
			}
			trackMove(step.paneId, moved.pane, moved.previousPaneId);
			staged.delete(step.paneId);
		}
	} catch (error) {
		log("debug", `mux arrange failed: ${error instanceof Error ? error.message : String(error)}`);
		// Best-effort recovery: return any pane still sitting in the staging tab.
		for (const orig of [...staged]) {
			try {
				const moved = await live.paneMove({
					paneId: currentId.get(orig) as string,
					destination: { type: "tab", tabId: geometry.tabId, split: "right", targetPaneId: currentId.get(keep) as string },
					focus: false,
				});
				if (moved.changed) {
					trackMove(orig, moved.pane, moved.previousPaneId);
					staged.delete(orig);
				}
			} catch (recoverError) {
				log(
					"debug",
					`mux arrange recovery skipped: ${recoverError instanceof Error ? recoverError.message : String(recoverError)}`,
				);
			}
		}
		return { ok: false, reason: "could not arrange the tab" };
	}
	await live.paneResize({ paneId: currentId.get(keep) as string, direction: "right", amount: 0 }).catch(() => undefined);
	return { ok: true, count: ordered.length, tab: target.tabName };
}

export interface MuxCloseTabResult {
	closedTab: boolean;
	closedPanes: ReadonlyArray<string>;
	keptForeign: boolean;
}

export interface MuxTabLayoutOps {
	zoomSelf(mode: "on" | "off" | "toggle"): Promise<boolean>;
	resizePane(
		paneId: string,
		share: number,
	): Promise<{ ok: true; share: number; capped?: boolean } | { ok: false; reason?: string }>;
	parkPane(paneId: string): Promise<boolean>;
	wakePane(
		paneId: string,
		options?: { onRefused?: (reason: string) => void },
	): Promise<{ ok: true; share?: number; capped?: boolean } | { ok: false }>;
	isParked(paneId: string): boolean;
	arrangeTab(request: { tab?: string; layout: MuxTabLayout }): Promise<ArrangeTabResult>;
	ownedTabs(): ReadonlyArray<MuxOwnedTab>;
	parkedTabNames(): ReadonlyArray<string>;
	parkedPaneIdsForTab(tabId: string | null, tabName: string): ReadonlyArray<string>;
	focusTab(tabId: string): Promise<boolean>;
	renameTab(tabId: string, name: string): Promise<boolean>;
	renamePane(paneId: string, name: string): Promise<boolean>;
	closeTab(tabId: string): Promise<MuxCloseTabResult>;
	liveSnapshot(): Promise<MuxSnapshot | null>;
	exitedPanes(): ReadonlyArray<{ name: string; kind: MuxPaneKind; tabName: string }>;
	forgetExited(name: string): boolean;
}

/** Tab ownership, live snapshot, resize, park/wake, rename and arrange operations for `createMuxRuntime`. */
export function createTabLayoutOps(ctx: MuxRuntimeContext): MuxTabLayoutOps {
	const { detection, registry, anchorPaneId, docks, anchorlessParked, ownedTabs, exitedPanes, attempt, followMove } =
		ctx;
	return {
		async zoomSelf(mode: "on" | "off" | "toggle"): Promise<boolean> {
			if (anchorPaneId === null) return false;
			return await attempt(
				"zoomSelf",
				async (live) => {
					await live.paneZoom(anchorPaneId, mode);
					return true;
				},
				false,
			);
		},

		async resizePane(
			paneId: string,
			share: number,
		): Promise<{ ok: true; share: number; capped?: boolean } | { ok: false; reason?: string }> {
			if (!registry.owns(paneId)) return { ok: false };
			if (docks) return await attempt("resizePane", () => docks.resizePane(paneId, share), { ok: false });
			const parked = anchorlessParked.get(paneId);
			if (!parked) return { ok: false };
			const clamped = clampPaneShare(share);
			parked.share = clamped;
			return { ok: true, share: clamped };
		},

		async parkPane(paneId: string): Promise<boolean> {
			if (!registry.owns(paneId)) return false;
			if (docks) {
				return await attempt(
					"parkPane",
					async () => {
						const ref = await docks.parkPane(paneId);
						if (ref === null) return false;
						followMove(paneId, ref);
						return true;
					},
					false,
				);
			}
			if (anchorlessParked.has(paneId)) return true;
			return await attempt(
				"parkPane",
				async (live) => {
					const existing = anchorlessParked.values().next().value;
					const moved = await live.paneMove({
						paneId,
						destination: existing
							? { type: "tab", tabId: existing.tabId, split: "down" }
							: { type: "new_tab", label: PARKING_TAB_LABEL },
						focus: false,
					});
					if (!moved.changed) return false;
					anchorlessParked.set(moved.pane.paneId, { tabId: moved.pane.tabId, share: 0.5 });
					followMove(paneId, moved.pane);
					return true;
				},
				false,
			);
		},

		async wakePane(
			paneId: string,
			wakeOptions?: { onRefused?: (reason: string) => void },
		): Promise<{ ok: true; share?: number; capped?: boolean } | { ok: false }> {
			if (!registry.owns(paneId)) return { ok: false };
			if (docks) {
				return await attempt(
					"wakePane",
					async () => {
						const result = await docks.wakePane(paneId, wakeOptions);
						if (result === null) return { ok: false };
						followMove(paneId, result.ref);
						return {
							ok: true,
							...(result.share !== undefined ? { share: result.share } : {}),
							...(result.capped === true ? { capped: true } : {}),
						};
					},
					{ ok: false },
				);
			}
			const parked = anchorlessParked.get(paneId);
			if (!parked) return { ok: false };
			return await attempt(
				"wakePane",
				async (live) => {
					const current = await live.paneCurrent();
					const moved = await live.paneMove({
						paneId,
						destination:
							current.tabId !== parked.tabId && registry.owns(current.paneId)
								? {
										type: "tab",
										tabId: current.tabId,
										split: "right",
										targetPaneId: current.paneId,
										ratio: 1 - parked.share,
									}
								: { type: "new_tab", workspaceId: current.workspaceId },
						focus: false,
					});
					if (!moved.changed) return { ok: false };
					anchorlessParked.delete(paneId);
					followMove(paneId, moved.pane);
					return { ok: true, share: parked.share };
				},
				{ ok: false },
			);
		},

		isParked(paneId: string): boolean {
			return (docks?.isParked(paneId) ?? false) || anchorlessParked.has(paneId);
		},

		async arrangeTab(request): Promise<ArrangeTabResult> {
			return await attempt<ArrangeTabResult>(
				"arrangeTab",
				async (live) => {
					const workspaceId = detection.self.workspaceId ?? (await live.paneCurrent()).workspaceId;
					const liveTabs = await live.tabList(workspaceId);
					pruneOwnedTabs(ownedTabs, liveTabs);
					if (request.tab !== undefined) {
						const owned = findOwnedTabByName(ownedTabs.values(), request.tab);
						if (!owned) return { ok: false, reason: `no tab named '${request.tab}'` };
						const panes = await live.paneList(workspaceId);
						const sample = panes.find((entry) => entry.tabId === owned.tabId);
						if (!sample) return { ok: false, reason: `tab '${owned.name}' has no live panes` };
						return await arrangeTabImpl(ctx, live, {
							tabId: owned.tabId,
							tabName: owned.name,
							samplePaneId: sample.paneId,
							layout: request.layout,
						});
					}
					const anchor = anchorPaneId ?? (await live.paneCurrent()).paneId;
					const geo = await live.paneLayout(anchor);
					const tabLabel = liveTabs.find((entry) => entry.tabId === geo.tabId)?.label || "main";
					return await arrangeTabImpl(ctx, live, {
						tabId: geo.tabId,
						tabName: tabLabel,
						samplePaneId: anchor,
						layout: request.layout,
					});
				},
				{ ok: false, reason: "the pane host is not reachable" },
			);
		},

		ownedTabs(): ReadonlyArray<MuxOwnedTab> {
			return [...ownedTabs.values()];
		},

		parkedTabNames(): ReadonlyArray<string> {
			return docks?.parkedTabNames() ?? [];
		},

		parkedPaneIdsForTab(tabId: string | null, tabName: string): ReadonlyArray<string> {
			return docks?.parkedPaneIdsForTab(tabId, tabName) ?? [];
		},

		async focusTab(tabId: string): Promise<boolean> {
			if (!ownedTabs.has(tabId)) return false;
			return await attempt(
				"focusTab",
				async (live) => {
					await live.tabFocus(tabId);
					return true;
				},
				false,
			);
		},

		async renameTab(tabId: string, name: string): Promise<boolean> {
			const owned = ownedTabs.get(tabId);
			if (!owned) return false;
			return await attempt(
				"renameTab",
				async (live) => {
					const previousName = owned.name;
					await live.tabRename(tabId, name);
					ownedTabs.set(tabId, { ...owned, name });
					docks?.noteTabRenamed(previousName, name);
					for (const [key, exited] of exitedPanes) {
						if (exited.tabName === previousName) exitedPanes.set(key, { ...exited, tabName: name });
					}
					return true;
				},
				false,
			);
		},

		async renamePane(paneId: string, name: string): Promise<boolean> {
			if (!registry.owns(paneId)) return false;
			return await attempt(
				"renamePane",
				async (live) => {
					await live.paneRename(paneId, name);
					await live.paneReportMetadata({ paneId, source: METADATA_SOURCE, title: name }).catch(() => undefined);
					const current = registry.byPaneId(paneId);
					if (!current) return false;
					registry.record({ ...current, name });
					return true;
				},
				false,
			);
		},

		async closeTab(tabId: string): Promise<MuxCloseTabResult> {
			const closedPanes: string[] = [];
			const unconfirmed: MuxCloseTabResult = { closedTab: false, closedPanes, keptForeign: false };
			const owned = ownedTabs.get(tabId);
			if (!owned) return unconfirmed;
			return await attempt<MuxCloseTabResult>(
				"closeTab",
				async (live) => {
					const livePanes = (await live.paneList(owned.workspaceId)).filter((pane) => pane.tabId === tabId);
					const ownedLiveIds = livePanes.filter((pane) => registry.owns(pane.paneId)).map((pane) => pane.paneId);
					const parkedIds = (docks?.parkedPaneIdsForTab(tabId, owned.name) ?? []).filter((id) => registry.owns(id));
					for (const paneId of new Set([...ownedLiveIds, ...parkedIds])) {
						const record = registry.byPaneId(paneId);
						try {
							await live.paneClose(paneId);
						} catch (error) {
							if (!(error instanceof MuxError && error.kind === "not_found")) throw error;
						}
						registry.forget(paneId);
						docks?.notePaneGone(paneId);
						anchorlessParked.delete(paneId);
						if (record) {
							const displayName = record.name ?? record.label;
							closedPanes.push(displayName);
							exitedPanes.delete(displayName.toLowerCase());
						}
					}
					for (const [key, exited] of exitedPanes) {
						if (exited.tabName.toLowerCase() === owned.name.toLowerCase()) exitedPanes.delete(key);
					}
					// The host removes an empty tab. Never close it wholesale: another pane can arrive during the loop.
					const after = await live.snapshot();
					const closedTab = !after.tabs.some((tab) => tab.tabId === tabId);
					const remaining = after.panes.filter((pane) => pane.tabId === tabId);
					if (!remaining.some((pane) => registry.owns(pane.paneId))) ownedTabs.delete(tabId);
					return {
						closedTab,
						closedPanes,
						keptForeign: remaining.some((pane) => !registry.owns(pane.paneId)),
					};
				},
				unconfirmed,
			);
		},

		async liveSnapshot(): Promise<MuxSnapshot | null> {
			return await attempt(
				"liveSnapshot",
				async (live) => {
					const snap = await live.snapshot();
					pruneOwnedTabs(ownedTabs, snap.tabs);
					return snap;
				},
				null,
			);
		},

		exitedPanes(): ReadonlyArray<{ name: string; kind: MuxPaneKind; tabName: string }> {
			return [...exitedPanes.values()];
		},

		forgetExited(name: string): boolean {
			return exitedPanes.delete(name.trim().toLowerCase());
		},
	};
}
