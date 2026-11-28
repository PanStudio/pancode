// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ProtectedArtifact } from "../safety/protected-artifacts.js";
import type { ProtectedArtifactEntry, ProtectedArtifactEntryArtifact } from "./entries.js";

export interface ProtectedArtifactEntryContext {
	parentTurnId: string | null;
	toolName?: string;
	toolCallId?: string;
	runId?: string;
	correlationId?: string;
}

export type ProtectedArtifactEntryInput = Omit<ProtectedArtifactEntry, "turnId" | "timestamp"> & {
	turnId?: string;
	timestamp?: string;
};

export function protectedArtifactEntryFromArtifact(
	artifact: ProtectedArtifact,
	context: ProtectedArtifactEntryContext,
): ProtectedArtifactEntryInput {
	const entry: ProtectedArtifactEntryInput = {
		kind: "protectedArtifact",
		parentTurnId: context.parentTurnId,
		action: "protect",
		artifact: artifactSnapshot(artifact),
	};
	if (context.toolName !== undefined) entry.toolName = context.toolName;
	if (context.toolCallId !== undefined) entry.toolCallId = context.toolCallId;
	if (context.runId !== undefined) entry.runId = context.runId;
	if (context.correlationId !== undefined) entry.correlationId = context.correlationId;
	return entry;
}

function artifactSnapshot(artifact: ProtectedArtifact): ProtectedArtifactEntryArtifact {
	const snapshot: ProtectedArtifactEntryArtifact = {
		path: artifact.path,
		protectedAt: artifact.protectedAt,
		reason: artifact.reason,
		source: artifact.source,
	};
	if (artifact.validationCommand !== undefined) snapshot.validationCommand = artifact.validationCommand;
	if (artifact.validationExitCode !== undefined) snapshot.validationExitCode = artifact.validationExitCode;
	return snapshot;
}
