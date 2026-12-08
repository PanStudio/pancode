// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { optionAliasInput } from "../core/terminal-keys.js";
import type { PancodeKeybinding } from "../domains/config/keybindings.js";
import { decodePrintableKey, isKeyRelease, isKeyRepeat, type KeyId, matchesKey } from "../engine/tui.js";
import type { DispatchTakeoverScroll } from "./dispatch-feed-stream.js";
import { backOutOneLayer } from "./escape-layers.js";
import { SCROLL_PAGE } from "./overlay-frame.js";
import {
	MUTATION_PREVIEW_KEY,
	PERMISSION_COPY_ACTION,
	PERMISSION_SESSION_SCOPE_KEY,
	PERMISSION_STOP_KEY,
	PERMISSION_TERMS_KEY,
	permissionEscapeLayers,
} from "./permission-hint.js";

export type OverlayState =
	| "closed"
	| "permission-confirm"
	| "dispatch-board"
	| "collectives"
	| "arena"
	| "campaign"
	| "research"
	| "auth"
	| "usage"
	| "context-view"
	| "context-reset"
	| "thinking-level"
	| "tasks"
	| "decisions"
	| "memory"
	| "board"
	| "view"
	| "model"
	| "model-scope"
	| "settings"
	| "resume"
	| "tree"
	| "rewind"
	| "message-picker"
	| "cwd-fallback"
	| "ask-user"
	| "help"
	| "extensions"
	| "interop"
	| "project-trust"
	| "skills-hub"
	| "side-question"
	| "draft"
	| "handoff-review"
	| "report-review"
	| "report-status"
	| "fleet-run-approval"
	| "queue-navigator";

interface PermissionOverlayKeyDeps {
	cancelPermission: () => void;
	confirmPermission: () => void;
	/** Whether the card offers its sandbox escape's session option, and choosing it (M-7). */
	canConfirmPermissionForSession?: () => boolean;
	confirmPermissionForSession?: () => void;
	stopTurnFromPermission: () => void;
	/**
	 * Whether the card opened too recently for Enter to be an answer to it. A
	 * key already on its way (a double tap, two Enters in one read, an Enter
	 * meant for the overlay the card interrupted) must not allow a call the
	 * operator has not seen. Deny and stop still act at once.
	 */
	isPermissionSettling?: () => boolean;
	/** True while focus is in the explicit steer composer under the open approval card. */
	isSteeringApproval?: () => boolean;
	/** First printable key or paste moves focus into the steer composer and inserts `data`. */
	openApprovalSteer?: (data: string) => void;
	/** Editing, movement, paste, or newline input while the steer composer has focus. */
	steerComposerInput?: (data: string) => void;
	/** True when `data` is the composer's submit key (Enter or a rebound `tui.input.submit`). */
	isSteerSubmitKey?: (data: string) => boolean;
	/** Submit while the steer composer has focus sends the steer and never allows the card. */
	submitApprovalSteer?: (data: string) => void;
	/** Esc while the steer composer has focus returns focus to the card and keeps the typed text. */
	closeApprovalSteer?: () => void;
	/** Whether this card has a mutation the operator can read locally (issue #254). */
	canInspectMutation?: () => boolean;
	isInspectingMutation?: () => boolean;
	toggleMutationInspection?: () => void;
	scrollMutationInspection?: (delta: number) => void;
	/** Whether this card proposes a shell command the operator can copy to the system clipboard. */
	canCopyPermissionCommand?: () => boolean;
	copyPermissionCommand?: () => void;
	/** Fold or unfold the standing approval terms on the card. */
	togglePermissionTerms?: () => void;
	/** Whether the terms are unfolded, so Esc folds them before it denies. */
	isShowingPermissionTerms?: () => boolean;
	/** Scroll a card taller than its rows (BT-005); false leaves the key unconsumed. */
	scrollPermissionCard?: (delta: number) => boolean;
	/** Page the fullscreen transcript behind a card that has nothing of its own to scroll; false when there is no viewport. */
	scrollTranscript?: (direction: -1 | 1) => boolean;
}

