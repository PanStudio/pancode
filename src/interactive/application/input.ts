// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The interactive application's input stage: the exit guard and its settle wait, the undelivered queue
 * the exit screen names, and the input runtime with its notices, shutdown order and input listener.
 */

import type { PancodeSettings } from "../../core/config.js";
import { GLYPH } from "../../core/glyphs.js";
import { flushHarnessProfile } from "../../core/harness-profile.js";
import { getTerminationCoordinator } from "../../core/termination.js";
import type { ThinkingLevel } from "../../domains/providers/index.js";
import { TuiAltScreen } from "../../engine/tui.js";
import { autonomyRank } from "../../lib/autonomy/autonomy.js";
import type { VoiceSlashAction } from "../../session-control/slash-command-types.js";
import { toggleContextBoard } from "../context-board.js";
import { renderExitSummary, renderExitWithoutConversation } from "../exit-summary.js";
import type { InteractiveDeps } from "../interactive-deps.js";
import { explainProtectedExit } from "../interactive-exit-explanation.js";
import { createInteractiveInputRuntime } from "../interactive-input-runtime.js";
import { dispatchInteractiveAction } from "../interactive-key-actions.js";
import { resolveAvailableThinkingLevels } from "../interactive-slash-runtime.js";
import type { RailFocusOwner } from "../keyboard-owner.js";
import { releaseRegularDock } from "../layout.js";
import { suspendProcessUntilContinued } from "../process-suspend.js";
import { REPORT_OFFER_NOTICE_KEY } from "./overlays.js";
import type { ApplicationScope } from "./scope.js";

function availableInteractiveThinkingLevels(deps: InteractiveDeps): ReadonlyArray<ThinkingLevel> {
	const settings = deps.getSettings?.();
	return settings ? resolveAvailableThinkingLevels(deps.providers, settings) : ["off"];
}

type DictationModule = typeof import("../dictation.js");
type VoiceEdge = "press" | "release" | "stop";

