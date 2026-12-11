// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** The presentation's tickers stage: the footer and workspace refresh tickers, the silence row, and teardown. */

import { performance } from "node:perf_hooks";
import { mainRoute } from "../../core/route-layers.js";
import { dockTop } from "../dock.js";
import type { PresentationTickerHandle } from "../interactive-presentation.js";
import { continuousMotionAllowed, continuousStepMs, motionClockFor } from "../motion.js";
import { loopRailTickerKey } from "../renderers/loop-rail.js";
import { createSilenceTranscriptRow } from "../silence-row.js";
import { ACTIVITY_STEP_MS } from "../theme/glyphs.js";
import { hasTruecolorMotionPalette, pancodeTheme } from "../theme/index.js";
import { modelNickname } from "../theme/labels.js";
import type { PresentationScope } from "./scope.js";

export function createPresentationTickers(
	scope: Pick<
		PresentationScope,
		| "deps"
		| "requestRender"
		| "loopsStage"
		| "panelsStage"
		| "factsStage"
		| "footerStage"
		| "autocompleteStage"
		| "localBashStartedAt"
		| "sawFleetPlan"
		| "tickersStopped"
		| "loopSnapshot"
		| "footer"
		| "dropCheck"
	>,
) {
	const { deps, requestRender } = scope;
	const { unsubscribeLoops } = scope.loopsStage;
	const {
		banner,
		chatPanel,
		contextActivityStore,
		dispatchBoardStore,
		quotaSummary,
		statusController,
		unbindRunReaders,
	} = scope.panelsStage;
	const { backgroundCalls, unsubscribeStatusFacts } = scope.factsStage;
	const { unsubscribeProfile, unsubscribeProjection, unsubscribeTelemetry } = scope.footerStage;
	const scheduleInterval = deps.scheduleInterval ?? ((callback, intervalMs) => setInterval(callback, intervalMs));
	const clearScheduledInterval =
		deps.clearScheduledInterval ??
		((handle: PresentationTickerHandle): void => clearInterval(handle as ReturnType<typeof setInterval>));
	// Counters need only second resolution. The composer rail's spinner steps faster while the model, a tool or the
	// harness is working; a wait on the operator holds a still mark, so it needs no frames at all.
	const awaitingOperator = (): boolean =>
		deps.isAwaitingApproval?.() === true || dockTop(deps.tui)?.frame.dockAwaitingInput?.() === true;
	const workIsMoving = (): boolean => {
		if (awaitingOperator()) return false;
		if (
			deps.chat.isStreaming() ||
			deps.chat.turnPreparation().phase !== "idle" ||
			scope.localBashStartedAt !== null ||
			contextActivityStore.active()
		)
			return true;
		const phase = statusController.current().phase;
		return phase !== "idle" && phase !== "ended" && phase !== "tool_blocked";
	};
	const motionClock = motionClockFor(deps.tui);
	let shimmerActive = false;
	const shouldShimmer = (): boolean =>
		workIsMoving() && continuousMotionAllowed() && hasTruecolorMotionPalette(pancodeTheme());
	const syncShimmer = (): void => {
		if (scope.tickersStopped) return;
		const want = shouldShimmer();
		if (want === shimmerActive) return;
		shimmerActive = want;
		if (want) {
			motionClock.start("status-shimmer", {
				intervalMs: continuousStepMs(),
				kind: "continuous",
				onTick: () => {
					if (scope.tickersStopped || !shouldShimmer()) {
						shimmerActive = false;
						return false;
					}
					return true;
				},
			});
		} else {
			motionClock.stop("status-shimmer");
		}
	};
	const unsubscribeShimmerStatus =
		typeof statusController.subscribe === "function" ? statusController.subscribe(() => syncShimmer()) : () => {};
	syncShimmer();
	const hasRunningDispatch = (): boolean => {
		const livePlans = dispatchBoardStore.plans?.live();
		if (livePlans && livePlans.length > 0) {
			scope.sawFleetPlan = true;
			if (livePlans.some((plan) => plan.state === "running")) return true;
		}
		return dispatchBoardStore.activeRows().some((row) => row.status === "running");
	};
	// Below truecolor, activityMark is static; wake at 480 ms only when a low-color braille spinner is actually visible.
	const presentationInterval = (runningDispatch?: boolean): number => {
		if (!continuousMotionAllowed() || shouldShimmer()) return 1_000;
		const lowColorSpinner = contextActivityStore.active() || (runningDispatch ?? hasRunningDispatch());
		return lowColorSpinner ? ACTIVITY_STEP_MS : 1_000;
	};
	let tickerInterval = presentationInterval();
	// A minute of silence on a model call earns a transcript row that outlives the rail's escalation (F8).
	const silenceRow = createSilenceTranscriptRow({
		append: (render, isLive) => chatPanel.appendReplayBlock((width) => render(width), isLive),
		modelName: (status) => {
			const settings = deps.getSettings?.();
			return modelNickname(status.modelRequest?.modelId ?? (settings ? mainRoute(settings)?.model : null));
		},
	});
	let lastActivitySecond = -1;
	// The loop chip repaints when its painted form would change: a coarse wait moves in 20% steps, not every second.
	let lastLoopTickKey = loopRailTickerKey(scope.loopSnapshot, deps.now?.() ?? Date.now());
	const tickPresentation = (): void => {
		if (scope.tickersStopped) return;
		syncShimmer();
		let cachedRunningDispatch: boolean | undefined;
		const isDispatchRunning = (): boolean => {
			cachedRunningDispatch ??= hasRunningDispatch();
			return cachedRunningDispatch;
		};
		const nextInterval = presentationInterval(
			!continuousMotionAllowed() || shouldShimmer() || contextActivityStore.active() ? false : isDispatchRunning(),
		);
		if (nextInterval !== tickerInterval) {
			clearScheduledInterval(footerTicker);
			tickerInterval = nextInterval;
			footerTicker = scheduleInterval(tickPresentation, tickerInterval);
			footerTicker.unref?.();
		}
		let needsRender = tickerInterval === ACTIVITY_STEP_MS;
		const second = Math.floor(performance.now() / 1_000);
		if (second !== lastActivitySecond) {
			lastActivitySecond = second;
			silenceRow.observe(statusController.current(), Date.now());
			const statusActive =
				!["idle", "ended"].includes(statusController.current().phase) ||
				scope.localBashStartedAt !== null ||
				backgroundCalls.active().length > 0 ||
				isDispatchRunning();
			const nextLoopTickKey = loopRailTickerKey(scope.loopSnapshot, deps.now?.() ?? Date.now());
			const loopChanged = nextLoopTickKey !== lastLoopTickKey;
			lastLoopTickKey = nextLoopTickKey;
			const loopNeedsRender = loopChanged || (scope.loopSnapshot.length > 0 && scope.footer?.isExpanded() === true);
			if (deps.chat.isStreaming() || statusActive || loopNeedsRender) {
				// FooterView's timeBucket advances on each second and recomposes with cachedSnapshot without re-reading history budget.
				needsRender = true;
			}
		}
		if (needsRender) requestRender();
	};
	let footerTicker = scheduleInterval(tickPresentation, tickerInterval);
	footerTicker.unref?.();

	let beforeStatusDisposed = false;
	let statusDisposed = false;
	const stopTickers = (): void => {
		if (scope.tickersStopped) return;
		scope.tickersStopped = true;
		shimmerActive = false;
		unsubscribeShimmerStatus();
		motionClock.stop("status-shimmer");
		clearScheduledInterval(footerTicker);
	};
	const disposeBeforeStatus = (): void => {
		if (beforeStatusDisposed) return;
		beforeStatusDisposed = true;
		// Before the subscriptions go: a project-context refresh already in flight
		// must not land afterwards and ask a torn-down presentation for a frame.
		motionClockFor(deps.tui).dispose();
		quotaSummary.dispose();
		banner.dispose();
		scope.footer.dispose();
		unsubscribeProfile();
		unsubscribeProjection();
		for (const off of unsubscribeTelemetry) off();
		scope.autocompleteStage.dispose();
		if (scope.dropCheck) clearTimeout(scope.dropCheck);
		contextActivityStore.unsubscribe();
		unsubscribeLoops?.();
		backgroundCalls.dispose();
		dispatchBoardStore.unsubscribe();
		unbindRunReaders?.();
	};
	const disposeStatus = (): void => {
		if (statusDisposed) return;
		statusDisposed = true;
		unsubscribeStatusFacts?.();
		statusController.dispose();
	};
	return {
		disposeBeforeStatus,
		disposeStatus,
		stopTickers,
		syncMotion: syncShimmer,
	};
}
