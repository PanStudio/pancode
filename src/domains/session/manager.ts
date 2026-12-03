// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync } from "node:fs";
import { join } from "node:path";
import { v7 as uuidv7 } from "uuid";
import { safeResourceWriteAsync } from "../../core/safe-resource-write.js";
import { withStateFileLockSync } from "../../core/state-file-lock.js";
import { stateRootRemoved } from "../../core/xdg.js";
import {
	atomicWrite,
	createSession as engineCreateSession,
	createSessionAsync as engineCreateSessionAsync,
	resumeSession as engineResumeSession,
	findSessionDir,
	openSession,
	type PancodeSessionMeta,
	type PancodeSessionWriter,
	type PancodeTurnRecord,
	readSessionMetaFile,
	SESSION_FILE_MODE,
	type SessionTreeNode,
	sessionPaths,
	sessionPathsAsync,
	UnreadableSessionError,
} from "../../engine/session.js";
import { startSessionHeartbeat } from "../../lib/heartbeat/heartbeat.js";
import {
	liveSessionOwner,
	liveSessionRefusal,
	registeredLiveOwner,
	SessionLiveError,
} from "../../lib/heartbeat/live-owner.js";
import { collectSessionEntries } from "./compaction/session-entries.js";
import type { SessionEntryInput, SessionMeta, TurnInput } from "./contract.js";
import { isSessionEntry, type SessionEntry } from "./entries.js";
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
	cwd: string;
	model?: string | null;
	connection?: string | null;
	workspace?: SessionMeta["workspace"];
	initialEntries?: ReadonlyArray<unknown>;
	initialTree?: ReadonlyArray<SessionTreeNode>;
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
		...(input.workspace !== undefined ? { metaExtras: { workspace: input.workspace } } : {}),
		...(input.initialEntries !== undefined ? { initialEntries: input.initialEntries } : {}),
		...(input.initialTree !== undefined ? { initialTree: input.initialTree } : {}),
		...(input.parentSession !== undefined ? { parentSession: input.parentSession } : {}),
		...(input.parentTurnId !== undefined ? { parentTurnId: input.parentTurnId } : {}),
	};
}

export function startSession(input: StartSessionInput): SessionManagerState {
	const { meta, writer } = engineCreateSession(engineCreateInput(input));
	return { meta: meta as SessionMeta, writer: withHeartbeat(meta, writer) };
}

export async function startSessionAsync(input: StartSessionInput): Promise<SessionManagerState> {
	const { meta, writer } = await engineCreateSessionAsync(engineCreateInput(input));
	return { meta: meta as SessionMeta, writer: withHeartbeat(meta, writer) };
}

/** The live record lives exactly as long as the writer; closing it ends the heartbeat (#439). */
function withHeartbeat(meta: PancodeSessionMeta, writer: PancodeSessionWriter): PancodeSessionWriter {
	const stop = startSessionHeartbeat({ meta, writer });
	const close = writer.close;
	writer.close = async (options) => {
		try {
			await close(options);
		} finally {
			stop();
		}
	};
	return writer;
}

export function persistSessionMeta(state: SessionManagerState): void {
	// The other meta.json writer. `sessionPaths` mkdirs on the way, so a metadata
	// update landing after `pancode uninstall` rebuilds the state root the same way
	// the shutdown checkpoint did. See core/xdg.ts stateRootRemoved().
	// A fenced writer lost the session to a forced release (#439); its meta is no longer ours to write.
	if (stateRootRemoved() || state.writer.fenced) return;
	atomicWrite(sessionPaths(state.meta).meta, JSON.stringify(state.meta, null, 2), SESSION_FILE_MODE);
}

const inFlightMetaPersists = new WeakMap<PancodeSessionWriter, Promise<void>>();

