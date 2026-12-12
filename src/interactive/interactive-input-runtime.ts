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
import type { OverlayState } from "./overlay-lifecycle.js";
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
	/** A key release (kitty protocol only). */
	keyReleased?: (data: string) => void;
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
		/** Convert the newest attached dispatch into a detached batch and notice the outcome. */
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
		/** Jump to an internal panel (Chat | Agents | Tasks | Board | Views); the open panel's own key returns to Chat. */
		selectPanel?(panel: PanelId): boolean;
		/** True while panel switches are allowed from the current screen. */
		canSwitchPanel?(): boolean;
		/** Whether a structured approval command has been recorded for composer copy. */
		hasApprovalCommand?(): boolean;
		/** Copy the latest structured approval command to the system clipboard (write-only). */
		copyCommand?(): void;
		/** Start or stop dictation into the draft; returns false when blocked by a non-composer surface. */
		dictate?(): boolean;
		/** True while dictation is active so its trigger can stop from any surface without starting over modals. */
		isDictationActive?(): boolean;
		/** Cancel active dictation on composer Esc; returns true only when an active capture was cancelled. */
		cancelDictation?(): boolean;
	};
	overlay: {
		getState(): OverlayState;
		closeOverlay(): void;
		confirmPermission(): void;
		/** The live card offers its sandbox escape's session option, and choosing it (M-7). */
		canConfirmPermissionForSession?(): boolean;
		confirmPermissionForSession?(): void;
		/** The exact scope the live card's session option grants, as its menu row names it. */
		permissionSessionScopeLabel?(): string;
		/** A standing-grant review is open over the card (keys spec row A). */
		isReviewingPermission?(): boolean;
		/** The review's `y`: allows the reviewed card once its review was drawn. */
		confirmReviewedPermission?(): void;
		/** Show the consequence review for raising autonomy (keys spec row Y). */
		reviewAutonomyRaise?(raise: AutonomyRaise): void;
		/** The live card opened within the settle window, so Enter does not allow yet. */
		isPermissionSettling?(): boolean;
		/** Explicit steer focus state under an open permission card. */
		isSteeringApproval?(): boolean;
		setApprovalSteerFocused?(focused: boolean): void;
		approvalSteerTarget?(): { kind: "main" } | { kind: "worker"; agentId: string; runId: string } | null;
		cancelPermission?(): void;
		retryPendingPermission?(): boolean;
		stopTurnFromPermission(): void;
		canInspectMutation(): boolean;
		isInspectingMutation(): boolean;
		toggleMutationInspection(): void;
		scrollMutationInspection(delta: number): void;
		canCopyPermissionCommand?(): boolean;
		copyPermissionCommand?(): void;
		togglePermissionTerms(): void;
		isShowingPermissionTerms?(): boolean;
		scrollPermissionCard(delta: number): boolean;
		cancelAskUser(): void;
		toggleFooterDashboardState(): void;
		openCollectivesOverlayState?(): void;
		openModelOverlayState(): void;
		openSkillsHubState(): void;
		openTreeOverlayState(): void;
		openDecisionsOverlayState(): void;
	};
	refreshFooter: () => void;
	/** Armed/disarmed transitions of the Ctrl+G leader, for the footer indicator. */
	onLeaderStateChange?: (pending: boolean) => void;
	/** Armed/disarmed transitions of the Ctrl+C double tap, for the same indicator row. */
	onShutdownArmedChange?: (armed: boolean, detail?: import("./application-controller.js").ShutdownArmDetail) => void;
	dispatchBoard: {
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
	};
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

interface ApprovalSteerFocus {
	isSteering(): boolean;
	setSteering(focused: boolean): void;
}

