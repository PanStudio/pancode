// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * What the FOLDERS view's menu changes on disk: a new project folder with a plain `git init`, a folder moved to the
 * freedesktop Trash, and the operator's linked folders. Nothing here deletes: a folder leaves only by a same-disk
 * rename into the Trash, which the desktop's own Trash can restore. No remote is ever named or written.
 */
import { existsSync, realpathSync } from "node:fs";
import { lstat, mkdir, readFile, realpath, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { updateSettings } from "../core/config.js";
import { gitExecFileAsync } from "../core/internal-git-run.js";
import { makeDirectory } from "../core/make-directory.js";
import { resolvePackageRoot } from "../core/package-root.js";
import { resolvePancodeDirs, xdgBaseDir } from "../core/xdg.js";

const GIT_TIMEOUT_MS = 10_000;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** True when `inner` is `outer` or inside it; a sibling named `..build` is not inside. */
export function isWithin(inner: string, outer: string): boolean {
	const rel = path.relative(outer, inner);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** Why `name` cannot name a new folder, or null. One printable path segment, not `.`, `..` or blank. */
function projectNameIssue(name: string): string | null {
	if (name.trim().length === 0) return "Type a folder name.";
	if (name === "." || name === ".." || /[/\\]/u.test(name)) return "Use one folder name, without slashes.";
	// Control and invisible format characters (bidi overrides, zero-width) would make the name read as another.
	if (/[\p{Cc}\p{Cf}]/u.test(name)) return "The name has a control or invisible character.";
	return null;
}

/** Make `parent/name` (refusing one that exists) and run a plain `git init` in it; a failed init removes the folder. */
export async function createProject(parent: string, name: string): Promise<string> {
	const issue = projectNameIssue(name);
	if (issue !== null) throw new Error(issue);
	const folder = path.join(parent, name);
	await mkdir(folder);
	try {
		await gitExecFileAsync(["init", "--quiet"], { cwd: folder, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
	} catch (error) {
		await rmdir(folder).catch(() => {
			// A partial `.git` stays for the operator to inspect; rmdir never removes content.
		});
		throw new Error(`git init failed: ${errorText(error)}`);
	}
	return folder;
}

async function gitText(cwd: string, args: string[]): Promise<string> {
	const { stdout } = await gitExecFileAsync(["--no-optional-locks", ...args], {
		cwd,
		encoding: "utf8",
		timeout: GIT_TIMEOUT_MS,
	});
	return stdout;
}

/**
 * Work a delete of `folder` (a real path) would put out of reach: uncommitted changes and commits no remote has,
 * when `folder` holds a repository. A check git cannot answer (a timeout, a `safe.directory` refusal, no git) says
 * so rather than reading as clean. Repositories nested deeper are not scanned.
 */
async function unsavedGitWork(folder: string): Promise<string[]> {
	if (!existsSync(path.join(folder, ".git"))) return [];
	try {
		const top = (await gitText(folder, ["rev-parse", "--show-toplevel"])).trim();
		if (realpathSync(top) !== folder) return [];
		const warnings: string[] = [];
		const changed = (await gitText(folder, ["status", "--porcelain"])).split("\n").filter(Boolean).length;
		if (changed > 0) warnings.push(`${changed} uncommitted ${changed === 1 ? "change" : "changes"}`);
		const remotes = (await gitText(folder, ["remote"])).trim();
		const count = Number((await gitText(folder, ["rev-list", "--count", "--branches", "--not", "--remotes"])).trim());
		if (count > 0) {
			const commits = `${count} ${count === 1 ? "commit" : "commits"}`;
			warnings.push(remotes.length > 0 ? `${commits} not pushed` : `${commits} and no remote`);
		}
		return warnings;
	} catch (error) {
		return [`a git state PanCode could not check (${errorText(error).split("\n")[0]})`];
	}
}

function trashHome(): string {
	return path.join(xdgBaseDir(process.env.XDG_DATA_HOME, path.join(homedir(), ".local", "share")), "Trash");
}

function realOrSelf(folder: string): string {
	try {
		return realpathSync(folder);
	} catch {
		// Not there (yet): compare by the spelling given.
		return folder;
	}
}

/** PanCode's own directories, the running install and the Trash, by real path. */
function keptDirs(): string[] {
	const dirs = resolvePancodeDirs();
	const data = xdgBaseDir(process.env.XDG_DATA_HOME, path.join(homedir(), ".local", "share"));
	const install = process.env.PANCODE_INSTALL_DIR?.trim();
	return [
		trashHome(),
		dirs.config,
		dirs.data,
		dirs.state,
		dirs.cache,
		path.join(data, "pancode-install"),
		path.join(homedir(), ".local", "bin"),
		...(install ? [install] : []),
		resolvePackageRoot(),
		path.dirname(process.execPath),
	].map(realOrSelf);
}

/** Mount points from `/proc/self/mountinfo` (octal escapes decoded), or none where it cannot be read. */
async function mountPoints(): Promise<string[]> {
	try {
		const text = await readFile("/proc/self/mountinfo", "utf8");
		return text
			.split("\n")
			.map((line) => line.split(" ")[4] ?? "")
			.filter(Boolean)
			.map((field) =>
				field.replace(/\\([0-7]{3})/gu, (_m, octal: string) => String.fromCharCode(Number.parseInt(octal, 8))),
			);
	} catch {
		// No procfs: the device check before the move still refuses a folder that is itself another disk.
		return [];
	}
}

/** Delete moves to the freedesktop Trash, which only Linux desktops (WSL included) read. */
export const TRASH_SUPPORTED = process.platform === "linux";

/**
 * Why the folder at real path `real` may never go to the Trash from the rail, or null: it is or holds a rail root,
 * the home folder, the current working directory, PanCode's own files or install, the Trash, or another disk mounted
 * inside it.
 */
async function trashRefusal(real: string, roots: readonly string[]): Promise<string | null> {
	if (roots.map(realOrSelf).some((root) => isWithin(root, real))) return "A rail root is unlinked, never deleted.";
	if (isWithin(realOrSelf(homedir()), real)) return "The home folder cannot be deleted from the rail.";
	if (isWithin(realOrSelf(process.cwd()), real)) return "This PanCode is running in that folder.";
	if (keptDirs().some((dir) => isWithin(dir, real))) return "This folder holds PanCode's own files or the Trash.";
	if ((await mountPoints()).some((mount) => isWithin(mount, real))) return "Another disk is mounted inside this folder.";
	return null;
}

export type TrashPlan = { ok: true; real: string; warnings: string[] } | { ok: false; reason: string };

/**
 * Everything a delete checks, on the folder's real path: the entry is not itself a link, no rule refuses it, no
 * work is live there (`liveIn`), and what unsaved git work it holds. Run it before the confirmation and again
 * right before the move; a path that resolves elsewhere the second time is refused.
 */
export async function planTrash(
	folder: string,
	roots: readonly string[],
	liveIn: (real: string) => string | null,
): Promise<TrashPlan> {
	let real: string;
	try {
		if ((await lstat(folder)).isSymbolicLink()) {
			return { ok: false, reason: `${folder} is a link; remove the link itself outside PanCode.` };
		}
		real = await realpath(folder);
	} catch (error) {
		return { ok: false, reason: `${folder} cannot be read: ${errorText(error)}` };
	}
	const reason = (await trashRefusal(real, roots)) ?? liveIn(real);
	if (reason !== null) return { ok: false, reason };
	return { ok: true, real, warnings: await unsavedGitWork(real) };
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
