// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * V8 compile cache for the dynamically imported command graphs: about 227 ms of compile per cold interactive boot,
 * about 70 ms cached. Enabling is optional and never fails a command. Operator controls win: NODE_DISABLE_COMPILE_CACHE
 * turns it off and a non-empty NODE_COMPILE_CACHE names the directory. An empty one names none and reads as unset, as
 * Node's own bootstrap reads it; `enableCompileCache()` would otherwise fall back to Node's shared
 * `os.tmpdir()/node-compile-cache`, outside PanCode's directories. Native workers get the cache only through an injected
 * NODE_COMPILE_CACHE, which the worker entry deletes from its own env so no descendant writes into PanCode's cache.
 */

import { readdirSync, rmdirSync, unlinkSync, utimesSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { enableCompileCache, flushCompileCache } from "node:module";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runningBuildId } from "./build-id.js";
import { resolvePancodeDirs } from "./xdg.js";

/** Its value is the injected directory, which tells PanCode's injection from an operator NODE_COMPILE_CACHE. */
const INJECTED_COMPILE_CACHE_ENV = "PANCODE_INJECTED_COMPILE_CACHE";

/** The installed version, the one a rollback returns to and the last builds of a checkout, about 10 MB each. */
const KEPT_BUILDS = 4;

let settled: string | null | undefined;

/**
 * Enable the cache for this process. Only modules loaded after the call are cached, so the CLI calls it before its
 * per-command dynamic import. The first call settles the directory or null for the process: a run that started disabled
 * or failed must not enable itself on a retry with a different environment.
 */
export function enablePancodeCompileCache(): string | null {
	if (settled !== undefined) return settled;
	// The installed launcher's young-generation limit has been read by now. Back at its default, the flag no longer
	// marks the cache as another V8's, so a process started with it and one started without share the same files.
	setFlagsFromString("--max-semi-space-size=0");
	const env = process.env;
	// Settling null also keeps the cache out of dispatched workers, since the spawn path injects only what this returns.
	if (env.NODE_DISABLE_COMPILE_CACHE !== undefined) {
		settled = null;
		return settled;
	}
	try {
		if (env.NODE_COMPILE_CACHE) {
			// The operator named the directory; with no argument Node reads it itself.
			settled = enableCompileCache().directory ?? null;
			return settled;
		}
		// Enabling creates the directory, and no command that only reads may write to a home PanCode never set up. Setup
		// marks its cache root; an empty one, such as a container mount, is no setup, and a missing one throws to null.
		const root = resolvePancodeDirs().cache;
		if (readdirSync(root).length === 0) {
			settled = null;
			return settled;
		}
		// Node names an entry after the file's path and never removes one, and every build has new paths. A folder for each
		// build keeps a start from reading the entries of the others, and lets the ones out of use go.
		const caches = join(root, "v8-compile-cache");
		settled = enableCompileCache(join(caches, runningBuildId ?? "source")).directory ?? null;
		if (settled !== null) {
			// Using an entry leaves no trace of its own.
			const now = new Date();
			utimesSync(settled, now, now);
			void removeUnusedCaches(caches);
		}
	} catch {
		settled ??= null;
	}
	return settled;
}

/**
 * Remove all but the caches used last. A process that loses its cache compiles again and fails nothing. Neither the
 * timers nor the removal hold a process that is done: what is left, or held open on Windows, goes at a later start.
 */
async function removeUnusedCaches(caches: string): Promise<void> {
	try {
		// After the first screen, or while a headless run waits for its model.
		await pause(5000, undefined, { ref: false });
		const builds: Array<{ path: string; usedAt: number }> = [];
		for (const entry of await readdir(caches, { withFileTypes: true })) {
			const path = join(caches, entry.name);
			if (entry.isDirectory()) builds.push({ path, usedAt: (await stat(path)).mtimeMs });
		}
		const unused = builds.sort((a, b) => b.usedAt - a.usedAt).slice(KEPT_BUILDS);
		await Promise.allSettled(unused.map(({ path }) => removeInTurns(path)));
	} catch {
		// Another PanCode removes the same folders; a later start looks again.
	}
}

/** `rm` starts on every file at once, and Node's recursive readdir holds the event loop for half a second at 54,000. */
async function removeInTurns(folder: string): Promise<void> {
	const { mtime } = await stat(folder);
	const entries = await readdir(folder, { withFileTypes: true });
	while (entries.length > 0) {
		for (const entry of entries.splice(-16)) {
			const path = join(folder, entry.name);
			try {
				if (entry.isDirectory()) await removeInTurns(path);
				else unlinkSync(path);
			} catch {
				// In use on Windows, or removed by another PanCode.
			}
		}
		// Losing an entry makes a folder look used just now. Set back in the same turn, since the process may end after it.
		utimesSync(folder, mtime, mtime);
		await pause(1, undefined, { ref: false });
	}
	rmdirSync(folder);
}

/**
 * The environment a native worker spawn hands its child. A preexisting marker never survives: a stale or spoofed one
 * equal to the operator's NODE_COMPILE_CACHE would make the worker-entry scrub delete that operator setting.
 */
export function workerCompileCacheEnvironment(env: NodeJS.ProcessEnv, directory: string | null): NodeJS.ProcessEnv {
	const operatorControlled = Boolean(env.NODE_COMPILE_CACHE) || env.NODE_DISABLE_COMPILE_CACHE !== undefined;
	if (operatorControlled || directory === null) {
		if (env[INJECTED_COMPILE_CACHE_ENV] === undefined) return env;
		const cleaned = { ...env };
		Reflect.deleteProperty(cleaned, INJECTED_COMPILE_CACHE_ENV);
		return cleaned;
	}
	return { ...env, NODE_COMPILE_CACHE: directory, [INJECTED_COMPILE_CACHE_ENV]: directory };
}

/**
 * Consume a PanCode-injected pair from an env in place, after Node's bootstrap read it. NODE_COMPILE_CACHE is deleted
 * only while it still equals the marker, so a stale marker beside an operator value removes only itself.
 */
export function deleteInjectedCompileCacheFrom(env: NodeJS.ProcessEnv): void {
	const injected = env[INJECTED_COMPILE_CACHE_ENV];
	if (injected === undefined) return;
	if (env.NODE_COMPILE_CACHE === injected) {
		Reflect.deleteProperty(env, "NODE_COMPILE_CACHE");
	}
	Reflect.deleteProperty(env, INJECTED_COMPILE_CACHE_ENV);
}

/** Publish compiled modules while the parent is alive, before a worker needs them. */
export function publishPancodeCompileCache(): void {
	if (settled === undefined || settled === null) return;
	try {
		flushCompileCache();
	} catch {
		// Bytecode reuse is optional; never change dispatch or shutdown behavior.
	}
}
