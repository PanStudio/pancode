// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { performance } from "node:perf_hooks";
import type { PancodeSettings } from "../core/config.js";
import { setPresentationTier } from "../core/presentation-tier.js";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import type { NotificationLevel } from "../core/views/notice-words.js";
import type { AgentsContract } from "../domains/agents/contract.js";
import type { ContextState } from "../domains/context/index.js";
import type { DispatchContract } from "../domains/dispatch/contract.js";
import type { HubContract } from "../domains/hub/index.js";
import type { McpSubmitReader } from "../domains/hub/submit-expansion.js";
import type { TaskMemoryOperatorStatus } from "../domains/memory/index.js";
import type { ProvidersContract } from "../domains/providers/index.js";
import type { LocalCapacity } from "../domains/scheduling/local-capacity.js";
import type { SessionContract, TaskBoardSnapshot } from "../domains/session/index.js";
import type { TelemetryContract, TelemetryRunReaderBinder } from "../domains/telemetry/index.js";
import type { UserTasksStore } from "../domains/user-tasks/store.js";
import type { UserTasksInboxWatcher } from "../domains/user-tasks/watch.js";
import type { ApplicationInputTui, Component } from "../engine/tui.js";
import type { ChatLoop, ChatLoopEvent } from "../session-control/chat-loop.js";
import type { RunIo } from "../session-control/slash-command-types.js";
import type { JobOperations } from "../tools/job-types.js";
import type { ChatPanel } from "./chat-panel.js";
import { createChatPanel } from "./chat-panel.js";
import type { CoalescingChatRenderer } from "./chat-renderer.js";
import { createCoalescingChatRenderer } from "./chat-renderer.js";
import type { TurnTimingRecord } from "./command-output.js";
import { createCommandOutputRunIo } from "./command-output.js";
import { createContextActivityStore } from "./context-activity.js";
import type { DispatchBoardView } from "./dispatch-board.js";
import { createDispatchBoardView } from "./dispatch-board.js";
import { createDispatchBoardStore } from "./dispatch-board-store.js";
import type { FollowUpQueuePanel } from "./follow-up-queue-panel.js";
import { createFollowUpQueuePanel } from "./follow-up-queue-panel.js";
import type { FooterDashboardPanel } from "./footer/dashboard.js";
import { buildFooterDashboard } from "./footer/dashboard.js";
import type { NotificationCenter } from "./footer/notifications.js";
import { createNotificationCenter } from "./footer/notifications.js";
import type { ShellSettlement, ToolTallySnapshot } from "./footer/widgets.js";
import type { HarnessFactsSource } from "./harness-facts.js";
import type { PancodeKeybindingManager } from "./keybinding-manager.js";
import { createKeybindingManager } from "./keybinding-manager.js";
import { buildLayout, preserveTranscriptScroll } from "./layout.js";
import { PancodeEditor } from "./pancode-editor.js";
import type { EditorChrome } from "./pancode-editor-model.js";
import type { PanelId } from "./panel-router.js";
import { createPresentationAutocomplete } from "./presentation/autocomplete.js";
import { createPresentationEditor } from "./presentation/editor.js";
import { createPresentationFacts } from "./presentation/facts.js";
import { createPresentationFooter } from "./presentation/footer.js";
import { createPresentationLayout } from "./presentation/layout.js";
import { createPresentationLoops } from "./presentation/loops.js";
import { createPresentationPanels } from "./presentation/panels.js";
import type { PresentationScope } from "./presentation/scope.js";
import { createPresentationTickers } from "./presentation/tickers.js";
import type { QuotaProviders } from "./quota-view.js";
import type { SessionTranscript } from "./session-transcript.js";
import { createSlashCommandAutocompleteProvider } from "./slash-autocomplete.js";
import type { StatusController, TurnSummary } from "./status/index.js";
import { createStatusController } from "./status/index.js";
import type { SmoothStreamingMode } from "./stream-pacer.js";
import type { WorkspaceSurfaces } from "./surfaces/registry.js";
import type { WelcomeDashboardComponent } from "./welcome-dashboard.js";
import { createWelcomeDashboard } from "./welcome-dashboard.js";
import type { WorkspaceFacts } from "./workspace-facts.js";

