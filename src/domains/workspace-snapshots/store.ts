// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { makeDirectorySync } from "../../core/make-directory.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { errorText } from "../../core/type-guards.js";
import {
	readSessionFileEntries,
	recordedSessionIds,
	sessionCurrentPath,
	sessionRecorded,
} from "../../engine/session.js";
import { GITLINK_MODE, type GitCall, parseRawDiff, runGit, SnapshotUnavailableError } from "./git.js";
import { changedOutsideCalls, type WriteSpan } from "./outside-changes.js";
import {
	pinIdentity,
	type RefState,
	type RefsAtRisk,
	type RewindRef,
	readRefState,
	type SnapshotPin,
	STASH_PIN_LIMIT,
	snapshotPins,
	unpinnedRefs,
} from "./pins.js";
import { applyRewind, goneSkips, ignoredOccupied, leftOutPaths, placePins, planRewind } from "./rewind.js";
import {
	compactPrivateObjects,
	nameIndex,
	objectsCall,
	privateModes,
	type Repository,
	readConverted,
	repositoryStamp,
	type StagedWorkspace,
	type StagingContext,
	stageWorkspace,
	stillStaged,
} from "./staging.js";

/**
 * Workspace snapshots: the recoverability layer under autonomy. A snapshot is
 * a Git commit of the worktree as it stands (tracked files plus untracked files
 * that are not ignored), built in a private per-session index so the operator's
 * index, HEAD, branches and worktree are never touched. Refs live under
 * `refs/pancode/snapshots/<session>/<n>`, which Git keeps in the common
 * directory of a linked worktree, and each snapshot's ref pins (HEAD, the
 * stash, branches about to be deleted; see `pins.ts`) under
 * `refs/pancode/snapshots/<session>/pins/<n>/`. When the repository's
 * objects or refs cannot be written (a linked worktree whose common directory
 * an outer sandbox mounts read-only), snapshot objects go to a private object
 * directory under the session's state instead, borrowing the repository's
 * objects as an alternate, and those snapshots take no refs or pins. Only a Git work tree can be
 * snapshotted; everything else reports the snapshot unavailable and the
 * caller proceeds.
 *
 * Every Git process forks the whole session, so the snapshot of a turn's first
 * file write is made ready while the model still writes the call (`prepare`):
 * its commit, in an index of its own, without a ref or a log entry. The call
 * then asks Git, in two processes, whether the files still stand as they were
 * staged and has one more write the refs. If anything moved, the snapshot is
 * taken anew.
 */

const SNAPSHOT_REF_PREFIX = "refs/pancode/snapshots";
/** Untracked files above this are left out of a snapshot and listed as skipped. */
const SNAPSHOT_MAX_UNTRACKED_BYTES = 16 * 1024 * 1024;
const SNAPSHOT_TIMEOUT_MS = 20_000;
// Fixed snapshot retention bounds: keep up to 50 snapshots per session and prune snapshot state for
// sessions idle longer than 14 days (does not expire individual snapshots in active sessions); separate
// from `safety.snapshots` enablement (#66).
const SNAPSHOT_KEEP = 50;
const SNAPSHOT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const LOG_FILE = "log.json";
const PENDING_REWIND_NOTES_FILE = "pending-rewind-notes.json";
const PENDING_REWIND_MAX_ENTRIES = 10;
const PENDING_REWIND_MAX_PATHS = 20;

interface PendingRewindNote {
	n: number;
	restored: string[];
	removed: string[];
}

function readPendingRewindNotes(file: string): PendingRewindNote[] {
	try {
		if (!existsSync(file)) return [];
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (!Array.isArray(parsed)) return [];
		return parsed.filter(
			(entry): entry is PendingRewindNote =>
				entry !== null &&
				typeof entry === "object" &&
				typeof (entry as PendingRewindNote).n === "number" &&
				Array.isArray((entry as PendingRewindNote).restored) &&
				Array.isArray((entry as PendingRewindNote).removed),
		);
	} catch {
		return [];
	}
}

function recordPendingRewindNote(dir: string, outcome: Extract<RewindOutcome, { kind: "restored" }>): void {
	if (outcome.restored.length === 0 && outcome.removed.length === 0) return;
	const file = path.join(dir, PENDING_REWIND_NOTES_FILE);
	const existing = readPendingRewindNotes(file);
	existing.push({ n: outcome.n, restored: [...outcome.restored], removed: [...outcome.removed] });
	if (existing.length > PENDING_REWIND_MAX_ENTRIES) existing.splice(0, existing.length - PENDING_REWIND_MAX_ENTRIES);
	try {
		safeResourceWrite(file, `${JSON.stringify(existing, null, 2)}\n`);
	} catch {
		// Best-effort agent context note; never fail a completed rewind.
	}
}

function formatPathSample(paths: ReadonlyArray<string>): string {
	const shown = paths.slice(0, PENDING_REWIND_MAX_PATHS);
	const extra = paths.length - shown.length;
	return extra > 0 ? `${shown.join(", ")} (+${extra} more)` : shown.join(", ");
}

