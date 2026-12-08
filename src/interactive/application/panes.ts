// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The interactive application's pane stage: the mux bridge, the peer inbox, the detached batch wake,
 * the output-detail cycle key, and the interactive subscriptions.
 */

import type { PancodeSettings } from "../../core/config.js";
import { nextOutputStyle } from "../../core/defaults.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { openDetachedBatchViews, uncollectedFleetRootViews } from "../../domains/dispatch/nudges/dispatch-nudge.js";
import { readWorkerRunResultFacts } from "../../session-control/worker-run-results.js";
import { appendNotice, appendOperatorAside } from "../command-output.js";
import { createDetachedBatchWake, detachedBatchDecisions } from "../detached-batch-wake.js";
import { createInteractiveSubscriptions } from "../interactive-subscriptions.js";
import { renderContextOperationResult } from "../renderers/context-operation.js";
import { createUserTasksInbox } from "../user-tasks-inbox.js";
import { WORKER_SETTLED_ENTRY } from "../worker-replay.js";
import type { ApplicationScope } from "./scope.js";

export function createAppPanes(scope: ApplicationScope) {
	const { deps, tui, exitSummary, sessionTranscript } = scope;
	const { operatorExtensions } = scope.appExtensions;
	const {
		presentation,
		chatPanel,
		footer,
		notifications,
		notify,
		editor,
		chatRenderer,
		settingActions,
		desktopNotifications,
		busNoticeSink,
	} = scope.appPresentation;
	const { editorSubmit, interactiveTickers } = scope.appEditor;
	// Built only when a pane host answered detection, so a session with no
	// panes subscribes to nothing and the bus handlers do not exist at all.
	// The factories arrive from the panes composition root (or a test); a plain
	// session loads none of the bridge code.
	const mux = deps.mux;
	const muxActive = mux !== undefined && mux.detection().socketPath !== null;
	const muxBridge =
		muxActive && deps.createMuxBridge
			? deps.createMuxBridge({
					bus: deps.bus,
					mux,
					notice: (level, text) => appendNotice(level, text, busNoticeSink),
				})
			: null;
	// Another PanCode that opened this one in a pane reaches it here, as a turn on
	// the queue rather than as keys in the terminal.
	const showMachineTurn = (text: string, origin: string): void => {
		chatRenderer.mutate(() => chatPanel.appendUser(text), "user-submit");
		appendOperatorAside(origin, {
			appendReplayBlock: (renderBlock) =>
				chatRenderer.mutate(() => chatPanel.appendReplayBlock(renderBlock), "slash-output"),
			requestRender: () => tui.requestRender(),
		});
		tui.requestRender();
	};
	const peerInbox =
		muxActive && deps.createPeerInbox
			? deps.createPeerInbox({
					bus: deps.bus,
					mux,
					chat: deps.chat,
					stateDir: pancodeStateDir(),
					showTurn: showMachineTurn,
				})
			: null;
	// An operator task another terminal hands to this session starts its turn here, with or without a pane host.
	const userTasksInbox = deps.userTasksInbox
		? createUserTasksInbox({
				bus: deps.bus,
				watcher: deps.userTasksInbox,
				chat: deps.chat,
				showTurn: showMachineTurn,
				log: (text) => appendNotice("warn", text, busNoticeSink),
				onChange: () => {
					presentation.harnessFacts.bump();
					footer.refresh();
					tui.requestRender();
				},
			})
		: null;
	// A detached batch that settles, or stops on a decision for the main agent,
	// after its turn ended starts a turn of its own once the operator is not
	// mid-draft, so its results never wait for someone to type.
	const detachedBatchWake = createDetachedBatchWake({
		openBatches: () => [...openDetachedBatchViews(deps.dispatch), ...uncollectedFleetRootViews(deps.fleetRuns)],
		pendingDecisions: () => detachedBatchDecisions(deps.dispatch),
		chat: deps.chat,
		operatorIdle: () =>
			scope.overlayLifecycle.getState() === "closed" &&
			editor.getText().length === 0 &&
			!scope.leaderArmed &&
			!scope.shutdownArmed &&
			!operatorExtensions?.busy &&
			!editorSubmit.hasActiveEditorBash(),
		showTurn: showMachineTurn,
		...(deps.fleetRuns !== undefined ? { onUnsavedNotified: deps.fleetRuns.markCollected } : {}),
	});
	// Alt+O from the composer and focused cards: one tier cycle (FX-13).
	const cycleOutputStyle = (): void => {
		const settings = deps.getSettings?.();
		if (!settings || !deps.commitSetting) return;
		presentation.changeOutputStyle(() => {
			const next = structuredClone(settings) as PancodeSettings;
			next.interface.outputDetail = nextOutputStyle(next.interface.outputDetail);
			settingActions.commitSetting?.("interface.outputDetail", next, "session", "keybinding");
		});
		footer.refresh();
	};
	const interactiveSubscriptions = createInteractiveSubscriptions({
		bus: deps.bus,
		frameClock: tui.frameClock,
		agentTraits: (agentId) => deps.agents?.getSpec(agentId)?.traits ?? [],
		supersedeNotices: (scope) => notifications.supersede(scope),
		dismissNotice: (key) => {
			notifications.dismiss(key);
		},
		getSessionId: () => deps.chat.getSessionId(),
		contextResult: (operation) => {
			chatRenderer.mutate(
				() => chatPanel.appendReplayBlock((width) => renderContextOperationResult(operation, width)),
				"context-result",
			);
		},
		readWorkerRunResult: (runId) => {
			const receipt = readWorkerRunResultFacts(runId, deps.stateDir);
			exitSummary.observeRunResult(runId, receipt);
			return receipt;
		},
		refreshFooter: () => footer.refresh(),
		fleetOwnsLiveProgress: () => presentation.fleetOwnsLiveProgress(),
		renderTaskIsland: interactiveTickers.renderTaskIsland,
		renderContextIsland: interactiveTickers.renderContextIsland,
		requestRender: () => tui.requestRender(),
		notify,
		onDispatchSettled: () => {
			desktopNotifications.dispatchSettled();
			detachedBatchWake.poke();
		},
		// The reducer mutates one state object per assignment, so the panel is
		// handed that object rather than a copy: a streamed delta reaches the
		// screen by invalidating a cached render, not by rebuilding the entry.
		applyWorkerState: (state) => chatRenderer.mutate(() => chatPanel.applyWorkerState(state), "worker-state"),
		recordWorkerRun: (fields) => {
			// A `/run` is an operator action that produced durable state, so it
			// opens a session the same way a local `!bash` line does. Persistence
			// is best effort: a failure here costs the block on the next resume,
			// and must not cost the block on screen now.
			try {
				sessionTranscript.ensureSessionForLocalEntry();
				if (!deps.session?.current()) return;
				deps.session.appendEntry({ ...fields, parentTurnId: deps.session.leafId() ?? null });
			} catch {
				// Best effort; the live block already rendered.
			}
		},
		recordWorkerSettled: (fields) => {
			try {
				if (!deps.session?.current()) return;
				deps.session.appendEntry({
					kind: "custom",
					customType: WORKER_SETTLED_ENTRY,
					parentTurnId: deps.session.leafId() ?? null,
					display: false,
					data: fields,
				});
			} catch {
				// Best effort; a resumed card then omits the context fact.
			}
		},
	});
	scope.adoptLiveWorker = (runId) => interactiveSubscriptions.workers.adopt(runId);

	return {
		mux,
		muxBridge,
		showMachineTurn,
		peerInbox,
		userTasksInbox,
		detachedBatchWake,
		cycleOutputStyle,
		interactiveSubscriptions,
	};
}
