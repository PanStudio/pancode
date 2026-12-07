// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Metadata-only recent project discovery shared by the pre-boot home screen and
 * in-session project navigation. Reads only session `meta.json` records (never
 * `current.jsonl` transcripts), deduplicates symlink aliases onto canonical
 * paths, and excludes vanished, home, and system folders.
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { workspaceConcern } from "../../core/workspace-concern.js";
import type { SessionMeta } from "./contract.js";
import { listRecentSessionWorkspaces } from "./history.js";

export interface RecentProjectWorkspaceSummary {
	cwd: string;
	sessions: number;
	lastActivityAt: string;
	/** Optional newest sessions already collected during workspace discovery (avoids a second bucket read). */
	recentSessions?: SessionMeta[];
}

export interface RecentProjectRecord {
	dir: string;
	label: string;
	/** The folder as shown: `~/...` under home, else the full path. */
	display: string;
	sessions: number;
	lastActivityAt: string;
	/** Recorded cwd spellings that resolved to `dir`; session buckets are keyed by `path.resolve` of these. */
	recordedCwds: string[];
	recentSessions?: SessionMeta[];
}

export interface CollectRecentProjectsOptions {
	/** Canonical home directory path. */
	home: string;
	/** Maximum distinct canonical projects to return, newest first. */
	limit: number;
	/** Newest session metas to retain per accepted bucket (0 retains none). */
	sessionsPerWorkspace?: number;
	/** Optional injectable workspace source; defaults to `listRecentSessionWorkspaces`. */
	workspaces?: () => ReadonlyArray<RecentProjectWorkspaceSummary>;
	/** Optional injectable directory canonicalizer; defaults to `existingProjectDir`. */
	folder?: (dir: string) => string | null;
}

/** Canonical path of an existing directory, or null when missing, unreadable, or not a directory. */
export function existingProjectDir(dir: string): string | null {
	try {
		if (!existsSync(dir) || !statSync(dir).isDirectory()) return null;
		return realpathSync(dir);
	} catch {
		return null;
	}
}

/** Display a project path relative to `home` (`~` or `~/...`), or verbatim when outside `home`. */
export function displayProjectPath(dir: string, home: string): string {
	const rel = path.relative(home, dir);
	if (rel.length === 0) return "~";
	return !rel.startsWith("..") && !path.isAbsolute(rel) ? `~/${rel.split(path.sep).join("/")}` : dir;
}

/** Collect recent existing project folders, deduplicated across symlink aliases and excluding home/system roots. */
export function collectRecentProjects(options: CollectRecentProjectsOptions): RecentProjectRecord[] {
	const folder = options.folder ?? existingProjectDir;
	const limit = Math.max(0, Math.floor(options.limit));
	if (limit === 0) return [];
	const workspaces =
		options.workspaces !== undefined
			? options.workspaces()
			: listRecentSessionWorkspaces({
					limit,
					accept: (cwd) => {
						const real = folder(cwd);
						return real !== null && workspaceConcern(real, options.home) === null ? real : null;
					},
					sessionsPerWorkspace: options.sessionsPerWorkspace ?? 0,
				});
	const projects: RecentProjectRecord[] = [];
	const byDir = new Map<string, RecentProjectRecord>();
	for (const workspace of workspaces) {
		const dir = folder(workspace.cwd);
		if (dir === null || workspaceConcern(dir, options.home) !== null) continue;
		const existing = byDir.get(dir);
		if (existing !== undefined) {
			if (!existing.recordedCwds.includes(workspace.cwd)) existing.recordedCwds.push(workspace.cwd);
			existing.sessions += workspace.sessions;
			if (workspace.lastActivityAt > existing.lastActivityAt) {
				existing.lastActivityAt = workspace.lastActivityAt;
			}
			if (existing.recentSessions !== undefined && workspace.recentSessions !== undefined) {
				existing.recentSessions.push(...workspace.recentSessions);
			} else {
				delete existing.recentSessions;
			}
			continue;
		}
		if (projects.length >= limit) continue;
		const record: RecentProjectRecord = {
			dir,
			label: path.basename(dir) || dir,
			display: displayProjectPath(dir, options.home),
			sessions: workspace.sessions,
			lastActivityAt: workspace.lastActivityAt,
			recordedCwds: [workspace.cwd],
			...(workspace.recentSessions !== undefined ? { recentSessions: [...workspace.recentSessions] } : {}),
		};
		byDir.set(dir, record);
		projects.push(record);
	}
	return projects;
}
