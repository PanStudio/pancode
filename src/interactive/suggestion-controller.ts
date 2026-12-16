// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Isolated interactive lifecycle controller for next-prompt suggestions (#55).
 *
 * Coordinates at most one non-blocking suggestion pass per completed live turn,
 * enforces epoch-based stale-result rejection and immediate invalidation on any
 * lifecycle or draft change, and exposes a non-mutating read/accept surface.
 *
 * Performs zero persistence, zero editor mutation, and imports no #56 surfaces.
 */

import type {
	NextPromptSuggestionInput,
	NextPromptSuggestionOutcome,
	NextPromptSuggestionService,
	NextPromptSuggestions,
} from "../domains/memory/index.js";
import { sanitizeSuggestionText } from "../domains/memory/index.js";

/** Named follow-up path keys produced by the suggestion service. */
export type SuggestionPathKind = keyof NextPromptSuggestions;

const SUGGESTION_ROTATION_ORDER: readonly SuggestionPathKind[] = ["recommended", "bold", "safe", "stop"];
const SUGGESTION_PATH_LABELS: Readonly<Record<SuggestionPathKind, string>> = {
	recommended: "Recommended",
	bold: "Bold",
	safe: "Safe",
	stop: "Stop",
};

/** Narrow host seam supplied by the interactive shell when wiring #55. */
export interface SuggestionControllerHost {
	readonly service: NextPromptSuggestionService;
	/** Whether suggestions are enabled in live settings/preferences. */
	readonly isEnabled: () => boolean;
	/**
	 * Whether the UI may currently display suggestions (e.g. idle, empty draft,
	 * no active overlay, and composer focus owned).
	 */
	readonly canDisplay: () => boolean;
	/** Active session identifier. */
	readonly getSessionId: () => string;
	/** Request a UI repaint when visible suggestion state changes. */
	readonly requestRender: () => void;
}

/** Completed-turn payload handed to `SuggestionController.onTurnCompleted`. */
export interface SuggestionTurnCompletedInput {
	readonly sessionId: string;
	readonly turnId: string;
	readonly input: NextPromptSuggestionInput;
	/** True when replaying or resuming a historical session turn. */
	readonly isResume?: boolean;
	/** True when the turn ended with an automatic retry pending. */
	readonly retryPending?: boolean;
}

/** Ghost-text view for the currently active inline follow-up path. */
export interface SuggestionGhostView {
	readonly sessionId: string;
	readonly turnId: string;
	readonly kind: SuggestionPathKind;
	readonly label: string;
	readonly index: number;
	readonly position: number;
	readonly total: number;
	readonly text: string;
	readonly route: { readonly connectionId: string; readonly modelId: string };
}

/** Read-only snapshot of the controller's visible lifecycle state. */
export type SuggestionControllerState =
	| { readonly status: "idle" }
	| { readonly status: "pending"; readonly sessionId: string; readonly turnId: string }
	| {
			readonly status: "ready";
			readonly sessionId: string;
			readonly turnId: string;
			readonly suggestions: NextPromptSuggestions;
			readonly route: { readonly connectionId: string; readonly modelId: string };
	  }
	| { readonly status: "disposed" };

interface InFlightRequest {
	readonly epoch: number;
	readonly sessionId: string;
	readonly turnId: string;
	readonly controller: AbortController;
}

interface ReadySuggestions {
	readonly sessionId: string;
	readonly turnId: string;
	readonly suggestions: NextPromptSuggestions;
	readonly route: { readonly connectionId: string; readonly modelId: string };
}

/**
 * Unactivated interactive suggestion lifecycle controller.
 * Keeps at most one request per completed live turn, with zero retries and zero persistence.
 */
export class SuggestionController {
	private readonly host: SuggestionControllerHost;
	private epoch = 0;
	private disposed = false;
	private inFlight: InFlightRequest | null = null;
	private ready: ReadySuggestions | null = null;
	private activeIndex = 0;
	private requestedSessionId: string | null = null;
	private readonly requestedTurnIds = new Set<string>();

	constructor(host: SuggestionControllerHost) {
		this.host = host;
	}

