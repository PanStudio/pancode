// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Goal threads: the shared contract between the store (`thread-store.ts`), the projection and evidence readers
 * (`thread-projection.ts`, `thread-evidence.ts`) and the rail sprites (`interactive/theme/rail-sprites.ts`).
 * A thread is an operator goal that owns 1..n sessions. Session `meta.json` `threadId` is the sole membership
 * pointer; absent means the implicit singleton `t_<ownSessionId>`.
 */
import type { ThreadConfig } from "../../core/thread-config.js";
import type { SessionMeta } from "./contract.js";

export type { ThreadConfig };

export type Disposition = "open" | "parked" | "settled" | "archived";

export type ThreadLinks = {
	local?: { worktree: string; branch: string; targetRef: string; startOid: string };
	forge?: { host: string; owner: string; repo: string; kind: "pr" | "issue"; number: number };
	plan?: { sessionId: string; rootId: string };
};

/**
 * Folders the thread works in: absolute, canonical, unique. `folders[0]` is home (its sessions' cwd and the source of
 * project `.pancode/` settings); every other folder is attached by the operator and is a writable root for the
 * goal's sessions and local workers.
 * An empty list is a thread with no folder, which runs in its own scratch directory. A goal saved without
 * `resources` is homed in its founding session's folder.
 */
export type ThreadResources = { folders: string[] };

/** `pancodeStateDir()/threads/<id>.json`, v1. A synthetic header that was never written has revision 0. */
export type Thread = {
	version: 1;
	id: string;
	goal: string | null;
	title: string | null;
	titleSource: "provisional" | "semantic" | "user";
	disposition: Disposition;
	revision: number;
	createdAt: string;
	updatedAt: string;
	links?: ThreadLinks;
	resources?: ThreadResources;
	/** Panos settings for this thread, layered above the project's local settings. */
	config?: ThreadConfig;
};

/** What the caller observed: a member, its effective goal and that goal's revision. Stale observations are refused. */
export type MemberRef = { sessionId: string; threadId: string; revision: number };

export type ThreadState = "Active" | "Needs you" | "Parked" | "Settled" | "Archived";

/**
 * `rename` is the operator's title (`titleSource: "user"`). `semantic` is the founder's generated title: it applies
 * only when `expected.sessionId` founded the goal and the title is not the operator's, and never rewrites `goal`.
 */
export type ThreadEdit =
	| { kind: "rename"; title: string }
	| { kind: "semantic"; title: string }
	| { kind: "goal"; goal: string }
	| { kind: "disposition"; value: Disposition }
	| { kind: "links"; links: ThreadLinks }
	/** An existing directory, canonicalized; the first folder of a thread with none becomes home. */
	| { kind: "attach"; folder: string }
	/** Detaching home makes the next folder home; detaching the last leaves the thread with no folder. */
	| { kind: "detach"; folder: string }
	/** Replaces the whole thread config; an empty object removes it. */
	| { kind: "config"; config: ThreadConfig };

export type ThreadRun = {
	runId: string;
	sessionId: string;
	rootId?: string;
	live: boolean;
	needsYou: boolean;
	completed: boolean;
	/** A fleet root's known step counts (`runId === rootId`); absent when the denominator is unknown. */
	steps?: { done: number; total: number };
};

export type Evidence = {
	plan: "unknown" | "running" | "passed";
	git: "unknown" | "neutral" | "review" | "shipped";
	reasons: readonly string[];
};

export type Signals = {
	currentId: string | null;
	live: ReadonlySet<string>;
	waiting: ReadonlySet<string>;
	runs: readonly ThreadRun[];
	evidence: Evidence;
};

export type ThreadRow = {
	id: string;
	revision: number;
	title: string;
	state: ThreadState;
	reason: string;
	current: boolean;
	sessionId: string;
	members: readonly SessionMeta[];
	folders: readonly string[];
	activeRuns: number;
	completedRuns: number;
	steps: { done: number; total: number } | null;
};

// A (`thread-store.ts`): store and lifecycle. Edit and move revalidate under the catalog lock; a member this process
// owns is written through its live session state, a member another process owns is refused.
export type EffectiveThreadId = (member: SessionMeta) => string;
export type ThreadForMember = (member: SessionMeta) => Thread;
export type ListGoalMembers = () => readonly SessionMeta[];
/** Materialize the member's goal header (revision 0 becomes 1) and return its id, for an explicit pointer. */
export type AttachToMemberGoal = (member: SessionMeta) => string;
export type EditMemberGoal = (expected: MemberRef, edit: ThreadEdit) => Thread;
/** `to` names any member of the destination goal. */
export type MoveGoalMember = (expected: MemberRef, to: MemberRef, confirmEmptySource: boolean) => void;

// B (`thread-evidence.ts`, `thread-projection.ts`): returned rows carry only the members the caller supplies.
export type ReadThreadEvidence = (
	thread: Thread,
	members: readonly SessionMeta[],
	signal: AbortSignal,
) => Promise<Evidence>;
export type ProjectThread = (thread: Thread, members: readonly SessionMeta[], signals: Signals) => ThreadRow;

// D (`interactive/theme/rail-sprites.ts`): one reserved slot; placements are stable across frames and disposed with
// the rail.
export type RailSprite =
	| "folder"
	| "filter"
	| "goal"
	| "input"
	| "pause"
	| "check"
	| "archive"
	| "steps"
	| "expand"
	| "collapse";
export type RailSpriteRenderer = (id: RailSprite, placement: string, ascii: boolean) => string;
