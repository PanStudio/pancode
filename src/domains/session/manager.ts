// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync } from "node:fs";
import { join } from "node:path";
import { v7 as uuidv7 } from "uuid";
import { withStateFileLockSync } from "../../core/state-file-lock.js";
import { stateRootRemoved } from "../../core/xdg.js";
import {
	atomicWrite,
	createSession as engineCreateSession,
	createSessionAsync as engineCreateSessionAsync,
	reserveSession as engineReserveSession,
	resumeSession as engineResumeSession,
	findSessionDir,
	type PancodeSessionMeta,
	type PancodeSessionWriter,
	type PancodeTurnRecord,
	readSessionMetaFile,
	SESSION_FILE_MODE,
	type SessionTreeNode,
	sessionPaths,
	UnreadableSessionError,
} from "../../engine/session.js";
import { startSessionHeartbeat } from "../../lib/heartbeat/heartbeat.js";
import { liveSessionRefusal, SessionLiveError, sessionLiveOwner } from "../../lib/heartbeat/live-owner.js";
import type { SessionEntryInput, SessionMeta, TurnInput } from "./contract.js";
import { isSessionEntry, latestLedgerSessionName, type SessionEntry } from "./entries.js";
import { SessionEntriesIndex } from "./entries-index.js";
import { initialThinkingLevelEntry } from "./thinking-route.js";

/**
 * Wraps engine/session.ts so the session domain can track the single in-memory
 * current writer + meta. Turn writes go through the engine writer (`append` /
 * `appendEntry`); metadata-only updates use `persistSessionMeta` so domain
 * extensions can make newly attached metadata durable without closing.
 */

export interface SessionManagerState {
	meta: SessionMeta;
	writer: PancodeSessionWriter;
	entriesIndex?: SessionEntriesIndex;
}

/**
 * Generate a v7 UUID for session and turn ids. RFC 9562 § 5.7 defines a 48-bit
 * unix-ms timestamp prefix makes the ids time-sortable, which lets
 * history()/tree() order by creation without a separate timestamp index.
 */
export function newTurnId(): string {
	return uuidv7();
}

interface StartSessionInput {
	/** A published goal header the new session joins in its first meta.json write. */
	threadId?: string;
	cwd: string;
	model?: string | null;
	connection?: string | null;
	workspace?: SessionMeta["workspace"];
	/** A fork's parent pointers and inherited name, published with the child's first meta.json write. */
	fork?: Pick<SessionMeta, "parentSessionId" | "parentTurnId" | "name">;
	initialEntries?: ReadonlyArray<unknown>;
	parentSession?: string;
	parentTurnId?: string;
}

export function buildInitialThinkingEntries(
	thinkingLevel: { level: string; effectiveLevel?: string } | undefined,
): ReadonlyArray<SessionEntry> | undefined {
	if (thinkingLevel === undefined) return undefined;
	const input = initialThinkingLevelEntry(thinkingLevel.level, thinkingLevel.effectiveLevel);
	const entry = { ...input, turnId: newTurnId(), timestamp: new Date().toISOString() } as SessionEntry;
	if (!isSessionEntry(entry)) throw new Error(`session.create: invalid ${String(input.kind)} entry`);
	return [entry];
}

function engineCreateInput(input: StartSessionInput) {
	return {
		cwd: input.cwd,
		model: input.model ?? null,
		connection: input.connection ?? null,
		...(input.workspace !== undefined || input.fork !== undefined || input.threadId !== undefined
			? {
					metaExtras: {
						...input.fork,
						...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
						...(input.workspace !== undefined ? { workspace: input.workspace } : {}),
					},
				}
			: {}),
		...(input.initialEntries !== undefined ? { initialEntries: input.initialEntries } : {}),
		...(input.parentSession !== undefined ? { parentSession: input.parentSession } : {}),
		...(input.parentTurnId !== undefined ? { parentTurnId: input.parentTurnId } : {}),
	};
}

export function startSession(input: StartSessionInput): SessionManagerState {
	const { meta, writer } = engineCreateSession(engineCreateInput(input));
	return owned(meta, writer);
}

/** Keep the same writer and heartbeat when a terminal's first message creates its session. */
export function reserveSession(cwd: string) {
	const reserved = engineReserveSession(cwd);
	const stop = startSessionHeartbeat(reserved);
	return {
		id: reserved.meta.id,
		stop,
		start(input: StartSessionInput): SessionManagerState {
			reserved.publish(engineCreateInput(input));
			return owned(reserved.meta, reserved.writer, undefined, stop);
		},
	};
}

export async function startSessionAsync(input: StartSessionInput): Promise<SessionManagerState> {
	const { meta, writer } = await engineCreateSessionAsync(engineCreateInput(input));
	return owned(meta, writer);
}

/** Sessions this process holds a writer for, until that writer finishes closing. */
const ownedStates = new Map<string, SessionManagerState>();

/**
 * This process's live state for `sessionId`, or null. A goal move writes a session it owns through this state, so the
 * writer's next meta persist carries the move instead of overwriting it.
 */
export function ownedSessionState(sessionId: string): SessionManagerState | null {
	return ownedStates.get(sessionId) ?? null;
}

