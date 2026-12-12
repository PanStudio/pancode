// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { join, relative, resolve } from "node:path";
import { safeIso, safeStoredString } from "../../../../../src/acp/server-bounds.js";
import { listableSessionId, sessionListFields } from "../../../../../src/acp/session-list-row.js";
import { cwdHash } from "../../../../../src/core/cwd-hash.js";
import { relativePathEscapes } from "../../../../../src/core/path-containment.js";
import { pancodeStateDir } from "../../../../../src/core/xdg.js";
import {
	endAbandonedSession,
	listSessionWorkspaces,
	listWorkspaceSessions,
	type WorkspaceSessionEntry,
} from "../../../../../src/domains/session/history.js";
import type { SessionEntry } from "../../../../../src/domains/session/index.js";
import {
	readTreeBundle,
	renderTranscriptMarkdown,
	UnreadableSessionError,
} from "../../../../../src/domains/session/index.js";
import { AppProblem } from "../../services/problem.js";

function assertWithinState(root: string, path: string): void {
	if (relativePathEscapes(relative(root, realpathSync(path))))
		throw new AppProblem("validation", "Session storage escapes its state directory.");
}

function inspectTree(root: string, path: string, depth: number): void {
	assertWithinState(root, path);
	if (depth <= 0) return;
	for (const child of readdirSync(path, { withFileTypes: true })) {
		const target = join(path, child.name);
		if (child.isDirectory()) inspectTree(root, target, depth - 1);
		else assertWithinState(root, target);
	}
}

/** Fails closed when session storage links outside the state directory; false when there is no ledger yet. */
export function preflightLedger() {
	const state = pancodeStateDir(),
		directory = join(state, "sessions");
	if (!existsSync(directory)) return false;
	inspectTree(realpathSync(state), directory, 3);
	return true;
}

/** Scopes containment checks to one workspace bucket so listing one project does not walk every other project. */
function preflightWorkspaceLedger(cwd: string): boolean {
	const state = pancodeStateDir(),
		sessions = join(state, "sessions");
	if (!existsSync(sessions)) return false;
	const root = realpathSync(state);
	assertWithinState(root, sessions);
	const bucket = join(sessions, cwdHash(cwd));
	if (!existsSync(bucket)) return false;
	inspectTree(root, bucket, 2);
	return true;
}

/** Scopes containment checks to one session directory under its workspace bucket. */
function preflightSessionLedger(cwd: string, id: string): string | null {
	const state = pancodeStateDir(),
		sessions = join(state, "sessions");
	if (!existsSync(sessions)) return null;
	const root = realpathSync(state);
	assertWithinState(root, sessions);
	const bucket = join(sessions, cwdHash(cwd));
	if (!existsSync(bucket)) return null;
	assertWithinState(root, bucket);
	const sessionDir = join(bucket, id);
	if (!existsSync(sessionDir)) return null;
	inspectTree(root, sessionDir, 1);
	return sessionDir;
}
/** Every project the ledger knows, so the app shows the terminal's projects without a list of its own. */
export function sessionWorkspaces() {
	return preflightLedger() ? listSessionWorkspaces() : [];
}
/** One saved or live session as ACP `session/list` would describe it, before the server adds its workspace id. */
type HistoryRow = {
	id: string;
	createdAt: string;
	endedAt: string | null;
	connection: string | null;
	model: string | null;
	name?: string;
	firstMessagePreview?: string;
	messageCount?: number;
	lastActivityAt: string;
	liveElsewhere?: LiveElsewhereRow;
	unreadable?: { path: string; reason: string };
};
type LiveElsewhereRow = {
	surface: "terminal" | "headless" | "app" | "process";
	since: string;
	host: string;
	pid: number;
	stale: boolean;
	canTakeOver: boolean;
};
const SURFACES = { tui: "terminal", run: "headless", acp: "app" } as const;
const HISTORY_LIMIT = 2_000;
const unreadable = () => new AppProblem("unavailable", "The saved session list could not be read.");
/**
 * The process that holds this session open, when it is another one: its live record names the surface and when it
 * opened. This app's own engine children are live too; the server, which knows their pids, drops those.
 */
