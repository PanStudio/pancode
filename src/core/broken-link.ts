// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readlinkSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Names the link, `path` itself or a folder above it, whose target is away; null when no link hides `path`.
 * `existsSync` follows links, so a file kept on a disk that is not mounted would read as one nobody ever wrote.
 */
export function brokenLink(path: string): Error | null {
	if (existsSync(path)) return null;
	try {
		const target = readlinkSync(path);
		return new Error(`${path} is a link to ${target}, which cannot be reached; put it back or remove the link`);
	} catch {
		// No link under this name, so a folder above it may be the one.
		const parent = dirname(path);
		return parent === path ? null : brokenLink(parent);
	}
}
