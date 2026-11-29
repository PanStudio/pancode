// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { basename, dirname } from "node:path";
import { UnreadableSessionError } from "../../../engine/session.js";
import { isSessionEntry, SESSION_ENTRY_KINDS, type SessionEntry } from "../entries.js";

const SAFE_SESSION_ID = /^[\w-]{1,128}$/u;

function sessionIdFromLedgerPath(filePath: string): string | null {
	const file = basename(filePath);
	if (file !== "current.jsonl" && file !== "current.jsonl.tmp") return null;
	const id = basename(dirname(filePath));
	return SAFE_SESSION_ID.test(id) ? id : null;
}

function describeUnreadableEntry(raw: unknown): string {
	if (!raw || typeof raw !== "object") return "missing kind discriminant";
	const kind = (raw as { kind?: unknown }).kind;
	if (typeof kind !== "string") return "missing kind discriminant";
	if ((SESSION_ENTRY_KINDS as readonly string[]).includes(kind)) return `invalid ${kind} entry`;
	return "unrecognized entry kind";
}

/** Fixed-category reason for an unreadable ledger entry; never quotes ledger content. */
function unreadableSessionEntryReason(raw: unknown): string {
	return `session ledger contains an unreadable entry (${describeUnreadableEntry(raw)})`;
}

/** Full error message naming the unreadable ledger path and the working removal command. */
export function formatUnreadableSessionEntryError(filePath: string, raw: unknown, sessionId?: string): string {
	const id = sessionId ?? sessionIdFromLedgerPath(filePath);
	const removeCommand = id ? `pancode session remove ${id}` : "pancode session remove <id>";
	return `${unreadableSessionEntryReason(raw)}: ${filePath}. Remove it with \`${removeCommand}\`.`;
}

/**
 * Validate session ledger records and return the structured entry sequence.
 * The session header is removed by engine readers before this collector runs.
 */
export function collectSessionEntries(
	turns: ReadonlyArray<unknown>,
	filePath: string,
	sessionId?: string,
): SessionEntry[] {
	const resolvedId = sessionId ?? sessionIdFromLedgerPath(filePath) ?? undefined;
	const out: SessionEntry[] = [];
	for (const raw of turns) {
		if (!isSessionEntry(raw)) {
			throw new UnreadableSessionError(
				filePath,
				unreadableSessionEntryReason(raw),
				formatUnreadableSessionEntryError(filePath, raw, resolvedId),
				resolvedId,
			);
		}
		out.push(raw);
	}
	return out;
}
