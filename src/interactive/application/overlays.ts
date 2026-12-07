// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The interactive application's overlay stage: the overlay lifecycle, dispatch steering, run cancel, the
 * new-session path and the model-cycle and background-dispatch notices.
 */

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
	} = scope.appPresentation;
	const { noticeArcadePaused } = scope.appProjection;
	const { editorSubmit, interactiveTickers, resetTranscript, adoptExistingConversation, suspendTerminalAsync } =
		scope.appEditor;
	scope.overlayLifecycle = createOverlayLifecycle({
		// While the game is paused for a card, its phrase is held back from the card.
		openAskUserOverlay: (host, card) =>
			openAskUserOverlay(host, {
				...card,
				screenKeys: createArcadePhraseScreen({
					active: () => scope.arcade?.isPaused() === true,
					onPhrase: noticeArcadePaused,
				}),
			}),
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
						userTasks: markingHands(deps.userTasks, (id, at, sid) => scope.appPanes.userTasksInbox?.markHandled(id, at, sid)),
					}
				: {}),
		},
		tui,
		footer,
		interactiveTickers,
		busNoticeSink,
		chatRenderer,
		notify,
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
			sendNow: (entry) => editorSubmit.interruptFromEditor(entry.text, entry),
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
	});
	const { closeOverlay, openResumeOverlayState } = scope.overlayLifecycle;
	const toggleDispatchBoardOverlay = (): void => {
		scope.appPresentation.agentsPeers.refresh();
		scope.overlayLifecycle.toggleDispatchBoardOverlay();
	};
	dispatchBoard.setNewDispatchKey(() => true);

	const { cancelSelectedDispatch, steerSelectedDispatch } = createDispatchSteering({
		getSelectedRow: () => dispatchBoard.selectedRow(),
		notify,
		abortDispatch: (runId) => deps.dispatch.abort(runId),
		cancelPlan: (rootId) => dispatchBoardStore.plans.cancel(rootId),
		closePeer: (target, label) => {
			const panes = deps.panes;
			if (!panes) return;
			void panes.close(target).then((res) => {
				if (res.status === "closed") notify("info", `closed peer ${label}`, `dispatch-board:peer:${target}`);
				else if (res.status === "not-found")
					notify("info", `peer ${label} is already closed`, `dispatch-board:peer:${target}`);
				else notify("warning", res.reason, `dispatch-board:peer:${target}`);
				tui.requestRender();
			});
		},
		editor,
		closeOverlay,
		requestRender: () => tui.requestRender(),
	});

	const openInlineSteer = (): void => {
		const target = dispatchBoard.openInlineSteer();
		if (target !== null) {
			tui.requestRender();
			return;
		}
		const row = dispatchBoard.selectedRow();
		if (row?.peer !== undefined && row.peer.state === "blocked") {
			notify(
				"info",
				`${row.peer.label} is blocked on input in its pane; press f to focus it`,
				`dispatch-board:peer:${row.runId}`,
			);
			tui.requestRender();
			return;
		}
		steerSelectedDispatch();
	};

	const handleInlineSteerInput = (data: string): void => {
		const outcome = dispatchBoard.handleInlineSteerInput(data);
		if (outcome.kind === "submit") {
			const { row, text } = outcome;
			if (row.peer !== undefined) {
				const peer = row.peer;
				const panes = deps.panes;
				if (!panes) {
					notify("info", `pane peer ${peer.label} is unavailable`, `dispatch-board:peer:${peer.paneId}`);
				} else {
					void panes.send({ target: peer.target, text }).then((res) => {
						if (res.status === "sent") {
							notify(
								"info",
								res.queued ? `queued prompt for ${peer.label}` : `sent prompt to ${peer.label}`,
								`dispatch-board:peer:${peer.paneId}`,
							);
						} else if (res.status === "unconfirmed") {
							notify("info", `prompt handed to ${peer.label} (unconfirmed)`, `dispatch-board:peer:${peer.paneId}`);
						} else if (res.status === "not-found") {
							notify("warning", `peer ${peer.label} is no longer open`, `dispatch-board:peer:${peer.paneId}`);
						} else notify("warning", res.reason, `dispatch-board:peer:${peer.paneId}`);
						tui.requestRender();
					});
				}
			} else {
				try {
					deps.dispatch.steer(row.runId, text);
					notify("info", `steered ${row.agentId}`, `dispatch-board:steer:${row.runId}`);
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					notify("error", `could not steer ${row.agentId}: ${msg}`, `dispatch-board:steer:${row.runId}`);
				}
			}
		}
		tui.requestRender();
	};

	const focusSelectedPeer = (): boolean => {
		const peer = dispatchBoard.selectedRow()?.peer;
		if (peer === undefined || !deps.mux?.available()) return false;
		void deps.mux.focusPane(peer.paneId);
		return true;
	};

	const startNewDispatch = (): void => {
		closeOverlay();
		if (editor.getText().trim().length === 0) editor.setText("/run ");
		editor.focused = true;
		tui.requestRender();
	};

	const cancelActiveRun = (): void => {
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
	const startNewSession = async (): Promise<void> => {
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
				await session.createAsync(deps.routedSessionInput?.());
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
	 * Ctrl+G d / /background. The dispatch tool owns the conversion and answers with
	 * the line to show, so the refusal a review-gated or compete call returns is
	 * rendered verbatim rather than restated here.
	 */
	const backgroundActiveDispatch = (): void => {
		const outcome = deps.onBackgroundDispatch?.() ?? {
			ok: false,
			message: "background: dispatch backgrounding is unavailable in this session",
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
		focusSelectedPeer,
		startNewDispatch,
		cancelActiveRun,
		startNewSession,
		pendingNewSession: () => newSessionInFlight,
		announceEmptyScopedSet,
		backgroundActiveDispatch,
	};
}
