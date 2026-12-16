// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { installDiagnosticSink } from "../core/diagnostics.js";
import { isRestartHandoff } from "../core/restart-status.js";
import { mainRoute } from "../core/route-layers.js";
import { getTerminationCoordinator } from "../core/termination.js";
import { pancodeStateDir } from "../core/xdg.js";
import { TuiAltScreen } from "../engine/tui.js";
import { updateSessionLiveActivity } from "../lib/heartbeat/heartbeat.js";
import type { ChatLoopEvent } from "../session-control/chat-loop.js";
import { readWorkerRunResultFacts } from "../session-control/worker-run-results.js";
import { createAppEditor } from "./application/editor.js";
import { createAppExtensions } from "./application/extensions.js";
import { createAppInput } from "./application/input.js";
import { createAppOverlays } from "./application/overlays.js";
import { createAppPresentation } from "./application/presentation.js";
import { createAppProjection } from "./application/projection.js";
import type { ApplicationScope } from "./application/scope.js";
import { createAppSlash } from "./application/slash.js";
import { createAppStartup } from "./application/startup.js";
import { createAppTurnSources } from "./application/turn-sources.js";
import type { ApplicationController } from "./application-controller.js";
import { copyPlainPath, createTerminalClipboardCopy } from "./command-clipboard.js";
import { createContextBoard } from "./context-board.js";
import { presentContextCommands } from "./context-command-presentation.js";
import { isTerminalStatus } from "./dispatch-row-model.js";
import { createExitSummaryCollector } from "./exit-summary-collector.js";
import { createFolderSource } from "./folder-rail-actions.js";
import type { InteractiveDeps } from "./interactive-deps.js";
import { createProcessInteractiveShell, getActiveRenderTrace } from "./interactive-shell.js";
import { focusedComponent, keyboardOwner } from "./keyboard-owner.js";
import { returnToLiveEdge } from "./layout.js";
import { motionClockFor } from "./motion.js";
import type { OverlayLifecycleController } from "./overlay-lifecycle.js";
import { writeInputWedgeDump } from "./render-trace.js";
import { createSessionFileRecorder, sessionFileOutcomeForExitCode } from "./session-file.js";
import { createSessionTranscript } from "./session-transcript.js";
import { readSideRailWidth, rememberSideRailWidth } from "./side-rail-width.js";
import { createAgentTabs } from "./sidebar-agent-tabs.js";
import { createAgentNav } from "./sidebar-agents.js";
import { askOne, createGoalNav } from "./sidebar-goals.js";
import { createSidebarNavController, sidebarThreadUsage } from "./sidebar-nav.js";
import { rowNeedsInput } from "./sidebar-nav-model.js";
import { createSidebarRail, isSidebarRailEligible, type SidebarRail } from "./sidebar-rail.js";
import type { StreamIngress } from "./stream-pacer.js";
import { processAutoPacingAllowed } from "./stream-pacing-policy.js";
import { createWorkspaceFacts } from "./workspace-facts.js";

const RAIL_RUN_EVENTS = [
	"run.enqueued",
	"run.started",
	"run.completed",
	"run.failed",
	"run.settled",
	"run.aborted",
	"run.foreign_observed",
] as const;

const RAIL_SESSION_EVENTS = [
	"session.parked",
	"session.reattached",
	"session.created",
	"session.renamed",
	"session.title_changed",
] as const;

function wireSidebarRailSubscriptions(
	rail: SidebarRail,
	deps: InteractiveDeps,
	setFleetAttention: (count: number) => void,
	cleanups: Array<() => void>,
): void {
	const live = () => rail.scheduleRefresh();
	const history = () => rail.scheduleRefresh(true);
	let runSignal: string | null = null;
	cleanups.push(
		deps.telemetry.subscribe(({ runs }) => {
			const active = runs.filter((run) => !isTerminalStatus(run.status));
			setFleetAttention(active.filter((run) => rowNeedsInput(run)).length);
			if (!rail.isExpanded()) {
				runSignal = null;
				return;
			}
			const signal = JSON.stringify(
				active.map((run) => [
					run.runId,
					run.agentId,
					run.taskSummary,
					run.status,
					run.phase?.stepId,
					run.progress?.phase,
					run.progress?.currentAction?.tool,
					rowNeedsInput(run),
				]),
			);
			if (signal !== runSignal) live();
			runSignal = signal;
		}),
		...RAIL_RUN_EVENTS.map((event) => deps.bus.subscribe(event, live)),
		...RAIL_SESSION_EVENTS.map((event) => deps.bus.subscribe(event, history)),
		deps.bus.subscribe("context.snapshotted", live),
	);
	if (deps.telemetry.snapshot().runs.some((run) => !isTerminalStatus(run.status))) live();
	const stopCost = deps.telemetry.read?.subscribe("cost", live);
	const stopPlans = deps.fleetRuns?.watch(() => ({
		started: live,
		stepDispatched: live,
		stepSettled: live,
		settled: live,
	}));
	if (stopCost) cleanups.push(stopCost);
	if (stopPlans) cleanups.push(stopPlans);
}

