// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readlinkSync } from "node:fs";
import { dirname } from "node:path";
import { unreadLinkError } from "./unread-links.js";

/**
 * Names the link, `path` itself or a folder above it, whose target is away; null when no link hides `path`.
 * `existsSync` follows links, so a file kept on a disk that is not mounted would read as one nobody ever wrote.
 */
export function brokenLink(path: string): Error | null {
	if (existsSync(path)) return null;
	// The session names a link it left unread once, and a write there says itself why it fails.
	if (unreadLinkError(path) !== null) return null;
	try {
		const target = readlinkSync(path);
		return new Error(`${path} is a link to ${target}, which cannot be reached; put it back or remove the link`);
	} catch {
		// No link under this name, so a folder above it may be the one.
		const parent = dirname(path);
		return parent === path ? null : brokenLink(parent);
	}
}