/** Shared lazy controller for keyboard dictation and `/voice` so an unused microphone costs nothing at boot. */
function createVoiceController(scope: ApplicationScope) {
	const { tui } = scope;
	const { keybindings, footer, notify, editor } = scope.appPresentation;
	let loading: Promise<{ mod: DictationModule; instance: import("../dictation.js").Dictation }> | null = null;
	let ready: { mod: DictationModule; instance: import("../dictation.js").Dictation } | null = null;
	let pending: Array<readonly [VoiceEdge, number]> = [];
	let disposed = false;
	let menuOpen = false;

	const keyLabel = (): string => keybindings.actionLabel("pancode.dictation.toggle");
	const keyDisabled = (): boolean => keybindings.isDisabled("pancode.dictation.toggle");
	const isComposerBlocked = (): boolean =>
		scope.overlayLifecycle.getState() !== "closed" || (tui instanceof TuiAltScreen && tui.isSearchFocused);
	const hasPendingStart = (): boolean => {
		let active = false;
		for (const [edge] of pending) active = edge === "press" ? true : edge === "stop" ? false : active;
		return active;
	};
	const isActive = (): boolean => (ready !== null ? ready.instance.phase() !== "idle" : hasPendingStart());

	const forward = (instance: import("../dictation.js").Dictation, edge: VoiceEdge, at: number): void => {
		if (edge === "press") instance.press(at);
		else if (edge === "release") instance.release(at);
		else instance.stop();
	};

	const ensureLoaded = (): Promise<{ mod: DictationModule; instance: import("../dictation.js").Dictation }> => {
		if (loading !== null) return loading;
		const promise = import("../dictation.js").then((mod) => {
			const instance = mod.createDictation({
				keyLabel,
				status: (text) => {
					scope.dictationStatus = text;
					footer.refresh();
					tui.requestRender();
				},
				notify: (level, text) => notify(level, text, "dictation"),
				confirm: async (question) => {
					const result = await scope.overlayLifecycle.openTransientAskUserOverlayState([
						{
							header: "Dictation",
							question,
							fixedChoices: true,
							options: [{ label: "Install" }, { label: "Not now" }],
						},
					]);
					return result.cancelled !== true && result.answers[0]?.options?.[0] === "Install";
				},
				insert: (text) => {
					const draft = editor.getText();
					editor.insertTextAtCursor(draft.length > 0 && !/\s$/u.test(draft) ? ` ${text}` : text);
					tui.requestRender();
				},
			});
			if (disposed) {
				instance.dispose();
				return { mod, instance };
			}
			const pair = { mod, instance };
			ready = pair;
			const queued = pending;
			pending = [];
			for (const [edge, at] of queued) forward(instance, edge, at);
			return pair;
		});
		loading = promise;
		promise.catch((error: unknown) => {
			if (loading === promise) loading = null;
			pending = [];
			if (disposed) return;
			notify(
				"warning",
				`Dictation could not load: ${error instanceof Error ? error.message : String(error)}`,
				"dictation",
			);
		});
		return promise;
	};

	const enqueue = (edge: VoiceEdge): void => {
		const at = performance.now();
		if (ready !== null) {
			forward(ready.instance, edge, at);
			return;
		}
		pending.push([edge, at]);
		void ensureLoaded();
	};

	const openMenu = async (mod: DictationModule, instance: import("../dictation.js").Dictation): Promise<void> => {
		if (menuOpen || disposed) return;
		menuOpen = true;
		try {
			const phase = instance.phase();
			const readiness = mod.inspectDictationReadiness();
			const keyText = keyDisabled()
				? "unbound (/voice settings to bind)"
				: `${keyLabel()} (tap on/off, hold 400ms+, Esc cancels)`;
			const recorderNote =
				typeof readiness.capture === "string" ? "recorder unavailable" : `recorder: ${readiness.capture.name}`;
			const engineNote = readiness.engineUnsupported
				? "engine unsupported"
				: readiness.engineInstalled
					? "engine installed"
					: "engine not installed";
			const modelNote = readiness.modelPresent ? "model cached" : "model not cached";
			const primary =
				phase === "idle"
					? [{ label: "Start dictation", description: "Listen and insert into the composer (never sends)" }]
					: phase === "listening"
						? [
								{ label: "Stop & insert", description: "Finish recording and insert transcript into the composer" },
								{ label: "Cancel dictation", description: "Abort recording without inserting text" },
							]
						: [{ label: "Cancel dictation", description: `Abort ${phase} without inserting text` }];
			const result = await scope.overlayLifecycle.openTransientAskUserOverlayState([
				{
					header: "Voice",
					question: `State: ${phase} ${GLYPH.sep} Key: ${keyText} ${GLYPH.sep} ${recorderNote}, ${engineNote}, ${modelNote} (untested)`,
					fixedChoices: true,
					operator_only: true,
					options: [
						...primary,
						{ label: "Status & platform check", description: "Show readiness, recorder, engine, model, and platform hints" },
						{ label: "Keybinding settings", description: "Open Keyboard settings (interface.keybindings)" },
					],
				},
			]);
			if (disposed || result.cancelled === true || result.unavailable === true) return;
			const picked = result.answers[0]?.options?.[0];
			if (picked === "Start dictation") command("start");
			else if (picked === "Stop & insert") command("stop");
			else if (picked === "Cancel dictation") command("cancel");
			else if (picked === "Status & platform check") command("status");
			else if (picked === "Keybinding settings") command("settings");
		} finally {
			menuOpen = false;
		}
	};

	const command = (action: VoiceSlashAction): void => {
		if (disposed) return;
		if (action === "settings") {
			scope.overlayLifecycle.openSettingsOverlayState("chat", "interface.keybindings");
			return;
		}
		if ((action === "stop" || action === "cancel") && !isActive()) {
			notify("info", "Voice dictation is not running.", "dictation");
			return;
		}
		void ensureLoaded().then(
			({ mod, instance }) => {
				if (disposed) return;
				if (action === "status") {
					notify(
						"info",
						mod.formatVoiceStatus(instance.phase(), mod.inspectDictationReadiness(), keyLabel(), keyDisabled()),
						"dictation",
					);
				} else if (action === "start") {
					if (isComposerBlocked()) {
						notify("info", "Close the active overlay before starting voice dictation.", "dictation");
					} else if (instance.phase() !== "idle") {
						notify("info", `Voice dictation is already ${instance.phase()}.`, "dictation");
					} else {
						instance.start();
					}
				} else if (action === "stop") {
					const phase = instance.phase();
					if (phase === "idle") notify("info", "Voice dictation is not running.", "dictation");
					else if (phase === "stopping") notify("info", "Voice dictation is already transcribing.", "dictation");
					else {
						instance.stop();
						if (phase === "preparing") notify("info", "Voice startup cancelled.", "dictation");
					}
				} else if (action === "cancel") {
					if (instance.cancel()) notify("info", "Voice dictation cancelled.", "dictation");
					else notify("info", "Voice dictation is not running.", "dictation");
				} else {
					void openMenu(mod, instance);
				}
			},
			() => undefined,
		);
	};

	return {
		isActive,
		press: (): boolean => {
			if (disposed) return false;
			if (isComposerBlocked()) {
				if (!isActive()) return false;
				enqueue("stop");
				return true;
			}
			enqueue("press");
			return true;
		},
		release: (): void => {
			if (disposed || (ready === null && loading === null)) return;
			enqueue("release");
		},
		cancel: (): boolean => {
			if (disposed || !isActive()) return false;
			if (ready !== null) return ready.instance.cancel();
			pending = [];
			return true;
		},
		command,
		dispose: (): void => {
			disposed = true;
			pending = [];
			ready?.instance.dispose();
			ready = null;
		},
	};
}

