// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { OverlayHandle } from "../engine/tui.js";
import type { OverlayState } from "./overlay-key-routing.js";

/** An overlay and the state its keys route by. The handle is null while the overlay is being built. */
interface OverlayPanel {
	readonly state: OverlayState;
	readonly handle: OverlayHandle | null;
}

/**
 * What holds the screen. An overlay that is over never holds it again, on top or underneath, and one overlay ending
 * never takes down another.
 */
type OverlayScreen =
	| { readonly top: "closed" }
	| { readonly top: "panel"; readonly panel: OverlayPanel }
	| { readonly top: "permission"; readonly handle: OverlayHandle; readonly under: OverlayPanel | null };

type OverlayScreenEvent =
	/** An opener takes the screen, then hands over the overlay it built. */
	| { readonly type: "opened"; readonly state: OverlayState }
	| { readonly type: "mounted"; readonly handle: OverlayHandle | null }
	| { readonly type: "permission"; readonly handle: OverlayHandle }
	/** One overlay is over, wherever it is; `to` takes its place. */
	| { readonly type: "over"; readonly handle: OverlayHandle; readonly to: OverlayPanel | null }
	/** Whatever is on top leaves. */
	| { readonly type: "closed" };

const CLOSED: OverlayScreen = { top: "closed" };

const panelOnTop = (panel: OverlayPanel | null): OverlayScreen => (panel === null ? CLOSED : { top: "panel", panel });

/** Returns `screen` itself for an event it refuses. Only a refused permission prompt is reported: its caller retries. */
function nextOverlayScreen(screen: OverlayScreen, event: OverlayScreenEvent): OverlayScreen {
	switch (event.type) {
		// Openers ask for a closed screen first, so nothing opens over an unanswered prompt.
		case "opened":
			if (screen.top === "permission") return screen;
			return panelOnTop({ state: event.state, handle: screen.top === "panel" ? screen.panel.handle : null });
		case "mounted":
			return screen.top === "panel" ? panelOnTop({ state: screen.panel.state, handle: event.handle }) : screen;
		case "permission":
			if (screen.top === "permission") return screen;
			return { top: "permission", handle: event.handle, under: screen.top === "panel" ? screen.panel : null };
		// An overlay that already left, or was replaced, has nothing to give up.
		case "over":
			if (screen.top === "panel" && screen.panel.handle === event.handle) return panelOnTop(event.to);
			if (screen.top === "permission" && screen.under?.handle === event.handle) return { ...screen, under: event.to };
			return screen;
		case "closed":
			return screen.top === "permission" ? panelOnTop(screen.under) : CLOSED;
	}
}

interface OverlayTransitionsDeps {
	stopDispatchBoardTicker: () => void;
	renderContextIsland: () => void;
	renderTaskIsland: () => void;
	requestRender: () => void;
	cancelPendingAskUser: () => boolean;
	cancelAuth: () => void;
	onPermissionOverlayClosed: () => void;
	/**
	 * Runs after any overlay has closed and the state is back to `closed`. The
	 * permission lifecycle uses it to re-present a call that parked while this
	 * overlay held the screen; nothing else re-attempts that dialog.
	 */
	onOverlayClosed?: () => void;
	/**
	 * Whether an overlay a permission prompt interrupted still has something to
	 * show. One that does not is put away when the prompt closes instead of coming
	 * back: a queue navigator the run drained behind the card would otherwise
	 * return empty and take the keys the operator typed next for the composer.
	 */
	restorable?: (state: OverlayState) => boolean;
}

export interface OverlayTransitions {
	state: OverlayState;
	handle: OverlayHandle | null;
	/** Raise a permission prompt while preserving the modal it interrupted. */
	showPermission(handle: OverlayHandle): boolean;
	/**
	 * An overlay is over, on top or underneath a permission prompt: `to` takes its
	 * place, or nothing does. The caller hides `from`.
	 */
	replace?(from: OverlayHandle, to: OverlayPanel | null): void;
	close(): void;
	/** Hide both the active overlay and any overlay paused underneath a permission prompt. */
	dispose?(): void;
}

export function createOverlayTransitions(deps: OverlayTransitionsDeps): Required<OverlayTransitions> {
	let screen = CLOSED;

	const stateOf = (at: OverlayScreen): OverlayState =>
		at.top === "panel" ? at.panel.state : at.top === "permission" ? "permission-confirm" : "closed";

	/** The ask-user and auth lifecycles leave without `close`, so the hook fires here for them. */
	const move = (event: OverlayScreenEvent): void => {
		const from = screen;
		screen = nextOverlayScreen(from, event);
		if (from.top !== "closed" && screen.top === "closed") deps.onOverlayClosed?.();
	};

	return {
		get state() {
			return stateOf(screen);
		},
		set state(next) {
			move(next === "closed" ? { type: "closed" } : { type: "opened", state: next });
		},
		get handle() {
			return screen.top === "panel" ? screen.panel.handle : screen.top === "permission" ? screen.handle : null;
		},
		set handle(next) {
			move({ type: "mounted", handle: next });
		},
		showPermission(handle) {
			const from = screen;
			screen = nextOverlayScreen(from, { type: "permission", handle });
			return screen !== from;
		},
		replace(from, to) {
			move({ type: "over", handle: from, to });
		},
		close,
		dispose() {
			const leaving = screen;
			screen = CLOSED;
			deps.stopDispatchBoardTicker();
			if (leaving.top === "panel") leaving.panel.handle?.hide();
			if (leaving.top !== "permission") return;
			leaving.handle.hide();
			leaving.under?.handle?.hide();
		},
	};

	function close(): void {
		const leaving = screen;
		if (leaving.top === "closed") return;
		if (leaving.top === "panel") {
			if (leaving.panel.state === "ask-user" && deps.cancelPendingAskUser()) return;
			if (leaving.panel.state === "auth") {
				deps.cancelAuth();
				return;
			}
		}
		screen = nextOverlayScreen(leaving, { type: "closed" });
		if (screen.top === "panel" && deps.restorable?.(screen.panel.state) === false) {
			screen.panel.handle?.hide();
			screen = CLOSED;
		}
		const restored = screen.top === "panel" ? screen.panel.handle : null;
		if (screen.top === "closed") deps.stopDispatchBoardTicker();
		if (leaving.top === "permission") {
			leaving.handle.hide();
			deps.onPermissionOverlayClosed();
		} else {
			leaving.panel.handle?.hide();
			deps.onOverlayClosed?.();
		}
		restored?.focus();
		deps.renderContextIsland();
		deps.renderTaskIsland();
		deps.requestRender();
	}
}
