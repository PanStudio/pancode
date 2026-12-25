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
import { isKeyRelease, type KeyId, TuiAltScreen } from "../../engine/tui.js";
import { autonomyRank } from "../../lib/autonomy/autonomy.js";
import { isManagedRemoteTabSession } from "../../lib/herdr/remote-tab-host.js";
import { isPantermControlAvailable } from "../../lib/panterm/control.js";
import { directPantermWorkspacePaneId } from "../../lib/panterm/workspace-recovery.js";
import type { VoiceSlashAction } from "../../session-control/slash-command-types.js";
import type { ApplicationInputResult } from "../application-controller.js";
import { toggleContextBoard } from "../context-board.js";
import { dockTop } from "../dock.js";
import { renderExitSummary, renderExitWithoutConversation } from "../exit-summary.js";
import type { FooterChoice } from "../footer/status-line.js";
import type { VoiceChromeState } from "../footer/widgets.js";
import type { InteractiveDeps } from "../interactive-deps.js";
import { explainProtectedExit } from "../interactive-exit-explanation.js";
import { createInteractiveInputRuntime, type InteractiveInputRuntimeDeps } from "../interactive-input-runtime.js";
import { dispatchInteractiveAction } from "../interactive-key-actions.js";
import { resolveAvailableThinkingLevels } from "../interactive-slash-runtime.js";
import { actionKeyLabel } from "../keybinding-manager.js";
import type { RailFocusOwner } from "../keyboard-owner.js";
import { releaseRegularDock } from "../layout.js";
import { createPantermShellShortcut } from "../panterm-shell.js";
import { suspendProcessUntilContinued } from "../process-suspend.js";
import { isPointerPress } from "../terminal-reports.js";
import { REPORT_OFFER_NOTICE_KEY } from "./overlays.js";
import type { ApplicationScope } from "./scope.js";

function availableInteractiveThinkingLevels(deps: InteractiveDeps): ReadonlyArray<ThinkingLevel> {
	const settings = deps.getSettings?.();
	return settings ? resolveAvailableThinkingLevels(deps.providers, settings) : ["off"];
}

type DictationModule = typeof import("../dictation.js");
type VoiceModelsModule = typeof import("../voice-models.js");
type VoicePhoneModule = typeof import("../voice-phone.js");
type VoiceWordsModule = typeof import("../voice-words.js");
type PendingCaptureOp =
	| { readonly kind: "press"; readonly at: number }
	| { readonly kind: "release"; readonly at: number }
	| { readonly kind: "start" };

/** Match the configured trigger release even when a modifier (e.g. Ctrl) lifted before its base key (CSI 32;1:3u). */
function matchesTriggerRelease(
	data: string,
	keys: ReadonlyArray<KeyId>,
	matchesKeyFn: (input: string, keyId: KeyId) => boolean,
): boolean {
	for (const key of keys) {
		if (matchesKeyFn(data, key)) return true;
		const trailingPlus = key.endsWith("++");
		const parts = trailingPlus ? key.slice(0, -2).split("+") : key.split("+");
		if (!trailingPlus && parts.length < 2) continue;
		const base = (trailingPlus ? "+" : parts[parts.length - 1]) as KeyId;
		const mods = trailingPlus ? parts : parts.slice(0, -1);
		if (matchesKeyFn(data, base)) return true;
		for (const mod of mods) {
			if (matchesKeyFn(data, `${mod}+${base}` as KeyId)) return true;
		}
	}
	return false;
}

