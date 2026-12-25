// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The chat panel's render caches: each entry's rows for its last few layout keys, the dirty flag a
 * mutation raises, and the drops that a change to an entry, the skin, or the tail calls for.
 */

import { keepLayout } from "../chat-entry-rows.js";
import { entryIsStable, type TextSegment, type ToolSegment, type TranscriptEntry } from "../chat-transcript-model.js";
import { skinEpoch } from "../theme/tokens.js";
import type { ChatPanelScope } from "./scope.js";

/**
 * How many entries keep their own rows, per layout key, beside the run those rows were joined into. A frame hands a run
 * on without asking its entries, so only entries near the tail gain: they still change, and a style switch shows them
 * first. An older entry is laid out again from its text when a switch, a resize or a change to it asks.
 */
export const ENTRY_RENDER_CACHE = 128;

/** What laying out a settled entry leaves on its segments; each is made again from the segment's text on demand. */
const TEXT_LAYOUTS = {
	unprojected: undefined,
	scan: undefined,
	prose: undefined,
	secrets: undefined,
	markdown: undefined,
	settled: undefined,
	rendered: undefined,
	hung: undefined,
	hungChunks: undefined,
	rowMemo: undefined,
	suggestionSplit: undefined,
} satisfies { [K in keyof TextSegment]?: undefined };
const TOOL_LAYOUTS = { settledRows: undefined, settledFold: undefined } satisfies {
	[K in keyof ToolSegment]?: undefined;
};

/** Give up the layouts of a settled entry whose rows only its run keeps. */
export function dropLayouts(entry: TranscriptEntry): void {
	if (entry.role !== "assistant") return;
	for (const segment of entry.segments) {
		if (segment.kind === "text") Object.assign(segment, TEXT_LAYOUTS);
		else if (segment.kind === "tool") Object.assign(segment, TOOL_LAYOUTS);
	}
}

export function createChatCache(scope: ChatPanelScope) {
	const { transcript, entryRenderCache, runs } = scope;
	let renderedSkinEpoch = skinEpoch();

	const markDirty = (): void => {
		scope.dirty = true;
	};
	const releaseEntryRun = (entry: TranscriptEntry): void => {
		if (runs.list.length === 0 && scope.prerender === null) return;
		// Fast-path the live tail entry before falling back to a reverse scan.
		const lastIndex = transcript.length - 1;
		const index = lastIndex >= 0 && transcript[lastIndex] === entry ? lastIndex : transcript.lastIndexOf(entry);
		if (index >= 0) runs.release(index);
		// A worker row's gap reads the entry above it (`spawnedAtTail`), so a change there lays the worker out again.
		if (index >= 0 && entry.role === "assistant" && transcript[index + 1]?.role === "worker") runs.release(index + 1);
		if (scope.prerender !== null && index >= 0 && index < scope.prerender.next) scope.prerender.next = index;
	};
	const invalidateEntryCache = (entry: TranscriptEntry): void => {
		entryRenderCache.delete(entry);
		releaseEntryRun(entry);
	};
	/** Full drop of both render caches; used by the toggle paths that touch many entries. */
	const clearRenderCaches = (): void => {
		entryRenderCache.clear();
		runs.clear();
		scope.receipts.clearDeferred();
		scope.relayout = null;
		if (scope.prerender !== null) scope.prerender.next = 0;
	};
	const syncSkin = (): void => {
		if (renderedSkinEpoch === skinEpoch()) return;
		renderedSkinEpoch = skinEpoch();
		clearRenderCaches();
		scope.dirty = true;
	};
	/**
	 * A mutation is about to land on the tail entry without an explicit
	 * invalidation. If a run covers that entry, the run gives up its rows.
	 */
	const unfreezeTail = (): void => {
		if (transcript.length > 0) runs.release(transcript.length - 1);
	};

	/** Keep `rows` as `entry`'s render at `key`, within the cache's bounds. */
	const rememberRender = (entry: TranscriptEntry, key: string, rows: string[]): void => {
		entryRenderCache.set(entry, keepLayout(entryRenderCache.get(entry), key, rows));
		if (entryRenderCache.size <= ENTRY_RENDER_CACHE) return;
		const [oldest] = entryRenderCache.keys() as Iterable<TranscriptEntry>;
		if (oldest === undefined) return;
		entryRenderCache.delete(oldest);
		if (entryIsStable(oldest)) dropLayouts(oldest);
	};

	return {
		markDirty,
		releaseEntryRun,
		invalidateEntryCache,
		clearRenderCaches,
		syncSkin,
		unfreezeTail,
		rememberRender,
	};
}
