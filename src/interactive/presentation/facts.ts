// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The presentation's facts stage: background calls, notifications, the operator's local shell state, the harness
 * facts source and its status bump, the transient Fleet band and the context progress rail.
 */

import { mainRoute } from "../../core/route-layers.js";
import type { NotificationLevel } from "../../core/views/notice-words.js";
import { focusTask } from "../../domains/session/task-board.js";
import { waitingOperatorTasks } from "../../domains/user-tasks/watch.js";
import { isPantermControlAvailable } from "../../lib/panterm/control.js";
import { pantermTabTitle } from "../../lib/panterm/thread-tabs.js";
import { createBackgroundCallTracker } from "../background-calls.js";
import { createContextProgressRail } from "../context-activity.js";
import { admissionHint } from "../context-operation-view.js";
import { dockTop } from "../dock.js";
import type { FleetBand } from "../footer/fleet-band.js";
import { createFleetBand } from "../footer/fleet-band.js";
import type { Notification } from "../footer/notifications.js";
import { routeAppliedNoticeKey } from "../footer/notifications.js";
import { createHarnessFactsSource } from "../harness-facts.js";
import { type ModalMarkerSink, setSessionTitle } from "../modal-marker.js";
import type { PresentationScope } from "./scope.js";

export function createPresentationFacts(scope: PresentationScope) {
	const { deps, factories, getCwd, requestRender } = scope;
	const {
		contextActivityStore,
		currentLiveThroughput,
		currentToolCounts,
		dispatchBoardStore,
		getExtensionStats,
		getLiveWorkspaceSnapshot,
		keybindings,
		quotaSummary,
		reasoningRoutes,
		routeKey,
		statusController,
		thinkingNotesDelivered,
	} = scope.panelsStage;
	const backgroundCalls = createBackgroundCallTracker(deps.bus, () => {
		scope.footer?.refresh();
		requestRender();
	});
	/** A notice about the session's route stops the moment the route moves on, or the fault it reported clears. */
	const routeNoticeStands = (notice: Notification): boolean => {
		if (!notice.key?.startsWith("route-applied:")) return true;
		const settings = deps.getSettings?.();
		const route = settings ? mainRoute(settings) : null;
		if (notice.key !== routeAppliedNoticeKey(route?.connection, route?.model)) return false;
		if (notice.level !== "warning") return true;
		return deps.providers.list().find((status) => status.connection.id === route?.connection)?.health.status === "down";
	};
	const notifications = factories.createNotificationCenter({
		onChange: () => {
			scope.footer?.refresh();
			requestRender();
		},
		stillTrue: routeNoticeStands,
	});
	const notify = (level: NotificationLevel, text: string, key?: string, ttlMs?: number): void => {
		notifications.add({ level, text, ...(key ? { key } : {}), ...(ttlMs === undefined ? {} : { ttlMs }) });
	};
	const dismissContextBootstrapNotices = (): void => {
		for (const notice of notifications.list()) {
			if (
				/^(?:pancode|pancode): (No PanCode(?:-CODER)?\.md detected|malformed PanCode(?:-CODER)?\.md ignored|Imported agent context changed)/.test(
					notice.text,
				)
			) {
				notifications.dismiss(notice.id);
			}
		}
	};
	const announceTaskMemorySeedOffer = (): void => {
		const offer = deps.getTaskMemorySeedOffer?.() ?? null;
		if (!offer || offer.count === 0) return;
		notify(
			"info",
			`task memory: ${offer.count} handoff entr${offer.count === 1 ? "y" : "ies"} available from ${offer.source}; run /memory seed to import`,
			"memory:seed-offer",
		);
	};

	const currentAgentStatus = () => {
		const status = statusController.current();
		if (scope.localBashStartedAt === null || (status.phase !== "idle" && status.phase !== "ended")) return status;
		return {
			...status,
			phase: scope.localBashCancelledAt === null ? ("tool_running" as const) : ("cancelling" as const),
			since: scope.localBashStartedAt,
			lastMeaningfulAt: Math.max(status.lastMeaningfulAt, scope.localBashStartedAt),
			toolStartedAt: scope.localBashStartedAt,
			activeTools: [],
			...(scope.localBashCancelledAt === null ? {} : { cancelRequestedAt: scope.localBashCancelledAt }),
			tool: {
				toolName: "bash",
				toolPreview: "local shell",
				startedAt: scope.localBashStartedAt,
				operatorShell: true,
			},
		};
	};
	let latestSemanticTitle: { sessionId: string; title: string; state?: string } | null = null;
	let lastSyncedOscTitle: string | null = null;
	const titleSink = (): ModalMarkerSink | null => {
		const terminal = deps.terminal as { setTitle?: unknown } | undefined;
		return typeof terminal?.setTitle === "function" ? (terminal as ModalMarkerSink) : null;
	};
	const syncOscTitle = (sessionTitle: string | null): void => {
		const thread = deps.getThreadTitle?.();
		let title = thread ?? sessionTitle;
		if (isPantermControlAvailable()) {
			const board = deps.getTaskBoard?.();
			const task = board && focusTask(board);
			const label = task?.title ?? sessionTitle ?? board?.title ?? deps.session?.current()?.firstMessagePreview ?? thread;
			title = label ? pantermTabTitle(label) : null;
		}
		if (title === lastSyncedOscTitle) return;
		lastSyncedOscTitle = title;
		setSessionTitle(title, titleSink());
	};
	const currentSemanticTitle = (): { readonly title: string; readonly state?: string } | null => {
		const meta = deps.session?.current();
		const sid = meta?.id ?? deps.chat.getSessionId();
		if (sid === null) return null;
		const metaName = meta?.name?.trim() ?? "";
		if (latestSemanticTitle !== null && latestSemanticTitle.sessionId === sid) {
			// Prefer an explicit operator `/rename` immediately over a cached auto-title.
			const title = metaName.length > 0 && metaName !== latestSemanticTitle.title ? metaName : latestSemanticTitle.title;
			syncOscTitle(title);
			return {
				title,
				...(latestSemanticTitle.state !== undefined ? { state: latestSemanticTitle.state } : {}),
			};
		}
		if (metaName.length > 0) {
			syncOscTitle(metaName);
			return { title: metaName };
		}
		syncOscTitle(null);
		return null;
	};
	const userTasksInbox = deps.userTasksInbox;
	const harnessFacts = createHarnessFactsSource({
		providers: deps.providers,
		...(deps.getSettings ? { getSettings: deps.getSettings } : {}),
		getAgentStatus: currentAgentStatus,
		isStreaming: () => deps.chat.isStreaming(),
		getTurnPreparation: () => deps.chat.turnPreparation(),
		getContextUsage: () => deps.chat.contextUsage(),
		getContextLedger: () => deps.chat.contextLedger(),
		...(deps.getContextState
			? { getContextState: () => deps.getContextState?.(getCwd()) ?? { pancodeMd: "none", memoryCount: 0 } }
			: {}),
		getContextActivity: () => contextActivityStore.current(),
		getLiveDispatchRows: () => dispatchBoardStore.liveRows?.() ?? dispatchBoardStore.activeRows(),
		// A failure an earlier PanCode recorded is history for /fleet, never a live alarm in the band (fleet finding 14).
		getSettledWorkerRows: () => dispatchBoardStore.sessionWorkerRows?.() ?? [],
		getLoops: () => scope.loopSnapshot,
		...(deps.getTaskBoard ? { getTaskBoard: deps.getTaskBoard } : {}),
		...(deps.getLocalCapacity ? { getLocalCapacity: deps.getLocalCapacity } : {}),
		...(userTasksInbox
			? {
					getOperatorInboxWaiting: () => waitingOperatorTasks(userTasksInbox.current(), deps.chat.getSessionId()).length,
				}
			: {}),
		...(deps.telemetry.read ? { getTelemetry: () => deps.telemetry.read?.live() ?? null } : {}),
		getTokenThroughput: () => (scope.liveGeneration ? currentLiveThroughput() : null),
		getQuotaSnapshots: () => {
			quotaSummary.peekSnapshots();
			return deps.telemetry.read?.quota().providers ?? [];
		},
		getToolCounts: currentToolCounts,
		getWorkspaceSnapshot: getLiveWorkspaceSnapshot,
		getSessionInfo: () => {
			const meta = deps.session?.current();
			return {
				id: meta?.id ?? deps.getSessionId?.() ?? null,
				name: meta?.name ?? null,
				turns: deps.sessionTranscript.liveSessionTurns(),
			};
		},
		getSemanticTitle: currentSemanticTitle,
		getLastTurnSummary: () => scope.lastTurnSummary,
		getLastShell: () => scope.lastShell,
		getLastCompactionStop: () => scope.lastCompactionStop,
		getExtensionStats: () => {
			const base = getExtensionStats();
			const hooks = deps.getActiveExtensionHookCount?.();
			return hooks !== undefined ? { ...base, hooks } : base;
		},
		...(deps.getLifecycleHint ? { getLifecycleHint: deps.getLifecycleHint } : {}),
		...(deps.getConnections ? { getConnections: deps.getConnections } : {}),
		getNotifications: () => notifications.list(),
		getEndedNotifications: () => notifications.ended(),
		getBackgroundCalls: () => backgroundCalls.active(),
		...(deps.getLeaderArmed ? { getLeaderArmed: deps.getLeaderArmed } : {}),
		...(deps.getShutdownArmed ? { getShutdownArmed: deps.getShutdownArmed } : {}),
		...(deps.getVoiceState ? { getVoiceState: deps.getVoiceState } : {}),
		getActiveEggs: () => deps.chat?.activeEggs?.() ?? [],
		getActiveSkillSurface: () => deps.chat?.activeSkillSurface?.() ?? [],
		getAutonomyStatus: () => deps.chat?.autonomyStatus?.() ?? null,
		hasReasoningRoute: (connectionId, modelId) => reasoningRoutes.has(routeKey(connectionId, modelId)),
		hasDeliveredThinkingNote: (connectionId, modelId, level) =>
			thinkingNotesDelivered.has(`${routeKey(connectionId, modelId)}#${level}`),
		getDismissKeyLabel: () => keybindings.actionLabel("pancode.notifications.dismiss"),
	});
	scope.bumpFacts = () => harnessFacts.bump();
	// Only bump scope.footer facts when scope.footer-visible status fields change; steady-state text_delta
	// updates only advance `lastMeaningfulAt` (read directly by `silenceRow`), and `facts.snapshot()` reads every
	// producer. What a stream does move, context use and an autonomy window, is read once a second; the open deck,
	// which shows the token rate, follows each update.
	let lastBumpedStatus = statusController.current();
	let lastBumpedSecond = 0;
	const unsubscribeStatus = statusController.subscribe?.((next) => {
		const prev = lastBumpedStatus;
		if (
			prev.phase === next.phase &&
			prev.since === next.since &&
			prev.watchdogTier === next.watchdogTier &&
			prev.phaseSince === next.phaseSince &&
			prev.toolStartedAt === next.toolStartedAt &&
			prev.cancelRequestedAt === next.cancelRequestedAt &&
			prev.preparingToolCall === next.preparingToolCall &&
			prev.writingCallAsText === next.writingCallAsText &&
			prev.tool?.toolName === next.tool?.toolName &&
			prev.tool?.judging === next.tool?.judging &&
			prev.tool?.admission === next.tool?.admission &&
			prev.tool?.operatorShell === next.tool?.operatorShell &&
			prev.retry === next.retry &&
			prev.summary === next.summary &&
			prev.modelRequest === next.modelRequest &&
			(prev.activeTools?.length ?? 0) === (next.activeTools?.length ?? 0) &&
			(prev.activeTools ?? []).every((item, idx) => item === next.activeTools?.[idx]) &&
			lastBumpedSecond === Math.floor(performance.now() / 1_000) &&
			scope.footer?.isExpanded() !== true
		) {
			return;
		}
		lastBumpedStatus = next;
		lastBumpedSecond = Math.floor(performance.now() / 1_000);
		harnessFacts.bump();
	});
	const unsubscribeTitle = deps.bus.subscribe("session.title_changed", (payload) => {
		latestSemanticTitle = {
			sessionId: payload.sessionId,
			title: payload.title,
			...(payload.state !== undefined ? { state: payload.state } : {}),
		};
		if (deps.chat.getSessionId() === payload.sessionId) {
			syncOscTitle(payload.title);
		}
		harnessFacts.bump();
	});
	const unsubscribeSessionSwitch = deps.bus.subscribe("session.reattached", () => {
		const meta = deps.session?.current();
		const nextTitle = meta?.name?.trim() ? meta.name.trim() : null;
		if (latestSemanticTitle && latestSemanticTitle.sessionId !== meta?.id) {
			latestSemanticTitle = null;
		}
		syncOscTitle(nextTitle);
		harnessFacts.bump();
	});
	const unsubscribeSessionParked = deps.bus.subscribe("session.parked", () => {
		latestSemanticTitle = null;
		syncOscTitle(null);
		harnessFacts.bump();
	});
	const unsubscribeSessionRenamed = deps.bus.subscribe("session.renamed", (payload) => {
		if (deps.chat.getSessionId() !== payload.sessionId) return;
		const cleaned = payload.name.trim();
		latestSemanticTitle = cleaned.length > 0 ? { sessionId: payload.sessionId, title: cleaned } : null;
		syncOscTitle(cleaned.length > 0 ? cleaned : null);
		harnessFacts.bump();
	});
	const unsubscribeBadgeEvents = [
		deps.bus.subscribe("run.enqueued", () => harnessFacts.bump()),
		deps.bus.subscribe("run.started", () => harnessFacts.bump()),
		deps.bus.subscribe("run.aborted", () => harnessFacts.bump()),
		deps.bus.subscribe("run.completed", () => harnessFacts.bump()),
		deps.bus.subscribe("run.failed", () => harnessFacts.bump()),
		deps.bus.subscribe("approval.requested", () => harnessFacts.bump()),
		deps.bus.subscribe("approval.resolved", () => harnessFacts.bump()),
		deps.bus.subscribe("tool.settled", (payload) => {
			if (payload.tool === "tasks") harnessFacts.bump();
		}),
	];
	const fleetBand: FleetBand = createFleetBand({
		facts: harnessFacts,
		isDockOpen: () =>
			dockTop(deps.tui) !== null || (deps.getOverlayState !== undefined && deps.getOverlayState() !== "closed"),
		isFleetBoardOpen: () => deps.getOverlayState?.() === "dispatch-board",
		getTerminalRows: () => deps.terminal.rows ?? process.stdout.rows ?? 40,
		onExpiry: () => {
			if (scope.tickersStopped) return;
			scope.footer?.refresh();
			requestRender();
		},
		...(deps.now ? { now: deps.now } : {}),
	});
	scope.fleetBandRef = fleetBand;
	const unsubscribeStatusFacts = (): void => {
		fleetBand.dispose?.();
		unsubscribeStatus?.();
		unsubscribeTitle();
		unsubscribeSessionSwitch();
		unsubscribeSessionParked();
		unsubscribeSessionRenamed();
		for (const stop of unsubscribeBadgeEvents) stop();
	};
	const contextProgress = createContextProgressRail(
		() => contextActivityStore.current(),
		(activity) =>
			admissionHint(activity, {
				streaming: deps.chat.isStreaming(),
				preparation: deps.chat.turnPreparation().phase,
			}),
	);
	return {
		announceTaskMemorySeedOffer,
		backgroundCalls,
		contextProgress,
		currentAgentStatus,
		dismissContextBootstrapNotices,
		fleetBand,
		harnessFacts,
		notifications,
		notify,
		unsubscribeStatusFacts,
	};
}
