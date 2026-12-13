// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Snapshot, subtitles, row menus and actions for the side rail's HOME view.
 *
 * With the PanTerm control channel, a project opens `pancode` in a new PanTerm tab and a session opens
 * `pancode --resume <id>` in a new tab (focusing an existing tab for that session instead of duplicating it).
 * Without the channel, each action falls back to the nearest behavior a plain terminal supports.
 */
import { realpathSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import path from "node:path";
import { relative } from "../core/format-time.js";
import { GLYPH } from "../core/glyphs.js";
import { makeDirectorySync } from "../core/make-directory.js";
import { realpathOrNull } from "../core/path-canonical.js";
import { shellJoin } from "../core/shell-quote.js";
import { workspaceConcern } from "../core/workspace-concern.js";
import { validateReadableSessionForHome } from "../domains/session/history.js";
import {
	buildHomeEntries,
	expandFolderInput,
	type HomeEntriesInput,
	type HomeEntry,
	type HomeSection,
	validateFolderPath,
} from "../domains/session/home-entries.js";
import { displayProjectPath } from "../domains/session/recent-projects.js";
import { visibleWidth } from "../engine/tui.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import type { StopLiveSessionResult } from "../lib/heartbeat/session-stop.js";
import {
	openThreadTab,
	type ThreadTabRequest,
	type ThreadTabResult,
	threadTabsAvailable,
} from "../lib/panterm/thread-tabs.js";
import type { AskUserHandler } from "../tools/ask-user.js";
import { confirmAndStopLiveSession } from "./session-stop-action.js";
import { askOne } from "./sidebar-goals.js";

export type HomeRailAction =
	| { readonly kind: "home-activate"; readonly key: string }
	| { readonly kind: "home-menu"; readonly key: string; readonly op: "open-tab" | "open-here" | "stop" | "copy-path" };

export interface HomeRowMenuItem {
	readonly id: string;
	readonly label: string;
	readonly enabled: boolean;
	readonly disabledReason?: string;
	readonly action: HomeRailAction;
}

export interface HomeRailSnapshot {
	readonly sections: readonly HomeSection[];
	readonly entries: ReadonlyMap<string, HomeEntry>;
	readonly order: readonly string[];
	readonly cwd: string;
	readonly home: string;
	readonly hasTabControl: boolean;
	readonly currentSessionId: string | null;
}

export interface HomeRailSource {
	readSnapshot(): HomeRailSnapshot;
	menu(entry: HomeEntry, snap: HomeRailSnapshot): readonly HomeRowMenuItem[];
	run(action: HomeRailAction, snap: HomeRailSnapshot | null): Promise<void>;
	newProject(): Promise<void>;
}

export interface HomeRailSourceContext {
	readonly getCwd: () => string;
	readonly getCurrentSessionId: () => string | null;
	readonly openHere: (sessionId: string) => Promise<void>;
	readonly onRefresh: () => void;
	readonly onBlur: () => void;
}

export type HomeRailSourceFactory = (ctx: HomeRailSourceContext) => HomeRailSource;

export interface HomeActionDeps {
	readonly ask: AskUserHandler;
	readonly notify: (level: "info" | "error", text: string) => void;
	readonly copy: (text: string) => void;
	readonly homeDir?: () => string;
	readonly sources?: HomeEntriesInput["sources"];
	readonly tabsAvailable?: () => boolean;
	readonly openTab?: (req: ThreadTabRequest) => Promise<ThreadTabResult>;
	readonly validateResume?: (id: string, dir: string, recordedCwd?: string) => string | null;
	readonly stopSession?: (sessionId: string) => Promise<StopLiveSessionResult>;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function canonicalOrResolved(dir: string): string {
	return realpathOrNull(dir) ?? path.resolve(dir);
}

export function sameCanonicalDir(a: string, b: string): boolean {
	return canonicalOrResolved(a) === canonicalOrResolved(b);
}

export function homeEntryKey(entry: HomeEntry): string {
	switch (entry.kind) {
		case "project":
			return `project:${entry.dir}`;
		case "resume":
			return `resume:${entry.id}`;
		case "start-here":
			return `start-here:${entry.dir}`;
		default:
			return entry.kind;
	}
}

/** Pure subtitle for a HOME row using the snapshot's canonical paths (zero disk I/O during render). */
export function homeEntrySubtitle(entry: HomeEntry, snap: HomeRailSnapshot, now: number, maxWidth: number): string {
	const withSuffix = (base: string, suffix: string | null): string => {
		if (!suffix || suffix === GLYPH.none) return base;
		const full = `${base} ${GLYPH.sep} ${suffix}`;
		return visibleWidth(full) <= maxWidth ? full : base;
	};
	if (entry.kind === "project" || entry.kind === "resume") {
		const base = sanitizeCallTargetText(entry.kind === "project" ? entry.display : entry.project);
		const age = entry.lastActivityAt !== null ? relative(entry.lastActivityAt, now) : null;
		if (entry.kind === "resume" && entry.liveState !== undefined) {
			const safeHost =
				entry.liveHost !== undefined && entry.liveHost !== hostname() ? sanitizeCallTargetText(entry.liveHost) : "";
			const hostTag = safeHost.length > 0 ? `@${safeHost}` : "";
			return withSuffix(`${entry.liveState}${hostTag} ${GLYPH.sep} ${base}`, age);
		}
		return withSuffix(base, age ?? (entry.kind === "project" && entry.hint ? sanitizeCallTargetText(entry.hint) : null));
	}
	if (entry.kind === "open-folder") return "pick a folder";
	if (entry.kind === "new-project") return "create a folder";
	return entry.dir === snap.home ? "your home folder" : sanitizeCallTargetText(displayProjectPath(entry.dir, snap.home));
}

/** Create the HOME rail source factory wired to PanCode's ask card, notifications, clipboard, and PanTerm tab verbs. */
export function createHomeSource(deps: HomeActionDeps): HomeRailSourceFactory {
	const readHome = (): string => canonicalOrResolved(deps.homeDir?.() ?? homedir());
	const hasTabControl = (): boolean => deps.tabsAvailable?.() ?? threadTabsAvailable();
	const openTab = deps.openTab ?? ((req: ThreadTabRequest) => openThreadTab(req));
	const validateResume =
		deps.validateResume ??
		((id: string, dir: string, recordedCwd?: string): string | null => {
			const checked = validateReadableSessionForHome(id, dir, recordedCwd);
			return checked.ok ? null : checked.message;
		});

	return (ctx) => {
		const readCwd = (): string => canonicalOrResolved(ctx.getCwd());

		const resolveExistingDir = (target: string, allowBroad: boolean): string | null => {
			try {
				const real = realpathSync(target);
				if (!statSync(real).isDirectory()) {
					deps.notify("error", `Could not open ${sanitizeCallTargetText(target)}: not a folder.`);
					return null;
				}
				if (!allowBroad) {
					const concern = workspaceConcern(real, readHome());
					if (concern !== null) {
						deps.notify(
							"error",
							concern === "home"
								? `Refused to open ${sanitizeCallTargetText(target)}: resolves to your home folder.`
								: `Refused to open ${sanitizeCallTargetText(target)}: resolves to a system or shared folder.`,
						);
						return null;
					}
				}
				return real;
			} catch (error) {
				deps.notify(
					"error",
					`Could not open ${sanitizeCallTargetText(target)}: ${sanitizeCallTargetText(errorText(error))}`,
				);
				return null;
			}
		};

		const launchTab = async (title: string, home: string, sessionId: string | null): Promise<void> => {
			const result = await openTab({ threadId: null, title, home, sessionId });
			if (!result.ok) deps.notify("error", `Could not open a tab: ${result.error}`);
			else ctx.onRefresh();
		};

		const openProjectInNewTab = async (dir: string, allowBroad = false, created = false): Promise<void> => {
			const real = resolveExistingDir(dir, allowBroad);
			if (real === null) return;
			const canonicalHome = readHome();
			if (!hasTabControl()) {
				const cmd = `${shellJoin(["cd", real])} && pancode`;
				const shown = sanitizeCallTargetText(displayProjectPath(real, canonicalHome));
				deps.notify("info", created ? `Created ${shown}. Open there: ${cmd}` : `Open in ${shown}: ${cmd}`);
				if (created) ctx.onRefresh();
				return;
			}
			await launchTab(real === canonicalHome ? "PanCode" : path.basename(real) || real, real, null);
		};

		const stopLiveEntry = async (entry: Extract<HomeEntry, { kind: "resume" }>): Promise<void> => {
			if (ctx.getCurrentSessionId() === entry.id) {
				deps.notify("info", "Use /quit to end the current session.");
				return;
			}
			ctx.onBlur();
			const outcome = await confirmAndStopLiveSession({
				ask: deps.ask,
				sessionId: entry.id,
				label: entry.label,
				reason: "home rail stop",
				...(deps.stopSession !== undefined ? { stopSession: deps.stopSession } : {}),
			});
			if (outcome.status === "cancelled") return;
			deps.notify(outcome.ok ? "info" : "error", outcome.text);
			ctx.onRefresh();
		};

		const openSession = async (entry: Extract<HomeEntry, { kind: "resume" }>, inNewTab: boolean): Promise<void> => {
			if (ctx.getCurrentSessionId() === entry.id) {
				deps.notify("info", "That session is already open.");
				return;
			}
			const real = resolveExistingDir(entry.dir, false);
			if (real === null) return;
			const issue = validateResume(entry.id, real, entry.recordedCwd);
			if (issue !== null) {
				deps.notify("error", sanitizeCallTargetText(issue));
				return;
			}
			if (inNewTab && hasTabControl()) {
				await launchTab(entry.label, real, entry.id);
				return;
			}
			if (entry.liveState !== undefined) {
				const label = sanitizeCallTargetText(entry.label) || sanitizeCallTargetText(entry.id);
				deps.notify("info", `"${label}" is open somewhere else; stop it first before resuming here.`);
				return;
			}
			if (sameCanonicalDir(real, readCwd())) {
				await ctx.openHere(entry.id);
				return;
			}
			const shown = sanitizeCallTargetText(displayProjectPath(real, readHome()));
			deps.notify("info", `Open in ${shown}: ${shellJoin(["cd", real])} && pancode --resume ${entry.id}`);
		};

		const promptFolder = async (creating: boolean): Promise<void> => {
			ctx.onBlur();
			const canonicalCwd = readCwd();
			const canonicalHome = readHome();
			const answer = await askOne(
				deps.ask,
				creating ? "New project" : "Open a folder",
				creating
					? "Folder path to create (e.g. ~/projects/my-project)"
					: "Path to an existing project folder (~/... or absolute)",
				[],
				true,
			);
			if (!answer?.text) return;
			const issue = validateFolderPath(answer.text, canonicalCwd, canonicalHome, !creating);
			if (issue !== null) {
				deps.notify("info", sanitizeCallTargetText(issue));
				return;
			}
			const target = expandFolderInput(answer.text, canonicalCwd, canonicalHome);
			if (creating) {
				try {
					makeDirectorySync(target);
				} catch (error) {
					deps.notify("error", `Could not create folder: ${sanitizeCallTargetText(errorText(error))}`);
					return;
				}
			}
			await openProjectInNewTab(target, false, creating);
		};

		const menu = (entry: HomeEntry, snap: HomeRailSnapshot): readonly HomeRowMenuItem[] => {
			if (entry.kind === "open-folder" || entry.kind === "new-project") return [];
			const key = homeEntryKey(entry);
			const item = (
				op: "open-tab" | "open-here" | "stop" | "copy-path",
				label: string,
				disabledReason?: string,
			): HomeRowMenuItem => ({
				id: op,
				label,
				enabled: disabledReason === undefined,
				...(disabledReason !== undefined ? { disabledReason } : {}),
				action: { kind: "home-menu", key, op },
			});
			const isCurrent = entry.kind === "resume" && snap.currentSessionId === entry.id;
			const isLive = entry.kind === "resume" && entry.liveState !== undefined;
			const items: HomeRowMenuItem[] = [];
			if (snap.hasTabControl) {
				items.push(item("open-tab", isLive ? "Focus tab" : "Open in new tab", isCurrent ? "already open" : undefined));
			}
			if (entry.kind === "project")
				items.push(item("open-here", "Open here", entry.dir === snap.cwd ? "already here" : undefined));
			else if (entry.kind === "resume")
				items.push(
					item(
						"open-here",
						"Open here",
						isCurrent
							? "already open"
							: isLive
								? "live session (stop first)"
								: entry.dir === snap.cwd
									? undefined
									: "other folder",
					),
				);
			if (isLive && !isCurrent) items.push(item("stop", "Stop session"));
			items.push(item("copy-path", "Copy path"));
			return items;
		};

		return {
			readSnapshot(): HomeRailSnapshot {
				const cwd = readCwd();
				const home = readHome();
				const sections = buildHomeEntries({ cwd, home, ...(deps.sources !== undefined ? { sources: deps.sources } : {}) });
				const entries = new Map<string, HomeEntry>();
				const order: string[] = [];
				for (const section of sections) {
					for (const entry of section.entries) {
						const key = homeEntryKey(entry);
						entries.set(key, entry);
						order.push(key);
					}
				}
				return {
					sections,
					entries,
					order,
					cwd,
					home,
					hasTabControl: hasTabControl(),
					currentSessionId: ctx.getCurrentSessionId(),
				};
			},
			menu,
			async run(action, snap) {
				const entry = snap?.entries.get(action.key);
				if (entry === undefined) return;
				if (action.kind === "home-menu" && action.op !== "open-tab") {
					if (action.op === "copy-path" && "dir" in entry) deps.copy(entry.dir);
					else if (action.op === "stop" && entry.kind === "resume") await stopLiveEntry(entry);
					else if (action.op === "open-here" && entry.kind === "resume") await openSession(entry, false);
					else if (action.op === "open-here" && entry.kind === "project")
						deps.notify("info", `Open in that folder: ${shellJoin(["cd", entry.dir])} && pancode`);
					return;
				}
				if (entry.kind === "project") await openProjectInNewTab(entry.dir, false);
				else if (entry.kind === "resume") await openSession(entry, true);
				else if (entry.kind === "open-folder" || entry.kind === "new-project") {
					if (action.kind === "home-activate") await promptFolder(entry.kind === "new-project");
				} else if (action.kind === "home-activate" && !hasTabControl()) {
					const shown = sanitizeCallTargetText(displayProjectPath(entry.dir, readHome()));
					deps.notify("info", `Already in ${shown}. New session: ${shellJoin(["cd", entry.dir])} && pancode`);
				} else await openProjectInNewTab(entry.dir, true);
			},
			newProject: () => promptFolder(true),
		};
	};
}
