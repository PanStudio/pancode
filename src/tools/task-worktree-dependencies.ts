// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, realpath, rm, stat, symlink } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import type { TaskWorktree } from "./task-worktree.js";
import { assertOwnership } from "./task-worktree-ownership.js";
import { gitAsync, gitBytes } from "./worktree-git.js";

const MANIFEST_PATHSPECS = [
	":(glob)**/package.json",
	":(glob)**/.npmrc",
	":(glob)**/pnpm-workspace.yaml",
	":(exclude,glob)**/node_modules/**",
];

/**
 * Whether the task worktree's package manifests or package-manager config
 * differ from its base: committed, staged, unstaged, untracked or ignored.
 * Any Git failure counts as changed.
 */
export function taskWorktreeManifestsChanged(worktree: Pick<TaskWorktree, "path" | "base">): boolean {
	try {
		const tracked = gitBytes(worktree.path, ["diff", "--name-only", worktree.base, "--", ...MANIFEST_PATHSPECS]);
		if (tracked.length > 0) return true;
		const added = gitBytes(worktree.path, ["ls-files", "--others", "--", ...MANIFEST_PATHSPECS]);
		return added.length > 0;
	} catch {
		return true;
	}
}

const EPHEMERAL_DEPENDENCY_ENTRIES = new Set([".tmp", ".cache", ".vite"]);

const DEPENDENCY_INPUTS = {
	node_modules: [
		"package.json",
		"pnpm-lock.yaml",
		"pnpm-workspace.yaml",
		"package-lock.json",
		"yarn.lock",
		"bun.lock",
		"bun.lockb",
		".npmrc",
	],
	".venv": [
		"pyproject.toml",
		"uv.lock",
		"poetry.lock",
		"Pipfile",
		"Pipfile.lock",
		"requirements.txt",
		"setup.py",
		"setup.cfg",
	],
};

function dependencyInput(path: string): Promise<Buffer | null> {
	return readFile(path).catch((error: unknown) => {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	});
}

/** Git checks a file out with CRLF under `core.autocrlf`, while a package manager writes the project's copy with LF. */
function sameInput(parent: Buffer, task: Buffer): boolean {
	const lines = (input: Buffer) => input.toString("latin1").replaceAll("\r\n", "\n");
	return parent.equals(task) || lines(parent) === lines(task);
}