export interface PresentationTickerHandle {
	unref?(): void;
}

type DispatchBoardStore = ReturnType<typeof createDispatchBoardStore>;
type ContextActivityStore = ReturnType<typeof createContextActivityStore>;

export interface InteractivePresentationFactories {
	createKeybindings: typeof createKeybindingManager;
	createBanner: (deps: Parameters<typeof createWelcomeDashboard>[0]) => WelcomeDashboardComponent;
	createChatPanel: typeof createChatPanel;
	createFollowUpQueuePanel: typeof createFollowUpQueuePanel;
	createStatusController: typeof createStatusController;
	createDispatchBoardStore: typeof createDispatchBoardStore;
	createContextActivityStore: typeof createContextActivityStore;
	createNotificationCenter: typeof createNotificationCenter;
	buildFooter: typeof buildFooterDashboard;
	createEditor: (tui: ApplicationInputTui, chrome: ConstructorParameters<typeof PancodeEditor>[1]) => PancodeEditor;
	createAutocomplete: typeof createSlashCommandAutocompleteProvider;
	createDispatchBoardView: typeof createDispatchBoardView;
	createChatRenderer: typeof createCoalescingChatRenderer;
	createIo: typeof createCommandOutputRunIo;
	buildLayout: typeof buildLayout;
}

