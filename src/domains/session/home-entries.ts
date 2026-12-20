// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The home entries model shared by the pre-boot home screen and the in-session HOME side rail:
 * whether a launch opens on the pre-boot home screen, the sections it lists (Recent projects / Projects,
 * Resume a session, Start), and folder discovery/path validation helpers. No drawing: surfaces read these sections.
 *
 * Sessions are listed from each `meta.json` only; a transcript is never read for a label, because that costs boot time.
 */
import { existsSync, lstatSync, opendirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { expandHome } from "../../core/expand-home.js";
import { GLYPH } from "../../core/glyphs.js";
import { readLayeredSettings } from "../../core/settings-layers.js";
import { isLauncherWindow } from "../../core/terminal-host.js";
import { workspaceConcern } from "../../core/workspace-concern.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import { type LiveSessionView, listLiveSessions } from "../../lib/heartbeat/heartbeat.js";
import { otherProcessSessionState } from "../../lib/heartbeat/live-owner.js";
import type { SessionMeta } from "./contract.js";
import { listSessionMetasForCwd } from "./history.js";
import {
	collectRecentProjects,
	displayProjectPath,
	existingProjectDir,
	type RecentProjectRecord,
	type RecentProjectWorkspaceSummary,
} from "./recent-projects.js";

type Env = Readonly<Record<string, string | undefined>>;

/** Recent projects shown, newest first. */
const MAX_RECENT_PROJECTS = 6;
/** Recent projects whose sessions are offered for resume. */
const RESUME_PROJECTS = 3;
/** Sessions offered per resumed project, newest first. */
const RESUME_PER_PROJECT = 2;
const SHORT_ID_LENGTH = 7;
const START_HERE_WARNING = "PanCode can read files and, depending on permissions, edit files and run commands.";

const COMMON_PROJECT_CONTAINERS = new Set([
	"projects",
	"src",
	"code",
	"dev",
	"workspace",
	"workspaces",
	"work",
	"repos",
	"git",
	"desktop",
	"documents",
]);
const PROJECT_MARKERS = [
	".git",
	"PANCODE.md",
	"package.json",
	"pyproject.toml",
	"Cargo.toml",
	"go.mod",
	"Makefile",
	"CMakeLists.txt",
	"pom.xml",
	"build.gradle",
] as const;

const MAX_SCAN_ENTRIES = 200;
const MAX_SUGGESTED_PROJECTS = 8;
const MAX_HOME_MAP_BYTES = 2 * 1024 * 1024;

export function expandFolderInput(raw: string, base: string, canonicalHome: string): string {
	return path.resolve(base, expandHome(raw.trim(), canonicalHome));
}

/** Canonicalizes a path that may not exist yet by resolving its nearest existing ancestor. */
function canonicalizeCandidate(target: string): string {
	const segments: string[] = [];
	let current = path.resolve(target);
	while (!existsSync(current)) {
		const parent = path.dirname(current);
		if (parent === current) break;
		segments.unshift(path.basename(current));
		current = parent;
	}
	try {
		return path.join(realpathSync(current), ...segments);
	} catch {
		return path.resolve(target);
	}
}

export function validateFolderPath(
	raw: string,
	canonical: string,
	canonicalHome: string,
	mustExist: boolean,
): string | null {
	if (raw.trim().length === 0) return mustExist ? "Enter a folder path." : "Enter a folder path to create.";
	const resolved = expandFolderInput(raw, canonical, canonicalHome);
	const exists = existsSync(resolved);
	if (mustExist && !exists) return `Folder not found: ${resolved}`;
	let target: string;
	try {
		if (exists && !statSync(resolved).isDirectory()) {
			return mustExist ? `Not a folder: ${resolved}` : `A file already exists at ${resolved}`;
		}
		target = mustExist ? realpathSync(resolved) : canonicalizeCandidate(resolved);
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
	const targetConcern = workspaceConcern(target, canonicalHome);
	if (targetConcern === "home") {
		return mustExist
			? "Choose a project folder inside home rather than home itself."
			: "Choose a subfolder inside home rather than home itself.";
	}
	if (targetConcern === "system") {
		return mustExist
			? "Choose a project folder rather than a system or shared folder."
			: "Cannot use a system or shared folder as a project folder.";
	}
	return null;
}

export function discoverProjectFolders(canonicalHome: string): Array<{ dir: string; label: string; hint: string }> {
	const candidates: Array<{ dir: string; label: string; hint: string }> = [];
	const seen = new Set<string>();
	const containers: string[] = [];
	let scanned = 0;

	const inspectDir = (dir: string, depth: number): void => {
		if (scanned >= MAX_SCAN_ENTRIES) return;
		const entries: string[] = [];
		let dirHandle: ReturnType<typeof opendirSync>;
		try {
			dirHandle = opendirSync(dir);
		} catch {
			return;
		}
		try {
			let readCount = 0;
			while (readCount < MAX_SCAN_ENTRIES) {
				const dirent = dirHandle.readSync();
				if (dirent === null) break;
				readCount += 1;
				entries.push(dirent.name);
			}
		} catch {
			// Skip unreadable entries while keeping entries already collected.
		} finally {
			try {
				dirHandle.closeSync();
			} catch {
				// Ignore close errors on bounded directory discovery.
			}
		}
		entries.sort((a, b) => a.localeCompare(b));
		for (const name of entries) {
			if (scanned >= MAX_SCAN_ENTRIES) return;
			if (name.startsWith(".") || name === "node_modules") continue;
			scanned += 1;
			const full = path.join(dir, name);
			let real: string;
			try {
				const stat = lstatSync(full);
				if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
				real = realpathSync(full);
			} catch {
				continue;
			}
			if (seen.has(real) || workspaceConcern(real, canonicalHome) !== null) continue;
			const marker = PROJECT_MARKERS.find((item) => existsSync(path.join(real, item)));
			if (marker !== undefined) {
				seen.add(real);
				const rel = path.relative(canonicalHome, real);
				const label =
					rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel) ? `~/${rel.split(path.sep).join("/")}` : real;
				candidates.push({ dir: real, label, hint: marker === ".git" ? "git repository" : "project" });
				continue;
			}
			if (depth === 0 && COMMON_PROJECT_CONTAINERS.has(name.toLowerCase())) containers.push(real);
		}
	};

	inspectDir(canonicalHome, 0);
	for (const container of containers) inspectDir(container, 1);
	return candidates.sort((a, b) => a.label.localeCompare(b.label)).slice(0, MAX_SUGGESTED_PROJECTS);
}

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
 * Whether this launch opens on the home screen: an interactive terminal launch with no session already
 * named, not a `/restart` handoff, and the setting not off, that is either PanCode's own window or
 * starts in the home or a system folder. A launch in a project folder starts there directly.
 */
export function homeScreenEligible(input: HomeScreenEligibilityInput): boolean {
	if (input.headless || input.acp || !input.terminalLease || !input.canSelect) return false;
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
			/** Present when another process holds this session open (running, waiting on operator input, or idle). */
			liveState?: "running" | "waiting" | "idle";
			/** Host owning the live session when another process holds it. */
			liveHost?: string;
	  }
	| { kind: "open-folder"; label: string; hint: string }
	| { kind: "new-project"; label: string; hint: string }
	| { kind: "start-here"; dir: string; label: string; hint: string };

export interface HomeSection {
	id: "live" | "projects" | "resume" | "start";
	title: string;
	entries: HomeEntry[];
}

interface HomeEntrySources {
	workspaces: () => RecentProjectWorkspaceSummary[];
	sessionsForCwd: (cwd: string) => SessionMeta[];
	discover: (canonicalHome: string) => Array<{ dir: string; label: string; hint: string }>;
	/** The canonical path of an existing folder, or null when it is gone or not a folder. */
	folder: (dir: string) => string | null;
	/** Live session heartbeat views; defaults to `listLiveSessions().sessions` when using default sources. */
	liveSessions: () => ReadonlyArray<LiveSessionView>;
}

export interface HomeEntriesInput {
	/** Canonical launch folder and home folder. */
	cwd: string;
	home: string;
	/** Listing sources; each defaults to the recorded sessions and the file system. */
	sources?: Partial<HomeEntrySources>;
}

function toProjectEntry(record: RecentProjectRecord): HomeEntry & { kind: "project" } {
	return {
		kind: "project",
		dir: record.dir,
		label: record.label,
		display: record.display,
		sessions: record.sessions,
		lastActivityAt: record.lastActivityAt,
	};
}

function toPosix(value: string): string {
	return value.split(path.sep).join("/");
}

function stripTrailingGlob(raw: string): string {
	let cleaned = raw;
	while (cleaned.length > 1) {
		if (cleaned.endsWith("/**")) {
			cleaned = cleaned.slice(0, -3);
		} else if (cleaned.endsWith("/*")) {
			cleaned = cleaned.slice(0, -2);
		} else if (cleaned.endsWith("/")) {
			cleaned = cleaned.slice(0, -1);
		} else {
			break;
		}
	}
	if (cleaned === "/**" || cleaned === "/*") return "";
	return cleaned;
}

function createHomeMapIgnorePredicate(
	patterns: ReadonlyArray<string>,
	canonicalHome: string,
): (targetPath: string, rootPath: string) => boolean {
	const bareNames = new Set<string>();
	const absPaths = new Set<string>();
	const relPaths = new Set<string>();

	for (const raw of patterns) {
		if (typeof raw !== "string") continue;
		const trimmed = raw.trim();
		if (trimmed.length === 0) continue;
		const cleaned = stripTrailingGlob(trimmed.replaceAll("\\", "/"));
		if (cleaned.length === 0) continue;
		if (!cleaned.includes("/") && !cleaned.startsWith("~")) {
			bareNames.add(cleaned.toLowerCase());
			continue;
		}
		const expanded = expandHome(cleaned, canonicalHome);
		const resolved = path.resolve(canonicalHome, expanded);
		const resolvedPosix = toPosix(resolved);
		absPaths.add(resolvedPosix);
		try {
			const real = toPosix(realpathSync(resolved));
			if (real !== resolvedPosix) absPaths.add(real);
		} catch {
			// Pattern may point to a path that does not currently exist.
		}
		if (!cleaned.startsWith("/") && !cleaned.startsWith("~")) {
			const relNorm = path.posix.normalize(cleaned).replace(/^\.\//, "");
			if (relNorm.length > 0 && relNorm !== "." && !relNorm.startsWith("..")) {
				relPaths.add(relNorm);
			}
		}
	}

	const absList = [...absPaths];
	const relList = [...relPaths];

	return (targetPath: string, rootPath: string): boolean => {
		const targetPosix = toPosix(targetPath);
		if (bareNames.has(path.basename(targetPath).toLowerCase())) return true;
		for (const norm of absList) {
			if (targetPosix === norm || targetPosix.startsWith(`${norm}/`)) return true;
		}
		const rel = toPosix(path.relative(rootPath, targetPath));
		if (rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel)) {
			for (const segment of rel.split("/")) {
				if (bareNames.has(segment.toLowerCase())) return true;
			}
			for (const relNorm of relList) {
				if (rel === relNorm || rel.startsWith(`${relNorm}/`)) return true;
			}
		}
		return false;
	};
}

function readPersistedHomeMapProjects(
	canonicalHome: string,
	cwd: string,
): Array<{ dir: string; label: string; hint: string }> | null {
	const mapPath = path.join(pancodeStateDir(), "home-map.json");
	if (!existsSync(mapPath)) return null;

	let ignorePatterns: ReadonlyArray<string>;
	try {
		const homeMap = readLayeredSettings(cwd).settings.context.homeMap;
		if (!homeMap.enabled) return null;
		ignorePatterns = homeMap.ignore;
	} catch {
		return null;
	}

	let parsed: unknown;
	try {
		const stat = statSync(mapPath);
		if (!stat.isFile() || stat.size > MAX_HOME_MAP_BYTES) return null;
		parsed = JSON.parse(readFileSync(mapPath, "utf8"));
	} catch {
		return null;
	}

	if (typeof parsed !== "object" || parsed === null) return null;
	const doc = parsed as Record<string, unknown>;
	if (doc.version !== 1 || doc.home !== canonicalHome || !Array.isArray(doc.roots)) return null;

	const isIgnored = createHomeMapIgnorePredicate(ignorePatterns, canonicalHome);
	const candidates: Array<{ dir: string; label: string; hint: string }> = [];
	const seen = new Set<string>();

	for (const rawRoot of doc.roots) {
		if (typeof rawRoot !== "object" || rawRoot === null) continue;
		const rootRec = rawRoot as Record<string, unknown>;
		if (typeof rootRec.root !== "string" || !Array.isArray(rootRec.areas)) continue;
		const rootPath = rootRec.root;
		if (rootRec.isHome !== true && isIgnored(rootPath, rootPath)) continue;

		for (const rawArea of rootRec.areas) {
			if (typeof rawArea !== "object" || rawArea === null) continue;
			const areaRec = rawArea as Record<string, unknown>;
			if (typeof areaRec.path !== "string" || !Array.isArray(areaRec.entries)) continue;
			if (isIgnored(areaRec.path, rootPath)) continue;

			for (const rawEntry of areaRec.entries) {
				if (typeof rawEntry !== "object" || rawEntry === null) continue;
				const entryRec = rawEntry as Record<string, unknown>;
				if (typeof entryRec.path !== "string" || !Array.isArray(entryRec.markers)) continue;
				const markers = entryRec.markers.filter((item): item is string => typeof item === "string");
				if (markers.length === 0) continue;
				if (isIgnored(entryRec.path, rootPath)) continue;

				const real = existingProjectDir(entryRec.path);
				if (real === null || seen.has(real) || workspaceConcern(real, canonicalHome) !== null) continue;
				if (isIgnored(real, rootPath)) continue;
				seen.add(real);

				const display =
					typeof entryRec.display === "string" && entryRec.display.length > 0
						? entryRec.display
						: displayProjectPath(real, canonicalHome);
				const remotes = Array.isArray(entryRec.remotes)
					? entryRec.remotes.filter((item): item is string => typeof item === "string" && item.length > 0)
					: [];
				const hint = markers.includes(".git")
					? remotes[0]
						? `git repository (${remotes[0]})`
						: "git repository"
					: "project";
				candidates.push({ dir: real, label: display, hint });
			}
		}
	}

	if (candidates.length === 0) return null;
	return candidates.sort((a, b) => a.label.localeCompare(b.label)).slice(0, MAX_SUGGESTED_PROJECTS);
}

function discoveredProjects(
	sources: Partial<HomeEntrySources> | undefined,
	home: string,
	cwd: string,
): Array<HomeEntry & { kind: "project" }> {
	const discovered =
		sources?.discover !== undefined
			? sources.discover(home)
			: (readPersistedHomeMapProjects(home, cwd) ?? discoverProjectFolders(home));
	return discovered.slice(0, MAX_RECENT_PROJECTS).map((item) => ({
		kind: "project",
		dir: item.dir,
		label: path.basename(item.dir),
		display: item.label,
		sessions: null,
		lastActivityAt: null,
		hint: item.hint,
	}));
}

export function sessionActivityAt(meta: SessionMeta): string {
	return meta.lastActivityAt ?? meta.endedAt ?? meta.createdAt ?? "";
}

function projectSessions(
	sources: Partial<HomeEntrySources> | undefined,
	project: RecentProjectRecord,
	usePrereadSessions: boolean,
): SessionMeta[] {
	if (usePrereadSessions && project.recentSessions !== undefined) return project.recentSessions;
	const sessions: SessionMeta[] = [];
	for (const recordedCwd of project.recordedCwds) {
		try {
			sessions.push(
				...(sources?.sessionsForCwd !== undefined
					? sources.sessionsForCwd(recordedCwd)
					: listSessionMetasForCwd(recordedCwd)),
			);
		} catch {
			// Skip unreadable bucket lookups so other recorded spellings still populate.
		}
	}
	return sessions;
}

function collectLiveEntries(input: {
	home: string;
	folder: (dir: string) => string | null;
	rawLive: ReadonlyArray<LiveSessionView>;
	projects: ReadonlyArray<RecentProjectRecord>;
	sessionsByProject: ReadonlyMap<string, ReadonlyArray<SessionMeta>>;
}): Array<HomeEntry & { kind: "resume" }> {
	const self = { host: hostname(), pid: process.pid };
	const liveViews = new Map(input.rawLive.map((view) => [view.record.id, view] as const));
	const metaById = new Map<string, { meta: SessionMeta; project: RecentProjectRecord }>();
	for (const project of input.projects) {
		for (const meta of input.sessionsByProject.get(project.dir) ?? []) {
			if (typeof meta.id === "string" && meta.id.length > 0 && !metaById.has(meta.id)) {
				metaById.set(meta.id, { meta, project });
			}
		}
	}
	const seen = new Set<string>();
	const entries: Array<HomeEntry & { kind: "resume" }> = [];

	for (const view of input.rawLive) {
		const id = view.record.id;
		if (seen.has(id)) continue;
		const matched = metaById.get(id);
		const state = otherProcessSessionState(view, matched?.meta, self);
		if (state === null) continue;
		const dir = matched?.project.dir ?? input.folder(view.record.cwd);
		if (dir === null || workspaceConcern(dir, input.home) !== null) continue;
		seen.add(id);
		const liveName = typeof view.record.name === "string" ? view.record.name.trim() : "";
		const metaName = typeof matched?.meta.name === "string" ? matched.meta.name.trim() : "";
		const label = liveName.length > 0 ? liveName : metaName.length > 0 ? metaName : id.slice(0, SHORT_ID_LENGTH);
		const recordedCwd =
			typeof matched?.meta.cwd === "string" && matched.meta.cwd.length > 0
				? matched.meta.cwd
				: view.record.cwd.length > 0
					? view.record.cwd
					: undefined;
		entries.push({
			kind: "resume",
			id,
			dir,
			...(recordedCwd !== undefined ? { recordedCwd } : {}),
			label,
			project: matched?.project.label ?? (path.basename(dir) || dir),
			lastActivityAt: view.record.activity?.since ?? view.record.at ?? view.record.startedAt ?? null,
			liveState: state,
			...(view.record.host ? { liveHost: view.record.host } : {}),
		});
	}

	for (const [id, { meta, project }] of metaById) {
		if (seen.has(id)) continue;
		const state = otherProcessSessionState(liveViews.get(id), meta, self);
		if (state === null) continue;
		seen.add(id);
		const name = typeof meta.name === "string" ? meta.name.trim() : "";
		const metaHost = typeof meta.owner?.host === "string" ? meta.owner.host : undefined;
		const liveHost = liveViews.get(id)?.record.host ?? metaHost;
		entries.push({
			kind: "resume",
			id,
			dir: project.dir,
			...(typeof meta.cwd === "string" && meta.cwd.length > 0 ? { recordedCwd: meta.cwd } : {}),
			label: name.length > 0 ? name : id.slice(0, SHORT_ID_LENGTH),
			project: project.label,
			lastActivityAt: meta.lastActivityAt ?? meta.endedAt ?? meta.createdAt ?? null,
			liveState: state,
			...(liveHost ? { liveHost } : {}),
		});
	}

	const liveOrder = { waiting: 0, running: 1, idle: 2 } as const;
	entries.sort((a, b) => {
		const oa = a.liveState !== undefined ? liveOrder[a.liveState] : 3;
		const ob = b.liveState !== undefined ? liveOrder[b.liveState] : 3;
		if (oa !== ob) return oa - ob;
		const aAt = a.lastActivityAt ?? "";
		const bAt = b.lastActivityAt ?? "";
		if (aAt !== bAt) return aAt > bAt ? -1 : 1;
		return a.id.localeCompare(b.id);
	});
	return entries;
}

function resumeEntries(
	projects: ReadonlyArray<RecentProjectRecord>,
	sessionsByProject: ReadonlyMap<string, ReadonlyArray<SessionMeta>>,
	excludeIds: ReadonlySet<string>,
): HomeEntry[] {
	const entries: HomeEntry[] = [];
	for (const project of projects.slice(0, RESUME_PROJECTS)) {
		const sessions = sessionsByProject.get(project.dir) ?? [];
		const unique: SessionMeta[] = [];
		const seenIds = new Set<string>();
		const ordered =
			project.recordedCwds.length > 1
				? [...sessions].sort((a, b) => {
						const aKey = sessionActivityAt(a);
						const bKey = sessionActivityAt(b);
						return aKey === bKey ? 0 : aKey > bKey ? -1 : 1;
					})
				: sessions;
		for (const meta of ordered) {
			if (typeof meta.id !== "string" || meta.id.length === 0 || seenIds.has(meta.id) || excludeIds.has(meta.id)) continue;
			seenIds.add(meta.id);
			unique.push(meta);
			if (unique.length >= RESUME_PER_PROJECT) break;
		}
		for (const meta of unique) {
			const name = typeof meta.name === "string" ? meta.name.trim() : "";
			entries.push({
				kind: "resume",
				id: meta.id,
				dir: project.dir,
				...(typeof meta.cwd === "string" && meta.cwd.length > 0 ? { recordedCwd: meta.cwd } : {}),
				label: name.length > 0 ? name : meta.id.slice(0, SHORT_ID_LENGTH),
				project: project.label,
				lastActivityAt: meta.lastActivityAt ?? meta.endedAt ?? meta.createdAt ?? null,
			});
		}
	}
	return entries;
}

function startEntries(cwd: string, home: string): HomeEntry[] {
	const concern = workspaceConcern(cwd, home);
	const where =
		concern === "home" && cwd === home ? "your home folder" : sanitizeCallTargetText(displayProjectPath(cwd, home));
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
	const sources = input.sources;
	const hasCustomWorkspaces = sources?.workspaces !== undefined;
	const hasCustomSessions = sources?.sessionsForCwd !== undefined;
	const folder = sources?.folder !== undefined ? (dir: string) => sources.folder?.(dir) ?? null : existingProjectDir;
	const recent = collectRecentProjects({
		home: input.home,
		limit: MAX_RECENT_PROJECTS,
		sessionsPerWorkspace: hasCustomSessions ? 0 : RESUME_PER_PROJECT,
		folder,
		...(sources?.workspaces !== undefined ? { workspaces: () => sources.workspaces?.() ?? [] } : {}),
	});
	const usePrereadSessions = !hasCustomSessions && !hasCustomWorkspaces;
	const sessionsByProject = new Map<string, SessionMeta[]>();
	for (let i = 0; i < recent.length; i += 1) {
		const project = recent[i] as RecentProjectRecord;
		if (i < RESUME_PROJECTS || (usePrereadSessions && project.recentSessions !== undefined)) {
			sessionsByProject.set(project.dir, projectSessions(sources, project, usePrereadSessions));
		}
	}
	const rawLive =
		sources?.liveSessions !== undefined
			? sources.liveSessions()
			: !hasCustomWorkspaces && !hasCustomSessions
				? listLiveSessions().sessions
				: [];
	const live = collectLiveEntries({
		home: input.home,
		folder,
		rawLive,
		projects: recent,
		sessionsByProject,
	});
	const liveIds = new Set(live.map((entry) => entry.id));
	const projects = recent.length > 0 ? recent.map(toProjectEntry) : discoveredProjects(sources, input.home, input.cwd);
	const sections: HomeSection[] = [];
	if (live.length > 0) sections.push({ id: "live", title: "Still running", entries: live });
	if (projects.length > 0) {
		sections.push({ id: "projects", title: recent.length > 0 ? "Recent projects" : "Projects", entries: projects });
	}
	const resume = resumeEntries(recent, sessionsByProject, liveIds);
	if (resume.length > 0) sections.push({ id: "resume", title: "Resume a session", entries: resume });
	sections.push({ id: "start", title: "Start", entries: startEntries(input.cwd, input.home) });
	return sections;
}
