// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { PancodeSettings } from "../../core/config.js";
import { DEFAULT_SETTINGS } from "../../core/defaults.js";
import { mainRoute } from "../../core/route-layers.js";
import { probedSandboxAvailability } from "../../core/sandbox/availability.js";
import { mainShellContained, yoloShellState } from "../../core/sandbox/main-session.js";
import { sandboxOutcome } from "../../core/sandbox/status.js";
import { detectTerminalKeyHost } from "../../core/terminal-keys.js";
import { isUserVisibleAgent } from "../../domains/agents/spec.js";
import { renderEffectivePromptContext } from "../../domains/context/index.js";
import { selectProjectPreload } from "../../domains/context/preload.js";
import { summarizeTrustStatus } from "../../domains/evidence/index.js";
import { resolveModelRuntimeCapabilitiesForProviders } from "../../domains/providers/index.js";
import { createQuotaSummaryFeed } from "../../domains/quota/summary-feed.js";
import type { TokenThroughputSnapshot } from "../../domains/telemetry/index.js";
import type { TUI } from "../../engine/tui.js";
import { effectiveYoloConfinement } from "../../lib/autonomy/autonomy.js";
import { createAssistantGenerationTiming, liveThroughput } from "../../session-control/assistant-generation-timing.js";
import type { ChatLoopEvent } from "../../session-control/chat-loop.js";
import { readWorkerRunResultFacts } from "../../session-control/worker-run-results.js";
import { primeDurableFleetPlans, readDurableFleetPlans } from "../fleet-plan-history.js";
import { readDurableWorkerRuns, recordedRunUsage } from "../fleet-run-history.js";
import type { ToolTallySnapshot } from "../footer/widgets.js";
import { getActiveRenderTrace } from "../interactive-shell.js";
import { formatKeyLabel } from "../keybinding-manager.js";
import { motionClockFor } from "../motion.js";
import { humanWaitTotalMs } from "../status/index.js";
import { GLYPH } from "../theme/index.js";
import type { WelcomeShellSandbox } from "../welcome-dashboard.js";
import { bindWorkerResponseLimit } from "../worker-activity.js";
import type { PresentationScope } from "./scope.js";

/** The welcome's shell sandbox once the probe has landed; null before it, so the render path never probes. */
function welcomeShellSandbox(safety: Readonly<PancodeSettings>["safety"]): WelcomeShellSandbox | null {
	const known = probedSandboxAvailability();
	if (known === null) return null;
	return {
		outcome: sandboxOutcome(safety.sandbox, known),
		main: safety.sandbox === "off" ? "off" : mainShellContained(safety.sandbox, known) ? "contained" : "rails",
		yolo: yoloShellState(effectiveYoloConfinement(safety), safety.sandbox, known),
	};
}

/** Run readers that need no presentation state: durable result facts and the evidence domain's trust summary. */
const STATIC_RUN_READERS = {
	readRunResult: (runId: string) => readWorkerRunResultFacts(runId),
	summarizeTrust: summarizeTrustStatus,
};

