// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { constants } from "node:fs";
import { open } from "node:fs/promises";

const LOG_OPEN_FLAGS =
	process.platform === "win32"
		? constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND
		: constants.O_WRONLY |
			constants.O_CREAT |
			constants.O_APPEND |
			(constants.O_NOFOLLOW ?? 0) |
			(constants.O_NONBLOCK ?? 0);

/** A private, append-only lifecycle log. Request bodies and auth URLs never enter it. */
export async function lifecycleLog(path: string | undefined) {
	let file: Awaited<ReturnType<typeof open>> | undefined;
	if (path) {
		try {
			file = await open(path, LOG_OPEN_FLAGS, 0o600);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | null)?.code;
			if (code === "ENXIO" || code === "ELOOP" || code === "EISDIR")
				throw new Error("--log-file must be a regular file owned by the current user with a single link.");
			throw error;
		}
	}
	if (file) {
		const stat = await file.stat();
		if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) {
			await file.close();
			throw new Error("--log-file must be a regular file owned by the current user with a single link.");
		}
		await file.chmod(0o600);
	}
	let pending = Promise.resolve();
	return {
		write(message: string) {
			pending = pending.then(async () => {
				await file?.appendFile(`${new Date().toISOString()} [pancode:gui] ${message}\n`);
			});
			return pending;
		},
		async close() {
			try {
				await pending;
			} finally {
				await file?.close();
			}
		},
	};
}
