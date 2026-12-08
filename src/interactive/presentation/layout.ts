// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The presentation's layout stage: the Fleet Runs board, the chat renderer, command output, the pending rows and
 * the root layout, mounted with the editor.
 */

import type { Component } from "../../engine/tui.js";
import { rowNeedsInput } from "../dispatch-board-items.js";
import { dockTop, setDockHeaderRows } from "../dock.js";
import { createPanelBar } from "../panel-bar.js";
import { processAutoPacingAllowed } from "../stream-pacing-policy.js";
import { animationStep } from "../theme/index.js";
import type { PresentationScope } from "./scope.js";

export function createPresentationLayout(
	scope: Pick<
		PresentationScope,
		| "deps"
		| "factories"
		| "getCwd"
		| "requestRender"
		| "panelsStage"
		| "factsStage"
		| "editorStage"
		| "telemetrySnapshot"
		| "footer"
		| "transcriptView"
	>,
) {
	const { deps, factories, requestRender } = scope;
	const { banner, chatPanel, contextActivityStore, dispatchBoardStore, followUpQueuePanel, renderTrace, settings } =
		scope.panelsStage;
	const { harnessFacts } = scope.factsStage;
	const { editor } = scope.editorStage;
	const dispatchBoard = factories.createDispatchBoardView(
		() => {
			const peerRows = deps.getPeerRows?.() ?? [];
			const runRows = dispatchBoardStore.rows();
			return peerRows.length === 0 ? runRows : [...runRows, ...peerRows];
		},
		() => scope.telemetrySnapshot,
	);
	let lastPacingMode: string | undefined;
	let lastPacingActive: boolean | undefined;
	const chatRenderer = factories.createChatRenderer({
		chatPanel,
		frameClock: deps.tui.frameClock,
		requestRender,
		...(deps.resolveStreamIngress && deps.getSettings
			? {
					streamIngress: deps.resolveStreamIngress,
					getSmoothStreamingMode: () => {
						const current = deps.getSettings?.();
						const mode = current?.interface.smoothStreaming ?? "off";
						const pacingActive =
							mode === "on" || (mode === "auto" && processAutoPacingAllowed(deps.hasObservedBackpressure?.() ?? false));
						if (mode !== lastPacingMode || pacingActive !== lastPacingActive) {
							lastPacingMode = mode;
							lastPacingActive = pacingActive;
							deps.onSmoothStreamingMode?.(mode, pacingActive);
						}
						return mode;
					},
					isAutoPacingAllowed: () => processAutoPacingAllowed(deps.hasObservedBackpressure?.() ?? false),
					...(deps.commitFrame ? { commitFrame: deps.commitFrame } : {}),
				}
			: {}),
		...(renderTrace
			? {
					visibleEventSequence: (event) => deps.resolveVisibleEventSequence?.(event) ?? null,
					onQueue: (eventSeq, action) => renderTrace.recordQueue(eventSeq, action),
					onPanelApplied: (eventSeq) => renderTrace.recordPanelApplied(eventSeq),
				}
			: {}),
	});
	const io = factories.createIo({
		appendReplayBlock: (renderBlock) =>
			chatRenderer.mutate(() => chatPanel.appendReplayBlock(renderBlock), "command-output"),
		requestRender: () => {},
	});
	const pending: Component = deps.bootPending
		? {
				render: (width) => [...(deps.bootPending?.render(width) ?? []), ...followUpQueuePanel.render(width)],
				invalidate: () => {
					deps.bootPending?.invalidate();
					followUpQueuePanel.invalidate();
				},
			}
		: followUpQueuePanel;
	let cachedBadges: {
		factsRev: number;
		peerVer: number;
		agentsRunning: number;
		agentsNeedsInput: number;
		tasksOpen: number;
	} | null = null;
	const readPanelBadges = (): { agentsRunning: number; agentsNeedsInput: number; tasksOpen: number } => {
		const factsRev = harnessFacts.currentRevision;
		const peerVer = deps.getPeerVersion?.() ?? 0;
		if (cachedBadges !== null && cachedBadges.factsRev === factsRev && cachedBadges.peerVer === peerVer) {
			return cachedBadges;
		}
		const liveRows = harnessFacts.liveDispatchRows();
		const peerCounts = deps.getPeerBadgeCounts?.() ?? { running: 0, needsInput: 0 };
		let agentsRunning = peerCounts.running;
		let agentsNeedsInput = peerCounts.needsInput;
		for (const row of liveRows) {
			if (rowNeedsInput(row)) agentsNeedsInput += 1;
			else agentsRunning += 1;
		}
		const board = harnessFacts.taskBoard();
		let tasksOpen = harnessFacts.operatorInboxWaiting();
		if (board) {
			for (const task of board.tasks) {
				if (task.status === "pending" || task.status === "active" || task.status === "blocked") tasksOpen += 1;
			}
		}
		cachedBadges = { factsRev, peerVer, agentsRunning, agentsNeedsInput, tasksOpen };
		return cachedBadges;
	};
	const layoutMode = settings.interface?.mode ?? "regular";
	const headerStrip = createPanelBar({
		interactive: layoutMode === "fullscreen",
		snapshot: () => {
			const badges = readPanelBadges();
			const workspace = deps.workspaceFacts.getLiveWorkspaceSnapshot();
			return {
				active: deps.getActivePanel?.() ?? "chat",
				agentsRunning: badges.agentsRunning,
				agentsNeedsInput: badges.agentsNeedsInput,
				tasksOpen: badges.tasksOpen,
				cwd: scope.getCwd(),
				branch: workspace.branch,
			};
		},
		...(deps.onSelectPanel ? { onSelect: deps.onSelectPanel } : {}),
		...(deps.canSelectPanel ? { canSelect: deps.canSelectPanel } : {}),
	});
	const root = factories.buildLayout(
		{
			banner: deps.workspaceSurfaces ? deps.workspaceSurfaces.banner(banner) : banner,
			chat: chatPanel,
			headerStrip,
			...(deps.workspaceSurfaces ? { workspace: deps.workspaceSurfaces.board } : {}),
			pending,
			activity: scope.footer.activity,
			editor,
			footer: scope.footer.view,
			...(deps.sideRail ? { sideRail: deps.sideRail } : {}),
		},
		{
			mode: layoutMode,
			fullscreenScrollbar: settings.interface?.fullscreenScrollbar ?? "auto",
			getTerminalRows: () => deps.terminal.rows ?? process.stdout.rows ?? 40,
			getFactsRevision: () => harnessFacts.currentRevision,
			getBottomRegionKey: () => {
				const ctx = contextActivityStore.current();
				const liveCtxTick = ctx !== null && ctx.completedAtMs === null ? animationStep(Date.now()) : 0;
				const dockFlag = dockTop(deps.tui) !== null ? 1 : 0;
				const badges = readPanelBadges();
				const branch = deps.workspaceFacts.getLiveWorkspaceSnapshot().branch ?? "";
				return `${scope.footer.isExpanded() ? 1 : 0}|${dockFlag}|${deps.getOverlayState?.() ?? "closed"}|${deps.getActivePanel?.() ?? "chat"}|${badges.agentsRunning}:${badges.agentsNeedsInput}:${badges.tasksOpen}|${branch}|${deps.chat.isStreaming() ? 1 : 0}|${liveCtxTick}`;
			},
			onHeaderRows: (rows) => {
				if (setDockHeaderRows(deps.tui, rows)) requestRender();
			},
			onTranscript: (view) => {
				scope.transcriptView = view;
			},
			// After the frame that asked: a forced request resets the renderer's baseline, which the frame still reads.
			requestFullRedraw: () => queueMicrotask(() => deps.tui.requestRender(true)),
		},
	);
	deps.mount?.(root, editor);
	return {
		chatRenderer,
		dispatchBoard,
		io,
		root,
	};
}
