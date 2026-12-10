// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { PancodeSettings } from "../core/config.js";
import { mainRoute } from "../core/route-layers.js";
import { collectSessionEntries } from "../domains/session/compaction/session-entries.js";
import type { SessionContract, SessionEntry } from "../domains/session/index.js";
import { openSession, sessionPaths } from "../engine/session.js";
import type { ChatLoop } from "../session-control/chat-loop.js";
import {
	buildModelReplayAgentMessagesFromTurns,
	continuityContextFromSession,
} from "../session-control/model-session-replay.js";

type SessionOwner = Pick<SessionContract, "create" | "current" | "readEntries">;
type SessionChat = Pick<ChatLoop, "resetForSession">;
type RoutingSettings = Pick<PancodeSettings, "connections" | "routes" | "routeSets">;

export interface SessionTranscriptDeps {
	session?: SessionOwner;
	getSessionId?: () => string | null;
	getSettings?: () => Readonly<RoutingSettings>;
	readSessionEntries?: () => ReadonlyArray<SessionEntry>;
	chat: SessionChat;
	refreshStatus: () => void;
	getCwd?: () => string;
	readStructuredEntries?: (sessionId: string) => ReadonlyArray<SessionEntry>;
}

export interface SessionTranscript {
	ensureSessionForLocalEntry(): void;
	readStructuredEntries(sessionId: string): ReadonlyArray<SessionEntry>;
	refreshChatContextFromSession(leafTurnId: string | null): void;
	/** Pure: reads only in-memory state, so the footer may call it on every repaint. */
	liveSessionTurns(): number | null;
	/**
	 * Recounts the current session's ledger user turns, from `entries` when the caller already read them, or marks the
	 * last count stale when `entries` is null because the caller's own read failed. Call it at a turn or session
	 * boundary, never from render: reading the ledger reconciles protected artifacts on disk.
	 */
	refreshTurnCount(entries?: ReadonlyArray<SessionEntry> | null): void;
	/**
	 * Counts a turn the engine committed: a run's `agent_start`, by its `turnId` so a recovery re-prompt of the same turn
	 * counts once, or with no id a steer the live run delivered.
	 */
	recordCommittedTurn(turnId?: string): void;
	/**
	 * Starts a fresh turn stint for the session current now, forgetting the counts any earlier stint observed. Called
	 * when a session becomes current by a resume or reattach, never for a /tree move inside the same session.
	 */
	beginTurnStint(): void;
	/**
	 * The current stint's first successful ledger count less the turns the stint committed before that read: the
	 * session's history when the stint began. Null until a read succeeds in this stint.
	 */
	firstLedgerBaseline(): number | null;
}

function readStructuredEntriesFromDisk(sessionId: string): SessionEntry[] {
	const reader = openSession(sessionId);
	return collectSessionEntries(reader.turns(), sessionPaths(reader.meta()).current);
}

function isCountedUserTurn(entry: SessionEntry): boolean {
	if (entry.kind !== "message" || entry.role !== "user") return false;
	const payload = entry.payload as { synthetic?: unknown } | null | undefined;
	return payload?.synthetic !== true;
}

/**
 * Owns the active session's projected turn count and transcript replay bridge.
 * The optional readers keep construction independent of a session directory;
 * disk access occurs only when a caller explicitly asks to read an id or to
 * refresh the turn count.
 */
