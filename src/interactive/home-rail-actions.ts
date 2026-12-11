// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Actions and contextual row menus for the side rail's HOME view.
 *
 * With the PanTerm control channel, a project opens `pancode` in a new PanTerm tab and a session opens
 * `pancode --resume <id>` in a new tab (focusing an existing tab for that session instead of duplicating it).
 * Without the channel, each action falls back to the nearest behavior a plain terminal supports.
 */
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { makeDirectorySync } from "../core/make-directory.js";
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
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import {
	openThreadTab,
	type ThreadTabRequest,
	type ThreadTabResult,
	threadTabsAvailable,
} from "../lib/panterm/thread-tabs.js";
import type { AskUserHandler } from "../tools/ask-user.js";
import { askOne } from "./sidebar-goals.js";

export interface HomeRowMenuItem {
	readonly id: string;
	readonly label: string;
	readonly enabled: boolean;
	readonly disabledReason?: string;
	run(): void;
}

export interface HomeRailSource {
	readSections(): readonly HomeSection[];
	hasTabControl(): boolean;
	cwd(): string;
	home(): string;
	activate(entry: HomeEntry): Promise<void>;
	menu(entry: HomeEntry): readonly HomeRowMenuItem[];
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
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function canonicalOrResolved(dir: string): string {
	try {
		return realpathSync(dir);
	} catch {
		return path.resolve(dir);
	}
}

export function sameCanonicalDir(a: string, b: string): boolean {
	return canonicalOrResolved(a) === canonicalOrResolved(b);
}

/**
 * Create the HOME rail source factory wired to PanCode's ask card, notifications, clipboard, and PanTerm tab verbs.
 */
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
			const canonicalHome = readHome();
			try {
				if (!statSync(target).isDirectory()) {
					deps.notify("error", `Could not open ${sanitizeCallTargetText(target)}: not a folder.`);
					return null;
				}
				const real = realpathSync(target);
				if (!statSync(real).isDirectory()) {
					deps.notify("error", `Could not open ${sanitizeCallTargetText(target)}: not a folder.`);
					return null;
				}
				if (!allowBroad) {
					const concern = workspaceConcern(real, canonicalHome);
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

		const openProjectInNewTab = async (dir: string, allowBroad = false): Promise<void> => {
			const real = resolveExistingDir(dir, allowBroad);
			if (real === null) return;
			if (!hasTabControl()) {
				deps.notify("info", `No PanTerm tab channel: ${shellJoin(["cd", real])} && pancode`);
				return;
			}
			const canonicalHome = readHome();
			const title = real === canonicalHome ? "PanCode" : path.basename(real) || real;
			const result = await openTab({ threadId: null, title, home: real, sessionId: null });
			if (!result.ok) {
				deps.notify("error", `Could not open a tab: ${result.error}`);
				return;
			}
			ctx.onRefresh();
		};

		const openSessionInNewTab = async (entry: Extract<HomeEntry, { kind: "resume" }>): Promise<void> => {
			if (ctx.getCurrentSessionId() === entry.id) {
				deps.notify("info", "That session is already open in this tab.");
				return;
			}
			const real = resolveExistingDir(entry.dir, false);
			if (real === null) return;
			const issue = validateResume(entry.id, real, entry.recordedCwd);
			if (issue !== null) {
				deps.notify("error", sanitizeCallTargetText(issue));
				return;
			}
			if (!hasTabControl()) {
				if (sameCanonicalDir(real, readCwd())) {
					await ctx.openHere(entry.id);
				} else {
					const shown = sanitizeCallTargetText(displayProjectPath(real, readHome()));
					deps.notify("info", `Open in ${shown}: ${shellJoin(["cd", real])} && pancode --resume ${entry.id}`);
				}
				return;
			}
			const result = await openTab({ threadId: null, title: entry.label, home: real, sessionId: entry.id });
			if (!result.ok) {
				deps.notify("error", `Could not open a tab: ${result.error}`);
				return;
			}
			ctx.onRefresh();
		};

		const openSessionHere = async (entry: Extract<HomeEntry, { kind: "resume" }>): Promise<void> => {
			if (ctx.getCurrentSessionId() === entry.id) {
				deps.notify("info", "That session is already open in this tab.");
				return;
			}
			const real = resolveExistingDir(entry.dir, false);
			if (real === null) return;
			const issue = validateResume(entry.id, real, entry.recordedCwd);
			if (issue !== null) {
				deps.notify("error", sanitizeCallTargetText(issue));
				return;
			}
			if (!sameCanonicalDir(real, readCwd())) {
				const shown = sanitizeCallTargetText(displayProjectPath(real, readHome()));
				deps.notify("info", `Open in ${shown}: ${shellJoin(["cd", real])} && pancode --resume ${entry.id}`);
				return;
			}
			await ctx.openHere(entry.id);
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
			const real = resolveExistingDir(target, false);
			if (real === null) return;
			if (!hasTabControl()) {
				const shown = sanitizeCallTargetText(displayProjectPath(real, canonicalHome));
				deps.notify(
					"info",
					creating
						? `Created ${shown}. Open there: ${shellJoin(["cd", real])} && pancode`
						: `Open there: ${shellJoin(["cd", real])} && pancode`,
				);
				ctx.onRefresh();
				return;
			}
			const result = await openTab({ threadId: null, title: path.basename(real) || real, home: real, sessionId: null });
			if (!result.ok) {
				deps.notify("error", `Could not open a tab: ${result.error}`);
				return;
			}
			ctx.onRefresh();
		};

		const runSafely = (work: () => Promise<void> | void) => () => {
			void Promise.resolve(work()).catch((error: unknown) => deps.notify("error", errorText(error)));
		};

		const activate = async (entry: HomeEntry): Promise<void> => {
			switch (entry.kind) {
				case "project":
					await openProjectInNewTab(entry.dir, false);
					return;
				case "resume":
					await openSessionInNewTab(entry);
					return;
				case "open-folder":
					await promptFolder(false);
					return;
				case "new-project":
					await promptFolder(true);
					return;
				case "start-here":
					if (!hasTabControl()) {
						const shown = sanitizeCallTargetText(displayProjectPath(entry.dir, readHome()));
						deps.notify("info", `Already in ${shown}. New session: ${shellJoin(["cd", entry.dir])} && pancode`);
						return;
					}
					await openProjectInNewTab(entry.dir, true);
			}
		};

		const menu = (entry: HomeEntry): readonly HomeRowMenuItem[] => {
			const tabs = hasTabControl();
			const noTabs = tabs ? undefined : "no PanTerm channel";
			const cwd = readCwd();
			if (entry.kind === "project") {
				const here = sameCanonicalDir(entry.dir, cwd);
				return [
					{
						id: "open-tab",
						label: "Open in new tab",
						enabled: tabs,
						...(noTabs !== undefined ? { disabledReason: noTabs } : {}),
						run: runSafely(() => openProjectInNewTab(entry.dir, false)),
					},
					{
						id: "open-here",
						label: "Open here",
						enabled: !here,
						...(here ? { disabledReason: "already here" } : {}),
						run: runSafely(() => deps.notify("info", `Open in that folder: ${shellJoin(["cd", entry.dir])} && pancode`)),
					},
					{
						id: "copy-path",
						label: "Copy path",
						enabled: true,
						run: runSafely(() => deps.copy(entry.dir)),
					},
				];
			}
			if (entry.kind === "resume") {
				const isCurrent = ctx.getCurrentSessionId() === entry.id;
				const inCwd = sameCanonicalDir(entry.dir, cwd);
				const hereReason = isCurrent ? "already open" : inCwd ? undefined : "other folder";
				return [
					{
						id: "open-tab",
						label: "Open in new tab",
						enabled: tabs && !isCurrent,
						...(isCurrent ? { disabledReason: "already open" } : noTabs !== undefined ? { disabledReason: noTabs } : {}),
						run: runSafely(() => openSessionInNewTab(entry)),
					},
					{
						id: "open-here",
						label: "Open here",
						enabled: hereReason === undefined,
						...(hereReason !== undefined ? { disabledReason: hereReason } : {}),
						run: runSafely(() => openSessionHere(entry)),
					},
					{
						id: "copy-path",
						label: "Copy path",
						enabled: true,
						run: runSafely(() => deps.copy(entry.dir)),
					},
				];
			}
			if (entry.kind === "start-here") {
				return [
					{
						id: "open-tab",
						label: "Open in new tab",
						enabled: tabs,
						...(noTabs !== undefined ? { disabledReason: noTabs } : {}),
						run: runSafely(() => openProjectInNewTab(entry.dir, true)),
					},
					{
						id: "copy-path",
						label: "Copy path",
						enabled: true,
						run: runSafely(() => deps.copy(entry.dir)),
					},
				];
			}
			return [];
		};

		return {
			readSections: () =>
				buildHomeEntries({
					cwd: readCwd(),
					home: readHome(),
					...(deps.sources !== undefined ? { sources: deps.sources } : {}),
				}),
			hasTabControl,
			cwd: readCwd,
			home: readHome,
			activate,
			menu,
			newProject: () => promptFolder(true),
		};
	};
}
