// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readdirSync, rmdirSync, rmSync, unlinkSync } from "node:fs";

import type { BootstrapIo } from "./bootstrap-types.js";
import { coordinateCodewikiExclusive } from "./codewiki/coordinator.js";
import {
	contextPathIn,
	PRESERVED_CONTEXT_PATHS,
	type ResetPathKind,
	resolveAccumulatedContextTargets,
	resolveRemovableContextPath,
} from "./reset-paths.js";

export interface RunContextClearInput {
	signal?: AbortSignal;
	cwd?: string;
	io?: BootstrapIo;
	all?: boolean;
	confirmContext?: () => boolean | Promise<boolean>;
	confirmAll?: () => boolean | Promise<boolean>;
	/**
	 * Display paths shown to the operator before confirmation. When omitted,
	 * reset snapshots the accumulated targets present before `confirmContext`
	 * so files arriving concurrently are never deleted unconfirmed.
	 */
	confirmedTargets?: ReadonlyArray<string>;
}

export interface RunContextClearResult {
	action: "cleared" | "cancelled";
	removed: string[];
	preserved: string[];
	/** Existing protected paths, measured after the operation. */
	preservedExisting?: string[];
}

function out(io: BootstrapIo | undefined, message: string): void {
	io?.stdout(message);
}

const relativeContextPath = contextPathIn;

function removeResolvedTarget(absPath: string, kind: ResetPathKind, displayPath: string, removed: string[]): void {
	if (kind === "file") unlinkSync(absPath);
	else rmSync(absPath, { recursive: true, force: true });
	removed.push(displayPath);
}

function removeIfPresent(cwd: string, relPath: string, kind: ResetPathKind, removed: string[]): boolean {
	const absPath = resolveRemovableContextPath(cwd, relPath, kind);
	if (absPath === null) return false;
	removeResolvedTarget(absPath, kind, relPath, removed);
	return true;
}

export async function runContextClear(input: RunContextClearInput = {}): Promise<RunContextClearResult> {
	input.signal?.throwIfAborted();
	const cwd = input.cwd ?? process.cwd();
	const allowedTargets = new Set(
		input.confirmedTargets ?? resolveAccumulatedContextTargets(cwd).map((target) => target.displayPath),
	);
	const confirmed = await input.confirmContext?.();
	input.signal?.throwIfAborted();
	if (confirmed !== true) {
		out(input.io, "pancode context reset cancelled; no files removed.\n");
		return {
			action: "cancelled",
			removed: [],
			preserved: [...PRESERVED_CONTEXT_PATHS],
			preservedExisting: PRESERVED_CONTEXT_PATHS.filter((path) => existsSync(relativeContextPath(cwd, path))),
		};
	}

	// Operator input must not hold the index lease or follow a partial deletion.
	const removeHandbook = input.all === true && (await input.confirmAll?.()) === true;
	const { removed, preserved } = await coordinateCodewikiExclusive(
		cwd,
		(workspace) => {
			const removed: string[] = [];
			const touchedStateRoots = new Set<string>();
			for (const target of resolveAccumulatedContextTargets(workspace)) {
				if (!allowedTargets.has(target.displayPath)) continue;
				removeResolvedTarget(target.absPath, target.kind, target.displayPath, removed);
				if (target.relPath.startsWith(".pancode/state/")) touchedStateRoots.add(target.ownerRoot);
			}
			for (const root of touchedStateRoots) {
				const stateDir = resolveRemovableContextPath(root, ".pancode/state", "dir");
				try {
					if (stateDir !== null && readdirSync(stateDir).length === 0) rmdirSync(stateDir);
				} catch {
					// Best-effort cleanup of an emptied state directory only.
				}
			}

			const preserved = [...PRESERVED_CONTEXT_PATHS];
			if (
				removeHandbook &&
				(removeIfPresent(workspace, "PANCODE.md", "file", removed) ||
					!existsSync(relativeContextPath(workspace, "PANCODE.md")))
			) {
				const index = preserved.indexOf("PANCODE.md");
				if (index !== -1) preserved.splice(index, 1);
			}
			return { removed, preserved };
		},
		input.signal,
	);

	out(
		input.io,
		[
			`pancode context reset removed ${removed.length === 0 ? "nothing" : removed.join(", ")}`,
			`  protected locations: ${preserved.join(", ")}`,
			"",
		].join("\n"),
	);
	return {
		action: "cleared",
		removed,
		preserved,
		preservedExisting: preserved.filter((path) => existsSync(relativeContextPath(cwd, path))),
	};
}
