// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type FSWatcher, readFileSync, statSync, watch } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { runInOwnTurn } from "../core/timers.js";
import type { GitStatusProbeResult, WorkspaceSnapshot } from "../domains/session/workspace/index.js";
import {
	emptyWorkspaceSnapshot,
	probeGitStatusAsync,
	probeWorkspaceAsync,
} from "../domains/session/workspace/index.js";

export interface WorkspaceFactsDeps {
	cwd: string;
	getSessionWorkspace: () => WorkspaceSnapshot | null;
	extensions?:
		| {
				list(cwd?: string, options?: { all?: boolean }): ReadonlyArray<{ enabled: boolean; effective: boolean }>;
		  }
		| undefined;
	now?: () => number;
	probeWorkspace?: typeof probeWorkspaceAsync;
	probeGitStatus?: typeof probeGitStatusAsync;
	/** Called when an off-frame probe lands, so the layer that owns the frame can ask for one. */
	onRefreshed?: () => void;
}

export interface ExtensionStats {
	active: number;
	installed: number;
}

export interface WorkspaceFacts {
	/** The session-bound snapshot used by the welcome dashboard. */
	getWorkspaceSnapshot(): WorkspaceSnapshot;
	/** The session snapshot with volatile Git facts refreshed for the footer. */
	getLiveWorkspaceSnapshot(): WorkspaceSnapshot;
	/**
	 * Kicks a probe and resolves when it has landed. Callers on a render path
	 * ignore the promise; it exists so boot and tests have something to await.
	 */
	refreshLiveWorkspaceGit(force?: boolean): Promise<void>;
	/** Resolves once the boot workspace probe has landed. */
	ready(): Promise<void>;
	getExtensionStats(): ExtensionStats;
	/** Releases the `.git/HEAD` watcher and stops further refresh callbacks. */
	dispose(): void;
}

const EXTENSION_STATS_TTL_MS = 5_000;

/**
 * Resolves the active Git metadata directory for `cwd` (handling nested subdirectories and
 * worktree `.git` pointer files) without spawning a git subprocess.
 */
