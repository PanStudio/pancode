// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared activity and status mark helpers for thread headers and dispatch boards.
 */
import type { TurnSurfaceState } from "../core/views/surface-state.js";
import type { ThreadRow, ThreadState } from "../domains/session/thread-contract.js";
import type { DispatchBoardRow } from "./dispatch-row-model.js";
import type { RailMark } from "./theme/glyphs.js";

const GOAL_STATE_MARK: Readonly<Record<ThreadState, RailMark>> = {
	"Needs you": "waiting",
	Active: "working",
	Parked: "parked",
	Settled: "done",
	Archived: "archived",
};

/**
 * A goal's lead mark. Another goal is Active only while work runs in it; the current goal is Active by being open
 * here, so it reads as working only on a live run or `turn` in flight, as needs you while `turn` waits on the
 * operator, and otherwise as idle. Only the current goal's caller passes `turn`.
 */
export function goalMark(row: ThreadRow, turn: TurnSurfaceState = "idle"): RailMark {
	if (turn === "waiting" || row.state === "Needs you") return "waiting";
	if (turn === "working") return "working";
	if (row.state === "Active" && row.current && row.activeRuns === 0) return "idle";
	return GOAL_STATE_MARK[row.state];
}

/**
 * True only when a running worker is parked on an operator-owned approval/input
 * request (never a worker's quiet `waiting` model/inter-tool phase).
 */
export function rowNeedsInput(row: Pick<DispatchBoardRow, "status" | "progress">): boolean {
	if (row.status !== "running") return false;
	if (row.progress?.awaitingApproval !== true) return false;
	const window = row.progress.approvalWindow;
	return window === undefined || (window.decider === "operator" && window.owner === undefined);
}
