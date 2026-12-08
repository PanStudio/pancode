// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { TaskBoardStore } from "../domains/session/task-board.js";
import { taskBoardCounts } from "../domains/session/task-board.js";
import type { TUI } from "../engine/tui.js";
import { isHelperRun } from "../session-control/worker-stream.js";
import type { ContextActivitySnapshot } from "./context-activity.js";
import type { DispatchBoardRow } from "./dispatch-row-model.js";

interface InteractiveTickerHandle {
	unref?(): void;
}

interface InteractiveDispatchStore {
	activeRows(): ReadonlyArray<DispatchBoardRow>;
	/** Active workers and running plans, when the store tracks plans. */
	liveRows?(): ReadonlyArray<DispatchBoardRow>;
	reconcile(): void;
}

interface InteractiveContextActivityStore {
	active(): boolean;
	current(): ContextActivitySnapshot | null;
}

export interface InteractiveTickersDeps {
	tui: Pick<TUI, "requestRender" | "showOverlay"> & { terminal: Pick<TUI["terminal"], "columns" | "rows"> };
	dispatchBoardStore: InteractiveDispatchStore;
	contextActivityStore: InteractiveContextActivityStore;
	getOverlayState: () => string;
	isFooterExpanded: () => boolean;
	/** Bound to TaskBoardStore.cachedSnapshot; repaint must never fold the session ledger. */
	getTaskBoard?: TaskBoardStore["cachedSnapshot"];
	/** Periodic refresh hook while the Agents hub is open (polls coding-peer states). */
	onDispatchBoardTick?: () => void;
	/** Fast feed.jsonl poll while full-panel takeover is active; returns true when the stream advanced. */
	pollDispatchFeed?: () => boolean;
	/** True while the Agents panel is showing a live-feed takeover so feed polling runs at 250ms cadence. */
	isDispatchTakeoverActive?: () => boolean;
	/** True while at least one coding-peer pane is open so background badge polling stays active only when needed. */
	hasLivePeers?: () => boolean;
	/** Refresh coding-peer pane states for top-bar Needs-input badges while peers exist. */
	refreshPeers?: () => void;
	scheduleInterval?: (callback: () => void, intervalMs: number) => InteractiveTickerHandle;
	clearScheduledInterval?: (handle: InteractiveTickerHandle) => void;
}

export interface InteractiveTickers {
	renderTaskIsland(): void;
	renderContextIsland(): void;
	startDispatchBoardTicker(): void;
	stopDispatchBoardTicker(): void;
	syncDispatchFeedTicker(): void;
	startContextIslandTicker(): void;
	stopContextIslandTicker(): void;
	dispose(): void;
}

