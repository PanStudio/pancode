// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync } from "node:fs";
import { recordedSessionIds } from "../../engine/session.js";
import { deleteLedger, ledgerDir, normalizeLedgerId } from "../agentives/index.js";
import { forkParentSessionId } from "./fork-journal.js";

const MAX_FORK_DEPTH = 64;

/**
 * Remove the agent ledgers a deleted session leaves nothing to read (D12, D16). Its own ledger goes, and so does each
 * deleted ancestor's it alone still kept, unless a recorded session descends from it: a fork reads its ancestors'
 * ledgers frozen at the fork turn. Sessionless and fleet-root ledgers are never named here. Call once the session's
 * directory is gone.
 */
export async function pruneSessionLedgers(stateDir: string, sessionId: string): Promise<void> {
	const recorded = recordedSessionIds(stateDir);
	if (recorded === null) return;
	const parentOf = (id: string): string | null => {
		try {
			return forkParentSessionId(stateDir, id);
		} catch {
			return null;
		}
	};
	const candidates = new Set<string>();
	for (let id: string | null = sessionId; id !== null && !recorded.has(id) && candidates.size < MAX_FORK_DEPTH; ) {
		if (candidates.has(id)) break;
		candidates.add(id);
		id = parentOf(id);
	}
	for (const id of candidates) if (!existsSync(ledgerDir(normalizeLedgerId(id)))) candidates.delete(id);
	// A recorded ancestor keeps its own descent, so each recorded session walks up only through deleted ones.
	for (const survivor of recorded) {
		if (candidates.size === 0) return;
		const seen = new Set<string>();
		for (let id = parentOf(survivor); id !== null && !recorded.has(id) && !seen.has(id) && seen.size < MAX_FORK_DEPTH; ) {
			seen.add(id);
			candidates.delete(id);
			id = parentOf(id);
		}
	}
	for (const id of candidates) await deleteLedger(normalizeLedgerId(id));
}
