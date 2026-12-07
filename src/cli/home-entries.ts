// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The home screen's model: whether a launch opens on it, and the sections it lists. No I/O of its own beyond the
 * listing sources, which a caller or test can replace, and no drawing: the screen that shows these sections reads them.
 *
 * Sessions are listed from each `meta.json` only; a transcript is never read for a label, because that costs boot time.
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { GLYPH } from "../core/glyphs.js";
import { isInsidePancodePaneHost } from "../core/pane-host-socket.js";
import { isLauncherWindow } from "../core/terminal-host.js";
import type { SessionMeta } from "../domains/session/contract.js";
import { listRecentSessionWorkspaces, listSessionMetasForCwd } from "../domains/session/history.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { discoverProjectFolders } from "./workspace-check.js";
import { workspaceConcern } from "./workspace-concern.js";

type Env = Readonly<Record<string, string | undefined>>;

/** Recent projects shown, newest first. */
const MAX_RECENT_PROJECTS = 6;
/** Recent projects whose sessions are offered for resume. */
const RESUME_PROJECTS = 3;
/** Sessions offered per resumed project, newest first. */
const RESUME_PER_PROJECT = 2;
const SHORT_ID_LENGTH = 7;
const START_HERE_WARNING = "PanCode can read files and, depending on permissions, edit files and run commands.";

export interface HomeScreenEligibilityInput {
	headless: boolean;
	acp: boolean;
	/** The launch holds a real terminal (`terminalLeaseEligible`). */
	terminalLease: boolean;
	/** Both ends are a terminal that can draw a raw-mode list (`canSelect`). */
	canSelect: boolean;
	/** `--resume` or `--continue` already names where to go. */
	resume: boolean;
	/** True when this process is completing a `/restart` handoff (never interrupt restart with Home). */
	restartHandoff?: boolean;
	/** Pre-consumed launcher window verdict (when the caller already read and deleted the one-launch marker). */
	launcherWindow?: boolean;
	/** `interface.home`. */
	setting: "auto" | "off";
	/** The launch environment; never read from the process here. */
	env: Env;
	/** Canonical launch folder and home folder. */
	cwd: string;
	home: string;
}

/**
 * Whether this launch opens on the home screen: an interactive terminal launch outside PanCode's own pane host, with no
 * session already named, not a `/restart` handoff, and the setting not off, that is either PanCode's own window or
 * starts in the home or a system folder. A launch in a project folder starts there directly.
 */
export function homeScreenEligible(input: HomeScreenEligibilityInput): boolean {
	if (input.headless || input.acp || !input.terminalLease || !input.canSelect) return false;
	if (isInsidePancodePaneHost(input.env)) return false;
	if (input.resume || input.restartHandoff === true || input.setting === "off") return false;
	const launcher = input.launcherWindow ?? isLauncherWindow(input.env);
	return launcher || workspaceConcern(input.cwd, input.home) !== null;
}

export type HomeEntry =
	| {
			kind: "project";
			dir: string;
			label: string;
			/** The folder as shown: `~/...` under home, else the full path. */
			display: string;
			/** Recorded sessions, or null for a discovered folder with none yet. */
			sessions: number | null;
			lastActivityAt: string | null;
			hint?: string;
	  }
	| {
			kind: "resume";
			id: string;
			dir: string;
			/** Original `meta.cwd` spelling that owns the session's bucket (may be a symlink alias to `dir`). */
			recordedCwd?: string;
			label: string;
			project: string;
			lastActivityAt: string | null;
	  }
	| { kind: "open-folder"; label: string; hint: string }
	| { kind: "new-project"; label: string; hint: string }
	| { kind: "start-here"; dir: string; label: string; hint: string };

export interface HomeSection {
	id: "projects" | "resume" | "start";
	title: string;
	entries: HomeEntry[];
}

interface HomeWorkspaceSummary {
	cwd: string;
	sessions: number;
	lastActivityAt: string;
	/** Optional newest sessions already collected during workspace discovery (avoids a second bucket read). */
	recentSessions?: SessionMeta[];
}