/** Shared lazy controller for keyboard dictation and `/voice` so an unused microphone costs nothing at boot. */
function createVoiceController(scope: ApplicationScope) {
	const { tui, terminal } = scope;
	const { keybindings, footer, notify, editor } = scope.appPresentation;
	let loading: Promise<{ mod: DictationModule; instance: import("../dictation.js").Dictation }> | null = null;
	let ready: { mod: DictationModule; instance: import("../dictation.js").Dictation } | null = null;
	let phoneAbort: AbortController | null = null;
	let pending: PendingCaptureOp[] = [];
	let pendingPanel: "menu" | "status" | null = null;
	let disposed = false;
	let panelOpen = false;
	let modelsOpen = false;
	let lastChromeKey = "";

	const lazyModule = <T>(load: () => Promise<T>): (() => Promise<T>) => {
		let cached: T | null = null;
		let inflight: Promise<T> | null = null;
		return () => {
			if (cached !== null) return Promise.resolve(cached);
			if (inflight !== null) return inflight;
			const promise = load().then((mod) => {
				cached = mod;
				return mod;
			});
			inflight = promise;
			promise.catch(() => {
				if (inflight === promise) inflight = null;
			});
			return promise;
		};
	};

	const keyLabel = (): string => keybindings.actionLabel("pancode.dictation.toggle");
	const keyDisabled = (): boolean => keybindings.isDisabled("pancode.dictation.toggle");
	const stopLabel = (): string => (keyDisabled() ? "/voice stop" : keyLabel());
	const isComposerBlocked = (): boolean =>
		scope.overlayLifecycle.getState() !== "closed" || (tui instanceof TuiAltScreen && tui.isSearchFocused);
	const hasPendingCapture = (): boolean => pending.some((op) => op.kind === "press" || op.kind === "start");
	const isActive = (): boolean => (ready !== null ? ready.instance.phase() !== "idle" : hasPendingCapture());
	const isModelSwitchBlocked = (): boolean => (ready !== null ? ready.instance.isBusy() : hasPendingCapture());

	const publishChrome = (next: VoiceChromeState | null): void => {
		const nextKey = next === null ? "" : `${next.phase}|${next.detail ?? ""}|${next.stopLabel}`;
		if (nextKey === lastChromeKey) return;
		lastChromeKey = nextKey;
		scope.voiceState = next;
		footer.refresh();
		tui.requestRender();
	};
	const clearVisuals = (): void => {
		const previewChanged = editor.setVoicePreview?.(null) ?? false;
		publishChrome(null);
		if (previewChanged) tui.requestRender();
	};
	const removeKeyReload = keybindings.onReload?.(() => {
		if (scope.voiceState !== null) publishChrome({ ...scope.voiceState, stopLabel: stopLabel() });
	});

	const loadModelsModule = lazyModule<VoiceModelsModule>(() => import("../voice-models.js"));
	const loadPhoneModule = lazyModule<VoicePhoneModule>(() => import("../voice-phone.js"));
	const loadWordsModule = lazyModule<VoiceWordsModule>(() => import("../voice-words.js"));

	const openModels = async (): Promise<void> => {
		if (panelOpen || disposed) return;
		if (isModelSwitchBlocked()) {
			notify("info", "Wait until voice dictation is idle before changing the speech model.", "dictation");
			return;
		}
		panelOpen = true;
		modelsOpen = true;
		try {
			const mod = await loadModelsModule();
			if (disposed) return;
			await mod.openVoiceModelsPicker({
				ask: (questions, options) => scope.overlayLifecycle.openTransientAskUserOverlayState(questions, options),
				notify: (level, text) => notify(level, text, "dictation"),
				isDisposed: () => disposed,
				isBusy: isModelSwitchBlocked,
				onSelectionChanged: () => {
					ready?.instance.invalidateModel();
				},
			});
		} catch (error) {
			if (!disposed)
				notify("warning", `Voice models failed: ${error instanceof Error ? error.message : String(error)}`, "dictation");
		} finally {
			modelsOpen = false;
			panelOpen = false;
		}
	};

	const openPhone = async (): Promise<void> => {
		if (panelOpen || disposed) return;
		panelOpen = true;
		const ac = new AbortController();
		phoneAbort = ac;
		try {
			const mod = await loadPhoneModule();
			if (disposed) return;
			await mod.openVoicePhonePanel({
				ask: (questions, options) => scope.overlayLifecycle.openTransientAskUserOverlayState(questions, options),
				notify: (level, text) => notify(level, text, "dictation"),
				isDisposed: () => disposed,
				signal: ac.signal,
				attach: scope.appPresentation.attachController,
				currentSessionId: () => scope.deps.session?.current()?.id ?? scope.deps.chat.getSessionId?.() ?? null,
			});
		} catch (error) {
			if (!disposed)
				notify("warning", `Voice phone failed: ${error instanceof Error ? error.message : String(error)}`, "dictation");
		} finally {
			if (phoneAbort === ac) phoneAbort = null;
			panelOpen = false;
		}
	};

	const openWords = async (): Promise<void> => {
		if (panelOpen || disposed) return;
		panelOpen = true;
		try {
			const mod = await loadWordsModule();
			if (disposed) return;
			await mod.openVoiceWordsEditor({
				ask: (questions, options) => scope.overlayLifecycle.openTransientAskUserOverlayState(questions, options),
				notify: (level, text) => notify(level, text, "dictation"),
				isDisposed: () => disposed,
			});
		} catch (error) {
			if (!disposed)
				notify("warning", `Voice words failed: ${error instanceof Error ? error.message : String(error)}`, "dictation");
		} finally {
			panelOpen = false;
		}
	};

	const openPanel = async (
		kind: "menu" | "status",
		mod: DictationModule,
		instance: import("../dictation.js").Dictation,
	): Promise<void> => {
		if (panelOpen || disposed) return;
		panelOpen = true;
		let followUp: VoiceSlashAction | null = null;
		try {
			const phase = instance.phase();
			const summary = mod.formatVoiceStatus(phase, keyLabel(), keyDisabled(), terminal.kittyProtocolActive);
			const primary =
				phase === "idle"
					? [{ label: "Start dictation", description: "Listen and insert into the composer (never sends)" }]
					: phase === "listening"
						? [
								{ label: "Stop & insert", description: "Finish recording and insert transcript into the composer" },
								{ label: "Cancel dictation", description: "Abort recording without inserting text" },
							]
						: [{ label: "Cancel dictation", description: `Abort ${phase} without inserting text` }];
			const closeOption = { label: "Close", description: "Dismiss without changing voice state" };
			const modelsOption = {
				label: "Models",
				description: "Choose the pinned Moonshine model or a local streaming GGUF verified by SHA-256",
			};
			const wordsOption = {
				label: "Words",
				description: "Inspect, add, change, or remove saved dictation words and phrase expansions",
			};
			const phoneOption = {
				label: "Phone (PanVoice)",
				description: "Inspect PanVoice phone status, redacted logs, opt-in setup/restart, or observer line",
			};
			const settingsOption = {
				label: "Keybinding settings",
				description: "Open Keyboard settings (interface.keybindings)",
			};
			const options =
				kind === "status"
					? [closeOption, ...primary, modelsOption, wordsOption, phoneOption, settingsOption]
					: [...primary, modelsOption, wordsOption, phoneOption, settingsOption, closeOption];
			const result = await scope.overlayLifecycle.openTransientAskUserOverlayState([
				{
					header: kind === "status" ? "Voice status" : "Voice",
					question: summary,
					fixedChoices: true,
					operator_only: true,
					options,
				},
			]);
			if (disposed) return;
			if (result.unavailable === true) {
				notify("info", "Close the active dialog before opening Voice.", "dictation");
				return;
			}
			if (result.cancelled === true) return;
			const picked = result.answers[0]?.options?.[0];
			if (picked === "Start dictation") followUp = "start";
			else if (picked === "Stop & insert") followUp = "stop";
			else if (picked === "Cancel dictation") followUp = "cancel";
			else if (picked === "Models") followUp = "models";
			else if (picked === "Words") followUp = "words";
			else if (picked === "Phone (PanVoice)") followUp = "phone";
			else if (picked === "Keybinding settings") followUp = "settings";
		} catch (error) {
			if (!disposed)
				notify("warning", `Voice panel failed: ${error instanceof Error ? error.message : String(error)}`, "dictation");
		} finally {
			panelOpen = false;
		}
		if (followUp !== null) command(followUp);
	};

	const ensureLoaded = (): void => {
		if (loading !== null) return;
		const promise = Promise.all([import("../dictation.js"), loadWordsModule()]).then(([mod, words]) => {
			const instance = mod.createDictation({
				onState: (state) => {
					if (disposed) return;
					const previewChanged =
						editor.setVoicePreview?.(state.phase === "listening" ? (state.preview ?? null) : null) ?? false;
					if (state.phase === "idle") {
						publishChrome(null);
					} else {
						publishChrome({
							phase: state.phase,
							...(state.detail !== undefined ? { detail: state.detail } : {}),
							stopLabel: stopLabel(),
						});
					}
					if (previewChanged) tui.requestRender();
				},
				notify: (level, text) => notify(level, text, "dictation"),
				confirm: async (question) => {
					const result = await scope.overlayLifecycle.openTransientAskUserOverlayState([
						{
							header: "Dictation",
							question,
							fixedChoices: true,
							operator_only: true,
							options: [{ label: "Install" }, { label: "Not now" }],
						},
					]);
					return result.cancelled !== true && result.answers[0]?.options?.[0] === "Install";
				},
				insert: (text) => {
					if (disposed) return;
					const applied = words.applySavedVoiceWords(text);
					if (applied.warning !== undefined) notify("warning", applied.warning, "dictation");
					if (typeof editor.insertDictatedText === "function") editor.insertDictatedText(applied.text);
					else editor.insertTextAtCursor(applied.text);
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
			const panel = pendingPanel;
			pending = [];
			pendingPanel = null;
			for (const op of queued) {
				if (op.kind === "press") {
					if (instance.phase() === "idle" && isComposerBlocked()) continue;
					instance.press(op.at);
				} else if (op.kind === "release") {
					instance.release(op.at);
				} else if (op.kind === "start") {
					if (isComposerBlocked()) notify("info", "Close the active overlay before starting voice dictation.", "dictation");
					else instance.start();
				}
			}
			if (panel !== null) void openPanel(panel, mod, instance);
			return pair;
		});
		loading = promise;
		promise.catch((error: unknown) => {
			if (loading === promise) loading = null;
			pending = [];
			pendingPanel = null;
			if (disposed) return;
			notify(
				"warning",
				`Dictation could not load: ${error instanceof Error ? error.message : String(error)}`,
				"dictation",
			);
		});
	};

	const command = (action: VoiceSlashAction): void => {
		if (disposed) return;
		if (action === "settings") {
			scope.overlayLifecycle.openSettingsOverlayState("chat", "interface.keybindings");
			return;
		}
		if (action === "models") {
			void openModels();
			return;
		}
		if (action === "words") {
			void openWords();
			return;
		}
		if (action === "phone") {
			void openPhone();
			return;
		}
		if (action === "start") {
			if (modelsOpen) {
				notify("info", "Finish choosing a voice model before starting voice dictation.", "dictation");
				return;
			}
			if (isComposerBlocked()) {
				notify("info", "Close the active overlay before starting voice dictation.", "dictation");
				return;
			}
			if (isActive()) {
				const phase = ready !== null ? ready.instance.phase() : "preparing";
				notify("info", `Voice dictation is already ${phase}.`, "dictation");
				return;
			}
			if (ready !== null) {
				ready.instance.start();
				return;
			}
			pending.push({ kind: "start" });
			ensureLoaded();
			return;
		}
		if (action === "stop") {
			if (!isActive()) {
				notify("info", "Voice dictation is not running.", "dictation");
				return;
			}
			if (ready === null) {
				pending = [];
				notify("info", "Voice startup cancelled.", "dictation");
				return;
			}
			const phase = ready.instance.phase();
			if (phase === "stopping") notify("info", "Voice dictation is already transcribing.", "dictation");
			else {
				ready.instance.stop();
				if (phase === "preparing") notify("info", "Voice startup cancelled.", "dictation");
			}
			return;
		}
		if (action === "cancel") {
			if (!isActive()) {
				notify("info", "Voice dictation is not running.", "dictation");
				return;
			}
			if (ready === null) {
				pending = [];
				notify("info", "Voice dictation cancelled.", "dictation");
				return;
			}
			if (ready.instance.cancel()) notify("info", "Voice dictation cancelled.", "dictation");
			return;
		}
		if (ready !== null) {
			void openPanel(action, ready.mod, ready.instance);
			return;
		}
		pendingPanel = action;
		ensureLoaded();
	};

	return {
		isActive,
		press: (): boolean => {
			if (disposed || modelsOpen) return false;
			if (isComposerBlocked()) {
				if (!isActive()) return false;
				if (ready !== null) ready.instance.stop();
				else pending = [];
				return true;
			}
			const at = performance.now();
			if (ready !== null) {
				ready.instance.press(at);
				return true;
			}
			if (hasPendingCapture()) {
				// Second press while the module is still loading toggles off without opening the mic late.
				pending = [];
				return true;
			}
			pending.push({ kind: "press", at });
			ensureLoaded();
			return true;
		},
		release: (data: string): void => {
			if (disposed || (ready === null && loading === null)) return;
			if (!matchesTriggerRelease(data, keybindings.getKeys("pancode.dictation.toggle"), keybindings.matchesKey)) return;
			const at = performance.now();
			if (ready !== null) {
				ready.instance.release(at);
				return;
			}
			if (hasPendingCapture()) pending.push({ kind: "release", at });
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
			phoneAbort?.abort();
			phoneAbort = null;
			removeKeyReload?.();
			pending = [];
			pendingPanel = null;
			ready?.instance.dispose();
			ready = null;
			clearVisuals();
		},
	};
}

function registerApplicationInputListener(
	scope: ApplicationScope,
	handlePantermShellInput: (data: string) => ApplicationInputResult,
	listener: (data: string) => ApplicationInputResult,
): void {
	const { tui, lease } = scope;
	const { notify } = scope.appPresentation;
	const handleInput = (data: string): ApplicationInputResult => {
		if (scope.arcade?.isOpen()) {
			scope.arcade.handleInput(data);
			return { consume: true };
		}
		const overlayState = scope.overlayLifecycle.getState();
		try {
			const result = listener(data);
			if (result !== undefined) return result;
			return handlePantermShellInput(data);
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
}

const SYNTHETIC_PANTERM_SHELL = "\x00pancode:panterm-shell";

function isLocalPantermShellAvailable(): boolean {
	return (
		process.stdout.isTTY === true &&
		!process.env.SSH_CONNECTION &&
		!process.env.SSH_TTY &&
		!process.env.SSH_CLIENT &&
		!isManagedRemoteTabSession(process.env) &&
		isPantermControlAvailable(process.env) &&
		directPantermWorkspacePaneId(process.env) !== null
	);
}

interface ChromeControls {
	readonly toggleLeaderMenu: () => void;
	readonly openQuickHelp: () => void;
	readonly closeNonCapturingDock: (markerId?: string) => boolean;
}

function wireFooterAndDockChrome(params: {
	readonly scope: ApplicationScope;
	readonly rails: () => RailFocusOwner[];
	readonly runToggleAutonomy: (review?: (raise: import("../keyboard-owner.js").AutonomyRaise) => void) => void;
	readonly openPantermShell: () => void;
	readonly openPanesManager: () => void;
	readonly getChromeControls: () => ChromeControls | null;
}): void {
	const { scope, rails, runToggleAutonomy, openPantermShell, openPanesManager, getChromeControls } = params;
	const { deps, tui } = scope;
	const { footer, notify, settingActions, panelRouter } = scope.appPresentation;
	const { cycleOutputStyle } = scope.appTurnSources;
	const openContextFromChip = (): void => {
		const refusal = toggleContextBoard(scope.contextBoard);
		if (!refusal) return;
		// Single fallback (#56): regular mode or < 81 main cols -> Expanded Footer Context board; < 44x20 -> /context.
		if (footer.focusOwner.canFocus()) {
			footer.openBoard("context", { focus: true });
			tui.requestRender();
			return;
		}
		scope.overlayLifecycle.openContextViewOverlayState();
	};
	footer.setFocusChangedHandler(() => {
		if (footer.focusOwner.isFocused()) {
			for (const rail of rails()) if (rail !== footer.focusOwner) rail.blur();
		}
		footer.refresh();
		tui.requestRender();
	});
	footer.setActionHandler((action) => {
		switch (action.kind) {
			case "dismiss-alert":
				scope.applicationController.dismissNotifications();
				break;
			case "autonomy":
				runToggleAutonomy((raise) => scope.overlayLifecycle.reviewAutonomyRaise(raise));
				break;
			case "workers":
				panelRouter.toggle("agents");
				break;
			case "context":
				openContextFromChip();
				break;
			case "thinking": {
				const available = availableInteractiveThinkingLevels(deps);
				if (!(available.length === 1 && available[0] === "off")) settingActions.onCycleThinking?.();
				else notify("info", "Thinking is not adjustable on this model", "keyboard:thinking");
				footer.refresh();
				tui.requestRender();
				break;
			}
			case "model":
				scope.overlayLifecycle.openModelOverlayState();
				break;
			case "toggle-deck":
				scope.overlayLifecycle.toggleFooterDashboardState();
				break;
			case "actions-menu":
				getChromeControls()?.toggleLeaderMenu();
				break;
			case "panel":
				panelRouter.toggle(action.panel);
				break;
			case "hub":
				scope.overlayLifecycle.openSkillsHubState();
				break;
			case "style":
				cycleOutputStyle();
				break;
			case "panes":
				openPanesManager();
				break;
			case "shell":
				openPantermShell();
				break;
			case "help":
				getChromeControls()?.openQuickHelp();
				break;
			case "deck-promote": {
				const board = footer.activeBoard();
				if (board === "details") scope.overlayLifecycle.openUsageOverlayState();
				else if (board === "fleet") panelRouter.toggle("agents");
				else if (board === "context") scope.overlayLifecycle.openContextViewOverlayState();
				else scope.overlayLifecycle.openDecisionsOverlayState();
				break;
			}
			case "open":
				panelRouter.toggle(action.choice.kind === "tasks" ? "tasks" : "agents");
				if (action.choice.kind === "worker") {
					scope.appPresentation.dispatchBoard.selectRun(action.choice.id, { expandDetail: true });
				}
				tui.requestRender();
				break;
			case "stop":
				stopRunningThing(scope, action.choice);
				break;
			case "deck-tab":
			case "deck-close":
				break;
		}
	});
}

function stopRunningThing(scope: ApplicationScope, { kind, id }: FooterChoice): void {
	const { deps } = scope;
	const failed = (error: unknown): void =>
		scope.appPresentation.notify(
			"error",
			`Could not stop the ${kind}: ${error instanceof Error ? error.message : String(error)}`,
			`footer:stop:${id}`,
		);
	try {
		if (kind === "worker") deps.dispatch.abort(id);
		else if (kind === "shell") deps.backgroundWork?.stop(id, "stopped by the operator");
		else {
			void deps.jobs
				?.invoke({ action: "cancel", job_id: id })
				.then((result) => result.kind === "error" && failed(result.message))
				.catch(failed);
		}
	} catch (error) {
		failed(error);
	}
}

function draftClearedNoticeText(): string {
	const resolvedUndo = actionKeyLabel("tui.editor.undo");
	return resolvedUndo ? `Draft cleared ${GLYPH.sep} ${resolvedUndo} brings it back` : "Draft cleared";
}

function createSuggestionActions(
	scope: ApplicationScope,
	rails: () => RailFocusOwner[],
): {
	dismissSuggestion: () => boolean;
	rotateSuggestion: () => boolean;
	unsubscribeSessions: () => void;
} {
	const { deps, tui } = scope;
	const { editor } = scope.appPresentation;
	const canActOnSuggestion = (): boolean => {
		const suggestions = scope.suggestionController;
		if (!suggestions) return false;
		if (scope.overlayLifecycle.getState() !== "closed") return false;
		if (rails().some((rail) => rail.isFocused())) return false;
		if (!editor.hasRenderedGhostSuggestion()) return false;
		return suggestions.getVisibleGhost() !== null;
	};
	const stops = (["session.reattached", "session.parked", "session.turn_switched"] as const)
		.map((channel) =>
			deps.bus?.subscribe?.(channel, () => {
				scope.suggestionController?.onSessionChange(deps.session?.current()?.id);
			}),
		)
		.filter((stop): stop is () => void => typeof stop === "function");
	return {
		dismissSuggestion: () => {
			if (!canActOnSuggestion()) return false;
			scope.suggestionController?.cancel();
			tui.requestRender();
			return true;
		},
		rotateSuggestion: () => {
			if (!canActOnSuggestion()) return false;
			const rotated = scope.suggestionController?.rotateNext() ?? null;
			if (rotated === null) return false;
			tui.requestRender();
			return true;
		},
		unsubscribeSessions: () => {
			for (const stop of stops) stop();
		},
	};
}

function writeCleanExitSummary(scope: ApplicationScope, trigger: string): void {
	const { deps, tui, exitSummary, sessionFile } = scope;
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
}

/** Terminals that paste on a right click even while the mouse is reported. */
const PASTES_ON_RIGHT_CLICK: ReadonlySet<string> = new Set(["vscode", "tabby"]);

function installOwnerPressListener(scope: ApplicationScope, rails: () => RailFocusOwner[]): () => void {
	const { tui } = scope;
	const { editor } = scope.appPresentation;
	// The press still goes on to where it landed; the owners judge once it has arrived whether it missed them (#44). A
	// press delivered earlier in the same stdin chunk is judged before the next sequence, so a key typed right after a
	// click reaches the composer, and the microtask judges the last one.
	let pressChecks: Array<() => void> = [];
	const settlePress = (): void => {
		for (const check of pressChecks.splice(0)) check();
	};
	const escSgrPrefix = `${String.fromCharCode(27)}[<`;
	const isRightPointerPress = (data: string): boolean => {
		if (!data.startsWith(escSgrPrefix)) return false;
		const match = /^(\d+);\d+;\d+M$/u.exec(data.slice(escSgrPrefix.length));
		return match !== null && (Number(match[1]) & 96) === 0 && (Number(match[1]) & 3) === 2;
	};
	return tui.addTerminalReportListener((data) => {
		settlePress();
		if (!isPointerPress(data)) return undefined;
		pressChecks = rails().flatMap((rail) => (rail.isFocused() && rail.watchPress ? [rail.watchPress()] : []));
		// Under mouse reporting the terminal leaves its own right-click paste to us, wherever the pointer stands.
		if (
			isRightPointerPress(data) &&
			dockTop(tui) === null &&
			!PASTES_ON_RIGHT_CLICK.has(process.env.TERM_PROGRAM ?? "")
		) {
			const { draftRevision } = editor;
			void import("../../engine/clipboard.js")
				.then(({ readFromSystemClipboard }) => readFromSystemClipboard())
				.then((text) => {
					if (!text || editor.draftRevision !== draftRevision) return;
					editor.insertTextAtCursor(text);
					tui.requestRender();
				})
				.catch(() => {
					// No clipboard tool here: the terminal's own paste key still works.
				});
		}
		if (pressChecks.length > 0) queueMicrotask(settlePress);
		return undefined;
	});
}

function dispatchBoardInputAdapter(scope: ApplicationScope): InteractiveInputRuntimeDeps["dispatchBoard"] {
	const { dispatchBoard } = scope.appPresentation;
	return {
		selectedRow: () => dispatchBoard.selectedRow(),
		selectedHiddenTab: () => dispatchBoard.selectedHiddenTab(),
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
		offersTab: () => dispatchBoard.offersTab(),
		openTab: () => dispatchBoard.openTab(),
		offersPopOut: () => dispatchBoard.offersPopOut(),
		popOut: () => dispatchBoard.popOut(),
	};
}

export function createAppInput(scope: ApplicationScope) {
	const { deps, tui, shell, lease, exitSummary, renderTrace } = scope;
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
	const { eventProjection, recordFeature, openOperatorWaits, cancelOperatorWaits } = scope.appProjection;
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
	const installing = (): string | null => scope.upgradeFlow?.installing() ?? null;
	const queuedCount = (): number => {
		const { steer, followUp } = deps.chat.queuedMessages();
		return steer.length + followUp.length;
	};
	const explainExit = (pressed?: string): void =>
		explainProtectedExit(deps, editorSubmit, operatorExtensions, notify, installing(), pressed);
	const exitBlocker = (): "editor" | "work" | "settling" | null => {
		if (editor.getText().length > 0) return "editor";
		if (
			deps.dispatch.snapshot().running.length > 0 ||
			editorSubmit.hasActiveEditorBash() ||
			operatorExtensions?.busy ||
			installing() !== null ||
			queuedCount() > 0
		)
			return "work";
		const { kind } = deps.chat.turnPhase();
		if (kind === "idle") return null;
		return kind === "settling" || (kind === "streaming" && scope.agentRunEnded) ? "settling" : "work";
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
			else if (blocker !== "editor") explainExit();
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
	// One rail or the Expanded Footer holds the keyboard at a time:
	// focusing one gives the others' focus back first (keys spec row F, #56).
	const rails = (): RailFocusOwner[] =>
		[scope.contextBoard, footer.focusOwner].filter((rail): rail is RailFocusOwner => rail !== null && rail !== undefined);
	const focusOwner = (target: RailFocusOwner | null): boolean => {
		if (!target?.canFocus()) return false;
		for (const rail of rails()) if (rail !== target) rail.blur();
		const focused = target.focus();
		return focused;
	};
	const focusRail = (_side: "right"): boolean => focusOwner(scope.contextBoard);
	const voice = createVoiceController(scope);
	const pantermShell = createPantermShellShortcut({
		canHandle: () =>
			scope.overlayLifecycle.getState() === "closed" && !(tui instanceof TuiAltScreen && tui.isSearchFocused),
		matchesKey: (data, keyId) => data === SYNTHETIC_PANTERM_SHELL || keybindings.matchesKey(data, keyId),
		getCwd: () => deps.session?.current()?.cwd ?? process.cwd(),
		notify,
	});
	const openPantermShell = (): void => {
		pantermShell.handleInput(SYNTHETIC_PANTERM_SHELL);
	};
	const openPanesManager = (): void => {
		scope.overlayLifecycle.openPanesManagerOverlayState({ onToggleShell: pantermShell.toggle });
	};
	let chromeControls: ChromeControls | null = null;
	const runToggleAutonomy = (review?: (raise: import("../keyboard-owner.js").AutonomyRaise) => void): void => {
		const from = deps.getSettings?.()?.safety.autonomy;
		if (from === undefined || !settingActions.commitSetting) return;
		const to = from === "yolo" ? "default" : "yolo";
		const commit = (): void => {
			const settings = deps.getSettings?.();
			if (!settings || settings.safety.autonomy !== from) return;
			const next = structuredClone(settings) as PancodeSettings;
			next.safety.autonomy = to;
			settingActions.commitSetting?.("safety.autonomy", next, "session", "keybinding");
			footer.refresh();
			tui.requestRender();
		};
		if (autonomyRank(to) < autonomyRank(from)) commit();
		else if (review) review({ from, to, commit });
		else notify("info", "Raising autonomy needs its review card, which is unavailable here", "keyboard:autonomy");
	};
	wireFooterAndDockChrome({
		scope,
		rails,
		runToggleAutonomy,
		openPantermShell,
		openPanesManager,
		getChromeControls: () => chromeControls,
	});
	// ApplicationInputTui consumes key releases before the application policy runs, so watch them on the pre-drop
	// report lane only while voice is active and return undefined to let the gate swallow them inertly.
	const removeVoiceReleaseListener = tui.addTerminalReportListener((data) => {
		if (isKeyRelease(data) && voice.isActive()) voice.release(data);
		return undefined;
	});
	const removeOwnerPressListener = installOwnerPressListener(scope, rails);
	const unsubscribeSessionVoice = deps.bus?.subscribe?.("session.reattached", () => {
		voice.cancel();
	});
	const suggestionActions = createSuggestionActions(scope, rails);
	const suspendProcess = (): void => {
		if (process.platform === "win32") {
			notify("info", "Suspend is not supported on Windows.", "keyboard:suspend");
			return;
		}
		voice.cancel();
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
	// An external SIGTSTP (kill -TSTP, a job-control stop) suspends as Ctrl+Z does, so the terminal leaves raw,
	// mouse and keyboard-protocol modes first and gets them back on fg. Pi listens only while the TUI owns the terminal.
	if (process.platform !== "win32") tui.setSuspendSignalHandler(suspendProcess);
	const hasStoppableCommand = () => editorSubmit.hasActiveEditorBash() || openOperatorWaits().length > 0;
	scope.applicationController = createInteractiveInputRuntime({
		tui,
		onFocusIn: () => {
			void scope.refreshLiveWorkspaceGit(true);
		},
		...extensionKeys.inputHooks(() => workspaceSurfaces?.leaderTargets() ?? []),
		// A held queue sends Ctrl+C to /quit, but no command runs during an install, and a hung one must still be left.
		hasQueuedMessages: () => installing() === null && queuedCount() > 0,
		explainProtectedExit: () => explainExit("Ctrl+C"),
		explainEscapeGuard: () =>
			notifications.add({
				level: "info",
				key: "keyboard:escape",
				text: hasStoppableCommand()
					? `Command still going ${GLYPH.sep} Esc again stops it`
					: `Run still going ${GLYPH.sep} Esc again cancels`,
				ttlMs: 2_500,
			}),
		explainSlashUnderApproval: (command) =>
			notify("info", `${command} runs after you answer the card.`, "permission:slash-steer"),
		hasStoppableCommand,
		noteDraftCleared: () =>
			notifications.add({ level: "info", key: "keyboard:draft-cleared", text: draftClearedNoticeText(), ttlMs: 4_000 }),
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
		dismissSuggestion: suggestionActions.dismissSuggestion,
		footerKey: footer.handleKey,
		closeFooter: () => {
			if (!footer.isExpanded()) return false;
			footer.setExpanded(false);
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
				else if (blocker === "work") explainExit();
				return blocker === null;
			},
			recordFeature,
			openQueueNavigator: () => scope.overlayLifecycle.openQueueNavigatorState(),
			openPanesManager,
			cycleOutputStyle,
			toggleAutonomy: runToggleAutonomy,
			availableThinkingLevels: () => availableInteractiveThinkingLevels(deps),
			onCycleThinking: () => settingActions.onCycleThinking?.(),
			cycleScopedModelForward: () => {
				if (settingActions.onCycleScopedModelForward?.() === false) announceEmptyScopedSet();
			},
			cycleScopedModelBackward: () => {
				if (settingActions.onCycleScopedModelBackward?.() === false) announceEmptyScopedSet();
			},
			backgroundActiveDispatch,
			railFocus: {
				focused: () => rails().find((rail) => rail.isFocused()) ?? null,
				canFocus: () => scope.contextBoard?.canFocus() === true,
				focus: focusRail,
			},
			headerFocus: {
				canFocus: () => scope.appPresentation.threadHeader !== null,
				focus: () => scope.appPresentation.threadHeader?.openCard() === true,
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
			rotateSuggestion: suggestionActions.rotateSuggestion,
			dictate: voice.press,
			isDictationActive: voice.isActive,
			cancelDictation: voice.cancel,
			isPantermShellAvailable: isLocalPantermShellAvailable,
			openPantermShell,
			closePantermShell: pantermShell.close,
			getFooterHeight: () => footer.renderedHeight(),
		},
		onChromeControlsReady: (controls) => {
			chromeControls = controls;
		},
		overlay: scope.overlayLifecycle,
		refreshFooter: () => footer.refresh(),
		onLeaderStateChange: (pending) => {
			scope.leaderArmed = pending;
		},
		onShutdownArmedChange: (armed, detail) => {
			const workers = armed ? deps.dispatch.snapshot().running.length : 0;
			const queued = armed ? queuedCount() : 0;
			scope.shutdownArmed = !armed
				? false
				: [
						// The draft stays while the window is open; quitting prints it and saves nothing.
						...(detail?.draftKept === true ? ["draft kept, printed on quit"] : []),
						// Quitting drains the fleet, which is not obvious from a composer with nothing in it.
						...(workers > 0 ? [`${workers} worker${workers === 1 ? "" : "s"} will stop`] : []),
						...(queued > 0 ? [`${queued} queued message${queued === 1 ? "" : "s"} will not be sent`] : []),
						...(installing() !== null ? ["the install stops halfway and can break this copy"] : []),
						`Ctrl+C again to quit${detail ? ` (${detail.secondsLeft}s)` : ""}`,
					].join(` ${GLYPH.sep} `);
			// The footer caches its composed text, and arming only requested a frame.
			// Without a recompose the hint showed when some other refresh happened
			// to land and the expiry left it standing, so it was never tied to the
			// double-tap window it announces.
			footer.refresh();
		},
		dispatchBoard: dispatchBoardInputAdapter(scope),
		steerSelectedDispatch,
		cancelSelectedDispatch,
		openInlineSteer,
		handleInlineSteerInput,
		// The same Esc and Ctrl+C that stop a local command stop an attachment read and a command waiting on its workers.
		cancelActiveEditorBash: () => editorSubmit.cancelActiveEditorBash() || cancelOperatorWaits(),
		// A settling turn has nothing left to stop, so Esc and Ctrl+C go back to the draft and the exit.
		isStreaming: () => !["idle", "settling"].includes(deps.chat.turnPhase().kind) || (operatorExtensions?.busy ?? false),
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
				removeVoiceReleaseListener();
				removeOwnerPressListener();
				unsubscribeSessionVoice?.();
				suggestionActions.unsubscribeSessions();
				scope.suggestionController?.dispose();
				voice.dispose();
				pantermShell.dispose();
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
		onCleanExit: (trigger) => writeCleanExitSummary(scope, trigger),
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
		registerInputListener: (listener) => registerApplicationInputListener(scope, pantermShell.handleInput, listener),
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
		cancelVoice: voice.cancel,
	};
}