export async function persistSessionMetaAsync(state: SessionManagerState): Promise<void> {
	if (stateRootRemoved() || state.writer.fenced || state.writer.closing) return;
	const previous = inFlightMetaPersists.get(state.writer);
	const run = (async () => {
		if (previous) await previous.catch(() => undefined);
		if (stateRootRemoved() || state.writer.fenced || state.writer.closing) return;
		const paths = await sessionPathsAsync(state.meta);
		if (stateRootRemoved() || state.writer.fenced || state.writer.closing) return;
		let aborted = false;
		try {
			await safeResourceWriteAsync(paths.meta, JSON.stringify(state.meta, null, 2), {
				mode: SESSION_FILE_MODE,
				withRename: (commit) => {
					if (stateRootRemoved() || state.writer.fenced || state.writer.closing) {
						aborted = true;
						return;
					}
					commit();
				},
			});
		} catch (error) {
			if (!aborted) throw error;
		}
	})();
	inFlightMetaPersists.set(state.writer, run);
	try {
		await run;
	} finally {
		if (inFlightMetaPersists.get(state.writer) === run) inFlightMetaPersists.delete(state.writer);
	}
}

export async function drainSessionMetaPersist(state: SessionManagerState): Promise<void> {
	const pending = inFlightMetaPersists.get(state.writer);
	if (pending) await pending.catch(() => undefined);
}

export function resumeSessionState(sessionId: string): {
	state: SessionManagerState;
	nodes: ReadonlyArray<SessionTreeNode>;
} {
	const metaPath = join(findSessionDir(sessionId), "meta.json");
	// Checking ownership and publishing the new owner must be one cross-process claim.
	return withStateFileLockSync(metaPath, () => {
		// A delete that held the lock first has already taken the record away.
		if (!existsSync(metaPath)) throw new Error(`session not found: ${sessionId}`);
		const metaRead = readSessionMetaFile(metaPath, sessionId);
		if (!metaRead.ok) throw new UnreadableSessionError(metaRead.path, metaRead.reason, metaRead.message, metaRead.id);
		const persistedMeta = metaRead.meta as SessionMeta;
		// Refuse before reopening can write another process's ledger (#420).
		// The live registry also names a run that holds the session but has not stamped meta.json (SPEC L3).
		const owner = liveSessionOwner(persistedMeta) ?? registeredLiveOwner(sessionId);
		if (owner && owner.pid !== process.pid) throw new SessionLiveError(liveSessionRefusal(sessionId, owner));
		const paths = sessionPaths(persistedMeta);
		const candidate = openSession(sessionId);
		// Use the replay schema before engineResumeSession clears endedAt or
		// the domain caller parks its current writer. The engine reader retains
		// its established tolerance for interrupted JSONL fragments.
		collectSessionEntries(candidate.turns(), paths.current, persistedMeta.id);
		const { meta, writer, tree } = engineResumeSession(sessionId, { fileEntries: candidate.fileEntries() });
		const state: SessionManagerState = { meta: meta as SessionMeta, writer: withHeartbeat(meta, writer) };
		return { state, nodes: tree };
	});
}

export function appendTurn(state: SessionManagerState, input: TurnInput): PancodeTurnRecord {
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
	const index = currentEntriesIndex(state);
	state.writer.appendEntry(entry, {
		onAppend: (observation) => index.noteAppend(observation),
		treeNode: {
			id: record.id,
			parentId: record.parentId,
			at: record.at,
			kind: record.kind,
		},
	});
	index.refreshAfterWrite();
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
	const index = currentEntriesIndex(state);
	state.writer.appendEntry(entry, { onAppend: (observation) => index.noteAppend(observation) });
	index.refreshAfterWrite();
	return entry;
}

export function replaceEntries(state: SessionManagerState, entries: ReadonlyArray<SessionEntry>): void {
	for (const entry of entries) {
		if (!isSessionEntry(entry)) throw new Error("session.replaceEntries: invalid entry");
	}
	state.writer.replaceEntries(entries);
	currentEntriesIndex(state).refreshAfterWrite();
}

function currentEntriesIndex(state: SessionManagerState): SessionEntriesIndex {
	state.entriesIndex ??= new SessionEntriesIndex(sessionPaths(state.meta).current);
	return state.entriesIndex;
}

export function readCurrentEntries(state: SessionManagerState): ReadonlyArray<SessionEntry> {
	return currentEntriesIndex(state).read();
}
