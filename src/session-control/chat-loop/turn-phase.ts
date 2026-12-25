// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type ChatLoopPhaseState, nextTurnPhase, type TurnPhase, type TurnPhaseEvent } from "../turn-state.js";

export type TurnPhaseListener = (next: TurnPhase, prev: TurnPhase) => void;

/** The words a command that needs the session at rest opens its refusal with, or false when it may run. */
export function turnInFlight({ kind }: TurnPhase): string | false {
	if (kind === "idle") return false;
	return kind === "waiting" ? "a continuation is counting down and Esc ends it" : "a turn is in flight";
}

/** The one writer of the turn phase, with the two brackets that keep its counts and the observers that render it. */
export function createTurnPhase(state: ChatLoopPhaseState) {
	const phaseListeners = new Set<TurnPhaseListener>();
	const moveTurn = (event: TurnPhaseEvent): void => {
		const prev = state.phase;
		const next = nextTurnPhase(prev, event);
		if (next === prev) return;
		state.phase = next;
		for (const listener of phaseListeners) {
			try {
				listener(next, prev);
			} catch {
				// Phase observers are presentation only and cannot fail a turn.
			}
		}
	};
	/** Hold a consumed prompt until the returned release, which admission and settlement may both call. */
	const holdPrompt = (): (() => void) => {
		moveTurn("prompt_held");
		let held = true;
		return () => {
			if (held) moveTurn("prompt_released");
			held = false;
		};
	};
	/**
	 * Run something as a submit. `activeSubmit` covers every one still going: a steer returns at once, and replacing the
	 * record with it let an interrupt or a shutdown stop waiting while the live run was still persisting.
	 */
	const trackSubmit = (submit: () => Promise<void>): Promise<void> => {
		const prior = state.activeSubmit;
		moveTurn("submit_opened");
		const run = submit().finally(() => moveTurn("submit_closed"));
		state.activeSubmit = Promise.all([prior, run.catch(() => {})]).then(() => {});
		return run;
	};
	/**
	 * Resolves a task after nothing is out any more, so each submit has first told its caller how it ended. A caller
	 * checks the phase again, since another turn may start at once.
	 */
	const whenIdle = (): Promise<void> =>
		new Promise((resolve) => {
			const listener: TurnPhaseListener = (next) => {
				if (next.kind !== "idle") return;
				phaseListeners.delete(listener);
				setImmediate(resolve);
			};
			phaseListeners.add(listener);
			listener(state.phase, state.phase);
		});
	return { phaseListeners, moveTurn, holdPrompt, trackSubmit, whenIdle };
}
