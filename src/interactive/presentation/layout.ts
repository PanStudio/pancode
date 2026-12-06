// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The presentation's layout stage: the Fleet Runs board, the chat renderer, command output, the pending rows and
 * the root layout, mounted with the editor.
 */

import type { Component } from "../../engine/tui.js";
import { dockTop } from "../dock.js";
import { processAutoPacingAllowed } from "../stream-pacing-policy.js";
import { animationStep } from "../theme/index.js";
import type { PresentationScope } from "./scope.js";

export function createPresentationLayout(
	scope: Pick<
		PresentationScope,
		| "deps"
		| "factories"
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
		() => dispatchBoardStore.rows(),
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
	const root = factories.buildLayout(
		{
			banner: deps.workspaceSurfaces ? deps.workspaceSurfaces.banner(banner) : banner,
			chat: chatPanel,
			...(deps.workspaceSurfaces ? { workspace: deps.workspaceSurfaces.board } : {}),
			pending,
			activity: scope.footer.activity,
			editor,
			footer: scope.footer.view,
		},
		{
			mode: settings.interface?.mode ?? "regular",
			fullscreenScrollbar: settings.interface?.fullscreenScrollbar ?? "auto",
			getTerminalRows: () => deps.terminal.rows ?? process.stdout.rows ?? 40,
			getFactsRevision: () => harnessFacts.currentRevision,
			getBottomRegionKey: () => {
				const ctx = contextActivityStore.current();
				const liveCtxTick = ctx !== null && ctx.completedAtMs === null ? animationStep(Date.now()) : 0;
				const dockFlag = dockTop(deps.tui) !== null ? 1 : 0;
				return `${scope.footer.isExpanded() ? 1 : 0}|${dockFlag}|${deps.getOverlayState?.() ?? "closed"}|${deps.chat.isStreaming() ? 1 : 0}|${liveCtxTick}`;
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