function attachSessionFileListeners(
	deps: InteractiveDeps,
	sessionFile: ReturnType<typeof createSessionFileRecorder>,
): Array<() => void> {
	// The live record follows the permission card and session switches for every live interactive session,
	// writing `--session-file` when configured and updating `stateDir/live/<id>.json` for all open sessions.
	const cleanups: Array<() => void> = [
		deps.bus.subscribe("approval.requested", (payload) => sessionFile.observeApprovalRequested(payload)),
		deps.bus.subscribe("approval.resolved", (payload) => sessionFile.observeApprovalResolved(payload)),
		deps.bus.subscribe("session.reattached", () => sessionFile.observeSessionChanged()),
	];
	if (deps.sessionFile) {
		// A clean exit records first with what ended it; a signal records in the drain while the session is still
		// readable; anything else that ends the process records at exit. /restart hands the record to its child.
		const recordAt = (code: number): void => {
			if (getTerminationCoordinator().hasExitHandoff() || isRestartHandoff()) return;
			sessionFile.record(sessionFileOutcomeForExitCode(code), code);
		};
		getTerminationCoordinator().onDrain(() => recordAt(getTerminationCoordinator().getExitCode()));
		const onProcessExit = (code: number): void => recordAt(code);
		process.once("exit", onProcessExit);
		cleanups.push(() => process.off("exit", onProcessExit));
	}
	return cleanups;
}

