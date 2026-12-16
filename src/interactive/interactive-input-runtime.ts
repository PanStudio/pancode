// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { getTerminationCoordinator } from "../core/termination.js";
import type { PancodeKeybinding } from "../domains/config/keybindings.js";
import { PANCODE_APP_KEYBINDING_IDS } from "../domains/config/keybindings.js";
import type { ApplicationInputTui, Keybinding, KeyId } from "../engine/tui.js";
import {
	ApplicationInputTuiAltScreen,
	decodePrintableKey,
	isKeyRelease,
	isKeyRepeat,
	matchesKey,
	TuiAltScreen,
} from "../engine/tui.js";
import { parseSlashCommand } from "../session-control/slash-commands.js";
import type {
	ApplicationClock,
	ApplicationController,
	ApplicationInputResult,
	ApplicationIntervalCoordinator,
	ApplicationIntervalHandle,
	ApplicationSignalCoordinator,
} from "./application-controller.js";
import { createApplicationController, PANEL_ACTION_ORDER, SURFACE_ACTION_ORDER } from "./application-controller.js";
import type { DispatchTakeoverScroll } from "./dispatch-feed-stream.js";
import { unguardPastedEditorOperator } from "./editor-bash.js";
import { backOutOneLayer } from "./escape-layers.js";
import type { KeyBindingDeps } from "./interactive-key-actions.js";
import { formatKeyLabel } from "./keybinding-manager.js";
import { type AutonomyRaise, focusedComponent, keyboardOwner, type RailFocusOwner } from "./keyboard-owner.js";
import { scrollTranscriptPage } from "./layout.js";
import type { LeaderTarget } from "./leader-key.js";
import { createLeaderKeyController } from "./leader-key.js";
import { createLeaderMenu, leaderMenuRows } from "./leader-menu.js";
import { motionClockFor } from "./motion.js";
import type { OverlayLifecycleController, OverlayState } from "./overlay-lifecycle.js";
import { routeOverlayKey } from "./overlay-lifecycle.js";
import type { PanelId } from "./panel-router.js";
import { PERMISSION_COPY_ACTION, permissionEscapeLayers } from "./permission-hint.js";
import { createQuickHelp } from "./quick-help.js";
import type { RenderInputAction } from "./render-trace.js";
import { terminalFocusState, terminalReportKind } from "./terminal-reports.js";

type InteractiveInputKeyActionDeps = Omit<KeyBindingDeps, "canExit"> & {
	canExit: () => boolean;
};

