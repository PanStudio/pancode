// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type Dirent, existsSync, readdirSync, readFileSync, realpathSync, type Stats, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { withStateFileLockSync } from "../../core/state-file-lock.js";
import { pancodeStateDir } from "../../core/xdg.js";
import {
	cwdHash,
	defaultSessionJsonlWarning,
	formatUnreadableSessionMessage,
	type PancodeSessionOwner,
	readSessionFileEntries,
	readSessionMeta,
	readSessionMetaFile,
	SESSION_FILE_MODE,
	sessionHeaderIssue,
	UnreadableSessionError,
} from "../../engine/session.js";
import { type LiveSessionView, listLiveSessions, ownerOnThisHost } from "../../lib/heartbeat/heartbeat.js";
import { liveSessionOwner, sessionLiveOwner } from "../../lib/heartbeat/live-owner.js";
import { collectSessionEntries } from "./compaction/session-entries.js";
import type { SessionListing, SessionMeta, UnreadableSession } from "./contract.js";
import { resolveSessionCwd } from "./cwd-fallback.js";
import {
	isSessionHeader,
	type LabelEntry,
	latestLedgerSessionName,
	type SessionEntry,
	type SessionInfoEntry,
} from "./entries.js";
import { readLedgerAhead } from "./entries-index.js";
import { sessionActivityAt } from "./home-entries.js";
import { type ListingCache, type ListingFacts, openListingCache } from "./listing-cache.js";
import { ownedSessionState, readCurrentEntries } from "./manager.js";
import { payloadText } from "./message-projection.js";
import { resumedSessionRoute } from "./resumed-route.js";

function ledgerReadFailureReason(error: unknown): string {
	const code = (error as NodeJS.ErrnoException | null)?.code;
	return typeof code === "string" && /^[A-Z0-9_]{2,24}$/u.test(code)
		? `session ledger could not be read (${code})`
		: "session ledger could not be read";
}

function unreadableActivityAt(currentPath: string, metaPath: string, meta?: Partial<SessionMeta> | null): string {
	return (
		readMtimeIso(currentPath) ??
		(typeof meta?.endedAt === "string" ? meta.endedAt : null) ??
		(typeof meta?.createdAt === "string" ? meta.createdAt : null) ??
		readMtimeIso(metaPath) ??
		new Date(0).toISOString()
	);
}

function makeUnreadable(
	id: string,
	cwd: string,
	dir: string,
	path: string,
	reason: string,
	currentPath: string,
	metaPath: string,
	meta?: Partial<SessionMeta> | null,
): { kind: "unreadable"; entry: UnreadableSession } {
	return {
		kind: "unreadable",
		entry: { id, cwd, dir, path, reason, lastActivityAt: unreadableActivityAt(currentPath, metaPath, meta) },
	};
}

function readListingEntry(
	cwd: string,
	sessionDir: string,
	dirName: string,
	cache: ListingCache,
	opening = false,
): { kind: "skip" } | { kind: "session"; meta: SessionMeta } | { kind: "unreadable"; entry: UnreadableSession } {
	const metaPath = join(sessionDir, "meta.json");
	const currentPath = join(sessionDir, "current.jsonl");
	if (!existsSync(metaPath)) return { kind: "skip" };
	try {
		if (!statSync(metaPath).isFile()) return { kind: "skip" };
	} catch {
		return makeUnreadable(
			dirName,
			cwd,
			sessionDir,
			metaPath,
			"session metadata could not be read",
			currentPath,
			metaPath,
		);
	}
	const read = readSessionMetaFile(metaPath, dirName);
	if (!read.ok) {
		const entryCwd = typeof read.partial?.cwd === "string" && read.partial.cwd.length > 0 ? read.partial.cwd : cwd;
		return makeUnreadable(read.id, entryCwd, sessionDir, read.path, read.reason, currentPath, metaPath, read.partial);
	}
	const meta = read.meta as SessionMeta;
	try {
		enrichMetaForListing(meta, currentPath, cache, opening);
		return { kind: "session", meta };
	} catch (error) {
		return makeUnreadable(
			meta.id,
			meta.cwd,
			sessionDir,
			error instanceof UnreadableSessionError ? error.path : currentPath,
			error instanceof UnreadableSessionError ? error.reason : ledgerReadFailureReason(error),
			currentPath,
			metaPath,
			meta,
		);
	}
}

/**
 * Walks `pancodeStateDir()/sessions/<cwdHash>/` reading each session independently.
 * Readable sessions return in `sessions` and unreadable ones in `unreadable`,
 * both sorted newest activity first, so one broken session never hides or breaks the rest.
 */
export function listSessionListing(cwd: string): SessionListing {
	const hash = cwdHash(cwd);
	const dir = join(pancodeStateDir(), "sessions", hash);
	if (!existsSync(dir)) return { sessions: [], unreadable: [] };
	const sessions: SessionMeta[] = [];
	const unreadable: UnreadableSession[] = [];
	const cache = openListingCache(hash);
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const item = readListingEntry(cwd, join(dir, entry.name), entry.name, cache);
		if (item.kind === "session") sessions.push(item.meta);
		else if (item.kind === "unreadable") unreadable.push(item.entry);
	}
	cache.save(new Set(sessions.map((meta) => meta.id)));
	sessions.sort((a, b) => {
		const aKey = a.lastActivityAt ?? a.createdAt ?? "";
		const bKey = b.lastActivityAt ?? b.createdAt ?? "";
		return aKey === bKey ? 0 : aKey > bKey ? -1 : 1;
	});
	unreadable.sort((a, b) =>
		a.lastActivityAt === b.lastActivityAt ? a.id.localeCompare(b.id) : a.lastActivityAt > b.lastActivityAt ? -1 : 1,
	);
	return { sessions, unreadable };
}

