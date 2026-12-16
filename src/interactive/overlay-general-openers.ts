// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { join } from "node:path";
import { openFileInEditor, resolveEditorCli } from "../core/editor-opener.js";
import { foldWorkingSet } from "../domains/context/working-set/fold.js";
import { foldRecallTelemetry } from "../domains/session/recall-telemetry.js";
import { foldSessionArtifacts } from "../domains/session/session-artifacts.js";
import { foldSessionTaskHistory } from "../domains/session/task-board.js";
import { filterEntriesToActivePath } from "../domains/session/tree/active-path.js";
import type { GitChanges } from "../domains/session/workspace/git-probe.js";
import { probeGitChangesAsync } from "../domains/session/workspace/git-probe.js";
import { formatUserTaskHandoff } from "../domains/user-tasks/handoff.js";
import type { ArenaOpenRequest } from "../lib/arena/types.js";
import type { CampaignOpenRequest } from "../lib/campaign/types.js";
import { isPantermControlAvailable } from "../lib/panterm/control.js";
import type { ResearchOpenRequest } from "../lib/research/types.js";
import { type ArenaRunner, createArenaRunner } from "../session-control/arena-runner.js";
import { boardArtifactProvider, boardViewSources } from "../session-control/board-views.js";
import { type CampaignRunner, createCampaignRunner } from "../session-control/campaign-runner.js";
import { createCollectivesViewService, resolveSessionCollectivesScope } from "../session-control/collectives-view.js";
import { createResearchRunner, type ResearchRunner } from "../session-control/research-runner.js";
import type { UsageTab } from "../session-control/slash-command-types.js";
import { createDefaultArtifactProviders } from "../session-control/view-artifacts/default-providers.js";
import { openArenaOverlay } from "./arena/arena-overlay.js";
import { createBoardPanelController } from "./board-panel.js";
import { renderBoardDocument } from "./board-render.js";
import { openCampaignOverlay } from "./campaign/campaign-overlay.js";
import { COLLECTIVES_POLL_MS, openCollectivesOverlay } from "./collectives-overlay.js";
import { openContextOverlay } from "./context-overlay.js";
import { dispatchBoardEscapeEntry, dispatchBoardHintEntries } from "./dispatch-board.js";
import { recordedRunAnswerLines } from "./fleet-run-history.js";
import { buildResponsiveHint, showPancodeOverlayFrame } from "./overlay-frame.js";
import { createFleetRunStarter } from "./overlay-general-openers/fleet-run.js";
import { createMemoryOpener } from "./overlay-general-openers/memory.js";
import { createOutOfTurnOpeners } from "./overlay-general-openers/out-of-turn.js";
import { createRewindOpener } from "./overlay-general-openers/rewind.js";
import type { OverlayGeneralOpeners, OverlayGeneralOpenersDeps } from "./overlay-general-openers/types.js";
import type { ContextResetMutationChoice, ContextResetPreview } from "./overlays/context-reset.js";
import { contextResetOptions, openContextResetOverlay } from "./overlays/context-reset.js";
import { formatDecisionCorrectionTurn, openDecisionsOverlay } from "./overlays/decisions.js";
import { openQueueNavigatorOverlay } from "./overlays/queue-navigator.js";
import { openThinkingLevelOverlay } from "./overlays/thinking-level.js";
import { openPanesManagerOverlay } from "./panterm-panes-overlay.js";
import { openResearchOverlay } from "./research/research-overlay.js";
import { agentsBoardFloat, taskBoardFloat } from "./task-board-float.js";
import { openTasksOverlay } from "./tasks-overlay.js";
import { abbreviateModelId } from "./theme/labels.js";
import { openUsageOverlay } from "./usage-overlay.js";
import { openViewOverlay } from "./view/view-overlay.js";

export type { OverlayGeneralOpeners, OverlayGeneralOpenersDeps } from "./overlay-general-openers/types.js";

/** Close the in-chat board and open its floating twin, when the window can take one. */
function popOutVia(board: { canOpen(): boolean; open(): void } | null, closeOverlay: () => void): () => void {
	return () => {
		if (!board?.canOpen()) return;
		closeOverlay();
		board.open();
	};
}

