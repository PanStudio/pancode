// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * Programmatic in-TUI panel router (Chat | Agents | Tasks | Board | Views).
 *
 * Mounts PanCode's internal inspection and work surfaces behind one persistent
 * top navigation contract while keeping transactional modals (permissions,
 * ask_user, auth, settings, pickers) strictly uninterruptible.
 */

import type { OverlayState } from "./overlay-key-routing.js";

export type PanelId = "chat" | "agents" | "tasks" | "board" | "views";

interface PanelTabSpec {
	readonly id: PanelId;
	readonly label: string;
	readonly index: 1 | 2 | 3 | 4 | 5;
}

export const PANEL_TABS: ReadonlyArray<PanelTabSpec> = [
	{ id: "chat", label: "Chat", index: 1 },
	{ id: "agents", label: "Agents", index: 2 },
	{ id: "tasks", label: "Tasks", index: 3 },
	{ id: "board", label: "Board", index: 4 },
	{ id: "views", label: "Views", index: 5 },
];

const PANEL_OVERLAY_STATES: ReadonlySet<OverlayState> = new Set<OverlayState>([
	"dispatch-board",
	"collectives",
	"tasks",
	"board",
	"view",
	"memory",
	"context-view",
	"usage",
]);

function isBoardFilter(initialFilter: string | undefined): boolean {
	const trimmed = (initialFilter ?? "").trim().toLowerCase();
	if (trimmed === "board") return true;
	const colon = trimmed.indexOf(":");
	return colon >= 0 && trimmed.slice(0, colon).trim() === "board";
}

export interface PanelRouterDeps {
	getOverlayState: () => OverlayState;
	/** Guard leaving the current panel when pending modal/search/inline input owns focus. */
	canLeaveCurrent?: (state: OverlayState) => boolean;
	closeOverlay: () => void;
	openAgents: () => void;
	openTasks: () => void;
	openBoard: () => void;
	openViews: () => void;
	onPanelChanged?: (panel: PanelId) => void;
}

export interface PanelRouter {
	/** Active top-bar panel derived from live overlay state and board/views selection. */
	activePanel(): PanelId;
	/** True while the screen is on Chat or an internal panel, never over a blocking modal. */
	canSwitch(): boolean;
	/** Jump directly to `panel`; returns false when a blocking modal holds the screen. */
	select(panel: PanelId): boolean;
	/** Record how `/view` opened so Board vs Views highlights accurately. */
	noteViewOpened(initialFilter?: string): void;
}

export function createPanelRouter(deps: PanelRouterDeps): PanelRouter {
	let viewPanelKind: "board" | "views" = "views";
	let lastPanel: PanelId = "chat";

	const canSwitch = (): boolean => {
		const state = deps.getOverlayState();
		if (state !== "closed" && !PANEL_OVERLAY_STATES.has(state)) return false;
		return deps.canLeaveCurrent?.(state) !== false;
	};

	const activePanel = (): PanelId => {
		const state = deps.getOverlayState();
		if (state === "closed") {
			if (lastPanel !== "chat") viewPanelKind = "views";
			lastPanel = "chat";
			return "chat";
		}
		if (state === "dispatch-board" || state === "collectives") {
			lastPanel = "agents";
			return "agents";
		}
		if (state === "tasks") {
			lastPanel = "tasks";
			return "tasks";
		}
		if (state === "board") {
			lastPanel = "board";
			return "board";
		}
		if (state === "view") {
			lastPanel = viewPanelKind;
			return viewPanelKind;
		}
		if (state === "memory" || state === "context-view" || state === "usage") {
			lastPanel = "views";
			return "views";
		}
		return lastPanel;
	};

	const isAlreadyAt = (target: PanelId, state: OverlayState): boolean => {
		switch (target) {
			case "chat":
				return state === "closed";
			case "agents":
				return state === "dispatch-board";
			case "tasks":
				return state === "tasks";
			case "board":
				return state === "board";
			case "views":
				return state === "view" && viewPanelKind === "views";
		}
	};

	const select = (target: PanelId): boolean => {
		if (!canSwitch()) return false;
		const state = deps.getOverlayState();
		if (isAlreadyAt(target, state)) return true;
		if (state !== "closed") deps.closeOverlay();
		// Closing a panel retries any parked approval card; never clobber a card that just opened.
		if (deps.getOverlayState() !== "closed") return true;
		switch (target) {
			case "chat":
				viewPanelKind = "views";
				lastPanel = "chat";
				break;
			case "agents":
				deps.openAgents();
				lastPanel = "agents";
				break;
			case "tasks":
				deps.openTasks();
				lastPanel = "tasks";
				break;
			case "board":
				viewPanelKind = "views";
				deps.openBoard();
				lastPanel = "board";
				break;
			case "views":
				viewPanelKind = "views";
				deps.openViews();
				lastPanel = "views";
				break;
		}
		deps.onPanelChanged?.(target);
		return true;
	};

	return {
		activePanel,
		canSwitch,
		select,
		noteViewOpened(initialFilter?: string): void {
			viewPanelKind = isBoardFilter(initialFilter) ? "board" : "views";
		},
	};
}
