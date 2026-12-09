// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * What the FOLDERS view's menu changes on disk: a new project folder with a plain `git init`, a folder moved to the
 * freedesktop Trash, and the operator's linked folders. Nothing here deletes: a folder leaves only by a same-disk
 * rename into the Trash, which the desktop's own Trash can restore. No remote is ever named or written.
 */
import { lstat, mkdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { updateSettings } from "../core/config.js";
import { gitExecFileAsync } from "../core/internal-git-run.js";
import { makeDirectory } from "../core/make-directory.js";
import { resolvePancodeDirs, xdgBaseDir } from "../core/xdg.js";

const GIT_TIMEOUT_MS = 10_000;

/** True when `inner` is `outer` or inside it. */
export function isWithin(inner: string, outer: string): boolean {
	const rel = path.relative(outer, inner);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Why `name` cannot name a new folder, or null. One path segment, printable, not `.` or `..`. */
function projectNameIssue(name: string): string | null {
	if (name.length === 0) return "Type a folder name.";
	if (name === "." || name === ".." || /[/\\]/u.test(name)) return "Use one folder name, without slashes.";
	if (/\p{Cc}/u.test(name)) return "The name has a control character.";
	return null;
}

/** Make `parent/name` (refusing one that exists) and run a plain `git init` in it. */
export async function createProject(parent: string, name: string): Promise<string> {
	const issue = projectNameIssue(name);
	if (issue !== null) throw new Error(issue);
	const folder = path.join(parent, name);
	await mkdir(folder);
	await gitExecFileAsync(["init", "--quiet"], { cwd: folder, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
	return folder;
}

async function gitText(cwd: string, args: string[]): Promise<string | null> {
	try {
		const { stdout } = await gitExecFileAsync(["--no-optional-locks", ...args], {
			cwd,
			encoding: "utf8",
			timeout: GIT_TIMEOUT_MS,
		});
		return stdout;
	} catch {
		// Not a repository, or git cannot read it: no warning from this check.
		return null;
	}
}

/**
 * Work a delete of `folder` would put out of reach: uncommitted changes and commits no remote has, when `folder` is
 * a repository's root. Repositories nested deeper are not scanned.
 */
export async function unsavedGitWork(folder: string): Promise<string[]> {
	const top = (await gitText(folder, ["rev-parse", "--show-toplevel"]))?.trim();
	if (!top || path.resolve(top) !== path.resolve(folder)) return [];
	const warnings: string[] = [];
	const changed = (await gitText(folder, ["status", "--porcelain"]))?.split("\n").filter(Boolean).length ?? 0;
	if (changed > 0) warnings.push(`${changed} uncommitted ${changed === 1 ? "change" : "changes"}`);
	const remotes = (await gitText(folder, ["remote"]))?.trim() ?? "";
	const unpushed = (await gitText(folder, ["rev-list", "--count", "--branches", "--not", "--remotes"]))?.trim() ?? "0";
	const count = Number(unpushed) || 0;
	if (count > 0) {
		warnings.push(
			remotes.length > 0
				? `${count} ${count === 1 ? "commit" : "commits"} not pushed`
				: `${count} ${count === 1 ? "commit" : "commits"} and no remote`,
		);
	}
	return warnings;
}

function trashHome(): string {
	return path.join(xdgBaseDir(process.env.XDG_DATA_HOME, path.join(homedir(), ".local", "share")), "Trash");
}

/** Why `folder` may never go to the Trash from the rail, or null. */
export function trashRefusal(folder: string, roots: readonly string[]): string | null {
	if (roots.includes(folder)) return "A rail root is unlinked, never deleted.";
	const home = homedir();
	if (isWithin(home, folder)) return "The home folder cannot be deleted from the rail.";
	const dirs = resolvePancodeDirs();
	const kept = [trashHome(), dirs.config, dirs.data, dirs.state, dirs.cache];
	if (kept.some((dir) => isWithin(dir, folder))) return "This folder holds PanCode's own files or the Trash.";
	return null;
}

/** Local time as the Trash spec writes it: `YYYY-MM-DDThh:mm:ss`. */
function deletionDate(now: Date): string {
	const pad = (n: number): string => String(n).padStart(2, "0");
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

/**
 * Move `folder` into the freedesktop Trash (`$XDG_DATA_HOME/Trash`): reserve a name by creating its `.trashinfo`
 * exclusively, then rename. A folder on another disk than the Trash is refused, because the move would become a copy
 * and a delete. Returns the folder's path inside the Trash.
 */
export async function moveToTrash(folder: string): Promise<string> {
	const trash = trashHome();
	const files = path.join(trash, "files");
	const info = path.join(trash, "info");
	await makeDirectory(files, 0o700);
	await makeDirectory(info, 0o700);
	const [source, target] = await Promise.all([lstat(folder), stat(files)]);
	if (source.dev !== target.dev) {
		throw new Error(`${folder} is on another disk than the Trash (${trash}); PanCode only moves folders to the Trash.`);
	}
	const base = path.basename(folder);
	const encoded = path.resolve(folder).split("/").map(encodeURIComponent).join("/");
	const body = `[Trash Info]\nPath=${encoded}\nDeletionDate=${deletionDate(new Date())}\n`;
	for (let n = 1; n < 1000; n += 1) {
		const name = n === 1 ? base : `${base}.${n}`;
		const infoFile = path.join(info, `${name}.trashinfo`);
		try {
			// The spec reserves a Trash name by exclusive creation of its info file, which a rename-based writer cannot do.
			await writeFile(infoFile, body, { flag: "wx", mode: 0o600 });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
			throw error;
		}
		const destination = path.join(files, name);
		try {
			await lstat(destination);
			// A file left in `files/` without its info entry still owns the name.
			await unlink(infoFile);
			continue;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				await unlink(infoFile);
				throw error;
			}
		}
		try {
			await rename(folder, destination);
		} catch (error) {
			await unlink(infoFile);
			throw error;
		}
		return destination;
	}
	throw new Error(`The Trash already holds 999 entries named ${base}.`);
}

/** Add or remove a linked folder in the user settings, keeping the operator's order. */
export function editLinkedFolders(change: { add: string } | { remove: string }): void {
	updateSettings((settings) => {
		const current = settings.interface.linkedFolders;
		settings.interface.linkedFolders =
			"add" in change
				? current.includes(change.add)
					? current
					: [...current, change.add]
				: current.filter((folder) => folder !== change.remove);
	});
}
