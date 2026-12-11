// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The FOLDERS view's folder menu (product spec §3): which entries a folder offers, and what each does behind the
 * operator's confirmation on the ask card. Delete moves a project to the Trash only after its name is typed back,
 * never while work is live there, and says what unsaved git work it would put out of reach.
 */
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { GLYPH } from "../core/glyphs.js";
import { readUserLinkedFolders } from "../core/linked-folders.js";
import { shellJoin } from "../core/shell-quote.js";
import { openThreadTab, threadTabsAvailable } from "../lib/panterm/thread-tabs.js";
import type { AskUserHandler } from "../tools/ask-user.js";
import type { FolderMenuItem } from "./folder-rail.js";
import { createProject, editLinkedFolders, moveToTrash, planTrash, TRASH_SUPPORTED } from "./folder-rail-ops.js";
import { createFolderTree, type FolderNode, type FolderTree } from "./folder-rail-tree.js";
import { createHomeSource, type HomeRailSourceFactory } from "./home-rail-actions.js";
import { askOne, type GoalNav } from "./sidebar-goals.js";
import type { SidebarGoalActionResult } from "./sidebar-nav.js";

export interface FolderActionDeps {
	ask: AskUserHandler;
	notify: (level: "info" | "error", text: string) => void;
	/** Goal navigation, read when a menu opens; null where goals are unavailable. */
	goals: () => Pick<GoalNav, "currentEntry" | "attachFolder" | "liveIn"> | null;
	/** Put text into the composer at the cursor. */
	mention: (text: string) => void;
	copy: (text: string) => void;
	/** Select a folder in the view once it exists. */
	reveal: (folder: string) => void;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** `~/x/` for a folder in the home, else the absolute path with a trailing slash. */
function mentionPath(folder: string): string {
	const home = homedir();
	const rel = path.relative(home, folder);
	const shown = rel === "" ? "~" : !rel.startsWith("..") && !path.isAbsolute(rel) ? `~/${rel}` : folder;
	return `@${shown}/ `;
}

function expandHome(text: string): string {
	return text === "~" ? homedir() : text.startsWith("~/") ? path.join(homedir(), text.slice(2)) : text;
}

export interface FolderSourceFactory {
	(
		changed: () => void,
	): {
		readonly tree: FolderTree;
		readonly menu: (node: FolderNode) => FolderMenuItem[];
		readonly readLinked: () => readonly string[];
	};
	/** HOME rail source bound to the same ask card, notifications, and clipboard. */
	readonly home?: HomeRailSourceFactory;
}

/**
 * The rail's FOLDERS source: the tree over the home folder and the linked folders, and each folder's menu. Called the
 * first time the view shows; `changed` repaints the rail. Carries the lazy HOME rail source without touching disk early.
 */
export function createFolderSource(deps: FolderActionDeps): FolderSourceFactory {
	const factory: FolderSourceFactory = (changed) => {
		const tree = createFolderTree({ home: homedir(), linked: readUserLinkedFolders(), onChange: changed });
		return { tree, menu: folderMenu(tree, deps), readLinked: () => readUserLinkedFolders() };
	};
	return Object.assign(factory, {
		home: createHomeSource({
			ask: deps.ask,
			notify: deps.notify,
			copy: deps.copy,
		}),
	});
}

function folderMenu(tree: FolderTree, deps: FolderActionDeps): (node: FolderNode) => FolderMenuItem[] {
	const linkedChanged = (): void => tree.setLinked(readUserLinkedFolders());
	const report = (result: SidebarGoalActionResult | { status: "blocked"; reason: string }): void => {
		if (result.status === "blocked" || result.status === "unavailable") deps.notify("info", result.reason);
	};

	/** A new tab whose fresh PanCode makes the folder's thread; outside PanTerm, the command to run there. */
	const newThreadHere = async (folder: string): Promise<void> => {
		if (!threadTabsAvailable()) {
			deps.notify("info", `Start a thread there: ${shellJoin(["cd", folder])} && pancode`);
			return;
		}
		const result = await openThreadTab({ threadId: null, title: path.basename(folder), home: folder, sessionId: null });
		if (!result.ok) deps.notify("error", `Could not open a tab: ${result.error}`);
	};

	const newProject = async (parent: FolderNode): Promise<void> => {
		const answer = await askOne(deps.ask, "New project", `Folder name inside ${parent.path}`, [], true);
		if (!answer?.text) return;
		try {
			const folder = await createProject(parent.path, answer.text);
			await tree.reload(parent);
			deps.reveal(folder);
			await newThreadHere(folder);
		} catch (error) {
			deps.notify("error", `Could not create the project: ${errorText(error)}`);
		}
	};

	const link = async (): Promise<void> => {
		const answer = await askOne(deps.ask, "Link project", "Absolute path of a folder to show as a rail root", [], true);
		if (!answer?.text) return;
		const typed = expandHome(answer.text);
		if (!path.isAbsolute(typed)) {
			deps.notify("info", `Type an absolute path or one starting with ~/, not ${answer.text}.`);
			return;
		}
		let folder: string;
		try {
			folder = realpathSync(typed);
			if (!statSync(folder).isDirectory()) throw new Error("not a folder");
		} catch (error) {
			deps.notify("info", `Cannot link ${answer.text}: ${errorText(error)}`);
			return;
		}
		try {
			editLinkedFolders({ add: folder });
		} catch (error) {
			deps.notify("error", `Could not save the link: ${errorText(error)}`);
			return;
		}
		linkedChanged();
		deps.reveal(folder);
	};

	const unlink = (folder: string): void => {
		try {
			editLinkedFolders({ remove: folder });
		} catch (error) {
			deps.notify("error", `Could not remove the link: ${errorText(error)}`);
			return;
		}
		linkedChanged();
	};

	const trash = async (node: FolderNode): Promise<void> => {
		const roots = tree.roots().map((root) => root.path);
		const liveIn = (real: string): string | null => deps.goals()?.liveIn(real) ?? null;
		const plan = await planTrash(node.path, roots, liveIn);
		if (!plan.ok) {
			deps.notify("info", plan.reason);
			return;
		}
		const shown = plan.real === node.path ? node.path : `${node.path} (${plan.real})`;
		const warning = plan.warnings.length > 0 ? ` It has ${plan.warnings.join(" and ")}.` : "";
		const answer = await askOne(
			deps.ask,
			"Delete project",
			`Move ${shown} to the Trash.${warning} Goals that used it will show it missing. Type ${node.name} to confirm.`,
			[],
			true,
		);
		if (answer?.text === undefined) return;
		if (answer.text !== node.name) {
			deps.notify("info", "The name did not match; nothing was moved.");
			return;
		}
		// The ask card can stay open while work starts or links change; check everything again right before the move.
		const late = await planTrash(node.path, roots, liveIn);
		if (!late.ok || late.real !== plan.real) {
			deps.notify("info", late.ok ? `${node.path} now resolves elsewhere; nothing was moved.` : late.reason);
			return;
		}
		try {
			const destination = await moveToTrash(late.real);
			deps.notify("info", `Moved ${node.name} to the Trash (${destination}).`);
		} catch (error) {
			deps.notify("error", `Could not move it to the Trash: ${errorText(error)}`);
		}
		if (node.parent) await tree.reload(node.parent);
	};

	return (node) => {
		const isHome = node.root === "home";
		const current = deps.goals()?.currentEntry();
		const attached = current
			? [...(current.thread.resources?.folders ?? current.row.folders)].some((folder) => folder === node.path)
			: false;
		const run = (work: () => Promise<void> | void) => () => {
			void Promise.resolve(work()).catch((error: unknown) => deps.notify("error", errorText(error)));
		};
		const items: FolderMenuItem[] = [
			{
				key: "n",
				label: "New thread here",
				...(isHome ? { blocked: "pick a folder inside ~" } : {}),
				run: run(() => newThreadHere(node.path)),
			},
			{
				key: "a",
				label: "Attach to this thread",
				...(current === undefined
					? { blocked: "no thread here" }
					: attached
						? { blocked: "attached" }
						: isHome
							? { blocked: "pick a folder inside ~" }
							: {}),
				run: run(async () => report(await (deps.goals() as GoalNav).attachFolder(node.path))),
			},
			{ key: "@", label: "Mention in composer", run: run(() => deps.mention(mentionPath(node.path))) },
			{ key: "y", label: "Copy path", run: run(() => deps.copy(node.path)) },
			{ key: "+", label: `New project inside${GLYPH.ellipsis}`, run: run(() => newProject(node)) },
			node.root === "linked"
				? { key: "l", label: "Unlink project", run: run(() => unlink(node.path)) }
				: { key: "l", label: `Link project${GLYPH.ellipsis}`, run: run(link) },
			...(TRASH_SUPPORTED
				? [
						{
							key: "Del",
							label: `Delete project${GLYPH.ellipsis}`,
							...(node.root ? { blocked: "rail root" } : {}),
							run: run(() => trash(node)),
						},
					]
				: []),
		];
		return items;
	};
}