export interface InteractiveInputRuntimeDeps {
	tui?: ApplicationInputTui;
	/** Called when the terminal reports focus-in (`ESC [ I`), so live workspace facts can refresh on return. */
	onFocusIn?: () => void;
	hasQueuedMessages?: () => boolean;
	explainProtectedExit?: () => void;
	explainEscapeGuard?: () => void;
	/** A slash command typed under an open approval card waits until the card is answered. */
	explainSlashUnderApproval?: (command: string) => void;
	cancelSteerDraft?: () => boolean;
	/** Dismiss a visible inline ghost suggestion on closed-composer Esc (#55). */
	dismissSuggestion?: () => boolean;
	hasActiveEditorBash?: () => boolean;
	explainSearchUnavailable?: () => void;
	explainThinkingUnavailable?: () => void;
	/** The clear-draft key emptied the composer; `undoKey` is the key that brings the draft back. */
	noteDraftCleared?: (undoKey: string) => void;
	keybindings: {
		matches(data: string, id: Keybinding): boolean;
		matchesKey?(data: string, keyId: KeyId): boolean;
		leaderTargets(): ReadonlyArray<LeaderTarget>;
		getKeys?(id: Keybinding): ReadonlyArray<string>;
		getDescription?(id: Keybinding): string;
		getLabel?(id: Keybinding): string;
		actionLabel?(id: Keybinding): string;
		hostHint?(): string | null;
		onReload?(listener: () => void): () => void;
	};
	dispatchAction: (id: PancodeKeybinding, deps: InteractiveInputKeyActionDeps) => boolean;
	/** Leader entries the host adds that are not keybindings, such as an active workspace's keys. */
	extraLeaderTargets?: () => ReadonlyArray<{ key: string; label: string; run: () => void }>;
	/** A global key an installed extension holds; true when it took the press. */
	extensionKey?: (data: string) => boolean;
	/** An operator keystroke, not a terminal focus or pointer report. */
	onOperatorKey?: () => void;
	actions: {
		suspendProcess?(): void;
		canExit(): boolean;
		cycleOutputStyle(): void;
		/** Lower at once; a raise goes through `review`, which commits only on its explicit confirmation. */
		toggleAutonomy?(review?: (raise: AutonomyRaise) => void): void;
		recordFeature?(feature: string): void;
		availableThinkingLevels(): ReadonlyArray<string>;
		onCycleThinking(): void;
		cycleScopedModelForward(): void;
		cycleScopedModelBackward(): void;
		/** Send the innermost running command or attached dispatch to the background and notice the outcome (#58). */
		backgroundActiveDispatch(): void;
		/**
		 * Expand or collapse the managed-window Projects/Fleet side rail; absent when unmounted. With `focus` it enters
		 * the rail instead, expanding it if needed and never collapsing a visible one (keys spec row E).
		 */
		toggleSidebar?(options?: { readonly fromLeader?: boolean; readonly focus?: boolean }): boolean;
		/** Currently rendered column width of the pinned side rail (`0` when hidden or unmounted). */
		getSideRailWidth?(): number;
		/** Show or hide the context board, or say why it cannot show. */
		toggleContextBoard(): void;
		/** The rails the actions menu can focus, `left` the side rail and `right` the context board (keys spec row F). */
		railFocus?: {
			focused(): RailFocusOwner | null;
			canFocus(side: "left" | "right"): boolean;
			focus(side: "left" | "right"): boolean;
		};
		/** The thread header above the transcript, absent without a session; `focus` blurs any focused rail first. */
		headerFocus?: {
			canFocus(): boolean;
			focus(): boolean;
		};
		/** Open the steering queue navigator overlay. */
		openQueueNavigator(): void;
		/** Open the local PanTerm Panes & Tabs manager overlay (`Alt+I` / `Ctrl+G i`). */
		openPanesManager?(): void;
		/** Jump to an internal panel (Chat | Agents | Tasks | Board | Views); the open panel's own key returns to Chat. */
		selectPanel?(panel: PanelId): boolean;
		/** True while panel switches are allowed from the current screen. */
		canSwitchPanel?(): boolean;
		/** Whether a structured approval command has been recorded for composer copy. */
		hasApprovalCommand?(): boolean;
		/** Copy the latest structured approval command to the system clipboard (write-only). */
		copyCommand?(): void;
		/** Rotate inline next-prompt suggestions on a clean empty composer (#55). */
		rotateSuggestion?(): boolean;
		/** Start or stop dictation into the draft; returns false when blocked by a non-composer surface. */
		dictate?(): boolean;
		/** True while dictation is active so its trigger can stop from any surface without starting over modals. */
		isDictationActive?(): boolean;
		/** Cancel active dictation on composer Esc; returns true only when an active capture was cancelled. */
		cancelDictation?(): boolean;
		/** True when local PanTerm quick-shell split (`Alt+~`) is available (#56). */
		isPantermShellAvailable?(): boolean;
		/** Toggle the local PanTerm quick-shell split (`Alt+~`) (#56). */
		openPantermShell?(): void;
		/** Close the local PanTerm quick-shell pane if open. */
		closePantermShell?(): void;
		/** Current rendered footer stack height in terminal rows for pointer gating (#56). */
		getFooterHeight?(): number;
	};
	overlay: Pick<
		OverlayLifecycleController,
		| "getState"
		| "closeOverlay"
		| "confirmPermission"
		| "canConfirmPermissionForSession"
		| "confirmPermissionForSession"
		| "permissionSessionScopeLabel"
		| "isReviewingPermission"
		| "confirmReviewedPermission"
		| "reviewAutonomyRaise"
		| "isPermissionSettling"
		| "isSteeringApproval"
		| "setApprovalSteerFocused"
		| "approvalSteerTarget"
		| "cancelPermission"
		| "retryPendingPermission"
		| "stopTurnFromPermission"
		| "canInspectMutation"
		| "isInspectingMutation"
		| "toggleMutationInspection"
		| "scrollMutationInspection"
		| "canCopyPermissionCommand"
		| "copyPermissionCommand"
		| "togglePermissionTerms"
		| "isShowingPermissionTerms"
		| "scrollPermissionCard"
		| "cancelAskUser"
		| "toggleFooterDashboardState"
		| "openCollectivesOverlayState"
		| "openModelOverlayState"
		| "openSkillsHubState"
		| "openTreeOverlayState"
		| "openDecisionsOverlayState"
	> &
		Partial<Pick<OverlayLifecycleController, "openPromptPreviewOverlayState">>;
	refreshFooter: () => void;
	/** Armed/disarmed transitions of the Ctrl+G leader, for the footer indicator. */
	onLeaderStateChange?: (pending: boolean) => void;
	/** Armed/disarmed transitions of the Ctrl+C double tap, for the same indicator row. */
	onShutdownArmedChange?: (armed: boolean, detail?: import("./application-controller.js").ShutdownArmDetail) => void;
	dispatchBoard: {
		selectedRow?(): { readonly runId: string } | null;
		selectedHiddenTab?(): { readonly tab: { readonly id: string }; readonly armed: boolean } | null;
		selectPrevious(): void;
		selectNext(): void;
		selectEdge?(edge: "first" | "last"): void;
		toggleDetail(): void;
		detailExpanded?(): boolean;
		scrollDetail?(direction: -1 | 1): void;
		takeoverActive?(): boolean;
		openTakeover?(): boolean;
		closeTakeover?(): void;
		scrollTakeover?(action: DispatchTakeoverScroll): void;
		toggleTakeoverTask?(): void;
		cancelArmed?(): boolean;
		armCancel?(on: boolean): void;
		isInlineSteerOpen?(): boolean;
		markFailuresRead?(): void;
		offersTab?(): boolean;
		openTab?(): void;
		offersPopOut?(): boolean;
		popOut?(): void;
		windowTabKey?(data: string): boolean;
	};
	/** Enter in the workers view; false falls through to the detail toggle. */
	steerSelectedDispatch: () => void;
	cancelSelectedDispatch: () => void;
	openInlineSteer?: () => void;
	handleInlineSteerInput?: (data: string) => void;
	cancelActiveEditorBash: () => boolean;
	isStreaming: () => boolean;
	cancelActiveRun: () => void;
	editor: {
		getText(): string;
		getTextForSubmit(): string;
		setText(text: string): void;
		handleInput?(data: string): void;
		applyEdit?(operation: "undo"): void;
		markSteerTarget?(run: { runId: string; agentId: string }): void;
		dropSteerTarget?(): string | null;
		isShowingAutocomplete?(): boolean;
		dockLatestAt?(x: number, y: number): boolean;
		dockCloseAt?(x: number, y: number): boolean;
		dockRenderedHeight?(): number;
		cancelMouseInteractions?(): void;
	};
	/** Exposes menu/help triggers so footer mouse chips invoke the same instances as keyboard triggers (#56). */
	onChromeControlsReady?: (controls: {
		readonly toggleLeaderMenu: () => void;
		readonly openQuickHelp: () => void;
		readonly closeNonCapturingDock: (markerId?: string) => boolean;
	}) => void;
	editorSubmit: {
		openExternalEditorForInput(): void;
		interruptFromEditor(): void;
		restoreQueuedFollowUpsToEditor(): void;
	};
	requestRender: () => void;
	notifications: {
		list(): ReadonlyArray<{ id: string }>;
		dismiss(id: string): void;
		dismissAll(): void;
	};
	shutdown: {
		stopTickers(): void;
		disposeInteractiveTickers(): void;
		disposeBeforeStatus(): void;
		disposeProjectionPrimary(): void;
		disposeStatus(): void;
		disposeProjectionRemaining(): void;
		disposeOverlay(): void;
		stopAgentProgress(): void;
		disposeChat(): void;
		disposeSubscriptions(): void;
	};
	stopUi: () => void;
	beforeStopUi?: () => Promise<void>;
	cancelParkedCalls: (reason: string) => void;
	onShutdown: () => Promise<void>;
	onCleanExit?: (trigger: "quit" | "interrupt") => void;
	reportShutdownFailure?: (step: string, error: unknown) => void;
	/** Defaults to the process termination coordinator's drain phase. */
	registerTerminalTeardown?: (teardown: () => void | Promise<void>) => void;
	registerInputListener: (listener: (data: string) => ApplicationInputResult) => void;
	onInputIngress?: (action: RenderInputAction, data: string) => void;
	intervalsToClear?: ReadonlyArray<ApplicationIntervalHandle>;
	clock?: ApplicationClock;
	signals?: ApplicationSignalCoordinator;
	intervals?: ApplicationIntervalCoordinator;
}

