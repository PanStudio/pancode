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
import { createContextBoard } from "./context-board.js";
import { presentContextCommands } from "./context-command-presentation.js";
import { wireDispatchBoardWindowTabs } from "./dispatch-board-tabs.js";
import { createExitSummaryCollector } from "./exit-summary-collector.js";
import { createGoalProjection } from "./goal-actions.js";
import type { InteractiveDeps } from "./interactive-deps.js";
import { createProcessInteractiveShell, getActiveRenderTrace } from "./interactive-shell.js";
import { returnToLiveEdge } from "./layout.js";
import { motionClockFor } from "./motion.js";
import type { OverlayLifecycleController } from "./overlay-lifecycle.js";
import { writeInputWedgeDump } from "./render-trace.js";
import { createSessionFileRecorder, sessionFileOutcomeForExitCode } from "./session-file.js";
import { createSessionTranscript } from "./session-transcript.js";
import type { StreamIngress } from "./stream-pacer.js";
import { processAutoPacingAllowed } from "./stream-pacing-policy.js";
import { createWorkspaceFacts } from "./workspace-facts.js";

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
	let waitingSessionId: string | null = null;
	const sessionFile = createSessionFileRecorder({
		...(deps.sessionFile ? { path: deps.sessionFile } : {}),
		snapshot: () => exitSummary.snapshot(),
		session: () => exitSummary.namedSession(),
		cwd: process.cwd(),
		onLiveChange: (activity, sessionName) => {
			// The exit summary names no session until its first model turn ends; the live record needs it from the start (#103).
			const sessionId = deps.session?.current()?.id ?? null;
			if (sessionId !== null) updateSessionLiveActivity(sessionId, activity, sessionName);
			const waiting = activity.waitingOn ? sessionId : null;
			if (waiting !== waitingSessionId) {
				waitingSessionId = waiting;
				tui.requestRender();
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
		turnState: () => (waitingSessionId !== null ? "waiting" : deps.chat.turnPhase().kind !== "idle" ? "working" : "idle"),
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
		get goalProjection() {
			return goalProjection;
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
	const goalProjection = deps.session
		? createGoalProjection({
				current: () => deps.session?.current() ?? null,
				waitingSessionId: () => waitingSessionId,
				rows: () => appPresentation.dispatchBoardStore.liveRows(),
				refresh: () => appPresentation.threadHeader?.refresh(),
			})
		: null;
	if (goalProjection) getTerminationCoordinator().onDrain(goalProjection.dispose);
	const boardWindowTabs = wireDispatchBoardWindowTabs(deps.terminalHost, {
		defaultCwd: () => deps.session?.current()?.cwd ?? process.cwd(),
		sessionId: () => deps.session?.current()?.id ?? null,
		rows: () => appPresentation.dispatchBoardStore.allLiveRows(),
		onMapChange: () => tui.requestRender(),
		board: appPresentation.dispatchBoard,
		warn: (text, key) => notify("warning", text, key),
	});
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
		boardWindowTabs?.dispose();
		contextBoard?.dispose();
		workspaceFacts.dispose();
		clearTimeout(scope.updateTimer);
		updateAbort.abort();
		clearTimeout(scope.startupTimer);
		startupAbort.abort();
		removeDiagnosticSink();
	}
}