export function createOverlayGeneralOpeners(deps: OverlayGeneralOpenersDeps): OverlayGeneralOpeners {
	const openUsageOverlayFactory = deps.openUsageOverlay ?? openUsageOverlay;
	const openContextOverlayFactory = deps.openContextOverlay ?? openContextOverlay;
	const openContextResetOverlayFactory = deps.openContextResetOverlay ?? openContextResetOverlay;
	const openTasksOverlayFactory = deps.openTasksOverlay ?? openTasksOverlay;
	const openDecisionsOverlayFactory = deps.openDecisionsOverlay ?? openDecisionsOverlay;
	const openViewOverlayFactory = deps.openViewOverlay ?? openViewOverlay;
	const showOverlayFrameFactory = deps.showOverlayFrame ?? showPancodeOverlayFrame;

	const openRewind = createRewindOpener(deps);
	const openMemory = createMemoryOpener(deps);
	const { openSideQuestion, openDraft, openPromptPreview, openPromptTemplate } = createOutOfTurnOpeners(deps);
	const { startFleetRun, dispose: disposeFleetRun } = createFleetRunStarter(deps);

	const openUsage = (tab?: UsageTab): void => {
		if (deps.transitions.state !== "closed") return;
		deps.transitions.state = "usage";
		// The changes probe is a subprocess; the card opens at once and the row
		// fills in when it lands.
		let changes: GitChanges | null = null;
		const workspace = deps.getSessionMeta()?.cwd ?? process.cwd();
		void probeGitChangesAsync(workspace).then((result) => {
			changes = result;
			deps.requestRender();
		});
		const systemOne = deps.systemOne?.();
		const systemOneControl = deps.systemOneControl?.();
		deps.transitions.handle = openUsageOverlayFactory(deps.tui, deps.telemetry, {
			...(deps.listSessions ? { listSessions: deps.listSessions } : {}),
			getChanges: () => changes,
			sessionStartedAt: deps.getSessionMeta()?.createdAt ?? null,
			...(deps.getDispatchRows ? { getDispatchRows: deps.getDispatchRows } : {}),
			...(deps.readSessionEntries
				? {
						getSessionEntries: () => deps.readSessionEntries?.() ?? [],
					}
				: {}),
			...(tab ? { tab } : {}),
			health: {
				getBreakers: () => deps.dispatch.routeBreakers?.() ?? [],
				...(systemOne?.breakers ? { getSystemOneBreakers: () => systemOne.breakers?.() ?? [] } : {}),
				...(systemOne && systemOneControl ? { getSystemOneStatus: () => systemOneControl.run() } : {}),
			},
		});
		deps.requestRender();
	};

	const openContextView = (): void => {
		if (deps.transitions.state !== "closed") return;
		deps.transitions.state = "context-view";
		deps.transitions.handle = openContextOverlayFactory(deps.tui, deps.getContextLedger, {
			bus: deps.bus,
			chat: deps.contextChat,
			...(deps.telemetry.read ? { telemetry: deps.telemetry.read } : {}),
			getWorkingSet: () => {
				const readSessionEntries = deps.readSessionEntries;
				if (!readSessionEntries) return null;
				return foldWorkingSet(readSessionEntries(), deps.getSessionMeta()?.pinnedLeafTurnId ?? undefined);
			},
			getWorkingSetConfig: () => {
				const workingSet = deps.getSettings?.().context.workingSet;
				return workingSet ?? null;
			},
			getRecallTelemetry: () => {
				const readSessionEntries = deps.readSessionEntries;
				if (!readSessionEntries) return null;
				return foldRecallTelemetry(
					filterEntriesToActivePath(readSessionEntries(), deps.getSessionMeta()?.pinnedLeafTurnId ?? undefined),
				);
			},
		});
		deps.requestRender();
	};

	const openContextReset = (): void => {
		if (deps.transitions.state !== "closed" || !deps.onContextClear) return;
		deps.transitions.state = "context-reset";
		deps.transitions.handle = openContextResetOverlayFactory(deps.tui, {
			onReset: resetContext,
			// The same receipt /rewind gives, so a cancelled reset is told apart from one that did nothing.
			onCancel: () => {
				deps.closeOverlay();
				deps.notify("info", "context reset canceled; no files changed", "context-reset:outcome");
			},
		});
		deps.requestRender();
	};

	const openThinkingLevel: OverlayGeneralOpeners["openThinkingLevel"] = (choices, current, onPick) => {
		if (deps.transitions.state !== "closed") return;
		deps.transitions.state = "thinking-level";
		deps.transitions.handle = openThinkingLevelOverlay(deps.tui, {
			choices,
			...(current !== undefined ? { current } : {}),
			onPick: (level) => {
				deps.closeOverlay();
				onPick(level);
			},
			onCancel: deps.closeOverlay,
		});
		deps.requestRender();
	};

	const resetContext = (choice: ContextResetMutationChoice, preview: ContextResetPreview): void => {
		deps.closeOverlay();
		const onContextClear = deps.onContextClear;
		if (!onContextClear) return;
		void Promise.resolve()
			.then(() => onContextClear(contextResetOptions(choice, preview)))
			.catch((err) => {
				const msg = err instanceof Error ? err.message : String(err);
				deps.stderr(`[/context reset] ${msg}\n`);
			})
			.finally(() => {
				deps.refreshFooter();
				deps.requestRender();
			});
	};

	const toggleFooter = (): void => {
		if (deps.transitions.state !== "closed") return;
		deps.toggleFooter();
		deps.renderTaskIsland();
		deps.requestRender();
	};

	const openTasks = (): void => {
		if (deps.transitions.state !== "closed") return;
		deps.transitions.state = "tasks";
		const inbox = deps.userTasksInbox;
		deps.transitions.handle = openTasksOverlayFactory(deps.tui, () => deps.getTaskBoard?.() ?? null, {
			onClose: deps.closeOverlay,
			getSessionSnapshot: () => {
				const meta = deps.getSessionMeta();
				const entries = filterEntriesToActivePath(deps.readSessionEntries?.() ?? [], meta?.pinnedLeafTurnId ?? undefined);
				const workspace = meta?.cwd ?? process.cwd();
				return {
					history: foldSessionTaskHistory(entries),
					artifacts: foldSessionArtifacts(entries, { workspace }),
				};
			},
			...(deps.userTasks
				? {
						getUserTasks: () => deps.userTasks?.snapshot() ?? [],
						onAddUserTask: (title: string) => void deps.userTasks?.add(title),
						onHandUserTask: (id: string) => {
							const task = deps.userTasks?.hand(id, deps.getSessionId?.() ?? undefined);
							if (!task) throw new Error("operator task inbox is unavailable");
							deps.submitChat(formatUserTaskHandoff(task));
						},
						onDoneUserTask: (id: string) => void deps.userTasks?.done(id),
						onDropUserTask: (id: string) => void deps.userTasks?.drop(id),
					}
				: {}),
			...(inbox ? { subscribeUserTasks: (listener: () => void) => inbox.subscribe(() => listener()) } : {}),
			...(deps.editTaskBoard ? { onEditBoard: deps.editTaskBoard } : {}),
			onOpenArtifact: (path: string) => openView(`workspace:${path}`),
			// Inside the PanCode window the board can also float beside the chat; the in-chat board stays the default.
			...(popOut && tasks ? { onPopOut: popOut, canPopOut: () => tasks.canOpen() } : {}),
			requestRender: deps.requestRender,
			workspace: deps.getSessionMeta()?.cwd ?? process.cwd(),
		});
		deps.requestRender();
	};

	// Restores a board the person popped out before, on resume; Right arrow and /tasks always open the in-chat board.
	const tasks = taskBoardFloat(deps, openTasks);
	const popOut = tasks ? popOutVia(tasks, deps.closeOverlay) : null;
	const openDecisions = (): void => {
		if (deps.transitions.state !== "closed") return;
		deps.transitions.state = "decisions";
		deps.transitions.handle = openDecisionsOverlayFactory(deps.tui, () => deps.getDecisionBoard?.() ?? [], {
			...(deps.decisionHistory === undefined ? {} : { history: deps.decisionHistory }),
			onSupersede: (selection) => {
				if (!deps.supersedeDecision) throw new Error("decision board is unavailable in this session");
				deps.supersedeDecision(selection.interviewId, selection.key);
			},
			onCorrection: (selection, correction) => {
				if (!deps.supersedeDecision) throw new Error("decision board is unavailable in this session");
				deps.supersedeDecision(selection.interviewId, selection.key, correction);
				deps.closeOverlay();
				deps.submitChat(formatDecisionCorrectionTurn(selection, correction));
			},
			onClose: deps.closeOverlay,
		});
		deps.requestRender();
	};

	const boardPanel = createBoardPanelController({
		tui: deps.tui,
		bus: deps.bus,
		getCwd: () => deps.getSessionMeta()?.cwd ?? process.cwd(),
		sources: () =>
			boardViewSources({
				cwd: deps.getSessionMeta()?.cwd ?? process.cwd(),
				stateDir: deps.stateDir,
				sessionId: deps.getSessionMeta()?.id ?? deps.getSessionId?.() ?? null,
			}),
		showOverlayFrame: showOverlayFrameFactory,
		onClose: deps.closeOverlay,
		requestRender: deps.requestRender,
	});

	const openBoard: OverlayGeneralOpeners["openBoard"] = (requestedView) => {
		if (deps.transitions.state === "board") {
			if (requestedView === undefined) return { status: "opened" };
			const selected = boardPanel.selectView(requestedView);
			if (selected.status === "not-found") return selected;
			deps.requestRender();
			return { status: "opened" };
		}
		if (deps.transitions.state !== "closed") return { status: "busy" };
		const outcome = boardPanel.open(requestedView);
		if (outcome.status === "not-found") return outcome;
		deps.transitions.state = "board";
		deps.transitions.handle = outcome.handle;
		deps.requestRender();
		return { status: "opened" };
	};

	const openView = (initialFilter?: string): void => {
		if (deps.transitions.state !== "closed") return;
		deps.transitions.state = "view";
		const editorCli = resolveEditorCli();
		const boardContext = {
			cwd: process.cwd(),
			stateDir: deps.stateDir,
			sessionId: deps.getSessionMeta()?.id ?? null,
		};
		deps.transitions.handle = openViewOverlayFactory(deps.tui, {
			providers: [
				...createDefaultArtifactProviders({
					stateDir: deps.stateDir,
					dataDir: deps.dataDir,
					dispatch: deps.dispatch,
					sessionMeta: deps.getSessionMeta(),
					readSessionEntries: deps.readSessionEntries,
					readTranscript: deps.readTranscript,
					formatModelId: abbreviateModelId,
					presentAgentOutput: (runId, text) => recordedRunAnswerLines(runId, text, deps.stateDir),
					...(deps.queueNavigator
						? {
								queuedMessageIds: () => new Set(deps.queueNavigator?.chat.queueEntries().map((entry) => entry.id)),
							}
						: {}),
				}),
				boardArtifactProvider({ sources: () => boardViewSources(boardContext), render: renderBoardDocument }),
			],
			...(initialFilter ? { initialFilter } : {}),
			...(editorCli !== null
				? {
						editorName: editorCli.label,
						openInEditor: (filePath: string) => openFileInEditor(filePath, { cli: editorCli }),
					}
				: {}),
			notice: deps.notify,
			onClose: deps.closeOverlay,
		});
		deps.requestRender();
	};

	const toggleDispatchBoard = (): void => {
		if (deps.transitions.state === "dispatch-board") {
			deps.closeOverlay();
			return;
		}
		if (deps.transitions.state !== "closed") return;
		deps.transitions.state = "dispatch-board";
		deps.dispatchBoard.resetSelection();
		const handle = showOverlayFrameFactory(deps.tui, deps.dispatchBoard, {
			markerId: "dispatch-board",
			canvas: true,
			title: "Agents",
			footerHint: dispatchBoardHint,
		});
		deps.transitions.handle = {
			...handle,
			hide(): void {
				deps.dispatchBoard.closeInlineSteer();
				handle.hide();
			},
		};
		deps.startDispatchBoardTicker();
		deps.requestRender();
	};

	const agents = agentsBoardFloat(deps, toggleDispatchBoard);
	deps.dispatchBoard.setPopOut(() => agents?.canOpen() === true, popOutVia(agents, deps.closeOverlay));

	// Collectives sit beside Fleet Runs: `c` there swaps the frame for this one, `f` here swaps it back, and one of the
	// two is open at a time, so Esc keeps the shared rule.
	const openCollectivesFactory = deps.openCollectivesOverlay ?? openCollectivesOverlay;
	const openCollectives = (): void => {
		if (deps.transitions.state === "dispatch-board") deps.closeOverlay();
		if (deps.transitions.state !== "closed") return;
		deps.transitions.state = "collectives";
		deps.transitions.handle = openCollectivesFactory(deps.tui, {
			stateDir: deps.stateDir,
			sessionId: deps.getSessionId?.() ?? null,
			bus: deps.bus,
			onClose: deps.closeOverlay,
			onFleetRuns: () => {
				deps.closeOverlay();
				toggleDispatchBoard();
			},
			requestRender: deps.requestRender,
		});
		deps.requestRender();
	};
	const openArenaFactory = deps.openArenaOverlay ?? openArenaOverlay;
	let arenaRunner: ArenaRunner | null = null;
	const openArena = (request?: ArenaOpenRequest): void => {
		if (deps.transitions.state !== "closed") return;
		const providers = deps.providers;
		if (!providers) {
			deps.notify("warning", "arena: provider registry is unavailable in this session", "arena:unavailable");
			return;
		}
		const workspace = deps.getSessionMeta()?.cwd ?? process.cwd();
		arenaRunner ??= createArenaRunner(workspace, {
			...(deps.standingTurnConstraints !== undefined ? { standingTurnConstraints: deps.standingTurnConstraints } : {}),
		});
		deps.transitions.state = "arena";
		deps.transitions.handle = openArenaFactory(deps.tui, {
			runner: arenaRunner,
			providers,
			workspace,
			...(request !== undefined ? { initialRequest: request } : {}),
			notify: deps.notify,
			onClose: deps.closeOverlay,
		});
		deps.requestRender();
	};
	const openCampaignFactory = deps.openCampaignOverlay ?? openCampaignOverlay;
	let campaignRunner: CampaignRunner | null = null;
	const openCampaign = (request?: CampaignOpenRequest): void => {
		if (deps.transitions.state !== "closed") return;
		const providers = deps.providers;
		if (!providers) {
			deps.notify("warning", "campaign: provider registry is unavailable in this session", "campaign:unavailable");
			return;
		}
		const workspace = deps.getSessionMeta()?.cwd ?? process.cwd();
		campaignRunner ??= createCampaignRunner(workspace, {
			...(deps.standingTurnConstraints !== undefined ? { standingTurnConstraints: deps.standingTurnConstraints } : {}),
		});
		deps.transitions.state = "campaign";
		deps.transitions.handle = openCampaignFactory(deps.tui, {
			runner: campaignRunner,
			providers,
			workspace,
			...(request !== undefined ? { initialRequest: request } : {}),
			notify: deps.notify,
			onClose: deps.closeOverlay,
		});
		deps.requestRender();
	};
	const openResearchFactory = deps.openResearchOverlay ?? openResearchOverlay;
	let researchRunner: ResearchRunner | null = null;
	const openResearch = (request?: ResearchOpenRequest): void => {
		if (deps.transitions.state !== "closed") return;
		const workspace = deps.getSessionMeta()?.cwd ?? process.cwd();
		researchRunner ??= createResearchRunner(workspace, {
			...(deps.standingTurnConstraints !== undefined ? { standingTurnConstraints: deps.standingTurnConstraints } : {}),
		});
		deps.transitions.state = "research";
		deps.transitions.handle = openResearchFactory(deps.tui, {
			runner: researchRunner,
			workspace,
			...(request !== undefined ? { initialRequest: request } : {}),
			notify: deps.notify,
			onClose: deps.closeOverlay,
		});
		deps.requestRender();
	};
	// `c` is offered once the session has a collective to show. One seen stays, so while there is none the ledger is
	// read at most once a poll, not on every board frame.
	let collectivesSeen: { sessionId: string; at: number; found: boolean } | null = null;
	deps.dispatchBoard.setCollectivesKey(() => {
		const sessionId = deps.getSessionId?.() ?? null;
		if (sessionId === null) return false;
		const now = Date.now();
		if (
			collectivesSeen?.sessionId === sessionId &&
			(collectivesSeen.found || now - collectivesSeen.at < COLLECTIVES_POLL_MS)
		)
			return collectivesSeen.found;
		const scope = resolveSessionCollectivesScope(deps.stateDir, sessionId);
		const found =
			createCollectivesViewService({ root: join(deps.stateDir, "agentives") }).snapshot(scope).collectives.length > 0;
		collectivesSeen = { sessionId, at: now, found };
		return found;
	});

	const dispatchBoardHint = (innerWidth: number): string =>
		buildResponsiveHint(
			dispatchBoardHintEntries(deps.dispatchBoard),
			dispatchBoardEscapeEntry(deps.dispatchBoard),
		)(innerWidth);

	const openQueueNavigatorFactory = deps.openQueueNavigatorOverlay ?? openQueueNavigatorOverlay;
	const openQueueNavigator = (): void => {
		if (deps.transitions.state !== "closed") return;
		const queue = deps.queueNavigator;
		if (!queue) {
			deps.notify("info", "the steering queue navigator is unavailable in this session", "queue:unavailable");
			return;
		}
		if (queue.chat.queueEntries().length === 0) {
			deps.notify("info", "nothing is queued; Enter during a run queues a message", "queue:empty");
			return;
		}
		deps.transitions.state = "queue-navigator";
		deps.transitions.handle = openQueueNavigatorFactory(deps.tui, {
			entries: () => queue.chat.queueEntries(),
			isHeld: () => !queue.chat.isStreaming() && queue.chat.turnPreparation().phase === "idle",
			isRunning: () => queue.chat.isStreaming(),
			interruptRefusal: () => queue.chat.interruptRefusal(),
			remove: (id) => void queue.chat.removeQueuedEntry(id),
			move: (id, delta) => queue.chat.moveQueuedEntry(id, delta),
			toggleKind: (entry) => void queue.chat.setQueuedEntryKind(entry.id, entry.kind === "steer" ? "follow-up" : "steer"),
			toEditor: (entry) => queue.toEditor(entry),
			sendNow: (entry) => queue.sendNow(entry),
			restoreAll: () => queue.restoreAll(),
			matchesRestoreAll: (data) => queue.matchesRestoreAll(data),
			onClose: deps.closeOverlay,
			requestRender: deps.requestRender,
		});
		deps.requestRender();
	};

	const openPanesManagerFactory = deps.openPanesManagerOverlay ?? openPanesManagerOverlay;
	const openPanesManager: OverlayGeneralOpeners["openPanesManager"] = (options) => {
		if (deps.transitions.state === "panes-manager") {
			deps.closeOverlay();
			return;
		}
		if (deps.transitions.state !== "closed") return;
		if (!isPantermControlAvailable(process.env)) {
			deps.notify("info", "Panes & tabs manager requires a local PanCode window.", "panes-manager:unavailable");
			return;
		}
		deps.transitions.state = "panes-manager";
		deps.transitions.handle = openPanesManagerFactory(deps.tui, {
			onClose: deps.closeOverlay,
			requestRender: deps.requestRender,
			showOverlayFrame: showOverlayFrameFactory,
			...(options?.onToggleShell ? { onToggleShell: options.onToggleShell } : {}),
		});
		deps.requestRender();
	};

	return {
		openUsage,
		openContextView,
		openContextReset,
		openThinkingLevel,
		toggleFooter,
		openTasks,
		openDecisions,
		openMemory,
		openRewind,
		openBoard,
		openView,
		toggleDispatchBoard,
		openCollectives,
		openArena,
		openCampaign,
		openResearch,
		openQueueNavigator,
		openPanesManager,
		openSideQuestion,
		openDraft,
		openPromptPreview,
		openPromptTemplate,
		startFleetRun,
		dispose: () => {
			tasks?.dispose();
			agents?.dispose();
			boardPanel.dispose();
			disposeFleetRun();
			void arenaRunner?.dispose();
			arenaRunner = null;
			void campaignRunner?.dispose();
			campaignRunner = null;
			researchRunner?.dispose();
			researchRunner = null;
		},
	};
}