export function createAppInput(scope: ApplicationScope) {
	const { deps, tui, shell, lease, exitSummary, sessionFile, renderTrace } = scope;
	const { updateAbort, extensionKeys, operatorExtensions, devSession, workspaceSurfaces, ambientSurfaces } =
		scope.appExtensions;
	const {
		panelRouter,
		presentation,
		keybindings,
		footer,
		notifications,
		notify,
		editor,
		dispatchBoard,
		chatRenderer,
		settingActions,
		agentProgress,
		programStatus,
		terminalColors,
		terminalRefresh,
		loopJobs,
		attachController,
		stopLivePromptsCache,
		commandClipboard,
	} = scope.appPresentation;
	const { eventProjection, recordFeature, cancelSubmitExpansions } = scope.appProjection;
	const { steerReceipts, editorSubmit, interactiveTickers, suspendTerminalAsync } = scope.appEditor;
	const {
		cancelSelectedDispatch,
		steerSelectedDispatch,
		openInlineSteer,
		handleInlineSteerInput,
		cancelActiveRun,
		announceEmptyScopedSet,
		backgroundActiveDispatch,
	} = scope.appOverlays;
	const { userTasksInbox, detachedBatchWake, cycleOutputStyle, interactiveSubscriptions } = scope.appTurnSources;
	const exitBlocker = (): "editor" | "work" | "settling" | null => {
		if (editor.getText().length > 0) return "editor";
		const queue = deps.chat.queuedMessages();
		if (
			deps.chat.turnPreparation().phase !== "idle" ||
			deps.dispatch.snapshot().running.length > 0 ||
			editorSubmit.hasActiveEditorBash() ||
			operatorExtensions?.busy ||
			queue.steer.length + queue.followUp.length > 0
		)
			return "work";
		if (deps.chat.isStreaming()) return scope.agentRunEnded ? "settling" : "work";
		return null;
	};
	// A Ctrl+D in the settle tail exits once the turn settles instead of being
	// refused with nothing visible left. The bound keeps a stuck settle from
	// holding the exit; the guard runs again afterwards, so the wait never
	// exits past work that started meanwhile.
	let exitAwaitingSettle = false;
	const exitAfterSettle = (): void => {
		if (exitAwaitingSettle) return;
		exitAwaitingSettle = true;
		let bound: ReturnType<typeof setTimeout> | undefined;
		void Promise.race([
			deps.chat.whenSettled(),
			new Promise<void>((resolve) => {
				bound = setTimeout(resolve, 2_000);
				bound.unref?.();
			}),
		]).then(() => {
			clearTimeout(bound);
			exitAwaitingSettle = false;
			const blocker = exitBlocker();
			if (blocker === null) void scope.applicationController.shutdown();
			else if (blocker !== "editor") explainProtectedExit(deps, editorSubmit, operatorExtensions, notify);
		});
	};

	let queueAtDispose: readonly string[] | null = null;
	// What the operator typed, not its expansion; a peer's prompt is not theirs to resend.
	const undeliveredMessages = (): readonly string[] =>
		queueAtDispose ??
		deps.chat
			.queueEntries()
			.filter((entry) => entry.origin === undefined)
			.map((entry) => entry.display?.text ?? entry.text);
	// One rail or the thread header holds the keyboard at a time: focusing one gives the others' focus back first
	// (keys spec row F).
	const railAt = (side: "left" | "right"): RailFocusOwner | null =>
		side === "left" ? scope.sidebarRail : scope.contextBoard;
	const rails = (): RailFocusOwner[] =>
		[scope.sidebarRail, scope.contextBoard, scope.appPresentation.threadHeader].filter((rail) => rail !== null);
	const focusOwner = (target: RailFocusOwner | null): boolean => {
		if (!target?.canFocus()) return false;
		for (const rail of rails()) if (rail !== target) rail.blur();
		return target.focus();
	};
	const focusRail = (side: "left" | "right"): boolean => focusOwner(railAt(side));
	const suspendProcess = (): void => {
		if (process.platform === "win32") {
			notify("info", "Suspend is not supported on Windows.", "keyboard:suspend");
			return;
		}
		// Fullscreen leaves the alternate screen as it found the shell's: stopping
		// otherwise reprints the whole transcript, draft included, into the shell's
		// scrollback on every Ctrl+Z. Inline mode moves below its frame first.
		void suspendTerminalAsync(suspendProcessUntilContinued, tui instanceof TuiAltScreen).then(
			(suspended) => {
				if (!suspended) {
					notify("info", "Ctrl+Z needs PanCode started from an interactive shell with job control", "keyboard:suspend");
				}
			},
			(err: unknown) => {
				notify("error", `Could not suspend: ${err instanceof Error ? err.message : String(err)}`, "keyboard:suspend");
			},
		);
	};
	const voice = createVoiceController(scope);
	// An external SIGTSTP (kill -TSTP, a job-control stop) suspends as Ctrl+Z does, so the terminal leaves raw,
	// mouse and keyboard-protocol modes first and gets them back on fg. Pi listens only while the TUI owns the terminal.
	if (process.platform !== "win32") tui.setSuspendSignalHandler(suspendProcess);
	scope.applicationController = createInteractiveInputRuntime({
		tui,
		onFocusIn: () => {
			void scope.refreshLiveWorkspaceGit(true);
			if (scope.sidebarRail?.isExpanded()) void scope.sidebarRail.refresh();
		},
		...extensionKeys.inputHooks(() => workspaceSurfaces?.leaderTargets() ?? []),
		keyReleased: (data) => {
			if (keybindings.matches(data, "pancode.dictation.toggle")) voice.release();
		},
		hasQueuedMessages: () => {
			const queue = deps.chat.queuedMessages();
			return queue.steer.length + queue.followUp.length > 0;
		},
		explainProtectedExit: () => explainProtectedExit(deps, editorSubmit, operatorExtensions, notify, "Ctrl+C"),
		explainEscapeGuard: () =>
			notifications.add({
				level: "info",
				key: "keyboard:escape",
				text: editorSubmit.hasActiveEditorBash()
					? `Command still going ${GLYPH.sep} Esc again stops it`
					: `Run still going ${GLYPH.sep} Esc again cancels`,
				ttlMs: 2_500,
			}),
		explainSlashUnderApproval: (command) =>
			notify("info", `${command} runs after you answer the card.`, "permission:slash-steer"),
		hasActiveEditorBash: () => editorSubmit.hasActiveEditorBash(),
		noteDraftCleared: (undoKey) =>
			notifications.add({
				level: "info",
				key: "keyboard:draft-cleared",
				text: `Draft cleared ${GLYPH.sep} ${undoKey} brings it back`,
				ttlMs: 4_000,
			}),
		cancelSteerDraft: () => {
			const agent = editor.dropSteerTarget();
			if (agent === null) return false;
			notify(
				"info",
				`Steer to ${agent} not sent. ${editor.getText().length > 0 ? "Your text stays as a draft; Enter now sends it to PanCode." : ""}`.trim(),
				"steer:cancelled",
			);
			tui.requestRender();
			return true;
		},
		explainThinkingUnavailable: () => notify("info", "Thinking is not adjustable on this model", "keyboard:thinking"),
		explainSearchUnavailable: () =>
			notify("info", "PanCode transcript search requires fullscreen; use your terminal's Find", "keyboard:search"),
		keybindings,
		dispatchAction: dispatchInteractiveAction,
		actions: {
			suspendProcess,
			canExit: () => {
				const blocker = exitBlocker();
				if (blocker === "settling") exitAfterSettle();
				else if (blocker === "work") explainProtectedExit(deps, editorSubmit, operatorExtensions, notify);
				return blocker === null;
			},
			recordFeature,
			openQueueNavigator: () => scope.overlayLifecycle.openQueueNavigatorState(),
			cycleOutputStyle,
			toggleAutonomy: (review) => {
				const from = deps.getSettings?.()?.safety.autonomy;
				if (from === undefined || !settingActions.commitSetting) return;
				const to = from === "yolo" ? "default" : "yolo";
				const commit = (): void => {
					const settings = deps.getSettings?.();
					// A review answered after the level moved some other way changes nothing.
					if (!settings || settings.safety.autonomy !== from) return;
					const next = structuredClone(settings) as PancodeSettings;
					next.safety.autonomy = to;
					settingActions.commitSetting?.("safety.autonomy", next, "session", "keybinding");
					footer.refresh();
					tui.requestRender();
				};
				// Lowering is immediate; raising waits for the review's explicit confirmation (keyboard spec row Y).
				if (autonomyRank(to) < autonomyRank(from)) commit();
				else if (review) review({ from, to, commit });
				else notify("info", "Raising autonomy needs its review card, which is unavailable here", "keyboard:autonomy");
			},
			availableThinkingLevels: () => availableInteractiveThinkingLevels(deps),
			onCycleThinking: () => settingActions.onCycleThinking?.(),
			cycleScopedModelForward: () => {
				if (settingActions.onCycleScopedModelForward?.() === false) announceEmptyScopedSet();
			},
			cycleScopedModelBackward: () => {
				if (settingActions.onCycleScopedModelBackward?.() === false) announceEmptyScopedSet();
			},
			backgroundActiveDispatch,
			...(scope.sidebarRail
				? {
						toggleSidebar: (options) =>
							options?.focus === true ? focusRail("left") : (scope.sidebarRail?.toggle(options) ?? false),
						getSideRailWidth: () => scope.sidebarRail?.renderedWidth() ?? 0,
					}
				: {}),
			railFocus: {
				focused: () => rails().find((rail) => rail.isFocused()) ?? null,
				canFocus: (side) => railAt(side)?.canFocus() === true,
				focus: focusRail,
			},
			headerFocus: {
				canFocus: () => scope.appPresentation.threadHeader?.canFocus() === true,
				focus: () => focusOwner(scope.appPresentation.threadHeader),
			},
			toggleContextBoard: () => {
				const refusal = toggleContextBoard(scope.contextBoard);
				if (refusal) notify("info", refusal, "keyboard:context-board");
			},
			selectPanel: (panel) => panelRouter.toggle(panel),
			canSwitchPanel: () => panelRouter.canSwitch(),
			hasApprovalCommand: () => commandClipboard.latest() !== null,
			copyCommand: () => {
				void commandClipboard.copyLatest();
			},
			dictate: voice.press,
			isDictationActive: voice.isActive,
			cancelDictation: voice.cancel,
		},
		overlay: scope.overlayLifecycle,
		refreshFooter: () => footer.refresh(),
		onLeaderStateChange: (pending) => {
			scope.leaderArmed = pending;
		},
		onShutdownArmedChange: (armed, detail) => {
			const workers = armed ? deps.dispatch.snapshot().running.length : 0;
			scope.shutdownArmed = !armed
				? false
				: [
						// The draft stays while the window is open; quitting prints it and saves nothing.
						...(detail?.draftKept === true ? ["draft kept, printed on quit"] : []),
						// Quitting drains the fleet, which is not obvious from a composer with nothing in it.
						...(workers > 0 ? [`${workers} worker${workers === 1 ? "" : "s"} will stop`] : []),
						`Ctrl+C again to quit${detail ? ` (${detail.secondsLeft}s)` : ""}`,
					].join(` ${GLYPH.sep} `);
			// The footer caches its composed text, and arming only requested a frame.
			// Without a recompose the hint showed when some other refresh happened
			// to land and the expiry left it standing, so it was never tied to the
			// double-tap window it announces.
			footer.refresh();
		},
		dispatchBoard: {
			selectPrevious: () => {
				dispatchBoard.selectPrevious();
			},
			selectNext: () => {
				dispatchBoard.selectNext();
			},
			selectEdge: (edge) => dispatchBoard.selectEdge(edge),
			toggleDetail: () => dispatchBoard.toggleDetail(),
			scrollDetail: (direction) => dispatchBoard.scrollDetail(direction),
			// Without this the Esc router read every detail as closed, so the rail's `[Esc] hide` closed the whole board.
			detailExpanded: () => dispatchBoard.detailExpanded(),
			takeoverActive: () => dispatchBoard.takeoverActive(),
			openTakeover: () => {
				const opened = dispatchBoard.openTakeover();
				if (opened) scope.appEditor.interactiveTickers.syncDispatchFeedTicker();
				return opened;
			},
			closeTakeover: () => {
				dispatchBoard.closeTakeover();
				scope.appEditor.interactiveTickers.syncDispatchFeedTicker();
			},
			scrollTakeover: (action) => dispatchBoard.scrollTakeover(action),
			toggleTakeoverTask: () => dispatchBoard.toggleTakeoverTask(),
			cancelArmed: () => dispatchBoard.cancelArmed(),
			armCancel: (on) => dispatchBoard.armCancel(on),
			isInlineSteerOpen: () => dispatchBoard.isInlineSteerOpen(),
			markFailuresRead: () => dispatchBoard.markFailuresRead(),
		},
		steerSelectedDispatch,
		cancelSelectedDispatch,
		openInlineSteer,
		handleInlineSteerInput,
		// The same Esc and Ctrl+C that stop a local command stop an attachment read.
		cancelActiveEditorBash: () => editorSubmit.cancelActiveEditorBash() || cancelSubmitExpansions(),
		isStreaming: () =>
			deps.chat.isStreaming() ||
			deps.chat.turnPreparation().phase !== "idle" ||
			(operatorExtensions?.busy ?? false) ||
			(scope.upgradeFlow?.isRunning() ?? false),
		cancelActiveRun,
		editor,
		editorSubmit,
		requestRender: () => tui.requestRender(),
		// These are the operator's dismissals; dismissing the report offer is a no to its fingerprint.
		notifications: {
			...notifications,
			dismiss: (idOrKey) => {
				const offer = notifications.list().find((entry) => entry.key === REPORT_OFFER_NOTICE_KEY);
				if (offer !== undefined && (offer.id === idOrKey || offer.key === idOrKey)) scope.reportOffers?.decline();
				return notifications.dismiss(idOrKey);
			},
			dismissAll: () => {
				scope.updateMonitor?.dismiss();
				if (notifications.list().some((entry) => entry.key === REPORT_OFFER_NOTICE_KEY)) scope.reportOffers?.decline();
				notifications.dismissAll();
			},
		},
		shutdown: {
			stopTickers: () => {
				scope.appPresentation.closeJobNotices();
				presentation.stopTickers();
			},
			disposeInteractiveTickers: interactiveTickers.dispose,
			disposeBeforeStatus: presentation.disposeBeforeStatus,
			disposeProjectionPrimary: eventProjection.disposePrimary,
			disposeStatus: presentation.disposeStatus,
			disposeProjectionRemaining: eventProjection.disposeRemaining,
			disposeOverlay: scope.overlayLifecycle.dispose,
			stopAgentProgress: agentProgress.stop,
			disposeChat: () => {
				// Disposing empties the queues, and the exit screen still has to name what was in them.
				queueAtDispose = undeliveredMessages();
				deps.chat.dispose();
			},
			disposeSubscriptions: () => {
				clearTimeout(scope.updateTimer);
				updateAbort.abort();
				clearTimeout(scope.operatorTimer);
				for (const unsubscribe of scope.operatorSubscriptions) unsubscribe();
				void ambientSurfaces?.dispose();
				devSession?.dispose();
				void operatorExtensions?.dispose();
				loopJobs?.dispose();
				stopLivePromptsCache();
				programStatus.dispose();
				terminalColors.dispose();
				terminalRefresh.dispose();
				userTasksInbox?.dispose();
				attachController.dispose();
				voice.dispose();
				detachedBatchWake.dispose();
				interactiveSubscriptions.dispose();
				exitSummary.dispose();
				steerReceipts.dispose();
				flushHarnessProfile();
			},
		},
		beforeStopUi: (() => {
			let settlement: Promise<void> | null = null;
			return () => {
				scope.appPresentation.closeJobNotices();
				settlement ??= chatRenderer
					.flushAndCommit("teardown")
					.finally(() => chatRenderer.dispose())
					.then(async () => {
						// The regular screen's last frame stays in scrollback above the exit summary.
						if (releaseRegularDock(presentation.root)) await shell.commitCurrentFrame(300);
					});
				return settlement;
			};
		})(),
		stopUi: () => {
			scope.removeDiagnosticSink();
			if (lease) void lease.close();
			else shell.stop();
		},
		cancelParkedCalls: (reason) => deps.toolRegistry?.cancelParkedCalls(reason),
		onCleanExit: (trigger) => {
			if (sessionFile && !getTerminationCoordinator().hasExitHandoff()) {
				sessionFile.record(trigger === "interrupt" ? "interrupted" : "quit", 0);
			}
			const ui = deps.getSettings?.().interface;
			const snapshot = exitSummary.snapshot();
			// A terminal may take a column back (a scrollbar) once the alternate screen closes, after the summary has
			// read the old width, so a fullscreen exit leaves the last column free (tui-verify 17).
			const exitColumns = Math.max(1, (process.stdout.columns ?? 80) - (tui.mode === "fullscreen" ? 1 : 0));
			const lines =
				snapshot === null
					? renderExitWithoutConversation(ui?.exitSummary ?? "on", process.stdout.isTTY === true)
					: renderExitSummary(
							snapshot,
							ui?.exitSummary ?? "on",
							exitColumns,
							process.stdout.isTTY === true,
							ui?.outputDetail ?? "standard",
							process.stdout.rows ?? 48,
						);
			if (lines.length === 0) return;
			const text = `${lines.join("\n")}\n`;
			process.stdout.write(text);
		},
		onShutdown: async () => {
			try {
				if (scope.dumpInputWedgeOnTerminate) process.off("SIGTERM", scope.dumpInputWedgeOnTerminate);
				scope.disposeSessionFileListeners();
				await operatorExtensions?.dispose();
				// Finish terminal release before the exit handoff can start another reader.
				if (lease) await lease.close();
				else await shell.settle();
				await deps.onShutdown();
			} finally {
				if (lease) await lease.close();
				else await shell.settle();
			}
		},
		registerInputListener: (listener) => {
			const handleInput: typeof listener = (data) => {
				if (scope.arcade?.isOpen()) {
					scope.arcade.handleInput(data);
					return { consume: true };
				}
				const overlayState = scope.overlayLifecycle.getState();
				try {
					return listener(data);
				} catch (error) {
					if (overlayState === "closed") throw error;
					scope.overlayLifecycle.closeOverlay();
					notify(
						"error",
						`Overlay closed after an input error: ${error instanceof Error ? error.message : String(error)}`,
						"overlay:input-error",
					);
					return { consume: true };
				}
			};
			if (lease) lease.registerApplicationInput(handleInput);
			else tui.setApplicationInputPolicy(handleInput);
		},
		onOperatorKey: () => {
			scope.lastOperatorInputAt = Date.now();
			scope.reportOffers?.poke();
			scope.overlayLifecycle.noteOperatorPresence();
		},
		...(lease
			? {
					signals: lease.applicationSignals,
					// The lease registered its exactly-once drain before hydration.
					registerTerminalTeardown: () => {},
				}
			: {}),
		...(renderTrace
			? {
					onInputIngress: (action, data) =>
						renderTrace.recordInputIngress(action, Buffer.byteLength(data, "utf8"), action !== "no-visual-change"),
				}
			: {}),
	});

	return {
		exitBlocker,
		exitAfterSettle,
		undeliveredMessages,
		voice: voice.command,
	};
}
