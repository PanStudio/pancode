// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { PancodeKeybinding } from "../domains/config/keybindings.js";
import { decodePrintableKey, isKeyRelease, isKeyRepeat, type KeyId, matchesKey } from "../engine/tui.js";
import type { DispatchTakeoverScroll } from "./dispatch-feed-stream.js";
import { backOutOneLayer } from "./escape-layers.js";
import { pageVerb, SCROLL_PAGE } from "./overlay-frame.js";
import {
	MUTATION_PREVIEW_KEY,
	PERMISSION_COPY_ACTION,
	PERMISSION_STOP_KEY,
	PERMISSION_TERMS_KEY,
	permissionEscapeLayers,
	REVIEW_CONFIRM_KEY,
} from "./permission-hint.js";

export type OverlayState =
	| "closed"
	| "permission-confirm"
	| "dispatch-board"
	| "collectives"
	| "contests"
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
	| "job-card"
	| "routes"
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
	| "prompt-preview"
	| "prompt-template"
	| "handoff-review"
	| "report-review"
	| "report-status"
	| "fleet-run-approval"
	| "queue-navigator"
	| "panes-manager"
	| "tour"
	| "whats-new";

interface PermissionOverlayKeyDeps {
	cancelPermission: () => void;
	confirmPermission: () => void;
	stopTurnFromPermission: () => void;
	/**
	 * Whether the card opened too recently for Enter to be an answer to it. A
	 * key already on its way (a double tap, two Enters in one read, an Enter
	 * meant for the overlay the card interrupted) must not allow a call the
	 * operator has not seen. Deny and stop still act at once.
	 */
	isPermissionSettling?: () => boolean;
	/** A standing-grant review is open over the card (keys spec row A); Esc returns to the card through `cancelPermission`. */
	isReviewingPermission?: () => boolean;
	/** The review's own confirmation, a fresh `y`; the lifecycle revalidates the card before it allows. */
	confirmReviewedPermission?: () => void;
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
	/** Current selection identity (hidden tab id or run id) so fresh Up knows whether `selectPreviousDispatch` moved. */
	selectedDispatchKey?: () => string | null;
	selectPreviousDispatch: () => void;
	selectNextDispatch: () => void;
	selectDispatchEdge?: (edge: "first" | "last") => void;
	steerSelectedDispatch: () => void;
	cancelSelectedDispatch: () => void;
	/** Whether a cancel/close confirmation is currently armed on the selected run or hidden tab. */
	isCancelArmed?: () => boolean;
	/** First `x` asks: false arms the selected run and holds the key; true means it was armed, so cancel. */
	confirmCancelSelectedDispatch?: () => boolean;
	/** Any key other than `x` keeps the run. */
	disarmCancelSelectedDispatch?: () => void;
	/** `h`, and `o` and `x` on a hidden tab's row (#63): true when the window's tabs took the key. */
	dispatchWindowTabKey?: (data: string) => boolean;
	/** Open or close the selected run's worker-progress detail. */
	toggleSelectedDispatchDetail: () => void;
	/** Whether the selected run's detail is open, so Esc folds it before it closes the board. */
	isSelectedDispatchDetailOpen?: () => boolean;
	scrollSelectedDispatchDetail?: (direction: -1 | 1) => void;
	/** Full-panel chronological `feed.jsonl` takeover inside Agents (`Enter`/`Right` on an open detail opens it, `Esc`/`Left`/`Backspace` returns). */
	isDispatchTakeoverOpen?: () => boolean;
	openDispatchTakeover?: () => boolean;
	closeDispatchTakeover?: () => void;
	scrollDispatchTakeover?: (action: DispatchTakeoverScroll) => void;
	toggleDispatchTakeoverTask?: () => void;
	/** Inline steer/reply input bar inside the Agents hub (`Space`). */
	isInlineSteerOpen?: () => boolean;
	openInlineSteer?: () => void;
	handleInlineSteerInput?: (data: string) => void;
	/** `c` swaps the board for the Collectives view beside it; absent, the key does nothing here. */
	openCollectives?: () => void;
	/** `r` marks every failure the board lists read. */
	markDispatchFailuresRead?: () => void;
	/** `o` opens the selected run in a window tab; absent outside a PanCode window with tab control. */
	openSelectedDispatchTab?: () => void;
	/** `p` pops the Agents board out into a floating pane; absent outside a PanCode window with floating panes. */
	popOutDispatchBoard?: () => void;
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

/** Pure permission overlay key router: returns true when the input was consumed. */
function routePermissionOverlayKey(
	data: string,
	deps: PermissionOverlayKeyDeps,
	matches: (data: string, id: PancodeKeybinding) => boolean,
	matchesKeyId: (data: string, keyId: KeyId) => boolean,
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
	// Under a review only its own keys act: `y` allows, Esc goes back to the card (cancelPermission closes the review
	// rather than denying), Alt+X still stops. Enter, the key that opened it, and every other key do nothing, so a held
	// or repeated Enter can never grant the wider scope, and typing does not open the steer.
	if (deps.isReviewingPermission?.() === true) {
		if (isEscapeKey(data)) deps.cancelPermission();
		else if (matchesKey(data, REVIEW_CONFIRM_KEY) && !isKeyRepeat(data)) deps.confirmReviewedPermission?.();
		else if (matchesKeyId(data, PERMISSION_STOP_KEY)) deps.stopTurnFromPermission();
		return true;
	}
	if (matchesKey(data, "enter") && !isKeyRelease(data)) {
		if (!(deps.isPermissionSettling?.() ?? false)) deps.confirmPermission();
		return true;
	}
	// Reading the mutation is the one thing this dialog does that is not an
	// answer, so it toggles rather than navigating away: Enter and Alt+X keep
	// their meanings the whole time the mutation is on screen. Esc puts the
	// details away first, because an operator backing out of a view they opened
	// means to go back, not to deny; the card is then as it was and a second Esc
	// denies. A card with nothing local to inspect leaves the key inert.
	if (
		matches(data, PERMISSION_COPY_ACTION) &&
		!isKeyRelease(data) &&
		(deps.canCopyPermissionCommand?.() ?? false) &&
		deps.copyPermissionCommand
	) {
		deps.copyPermissionCommand();
		return true;
	}
	if (
		matchesKeyId(data, MUTATION_PREVIEW_KEY) &&
		!isKeyRelease(data) &&
		(deps.canInspectMutation?.() ?? false) &&
		deps.toggleMutationInspection
	) {
		deps.toggleMutationInspection();
		return true;
	}
	if (
		matchesKeyId(data, PERMISSION_TERMS_KEY) &&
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

/**
 * Pure overlay key router for the Agents hub (`dispatch-board`) on the page grammar (`pageVerb`): the list, a run's
 * detail in place and the run's full feed are three layers, Enter or Right goes one in and Left, Backspace or Esc one out.
 */
function routeDispatchBoardOverlayKey(data: string, deps: DispatchBoardOverlayKeyDeps): boolean {
	if (deps.isInlineSteerOpen?.() === true) {
		if (isKeyRelease(data)) return false;
		deps.handleInlineSteerInput?.(data);
		return true;
	}
	if (isKeyRelease(data)) return false;
	const wasCancelArmed = deps.isCancelArmed?.() === true;
	if (!matchesKey(data, "x")) deps.disarmCancelSelectedDispatch?.();
	if (deps.dispatchWindowTabKey?.(data) === true) return true;
	const takeover = deps.isDispatchTakeoverOpen?.() === true;
	const detail = deps.isSelectedDispatchDetailOpen?.() === true;
	const verb = isEscapeKey(data) ? "out" : pageVerb(data);
	if (verb === "out") {
		if (takeover) deps.closeDispatchTakeover?.();
		else if (detail) deps.toggleSelectedDispatchDetail();
		else if (isEscapeKey(data) || (!wasCancelArmed && matchesKey(data, "left") && !isKeyRepeat(data))) {
			deps.closeOverlay();
		}
	} else if (verb === "select" || verb === "in") {
		if (!detail) deps.toggleSelectedDispatchDetail();
		else if (!takeover) deps.openDispatchTakeover?.();
	} else if (takeover && verb !== null && TAKEOVER_SCROLL[verb] !== undefined) {
		deps.scrollDispatchTakeover?.(TAKEOVER_SCROLL[verb]);
	} else if (takeover && data === "t") deps.toggleDispatchTakeoverTask?.();
	else if (detail && (verb === "pageUp" || verb === "pageDown")) {
		deps.scrollSelectedDispatchDetail?.(verb === "pageUp" ? -1 : 1);
	} else if (!takeover && (verb === "first" || verb === "last")) deps.selectDispatchEdge?.(verb);
	else if (!takeover && (verb === "up" || verb === "down")) {
		if (verb === "up") {
			const canCloseOnUnmovedUp =
				!detail &&
				!wasCancelArmed &&
				matchesKey(data, "up") &&
				!isKeyRepeat(data) &&
				deps.selectedDispatchKey !== undefined;
			const before = canCloseOnUnmovedUp ? deps.selectedDispatchKey?.() : undefined;
			deps.selectPreviousDispatch();
			if (canCloseOnUnmovedUp && deps.selectedDispatchKey?.() === before) deps.closeOverlay();
		} else {
			deps.selectNextDispatch();
		}
	} else if (verb === "toggle" && deps.openInlineSteer !== undefined) deps.openInlineSteer();
	else if (matchesKey(data, "m")) deps.steerSelectedDispatch();
	else if (matchesKey(data, "x")) {
		if (deps.confirmCancelSelectedDispatch?.() !== false) deps.cancelSelectedDispatch();
	} else if (takeover) return false;
	else if (deps.openCollectives !== undefined && matchesKey(data, "c")) deps.openCollectives();
	else if (deps.markDispatchFailuresRead !== undefined && matchesKey(data, "r")) deps.markDispatchFailuresRead();
	else if (deps.openSelectedDispatchTab !== undefined && matchesKey(data, "o")) deps.openSelectedDispatchTab();
	else if (deps.popOutDispatchBoard !== undefined && matchesKey(data, "p")) deps.popOutDispatchBoard();
	else return false;
	return true;
}

/** How each grammar move scrolls the run's full feed. */
const TAKEOVER_SCROLL: Partial<Record<string, DispatchTakeoverScroll>> = {
	up: -1,
	down: 1,
	pageUp: "pageUp",
	pageDown: "pageDown",
	first: "top",
	last: "bottom",
};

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

type OverlayKeyRoute =
	| "closed"
	| "permission"
	| "dispatch-board"
	| "read-only"
	| "read-only-scroll"
	| "read-only-swallow"
	| "focus-owner";

/** Every OverlayState must be classified here; adding a state fails to compile until routed. */
const OVERLAY_KEY_ROUTE: Record<OverlayState, OverlayKeyRoute> = {
	closed: "closed",
	"permission-confirm": "permission",
	"dispatch-board": "dispatch-board",
	usage: "read-only",
	"message-picker": "read-only",
	"context-view": "read-only-scroll",
	"whats-new": "read-only-scroll",
	"side-question": "read-only-swallow",
	collectives: "focus-owner",
	contests: "focus-owner",
	auth: "focus-owner",
	"context-reset": "focus-owner",
	"thinking-level": "focus-owner",
	tasks: "focus-owner",
	decisions: "focus-owner",
	memory: "focus-owner",
	board: "focus-owner",
	view: "focus-owner",
	model: "focus-owner",
	"job-card": "focus-owner",
	routes: "focus-owner",
	settings: "focus-owner",
	resume: "focus-owner",
	tree: "focus-owner",
	rewind: "focus-owner",
	"cwd-fallback": "focus-owner",
	"ask-user": "focus-owner",
	help: "focus-owner",
	extensions: "focus-owner",
	interop: "focus-owner",
	"project-trust": "focus-owner",
	"skills-hub": "focus-owner",
	draft: "focus-owner",
	"prompt-preview": "focus-owner",
	"prompt-template": "focus-owner",
	"handoff-review": "focus-owner",
	"report-review": "focus-owner",
	"report-status": "focus-owner",
	"fleet-run-approval": "focus-owner",
	"queue-navigator": "focus-owner",
	"panes-manager": "focus-owner",
	tour: "focus-owner",
};

export function routeOverlayKey(
	data: string,
	overlayState: OverlayState,
	deps: OverlayKeyDeps,
	matches: (data: string, id: PancodeKeybinding) => boolean,
	matchesKeyId: (data: string, keyId: KeyId) => boolean = matchesKey,
): boolean {
	if (overlayState === "closed") return false;
	if (isKeyRelease(data)) return true;
	if (overlayState === "permission-confirm") {
		// A paste or a held key under a review is nobody's answer.
		if (deps.isReviewingPermission?.() === true && (data.includes("\x1b[200~") || isKeyRepeat(data))) return true;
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
		((overlayState === "tree" && matches(data, "pancode.session.tree")) ||
			(overlayState === "model" && matches(data, "pancode.model.select")) ||
			(overlayState === "skills-hub" && matches(data, "pancode.hub.toggle")) ||
			(overlayState === "queue-navigator" && matches(data, "pancode.queue.open")) ||
			(overlayState === "panes-manager" && matches(data, "pancode.panes.open")))
	) {
		deps.closeOverlay();
		return true;
	}
	// Both open by themselves at startup, so text typed over them is a message for the composer: the page leaves, the key goes on.
	if (
		(overlayState === "tour" || overlayState === "whats-new") &&
		(data.includes("\x1b[200~") || isPrintableInput(data))
	) {
		deps.closeOverlay();
		return false;
	}
	const route = OVERLAY_KEY_ROUTE[overlayState];
	switch (route) {
		case "closed":
			return false;
		case "permission":
			routePermissionOverlayKey(data, deps, matches, matchesKeyId);
			return true;
		case "dispatch-board":
			routeDispatchBoardOverlayKey(data, deps);
			return true;
		case "read-only":
			return routeReadOnlyOverlayKey(data, deps);
		case "read-only-scroll":
			// The page is taller than a narrow terminal, so its scroll keys reach the
			// body. Everything else stays swallowed, as it always was here.
			if (isScrollKey(data)) return false;
			if (overlayState === "whats-new" && matchesKey(data, "enter")) {
				// What's new closes on Enter as well as Esc (#54).
				deps.closeOverlay();
				return true;
			}
			routeReadOnlyOverlayKey(data, deps);
			return true;
		case "read-only-swallow":
			// Esc is the only key the side-question overlay answers: it aborts a round
			// that is still streaming and closes one that has settled. Everything else is
			// swallowed so a keystroke cannot reach the composer behind it.
			routeReadOnlyOverlayKey(data, deps);
			return true;
		case "focus-owner":
			return false;
		default:
			// At runtime an invalid cast still fails closed by swallowing the modal input.
			route satisfies never;
			return true;
	}
}
