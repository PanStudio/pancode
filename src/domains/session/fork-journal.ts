// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { assertSafeId } from "../../core/safe-id.js";
import { readSessionMeta } from "../../engine/session.js";
import { readCallJournalSync } from "../telemetry/call-journal.js";
import { telemetrySessionDirectory } from "../telemetry/index.js";

/**
 * The session a session was forked from, or null for a root. Read from its meta.json, and once that session was
 * deleted, from the one session.forked record its telemetry journal keeps, so a fork's ancestor chain still reaches
 * past a deleted middle session (FL-14). Throws when neither source can say.
 */
export function forkParentSessionId(stateDir: string, sessionId: string): string | null {
	try {
		return (readSessionMeta(sessionId) as { parentSessionId?: string | null }).parentSessionId ?? null;
	} catch (metaError) {
		assertSafeId(sessionId, "session");
		const { records } = readCallJournalSync(telemetrySessionDirectory(stateDir, sessionId), ["session.forked"]);
		const forked = records.flatMap(({ record }) => (record.k === "session.forked" ? [record.data.parentSessionId] : []));
		if (forked.length !== 1 || forked[0] === undefined) throw metaError;
		return forked[0];
	}
}