export function createPresentationPanels(scope: PresentationScope) {
	const { deps, factories, getCwd, now, requestRender } = scope;
	const settings = deps.getSettings?.() ?? structuredClone(DEFAULT_SETTINGS);
	// Read per render, so a limit changed in /settings is the one a silent worker's words name.
	bindWorkerResponseLimit(() => {
		const ms = (deps.getSettings?.() ?? settings).safety.limits.workerResponseTimeoutMs;
		return Number.isFinite(ms) && ms > 0 ? ms : null;
	});
	const keybindings = deps.keybindings ?? factories.createKeybindings(settings, process.env, detectTerminalKeyHost());
	const { getExtensionStats, getLiveWorkspaceSnapshot } = deps.workspaceFacts;
	/**
	 * The submit binding as the operator has it, or null when it is unbound or
	 * disabled. The header prints a key only when pressing it would actually
	 * submit, so a rebound or removed binding silently drops the hint instead of
	 * advertising a default that does nothing.
	 */
	const effectiveSubmitKeyLabel = (): string | null => {
		if (keybindings.isDisabled("tui.input.submit")) return null;
		const key = keybindings.getKeys("tui.input.submit")[0];
		return key === undefined || key.length === 0 ? null : formatKeyLabel(key, "");
	};

	const quotaSummary = createQuotaSummaryFeed({
		onUpdate: () => {
			scope.footer?.refresh();
			requestRender();
		},
	});
	const announcedPreloadCwds = new Set<string>();
	const motionClock = motionClockFor(deps.tui);
	const banner = factories.createBanner({
		providers: deps.providers,
		motionClock,
		getTerminalRows: () => (deps.tui as Partial<Pick<TUI, "terminal">>).terminal?.rows,
		...(deps.agents ? { getAgentCount: () => deps.agents?.listSpecs().filter(isUserVisibleAgent).length ?? 0 } : {}),
		// The launchpad's Git row reads the same live probe as the scope.footer, so the two never disagree about the repository.
		getWorkspaceSnapshot: getLiveWorkspaceSnapshot,
		// The authoritative project-context reader. It is synchronous on a cache
		// miss, so the banner refreshes it off the frame rather than calling it
		// during render; the frame that shows the result is asked for below.
		...(deps.getContextState ? { getContextState: deps.getContextState } : {}),
		getProjectPreload: (cwd) => {
			const current = deps.getSettings?.();
			const main = current ? mainRoute(current) : null;
			const capabilities = resolveModelRuntimeCapabilitiesForProviders(
				deps.providers,
				main?.connection,
				main?.model,
			)?.capabilities;
			const preload = selectProjectPreload(renderEffectivePromptContext(cwd), capabilities?.tools ?? null, {
				cwd,
			}).classification;
			// Coverage is a session fact, not something to put in the operator's face: one short scope.footer
			// notice per workspace that expires, with /context holding the detail. The welcome shows nothing.
			if (preload.mode === "partial" && !announcedPreloadCwds.has(cwd)) {
				announcedPreloadCwds.add(cwd);
				const file = /^([^:]+):/u.exec(preload.label)?.[1] ?? "project instructions";
				queueMicrotask(() =>
					scope.notifications.add({
						level: "info",
						text: `${file} is only partly loaded ${GLYPH.sep} /context for details`,
						key: "project-preload",
						ttlMs: 8_000,
					}),
				);
			}
			return null;
		},
		getSubmitKeyLabel: () => effectiveSubmitKeyLabel(),
		onFactsRefreshed: requestRender,
		// Subscription usage is read lazily off the render path and cached, so the
		// banner reads a string and never awaits a provider.
		getQuotaSummary: () => quotaSummary.peek(),
		getShellSandbox: () => welcomeShellSandbox((deps.getSettings?.() ?? settings).safety),
		...(deps.getProjectConfigReminder ? { getProjectConfigReminder: deps.getProjectConfigReminder } : {}),
		...(deps.getSettings ? { getSettings: deps.getSettings } : {}),
		// The launchpad's `last here` fact; session history loads lazily, off the Stage 0 closure.
		readLastSession: async (cwd, now) => {
			const prior = (await import("../../domains/session/history.js")).latestPriorSession(cwd, "", now, 1);
			return prior && { lastActiveAt: prior.lastActiveAt, preview: prior.firstMessagePreview, name: prior.name };
		},
	});
	// A boot-time `--continue`/`--session` resume opens onto an existing
	// conversation, so the launchpad's fresh-start onboarding would be a lie
	// before the operator has typed anything.
	if (deps.startsResumed === true) banner.collapseToSessionHeader();
	const renderTrace = getActiveRenderTrace();
	const fleetOwnsLiveProgress = (): boolean =>
		scope.fleetBandRef?.isVisible() === true || deps.getOverlayState?.() === "dispatch-board";
	const chatPanel = factories.createChatPanel({
		getRunConnection: () => deps.chat.lastRunSnapshot?.()?.connectionId ?? null,
		getRunModel: () => deps.chat.lastRunSnapshot?.()?.wireModelId ?? null,
		getTurnCompletion: () => deps.chat.lastTurnCompletion?.() ?? null,
		isCommandRunning: (id) =>
			deps.backgroundWork?.list().some((shell) => shell.id === id && shell.state === "running") === true,
		...(deps.telemetry.read ? { getTelemetry: () => deps.telemetry.read?.live() ?? null } : {}),
		getOutputStyle: () => deps.getSettings?.().interface.outputDetail ?? "standard",
		fleetOwnsLiveProgress,
		// The TUI mode needs a restart to change, so the boot settings name the renderer for the panel's life (#453).
		copyMarks: settings.interface.mode === "fullscreen",
		getTerminalRows: () => process.stdout.rows ?? 40,
		getStopRequestedAt: () => {
			const status = statusController.current();
			return status.phase === "cancelling" ? (status.cancelRequestedAt ?? null) : null;
		},
		getHumanWaitMs: () => humanWaitTotalMs(statusController.current(), Date.now()),
		...(deps.recordTurnTiming ? { recordTurnTiming: deps.recordTurnTiming } : {}),
		...(deps.adoptLiveWorker ? { adoptLiveWorker: deps.adoptLiveWorker } : {}),
		getPendingOperatorMessages: () => deps.chat.pendingOperatorMessages?.() ?? [],
		requestRender,
		motionClock,
		...(renderTrace ? { onRenderMetrics: (metrics) => renderTrace.recordPanelRender(metrics) } : {}),
		// Rendering ahead yields to input between steps and waits out a stream.
		// A width, height or style change re-lays out the rows around the viewport at once and the rest in these idle
		// steps, on both screens (TUI-4). This is the one switch: without it a layout change renders every entry.
		deferRelayout: true,
		scheduleIdle: (step) => {
			const run = (): void => {
				if (scope.tickersStopped) return;
				if (deps.chat.isStreaming()) {
					setTimeout(run, 250).unref();
					return;
				}
				if (step()) setImmediate(run).unref();
			};
			setImmediate(run).unref();
		},
	});
	const followUpQueuePanel = factories.createFollowUpQueuePanel({
		getNavigateKey: () => keybindings.actionLabel("pancode.queue.open"),
		getSendNowKey: () => keybindings.actionLabel("pancode.message.interrupt"),
		...(deps.getOverlayState ? { getOverlayState: deps.getOverlayState } : {}),
		isHeld: () => {
			const pending = deps.chat.pendingOperatorMessages?.();
			if (pending !== undefined && pending.length > 0) return pending.some((entry) => entry.held);
			return deps.chat.turnPhase().kind === "idle";
		},
	});
	const statusController = factories.createStatusController({
		chat: deps.chat,
		providers: deps.providers,
		bus: deps.bus,
		...(deps.getSettings ? { getSettings: deps.getSettings } : {}),
		...(deps.isApprovalWaiting ? { isApprovalWaiting: deps.isApprovalWaiting } : {}),
	});
	const unbindRunReaders = deps.telemetryRunReaders?.bindRunReaders({
		dispatchSnapshot: () => deps.dispatch.snapshot(),
		...STATIC_RUN_READERS,
	});
	const notifyHistory = (): void => {
		if (scope.tickersStopped) return;
		scope.bumpFacts?.();
		scope.footer?.refresh();
		requestRender();
	};
	const dispatchBoardStore = factories.createDispatchBoardStore(
		deps.telemetry,
		() => readDurableFleetPlans(getCwd(), deps.getSettings?.().fleet.worktrees.root),
		() => readDurableWorkerRuns(getCwd(), deps.getSettings?.().fleet.worktrees.root, notifyHistory),
		recordedRunUsage,
		() => deps.chat.getSessionId(),
	);
	let hasLocalPlan = false;
	const plans = dispatchBoardStore.plans;
	if (plans !== undefined) {
		const startPlan = plans.start;
		plans.start = (rootId, preview, origin) => {
			hasLocalPlan = true;
			startPlan(rootId, preview, origin);
			notifyHistory();
		};
	}
	const hasPlanHistory = (): boolean =>
		hasLocalPlan || primeDurableFleetPlans(getCwd(), deps.getSettings?.().fleet.worktrees.root, notifyHistory);
	const contextActivityStore = factories.createContextActivityStore(deps.bus, () => deps.chat.getSessionId());

	const footerToolCounts = new Map<string, number>();
	const visitToolCounts = new Map<string, number>();
	const footerActiveTools = new Map<string, string>();
	const currentToolCounts = (): ToolTallySnapshot => {
		if (scope.cachedToolCounts !== null) return scope.cachedToolCounts;
		scope.cachedToolCounts = {
			tools: Object.fromEntries(footerToolCounts),
			errors: scope.footerToolErrors,
			active: footerActiveTools.size,
			truncatedResults: scope.footerToolTruncatedResults,
		};
		return scope.cachedToolCounts;
	};
	scope.telemetrySnapshot = deps.telemetry.snapshot();
	const generationTiming = createAssistantGenerationTiming();
	/** Routes that streamed reasoning this session, which the thinking rail then cannot deny. */
	const reasoningRoutes = new Set<string>();
	const routeKey = (connection: string | null | undefined, model: string | null | undefined): string =>
		`${connection ?? ""}#${model ?? ""}`;
	/** Route and asked level pairs a turn already ran under, so a level the route cannot honor is news once. */
	const thinkingNotesDelivered = new Set<string>();
	const thinkingNoteKey = (): string => {
		const settings = deps.getSettings?.();
		const main = settings ? mainRoute(settings) : null;
		return `${routeKey(main?.connection, main?.model)}#${main?.thinkingLevel ?? "off"}`;
	};
	const recordReasoningRoute = (event: ChatLoopEvent): void => {
		if (event.type !== "thinking_delta" || event.delta.length === 0) return;
		const current = deps.getSettings?.();
		const main = current ? mainRoute(current) : null;
		const key = routeKey(main?.connection, main?.model);
		if (reasoningRoutes.has(key)) return;
		reasoningRoutes.add(key);
		deps.tui.requestRender();
	};
	const recordChatEvent = (event: ChatLoopEvent): void => {
		generationTiming.record(event, now());
		if (event.type === "agent_start") {
			scope.liveGeneration = true;
			thinkingNotesDelivered.add(thinkingNoteKey());
		}
		if (event.type === "agent_end") scope.liveGeneration = false;
		recordReasoningRoute(event);
	};
	const currentLiveThroughput = (): TokenThroughputSnapshot | null =>
		scope.liveGeneration ? liveThroughput(generationTiming, now()) : null;
	return {
		banner,
		chatPanel,
		contextActivityStore,
		currentLiveThroughput,
		currentToolCounts,
		dispatchBoardStore,
		fleetOwnsLiveProgress,
		followUpQueuePanel,
		footerActiveTools,
		footerToolCounts,
		visitToolCounts,
		getExtensionStats,
		getLiveWorkspaceSnapshot,
		hasPlanHistory,
		keybindings,
		quotaSummary,
		reasoningRoutes,
		recordChatEvent,
		renderTrace,
		routeKey,
		settings,
		statusController,
		thinkingNotesDelivered,
		unbindRunReaders,
	};
}