	/**
	 * Trigger at most one suggestion request for a completed live turn.
	 * Ignores resumed turns, retry-pending turns, disabled/undisplayable states,
	 * session mismatches, and duplicate `turnId` values within the current session.
	 */
	onTurnCompleted(turn: SuggestionTurnCompletedInput): void {
		if (this.disposed) return;
		if (turn.isResume === true || turn.retryPending === true) return;

		const sessionId = turn.sessionId.trim();
		const turnId = turn.turnId.trim();
		if (sessionId.length === 0 || turnId.length === 0) return;
		if (!this.host.isEnabled()) {
			if (this.inFlight !== null || this.ready !== null) {
				this.invalidate();
			}
			return;
		}
		if (!this.host.canDisplay()) return;
		if (this.host.getSessionId() !== sessionId) return;

		if (this.requestedSessionId !== sessionId) {
			this.requestedSessionId = sessionId;
			this.requestedTurnIds.clear();
		}
		if (this.requestedTurnIds.has(turnId)) return;
		this.requestedTurnIds.add(turnId);

		const hadVisible = this.ready !== null;
		this.epoch += 1;
		const myEpoch = this.epoch;
		if (this.inFlight !== null) {
			this.inFlight.controller.abort();
			this.inFlight = null;
		}
		this.ready = null;
		this.activeIndex = 0;

		const controller = new AbortController();
		this.inFlight = { epoch: myEpoch, sessionId, turnId, controller };
		if (hadVisible) {
			this.host.requestRender();
		}

		void this.host.service
			.request(turn.input, controller.signal)
			.then((outcome) => {
				this.handleOutcome(myEpoch, sessionId, turnId, controller, outcome);
			})
			.catch(() => {
				if (this.inFlight?.epoch === myEpoch) {
					this.inFlight = null;
				}
			});
	}

	/** Invalidate any pending or ready suggestions when a new turn starts. */
	onTurnStart(): void {
		if (this.disposed) return;
		this.invalidate();
	}

	/** Invalidate any pending or ready suggestions when a turn is aborted. */
	onTurnAborted(): void {
		if (this.disposed) return;
		this.invalidate();
	}

	/** Invalidate any pending or ready suggestions when the composer draft mutates. */
	onDraftMutation(): void {
		if (this.disposed) return;
		this.invalidate();
	}

	/** Invalidate suggestions and reset per-session turn deduplication on session change. */
	onSessionChange(nextSessionId?: string): void {
		if (this.disposed) return;
		const normalized = nextSessionId?.trim();
		if (normalized === undefined || normalized !== this.requestedSessionId) {
			this.requestedSessionId = normalized && normalized.length > 0 ? normalized : null;
			this.requestedTurnIds.clear();
		}
		this.invalidate();
	}

	/** Invalidate suggestions when live context, routes, or settings change. */
	onContextOrSettingsChange(): void {
		if (this.disposed) return;
		this.invalidate();
	}

	/** Explicitly cancel any in-flight request and clear ready suggestions. */
	cancel(): void {
		if (this.disposed) return;
		this.invalidate();
	}