function buildOverlayKeyDeps(
	deps: InteractiveInputRuntimeDeps,
	canToggleOwner: () => boolean,
): import("./overlay-key-routing.js").OverlayKeyDeps {
	const typeIntoEditor = (input: string): void => {
		deps.editor.handleInput?.(input);
		deps.requestRender();
	};
	// Both opening steer and submitting steer (when a card opened over existing text or after an earlier steer cleared
	// boardSteer) route through one target sync so worker cards always address the asking worker.
	const syncApprovalSteerTarget = (): void => {
		const target = deps.overlay.approvalSteerTarget();
		if (target?.kind === "worker") {
			deps.editor.markSteerTarget?.({ runId: target.runId, agentId: target.agentId });
		} else if (target?.kind === "main" && deps.editor.getText().length === 0) {
			deps.editor.dropSteerTarget?.();
		}
	};
	return {
		cancelPermission: () => deps.overlay.cancelPermission(),
		confirmPermission: () => deps.overlay.confirmPermission(),
		isReviewingPermission: () => deps.overlay.isReviewingPermission(),
		confirmReviewedPermission: () => deps.overlay.confirmReviewedPermission(),
		stopTurnFromPermission: () => deps.overlay.stopTurnFromPermission(),
		isPermissionSettling: () => deps.overlay.isPermissionSettling(),
		isSteeringApproval: () => deps.overlay.isSteeringApproval(),
		openApprovalSteer: (input) => {
			deps.overlay.setApprovalSteerFocused(true);
			syncApprovalSteerTarget();
			typeIntoEditor(input);
		},
		steerComposerInput: typeIntoEditor,
		isSteerSubmitKey: (input) => matchesKey(input, "enter") || deps.keybindings.matches(input, "tui.input.submit"),
		submitApprovalSteer: (input) => {
			const trimmed = unguardPastedEditorOperator(deps.editor.getTextForSubmit());
			if (trimmed.length === 0) return;
			// Slash commands (overlay openers, /fork, /new) must not run while a tool call is parked (bt-11 p).
			const kind = parseSlashCommand(trimmed).kind;
			if (kind !== "unknown" && kind !== "empty") {
				const command = trimmed.split(/\s+/u)[0] ?? trimmed;
				deps.explainSlashUnderApproval?.(command);
				deps.requestRender();
				return;
			}
			syncApprovalSteerTarget();
			// Focus stays in the steer until Esc so a second Enter on the emptied composer never approves the card.
			typeIntoEditor(input);
		},
		closeApprovalSteer: () => {
			deps.overlay.setApprovalSteerFocused(false);
			deps.requestRender();
		},
		canInspectMutation: () => deps.overlay.canInspectMutation(),
		isInspectingMutation: () => deps.overlay.isInspectingMutation(),
		toggleMutationInspection: () => deps.overlay.toggleMutationInspection(),
		scrollMutationInspection: (delta) => deps.overlay.scrollMutationInspection(delta),
		canCopyPermissionCommand: () => deps.overlay.canCopyPermissionCommand(),
		copyPermissionCommand: () => deps.overlay.copyPermissionCommand(),
		togglePermissionTerms: () => deps.overlay.togglePermissionTerms(),
		isShowingPermissionTerms: () => deps.overlay.isShowingPermissionTerms(),
		scrollPermissionCard: (delta) => deps.overlay.scrollPermissionCard(delta),
		scrollTranscript: (direction) => (deps.tui ? scrollTranscriptPage(deps.tui, direction) : false),
		canToggleOwner,
		closeOverlay: () => deps.overlay.closeOverlay(),
		...(deps.dispatchBoard.selectedRow !== undefined || deps.dispatchBoard.selectedHiddenTab !== undefined
			? {
					selectedDispatchKey: () => {
						const hidden = deps.dispatchBoard.selectedHiddenTab?.() ?? null;
						if (hidden !== null) return `tab:${hidden.tab.id}`;
						const row = deps.dispatchBoard.selectedRow?.() ?? null;
						return row !== null ? `run:${row.runId}` : null;
					},
				}
			: {}),
		selectPreviousDispatch: () => {
			deps.dispatchBoard.selectPrevious();
			deps.requestRender();
		},
		selectNextDispatch: () => {
			deps.dispatchBoard.selectNext();
			deps.requestRender();
		},
		selectDispatchEdge: (edge) => {
			deps.dispatchBoard.selectEdge?.(edge);
			deps.requestRender();
		},
		toggleSelectedDispatchDetail: () => {
			deps.dispatchBoard.toggleDetail();
			deps.requestRender();
		},
		isSelectedDispatchDetailOpen: () => deps.dispatchBoard.detailExpanded?.() === true,
		scrollSelectedDispatchDetail: (direction) => {
			deps.dispatchBoard.scrollDetail?.(direction);
			deps.requestRender();
		},
		...(deps.dispatchBoard.takeoverActive
			? {
					isDispatchTakeoverOpen: () => deps.dispatchBoard.takeoverActive?.() === true,
					openDispatchTakeover: () => {
						const opened = deps.dispatchBoard.openTakeover?.() === true;
						if (opened) deps.requestRender();
						return opened;
					},
					closeDispatchTakeover: () => {
						deps.dispatchBoard.closeTakeover?.();
						deps.requestRender();
					},
					scrollDispatchTakeover: (action) => {
						deps.dispatchBoard.scrollTakeover?.(action);
						deps.requestRender();
					},
					toggleDispatchTakeoverTask: () => {
						deps.dispatchBoard.toggleTakeoverTask?.();
						deps.requestRender();
					},
				}
			: {}),
		openCollectives: () => deps.overlay.openCollectivesOverlayState(),
		...(deps.dispatchBoard.markFailuresRead
			? {
					markDispatchFailuresRead: () => {
						deps.dispatchBoard.markFailuresRead?.();
						deps.requestRender();
					},
				}
			: {}),
		...(deps.dispatchBoard.offersTab
			? {
					openSelectedDispatchTab: () => {
						if (deps.dispatchBoard.offersTab?.() === true) deps.dispatchBoard.openTab?.();
					},
				}
			: {}),
		...(deps.dispatchBoard.offersPopOut
			? {
					popOutDispatchBoard: () => {
						if (deps.dispatchBoard.offersPopOut?.() === true) deps.dispatchBoard.popOut?.();
					},
				}
			: {}),
		dispatchWindowTabKey: (data) => {
			const took = deps.dispatchBoard.windowTabKey?.(data) === true;
			if (took) deps.requestRender();
			return took;
		},
		steerSelectedDispatch: deps.steerSelectedDispatch,
		cancelSelectedDispatch: deps.cancelSelectedDispatch,
		...(deps.dispatchBoard.isInlineSteerOpen
			? { isInlineSteerOpen: () => deps.dispatchBoard.isInlineSteerOpen?.() === true }
			: {}),
		...(deps.openInlineSteer ? { openInlineSteer: deps.openInlineSteer } : {}),
		...(deps.handleInlineSteerInput ? { handleInlineSteerInput: deps.handleInlineSteerInput } : {}),
		isCancelArmed: () =>
			deps.dispatchBoard.cancelArmed?.() === true || deps.dispatchBoard.selectedHiddenTab?.()?.armed === true,
		confirmCancelSelectedDispatch: () => {
			const board = deps.dispatchBoard;
			if (board.armCancel === undefined || board.cancelArmed === undefined) return true;
			const armed = board.cancelArmed();
			board.armCancel(!armed);
			if (!armed) deps.requestRender();
			return armed;
		},
		disarmCancelSelectedDispatch: () => {
			const wasArmed =
				deps.dispatchBoard.cancelArmed?.() === true || deps.dispatchBoard.selectedHiddenTab?.()?.armed === true;
			deps.dispatchBoard.armCancel?.(false);
			if (wasArmed) deps.requestRender();
		},
		cancelAskUser: () => deps.overlay.cancelAskUser(),
	};
}

const SGR_POINTER = new RegExp(`^${String.fromCharCode(27)}\\[<(\\d+);(\\d+);(\\d+)([Mm])$`);
const LEADER_SYNTHETIC_TOGGLE = "\x00pancode:leader-toggle";
const BLOCKING_MODAL_STATES: ReadonlySet<OverlayState> = new Set([
	"permission-confirm",
	"ask-user",
	"fleet-run-approval",
	"handoff-review",
	"rewind",
	"project-trust",
	"context-reset",
	"cwd-fallback",
]);

/**
 * Allow unmodified clicks on the side rail, footer status line / expanded footer,
 * open leader menu, dock return marker, and non-blocking dock `[×]` close target
 * through internal panel overlays while keeping drag-selection over the panel body
 * and blocking modals (`approval`, `ask-user`, decision islands) strictly protected.
 */