/**
 * Consume any pending `/rewind` restore notes recorded for `sessionId` since the previous turn,
 * returning a model-facing context note naming each snapshot and restored/removed files, or null.
 */
export function consumePendingRewindNote(stateDir: string, sessionId: string): string | null {
	if (sessionIdProblem(sessionId) !== null) return null;
	const file = path.join(snapshotsRoot(stateDir), sessionId, PENDING_REWIND_NOTES_FILE);
	if (!existsSync(file)) return null;
	const entries = readPendingRewindNotes(file);
	try {
		rmSync(file, { force: true });
	} catch {
		// Best-effort cleanup.
	}
	if (entries.length === 0) return null;
	const lines = entries.map((entry) => {
		const parts: string[] = [];
		if (entry.restored.length > 0) parts.push(`restored ${formatPathSample(entry.restored)}`);
		if (entry.removed.length > 0) parts.push(`removed ${formatPathSample(entry.removed)}`);
		return `snapshot #${entry.n}: ${parts.join("; ")}`;
	});
	return `[Rewind] The operator restored workspace files with /rewind (${lines.join(" | ")}). Re-read those files before assuming their earlier contents are still on disk.`;
}
/** A fixed identity, so a snapshot needs no Git identity from the operator. */
const SNAPSHOT_IDENTITY: Readonly<Record<string, string>> = {
	GIT_AUTHOR_NAME: "PanCode snapshot",
	GIT_AUTHOR_EMAIL: "snapshot@pancode.invalid",
	GIT_COMMITTER_NAME: "PanCode snapshot",
	GIT_COMMITTER_EMAIL: "snapshot@pancode.invalid",
};

export interface SnapshotSkip {
	path: string;
	why: "too-large" | "nested-repository";
	bytes?: number;
}

export interface WorkspaceSnapshotRecord {
	n: number;
	/** ISO time the snapshot was taken. */
	at: string;
	reason: string;
	tool?: string;
	toolCallId?: string;
	turnId?: string;
	tree: string;
	commit: string;
	/** Absent when the snapshot lives in the session's private object directory, which no repository ref can name. */
	ref?: string;
	skipped: SnapshotSkip[];
	/** Refs this snapshot keeps reachable. */
	pins: SnapshotPin[];
	/** ISO time the rewind this snapshot was taken for had written its files. */
	rewoundAt?: string;
}

export interface WorkspaceSnapshotRequest {
	reason: string;
	tool?: string;
	toolCallId?: string;
	turnId?: string;
	/** Refs the call is about to destroy or move; its branches are pinned at their tips. */
	refs?: RefsAtRisk;
}

export type WorkspaceSnapshotOutcome =
	| {
			kind: "taken";
			record: WorkspaceSnapshotRecord;
			reused: boolean;
			durationMs: number;
			/** Why some refs were not pinned; the files are still in the snapshot. */
			pinNote?: string;
			/** Refs at risk (`request.refs`) the snapshot does not hold, named for the operator. */
			unpinned?: string[];
	  }
	| { kind: "unavailable"; reason: string; durationMs: number };

export interface RewindKept {
	path: string;
	why: string;
	/** Nothing is left at the path and the snapshot has no copy, so a rewind does not bring its files back. */
	gone?: true;
}

export interface RewindPlan {
	n: number;
	/** Files written from the snapshot: overwritten when they differ, recreated when missing. */
	restore: string[];
	/** Files that exist now (tracked, or untracked and not ignored) but are absent from the snapshot. */
	remove: string[];
	/** Differences a rewind leaves alone, with the reason. */
	kept: RewindKept[];
	/** Those of `restore` and `remove` changed while nothing of this session ran; empty unless the preview was told what did. */
	outside: string[];
	/** The snapshot's ref pins against the refs as they stand; only a before-the-land rewind moves HEAD. */
	refs: RewindRef[];
}

export type RewindPreview = { kind: "plan"; plan: RewindPlan } | { kind: "unavailable"; reason: string };

export type RewindOutcome =
	| {
			kind: "restored";
			n: number;
			/** Taken just before the restore, so the rewind itself can be rewound. */
			preRewind: WorkspaceSnapshotRecord;
			restored: string[];
			removed: string[];
			kept: RewindKept[];
			failed: RewindKept[];
			/** Pins the operator brings back by hand with each `recover` command. */
			refs: RewindRef[];
	  }
	| { kind: "unavailable"; reason: string }
	| { kind: "failed"; reason: string; preRewind: WorkspaceSnapshotRecord };

export type SnapshotDifferences =
	| { kind: "counts"; counts: ReadonlyMap<number, number>; ignored?: ReadonlyMap<number, number> }
	| { kind: "unavailable"; reason: string };

