// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { forgetExtensionSessionState } from "../../../core/extension-session-files.js";
import { scheduleProviderCheckpointPrune } from "../../../core/provider-checkpoint.js";
import { withStateFileLockSync } from "../../../core/state-file-lock.js";
import { pancodeStateDir } from "../../../core/xdg.js";
import {
	appendSessionFileEntry,
	findSessionDir,
	openSession,
	type PancodeSessionMeta,
	type PancodeSessionWriter,
	readSessionMeta,
	type SessionTreeNode,
	sessionHeaderIssue,
	sessionPaths,
	UnreadableSessionError,
} from "../../../engine/session.js";
import { localSessionWriter } from "../../../lib/heartbeat/heartbeat.js";
import { liveSessionOwner, registeredLiveOwner } from "../../../lib/heartbeat/live-owner.js";
import { removeSessionTelemetryDirectory } from "../../telemetry/index.js";
import { collectSessionEntries } from "../compaction/session-entries.js";
import type { SessionMeta } from "../contract.js";
import type { SessionEntry, SessionInfoEntry } from "../entries.js";
import { pruneSessionLedgers } from "../ledger-retention.js";
import { forgetCachedListing } from "../listing-cache.js";

/**
 * Domain-level tree-file helpers. Operates directly on the on-disk artifacts
 * the engine writer owns (`current.jsonl`, `meta.json`) for the
 * non-current session cases that the higher-level SessionContract methods
 * need: /tree rendering for arbitrary sessions, at-rest session updates, and
 * deleteSession removal.
 *
 * For the *current* session, writes flow through `SessionManagerState.writer`
 * (via manager.appendEntry / checkpoint). This module only handles the
 * off-loaded paths.
 */

export interface ResolvedLabel {
	label: string;
	timestamp: string;
}

interface SessionTreeFileBundle {
	sessionId: string;
	meta: SessionMeta;
	nodes: SessionTreeNode[];
	entries: SessionEntry[];
	labels: Map<string, ResolvedLabel>;
}

/**
 * Load the derived turn tree for an arbitrary session plus the resolved labels.
 * Uses the engine reader (openSession) so we do not re-implement its
 * session-directory lookup.
 */
export function readTreeBundle(sessionId: string): SessionTreeFileBundle {
	const reader = openSession(sessionId);
	const meta = reader.meta() as SessionMeta;
	const paths = sessionPaths(meta);
	if (existsSync(paths.current)) {
		const headerIssue = sessionHeaderIssue(reader.fileEntries(), paths.current, meta.id);
		if (headerIssue !== null) {
			throw new UnreadableSessionError(paths.current, headerIssue.reason, headerIssue.message, meta.id);
		}
	}
	const nodes = [...reader.tree()];
	const entries = collectSessionEntries(reader.turns(), paths.current, meta.id);
	const labels = resolveLabelMap(entries);
	return { sessionId, meta, nodes, entries, labels };
}

/**
 * Scan rich entries for SessionInfoEntry label markers. Last-wins by
 * timestamp (ISO8601 strings sort lexicographically for same-format inputs).
 * Empty-string label acts as a tombstone: it is stored with its timestamp
 * so that subsequent older-timestamp label sets do not resurrect the label.
 * Consumers treat `label === ""` as "no label".
 */
function resolveLabelMap(entries: ReadonlyArray<SessionEntry>): Map<string, ResolvedLabel> {
	const out = new Map<string, ResolvedLabel>();
	for (const entry of entries) {
		const info = labelFields(entry);
		if (!info) continue;
		const existing = out.get(info.targetTurnId);
		if (existing && existing.timestamp > info.timestamp) continue;
		if (info.label === undefined || info.label === "") {
			out.set(info.targetTurnId, { label: "", timestamp: info.timestamp });
			continue;
		}
		out.set(info.targetTurnId, { label: info.label, timestamp: info.timestamp });
	}
	return out;
}