function createChromePointerGate(
	tui: ApplicationInputTui | undefined,
	canSwitchPanel: () => boolean,
	isBlockingModal: () => boolean,
	isLeaderOpen: () => boolean,
	isDockMouseOverlayOpen: () => boolean,
	dockLatestAt: (x: number, y: number) => boolean,
	dockCloseAt: (x: number, y: number) => boolean,
	getDockHeight?: () => number,
	getFooterHeight?: () => number,
	getSideRailWidth?: () => number,
): { track(data: string): void; allowOverlay(data: string): boolean } {
	let active = false;
	return {
		track(data: string): void {
			if (!(tui instanceof TuiAltScreen)) return;
			const match = SGR_POINTER.exec(data);
			if (!match) return;
			const button = Number(match[1]);
			if ((button & 64) !== 0 || match[4] === "m" || (button & 32) !== 0) return;
			if ((button & 28) !== 0) {
				active = false;
				return;
			}
			const col = Number(match[2]);
			const row = Number(match[3]);
			const buttonKind = button & 3;
			const blocking = isBlockingModal();
			const railWidth = (buttonKind === 0 || buttonKind === 2) && canSwitchPanel() ? (getSideRailWidth?.() ?? 0) : 0;
			const termRows = tui.terminal.rows;
			const footerRows = !blocking ? (getFooterHeight?.() ?? 0) : 0;
			const inFooter = buttonKind === 0 && footerRows > 0 && row > termRows - footerRows;
			const inDockClose = buttonKind === 0 && !blocking && dockCloseAt(col - 1, row - 1);
			const dockInteractive = isLeaderOpen() || isDockMouseOverlayOpen();
			const dockRows = !blocking && dockInteractive ? (getDockHeight?.() ?? 0) : 0;
			const dockTopRow = termRows - footerRows - dockRows + 1;
			const inDockInteractive =
				buttonKind === 0 &&
				!blocking &&
				dockInteractive &&
				dockRows > 0 &&
				row >= dockTopRow &&
				row <= termRows - footerRows;
			active =
				(col >= 1 && col <= railWidth) ||
				(buttonKind === 0 && dockLatestAt(col - 1, row - 1)) ||
				inFooter ||
				inDockClose ||
				inDockInteractive;
		},
		allowOverlay(data: string): boolean {
			if (!(tui instanceof TuiAltScreen)) return false;
			const match = SGR_POINTER.exec(data);
			if (!match) return false;
			const button = Number(match[1]);
			if ((button & 64) !== 0) {
				if ((button & 28) !== 0 || isBlockingModal() || !(isLeaderOpen() || isDockMouseOverlayOpen())) return false;
				const row = Number(match[3]);
				const termRows = tui.terminal.rows;
				const footerRows = getFooterHeight?.() ?? 0;
				const dockRows = getDockHeight?.() ?? 0;
				return dockRows > 0 && row >= termRows - footerRows - dockRows + 1 && row <= termRows - footerRows;
			}
			if (match[4] === "m") {
				if (!active) return false;
				active = false;
				return true;
			}
			return active;
		},
	};
}

function buildKeyActionDeps(
	deps: InteractiveInputRuntimeDeps,
	getController: () => ApplicationController,
	clearDraft: () => boolean,
	fromLeader = false,
): InteractiveInputKeyActionDeps {
	return {
		matches: (input, id) => deps.keybindings.matches(input, id),
		canExit: deps.actions.canExit,
		cycleThinking: () => {
			const available = deps.actions.availableThinkingLevels();
			if (!(available.length === 1 && available[0] === "off")) deps.actions.onCycleThinking();
			else deps.explainThinkingUnavailable?.();
			deps.refreshFooter();
			deps.requestRender();
		},
		requestShutdown: () => void getController().shutdown(),
		...(deps.actions.suspendProcess ? { suspendProcess: deps.actions.suspendProcess } : {}),
		toggleStatus: deps.overlay.toggleFooterDashboardState,
		...(deps.actions.toggleSidebar
			? { toggleSidebar: () => deps.actions.toggleSidebar?.(fromLeader ? { fromLeader: true } : undefined) ?? false }
			: {}),
		...(deps.actions.openPanesManager ? { openPanesManager: deps.actions.openPanesManager } : {}),
		toggleContextBoard: deps.actions.toggleContextBoard,
		...(deps.actions.headerFocus ? { focusHeader: () => deps.actions.headerFocus?.focus() ?? false } : {}),
		openDecisions: deps.overlay.openDecisionsOverlayState,
		backgroundDispatch: deps.actions.backgroundActiveDispatch,
		openModelSelector: deps.overlay.openModelOverlayState,
		openHub: deps.overlay.openSkillsHubState,
		openTree: deps.overlay.openTreeOverlayState,
		cycleScopedModelForward: () => {
			deps.actions.cycleScopedModelForward();
			deps.refreshFooter();
			deps.requestRender();
		},
		cycleScopedModelBackward: () => {
			deps.actions.cycleScopedModelBackward();
			deps.refreshFooter();
			deps.requestRender();
		},
		dismissNotifications: () => getController().dismissNotifications(),
		cycleOutputStyle: deps.actions.cycleOutputStyle,
		...(deps.actions.toggleAutonomy
			? {
					toggleAutonomy: () => deps.actions.toggleAutonomy?.((raise) => deps.overlay.reviewAutonomyRaise(raise)),
				}
			: {}),
		...(deps.actions.recordFeature ? { recordFeature: deps.actions.recordFeature } : {}),
		openExternalEditor: deps.editorSubmit.openExternalEditorForInput,
		...(deps.actions.copyCommand ? { copyCommand: deps.actions.copyCommand } : {}),
		...(deps.actions.rotateSuggestion ? { rotateSuggestion: deps.actions.rotateSuggestion } : {}),
		...(deps.actions.dictate ? { dictate: deps.actions.dictate } : {}),
		clearDraft,
		interruptWithMessage: deps.editorSubmit.interruptFromEditor,
		restoreQueuedFollowUps: deps.editorSubmit.restoreQueuedFollowUpsToEditor,
		openQueueNavigator: deps.actions.openQueueNavigator,
		...(deps.actions.selectPanel ? { selectPanel: deps.actions.selectPanel } : {}),
	};
}

function dispatchAltScreenLeaderAction(
	id: string,
	tui: InteractiveInputRuntimeDeps["tui"],
	explainSearchUnavailable?: () => void,
): void {
	if (!(tui instanceof TuiAltScreen)) {
		explainSearchUnavailable?.();
		return;
	}
	switch (id) {
		case "tui.altScreen.search":
			tui.toggleSearch();
			break;
		case "tui.altScreen.pageUp":
			tui.scrollBy(-Math.max(1, tui.terminal.rows - 3));
			break;
		case "tui.altScreen.pageDown":
			tui.scrollBy(Math.max(1, tui.terminal.rows - 3));
			break;
		case "tui.altScreen.top":
			tui.scrollToTop();
			break;
		case "tui.altScreen.bottom":
			tui.scrollToBottom();
			break;
		case "tui.altScreen.previousPrompt":
			tui.scrollToPrompt(-1);
			break;
		case "tui.altScreen.nextPrompt":
			tui.scrollToPrompt(1);
			break;
	}
}