export function createSessionTranscript(deps: SessionTranscriptDeps): SessionTranscript {
	const currentSessionId = (): string | null => deps.session?.current()?.id ?? deps.getSessionId?.() ?? null;
	/** The session the stint counts, and its meta turn count when the stint began. */
	let activeSessionId = currentSessionId();
	let stintMetaTurns = deps.session?.current()?.messageCount ?? 0;
	/** Distinct runs committed this stint, by the `turnId` their `agent_start` named. */
	const stintTurnIds = new Set<string>();
	/** Turns committed this stint without an id: mid-run delivered steers. */
	let stintUntaggedTurns = 0;
	/** Untagged turns committed since the last successful ledger read, which a stale count adds. */
	let untaggedSinceRead = 0;
	/**
	 * The stint's last ledger count, by the session it counted; a count for another session is never answered. `stale`
	 * marks a count whose next read failed, so the turns committed after it are added; `firstRead*` keeps the stint's
	 * first successful read so `firstLedgerBaseline` subtracts every stint turn already on disk in that read, even if a
	 * mid-submit snapshot read the row moments before its `agent_start` arrived.
	 */
	let ledgerState: {
		id: string;
		turnIds: Set<string>;
		turns: number;
		stale: boolean;
		firstReadTurns: number;
		firstReadCountedTurnIds: Set<string>;
		firstReadUntaggedTurns: number;
	} | null = null;

	const resetStint = (): void => {
		stintTurnIds.clear();
		stintUntaggedTurns = 0;
		untaggedSinceRead = 0;
		ledgerState = null;
	};

	/**
	 * Every session change starts a new stint, so a session resumed back never answers a count it had before. Turns a fresh
	 * launch committed before its first session existed are that session's own and carry over.
	 */
	const syncSessionState = (): void => {
		const nextId = currentSessionId();
		if (nextId === activeSessionId) return;
		const carry = activeSessionId === null && nextId !== null;
		activeSessionId = nextId;
		if (carry) {
			// A fresh launch's first session starts with no prior history; its initial metadata may already reflect this
			// stint's first committed turn, whether observed before or after the session became current.
			stintMetaTurns = 0;
			ledgerState = null;
		} else {
			stintMetaTurns = deps.session?.current()?.messageCount ?? 0;
			resetStint();
		}
	};

	const beginTurnStint = (): void => {
		resetStint();
		activeSessionId = currentSessionId();
		stintMetaTurns = deps.session?.current()?.messageCount ?? 0;
	};

	const recordCommittedTurn = (turnId?: string): void => {
		syncSessionState();
		if (turnId !== undefined) {
			stintTurnIds.add(turnId);
			return;
		}
		stintUntaggedTurns += 1;
		untaggedSinceRead += 1;
	};

	/** A failed read keeps the count this session last had, now stale. */
	const markLedgerStale = (id: string): void => {
		if (ledgerState !== null && ledgerState.id === id) ledgerState = { ...ledgerState, stale: true };
	};

	const readLedger = (entries?: ReadonlyArray<SessionEntry> | null): ReadonlyArray<SessionEntry> | null => {
		if (entries !== undefined) return entries;
		if (!deps.readSessionEntries) return null;
		try {
			return deps.readSessionEntries();
		} catch {
			return null;
		}
	};

	const refreshTurnCount = (entries?: ReadonlyArray<SessionEntry> | null): void => {
		syncSessionState();
		const id = activeSessionId;
		// No session has no ledger: the stint's committed turns answer until one exists.
		if (id === null) return;
		if (entries === undefined && !deps.readSessionEntries) return;
		const read = readLedger(entries);
		if (read === null || read.length === 0) {
			// A missing ledger without a recovery file reads back as empty (src/engine/session.ts:399-401) rather than
			// throwing, so an empty read cannot overwrite a known ledger count or prove a zero-turn baseline.
			markLedgerStale(id);
			return;
		}
		const countedTurnIds = new Set<string>();
		const seenTurnIds = new Set<string>();
		let turns = 0;
		for (const entry of read) {
			if (entry.kind !== "message" || entry.role !== "user") continue;
			if (typeof entry.turnId === "string") seenTurnIds.add(entry.turnId);
			if (!isCountedUserTurn(entry)) continue;
			turns += 1;
			if (typeof entry.turnId === "string") countedTurnIds.add(entry.turnId);
		}
		if (ledgerState !== null && ledgerState.id === id) {
			ledgerState = {
				...ledgerState,
				turnIds: seenTurnIds,
				turns,
				stale: false,
			};
		} else {
			ledgerState = {
				id,
				turnIds: seenTurnIds,
				turns,
				stale: false,
				firstReadTurns: turns,
				firstReadCountedTurnIds: countedTurnIds,
				firstReadUntaggedTurns: stintUntaggedTurns,
			};
		}
		untaggedSinceRead = 0;
	};

	const firstLedgerBaseline = (): number | null => {
		syncSessionState();
		if (ledgerState === null || ledgerState.id !== activeSessionId) return null;
		// The stint's own runs already on disk in the first read are not history; synthetic continuations are never in `firstReadCountedTurnIds`.
		let matchedStintIds = 0;
		for (const turnId of stintTurnIds) if (ledgerState.firstReadCountedTurnIds.has(turnId)) matchedStintIds += 1;
		return Math.max(0, ledgerState.firstReadTurns - matchedStintIds - ledgerState.firstReadUntaggedTurns);
	};

	const liveSessionTurns = (): number | null => {
		syncSessionState();
		const metaTurns = deps.session?.current()?.messageCount;
		if (ledgerState !== null && ledgerState.id === activeSessionId) {
			// A stale count misses the turns committed since its read; the stint's observations have them.
			let extra = 0;
			if (ledgerState.stale) {
				for (const turnId of stintTurnIds) if (!ledgerState.turnIds.has(turnId)) extra += 1;
				extra += untaggedSinceRead;
			}
			const total = ledgerState.turns + extra;
			return total > 0 ? total : typeof metaTurns === "number" ? 0 : null;
		}
		const projected = stintMetaTurns + stintTurnIds.size + stintUntaggedTurns;
		return typeof metaTurns === "number" ? Math.max(metaTurns, projected) : projected > 0 ? projected : null;
	};

	const ensureSessionForLocalEntry = (): void => {
		if (!deps.session || deps.session.current()) return;
		const settings = deps.getSettings?.();
		const input: { cwd: string; connection?: string; model?: string } = {
			cwd: deps.getCwd?.() ?? process.cwd(),
		};
		const main = settings ? mainRoute(settings) : null;
		if (main?.connection) input.connection = main.connection;
		if (main?.model) input.model = main.model;
		deps.session.create(input);
	};

	// The current session's ledger is parsed once and kept in step with every append (TURN-8); reading it from disk
	// again was a second full parse on every /resume, /tree switch, /fork and /handoff. Another id reads its own ledger.
	const readStructuredEntries = (sessionId: string): ReadonlyArray<SessionEntry> =>
		deps.readStructuredEntries?.(sessionId) ??
		(deps.session?.current()?.id === sessionId ? deps.session.readEntries() : readStructuredEntriesFromDisk(sessionId));

	const refreshChatContextFromSession = (leafTurnId: string | null): void => {
		if (!deps.readSessionEntries) return;
		const turns = deps.readSessionEntries();
		refreshTurnCount(turns);
		deps.chat.resetForSession(
			leafTurnId,
			buildModelReplayAgentMessagesFromTurns(turns, {
				...(leafTurnId ? { activeLeafTurnId: leafTurnId } : {}),
				continuity: continuityContextFromSession(deps.session),
			}),
		);
		deps.refreshStatus();
	};

	return {
		ensureSessionForLocalEntry,
		readStructuredEntries,
		refreshChatContextFromSession,
		liveSessionTurns,
		refreshTurnCount,
		recordCommittedTurn,
		beginTurnStint,
		firstLedgerBaseline,
	};
}