export interface InteractivePresentationDeps {
	/** The live card for a run a replayed transcript finds still underway; see the chat panel's option. */
	adoptLiveWorker?: (runId: string) => import("../session-control/worker-stream.js").WorkerEntryState | undefined;
	/** The last slash command the operator ran, so a tip can name its key. */
	getLastCommand?: () => string | null;
	/** The header's reminder about project configuration that is not applied; cached by its owner. */
	getProjectConfigReminder?: () => string | null;
	getConnections?: () => { mcp: string[]; plugins: string[] };
	extensionCommands?: import("./slash-autocomplete.js").SlashAutocompleteOptions["extensionCommands"];
	/** Live count of hooks activated on ready, non-failed extension runtimes. */
	getActiveExtensionHookCount?: () => number;
	/** Session facts that dim or omit palette rows, such as `/panes` without a pane host. */
	commandUnavailable?: (command: string) => string | undefined;
	commandHidden?: (command: string) => boolean;
	/** What an active extension workspace draws in place of the host's parts. */
	workspaceSurfaces?: WorkspaceSurfaces;
	/** Optional managed-window Projects/Fleet side rail mounted left of the fullscreen transcript/composer. */
	sideRail?: Component;
	getLifecycleHint?: () => string | null;
	bus: TelemetryHub;
	providers: ProvidersContract;
	dispatch: Pick<DispatchContract, "snapshot">;
	telemetry: TelemetryContract;
	/** Present when the composition owns the telemetry domain; the run board then reads live dispatch state. */
	telemetryRunReaders?: TelemetryRunReaderBinder;
	chat: ChatLoop;
	/** Messages waiting in the queue, which decides whether its keys are worth offering. */
	getQueuedMessageCount?: () => number;
	/** Whether the workers key reaches the workers dock rather than the Fleet Runs board. */
	workersDockAvailable?: () => boolean;
	workspaceFacts: WorkspaceFacts;
	sessionTranscript: Pick<SessionTranscript, "liveSessionTurns">;
	tui: ApplicationInputTui;
	terminal: { readonly columns: number; readonly rows?: number };
	mount?: (root: Component, editor: Component) => void;
	/** Stage 0's exact editor; when present no replacement editor is constructed. */
	editor?: PancodeEditor;
	/** Stage 0's already-installed keybinding manager and pi-tui global. */
	keybindings?: PancodeKeybindingManager;
	/** Pending boot submissions remain visible until serial admission removes them. */
	bootPending?: Component;
	getSettings?: () => Readonly<PancodeSettings>;
	resources?: Pick<HubContract, "skillsForDisplay" | "promptsForDisplay">;
	/** MCP prompts as slash rows, `@<id>:` resource completion and prompt argument values. */
	mcpSubmit?: McpSubmitReader;
	agents?: Pick<AgentsContract, "listSpecs">;
	session?: Pick<SessionContract, "current">;
	recordTurnTiming?: (fields: TurnTimingRecord) => void;
	jobs?: Pick<JobOperations, "list" | "subscribe">;
	getSessionId?: () => string | null;
	getTaskBoard?: () => TaskBoardSnapshot | null;
	getLocalCapacity?: () => LocalCapacity | null;
	userTasks?: Pick<UserTasksStore, "snapshot">;
	/** The live operator inbox cache, counted for the footer. */
	userTasksInbox?: Pick<UserTasksInboxWatcher, "current">;
	getTaskMemoryStatus?: () => TaskMemoryOperatorStatus;
	getTaskMemorySeedOffer?: () => { source: string; count: number } | null;
	getContextState?: (cwd?: string) => ContextState;
	/** Optional passive observer for suggested commands rendered in notices or slash command output. */
	observeSuggestedCommandText?: (text: string, source: import("./command-clipboard.js").SuggestedCommandSource) => void;
	/** Whether the Ctrl+G leader is armed and waiting for its next key. */
	getLeaderArmed?: () => boolean;
	/** Whether a Ctrl+C armed the double tap and its window is still open. */
	getShutdownArmed?: () => boolean | string;
	/** Whether a permission prompt owns the keyboard, for the composer's CONFIRM rail. */
	isAwaitingApproval?: () => boolean;
	/** True while focus is in the explicit steer composer under an open approval card. */
	isApprovalSteerFocused?: () => boolean;
	/** Origin of the open approval card so the steer rail addresses the asking agent. */
	getApprovalSteerTarget?: () => { kind: "main" } | { kind: "worker"; agentId: string; runId: string } | null;
	/** The overlay holding the keyboard, so a dock can stop naming composer keys while it does. */
	getOverlayState?: () => string;
	/** Active internal panel highlighted in the top panel bar (`headerStrip`). */
	getActivePanel?: () => PanelId;
	/** Switch directly to a top-bar panel (e.g. from a mouse click on `headerStrip`). */
	onSelectPanel?: (panel: PanelId) => void;
	/** True while clicking a top-bar tab is allowed (never over blocking modals). */
	canSelectPanel?: () => boolean;
	/** Interactive coding-peer pane rows projected into the Agents hub; empty when panes are off. */
	getPeerRows?: () => ReadonlyArray<import("./dispatch-row-model.js").DispatchBoardRow>;
	/** Lightweight running/needs-input peer counts for top-bar badges without building full rows. */
	getPeerBadgeCounts?: () => { running: number; needsInput: number };
	/** Monotonic version incremented when live peer membership or agent state changes. */
	getPeerVersion?: () => number;
	/** True while the Herdr Watch pane is visible; collapses the transient Fleet band to one summary rule. */
	isWatchPaneVisible?: () => boolean;
	/** Whether that prompt has a mutation to inspect, and whether it is open (issue #254). */
	getPermissionInspection?: () => import("./permission-hint.js").PermissionInspectionHint;
	/** Whether that prompt's terms are open, so the rail's Esc says it hides them rather than denying. */
	getPermissionTerms?: () => import("./permission-hint.js").PermissionTermsHint;
	getCwd?: () => string;
	/**
	 * True when this process resumed an existing session at boot (`--continue`,
	 * `--session <id>`). The header opens collapsed rather than showing
	 * fresh-start onboarding above a conversation that already has history.
	 */
	startsResumed?: boolean;
	resolveVisibleEventSequence?: (event: ChatLoopEvent) => number | null;
	resolveStreamIngress?: (
		event: ChatLoopEvent,
	) => { sequence: number; generation: string | number; ingressAt: number } | null;
	commitFrame?: (reason?: string) => Promise<unknown>;
	hasObservedBackpressure?: () => boolean;
	onSmoothStreamingMode?: (mode: SmoothStreamingMode, pacingActive: boolean) => void;
	scheduleInterval?: (callback: () => void, intervalMs: number) => PresentationTickerHandle;
	clearScheduledInterval?: (handle: PresentationTickerHandle) => void;
	now?: () => number;
	factories?: Partial<InteractivePresentationFactories>;
}

