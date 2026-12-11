// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Helpers that turn queued entries into deliveries: contiguous operator runs become one framed batch, a peer
 * entry stays its own unframed message. The queue closure owns all state; only {@link rewriteEntry} mutates an entry
 * it is handed, and the tombstone shelf owns its own list.
 */

import type { FramedEntryInput, QueuedMemberView } from "../../core/views/steering-format.js";
import { renderOperatorFrame, steeringTriageTag } from "../../core/views/steering-format.js";
import { withVoiceRegisterForOrigin } from "../../domains/prompts/index.js";
import type { AgentMessage } from "../../engine/types.js";
import type {
	InFlightBatch,
	OperatorBatch,
	OwnedQueuedMessage,
	QueuedChatMessage,
	QueuedMessageKind,
	QueuedTurnDelivery,
	QueueEditResult,
	QueueEntryExpansion,
	QueueTombstone,
} from "../turn-queues.js";

/**
 * Withdrawn and edited entries waiting to stand in the next frame, sorted by `#n`. Every marker is kept: they carry no
 * text and clear when a run settles or the session resets.
 */
export function createTombstoneShelf(): {
	take(): QueueTombstone[];
	restore(list: ReadonlyArray<QueueTombstone>): void;
	clear(): void;
} {
	const shelf: QueueTombstone[] = [];
	return {
		take: () => shelf.splice(0, shelf.length),
		restore: (list) => {
			shelf.push(...list);
			shelf.sort((a, b) => a.shortId - b.shortId);
		},
		clear: () => {
			shelf.length = 0;
		},
	};
}

/** Why an edit of this entry is refused, or null when it may be rewritten. */
export function editRefusal(
	entry: QueuedChatMessage | undefined,
	nextText: string,
	expansion: QueueEntryExpansion | undefined,
): Extract<QueueEditResult, { ok: false }>["reason"] | null {
	if (!entry) return "not-found";
	if (entry.origin !== undefined) return "peer";
	if (entry.constraints !== undefined) return "constrained";
	if ((expansion?.text ?? nextText).trim().length === 0) return "empty";
	if (expansion !== undefined) return null;
	// Without a re-expansion neither an expanded entry nor a new `@file` reference can be rewritten faithfully.
	const expanded = entry.display !== undefined || (entry.referencedPaths?.length ?? 0) > 0;
	return expanded || /(?:^|\s)@[^\s]/u.test(nextText) ? "expanded-entry" : null;
}

/**
 * Rewrite an entry's words in place: the old display, inlined paths, labels and triage verdict go, the expansion's
 * come. An expansion that inlined paths without a display shows the typed `nextText`, never the inlined bodies. Its
 * id, position, `enqueuedAt` and object identity stay, so the closure's weak maps still know it.
 */
export function rewriteEntry(
	entry: OwnedQueuedMessage,
	text: string,
	nextText: string,
	expansion: QueueEntryExpansion | undefined,
): void {
	entry.text = text;
	delete entry.display;
	delete entry.referencedPaths;
	delete entry.triage;
	delete entry.labels;
	if (expansion?.display) entry.display = expansion.display;
	const paths = expansion?.referencedPaths ?? [];
	if (paths.length > 0) {
		entry.referencedPaths = [...paths];
		if (expansion?.display === undefined) entry.display = { text: nextText };
	}
	entry.revision += 1;
}

/** An operator-withdrawn entry as its removal is recorded: the words it held never leave the queue. */
export function withdrawnView(entry: QueuedChatMessage): QueuedChatMessage {
	const { display: _display, ...rest } = entry;
	return { ...rest, text: "" };
}

