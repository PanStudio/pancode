// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The interactive application's presentation stage: the project trust card, the presentation and its
 * parts, the setting actions, the notice sinks and the attach controller.
 */

import { canOpenBrowser } from "../../core/open-browser.js";
import { mainRoute } from "../../core/route-layers.js";
import { getTerminationCoordinator } from "../../core/termination.js";
import { openDetachedBatchViews, uncollectedFleetRootViews } from "../../domains/dispatch/nudges/dispatch-nudge.js";
import { type PromptRef, promptRefs } from "../../domains/extensions/operator-commands.js";
import { setDiffusionFramesEnabled } from "../../engine/apis/diffusion-frames.js";
import { createAgentProgress, TuiAltScreen } from "../../engine/tui.js";
import { createAttachController } from "../../session-control/attach-host.js";
import { reportLoopChanges } from "../../session-control/loop-command.js";
import { backgroundShellOutcome } from "../../tools/background-work.js";
import { rowNeedsInput } from "../activity-marks.js";
import { createCommandClipboard, createTerminalClipboardCopy } from "../command-clipboard.js";
import { appendNotice, appendReferenceCard, TURN_TIMING_ENTRY } from "../command-output.js";
import { isTerminalStatus } from "../dispatch-row-model.js";
import { createFolderReport } from "../folder-report.js";
import { createInteractiveDesktopNotifications } from "../footer/notifications.js";
import { createInteractivePresentation } from "../interactive-presentation.js";
import { focusedComponent, keyboardOwner } from "../keyboard-owner.js";
import { createPanelRouter } from "../panel-router.js";
import { bindSuggestionEditorChrome } from "../presentation/editor.js";
import { createProgramStatusReport, windowTab } from "../program-status.js";
import { createProjectTrustSession } from "../project-trust-session.js";
import { hydrateResumedSessionPresentation } from "../resumed-session-presentation.js";
import { createStaleBuildNotice } from "../stale-build.js";
import { SuggestionController } from "../suggestion-controller.js";
import { followTerminalColors } from "../terminal-color-follow.js";
import { followTerminalRefresh } from "../terminal-refresh-follow.js";
import { createThreadHeader } from "../thread-header.js";
import { createWebOpener } from "../web-open.js";
import { createYoloActivation } from "../yolo-activation.js";
import type { ApplicationScope } from "./scope.js";

const LIVE_PROMPTS_TTL_MS = 2_000;
/** What can change the current thread's header: its sessions, titles, runs and requests. */
const THREAD_HEADER_EVENTS = [
	"session.reattached",
	"session.created",
	"session.renamed",
	"session.title_changed",
	"run.started",
	"run.settled",
	"approval.requested",
	"approval.resolved",
] as const;

type ThreadHeaderTelemetryRun = ReturnType<ApplicationScope["deps"]["telemetry"]["snapshot"]>["runs"][number];

function threadHeaderRunSignal(runs: ReadonlyArray<ThreadHeaderTelemetryRun>): string {
	const active: Array<readonly [string, ThreadHeaderTelemetryRun["status"], boolean]> = [];
	let terminalCount = 0;
	let completedCount = 0;
	for (const run of runs) {
		if (run.foreign === true) continue;
		if (isTerminalStatus(run.status)) {
			terminalCount += 1;
			if (run.status === "completed") completedCount += 1;
		} else {
			active.push([run.runId, run.status, rowNeedsInput(run)]);
		}
	}
	return JSON.stringify([terminalCount, completedCount, active]);
}

