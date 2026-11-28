// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { installDiagnosticSink } from "../core/diagnostics.js";
import { hydrateHarnessProfile } from "../core/harness-profile.js";
import { readPancodeVersion } from "../core/package-root.js";
import { isRestartHandoff } from "../core/restart-status.js";
import { getTerminationCoordinator } from "../core/termination.js";
import { immediateSequence } from "../core/timers.js";
import { pancodeStateDir } from "../core/xdg.js";
import { subscribeExtensionObservations } from "../domains/extensions/bus-observations.js";
import type { ChatLoopEvent } from "../session-control/chat-loop.js";
import { readWorkerRunResultFacts } from "../session-control/worker-run-results.js";
import { createAppEditor } from "./application/editor.js";
import { createAppExtensions } from "./application/extensions.js";
import { createAppInput } from "./application/input.js";
import {
	createAppOverlays,
	REPORT_OFFER_AWAY_MS,
	REPORT_OFFER_NOTICE_KEY,
	REPORT_OFFER_TTL_MS,
} from "./application/overlays.js";
import { createAppPanes } from "./application/panes.js";
import { createAppPresentation } from "./application/presentation.js";
import { createAppProjection } from "./application/projection.js";
import type { ApplicationScope } from "./application/scope.js";
import { createAppSlash } from "./application/slash.js";
import type { ApplicationController } from "./application-controller.js";
import { warmTranscriptRender } from "./chat-panel.js";
import { appendNotice } from "./command-output.js";
import { presentContextCommands } from "./context-command-presentation.js";
import { createExitSummaryCollector } from "./exit-summary-collector.js";
import type { InteractiveDeps } from "./interactive-deps.js";
import { createProcessInteractiveShell, getActiveRenderTrace } from "./interactive-shell.js";
import { returnToLiveEdge } from "./layout.js";
import type { OverlayLifecycleController } from "./overlay-lifecycle.js";
import { projectShadowNotice } from "./project-shadow-notice.js";
import { writeInputWedgeDump } from "./render-trace.js";
import { createSessionFileRecorder, sessionFileOutcomeForExitCode } from "./session-file.js";
import { createSessionTranscript } from "./session-transcript.js";
import { processAutoPacingAllowed } from "./stream-pacing-policy.js";
import { createWorkspaceFacts } from "./workspace-facts.js";

