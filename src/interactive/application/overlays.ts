// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The interactive application's overlay stage: the overlay lifecycle, dispatch steering, run cancel, the
 * new-session path and the model-cycle and background-dispatch notices.
 */

import { getTerminationCoordinator } from "../../core/termination.js";
import { createArcadePhraseScreen } from "../arcade-overlay.js";
import { emitCommandNotice } from "../command-fallbacks.js";
import { createDispatchSteering } from "../dispatch-steering.js";
import { RESTORED_DRAFT_NOTICE } from "../editor-submit.js";
import { createOverlayLifecycle } from "../overlay-lifecycle.js";
import { openAskUserOverlay } from "../overlays/ask-user.js";
import { settleChatBeforeSessionSwitch } from "../session-switch-settlement.js";
import { markingHands } from "../user-tasks-inbox.js";
import type { ApplicationScope } from "./scope.js";

/** The report offer's notice key; dismissing it records a no (R-11). */
export const REPORT_OFFER_NOTICE_KEY = "report-offer";
/** At yolo, an operator with no keypress for this long is away and is not offered a report. */
export const REPORT_OFFER_AWAY_MS = 2 * 60_000;
/** The offer fades like any notice, a little slower so it can be read; it stays answerable through /report. */
export const REPORT_OFFER_TTL_MS = 60_000;

/**
 * Compose two key screens (`arcadeScreen` and a host-control `guardScreen`) so
 * neither overwrites the other. An empty return from either screen refuses the
 * key, and each overlay keeps its own stateful arcade screen instance.
 */
export function composeAskUserKeyScreens(
	arcadeScreen: (data: string) => readonly string[],
	guardScreen?: (data: string) => readonly string[],
): (data: string) => readonly string[] {
	if (guardScreen === undefined) return arcadeScreen;
	return (data) => {
		const passed = arcadeScreen(data);
		if (passed.length === 0) return [];
		const out: string[] = [];
		for (const key of passed) out.push(...guardScreen(key));
		return out;
	};
}

