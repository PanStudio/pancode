// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { createHash } from "node:crypto";
import { readBoundedFile } from "../pancode/http-shims.js";

export { readBoundedFile };

export const sha256Hex = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
export const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

/**
 * `readBoundedFile` for a file its writer replaces by a rename. A copy replaced between the open and the check has no
 * link left; that says nothing about the file now at the path, which is read once more.
 */
export async function readReplacedFile(...[path, maxBytes, accept, reject]: Parameters<typeof readBoundedFile>) {
	let replaced = false;
	const read = () =>
		readBoundedFile(
			path,
			maxBytes,
			(info) => {
				replaced = info.nlink === 0;
				return accept(info);
			},
			reject,
		);
	return read().catch((error) => {
		if (!replaced) throw error;
		return read();
	});
}