function subscribeThreadHeader(deps: ApplicationScope["deps"], listener: (rescan?: boolean) => void): () => void {
	let stopped = false;
	let awaitingSettle = false;
	let runSignal = threadHeaderRunSignal(deps.telemetry.snapshot().runs);
	const watchSettle = (): void => {
		if (awaitingSettle || deps.chat.turnPhase().kind === "idle") return;
		awaitingSettle = true;
		void deps.chat.whenSettled().then(() => {
			awaitingSettle = false;
			if (!stopped) listener(false);
		});
	};
	const stops: Array<() => void> = [
		...THREAD_HEADER_EVENTS.map((event) => deps.bus.subscribe(event, () => listener(event.startsWith("session.")))),
		deps.telemetry.subscribe(({ runs }) => {
			const signal = threadHeaderRunSignal(runs);
			if (signal === runSignal) return;
			runSignal = signal;
			listener(false);
		}),
		deps.chat.onEvent((event) => {
			if (event.type !== "agent_start" && event.type !== "agent_end") return;
			listener(false);
			watchSettle();
		}),
	];
	watchSettle();
	return () => {
		stopped = true;
		for (const stop of stops) stop();
	};
}

export function createAppPresentation(scope: ApplicationScope) {
	const { deps, terminal, tui, shell, lease, workspaceFacts, sessionTranscript, readStructuredEntries } = scope;
	const { operatorExtensions, workspaceSurfaces } = scope.appExtensions;
	let cachedLivePrompts: { cwd: string; at: number; refs: PromptRef[] } | null = null;
	const stopLivePromptsCache = deps.bus.subscribe("plugin.reloaded", () => {
		cachedLivePrompts = null;
	});
	// Extension command lookup runs on slash keystrokes and footer renders; memoize
	// the disk walk for the same short window as completion listings.
	const readLivePrompts = (): PromptRef[] => {
		const cwd = process.cwd();
		const now = Date.now();
		if (cachedLivePrompts !== null && cachedLivePrompts.cwd === cwd && now - cachedLivePrompts.at < LIVE_PROMPTS_TTL_MS) {
			return cachedLivePrompts.refs;
		}
		const refs = promptRefs(deps.resources?.promptsForDisplay(cwd).items ?? []);
		cachedLivePrompts = { cwd, at: now, refs };
		return refs;
	};
	// The in-session trust card: `/trust`, a `/reload` that finds new project configuration, and the header reminder.
	const projectTrust = createProjectTrustSession({
		cwd: () => process.cwd(),
		openCard: (model, done, action) => scope.overlayLifecycle.openProjectTrustState(model, done, action),
		restart: () => scope.interactiveRestart.restart(),
		notice: (level, text) => {
			notify(level === "warn" ? "warning" : "info", text, "project-trust");
			appendNotice(level, text, busNoticeSink);
		},
		onChange: () => tui.requestRender(),
	});
	// Top-bar panel router: mounts today's overlay bodies behind Chat | Agents | Tasks | Board | Views.
	const panelRouter = createPanelRouter({
		getOverlayState: () => scope.overlayLifecycle?.getState() ?? "closed",
		canLeaveCurrent: (state) => {
			const overlays = scope.overlayLifecycle;
			if (!overlays) return false;
			if (scope.arcade?.isOpen() === true) return false;
			if (tui instanceof TuiAltScreen && tui.isSearchFocused) return false;
			// Do not check toolRegistry.hasParkedCalls() here: calls park while a panel is open
			// and re-surface when panelRouter.select() calls closeOverlay().
			if (overlays.isAskUserWaiting() || overlays.permissionCards().cardOnScreen() !== null) {
				return false;
			}
			if (state === "dispatch-board") {
				return !presentation.dispatchBoard.isInlineSteerOpen() && !presentation.dispatchBoard.cancelArmed();
			}
			return keyboardOwner(focusedComponent(tui)).hasPendingInput !== true;
		},
		closeOverlay: () => scope.overlayLifecycle?.closeOverlay(),
		openAgents: () => scope.overlayLifecycle?.toggleDispatchBoardOverlay(),
		openTasks: () => scope.overlayLifecycle?.openTasksOverlayState(),
		openBoard: () => scope.overlayLifecycle?.openBoardOverlayState(),
		openViews: () => scope.overlayLifecycle?.openViewOverlayState(),
		onPanelChanged: () => tui.requestRender(),
	});
	const openWeb = createWebOpener({
		currentSessionId: () => deps.session?.current()?.id ?? deps.chat.getSessionId(),
		notice: (level, text) => appendNotice(level, text, busNoticeSink),
		printUrl: (url) => appendReferenceCard({ command: "web", source: "PanCode", kind: "link", text: url }, busNoticeSink),
	});
	const threadHeader = deps.session
		? createThreadHeader({
				read: (rescan) => scope.goalProjection?.readCurrent(rescan) ?? null,
				current: () => deps.session?.current() ?? null,
				settings: () => {
					const settings = deps.getSettings?.();
					return settings
						? {
								model: mainRoute(settings)?.model ?? null,
								autonomy: settings.safety.autonomy,
								yolo: presentation.harnessFacts.yoloMode()?.text ?? null,
								yoloAccepted: settings.safety.yoloAccepted,
							}
						: null;
				},
				ask: (questions, options) => scope.overlayLifecycle.openTransientAskUserOverlayState(questions, options),
				resume: async (sessionId) => {
					const overlays = scope.overlayLifecycle;
					if (tui instanceof TuiAltScreen && tui.isSearchFocused) {
						return "Close transcript search before opening workspace items.";
					}
					if (
						overlays.isAskUserWaiting() ||
						overlays.permissionCards().cardOnScreen() !== null ||
						deps.toolRegistry?.hasParkedCalls() === true
					) {
						return "Finish the active or pending prompt before opening workspace items.";
					}
					if (overlays.getState() !== "closed") return "Finish the active prompt before opening workspace items.";
					if (editor.getText()) return "Finish or clear the composer draft first.";
					if (
						deps.chat.turnPhase().kind !== "idle" ||
						deps.chat.queueEntries().length ||
						scope.editorSubmit.hasActiveEditorBash()
					) {
						return "Finish the current work before switching goals.";
					}
					overlays.openResumeOverlayState(sessionId);
					return null;
				},
				canInteract: () => !scope.leaderArmed && scope.overlayLifecycle?.getState() === "closed",
				turnState: scope.turnState,
				...(canOpenBrowser() ? { openWeb } : {}),
				notify: (text) => notify("info", text, "thread-header"),
				requestRender: () => tui.requestRender(),
				onFocusChange: () => scope.refreshPresentationFooter(),
				subscribe: (listener) => subscribeThreadHeader(deps, listener),
			})
		: null;
	if (threadHeader) getTerminationCoordinator().onDrain(() => threadHeader.dispose());
	const presentation = createInteractivePresentation({
		adoptLiveWorker: (runId) => scope.adoptLiveWorker(runId),
		getProjectConfigReminder: () => projectTrust.reminder(),
		...(deps.jobs ? { jobs: deps.jobs } : {}),
		...(deps.backgroundWork ? { backgroundWork: deps.backgroundWork } : {}),
		getQueuedMessageCount: () => {
			const queue = deps.chat.queuedMessages();
			return queue.steer.length + queue.followUp.length;
		},
		recordTurnTiming: (fields) => {
			try {
				if (!deps.session?.current()) return;
				deps.session.appendEntry({
					kind: "custom",
					customType: TURN_TIMING_ENTRY,
					parentTurnId: deps.session.leafId() ?? null,
					display: false,
					data: fields,
				});
			} catch {
				// Best effort; a resumed receipt then measures between its ledger rows, without the split.
			}
		},
		bus: deps.bus,
		getLifecycleHint: () => scope.updateMonitor?.text() ?? null,
		getLeaderArmed: () => scope.leaderArmed,
		extensionCommands: () => operatorExtensions?.commands(readLivePrompts()) ?? [],
		getActiveExtensionHookCount: () => operatorExtensions?.activeHookCount() ?? 0,
		...(workspaceSurfaces ? { workspaceSurfaces } : {}),
		...(scope.contextBoard ? { transcriptSide: scope.contextBoard } : {}),
		...(threadHeader ? { threadHeader: threadHeader.component, getThreadTitle: () => threadHeader.title() } : {}),
		// Extension statuses reach the footer once, through the workspace surfaces' status facts, which
		// also drop an owner name the text repeats. A second feed here printed each one twice (tui-verify 16).
		getShutdownArmed: () => scope.shutdownArmed,
		getVoiceState: () => scope.voiceState,
		isAwaitingApproval: () => scope.overlayLifecycle?.getState() === "permission-confirm",
		isApprovalWaiting: () => scope.overlayLifecycle?.permissionCards().isWaiting() === true,
		isApprovalSteerFocused: () => scope.overlayLifecycle?.isSteeringApproval() === true,
		getApprovalSteerTarget: () => scope.overlayLifecycle?.approvalSteerTarget() ?? null,
		getOverlayState: () => scope.overlayLifecycle?.getState() ?? "closed",
		focusedRailHint: () =>
			[scope.contextBoard, threadHeader].find((rail) => rail?.isFocused() === true)?.focusHint() ?? null,
		edgeTargets: () => {
			const panels = panelRouter.canSwitch();
			return { workers: panels, tasks: panels };
		},
		getPermissionInspection: () => {
			if (scope.overlayLifecycle === undefined || scope.overlayLifecycle === null) return "none";
			if (!scope.overlayLifecycle.canInspectMutation()) return "none";
			return scope.overlayLifecycle.isInspectingMutation() ? "open" : "closed";
		},
		getPermissionTerms: () => (scope.overlayLifecycle?.isShowingPermissionTerms() === true ? "open" : "closed"),
		commitFrame: (reason) => shell.commitCurrentFrame(reason === "teardown" ? 300 : 30_000),
		hasObservedBackpressure: () => shell.hasObservedBackpressure(),
		onPacingChange: shell.setStreamPacingActive,
		providers: deps.providers,
		stateDir: deps.stateDir,
		dispatch: deps.dispatch,
		telemetry: deps.telemetry,
		...(deps.telemetryRunReaders ? { telemetryRunReaders: deps.telemetryRunReaders } : {}),
		chat: deps.chat,
		workspaceFacts,
		sessionTranscript,
		tui,
		terminal,
		...(!lease ? { mount: (root, editor) => shell.mount(root, editor) } : {}),
		...(lease
			? {
					editor: lease.editor,
					keybindings: lease.keybindings,
					bootPending: lease.pending,
				}
			: {}),
		...(deps.getSettings ? { getSettings: deps.getSettings } : {}),
		...(deps.getConnections ? { getConnections: deps.getConnections } : {}),
		...(deps.resources ? { resources: deps.resources } : {}),
		...(deps.mcpSubmit ? { mcpSubmit: deps.mcpSubmit } : {}),
		...(deps.agents ? { agents: deps.agents } : {}),
		...(deps.session ? { session: deps.session } : {}),
		...(deps.getSessionId ? { getSessionId: deps.getSessionId } : {}),
		...(deps.getTaskBoard ? { getTaskBoard: deps.getTaskBoard } : {}),
		...(deps.scheduling?.localCapacity ? { getLocalCapacity: () => deps.scheduling?.localCapacity?.() ?? null } : {}),
		...(deps.userTasks ? { userTasks: deps.userTasks } : {}),
		...(deps.userTasksInbox ? { userTasksInbox: deps.userTasksInbox } : {}),
		...(deps.getTaskMemorySeedOffer ? { getTaskMemorySeedOffer: deps.getTaskMemorySeedOffer } : {}),
		...(deps.getContextState ? { getContextState: deps.getContextState } : {}),
		...(deps.startsResumed === true ? { startsResumed: true } : {}),
	});
	const {
		keybindings,
		chatPanel,
		followUpQueuePanel,
		statusController,
		dispatchBoardStore,
		contextActivityStore,
		footer,
		notifications,
		notify,
		dismissContextBootstrapNotices,
		announceTaskMemorySeedOffer,
		editor,
		dispatchBoard,
		chatRenderer,
		io,
	} = presentation;
	const suggestionController = deps.nextPromptSuggestions
		? new SuggestionController({
				service: deps.nextPromptSuggestions,
				isEnabled: () => deps.getSettings?.().interface.nextPromptSuggestions !== false,
				canDisplay: () => {
					if ((scope.overlayLifecycle?.getState() ?? "closed") !== "closed") return false;
					if (tui instanceof TuiAltScreen && tui.isSearchFocused) return false;
					if ([scope.contextBoard, threadHeader, footer.focusOwner].some((rail) => rail?.isFocused() === true)) {
						return false;
					}
					if (scope.arcade?.isOpen() === true) return false;
					if (deps.chat.turnPhase().kind !== "idle") return false;
					if (scope.editorSubmit?.hasActiveEditorBash() === true) return false;
					if (scope.upgradeFlow?.isRunning() === true) return false;
					if (scope.appOverlays?.pendingNewSession()) return false;
					return editor.isCleanEmptyForSuggestion();
				},
				getSessionId: () => deps.session?.current()?.id ?? deps.getSessionId?.() ?? "",
				requestRender: () => tui.requestRender(),
			})
		: null;
	scope.suggestionController = suggestionController;
	if (suggestionController !== null) {
		bindSuggestionEditorChrome(editor, presentation.editorChrome, suggestionController);
		const originalResetForNewSession = presentation.resetForNewSession;
		presentation.resetForNewSession = () => {
			suggestionController.onSessionChange(deps.session?.current()?.id);
			originalResetForNewSession();
		};
	}
	const commandClipboard = createCommandClipboard({
		copyText: createTerminalClipboardCopy((sequence) => terminal.write(sequence)),
		notify,
	});
	if (deps.startsResumed && deps.session)
		hydrateResumedSessionPresentation(
			deps.session,
			chatPanel,
			readStructuredEntries,
			presentation.setLastTurnSummary,
			presentation.seedToolCounts,
		);
	// Every operator entry point reports the effective state after a successful
	// change. One observer keeps shortcuts, slash commands, and forms consistent.
	const withSettingFeedback =
		<Args extends unknown[], Result>(action: (...args: Args) => Result) =>
		(...args: Args): Result => {
			const result = action(...args);
			suggestionController?.onContextOrSettingsChange();
			presentation.announceSettingChanges();
			return result;
		};
	// Turning yolo on is gated: refused as root outside a container, and the
	// first activation shows the acceptance card (#407).
	const commitSetting = deps.commitSetting;
	const yoloActivation =
		commitSetting === undefined
			? undefined
			: createYoloActivation({
					getSettings: () => deps.getSettings?.(),
					refusal: deps.yoloRefusal ?? null,
					commitSetting,
					ask: (questions, options) => scope.overlayLifecycle.openTransientAskUserOverlayState(questions, options),
					prepareScreen: () => {
						const state = scope.overlayLifecycle.getState();
						if (state !== "closed" && state !== "ask-user") scope.overlayLifecycle.closeOverlay();
					},
					notify: (level, text, key) => notify(level, text, key),
					afterCommit: () => {
						suggestionController?.onContextOrSettingsChange();
						presentation.announceSettingChanges();
						footer.refresh();
						tui.requestRender();
					},
				});
	const settingActions = {
		...(yoloActivation
			? {
					commitSetting: withSettingFeedback((...args: Parameters<typeof yoloActivation.commit>) => {
						const committed = yoloActivation.commit(...args);
						const [id, next, settingScope] = args;
						// Session overrides skip config.hot_reloaded.
						if (committed && id === "interface.keybindings" && settingScope === "session")
							keybindings.reload(deps.getSettings?.().interface.keybindings ?? next.interface.keybindings ?? {});
						if (committed && id === "interface.smoothStreaming" && settingScope === "session")
							chatRenderer.setSmoothStreamingMode(next.interface.smoothStreaming);
						return committed;
					}),
				}
			: {}),
		...(deps.commitSettings
			? {
					commitSettings: withSettingFeedback((...args: Parameters<NonNullable<typeof deps.commitSettings>>) => {
						const committed = deps.commitSettings?.(...args);
						const [ids, next, settingScope] = args;
						if (committed !== false && settingScope === "session") {
							if (ids.includes("interface.keybindings"))
								keybindings.reload(deps.getSettings?.().interface.keybindings ?? next.interface.keybindings ?? {});
							if (ids.includes("interface.smoothStreaming"))
								chatRenderer.setSmoothStreamingMode(next.interface.smoothStreaming);
						}
						return committed;
					}),
				}
			: {}),
		...(deps.writeSettings ? { writeSettings: withSettingFeedback(deps.writeSettings) } : {}),
		...(deps.onSetThinkingLevel ? { onSetThinkingLevel: withSettingFeedback(deps.onSetThinkingLevel) } : {}),
		...(deps.onSelectModel ? { onSelectModel: withSettingFeedback(deps.onSelectModel) } : {}),
		...(deps.onCycleThinking ? { onCycleThinking: withSettingFeedback(deps.onCycleThinking) } : {}),
		...(deps.onCycleScopedModelForward
			? { onCycleScopedModelForward: withSettingFeedback(deps.onCycleScopedModelForward) }
			: {}),
		...(deps.onCycleScopedModelBackward
			? { onCycleScopedModelBackward: withSettingFeedback(deps.onCycleScopedModelBackward) }
			: {}),
	};
	scope.refreshPresentationFooter = () => footer.refresh();
	scope.refreshOperatorUi = () => {
		scope.scheduleOperatorMaintenance();
		footer.refresh();
		tui.requestRender();
	};
	// The PanCode window draws OSC 9;4 as one line under every tab, so there the mark on this tab says it instead (#67).
	const agentProgress = createAgentProgress(windowTab() === undefined ? terminal : { setProgress: () => undefined });
	const programStatus = createProgramStatusReport({
		bus: deps.bus,
		terminal,
		sessionName: () => deps.session?.current()?.name,
	});
	const folderReport = createFolderReport({ bus: deps.bus, terminal });
	getTerminationCoordinator().onDrain(() => folderReport.dispose());
	const terminalColors = followTerminalColors(tui);
	const terminalRefresh = followTerminalRefresh(tui);
	// Only the interactive surface asks a diffusion provider for whole-response
	// frames; it is the one consumer that can show noise settling into text.
	setDiffusionFramesEnabled(process.stdout.isTTY === true);
	// Desktop notifications are a protocol write on the terminal owner, issued
	// outside any render transaction, so the sequence carries frameId null and
	// never lands inside a frame. A non-TTY process never emits one even when
	// `PANCODE_INTERACTIVE=1` forced the interactive surface on.
	const staleBuildNotice = createStaleBuildNotice((notice) => notifications.add(notice));
	const desktopNotifications = createInteractiveDesktopNotifications({
		write: (data) => terminal.write(data),
		enabled: () => deps.getSettings?.().interface.desktopNotifications ?? false,
		interactiveTty: () => process.stdout.isTTY === true,
		getOpenBatches: () => [...openDetachedBatchViews(deps.dispatch), ...uncollectedFleetRootViews(deps.fleetRuns)],
	});
	const busNoticeSink = {
		appendReplayBlock: (renderBlock: Parameters<typeof chatPanel.appendReplayBlock>[0]) =>
			chatRenderer.mutate(() => chatPanel.appendReplayBlock(renderBlock)),
		requestRender: () => {},
	};
	// Registered during presentation setup (before input/startup) so an early shutdown during lease
	// adoption can close the sink without racing appStartup initialization or a disposed renderer.
	let jobNoticesOpen = true;
	const unregisterJobNotices = deps.registerJobNoticeSink?.({
		canDeliver: () => jobNoticesOpen,
		deliver: (notice) => {
			if (!jobNoticesOpen) return false;
			let inserted = false;
			const sink = {
				appendReplayBlock: (renderBlock: Parameters<typeof chatPanel.appendReplayBlock>[0]) => {
					chatRenderer.mutate(() => {
						chatPanel.appendReplayBlock(renderBlock);
						inserted = true;
					});
				},
				requestRender: () => {},
			};
			return appendNotice(notice.level, notice.text, sink) && inserted;
		},
	});
	const unregisterHostWarnings = deps.registerHostWarningSink?.((text) => {
		if (!jobNoticesOpen) return;
		appendNotice("warn", text, busNoticeSink);
	});
	let unsubscribeBackgroundShells: (() => void) | undefined;
	const closeJobNotices = (): void => {
		if (!jobNoticesOpen) return;
		jobNoticesOpen = false;
		unregisterJobNotices?.();
		unregisterHostWarnings?.();
		unsubscribeBackgroundShells?.();
		unsubscribeBackgroundShells = undefined;
	};
	getTerminationCoordinator().onDrain(closeJobNotices);
	// Job transitions (a pause, an ended job, a matched condition) reach the transcript
	// once each; a command's own result is reported by the command, never again here,
	// and a match already inserted through registerJobNoticeSink is not repeated by the
	// transition subscriber.
	const loopJobs = deps.jobs
		? reportLoopChanges(deps.jobs, (notice, job) => {
				if (
					unregisterJobNotices !== undefined &&
					job.delivery?.kind === "notice" &&
					job.delivery.state === "delivered" &&
					(notice.kind === "matched" || (notice.kind === "ended" && job.reason === "condition"))
				) {
					return;
				}
				appendNotice(
					notice.level,
					notice.text,
					busNoticeSink,
					undefined,
					notice.cancelled ? { cancelled: true } : undefined,
				);
			})
		: undefined;
	unsubscribeBackgroundShells = deps.backgroundWork?.subscribe((shell, change) => {
		if (!jobNoticesOpen || change !== "finished") return;
		const currentSessionId = deps.session?.current()?.id ?? deps.chat.getSessionId();
		if (shell.sessionId !== null && currentSessionId !== null && shell.sessionId !== currentSessionId) return;
		const details = shell.result?.details;
		const ok =
			shell.result?.kind === "ok" &&
			details?.timedOut !== true &&
			details?.aborted !== true &&
			(details?.exitCode === undefined || details.exitCode === 0);
		appendNotice(ok ? "info" : "warn", backgroundShellOutcome(shell), busNoticeSink);
	});
	// `/attach`: the shared chat loop owns attach lifecycle and snapshots; the terminal injects its thin screen ports.
	const attachScreenPorts = {
		cards: () => scope.overlayLifecycle.permissionCards(),
		questions: () => scope.overlayLifecycle.askUserQuestions(),
		notice: (level: "info" | "warn", text: string) => appendNotice(level, text, busNoticeSink),
		showTurn: (text: string, origin: string) => scope.showMachineTurn(text, origin),
		dispatch: deps.dispatch,
		...(deps.jobs ? { jobs: deps.jobs } : {}),
		...(deps.getTaskBoard ? { getTaskBoard: deps.getTaskBoard } : {}),
		...(deps.userTasks ? { userTasks: deps.userTasks } : {}),
		getLastTurnSummary: () => presentation.harnessFacts.settlements().lastTurn,
		...(deps.recallForComms ? { recallForComms: deps.recallForComms } : {}),
	};
	const attachController =
		deps.chat.attach ??
		createAttachController({
			bus: deps.bus,
			chat: deps.chat,
			...(deps.session ? { session: deps.session } : {}),
		});
	deps.registerAttachPagePort?.(attachController.pagePort);

	return {
		projectTrust,
		panelRouter,
		threadHeader,
		presentation,
		keybindings,
		chatPanel,
		followUpQueuePanel,
		statusController,
		dispatchBoardStore,
		contextActivityStore,
		footer,
		notifications,
		notify,
		dismissContextBootstrapNotices,
		announceTaskMemorySeedOffer,
		editor,
		dispatchBoard,
		chatRenderer,
		io,
		yoloActivation,
		settingActions,
		agentProgress,
		programStatus,
		terminalColors,
		terminalRefresh,
		staleBuildNotice,
		desktopNotifications,
		busNoticeSink,
		commandClipboard,
		closeJobNotices,
		loopJobs,
		attachController,
		attachScreenPorts,
		openWeb,
		stopLivePromptsCache,
	};
}
