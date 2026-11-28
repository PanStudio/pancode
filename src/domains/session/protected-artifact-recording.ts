// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ProtectedArtifactProtectEvent } from "../safety/protected-artifacts-registration.js";
import type { SessionContract } from "./contract.js";
import type { SessionEntry } from "./entries.js";
import {
	clearPendingProtectedArtifact,
	reconcilePendingProtectedArtifacts,
	stagePendingProtectedArtifact,
} from "./protected-artifact-journal.js";
import { protectedArtifactEntryFromArtifact } from "./protected-artifacts.js";

/** The current session's entries once pending protections are reconciled into them; none without a session. */
export function protectedArtifactEntriesForCurrentSession(session: SessionContract): ReadonlyArray<SessionEntry> {
	const meta = session.current();
	if (!meta) return [];
	reconcilePendingProtectedArtifacts(session);
	return session.readEntries();
}

export function appendProtectedArtifactRegistryEvent(
	session: SessionContract | undefined,
	event: ProtectedArtifactProtectEvent,
): void {
	const current = session?.current();
	if (session === undefined || current === null || current === undefined) {
		throw new Error("no active session is available for protected artifact persistence");
	}
	const pending = stagePendingProtectedArtifact(current.id, event);
	session.appendEntry(
		protectedArtifactEntryFromArtifact(event.artifact, {
			parentTurnId: event.turnId ?? null,
			toolName: event.toolName,
			...(event.toolCallId !== undefined ? { toolCallId: event.toolCallId } : {}),
			...(event.runId !== undefined ? { runId: event.runId } : {}),
			...(event.correlationId !== undefined ? { correlationId: event.correlationId } : {}),
		}),
	);
	if (session.flushAppends === undefined) {
		throw new Error("session does not expose the durable append flush required by protected artifact persistence");
	}
	session.flushAppends();
	clearPendingProtectedArtifact(pending);
}
