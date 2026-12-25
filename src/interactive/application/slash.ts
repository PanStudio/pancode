// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The interactive application's slash stage: the slash runtime, wired to the overlays, the editor submit
 * controller and the application controller that later stages build.
 */

import { readPancodeVersion } from "../../core/package-root.js";
import { renderUsdLimit, renderUsdSpend } from "../../core/telemetry/render.js";
import { extensionOwnerLabel } from "../../domains/extensions/owner-label.js";
import { OPERATOR_COMMAND_ENTRY } from "../../domains/session/entries.js";
import { describePricedSpend } from "../../domains/telemetry/index.js";
import { appendNotice } from "../command-output.js";
import { toggleContextBoard } from "../context-board.js";
import { dispatchCouncilThroughRegistry } from "../council-dispatch.js";
import { appendReloadReport, createInteractiveReload } from "../interactive-reload.js";
import { createInteractiveSlashRuntime } from "../interactive-slash-runtime.js";
import { ambientDrawingPlace, hasExtensionDrawing, opensOwnSurface } from "../surfaces/ambient.js";
import { markingHands } from "../user-tasks-inbox.js";
import { type ApplicationScope, operatorIdle } from "./scope.js";

export function createAppSlash(scope: ApplicationScope) {
	const { deps, tui, sessionTranscript, readStructuredEntries, renderTrace, liveEdge } = scope;
	const { updateAbort, armDeferredUpdate, operatorExtensions, devSession, ambientSurfaces } = scope.appExtensions;
	const {
		projectTrust,
		keybindings,
		chatPanel,
		footer,
		notify,
		dismissContextBootstrapNotices,
		editor,
		chatRenderer,
		io,
		settingActions,
		busNoticeSink,
		loopJobs,
		attachController,
	} = scope.appPresentation;
	const { toolRegistry, interopSurface, recordFeature, expandSubmitCancellable, openArcadeEgg, interactiveRestart } =
		scope.appProjection;
	const { beginStoppable } = scope.appProjection;
	const slashRuntime = createInteractiveSlashRuntime({
		recordFeature,
		beginStoppable,
		...(deps.telemetry.read ? { getTelemetry: () => deps.telemetry.read?.live() ?? null } : {}),
		frameClock: tui.frameClock,
		keyboardActions: {
			route: (id) =>
				keybindings.getKeys(id).length > 0 || keybindings.leaderTargets().some((target) => target.id === id)
					? keybindings.actionLabel(id)
					: null,
		},
		...(operatorExtensions ? { operatorExtensions } : {}),
		...(devSession ? { extensionDev: devSession.command } : {}),
		...(ambientSurfaces ? { showExtensionCard: (card) => ambientSurfaces.showCard(card) } : {}),
		showExtensionOutput: (invocation, output, id) => {
			const generation = operatorExtensions?.entries().find((entry) => entry.id === id)?.generation;
			const valid = () =>
				operatorExtensions
					?.entries()
					.some((entry) => entry.id === id && entry.state === "ready" && entry.generation === generation) ?? false;
			if (!valid()) {
				slashRuntime.context.notice(
					"warn",
					`/${invocation}: extension ${id} reloaded before its result arrived, so nothing was shown. Run it again.`,
				);
				return;
			}
			// An operator who typed the command is owed a visible answer. Surface events
			// and persistent entries draw the result, but a footer status or band can
			// change by nothing, or not at all, so the text still reaches the transcript
			// unless the result opened something of its own.
			if (output.text && !opensOwnSurface(output))
				slashRuntime.context.showReference?.({
					command: invocation,
					source: extensionOwnerLabel(id),
					kind: "result",
					text: output.text,
				});
			else if (!output.text && !hasExtensionDrawing(output))
				slashRuntime.context.notice("info", `/${invocation} ran and returned nothing to show.`);
			else if (!output.text && !opensOwnSurface(output))
				slashRuntime.context.notice("info", `/${invocation} ran; its result is in ${ambientDrawingPlace(output)}.`);
		},
		io,
		bus: deps.bus,
		dispatch: deps.dispatch,
		...(deps.getDecisionBoard ? { getDecisionBoard: deps.getDecisionBoard } : {}),
		...(deps.session ? { session: deps.session } : {}),
		providers: deps.providers,
		chat: deps.chat,
		chatPanel: {
			appendReplayBlock: (...args) => chatRenderer.mutate(() => chatPanel.appendReplayBlock(...args)),
			appendUser: (text, status, origin) => chatRenderer.mutate(() => chatPanel.appendUser(text, status, origin)),
			stagePendingUser: (text, note) => chatPanel.stagePendingUser(text, note),
		},
		beforeSemanticSubmit: () => chatRenderer.flush(),
		returnToLiveEdge: liveEdge,
		// A `/run` or `/delegate` echo is recorded like the run it starts, so a
		// resumed session states the command above its card. Best effort, and
		// never model context.
		recordOperatorCommand: (text) => {
			try {
				sessionTranscript.ensureSessionForLocalEntry();
				if (!deps.session?.current()) return;
				// With memory off, a session of commands alone must withhold its words from later prompts too.
				deps.beforeShellEntryRecorded?.();
				deps.session.appendEntry({
					kind: "custom",
					customType: OPERATOR_COMMAND_ENTRY,
					parentTurnId: deps.session.leafId() ?? null,
					data: { text },
				});
			} catch {
				// Best effort; the live echo already rendered.
			}
		},
		settleVisibleFrame: (reason) => chatRenderer.flushAndCommit(reason),
		...(deps.resources ? { resources: deps.resources } : {}),
		...(deps.mcpSubmit
			? {
					mcpPromptClaims: (token: string) =>
						deps.mcpSubmit?.promptCommands().some((row) => `${row.serverId}:${row.name}` === token) === true,
				}
			: {}),
		...(deps.extensions ? { extensions: deps.extensions } : {}),
		...(deps.reloadExtensions ? { reloadExtensions: deps.reloadExtensions } : {}),
		...(deps.reloadPlugins ? { reloadPlugins: deps.reloadPlugins } : {}),
		...(deps.mcpStatuses ? { mcpStatuses: deps.mcpStatuses } : {}),
		...(interopSurface ? { interop: interopSurface } : {}),
		...(deps.agents ? { agents: deps.agents } : {}),
		...(deps.share ? { share: deps.share } : {}),
		...(deps.userTasks
			? {
					userTasks: markingHands(deps.userTasks, (id, at, sid) =>
						scope.appTurnSources.userTasksInbox?.markHandled(id, at, sid),
					),
				}
			: {}),
		...(deps.getSettings ? { getSettings: deps.getSettings } : {}),
		...settingActions,
		...(deps.onCompact ? { onCompact: deps.onCompact } : {}),
		...(deps.onRecoverHandoff ? { onRecoverHandoff: deps.onRecoverHandoff } : {}),
		...(deps.onInit ? { onInit: deps.onInit } : {}),
		...(deps.onContextClear ? { onContextClear: deps.onContextClear } : {}),
		...(deps.onContextRefresh ? { onContextRefresh: deps.onContextRefresh } : {}),
		...(deps.runContextWikiCommand ? { runContextWikiCommand: deps.runContextWikiCommand } : {}),
		stateDir: deps.stateDir,
		shutdown: () => scope.applicationController.shutdown(),
		reloadClasses: createInteractiveReload(
			deps.reloadClasses,
			operatorExtensions,
			(level, text) => slashRuntime.notice(level, text),
			(report) => appendReloadReport(report, busNoticeSink),
			() => scope.overlayLifecycle.openExtensionsOverlayState(),
			() => projectTrust.reloaded(),
		),
		restart: interactiveRestart.restart,
		// Without a handoff the move would fork and quit without relaunching, so /cwd is not offered (#31).
		...(deps.armRestartHandoff ? { moveFolder: interactiveRestart.move } : {}),
		openProjectTrust: () => projectTrust.open(),
		startUpgrade: () => {
			// Keep package-manager and lifecycle code out of boot. The footer does
			// no more than point at /upgrade; this graph loads only after the operator
			// explicitly asks to review it.
			void import("../interactive-upgrade.js")
				.then(({ createInteractiveUpgradeFlow }) => {
					scope.upgradeFlow ??= createInteractiveUpgradeFlow({
						runningVersion: readPancodeVersion(),
						openAskUser: (questions, options) => scope.overlayLifecycle.openTransientAskUserOverlayState(questions, options),
						notify,
						record: (level, text) => appendNotice(level, text, busNoticeSink),
						isIdle: () => operatorIdle(scope, { background: true }),
						dismissUpdateHint: () => scope.updateMonitor?.dismiss(),
						shutdown: () => {
							void scope.applicationController.shutdown();
						},
						signal: updateAbort.signal,
						cwd: process.cwd(),
						armDeferredUpdate,
					});
					scope.upgradeFlow.start();
				})
				.catch((error) =>
					notify(
						"error",
						`Upgrade controls could not be loaded: ${error instanceof Error ? error.message : String(error)}`,
						"lifecycle:upgrade-load-failed",
					),
				);
		},
		requestRender: () => tui.requestRender(),
		refreshFooter: () => footer.refresh(),
		dismissContextBootstrapNotices,
		readStructuredEntries,
		expandSubmit: expandSubmitCancellable,
		...(renderTrace ? { onSubmitPhase: (seq, phase) => renderTrace.recordSubmitPhase(seq, phase) } : {}),
		openAskUser: (questions, options) => scope.overlayLifecycle.openAskUserOverlayState(questions, options),
		openTransientAskUser: (questions, options) =>
			scope.overlayLifecycle.openTransientAskUserOverlayState(questions, options),
		arcadeEgg: openArcadeEgg,
		openSkillsHub: (request) => scope.overlayLifecycle.openSkillsHubState(request),
		openUsage: (tab) => {
			if (tab === "session") {
				const view = deps.telemetry.read?.live() ?? null;
				const spend = deps.telemetry.sessionSpend();
				const ceilingUsd = deps.getSettings?.().safety.limits.sessionCostUsd ?? 0;
				const headline = renderUsdSpend(spend.usd, { estimated: spend.estimated, unpriced: spend.unpriced });
				const ceiling = ceilingUsd > 0 ? `${renderUsdLimit(ceilingUsd)} ceiling` : "no ceiling";
				let detail: string;
				if (!view?.pricedSpendRows) {
					detail = "Spend detail unavailable.";
				} else {
					const rows = describePricedSpend(view);
					detail = rows.length === 0 ? "No priced calls recorded." : rows.map((line) => `  ${line}`).join("\n");
				}
				appendNotice(
					"info",
					`[usage] Session priced spend: ${headline} of ${ceiling} (safety.limits.sessionCostUsd).\n${detail}`,
					busNoticeSink,
					"budget",
				);
			}
			scope.overlayLifecycle.openUsageOverlayState(tab);
		},
		openSideQuestion: (question) => scope.overlayLifecycle.openSideQuestionOverlayState(question),
		openDraft: (request, count) => scope.overlayLifecycle.openDraftOverlayState(request, count),
		openPromptPreview: (text) => scope.overlayLifecycle.openPromptPreviewOverlayState(text),
		openPromptTemplate: (preset) => scope.overlayLifecycle.openPromptTemplateOverlayState(preset),
		startHandoff: (goal) => scope.overlayLifecycle.startHandoffState(goal),
		openReport: (request) => scope.overlayLifecycle.openReportState(request),
		showReportStatus: () => scope.overlayLifecycle.showReportStatusState(),
		forgetReport: (id) => scope.overlayLifecycle.forgetReportState(id),
		startFleetRun: (name, vars, options) => scope.overlayLifecycle.startFleetRunState(name, vars, options),
		openFleetRuns: () => scope.overlayLifecycle.toggleDispatchBoardOverlay(),
		openCollectives: () => scope.overlayLifecycle.openCollectivesOverlayState(),
		openContests: (form, play) => scope.overlayLifecycle.openContestsOverlayState(form, play),
		...(toolRegistry
			? {
					runCouncilDispatch: (args, turnConstraints, signal) =>
						dispatchCouncilThroughRegistry(toolRegistry, args, turnConstraints, signal),
				}
			: {}),
		openContextView: () => scope.overlayLifecycle.openContextViewOverlayState(),
		toggleContextBoard: () => toggleContextBoard(scope.contextBoard),
		openTasks: () => scope.overlayLifecycle.openTasksOverlayState(),
		openDecisions: () => scope.overlayLifecycle.openDecisionsOverlayState(),
		openMemory: () => scope.overlayLifecycle.openMemoryOverlayState(),
		...(deps.seedTaskMemory ? { seedTaskMemory: deps.seedTaskMemory } : {}),
		openBoard: (action) => {
			const panelRouter = scope.appPresentation.panelRouter;
			const boardWasOpen = scope.overlayLifecycle.getState() === "board";
			if (action === "hide" || action === "close") {
				if (boardWasOpen) {
					if (scope.overlayLifecycle.getState() === "board") panelRouter.select("chat");
					return { status: "closed" };
				}
				return { status: "not-open" };
			}
			if (action === "toggle") {
				if (boardWasOpen) {
					if (scope.overlayLifecycle.getState() === "board") panelRouter.select("chat");
					return { status: "closed" };
				}
				if (!panelRouter.canSwitch()) return { status: "busy" };
				if (scope.overlayLifecycle.getState() !== "closed") scope.overlayLifecycle.closeOverlay();
				return scope.overlayLifecycle.openBoardOverlayState();
			}
			if (!panelRouter.canSwitch()) return { status: "busy" };
			if (scope.overlayLifecycle.getState() !== "closed" && scope.overlayLifecycle.getState() !== "board") {
				scope.overlayLifecycle.closeOverlay();
			}
			return scope.overlayLifecycle.openBoardOverlayState(action.view);
		},
		openView: (filter) => {
			scope.appPresentation.panelRouter.noteViewOpened(filter);
			scope.overlayLifecycle.openViewOverlayState(filter);
		},
		attach: attachController,
		voice: (action) => scope.appInput.voice(action),
		openWeb: scope.appPresentation.openWeb,
		...(loopJobs ? { jobs: loopJobs.jobs } : {}),
		openModel: () => scope.overlayLifecycle.openModelOverlayState(),
		openRoutes: () => scope.overlayLifecycle.openRoutesOverlayState(),
		applyModelSession: (ref) => scope.overlayLifecycle.applyModelSessionState(ref),
		openSettings: (area) => {
			if (!area) return scope.overlayLifecycle.openSettingsOverlayState();
			scope.overlayLifecycle.openSettingsOverlayState(area);
		},
		openResume: (target) => scope.overlayLifecycle.openResumeOverlayState(target),
		startNewSession: () => void scope.startNewSession(),
		openTree: () => scope.overlayLifecycle.openTreeOverlayState(),
		openRewind: () => scope.overlayLifecycle.openRewindOverlayState(),
		openMessagePicker: (name) => scope.overlayLifecycle.openMessagePickerOverlayState(name),
		openHelp: (query) => scope.overlayLifecycle.openHelpOverlayState(query),
		openTour: () => scope.overlayLifecycle.openTourOverlayState(),
		openWhatsNew: () => scope.overlayLifecycle.openWhatsNewOverlayState(),
		openExtensions: () => scope.overlayLifecycle.openExtensionsOverlayState(),
		openInterop: () => scope.overlayLifecycle.openInteropOverlayState(),
		openContextReset: () => scope.overlayLifecycle.openContextResetOverlayState(),
		openThinkingLevel: (choices, current, onPick) =>
			scope.overlayLifecycle.openThinkingLevelOverlayState(choices, current, onPick),
		setEditorText: (text) => editor.setText(text),
		restoreRefusedDraft: (text) => {
			if (editor.getText().trim().length !== 0) return false;
			editor.setLiteralText(text);
			return true;
		},
		// What the operator can share is what the operator can see: the panel's
		// blocks, live or replayed, rather than the reducer's routing table.
		listWorkerRuns: () => chatPanel.workerStates(),
	});
	return slashRuntime;
}