/** The submit options a stranded peer or template head resubmits with, as it was queued. */
export function singleResubmitOptions(first: QueuedChatMessage): {
	workingContextPaths?: ReadonlyArray<string>;
	origin?: string;
	operatorAuthored?: boolean;
	constraints?: NonNullable<QueuedChatMessage["constraints"]>;
	display?: NonNullable<QueuedChatMessage["display"]>;
	queued: QueuedChatMessage;
} {
	return {
		...(first.referencedPaths && first.referencedPaths.length > 0 ? { workingContextPaths: first.referencedPaths } : {}),
		...(first.origin !== undefined ? { origin: first.origin } : {}),
		...(first.origin !== undefined && first.operatorAuthored === true
			? { operatorAuthored: true, ...(first.display ? { display: first.display } : {}) }
			: {}),
		// A template's turn starts as the operator typed it, so prompt_submit
		// hooks read the invocation and its limits bound the turn.
		...(first.constraints !== undefined
			? { constraints: first.constraints, ...(first.display ? { display: first.display } : {}) }
			: {}),
		queued: first,
	};
}

/** An entry the operator typed that may be framed with its neighbours: no peer origin, no template limits. */
export const isOperatorEntry = (entry: QueuedChatMessage): boolean =>
	entry.origin === undefined && entry.constraints === undefined;

/** Maximal contiguous operator runs, in order; each non-operator entry is its own run. */
export function deliveryRuns(due: ReadonlyArray<OwnedQueuedMessage>): OwnedQueuedMessage[][] {
	const runs: OwnedQueuedMessage[][] = [];
	let current: OwnedQueuedMessage[] | null = null;
	for (const entry of due) {
		if (!isOperatorEntry(entry)) {
			current = null;
			runs.push([entry]);
			continue;
		}
		if (current === null) {
			current = [];
			runs.push(current);
		}
		current.push(entry);
	}
	return runs;
}

/** Contiguous operator entries from `start` while `admit(entry)` holds. */
export function leadingOperatorSegment(
	queue: ReadonlyArray<OwnedQueuedMessage>,
	start: number,
	admit: (entry: OwnedQueuedMessage) => boolean,
): OwnedQueuedMessage[] {
	const segment: OwnedQueuedMessage[] = [];
	for (let index = start; index < queue.length; index += 1) {
		const entry = queue[index];
		if (!entry || !isOperatorEntry(entry) || !admit(entry)) break;
		segment.push(entry);
	}
	return segment;
}

function toFramed(entry: OwnedQueuedMessage): FramedEntryInput {
	const triage = entry.triage;
	return {
		shortId: entry.shortId,
		enqueuedAt: entry.enqueuedAt,
		kind: entry.kind,
		text: entry.text,
		...(entry.pinned !== undefined ? { pinned: entry.pinned } : {}),
		...(triage !== undefined
			? {
					triage: {
						relation: triage.relation,
						routedKind: triage.routedKind,
						probabilities: triage.probabilities,
						...(triage.relationMass !== undefined ? { relationMass: triage.relationMass } : {}),
						...(triage.supersedesEarlier !== undefined ? { supersedesEarlier: triage.supersedesEarlier } : {}),
					},
				}
			: {}),
	};
}

function memberOf(entry: OwnedQueuedMessage, now: number): QueuedMemberView {
	const note = entry.display?.note;
	const tag = steeringTriageTag(toFramed(entry));
	return {
		id: entry.id,
		shortId: entry.shortId,
		enqueuedAt: entry.enqueuedAt,
		ageMs: Math.max(0, now - entry.enqueuedAt),
		kind: entry.kind,
		originalKind: entry.originalKind,
		pinned: entry.pinned === true,
		displayText: entry.display?.text ?? entry.text,
		...(note !== undefined ? { displayNote: note } : {}),
		...(tag !== undefined ? { triageSummary: tag } : {}),
	};
}

/**
 * One framed delivery for a run of operator entries. `entries` holds the live queue objects (the closure's weak maps
 * key on them); tombstones carry no text, so withdrawn words never reach the frame.
 */
export function buildOperatorBatch(
	entries: ReadonlyArray<OwnedQueuedMessage>,
	tombstones: ReadonlyArray<QueueTombstone>,
	now: number,
	kind: QueuedMessageKind,
	batchId: string,
): OperatorBatch {
	const members = entries.map((entry) => memberOf(entry, now));
	return {
		batchId,
		kind,
		peer: false,
		renderedText: renderOperatorFrame(entries.map(toFramed), tombstones, now),
		displayText: members.map((member) => member.displayText).join("\n\n"),
		members,
		entries: [...entries],
		tombstones: tombstones.map((tombstone) => ({ ...tombstone })),
	};
}