interface HomeEntrySources {
	workspaces: () => HomeWorkspaceSummary[];
	sessionsForCwd: (cwd: string) => SessionMeta[];
	discover: (canonicalHome: string) => Array<{ dir: string; label: string; hint: string }>;
	/** The canonical path of an existing folder, or null when it is gone or not a folder. */
	folder: (dir: string) => string | null;
}

export interface HomeEntriesInput {
	/** Canonical launch folder and home folder. */
	cwd: string;
	home: string;
	/** Listing sources; each defaults to the recorded sessions and the file system. */
	sources?: Partial<HomeEntrySources>;
}

function existingFolder(dir: string): string | null {
	try {
		if (!existsSync(dir) || !statSync(dir).isDirectory()) return null;
		return realpathSync(dir);
	} catch {
		return null;
	}
}

function displayPath(dir: string, home: string): string {
	const rel = path.relative(home, dir);
	if (rel.length === 0) return "~";
	return !rel.startsWith("..") && !path.isAbsolute(rel) ? `~/${rel.split(path.sep).join("/")}` : dir;
}

interface RecentProjectRecord {
	entry: HomeEntry & { kind: "project" };
	/** Recorded cwd spellings that resolved to `entry.dir`; session buckets are keyed by `path.resolve` of these. */
	recordedCwds: string[];
	recentSessions?: SessionMeta[];
}

function recentProjects(sources: HomeEntrySources, home: string): RecentProjectRecord[] {
	const projects: RecentProjectRecord[] = [];
	const byDir = new Map<string, RecentProjectRecord>();
	for (const workspace of sources.workspaces()) {
		const dir = sources.folder(workspace.cwd);
		if (dir === null || workspaceConcern(dir, home) !== null) continue;
		const existing = byDir.get(dir);
		if (existing !== undefined) {
			if (!existing.recordedCwds.includes(workspace.cwd)) existing.recordedCwds.push(workspace.cwd);
			existing.entry.sessions = (existing.entry.sessions ?? 0) + workspace.sessions;
			if (existing.entry.lastActivityAt === null || workspace.lastActivityAt > existing.entry.lastActivityAt) {
				existing.entry.lastActivityAt = workspace.lastActivityAt;
			}
			if (existing.recentSessions !== undefined && workspace.recentSessions !== undefined) {
				existing.recentSessions.push(...workspace.recentSessions);
			} else {
				delete existing.recentSessions;
			}
			continue;
		}
		if (projects.length >= MAX_RECENT_PROJECTS) continue;
		const record: RecentProjectRecord = {
			entry: {
				kind: "project",
				dir,
				label: path.basename(dir),
				display: displayPath(dir, home),
				sessions: workspace.sessions,
				lastActivityAt: workspace.lastActivityAt,
			},
			recordedCwds: [workspace.cwd],
			...(workspace.recentSessions !== undefined ? { recentSessions: [...workspace.recentSessions] } : {}),
		};
		byDir.set(dir, record);
		projects.push(record);
	}
	return projects;
}

function discoveredProjects(sources: HomeEntrySources, home: string): Array<HomeEntry & { kind: "project" }> {
	return sources
		.discover(home)
		.slice(0, MAX_RECENT_PROJECTS)
		.map((item) => ({
			kind: "project",
			dir: item.dir,
			label: path.basename(item.dir),
			display: item.label,
			sessions: null,
			lastActivityAt: null,
			hint: item.hint,
		}));
}

function sessionActivityKey(meta: SessionMeta): string {
	return meta.lastActivityAt ?? meta.endedAt ?? meta.createdAt ?? "";
}

