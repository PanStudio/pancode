// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";

export const sha256Hex = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
export const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

const OPEN_READ_FLAGS =
	process.platform === "win32"
		? constants.O_RDONLY
		: constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/**
 * Opens a launcher file without following links or blocking on a FIFO, verifies the open handle with `accept`,
 * and reads at most `maxBytes` bytes from that handle.
 */
export async function readBoundedFile(
	path: string,
	maxBytes: number,
	accept: (info: Stats) => boolean,
	reject: () => Error,
): Promise<Buffer> {
	let handle: FileHandle;
	try {
		handle = await open(path, OPEN_READ_FLAGS);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | null)?.code;
		if (code === "ELOOP" || code === "EISDIR" || code === "ENXIO") throw reject();
		throw error;
	}
	try {
		const info = await handle.stat();
		if (!info.isFile() || info.size > maxBytes || !accept(info)) throw reject();
		const buf = Buffer.allocUnsafe(maxBytes + 1);
		let offset = 0;
		while (offset <= maxBytes) {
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