export interface WorkspaceSnapshots {
	readonly sessionId: string;
	snapshot(request: WorkspaceSnapshotRequest): Promise<WorkspaceSnapshotOutcome>;
	/**
	 * Read the workspace ahead of the call that will ask for a snapshot; a reading no call asks for changes nothing
	 * later. Where a write is only `likely`, a session that holds no snapshot yet reads nothing.
	 */
	prepare(likely?: boolean): Promise<void>;
	/** This session's snapshots, newest first. */
	list(): WorkspaceSnapshotRecord[];
	/** How many files each snapshot differs from the workspace by, keyed by snapshot number. */
	differences(): Promise<SnapshotDifferences>;
	/** `others`: when the session's runs and other work the session file does not time ran; only with it is `outside` read. */
	preview(n: number, others?: ReadonlyArray<WriteSpan>): Promise<RewindPreview>;
	restore(n: number): Promise<RewindOutcome>;
}

interface WorkspaceSnapshotsOptions {
	stateDir: string;
	sessionId: string;
	/** Any directory inside the work tree; the snapshot covers the whole tree. */
	cwd: string;
	timeoutMs?: number;
	maxUntrackedBytes?: number;
	keep?: number;
}

/** Version 2 records carry their ref pins; an older log reads as a session with no snapshots. */
const SNAPSHOT_LOG_VERSION = 2;

interface SnapshotLog {
	version: typeof SNAPSHOT_LOG_VERSION;
	sessionId: string;
	workspace: string;
	commonDir: string;
	updatedAt: string;
	next: number;
	/** Oldest first. */
	snapshots: WorkspaceSnapshotRecord[];
}

/** Where sessions whose ids cannot name a ref keep their snapshot state. */
const INVALID_SESSION_DIR = "invalid";

function snapshotsRoot(stateDir: string): string {
	return path.join(stateDir, "snapshots");
}

/** Session ids become a directory name and a ref component, so both rules apply. */
function sessionIdProblem(id: string): string | null {
	const shaped = /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/u.test(id);
	return shaped && id.length <= 128 && !id.endsWith(".lock")
		? null
		: `session id ${JSON.stringify(id)} cannot name a snapshot ref`;
}

/**
 * One queue per session directory. The private index and the log are shared by
 * the tool registry and `/rewind`, and Git's own index lock would turn a race
 * into a failed snapshot rather than a wait.
 */
const sessionQueues = new Map<string, Promise<void>>();

function withSessionLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
	const prior = sessionQueues.get(key) ?? Promise.resolve();
	const run = prior.then(fn);
	const tail = run.then(
		() => undefined,
		() => undefined,
	);
	sessionQueues.set(key, tail);
	void tail.then(() => {
		if (sessionQueues.get(key) === tail) sessionQueues.delete(key);
	});
	return run;
}

function readLog(dir: string): SnapshotLog | null {
	try {
		const parsed = JSON.parse(readFileSync(path.join(dir, LOG_FILE), "utf8")) as Partial<SnapshotLog>;
		if (
			parsed.version !== SNAPSHOT_LOG_VERSION ||
			!Array.isArray(parsed.snapshots) ||
			typeof parsed.next !== "number" ||
			typeof parsed.workspace !== "string" ||
			typeof parsed.commonDir !== "string" ||
			typeof parsed.updatedAt !== "string"
		)
			return null;
		return parsed as SnapshotLog;
	} catch {
		// A missing or unreadable log is a session with no snapshots yet.
		return null;
	}
}

function writeLog(dir: string, log: SnapshotLog): void {
	safeResourceWrite(path.join(dir, LOG_FILE), `${JSON.stringify(log, null, 2)}\n`);
}

/** What a snapshot is made of, read in one go. */
interface WorkspaceReading {
	repo: Repository;
	log: SnapshotLog | null;
	/** The number the snapshot gets. */
	n: number;
	/** The refs, index and config files from before anything was read. */
	stamp: string;
	staged: StagedWorkspace;
	/** What {@link privateModes} found. */
	modes: Record<string, number>;
	refs: { state: RefState | null; note: string | null };
	/** Already made for a snapshot made ready. */
	commit?: string;
}

/** By session directory, the snapshot `prepare` made ready. Whatever stages the workspace next takes it away. */
const readySnapshots = new Map<string, WorkspaceReading>();
/** A ready snapshot is trusted as long as the plumbing config it was staged under. */
const READY_MS = 60_000;
/** What a land may take to merge into the checkout after its snapshot; a run's own times end before it. */
const LAND_MS = 60_000;
/** By then the request that carries a call's result is out, and the model's answer to it is not back yet. */
export const AFTER_REQUEST_MS = 100;
/** Session directories where none could be made ready in time; their calls wait for their own snapshot alone. */
const neverReady = new Set<string>();

function lines(text: string): string[] {
	return text
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
}

/**
 * Cheap and synchronous: whether a snapshot of `cwd` has a Git work tree to
 * capture, judged by a `.git` entry at or above it. Admission reads it on
 * every call of the operator's default to decide whether a destructive call a
 * snapshot would undo may run unasked; the snapshot itself still checks with
 * Git and the call is refused when that fails.
 */
