// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The FOLDERS view's tree: the home folder and the operator's linked folders, listed lazily. Each expand reads one
 * directory, keeps folders only (a symlink counts when it points at one), reads each child's `.git/HEAD` for its
 * branch, and inside a repository asks git once which children are ignored. Nothing here runs on the render path:
 * reads are asynchronous and `onChange` repaints when one lands.
 */
import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { gitExecFileAsync } from "../core/internal-git-run.js";

/** Children listed per directory; a larger one shows its first entries by name. */
const MAX_CHILDREN = 400;
const GIT_TIMEOUT_MS = 5_000;

export interface FolderNode {
	readonly path: string;
	readonly name: string;
	/** Indent level of the row; the home folder's children sit at 0 beside it. */
	readonly depth: number;
	readonly root?: "home" | "linked";
	readonly parent: FolderNode | null;
	readonly hidden: boolean;
	readonly ignored: boolean;
	/** Branch, or a short commit when detached, of a repository rooted here. */
	branch: string | null;
	/** The repository this folder is in, for the ignore check of its children. */
	repo: string | null;
	expanded: boolean;
	/** Null until listed. */
	children: FolderNode[] | null;
	loading: boolean;
	error: string | null;
}

export interface FolderTree {
	roots(): readonly FolderNode[];
	/** Rows to draw, top to bottom; dot-folders only when `showHidden`. */
	visible(showHidden: boolean): FolderNode[];
	toggle(node: FolderNode): void;
	expand(node: FolderNode): Promise<void>;
	collapse(node: FolderNode): void;
	/** Re-list a folder after a create or delete inside it. */
	reload(node: FolderNode): Promise<void>;
	/** Expand the ancestors of `folder` under its root; resolves to its node, or null outside every root. */
	reveal(folder: string): Promise<FolderNode | null>;
	/** Re-read the linked roots; an unchanged list keeps the tree as it is. */
	setLinked(linked: readonly string[]): void;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Branch name, or a short detached commit, from a repository's HEAD; null when `dir` is no repository root. */
async function readBranch(dir: string): Promise<string | null> {
	let gitDir = path.join(dir, ".git");
	try {
		const info = await stat(gitDir);
		if (info.isFile()) {
			// A worktree or submodule: `.git` names the real git directory.
			const pointer = /^gitdir:\s*(.+)$/mu.exec(await readFile(gitDir, "utf8"));
			if (!pointer?.[1]) return null;
			gitDir = path.resolve(dir, pointer[1].trim());
		}
		const head = (await readFile(path.join(gitDir, "HEAD"), "utf8")).trim();
		const ref = /^ref:\s*refs\/heads\/(.+)$/u.exec(head);
		return ref?.[1] ?? (/^[0-9a-f]{7,}$/u.test(head) ? head.slice(0, 7) : null);
	} catch {
		// No `.git`, or one this user cannot read: not shown as a repository.
		return null;
	}
}

/** Names git ignores among `names` in `dir`; empty when none are or git cannot say. */
async function ignoredNames(dir: string, names: readonly string[]): Promise<Set<string>> {
	if (names.length === 0) return new Set();
	try {
		const { stdout } = await gitExecFileAsync(["-c", "core.quotePath=false", "check-ignore", "--", ...names], {
			cwd: dir,
			encoding: "utf8",
			timeout: GIT_TIMEOUT_MS,
		});
		return new Set(stdout.split("\n").filter(Boolean));
	} catch (error) {
		// Exit 1 means nothing matched; any other failure leaves every folder undimmed.
		const stdout = (error as { stdout?: unknown }).stdout;
		return new Set(typeof stdout === "string" ? stdout.split("\n").filter(Boolean) : []);
	}
}

async function isFolder(dir: string, entry: Dirent): Promise<boolean> {
	if (entry.isDirectory()) return true;
	if (!entry.isSymbolicLink()) return false;
	try {
		return (await stat(path.join(dir, entry.name))).isDirectory();
	} catch {
		// A dangling link is not a folder.
		return false;
	}
}

function makeNode(
	fields: Pick<FolderNode, "path" | "name" | "depth" | "parent" | "hidden" | "ignored" | "branch" | "repo"> & {
		root?: "home" | "linked";
	},
): FolderNode {
	return { ...fields, expanded: false, children: null, loading: false, error: null };
}

function within(folder: string, root: string): boolean {
	const rel = path.relative(root, folder);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function createFolderTree(options: {
	home: string;
	linked: readonly string[];
	onChange: () => void;
}): FolderTree {
	let linkedKey = "";
	let roots: FolderNode[] = [];

	const rootNode = (folder: string, root: "home" | "linked", branch: string | null): FolderNode =>
		makeNode({
			path: folder,
			name: root === "home" ? "~" : path.basename(folder) || folder,
			depth: 0,
			root,
			parent: null,
			hidden: false,
			ignored: false,
			branch,
			repo: branch !== null ? folder : null,
		});

	const list = async (node: FolderNode): Promise<void> => {
		node.loading = true;
		node.error = null;
		options.onChange();
		try {
			const entries = (await readdir(node.path, { withFileTypes: true }))
				.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }))
				.slice(0, MAX_CHILDREN * 2);
			const folders: Dirent[] = [];
			for (const entry of entries) {
				if (folders.length >= MAX_CHILDREN) break;
				if (await isFolder(node.path, entry)) folders.push(entry);
			}
			const branches = await Promise.all(folders.map((entry) => readBranch(path.join(node.path, entry.name))));
			const ignored =
				node.repo !== null && !node.ignored
					? await ignoredNames(
							node.path,
							folders.map((entry) => entry.name).filter((name) => name !== ".git"),
						)
					: new Set<string>();
			const depth = node.root === "home" ? 0 : node.depth + 1;
			node.children = folders.map((entry, index) => {
				const child = path.join(node.path, entry.name);
				const branch = branches[index] ?? null;
				return makeNode({
					path: child,
					name: entry.name,
					depth,
					parent: node,
					hidden: entry.name.startsWith("."),
					ignored: node.ignored || ignored.has(entry.name) || entry.name === ".git",
					branch,
					repo: branch !== null ? child : node.repo,
				});
			});
		} catch (error) {
			node.children = [];
			node.error = errorText(error);
		} finally {
			node.loading = false;
			options.onChange();
		}
	};

	/** Listings in flight, so a second expand (a reveal racing the first paint) waits for the same read. */
	const pending = new WeakMap<FolderNode, Promise<void>>();

	const expand = (node: FolderNode): Promise<void> => {
		node.expanded = true;
		const inFlight = pending.get(node);
		if (inFlight) return inFlight;
		if (node.children !== null) {
			options.onChange();
			return Promise.resolve();
		}
		const listing = list(node).finally(() => pending.delete(node));
		pending.set(node, listing);
		return listing;
	};

	const setLinked = (linked: readonly string[]): void => {
		const key = linked.join("\0");
		if (key === linkedKey && roots.length > 0) return;
		linkedKey = key;
		const previous = new Map(roots.map((node) => [node.path, node]));
		const home = previous.get(options.home) ?? rootNode(options.home, "home", null);
		roots = [
			home,
			...linked
				.filter((folder) => folder !== options.home)
				.map((folder) => {
					const kept = previous.get(folder);
					if (kept?.root === "linked") return kept;
					const node = rootNode(folder, "linked", null);
					void readBranch(folder).then((branch) => {
						node.branch = branch;
						node.repo = branch !== null ? folder : null;
						options.onChange();
					});
					return node;
				}),
		];
		if (!home.expanded) void expand(home);
		options.onChange();
	};

	const visible = (showHidden: boolean): FolderNode[] => {
		const rows: FolderNode[] = [];
		const walk = (node: FolderNode): void => {
			if (node.hidden && !showHidden) return;
			rows.push(node);
			if (node.expanded) for (const child of node.children ?? []) walk(child);
		};
		for (const root of roots) walk(root);
		return rows;
	};

	const reveal = async (folder: string): Promise<FolderNode | null> => {
		const target = path.resolve(folder);
		// The most specific root wins, so a linked folder inside the home opens under its own row.
		const root = [...roots].sort((a, b) => b.path.length - a.path.length).find((node) => within(target, node.path));
		if (!root) return null;
		let node: FolderNode = root;
		while (node.path !== target) {
			await expand(node);
			const next = node.children?.find((child) => within(target, child.path));
			if (!next) return node;
			node = next;
		}
		return node;
	};

	setLinked(options.linked);

	return {
		roots: () => roots,
		visible,
		toggle: (node) => {
			if (node.expanded) {
				node.expanded = false;
				options.onChange();
			} else void expand(node);
		},
		expand,
		collapse: (node) => {
			node.expanded = false;
			options.onChange();
		},
		reload: async (node) => {
			node.children = null;
			await expand(node);
		},
		reveal,
		setLinked,
	};
}