/** A peer or template entry delivered alone and unframed, framed in voice register when its origin selects it. */
export function peerBatch(entry: OwnedQueuedMessage, kind: QueuedMessageKind, batchId: string): InFlightBatch {
	return {
		batchId,
		kind,
		peer: true,
		renderedText: withVoiceRegisterForOrigin(entry.text, entry.origin),
		displayText: entry.display?.text ?? entry.text,
		members: [],
		entries: [entry],
		tombstones: [],
	};
}

/** The paths every member inlined, first-seen order, each once. */
export function unionReferencedPaths(entries: ReadonlyArray<QueuedChatMessage>): string[] {
	return [...new Set(entries.flatMap((entry) => entry.referencedPaths ?? []))];
}

/** The slot a fresh-prompt batch reports: a steer when any member was one. */
export function dominantKind(entries: ReadonlyArray<QueuedChatMessage>): QueuedMessageKind {
	return entries.some((entry) => entry.kind === "steer") ? "steer" : "follow-up";
}

/** What the transcript draws for an injected batch: a peer keeps today's single-entry shape, a frame its members. */
export function deliveryOf(batch: InFlightBatch): QueuedTurnDelivery {
	if (!batch.peer) return { text: batch.renderedText, kind: batch.kind, members: batch.members };
	const entry = batch.entries[0];
	return {
		text: batch.renderedText,
		kind: batch.kind,
		...(entry?.display !== undefined ? { display: entry.display } : {}),
		...(entry?.origin !== undefined ? { origin: entry.origin } : {}),
	};
}

/** One entry as a delivery of its own: framed when it is the operator's, unframed otherwise. */
export function soloBatch(entry: OwnedQueuedMessage, now: number, batchId: string): InFlightBatch {
	return isOperatorEntry(entry)
		? buildOperatorBatch([entry], [], now, entry.kind, batchId)
		: peerBatch(entry, entry.kind, batchId);
}

/**
 * Batches handed to the engine and not yet injected, each keyed by the message object it rode, with a text match as
 * the fallback for an engine that copied the message.
 */
export function createHandedBatches(): {
	hand(message: AgentMessage, batch: InFlightBatch): void;
	/** The batch this injected message was, removed with its members from `inFlight`; undefined when none. */
	take(message: AgentMessage, text: string, inFlight: OwnedQueuedMessage[]): InFlightBatch | undefined;
	/** Forget every handed batch; returns their tombstones. */
	drain(): QueueTombstone[];
} {
	const batches: InFlightBatch[] = [];
	let batchOf = new WeakMap<AgentMessage, InFlightBatch>();
	return {
		hand(message, batch) {
			batchOf.set(message, batch);
			batches.push(batch);
		},
		take(message, text, inFlight) {
			const known = batchOf.get(message);
			const batch =
				known !== undefined && batches.includes(known)
					? known
					: batches.find((candidate) => candidate.renderedText === text);
			if (batch === undefined) return undefined;
			batches.splice(batches.indexOf(batch), 1);
			for (const entry of batch.entries) {
				const at = inFlight.indexOf(entry);
				if (at >= 0) inFlight.splice(at, 1);
			}
			return batch;
		},
		drain() {
			const tombstones = batches.flatMap((batch) => batch.tombstones);
			batches.length = 0;
			batchOf = new WeakMap();
			return tombstones;
		},
	};
}

/** The notice a stranded resubmit says before it sends. */
export function strandedNotice(afterStop: boolean, riding: number, head: QueuedChatMessage): string {
	if (afterStop) {
		return `[PanCode] the run has stopped; sending the message typed after the stop as a new prompt.${riding > 0 ? ` ${riding} held ${riding === 1 ? "message lands" : "messages land"} at its first slot.` : ""}`;
	}
	if (head.constraints !== undefined) {
		return `[PanCode] the run ended; starting the queued ${head.display?.text.split(/\s+/u)[0] ?? "prompt template"} as its own turn.`;
	}
	return "[PanCode] steering arrived as the run ended; resubmitting as a fresh prompt.";
}
