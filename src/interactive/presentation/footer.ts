// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The presentation's footer stage: the footer dashboard and the profile, telemetry, journal-drop and bus
 * subscriptions that repaint it.
 */

import { peekHarnessProfile, subscribeHarnessProfile } from "../../core/harness-profile.js";
import type { CompactionPayload } from "../../core/telemetry/live-events.js";
import { dockTop, setDockFooterRows } from "../dock.js";
import type { FooterDashboardDeps } from "../footer/dashboard.js";
import type { KeyHintFacts } from "../footer/key-hints.js";
import { createDropAlerts } from "../telemetry-drops.js";
import { draftKeyContext } from "./draft.js";
import type { PresentationScope } from "./scope.js";

export function createPresentationFooter(scope: PresentationScope) {
	const { deps, factories, requestRender } = scope;
	const railFacts = (): Pick<KeyHintFacts, "focus" | "edges"> => {
		const focus = deps.focusedRailHint?.() ?? null;
		const edges = deps.edgeTargets?.();
		return { ...(focus ? { focus } : {}), ...(edges ? { edges } : {}) };
	};
	const { banner, dispatchBoardStore } = scope.panelsStage;
	const { contextProgress, currentAgentStatus, fleetBand, harnessFacts, notify } = scope.factsStage;
	const footerDeps: FooterDashboardDeps = {
		facts: harnessFacts,
		providers: deps.providers,
		fleetBand,
		contextProgress,
		isFleetBoardOpen: () => deps.getOverlayState?.() === "dispatch-board",
		isApprovalDocked: () => dockTop(deps.tui)?.approval === true,
		getHistorySessionId: scope.sessionId,
		...(deps.getSettings ? { getSettings: deps.getSettings } : {}),
		getWelcomeVisible: () => banner.isLaunchpadVisible?.() === true,
		...(deps.workspaceSurfaces
			? {
					getExtensionFacts: () => deps.workspaceSurfaces?.statusFacts() ?? [],
					getWorkspaceLine: (width: number) => deps.workspaceSurfaces?.footerLine(width) ?? null,
				}
			: {}),
		...(deps.backgroundWork ? { getBackgroundShells: () => deps.backgroundWork?.list() ?? [] } : {}),
		getTerminalColumns: () => deps.terminal.columns,
		getTerminalRows: () => deps.terminal.rows ?? process.stdout.rows ?? 40,
		onHeightChange: (rows) => {
			if (setDockFooterRows(deps.tui, rows)) requestRender();
		},
		getKeyContext: () => {
			if (dockTop(deps.tui) !== null || scope.composerEditor?.isShowingAutocomplete()) return "surface";
			if ((deps.getOverlayState?.() ?? "closed") === "closed" && deps.focusedRailHint?.()) return "focus";
			const submitted = scope.composerEditor?.getTextForSubmit() ?? "";
			const streaming = deps.chat.isStreaming();
			const holding = deps.chat.turnPreparation().phase !== "idle";
			const localShell = scope.localBashStartedAt !== null;
			// The rail under a draft addressed to a worker already names its Enter and Esc.
			if (scope.composerEditor?.steerTarget(submitted)) return "surface";
			// A stop already asked for owns an empty composer's hint until the work has exited.
			if (submitted.length === 0 && (scope.localBashCancelledAt !== null || currentAgentStatus().phase === "cancelling"))
				return "stopping";
			const context = draftKeyContext(
				submitted,
				streaming,
				holding,
				localShell,
				(token) => deps.extensionCommands?.().some((row) => row.available && row.invocation === token) ?? false,
			);
			// A failed turn is the newest thing on screen until a shell line or another turn follows it.
			return context === "idle" && scope.lastShell === null && scope.lastTurnSummary?.stopReason === "error"
				? "recover"
				: context;
		},
		getKeyHintFacts: (snapshot) => {
			const mechanism = (snapshot?.thinking ?? harnessFacts.thinking()).capability?.mechanism;
			const hasBoardRows =
				(snapshot !== undefined
					? snapshot.work.liveRows.length > 0 || snapshot.work.settledWorkerRows.length > 0
					: dispatchBoardStore.activeRows().length > 0) ||
				(dispatchBoardStore.plans?.live().length ?? 0) > 0 ||
				scope.panelsStage.hasPlanHistory?.() === true ||
				(dispatchBoardStore.workerRows?.() ?? dispatchBoardStore.rows()).length > 0;
			const fg = deps.backgroundWork?.foreground();
			return {
				...(deps.getQueuedMessageCount ? { queued: deps.getQueuedMessageCount() } : {}),
				workers: hasBoardRows ? 1 : 0,
				backgroundable: fg !== null && fg !== undefined,
				thinkingCycles: mechanism === "effort-levels" || mechanism === "budget-tokens",
				learned: (feature: string) => (peekHarnessProfile().profile.features[feature] ?? 0) > 0,
				...railFacts(),
			};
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
			deps.bus.subscribe("approval.resolved", (payload) => {
				if (payload.status !== "granted" || scope.footer.decisionHistory?.pinned() !== true) return;
				queueMicrotask(() => {
					scope.footer.refresh();
					requestRender();
				});
			}),
			deps.bus.subscribe("context.activity_changed", repaintSpend),
			deps.bus.subscribe("compaction.started", (_payload, context) => {
				if (foreignSession(context)) return;
				scope.lastCompactionStop = null;
				harnessFacts.bump();
			}),
			deps.bus.subscribe("compaction.ended", (payload: CompactionPayload, context) => {
				if (foreignSession(context)) return;
				scope.lastCompactionStop =
					payload?.outcome === "cancelled" || payload?.outcome === "failed" ? payload.outcome : null;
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
