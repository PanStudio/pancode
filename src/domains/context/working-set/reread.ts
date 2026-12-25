// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The reread port: what the read tool asks when the file it just read may be
 * an evicted read the model is fetching again.
 *
 * The comparison is exact. Every evicted tool result carries the sha256 of
 * the body its marker replaced (`EvictedItem.contentHash`); the read tool
 * hashes the body it just produced the same way and asks for an evicted read
 * of the same canonical path with the same hash. A match means the bytes the
 * model is about to receive are the bytes it already had, so the port records
 * a `contextRecall` with trigger `reread` and the read result carries the ref:
 * exact provenance, one interception, nothing else intercepted. mtime never
 * enters it; a touched file with the same content is the same content.
 *
 * Cost. The read tool is hot and the ledger reader re-parses the file on every
 * call, so the port never folds the ledger per read. It keeps a small index
 * from content hash to the evicted reads that carry it, built lazily from the
 * eviction records of the current session and rebuilt only when an eviction
 * event is published (`invalidate`) or the session changes. A hash miss, the
 * common case, costs one map lookup. Only a hit folds the active path, to
 * confirm the ref is still evicted on this branch before anything is written.
 */

import type { ContextRecalledPayload } from "../../../core/telemetry/live-events.js";
import type { SessionEntryInput } from "../../session/contract.js";
import type { SessionEntry } from "../../session/entries.js";
import { foldWorkingSet } from "./fold.js";
import { buildPathIndex, canonicalize } from "./path-index.js";
import { buildRecallFields, recallParentTurnId, resolveRecall } from "./recall.js";

export interface RereadMatch {
	ref: string;
	alias?: string;
}

/** What the read tool needs; `src/tools/read.ts` types its port against this. */
export interface ReadRecallPort {
	/** Newest evicted read of the canonical `path` whose stored hash equals `contentHash`, on the active path; null when none. */
	matchEvictedRead(path: string, contentHash: string): RereadMatch | null;
	/** Append the `reread` recall record and publish it; the recall entry's turnId, or null when the append failed. */
	recordReread(input: { ref: string; toolCallId?: string; tokensReadmitted: number }): string | null;
}

interface RereadPortDeps {
	sessionId(): string | null;
	readEntries(): ReadonlyArray<SessionEntry>;
	activeLeafTurnId(): string | undefined;
	cwd(): string | null;
	appendEntry(entry: SessionEntryInput): SessionEntry;
	onRecalled?: (payload: ContextRecalledPayload) => void;
}

interface EvictedBodies {
	sessionId: string | null;
	/** Content hash to the evicted entries carrying it, in ledger order. */
	refsByHash: Map<string, string[]>;
	/** What each entry read, folded at the first hash that matches: it parses every call of the session, and most reads match none. */
	readsByRef?: ReturnType<typeof buildPathIndex>["byRef"];
}

interface RereadRecallPort extends ReadRecallPort {
	/** Forget the index; the next lookup rebuilds it. Call on every eviction event. */
	invalidate(): void;
}

function evictedBodies(deps: RereadPortDeps): EvictedBodies {
	const refsByHash = new Map<string, string[]>();
	for (const entry of deps.readEntries()) {
		if (entry.kind !== "contextEviction") continue;
		for (const { contentHash, ref } of entry.evicted) {
			if (contentHash === undefined) continue;
			const refs = refsByHash.get(contentHash);
			if (refs === undefined) refsByHash.set(contentHash, [ref.entry]);
			else refs.push(ref.entry);
		}
	}
	return { sessionId: deps.sessionId(), refsByHash };
}

export function createRereadRecallPort(deps: RereadPortDeps): RereadRecallPort {
	let index: EvictedBodies | null = null;
	return {
		invalidate(): void {
			index = null;
		},
		matchEvictedRead(path, contentHash): RereadMatch | null {
			const sessionId = deps.sessionId();
			if (sessionId === null) return null;
			if (index?.sessionId !== sessionId) index = evictedBodies(deps);
			const refs = index.refsByHash.get(contentHash);
			if (refs === undefined) return null;
			const wanted = canonicalize(path, deps.cwd());
			if (wanted.length === 0) return null;
			// A hit is rare and worth one fold: the ref must still be evicted on
			// the branch the session is on, or the marker the model is answering
			// does not exist there.
			const entries = deps.readEntries();
			index.readsByRef ??= buildPathIndex(entries, { cwd: deps.cwd() }).byRef;
			const byRef = index.readsByRef;
			const candidates = refs.filter((ref) => byRef.get(ref)?.op === "read" && byRef.get(ref)?.path === wanted);
			if (candidates.length === 0) return null;
			const leaf = deps.activeLeafTurnId();
			const view = foldWorkingSet(entries, leaf);
			for (let i = candidates.length - 1; i >= 0; i -= 1) {
				const ref = candidates[i];
				if (ref === undefined || !view.evicted.has(ref)) continue;
				const resolved = resolveRecall(entries, view, ref, leaf);
				if (!resolved.ok) continue;
				const alias = view.evicted.get(ref)?.alias;
				return { ref, ...(alias === undefined ? {} : { alias }) };
			}
			return null;
		},
		recordReread(input): string | null {
			const entries = deps.readEntries();
			const leaf = deps.activeLeafTurnId();
			const view = foldWorkingSet(entries, leaf);
			const resolved = resolveRecall(entries, view, input.ref, leaf);
			if (!resolved.ok) return null;
			const fields = buildRecallFields(resolved.result, {
				trigger: "reread",
				...(input.toolCallId === undefined ? {} : { toolCallId: input.toolCallId }),
			});
			let recorded: SessionEntry;
			try {
				recorded = deps.appendEntry({ ...fields, parentTurnId: recallParentTurnId(entries, leaf) });
			} catch {
				// A recall record that cannot be written costs provenance, not
				// correctness: the read result still carries the body.
				return null;
			}
			deps.onRecalled?.({ ref: input.ref, trigger: "reread", tokensReadmitted: input.tokensReadmitted, at: Date.now() });
			return recorded.turnId;
		},
	};
}
