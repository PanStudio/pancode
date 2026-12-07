// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Opens and arranges 2 to 4 blind contender panes inside a dedicated PanCode-owned
 * `"arena"` mux tab when running under a pane host (herdr / PanTerm).
 *
 * Contender panes are opened in blind-slot order (A, B, C, D) and arranged via
 * `mux.arrangeTab` (`columns` or `grid`). PanCode owns only the panes it created
 * and closes only those panes on request.
 */
import { asciiOnly, colorDepth } from "../../core/terminal-preferences.js";
import type { MuxContract } from "../../domains/panes/contract.js";
import type { MuxTabLayout } from "../../domains/panes/types.js";
import { arenaPaneViewerCommand } from "../../domains/panes/viewer-command.js";
import { matchDir } from "../../lib/arena/store.js";
import { ARENA_LABELS } from "../../lib/arena/types.js";

const ARENA_TAB_NAME = "arena";

export interface ArenaMuxPanesController {
	available(): boolean;
	isOpen(): boolean;
	layout(): "columns" | "grid";
	open(
		dataDir: string,
		matchId: string,
		count: number,
	): Promise<{ ok: true; count: number; layout: "columns" | "grid" } | { ok: false; reason: string }>;
	cycleLayout(): Promise<{ ok: true; layout: "columns" | "grid" } | { ok: false; reason: string }>;
	close(): Promise<number>;
}

export function createArenaMuxPanesController(mux: MuxContract | null, getCwd: () => string): ArenaMuxPanesController {
	let paneIds: string[] = [];
	let tabId: string | null = null;
	let currentLayout: "columns" | "grid" = "columns";

	const liveOwnedPanes = (): string[] => {
		if (mux === null) return [];
		const owned = new Set(mux.list().map((entry) => entry.ref.paneId));
		paneIds = paneIds.filter((id) => owned.has(id));
		if (paneIds.length === 0) tabId = null;
		return paneIds;
	};

	const close = async (): Promise<number> => {
		if (mux === null) return 0;
		const ids = liveOwnedPanes();
		let closed = 0;
		for (const id of ids) {
			if (await mux.closePane(id)) closed += 1;
		}
		paneIds = [];
		tabId = null;
		if (closed > 0) await mux.focusSelf();
		return closed;
	};

	const arrange = async (layout: MuxTabLayout): Promise<{ ok: true } | { ok: false; reason: string }> => {
		if (mux === null || !mux.available()) return { ok: false, reason: "pane host is not available" };
		const result = await mux.arrangeTab({ tab: ARENA_TAB_NAME, layout });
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
			// Replace any previous match's arena panes before opening the new ones.
			await close();
			const dir = matchDir(dataDir, matchId);
			const opened: string[] = [];
			let lastRefusal: string | null = null;
			for (let slot = 0; slot < count; slot += 1) {
				const label = ARENA_LABELS[slot] ?? String(slot + 1);
				const ref = await mux.openUtilityPane({
					argv: arenaPaneViewerCommand(dir, slot, { colorDepth: colorDepth() }),
					cwd: getCwd(),
					where: "tab",
					tab: ARENA_TAB_NAME,
					name: `arena-${label.toLowerCase()}`,
					label: `arena ${label}`,
					title: `Arena ${label}`,
					purpose: "utility",
					kind: "view",
					...(asciiOnly() ? { env: { PANCODE_ASCII: "1" } } : {}),
					onFailure: (failure) => {
						lastRefusal = failure.message;
					},
				});
				if (ref === null) {
					for (const id of opened) await mux.closePane(id);
					return { ok: false, reason: lastRefusal ?? "the pane host refused to open an arena pane" };
				}
				opened.push(ref.paneId);
				tabId = ref.tabId;
			}
			paneIds = opened;
			currentLayout = count >= 4 ? "grid" : "columns";
			await arrange(currentLayout);
			if (tabId !== null) await mux.focusTab(tabId);
			return { ok: true, count: opened.length, layout: currentLayout };
		},
		async cycleLayout() {
			if (liveOwnedPanes().length < 2) return { ok: false, reason: "open arena panes first" };
			const next: "columns" | "grid" = currentLayout === "columns" ? "grid" : "columns";
			const arranged = await arrange(next);
			if (!arranged.ok) return arranged;
			currentLayout = next;
			return { ok: true, layout: next };
		},
		close,
	};
}
