// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { SkillActivation } from "../../core/skill-activation.js";
import type { PancodeSessionMeta, PancodeTurnRecord } from "../../engine/session.js";
import type { SessionEntry } from "./entries.js";
import type { TreeSnapshot } from "./tree/navigator.js";
import type { WorkspaceSnapshot } from "./workspace/index.js";

export type SessionLookbackOrigin = "operator-tui" | "operator-acp" | "headless" | "agent-launched" | "unknown";

export interface SessionLookbackMeta {
	eligibility: "opted-in" | "ineligible";
	confirmedAtClose: boolean;
	flowRestricted: boolean;
	origin: SessionLookbackOrigin;
}

/**
 * Domain-level session metadata. Extends the engine's on-disk meta with
 * optional fork pointers and checkpoint bookkeeping. The extra fields live
 * alongside the engine's keys in the same meta.json; readers that only know
 * about PancodeSessionMeta ignore them.
 */
export type PancodeSessionMetaExtension = {
	/** The goal this session belongs to (`thread-contract.ts`); absent means its own singleton `t_<id>`. */
	threadId?: string;
	parentSessionId?: string | null;
	parentTurnId?: string | null;
	lastCheckpointAt?: string | null;
	lastCheckpointReason?: string | null;
	/** Latest display name discovered from sessionInfo entries. */
	name?: string;
	/** Latest non-empty turn labels discovered from sessionInfo entries. */
	labels?: string[];
	/**
	 * First user-message text in current.jsonl, whitespace-collapsed; the
	 * /resume picker names the row by it rather than by a uuid prefix.
	 */
	firstMessagePreview?: string;
	/** Count of user-role message entries; tool calls and bookkeeping entries do not count. */
	messageCount?: number;
	hasModelTurn?: boolean;
	/**
	 * The route the session runs on now, from its newest `modelChange` entry,
	 * discovered at listing like `name`. Absent when it never switched; `connection`
	 * and `model` stay the session-start route the ledger's switches fold onto.
	 */
	currentConnection?: string;
	currentModel?: string;
	/**
	 * Latest entry timestamp in current.jsonl, falling back to the file's
	 * mtime; the picker ranks by it rather than by creation time.
	 */
	lastActivityAt?: string;
	/**
	 * Workspace snapshot captured at session bind. Populated by probeWorkspace
	 * during create(); read-only thereafter. Omitted on resumed sessions that
	 * pre-date this field; context(scope="workspace") lazy-fills then.
	 */
	workspace?: WorkspaceSnapshot;
	/** Ordered record of skills activated in this session. */
	skillActivations?: SkillActivation[];
	/**
	 * The turn `/tree` last switched the append point to, persisted so it
	 * survives quit + resume. `resume()`/`switchBranch()` prefer this over
	 * inferring the leaf from timestamps (`computeLeafId`) when it still
	 * names a real turn; a plain append clears it, since once the tree grows
	 * past it the inferred newest-node leaf is correct again.
	 */
	pinnedLeafTurnId?: string | null;
	/**
	 * The last complete message turn in the ledger when `pinnedLeafTurnId` was
	 * recorded. If a crash leaves a newer complete message appended before
	 * metadata clears the pin, reopen sees the tail moved past this id and
	 * ignores and clears the stale pin.
	 */
	pinnedLeafAfterTurnId?: string | null;
	/**
	 * Idle Look back eligibility and restriction metadata recorded by this session's
	 * lifecycle. Absent on older sessions recorded before Look back opt-in existed,
	 * which readers treat as ineligible without opening `current.jsonl`.
	 */
	lookback?: SessionLookbackMeta;
};

export type SessionMeta = PancodeSessionMeta & PancodeSessionMetaExtension;

/**
 * A recorded session under a workspace whose metadata or ledger this build
 * cannot read. Returned separately from readable `SessionMeta` rows so callers
 * that operate on valid sessions never mistake one for a loadable session.
 */
export interface UnreadableSession {
	id: string;
	cwd: string;
	dir: string;
	path: string;
	reason: string;
	lastActivityAt: string;
}

/** Readable and unreadable sessions discovered under one workspace, each sorted newest first. */
export interface SessionListing {
	sessions: SessionMeta[];
	unreadable: UnreadableSession[];
}

export type TurnInput = Omit<PancodeTurnRecord, "id" | "at"> & { id?: string; at?: string };

/**
 * Rich entry input: caller may omit turnId and timestamp so the manager can
 * fill them with a uuid v7 + now(). parentTurnId still has to be supplied
 * (or null for the first entry in a branch). Distributes across the union
 * so every kind keeps its discriminant + kind-specific fields.
 */
export type SessionEntryInput = SessionEntry extends infer T
	? T extends SessionEntry
		? Omit<T, "turnId" | "timestamp"> & { turnId?: string; timestamp?: string }
		: never
	: never;

export interface SessionCreateInput {
	/** An existing goal header the new session joins with its first meta write; absent starts its own singleton. */
	threadId?: string;
	cwd?: string;
	model?: string;
	connection?: string;
	/** Folded into the initial `current.jsonl` write so session creation needs no second append+fsync. */
	thinkingLevel?: { level: string; effectiveLevel?: string };
}