/** Append Quick Help (`?`) and local PanTerm Quick Shell (`Alt+~`) to leader menu targets (#56). */
function buildChromeLeaderTargets(
	quickHelp: { open(): void } | undefined,
	deps: InteractiveInputRuntimeDeps,
): LeaderTarget[] {
	const rows: LeaderTarget[] = [];
	if (quickHelp) {
		rows.push({
			key: "?",
			label: "Quick help",
			run: () => {
				deps.actions.recordFeature?.("?");
				quickHelp.open();
			},
		});
	}
	if (deps.actions.isPantermShellAvailable?.() === true) {
		rows.push({
			key: "~",
			label: "Toggle quick shell (Alt+~)",
			run: () => deps.actions.openPantermShell?.(),
		});
		if (deps.actions.closePantermShell) {
			rows.push({
				key: "!",
				label: "Close quick shell",
				run: () => deps.actions.closePantermShell?.(),
			});
		}
	}
	return rows;
}

/** Build the chrome control hooks that let footer mouse chips invoke leader menu and quick help (#56). */
function buildChromeControls(
	leaderKeys: ReturnType<typeof createLeaderKeyController>,
	quickHelp: ReturnType<typeof createQuickHelp> | undefined,
	deps: InteractiveInputRuntimeDeps,
): Parameters<NonNullable<InteractiveInputRuntimeDeps["onChromeControlsReady"]>>[0] {
	return {
		toggleLeaderMenu: () => {
			if (leaderKeys.isPending()) leaderKeys.reset();
			else leaderKeys.route(LEADER_SYNTHETIC_TOGGLE);
		},
		openQuickHelp: () => {
			if (!quickHelp) return;
			if (quickHelp.isOpen()) {
				quickHelp.close();
				return;
			}
			deps.actions.recordFeature?.("?");
			quickHelp.open();
		},
		closeNonCapturingDock: (markerId) => {
			if (markerId === "keyboard-actions" || (markerId === undefined && leaderKeys.isPending())) {
				if (!leaderKeys.isPending()) return false;
				leaderKeys.reset();
				return true;
			}
			if (markerId === "quick-help" || (markerId === undefined && quickHelp?.isOpen() === true)) {
				if (!quickHelp?.isOpen()) return false;
				quickHelp.close();
				return true;
			}
			return false;
		},
	};
}