function labelFields(entry: SessionEntry): { targetTurnId: string; timestamp: string; label?: string } | null {
	if (entry.kind === "label") return entry;
	if (entry.kind !== "sessionInfo") return null;
	const info = entry as SessionInfoEntry;
	if (!info.targetTurnId) return null;
	const out: { targetTurnId: string; timestamp: string; label?: string } = {
		targetTurnId: info.targetTurnId,
		timestamp: info.timestamp,
	};
	if (info.label !== undefined) out.label = info.label;
	return out;
}

/**
 * Append a single SessionEntry line to an arbitrary session's
 * `current.jsonl`. Used by at-rest session updates (such as naming another
 * session); the current-session case goes through the engine writer.
 */
export function appendEntryToSessionFile(sessionId: string, entry: SessionEntry): void {
	const meta = readSessionMeta(sessionId);
	const paths = sessionPaths(meta);
	appendSessionFileEntry(paths.current, entry);
}

/**
 * Destructively remove the entire session directory (current.jsonl,
 * meta.json, plus any sidecars the engine adds in future) and
 * what extensions and its agent ledgers kept for the session under the state directory.
 * Used by deleteSession.
 */
export function removeSessionDirectory(sessionId: string, closing?: PancodeSessionWriter): void {
	const dir = tombstoneSession(sessionId, closing);
	const stateDir = pancodeStateDir();
	// The record is already gone under the claim lock; removal needs no lock.
	rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
	rmSync(join(stateDir, "memory", "banks", `${sessionId}.json`), { force: true });
	removeSessionTelemetryDirectory(stateDir, sessionId);
	forgetCachedListing(basename(dirname(dir)), sessionId);
	forgetExtensionSessionState(stateDir, sessionId);
	// An undeletable ledger stays; nothing reads it once no session descends from it.
	void pruneSessionLedgers(stateDir, sessionId).catch(() => {});
	scheduleProviderCheckpointPrune();
}

/** Read `meta.json` without failing on malformed JSON or missing version fields. */
export function readSessionMetaLenient(metaPath: string): Partial<PancodeSessionMeta> | null {
	try {
		const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Partial<PancodeSessionMeta>)
			: null;
	} catch {
		return null;
	}
}

/**
 * Tombstone variant: rename `meta.json` to `meta.deleted.json` so
 * `listSessionsForCwd` (which filters on existence of meta.json) drops
 * the session from history without touching the transcript files.
 * Resume can still target the session id directly via manual recovery.
 * Runs under the same meta lock resume claims ownership with, and refuses
 * a session whose owner is still alive or whose unended record names no owner,
 * so a concurrent resume cannot lose its ledger. Never reads `current.jsonl`.
 * Only this bundle's parked writer can give up its own claim, before its close starts publishing files.
 */
function tombstoneSession(sessionId: string, closing?: PancodeSessionWriter): string {
	const dir = findSessionDir(sessionId);
	const metaPath = join(dir, "meta.json");
	return withStateFileLockSync(metaPath, () => {
		const meta = readSessionMetaLenient(metaPath);
		const owner =
			meta &&
			liveSessionOwner({
				endedAt: typeof meta.endedAt === "string" ? meta.endedAt : null,
				...(meta.owner ? { owner: meta.owner } : {}),
			});
		const peer = localSessionWriter(sessionId, closing);
		const held =
			peer ||
			(owner && (!closing || owner.host !== hostname() || owner.pid !== process.pid)) ||
			registeredLiveOwner(sessionId);
		// A successor owns the ledger: our parked writer must not seal it on the next tick.
		if (held && !peer?.fenced) closing?.fence();
		if (held || closing?.publishingClose || (meta?.endedAt === null && meta.owner === undefined)) {
			throw new Error(`session.deleteSession: session ${sessionId} may still be open`);
		}
		if (existsSync(metaPath)) renameSync(metaPath, join(dir, "meta.deleted.json"));
		closing?.fence();
		return dir;
	});
}
