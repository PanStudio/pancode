// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared activity helpers for the dispatch boards.
 */
import type { DispatchBoardRow } from "./dispatch-row-model.js";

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