/** Compose the main-editor input boundary without booting a terminal or provider. */
export function createInteractiveInputRuntime(deps: InteractiveInputRuntimeDeps): ApplicationController {
	let controller: ApplicationController;
	const clearDraft = (): boolean => {
		if (deps.editor.getText().length === 0) return false;
		// The editor's setText keeps an undo snapshot, pasted blocks included, so undo restores the draft whole.
		deps.editor.setText("");
		deps.noteDraftCleared?.(deps.keybindings.actionLabel?.("tui.editor.undo") ?? "Ctrl+_");
		deps.refreshFooter();
		deps.requestRender();
		return true;
	};
	const keyActionDeps = (fromLeader = false): InteractiveInputKeyActionDeps =>
		buildKeyActionDeps(deps, () => controller, clearDraft, fromLeader);
	const focused = () => (deps.tui ? focusedComponent(deps.tui) : null);
	const search = () => (deps.tui instanceof TuiAltScreen && deps.tui.isSearchFocused ? deps.tui : null);
	const owner = () => keyboardOwner(focused());
	const ownerAction = (): PancodeKeybinding | undefined =>
		(
			({
				"skills-hub": "pancode.hub.toggle",
				model: "pancode.model.select",
				tree: "pancode.session.tree",
				"queue-navigator": "pancode.queue.open",
				"panes-manager": "pancode.panes.open",
			}) as Partial<Record<OverlayState, PancodeKeybinding>>
		)[deps.overlay.getState()];
	const canToggleOwner = () => owner().keyboardScope === "browse";
	/** Runs from every scope, as its direct key does (FX-13); dictation only escapes modals while live. */
	const surfaceAction = (id: Keybinding | undefined): boolean =>
		(SURFACE_ACTION_ORDER as ReadonlyArray<string>).includes(id ?? "") ||
		(id === "pancode.dictation.toggle" && deps.actions.isDictationActive?.() === true);
	const panelAction = (id: Keybinding | undefined): boolean =>
		(PANEL_ACTION_ORDER as ReadonlyArray<string>).includes(id ?? "") ||
		(id === "pancode.sidebar.toggle" && deps.actions.toggleSidebar !== undefined);
	const canSwitchPanel = (): boolean => deps.actions.canSwitchPanel?.() === true;
	const targets = (): ReadonlyArray<LeaderTarget> => {
		// Viewport actions work only in the fullscreen layout, the side rail toggle only when mounted, and the header
		// focus only where a session draws the header.
		const all = deps.keybindings
			.leaderTargets()
			.filter(
				({ id }) =>
					(deps.tui instanceof TuiAltScreen || !id?.startsWith("tui.altScreen.")) &&
					(id !== "pancode.sidebar.toggle" || deps.actions.toggleSidebar !== undefined) &&
					(id !== "pancode.panes.open" || deps.actions.isPantermShellAvailable?.() === true) &&
					(id !== "pancode.header.focus" || deps.actions.headerFocus !== undefined),
			);
		const filtered = search()
			? all.filter(({ id }) => id === "tui.editor.undo" || id === "tui.altScreen.search" || surfaceAction(id))
			: deps.overlay.getState() === "closed"
				? all
				: all.filter(
						({ id }) =>
							surfaceAction(id) ||
							(canSwitchPanel() && panelAction(id)) ||
							(id === ownerAction() && canToggleOwner()) ||
							(id === PERMISSION_COPY_ACTION &&
								deps.overlay.getState() === "permission-confirm" &&
								deps.overlay.canCopyPermissionCommand()) ||
							(id === "tui.editor.undo" &&
								(owner().keyboardScope === "edit" || deps.overlay.getState() === "permission-confirm")),
					);
		const builtins = filtered.map((entry): LeaderTarget => {
			if (entry.id === undefined) return entry;
			return {
				...entry,
				label: deps.keybindings.getLabel?.(entry.id) ?? deps.keybindings.getDescription?.(entry.id) ?? entry.id,
				...(entry.id === "pancode.thinking.cycle" &&
				deps.actions.availableThinkingLevels().every((level) => level === "off")
					? { disabledReason: "Not adjustable on this model" }
					: entry.id === PERMISSION_COPY_ACTION &&
							deps.overlay.getState() === "closed" &&
							deps.actions.hasApprovalCommand?.() === false
						? { disabledReason: "No approval command yet" }
						: entry.id === "pancode.header.focus" && deps.actions.headerFocus?.canFocus() !== true
							? { disabledReason: "No thread header on screen" }
							: {}),
			};
		});
		if (deps.overlay.getState() === "permission-confirm") {
			return [
				...builtins,
				{ key: "x", label: "Stop turn", run: deps.overlay.stopTurnFromPermission },
				...(deps.overlay.canConfirmPermissionForSession()
					? [
							{
								key: "p",
								label: deps.overlay.permissionSessionScopeLabel(),
								...(deps.overlay.isPermissionSettling() ? { disabledReason: "Read the card first" } : {}),
								run: () => deps.overlay.confirmPermissionForSession(),
							},
						]
					: []),
				{
					key: "t",
					label: deps.overlay.isShowingPermissionTerms() ? "Hide terms" : "Show terms",
					...(deps.overlay.isInspectingMutation() ? { disabledReason: "Close details first" } : {}),
					run: deps.overlay.togglePermissionTerms,
				},
				...(deps.overlay.canInspectMutation()
					? [{ key: "v", label: "Inspect details", run: deps.overlay.toggleMutationInspection }]
					: []),
			];
		}
		// A focused owner's own rows (a form's Launch) join after the built-ins and never take a built-in suffix.
		const ownerRows = search()
			? []
			: (owner().menuRows?.() ?? []).map((row): LeaderTarget => {
					const taken =
						row.key !== "" && builtins.some((entry) => entry.key === row.key || entry.aliases?.includes(row.key));
					return { ...row, ...(taken ? { key: "" } : {}) };
				});
		if (search() || deps.overlay.getState() !== "closed") return [...builtins, ...ownerRows];
		// The unlettered Focus rows, distinct from the H and K visibility toggles, offered only where focus can succeed.
		const railFocus = deps.actions.railFocus;
		const focusRows = railFocus
			? (
					[
						["left", "Focus left rail"],
						["right", "Focus context board"],
					] as const
				).flatMap(([side, label]): LeaderTarget[] =>
					railFocus.canFocus(side) ? [{ key: "", label, run: () => void railFocus.focus(side) }] : [],
				)
			: [];
		const previewRows: LeaderTarget[] =
			deps.editor.getText().trim().length > 0 && deps.overlay.openPromptPreviewOverlayState
				? [
						{
							key: "",
							label: "Preview draft as Markdown",
							run: () => deps.overlay.openPromptPreviewOverlayState?.(),
						},
					]
				: [];
		const chromeRows = buildChromeLeaderTargets(quickHelp, deps);
		// Host entries join only while the composer has the keyboard; a built-in suffix always wins.
		const taken = new Set(
			[...builtins, ...chromeRows].flatMap((entry) => [entry.key, ...(entry.aliases ?? [])]).filter(Boolean),
		);
		const extra = (deps.extraLeaderTargets?.() ?? []).map(
			(entry): LeaderTarget => (taken.has(entry.key) ? { ...entry, disabledReason: "key taken by PanCode" } : entry),
		);
		return [...builtins, ...ownerRows, ...focusRows, ...previewRows, ...chromeRows, ...extra];
	};
	const quickHelp = deps.tui
		? createQuickHelp(
				deps.tui,
				deps.keybindings,
				(id) =>
					(id === "pancode.sidebar.toggle" && deps.actions.toggleSidebar === undefined) ||
					(id === "pancode.panes.open" && deps.actions.isPantermShellAvailable?.() !== true) ||
					(id === "pancode.header.focus" && deps.actions.headerFocus === undefined),
			)
		: undefined;
	const dispatchLeader = (id: Keybinding): boolean => {
		if (id === "tui.editor.undo") {
			if (search()) search()?.undoSearchQuery();
			else if (deps.overlay.getState() === "closed" || deps.overlay.getState() === "permission-confirm")
				deps.editor.applyEdit?.("undo");
			else owner().undoInput?.();
			deps.requestRender();
			return true;
		}
		if (id.startsWith("tui.altScreen.")) {
			dispatchAltScreenLeaderAction(id, deps.tui, deps.explainSearchUnavailable);
			return true;
		}
		if (surfaceAction(id)) return deps.dispatchAction(id as PancodeKeybinding, keyActionDeps());
		if (panelAction(id) && canSwitchPanel()) {
			return deps.dispatchAction(id as PancodeKeybinding, keyActionDeps(id === "pancode.sidebar.toggle"));
		}
		if (id === PERMISSION_COPY_ACTION && deps.overlay.getState() === "permission-confirm") {
			if (deps.overlay.canCopyPermissionCommand()) deps.overlay.copyPermissionCommand();
			return true;
		}
		if (deps.overlay.getState() !== "closed") {
			if (id === ownerAction() && canToggleOwner()) deps.overlay.closeOverlay();
			return true;
		}
		return deps.dispatchAction(id as PancodeKeybinding, keyActionDeps(true));
	};
	let leaderKeys!: ReturnType<typeof createLeaderKeyController>;
	const menu = deps.tui
		? createLeaderMenu(
				deps.tui,
				() => (search() ? "Transcript search" : overlayScopeLabel(deps.overlay.getState())),
				(id) =>
					deps.keybindings
						.getKeys?.(id)
						.map((key) => formatKeyLabel(key))
						.join(" / ") ?? "",
				(target) => {
					leaderKeys.reset();
					if (target.run) target.run();
					else if (target.id !== undefined) dispatchLeader(target.id);
				},
				(index) => {
					leaderKeys.select(index);
				},
			)
		: undefined;
	leaderKeys = createLeaderKeyController({
		matchesLeader: (input) => input === LEADER_SYNTHETIC_TOGGLE || deps.keybindings.matches(input, "pancode.leader"),
		leaderTargets: targets,
		dispatchAction: dispatchLeader,
		...(menu ? { onMenuChange: menu } : {}),
		pageSize: (count) => (deps.tui ? leaderMenuRows(deps.tui, count) : 10),
		onStateChange: (pending) => {
			deps.onLeaderStateChange?.(pending);
			deps.refreshFooter();
			deps.requestRender();
		},
	});
	deps.onChromeControlsReady?.(buildChromeControls(leaderKeys, quickHelp, deps));

	const isBlockingModal = (): boolean => BLOCKING_MODAL_STATES.has(deps.overlay.getState());
	const chromePointer = createChromePointerGate(
		deps.tui,
		() => !search() && !leaderKeys.isPending() && canSwitchPanel(),
		isBlockingModal,
		() => leaderKeys.isPending(),
		() => deps.overlay.getState() === "panes-manager",
		(x, y) => deps.editor.dockLatestAt?.(x, y) ?? false,
		(x, y) => deps.editor.dockCloseAt?.(x, y) ?? false,
		() => deps.editor.dockRenderedHeight?.() ?? 0,
		deps.actions.getFooterHeight,
		deps.actions.getSideRailWidth,
	);
	const removeReload = deps.keybindings.onReload?.(() => leaderKeys.reset());
	controller = createApplicationController({
		...(deps.extensionKey ? { extensionKey: deps.extensionKey } : {}),
		...(deps.actions.isDictationActive ? { isDictationActive: deps.actions.isDictationActive } : {}),
		...(deps.actions.cancelDictation ? { cancelDictation: deps.actions.cancelDictation } : {}),
		canSwitchPanel,
		allowOverlayPointer: (data) => deps.overlay.getState() === "tour" || chromePointer.allowOverlay(data),
		routeComposerKey: (data) => {
			if (deps.keybindings.matches(data, "tui.altScreen.search") && !(deps.tui instanceof TuiAltScreen)) {
				deps.explainSearchUnavailable?.();
				return true;
			}
			// The quick help card is a glance: whatever key comes next closes it
			// and does nothing else, so a `/` typed to dismiss it does not open
			// the command list underneath.
			if (quickHelp?.isOpen()) {
				quickHelp.close();
				return true;
			}
			// Keys that mean something only on an empty composer. With a draft in
			// the buffer they are text or cursor movement, as pi delivers them.
			if (deps.editor.getText().length > 0 || (deps.editor.isShowingAutocomplete?.() ?? false)) return false;
			if (quickHelp && data === "?") {
				deps.actions.recordFeature?.("?");
				quickHelp.open();
				return true;
			}
			// The arrows reach the chrome by where it sits: Agents below the composer, Tasks to the right, the rail to
			// the left. Only a first press counts, so Down held while walking history back to an empty draft stops
			// there instead of opening Agents, and a held Left enters the rail once.
			const panel = matchesKey(data, "down") ? "agents" : matchesKey(data, "right") ? "tasks" : undefined;
			if (panel !== undefined || matchesKey(data, "left")) {
				if (isKeyRepeat(data)) return true;
				if (panel === undefined) return deps.actions.toggleSidebar?.({ focus: true }) ?? false;
				deps.actions.recordFeature?.(panel === "agents" ? "/fleet" : "/tasks");
				return deps.actions.selectPanel?.(panel) ?? false;
			}
			return false;
		},
		isSearchFocused: () => search() !== null,
		closeSearch: () => search()?.closeSearch(),
		selectPastOverlay: (data) => {
			if (deps.tui instanceof ApplicationInputTuiAltScreen) deps.tui.selectPastOverlay(data);
		},
		isAutocompleteVisible: () => deps.editor.isShowingAutocomplete?.() ?? false,
		hasQueuedMessages: () => deps.hasQueuedMessages?.() ?? false,
		explainProtectedExit: () => deps.explainProtectedExit?.(),
		explainEscapeGuard: () => deps.explainEscapeGuard?.(),
		...(deps.cancelSteerDraft ? { cancelSteerDraft: deps.cancelSteerDraft } : {}),
		...(deps.dismissSuggestion ? { dismissSuggestion: deps.dismissSuggestion } : {}),
		closeGlance: () => {
			if (!quickHelp?.isOpen()) return false;
			quickHelp.close();
			return true;
		},
		...(deps.hasActiveEditorBash ? { hasActiveEditorBash: deps.hasActiveEditorBash } : {}),
		forwardFocusedInput: (data) => {
			const active = search();
			if (active) {
				if (
					deps.keybindings.matches(data, "tui.altScreen.search") ||
					deps.keybindings.matches(data, "tui.altScreen.searchClose") ||
					matchesKey(data, "escape")
				)
					active.closeSearch();
				else if (deps.keybindings.matches(data, "tui.altScreen.searchNext")) active.navigateSearch(1);
				else if (deps.keybindings.matches(data, "tui.altScreen.searchPrevious")) active.navigateSearch(-1);
				else focused()?.handleInput?.(data);
			} else focused()?.handleInput?.(data);
			deps.requestRender();
		},
		focusedRail: () => deps.actions.railFocus?.focused() ?? null,
		cancelFocusedOwner: () => {
			const state = deps.overlay.getState();
			if (state === "permission-confirm") {
				if (deps.overlay.isSteeringApproval()) {
					deps.overlay.setApprovalSteerFocused(false);
					deps.requestRender();
					return;
				}
				backOutOneLayer(
					permissionEscapeLayers(
						deps.overlay.isInspectingMutation() ? "open" : "closed",
						deps.overlay.isShowingPermissionTerms() ? "open" : "closed",
						{
							hideDetails: () => deps.overlay.toggleMutationInspection(),
							hideTerms: () => deps.overlay.togglePermissionTerms(),
							deny: () => deps.overlay.cancelPermission(),
						},
					),
				);
				deps.requestRender();
			} else if (state === "dispatch-board" && deps.dispatchBoard.isInlineSteerOpen?.() === true) {
				deps.handleInlineSteerInput?.("\x1b");
				deps.requestRender();
			} else if (state === "dispatch-board" && deps.dispatchBoard.takeoverActive?.() === true) {
				deps.dispatchBoard.closeTakeover?.();
				deps.requestRender();
			} else if (focused()?.handleInput) {
				focused()?.handleInput?.(owner().ownsCtrlC === true ? "\x03" : "\x1b");
				deps.requestRender();
			} else deps.overlay.closeOverlay();
		},
		matchesRepeatableInput: (data) => matchesRepeatableInput(data, deps, search, owner),
		clock: deps.clock ?? { now: () => performance.now() },
		signals: deps.signals ?? {
			takeInterruptOwnership: () => getTerminationCoordinator().releaseInterruptOwnership(),
			on: (signal, listener) => void process.on(signal, listener),
			off: (signal, listener) => void process.off(signal, listener),
		},
		intervals: deps.intervals ?? {
			setInterval: (callback, delayMs) => setInterval(callback, delayMs),
			clearInterval: (handle) => clearInterval(handle as NodeJS.Timeout),
		},
		intervalsToClear: deps.intervalsToClear ?? [],
		leaderKeys,
		getOverlayState: () => deps.overlay.getState(),
		routeOverlayKey: (data) =>
			routeOverlayKey(
				data,
				deps.overlay.getState(),
				buildOverlayKeyDeps(deps, canToggleOwner),
				(input, id) => deps.keybindings.matches(input, id),
				(input, keyId) => deps.keybindings.matchesKey?.(input, keyId) ?? matchesKey(input, keyId),
			),
		matchesEditorHistory: (data) =>
			deps.keybindings.matches(data, "tui.editor.historyPrevious") ||
			deps.keybindings.matches(data, "tui.editor.historyNext"),
		matchesAction: (data, id) =>
			(id !== "pancode.sidebar.toggle" || deps.actions.toggleSidebar !== undefined) && deps.keybindings.matches(data, id),
		dispatchAction: (id) => deps.dispatchAction(id, keyActionDeps()),
		cancelActiveEditorBash: deps.cancelActiveEditorBash,
		isStreaming: deps.isStreaming,
		cancelActiveRun: deps.cancelActiveRun,
		getEditorText: () => deps.editor.getText(),
		clearDraft,
		requestRender: deps.requestRender,
		// The footer pulls the flag when it refreshes, so the refresh has to land
		// before the controller asks for the frame. The controller owns the render
		// request on this path, which is why this hook does not make one.
		onShutdownArmedChange: (armed, detail) => {
			deps.onShutdownArmedChange?.(armed, detail);
			deps.refreshFooter();
		},
		listNotifications: () => deps.notifications.list(),
		dismissNotification: (id) => deps.notifications.dismiss(id),
		dismissAllNotifications: () => deps.notifications.dismissAll(),
		shutdownDisposers: [
			() => deps.shutdown.stopTickers(),
			() => leaderKeys.dispose(),
			() => removeReload?.(),
			() => deps.shutdown.disposeInteractiveTickers(),
			() => deps.shutdown.disposeBeforeStatus(),
			() => deps.shutdown.disposeProjectionPrimary(),
			() => deps.shutdown.disposeStatus(),
			() => deps.shutdown.disposeProjectionRemaining(),
			() => deps.shutdown.disposeOverlay(),
			() => deps.shutdown.stopAgentProgress(),
			() => deps.shutdown.disposeChat(),
			() => deps.shutdown.disposeSubscriptions(),
		],
		stopUi: deps.stopUi,
		...(deps.beforeStopUi ? { beforeStopUi: deps.beforeStopUi } : {}),
		cancelParkedCalls: deps.cancelParkedCalls,
		onShutdown: deps.onShutdown,
		...(deps.onCleanExit ? { onCleanExit: deps.onCleanExit } : {}),
		registerTerminalTeardown:
			deps.registerTerminalTeardown ?? ((teardown) => getTerminationCoordinator().onDrain(teardown)),
		// stderr for the same reason src/core/termination.ts uses it for a failed
		// hook: by the time teardown fails there is no UI left to carry a notice.
		reportShutdownFailure:
			deps.reportShutdownFailure ??
			((step, error) => {
				process.stderr.write(
					`[pancode:interactive] ${step} failed: ${error instanceof Error ? error.message : String(error)}\n`,
				);
			}),
	});
	deps.registerInputListener((data) => {
		const focus = terminalFocusState(data);
		if (focus !== undefined) {
			if (deps.tui) motionClockFor(deps.tui).setFocused(focus);
			if (focus) deps.onFocusIn?.();
			else deps.editor.cancelMouseInteractions?.();
		}
		chromePointer.track(data);
		deps.onInputIngress?.(classifyInputAction(data, deps), data);
		if (data.length > 0 && !isKeyRelease(data) && terminalReportKind(data) === undefined) deps.onOperatorKey?.();
		// Enter arriving before the parked card mounts must neither submit a
		// steer nor approve a card the operator has not yet seen.
		if (deps.overlay.retryPendingPermission() && matchesKey(data, "enter")) {
			return { consume: true };
		}
		return controller.handleInput(data);
	});
	return controller;
}