/**
 * Every readable session of any workspace that `accept` takes, enriched as a listing row. Only a `meta.json` whose text
 * holds one of `ids` is parsed and only an accepted session costs its transcript, so the walk stays flat as sessions
 * and their transcripts grow.
 */
export function listSessionsNaming(ids: readonly string[], accept: (meta: SessionMeta) => boolean): SessionMeta[] {
	const root = join(pancodeStateDir(), "sessions");
	const found: SessionMeta[] = [];
	const folders = (dir: string): string[] =>
		existsSync(dir)
			? readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? [entry.name] : []))
			: [];
	for (const bucket of folders(root)) {
		let cache: ListingCache | undefined;
		for (const name of folders(join(root, bucket))) {
			const sessionDir = join(root, bucket, name);
			const metaPath = join(sessionDir, "meta.json");
			try {
				const text = readFileSync(metaPath, "utf8");
				if (!ids.some((id) => text.includes(id))) continue;
			} catch {
				// A directory without a readable meta.json is not a recorded session.
				continue;
			}
			const read = readSessionMetaFile(metaPath, name);
			if (!read.ok || !accept(read.meta as SessionMeta)) continue;
			cache ??= openListingCache(bucket);
			const item = readListingEntry(read.meta.cwd, sessionDir, name, cache);
			if (item.kind === "session") found.push(item.meta);
		}
		cache?.save();
	}
	return found;
}

export interface WorkspaceSessionEntry {
	id: string;
	cwd: string;
	saved: SessionMeta | null;
	live: LiveSessionView | null;
	owner: PancodeSessionOwner | null;
	lastActivityAt: string;
}

export interface WorkspaceSessionListing {
	cwd: string;
	sessions: WorkspaceSessionEntry[];
	unreadable: UnreadableSession[];
	malformed: string[];
}

export function canonicalDirOrResolve(path: string, base?: string): string {
	const resolved = base !== undefined ? resolve(base, path) : resolve(path);
	try {
		return realpathSync(resolved);
	} catch {
		return resolved;
	}
}

/**
 * One deduplicated list of live and saved sessions for a canonical workspace directory, shared by
 * `pancode session list --cwd ... --include-saved` and the GUI history adapter so both surfaces agree on
 * session identity, liveness and saved/live deduplication.
 */
export function listWorkspaceSessions(cwd: string): WorkspaceSessionListing {
	const canonicalCwd = canonicalDirOrResolve(cwd);
	const listed = listSessionListing(canonicalCwd);
	const liveListed = listLiveSessions();
	const cwdMatches = new Map<string, boolean>();
	const belongsToWorkspace = (recordedCwd: string): boolean => {
		const cached = cwdMatches.get(recordedCwd);
		if (cached !== undefined) return cached;
		let match = false;
		try {
			match = realpathSync(resolve(canonicalCwd, recordedCwd)) === canonicalCwd;
		} catch {
			// A recorded directory that no longer resolves cannot belong to this workspace.
		}
		cwdMatches.set(recordedCwd, match);
		return match;
	};
	const liveById = new Map<string, LiveSessionView>();
	for (const view of liveListed.sessions) {
		if (canonicalDirOrResolve(view.record.cwd) !== canonicalCwd) continue;
		liveById.set(view.record.id, view);
	}
	const entries = new Map<string, WorkspaceSessionEntry>();
	for (const meta of listed.sessions) {
		if (!belongsToWorkspace(meta.cwd)) continue;
		const live = liveById.get(meta.id) ?? null;
		const liveAlive = live !== null && ownerOnThisHost(live) !== "gone";
		const owner: PancodeSessionOwner | null = liveAlive
			? { host: live.record.host, pid: live.record.pid, birth: live.record.birth }
			: sessionLiveOwner(meta);
		const savedAt = sessionActivityAt(meta);
		const liveAt = liveAlive ? live.record.at || live.record.startedAt : "";
		const lastActivityAt = liveAt > savedAt ? liveAt : savedAt;
		entries.set(meta.id, {
			id: meta.id,
			cwd: canonicalCwd,
			saved: meta,
			live: liveAlive ? live : null,
			owner,
			lastActivityAt,
		});
	}
	for (const view of liveById.values()) {
		if (entries.has(view.record.id)) continue;
		if (ownerOnThisHost(view) === "gone") continue;
		const { record } = view;
		entries.set(record.id, {
			id: record.id,
			cwd: canonicalCwd,
			saved: null,
			live: view,
			owner: { host: record.host, pid: record.pid, birth: record.birth },
			lastActivityAt: record.at || record.startedAt,
		});
	}
	const sessions = [...entries.values()].sort((a, b) =>
		a.lastActivityAt === b.lastActivityAt ? a.id.localeCompare(b.id) : a.lastActivityAt > b.lastActivityAt ? -1 : 1,
	);
	const unreadable = listed.unreadable.filter((entry) => belongsToWorkspace(entry.cwd));
	return { cwd: canonicalCwd, sessions, unreadable, malformed: liveListed.malformed };
}

/**
 * Walks `pancodeStateDir()/sessions/<cwdHash>/` and returns every readable session meta
 * for the given cwd, sorted by last-activity descending (newest activity
 * first). Falls back to createdAt when no entries carry timestamps.
 */
export function listSessionsForCwd(cwd: string): SessionMeta[] {
	return listSessionListing(cwd).sessions;
}

/**
 * Walks `pancodeStateDir()/sessions/<cwdHash>/` and returns every readable session's
 * metadata for `cwd`, newest activity first, reading `meta.json` only (one read per
 * directory; ENOENT/unreadable skipped; never opening or statting `current.jsonl`).
 */