export async function createInteractiveApplication(host: InteractiveDeps): Promise<number> {
	const deps = presentContextCommands(host);
	const initialInterface = deps.getSettings?.().interface;
	const initialFrameRate = initialInterface?.frameRate;
	const initialSmoothStreaming = initialInterface?.smoothStreaming ?? "off";
	const lease = deps.terminalLease;
	let removeDiagnosticSink = () => {};
	const shell =
		lease?.shell ??
		createProcessInteractiveShell({
			tuiMode: deps.getSettings?.().interface.mode ?? "regular",
			streamPacingActive:
				initialSmoothStreaming === "on" || (initialSmoothStreaming === "auto" && processAutoPacingAllowed()),
			...(deps.onFirstFrameCommit ? { onFirstFrameCommit: deps.onFirstFrameCommit } : {}),
		});
	const { terminal, tui } = shell;
	if (initialFrameRate !== undefined) tui.frameClock.setRate(initialFrameRate);
	const liveEdge = (): void => returnToLiveEdge(tui);
	const renderTrace = getActiveRenderTrace();
	// SIGTERM is the kill an operator reaches for when a pane stops answering, so
	// it is where the always-on input-wedge ring has to land (#224). It writes
	// synchronously from its own listener rather than from a termination hook: a
	// session wedged badly enough to be killed may never reach the coordinator's
	// asynchronous drain, and this dump has to survive that.
	const dumpInputWedgeOnTerminate = renderTrace
		? (): void => {
				try {
					writeInputWedgeDump(pancodeStateDir(), renderTrace.snapshotInputWedge());
				} catch {
					// Best effort. The process is ending either way.
				}
			}
		: null;
	if (dumpInputWedgeOnTerminate) process.on("SIGTERM", dumpInputWedgeOnTerminate);
	let visibleEventSequence = 0;
	let visibleEventGeneration = 0;
	// isStreaming() holds until the submit settles, about 80 ms after agent_end
	// painted the reply and its "Done" line; the exit guard waits that tail out.
	let agentRunEnded = true;
	const recordChatEventIngress = (event: ChatLoopEvent): StreamIngress | undefined => {
		if (event.type === "agent_end") agentRunEnded = true;
		if (event.type === "agent_start") {
			agentRunEnded = false;
			const goal = sidebarRail?.snapshot()?.goals.find((item) => item.row.current);
			if (goal?.label === "Untitled goal") sidebarRail?.scheduleRefresh(true);
			visibleEventGeneration += 1;
			renderTrace?.beginGeneration();
			return;
		}
		if (event.type !== "text_delta" && event.type !== "thinking_delta") return;
		const ingressAt = tui.frameClock.now();
		const sequence = renderTrace
			? renderTrace.recordVisibleEvent({
					kind: event.type === "text_delta" ? "text" : "thinking",
					contentIndex: event.contentIndex,
					delta: event.delta,
				})
			: ++visibleEventSequence;
		return { sequence, generation: visibleEventGeneration, ingressAt };
	};
	let applicationController: ApplicationController;
	const workspaceFacts = createWorkspaceFacts({
		cwd: process.cwd(),
		getSessionWorkspace: () => deps.session?.current()?.workspace ?? null,
		// The workspace probe lands after first paint now; ask for the frame that
		// shows the branch chip once it does. The footer keeps the text it last
		// composed until it is refreshed, so a frame alone would repaint the old
		// branch, or `no Git branch`.
		onRefreshed: () => {
			refreshPresentationFooter();
			tui.requestRender();
		},
		...(deps.extensions ? { extensions: deps.extensions } : {}),
	});
	const { refreshLiveWorkspaceGit } = workspaceFacts;
	let refreshPresentationFooter = (): void => {};
	const sessionTranscript = createSessionTranscript({
		...(deps.session ? { session: deps.session } : {}),
		...(deps.getSessionId ? { getSessionId: deps.getSessionId } : {}),
		...(deps.getSettings ? { getSettings: deps.getSettings } : {}),
		...(deps.readSessionEntries ? { readSessionEntries: deps.readSessionEntries } : {}),
		chat: deps.chat,
		refreshStatus: () => refreshPresentationFooter(),
	});
	const { readStructuredEntries } = sessionTranscript;
	const exitSummary = createExitSummaryCollector({
		bus: deps.bus,
		telemetry: deps.telemetry,
		dispatch: deps.dispatch,
		...(deps.session ? { session: deps.session } : {}),
		getTurns: sessionTranscript.liveSessionTurns,
		refreshTurns: sessionTranscript.refreshTurnCount,
		firstLedgerBaseline: sessionTranscript.firstLedgerBaseline,
		beginTurnStint: sessionTranscript.beginTurnStint,
		getToolCounts: () => presentation.toolCounts(),
		...(deps.readSessionEntries ? { readSessionEntries: deps.readSessionEntries } : {}),
		...(deps.gitHookChanges !== undefined ? { gitHookChanges: deps.gitHookChanges } : {}),
		...(deps.autonomy !== undefined ? { autonomy: deps.autonomy } : {}),
		readRunResult: (runId) => readWorkerRunResultFacts(runId, deps.stateDir),
		getModel: () => {
			const settings = deps.getSettings?.();
			const main = settings ? mainRoute(settings) : null;
			return main?.connection && main.model ? { connection: main.connection, model: main.model } : null;
		},
	});
	let sidebarRail: SidebarRail | null = null;
	let waitingSessionId: string | null = null;
	let fleetAttention = 0;
	const sessionFile = createSessionFileRecorder({
		...(deps.sessionFile ? { path: deps.sessionFile } : {}),
		snapshot: () => exitSummary.snapshot(),
		cwd: process.cwd(),
		onLiveChange: (sessionId, activity, sessionName) => {
			if (sessionId !== null) updateSessionLiveActivity(sessionId, activity, sessionName);
			const waiting = activity.waitingOn ? sessionId : null;
			if (waiting !== waitingSessionId) {
				waitingSessionId = waiting;
				if (sidebarRail?.isExpanded()) sidebarRail.scheduleRefresh();
				else if (sidebarRail !== null) tui.requestRender();
			}
		},
	});
	const sessionFileCleanups = attachSessionFileListeners(deps, sessionFile);
	const disposeSessionFileListeners = (): void => {
		for (const cleanup of sessionFileCleanups.splice(0)) cleanup();
	};
	let overlayLifecycle: OverlayLifecycleController;
	const scope: ApplicationScope = {
		deps,
		terminal,
		tui,
		shell,
		lease,
		workspaceFacts,
		sessionTranscript,
		readStructuredEntries,
		recordChatEventIngress,
		exitSummary,
		sessionFile,
		disposeSessionFileListeners,
		refreshLiveWorkspaceGit,
		renderTrace,
		dumpInputWedgeOnTerminate,
		liveEdge,
		get refreshPresentationFooter() {
			return refreshPresentationFooter;
		},
		set refreshPresentationFooter(value) {
			refreshPresentationFooter = value;
		},
		leaderArmed: false,
		shutdownArmed: false,
		voiceState: null,
		turnState: () => (waitingSessionId !== null ? "waiting" : deps.chat.isStreaming() ? "working" : "idle"),
		updateTimer: undefined,
		updateMonitor: undefined,
		upgradeFlow: undefined,
		refreshOperatorUi: (): void => {},
		scheduleOperatorMaintenance: (): void => {},
		operatorTimer: undefined,
		finishExtensionStartup: (): void => {},
		adoptLiveWorker: () => undefined,
		arcade: null,
		reportOffers: null,
		lastOperatorInputAt: Date.now(),
		startupTimer: undefined,
		get keybindings() {
			return keybindings;
		},
		get chatPanel() {
			return chatPanel;
		},
		get notifications() {
			return notifications;
		},
		get notify() {
			return notify;
		},
		get editor() {
			return editor;
		},
		get chatRenderer() {
			return chatRenderer;
		},
		get slashRuntime() {
			return slashRuntime;
		},
		get editorSubmit() {
			return editorSubmit;
		},
		get overlayLifecycle() {
			return overlayLifecycle;
		},
		set overlayLifecycle(value) {
			overlayLifecycle = value;
		},
		get interactiveRestart() {
			return interactiveRestart;
		},
		get showMachineTurn() {
			return showMachineTurn;
		},
		get startNewSession() {
			return startNewSession;
		},
		get goalNav() {
			return goalNav;
		},
		get sidebarNav() {
			return sidebarNav;
		},
		get sidebarRail() {
			return sidebarRail;
		},
		suggestionController: null,
		get contextBoard() {
			return contextBoard;
		},
		get appExtensions() {
			return appExtensions;
		},
		get appPresentation() {
			return appPresentation;
		},
		get applicationController() {
			return applicationController;
		},
		set applicationController(value) {
			applicationController = value;
		},
		get agentRunEnded() {
			return agentRunEnded;
		},
		get removeDiagnosticSink() {
			return removeDiagnosticSink;
		},
		get operatorSubscriptions() {
			return operatorSubscriptions;
		},
		get detachedBatchWake() {
			return detachedBatchWake;
		},
		get appProjection() {
			return appProjection;
		},
		get appEditor() {
			return appEditor;
		},
		get appOverlays() {
			return appOverlays;
		},
		get appTurnSources() {
			return appTurnSources;
		},
		get appInput() {
			return appInput;
		},
		get appStartup() {
			return appStartup;
		},
		get interactiveSubscriptions() {
			return interactiveSubscriptions;
		},
	};
	const appExtensions = createAppExtensions(scope);
	const { updateAbort } = appExtensions;
	const isSidebarSurfaceFree = (): boolean => {
		const overlays = scope.overlayLifecycle;
		return (
			overlays !== undefined &&
			!(scope.arcade?.isOpen() === true) &&
			!(tui instanceof TuiAltScreen && tui.isSearchFocused) &&
			!overlays.isAskUserWaiting() &&
			overlays.permissionCards().cardOnScreen() === null &&
			deps.toolRegistry?.hasParkedCalls() !== true &&
			(scope.appPresentation?.panelRouter.canSwitch() ?? overlays.getState() === "closed")
		);
	};
	const copyPathWriter = createTerminalClipboardCopy((sequence) => terminal.write(sequence));
	let agentNav: ReturnType<typeof createAgentNav> | null = null;
	const initialRailWidth =
		tui instanceof TuiAltScreen && isSidebarRailEligible(initialInterface?.mode ?? "regular")
			? readSideRailWidth()
			: undefined;
	sidebarRail =
		tui instanceof TuiAltScreen && isSidebarRailEligible(initialInterface?.mode ?? "regular")
			? createSidebarRail({
					initialExpanded: deps.initialSidebarRailExpanded ?? false,
					...(initialRailWidth !== undefined ? { initialWidth: initialRailWidth } : {}),
					onWidthChosen: rememberSideRailWidth,
					getNav: () => scope.sidebarNav,
					canInteract: () => !scope.leaderArmed && isSidebarSurfaceFree(),
					canToggleFromLeader: isSidebarSurfaceFree,
					getAttentionCount: () => fleetAttention + Number(waitingSessionId !== null),
					turnState: () => scope.turnState(),
					getTerminalColumns: () => terminal.columns,
					getViewportRows: () => Math.max(1, terminal.rows ?? process.stdout.rows ?? 24),
					requestRender: () => tui.requestRender(),
					onExpandedChange: (expanded) => {
						if (!expanded) agentNav?.pause();
					},
					onFocusChange: () => refreshPresentationFooter(),
					folders: createFolderSource({
						ask: (questions, options) => scope.overlayLifecycle.openTransientAskUserOverlayState(questions, options),
						notify: (level, text) => notify(level, text, "sidebar:folders"),
						goals: () => goalNav,
						mention: (text) => {
							sidebarRail?.blur();
							tui.setFocus(editor);
							editor.insertTextAtCursor(text);
						},
						copy: (text) => void copyPlainPath(text, { copyText: copyPathWriter, notify }),
						reveal: (folder) => sidebarRail?.revealFolder(folder),
					}),
					onError: (message) => notify("error", message, "sidebar:error"),
					onActionOutcome: (result) => {
						const outcome = result.outcome;
						if (outcome.status === "done" && "notice" in outcome && outcome.notice) {
							notify("info", outcome.notice, `sidebar:${result.kind}`);
						}
						if ((outcome.status === "unavailable" || outcome.status === "blocked") && outcome.reason) {
							notify("info", outcome.reason, `sidebar:${result.kind}`);
						}
						if (outcome.status === "not-found")
							notify("info", "This run is no longer live. Open Agents for its history.", "sidebar:run");
					},
				})
			: null;
	// Every fullscreen screen can show the context board; the regular screen's transcript is the terminal's own.
	const contextBoard =
		tui instanceof TuiAltScreen
			? createContextBoard({
					chat: deps.chat,
					bus: deps.bus,
					...(deps.telemetry.read ? { telemetry: deps.telemetry.read } : {}),
					motion: motionClockFor(tui),
					terminal,
					requestRender: () => tui.requestRender(),
					inspect: () => scope.overlayLifecycle.openContextViewOverlayState(),
					onFocusChange: () => refreshPresentationFooter(),
				})
			: null;
	const appPresentation = createAppPresentation(scope);
	const { presentation, keybindings, chatPanel, notifications, notify, editor, chatRenderer } = appPresentation;
	const appProjection = createAppProjection(scope);
	const { interactiveRestart } = appProjection;
	const slashRuntime = createAppSlash(scope);

	const appEditor = createAppEditor(scope);
	const { editorSubmit } = appEditor;
	const appOverlays = createAppOverlays(scope);
	const { startNewSession } = appOverlays;
	const DRAFT_BLOCKER = "Finish or clear the composer draft first.";
	const leaveBlocker = (): string | null =>
		editor.getText()
			? DRAFT_BLOCKER
			: deps.chat.isStreaming() || deps.chat.queueEntries().length || editorSubmit.hasActiveEditorBash()
				? "Finish the current work before switching goals."
				: null;
	const goalNav = deps.session
		? createGoalNav({
				current: () => deps.session?.current() ?? null,
				waitingSessionId: () => waitingSessionId,
				rows: () => appPresentation.dispatchBoardStore.liveRows(),
				leaveBlocker,
				ask: (questions, options) => scope.overlayLifecycle.openTransientAskUserOverlayState(questions, options),
				resumeSession: (id) => scope.overlayLifecycle.openResumeOverlayState(id),
				startNewSession: (threadId) => startNewSession({ threadId }),
				refresh: () => sidebarRail?.scheduleRefresh(true),
			})
		: null;
	const agentTabs = createAgentTabs(deps.terminalHost, {
		defaultCwd: () => deps.session?.current()?.cwd ?? process.cwd(),
		sessionId: () => deps.session?.current()?.id ?? null,
		rows: () => appPresentation.dispatchBoardStore.allLiveRows(),
		onMapChange: () => tui.requestRender(),
		board: appPresentation.dispatchBoard,
		warn: (text, key) => notify("warning", text, key),
		confirm: async (question, yes) =>
			(
				await askOne(
					(questions, options) => scope.overlayLifecycle.openTransientAskUserOverlayState(questions, options),
					"Close tab",
					question,
					[yes, "Cancel"],
				)
			)?.option === yes,
	});
	agentNav = sidebarRail
		? createAgentNav({
				sessionId: () => deps.session?.current()?.id ?? null,
				watching: () => sidebarRail?.isExpanded() === true,
				refresh: (rescan) => sidebarRail?.scheduleRefresh(rescan),
				ask: (questions, options) => scope.overlayLifecycle.openTransientAskUserOverlayState(questions, options),
				steer: (runId, text) => deps.dispatch.steer(runId, text),
				notify: (text) => notify("info", text, "sidebar:agents"),
				tabs: agentTabs,
			})
		: null;
	const sidebarNav = createSidebarNavController({
		getCwd: () => deps.session?.current()?.cwd ?? process.cwd(),
		getRows: () => appPresentation.dispatchBoardStore.allLiveRows(),
		getCurrentSession: () => deps.session?.current() ?? null,
		getCurrentUsage: (id) => sidebarThreadUsage(deps.telemetry.read?.live() ?? null, id),
		workspaceActionBlocker: leaveBlocker,
		...(goalNav ? { goals: goalNav } : {}),
		...(agentNav ? { agents: agentNav } : {}),
		openThread: (id) => scope.overlayLifecycle.openResumeOverlayState(id),
		getSelectedRunId: () => appPresentation.dispatchBoard.selectedRow()?.runId ?? null,
		getOverlayState: () => scope.overlayLifecycle.getState(),
		isSearchFocused: () => tui instanceof TuiAltScreen && tui.isSearchFocused,
		hasPendingModalInput: () =>
			scope.overlayLifecycle.isAskUserWaiting() ||
			scope.overlayLifecycle.permissionCards().cardOnScreen() !== null ||
			deps.toolRegistry?.hasParkedCalls() === true,
		isOverlaySafeToLeave: (state) => {
			if (state === "dispatch-board") {
				return !appPresentation.dispatchBoard.cancelArmed() && !appPresentation.dispatchBoard.isInlineSteerOpen();
			}
			if (state === "board" || state === "collectives" || state === "context-view" || state === "usage") {
				return true;
			}
			if (state === "tasks" || state === "view" || state === "memory") {
				return keyboardOwner(focusedComponent(tui)).hasPendingInput !== true;
			}
			return false;
		},
		closeOverlay: () => scope.overlayLifecycle.closeOverlay(),
		openFleetRuns: () => scope.overlayLifecycle.toggleDispatchBoardOverlay(),
		selectRun: (runId, options) => appPresentation.dispatchBoard.selectRun(runId, options),
		openSettings: (area) => scope.overlayLifecycle.openSettingsOverlayState(area),
		canOpenSettings: () => deps.getSettings !== undefined && deps.writeSettings !== undefined,
		requestRender: () => tui.requestRender(),
	});
	if (sidebarRail) {
		wireSidebarRailSubscriptions(
			sidebarRail,
			deps,
			(count) => {
				if (count === fleetAttention) return;
				fleetAttention = count;
				if (!sidebarRail?.isExpanded()) tui.requestRender();
			},
			sessionFileCleanups,
		);
		const rail = sidebarRail;
		sessionFileCleanups.push(
			tui.addTerminalReportListener((data) => {
				rail.trackPointer(data);
				return undefined;
			}),
		);
	}
	sessionFileCleanups.push(
		scope.overlayLifecycle.permissionCards().onCardShown((view) => sessionFile.observeApprovalCardShown(view)),
	);
	sessionFile.publishLive();
	const appTurnSources = createAppTurnSources(scope);
	const { showMachineTurn, detachedBatchWake, interactiveSubscriptions } = appTurnSources;
	const appInput = createAppInput(scope);

	const appStartup = createAppStartup(scope);
	const { operatorSubscriptions, startupAbort } = appStartup;

	removeDiagnosticSink = installDiagnosticSink((text, level) => {
		const message = text.trim();
		if (message) notify(level, message, `diagnostic:${message}`);
	});
	try {
		return await scope.applicationController.run;
	} finally {
		sidebarRail?.dispose();
		agentNav?.dispose();
		goalNav?.dispose();
		contextBoard?.dispose();
		workspaceFacts.dispose();
		clearTimeout(scope.updateTimer);
		updateAbort.abort();
		clearTimeout(scope.startupTimer);
		startupAbort.abort();
		removeDiagnosticSink();
	}
}
