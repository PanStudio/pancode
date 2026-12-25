// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, mkdirSync, statSync } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { brokenLink } from "./broken-link.js";
import { isSameOrDescendant } from "./path-containment.js";

/*
 * `mkdir -p` that always returns. Node's own recursive mkdir before 26.12 (nodejs/node#66340) retries ENOENT
 * without a bound: below a directory that was removed while still reachable,
 * such as a bind-mount root whose source is gone or a deleted cwd, the parent answers EEXIST and the child ENOENT
 * forever. The sync form then never returns to the event loop, so SIGTERM and SIGHUP are never handled. Here each
 * level is attempted at most twice, the second time after its parent exists, and a second ENOENT is thrown.
 */

/**
 * Why nothing at `path` can be written or run: it is in the folder this process works in, and that folder was moved or
 * deleted under it. Null everywhere else. Node keeps the path it started with, so without this a write climbs past the
 * project and makes a second, nearly empty one at the old path.
 */
export function goneProjectFolder(path: string): string | null {
	let folder: string;
	try {
		folder = process.cwd();
	} catch {
		// Nothing in this process asked for its folder before it went, so there is no path to name or compare.
		return null;
	}
	if (!isSameOrDescendant(path, folder) || existsSync(folder)) return null;
	return `the project folder ${folder} was moved or deleted; put it back, or start PanCode in its new place`;
}

function refuseGoneProjectFolder(path: string): void {
	const gone = goneProjectFolder(path);
	if (gone !== null) throw new Error(gone);
}

function errorCode(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException | null)?.code;
}

export function isDirectorySync(path: string): boolean {
	try {
		return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
	} catch {
		return false;
	}
}

async function isDirectory(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isDirectory();
	} catch {
		return false;
	}
}

/** `missing` is a first ENOENT while the parent may still be created. */
type Attempt = "made" | "found" | "missing";

function attemptSync(path: string, mode: number | undefined, parentMayHelp: boolean): Attempt {
	try {
		mkdirSync(path, { mode });
		return "made";
	} catch (error) {
		if (errorCode(error) === "ENOENT") {
			if (parentMayHelp) return "missing";
		} else if (isDirectorySync(path)) return "found";
		throw brokenLink(path) ?? error;
	}
}

async function attempt(path: string, mode: number | undefined, parentMayHelp: boolean): Promise<Attempt> {
	try {
		await mkdir(path, { mode });
		return "made";
	} catch (error) {
		if (errorCode(error) === "ENOENT") {
			if (parentMayHelp) return "missing";
		} else if (await isDirectory(path)) return "found";
		throw brokenLink(path) ?? error;
	}
}

/**
 * `mkdirSync(path, { recursive: true, mode })` without Node's unbounded ENOENT retry. Returns the directories it made,
 * outermost first: each is a new entry in its parent, durable only once that parent is fsynced (`fsyncDirectory`).
 * The project folder itself is never made again (`goneProjectFolder`).
 */
export function makeDirectorySync(path: string, mode?: number): string[] {
	refuseGoneProjectFolder(path);
	const parent = dirname(path);
	const first = attemptSync(path, mode, parent !== path);
	if (first !== "missing") return first === "made" ? [path] : [];
	const made = makeDirectorySync(parent, mode);
	return attemptSync(path, mode, false) === "made" ? [...made, path] : made;
}

/** `mkdir(path, { recursive: true, mode })` without Node's unbounded ENOENT retry; returns what `makeDirectorySync` does. */
export async function makeDirectory(path: string, mode?: number): Promise<string[]> {
	refuseGoneProjectFolder(path);
	const parent = dirname(path);
	const first = await attempt(path, mode, parent !== path);
	if (first !== "missing") return first === "made" ? [path] : [];
	const made = await makeDirectory(parent, mode);
	return (await attempt(path, mode, false)) === "made" ? [...made, path] : made;
}