export function workspaceSnapshotRepositoryPresent(cwd: string): boolean {
	for (let current = path.resolve(cwd); ; current = path.dirname(current)) {
		try {
			if (statSync(path.join(current, ".git"), { throwIfNoEntry: false }) !== undefined) return true;
		} catch {
			// An unreadable level cannot vouch for a repository; keep walking up.
		}
		if (path.dirname(current) === current) return false;
	}
}

/** Git knows these two trees without the object being stored. */
const EMPTY_TREE = {
	sha1: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
	sha256: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
};

async function resolveRepository(cwd: string, deadline: number): Promise<Repository> {
	if (!existsSync(cwd)) throw new SnapshotUnavailableError(`workspace ${cwd} does not exist`);
	// One call answers every case: a bare repository and a .git directory print
	// their two booleans before --show-toplevel fails, and outside a repository
	// nothing prints at all.
	const out = await runGit(
		[
			"rev-parse",
			"--is-bare-repository",
			"--is-inside-work-tree",
			"--show-toplevel",
			"--git-common-dir",
			"--git-path",
			"index",
			"--show-object-format",
		],
		{ cwd, deadline, allowExit: [128] },
	);
	const [bare, inside, root, commonDir, realIndex, format] = lines(out.stdout);
	if (bare === undefined) {
		const detail = lines(out.stderr)[0] ?? "";
		throw new SnapshotUnavailableError(
			/not a git repository/iu.test(detail) ? "not a git repository" : `git rev-parse failed: ${detail}`,
		);
	}
	if (bare === "true") throw new SnapshotUnavailableError("bare repository");
	if (inside !== "true" || root === undefined || commonDir === undefined || realIndex === undefined)
		throw new SnapshotUnavailableError("not inside a git work tree");
	return {
		root: path.resolve(root),
		commonDir: path.resolve(cwd, commonDir),
		realIndex: path.resolve(cwd, realIndex),
		emptyTree: EMPTY_TREE[format === "sha256" ? "sha256" : "sha1"],
	};
}

async function deleteRefs(cwd: string, refs: ReadonlyArray<string>, deadline: number, gitDir?: string): Promise<void> {
	if (refs.length === 0) return;
	await runGit([...(gitDir !== undefined ? [`--git-dir=${gitDir}`] : []), "update-ref", "--stdin"], {
		cwd,
		deadline,
		input: refs.map((ref) => `delete ${ref}\n`).join(""),
	});
}

async function sessionRefs(cwd: string, sessionId: string, deadline: number, gitDir?: string): Promise<string[]> {
	const out = await runGit(
		[
			...(gitDir !== undefined ? [`--git-dir=${gitDir}`] : []),
			"for-each-ref",
			"--format=%(refname)",
			`${SNAPSHOT_REF_PREFIX}/${sessionId}/`,
		],
		{ cwd, deadline },
	);
	return lines(out.stdout);
}