/** Workspace package directories (relative, never "."), from pnpm-workspace.yaml or package.json workspaces. */
async function workspacePackageDirs(root: string): Promise<string[]> {
	const patterns: string[] = [];
	const [yaml, manifest] = await Promise.all([
		dependencyInput(join(root, "pnpm-workspace.yaml")),
		dependencyInput(join(root, "package.json")),
	]);
	if (yaml !== null) {
		let inPackages = false;
		for (const line of yaml.toString("utf8").split(/\r?\n/)) {
			if (/^packages:\s*$/.test(line)) {
				inPackages = true;
				continue;
			}
			if (!inPackages) continue;
			const item = /^\s+-\s*["']?([^"'#]+?)["']?\s*(#.*)?$/.exec(line);
			if (item?.[1] !== undefined) patterns.push(item[1]);
			else if (line.trim().length > 0 && !line.trimStart().startsWith("#")) inPackages = false;
		}
	}
	if (manifest !== null) {
		try {
			const parsed = JSON.parse(manifest.toString("utf8")) as { workspaces?: unknown };
			const workspaces = Array.isArray(parsed.workspaces)
				? parsed.workspaces
				: (parsed.workspaces as { packages?: unknown } | undefined)?.packages;
			if (Array.isArray(workspaces)) {
				for (const entry of workspaces) if (typeof entry === "string") patterns.push(entry);
			}
		} catch {
			// A malformed manifest names no workspace packages.
		}
	}
	const dirs = new Set<string>();
	for (const raw of patterns) {
		const pattern = raw.trim().replace(/^\.\//, "").replace(/\/+$/, "");
		if (pattern.length === 0 || pattern === "." || pattern.startsWith("!") || pattern.includes("..")) continue;
		if (pattern.endsWith("/*") && !pattern.slice(0, -2).includes("*")) {
			const parent = pattern.slice(0, -2);
			let entries: string[];
			try {
				entries = await readdir(join(root, parent));
			} catch {
				continue;
			}
			for (const entry of entries) {
				if (existsSync(join(root, parent, entry, "package.json"))) dirs.add(`${parent}/${entry}`);
			}
		} else if (!pattern.includes("*") && existsSync(join(root, pattern, "package.json"))) {
			dirs.add(pattern);
		}
	}
	return [...dirs].sort();
}

interface SharedWorktreeDependencies {
	/** Roots that the caller must enforce as read-only (operator checkout, source root, and shared env dirs). */
	readOnlyRoots: string[];
	/** True only when a `.venv` directory was actually shared into the worktree. */
	sharedVenv: boolean;
}

/** Fills in progress by destination: steps of one playbook share a worktree and wait for the same fill. */
const pendingFills = new Map<string, Promise<void>>();

/** Windows lets few users make a symbolic link, and every user a junction, which only a folder can have. */
async function linkEntry(source: string, destination: string): Promise<void> {
	if (process.platform !== "win32") return symlink(source, destination);
	const isFile = (await stat(source).catch(() => null))?.isFile() === true;
	return isFile ? copyFile(source, destination) : symlink(source, destination, "junction");
}

/** Creates `destination` and links every non-ephemeral entry of `source` into it, removing it again on failure. */
function fillDependencyDir(source: string, destination: string): Promise<void> {
	const fill = (async () => {
		// A real ignored directory keeps links out of commits even with a `node_modules/` rule.
		await mkdir(destination);
		try {
			for (const entry of await readdir(source)) {
				if (EPHEMERAL_DEPENDENCY_ENTRIES.has(entry)) continue;
				await linkEntry(join(source, entry), join(destination, entry));
			}
		} catch (error) {
			await rm(destination, { recursive: true, force: true });
			throw error;
		}
	})().finally(() => pendingFills.delete(destination));
	pendingFills.set(destination, fill);
	return fill;
}

/**
 * Reuse installed environments (`node_modules`, `.venv`) from `worktree.root` inside an isolated worktree
 * (task or compete), only when the caller enforces `readOnlyRoots` as read-only.
 * Creates real ignored directories in the worktree containing symlinks to the operator's entries minus
 * ephemeral build/cache dirs (`.tmp`, `.cache`, `.vite`), gated by lockfile equality and `git check-ignore`.
 */
export async function shareWorktreeDependencies(worktree: {
	root: string;
	path: string;
	ownerToken?: string;
}): Promise<SharedWorktreeDependencies> {
	if (worktree.ownerToken !== undefined) assertOwnership(worktree as TaskWorktree);
	const [canonicalPath, packageDirs] = await Promise.all([realpath(worktree.path), workspacePackageDirs(worktree.root)]);
	const readOnlyRoots = new Set<string>();
	let sharedVenv = false;
	const targets: Array<{ name: string; inputs: string[] }> = Object.entries(DEPENDENCY_INPUTS).map(([name, inputs]) => ({
		name,
		inputs,
	}));
	// A workspace package's node_modules resolves through the root install, so the root inputs gate it too.
	for (const dir of packageDirs) {
		targets.push({ name: `${dir}/node_modules`, inputs: [...DEPENDENCY_INPUTS.node_modules, `${dir}/package.json`] });
	}
	for (const { name, inputs } of targets) {
		let source: string;
		try {
			source = await realpath(join(worktree.root, name));
			if (!(await lstat(source)).isDirectory()) continue;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
		// An environment may link workspace packages beside it; protect that checkout too.
		const sourceRoot = dirname(source);
		if (sourceRoot === canonicalPath) continue;
		const matched = await Promise.all(
			inputs.map(async (inputName) => {
				const [parent, task] = await Promise.all([
					dependencyInput(join(worktree.root, inputName)),
					dependencyInput(join(worktree.path, inputName)),
				]);
				return parent === null ? task === null : task !== null && sameInput(parent, task);
			}),
		);
		if (!matched.every(Boolean)) continue;
		try {
			await gitAsync(worktree.path, ["check-ignore", "-q", "--", `${name}/`]);
		} catch (error) {
			const err = error as { status?: number; code?: unknown };
			if (err.status === 1 || err.code === 1) continue;
			throw error;
		}
		const destination = join(worktree.path, name);
		const pending = pendingFills.get(destination);
		if (pending !== undefined) await pending;
		else if (!existsSync(destination)) {
			if (!existsSync(dirname(destination))) continue;
			await fillDependencyDir(source, destination);
		}
		readOnlyRoots.add(worktree.root);
		readOnlyRoots.add(sourceRoot);
		readOnlyRoots.add(source);
		if (name === ".venv") sharedVenv = true;
	}
	return { readOnlyRoots: [...readOnlyRoots], sharedVenv };
}

/** Whether `worktree.path` currently holds a `.venv` shared from `worktree.root`. */
export function hasSharedWorktreeVenv(worktree: { root: string; path: string }): boolean {
	try {
		const dest = join(worktree.path, ".venv");
		if (!lstatSync(dest).isDirectory()) return false;
		const source = realpathSync(join(worktree.root, ".venv"));
		for (const entry of readdirSync(dest)) {
			const target = join(dest, entry);
			if (lstatSync(target).isSymbolicLink() && realpathSync(target).startsWith(`${source}${sep}`)) return true;
		}
		return false;
	} catch {
		return false;
	}
}
