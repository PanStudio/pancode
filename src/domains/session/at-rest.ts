// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Session verbs for a process that holds no session open: `pancode session rename|rm` (SPEC L3, 6.7). A fresh
 * CLI process cannot see another process's open session through the session domain, so every mutation checks the
 * owner in meta.json and the live registry first and refuses one held elsewhere.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { withStateFileLockSync } from "../../core/state-file-lock.js";
import { pancodeStateDir } from "../../core/xdg.js";
import {
	findSessionDir,
	noteSessionDeleted,
	type PancodeSessionOwner,
	readSessionMeta,
	SESSION_FILE_MODE,
	sessionPaths,
} from "../../engine/session.js";
import {
	liveSessionRefusal,
	registeredLiveOwner,
	SessionLiveError,
	sessionLiveOwner,
} from "../../lib/heartbeat/live-owner.js";
import type { SessionEntryInput, SessionMeta } from "./contract.js";
import type { SessionEntry, SessionInfoEntry } from "./entries.js";
import { downgradeLookbackForEntry } from "./lookback.js";
import { newTurnId } from "./manager.js";
import { appendEntryToSessionFile, readSessionMetaLenient, removeSessionDirectory } from "./tree/manager.js";

/** Sessions whose `parentSessionId` names `sessionId`, in any workspace. */
function listSessionChildren(sessionId: string): string[] {
	const root = join(pancodeStateDir(), "sessions");
	if (!existsSync(root)) return [];
	const children: string[] = [];
	for (const bucket of readdirSync(root, { withFileTypes: true })) {
		if (!bucket.isDirectory()) continue;
		for (const session of readdirSync(join(root, bucket.name), { withFileTypes: true })) {
			if (!session.isDirectory()) continue;
			try {
				const meta = JSON.parse(readFileSync(join(root, bucket.name, session.name, "meta.json"), "utf8")) as {
					id?: unknown;
					parentSessionId?: unknown;
				};
				if (meta.parentSessionId === sessionId && typeof meta.id === "string") children.push(meta.id);
			} catch {
				// A missing or malformed meta.json (a removed session) names no parent.
			}
		}
	}
	return children.sort();
}

/**
 * Name a session at rest under its state lock. Returns the owner and writes nothing when another process holds
 * the session open; the name lands in the ledger and in meta.json together (#443).
 */
export function renameSessionAtRest(sessionId: string, name: string): PancodeSessionOwner | null {
	const metaPath = sessionPaths(readSessionMeta(sessionId)).meta;
	return withStateFileLockSync(metaPath, () => {
		const meta = readSessionMeta(sessionId) as SessionMeta;
		const owner = sessionLiveOwner(meta);
		if (owner) return owner;
		writeSessionName(sessionId, metaPath, meta, name);
		return null;
	});
}

/**
 * Name a session this process does not hold, such as another conversation an ACP client labels. Refuses a session
 * held open by another live process so its writer cannot overwrite metadata or diverge from the ledger; otherwise
 * the name lands in meta.json as well as the ledger (#443).
 */
export function nameOtherSession(sessionId: string, name: string): void {
	const owner = renameSessionAtRest(sessionId, name);
	if (owner) throw new SessionLiveError(liveSessionRefusal(sessionId, owner));
}

/**
 * Append a structured entry to a session at rest under its state lock.
 * Returns false without writing when another live process owns the session
 * (SPEC L3) so its writer cannot diverge from the file.
 */
export function appendSessionEntryAtRest(sessionId: string, input: SessionEntryInput): boolean {
	const metaPath = sessionPaths(readSessionMeta(sessionId)).meta;
	return withStateFileLockSync(metaPath, () => {
		const meta = readSessionMeta(sessionId) as SessionMeta;
		if (sessionLiveOwner(meta)) return false;
		const entry = {
			...input,
			turnId: input.turnId ?? newTurnId(),
			timestamp: input.timestamp ?? new Date().toISOString(),
		} as SessionEntry;
		appendEntryToSessionFile(sessionId, entry);
		const nextLookback = downgradeLookbackForEntry(meta.lookback, entry, {
			atRest: true,
			endedAt: meta.endedAt,
		});
		if (nextLookback !== null) {
			meta.lookback = nextLookback;
			safeResourceWrite(metaPath, JSON.stringify(meta, null, 2), { mode: SESSION_FILE_MODE });
		}
		return true;
	});
}

/** The ledger's name entry and meta.json's name, written together under the caller's state lock (#443). */
function writeSessionName(sessionId: string, metaPath: string, meta: SessionMeta, name: string): void {
	const entry: SessionInfoEntry = {
		kind: "sessionInfo",
		turnId: newTurnId(),
		parentTurnId: null,
		timestamp: new Date().toISOString(),
		name,
	};
	appendEntryToSessionFile(sessionId, entry);
	const trimmed = name.trim();
	if (trimmed) meta.name = trimmed;
	else delete meta.name;
	safeResourceWrite(metaPath, JSON.stringify(meta, null, 2), { mode: SESSION_FILE_MODE });
}

type SessionRemovalRefusal =
	| { readonly kind: "live"; readonly owner: PancodeSessionOwner }
	| { readonly kind: "children"; readonly children: ReadonlyArray<string> }
	| { readonly kind: "unended" };

/** Why `session remove` must not remove this session: a live owner, forks naming it as parent, or an ownerless unended record. */
export function sessionRemovalRefusal(sessionId: string): SessionRemovalRefusal | null {
	const metaPath = join(findSessionDir(sessionId), "meta.json");
	const meta = readSessionMetaLenient(metaPath);
	const owner =
		meta !== null
			? sessionLiveOwner({
					id: sessionId,
					endedAt: typeof meta.endedAt === "string" || meta.endedAt === null ? meta.endedAt : null,
					...(meta.owner ? { owner: meta.owner } : {}),
				})
			: registeredLiveOwner(sessionId);
	if (owner) return { kind: "live", owner };
	const children = listSessionChildren(sessionId);
	if (children.length > 0) return { kind: "children", children };
	if (meta !== null && meta.endedAt === null && meta.owner === undefined) return { kind: "unended" };
	return null;
}

/**
 * Remove a session at rest. The tombstone runs under the session's state lock and re-checks ownership
 * without reading `current.jsonl`, so a resume that claimed the session after {@link sessionRemovalRefusal}
 * read it still wins, and unreadable sessions still delete cleanly.
 */
export function removeSessionAtRest(sessionId: string): void {
	removeSessionDirectory(sessionId);
	noteSessionDeleted(sessionId);
}