function buildOverlayKeyDeps(
	deps: InteractiveInputRuntimeDeps,
	canToggleOwner: () => boolean,
	steer: ApprovalSteerFocus,
): import("./overlay-key-routing.js").OverlayKeyDeps {
	const typeIntoEditor = (input: string): void => {
		deps.editor.handleInput?.(input);
		deps.requestRender();
	};
	// Both opening steer and submitting steer (when a card opened over existing text or after an earlier steer cleared
	// boardSteer) route through one target sync so worker cards always address the asking worker.
	const syncApprovalSteerTarget = (): void => {
		const target = deps.overlay.approvalSteerTarget?.();
		if (target?.kind === "worker") {
			deps.editor.markSteerTarget?.({ runId: target.runId, agentId: target.agentId });
		} else if (target?.kind === "main" && deps.editor.getText().length === 0) {
			deps.editor.dropSteerTarget?.();
		}
	};
	return {
		cancelPermission: () => deps.overlay.cancelPermission?.(),
		confirmPermission: () => deps.overlay.confirmPermission(),
		isReviewingPermission: () => deps.overlay.isReviewingPermission?.() ?? false,
		confirmReviewedPermission: () => deps.overlay.confirmReviewedPermission?.(),
		stopTurnFromPermission: () => deps.overlay.stopTurnFromPermission(),
		isPermissionSettling: () => deps.overlay.isPermissionSettling?.() ?? false,
		isSteeringApproval: steer.isSteering,
		openApprovalSteer: (input) => {
			steer.setSteering(true);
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
			steer.setSteering(false);
			deps.requestRender();
		},
		canInspectMutation: () => deps.overlay.canInspectMutation(),
		isInspectingMutation: () => deps.overlay.isInspectingMutation(),
		toggleMutationInspection: () => deps.overlay.toggleMutationInspection(),
		scrollMutationInspection: (delta) => deps.overlay.scrollMutationInspection(delta),
		...(deps.overlay.canCopyPermissionCommand
			? { canCopyPermissionCommand: () => deps.overlay.canCopyPermissionCommand?.() ?? false }
			: {}),
		...(deps.overlay.copyPermissionCommand
			? { copyPermissionCommand: () => deps.overlay.copyPermissionCommand?.() }
			: {}),
		togglePermissionTerms: () => deps.overlay.togglePermissionTerms(),
		isShowingPermissionTerms: () => deps.overlay.isShowingPermissionTerms?.() ?? false,
		scrollPermissionCard: (delta) => deps.overlay.scrollPermissionCard(delta),
		scrollTranscript: (direction) => (deps.tui ? scrollTranscriptPage(deps.tui, direction) : false),
		canToggleOwner,
		closeOverlay: () => deps.overlay.closeOverlay(),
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
		...(deps.overlay.openCollectivesOverlayState
			? { openCollectives: () => deps.overlay.openCollectivesOverlayState?.() }
			: {}),
		...(deps.dispatchBoard.markFailuresRead
			? {
					markDispatchFailuresRead: () => {
						deps.dispatchBoard.markFailuresRead?.();
						deps.requestRender();
					},
				}
			: {}),
		steerSelectedDispatch: deps.steerSelectedDispatch,
		cancelSelectedDispatch: deps.cancelSelectedDispatch,
		...(deps.dispatchBoard.isInlineSteerOpen
			? { isInlineSteerOpen: () => deps.dispatchBoard.isInlineSteerOpen?.() === true }
			: {}),
		...(deps.openInlineSteer ? { openInlineSteer: deps.openInlineSteer } : {}),
		...(deps.handleInlineSteerInput ? { handleInlineSteerInput: deps.handleInlineSteerInput } : {}),
		confirmCancelSelectedDispatch: () => {
			const board = deps.dispatchBoard;
			if (board.armCancel === undefined || board.cancelArmed === undefined) return true;
			const armed = board.cancelArmed();
			board.armCancel(!armed);
			if (!armed) deps.requestRender();
			return armed;
		},
		disarmCancelSelectedDispatch: () => deps.dispatchBoard.armCancel?.(false),
		cancelAskUser: () => deps.overlay.cancelAskUser(),
	};
}

const SGR_POINTER = new RegExp(`^${String.fromCharCode(27)}\\[<(\\d+);(\\d+);(\\d+)([Mm])$`);

/**
 * Allow unmodified clicks on the mounted fullscreen `sideRail` column through
 * internal panel overlays while keeping drag-selection over the panel body intact.
 */
