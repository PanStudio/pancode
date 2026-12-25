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

import { readdirSync } from "node:fs";
import { enableCompileCache, flushCompileCache } from "node:module";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { resolvePancodeDirs } from "./xdg.js";

/** Its value is the injected directory, which tells PanCode's injection from an operator NODE_COMPILE_CACHE. */
const INJECTED_COMPILE_CACHE_ENV = "PANCODE_INJECTED_COMPILE_CACHE";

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
		settled = enableCompileCache(join(root, "v8-compile-cache")).directory ?? null;
	} catch {
		settled = null;
	}
	return settled;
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
