// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import { existsSync, type Stats } from "node:fs";
import { type FileHandle, lstat, open, readlink, realpath, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { makeDirectory } from "../core/make-directory.js";
import { canonicalizeRawPath } from "../core/path-canonical.js";
import { retryRefused, writeFailure } from "../core/safe-resource-write.js";
import { type AuthoredFileIdentity, recordAuthoredPublish } from "../core/session-authored-files.js";

const fileMutationQueues = new Map<string, Promise<void>>();

/**
 * Where a mutation of filePath lands: the walk safety admission uses, so the
 * queue key and the published file are the path admission judged. Throws,
 * before anything is read or written, when that walk cannot finish.
 */
function physicalTarget(filePath: string): string {
	const target = canonicalizeRawPath(filePath, process.cwd());
	if (target === null) {
		if (process.platform === "win32") {
			throw new Error(
				`Refusing ${filePath}: it does not say which file it is; give its full path, from the drive letter on and without '..'`,
			);
		}
		throw new Error(`Refusing unresolvable target (a symbolic link loop or more than 40 links): ${filePath}`);
	}
	return target;
}

/** What Windows gives to a device, with any extension, and what it never puts in a name. */
const WINDOWS_DEVICE_NAME = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[\d¹²³])(?:\.|$)/iu;
const WINDOWS_FORBIDDEN = /[<>:"|?*]/u;

/**
 * Why Windows cannot hold a new file at target, or null. Node reaches past the name rules of Windows, so `nul` or
 * `aux.c` became a real file no other program opens or deletes, and git could add nothing in that folder.
 */
function windowsNameRefusal(target: string): string | null {
	if (process.platform !== "win32") return null;
	for (let entry = target; !existsSync(entry) && dirname(entry) !== entry; entry = dirname(entry)) {
		const name = basename(entry);
		if (WINDOWS_DEVICE_NAME.test(name)) return `Windows keeps the name ${name} for a device; use another name`;
		if (/[. ]$/u.test(name)) return `Windows allows no dot or space at the end of a name; use another name for '${name}'`;
		const character = WINDOWS_FORBIDDEN.exec(name)?.[0];
		if (character !== undefined) return `Windows allows no ${character} in a name; use another name for ${name}`;
	}
	return null;
}

/**
 * Serializes in-process mutations of one physical file. A caller that walked
 * filePath in the same synchronous step passes the result as physical, and the
 * key reuses it: nothing can run between that walk and this one. publish still
 * walks again, because the queue wait and the tool's own reads come between.
 */
export async function withFileMutationQueue<T>(filePath: string, fn: () => Promise<T>, physical?: string): Promise<T> {
	const key = physical ?? physicalTarget(filePath);
	const currentQueue = fileMutationQueues.get(key) ?? Promise.resolve();

	let releaseNext!: () => void;
	const nextQueue = new Promise<void>((resolveQueue) => {
		releaseNext = resolveQueue;
	});
	const chainedQueue = currentQueue.then(() => nextQueue);
	fileMutationQueues.set(key, chainedQueue);

	await currentQueue;
	try {
		return await fn();
	} finally {
		releaseNext();
		if (fileMutationQueues.get(key) === chainedQueue) {
			fileMutationQueues.delete(key);
		}
	}
}

export interface FileIdentity {
	bytes: number;
	mtimeMs: number;
}

export interface AtomicPublishResult {
	before: FileIdentity | null;
	after: FileIdentity;
	/** Publication succeeded, but directory durability could not be confirmed. */
	durabilityWarning?: string;
}

interface AtomicPublishOptions {
	/** Test seam. Must either perform the rename or throw before publishing. It gets both files by path. */
	rename?: (tempPath: string, targetPath: string) => Promise<void>;
	/** Test seam. Runs after the temporary file is written, before the rename. */
	beforeRename?: () => void | Promise<void>;
	/**
	 * Check against the physical target, returning the refusal or null.
	 * Admission and the extension hooks judged the path earlier; a link swapped
	 * in since then would move the write, so the target is judged again at the
	 * publish seam before any directory is created and once more after (F3).
	 * Tools build it with `publishTargetAdmission` (`tool-landing.ts`).
	 */
	admitTarget?: (targetPath: string) => string | null;
}

function assertAdmitted(target: string, admitTarget: AtomicPublishOptions["admitTarget"]): void {
	const reason = admitTarget?.(target) ?? null;
	if (reason !== null) throw new Error(reason);
}

async function resolvePublishTarget(
	filePath: string,
	admitTarget?: AtomicPublishOptions["admitTarget"],
): Promise<string> {
	// Every link on the way is already followed, so a link here was swapped in
	// after resolution and is refused as a non-file rather than followed.
	const absolute = physicalTarget(filePath);
	assertAdmitted(absolute, admitTarget);
	try {
		const info = await lstat(absolute);
		if (!info.isFile()) throw new Error(`Refusing non-file target (including directories): ${filePath}`);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		const refusal = windowsNameRefusal(absolute);
		if (refusal !== null) throw new Error(`Refusing ${filePath}: ${refusal}`);
	}
	await makeDirectory(dirname(absolute));
	const target = join(await realpath(dirname(absolute)), basename(absolute));
	assertAdmitted(target, admitTarget);
	return target;
}

interface Inode {
	dev: number;
	ino: number;
}

function sameInode(a: Inode, b: Inode): boolean {
	return a.dev === b.dev && a.ino === b.ino;
}

function directoryChanged(filePath: string): Error {
	return new Error(`Refusing to publish ${filePath}: its directory changed after it was checked`);
}

/**
 * The checked directory and how names in it are reached. The check judged a
 * path, and Node has no openat or renameat: were a directory on that path
 * replaced by a link afterwards, a step taken by path would follow the link.
 */
interface PublishDirectory {
	/** Its real path, which held no links when it was checked. */
	path: string;
	id: Inode;
	/** Prefix for names in it: `/proc/self/fd/<fd>` when pinned, otherwise `path`. */
	via: string;
	/** Open from the start when the directory is pinned, otherwise only for the fsync. */
	handle?: FileHandle;
}

/**
 * On Linux the directory is opened once and the descriptor is confirmed to be
 * the checked directory: its /proc link names the checked path and its inode
 * matches. Every later step then goes through `/proc/self/fd/<fd>/`, which
 * reaches that directory wherever its path leads by then. Without /proc, on
 * macOS and on Windows the steps use the path, and
 * `assertDirectoryUnchanged` rechecks it before the rename.
 */
async function openPublishDirectory(path: string, filePath: string): Promise<PublishDirectory> {
	const unpinned = { path, id: await stat(path), via: path };
	if (process.platform !== "linux") return unpinned;
	const handle = await open(path, "r");
	try {
		const via = `/proc/self/fd/${handle.fd}`;
		const opened = await readlink(via).catch(() => null);
		if (opened === path && sameInode(await handle.stat(), unpinned.id)) return { ...unpinned, via, handle };
		if (opened !== null) throw directoryChanged(filePath);
	} catch (error) {
		await handle.close();
		throw error;
	}
	await handle.close();
	return unpinned;
}

/**
 * Where the directory is not pinned: refuses unless its path still leads to
 * the checked directory and the temporary file is in it. This narrows the
 * window and does not close it. rename looks its two paths up separately, so
 * a link put in place after this check and before the second lookup is
 * followed.
 */
async function assertDirectoryUnchanged(
	directory: PublishDirectory,
	tempPath: string,
	temp: Inode,
	filePath: string,
): Promise<void> {
	const found = await lstat(tempPath).catch(() => null);
	if (
		found === null ||
		!sameInode(found, temp) ||
		(await realpath(directory.path)) !== directory.path ||
		!sameInode(await stat(directory.path), directory.id)
	)
		throw directoryChanged(filePath);
}

/** libuv's UV_FS_O_EXLOCK, which Node does not name: on Windows the open is refused while anyone has the file open. */
const OPEN_ALONE = 0x10000000;

/**
 * Windows only: whether the target differs from what `previous` saw. It throws while someone has the file open, since a
 * file that is unchanged but held may be saved a moment later. Opened alone, it shows what its last holder left.
 */
async function changedSince(previous: Stats | null, target: string): Promise<boolean> {
	const handle = await open(target, OPEN_ALONE).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	try {
		const now = await handle?.stat();
		return now?.size !== previous?.size || now?.mtimeMs !== previous?.mtimeMs;
	} finally {
		await handle?.close();
	}
}

/**
 * Atomically replaces the resolved target, preserving symlinks and existing mode bits.
 * Call inside withFileMutationQueue when a read/modify/write transaction is needed.
 * External writers are not locked; the last rename wins. Atomicity and durability
 * depend on the filesystem's rename/fsync guarantees, including on shared storage.
 * Ownership, timestamps, ACLs, and extended attributes are not copied.
 */
export async function publishFileAtomically(
	filePath: string,
	content: string | Uint8Array,
	options: AtomicPublishOptions = {},
): Promise<AtomicPublishResult> {
	let tempPath: string | undefined;
	let directory: PublishDirectory | undefined;
	try {
		const target = await resolvePublishTarget(filePath, options.admitTarget);
		directory = await openPublishDirectory(dirname(target), filePath);
		const targetVia = join(directory.via, basename(target));
		const previous = await stat(targetVia).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return null;
			throw error;
		});
		if (previous && !previous.isFile()) throw new Error(`Refusing directory or non-file target: ${filePath}`);
		const tempName = `.pancode-publish-${randomUUID()}.tmp`;
		const temp = join(directory.via, tempName);
		const handle = await open(temp, "wx", previous ? previous.mode & 0o7777 : 0o666);
		tempPath = temp;
		let after: FileIdentity;
		let published: AuthoredFileIdentity;
		try {
			await handle.writeFile(content);
			if (previous) await handle.chmod(previous.mode & 0o7777);
			await handle.sync();
			const info = await handle.stat();
			after = { bytes: info.size, mtimeMs: info.mtimeMs };
			published = info;
		} finally {
			await handle.close();
		}
		await options.beforeRename?.();
		const checked = directory;
		const source = tempPath;
		let refusal: unknown;
		const changed = await retryRefused(async () => {
			// The holder may have been an editor saving the file. Its text stays, and the edit fails.
			if (refusal && (await changedSince(previous, targetVia))) return true;
			// Before every try: a refused one leaves up to two seconds to put a link in the directory's place.
			if (!checked.handle) await assertDirectoryUnchanged(checked, source, published, filePath);
			const publish = options.rename?.(join(checked.path, tempName), target) ?? rename(source, targetVia);
			await publish.catch((error: unknown) => {
				refusal ??= error;
				throw error;
			});
			return false;
		});
		if (changed) throw refusal;
		tempPath = undefined;
		recordAuthoredPublish(target, previous, published);
		const result: AtomicPublishResult = {
			before: previous ? { bytes: previous.size, mtimeMs: previous.mtimeMs } : null,
			after,
		};
		// Rename is the commit point. A later durability failure cannot honestly
		// be described as an unpublished write or safely rolled back over other writers.
		// Windows has no directory fsync (opening one to flush fails with EPERM every time), so
		// the attempt there only puts a warning on every write.
		if (process.platform !== "win32")
			try {
				directory.handle ??= await open(directory.path, "r");
				await directory.handle.sync();
			} catch (error) {
				result.durabilityWarning = `Published, but directory fsync was unavailable or failed: ${String(error)}`;
			}
		return result;
	} catch (cause) {
		const error = writeFailure(cause, filePath);
		let cleanup = "";
		if (tempPath) {
			try {
				await unlink(tempPath);
			} catch (cleanupError) {
				if ((cleanupError as NodeJS.ErrnoException).code !== "ENOENT") {
					cleanup = ` Temporary file cleanup failed at ${tempPath}: ${String(cleanupError)}`;
				}
			}
		}
		// A failed step names the file by the path the user gave, never by the descriptor.
		const detail = `${error instanceof Error ? error.message : String(error)}.${cleanup}`;
		throw new PublishError(directory ? detail.replaceAll(directory.via, directory.path) : detail, error);
	} finally {
		// The outcome is already decided, and a failed close does not change it.
		await directory?.handle?.close().catch(() => undefined);
	}
}

/**
 * A publish that left the target as it was. `detail` is the cause alone, so a tool that leads its own error with
 * "Nothing was published" states it once.
 */
export class PublishError extends Error {
	readonly detail: string;
	constructor(detail: string, cause: unknown) {
		super(`Nothing was published: ${detail}`, { cause });
		this.name = "PublishError";
		this.detail = detail;
	}
}