function liveElsewhereFor(entry: WorkspaceSessionEntry): LiveElsewhereRow | undefined {
	if (entry.owner === null) return undefined;
	const record = entry.live?.record;
	return {
		surface: record ? SURFACES[record.surface] : "process",
		since: safeIso(record?.startedAt ?? entry.saved?.lastActivityAt ?? entry.saved?.createdAt ?? entry.lastActivityAt),
		host: safeStoredString(entry.owner.host, 255),
		pid: entry.owner.pid,
		stale: entry.live?.stale ?? false,
		canTakeOver: entry.live !== null,
	};
}
function historyRow(entry: WorkspaceSessionEntry): HistoryRow {
	const live = liveElsewhereFor(entry);
	if (entry.saved !== null) {
		let fields: ReturnType<typeof sessionListFields>;
		try {
			fields = sessionListFields(entry.saved);
		} catch {
			// The engine fails the whole list on a configured route it cannot represent; so does this read.
			throw unreadable();
		}
		const { updatedAt, ...row } = fields;
		const lastActivityAt =
			entry.live !== null && entry.lastActivityAt > updatedAt ? safeIso(entry.lastActivityAt) : updatedAt;
		return { id: entry.id, ...row, lastActivityAt, ...(live ? { liveElsewhere: live } : {}) };
	}
	const record = entry.live?.record;
	const createdAt = safeIso(record?.startedAt ?? entry.lastActivityAt);
	const lastActivityAt = safeIso(entry.lastActivityAt);
	return {
		id: entry.id,
		createdAt,
		endedAt: null,
		connection: record?.connection ? safeStoredString(record.connection, 256) : null,
		model: record?.model ? safeStoredString(record.model, 256) : null,
		...(record?.name ? { name: safeStoredString(record.name, 512) } : {}),
		lastActivityAt,
		...(live ? { liveElsewhere: live } : {}),
	};
}
/**
 * A workspace's deduplicated live and saved sessions, read via the shared `listWorkspaceSessions` host
 * listing in this thread rather than by booting an engine for ACP `session/list`. Saved-only sessions without
 * a model turn stay hidden, while live host sessions are always visible so GUI and phone list the same live IDs.
 */
export function listSessionHistory(cwd: string): HistoryRow[] {
	let listed: ReturnType<typeof listWorkspaceSessions>;
	try {
		// Always check symlink containment when a ledger bucket exists; still read live sessions when none exists yet.
		preflightWorkspaceLedger(cwd);
		listed = listWorkspaceSessions(cwd);
	} catch (error) {
		// A ledger that escapes its state directory keeps preflight's own answer; anything else is unreadable.
		if (error instanceof AppProblem) throw error;
		throw unreadable();
	}
	const rows: HistoryRow[] = [];
	for (const entry of listed.sessions) {
		if (!listableSessionId(entry.id)) continue;
		if (entry.owner === null && (entry.saved === null || entry.saved.hasModelTurn === false)) continue;
		rows.push(historyRow(entry));
	}
	for (const entry of listed.unreadable) {
		if (!listableSessionId(entry.id)) continue;
		const at = safeIso(entry.lastActivityAt);
		rows.push({
			id: entry.id,
			createdAt: at,
			endedAt: null,
			connection: null,
			model: null,
			lastActivityAt: at,
			unreadable: {
				path: safeStoredString(entry.path, 4096),
				reason: safeStoredString(entry.reason, 512),
			},
		});
	}
	rows.sort((a, b) =>
		a.lastActivityAt === b.lastActivityAt ? a.id.localeCompare(b.id) : a.lastActivityAt > b.lastActivityAt ? -1 : 1,
	);
	return rows.slice(0, HISTORY_LIMIT);
}
const TRANSCRIPT_LIMIT = 1_048_576;