export function listSessionMetasForCwd(cwd: string): SessionMeta[] {
	const dir = join(pancodeStateDir(), "sessions", cwdHash(cwd));
	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const sessions: SessionMeta[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const read = readSessionMetaFile(join(dir, entry.name, "meta.json"), entry.name);
		if (!read.ok) continue;
		const meta = read.meta as SessionMeta;
		meta.lastActivityAt = meta.endedAt ?? meta.createdAt;
		sessions.push(meta);
	}
	sessions.sort((a, b) => {
		const aKey = a.lastActivityAt ?? a.createdAt ?? "";
		const bKey = b.lastActivityAt ?? b.createdAt ?? "";
		return aKey === bKey ? 0 : aKey > bKey ? -1 : 1;
	});
	return sessions;
}

/**
 * Lightweight session selectors for `cwd`, read from `meta.json` and directory names only
 * (never opening or parsing `current.jsonl`). Includes unreadable sessions so `session remove`
 * can target and delete them without parsing their ledger.
 */
export function listSessionTargetsForCwd(cwd: string): Array<{ id: string; name?: string }> {
	const dir = join(pancodeStateDir(), "sessions", cwdHash(cwd));
	if (!existsSync(dir)) return [];
	const targets: Array<{ id: string; name?: string }> = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const metaPath = join(dir, entry.name, "meta.json");
		if (!existsSync(metaPath)) continue;
		try {
			if (!statSync(metaPath).isFile()) continue;
			const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<SessionMeta> | null;
			const id = typeof parsed?.id === "string" && parsed.id.length > 0 ? parsed.id : entry.name;
			const name = typeof parsed?.name === "string" ? parsed.name : undefined;
			targets.push({ id, ...(name !== undefined ? { name } : {}) });
		} catch {
			// Malformed or unreadable metadata still identifies the directory for removal.
			targets.push({ id: entry.name });
		}
	}
	return targets;
}

/**
 * Resolves a session id, a unique prefix of one, or a session name among the sessions recorded for `cwd`. Exact id and
 * prefix lookups read only each meta.json so they stay flat as other conversations grow (Astra r8-1); a name lookup
 * also checks ledgers whose metadata may lag (unclosed sessions or ledgers modified at or after meta.json) to recover
 * interrupted renames. An exact id wins over any prefix, and no match returns the input unchanged for the resume to
 * refuse. Only an ambiguous prefix or name pays for {@link listSessionsForCwd}, which lists the candidates in the
 * picker's last-activity order.
 */
export function resolveSessionIdForCwd(cwd: string, idOrPrefix: string): string | { ambiguous: string[] } {
	const dir = join(pancodeStateDir(), "sessions", cwdHash(cwd));
	if (!existsSync(dir)) return idOrPrefix;
	const matches: string[] = [];
	// A session name, the way `/resume` resolves one (SPEC L3, C13), from meta.json, which every rename stamps (#443).
	const named = new Set<string>();
	const staleCandidates: Array<{ id: string; currentPath: string; metaMtimeNs: bigint; endedAt: unknown }> = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const sessionDir = join(dir, entry.name);
		const metaPath = join(sessionDir, "meta.json");
		let id: unknown;
		let name: unknown;
		let endedAt: unknown;
		let metaMtimeNs: bigint;
		try {
			const info = statSync(metaPath, { bigint: true });
			if (!info.isFile()) continue;
			metaMtimeNs = info.mtimeNs;
			const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<SessionMeta> | null;
			id = meta?.id;
			name = meta?.name;
			endedAt = meta?.endedAt;
		} catch {
			// A missing or malformed meta.json is not a recorded session, as in listSessionsForCwd.
			continue;
		}
		if (typeof id !== "string") continue;
		if (id === idOrPrefix) return id;
		if (id.startsWith(idOrPrefix)) matches.push(id);
		if (name === idOrPrefix) named.add(id);
		staleCandidates.push({ id, currentPath: join(sessionDir, "current.jsonl"), metaMtimeNs, endedAt });
	}
	if (matches.length === 0) {
		// Reconcile interrupted renames only during name lookup (never on exact ids or id prefixes),
		// and only for sessions whose metadata could lag the ledger: unclosed sessions or ledgers
		// modified at or after meta.json.
		for (const candidate of staleCandidates) {
			if (!existsSync(candidate.currentPath)) continue;
			if (candidate.endedAt !== null) {
				let ledgerMtimeNs: bigint;
				try {
					ledgerMtimeNs = statSync(candidate.currentPath, { bigint: true }).mtimeNs;
				} catch {
					// A vanished or unreadable ledger cannot reconcile metadata.
					continue;
				}
				if (ledgerMtimeNs < candidate.metaMtimeNs) continue;
			}
			let fileEntries: ReadonlyArray<unknown>;
			try {
				fileEntries = readSessionFileEntries(candidate.currentPath, { onWarning: () => {} });
			} catch {
				// Skip unreadable ledgers so name resolution falls back to meta.json.
				continue;
			}
			if (sessionHeaderIssue(fileEntries, candidate.currentPath, candidate.id) !== null) continue;
			const ledgerName = latestLedgerSessionName(fileEntries);
			if (!ledgerName.found) continue;
			if (ledgerName.name === idOrPrefix) named.add(candidate.id);
			else named.delete(candidate.id);
		}
		if (named.size === 1) return [...named][0] as string;
		if (named.size === 0) return idOrPrefix;
		matches.push(...named);
	}
	if (matches.length === 1) return matches[0] as string;
	const candidates = new Set(matches);
	const readable = listSessionsForCwd(cwd).flatMap((meta) => (candidates.has(meta.id) ? [meta.id] : []));
	if (readable.length === 1 && readable[0]) return readable[0];
	return { ambiguous: readable.length > 0 ? readable : matches };
}

