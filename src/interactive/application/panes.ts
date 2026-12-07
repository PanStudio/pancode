// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The interactive application's pane stage: the mux bridge, the peer inbox, the detached batch wake, the
 * workers dock and its keys, the boot layout, the watch pane follow and the interactive subscriptions.
 */

import type { PancodeSettings } from "../../core/config.js";
import { nextOutputStyle } from "../../core/defaults.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { openDetachedBatchViews, uncollectedFleetRootViews } from "../../domains/dispatch/nudges/dispatch-nudge.js";
import { boardViewSources, toolMayChangeFiles } from "../../session-control/board-views.js";
import { readWorkerRunResultFacts } from "../../session-control/worker-run-results.js";
import { appendNotice, appendOperatorAside } from "../command-output.js";
import { createDetachedBatchWake, detachedBatchDecisions } from "../detached-batch-wake.js";
import { type DockKeyOrigin, pressBoardKey } from "../interactive-dock-keys.js";
import { createInteractiveSubscriptions } from "../interactive-subscriptions.js";
import { paneWatchDecision } from "../pane-policy.js";
import { renderContextOperationResult } from "../renderers/context-operation.js";
import { createUserTasksInbox } from "../user-tasks-inbox.js";
import { workersDockHiddenNotice } from "../watch-pane.js";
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
		dispatchBoard,
		chatRenderer,
		settingActions,
		dockKeys,
		yaziBridge,
		desktopNotifications,
		busNoticeSink,
	} = scope.appPresentation;
	const { editorSubmit, interactiveTickers } = scope.appEditor;
	const { toggleDispatchBoardOverlay } = scope.appOverlays;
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
	// The workers dock: the workers dashboard beside PanCode, opened and hidden by
	// the workers key, taken over for one run by `w` in the Fleet Runs board,
	// `/panes show` and the panes tool through the shared operations object.
	const watchPane =
		muxActive && deps.createWatchPane
			? deps.createWatchPane({
					mux,
					getOutputStyle: () => deps.getSettings?.().interface.outputDetail ?? "standard",
					getCwd: () => process.cwd(),
					getWorkersRatio: () => deps.getSettings?.().interface.panes.workers.ratio ?? 0.34,
					getSessionId: () => deps.session?.current()?.id ?? deps.getSessionId?.() ?? null,
					// The board shares the right-hand column: it parks before the workers dock comes in.
					yieldSlot: async (): Promise<boolean> => boardDock?.visibility() !== "visible" || (await boardDock.hide()),
					onVisibilityChange: () => {
						presentation.harnessFacts.bump();
						footer.refresh();
						tui.requestRender();
					},
				})
			: null;
	scope.watchPaneRef = watchPane;
	const detachWatchPane = watchPane ? deps.attachWatchPane?.(watchPane) : undefined;
	// The board dock: the analysis views in the right-hand column, which the workers dock parks to give it.
	const boardDock =
		muxActive && deps.createBoardDock
			? deps.createBoardDock({
					mux,
					getCwd: () => process.cwd(),
					getBoardRatio: () => deps.getSettings?.().interface.panes.board.ratio ?? 0.34,
					getSessionId: () => deps.session?.current()?.id ?? deps.getSessionId?.() ?? null,
					sources: () =>
						boardViewSources({
							cwd: process.cwd(),
							stateDir: deps.stateDir,
							sessionId: deps.session?.current()?.id ?? deps.getSessionId?.() ?? null,
						}),
					yieldSlot: async (): Promise<boolean> => watchPane?.visibility() !== "visible" || (await watchPane.hide()),
					onVisibilityChange: () => {
						footer.refresh();
						tui.requestRender();
					},
					log: (message) => notify("warning", message, "board:log"),
					stateDir: deps.stateDir,
				})
			: null;
	const detachBoardDock = boardDock ? deps.attachBoardDock?.(boardDock) : undefined;
	const detachBoardDockKey = boardDock?.onDockKey((key) => {
		if (key === "key") {
			pressBoardKey(deps, notify, dockKeys, "dock");
			return;
		}
		void boardDock.hide().then(() => mux?.focusSelf());
	});
	// A turn whose main agent ran a tool that can change files reruns the board's shown view at turn end.
	let turnMayHaveWritten = false;
	const stopBoardTurnWatch: Array<() => void> = [];
	if (boardDock) {
		stopBoardTurnWatch.push(
			deps.bus.subscribe("tool.settled", (payload, context) => {
				if (context?.agent.role === "main" && payload.outcome === "ok" && toolMayChangeFiles(payload.tool))
					turnMayHaveWritten = true;
			}),
			deps.bus.subscribe("turn.settled", (_payload, context) => {
				if (context?.agent.role !== "main" || !turnMayHaveWritten) return;
				turnMayHaveWritten = false;
				boardDock.turnChangedFiles();
			}),
			// The core views read what the board-facts pass stored, which lands after turn.settled.
			deps.bus.subscribe("board.facts_stored", () => boardDock.factsStored()),
		);
	}
	if (boardDock || watchPane) {
		// A new or resumed session owns its own board documents and workers selection; both docks follow it.
		for (const channel of ["session.started", "session.reattached", "session.parked"] as const) {
			stopBoardTurnWatch.push(
				deps.bus.subscribe(channel, () => {
					turnMayHaveWritten = false;
					boardDock?.reloadViews();
					watchPane?.refreshPresentation?.();
				}),
			);
		}
	}
	// The workers key. With a pane host it drives the workers dock the way the
	// files key drives its own, and Alt+W or q pressed inside the
	// dashboard arrive through its tap file. Without one it opens the Fleet Runs
	// board, which `/fleet` and the left arrow on an empty composer also reach.
	const pressWorkersKey = (origin: DockKeyOrigin): void => {
		const workers = watchPane;
		if (!workers || !mux?.available()) {
			if (origin === "composer") toggleDispatchBoardOverlay();
			return;
		}
		void dockKeys.press("workers", {
			single: async () => {
				const result = await workers.toggle();
				if (result.status === "hidden") {
					if (origin === "dock") await mux.focusSelf();
					notify("info", workersDockHiddenNotice(deps.dispatch.snapshot().running.length), "workers:hide");
				} else if (result.status === "unavailable") {
					// A dock that would not open or show (a pane too narrow, a refusing host)
					// falls back to the Fleet Runs board, the workers surface without a dock.
					const fallback =
						origin === "composer" && workers.visibility() !== "visible" && scope.overlayLifecycle.getState() === "closed";
					if (fallback) toggleDispatchBoardOverlay();
					notify("warning", fallback ? `Fleet Runs board shown; ${result.reason}` : result.reason, "workers:refused");
				}
			},
			double: async () => {
				await workers.close();
				await mux.focusSelf();
				notify("info", "workers dock closed", "workers:close");
			},
		});
	};
	// Alt+O from the composer, a focused card, and the workers dock pane: one tier cycle (FX-13).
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
	const detachWorkersDockKey = watchPane?.onDockKey((key) => {
		if (key === "tier") {
			cycleOutputStyle();
			return;
		}
		if (key === "key") {
			pressWorkersKey("dock");
			return;
		}
		// q in the dashboard: park it and hand the keyboard back, without arming
		// a double tap on the workers key.
		void watchPane.hide().then(() => mux?.focusSelf());
	});
	// Boot composition per `interface.panes.layout`: `workers` opens the workers
	// dock on its board; `cockpit` adds the files dock. Fire and forget against a
	// live pane host only, with explicit error handling so an optional dock or
	// files-pane failure never turns into an unhandled rejection that exits the TUI.
	{
		const bootSettings = deps.getSettings?.();
		const layout = bootSettings?.interface.panes.layout ?? "off";
		if (layout === "board" && mux?.available()) {
			void boardDock?.ensureOpen().catch((error: unknown) => {
				const reason = error instanceof Error ? error.message : String(error);
				notify("warning", `board dock could not open at startup: ${reason}`, "panes:boot");
				tui.requestRender();
			});
		} else if (layout !== "off" && mux?.available()) {
			void watchPane?.ensureOpen().catch((error: unknown) => {
				const reason = error instanceof Error ? error.message : String(error);
				notify("warning", `workers dock could not open at startup: ${reason}`, "panes:boot");
				tui.requestRender();
			});
			if (layout === "cockpit" && bootSettings?.interface.panes.files.enabled) {
				void yaziBridge
					?.open()
					.then((result) => {
						if (result.status === "missing-binary") {
							notify("warning", result.detail, "files:boot");
							tui.requestRender();
						} else if (result.status === "profile-error" || result.status === "unavailable") {
							notify("warning", result.reason, "files:boot");
							tui.requestRender();
						}
					})
					.catch((error: unknown) => {
						const reason = error instanceof Error ? error.message : String(error);
						notify("warning", `files pane could not open at startup: ${reason}`, "files:boot");
						tui.requestRender();
					});
			}
		}
	}
	const selectedWatchableRun = (): { runId: string; agentId: string } | null => {
		if (!watchPane || !dispatchBoard.hasVisibleTarget()) return null;
		const row = dispatchBoard.selectedRow();
		if (!row || row.plan !== undefined || row.peer !== undefined) return null;
		const decision = paneWatchDecision({ source: "workers-view", runStatus: row.status });
		return decision.open ? { runId: row.runId, agentId: row.agentId } : null;
	};
	if (watchPane) {
		dispatchBoard.setWatchable(
			(row) => row.plan === undefined && paneWatchDecision({ source: "workers-view", runStatus: row.status }).open,
		);
	}
	/**
	 * `w` in the workers view. True means the watch pane took the key; false
	 * means panes are off or nothing selected is watchable under the policy.
	 */
	const watchSelectedDispatch = (): boolean => {
		const selected = selectedWatchableRun();
		if (!watchPane || !selected) return false;
		void watchPane.watch(selected.runId).then((result) => {
			if (result.status === "watching") {
				if (result.opened) {
					notify("success", `Watching ${selected.agentId} in a pane`, "panes:watch");
				}
			} else {
				notify("warning", result.reason, "panes:watch");
			}
			tui.requestRender();
		});
		return true;
	};
	/** Arrow keys: the watch pane follows the cursor, but only once it exists. */
	const followBoardSelection = (): void => {
		if (!watchPane?.isOpen()) return;
		const selected = selectedWatchableRun();
		if (selected) watchPane.follow(selected.runId);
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
		watchPane,
		detachWatchPane,
		boardDock,
		detachBoardDock,
		detachBoardDockKey,
		stopBoardTurnWatch,
		pressWorkersKey,
		cycleOutputStyle,
		detachWorkersDockKey,
		watchSelectedDispatch,
		followBoardSelection,
		interactiveSubscriptions,
	};
}