function resolveGitDir(cwd: string): string | null {
	let current = resolve(cwd);
	while (true) {
		const dotGit = join(current, ".git");
		try {
			const stat = statSync(dotGit);
			if (stat.isDirectory()) return dotGit;
			if (stat.isFile()) {
				const match = /^gitdir:\s*(.+)$/mu.exec(readFileSync(dotGit, "utf8").trim());
				if (match?.[1]) return resolve(current, match[1].trim());
			}
		} catch {
			// No .git at this level; walk up.
		}
		const parent = dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

/**
 * Live workspace facts for the footer and banner, none of which block a frame.
 *
 * Every probe here used to be synchronous: `probeWorkspace` at construction cost
 * about 280 ms before first paint, and the six-subprocess `probeGit` cost 63-100 ms
 * on a five-second ticker and again at the end of every turn. The footer already
 * knew how to paint a branch chip that arrives late, so all of it moved off the
 * loop and the surfaces fill in.
 */
export function createWorkspaceFacts(deps: WorkspaceFactsDeps): WorkspaceFacts {
	const workspaceProbe = deps.probeWorkspace ?? probeWorkspaceAsync;
	const gitProbe = deps.probeGitStatus ?? probeGitStatusAsync;
	const now = deps.now ?? Date.now;
	let bootWorkspace = emptyWorkspaceSnapshot(deps.cwd);
	let liveWorkspaceSnapshot = deps.getSessionWorkspace() ?? bootWorkspace;
	let lastWorkspaceProbeAt = 0;
	// Single-flight per directory: concurrent triggers (agent_end, focus-in, .git/HEAD watch)
	// must not stack, and a probe for an earlier directory must not overwrite a newer one.
	let activeProbeId = 0;
	let inFlight: { id: number; cwd: string; promise: Promise<void> } | null = null;
	let disposed = false;
	let headWatcher: FSWatcher | null = null;
	let watchedCwd: string | null = null;

	const stopHeadWatch = (): void => {
		if (headWatcher !== null) {
			try {
				headWatcher.close();
			} catch {
				// Ignore close failures on a torn-down watcher.
			}
			headWatcher = null;
		}
		watchedCwd = null;
	};

	const syncHeadWatch = (cwd: string): void => {
		if (disposed || (watchedCwd === cwd && headWatcher !== null)) return;
		stopHeadWatch();
		const gitDir = resolveGitDir(cwd);
		if (gitDir === null) return;
		try {
			// Watch the `.git` directory rather than `HEAD` directly: Git updates `HEAD` by atomic
			// rename (`HEAD.lock` -> `HEAD`), which unlinks a direct file watch after the first switch.
			const watcher = watch(gitDir, { persistent: false }, (_eventType, filename) => {
				if (disposed) return;
				if (filename !== null && filename !== "HEAD") return;
				void refreshLiveWorkspaceGit(true);
			});
			watcher.on("error", () => {
				if (headWatcher === watcher) stopHeadWatch();
			});
			watcher.unref?.();
			headWatcher = watcher;
			watchedCwd = cwd;
		} catch {
			// Watching .git is best-effort; agent_end and focus-in still probe.
		}
	};

	/** True when the workspace facts the footer shows changed. */
	const applyGitStatus = (base: WorkspaceSnapshot, git: GitStatusProbeResult): boolean => {
		// Git running out of time is no answer: the last known facts stay on screen.
		if (git.undetermined === true) return false;
		const before = liveWorkspaceSnapshot;
		// ahead/behind/recentCommits stay as session bind captured them. The polling
		// probe does not read them (two subprocesses for fields the footer never
		// paints), and the workspace context tool reads the bound snapshot, not this one.
		const { gitUnknown: _unknown, detachedAt: _detached, ...known } = base;
		liveWorkspaceSnapshot = {
			...known,
			isGit: git.isGit,
			branch: git.branch,
			dirty: git.dirty,
			...(git.detachedAt !== undefined ? { detachedAt: git.detachedAt } : {}),
		};
		const after = liveWorkspaceSnapshot;
		const fields = new Set([...Object.keys(before), ...Object.keys(after)]) as Set<keyof WorkspaceSnapshot>;
		// Field by field: the session's own facts ride along from `base`, and a rebound session changes those too.
		return [...fields].some((field) => before[field] !== after[field]);
	};

	const refreshLiveWorkspaceGit = (force = false): Promise<void> => {
		if (disposed) return Promise.resolve();
		const base = deps.getSessionWorkspace() ?? bootWorkspace;
		if (!force && now() - lastWorkspaceProbeAt < 5_000) return Promise.resolve();
		if (inFlight && inFlight.cwd === base.cwd) return inFlight.promise;
		lastWorkspaceProbeAt = now();
		const probedCwd = base.cwd;
		syncHeadWatch(probedCwd);
		const probeId = ++activeProbeId;
		// Every refresh asks Git, a session that recorded no repository included: that record can be a probe that lost
		// its answer, or a resumed session from before `git init`, and either would hold `no Git branch` for good.
		const promise = gitProbe(probedCwd)
			.then((git) => {
				if (disposed) return;
				const current = deps.getSessionWorkspace() ?? bootWorkspace;
				if (probeId !== activeProbeId || current.cwd !== probedCwd) return;
				if (applyGitStatus(current, git)) deps.onRefreshed?.();
			})
			.catch(() => {
				// A failed probe leaves the last known branch on screen and retries on
				// the next trigger; the footer is not worth surfacing a git error for.
			})
			.finally(() => {
				if (inFlight?.id === probeId) inFlight = null;
			});
		inFlight = { id: probeId, cwd: probedCwd, promise };
		return promise;
	};

	// The probe's Git child starts in a loop turn of its own, not the one building the application.
	const bootReady = runInOwnTurn(() => workspaceProbe(deps.cwd))
		.then((snapshot) => {
			if (disposed) return;
			bootWorkspace = snapshot;
			if (deps.getSessionWorkspace() === null) liveWorkspaceSnapshot = snapshot;
			syncHeadWatch(snapshot.cwd);
			deps.onRefreshed?.();
		})
		.catch(() => {
			// Keep the empty snapshot; a workspace we cannot probe is not an error state.
		})
		.then(() => refreshLiveWorkspaceGit(true));

	const getWorkspaceSnapshot = (): WorkspaceSnapshot => deps.getSessionWorkspace() ?? bootWorkspace;

	const getLiveWorkspaceSnapshot = (): WorkspaceSnapshot => {
		const base = deps.getSessionWorkspace() ?? bootWorkspace;
		if (liveWorkspaceSnapshot.cwd !== base.cwd || liveWorkspaceSnapshot.capturedAt !== base.capturedAt) {
			liveWorkspaceSnapshot = base;
			syncHeadWatch(base.cwd);
			void refreshLiveWorkspaceGit(true);
		}
		return liveWorkspaceSnapshot;
	};

	// The welcome banner and footer share these counts. Active means enabled
	// and effective after precedence; installed includes every discovery.
	// Cached because both callers ask per frame and the answer costs a directory
	// walk plus a manifest read per installed extension.
	let cachedExtensionStats: { at: number; stats: ExtensionStats } | null = null;
	const getExtensionStats = (): ExtensionStats => {
		const at = now();
		if (cachedExtensionStats && at - cachedExtensionStats.at < EXTENSION_STATS_TTL_MS) return cachedExtensionStats.stats;
		const items = deps.extensions?.list(deps.cwd, { all: true }) ?? [];
		const stats: ExtensionStats = {
			active: items.filter((entry) => entry.enabled && entry.effective).length,
			installed: items.length,
		};
		cachedExtensionStats = { at, stats };
		return stats;
	};

	return {
		getWorkspaceSnapshot,
		getLiveWorkspaceSnapshot,
		refreshLiveWorkspaceGit,
		ready: () => bootReady,
		getExtensionStats,
		dispose() {
			disposed = true;
			stopHeadWatch();
		},
	};
}