/**
 * The session whose full id is `id`, from any workspace, when its recorded directory is gone (C199). Every resume
 * selector lists one workspace's sessions, so a session whose directory was deleted or renamed is listed by none; an
 * exact id still reaches it here, and the resume then offers Continue / Fork here. A session of another directory that
 * still exists is not returned: it resumes from that directory.
 */
export function sessionWithMissingCwd(id: string): SessionMeta | null {
	let meta: SessionMeta;
	try {
		meta = readSessionMeta(id) as SessionMeta;
	} catch {
		return null;
	}
	return meta.id === id && !resolveSessionCwd(meta).ok ? meta : null;
}

/**
 * One session's row of {@link listSessionListing}, read the same way but without parsing the other ledgers of `cwd`,
 * so `/resume <id>` costs one transcript instead of every transcript in the project. For a session about to be opened:
 * the open takes over the transcript this read (`readLedgerAhead`).
 */
export function sessionListingFor(cwd: string, id: string): SessionListing {
	const hash = cwdHash(cwd);
	const cache = openListingCache(hash);
	const item = readListingEntry(cwd, join(pancodeStateDir(), "sessions", hash, id), id, cache, true);
	cache.save();
	return {
		sessions: item.kind === "session" ? [item.meta] : [],
		unreadable: item.kind === "unreadable" ? [item.entry] : [],
	};
}

/**
 * Validate a session picked on the pre-boot home screen before leaving Home. Verifies `meta.json` matches `id`, its
 * recorded directory resolves to `expectedRealCwd`, and the session's transcript (`current.jsonl`) parses cleanly via `readListingEntry`.
 */
export function validateReadableSessionForHome(
	id: string,
	expectedRealCwd: string,
	recordedCwd?: string,
): { ok: true; meta: SessionMeta } | { ok: false; unreadable: boolean; message: string } {
	let meta: SessionMeta;
	try {
		meta = readSessionMeta(id) as SessionMeta;
	} catch {
		return { ok: false, unreadable: false, message: "Session is no longer available." };
	}
	if (meta.id !== id) return { ok: false, unreadable: false, message: "Session is no longer available." };
	try {
		if (realpathSync(meta.cwd) !== expectedRealCwd) {
			return { ok: false, unreadable: false, message: "Session belongs to another folder." };
		}
		if (recordedCwd !== undefined && realpathSync(recordedCwd) !== expectedRealCwd) {
			return { ok: false, unreadable: false, message: "Session folder changed." };
		}
	} catch {
		return { ok: false, unreadable: false, message: "Session folder is no longer available." };
	}
	const { sessions, unreadable } = sessionListingFor(meta.cwd, meta.id);
	if (sessions[0]) return { ok: true, meta: sessions[0] };
	if (unreadable[0]) return { ok: false, unreadable: true, message: formatUnreadableSessionMessage(unreadable[0]) };
	return { ok: false, unreadable: false, message: "Session is no longer available." };
}

/**
 * Sessions in `cwd` held open by a process other than this one (#420). Reads only
 * each meta.json, never a ledger, because the interactive boot notice runs this on
 * the event loop right after first paint.
 */
export function liveSessionsElsewhere(cwd: string): Array<{ id: string; owner: PancodeSessionOwner }> {
	const dir = join(pancodeStateDir(), "sessions", cwdHash(cwd));
	if (!existsSync(dir)) return [];
	const live: Array<{ id: string; owner: PancodeSessionOwner }> = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		let meta: SessionMeta;
		try {
			meta = JSON.parse(readFileSync(join(dir, entry.name, "meta.json"), "utf8")) as SessionMeta;
		} catch {
			// A missing or malformed meta.json names no live owner.
			continue;
		}
		const owner = liveSessionOwner(meta);
		if (owner && owner.pid !== process.pid && typeof meta.id === "string") live.push({ id: meta.id, owner });
	}
	return live;
}

/** A workspace directory that has recorded sessions, whichever interface recorded them. */
interface SessionWorkspace {
	cwd: string;
	sessions: number;
	/** `endedAt`, else `createdAt`, of the most recently written session record. */
	lastActivityAt: string;
}

/**
 * Every workspace with recorded sessions, newest first. The ledger is keyed by `cwdHash`, so a project the
 * terminal interface used is the same project another interface opens; this is how that second interface
 * learns which projects exist without keeping a list of its own. Only each directory's newest `meta.json` is
 * read, and a record whose `cwd` does not hash to its directory is not trusted to name one.
 */
export function listSessionWorkspaces(): SessionWorkspace[] {
	const root = join(pancodeStateDir(), "sessions");
	if (!existsSync(root)) return [];
	const found: SessionWorkspace[] = [];
	for (const bucket of readdirSync(root, { withFileTypes: true })) {
		if (!bucket.isDirectory()) continue;
		const bucketDir = join(root, bucket.name);
		const metaFiles: Array<{ path: string; mtimeMs: number }> = [];
		for (const session of readdirSync(bucketDir, { withFileTypes: true })) {
			if (!session.isDirectory()) continue;
			const path = join(bucketDir, session.name, "meta.json");
			try {
				const info = statSync(path);
				if (!info.isFile()) continue;
				metaFiles.push({ path, mtimeMs: info.mtimeMs });
			} catch {
				// A directory without readable meta.json is not a recorded session.
			}
		}
		if (metaFiles.length === 0) continue;
		metaFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
		for (const newest of metaFiles) {
			try {
				const meta = JSON.parse(readFileSync(newest.path, "utf8")) as Partial<SessionMeta>;
				if (typeof meta.cwd !== "string" || cwdHash(meta.cwd) !== bucket.name) continue;
				const at = meta.endedAt ?? meta.createdAt;
				found.push({
					cwd: meta.cwd,
					sessions: metaFiles.length,
					lastActivityAt: typeof at === "string" ? at : new Date(newest.mtimeMs).toISOString(),
				});
				break;
			} catch {
				// Malformed metadata cannot name a workspace; try the next record in this bucket.
			}
		}
	}
	return found.sort((a, b) =>
		a.lastActivityAt === b.lastActivityAt ? 0 : a.lastActivityAt > b.lastActivityAt ? -1 : 1,
	);
}