export function createWorkspaceSnapshots(options: WorkspaceSnapshotsOptions): WorkspaceSnapshots {
	const { stateDir, sessionId, cwd } = options;
	const timeoutMs = options.timeoutMs ?? SNAPSHOT_TIMEOUT_MS;
	const maxUntrackedBytes = options.maxUntrackedBytes ?? SNAPSHOT_MAX_UNTRACKED_BYTES;
	const keep = Math.max(1, options.keep ?? SNAPSHOT_KEEP);
	const idProblem = sessionIdProblem(sessionId);
	const dir = path.join(snapshotsRoot(stateDir), idProblem === null ? sessionId : INVALID_SESSION_DIR);
	const indexFile = path.join(dir, "index");
	const privateObjects = path.join(dir, "objects");
	const staging: StagingContext = { dir, indexFile, privateObjects, maxUntrackedBytes, keep };
	// A snapshot that is only ready stays out of the private index: what no call used never shows in a later one.
	const ahead: StagingContext = { ...staging, indexFile: `${indexFile}.ahead` };

	const objects = (repo: Repository, call: GitCall): GitCall => objectsCall(privateObjects, repo, call);

	const stage = (repo: Repository, deadline: number): Promise<StagedWorkspace> => {
		readySnapshots.delete(dir);
		return stageWorkspace(staging, repo, deadline);
	};

	const readWorkspace = async (
		branches: ReadonlyArray<string>,
		deadline: number,
		context = staging,
	): Promise<WorkspaceReading> => {
		const repo = await resolveRepository(cwd, deadline);
		const log = readLog(dir);
		if (log !== null && log.workspace !== repo.root)
			throw new SnapshotUnavailableError(`this session's snapshots belong to ${log.workspace}`);
		const stamp = repositoryStamp(repo);
		// Refs are read beside staging: neither touches the other's state, and a
		// failed read costs only the pins, never the snapshot or the call.
		const [staged, modes, refs] = await Promise.all([
			stageWorkspace(context, repo, deadline),
			privateModes(repo, deadline),
			readRefState(repo, deadline, branches).then(
				(state): { state: RefState | null; note: string | null } => ({
					state,
					note:
						state.stash.length > STASH_PIN_LIMIT ? `stash entries after the first ${STASH_PIN_LIMIT} are not pinned` : null,
				}),
				(error: unknown) => ({ state: null, note: `refs not pinned: ${errorText(error)}` }),
			),
		]);
		// A lost log must not reuse a number whose snapshot ref or pins still exist.
		const sessionPrefix = `${SNAPSHOT_REF_PREFIX}/${sessionId}/`;
		const n =
			log?.next ??
			(await sessionRefs(repo.root, sessionId, deadline)).reduce((max, ref) => {
				const taken = /^(?:pins\/)?(\d+)(?:\/|$)/u.exec(ref.slice(sessionPrefix.length));
				return taken === null ? max : Math.max(max, Number(taken[1]) + 1);
			}, 1);
		return { repo, log, n, stamp, staged, modes, refs };
	};

	const commitReading = async ({ repo, n, staged, modes }: WorkspaceReading, deadline: number): Promise<string> => {
		const input = `PanCode snapshot ${n}\n\nSession: ${sessionId}\nModes: ${JSON.stringify(modes)}\n`;
		const call = objects(repo, { cwd: repo.root, deadline, input, env: SNAPSHOT_IDENTITY });
		return (await runGit(["commit-tree", "--no-gpg-sign", staged.tree], call)).stdout.trim();
	};

	const recordSnapshot = async (
		request: WorkspaceSnapshotRequest,
		reading: WorkspaceReading,
		deadline: number,
		/** A dropped private snapshot that must stay readable: the target of the rewind this snapshot precedes. */
		protect?: WorkspaceSnapshotRecord,
	): Promise<{ record: WorkspaceSnapshotRecord; reused: boolean; pinNote: string | null; unpinned: string[] }> => {
		const { repo, log, n, staged, refs } = reading;
		const isPrivate = existsSync(privateObjects);
		const pinsAt = (n: number): SnapshotPin[] =>
			refs.state === null || isPrivate ? [] : snapshotPins(SNAPSHOT_REF_PREFIX, sessionId, n, refs.state);
		// A private snapshot pins nothing, so every ref the call puts at risk is reported unheld.
		const heldState = isPrivate ? null : refs.state;
		const privateNote = isPrivate
			? "refs not pinned: the repository cannot be written here, so the snapshot is kept in PanCode's state"
			: null;
		const last = log?.snapshots.at(-1);
		// The same tree is reused only within the same turn (or an unturned call) while
		// it already pins every ref as it stands; a new turn always records its own rewind
		// point with its timestamp and tool label even when the prior turn changed nothing.
		const sameTurn = request.turnId === undefined || last?.turnId === request.turnId;
		if (
			last !== undefined &&
			last.tree === staged.tree &&
			sameTurn &&
			(request.reason !== "land" || last.reason === "land")
		) {
			const held = new Set(last.pins.map(pinIdentity));
			if (pinsAt(last.n).every((pin) => held.has(pinIdentity(pin))))
				return {
					record: last,
					reused: true,
					pinNote: privateNote ?? refs.note,
					unpinned: unpinnedRefs(request.refs, heldState, pinsAt(last.n), last.pins),
				};
		}
		const commit = reading.commit ?? (await commitReading(reading, deadline));
		if (isPrivate) {
			// Staging reuses objects the repository already has, which its gc may
			// prune once nothing there reaches them, so each private snapshot copies
			// what earlier private snapshots do not already hold into its own pack.
			const held = (log?.snapshots ?? []).filter((old) => old.ref === undefined).map((old) => `^${old.commit}`);
			makeDirectorySync(path.join(privateObjects, "pack"));
			await runGit(
				["pack-objects", "-q", "--revs", path.join(privateObjects, "pack", "pack")],
				objects(repo, { cwd: repo.root, deadline, input: `${[commit, ...held].join("\n")}\n` }),
			);
		}
		// A private snapshot needs no ref to survive: no repository gc reaches PanCode's state.
		const ref = isPrivate ? undefined : `${SNAPSHOT_REF_PREFIX}/${sessionId}/${n}`;
		let pins = pinsAt(n);
		let pinNote = privateNote ?? refs.note;
		if (ref !== undefined) {
			const hold = (held: ReadonlyArray<SnapshotPin>): Promise<unknown> =>
				runGit(["update-ref", "--stdin"], {
					cwd: repo.root,
					deadline,
					input: [{ ref, sha: commit }, ...held].map((at) => `update ${at.ref} ${at.sha}\n`).join(""),
				});
			// The pins land together or not at all, and a failure leaves the files snapshot standing with a note.
			try {
				await hold(pins);
			} catch (error) {
				if (pins.length === 0) throw error;
				await hold([]);
				pins = [];
				pinNote = `refs not pinned: ${errorText(error)}`;
			}
		}
		const record: WorkspaceSnapshotRecord = {
			n,
			at: new Date().toISOString(),
			reason: request.reason,
			...(request.tool !== undefined ? { tool: request.tool } : {}),
			...(request.toolCallId !== undefined ? { toolCallId: request.toolCallId } : {}),
			...(request.turnId !== undefined ? { turnId: request.turnId } : {}),
			tree: staged.tree,
			commit,
			...(ref !== undefined ? { ref } : {}),
			skipped: staged.skipped,
			pins,
		};
		const snapshots = [...(log?.snapshots ?? []), record];
		const dropped = snapshots.length > keep ? snapshots.splice(0, snapshots.length - keep) : [];
		writeLog(dir, {
			version: SNAPSHOT_LOG_VERSION,
			sessionId,
			workspace: repo.root,
			commonDir: repo.commonDir,
			updatedAt: record.at,
			next: n + 1,
			snapshots,
		});
		const droppedRefs = dropped.flatMap((old) => [
			...(old.ref !== undefined ? [old.ref] : []),
			...old.pins.map((pin) => pin.ref),
		]);
		if (droppedRefs.length > 0)
			setTimeout(() => {
				// Retention is best effort; the age prune removes what is left.
				locked(() => deleteRefs(repo.root, droppedRefs, performance.now() + timeoutMs)).catch(() => undefined);
			}, AFTER_REQUEST_MS);
		if (isPrivate && dropped.some((old) => old.ref === undefined)) {
			try {
				await compactPrivateObjects(staging, repo, [...snapshots, ...(protect !== undefined ? [protect] : [])], deadline);
			} catch {
				// Retention is best effort; the next compaction or the age prune removes what is left.
			}
		}
		return { record, reused: false, pinNote, unpinned: unpinnedRefs(request.refs, heldState, pinsAt(n), pins) };
	};

	/**
	 * A snapshot of what `prepare` read, if the workspace and its refs still stand so, or of a new reading. Files read
	 * after the call `arrived` are the files it would read itself, and are not compared.
	 */
	const snapshotLocked = async (
		request: WorkspaceSnapshotRequest,
		arrived: number,
		protect?: WorkspaceSnapshotRecord,
	): ReturnType<typeof recordSnapshot> => {
		const deadline = performance.now() + timeoutMs;
		const ready = readySnapshots.get(dir);
		readySnapshots.delete(dir);
		try {
			const current = ready !== undefined && performance.now() - ready.staged.at < READY_MS;
			if (current && request.refs === undefined && repositoryStamp(ready.repo) === ready.stamp) {
				if (ready.staged.at >= arrived || (await stillStaged(ahead, ready.repo, ready, deadline))) {
					const taken = await recordSnapshot(request, ready, deadline);
					renameSync(ahead.indexFile, indexFile);
					return taken;
				}
			}
		} catch {
			// Its files could not be compared, or a `git gc` took the commit no ref held yet: the snapshot is taken anew.
		}
		return recordSnapshot(request, await readWorkspace(request.refs?.branches ?? [], deadline), deadline, protect);
	};

	const findRecord = (n: number): WorkspaceSnapshotRecord => {
		const record = readLog(dir)?.snapshots.find((candidate) => candidate.n === n);
		if (record === undefined) throw new SnapshotUnavailableError(`snapshot ${n} is not in this session`);
		return record;
	};

	const restoreLocked = async (n: number): Promise<RewindOutcome> => {
		const target = findRecord(n);
		let pre: WorkspaceSnapshotRecord;
		try {
			pre = (await snapshotLocked({ reason: "pre-rewind" }, performance.now(), target)).record;
		} catch (error) {
			return { kind: "unavailable", reason: `no pre-rewind snapshot, so nothing was changed: ${errorText(error)}` };
		}
		try {
			const deadline = performance.now() + timeoutMs;
			const repo = await resolveRepository(cwd, deadline);
			const outcome = await applyRewind({ ctx: staging, repo, target, pre, deadline });
			if (outcome.kind === "restored") recordPendingRewindNote(dir, outcome);
			return outcome;
		} catch (error) {
			return { kind: "failed", reason: errorText(error), preRewind: pre };
		} finally {
			const log = readLog(dir);
			const own = log?.snapshots.find((record) => record.n === pre.n);
			if (log && own) {
				own.rewoundAt = new Date().toISOString();
				try {
					writeLog(dir, log);
				} catch {
					// A full disk: the next preview then takes the files this rewind wrote for changes from outside.
				}
			}
		}
	};

	/** See {@link changedOutsideCalls}; none where the session keeps no file to tell by. */
	const outsideChanges = (
		root: string,
		target: WorkspaceSnapshotRecord,
		paths: string[],
		others: ReadonlyArray<WriteSpan>,
	): string[] => {
		try {
			const own = (readLog(dir)?.snapshots ?? []).flatMap(({ at, reason, rewoundAt }): WriteSpan[] => {
				const from = Date.parse(at);
				if (rewoundAt !== undefined) return [{ from, to: Date.parse(rewoundAt) }];
				return reason === "land" ? [{ from, to: from + LAND_MS }] : [];
			});
			const entries = readSessionFileEntries(sessionCurrentPath(sessionId), { onWarning: () => {} });
			return changedOutsideCalls({ root, cwd, paths }, Date.parse(target.at), entries, [...own, ...others]);
		} catch {
			return [];
		}
	};

	const locked = <T>(fn: () => Promise<T>): Promise<T> => withSessionLock(dir, fn);

	return {
		sessionId,
		async prepare(likely = false) {
			if (idProblem !== null || neverReady.has(dir) || (likely && !existsSync(indexFile))) return;
			// A call that comes soon compares what is ready faster than the workspace is read again.
			const ready = readySnapshots.get(dir);
			const recent = ready !== undefined && performance.now() - ready.staged.at < READY_MS / 2;
			if (recent && repositoryStamp(ready.repo) === ready.stamp) return;
			await locked(async () => {
				readySnapshots.delete(dir);
				rmSync(ahead.indexFile, { force: true });
				if (existsSync(indexFile)) nameIndex(indexFile, ahead.indexFile);
				// A quarter of a call's time: a call that comes while a slow one still runs has enough left for its own.
				const deadline = performance.now() + timeoutMs / 4;
				const reading = await readWorkspace([], deadline, ahead);
				// Without its refs it is no use: the call's own reading may still pin them.
				if (reading.refs.state === null) return;
				readySnapshots.set(dir, { ...reading, commit: await commitReading(reading, deadline) });
			}).catch(() => neverReady.add(dir));
		},
		async snapshot(request) {
			const started = performance.now();
			const elapsed = (): number => Math.round(performance.now() - started);
			if (idProblem !== null) return { kind: "unavailable", reason: idProblem, durationMs: 0 };
			try {
				const { record, reused, pinNote, unpinned } = await locked(() => snapshotLocked(request, started));
				return {
					kind: "taken",
					record,
					reused,
					durationMs: elapsed(),
					...(pinNote !== null ? { pinNote } : {}),
					...(unpinned.length > 0 ? { unpinned } : {}),
				};
			} catch (error) {
				return { kind: "unavailable", reason: errorText(error), durationMs: elapsed() };
			}
		},
		list() {
			if (idProblem !== null) return [];
			return [...(readLog(dir)?.snapshots ?? [])].reverse();
		},
		async differences() {
			if (idProblem !== null) return { kind: "unavailable", reason: idProblem };
			try {
				return await locked(async () => {
					const records = readLog(dir)?.snapshots ?? [];
					if (records.length === 0) return { kind: "counts" as const, counts: new Map<number, number>() };
					const deadline = performance.now() + timeoutMs;
					const repo = await resolveRepository(cwd, deadline);
					const current = (await stage(repo, deadline)).tree;
					const out = await runGit(
						["diff-tree", "--stdin", "-r", "-z", "--no-renames"],
						objects(repo, {
							cwd: repo.root,
							deadline,
							input: records.map((record) => `${record.tree} ${current}\n`).join(""),
						}),
					);
					const files = parseRawDiff(out.stdout).filter(
						(entry) => records[entry.pair] !== undefined && entry.fromMode !== GITLINK_MODE && entry.toMode !== GITLINK_MODE,
					);
					const { entries } = await readConverted(staging, repo, files, deadline);
					const ignoredEntries = await ignoredOccupied(repo, entries, deadline);
					const counts = new Map<number, number>();
					const ignored = new Map<number, number>();
					for (const [pair, record] of records.entries()) {
						const own = entries.filter((entry) => entry.pair === pair);
						const leftOut = await leftOutPaths(staging, repo, record, own, deadline);
						const alone = own.filter((entry) => ignoredEntries.has(entry) || leftOut.has(entry.path)).length;
						ignored.set(record.n, alone + goneSkips(repo.root, record).length);
						counts.set(record.n, own.length - alone);
					}
					return { kind: "counts" as const, counts, ignored };
				});
			} catch (error) {
				return { kind: "unavailable", reason: errorText(error) };
			}
		},
		async preview(n, others) {
			if (idProblem !== null) return { kind: "unavailable", reason: idProblem };
			try {
				return await locked(async () => {
					const target = findRecord(n);
					const deadline = performance.now() + timeoutMs;
					const repo = await resolveRepository(cwd, deadline);
					const current = (await stage(repo, deadline)).tree;
					const { converted: _, ...plan } = await planRewind(staging, repo, target, current, deadline);
					const paths = [...plan.restore, ...plan.remove];
					const outside = others === undefined ? [] : outsideChanges(repo.root, target, paths, others);
					return { kind: "plan" as const, plan: { ...plan, outside, refs: await placePins(repo, target, deadline) } };
				});
			} catch (error) {
				return { kind: "unavailable", reason: errorText(error) };
			}
		},
		async restore(n) {
			if (idProblem !== null) return { kind: "unavailable", reason: idProblem };
			try {
				return await locked(() => restoreLocked(n));
			} catch (error) {
				return { kind: "unavailable", reason: errorText(error) };
			}
		},
	};
}

