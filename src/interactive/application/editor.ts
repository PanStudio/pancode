// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The interactive application's editor stage: steer receipts, the editor submit controller and its
 * drains, the restart continuation, the tickers, the transcript reset and the terminal suspension.
 */

import { readBuildProvenance, runningBuildId } from "../../core/build-info.js";
import { consumeRestartContinuation, restartContinuationMessage } from "../../core/restart-intent.js";
import { nextModelRestartChain, setRestartHost } from "../../core/restart-request.js";
import { getTerminationCoordinator } from "../../core/termination.js";
import { createEditorSubmitController, EDITOR_BASH_SHUTDOWN_MS } from "../editor-submit.js";
import { createInteractiveTickers } from "../interactive-tickers.js";
import { createSteerReceipts } from "../steer-receipts.js";
import type { ApplicationScope } from "./scope.js";

export function createAppEditor(scope: ApplicationScope) {
	const { deps, tui, exitSummary, sessionTranscript, liveEdge, slashRuntime } = scope;
	const {
		presentation,
		chatPanel,
		editor,
		io,
		notify,
		chatRenderer,
		dispatchBoardStore,
		contextActivityStore,
		footer,
		terminalColors,
	} = scope.appPresentation;
	const { recordFeature, expandSubmitCancellable, cancelSubmitExpansions, openArcadeEgg, interactiveRestart } =
		scope.appProjection;
	const steerReceipts = createSteerReceipts({
		bus: deps.bus,
		append: (render, isLive) => chatRenderer.mutate(() => chatPanel.appendReplayBlock(render, isLive), "steer-receipt"),
		requestRender: () => tui.requestRender(),
	});
	const editorSubmit = createEditorSubmitController({
		onSteerSent: (run, text) => steerReceipts.sent(run, text),
		onLocalEntry: exitSummary.observeLocalEntry,
		recordFeature,
		onLocalBashRunning: (running, command, settled) => {
			// A shell line is the newest history entry, so ↑ recalls it and not a failed turn's prompt above it.
			if (running) chatRenderer.mutate(() => chatPanel.forgetPromptRecall(), "prompt-recall");
			presentation.setLocalBashRunning(running, command, settled);
		},
		onLocalBashCancelling: presentation.setLocalBashCancelling,
		returnToLiveEdge: liveEdge,
		editor,
		ui: tui,
		io,
		chat: deps.chat,
		dispatch: deps.dispatch,
		...(deps.session ? { session: deps.session } : {}),
		sessionTranscript,
		chatPanel: {
			appendReplayBlock: (...args) =>
				chatRenderer.mutate(() => chatPanel.appendReplayBlock(...args), "editor-command-output"),
		},
		beforeSemanticBoundary: () => chatRenderer.flush(),
		settleVisibleFrame: (reason) => chatRenderer.flushAndCommit(reason),
		dispatchCommand: slashRuntime.dispatchCommand,
		dispatchCommandAsync: slashRuntime.admitCommand,
		collapseLaunchpadBeforeSubmit: () => presentation.collapseWelcomeDashboard(),
		expandSubmit: expandSubmitCancellable,
		notify,
		askEgg: (questions, options) => scope.overlayLifecycle.openTransientAskUserOverlayState(questions, options),
		arcadeEgg: openArcadeEgg,
		askSendNow: async (runningTools) => {
			const stop = "Stop it and send now";
			const wait = "Send after it finishes";
			const result = await scope.overlayLifecycle.openTransientAskUserOverlayState([
				{
					header: "Send now",
					// A typed answer has no meaning here, and anything but the wait choice stops the tool.
					fixedChoices: true,
					question: `${runningTools === 1 ? "A tool call is" : `${runningTools} tool calls are`} still running. Deliver your message now?`,
					options: [
						{
							label: stop,
							description: "Cancel the run the way Esc does, seal its results, then send this as a fresh prompt.",
						},
						{
							label: wait,
							description: "Let the tool finish; the message goes ahead of the queue and lands before the next model call.",
						},
					],
				},
			]);
			if (result.cancelled === true) return "cancelled";
			return result.answers[0]?.options?.[0] === wait ? "wait" : "stop";
		},
		...(deps.labelOperatorCommand ? { labelOperatorCommand: deps.labelOperatorCommand } : {}),
		...(deps.beforeShellEntryRecorded ? { beforeShellEntryRecorded: deps.beforeShellEntryRecorded } : {}),
	});
	// The lease drains the terminal; operator shell ownership outlives that
	// surface and must settle before the session domain stops, on every exit.
	getTerminationCoordinator().onDrain(() => editorSubmit.shutdownEditorBash(), { timeoutMs: EDITOR_BASH_SHUTDOWN_MS });
	getTerminationCoordinator().onDrain(() => {
		cancelSubmitExpansions();
	});
	editor.onSubmit = (submitted) => {
		const text = editor.addressSubmission(submitted);
		if (scope.upgradeFlow?.isRunning()) {
			// Pi clears the composer before invoking onSubmit. Package replacement
			// must not race a new turn, so restore the draft exactly and leave it for
			// the restarted (or still-current) process.
			editor.setText(text);
			notify(
				"info",
				"Finish or cancel the in-session upgrade before submitting another command or turn; your draft was preserved.",
				"lifecycle:upgrade-submit-blocked",
			);
			tui.requestRender();
			return;
		}
		const pendingNew = scope.appOverlays?.pendingNewSession();
		if (pendingNew) {
			void pendingNew.then((ok) => {
				if (ok) editorSubmit.submitEditorText(text);
				else {
					const current = editor.getExpandedText();
					editor.setLiteralText([text, current].filter((part) => part.trim().length > 0).join("\n\n"));
					tui.requestRender();
				}
			});
			return;
		}
		if (!text.trimStart().toLowerCase().startsWith("/board")) {
			scope.slashOriginOverlay = null;
		}
		editorSubmit.submitEditorText(text);
	};
	setRestartHost((text) => {
		const chain = nextModelRestartChain();
		void deps.chat.whenSettled().then(() => interactiveRestart(text, chain));
	});
	// `/restart <text>`: the restarted session continues the task on the new build.
	const restartSessionId = deps.startsResumed ? deps.session?.current()?.id : undefined;
	const restartContinuation = restartSessionId ? consumeRestartContinuation(deps.stateDir, restartSessionId) : undefined;
	if (restartContinuation)
		setImmediate(() =>
			editorSubmit.submitEditorText(
				restartContinuationMessage(
					restartContinuation,
					runningBuildId ?? null,
					((b) => (b ? `${b.commit}${b.dirty ? "-dirty" : ""}` : null))(readBuildProvenance()),
				),
			),
		);

	const interactiveTickers = createInteractiveTickers({
		tui,
		dispatchBoardStore,
		contextActivityStore,
		getOverlayState: () => scope.overlayLifecycle?.getState() ?? "closed",
		isFooterExpanded: () => footer.isExpanded(),
		...(deps.getTaskBoard ? { getTaskBoard: deps.getTaskBoard } : {}),
		onDispatchBoardTick: () => scope.appPresentation.agentsPeers.refresh(),
		pollDispatchFeed: () => scope.appPresentation.dispatchBoard.pollLiveFeed(),
		isDispatchTakeoverActive: () => scope.appPresentation.dispatchBoard.takeoverActive(),
		hasLivePeers: () => scope.appPresentation.agentsPeers.hasLivePeers(),
		refreshPeers: () => scope.appPresentation.agentsPeers.refresh(),
	});
	/**
	 * The one transcript reset. The chat panel and the worker fold are two views
	 * of one session, so a session change (/new, /resume, /tree, /fork) clears
	 * them together: a late event for a run of the old session then finds no
	 * entry unless the new transcript replays that run's card, and bare /share
	 * cannot select the old session's result. Read lazily
	 * because the subscriptions that own the fold are built below.
	 */
	const resetTranscript = (): void => {
		chatRenderer.reset(() => {
			chatPanel.reset();
			scope.interactiveSubscriptions.workers.reset();
		});
	};
	/**
	 * The same reset, plus the header collapse that adopting an existing
	 * conversation implies. `/resume`, `/tree`, `/fork` and `/handoff` all rebuild
	 * the transcript from a session that already has turns, so the launchpad's
	 * fresh-start onboarding must not survive above it. `/new` deliberately calls
	 * the bare reset above and re-expands the launchpad instead.
	 *
	 * Collapsing here rather than at each overlay call site keeps one seam for
	 * all four paths; `collapseToSessionHeader` is idempotent, so a resume that is
	 * immediately submitted to cannot produce a second transition.
	 */
	const adoptExistingConversation = (): void => {
		presentation.resetForNewSession();
		exitSummary.sessionChanged();
		presentation.collapseWelcomeDashboard();
		resetTranscript();
	};
	const suspendTerminalAsync = async <T>(run: () => Promise<T>, preserveScreen = false): Promise<T> => {
		try {
			tui.stop(preserveScreen ? { preserveScreen: true } : {});
			return await run();
		} finally {
			tui.start();
			tui.requestRender(true);
			terminalColors.refresh();
		}
	};

	return {
		steerReceipts,
		editorSubmit,
		interactiveTickers,
		resetTranscript,
		adoptExistingConversation,
		suspendTerminalAsync,
	};
}