function matchesRepeatableInput(
	data: string,
	deps: InteractiveInputRuntimeDeps,
	search: () => TuiAltScreen | null,
	owner: () => ReturnType<typeof keyboardOwner>,
): boolean {
	// Safety takes precedence over hostile user collisions.
	if (
		PANCODE_APP_KEYBINDING_IDS.some(
			(id) =>
				id !== "pancode.exit" &&
				(id !== "pancode.sidebar.toggle" || deps.actions.toggleSidebar !== undefined) &&
				(id !== "pancode.header.focus" || deps.actions.headerFocus !== undefined) &&
				deps.keybindings.matches(data, id),
		)
	)
		return false;
	if (deps.keybindings.matches(data, "pancode.exit"))
		return matchesKey(data, "ctrl+d") && deps.editor.getText().length > 0 && deps.overlay.getState() === "closed";
	if (
		["pancode.exit", "pancode.leader", "tui.input.submit", "tui.select.confirm", "tui.select.cancel"].some((id) =>
			deps.keybindings.matches(data, id as Keybinding),
		) ||
		matchesKey(data, "ctrl+c") ||
		matchesKey(data, "escape")
	)
		return false;
	const editable =
		deps.overlay.getState() === "closed" ||
		deps.overlay.getState() === "permission-confirm" ||
		(deps.overlay.getState() === "dispatch-board" && deps.dispatchBoard.isInlineSteerOpen?.() === true) ||
		search() !== null ||
		owner().keyboardScope === "edit";
	if (editable && (decodePrintableKey(data) !== undefined || deps.keybindings.matches(data, "tui.input.newLine")))
		return true;
	const navigation = [
		"up",
		"down",
		"left",
		"right",
		"home",
		"end",
		"pageUp",
		"pageDown",
		"shift+up",
		"shift+down",
		"shift+left",
		"shift+right",
		"shift+home",
		"shift+end",
		"shift+ctrl+left",
		"shift+alt+left",
		"shift+ctrl+right",
		"shift+alt+right",
	] as const;
	if (navigation.some((key) => matchesKey(data, key))) return true;
	if (
		deps.overlay.getState() !== "closed" &&
		["tui.select.up", "tui.select.down"].some((id) => deps.keybindings.matches(data, id as Keybinding))
	)
		return true;
	if (
		deps.overlay.getState() === "closed" &&
		["pageUp", "pageDown", "top", "bottom", "previousPrompt", "nextPrompt"].some((name) =>
			deps.keybindings.matches(data, `tui.altScreen.${name}` as Keybinding),
		)
	)
		return true;
	return (
		(deps.overlay.getState() === "closed" ||
			search() !== null ||
			owner().keyboardScope === "edit" ||
			deps.overlay.getState() === "permission-confirm") &&
		[
			"undo",
			"yank",
			"yankPop",
			"cursorLeft",
			"cursorRight",
			"cursorWordLeft",
			"cursorWordRight",
			"cursorLineStart",
			"cursorLineEnd",
			"deleteCharBackward",
			"deleteCharForward",
			"deleteWordBackward",
			"deleteWordForward",
			"deleteToLineStart",
			"deleteToLineEnd",
			"pageUp",
			"pageDown",
			"historyPrevious",
			"historyNext",
		].some((name) => deps.keybindings.matches(data, `tui.editor.${name}` as Keybinding))
	);
}