/** The live record lives exactly as long as the writer; closing it ends the heartbeat (#439). */
function owned(
	meta: PancodeSessionMeta,
	writer: PancodeSessionWriter,
	entriesIndex?: SessionEntriesIndex,
	stop = startSessionHeartbeat({ meta, writer }),
): SessionManagerState {
	const state: SessionManagerState = { meta: meta as SessionMeta, writer, ...(entriesIndex ? { entriesIndex } : {}) };
	const close = writer.close;
	ownedStates.set(meta.id, state);
	writer.close = async (options) => {
		try {
			await close(options);
		} finally {
			stop();
			if (ownedStates.get(meta.id) === state) ownedStates.delete(meta.id);
		}
	};
	return state;
}

export function persistSessionMeta(state: SessionManagerState): void {
	// The other meta.json writer. `sessionPaths` mkdirs on the way, so a metadata
	// update landing after `pancode uninstall` rebuilds the state root the same way
	// the shutdown checkpoint did. See core/xdg.ts stateRootRemoved().
	// A fenced writer lost the session to a forced release (#439); its meta is no longer ours to write.
	if (stateRootRemoved() || state.writer.fenced) return;
	atomicWrite(sessionPaths(state.meta).meta, JSON.stringify(state.meta, null, 2), SESSION_FILE_MODE);
}

export function resumeSessionState(sessionId: string): {
	state: SessionManagerState;
	nodes: ReadonlyArray<SessionTreeNode>;
} {
	const dir = findSessionDir(sessionId);
	const metaPath = join(dir, "meta.json");
	// Checking ownership and publishing the new owner must be one cross-process claim.
	return withStateFileLockSync(metaPath, () => {
		// A delete that held the lock first has already taken the record away.
		if (!existsSync(metaPath)) throw new Error(`session not found: ${sessionId}`);
		const metaRead = readSessionMetaFile(metaPath, sessionId);
		if (!metaRead.ok) throw new UnreadableSessionError(metaRead.path, metaRead.reason, metaRead.message, metaRead.id);
		const persistedMeta = metaRead.meta as SessionMeta;
		// Refuse before reopening can write another process's ledger (#420).
		// The live registry also names a run that holds the session but has not stamped meta.json (SPEC L3).
		const owner = sessionLiveOwner(persistedMeta);
		if (owner) throw new SessionLiveError(liveSessionRefusal(sessionId, owner));
		// The index's one read applies the replay schema before engineResumeSession
		// clears endedAt or the domain caller parks its current writer, and is the
		// only parse of the ledger (TURN-8). The engine reader retains its
		// established tolerance for interrupted JSONL fragments.
		const entriesIndex = new SessionEntriesIndex(join(dir, "current.jsonl"));
		const fileEntries = entriesIndex.load();
		const { meta, writer, tree } = engineResumeSession(sessionId, { fileEntries });
		const sessionState = owned(meta, writer, entriesIndex);
		// Reconcile an interrupted rename whose sessionInfo row landed before meta.json updated.
		const ledgerName = latestLedgerSessionName(fileEntries);
		if (ledgerName.found && ledgerName.name !== sessionState.meta.name) {
			if (ledgerName.name !== undefined) sessionState.meta.name = ledgerName.name;
			else delete sessionState.meta.name;
			persistSessionMeta(sessionState);
		}
		return { state: sessionState, nodes: tree };
	});
}

export function appendTurn(state: SessionManagerState, input: TurnInput, onAppend?: () => void): PancodeTurnRecord {
	const record: PancodeTurnRecord = {
		id: input.id ?? newTurnId(),
		parentId: input.parentId,
		at: input.at ?? new Date().toISOString(),
		kind: input.kind,
		payload: input.payload,
	};
	const entry: SessionEntry = {
		kind: "message",
		turnId: record.id,
		parentTurnId: record.parentId,
		timestamp: record.at,
		role: record.kind,
		payload: record.payload,
	};
	state.writer.appendEntry(entry, {
		onAppend: (observation) => {
			state.entriesIndex?.noteAppend(observation);
			onAppend?.();
		},
	});
	return record;
}

/**
 * Append a rich SessionEntry via the engine writer. Non-message kinds are
 * written as JSON lines to current.jsonl and do not project into tree.json;
 * the /fork picker offers assistant message turns only.
 */
export function appendEntry(state: SessionManagerState, input: SessionEntryInput): SessionEntry {
	const turnId = input.turnId ?? newTurnId();
	const timestamp = input.timestamp ?? new Date().toISOString();
	// Re-assemble the entry with canonical turnId + timestamp. The caller's
	// kind-specific fields pass through via the spread; the union's structural
	// shape is preserved because `input` is SessionEntryInput (distributed).
	const entry = { ...input, turnId, timestamp } as SessionEntry;
	if (!isSessionEntry(entry)) throw new Error(`session.appendEntry: invalid ${String(input.kind)} entry`);
	state.writer.appendEntry(entry, { onAppend: (observation) => state.entriesIndex?.noteAppend(observation) });
	return entry;
}

export function replaceEntries(state: SessionManagerState, entries: ReadonlyArray<SessionEntry>): void {
	for (const entry of entries) {
		if (!isSessionEntry(entry)) throw new Error("session.replaceEntries: invalid entry");
	}
	// The rewrite is a new inode, so the index's next read reparses it.
	state.writer.replaceEntries(entries);
}

function currentEntriesIndex(state: SessionManagerState): SessionEntriesIndex {
	state.entriesIndex ??= new SessionEntriesIndex(sessionPaths(state.meta).current);
	return state.entriesIndex;
}

export function readCurrentEntries(state: SessionManagerState): ReadonlyArray<SessionEntry> {
	return currentEntriesIndex(state).read();
}
