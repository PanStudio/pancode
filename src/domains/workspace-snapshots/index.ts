// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
export type { WriteSpan } from "./outside-changes.js";
export type { RewindRef, SnapshotPin } from "./pins.js";
export type {
	RewindKept,
	RewindOutcome,
	RewindPlan,
	SnapshotDifferences,
	WorkspaceSnapshotRecord,
	WorkspaceSnapshots,
} from "./store.js";
export {
	AFTER_REQUEST_MS,
	consumePendingRewindNote,
	createWorkspaceSnapshots,
	pruneWorkspaceSnapshots,
	workspaceSnapshotRepositoryPresent,
} from "./store.js";