export function createAppOverlays(scope: ApplicationScope) {
	const { deps, tui, terminal, exitSummary, readStructuredEntries, slashRuntime } = scope;
	const { ambientSurfaces, operatorExtensions } = scope.appExtensions;
	const {
		presentation,
		keybindings,
		chatPanel,
		statusController,
		dispatchBoardStore,
		footer,
		notifications,
		notify,
		announceTaskMemorySeedOffer,
		editor,
		dispatchBoard,
		chatRenderer,
		io,
		settingActions,
		terminalColors,
		desktopNotifications,
		busNoticeSink,
		commandClipboard,
	} = scope.appPresentation;
	const { noticeArcadePaused } = scope.appProjection;
	const { editorSubmit, interactiveTickers, resetTranscript, adoptExistingConversation, suspendTerminalAsync } =
		scope.appEditor;
	scope.overlayLifecycle = createOverlayLifecycle({
		goalRows: (sessions) => {
			if (!scope.goalNav) throw new Error("goals are unavailable without a session");
			return scope.goalNav.rowsFor(sessions);
		},
		// While the game is paused for a card, its phrase is held back from the card;
		// compose with the lifecycle's host-control screen so local holder guards stay enforced.
		openAskUserOverlay: (host, card) => {
			const arcadeScreen = createArcadePhraseScreen({
				active: () => scope.arcade?.isPaused() === true,
				onPhrase: noticeArcadePaused,
			});
			return openAskUserOverlay(host, {
				...card,
				screenKeys: composeAskUserKeyScreens(arcadeScreen, card.screenKeys),
			});
		},
		lastOperatorInputAt: () => scope.lastOperatorInputAt,
		dismissNotification: (key) => notifications.dismiss(key),
		takeReportOffer: () => {
			const offer = scope.reportOffers?.take() ?? null;
			if (offer !== null) notifications.dismiss(REPORT_OFFER_NOTICE_KEY);
			return offer;
		},
		onToolResumed: (toolCallId) => statusController.noteToolResumed(toolCallId),
		onToolJudging: (toolCallId) => statusController.noteToolJudging(toolCallId),
		onOverlayClosed: () => ambientSurfaces?.refresh(),
		getDispatchRows: () => dispatchBoardStore.workerRows(),
		// A hand from the overlay submits its own turn; the inbox is told first so it never delivers that hand again.
		app: {
			...deps,
			...settingActions,
			...(deps.userTasks
				? {
						userTasks: markingHands(deps.userTasks, (id, at, sid) =>
							scope.appTurnSources.userTasksInbox?.markHandled(id, at, sid),
						),
					}
				: {}),
		},
		tui,
		footer,
		interactiveTickers,
		busNoticeSink,
		chatRenderer,
		notify,
		commandClipboard,
		terminal,
		dispatchBoard,
		setFleetRunPhase: (runId, phase) => {
			dispatchBoardStore.setFleetPhase(runId, phase);
			// The step's worker card names its step too, so two steps sharing an agent and a task read apart.
			scope.interactiveSubscriptions.tagPlanStep(runId, phase.stepId);
		},
		fleetPlans: dispatchBoardStore.plans,
		chatPanel,
		resetTranscript: adoptExistingConversation,
		io,
		readStructuredEntries,
		announceTaskMemorySeedOffer,
		setLastTurnSummary: (summary) => presentation.setLastTurnSummary(summary),
		seedToolCounts: (counts) => presentation.seedToolCounts(counts),
		keybindings,
		editor,
		queueNavigator: {
			toEditor: (entry) => {
				if (deps.chat.removeQueuedEntry(entry.id, "to-editor") === null) return;
				const current = editor.getExpandedText();
				// A queued template turn returns as the line typed, not its expanded body.
				const restored = entry.constraints !== undefined ? (entry.display?.text ?? entry.text) : entry.text;
				editor.setRestoredText([restored, current].filter((part) => part.trim().length > 0).join("\n\n"));
				notify("info", RESTORED_DRAFT_NOTICE, "queue:restored");
			},
			sendNow: editorSubmit.interruptFromEditor,
			restoreAll: () => editorSubmit.restoreQueuedFollowUpsToEditor(),
		},
		getSlashContext: () => slashRuntime.context,
		// One terminal owner, so the external editor a handoff review opens gets
		// the screen the same way the composer's own `$EDITOR` opener does.
		suspendTerminal: (run) => {
			try {
				tui.stop();
				return run();
			} finally {
				tui.start();
				tui.requestRender(true);
				terminalColors.refresh();
			}
		},
		suspendTerminalAsync,
		onOperatorParked: () => desktopNotifications.approvalParked(),
		onAskUserRoundOpened: (roundId, questions, origin) =>
			scope.sessionFile.observeAskUserOpened(roundId, questions, origin),
		onAskUserRoundClosed: (roundId) => scope.sessionFile.observeAskUserClosed(roundId),
		submitPrompt: (prompt) => {
			editor.setText(prompt);
			editorSubmit.submitEditorText(prompt);
		},
		getSidebarRailWidth: () => scope.sidebarRail?.renderedWidth() ?? 0,
		captureSidebarRailFocusRelease: () => scope.sidebarRail?.captureFocusRelease() ?? null,
	});
	// Bind attach screen ports only after `scope.overlayLifecycle` exists so `bindControlScreen`
	// and `--attach` startup never dereference `overlayLifecycle` before it is constructed.
	const unbindAttachScreen =
		deps.chat.bindAttachScreen?.(scope.appPresentation.attachScreenPorts) ??
		scope.appPresentation.attachController.bindScreen(scope.appPresentation.attachScreenPorts);
	getTerminationCoordinator().onDrain(unbindAttachScreen);
	const { closeOverlay, openResumeOverlayState } = scope.overlayLifecycle;
	const toggleDispatchBoardOverlay = (): void => scope.overlayLifecycle.toggleDispatchBoardOverlay();

	const { cancelSelectedDispatch, steerSelectedDispatch } = createDispatchSteering({
		getSelectedRow: () => (dispatchBoard.hasVisibleTarget() ? dispatchBoard.selectedRow() : null),
		notify,
		abortDispatch: (runId) => deps.dispatch.abort(runId),
		cancelPlan: (rootId) => dispatchBoardStore.plans.cancel(rootId),
		editor,
		closeOverlay,
		requestRender: () => tui.requestRender(),
	});

	const openInlineSteer = (): void => {
		if (!dispatchBoard.hasVisibleTarget()) {
			if (dispatchBoard.isTargetHeightTooShort() && dispatchBoard.selectedRow() !== null) {
				notify("info", "Enlarge the terminal to steer inline", "dispatch-board:steer:short");
				tui.requestRender();
			}
			return;
		}
		if (!dispatchBoard.canOpenInlineSteer()) return;
		const target = dispatchBoard.openInlineSteer();
		if (target !== null) {
			tui.requestRender();
			return;
		}
		steerSelectedDispatch();
	};

	const handleInlineSteerInput = (data: string): void => {
		const outcome = dispatchBoard.handleInlineSteerInput(data);
		if (outcome.kind === "target-gone") {
			if (!outcome.alreadyNotified) {
				notify("warning", outcome.message, `dispatch-board:target-gone:${outcome.runId}`);
			}
			tui.requestRender();
			return;
		}
		if (outcome.kind === "submit") {
			const { row, text } = outcome;
			try {
				deps.dispatch.steer(row.runId, text);
				notify("info", `steered ${row.agentId}`, `dispatch-board:steer:${row.runId}`);
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				notify("error", `could not steer ${row.agentId}: ${msg}`, `dispatch-board:steer:${row.runId}`);
			}
		}
		tui.requestRender();
	};

	const cancelActiveRun = (): void => {
		const localGrant = deps.chat.attach?.checkLocalInputGrant();
		if (localGrant !== undefined && !localGrant.ok) {
			notify("warning", `Input control is held elsewhere: ${localGrant.reason}`, "control:not-holder");
			tui.requestRender();
			return;
		}
		operatorExtensions?.cancel();
		// The stop holds the queue as separate entries and announces it once the run settles (#447).
		chatRenderer.flush();
		notifications.dismiss("keyboard:escape");
		deps.chat.cancel();
		deps.toolRegistry?.cancelParkedCalls("run cancelled by operator");
		footer.refresh();
		tui.requestRender();
	};

	let newSessionInFlight: Promise<boolean> | null = null;
	const startNewSession = async (input?: { threadId?: string }): Promise<void> => {
		scope.appInput?.cancelVoice();
		const session = deps.session;
		if (!session) {
			emitCommandNotice(slashRuntime.notice, "error", "new", "session contract unavailable");
			return;
		}
		if (newSessionInFlight !== null) {
			await newSessionInFlight;
			return;
		}
		const run = (async (): Promise<boolean> => {
			const unsent: string[] = [];
			const restoreUnsent = (announce: boolean): void => {
				if (unsent.length === 0) return;
				const current = editor.getExpandedText();
				editor.setLiteralText([unsent.join("\n\n"), current].filter((part) => part.trim().length > 0).join("\n\n"));
				if (announce) notify("info", "a message queued behind the old run was put back in the editor", "session:new");
			};
			const resetSessionUi = (): void => {
				presentation.resetForNewSession();
				exitSummary.sessionChanged();
				scope.sessionFile.observeSessionChanged();
				resetTranscript();
				deps.chat.resetForSession(null);
			};
			try {
				// A busy /new cancels the run first. Say so, and give back any message typed
				// meanwhile: resetForSession drops the queues, so it vanished silently (p7/A2).
				if (deps.chat.isStreaming()) {
					notify("info", "/new: canceling the active run before starting a new session", "session:new");
					unsent.push(...deps.chat.clearQueuedFollowUps());
				}
				const settlement = settleChatBeforeSessionSwitch(deps.chat);
				if (settlement) await settlement;
				unsent.push(...deps.chat.clearQueuedFollowUps());
				await session.createAsync({
					...deps.routedSessionInput?.(),
					...(input?.threadId !== undefined ? { threadId: input.threadId } : {}),
				});
				resetSessionUi();
				restoreUnsent(true);
				return true;
			} catch (error) {
				if (session.current() === null) resetSessionUi();
				restoreUnsent(false);
				notify("error", `/new failed: ${error instanceof Error ? error.message : String(error)}`, "session:new");
				return false;
			} finally {
				footer.refresh();
				tui.requestRender();
			}
		})().finally(() => {
			if (newSessionInFlight === run) newSessionInFlight = null;
		});
		newSessionInFlight = run;
		await run;
	};
	/**
	 * Explicit model-cycle bindings with nothing to step to. The help center documents both
	 * keys, so a keypress that changes no pixel reads as a broken binding rather
	 * than as an empty set; the set itself is chosen under Quick switch in `/settings models`.
	 */
	const announceEmptyScopedSet = (): void => {
		notify(
			"info",
			"scoped models: nothing to cycle to; choose the cycle set under Quick switch in /settings models",
			"scoped-models:empty",
		);
	};
	/**
	 * Ctrl+G b / /background. The dispatch tool owns the conversion and answers with
	 * the line to show, so the refusal a review-gated or compete call returns is
	 * rendered verbatim rather than restated here.
	 */
	const backgroundActiveDispatch = (): void => {
		const outcome = deps.onBackgroundDispatch?.() ?? {
			ok: false,
			message: "background: nothing running can be sent back",
		};
		notify(outcome.ok ? "success" : "info", outcome.message, "dispatch:background");
	};

	return {
		openResumeOverlayState,
		toggleDispatchBoardOverlay,
		cancelSelectedDispatch,
		steerSelectedDispatch,
		openInlineSteer,
		handleInlineSteerInput,
		cancelActiveRun,
		startNewSession,
		pendingNewSession: () => newSessionInFlight,
		announceEmptyScopedSet,
		backgroundActiveDispatch,
	};
}
