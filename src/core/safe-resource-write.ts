// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	existsSync,
	fsyncSync,
	openSync,
	renameSync,
	rmSync,
	statSync,
	writeSync,
} from "node:fs";
import { chmod, copyFile, open, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { makeDirectory, makeDirectorySync } from "./make-directory.js";

interface SafeResourceBackupOptions {
	path?: string;
	suffix?: string;
}

interface SafeResourceWriteRenameContext {
	targetPath: string;
	tempPath: string;
	bytes: number;
	backupPath?: string;
}

interface SafeResourceWriteOptions {
	backup?: boolean | SafeResourceBackupOptions;
	/** Flush the temp file and parent directory before returning. Default true; set false for process-lifetime state, leases, holds and caches. */
	durable?: boolean;
	encoding?: BufferEncoding;
	mode?: number;
	beforeRename?: (context: SafeResourceWriteRenameContext) => void;
}

export interface SafeResourceWriteResult {
	path: string;
	tempPath: string;
	bytes: number;
	backupPath?: string;
}

let resourceWriteSequence = 0;

export function safeResourceBackupPath(targetPath: string, suffix = ".bak"): string {
	return `${targetPath}${suffix}`;
}

/**
 * Flush a directory entry so a completed rename survives a crash.
 *
 * Best effort by design: directory fsync is not supported on every filesystem
 * or platform, and a rejection there is not a failed write. The temp-file
 * fsync plus rename still preserves the property that matters, which is that
 * no reader ever sees a torn file. Swallowing the error is what keeps an
 * unsupported filesystem from failing a write that in fact landed.
 */
export function fsyncDirectory(dir: string): void {
	let fd: number | null = null;
	try {
		fd = openSync(dir, "r");
		fsyncSync(fd);
	} catch {
		// Unsupported here, and not evidence the write failed. See above.
	} finally {
		if (fd !== null) closeSync(fd);
	}
}

function fsyncFile(filePath: string): void {
	// Windows FlushFileBuffers requires a handle opened with write access.
	const fd = openSync(filePath, process.platform === "win32" ? "r+" : "r");
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function tempPathFor(targetPath: string): string {
	const dir = path.dirname(targetPath);
	const base = path.basename(targetPath);
	const suffix = `${process.pid}-${Date.now()}-${++resourceWriteSequence}-${randomBytes(6).toString("hex")}`;
	return path.join(dir, `.${base}.tmp-${suffix}`);
}

function writeMode(targetPath: string, mode: number | undefined): number {
	if (mode !== undefined) return mode;
	try {
		return statSync(targetPath).mode & 0o777;
	} catch {
		return 0o666;
	}
}

function bufferFrom(contents: string | Uint8Array, encoding: BufferEncoding | undefined): Buffer {
	if (typeof contents === "string") return Buffer.from(contents, encoding ?? "utf8");
	return Buffer.from(contents);
}

function writeAll(fd: number, buffer: Buffer): void {
	let offset = 0;
	while (offset < buffer.byteLength) {
		offset += writeSync(fd, buffer, offset, buffer.byteLength - offset);
	}
}

function backupOptions(backup: boolean | SafeResourceBackupOptions | undefined): SafeResourceBackupOptions | null {
	if (backup === true) return {};
	if (!backup) return null;
	return backup;
}

const REFUSED_WAIT_MS = 2_000;
const REFUSED_RETRY_MS = 5;

/**
 * Windows refuses to replace a file while anyone has it open, and to open one that is just being removed. Both pass
 * within milliseconds, on a loaded machine within about a second. The function returned takes each error of one call:
 * it returns when another try may pass, and throws the first refusal once the time is up.
 */
function refusals(): (error: unknown) => void {
	let first: { error: unknown; at: number } | undefined;
	return (error) => {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw error;
		first ??= { error, at: performance.now() };
		if (performance.now() - first.at > REFUSED_WAIT_MS) throw first.error;
	};
}

/**
 * Repeat one file call while Windows refuses it because another process has the file open. The thread blocks between two
 * tries, so an asynchronous read of the file in this process never ends meanwhile: that needs `retryRefused`.
 */
export function retryRefusedSync<T>(attempt: () => T): T {
	const refused = refusals();
	for (;;) {
		try {
			return attempt();
		} catch (error) {
			refused(error);
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, REFUSED_RETRY_MS);
		}
	}
}

/** `retryRefusedSync` for a caller that can yield. */
export async function retryRefused<T>(attempt: () => T | Promise<T>): Promise<T> {
	const refused = refusals();
	for (;;) {
		try {
			return await attempt();
		} catch (error) {
			refused(error);
			await sleep(REFUSED_RETRY_MS);
		}
	}
}

/**
 * A failed write in words about the file that was asked for: Node names the temporary file beside it, which nobody made.
 * The error's code stays on the new error; any other failure comes back as it was.
 */
export function writeFailure(error: unknown, targetPath: string): unknown {
	const { code, syscall, path: at } = (error ?? {}) as NodeJS.ErrnoException;
	let why: string;
	if (code === "ENOSPC") why = "the disk is full";
	else if (code === "EROFS") why = "its file system is read-only";
	else if ((code === "EACCES" || code === "EPERM") && (syscall === "open" || syscall === "mkdir"))
		why = `the folder ${path.dirname(syscall === "mkdir" && at ? at : targetPath)} does not allow writing`;
	else return error;
	return Object.assign(new Error(`${targetPath} cannot be written: ${why} (${code})`, { cause: error }), { code });
}

export function safeResourceWrite(
	targetPath: string,
	contents: string | Uint8Array,
	options: SafeResourceWriteOptions = {},
): SafeResourceWriteResult {
	const dir = path.dirname(targetPath);
	const durable = options.durable ?? true;
	const tempPath = tempPathFor(targetPath);
	const buffer = bufferFrom(contents, options.encoding);
	let tempExists = false;
	let backupPath: string | undefined;

	try {
		makeDirectorySync(dir);
		const fd = openSync(tempPath, "wx", writeMode(targetPath, options.mode));
		tempExists = true;
		try {
			writeAll(fd, buffer);
			if (durable) fsyncSync(fd);
		} finally {
			closeSync(fd);
		}

		const backup = backupOptions(options.backup);
		if (backup && existsSync(targetPath)) {
			backupPath = backup.path ?? safeResourceBackupPath(targetPath, backup.suffix ?? ".bak");
			makeDirectorySync(path.dirname(backupPath));
			copyFileSync(targetPath, backupPath);
			// A backup of a file being tightened must not keep the old, wider
			// mode: the settings.yaml backups carry the same auth headers.
			if (options.mode !== undefined) chmodSync(backupPath, statSync(targetPath).mode & 0o777 & options.mode);
			if (durable) {
				fsyncFile(backupPath);
				fsyncDirectory(path.dirname(backupPath));
			}
		}

		options.beforeRename?.({
			targetPath,
			tempPath,
			bytes: buffer.byteLength,
			...(backupPath ? { backupPath } : {}),
		});
		retryRefusedSync(() => renameSync(tempPath, targetPath));
		tempExists = false;
		if (durable) fsyncDirectory(dir);
		return {
			path: targetPath,
			tempPath,
			bytes: buffer.byteLength,
			...(backupPath ? { backupPath } : {}),
		};
	} catch (error) {
		const err = writeFailure(error, targetPath);
		if (tempExists) {
			try {
				rmSync(tempPath, { force: true });
			} catch (cleanupErr) {
				const primary = err instanceof Error ? err.message : String(err);
				const detail = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
				throw new Error(`${primary} (temporary file cleanup failed: ${detail})`, {
					cause: new AggregateError([err, cleanupErr], "Write and temporary file cleanup failed"),
				});
			}
		}
		throw err;
	}
}

interface SafeResourceWriteAsyncOptions extends SafeResourceWriteOptions {
	/** A short commit section may check a snapshot and rename under its lock (#428). A rename Windows refused runs it again. */
	withRename?: (commit: () => void) => void | Promise<void>;
}

async function fsyncDirectoryAsync(dir: string): Promise<void> {
	let fd: Awaited<ReturnType<typeof open>> | undefined;
	try {
		fd = await open(dir, "r");
		await fd.sync();
	} catch {
		// Directory fsync is best effort on unsupported filesystems, as above (#428).
	} finally {
		await fd?.close();
	}
}

/** Make each directory `makeDirectory` made durable as a new entry in its parent. */
export async function fsyncMadeDirectories(made: readonly string[]): Promise<void> {
	await Promise.all(made.map((directory) => fsyncDirectoryAsync(path.dirname(directory))));
}

/** Preserve the synchronous writer's durability while fsync runs in libuv (#428). */
export async function safeResourceWriteAsync(
	targetPath: string,
	contents: string | Uint8Array,
	options: SafeResourceWriteAsyncOptions = {},
): Promise<SafeResourceWriteResult> {
	const dir = path.dirname(targetPath);
	const durable = options.durable ?? true;
	const buffer = bufferFrom(contents, options.encoding);
	const tempPath = tempPathFor(targetPath);
	let mode = options.mode;
	if (mode === undefined) {
		try {
			mode = (await stat(targetPath)).mode & 0o777;
		} catch {
			// A missing or unreadable target uses the sync writer's default (#428).
			mode = 0o666;
		}
	}
	let tempExists = false;
	let backupPath: string | undefined;
	try {
		await makeDirectory(dir);
		const fd = await open(tempPath, "wx", mode);
		tempExists = true;
		try {
			await fd.writeFile(buffer);
			if (durable) await fd.sync();
		} finally {
			await fd.close();
		}
		const backup = backupOptions(options.backup);
		let targetStat: Stats | undefined;
		if (backup) {
			try {
				targetStat = await stat(targetPath);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
		if (backup && targetStat) {
			backupPath = backup.path ?? safeResourceBackupPath(targetPath, backup.suffix ?? ".bak");
			await makeDirectory(path.dirname(backupPath));
			await copyFile(targetPath, backupPath);
			if (options.mode !== undefined) await chmod(backupPath, targetStat.mode & 0o777 & options.mode);
			if (durable) {
				const backupFd = await open(backupPath, process.platform === "win32" ? "r+" : "r");
				try {
					await backupFd.sync();
				} finally {
					await backupFd.close();
				}
				await fsyncDirectoryAsync(path.dirname(backupPath));
			}
		}
		options.beforeRename?.({ targetPath, tempPath, bytes: buffer.byteLength, ...(backupPath ? { backupPath } : {}) });
		const { withRename } = options;
		if (withRename) {
			// Only rename stays synchronous: a sync planner cannot wait on a lock
			// whose holder needs this thread to resume an awaited fsync (#428).
			await retryRefused(() =>
				withRename(() => {
					renameSync(tempPath, targetPath);
					tempExists = false;
				}),
			);
			if (tempExists) throw new Error("safeResourceWriteAsync: commit did not rename the prepared file");
		} else {
			await retryRefused(() => rename(tempPath, targetPath));
			tempExists = false;
		}
		if (durable) await fsyncDirectoryAsync(dir);
		return { path: targetPath, tempPath, bytes: buffer.byteLength, ...(backupPath ? { backupPath } : {}) };
	} catch (cause) {
		const error = writeFailure(cause, targetPath);
		if (tempExists) {
			try {
				await rm(tempPath, { force: true });
			} catch (cleanupErr) {
				const primary = error instanceof Error ? error.message : String(error);
				const detail = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
				throw new Error(`${primary} (temporary file cleanup failed: ${detail})`, {
					cause: new AggregateError([error, cleanupErr], "Write and temporary file cleanup failed"),
				});
			}
		}
		throw error;
	}
}