	/** Permanently dispose the controller, aborting in-flight work and clearing state. */
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.requestedSessionId = null;
		this.requestedTurnIds.clear();
		this.invalidate();
	}

	/** Return the currently visible ghost suggestion (active rotated path), or null. */
	getVisibleGhost(): SuggestionGhostView | null {
		const ready = this.currentVisibleReady();
		if (ready === null) return null;
		return this.buildGhostView(ready);
	}

	/**
	 * Advance inline rotation to the next follow-up path (`recommended` -> `bold` -> `safe` -> `stop` -> `recommended`).
	 * Performs zero model calls and returns null when no suggestion is currently visible.
	 */
	rotateNext(): SuggestionGhostView | null {
		return this.rotateBy(1);
	}

	/**
	 * Move inline rotation to the previous follow-up path (`recommended` -> `stop` -> `safe` -> `bold` -> `recommended`).
	 * Performs zero model calls and returns null when no suggestion is currently visible.
	 */
	rotatePrev(): SuggestionGhostView | null {
		return this.rotateBy(-1);
	}

	/** Return a copy of all four visible follow-up paths, or null. */
	getVisiblePaths(): NextPromptSuggestions | null {
		const ready = this.currentVisibleReady();
		if (ready === null) return null;
		return { ...ready.suggestions };
	}

	/**
	 * Accept the currently visible rotated ghost suggestion (including `stop`) for editing only:
	 * invalidates controller state and returns the sanitized string without mutating any editor or sending.
	 */
	acceptGhost(): string | null {
		const ready = this.currentVisibleReady();
		if (ready === null) return null;
		const kind = SUGGESTION_ROTATION_ORDER[this.activeIndex] ?? "recommended";
		return this.acceptPath(kind);
	}

	/**
	 * Accept one visible follow-up path: invalidates controller state and returns
	 * the sanitized string without mutating any editor or sending.
	 */
	acceptPath(kind: SuggestionPathKind): string | null {
		const ready = this.currentVisibleReady();
		if (ready === null) return null;
		const text = sanitizeSuggestionText(ready.suggestions[kind]);
		this.invalidate();
		return text;
	}

	/** Return the current read-only controller state snapshot. */
	getState(): SuggestionControllerState {
		if (this.disposed) return { status: "disposed" };
		const ready = this.currentVisibleReady();
		if (ready !== null) {
			return {
				status: "ready",
				sessionId: ready.sessionId,
				turnId: ready.turnId,
				suggestions: { ...ready.suggestions },
				route: { ...ready.route },
			};
		}
		if (
			this.inFlight !== null &&
			this.host.isEnabled() &&
			this.host.canDisplay() &&
			this.host.getSessionId() === this.inFlight.sessionId
		) {
			return {
				status: "pending",
				sessionId: this.inFlight.sessionId,
				turnId: this.inFlight.turnId,
			};
		}
		return { status: "idle" };
	}

	private handleOutcome(
		myEpoch: number,
		sessionId: string,
		turnId: string,
		controller: AbortController,
		outcome: NextPromptSuggestionOutcome,
	): void {
		if (this.inFlight?.epoch === myEpoch) {
			this.inFlight = null;
		}
		if (this.disposed) return;
		if (this.epoch !== myEpoch) return;
		if (controller.signal.aborted) return;
		if (outcome.status !== "ready") return;
		if (!this.host.isEnabled() || !this.host.canDisplay()) return;
		if (this.host.getSessionId() !== sessionId) return;

		const recommended = sanitizeSuggestionText(outcome.suggestions.recommended);
		const bold = sanitizeSuggestionText(outcome.suggestions.bold);
		const safe = sanitizeSuggestionText(outcome.suggestions.safe);
		const stop = sanitizeSuggestionText(outcome.suggestions.stop);
		if (recommended === null || bold === null || safe === null || stop === null) return;

		this.ready = {
			sessionId,
			turnId,
			suggestions: { recommended, bold, safe, stop },
			route: {
				connectionId: outcome.route.connectionId,
				modelId: outcome.route.modelId,
			},
		};
		this.activeIndex = 0;
		this.host.requestRender();
	}

	private rotateBy(step: 1 | -1): SuggestionGhostView | null {
		const ready = this.currentVisibleReady();
		if (ready === null) return null;
		const total = SUGGESTION_ROTATION_ORDER.length;
		this.activeIndex = (this.activeIndex + step + total) % total;
		this.host.requestRender();
		return this.buildGhostView(ready);
	}

	private buildGhostView(ready: ReadySuggestions): SuggestionGhostView {
		const kind = SUGGESTION_ROTATION_ORDER[this.activeIndex] ?? "recommended";
		return {
			sessionId: ready.sessionId,
			turnId: ready.turnId,
			kind,
			label: SUGGESTION_PATH_LABELS[kind],
			index: this.activeIndex,
			position: this.activeIndex + 1,
			total: SUGGESTION_ROTATION_ORDER.length,
			text: ready.suggestions[kind],
			route: { ...ready.route },
		};
	}

	private currentVisibleReady(): ReadySuggestions | null {
		if (this.disposed) return null;
		if (!this.host.isEnabled()) {
			if (this.inFlight !== null || this.ready !== null) {
				this.invalidate();
			}
			return null;
		}
		if (this.ready === null) return null;
		if (!this.host.canDisplay()) return null;
		if (this.host.getSessionId() !== this.ready.sessionId) return null;
		return this.ready;
	}

	private invalidate(): void {
		this.epoch += 1;
		const changed = this.ready !== null;
		if (this.inFlight !== null) {
			this.inFlight.controller.abort();
			this.inFlight = null;
		}
		this.host.service.cancel();
		this.ready = null;
		this.activeIndex = 0;
		if (changed) {
			this.host.requestRender();
		}
	}
}
