// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { readUserLinkedFolders, resolvePancodeDirs } from "../pancode/http-shims.js";
import { missing, readBoundedFile, sha256Hex } from "./fs-util.js";

export const RECENT_LAUNCHER_LIMIT = 5;

function hasControlChars(value: string): boolean {
	return [...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
}

function isWindowsFolderPath(value: string): boolean {
	return /^[A-Za-z]:[\\/]/u.test(value) || /^\\\\[^\\]+\\[^\\]+/u.test(value);
}

function isAbsoluteFolderPath(value: string): boolean {
	return isAbsolute(value) || isWindowsFolderPath(value);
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

async function readBoundedJson(path: string, maxBytes: number): Promise<unknown> {
	try {
		const raw = await readBoundedFile(
			path,
			maxBytes,
			() => true,
			() => new Error("Recent workspace file is not a small regular file."),
		);
		return JSON.parse(raw.toString("utf8")) as unknown;
	} catch {
		return null;
	}
}

async function readGuiWorkspaces(stateDir: string): Promise<Array<{ path: string; openedAt: string }>> {
	const parsed = await readBoundedJson(join(stateDir, "gui", "workspaces.json"), 262_144);
	if (!Array.isArray(parsed)) return [];
	const rows: Array<{ path: string; openedAt: string }> = [];
	for (const entry of parsed) {
		if (entry === null || typeof entry !== "object") continue;
		const record = entry as { path?: unknown; openedAt?: unknown };
		if (typeof record.path !== "string" || !record.path || hasControlChars(record.path)) continue;
		if (!isAbsoluteFolderPath(record.path)) continue;
		rows.push({ path: record.path, openedAt: typeof record.openedAt === "string" ? record.openedAt : "" });
	}
	return rows;
}

async function readSessionWorkspaces(stateDir: string): Promise<Array<{ path: string; openedAt: string }>> {
	const root = join(stateDir, "sessions");
	let buckets: import("node:fs").Dirent[];
	try {
		buckets = await readdir(root, { withFileTypes: true });
	} catch (error) {
		if (missing(error)) return [];
		return [];
	}
	const rows: Array<{ path: string; openedAt: string }> = [];
	for (const bucket of buckets) {
		if (!bucket.isDirectory() || !/^[a-f0-9]{16}$/.test(bucket.name)) continue;
		const bucketDir = join(root, bucket.name);
		let sessions: import("node:fs").Dirent[];
		try {
			sessions = await readdir(bucketDir, { withFileTypes: true });
		} catch {
			continue;
		}
		const metas: Array<{ path: string; mtimeMs: number }> = [];
		for (const session of sessions) {
			if (!session.isDirectory()) continue;
			const metaPath = join(bucketDir, session.name, "meta.json");
			try {
				const info = await stat(metaPath);
				if (info.isFile()) metas.push({ path: metaPath, mtimeMs: info.mtimeMs });
			} catch {
				/* Ignore missing or unreadable meta.json. */
			}
		}
		metas.sort((a, b) => b.mtimeMs - a.mtimeMs);
		for (const newest of metas) {
			const meta = (await readBoundedJson(newest.path, 65_536)) as {
				cwd?: unknown;
				endedAt?: unknown;
				createdAt?: unknown;
			} | null;
			if (
				meta === null ||
				typeof meta.cwd !== "string" ||
				!meta.cwd ||
				hasControlChars(meta.cwd) ||
				!isAbsoluteFolderPath(meta.cwd)
			)
				continue;
			if (sha256Hex(resolve(meta.cwd)).slice(0, 16) !== bucket.name) continue;
			const at =
				typeof meta.endedAt === "string"
					? meta.endedAt
					: typeof meta.createdAt === "string"
						? meta.createdAt
						: new Date(newest.mtimeMs).toISOString();
			rows.push({ path: meta.cwd, openedAt: at });
			break;
		}
	}
	return rows;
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

/**
 * Recent project folders from PanCode's GUI recents and session ledger, newest first, filtered to existing directories
 * whose resolved paths contain no control characters. Never throws on missing or corrupt state files.
 */
export async function recentProjectFolders(options: { stateDir?: string; limit?: number } = {}): Promise<string[]> {
	const stateDir = options.stateDir ?? resolvePancodeDirs().state;
	const limit = Math.max(0, options.limit ?? RECENT_LAUNCHER_LIMIT);
	if (limit === 0) return [];
	const combined = [...(await readGuiWorkspaces(stateDir)), ...(await readSessionWorkspaces(stateDir))];
	const merged = new Map<string, string>();
	for (const row of combined) {
		let key: string;
		try {
			const canonical = await realpath(row.path);
			if (!canonical || hasControlChars(canonical) || !isAbsoluteFolderPath(canonical)) continue;
			if (!(await stat(canonical)).isDirectory()) continue;
			key = canonical;
		} catch {
			continue;
		}
		const prev = merged.get(key);
		if (prev === undefined || row.openedAt > prev) merged.set(key, row.openedAt);
	}
	return [...merged.entries()]
		.sort((a, b) => (a[1] === b[1] ? 0 : b[1].localeCompare(a[1])))
		.slice(0, limit)
		.map(([path]) => path);
}
