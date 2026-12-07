// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type Stats } from "node:fs";
import { type FileHandle, lstat, open } from "node:fs/promises";

const OPEN_READ_FLAGS =
	process.platform === "win32"
		? constants.O_RDONLY
		: constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function isNonRegularOpenError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | null)?.code;
	return code === "ELOOP" || code === "EISDIR" || code === "ENXIO" || code === "EOPNOTSUPP";
}

/**
 * Opens a file without following links or blocking on a FIFO, verifies the open handle is a regular file satisfying
 * `accept`, and reads at most `maxBytes` bytes from that handle.
 */
export async function readBoundedFile(
	path: string,
	maxBytes: number,
	accept: (info: Stats) => boolean,
	reject: () => Error,
): Promise<Buffer> {
	if (process.platform === "win32") {
		const before = await lstat(path);
		if (before.isSymbolicLink() || !before.isFile()) throw reject();
	}
	let handle: FileHandle;
	try {
		handle = await open(path, OPEN_READ_FLAGS);
	} catch (error) {
		if (isNonRegularOpenError(error)) throw reject();
		throw error;
	}
	try {
		const info = await handle.stat();
		if (!info.isFile() || info.size > maxBytes || !accept(info)) throw reject();
		let buf = Buffer.allocUnsafe(Math.min(Math.max(info.size, 0), maxBytes) + 1);
		let offset = 0;
		while (offset <= maxBytes) {
			if (offset === buf.length) {
				if (offset > maxBytes) break;
				buf = Buffer.concat([buf], maxBytes + 1);
			}
			const { bytesRead } = await handle.read(buf, offset, buf.length - offset, offset);
			if (bytesRead === 0) break;
			offset += bytesRead;
		}
		if (offset > maxBytes) throw reject();
		return buf.subarray(0, offset);
	} finally {
		await handle.close();
	}
}

/**
 * Synchronous companion to `readBoundedFile`: opens a file without following links or blocking on a FIFO, verifies
 * the opened descriptor is a regular file satisfying `accept`, and reads at most `maxBytes` bytes.
 */
export function readBoundedFileSync(
	path: string,
	maxBytes: number,
	accept: (info: Stats) => boolean,
	reject: () => Error,
): Buffer {
	if (process.platform === "win32") {
		const before = lstatSync(path);
		if (before.isSymbolicLink() || !before.isFile()) throw reject();
	}
	let fd: number;
	try {
		fd = openSync(path, OPEN_READ_FLAGS);
	} catch (error) {
		if (isNonRegularOpenError(error)) throw reject();
		throw error;
	}
	try {
		const info = fstatSync(fd);
		if (!info.isFile() || info.size > maxBytes || !accept(info)) throw reject();
		let buf = Buffer.allocUnsafe(Math.min(Math.max(info.size, 0), maxBytes) + 1);
		let offset = 0;
		while (offset <= maxBytes) {
			if (offset === buf.length) {
				if (offset > maxBytes) break;
				buf = Buffer.concat([buf], maxBytes + 1);
			}
			const bytesRead = readSync(fd, buf, offset, buf.length - offset, offset);
			if (bytesRead === 0) break;
			offset += bytesRead;
		}
		if (offset > maxBytes) throw reject();
		return buf.subarray(0, offset);
	} finally {
		closeSync(fd);
	}
}
