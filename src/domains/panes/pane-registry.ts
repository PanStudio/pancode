// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The set of panes PanCode created, and the only panes PanCode will ever act on.
 *
 * The ownership rule forbids closing, renaming, reporting state on, or sending
 * input to a pane PanCode did not create, so every mutating path in `contract.ts`
 * asks this registry first. `pane.closed` and `pane.exited` events feed
 * `forget`, and a post-reconnect `session.snapshot` feeds `reconcile`, so a
 * pane the user closed behind PanCode's back stops being in the inventory either
 * way.
 */

import type { MuxPaneKind, MuxPanePurpose, MuxPaneRecord, MuxPaneRef } from "./types.js";

export interface MuxPaneRegistry {
	/** Record a pane PanCode just created, or one that moved from `previousPaneId`. Replaces any record with its pane id. */
	record(entry: MuxPaneRecord, previousPaneId?: string): void;
	byPaneId(paneId: string): MuxPaneRecord | null;
	/** Match one owned pane by its name (exact, then case-insensitive). */
	byName(name: string): MuxPaneRecord | null;
	/** Newest pane of one purpose, e.g. the logs or extension pane. */
	byPurpose(purpose: MuxPanePurpose): MuxPaneRecord | null;
	/** Whether PanCode created this pane, and therefore may act on it. */
	owns(paneId: string): boolean;
	/** Drop one pane and tell the registry's owner; returns the dropped record so callers can log what went. */
	forget(paneId: string): MuxPaneRecord | null;
	/**
	 * Drop every record whose pane is absent from `livePaneIds`, telling the owner of each. Returns the
	 * dropped records, oldest first.
	 */
	reconcile(livePaneIds: Iterable<string>): ReadonlyArray<MuxPaneRecord>;
	list(): ReadonlyArray<MuxPaneRecord>;
	clear(): void;
}

/** `onDrop` hears every record `forget` or `reconcile` drops, so no drop site has to remember to say so (u90). */
export function createPaneRegistry(onDrop: (record: MuxPaneRecord) => void): MuxPaneRegistry {
	// Insertion-ordered, which is what makes `list()` read oldest-pane-first.
	const byPane = new Map<string, MuxPaneRecord>();

	return {
		record(entry: MuxPaneRecord, previousPaneId?: string): void {
			if (previousPaneId !== undefined) byPane.delete(previousPaneId);
			byPane.set(entry.ref.paneId, entry);
		},
		byPaneId(paneId: string): MuxPaneRecord | null {
			return byPane.get(paneId) ?? null;
		},
		byName(name: string): MuxPaneRecord | null {
			const trimmed = name.trim();
			if (trimmed.length === 0) return null;
			const lower = trimmed.toLowerCase();
			let insensitive: MuxPaneRecord | null = null;
			for (const entry of byPane.values()) {
				const candidate = entry.name ?? entry.label;
				if (candidate === trimmed) return entry;
				if (candidate.toLowerCase() === lower) insensitive = entry;
			}
			return insensitive;
		},
		byPurpose(purpose: MuxPanePurpose): MuxPaneRecord | null {
			let newest: MuxPaneRecord | null = null;
			for (const entry of byPane.values()) {
				if (entry.purpose === purpose) newest = entry;
			}
			return newest;
		},
		owns(paneId: string): boolean {
			return byPane.has(paneId);
		},
		forget(paneId: string): MuxPaneRecord | null {
			const entry = byPane.get(paneId);
			if (!entry) return null;
			byPane.delete(paneId);
			onDrop(entry);
			return entry;
		},
		reconcile(livePaneIds: Iterable<string>): ReadonlyArray<MuxPaneRecord> {
			const live = new Set(livePaneIds);
			const dropped: MuxPaneRecord[] = [];
			for (const [paneId, entry] of byPane) {
				if (!live.has(paneId)) dropped.push(entry);
			}
			for (const entry of dropped) byPane.delete(entry.ref.paneId);
			for (const entry of dropped) onDrop(entry);
			return dropped;
		},
		list(): ReadonlyArray<MuxPaneRecord> {
			return [...byPane.values()];
		},
		clear(): void {
			byPane.clear();
		},
	};
}

/** Convenience for building a registry entry from a freshly created pane. */
export function paneRecord(
	ref: MuxPaneRef,
	fields: {
		purpose: MuxPanePurpose;
		label: string;
		name?: string;
		kind?: MuxPaneKind;
		openedAt: number;
		adopted?: boolean;
		dockKey?: string;
	},
): MuxPaneRecord {
	const name = fields.name ?? fields.label;
	const kind = fields.kind ?? (fields.purpose === "utility" ? "utility" : "view");
	return {
		ref,
		purpose: fields.purpose,
		name,
		kind,
		label: fields.label,
		openedAt: fields.openedAt,
		...(fields.dockKey === undefined ? {} : { dockKey: fields.dockKey }),
		...(fields.adopted === true ? { adopted: true } : {}),
	};
}