function classifyInputAction(data: string, deps: InteractiveInputRuntimeDeps): RenderInputAction {
	if (data.length === 0 || isKeyRelease(data)) return "no-visual-change";
	if (deps.keybindings.matches(data, "tui.input.submit")) return "submit";
	const sgrMousePrefix = `${String.fromCharCode(27)}[<`;
	if (
		data.startsWith(`${sgrMousePrefix}64;`) ||
		data.startsWith(`${sgrMousePrefix}65;`) ||
		deps.keybindings.matches(data, "tui.altScreen.pageUp") ||
		deps.keybindings.matches(data, "tui.altScreen.pageDown") ||
		deps.keybindings.matches(data, "tui.editor.pageUp") ||
		deps.keybindings.matches(data, "tui.editor.pageDown")
	) {
		return "scroll";
	}
	if (terminalReportKind(data) !== undefined) return "no-visual-change";
	if (deps.overlay.getState() !== "closed") return "overlay";
	return "editor";
}

/** Operator-facing scope names; overlay state IDs stay inside routing. */
function overlayScopeLabel(state: OverlayState): string {
	const names: Record<OverlayState, string> = {
		closed: "Composer",
		"permission-confirm": "Permission",
		"dispatch-board": "Workers",
		collectives: "Collectives",
		arena: "Arena",
		campaign: "Campaign",
		research: "Research",
		auth: "Authentication",
		usage: "Usage",
		"context-view": "Context",
		"whats-new": "What's new",
		"context-reset": "Context reset",
		"thinking-level": "Thinking level",
		tasks: "Tasks",
		decisions: "Decisions",
		memory: "Memory",
		board: "Board",
		view: "View",
		model: "Model",
		"model-scope": "Model cycle set",
		routes: "Routes",
		settings: "Settings",
		resume: "Resume",
		tree: "Session tree",
		rewind: "Rewind",
		"message-picker": "Messages",
		"cwd-fallback": "Working directory",
		"ask-user": "Interview",
		help: "Help",
		extensions: "Extensions",
		interop: "Interop",
		"project-trust": "Project configuration",
		"skills-hub": "Hub",
		"side-question": "Side question",
		draft: "Drafts",
		"prompt-preview": "Prompt preview",
		"prompt-template": "Prompt template",
		"handoff-review": "Handoff review",
		"report-review": "Report",
		"report-status": "Reports",
		"fleet-run-approval": "Run approval",
		"queue-navigator": "Steering queue",
		"panes-manager": "Panes & tabs",
		tour: "Tour",
	};
	return names[state];
}
