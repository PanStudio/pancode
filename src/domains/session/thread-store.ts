// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Goal thread headers and session membership. A header lives at `pancodeStateDir()/threads/<id>.json`; a session's
 * `meta.json` `threadId` is the only membership pointer, so recovery enumerates members, never headers. Every
 * mutation runs under the catalog lock and revalidates what the caller observed; a header is durable before any
 * pointer names it.
 */
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import { makeDirectorySync } from "../../core/make-directory.js";
import { isSameOrDescendant } from "../../core/path-containment.js";
import { isSafeId } from "../../core/safe-id.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import type { ThreadSettingsLayer } from "../../core/settings-layers.js";
import { readStateFileSync } from "../../core/state-boundary.js";
import { withStateFileLockSync } from "../../core/state-file-lock.js";
import { type ThreadConfig, threadConfigIssue } from "../../core/thread-config.js";
import { pancodeStateDir, pancodeStatePath, resolvePancodeDirs } from "../../core/xdg.js";
import { findSessionDir, readSessionMeta, SESSION_FILE_MODE } from "../../engine/session.js";
import { sessionLiveOwner } from "../../lib/heartbeat/live-owner.js";
import { scratchRootProblem } from "../../lib/scratch-roots/scratch-roots.js";
import type { SessionMeta } from "./contract.js";
import { listSessionListing, listSessionWorkspaces } from "./history.js";
import { ownedSessionState, persistSessionMeta } from "./manager.js";
import type {
	AttachToMemberGoal,
	Disposition,
	EditMemberGoal,
	EffectiveThreadId,
	ListGoalMembers,
	MemberRef,
	MoveGoalMember,
	Thread,
	ThreadEdit,
	ThreadForMember,
	ThreadLinks,
	ThreadResources,
} from "./thread-contract.js";

/** What the caller observed has moved on: the member changed goal, or the goal changed revision. Refresh and retry. */
export class GoalChangedError extends Error {
	constructor(message = "Goal changed; refresh first") {
		super(message);
		this.name = "GoalChangedError";
	}
}

const DISPOSITIONS: ReadonlySet<string> = new Set<Disposition>(["open", "parked", "settled", "archived"]);
const TITLE_SOURCES: ReadonlySet<string> = new Set<Thread["titleSource"]>(["provisional", "semantic", "user"]);

/** A goal id is its founding session's id behind `t_`; the founder never changes. */
function isThreadId(id: unknown): id is string {
	return typeof id === "string" && id.startsWith("t_") && isSafeId(id.slice(2));
}

export const effectiveThreadId: EffectiveThreadId = (member) => member.threadId ?? `t_${member.id}`;

function threadDir(): string {
	return join(pancodeStatePath(), "threads");
}

function threadPath(id: string): string {
	if (!isThreadId(id)) throw new Error(`Invalid goal id: ${String(id)}`);
	return join(threadDir(), `${id}.json`);
}