function createChromePointerGate(
	tui: ApplicationInputTui | undefined,
	canSwitchPanel: () => boolean,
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
			const buttonKind = button & 3;
			const railWidth = (buttonKind === 0 || buttonKind === 2) && canSwitchPanel() ? (getSideRailWidth?.() ?? 0) : 0;
			active = col >= 1 && col <= railWidth;
		},
		allowOverlay(data: string): boolean {
			if (!(tui instanceof TuiAltScreen)) return false;
			const match = SGR_POINTER.exec(data);
			if (!match) return false;
			const button = Number(match[1]);
			if ((button & 64) !== 0) return false;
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
					toggleAutonomy: () =>
						deps.actions.toggleAutonomy?.(
							deps.overlay.reviewAutonomyRaise ? (raise) => deps.overlay.reviewAutonomyRaise?.(raise) : undefined,
						),
				}
			: {}),
		...(deps.actions.recordFeature ? { recordFeature: deps.actions.recordFeature } : {}),
		openExternalEditor: deps.editorSubmit.openExternalEditorForInput,
		...(deps.actions.copyCommand ? { copyCommand: deps.actions.copyCommand } : {}),
		...(deps.actions.dictate ? { dictate: deps.actions.dictate } : {}),
		clearDraft: () => {
			if (deps.editor.getText().length === 0) return false;
			// The editor's setText keeps an undo snapshot, pasted blocks included, so undo restores the draft whole.
			deps.editor.setText("");
			deps.noteDraftCleared?.(deps.keybindings.actionLabel?.("tui.editor.undo") ?? "Ctrl+_");
			deps.refreshFooter();
			deps.requestRender();
			return true;
		},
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