function entryHasAssistantContent(payload: unknown): boolean {
	if (typeof payload === "string") return payload.trim().length > 0;
	if (!payload || typeof payload !== "object") return false;
	const record = payload as { text?: unknown; content?: unknown };
	if (typeof record.text === "string" && record.text.trim().length > 0) return true;
	if (!Array.isArray(record.content)) return false;
	return record.content.some(
		(block) =>
			block &&
			typeof block === "object" &&
			((block as { type?: unknown }).type === "toolCall" ||
				((block as { type?: unknown }).type === "text" &&
					typeof (block as { text?: unknown }).text === "string" &&
					(block as { text: string }).text.trim().length > 0)),
	);
}

function hasModelTurn(entries: readonly SessionEntry[]): boolean {
	return entries.some(
		(entry) =>
			entry.kind === "message" &&
			(entry.role === "tool_call" || (entry.role === "assistant" && entryHasAssistantContent(entry.payload))),
	);
}

/**
 * A saved session's history as the terminal's `/export` Markdown, read from the ledger in this thread, so a
 * session another process holds open can be read without loading it. Only a session this workspace's ledger
 * lists is read; a long transcript keeps its latest part, cut at a line.
 */
export function readStoredTranscript(cwd: string, id: string) {
	const notFound = () => new AppProblem("not_found", "Session was not found in this workspace's ledger.");
	if (!listableSessionId(id)) throw notFound();
	let sessionDir: string | null;
	try {
		sessionDir = preflightSessionLedger(cwd, id);
	} catch (error) {
		if (error instanceof AppProblem) throw error;
		throw unreadable();
	}
	if (sessionDir === null) throw notFound();
	const metaPath = join(sessionDir, "meta.json");
	if (!existsSync(metaPath)) throw notFound();
	try {
		if (!statSync(metaPath).isFile()) throw notFound();
	} catch (error) {
		if (error instanceof AppProblem) throw error;
		throw new AppProblem(
			"conflict",
			`This session cannot be read: session metadata could not be read (${safeStoredString(metaPath, 4096)}).`,
		);
	}
	let bundle: ReturnType<typeof readTreeBundle>;
	try {
		bundle = readTreeBundle(id);
	} catch (error) {
		if (error instanceof UnreadableSessionError)
			throw new AppProblem(
				"conflict",
				`This session cannot be read: ${safeStoredString(error.reason, 512)} (${safeStoredString(error.path, 4096)}).`,
			);
		throw unreadable();
	}
	if (bundle.meta.id !== id) throw notFound();
	try {
		if (realpathSync(resolve(cwd, bundle.meta.cwd)) !== cwd) throw notFound();
	} catch (error) {
		if (error instanceof AppProblem) throw error;
		throw notFound();
	}
	if (!hasModelTurn(bundle.entries)) throw notFound();
	try {
		sessionListFields(bundle.meta);
	} catch {
		throw unreadable();
	}
	let rendered: { text: string; turns: number };
	try {
		rendered = renderTranscriptMarkdown({
			sessionId: id,
			exportedAt: new Date().toISOString(),
			entries: bundle.entries,
			leafTurnId: bundle.meta.pinnedLeafTurnId ?? null,
		});
	} catch {
		throw unreadable();
	}
	const bytes = Buffer.from(rendered.text, "utf8");
	if (bytes.length <= TRANSCRIPT_LIMIT) return { markdown: rendered.text, turns: rendered.turns, truncated: false };
	const tail = bytes.subarray(bytes.length - TRANSCRIPT_LIMIT + 1024).toString("utf8");
	const markdown = tail.slice(tail.indexOf("\n") + 1);
	return { markdown, turns: rendered.turns, truncated: true };
}
/**
 * Ends a session ledger record the caller has proven abandoned, only while the dead child `pid` is still its
 * recorded owner; the ops worker is its only caller.
 */
export function recoverSession(cwd: string, sessionId: string, pid: number, birth: string | null) {
	if (!listableSessionId(sessionId)) return false;
	return preflightSessionLedger(cwd, sessionId) !== null
		? endAbandonedSession(cwd, sessionId, { host: hostname(), pid, birth })
		: false;
}
