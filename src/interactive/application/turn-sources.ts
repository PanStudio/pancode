// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The interactive application's turn sources: the user-tasks inbox, the detached batch wake, the output-detail
 * cycle key, and the interactive subscriptions.
 */

import type { PancodeSettings } from "../../core/config.js";
import { nextOutputStyle } from "../../core/defaults.js";
import { openDetachedBatchViews, uncollectedFleetRootViews } from "../../domains/dispatch/nudges/dispatch-nudge.js";
import { readWorkerRunResultFacts } from "../../session-control/worker-run-results.js";
import { appendNotice, appendOperatorAside } from "../command-output.js";
import { createDetachedBatchWake, detachedBatchDecisions } from "../detached-batch-wake.js";
import { createInteractiveSubscriptions } from "../interactive-subscriptions.js";
import { createRemoteLaneReceiver } from "../remote-lane-receiver.js";
import { renderContextOperationResult } from "../renderers/context-operation.js";
import { createUserTasksInbox } from "../user-tasks-inbox.js";
import { WORKER_SETTLED_ENTRY } from "../worker-replay.js";
import { type ApplicationScope, operatorIdle } from "./scope.js";

export function createAppTurnSources(scope: ApplicationScope) {
	const { deps, tui, exitSummary, sessionTranscript } = scope;
	const { operatorExtensions } = scope.appExtensions;
	const {
		presentation,
		chatPanel,
		footer,
		notifications,
		notify,
		chatRenderer,
		settingActions,
		desktopNotifications,
		busNoticeSink,
	} = scope.appPresentation;
	const { editorSubmit, interactiveTickers } = scope.appEditor;
	// A turn another source starts (a handed task, a detached batch) is painted with where it came from.
	const showMachineTurn = (text: string, origin: string): void => {
		chatRenderer.mutate(() => chatPanel.appendUser(text));
		appendOperatorAside(origin, {
			appendReplayBlock: (renderBlock) => chatRenderer.mutate(() => chatPanel.appendReplayBlock(renderBlock)),
			requestRender: () => tui.requestRender(),
		});
		tui.requestRender();
	};
	// An operator task another terminal hands to this session starts its turn here.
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
	// Managed-only remote-tab receiver: registers this live TUI owner with the ref-private host lane bridge
	// independent of any terminal tool call, and admits approved non-PTY remote sends strictly into the queue.
	const remoteLaneReceiver = createRemoteLaneReceiver({
		bus: deps.bus,
		chat: deps.chat,
		showTurn: showMachineTurn,
		notify: (level, text) => appendNotice(level, text, busNoticeSink),
		resolveSession: (allowReserve) => {
			const currentId = deps.chat.getSessionId() ?? deps.session?.current()?.id ?? null;
			if (currentId !== null) return { id: currentId, reserved: false };
			if (
				!allowReserve ||
				deps.startsResumed ||
				deps.opensResumePicker ||
				deps.startupAttach ||
				deps.session === undefined ||
				deps.session.pendingCreate() !== null ||
				deps.session.reserveId === undefined
			) {
				return null;
			}
			try {
				return { id: deps.session.reserveId(), reserved: true };
			} catch {
				// Session creation is in flight; wait for session.created / session.reattached.
				return null;
			}
		},
		isUiBlocked: () => {
			const overlays = scope.overlayLifecycle;
			if (overlays === undefined) return true;
			return (
				overlays.getState() !== "closed" ||
				overlays.permissionCards().cardOnScreen() !== null ||
				overlays.isAskUserWaiting() ||
				overlays.askUserQuestions().questionOnScreen() !== null ||
				scope.arcade?.isOpen() === true ||
				scope.leaderArmed ||
				scope.shutdownArmed !== false ||
				operatorExtensions?.busy === true ||
				scope.upgradeFlow?.isRunning() === true ||
				editorSubmit.hasActiveEditorBash()
			);
		},
	});
	// A detached batch or background shell that settles, or stops on a decision for the main agent,
	// after its turn ended starts a turn of its own once the operator is not
	// mid-draft, so its results never wait for someone to type.
	const rawDetachedBatchWake = createDetachedBatchWake({
		openBatches: () => [
			...openDetachedBatchViews(deps.dispatch),
			...uncollectedFleetRootViews(deps.fleetRuns),
			...(deps.backgroundWork?.views() ?? []),
		],
		pendingDecisions: () => detachedBatchDecisions(deps.dispatch),
		chat: deps.chat,
		operatorIdle: () => operatorIdle(scope, { turn: false }),
		showTurn: showMachineTurn,
		...(deps.fleetRuns !== undefined ? { onUnsavedNotified: deps.fleetRuns.markCollected } : {}),
	});
	// Poke only on finish so a shell that settled inside its own turn stays with the turn-end nudge (#58).
	const unsubscribeBackgroundWake = deps.backgroundWork?.subscribe((_shell, change) => {
		if (change === "finished") rawDetachedBatchWake.poke();
	});
	const detachedBatchWake = {
		poke: () => rawDetachedBatchWake.poke(),
		dispose: () => {
			unsubscribeBackgroundWake?.();
			rawDetachedBatchWake.dispose();
		},
	};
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
			chatRenderer.mutate(() => chatPanel.appendReplayBlock((width) => renderContextOperationResult(operation, width)));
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
		applyWorkerState: (state) => chatRenderer.mutate(() => chatPanel.applyWorkerState(state)),
		recordWorkerRun: (fields) => {
			if (fields.origin === "agent" && !fields.helper) scope.appProjection.recordFeature("dispatch");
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
		showMachineTurn,
		userTasksInbox,
		remoteLaneReceiver,
		detachedBatchWake,
		cycleOutputStyle,
		interactiveSubscriptions,
	};
}