export interface SessionContract {
	current(): SessionMeta | null;
	/** Publish a live identity for attach without creating a history entry before the first turn. */
	reserveId?(): string;
	/** Immutable entries from the current ledger, reconciled with external writes. */
	readEntries(): ReadonlyArray<SessionEntry>;
	create(input?: SessionCreateInput): SessionMeta;
	/** Off-loop session creation: awaits prior writer close before writing the new session asynchronously. */
	createAsync(input?: SessionCreateInput): Promise<SessionMeta>;
	/** Active off-loop `createAsync()` promise while `/new` is in flight, or null when settled. */
	pendingCreate(): Promise<SessionMeta> | null;
	append(turn: TurnInput, opts?: { onAppend?: () => void }): PancodeTurnRecord;
	/**
	 * Append a structured entry (compactionSummary, branchSummary,
	 * modelChange and the like) to the current session.
	 */
	appendEntry(entry: SessionEntryInput): SessionEntry;
	/**
	 * Append a structured entry to `sessionId` when it is current or at rest.
	 * Returns true when durably appended, false while a writer is closing or
	 * another live process holds the session (SPEC L3).
	 */
	appendEntryToOther?(sessionId: string, entry: SessionEntryInput): boolean;
	/** Append a skill activation ledger entry and mirror it into meta.json. */
	recordSkillActivation(activation: SkillActivation): SkillActivation;
	/**
	 * File the admitted host response under the user entry whose reminder carries these exact bytes. Null when the
	 * committed request does not carry them, so no receipt is filed.
	 */
	recordHostSkillActivation(activation: SkillActivation, turnId: string, body: string): SkillActivation | null;
	/** Write atomic checkpoint (flush current.jsonl appends and update meta.json). */
	checkpoint(reason?: string): Promise<void>;
	/** Synchronously make current.jsonl appends durable; used by write-ahead safety journals. */
	flushAppends?(): void;
	/** Load an existing session and make it current. */
	resume(sessionId: string): SessionMeta;
	/**
	 * Run the current session in `cwd` for this process (Continue here, when its recorded directory is gone):
	 * `current()` reports `cwd` and a workspace probed there, and `history()`, `resolveId()` and a `fork()` without a
	 * cwd use it, until another session becomes current. Nothing persisted changes; meta.json keeps the recorded
	 * directory, so the next resume asks again.
	 */
	bindWorkingDirectory(cwd: string): SessionMeta;
	/** Fork from a parent turn, producing a new session with parentId pointer. */
	fork(parentTurnId: string, input?: { cwd?: string }): SessionMeta;
	/**
	 * Fork `sessionId` from its file and make the child current, never writing the parent, which may be open in
	 * another process (SPEC L3). The fork point is `atTurnId` or the parent's last committed turn; `name` is part of
	 * the child's creation.
	 */
	forkFrom(sessionId: string, input?: { atTurnId?: string; name?: string }): SessionMeta;
	/**
	 * Name the current session; with none current, the name waits for the next `create()`, `resume()` or
	 * `forkFrom()`, which writes it as part of opening that session (`run --name`).
	 */
	nameSession(name: string): void;
	/**
	 * Return a serializable snapshot of the tree for a given session (defaults
	 * to the current session). Rebuilt from rows in `current.jsonl` with state
	 * in `meta.json` and resolved labels via `tree/navigator.ts`; the
	 * underlying on-disk artifacts stay engine-owned.
	 */
	tree(sessionId?: string): TreeSnapshot;
	/**
	 * The session's current leaf (next append point), equal to
	 * `tree(sessionId).leafId`. The current session answers from memory with
	 * no file read; another session falls back to its tree snapshot.
	 */
	leafId(sessionId?: string): string | null;
	/** Make `sessionId` current as `resume` does; the /tree overlay switches branches with it. */
	switchBranch(sessionId: string): SessionMeta;
	/**
	 * Move the current session's active append point to a turn in its tree.
	 * The interactive chat loop uses this id as the next parent while the
	 * on-disk tree keeps all sibling branches intact.
	 */
	switchTurn(turnId: string): SessionMeta;
	/**
	 * Persist a display-only label for `turnId` in the current session. The
	 * marker is a label entry with `targetTurnId` + `label` written through the
	 * live writer to the current session's current.jsonl. Empty `label` clears
	 * the marker.
	 */
	editLabel(turnId: string, label: string): void;
	/**
	 * Persist the session's display name as a session-wide SessionInfoEntry.
	 * Empty or whitespace-only names clear the name when history is rebuilt.
	 * If the target session is current, writes flow through the live writer;
	 * otherwise the entry is durably appended directly to its transcript.
	 */
	setName(name: string, sessionId?: string): void;
	/** Refuses the session that is open; `close()` it first. */
	deleteSession(id: string): void;
	/** List readable sessions for the current session's working directory, else the process cwd (most-recent first). */
	history(): ReadonlyArray<SessionMeta>;
	/** Readable and unreadable sessions for the folder `history()` takes, on request with those started through a link to it. */
	listing?(throughLinks?: boolean): SessionListing;
	/**
	 * Resolve a session id or unique id prefix for the current cwd from session metadata alone. An exact id wins,
	 * no match returns the input, and an ambiguous prefix returns its matches most-recent first.
	 */
	resolveId(idOrPrefix: string): string | { ambiguous: string[] };
	close(): Promise<void>;
}
