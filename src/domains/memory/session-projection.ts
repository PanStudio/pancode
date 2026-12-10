// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The memory view of the live session: the active branch before memory was
 * turned off, the lesson it would yield, and the observation source it
 * offers. Cached against the session's frozen entry snapshot so a hot path
 * that asks repeatedly does not refold the ledger.
 */
import type { SessionContract } from "../session/contract.js";
import type { SessionEntry } from "../session/entries.js";
import { observationCheckpoint, observationSourceUnits } from "../session/memory-source.js";
import { filterEntriesToActivePath } from "../session/tree/active-path.js";
import { completedLessonSource } from "./history-review.js";
import { entriesBeforeMemoryOff } from "./recording-marker.js";

interface MemorySessionProjection {
	sessionId: string;
	pinned: string | null;
	entries: readonly SessionEntry[];
	lesson: ReturnType<typeof completedLessonSource>;
	observation: {
		checkpoint: ReturnType<typeof observationCheckpoint>;
		units: ReturnType<typeof observationSourceUnits>;
	};
}

function observationProjection() {
	let previous: { entries: readonly SessionEntry[]; units: ReturnType<typeof observationSourceUnits> } | null = null;
	return (entries: readonly SessionEntry[]) => {
		const last = previous?.units.at(-1);
		let units: ReturnType<typeof observationSourceUnits>;
		if (
			previous &&
			entries.length >= previous.entries.length &&
			previous.entries.every((entry, i) => entry === entries[i])
		) {
			if (entries.length === previous.entries.length) return previous.units;
			// A later result can close the final pending call. Only that unit needs its old entries again.
			const start =
				last && !last.complete
					? previous.entries.findIndex((entry) => entry.turnId === last.refs[0])
					: previous.entries.length;
			const prefix = last && !last.complete ? previous.units.slice(0, -1) : previous.units;
			units = prefix.concat(observationSourceUnits(entries.slice(start)));
		} else units = observationSourceUnits(entries);
		previous = { entries, units };
		return units;
	};
}

export function createMemorySessionProjection(
	getSession: () => SessionContract | undefined,
): () => MemorySessionProjection | null {
	let memoryProjection: MemorySessionProjection | null = null;
	let projectUnits = observationProjection();
	return () => {
		const session = getSession();
		const meta = session?.current();
		if (!meta || !session) return null;
		const entries = session.readEntries();
		const pinned = meta.pinnedLeafTurnId ?? null;
		// Session's frozen snapshot changes on append, replacement or external writes. A /tree pin is separate authority.
		if (
			memoryProjection?.entries !== entries ||
			memoryProjection.sessionId !== meta.id ||
			memoryProjection.pinned !== pinned
		) {
			const active = entriesBeforeMemoryOff(filterEntriesToActivePath(entries, session.leafId(meta.id) ?? undefined));
			if (memoryProjection?.sessionId !== meta.id || memoryProjection.pinned !== pinned)
				projectUnits = observationProjection();
			let observation: MemorySessionProjection["observation"] | undefined;
			let lesson: MemorySessionProjection["lesson"] | undefined;
			memoryProjection = {
				sessionId: meta.id,
				pinned,
				entries,
				get lesson() {
					if (lesson === undefined) lesson = completedLessonSource(active, meta.cwd);
					return lesson;
				},
				get observation() {
					if (!observation) {
						const checkpoint = observationCheckpoint(active);
						const start = checkpoint ? active.findIndex((entry) => entry.turnId === checkpoint.id) + 1 : 0;
						observation = { checkpoint, units: projectUnits(active.slice(start)) };
					}
					return observation;
				},
			};
		}
		return memoryProjection;
	};
}