interface DispatchBoardOverlayKeyDeps {
	closeOverlay: () => void;
	selectPreviousDispatch: () => void;
	selectNextDispatch: () => void;
	steerSelectedDispatch: () => void;
	cancelSelectedDispatch: () => void;
	/** First `x` asks: false arms the selected run and holds the key; true means it was armed, so cancel. */
	confirmCancelSelectedDispatch?: () => boolean;
	/** Any key other than `x` keeps the run. */
	disarmCancelSelectedDispatch?: () => void;
	/** Open or close the selected run's worker-progress detail. */
	toggleSelectedDispatchDetail: () => void;
	/** Whether the selected run's detail is open, so Esc folds it before it closes the board. */
	isSelectedDispatchDetailOpen?: () => boolean;
	scrollSelectedDispatchDetail?: (direction: -1 | 1) => void;
	/** Full-panel chronological `feed.jsonl` takeover inside Agents (`l`/`Right` opens, `Esc`/`Left`/`h`/`Backspace` returns). */
	isDispatchTakeoverOpen?: () => boolean;
	openDispatchTakeover?: () => boolean;
	closeDispatchTakeover?: () => void;
	scrollDispatchTakeover?: (action: DispatchTakeoverScroll) => void;
	toggleDispatchTakeoverTask?: () => void;
	/** Inline steer/reply input bar inside the Agents hub (`Space`). */
	isInlineSteerOpen?: () => boolean;
	openInlineSteer?: () => void;
	handleInlineSteerInput?: (data: string) => void;
	/** `f` focuses the selected coding-peer pane when a peer row is selected. */
	focusSelectedPeer?: () => boolean;
	/**
	 * Open or retarget the watch pane for the selected run. True when the pane
	 * layer took the key; false hands Enter back to the inline detail toggle,
	 * which is the whole behavior when panes are off or the run is terminal.
	 */
	watchSelectedDispatch: () => boolean;
	/** `c` swaps the board for the Collectives view beside it; absent, the key does nothing here. */
	openCollectives?: () => void;
	/**
	 * `/` closes the panel and hands the key to the composer, so a typed command
	 * runs against the panel that was open instead of a stale overlay state.
	 */
	startSlashCommand?: (data: string, fromOverlay?: OverlayState) => void;
}

interface CloseOverlayKeyDeps {
	closeOverlay: () => void;
}

interface AskUserOverlayKeyDeps {
	cancelAskUser: () => void;
}

export interface OverlayKeyDeps extends PermissionOverlayKeyDeps, DispatchBoardOverlayKeyDeps, AskUserOverlayKeyDeps {
	canToggleOwner?: () => boolean;
}

export function isEscapeKey(data: string): boolean {
	return matchesKey(data, "escape") && !isKeyRelease(data);
}