interface RecentSessionWorkspace extends SessionWorkspace {
	/** Up to `sessionsPerWorkspace` newest readable sessions already read in this pass. */
	recentSessions: SessionMeta[];
}

interface RecentSessionWorkspacesOptions {
	/** Distinct accepted workspace keys to collect before stopping past the mtime tie window. */
	limit: number;
	/**
	 * Checked on a bucket's first readable `meta.json` before scanning the remaining sessions in that bucket.
	 * Returning a non-null key accepts the bucket and counts aliases with the same key once toward `limit`;
	 * returning `null` skips the rest of the bucket immediately.
	 */
	accept?: (cwd: string) => string | null;
	/** Newest session metas to retain per accepted bucket (0 retains none). */
	sessionsPerWorkspace?: number;
}

/**
 * Recent workspaces for the pre-boot home screen, ordered by each bucket's newest session `lastActivityAt` (`endedAt`
 * else `createdAt`) and read in one pass over `meta.json` only (zero `current.jsonl` reads). Every bucket is checked
 * rather than cutting off by bucket directory mtime (which does not update when an existing session is resumed), while
 * rejected buckets (home, system, deleted folders) stop immediately after their first readable `meta.json`.
 */
export function listRecentSessionWorkspaces(options: RecentSessionWorkspacesOptions): RecentSessionWorkspace[] {
	const root = join(pancodeStateDir(), "sessions");
	let bucketEntries: Dirent[];
	try {
		bucketEntries = readdirSync(root, { withFileTypes: true });
	} catch {
		return [];
	}
	const found: Array<RecentSessionWorkspace & { bucketKey: string }> = [];
	const sessionsCap = options.sessionsPerWorkspace ?? 0;
	for (const bucket of bucketEntries) {
		if (!bucket.isDirectory()) continue;
		const bucketDir = join(root, bucket.name);
		let sessionEntries: Dirent[];
		try {
			sessionEntries = readdirSync(bucketDir, { withFileTypes: true });
		} catch {
			continue;
		}
		let bucketCwd: string | null = null;
		let bucketKey: string | null = null;
		let rejected = false;
		const metas: SessionMeta[] = [];
		for (const session of sessionEntries) {
			if (!session.isDirectory()) continue;
			const read = readSessionMetaFile(join(bucketDir, session.name, "meta.json"), session.name);
			if (!read.ok) continue;
			const meta = read.meta as SessionMeta;
			if (cwdHash(meta.cwd) !== bucket.name) continue;
			if (bucketCwd === null) {
				bucketCwd = meta.cwd;
				bucketKey = options.accept ? options.accept(meta.cwd) : meta.cwd;
				if (bucketKey === null) {
					rejected = true;
					break;
				}
			}
			meta.lastActivityAt = meta.endedAt ?? meta.createdAt;
			metas.push(meta);
		}
		if (rejected || bucketCwd === null || bucketKey === null || metas.length === 0) continue;
		metas.sort((a, b) => {
			const aKey = a.lastActivityAt ?? a.createdAt ?? "";
			const bKey = b.lastActivityAt ?? b.createdAt ?? "";
			return aKey === bKey ? 0 : aKey > bKey ? -1 : 1;
		});
		const newest = metas[0] as SessionMeta;
		let recentSessions: SessionMeta[] = [];
		if (sessionsCap > 0) {
			recentSessions = metas.slice(0, sessionsCap);
			for (const meta of metas.slice(sessionsCap)) {
				if (liveSessionOwner(meta) !== null) recentSessions.push(meta);
			}
		}
		found.push({
			cwd: bucketCwd,
			sessions: metas.length,
			lastActivityAt: newest.lastActivityAt ?? newest.createdAt,
			recentSessions,
			bucketKey,
		});
	}
	found.sort((a, b) => (a.lastActivityAt === b.lastActivityAt ? 0 : a.lastActivityAt > b.lastActivityAt ? -1 : 1));
	const selectedKeys = new Set<string>();
	const result: RecentSessionWorkspace[] = [];
	for (const item of found) {
		if (!selectedKeys.has(item.bucketKey)) {
			if (selectedKeys.size >= options.limit) continue;
			selectedKeys.add(item.bucketKey);
		}
		result.push({
			cwd: item.cwd,
			sessions: item.sessions,
			lastActivityAt: item.lastActivityAt,
			recentSessions: item.recentSessions,
		});
	}
	return result;
}

/**
 * Records the end of a session whose host process is known to be dead. A clean close writes `endedAt`; a host
 * killed first (a WSL shutdown, a power cut, SIGKILL) never does, and ACP then refuses the record as possibly
 * open because nothing can prove otherwise. The caller owns that proof, for example the process identity it
 * recorded when it started the host, and this does not check it. The end is dated by the transcript's last
 * write so history order stays truthful. Returns false for anything that is not an unended record of `cwd`.
 */
