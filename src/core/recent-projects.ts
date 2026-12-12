// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Project folders PanCode has worked in, newest first, from GUI recents and the session ledger.
 * Desktop launchers list them as recent folders; a new window's first tab opens the newest non-home/system one when
 * `interface.launchTarget` is `last-project`. Never throws on missing or corrupt state files.
 */

import { createHash } from "node:crypto";
import { readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { readBoundedFile } from "./bounded-file.js";
import { workspaceConcern } from "./workspace-concern.js";
import { resolvePancodeDirs } from "./xdg.js";

interface FolderRow {
	path: string;
	openedAt: string;
}

const hasControlChars = (value: string) => [...value].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
const isAbsFolder = (value: string) =>
	isAbsolute(value) || /^[A-Za-z]:[\\/]/u.test(value) || /^\\\\[^\\]+\\[^\\]+/u.test(value);
const compareIsoDesc = (a: string, b: string) => (a === b ? 0 : b > a ? 1 : -1);

async function readBoundedJson(path: string, maxBytes: number): Promise<unknown> {
	try {
		const raw = await readBoundedFile(
			path,
			maxBytes,
			() => true,
			() => new Error("Unreadable recent workspace file."),
		);
		return JSON.parse(raw.toString("utf8")) as unknown;
	} catch {
		return null;
	}
}

async function readFolderRows(stateDir: string): Promise<FolderRow[]> {
	const rows: FolderRow[] = [];
	const parsed = await readBoundedJson(join(stateDir, "gui", "workspaces.json"), 262_144);
	if (Array.isArray(parsed)) {
		for (const entry of parsed) {
			if (entry === null || typeof entry !== "object") continue;
			const { path, openedAt } = entry as { path?: unknown; openedAt?: unknown };
			if (typeof path === "string" && path && !hasControlChars(path) && isAbsFolder(path))
				rows.push({ path, openedAt: typeof openedAt === "string" ? openedAt : "" });
		}
	}
	const root = join(stateDir, "sessions");
	const buckets = await readdir(root, { withFileTypes: true }).catch(() => []);
	for (const bucket of buckets) {
		if (!bucket.isDirectory() || !/^[a-f0-9]{16}$/u.test(bucket.name)) continue;
		const bucketDir = join(root, bucket.name);
		const sessions = await readdir(bucketDir, { withFileTypes: true }).catch(() => []);
		const metas: Array<{ path: string; mtimeMs: number }> = [];
		for (const session of sessions) {
			if (!session.isDirectory()) continue;
			const metaPath = join(bucketDir, session.name, "meta.json");
			const info = await stat(metaPath).catch(() => null);
			if (info?.isFile()) metas.push({ path: metaPath, mtimeMs: info.mtimeMs });
		}
		metas.sort((a, b) => b.mtimeMs - a.mtimeMs);
		for (const newest of metas) {
			const meta = (await readBoundedJson(newest.path, 65_536)) as {
				cwd?: unknown;
				endedAt?: unknown;
				createdAt?: unknown;
			} | null;
			if (
				!meta ||
				typeof meta.cwd !== "string" ||
				!meta.cwd ||
				hasControlChars(meta.cwd) ||
				!isAbsFolder(meta.cwd) ||
				createHash("sha256").update(resolve(meta.cwd)).digest("hex").slice(0, 16) !== bucket.name
			)
				continue;
			const openedAt =
				typeof meta.endedAt === "string"
					? meta.endedAt
					: typeof meta.createdAt === "string"
						? meta.createdAt
						: new Date(newest.mtimeMs).toISOString();
			rows.push({ path: meta.cwd, openedAt });
			break;
		}
	}
	return rows;
}

async function existingCanonicalDir(folder: string): Promise<string | null> {
	try {
		const canonical = await realpath(folder);
		if (!canonical || hasControlChars(canonical) || !isAbsFolder(canonical)) return null;
		return (await stat(canonical)).isDirectory() ? canonical : null;
	} catch {
		return null;
	}
}

export async function recentProjectFolders(options: { stateDir?: string; limit?: number } = {}): Promise<string[]> {
	const limit = Math.max(0, options.limit ?? Number.POSITIVE_INFINITY);
	if (limit === 0) return [];
	const merged = new Map<string, string>();
	for (const row of await readFolderRows(options.stateDir ?? resolvePancodeDirs().state)) {
		const key = await existingCanonicalDir(row.path);
		if (key === null) continue;
		const prev = merged.get(key);
		if (prev === undefined || row.openedAt > prev) merged.set(key, row.openedAt);
	}
	return [...merged.entries()]
		.sort((a, b) => compareIsoDesc(a[1], b[1]))
		.slice(0, limit)
		.map(([path]) => path);
}

/** Newest worked-in project excluding home and system folders; null when none exists or the newest was deleted. */
export async function lastProjectFolder(
	home: string,
	stateDir: string = resolvePancodeDirs().state,
): Promise<string | null> {
	const rows = (await readFolderRows(stateDir))
		.filter((row) => workspaceConcern(isAbsolute(row.path) ? resolve(row.path) : row.path, home) === null)
		.sort((a, b) => compareIsoDesc(a.openedAt, b.openedAt));
	if (rows[0] === undefined) return null;
	const canonical = await existingCanonicalDir(rows[0].path);
	return canonical !== null && workspaceConcern(canonical, home) === null ? canonical : null;
}
