// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The presentation's footer stage: the footer dashboard and the profile, telemetry, journal-drop and bus
 * subscriptions that repaint it.
 */

import { subscribeHarnessProfile } from "../../core/harness-profile.js";
import { dockTop, setDockFooterRows } from "../dock.js";
import type { FooterDashboardDeps } from "../footer/dashboard.js";
import { createDropAlerts } from "../telemetry-drops.js";
import { GLYPH } from "../theme/index.js";
import type { PresentationScope } from "./scope.js";

/** From this height on a card or a menu stands above the opened footer; below it the footer closes for as long. */
const ROWS_FOR_BOTH = 40;

export function createPresentationFooter(scope: PresentationScope) {
	const { deps, factories, requestRender } = scope;
	const { fleetBand, harnessFacts, notify } = scope.factsStage;
	const footerDeps: FooterDashboardDeps = {
		facts: harnessFacts,
		providers: deps.providers,
		fleetBand,
		isFleetBoardOpen: () => deps.getOverlayState?.() === "dispatch-board",
		getAsk: () => {
			const ask = dockTop(deps.tui)?.frame.dockAsk?.() ?? null;
			if (ask === null || deps.isApprovalSteerFocused?.() !== true) return ask;
			// Under a note typed on the card, Enter and Esc work on the note.
			const keys = [
				{ key: GLYPH.enterKey, long: "send note", short: "send" },
				{ key: "Esc", long: "back", short: "back" },
			];
			return { ...ask, keys };
		},
		isScrolledAway: () => scope.transcriptView?.isFollowingEnd === false,
		isSurfaceOpen: () => {
			const docked = dockTop(deps.tui);
			if (docked?.canvas === true) return true;
			const open = docked !== null || scope.composerEditor?.isShowingAutocomplete() === true;
			return open && (deps.terminal.rows ?? 0) < ROWS_FOR_BOTH;
		},
		hasDraft: () => (scope.composerEditor?.getText() ?? "").length > 0,
		onNoRoom: () => notify("info", "The footer opens in a window of 60 columns and 23 rows or more.", "keyboard:footer"),
		getHistorySessionId: scope.sessionId,
		...(deps.getSettings ? { getSettings: deps.getSettings } : {}),
		...(deps.workspaceSurfaces
			? {
					getExtensionFacts: () => deps.workspaceSurfaces?.statusFacts() ?? [],
					getWorkspaceLine: (width: number) => deps.workspaceSurfaces?.footerLine(width) ?? null,
				}
			: {}),
		...(deps.backgroundWork
			? {
					getBackgroundShells: () => deps.backgroundWork?.list() ?? [],
					stopBackgroundShell: (id: string) => deps.backgroundWork?.stop(id, "stopped by the operator"),
				}
			: {}),
		getTerminalColumns: () => deps.terminal.columns,
		getTerminalRows: () => deps.terminal.rows ?? process.stdout.rows ?? 40,
		onHeightChange: (rows) => {
			if (setDockFooterRows(deps.tui, rows)) requestRender();
		},
	};
	scope.footer = factories.buildFooter(footerDeps);
	const unsubscribeProfile = subscribeHarnessProfile(() => {
		harnessFacts.bump();
		scope.footer.refresh();
		requestRender();
	});
	const unsubscribeProjection = deps.telemetry.subscribe((snapshot) => {
		scope.telemetrySnapshot = snapshot;
		harnessFacts.bump();
		scope.footer.refresh();
		requestRender();
	});
	// Spend repaints on persisted batches only, coalesced to 10 Hz by the read model; never per token (#434 §11.3).
	// One listener for every topic, so an update naming several repaints once.
	const repaintSpend = () => {
		harnessFacts.bump();
		scope.footer.refresh();
		requestRender();
	};
	const unsubscribeTelemetry = (["session", "calls", "cost", "runs", "quota"] as const).map(
		(topic) => deps.telemetry.read?.subscribe(topic, repaintSpend) ?? (() => {}),
	);
	// A journal that loses records raises one notice per owner a minute; a rise held by the window is checked when
	// the window ends, so it is never left unreported (#434 §14).
	const dropAlerts = createDropAlerts();
	const checkDrops = () => {
		const readModel = deps.telemetry.read;
		if (!readModel) return;
		const now = Date.now();
		const alerts = dropAlerts.observe(readModel.health(), now);
		for (const alert of alerts) notify("warning", alert.text, alert.key);
		if (alerts.length > 0) requestRender();
		if (scope.dropCheck) clearTimeout(scope.dropCheck);
		scope.dropCheck = undefined;
		const due = dropAlerts.nextCheckAt();
		if (due === null) return;
		scope.dropCheck = setTimeout(checkDrops, Math.max(0, due - now));
		scope.dropCheck.unref();
	};
	unsubscribeTelemetry.push(deps.telemetry.read?.subscribe("health", checkDrops) ?? (() => {}));
	if (deps.backgroundWork) {
		const bg = deps.backgroundWork;
		let shellTicker: NodeJS.Timeout | undefined;
		// Keep the open deck's elapsed counter advancing while a background shell runs even during an idle turn (#58).
		const syncShellTicker = (): void => {
			const hasRunning = bg.list().some((shell) => shell.state === "running");
			if (hasRunning && shellTicker === undefined) {
				shellTicker = setInterval(() => {
					if (!bg.list().some((shell) => shell.state === "running")) {
						syncShellTicker();
						return;
					}
					if (scope.footer.isExpanded()) requestRender();
				}, 1_000);
				shellTicker.unref();
			} else if (!hasRunning && shellTicker !== undefined) {
				clearInterval(shellTicker);
				shellTicker = undefined;
			}
		};
		const unsubscribeShells = bg.subscribe(() => {
			syncShellTicker();
			repaintSpend();
		});
		syncShellTicker();
		unsubscribeTelemetry.push(() => {
			unsubscribeShells();
			if (shellTicker !== undefined) {
				clearInterval(shellTicker);
				shellTicker = undefined;
			}
		});
	}
	const foreignSession = (context?: { sessionId?: string | null }): boolean =>
		Boolean(context?.sessionId && scope.sessionId() && context.sessionId !== scope.sessionId());
	// A compaction's end is the rail's newest fact until a turn or shell line replaces it.
	if (typeof deps.bus?.subscribe === "function") {
		unsubscribeTelemetry.push(
			deps.bus.subscribe("context.activity_changed", repaintSpend),
			deps.bus.subscribe("compaction.started", (_payload, context) => {
				if (foreignSession(context)) return;
				harnessFacts.bump();
			}),
			deps.bus.subscribe("compaction.ended", (_payload, context) => {
				if (foreignSession(context)) return;
				repaintSpend();
			}),
		);
	}
	return {
		unsubscribeProfile,
		unsubscribeProjection,
		unsubscribeTelemetry,
	};
}
