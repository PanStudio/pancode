// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { PARKING_TAB_LABEL } from "../../domains/panes/dock-controller.js";
import type { MuxContract, MuxOwnedTab, MuxPaneRecord } from "../../domains/panes/index.js";
import {
	PANE_LAYOUTS,
	type PanesArrangeResult,
	type PanesBoardController,
	type PanesCloseResult,
	type PanesDockReport,
	type PanesFocusResult,
	type PanesFullInventory,
	type PanesInventoryPane,
	type PanesInventoryTab,
	type PanesOperations,
	type PanesParkResult,
	type PanesResizeResult,
	type PanesWakeResult,
	type PanesWatchController,
	type PanesYaziController,
	type PanesZoomResult,
} from "../../domains/panes/operations.js";

const PANE_NAME_MAX_CHARS = 48;
const RESERVED_PANE_NAMES = new Set(["self", "all"]);

/** Validate a Panos-supplied pane or tab name. */
export function validatePaneName(raw: string): { ok: true; name: string } | { ok: false; reason: string } {
	const name = raw.trim();
	if (name.length === 0) return { ok: false, reason: "name must not be empty" };
	if (name.length > PANE_NAME_MAX_CHARS) {
		return { ok: false, reason: `name must be at most ${PANE_NAME_MAX_CHARS} characters` };
	}
	if ([...name].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)) {
		return { ok: false, reason: "name must not contain control characters" };
	}
	if (RESERVED_PANE_NAMES.has(name.toLowerCase())) {
		return { ok: false, reason: `'${name}' is a reserved target name` };
	}
	return { ok: true, name };
}

/** Resolve and validate a pane working directory. */
export function resolvePaneCwd(
	requested: string | undefined,
	baseCwd: string,
): { ok: true; cwd: string } | { ok: false; reason: string } {
	if (requested === undefined) return { ok: true, cwd: baseCwd };
	try {
		const resolved = realpathSync(isAbsolute(requested) ? requested : resolve(baseCwd, requested));
		if (!statSync(resolved).isDirectory()) throw new Error("not a directory");
		return { ok: true, cwd: resolved };
	} catch {
		return { ok: false, reason: `workspace path is not an existing directory: ${requested}` };
	}
}

/** Canonical human-facing name of an owned pane record. */
export function paneDisplayName(record: MuxPaneRecord): string {
	return record.name ?? (record.purpose === "watch" ? "workers" : record.label);
}

/** Match an owned pane by exact name, case-insensitive name, id, label substring, or purpose; newest first. */
export function matchNamedPane(owned: ReadonlyArray<MuxPaneRecord>, target: string): MuxPaneRecord | null {
	const trimmed = target.trim();
	if (trimmed.length === 0) return null;
	const needle = trimmed.toLowerCase();
	const newestFirst = [...owned].reverse();
	return (
		newestFirst.find((record) => paneDisplayName(record) === trimmed) ??
		newestFirst.find((record) => paneDisplayName(record).toLowerCase() === needle) ??
		newestFirst.find((record) => record.ref.paneId.toLowerCase() === needle) ??
		newestFirst.find((record) => record.label.toLowerCase().includes(needle)) ??
		newestFirst.find((record) => record.purpose === needle) ??
		null
	);
}

function matchOwnedTab(tabs: ReadonlyArray<MuxOwnedTab>, target: string): MuxOwnedTab | null {
	const trimmed = target.trim();
	if (trimmed.length === 0) return null;
	const needle = trimmed.toLowerCase();
	return tabs.find((tab) => tab.name === trimmed) ?? tabs.find((tab) => tab.name.toLowerCase() === needle) ?? null;
}

export interface PanesLayoutOperationsContext {
	mux: MuxContract;
	unavailableReason: () => string;
	docks: () => Promise<ReadonlyArray<PanesDockReport>>;
	getYazi: () => PanesYaziController | null;
	getWatch: () => PanesWatchController | null;
	getBoard: () => PanesBoardController | null;
}