export async function createInteractiveApplication(host: InteractiveDeps): Promise<number> {
	const deps = presentContextCommands(host);
	const initialInterface = deps.getSettings?.().interface;
	const initialSmoothStreaming = initialInterface?.smoothStreaming ?? "off";
	const initialAutoPacingAllowed = processAutoPacingAllowed(false);
	const lease = deps.terminalLease;
	let removeDiagnosticSink = () => {};
	const shell =
		lease?.shell ??
		createProcessInteractiveShell({
			tuiMode: deps.getSettings?.().interface.mode ?? "regular",
			streamPacingActive:
				initialSmoothStreaming === "on" || (initialSmoothStreaming === "auto" && initialAutoPacingAllowed),
			...(deps.onFirstFrameCommit ? { onFirstFrameCommit: deps.onFirstFrameCommit } : {}),
		});
	const { terminal, tui } = shell;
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
	const visibleEventIngress = new WeakMap<
		object,
		{ sequence: number; traceSequence: number; generation: number; ingressAt: number }
	>();
	let visibleEventSequence = 0;
	let visibleEventGeneration = 0;
	// isStreaming() holds until the submit settles, about 80 ms after agent_end
	// painted the reply and its "Done" line; the exit guard waits that tail out.
	let agentRunEnded = true;
	const recordChatEventIngress = (event: ChatLoopEvent): void => {
		if (event.type === "agent_end") agentRunEnded = true;
		if (event.type === "agent_start") {
			agentRunEnded = false;
			visibleEventGeneration += 1;
			renderTrace?.beginGeneration();
			return;
		}
		if (event.type !== "text_delta" && event.type !== "thinking_delta") return;
		visibleEventSequence += 1;
		const ingress = {
			sequence: visibleEventSequence,
			traceSequence: visibleEventSequence,
			generation: visibleEventGeneration,
			ingressAt: performance.now(),
		};
		visibleEventIngress.set(event, ingress);
		if (renderTrace) {
			ingress.traceSequence = renderTrace.recordVisibleEvent({
				kind: event.type === "text_delta" ? "text" : "thinking",
				contentIndex: event.contentIndex,
				delta: event.delta,
			});
		}
	};
	let applicationController: ApplicationController;
	const workspaceFacts = createWorkspaceFacts({
		cwd: process.cwd(),
		getSessionWorkspace: () => deps.session?.current()?.workspace ?? null,
		// The workspace probe lands after first paint now; ask for the frame that
		// shows the branch chip once it does. The footer keeps the text it last
		// composed until it is refreshed, so a frame alone repainted the old
		// branch, or `no Git branch`, until the next five-second tick composed it.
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
		getToolCounts: () => presentation.toolCounts(),
		...(deps.readSessionEntries ? { readSessionEntries: deps.readSessionEntries } : {}),
		...(deps.gitHookChanges !== undefined ? { gitHookChanges: deps.gitHookChanges } : {}),
		...(deps.autonomy !== undefined ? { autonomy: deps.autonomy } : {}),
		readRunResult: (runId) => readWorkerRunResultFacts(runId, deps.stateDir),
		undeliveredTurns: () => undeliveredMessages().length,
		getModel: () => {
			const settings = deps.getSettings?.();
			return settings?.chat.connection && settings.chat.model
				? { target: settings.chat.connection, model: settings.chat.model }
				: null;
		},
	});
	const sessionFile = deps.sessionFile
		? createSessionFileRecorder({ path: deps.sessionFile, snapshot: () => exitSummary.snapshot(), cwd: process.cwd() })
		: null;
	if (sessionFile) {
		// The live record follows the permission card the operator sees; chat events reach it through the ingress below.
		deps.bus.subscribe("approval.requested", (payload) => sessionFile.observeApprovalRequested(payload));
		deps.bus.subscribe("approval.resolved", () => sessionFile.observeApprovalResolved());
		// A clean exit records first with what ended it; a signal records in the drain while the session is still
		// readable; anything else that ends the process records at exit. /restart hands the record to its child.
		const recordAt = (code: number): void => {
			if (getTerminationCoordinator().hasExitHandoff() || isRestartHandoff()) return;
			sessionFile.record(sessionFileOutcomeForExitCode(code), code);
		};
		getTerminationCoordinator().onDrain(() => recordAt(getTerminationCoordinator().getExitCode()));
		process.once("exit", (code) => recordAt(code));
	}
	let overlayLifecycle: OverlayLifecycleController;
	const scope: ApplicationScope = {
		deps,
		terminal,
		tui,
		shell,
		lease,
		visibleEventIngress,
		workspaceFacts,
		sessionTranscript,
		readStructuredEntries,
		recordChatEventIngress,
		exitSummary,
		sessionFile,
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
		updateTimer: undefined,
		updateMonitor: undefined,
		upgradeFlow: undefined,
		refreshOperatorUi: (): void => {},
		scheduleOperatorMaintenance: (): void => {},
		operatorTimer: undefined,
		finishExtensionStartup: (): void => {},
		lastSlashCommand: null,
		adoptLiveWorker: () => undefined,
		watchPaneRef: null,
		arcade: null,
		reportOffers: null,
		lastOperatorInputAt: Date.now(),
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
		get watchPane() {
			return watchPane;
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
		get appPanes() {
			return appPanes;
		},
		get appInput() {
			return appInput;
		},
		get interactiveSubscriptions() {
			return interactiveSubscriptions;
		},
	};
	const appExtensions = createAppExtensions(scope);
	const { updateAbort, armDeferredUpdate, operatorExtensions, devSession, workspaceSurfaces, ambientSurfaces } =
		appExtensions;
	const appPresentation = createAppPresentation(scope);
	const {
		presentation,
		keybindings,
		chatPanel,
		footer,
		notifications,
		notify,
		editor,
		chatRenderer,
		yoloActivation,
		yaziBridge,
		busNoticeSink,
	} = appPresentation;
	const appProjection = createAppProjection(scope);
	const { interactiveRestart } = appProjection;
	const slashRuntime = createAppSlash(scope);

	const appEditor = createAppEditor(scope);
	const { editorSubmit } = appEditor;
	const appOverlays = createAppOverlays(scope);
	const { openResumeOverlayState, startNewSession } = appOverlays;
	const appPanes = createAppPanes(scope);
	const { mux, showMachineTurn, detachedBatchWake, watchPane, interactiveSubscriptions } = appPanes;
	const appInput = createAppInput(scope);
	const { undeliveredMessages } = appInput;

	const operatorSubscriptions = operatorExtensions
		? (["session.started", "session.ended", "session.parked", "session.reattached", "session.turn_switched"] as const)
				.map((channel) =>
					deps.bus.subscribe(channel, () => operatorExtensions.invalidateContext(channel === "session.reattached")),
				)
				.concat(subscribeExtensionObservations(deps.bus, (observation) => operatorExtensions.observeV2(observation)))
		: [];
	scope.scheduleOperatorMaintenance = () => {
		clearTimeout(scope.operatorTimer);
		const delay = operatorExtensions?.maintenanceDelayMs;
		if (delay === undefined || delay === null) return;
		scope.operatorTimer = setTimeout(() => {
			operatorExtensions?.maintenance();
			scope.scheduleOperatorMaintenance();
		}, delay);
		scope.operatorTimer.unref();
	};
	getTerminationCoordinator().onDrain(
		async () => {
			clearTimeout(scope.operatorTimer);
			for (const unsubscribe of operatorSubscriptions) unsubscribe();
			deps.runtimeHooks?.bind(null);
			devSession?.dispose();
			await operatorExtensions?.dispose();
			workspaceSurfaces?.dispose();
			await ambientSurfaces?.dispose();
		},
		{ timeoutMs: 6500 },
	);
	if (lease) {
		const adopted = lease.adopt({
			root: presentation.root,
			editorChrome: presentation.editorChrome,
			admitSubmission: (submission) => editorSubmit.admitCapturedText(submission.rawText, lease.abortSignal),
			undeliveredMessages,
			notice: (text) => {
				notifications.add({ level: "warning", text, key: "build:missing-module" });
				tui.requestRender();
			},
			onHydratedFrame: (frameId, interactivity) => {
				void hydrateHarnessProfile();
				deps.onHydratedFrameCommit?.(frameId, interactivity);
			},
		});
		if (!adopted) void scope.applicationController.shutdown();
	} else {
		void shell.nextCommittedFrame().then(() => {
			void hydrateHarnessProfile();
		});
	}

	const unregisterReportReview = deps.registerReportReviewOpener?.((draftId) => {
		notifications.add({ level: "info", text: `PanCode drafted a report; /report send ${draftId} reviews it` });
		tui.requestRender();
	});
	if (unregisterReportReview) getTerminationCoordinator().onDrain(unregisterReportReview);
	void import("../domains/report/extension.js")
		.then(({ startReportOfferWatcher }) => {
			if (getTerminationCoordinator().getPhase() !== "idle") return;
			scope.reportOffers = startReportOfferWatcher({
				stateDir: deps.stateDir,
				version: readPancodeVersion(),
				sessionId: () => deps.session?.current()?.id ?? null,
				offers: () => deps.getSettings?.().report?.offers ?? "ask",
				turnRunning: () => deps.chat.isStreaming() || deps.chat.turnPreparation().phase !== "idle",
				// At yolo the operator may have walked away; an offer waits for a key pressed in the last two minutes.
				attended: () =>
					deps.getSettings?.().safety.autonomy !== "yolo" || Date.now() - scope.lastOperatorInputAt < REPORT_OFFER_AWAY_MS,
				show: (candidate) => {
					// An offer and a tip never stand after the same turn: the offer takes the tip's place.
					for (const entry of notifications.list()) if (entry.key?.startsWith("guidance.")) notifications.dismiss(entry.id);
					notifications.add({
						level: "info",
						text: candidate.text,
						key: REPORT_OFFER_NOTICE_KEY,
						ttlMs: REPORT_OFFER_TTL_MS,
					});
					tui.requestRender();
				},
			});
			getTerminationCoordinator().onDrain(() => scope.reportOffers?.dispose());
		})
		.catch(() => {
			// The offer is optional; a watcher that cannot load leaves the session as it was.
		});

	const startupAbort = new AbortController();
	// A startup that never reaches its reload must not park hook calls forever.
	startupAbort.signal.addEventListener("abort", () => scope.finishExtensionStartup(), { once: true });
	if (!operatorExtensions) scope.finishExtensionStartup();
	const startupWorkspace = process.cwd();
	const startupSession = deps.session?.current() ?? null;
	let startupTimer: ReturnType<typeof setTimeout> | undefined;
	const prepareStartup = () => {
		const startupConfiguration = JSON.stringify(deps.getSettings?.());
		const isBusy = () =>
			startupAbort.signal.aborted ||
			process.cwd() !== startupWorkspace ||
			JSON.stringify(deps.getSettings?.()) !== startupConfiguration ||
			scope.overlayLifecycle.getState() !== "closed" ||
			editorSubmit.hasActiveEditorBash() ||
			(deps.session?.current()?.id ?? null) !== (startupSession?.id ?? null) ||
			editor.getText().length > 0 ||
			deps.chat.isStreaming() ||
			deps.chat.turnPreparation().phase !== "idle" ||
			deps.dispatch.snapshot().running.length > 0;
		if (isBusy()) return;
		void deps.interop?.detect({ cwd: startupWorkspace }).catch(() => {});
		const settings = deps.getSettings?.();
		if (settings)
			void import("./startup-background.js")
				.then(({ prepareWorkerTargets }) =>
					prepareWorkerTargets({
						settings,
						providers: deps.providers,
						signal: startupAbort.signal,
						isBusy,
						callJournal: (targetId, runtimeId, pricedBy) => {
							const acquire = deps.telemetry.acquireTelemetrySession;
							if (!acquire) return undefined;
							return {
								origin: startupSession ?? null,
								acquire,
								role: "prewarm",
								targetId,
								runtimeId,
								pricedBy,
							};
						},
					}),
				)
				.catch(() => {});
	};
	void shell.nextCommittedFrame().then((frame) => {
		if (startupAbort.signal.aborted) return;
		// One task per loop iteration, so a key typed after the first frame waits for one of them at most.
		const afterPaint = immediateSequence();
		// The startup reload starts operator extension runtimes and commits the
		// next extension and hook generation, walking every installed plugin
		// again. Boot already committed a paired generation from the same
		// inventory, so running it after the first committed frame only starts
		// runtimes one frame later and takes the walk off the path to that frame.
		// A shell that reports no frames still reloads.
		if (operatorExtensions)
			afterPaint(() => {
				if (startupAbort.signal.aborted) return;
				// Dev copies are taken before the startup reload lists packages.
				devSession?.start();
				void operatorExtensions.reload("startup").finally(scope.finishExtensionStartup);
			});
		if (deps.opensResumePicker)
			afterPaint(() => {
				if (!startupAbort.signal.aborted) openResumeOverlayState();
			});
		if (frame === null) return;
		// Project agents and playbooks load without trust; a copy that replaces
		// the operator's or a built-in one by name is said once, after paint.
		afterPaint(() => {
			if (startupAbort.signal.aborted) return;
			const shadows = projectShadowNotice(process.cwd());
			if (shadows !== null) notify("warning", shadows, "project-shadow");
		});
		// Read only the saved target snapshot after paint; never probe for upgrade advice (#416).
		afterPaint(() => {
			if (startupAbort.signal.aborted) return;
			void Promise.all([
				import("../domains/providers/model-recency.js"),
				import("../domains/providers/target-model-cache.js"),
			])
				.then(([{ newerModelNotice }, { readTargetModelSnapshot }]) => {
					if (startupAbort.signal.aborted) return;
					const settings = deps.getSettings?.();
					const model = settings?.chat.model;
					const target = settings?.connections.find((entry) => entry.id === settings.chat.connection);
					if (!model || !target) return;
					const snapshot = readTargetModelSnapshot(target);
					if (!snapshot) return;
					const notice = newerModelNotice(target.id, model, snapshot.models, snapshot.modelCreatedAt);
					if (notice !== null) appendNotice("info", notice, busNoticeSink);
				})
				.catch(() => {
					// Upgrade advice is optional when cached metadata cannot be read (#416).
				});
		});
		// A session started at yolo before the operator ever accepted it holds at
		// default and asks once, now that the screen can show the card (#407).
		if (deps.yoloHeldAtBoot === true && yoloActivation !== undefined) {
			afterPaint(() => {
				if (!startupAbort.signal.aborted) void yoloActivation.requestHeldAtBoot();
			});
		}
		// A second terminal in this folder gets its own session; say so when another
		// one is live here, so a shared folder never reads as a shared session (#420).
		afterPaint(() => {
			if (startupAbort.signal.aborted) return;
			void import("../domains/session/history.js")
				.then(({ liveSessionsElsewhere }) => {
					if (startupAbort.signal.aborted) return;
					const currentId = deps.session?.current()?.id;
					const live = liveSessionsElsewhere(process.cwd()).filter((session) => session.id !== currentId);
					const first = live[0];
					if (!first) return;
					appendNotice(
						"info",
						`${live.length === 1 ? "Another PanCode session is" : `${live.length} other PanCode sessions are`} open in this folder. This terminal keeps its own conversation, and ${live.length === 1 ? "both" : "all of them"} work on the same files.`,
						busNoticeSink,
					);
				})
				// The notice is advisory; a failed scan leaves the transcript as it was.
				.catch(() => {});
		});
		// Docks are prepared hidden only now that the first frame is out: pane
		// host traffic and a Yazi boot never sit in front of the paint.
		// A failure stays silent; the key that wants the dock finds it absent and
		// reports the reason itself.
		afterPaint(() => {
			if (startupAbort.signal.aborted) return;
			const settings = deps.getSettings?.();
			void (async () => {
				// Parked orphans first: a crashed session's hidden pane must not keep
				// running beside the pane this session is about to prepare.
				await mux?.reapParkedOrphans().catch(() => 0);
				if (startupAbort.signal.aborted) return;
				if (yaziBridge && mux?.available() && settings?.interface.panes.files.enabled) {
					void yaziBridge.open({ hidden: true }).catch(() => undefined);
				}
			})();
		});
		if (process.env.PANCODE_UPDATE_CHECK !== "0" && !process.env.NO_UPDATE_NOTIFIER && !process.env.CI) {
			// No import, disk probe, subprocess or registry request belongs on the boot path.
			const runningVersion = readPancodeVersion();
			scope.updateTimer = setTimeout(() => {
				if (updateAbort.signal.aborted) return;
				// The reply check reads only reports whose reporter ticked it, at most once a day (R-14).
				void import("../domains/report/index.js")
					.then(({ runReplyCheck }) => runReplyCheck(deps.stateDir))
					.then((lines) => {
						if (updateAbort.signal.aborted) return;
						for (const [index, text] of lines.entries())
							notifications.add({ level: "info", key: `report:reply:${index}`, text });
					})
					.catch(() => {});
				void import("./update-monitor.js")
					.then(({ startUpdateMonitor }) => {
						if (updateAbort.signal.aborted) return;
						scope.updateMonitor = startUpdateMonitor({
							runningVersion,
							signal: updateAbort.signal,
							autoUpdate: () => deps.getSettings?.().interface.autoUpdate ?? true,
							onDeferredUpdate: (start) => {
								armDeferredUpdate(start);
							},
							onChange: () => {
								footer.refresh();
								tui.requestRender();
							},
							isIdle: () => {
								const queue = deps.chat.queuedMessages();
								return (
									scope.overlayLifecycle.getState() === "closed" &&
									editor.getText().length === 0 &&
									!scope.leaderArmed &&
									!scope.shutdownArmed &&
									!operatorExtensions?.busy &&
									!(scope.upgradeFlow?.isRunning() ?? false) &&
									!editorSubmit.hasActiveEditorBash() &&
									!deps.chat.isStreaming() &&
									deps.chat.turnPreparation().phase === "idle" &&
									deps.dispatch.snapshot().running.length === 0 &&
									queue.steer.length + queue.followUp.length === 0 &&
									notifications.count() === 0
								);
							},
						});
					})
					.catch(() => {});
			}, 5000);
			scope.updateTimer.unref();
		}
		// Pay the transcript renderers' first-use cost now, between the hydrated
		// frame and the first answer, rather than in the middle of that answer.
		afterPaint(() => {
			if (!startupAbort.signal.aborted && !deps.chat.isStreaming()) warmTranscriptRender(terminal.columns);
		});
		startupTimer = setTimeout(prepareStartup, 1000);
		startupTimer.unref();
	});

	removeDiagnosticSink = installDiagnosticSink((text, level) => {
		const message = text.trim();
		if (message) notify(level, message, `diagnostic:${message}`);
	});
	try {
		return await scope.applicationController.run;
	} finally {
		clearTimeout(scope.updateTimer);
		updateAbort.abort();
		clearTimeout(startupTimer);
		startupAbort.abort();
		removeDiagnosticSink();
	}
}