export function endAbandonedSession(cwd: string, sessionId: string, owner: PancodeSessionOwner): boolean {
	if (!/^[\w-]{1,128}$/.test(sessionId)) return false;
	const dir = join(pancodeStateDir(), "sessions", cwdHash(cwd), sessionId);
	const metaPath = join(dir, "meta.json");
	if (!existsSync(metaPath)) return false;
	// The same claim lock resume takes, so a resumer cannot reopen between this check and the write.
	return withStateFileLockSync(metaPath, () => {
		let meta: SessionMeta;
		try {
			meta = JSON.parse(readFileSync(metaPath, "utf8")) as SessionMeta;
		} catch {
			// No readable record means nothing to end.
			return false;
		}
		if (meta.id !== sessionId || meta.cwd !== cwd || meta.endedAt !== null) return false;
		// A forced release names the dead owner; a session another host has reopened since is not its to end (#439).
		if (meta.owner?.host !== owner.host || meta.owner.pid !== owner.pid || meta.owner.birth !== owner.birth) return false;
		let endedAt: string;
		try {
			endedAt = new Date(statSync(join(dir, "current.jsonl")).mtimeMs).toISOString();
		} catch {
			// A session that never wrote a transcript is dated by its own creation.
			endedAt = meta.createdAt;
		}
		safeResourceWrite(metaPath, JSON.stringify({ ...meta, endedAt }, null, 2), { mode: SESSION_FILE_MODE });
		return true;
	});
}

/** One earlier recorded session in a workspace, attributed for a session-start fact. */
interface PriorSessionSummary {
	id: string;
	/** endedAt, else the transcript's mtime, else createdAt. */
	lastActiveAt: string;
	name: string | null;
	firstMessagePreview: string | null;
	messageCount: number;
}

/** A session touched this recently may still be open in another window; it is not "prior". */
const PRIOR_SESSION_QUIET_MS = 10 * 60 * 1000;

/**
 * The most recent other session recorded for `cwd`, for a one-line fact at
 * session start. Unlike {@link listSessionsForCwd}, which parses every
 * transcript to build picker previews, this reads each meta.json and stats
 * each transcript, then parses only the chosen one, so its cost stays flat as
 * history grows. Excluded: the current session, its fork parent and children,
 * sessions active within the last ten minutes (a concurrent window), and
 * sessions with fewer than `minOperatorMessages` operator messages. The
 * session-start prompt fact and the TUI's `last here` both take one, so they
 * name the session `/resume` lists first (dogfood F7).
 */
export function latestPriorSession(
	cwd: string,
	currentSessionId: string,
	now = Date.now(),
	minOperatorMessages = 2,
): PriorSessionSummary | null {
	const dir = join(pancodeStateDir(), "sessions", cwdHash(cwd));
	if (!existsSync(dir)) return null;
	const deadline = Date.now() + 200;
	const parents = new Map<string, string>();
	const candidates: Array<{ meta: SessionMeta; currentPath: string; lastActiveAt: string }> = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (Date.now() > deadline) return null;
		if (!entry.isDirectory()) continue;
		const sessionDir = join(dir, entry.name);
		const metaPath = join(sessionDir, "meta.json");
		if (!existsSync(metaPath)) continue;
		const read = readSessionMetaFile(metaPath, entry.name);
		if (!read.ok) {
			const partial = read.partial as Partial<SessionMeta> | null;
			if (typeof partial?.id === "string" && typeof partial.parentSessionId === "string") {
				parents.set(partial.id, partial.parentSessionId);
			}
			continue;
		}
		const meta = read.meta as SessionMeta;
		if (meta.parentSessionId) parents.set(meta.id, meta.parentSessionId);
		if (meta.id === currentSessionId) continue;
		if (meta.parentSessionId === currentSessionId) continue;
		const currentPath = join(sessionDir, "current.jsonl");
		const lastActiveAt = meta.endedAt ?? readMtimeIso(currentPath) ?? meta.createdAt ?? null;
		if (lastActiveAt === null) continue;
		const quietFor = now - Date.parse(lastActiveAt);
		// OAI-2a / #423: a closed record after the orientation cutoff is future history.
		if (!Number.isFinite(quietFor) || quietFor < 0) continue;
		if (meta.endedAt == null && (!Number.isFinite(quietFor) || quietFor < PRIOR_SESSION_QUIET_MS)) continue;
		candidates.push({ meta, currentPath, lastActiveAt });
	}
	const ancestors = new Set<string>();
	let parent = parents.get(currentSessionId);
	while (parent && !ancestors.has(parent)) {
		ancestors.add(parent);
		parent = parents.get(parent);
	}
	candidates.sort((a, b) => (a.lastActiveAt === b.lastActiveAt ? 0 : a.lastActiveAt > b.lastActiveAt ? -1 : 1));
	for (const candidate of candidates) {
		if (Date.now() > deadline) return null;
		if (ancestors.has(candidate.meta.id)) continue;
		let scan: ScanResult;
		try {
			scan = scanCurrentJsonl(candidate.currentPath, candidate.meta.id);
		} catch {
			// Skip unreadable ledgers so an older readable session still surfaces.
			continue;
		}
		if (scan.messageCount < minOperatorMessages) continue;
		// This line rides a later session that holds none of these labels and may go anywhere, so a restricted
		// session offers its id and time only: labels are per session, and a name can be set after the read.
		// A session recorded with memory off gets the same answer, because off also covers what later prompts may read.
		const withheld = scan.flowRestricted || scan.memoryOff;
		const preview = withheld ? null : (scan.firstUserMessage ?? scan.firstAssistantMessage);
		return {
			id: candidate.meta.id,
			lastActiveAt: candidate.lastActiveAt,
			name: withheld ? null : scan.name || null,
			// Uncut: the quoting site bounds it on a token boundary, and a cut here could split a secret first.
			firstMessagePreview: preview,
			messageCount: scan.messageCount,
		};
	}
	return null;
}

const PREVIEW_MAX_CHARS = 240;
/** Persisted flow labels; the same custom entry type `src/entry/flow-ledger.ts` writes. */
export const FLOW_RESTRICTION_ENTRY_TYPE = "pancode_flow_restrictions";
/** The custom entry `src/domains/memory/recording-marker.ts` writes when recording with memory off. */
export const MEMORY_OFF_ENTRY_TYPE = "pancode_memory_off";

function collapseWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/**
 * Pull the first non-empty piece of text out of a message payload. Structured
 * message payloads may contain a bare string, a text property, or pi-ai
 * content blocks.
 */
function rawMessageText(payload: unknown): string | null {
	const text = payloadText(payload);
	return text.trim().length > 0 ? text : null;
}

function extractMessageText(payload: unknown): string | null {
	const raw = rawMessageText(payload);
	if (raw === null) return null;
	const collapsed = collapseWhitespace(raw);
	return collapsed.length > 0 ? collapsed : null;
}

/**
 * Whether a user turn's payload is something the operator wrote. A
 * continuation nudge PanCode synthesized is not, and neither is a machine turn
 * (`origin`: a job's prompt or follow-up, a yolo continuation), whose text the
 * agent or PanCode wrote, unless it is flagged `operatorAuthored` (an
 * operator-created loop's own task).
 */
export function isOperatorTypedUserPayload(payload: unknown): boolean {
	if (!payload || typeof payload !== "object") return true;
	const p = payload as { synthetic?: unknown; origin?: unknown; operatorAuthored?: unknown };
	if (p.synthetic === true) return false;
	return typeof p.origin !== "string" || p.operatorAuthored === true;
}

/** A user-role message can also be peer mail, a scheduled job or a continuation nudge. */
export function isOperatorMessage(entry: SessionEntry): boolean {
	return entry.kind === "message" && entry.role === "user" && isOperatorTypedUserPayload(entry.payload);
}

/** Verbatim instructions, retaining line breaks and an explicitly empty operatorText. */
export function operatorMessageText(entry: SessionEntry): string | null {
	if (entry.kind !== "message" || !isOperatorMessage(entry)) return null;
	const typed = (entry.payload as { operatorText?: unknown } | null)?.operatorText;
	return typeof typed === "string" ? typed : rawMessageText(entry.payload);
}

/**
 * What the operator typed for a user turn, for the picker preview.
 *
 * The persisted text is the composed prompt: a `<system-reminder>` block and
 * any `[Skill request]` preamble ride ahead of the operator's words as visible
 * text the model receives. Reading that verbatim made every row of the
 * `/resume` picker read `<system-reminder> [Skills] 9 installed…`, so sessions
 * were indistinguishable and the type-to-filter matched them all (issue #188).
 * Entries whose composed text differs from the typed text carry it as
 * `operatorText`; others drop the leading scaffolding. Null when nothing
 * operator-authored remains, so the caller moves on to the next turn.
 */
export function operatorTextOfUserPayload(payload: unknown): string | null {
	// An expansion (prompt template, command, attached file) replaced the typed
	// input. The typed input is the title; the expansion starts with generated
	// scaffolding or holds a file's text. An empty one is a turn the operator
	// typed nothing for, never a reason to read the expansion as their words.
	if (payload && typeof payload === "object" && typeof (payload as { displayText?: unknown }).displayText === "string") {
		const typed = collapseWhitespace((payload as { displayText: string }).displayText);
		return typed.length > 0 ? typed : null;
	}
	if (
		payload &&
		typeof payload === "object" &&
		typeof (payload as { operatorText?: unknown }).operatorText === "string"
	) {
		const collapsed = collapseWhitespace((payload as { operatorText: string }).operatorText);
		return collapsed.length > 0 ? collapsed : null;
	}
	// Strip before collapsing: the preamble's line structure is what the
	// patterns anchor on.
	const text = rawMessageText(payload);
	if (text === null) return null;
	const stripped = collapseWhitespace(stripInjectedPreamble(text));
	return stripped.length > 0 ? stripped : null;
}

const LEADING_SYSTEM_REMINDER = /^\s*<system-reminder>[\s\S]*?<\/system-reminder>\s*/u;
const LEADING_SKILL_REQUEST =
	/^\s*\[Skill request\][\s\S]*?Only these pending skill names are allowed this turn\.[^\n]*\s*/u;

/**
 * Drop the composed scaffolding (leading `<system-reminder>` blocks and a
 * `[Skill request]` preamble) from a persisted user message, keeping the
 * operator's words and their line structure.
 */
export function stripInjectedPreamble(text: string): string {
	let current = text;
	for (;;) {
		const next = current.replace(LEADING_SYSTEM_REMINDER, "").replace(LEADING_SKILL_REQUEST, "");
		if (next === current) return current;
		current = next;
	}
}

interface ScanResult {
	hasModelTurn: boolean;
	firstUserMessage: string | null;
	/** The first assistant text, the preview when no turn carries operator words. */
	firstAssistantMessage: string | null;
	messageCount: number;
	lastTimestamp: string | null;
	name: string | null;
	labels: Map<string, { label: string; timestamp: string }>;
	flowRestricted: boolean;
	memoryOff: boolean;
	/** The newest recorded `modelChange` route; null fields when the session never switched. */
	route: { connection: string | null; model: string | null };
}

function hasAssistantContent(payload: unknown): boolean {
	// rawMessageText already refuses whitespace-only text; collapsing every reply here was a quarter of a /resume listing.
	if (rawMessageText(payload) !== null) return true;
	if (!payload || typeof payload !== "object") return false;
	const content = (payload as { content?: unknown }).content;
	return Array.isArray(content) && content.some((block) => block?.type === "toolCall");
}

export function entriesHaveModelTurn(entries: readonly SessionEntry[]): boolean {
	return entries.some(
		(entry) =>
			entry.kind === "message" &&
			(entry.role === "tool_call" || (entry.role === "assistant" && hasAssistantContent(entry.payload))),
	);
}