export function createInteractiveTickers(deps: InteractiveTickersDeps): InteractiveTickers {
	const scheduleInterval = deps.scheduleInterval ?? ((callback, intervalMs) => setInterval(callback, intervalMs));
	const clearScheduledInterval =
		deps.clearScheduledInterval ??
		((handle: InteractiveTickerHandle) => clearInterval(handle as ReturnType<typeof setInterval>));
	let dispatchBoardTicker: InteractiveTickerHandle | null = null;
	let dispatchFeedTicker: InteractiveTickerHandle | null = null;
	let contextIslandTicker: InteractiveTickerHandle | null = null;
	let contextIslandVisible = false;
	let disposed = false;

	let taskRowShown = false;

	const renderTaskIsland = (): boolean => {
		wakeContextIslandTicker();
		const rows = deps.dispatchBoardStore.activeRows().filter((row) => !isHelperRun(row));
		const board = rows.length === 0 ? (deps.getTaskBoard?.() ?? null) : null;
		const shown = board !== null && !deps.isFooterExpanded() && taskBoardCounts(board).open > 0;
		const changed = shown !== taskRowShown;
		taskRowShown = shown;
		return changed || shown;
	};

	const renderContextIsland = (): void => {
		// Progress is a dock component. Repaint it without allocating a
		// transcript overlay or hiding the task board on a wide terminal.
		wakeContextIslandTicker();
		contextIslandVisible = deps.contextActivityStore.active();
	};

	const stopDispatchFeedTicker = (): void => {
		if (!dispatchFeedTicker) return;
		clearScheduledInterval(dispatchFeedTicker);
		dispatchFeedTicker = null;
	};

	const ensureDispatchFeedTicker = (): void => {
		if (dispatchFeedTicker !== null || disposed || deps.pollDispatchFeed === undefined) return;
		if (deps.getOverlayState() !== "dispatch-board" || deps.isDispatchTakeoverActive?.() !== true) return;
		dispatchFeedTicker = scheduleInterval(() => {
			if (deps.getOverlayState() !== "dispatch-board" || deps.isDispatchTakeoverActive?.() !== true) {
				stopDispatchFeedTicker();
				return;
			}
			if (deps.pollDispatchFeed?.() === true) deps.tui.requestRender();
		}, 250);
		dispatchFeedTicker.unref?.();
	};

	const syncDispatchFeedTicker = (): void => {
		if (deps.getOverlayState() === "dispatch-board" && deps.isDispatchTakeoverActive?.() === true) {
			ensureDispatchFeedTicker();
		} else {
			stopDispatchFeedTicker();
		}
	};

	const stopDispatchBoardTicker = (): void => {
		stopDispatchFeedTicker();
		if (!dispatchBoardTicker) return;
		clearScheduledInterval(dispatchBoardTicker);
		dispatchBoardTicker = null;
	};

	const startDispatchBoardTicker = (): void => {
		stopDispatchBoardTicker();
		// The board renders statelessly; update its elapsed times and peer states once a second,
		// and run a 250ms feed.jsonl poller while full-panel takeover is active.
		dispatchBoardTicker = scheduleInterval(() => {
			// Opening the board starts this ticker again, so a closed board needs none.
			if (deps.getOverlayState() !== "dispatch-board") {
				stopDispatchBoardTicker();
				return;
			}
			if (deps.isDispatchTakeoverActive?.() === true) {
				ensureDispatchFeedTicker();
				deps.pollDispatchFeed?.();
			} else {
				stopDispatchFeedTicker();
			}
			deps.onDispatchBoardTick?.();
			deps.tui.requestRender();
		}, 1_000);
		// Process liveness belongs to the application controller's keepAlive
		// interval alone. A repaint ticker that also holds the loop keeps the
		// process alive for as long as the board is open.
		dispatchBoardTicker.unref?.();
	};

	const stopContextIslandTicker = (): void => {
		if (!contextIslandTicker) return;
		clearScheduledInterval(contextIslandTicker);
		contextIslandTicker = null;
	};

	const startContextIslandTicker = (): void => {
		stopContextIslandTicker();
		contextIslandTicker = scheduleInterval(() => {
			deps.dispatchBoardStore.reconcile();
			const taskNeedsRender = renderTaskIsland();
			const fleetActive = (deps.dispatchBoardStore.liveRows?.() ?? deps.dispatchBoardStore.activeRows()).length > 0;
			const peersLive = deps.hasLivePeers?.() === true;
			if (peersLive) deps.refreshPeers?.();
			if (!deps.contextActivityStore.active() && !contextIslandVisible && !fleetActive && !taskNeedsRender && !peersLive) {
				// Idle: reconciling copies every run and dispatch's whole snapshot, so the ticker sleeps.
				// Every run event and context activity change repaints an island, and that wakes it. The
				// reconcile this tick made still catches a retry dispatch scheduled as its run failed.
				stopContextIslandTicker();
				return;
			}
			renderContextIsland();
			deps.tui.requestRender();
		}, 1_000);
		contextIslandTicker.unref?.();
	};

	function wakeContextIslandTicker(): void {
		if (contextIslandTicker === null && !disposed) startContextIslandTicker();
	}

	const controller: InteractiveTickers = {
		renderTaskIsland,
		renderContextIsland,
		startDispatchBoardTicker,
		stopDispatchBoardTicker,
		syncDispatchFeedTicker,
		startContextIslandTicker,
		stopContextIslandTicker,
		dispose: () => {
			disposed = true;
			stopDispatchBoardTicker();
			stopContextIslandTicker();
		},
	};
	startContextIslandTicker();
	return controller;
}