interface PruneWorkspaceSnapshotsOptions {
	stateDir: string;
	/** The current workspace; orphaned snapshot refs in its repository are pruned too. */
	cwd: string;
	/** Never pruned, whatever its age: the session that is starting. */
	keepSessionId?: string;
	now?: number;
	maxAgeMs?: number;
}

/**
 * Drop snapshot refs and state of sessions idle longer than 14 days or no longer recorded. Refs are
 * removed from the repository each session recorded; refs in the current
 * repository whose session state is already gone go by their commit date.
 * Unreferenced objects are left for `git gc`. Best effort throughout.
 */
export async function pruneWorkspaceSnapshots(
	options: PruneWorkspaceSnapshotsOptions,
): Promise<{ sessions: number; refs: number }> {
	const now = options.now ?? Date.now();
	const cutoff = now - (options.maxAgeMs ?? SNAPSHOT_MAX_AGE_MS);
	const deadline = performance.now() + SNAPSHOT_TIMEOUT_MS;
	const root = snapshotsRoot(options.stateDir);
	let sessions = 0;
	let refs = 0;
	let entries: string[] = [];
	try {
		entries = readdirSync(root, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name);
	} catch {
		// No snapshot state yet.
	}
	const readSessionAge = (dir: string): { log: SnapshotLog | null; touched: number } | null => {
		const log = readLog(dir);
		let touched = log === null ? Number.NaN : Date.parse(log.updatedAt);
		if (Number.isNaN(touched)) {
			try {
				touched = statSync(dir).mtimeMs;
			} catch {
				return null;
			}
		}
		return { log, touched };
	};
	// A session that no longer exists has no rewind left to serve, so its state goes whatever its age (C-35). The
	// shared directory of sessions whose ids name no ref is never an orphan: a live session may write it.
	const recorded = recordedSessionIds(options.stateDir);
	for (const name of entries) {
		if (name === options.keepSessionId) continue;
		const dir = path.join(root, name);
		const initial = readSessionAge(dir);
		if (initial === null) continue;
		const orphaned = recorded !== null && name !== INVALID_SESSION_DIR && !recorded.has(name);
		if (initial.touched >= cutoff && !orphaned) continue;
		await withSessionLock(dir, async () => {
			// Re-check age and orphan status under the session lock so a snapshot written while waiting is kept.
			const current = readSessionAge(dir);
			if (current === null) return;
			if (current.touched >= cutoff && (!orphaned || sessionRecorded(options.stateDir, name))) return;
			if (current.log !== null && sessionIdProblem(name) === null && existsSync(current.log.commonDir)) {
				try {
					const stale = await sessionRefs(current.log.commonDir, name, deadline, current.log.commonDir);
					await deleteRefs(current.log.commonDir, stale, deadline, current.log.commonDir);
					refs += stale.length;
				} catch {
					// The repository moved or Git failed; the state still goes.
				}
			}
			rmSync(dir, { recursive: true, force: true });
			sessions += 1;
		});
	}
	try {
		const repo = await resolveRepository(options.cwd, deadline);
		const out = await runGit(["for-each-ref", "--format=%(refname) %(committerdate:unix)", `${SNAPSHOT_REF_PREFIX}/`], {
			cwd: repo.root,
			deadline,
		});
		const dated = lines(out.stdout).map((line) => {
			const [ref = "", epoch = ""] = line.split(" ");
			return { ref, epoch: Number(epoch) };
		});
		const epochs = new Map(dated.map(({ ref, epoch }) => [ref, epoch]));
		const stale: string[] = [];
		for (const { ref, epoch } of dated) {
			const [session = "", ...rest] = ref.slice(SNAPSHOT_REF_PREFIX.length + 1).split("/");
			if (session.length === 0 || session === options.keepSessionId) continue;
			if (existsSync(path.join(root, session))) continue;
			// A pin holds a commit of any age (an old branch tip), so it goes by the
			// date of the snapshot it belongs to while that snapshot's ref exists.
			const anchor =
				rest[0] === "pins" && rest[1] !== undefined
					? (epochs.get(`${SNAPSHOT_REF_PREFIX}/${session}/${rest[1]}`) ?? epoch)
					: epoch;
			if (anchor * 1000 < cutoff) stale.push(ref);
		}
		await deleteRefs(repo.root, stale, deadline);
		refs += stale.length;
	} catch {
		// Not a repository, or Git failed: nothing to prune there.
	}
	return { sessions, refs };
}