/** `clean` is false when a damaged line was skipped: the listing cache must not keep it, so the warning repeats. */
function scanCurrentJsonl(currentPath: string, sessionId?: string): ScanResult & { clean: boolean } {
	if (!existsSync(currentPath)) return { ...scanEntries([]), clean: true };
	let clean = true;
	const fileEntries = readSessionFileEntries(currentPath, {
		onWarning: (warning) => {
			clean = false;
			defaultSessionJsonlWarning(warning);
		},
	});
	const headerIssue = sessionHeaderIssue(fileEntries, currentPath, sessionId);
	if (headerIssue !== null) {
		throw new UnreadableSessionError(currentPath, headerIssue.reason, headerIssue.message, sessionId);
	}
	const records = fileEntries.filter((entry) => !isSessionHeader(entry));
	return { ...scanEntries(collectSessionEntries(records, currentPath, sessionId)), clean };
}

function scanEntries(entries: ReadonlyArray<SessionEntry>): ScanResult {
	const result: ScanResult = {
		hasModelTurn: false,
		firstUserMessage: null,
		firstAssistantMessage: null,
		messageCount: 0,
		lastTimestamp: null,
		name: null,
		labels: new Map(),
		flowRestricted: false,
		memoryOff: false,
		route: { connection: null, model: null },
	};
	result.route = resumedSessionRoute({ connection: null, model: null }, entries);
	result.hasModelTurn = entriesHaveModelTurn(entries);
	for (const parsed of entries) {
		if (parsed.kind === "custom" && parsed.customType === FLOW_RESTRICTION_ENTRY_TYPE) result.flowRestricted = true;
		if (parsed.kind === "custom" && parsed.customType === MEMORY_OFF_ENTRY_TYPE) result.memoryOff = true;
		if (result.lastTimestamp === null || parsed.timestamp > result.lastTimestamp) {
			result.lastTimestamp = parsed.timestamp;
		}
		if (parsed.kind === "message" && parsed.role === "user") {
			result.messageCount += 1;
			if (result.firstUserMessage === null) {
				const text = operatorTextOfUserPayload(parsed.payload);
				if (text !== null) result.firstUserMessage = text;
			}
		}
		if (parsed.kind === "message" && parsed.role === "assistant" && result.firstAssistantMessage === null) {
			const text = extractMessageText(parsed.payload);
			if (text !== null) result.firstAssistantMessage = text;
		}
		if (parsed.kind === "sessionInfo") {
			const info = parsed as SessionInfoEntry;
			if (info.name !== undefined) {
				result.name = info.name.trim();
			}
			if (info.targetTurnId && info.label !== undefined) {
				const existing = result.labels.get(info.targetTurnId);
				if (!existing || existing.timestamp <= info.timestamp) {
					result.labels.set(info.targetTurnId, { label: info.label, timestamp: info.timestamp });
				}
			}
		}
		if (parsed.kind === "label") {
			const label = parsed as LabelEntry;
			const existing = result.labels.get(label.targetTurnId);
			if (!existing || existing.timestamp <= label.timestamp) {
				result.labels.set(label.targetTurnId, { label: label.label ?? "", timestamp: label.timestamp });
			}
		}
	}
	return result;
}

/** What a listing row takes from the ledger. Changing it? Bump CACHE_FORMAT in listing-cache.ts. */
function listingFacts(scan: ScanResult): ListingFacts {
	const preview = scan.firstUserMessage ?? scan.firstAssistantMessage;
	return {
		hasModelTurn: scan.hasModelTurn,
		connection: scan.route.connection,
		model: scan.route.model,
		name: scan.name,
		labels: [...scan.labels.values()].map((entry) => entry.label.trim()).filter((label) => label.length > 0),
		preview: preview && preview.length > PREVIEW_MAX_CHARS ? `${preview.slice(0, PREVIEW_MAX_CHARS - 1)}…` : preview,
		messageCount: scan.messageCount,
		lastTimestamp: scan.lastTimestamp,
	};
}

function enrichMetaForListing(meta: SessionMeta, currentPath: string, cache: ListingCache, opening: boolean): void {
	// Statted before the parse, so an append racing it leaves an older key and the next listing parses again.
	let ledger: Stats | undefined;
	try {
		ledger = statSync(currentPath);
	} catch {
		// No ledger: the scan reads it as empty and there is nothing to key a cache entry on.
	}
	// A session this process holds is in memory already, and every append would outdate a cached row of it.
	const own = ownedSessionState(meta.id);
	let facts = own
		? listingFacts(scanEntries(readCurrentEntries(own)))
		: opening && ledger
			? listingFacts(scanEntries(readLedgerAhead(currentPath, meta.id)))
			: ledger && cache.get(meta.id, ledger);
	if (!facts) {
		const scan = scanCurrentJsonl(currentPath, meta.id);
		facts = listingFacts(scan);
		if (ledger && scan.clean) cache.set(meta.id, ledger, facts);
	}
	meta.hasModelTurn = facts.hasModelTurn;
	if (facts.connection !== null && facts.model !== null) {
		meta.currentConnection = facts.connection;
		meta.currentModel = facts.model;
	}
	if (facts.name !== null) {
		if (facts.name.length > 0) meta.name = facts.name;
		else delete meta.name;
	}
	if (facts.labels.length > 0) meta.labels = facts.labels;
	if (facts.preview) meta.firstMessagePreview = facts.preview;
	if (facts.messageCount > 0) meta.messageCount = facts.messageCount;
	const activity = facts.lastTimestamp ?? ledger?.mtime.toISOString() ?? meta.endedAt ?? meta.createdAt ?? null;
	if (activity) meta.lastActivityAt = activity;
}

function readMtimeIso(path: string): string | null {
	try {
		return statSync(path).mtime.toISOString();
	} catch {
		return null;
	}
}