export function createPanesLayoutOperations(
	ctx: PanesLayoutOperationsContext,
): Pick<PanesOperations, "inventory" | "focus" | "resize" | "zoom" | "arrange" | "park" | "wake" | "close"> {
	const closeOwnedPane = async (record: MuxPaneRecord): Promise<boolean> => {
		const name = paneDisplayName(record);
		const yazi = ctx.getYazi();
		if (name === "files" && yazi?.isOpen()) return await yazi.close();
		const watch = ctx.getWatch();
		if (record.purpose === "watch" && watch?.isOpen()) return await watch.close();
		const board = ctx.getBoard();
		if (record.purpose === "board" && board && board.visibility() !== "closed") return await board.close();
		return await ctx.mux.closePane(record.ref.paneId);
	};

	return {
		async inventory(): Promise<PanesFullInventory> {
			const available = ctx.mux.available();
			const docks = available ? await ctx.docks() : [];
			if (!available) return { available: false, docks, tabs: [], panes: [] };
			const snapshot = await ctx.mux.liveSnapshot();
			const selfTabId = ctx.mux.detection().self.tabId;
			const ownedTabs = ctx.mux.ownedTabs();
			const tabNameById = new Map<string, string>();
			for (const tab of ownedTabs) tabNameById.set(tab.tabId, tab.name);
			const tabs: PanesInventoryTab[] = [];
			if (snapshot) {
				for (const tab of snapshot.tabs) {
					if (tab.label === PARKING_TAB_LABEL) continue;
					const owned = tabNameById.get(tab.tabId);
					const name = owned ?? (tab.tabId === selfTabId ? tab.label || "main" : tab.label || `tab-${tab.number}`);
					if (!tabNameById.has(tab.tabId)) tabNameById.set(tab.tabId, name);
					if (owned !== undefined || tab.tabId === selfTabId) {
						tabs.push({ name, focused: tab.focused, paneCount: tab.paneCount });
					}
				}
			} else {
				for (const tab of ownedTabs) tabs.push({ name: tab.name, focused: false, paneCount: 0 });
			}
			const panes: PanesInventoryPane[] = [];
			for (const record of ctx.mux.list()) {
				const parked = ctx.mux.isParked(record.ref.paneId);
				const name = paneDisplayName(record);
				const tab = parked ? "parked" : (tabNameById.get(record.ref.tabId) ?? "main");
				panes.push({
					name,
					kind: record.kind ?? (record.purpose === "utility" ? "utility" : "view"),
					tab,
					visibility: parked ? "parked" : "visible",
					status: "running",
					focused: !parked && snapshot?.focusedPaneId === record.ref.paneId,
				});
			}
			for (const exited of ctx.mux.exitedPanes()) {
				panes.push({
					name: exited.name,
					kind: exited.kind,
					tab: exited.tabName,
					visibility: "parked",
					status: "exited",
					focused: false,
				});
			}
			return { available: true, docks, tabs, panes };
		},

		async focus(target: string): Promise<PanesFocusResult> {
			if (!ctx.mux.available()) return { status: "unavailable", reason: ctx.unavailableReason() };
			const trimmed = target.trim();
			if (trimmed.toLowerCase() === "self") {
				const ok = await ctx.mux.focusSelf();
				return ok
					? { status: "focused", kind: "self", name: "PanCode" }
					: { status: "unavailable", reason: "could not focus PanCode" };
			}
			const pane = matchNamedPane(ctx.mux.list(), trimmed);
			if (pane) {
				const name = paneDisplayName(pane);
				if (ctx.mux.isParked(pane.ref.paneId)) {
					return { status: "refused", reason: `pane '${name}' is parked; call action=wake before focusing it` };
				}
				await ctx.mux.unzoomSelf();
				const ok = await ctx.mux.focusPane(pane.ref.paneId);
				return ok
					? { status: "focused", kind: "pane", name }
					: { status: "unavailable", reason: `could not focus pane '${name}'` };
			}
			// Reconcile owned tabs before focusing one.
			await ctx.mux.liveSnapshot();
			const tab = matchOwnedTab(ctx.mux.ownedTabs(), trimmed);
			if (tab) {
				const ok = await ctx.mux.focusTab(tab.tabId);
				return ok
					? { status: "focused", kind: "tab", name: tab.name }
					: { status: "unavailable", reason: `could not focus tab '${tab.name}'` };
			}
			return { status: "not-found", target: trimmed };
		},

		async resize(target: string, share: number): Promise<PanesResizeResult> {
			if (!ctx.mux.available()) return { status: "unavailable", reason: ctx.unavailableReason() };
			if (!Number.isFinite(share) || share <= 0.05 || share >= 0.95) {
				return { status: "refused", reason: "share must be a number between 0.05 and 0.95" };
			}
			const pane = matchNamedPane(ctx.mux.list(), target);
			if (!pane) return { status: "not-found", target: target.trim() };
			const name = paneDisplayName(pane);
			const ok = await ctx.mux.resizePane(pane.ref.paneId, share);
			if (!ok) {
				return { status: "refused", reason: `pane '${name}' cannot be resized (it may be the only pane in its tab)` };
			}
			return { status: "resized", name, share };
		},

		async zoom(target: string, mode: "on" | "off" | "toggle" = "toggle"): Promise<PanesZoomResult> {
			if (!ctx.mux.available()) return { status: "unavailable", reason: ctx.unavailableReason() };
			const trimmed = target.trim();
			if (trimmed.toLowerCase() === "self") {
				const ok = await ctx.mux.zoomSelf(mode);
				return ok
					? { status: "zoomed", paneId: "self", label: "PanCode", name: "PanCode", mode }
					: { status: "unavailable", reason: "could not change zoom on PanCode" };
			}
			const match = matchNamedPane(ctx.mux.list(), trimmed.length === 0 ? "workers" : trimmed);
			if (!match) return { status: "not-found", target: trimmed.length === 0 ? "workers" : trimmed };
			const name = paneDisplayName(match);
			if (ctx.mux.isParked(match.ref.paneId)) {
				return { status: "unavailable", reason: `pane '${name}' is parked; wake it before zooming` };
			}
			const changed = await ctx.mux.zoomPane(match.ref.paneId, mode);
			if (!changed) {
				return { status: "unavailable", reason: `could not change zoom on pane '${name}'` };
			}
			return { status: "zoomed", paneId: match.ref.paneId, label: match.label, name, mode };
		},

		async arrange(request): Promise<PanesArrangeResult> {
			if (!ctx.mux.available()) return { status: "unavailable", reason: ctx.unavailableReason() };
			if (!(PANE_LAYOUTS as ReadonlyArray<string>).includes(request.layout)) {
				return { status: "refused", reason: `layout must be one of ${PANE_LAYOUTS.join(", ")}` };
			}
			const result = await ctx.mux.arrangeTab({
				...(request.tab !== undefined ? { tab: request.tab } : {}),
				layout: request.layout,
			});
			if (!result.ok) {
				if (request.tab !== undefined && result.reason.startsWith("no tab named")) {
					return { status: "not-found", target: request.tab };
				}
				return { status: "refused", reason: result.reason };
			}
			return { status: "arranged", count: result.count, layout: request.layout, tab: result.tab };
		},

		async park(target: string): Promise<PanesParkResult> {
			if (!ctx.mux.available()) return { status: "unavailable", reason: ctx.unavailableReason() };
			const pane = matchNamedPane(ctx.mux.list(), target);
			if (!pane) return { status: "not-found", target: target.trim() };
			const name = paneDisplayName(pane);
			const yazi = ctx.getYazi();
			if (name === "files" && yazi?.isOpen()) {
				const res = await yazi.hide();
				return res.status === "hidden" ? { status: "parked", name } : { status: "refused", reason: res.reason };
			}
			const watch = ctx.getWatch();
			if (pane.purpose === "watch" && watch?.isOpen()) {
				return (await watch.hide())
					? { status: "parked", name }
					: { status: "refused", reason: "could not park the workers pane" };
			}
			const board = ctx.getBoard();
			if (pane.purpose === "board" && board && board.visibility() !== "closed") {
				return (await board.hide())
					? { status: "parked", name }
					: { status: "refused", reason: "could not park the board pane" };
			}
			const ok = await ctx.mux.parkPane(pane.ref.paneId);
			return ok ? { status: "parked", name } : { status: "refused", reason: `could not park pane '${name}'` };
		},

		async wake(target: string): Promise<PanesWakeResult> {
			if (!ctx.mux.available()) return { status: "unavailable", reason: ctx.unavailableReason() };
			const pane = matchNamedPane(ctx.mux.list(), target);
			if (!pane) return { status: "not-found", target: target.trim() };
			const name = paneDisplayName(pane);
			if (!ctx.mux.isParked(pane.ref.paneId)) return { status: "woken", name };
			const watch = ctx.getWatch();
			if (pane.purpose === "watch" && watch?.isOpen()) {
				return (await watch.ensureOpen())
					? { status: "woken", name }
					: { status: "refused", reason: "could not wake the workers pane" };
			}
			const board = ctx.getBoard();
			if (pane.purpose === "board" && board && board.visibility() !== "closed") {
				return (await board.ensureOpen())
					? { status: "woken", name }
					: { status: "refused", reason: "could not wake the board pane" };
			}
			const ok = await ctx.mux.wakePane(pane.ref.paneId);
			return ok ? { status: "woken", name } : { status: "refused", reason: `could not wake pane '${name}'` };
		},

		async close(target: string): Promise<PanesCloseResult> {
			if (!ctx.mux.available()) return { status: "unavailable", reason: ctx.unavailableReason() };
			const trimmed = target.trim();
			if (trimmed === "all") {
				const labels: string[] = [];
				for (const tab of [...ctx.mux.ownedTabs()]) {
					if (await ctx.mux.closeTab(tab.tabId)) labels.push(tab.name);
				}
				for (const record of [...ctx.mux.list()]) {
					if (await closeOwnedPane(record)) labels.push(paneDisplayName(record));
				}
				for (const exited of [...ctx.mux.exitedPanes()]) {
					if (ctx.mux.forgetExited(exited.name)) labels.push(exited.name);
				}
				return { status: "closed", closed: labels.length, labels };
			}
			const pane = matchNamedPane(ctx.mux.list(), trimmed);
			if (pane) {
				const name = paneDisplayName(pane);
				const closed = await closeOwnedPane(pane);
				return closed
					? { status: "closed", closed: 1, labels: [name], kind: "pane" }
					: { status: "not-found", target: trimmed };
			}
			await ctx.mux.liveSnapshot();
			const tab = matchOwnedTab(ctx.mux.ownedTabs(), trimmed);
			if (tab) {
				const closed = await ctx.mux.closeTab(tab.tabId);
				return closed
					? { status: "closed", closed: 1, labels: [tab.name], kind: "tab" }
					: { status: "not-found", target: trimmed };
			}
			if (ctx.mux.forgetExited(trimmed)) {
				return { status: "closed", closed: 1, labels: [trimmed], kind: "pane" };
			}
			return { status: "not-found", target: trimmed };
		},
	};
}
