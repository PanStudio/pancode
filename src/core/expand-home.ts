// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { homedir } from "node:os";
import path from "node:path";

/**
 * Expand a leading `~` or `~/` (and `~\` on Windows) against `home`.
 * Leaves `~user` forms untouched so callers that refuse foreign home syntax can reject them explicitly.
 */
export function expandHome(value: string, home: string = homedir()): string {
	if (value === "~") return home;
	if (value.startsWith("~/")) return path.join(home, value.slice(2));
	if (process.platform === "win32" && value.startsWith("~\\")) return path.join(home, value.slice(2));
	return value;
}

/**
 * Expand a leading `~` or `~/` (and `~\` on Windows) against `home` without normalizing the suffix.
 * Preserves `..` segments for callers that walk symlinks physically and keeps trailing slashes intact.
 */
export function expandHomeLiteral(value: string, home: string = homedir()): string {
	if (value === "~") return home;
	if (value.startsWith("~/")) return `${home}${value.slice(1)}`;
	if (process.platform === "win32" && value.startsWith("~\\")) return `${home}${value.slice(1)}`;
	return value;
}