export interface PresentationToolEnd {
	toolCallId: string;
	isError: boolean;
	truncated: boolean;
	/** A chain that settled as steps the footer tallies on their own, so its start tally is withdrawn. */
	settledAsSteps?: boolean;
}

export interface InteractivePresentation {
	keybindings: PancodeKeybindingManager;
	banner: WelcomeDashboardComponent;
	chatPanel: ChatPanel;
	followUpQueuePanel: FollowUpQueuePanel;
	statusController: StatusController;
	dispatchBoardStore: DispatchBoardStore;
	contextActivityStore: ContextActivityStore;
	harnessFacts: HarnessFactsSource;
	/** True while the transient Fleet band or Herdr Watch pane owns live per-worker progress. */
	fleetOwnsLiveProgress(): boolean;
	footer: FooterDashboardPanel;
	notifications: NotificationCenter;
	notify(level: NotificationLevel, text: string, key?: string, ttlMs?: number): void;
	dismissContextBootstrapNotices(): void;
	announceTaskMemorySeedOffer(): void;
	collapseWelcomeDashboard(): void;
	editor: PancodeEditor;
	editorChrome: EditorChrome;
	dispatchBoard: DispatchBoardView;
	chatRenderer: CoalescingChatRenderer;
	io: RunIo;
	root: Component;
	changeOutputStyle(mutation: () => void): void;
	announceSettingChanges(): void;
	setLocalBashRunning(running: boolean, command?: string, settled?: ShellSettlement): void;
	/** The operator asked the running shell line to stop; it has not necessarily gone yet. */
	setLocalBashCancelling(): void;
	getQuotaSnapshots(): QuotaProviders;
	/** Fold one raw chat event into the ephemeral throughput shown only while this turn is active. */
	recordChatEvent(event: ChatLoopEvent): void;
	recordToolStart(toolCallId: string, toolName: string): void;
	recordToolEnd(result: PresentationToolEnd): void;
	/** Tools observed during this visit for the exit summary (excludes ledger-restored footer counts). */
	toolCounts(): ReadonlyMap<string, number>;
	/** Seed whole-session tool/error counts from an already-loaded resumed or switched branch ledger. */
	seedToolCounts(snapshot: ToolTallySnapshot): void;
	setLastTurnSummary(summary: TurnSummary | null): void;
	/** Drop every piece of presentation state that belonged to the old session. */
	resetForNewSession(): void;
	stopTickers(): void;
	disposeBeforeStatus(): void;
	disposeStatus(): void;
	dispose(): void;
}

const DEFAULT_FACTORIES: InteractivePresentationFactories = {
	createKeybindings: createKeybindingManager,
	createBanner: createWelcomeDashboard,
	createChatPanel,
	createFollowUpQueuePanel,
	createStatusController,
	createDispatchBoardStore,
	createContextActivityStore,
	createNotificationCenter,
	buildFooter: buildFooterDashboard,
	createEditor: (tui, chrome) => new PancodeEditor(tui, chrome),
	createAutocomplete: createSlashCommandAutocompleteProvider,
	createDispatchBoardView,
	createChatRenderer: createCoalescingChatRenderer,
	createIo: createCommandOutputRunIo,
	buildLayout,
};