function isPrintableInput(data: string): boolean {
	return (
		decodePrintableKey(data) !== undefined ||
		(data.length > 0 && [...data].every((char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127))
	);
}
/** How far a key scrolls the open mutation or card, or 0 when the key is not a scroll key. A page is the pane's own window. */
function mutationScrollDelta(data: string): number {
	if (matchesKey(data, "up")) return -1;
	if (matchesKey(data, "down")) return 1;
	if (matchesKey(data, "pageUp")) return -SCROLL_PAGE;
	if (matchesKey(data, "pageDown")) return SCROLL_PAGE;
	return 0;
}

/** The keys `ScrollingBody` answers. */
function isScrollKey(data: string): boolean {
	return (
		matchesKey(data, "up") ||
		matchesKey(data, "down") ||
		matchesKey(data, "pageUp") ||
		matchesKey(data, "pageDown") ||
		matchesKey(data, "home") ||
		matchesKey(data, "ctrl+home") ||
		matchesKey(data, "end") ||
		matchesKey(data, "ctrl+end")
	);
}

function matchesPermissionViewKey(
	data: string,
	keyId: KeyId,
	matchesKeyId: (data: string, keyId: KeyId) => boolean,
	optionAliases: boolean,
): boolean {
	if (matchesKeyId(data, keyId)) return true;
	if (!optionAliases) return false;
	const aliased = optionAliasInput(data);
	return aliased !== null && matchesKeyId(aliased, keyId);
}

function matchesPermissionAction(
	data: string,
	action: PancodeKeybinding,
	matches: (data: string, id: PancodeKeybinding) => boolean,
	optionAliases: boolean,
): boolean {
	if (matches(data, action)) return true;
	if (!optionAliases) return false;
	const aliased = optionAliasInput(data);
	return aliased !== null && matches(aliased, action);
}

/** Pure permission overlay key router: returns true when the input was consumed. */
function routePermissionOverlayKey(
	data: string,
	deps: PermissionOverlayKeyDeps,
	matches: (data: string, id: PancodeKeybinding) => boolean,
	matchesKeyId: (data: string, keyId: KeyId) => boolean,
	optionAliases: boolean,
): boolean {
	if (deps.isSteeringApproval?.() === true) {
		if (isEscapeKey(data)) {
			deps.closeApprovalSteer?.();
			return true;
		}
		if (matchesKeyId(data, PERMISSION_STOP_KEY) && !isKeyRelease(data) && !isKeyRepeat(data)) {
			deps.stopTurnFromPermission();
			return true;
		}
		if ((deps.isSteerSubmitKey?.(data) ?? matchesKey(data, "enter")) && !isKeyRelease(data) && !isKeyRepeat(data)) {
			deps.submitApprovalSteer?.(data);
			return true;
		}
		deps.steerComposerInput?.(data);
		return true;
	}
	if (matchesKey(data, "enter") && !isKeyRelease(data)) {
		if (!(deps.isPermissionSettling?.() ?? false)) deps.confirmPermission();
		return true;
	}
	if (
		matchesKeyId(data, PERMISSION_SESSION_SCOPE_KEY) &&
		!isKeyRelease(data) &&
		(deps.canConfirmPermissionForSession?.() ?? false)
	) {
		if (!(deps.isPermissionSettling?.() ?? false)) deps.confirmPermissionForSession?.();
		return true;
	}
	// Reading the mutation is the one thing this dialog does that is not an
	// answer, so it toggles rather than navigating away: Enter and Alt+X keep
	// their meanings the whole time the mutation is on screen. Esc puts the
	// details away first, because an operator backing out of a view they opened
	// means to go back, not to deny; the card is then as it was and a second Esc
	// denies. A card with nothing local to inspect leaves the key inert.
	if (
		matchesPermissionAction(data, PERMISSION_COPY_ACTION, matches, optionAliases) &&
		!isKeyRelease(data) &&
		(deps.canCopyPermissionCommand?.() ?? false) &&
		deps.copyPermissionCommand
	) {
		deps.copyPermissionCommand();
		return true;
	}
	if (
		matchesPermissionViewKey(data, MUTATION_PREVIEW_KEY, matchesKeyId, optionAliases) &&
		!isKeyRelease(data) &&
		(deps.canInspectMutation?.() ?? false) &&
		deps.toggleMutationInspection
	) {
		deps.toggleMutationInspection();
		return true;
	}
	if (
		matchesPermissionViewKey(data, PERMISSION_TERMS_KEY, matchesKeyId, optionAliases) &&
		deps.togglePermissionTerms &&
		!(deps.isInspectingMutation?.() ?? false)
	) {
		deps.togglePermissionTerms();
		return true;
	}
	if ((deps.isInspectingMutation?.() ?? false) && deps.scrollMutationInspection && !isKeyRelease(data)) {
		const delta = mutationScrollDelta(data);
		if (delta !== 0) {
			deps.scrollMutationInspection(delta);
			return true;
		}
	}
	if (deps.scrollPermissionCard && !isKeyRelease(data)) {
		const delta = mutationScrollDelta(data);
		if (delta !== 0 && deps.scrollPermissionCard(delta)) return true;
	}
	// A card that fits its rows leaves the page keys free, and the parked call sits at the tail of
	// a transcript the operator may need to read before deciding.
	if (deps.scrollTranscript && !isKeyRelease(data)) {
		const direction = matchesKey(data, "pageUp") ? -1 : matchesKey(data, "pageDown") ? 1 : 0;
		if (direction !== 0 && deps.scrollTranscript(direction)) return true;
	}
	if (isEscapeKey(data)) {
		const inspecting = (deps.isInspectingMutation?.() ?? false) && deps.toggleMutationInspection !== undefined;
		const terms = (deps.isShowingPermissionTerms?.() ?? false) && deps.togglePermissionTerms !== undefined;
		backOutOneLayer(
			permissionEscapeLayers(inspecting ? "open" : "closed", terms ? "open" : "closed", {
				hideDetails: () => deps.toggleMutationInspection?.(),
				hideTerms: () => deps.togglePermissionTerms?.(),
				deny: deps.cancelPermission,
			}),
		);
		return true;
	}
	// Denying one call does not stop the model asking again, and it re-asked six
	// times with the command mutated each time. Escape answers this call; Alt+X
	// answers the turn.
	if (matchesKeyId(data, PERMISSION_STOP_KEY) && !isKeyRelease(data)) {
		deps.stopTurnFromPermission();
		return true;
	}
	if (isPrintableInput(data)) {
		deps.openApprovalSteer?.(data);
		return true;
	}
	return false;
}

/** Pure overlay key router for the Agents hub (`dispatch-board`). */
function routeDispatchBoardOverlayKey(data: string, deps: DispatchBoardOverlayKeyDeps): boolean {
	if (deps.isInlineSteerOpen?.() === true) {
		if (isKeyRelease(data)) return false;
		deps.handleInlineSteerInput?.(data);
		return true;
	}
	if (!isKeyRelease(data) && !matchesKey(data, "x")) deps.disarmCancelSelectedDispatch?.();
	if (isEscapeKey(data)) {
		if (deps.isDispatchTakeoverOpen?.() === true) deps.closeDispatchTakeover?.();
		else if (deps.isSelectedDispatchDetailOpen?.() === true) deps.toggleSelectedDispatchDetail();
		else deps.closeOverlay();
		return true;
	}
	if (isKeyRelease(data)) return false;
	if (deps.isDispatchTakeoverOpen?.() === true) {
		if (matchesKey(data, "left") || matchesKey(data, "backspace") || data === "h") {
			deps.closeDispatchTakeover?.();
			return true;
		}
		if (matchesKey(data, "up") || matchesKey(data, "k")) {
			deps.scrollDispatchTakeover?.(-1);
			return true;
		}
		if (matchesKey(data, "down") || matchesKey(data, "j")) {
			deps.scrollDispatchTakeover?.(1);
			return true;
		}
		if (matchesKey(data, "pageUp") || matchesKey(data, "ctrl+u")) {
			deps.scrollDispatchTakeover?.("pageUp");
			return true;
		}
		if (matchesKey(data, "pageDown") || matchesKey(data, "ctrl+d")) {
			deps.scrollDispatchTakeover?.("pageDown");
			return true;
		}
		if (data === "g") {
			deps.scrollDispatchTakeover?.("top");
			return true;
		}
		if (data === "G") {
			deps.scrollDispatchTakeover?.("bottom");
			return true;
		}
		if (data === "t") {
			deps.toggleDispatchTakeoverTask?.();
			return true;
		}
		if ((data === " " || matchesKey(data, "space")) && deps.openInlineSteer !== undefined) {
			deps.openInlineSteer();
			return true;
		}
		if (matchesKey(data, "m")) {
			deps.steerSelectedDispatch();
			return true;
		}
		if (matchesKey(data, "x")) {
			if (deps.confirmCancelSelectedDispatch?.() === false) return true;
			deps.cancelSelectedDispatch();
			return true;
		}
		if (deps.startSlashCommand !== undefined && (data === "/" || decodePrintableKey(data) === "/")) {
			deps.closeOverlay();
			deps.startSlashCommand(data, "dispatch-board");
			return true;
		}
		return false;
	}
	if (deps.isSelectedDispatchDetailOpen?.() && (matchesKey(data, "pageUp") || matchesKey(data, "pageDown"))) {
		deps.scrollSelectedDispatchDetail?.(matchesKey(data, "pageUp") ? -1 : 1);
		return true;
	}
	if (matchesKey(data, "up") || matchesKey(data, "k")) {
		deps.selectPreviousDispatch();
		return true;
	}
	if (matchesKey(data, "down") || matchesKey(data, "j")) {
		deps.selectNextDispatch();
		return true;
	}
	if ((data === " " || matchesKey(data, "space")) && deps.openInlineSteer !== undefined) {
		deps.openInlineSteer();
		return true;
	}
	if (matchesKey(data, "m")) {
		deps.steerSelectedDispatch();
		return true;
	}
	if (matchesKey(data, "x")) {
		if (deps.confirmCancelSelectedDispatch?.() === false) return true;
		deps.cancelSelectedDispatch();
		return true;
	}
	if (matchesKey(data, "f") && deps.focusSelectedPeer?.() === true) return true;
	if ((matchesKey(data, "right") || data === "l") && deps.openDispatchTakeover?.() === true) return true;
	// Enter opens the detail in place everywhere. The watch pane is a separate,
	// named choice on `w`, because opening it splits the terminal and an operator
	// who pressed Enter to read a row did not ask for the layout to change (LA06).
	// E-13: Tab is Enter's twin for the detail; Fleet Runs has no tabs to change.
	if (matchesKey(data, "enter") || matchesKey(data, "tab")) {
		deps.toggleSelectedDispatchDetail();
		return true;
	}
	if (matchesKey(data, "w")) {
		deps.watchSelectedDispatch();
		return true;
	}
	if (deps.openCollectives !== undefined && matchesKey(data, "c")) {
		deps.openCollectives();
		return true;
	}
	if (deps.startSlashCommand !== undefined && (data === "/" || decodePrintableKey(data) === "/")) {
		deps.closeOverlay();
		deps.startSlashCommand(data, "dispatch-board");
		return true;
	}
	return false;
}

/** Esc closes an inspection overlay; callers decide how to route its remaining keys. */
function routeReadOnlyOverlayKey(data: string, deps: CloseOverlayKeyDeps): boolean {
	if (isEscapeKey(data)) {
		deps.closeOverlay();
		return true;
	}
	return false;
}

export function overlayOwnsInput(overlayState: OverlayState): boolean {
	return overlayState !== "closed";
}

export function routeOverlayKey(
	data: string,
	overlayState: OverlayState,
	deps: OverlayKeyDeps,
	matches: (data: string, id: PancodeKeybinding) => boolean,
	matchesKeyId: (data: string, keyId: KeyId) => boolean = matchesKey,
	optionAliases = false,
): boolean {
	if (overlayState === "closed") return false;
	if (isKeyRelease(data)) return true;
	if (overlayState === "permission-confirm") {
		if (data.includes("\x1b[200~")) {
			if (deps.isSteeringApproval?.() === true) deps.steerComposerInput?.(data);
			else deps.openApprovalSteer?.(data);
			return true;
		}
		if (isKeyRepeat(data)) {
			if (deps.isSteeringApproval?.() === true) {
				if (!matchesKey(data, "enter") && !isEscapeKey(data)) deps.steerComposerInput?.(data);
			} else if (decodePrintableKey(data) !== undefined) {
				deps.openApprovalSteer?.(data);
			}
			return true;
		}
	}
	if (
		!isKeyRepeat(data) &&
		(deps.canToggleOwner?.() ?? true) &&
		((overlayState === "dispatch-board" && matches(data, "pancode.dispatchBoard.toggle")) ||
			(overlayState === "board" && matches(data, "pancode.board.toggle")) ||
			(overlayState === "tasks" && matches(data, "pancode.tasks.open")) ||
			(overlayState === "tree" && matches(data, "pancode.session.tree")) ||
			(overlayState === "model" && matches(data, "pancode.model.select")) ||
			(overlayState === "skills-hub" && matches(data, "pancode.hub.toggle")) ||
			(overlayState === "queue-navigator" && matches(data, "pancode.queue.open")))
	) {
		deps.closeOverlay();
		return true;
	}
	if (overlayState === "permission-confirm") {
		routePermissionOverlayKey(data, deps, matches, matchesKeyId, optionAliases);
		return true;
	}
	// Auth overlays own their Esc: the dialog backs out of a typed field before it cancels the sign-in, so the key goes
	// to the dialog like every other key.
	if (overlayState === "auth") return false;
	if (overlayState === "usage") return routeReadOnlyOverlayKey(data, deps);
	// The page is taller than a narrow terminal, so its scroll keys reach the
	// body. Everything else stays swallowed, as it always was here.
	if (overlayState === "context-view") {
		if (isScrollKey(data)) return false;
		routeReadOnlyOverlayKey(data, deps);
		return true;
	}
	// Esc is the only key the side-question overlay answers: it aborts a round
	// that is still streaming and closes one that has settled. Everything else is
	// swallowed so a keystroke cannot reach the composer behind it.
	if (overlayState === "side-question") {
		routeReadOnlyOverlayKey(data, deps);
		return true;
	}
	// The draft overlay owns the arrows, the number keys, and Esc itself.
	if (overlayState === "draft") return false;
	// The handoff review overlay owns Enter, `e`, the arrows, and Esc itself, so
	// every key goes to its own focus box rather than through the router.
	if (overlayState === "handoff-review") return false;
	// The report review owns Enter, its letter keys, the arrows and Esc; the status list is a list overlay.
	if (overlayState === "report-review" || overlayState === "report-status") return false;
	// The fleet-run approval overlay owns Enter, the arrows, and Esc itself, so
	// every key goes to its own focus box rather than through the router.
	if (overlayState === "fleet-run-approval") return false;
	// The queue navigator owns its arrows, letters, Enter and Esc.
	if (overlayState === "queue-navigator") return false;
	if (overlayState === "context-reset") return false;
	if (overlayState === "thinking-level") return false;
	if (overlayState === "tasks") return false;
	if (overlayState === "decisions") return false;
	if (overlayState === "memory") return false;
	if (overlayState === "board") {
		if (deps.startSlashCommand !== undefined && (data === "/" || decodePrintableKey(data) === "/")) {
			deps.closeOverlay();
			deps.startSlashCommand(data, "board");
			return true;
		}
		return false;
	}
	if (overlayState === "view") return false;
	if (overlayState === "model") return false;
	// The scope dialog owns Esc itself: cancelling it must leave the model where
	// it was, and a router-level close cannot say that to the caller waiting on it.
	if (overlayState === "model-scope") return false;
	// Settings owns Esc itself: its stack is sections → rows → detail, and a
	// router-level close made every Esc leave the overlay from wherever the
	// operator was, so a cancelled picker and a finished visit looked the same.
	if (overlayState === "settings") return false;
	if (overlayState === "resume") return false;
	if (overlayState === "tree") return false;
	// The snapshot list and its confirmation own their keys and Esc.
	if (overlayState === "rewind") return false;
	if (overlayState === "message-picker") return routeReadOnlyOverlayKey(data, deps);
	if (overlayState === "cwd-fallback") return false;
	if (overlayState === "ask-user") return false;
	if (
		overlayState === "help" ||
		overlayState === "extensions" ||
		overlayState === "interop" ||
		overlayState === "project-trust" ||
		overlayState === "skills-hub" ||
		overlayState === "collectives" ||
		overlayState === "arena" ||
		overlayState === "campaign" ||
		overlayState === "research"
	) {
		return false;
	}
	if (overlayState === "dispatch-board") {
		routeDispatchBoardOverlayKey(data, deps);
		return true;
	}
	// Adding an OverlayState without an explicit route is a compile error. At
	// runtime an invalid cast still fails closed by swallowing the modal input.
	overlayState satisfies never;
	return true;
}
