// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** The protected-artifact state a session's `protectedArtifact` entries fold to, taken by timestamp, then turn, then position. */

import type { ProtectedArtifactEntry, ProtectedArtifactEntryArtifact, SessionEntry } from "../session/entries.js";
import { type ProtectedArtifact, type ProtectedArtifactState, protectArtifact } from "./protected-artifacts.js";

function protectedArtifactFromSessionEntry(entry: ProtectedArtifactEntry): ProtectedArtifact {
	return protectedArtifactFromSnapshot(entry.artifact);
}

export function protectedArtifactStateFromSessionEntries(entries: ReadonlyArray<SessionEntry>): ProtectedArtifactState {
	let state: ProtectedArtifactState = { artifacts: [] };
	const protectedEntries = entries
		.map((entry, index) => ({ entry, index }))
		.filter((item): item is { entry: ProtectedArtifactEntry; index: number } => item.entry.kind === "protectedArtifact")
		.sort(compareProtectedEntryPositions);
	for (const item of protectedEntries) {
		if (item.entry.action !== "protect") continue;
		state = protectArtifact(state, protectedArtifactFromSessionEntry(item.entry));
	}
	return state;
}

function protectedArtifactFromSnapshot(snapshot: ProtectedArtifactEntryArtifact): ProtectedArtifact {
	const artifact: ProtectedArtifact = {
		path: snapshot.path,
		protectedAt: snapshot.protectedAt,
		reason: snapshot.reason,
		source: snapshot.source,
	};
	if (snapshot.validationCommand !== undefined) artifact.validationCommand = snapshot.validationCommand;
	if (snapshot.validationExitCode !== undefined) artifact.validationExitCode = snapshot.validationExitCode;
	return artifact;
}

function compareProtectedEntryPositions(
	left: { entry: ProtectedArtifactEntry; index: number },
	right: { entry: ProtectedArtifactEntry; index: number },
): number {
	return (
		compareStrings(left.entry.timestamp, right.entry.timestamp) ||
		compareStrings(left.entry.turnId, right.entry.turnId) ||
		left.index - right.index
	);
}

function compareStrings(left: string, right: string): number {
	if (left < right) return -1;
	if (left > right) return 1;
	return 0;
}