/** Compose the main-editor input boundary without booting a terminal or provider. */
export function createInteractiveInputRuntime(deps: InteractiveInputRuntimeDeps): ApplicationController {
	let controller: ApplicationController;
	// Fallback focus tracking for callers that do not wire overlay-lifecycle's steer flag: entering
	// permission-confirm with text already in the composer opens in steer focus (#186).
	let localSteerFocused = false;
	let lastOverlayState: OverlayState = deps.overlay.getState();
	const syncSteerFocus = (): void => {
		const current = deps.overlay.getState();
		if (current !== lastOverlayState) {
			localSteerFocused = current === "permission-confirm" && deps.editor.getText().length > 0;
			lastOverlayState = current;
		}
	};
	const steerFocus: ApprovalSteerFocus = {
		isSteering: () => {
			syncSteerFocus();
			return deps.overlay.isSteeringApproval ? deps.overlay.isSteeringApproval() : localSteerFocused;
		},
		setSteering: (focused) => {
			syncSteerFocus();
			if (deps.overlay.setApprovalSteerFocused) deps.overlay.setApprovalSteerFocused(focused);
			else localSteerFocused = focused && deps.overlay.getState() === "permission-confirm";
		},
	};
	const keyActionDeps = (fromLeader = false): InteractiveInputKeyActionDeps =>
		buildKeyActionDeps(deps, () => controller, fromLeader);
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
								deps.overlay.canCopyPermissionCommand?.() === true) ||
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
				...(deps.overlay.canConfirmPermissionForSession?.() === true
					? [
							{
								key: "p",
								label: deps.overlay.permissionSessionScopeLabel?.() ?? "Allow for this session",
								...(deps.overlay.isPermissionSettling?.() === true ? { disabledReason: "Read the card first" } : {}),
								run: () => deps.overlay.confirmPermissionForSession?.(),
							},
						]
					: []),
				{
					key: "t",
					label: deps.overlay.isShowingPermissionTerms?.() ? "Hide terms" : "Show terms",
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
		// Host entries join only while the composer has the keyboard; a built-in suffix always wins.
		const taken = new Set(builtins.flatMap((entry) => [entry.key, ...(entry.aliases ?? [])]).filter(Boolean));
		const extra = (deps.extraLeaderTargets?.() ?? []).map(
			(entry): LeaderTarget => (taken.has(entry.key) ? { ...entry, disabledReason: "key taken by PanCode" } : entry),
		);
		return [...builtins, ...ownerRows, ...focusRows, ...extra];
	};
	const quickHelp = deps.tui
		? createQuickHelp(
				deps.tui,
				deps.keybindings,
				(id) =>
					(id === "pancode.sidebar.toggle" && deps.actions.toggleSidebar === undefined) ||
					(id === "pancode.header.focus" && deps.actions.headerFocus === undefined),
			)
		: undefined;
	const menu = deps.tui
		? createLeaderMenu(
				deps.tui,
				() => (search() ? "Transcript search" : overlayScopeLabel(deps.overlay.getState())),
				(id) =>
					deps.keybindings
						.getKeys?.(id)
						.map((key) => formatKeyLabel(key))
						.join(" / ") ?? "",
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
			if (deps.overlay.canCopyPermissionCommand?.() === true) deps.overlay.copyPermissionCommand?.();
			return true;
		}
		if (deps.overlay.getState() !== "closed") {
			if (id === ownerAction() && canToggleOwner()) deps.overlay.closeOverlay();
			return true;
		}
		return deps.dispatchAction(id as PancodeKeybinding, keyActionDeps(true));
	};
	const leaderKeys = createLeaderKeyController({
		matchesLeader: (input) => deps.keybindings.matches(input, "pancode.leader"),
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

	const chromePointer = createChromePointerGate(
		deps.tui,
		() => !search() && !leaderKeys.isPending() && canSwitchPanel(),
		deps.actions.getSideRailWidth,
	);
	const removeReload = deps.keybindings.onReload?.(() => leaderKeys.reset());
	controller = createApplicationController({
		...(deps.extensionKey ? { extensionKey: deps.extensionKey } : {}),
		...(deps.keyReleased ? { keyReleased: deps.keyReleased } : {}),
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
				if (steerFocus.isSteering()) {
					steerFocus.setSteering(false);
					deps.requestRender();
					return;
				}
				backOutOneLayer(
					permissionEscapeLayers(
						deps.overlay.isInspectingMutation() ? "open" : "closed",
						deps.overlay.isShowingPermissionTerms?.() === true ? "open" : "closed",
						{
							hideDetails: () => deps.overlay.toggleMutationInspection(),
							hideTerms: () => deps.overlay.togglePermissionTerms(),
							deny: () => deps.overlay.cancelPermission?.(),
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
		matchesRepeatableInput: (data) => {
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
			const navigation = ["up", "down", "left", "right", "home", "end", "pageUp", "pageDown"] as const;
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
					"historyPrevious",
					"historyNext",
				].some((name) => deps.keybindings.matches(data, `tui.editor.${name}` as Keybinding))
			);
		},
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
				buildOverlayKeyDeps(deps, canToggleOwner, steerFocus),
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
		requestRender: deps.requestRender,
		// The footer pulls the flag when it refreshes, so the refresh has to land
		// before the controller asks for the frame. The controller owns the render
		// request on this path, which is why this hook does not make one.
		onShutdownArmedChange: (armed, detail) => {
			deps.onShutdownArmedChange?.(armed, detail);
			deps.refreshFooter();
		},
		closeOverlay: () => deps.overlay.closeOverlay(),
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
		}
		chromePointer.track(data);
		deps.onInputIngress?.(classifyInputAction(data, deps), data);
		if (data.length > 0 && !isKeyRelease(data) && terminalReportKind(data) === undefined) deps.onOperatorKey?.();
		// Enter arriving before the parked card mounts must neither submit a
		// steer nor approve a card the operator has not yet seen.
		if (deps.overlay.retryPendingPermission?.() && matchesKey(data, "enter")) {
			syncSteerFocus();
			return { consume: true };
		}
		return controller.handleInput(data);
	});
	return controller;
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
		"handoff-review": "Handoff review",
		"report-review": "Report",
		"report-status": "Reports",
		"fleet-run-approval": "Run approval",
		"queue-navigator": "Steering queue",
		tour: "Tour",
	};
	return names[state];
}
