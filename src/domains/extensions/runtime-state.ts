// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFileSync } from "node:fs";
import type { ExtensionKeyValueHost, KeyValueEntry, KeyValueTable } from "@pancode/sdk/pack";
import { checkKeyValueLimits, createKeyValueHost } from "@pancode/sdk/pack";
import type { ExtensionDataPaths } from "../../core/extension-session-files.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { withStateFileLockSync } from "../../core/state-file-lock.js";

type Entry = KeyValueEntry;
type Table = KeyValueTable;

function read(file: string): Table {
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch {
		// Absent until the first write.
		return {};
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		const entries = (parsed as { entries?: unknown } | null)?.entries;
		if (entries === null || typeof entries !== "object" || Array.isArray(entries)) return {};
		const table: Table = {};
		for (const [key, entry] of Object.entries(entries as Record<string, Partial<Entry>>))
			if (Number.isInteger(entry?.version)) table[key] = { value: entry.value, version: entry.version as number };
		return table;
	} catch {
		// A corrupt file reads as empty; the next write keeps its bytes beside the replacement.
		return {};
	}
}

function write(file: string, table: Table): void {
	safeResourceWrite(file, JSON.stringify({ version: 1, entries: table }), { backup: true });
}

/**
 * The values a runtime keeps outside its own process. Session state is this
 * process's alone, so it is read once and written through. The store is
 * shared by every session of the extension on the machine, so it is read
 * again before each use; `ifVersion` is how two sessions avoid overwriting
 * each other, and without it the last writer wins.
 */
export function createExtensionKeyValueHost(
	paths: Pick<ExtensionDataPaths, "storeFile" | "stateFile">,
): ExtensionKeyValueHost {
	let state: Table = paths.stateFile === null ? {} : read(paths.stateFile);
	const table = (scope: "state" | "store"): Table => (scope === "state" ? state : read(paths.storeFile));
	const commit = (scope: "state" | "store", next: Table): void => {
		checkKeyValueLimits(scope, next);
		if (scope === "store") write(paths.storeFile, next);
		else {
			state = next;
			if (paths.stateFile !== null) write(paths.stateFile, next);
		}
	};
	const host = createKeyValueHost(table, commit);
	return {
		get: host.get,
		keys: host.keys,
		set(scope, key, value, ifVersion) {
			if (scope !== "store") return host.set(scope, key, value, ifVersion);
			return withStateFileLockSync(paths.storeFile, () => host.set(scope, key, value, ifVersion));
		},
		delete(scope, key) {
			if (scope !== "store") {
				host.delete(scope, key);
				return;
			}
			withStateFileLockSync(paths.storeFile, () => host.delete(scope, key));
		},
	};
}
