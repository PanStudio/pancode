// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { join } from "node:path";
import { readUserLinkedFolders, recentProjectFolders as recentFolders } from "../pancode/http-shims.js";

export const RECENT_LAUNCHER_LIMIT = 5;

function hasControlChars(value: string): boolean {
	return [...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
}

function isWindowsFolderPath(value: string): boolean {
	return /^[A-Za-z]:[\\/]/u.test(value) || /^\\\\[^\\]+\\[^\\]+/u.test(value);
}

function splitPathSegments(folderPath: string): string[] {
	if (isWindowsFolderPath(folderPath)) {
		return folderPath
			.replace(/[\\/]+$/u, "")
			.split(/[\\/]/u)
			.filter((segment) => segment.length > 0);
	}
	return folderPath
		.replace(/\/+$/u, "")
		.split("/")
		.filter((segment) => segment.length > 0);
}

/**
 * Human-readable right-click menu label for a project folder: its basename, disambiguated with its parent folder name
 * when another entry in `allFolders` shares the same basename.
 */
export function formatFolderActionLabel(folderPath: string, allFolders: readonly string[]): string {
	const segments = splitPathSegments(folderPath);
	const name = segments.at(-1);
	if (!name) return folderPath;
	const lower = name.toLowerCase();
	const collides = allFolders.some((other) => {
		if (other === folderPath) return false;
		const otherName = splitPathSegments(other).at(-1);
		return otherName !== undefined && otherName.toLowerCase() === lower;
	});
	if (!collides) return name;
	const parent = segments.at(-2);
	return parent ? `${name} (${parent})` : folderPath;
}

/**
 * The operator's linked folders (`interface.linkedFolders`) from the user settings `env` names, for the Start-menu
 * jump list beside recent folders. Never throws.
 */
export function linkedLauncherFolders(env: NodeJS.ProcessEnv): string[] {
	const home = env.PANCODE_HOME?.trim();
	const configDir = env.PANCODE_CONFIG_DIR?.trim() || (home ? join(home, "config") : undefined);
	try {
		return readUserLinkedFolders(configDir).filter((folder) => !hasControlChars(folder));
	} catch {
		// A settings file the launcher cannot read leaves the jump list with recent folders only.
		return [];
	}
}

/** Recent project folders for the desktop launchers' menus, newest first, at most `RECENT_LAUNCHER_LIMIT` by default. */
export function recentProjectFolders(options: { stateDir?: string; limit?: number } = {}): Promise<string[]> {
	return recentFolders({ limit: RECENT_LAUNCHER_LIMIT, ...options });
}