/**
 * Construct the terminal-independent presentation graph around an injected
 * TUI. The composition root retains process/session ownership; this unit owns
 * visual components, their mutable footer projection, and their refresh
 * timers as one lifecycle.
 */
export function createInteractivePresentation(deps: InteractivePresentationDeps): InteractivePresentation {
	const factories = { ...DEFAULT_FACTORIES, ...deps.factories };
	const getCwd = deps.getCwd ?? (() => process.cwd());
	const now = deps.now ?? performance.now.bind(performance);
	const requestRender = (): void => deps.tui.requestRender();
	const sessionId = (): string | null => deps.session?.current()?.id ?? deps.getSessionId?.() ?? null;
	const scope: PresentationScope = {
		deps,
		factories,
		getCwd,
		now,
		requestRender,
		sessionId,
		bumpFacts: undefined,
		loopSnapshot: [],
		fleetBandRef: undefined,
		tickersStopped: false,
		footerToolErrors: 0,
		footerToolTruncatedResults: 0,
		cachedToolCounts: null,
		lastTurnSummary: null,
		liveGeneration: false,
		localBashStartedAt: null,
		composerEditor: null,
		localBashCancelledAt: null,
		lastShell: null,
		lastCompactionStop: null,
		dropCheck: undefined,
		transcriptView: undefined,
		get footer() {
			return footer;
		},
		set footer(value) {
			footer = value;
		},
		get telemetrySnapshot() {
			return telemetrySnapshot;
		},
		set telemetrySnapshot(value) {
			telemetrySnapshot = value;
		},
		get notifications() {
			return notifications;
		},
		get loopsStage() {
			return loopsStage;
		},
		get panelsStage() {
			return panelsStage;
		},
		get factsStage() {
			return factsStage;
		},
		get footerStage() {
			return footerStage;
		},
		get editorStage() {
			return editorStage;
		},
		get autocompleteStage() {
			return autocompleteStage;
		},
	};
	const loopsStage = createPresentationLoops(scope);
	const { resetLoopJobs } = loopsStage;
	let telemetrySnapshot: PresentationScope["telemetrySnapshot"];
	const panelsStage = createPresentationPanels(scope);
	const {
		banner,
		chatPanel,
		contextActivityStore,
		dispatchBoardStore,
		fleetOwnsLiveProgress,
		followUpQueuePanel,
		footerActiveTools,
		footerToolCounts,
		visitToolCounts,
		keybindings,
		quotaSummary,
		recordChatEvent,
		statusController,
	} = panelsStage;
	let footer!: FooterDashboardPanel;
	const factsStage = createPresentationFacts(scope);
	const { announceTaskMemorySeedOffer, dismissContextBootstrapNotices, harnessFacts, notifications, notify } =
		factsStage;
	const footerStage = createPresentationFooter(scope);
	const editorStage = createPresentationEditor(scope);
	const { announceSettingChanges, editor, editorChrome, readSettingState } = editorStage;
	const autocompleteStage = createPresentationAutocomplete(scope);
	const { chatRenderer, dispatchBoard, io, root } = createPresentationLayout(scope);
	const { disposeBeforeStatus, disposeStatus, stopTickers, syncMotion } = createPresentationTickers(scope);
	return {
		keybindings,
		banner,
		chatPanel,
		followUpQueuePanel,
		statusController,
		dispatchBoardStore,
		contextActivityStore,
		harnessFacts,
		fleetOwnsLiveProgress,
		footer,
		notifications,
		notify,
		dismissContextBootstrapNotices,
		announceTaskMemorySeedOffer,
		collapseWelcomeDashboard: () => {
			if (banner.collapseToSessionHeader()) requestRender();
		},
		editor,
		editorChrome,
		dispatchBoard,
		chatRenderer,
		io,
		root,
		setLocalBashRunning(running, _command, settled) {
			scope.lastShell = running ? null : (settled ?? null);
			scope.lastCompactionStop = null;
			scope.localBashStartedAt = running ? Date.now() : null;
			scope.localBashCancelledAt = null;
			syncMotion();
			harnessFacts.bump();
			footer.refresh();
			requestRender();
		},
		setLocalBashCancelling() {
			if (scope.localBashStartedAt === null) return;
			scope.localBashCancelledAt = Date.now();
			harnessFacts.bump();
			footer.refresh();
			requestRender();
		},
		changeOutputStyle: (mutation) =>
			chatRenderer.mutate(
				() =>
					preserveTranscriptScroll(scope.transcriptView, deps.terminal.columns, () => {
						mutation();
						setPresentationTier(readSettingState().output);
					}),
				"output-style",
			),
		announceSettingChanges,
		getQuotaSnapshots: () => {
			quotaSummary.peekSnapshots();
			return deps.telemetry.read?.quota().providers ?? [];
		},
		recordChatEvent,
		recordToolStart: (toolCallId, toolName) => {
			footerActiveTools.set(toolCallId, toolName);
			footerToolCounts.set(toolName, (footerToolCounts.get(toolName) ?? 0) + 1);
			visitToolCounts.set(toolName, (visitToolCounts.get(toolName) ?? 0) + 1);
			scope.cachedToolCounts = null;
			harnessFacts.bump();
		},
		recordToolEnd: ({ toolCallId, isError, truncated, settledAsSteps }) => {
			const started = footerActiveTools.get(toolCallId);
			if (started === undefined) return;
			footerActiveTools.delete(toolCallId);
			if (settledAsSteps === true) {
				const footerLeft = (footerToolCounts.get(started) ?? 1) - 1;
				if (footerLeft > 0) footerToolCounts.set(started, footerLeft);
				else footerToolCounts.delete(started);
				const visitLeft = (visitToolCounts.get(started) ?? 1) - 1;
				if (visitLeft > 0) visitToolCounts.set(started, visitLeft);
				else visitToolCounts.delete(started);
			}
			if (isError) scope.footerToolErrors += 1;
			if (truncated) scope.footerToolTruncatedResults += 1;
			scope.cachedToolCounts = null;
			harnessFacts.bump();
		},
		toolCounts: () => visitToolCounts,
		seedToolCounts: (snapshot) => {
			footerToolCounts.clear();
			footerActiveTools.clear();
			for (const [name, count] of Object.entries(snapshot.tools)) {
				if (count > 0) footerToolCounts.set(name, count);
			}
			scope.footerToolErrors = snapshot.errors;
			scope.footerToolTruncatedResults = snapshot.truncatedResults ?? 0;
			scope.cachedToolCounts = null;
			harnessFacts.bump();
		},
		setLastTurnSummary: (summary) => {
			scope.lastTurnSummary = summary;
			scope.lastShell = null;
			scope.lastCompactionStop = null;
			harnessFacts.bump();
		},
		resetForNewSession: () => {
			resetLoopJobs();
			banner.resetToLaunchpad();
			footerToolCounts.clear();
			visitToolCounts.clear();
			footerActiveTools.clear();
			scope.footerToolErrors = 0;
			scope.footerToolTruncatedResults = 0;
			scope.cachedToolCounts = null;
			scope.lastTurnSummary = null;
			scope.lastShell = null;
			scope.lastCompactionStop = null;
			scope.liveGeneration = false;
			statusController.reset();
			harnessFacts.bump();
			// A timed notice spoke about a moment in the session that just ended; a pinned one states a condition still true.
			for (const notice of notifications.list()) if (notice.expiresAt !== null) notifications.dismiss(notice.id);
			notifications.clearEnded?.();
		},
		stopTickers,
		disposeBeforeStatus,
		disposeStatus,
		dispose: () => {
			stopTickers();
			disposeBeforeStatus();
			disposeStatus();
		},
	};
}