function resumeEntries(
	sources: HomeEntrySources,
	projects: ReadonlyArray<RecentProjectRecord>,
	usePrereadSessions: boolean,
): HomeEntry[] {
	const entries: HomeEntry[] = [];
	for (const project of projects.slice(0, RESUME_PROJECTS)) {
		let sessions: SessionMeta[];
		if (usePrereadSessions && project.recentSessions !== undefined) {
			sessions = project.recentSessions;
		} else {
			sessions = [];
			for (const recordedCwd of project.recordedCwds) {
				try {
					sessions.push(...sources.sessionsForCwd(recordedCwd));
				} catch {
					// Skip unreadable bucket lookups so other recorded spellings still populate.
				}
			}
		}
		const unique: SessionMeta[] = [];
		const seenIds = new Set<string>();
		const ordered =
			project.recordedCwds.length > 1
				? [...sessions].sort((a, b) => {
						const aKey = sessionActivityKey(a);
						const bKey = sessionActivityKey(b);
						return aKey === bKey ? 0 : aKey > bKey ? -1 : 1;
					})
				: sessions;
		for (const meta of ordered) {
			if (typeof meta.id !== "string" || meta.id.length === 0 || seenIds.has(meta.id)) continue;
			seenIds.add(meta.id);
			unique.push(meta);
			if (unique.length >= RESUME_PER_PROJECT) break;
		}
		for (const meta of unique) {
			const name = typeof meta.name === "string" ? meta.name.trim() : "";
			entries.push({
				kind: "resume",
				id: meta.id,
				dir: project.entry.dir,
				...(typeof meta.cwd === "string" && meta.cwd.length > 0 ? { recordedCwd: meta.cwd } : {}),
				label: name.length > 0 ? name : meta.id.slice(0, SHORT_ID_LENGTH),
				project: project.entry.label,
				lastActivityAt: meta.lastActivityAt ?? meta.endedAt ?? meta.createdAt ?? null,
			});
		}
	}
	return entries;
}

function startEntries(cwd: string, home: string): HomeEntry[] {
	const concern = workspaceConcern(cwd, home);
	const where = concern === "home" && cwd === home ? "your home folder" : sanitizeCallTargetText(displayPath(cwd, home));
	return [
		{ kind: "open-folder", label: `Open a folder${GLYPH.ellipsis}`, hint: "pick a folder and start a new session there" },
		{ kind: "new-project", label: `New project${GLYPH.ellipsis}`, hint: "create a folder and start there" },
		{
			kind: "start-here",
			dir: cwd,
			label: "Start here",
			hint: concern === null ? `new session in ${where}` : `new session in ${where}. ${START_HERE_WARNING}`,
		},
	];
}

/**
 * The home screen's sections: up to six recent projects (folders that still exist and are neither home nor a system
 * folder; discovered project folders when no session was ever recorded), up to two newest sessions of each of the
 * first three recent projects, and the start actions. Empty sections are left out.
 */
export function buildHomeEntries(input: HomeEntriesInput): HomeSection[] {
	const folder = input.sources?.folder ?? existingFolder;
	const hasCustomWorkspaces = input.sources?.workspaces !== undefined;
	const hasCustomSessions = input.sources?.sessionsForCwd !== undefined;
	const sources: HomeEntrySources = {
		workspaces: () =>
			listRecentSessionWorkspaces({
				limit: MAX_RECENT_PROJECTS,
				accept: (cwd) => {
					const real = folder(cwd);
					return real !== null && workspaceConcern(real, input.home) === null ? real : null;
				},
				sessionsPerWorkspace: hasCustomSessions ? 0 : RESUME_PER_PROJECT,
			}),
		sessionsForCwd: listSessionMetasForCwd,
		discover: discoverProjectFolders,
		folder,
		...input.sources,
	};
	const recent = recentProjects(sources, input.home);
	const projects = recent.length > 0 ? recent.map((item) => item.entry) : discoveredProjects(sources, input.home);
	const sections: HomeSection[] = [];
	if (projects.length > 0) {
		sections.push({ id: "projects", title: recent.length > 0 ? "Recent projects" : "Projects", entries: projects });
	}
	const resume = resumeEntries(sources, recent, !hasCustomSessions && !hasCustomWorkspaces);
	if (resume.length > 0) sections.push({ id: "resume", title: "Resume a session", entries: resume });
	sections.push({ id: "start", title: "Start", entries: startEntries(input.cwd, input.home) });
	return sections;
}
