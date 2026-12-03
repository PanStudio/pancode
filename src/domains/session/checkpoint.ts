// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { stateRootRemoved } from "../../core/xdg.js";
import { atomicWrite, SESSION_FILE_MODE, sessionPaths } from "../../engine/session.js";
import type { SessionMeta } from "./contract.js";
import type { SessionManagerState } from "./manager.js";

export type CheckpointMetaUpdates = {
	lastCheckpointAt: string;
	lastCheckpointReason: string | null;
};

/**
 * Flush the append journal and tree.json, then return the checkpoint metadata
 * fields unless the state root was removed or the writer was fenced.
 *
 * Nothing is written, and no checkpoint is claimed in memory, once `pancode
 * uninstall` has taken the state root away. The check sits before
 * `sessionPaths()`, which mkdirs the session directory and so rebuilds the
 * whole root on its way to a meta.json the operator just deleted. This is the
 * writer that undid an uninstall roughly two minutes after it reported success,
 * leaving behind a root holding meta.json and tree.json with
 * `lastCheckpointReason: shutdown`.
 */
export async function prepareCheckpoint(
	state: SessionManagerState,
	reason?: string,
): Promise<CheckpointMetaUpdates | undefined> {
	await state.writer.persistTree();
	if (stateRootRemoved() || state.writer.fenced) return undefined;
	return {
		lastCheckpointAt: new Date().toISOString(),
		lastCheckpointReason: reason ?? null,
	};
}

/**
 * Three-stage atomic checkpoint:
 *  1. current.jsonl appends are fsync'd by writer.persistTree() (the engine
 *     writer debounces fsync between checkpoints).
 *  2. tree.json is written via writer.persistTree() (atomicWrite under the hood).
 *  3. meta.json is rewritten with lastCheckpointAt / lastCheckpointReason via
 *     atomicWrite so the on-disk marker survives crashes.
 *
 * The engine writer closes over the same meta reference we hold in
 * SessionManagerState.meta. Mutating it here keeps the writer's eventual
 * close() in sync with the checkpoint-enriched fields.
 */
export async function performCheckpoint(state: SessionManagerState, reason?: string): Promise<void> {
	const updates = await prepareCheckpoint(state, reason);
	// A park and delete can fence this writer in the microtask after preparation.
	if (updates === undefined || state.writer.fenced || stateRootRemoved()) return;
	const paths = sessionPaths(state.meta);
	const enriched: SessionMeta = {
		...state.meta,
		...updates,
	};
	atomicWrite(paths.meta, JSON.stringify(enriched, null, 2), SESSION_FILE_MODE);
	Object.assign(state.meta, enriched);
}