function isIso(value: unknown): value is string {
	return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function nonEmpty(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function linksIssue(links: unknown): string | null {
	if (links === undefined) return null;
	if (!links || typeof links !== "object" || Array.isArray(links)) return "links is not an object";
	const { local, forge, plan } = links as ThreadLinks;
	if (local !== undefined) {
		if (!nonEmpty(local.worktree) || !local.worktree.startsWith("/")) return "local worktree is not an absolute path";
		if (!nonEmpty(local.branch) || !local.branch.startsWith("refs/heads/")) return "local branch is not refs/heads/...";
		if (!nonEmpty(local.targetRef) || !local.targetRef.startsWith("refs/") || local.targetRef === local.branch)
			return "local targetRef is not a distinct full ref";
		if (typeof local.startOid !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(local.startOid))
			return "local startOid is not a full object id";
	}
	if (forge !== undefined) {
		const part = (value: unknown) => nonEmpty(value) && /^[A-Za-z0-9._-]+$/.test(value);
		if (!part(forge.host) || !part(forge.owner) || !part(forge.repo)) return "forge identity is invalid";
		if (forge.kind !== "pr" && forge.kind !== "issue") return "forge kind is not pr or issue";
		if (!Number.isSafeInteger(forge.number) || forge.number <= 0) return "forge number is not a positive integer";
	}
	if (plan !== undefined && (!isSafeId(plan.sessionId) || !nonEmpty(plan.rootId))) return "plan link is invalid";
	return null;
}

function resourcesIssue(resources: unknown): string | null {
	if (resources === undefined) return null;
	if (!resources || typeof resources !== "object" || Array.isArray(resources)) return "resources is not an object";
	const { folders } = resources as ThreadResources;
	if (!Array.isArray(folders)) return "resources folders is not a list";
	for (const folder of folders) {
		if (typeof folder !== "string" || !isAbsolute(folder) || normalize(folder) !== folder || /.[\\/]$/.test(folder))
			return "resources folder is not a canonical absolute path";
	}
	return new Set(folders).size === folders.length ? null : "resources folders repeat";
}

function threadIssue(value: unknown, id: string): string | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return "not an object";
	const t = value as Partial<Thread>;
	if (t.version !== 1) return "unsupported version";
	if (t.id !== id) return "id does not match its file";
	if (t.goal !== null && typeof t.goal !== "string") return "goal is not text";
	if (t.title !== null && typeof t.title !== "string") return "title is not text";
	if (!TITLE_SOURCES.has(t.titleSource as string)) return "unknown title source";
	if (!DISPOSITIONS.has(t.disposition as string)) return "unknown disposition";
	if (!Number.isSafeInteger(t.revision) || (t.revision as number) <= 0) return "revision is not a positive integer";
	if (!isIso(t.createdAt) || !isIso(t.updatedAt)) return "timestamps are not ISO";
	return (
		linksIssue(t.links) ?? resourcesIssue(t.resources) ?? (t.config === undefined ? null : threadConfigIssue(t.config))
	);
}

function loadThread(id: string): Thread | null {
	const file = threadPath(id);
	let bytes: Buffer;
	try {
		bytes = readStateFileSync(pancodeStatePath(), file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(bytes.toString("utf8"));
	} catch {
		parsed = undefined;
	}
	const issue = threadIssue(parsed, id);
	if (issue !== null) {
		throw new Error(`Goal record ${file} is unreadable (${issue}); repair or remove that file to restore the goal`);
	}
	return parsed as Thread;
}

/** An explicit pointer must name a published header; a missing one is reported, never replaced by a new goal. */
function requireThread(id: string): Thread {
	const thread = loadThread(id);
	if (!thread) {
		throw new Error(
			`Goal record ${threadPath(id)} is missing; a session points at it, so restore that file or move the session`,
		);
	}
	return thread;
}

/**
 * Reading a goal never writes: an implicit singleton without a header is synthetic at revision 0, homed in its
 * founder's cwd. Opening a folder makes that thread, and its first edit materializes the home with it.
 */
export const threadForMember: ThreadForMember = (member) => {
	if (member.threadId !== undefined) return requireThread(member.threadId);
	const id = effectiveThreadId(member);
	return (
		loadThread(id) ?? {
			version: 1,
			id,
			goal: null,
			title: null,
			titleSource: "provisional",
			disposition: "open",
			revision: 0,
			createdAt: member.createdAt,
			updatedAt: member.createdAt,
			// A session's cwd is `process.cwd()`, already the real path, so the read needs no filesystem call.
			resources: { folders: [normalize(member.cwd)] },
		}
	);
};

/**
 * Where a thread with no folder runs: `$XDG_STATE_HOME/pancode-scratch/<id>`, beside PanCode's state root and never
 * inside it, since PanCode's own trees are read-only to every session and the floor refuses writes there.
 */
function threadScratchDir(id: string): string {
	if (!isThreadId(id)) throw new Error(`Invalid goal id: ${String(id)}`);
	return join(dirname(pancodeStatePath()), "pancode-scratch", id);
}

/** The thread's folders, home first; a goal without recorded folders is homed in its founding session's folder. */
export function threadFolders(thread: Thread): string[] {
	if (thread.resources !== undefined) return [...thread.resources.folders];
	try {
		return [normalize(freshMember(thread.id.slice(2)).cwd)];
	} catch {
		// The founding session is gone, so the goal has no folder until one is attached.
		return [];
	}
}

/**
 * The folder a new session of this thread starts in: home, or for a thread with no folder its scratch directory,
 * created owner-only on first use. The PanTerm tab a goal opens in starts here (lane T3).
 */
export function threadHome(thread: Thread): string {
	const home = threadFolders(thread)[0];
	if (home !== undefined) return home;
	const dir = threadScratchDir(thread.id);
	// Owner-only at both levels: the parent is PanCode's, and a goal's scratch work is the operator's alone.
	makeDirectorySync(dirname(dir), 0o700);
	makeDirectorySync(dir, 0o700);
	return dir;
}

/**
 * Why a folder may never be a goal's folder: the home or a system tree, a hidden folder of the home (keys, settings
 * and the tools on PATH, `~/.local/bin/pancode` among them), or a folder that holds or sits in PanCode's own roots.
 */
function folderAuthorityProblem(folder: string): string | null {
	const problem = scratchRootProblem(folder);
	if (problem !== null) return `it ${problem}`;
	const fromHome = relative(homedir(), folder);
	if (fromHome !== "" && !isAbsolute(fromHome) && fromHome.split(sep)[0]?.startsWith(".") === true)
		return "it is inside a hidden folder of the home";
	const own = Object.values(resolvePancodeDirs());
	return own.some((root) => isSameOrDescendant(folder, root) || isSameOrDescendant(root, folder))
		? "it holds or is inside PanCode's own folders"
		: null;
}

/**
 * Why an attached folder cannot be a root this run, or null when it can. A missing folder is refused by its own
 * path, never replaced by an existing ancestor; a root above or inside the session's folder is refused too, since a
 * delete could reach the workspace from it and edits there would read as scratch output instead of changes.
 */
export function threadRootProblem(folder: string, cwd: string): string | null {
	try {
		if (realpathSync(folder) !== folder) return "its path now resolves elsewhere; detach and attach it again";
		if (!statSync(folder).isDirectory()) return "it is not a directory";
	} catch {
		// Gone or unreadable since it was attached.
		return "it is missing";
	}
	const problem = folderAuthorityProblem(folder);
	if (problem !== null) return problem;
	if (isSameOrDescendant(cwd, folder)) return "it contains this session's folder";
	return isSameOrDescendant(folder, cwd) ? "it is inside this session's folder" : null;
}

/**
 * The member's thread as a settings layer: its config and the attached folders beyond home that may be roots now, or
 * null when it sets neither, so a session without thread config or extra folders layers nothing. Home is never a
 * root: a session that joined the goal from another folder gains only what was attached to the goal.
 */
export function threadSettingsLayer(member: SessionMeta, cwd: string): ThreadSettingsLayer | null {
	const thread = threadForMember(member);
	const roots = (thread.resources?.folders ?? [])
		.slice(1)
		.filter((folder) => folder !== cwd && threadRootProblem(folder, cwd) === null);
	if (thread.config === undefined && roots.length === 0) return null;
	return { path: threadPath(thread.id), config: thread.config ?? {}, roots };
}

/**
 * Every readable session in every workspace, enriched as `/resume` lists them (name, first ask, last activity), so a
 * goal can fall back to its founder's first ask and resume its most recently active member. Membership is read from
 * these, never from headers.
 */
export const listGoalMembers: ListGoalMembers = () =>
	listSessionWorkspaces().flatMap((workspace) => listSessionListing(workspace.cwd).sessions);

function withCatalogLock<T>(fn: () => T): T {
	const dir = join(pancodeStateDir(), "threads");
	// Owner-only like the session ledgers; the lock and the header write would otherwise create it with the umask.
	makeDirectorySync(dir, 0o700);
	return withStateFileLockSync(join(dir, "catalog"), fn);
}

/** The member as its owner sees it now: this process's live state when it holds the session, else its file. */
function freshMember(sessionId: string): SessionMeta {
	return ownedSessionState(sessionId)?.meta ?? (readSessionMeta(sessionId) as SessionMeta);
}

/** Bumped by every goal write this process makes, so a reader caches what it derives from a goal until one. */
let writes = 0;
export function threadStoreGeneration(): number {
	return writes;
}

function save(thread: Thread): Thread {
	const next: Thread = { ...thread, revision: thread.revision + 1, updatedAt: new Date().toISOString() };
	const issue = threadIssue(next, thread.id);
	if (issue !== null) throw new Error(`Invalid goal update for ${thread.id}: ${issue}`);
	safeResourceWrite(threadPath(next.id), `${JSON.stringify(next, null, 2)}\n`, { mode: SESSION_FILE_MODE });
	writes += 1;
	return next;
}

function materialize(member: SessionMeta): Thread {
	const thread = threadForMember(member);
	return thread.revision === 0 ? save(thread) : thread;
}

/** Revalidate an observation under the catalog lock: same effective goal, same revision. */
function observed(ref: MemberRef): { member: SessionMeta; thread: Thread } {
	const member = freshMember(ref.sessionId);
	if (effectiveThreadId(member) !== ref.threadId) throw new GoalChangedError("Goal membership changed; refresh first");
	const thread = threadForMember(member);
	if (thread.revision !== ref.revision) throw new GoalChangedError();
	return { member, thread };
}

export const attachToMemberGoal: AttachToMemberGoal = (member) =>
	withCatalogLock(() => {
		const fresh = freshMember(member.id);
		if (effectiveThreadId(fresh) !== effectiveThreadId(member))
			throw new GoalChangedError("Goal membership changed; refresh first");
		return materialize(fresh).id;
	});

/** A new session may join only a published goal that is not archived. */
export function requireJoinableThread(id: string): string {
	if (!isThreadId(id)) throw new Error(`Invalid goal id: ${String(id)}`);
	if (requireThread(id).disposition === "archived") throw new Error("Restore the goal before adding a session to it");
	return id;
}

function oneLine(text: string): string | null {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > 0 ? line : null;
}

/** An attached folder exists, is a directory, and is stored by its real path so two spellings never both attach. */
function canonicalFolder(folder: string): string {
	if (typeof folder !== "string" || !isAbsolute(folder)) throw new Error(`Folder is not an absolute path: ${folder}`);
	let real: string;
	try {
		real = realpathSync(folder);
	} catch (error) {
		throw new Error(`Folder ${folder} cannot be attached: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!statSync(real).isDirectory()) throw new Error(`Folder ${folder} is not a directory`);
	const problem = folderAuthorityProblem(real);
	if (problem !== null) throw new Error(`Folder ${folder} cannot be attached: ${problem}`);
	return real;
}

function realOrNull(path: string): string | null {
	try {
		return realpathSync(path);
	} catch {
		// Missing or unreadable: callers fall back to the stored or given spelling.
		return null;
	}
}

function applyEdit(thread: Thread, edit: ThreadEdit, founder: boolean): Thread | null {
	switch (edit.kind) {
		case "rename": {
			const title = oneLine(edit.title);
			return { ...thread, title, titleSource: title === null ? "provisional" : "user" };
		}
		case "semantic": {
			const title = oneLine(edit.title);
			// Only the founder names its goal, and never over the operator's own title.
			if (!founder || thread.titleSource === "user" || title === null || title === thread.title) return null;
			return { ...thread, title, titleSource: "semantic" };
		}
		case "goal": {
			const goal = edit.goal.trim();
			return { ...thread, goal: goal.length > 0 ? goal : null };
		}
		case "disposition":
			if (!DISPOSITIONS.has(edit.value)) throw new Error(`Unknown goal disposition: ${String(edit.value)}`);
			return edit.value === thread.disposition ? null : { ...thread, disposition: edit.value };
		case "links": {
			const links = Object.fromEntries(Object.entries(edit.links).filter(([, value]) => value !== undefined));
			const issue = linksIssue(links);
			if (issue !== null) throw new Error(`Invalid goal link: ${issue}`);
			const { links: _prior, ...rest } = thread;
			return Object.keys(links).length > 0 ? { ...rest, links } : rest;
		}
		case "attach": {
			const folder = canonicalFolder(edit.folder);
			const folders = threadFolders(thread);
			return folders.includes(folder) ? null : { ...thread, resources: { folders: [...folders, folder] } };
		}
		case "detach": {
			const folders = threadFolders(thread);
			// A folder that no longer exists still detaches by the path it was attached under.
			const at = folders.findIndex((folder) => folder === normalize(edit.folder) || folder === realOrNull(edit.folder));
			if (at === -1) throw new Error(`Folder ${edit.folder} is not attached to this goal`);
			folders.splice(at, 1);
			return { ...thread, resources: { folders } };
		}
		case "config": {
			const config: ThreadConfig = Object.fromEntries(
				Object.entries(edit.config).filter(([, value]) => value !== undefined),
			) as ThreadConfig;
			const issue = threadConfigIssue(config);
			if (issue !== null) throw new Error(`Invalid goal ${issue}`);
			const { config: _prior, ...rest } = thread;
			return Object.keys(config).length > 0 ? { ...rest, config } : rest;
		}
	}
}

export const editMemberGoal: EditMemberGoal = (expected, edit) =>
	withCatalogLock(() => {
		const { thread } = observed(expected);
		const next = applyEdit(thread, edit, expected.threadId === `t_${expected.sessionId}`);
		return next === null ? thread : save(next);
	});

/**
 * Catalog lock, then the moved session's meta lock (the lock resume claims ownership under). The session moves
 * alone: its runs follow their owner, its forks keep their own pointers. A session another process holds is refused;
 * one this process holds is written through its live state so its next checkpoint carries the move.
 */
export const moveGoalMember: MoveGoalMember = (expected, to, confirmEmptySource) =>
	withCatalogLock(() => {
		const metaPath = join(findSessionDir(expected.sessionId), "meta.json");
		withStateFileLockSync(metaPath, () => {
			const { member } = observed(expected);
			const { member: anchor, thread: target } = observed(to);
			if (to.threadId === expected.threadId) return;
			const owned = ownedSessionState(member.id);
			if (owned?.writer.fenced) throw new Error("This session was released to another process; reopen it first");
			if (!owned) {
				const owner = sessionLiveOwner(member);
				if (owner) throw new Error(`Session ${member.id} is open in process ${owner.pid}; close it there first`);
			}
			if (target.disposition === "archived") throw new Error("Restore the destination goal first");
			if (
				!confirmEmptySource &&
				!listGoalMembers().some((m) => m.id !== member.id && effectiveThreadId(m) === expected.threadId)
			) {
				throw new Error("This is the goal's last session; confirm that the goal leaves navigation");
			}
			// The destination header is durable before the pointer that names it.
			const destination = materialize(anchor).id;
			if (owned) {
				owned.meta.threadId = destination;
				persistSessionMeta(owned);
			} else {
				safeResourceWrite(metaPath, JSON.stringify({ ...member, threadId: destination }, null, 2), {
					mode: SESSION_FILE_MODE,
				});
			}
		});
	});
