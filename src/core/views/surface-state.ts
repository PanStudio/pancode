// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The one set of states a tab, pane, session or run shows (#65). The window's tab strip, the side rail and a worker
 * tab each used their own names for the same five things; every reader now takes the state from here and keeps only
 * how it draws it. Browser-safe.
 */

import type { RunLifecycleView } from "./run-lifecycle.js";

/** `waiting` is waiting on the person; `done` and `failed` say how the last work ended. */
export const SURFACE_STATES = ["idle", "working", "waiting", "done", "failed"] as const;
export type SurfaceState = (typeof SURFACE_STATES)[number];

export const SURFACE_MARKS = { idle: "○", working: "●", waiting: "!", done: "✓", failed: "✗" } as const;

export function isSurfaceState(value: string | undefined): value is SurfaceState {
	return SURFACE_STATES.some((state) => state === value);
}

/** A session's own turn in the same set: in flight, parked on the person, or neither. */
export type TurnSurfaceState = Extract<SurfaceState, "idle" | "working" | "waiting">;

/** The state in words, wherever a list spells it out beside the mark. */
export function surfaceStateWords(state: SurfaceState): string {
	return state === "waiting" ? "waiting for input" : state;
}

/**
 * A session's state from the lane state its heartbeat publishes. One that publishes none, such as a headless run, is
 * working; one that ended reads as done.
 */
export function sessionSurfaceState(
	lane: "idle" | "working" | "awaiting-approval" | "awaiting-answer" | "ended" | undefined,
): SurfaceState {
	if (lane === "awaiting-approval" || lane === "awaiting-answer") return "waiting";
	if (lane === "idle") return "idle";
	return lane === "ended" ? "done" : "working";
}

/**
 * A dispatched run's state from its lifecycle view: it waits while an ask is parked on the person, a stopped one is
 * idle, and it ends done only when it ended clean.
 */
export function runSurfaceState(view: RunLifecycleView, needsInput: boolean, clean = true): SurfaceState {
	if (view === "done") return clean ? "done" : "failed";
	if (view === "failed") return "failed";
	if (view === "stopped") return "idle";
	return needsInput ? "waiting" : "working";
}
