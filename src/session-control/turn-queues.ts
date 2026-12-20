// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The steering queue PanCode owns, and its hand-over to the engine.
 *
 * A message submitted while a run is active waits here, in enqueue order,
 * where the operator can still reorder, relabel or remove it. The engine's own
 * queues receive a message only at a steering slot: the top of `finishTurn`
 * (after a tool batch, before the next model call), the end of
 * `prepareNextTurn` (so a message typed during compaction rides the loop's second
 * poll). Each contiguous run of operator entries due at a slot goes over as one
 * framed user message (`#n (+age · slot)` per entry, withdrawn and edited entries
 * as tombstone lines); a peer's entry goes alone and unframed. A fresh prompt that
 * carries queued entries (the stranded fallback, Alt+S on an empty draft) carries
 * them as one framed batch of its own. The transcript renders a delivery when the
 * loop injects it (message_end), or at the commit of the prompt it is, never at
 * enqueue, so the chat order matches what the model saw.
 */

import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { TurnConstraints } from "../core/turn-constraints.js";
import type { QueuedMemberView } from "../core/views/steering-format.js";
import type { HostInsertSource } from "../domains/session/entries.js";
import type { createEngineAgent } from "../engine/agent.js";
import type { AgentMessage } from "../engine/types.js";
import type { LedgerDelivery } from "../lib/worker-wire/peer-data.js";
import { createPeerDataInbox } from "../lib/worker-wire/peer-data.js";
import type { CommandInterruptChannel, OperatorMailChannel } from "../tools/registry/contract.js";
import {
	buildOperatorBatch,
	createHandedBatches,
	createTombstoneShelf,
	deliveryOf,
	deliveryRuns,
	dominantKind,
	editRefusal,
	isOperatorEntry,
	leadingOperatorSegment,
	peerBatch,
	rewriteEntry,
	singleResubmitOptions,
	soloBatch,
	strandedNotice,
	unionReferencedPaths,
	withdrawnView,
} from "./turn-queues/batch.js";
import type { TurnQueuesState } from "./turn-state.js";

type EngineAgent = ReturnType<typeof createEngineAgent>["agent"];

/** Which engine queue a queued message rides: the steering queue or the follow-up queue. */
export type QueuedMessageKind = "steer" | "follow-up";

/**
 * Operator-chosen delivery point for a message submitted while a run is
 * active. `next-slot` rides the steering queue and lands between tool batches,
 * mid-run. `end-of-turn` rides the follow-up queue and lands when the whole run
 * settles and the agent would hand control back. `interrupt` cancels the
 * in-flight work and delivers now; it never enters a queue.
 */
export type SteeringMode = "interrupt" | "next-slot" | "end-of-turn";

export const DEFAULT_STEERING_MODE: SteeringMode = "next-slot";

/** The triage verdict stored on an entry (Slice 3 writes it; the frame and badges only read it). */
export interface StoredTriageVerdict {
	askId: string;
	source: "system-one" | "side-model";
	build: string;
	probabilities: boolean;
	readout: string;
	relation: string;
	urgency: string;
	relationMass?: number;
	relationCertainty?: number;
	urgencyMass?: number;
	urgencyCertainty?: number;
	supersedesEarlier?: boolean | number;
	originalKind: QueuedMessageKind;
	routedKind: QueuedMessageKind;
}

export interface QueuedChatMessage {
	/** Session-local id; the navigator and the producers address an entry by it. */
	id: string;
	display?: { text: string; note?: string };
	text: string;
	kind: QueuedMessageKind;
	/** Epoch milliseconds the operator submitted it. */
	enqueuedAt: number;
	/** Advisory labels a steering producer attached (`relation`, `urgency`, `producer`). */
	labels?: Readonly<Record<string, string>>;
	/** True once the operator set the kind by hand; a producer never relabels a pinned entry. */
	pinned?: boolean;
	/**
	 * Who submitted this entry when it was not the operator, in words for the
	 * transcript (a peer PanCode's pane). It is persisted on the user turn, so a
	 * replay still says the prompt was not typed here. An entry with an origin
	 * is pinned: no producer may turn its follow-up into a steer or an
	 * interrupt.
	 */
	origin?: string;
	/** An `origin` entry whose text the operator wrote (an attach pair message); counts as operator-authored when injected or resubmitted. */
	operatorAuthored?: boolean;
	/** An `origin` steer a waiting tool yields for as it does for the operator's own: agent mail from another session. */
	wakesWaits?: boolean;
	/**
	 * Paths whose content the expansion inlined into `text`. Their information-flow
	 * labels are absorbed when the entry is queued, since the text reaches the
	 * model at the next slot without passing the fresh-prompt path again.
	 */
	referencedPaths?: ReadonlyArray<string>;
	/**
	 * A prompt template's tool limits. Such an entry is never handed to the
	 * running turn, since those limits bind a whole turn: it waits as a
	 * follow-up and the settle starts it as its own turn. Before, Enter on a
	 * template during a run was refused and the line put back in the editor,
	 * where a driver's next keystrokes appended to it (WTF-P, 2026-11-15).
	 */
	constraints?: TurnConstraints;
	/**
	 * Session-monotonic `#n`, from 1; never reset mid-session (cancels, turns), only by a session reset. Every entry
	 * the queue owns carries it ({@link OwnedQueuedMessage}); optional so a caller's own message stays valid.
	 */
	shortId?: number;
	/** The slot it entered the queue with; immutable. Always set on an entry the queue owns. */
	originalKind?: QueuedMessageKind;
	/** Starts at 1; +1 on editEntry, setEntryKind, pinEntry. Always set on an entry the queue owns. */
	revision?: number;
	triage?: StoredTriageVerdict;
}

/** An entry the queue owns: its `#n`, slot of origin and revision are always present and preserved. */
export type OwnedQueuedMessage = QueuedChatMessage & {
	shortId: number;
	originalKind: QueuedMessageKind;
	revision: number;
};

/** A withdrawn or edited entry, standing in the next frame by its `#n`; it never carries the entry's words. */
export type QueueTombstone =
	| { shortId: number; enqueuedAt: number; status: "withdrawn" }
	| { shortId: number; enqueuedAt: number; status: "replaced"; replacedByShortId: number };

/** One message handed to the engine: a frame over a contiguous operator run, or one unframed peer entry. */
export interface InFlightBatch {
	/** `batch_${n}`, process-local. */
	batchId: string;
	/** The engine lane (in-run injection) or the dominant slot (fresh prompt: a steer if any member is one). */
	kind: QueuedMessageKind;
	/** True: exactly one origin or template entry, and `renderedText` is its text unframed. */
	peer: boolean;
	/** The bytes the model reads. */
	renderedText: string;
	/** The members' typed words joined by blank lines (a peer: its display text or text). */
	displayText: string;
	/** Empty for a peer. */
	members: QueuedMemberView[];
	entries: OwnedQueuedMessage[];
	tombstones: QueueTombstone[];
}

export type OperatorBatch = InFlightBatch & { peer: false };

/** A framed batch taken off the queue for a fresh prompt, stamped with the session it was queued in. */
export type PromptBatch = OperatorBatch & { originSessionId: string | null };

/** A re-expanded edit: the model text and what the editor showed. */
export interface QueueEntryExpansion {
	text: string;
	display?: { text: string; note?: string };
	referencedPaths?: ReadonlyArray<string>;
}

export type QueueEditResult =
	| { ok: true; entry: QueuedChatMessage }
	| { ok: false; reason: "not-found" | "peer" | "constrained" | "expanded-entry" | "empty" };

/** What the transcript draws for one delivery. */
export interface QueuedTurnDelivery {
	text: string;
	kind: QueuedMessageKind;
	display?: { text: string; note?: string };
	origin?: string;
	members?: ReadonlyArray<QueuedMemberView>;
}

/** Why an entry left the queue without being delivered by the engine. */
export type QueueRemovalReason =
	| "removed"
	| "sent-now"
	| "to-editor"
	| "restored"
	| "cancelled"
	| "resubmitted"
	| "taken"
	| "withdrawn";

/** Where a delivered entry was handed to the engine. */
type QueueDeliveryPoint = "finish-turn" | "prepare-next-turn" | "prompt";

/**
 * What became of a queued entry, for the dataset that joins it to the steer
 * site's reading by the entry id. `waitedMs` is the time it spent queued.
 */
export type QueueEvent =
	| { type: "queued"; entry: QueuedChatMessage }
	| { type: "delivered"; entry: QueuedChatMessage; point: QueueDeliveryPoint; waitedMs: number }
	| { type: "removed"; entry: QueuedChatMessage; reason: QueueRemovalReason; waitedMs: number }
	| { type: "relabeled"; entry: QueuedChatMessage; by: "operator" | "producer" }
	/** The operator rewrote it in place; it took a new `#n` and the old one stands as a tombstone. */
	| { type: "edited"; entry: QueuedChatMessage; replacedShortId: number }
	| { type: "held"; entry: QueuedChatMessage; why: QueueHoldReason }
	| { type: "released"; entry: QueuedChatMessage }
	/** Handed to the engine and never injected: it is back in PanCode's queue. */
	| { type: "returned"; entry: QueuedChatMessage; why: QueueReturnReason }
	/** The engine put it in the run's messages, so the next request carries it. */
	| { type: "injected"; entry: QueuedChatMessage };

/** What put a queue on hold. */
type QueueHoldReason = "operator-stop" | "interrupt" | "prompt-not-started" | "session-move";
/** What brought an entry back after a hand-over. */
type QueueReturnReason = "run-cancelled" | "prompt-not-started" | "session-move";

/** The identity a message taken off the queue keeps when it is queued again: its id, `#n`, slot of origin, revision and pin. */
export type QueueContinuation = Pick<QueuedChatMessage, "id" | "enqueuedAt"> &
	Partial<Pick<QueuedChatMessage, "shortId" | "originalKind" | "revision" | "pinned">>;

/** The continued identity of an entry taken off the queue, for a path that may queue it again. */
export function queueContinuation(entry: QueuedChatMessage): QueueContinuation {
	return {
		id: entry.id,
		enqueuedAt: entry.enqueuedAt,
		...(entry.shortId !== undefined ? { shortId: entry.shortId } : {}),
		...(entry.originalKind !== undefined ? { originalKind: entry.originalKind } : {}),
		...(entry.revision !== undefined ? { revision: entry.revision } : {}),
		...(entry.pinned !== undefined ? { pinned: entry.pinned } : {}),
	};
}

interface QueueEnqueueOptions {
	front?: boolean;
	/** Machine provenance; see {@link QueuedChatMessage.origin}. */
	origin?: string;
	/** See {@link QueuedChatMessage.operatorAuthored}. */
	operatorAuthored?: boolean;
	/** See {@link QueuedChatMessage.wakesWaits}. */
	wakesWaits?: boolean;
	/** True only for explicit urgent creator or operator mail carrying foreground command-stop authority. */
	interruptCommand?: boolean;
	referencedPaths?: ReadonlyArray<string>;
	/** This entry is a message already taken off the queue, such as a send-now the run refused: it keeps its identity. */
	continues?: QueueContinuation;
	/** See {@link QueuedChatMessage.constraints}. */
	constraints?: TurnConstraints;
}

export interface QueuedMessagesSnapshot {
	steer: ReadonlyArray<string>;
	followUp: ReadonlyArray<string>;
}

/** Read-only display projection of an operator message waiting in the queue or in transfer to the engine. */
export interface PendingOperatorMessage {
	readonly id: string;
	readonly kind: QueuedMessageKind;
	readonly text: string;
	readonly note?: string;
	readonly held: boolean;
}

/** The surface-neutral wording; the TUI replaces it with one naming its bound keys. */
export function heldQueueNotice(count: number): string {
	const subject = count === 1 ? "1 queued message is" : `${count} queued messages are`;
	return `[PanCode] ${subject} held and nothing was sent. A new prompt takes the queue at its first slot; clearing the queue returns it.`;
}

interface TurnQueuesDeps {
	state: TurnQueuesState;
	emitQueueUpdateEvent: (messages: QueuedChatMessage[]) => void;
	/** An operator stop or an unstarted prompt left this many entries held. Falls back to a plain notice. */
	emitQueueHeld?: (count: number) => void;
	/** A session change took these operator entries unsent. Falls back to a plain notice. */
	emitQueueDropped?: (texts: string[]) => void;
	/**
	 * Fired at injection time, when the engine drains a handed-over message into
	 * the run (or the stranded fallback resubmits it). The transcript renders
	 * the user turn from this event; enqueue time shows the text only in the
	 * queue panel, so the chat order matches what the model actually saw.
	 */
	emitQueuedUserTurn: (delivery: QueuedTurnDelivery) => void;
	emitNotice: (text: string) => void;
	/** The active session's id; a batch taken for a fresh prompt is stamped with it. */
	currentSessionId?: () => string | null;
	/** What became of an entry; recording only, never consulted. */
	onEvent?: (event: QueueEvent) => void;
	/**
	 * True when steering triage is enabled with a bound typed (`kind === "systemone"`) engine, so a newly arriving
	 * unpinned steer during an active wait gets one bounded non-resetting grace window for 0ms triage before waking.
	 */
	shouldDelayMailWake?: () => boolean;
	/** Override for the non-resetting System One triage grace cap (default 400ms). */
	mailWakeGraceMs?: number;
	/** Late-bound `ChatLoop.submit`; wired by the loop after API construction. */
	submit: (
		text: string,
		options?: {
			requestContinuation?: boolean;
			workingContextPaths?: ReadonlyArray<string>;
			origin?: string;
			operatorAuthored?: boolean;
			queued?: QueuedChatMessage;
			queuedBatch?: PromptBatch;
			display?: NonNullable<QueuedChatMessage["display"]>;
			constraints?: TurnConstraints;
		},
	) => Promise<void>;
	now?: () => number;
}

/** A host message waiting for the next tool-batch boundary (X6), with the rule that emitted it. */
interface QueuedHostMessage {
	text: string;
	source: HostInsertSource;
	rule?: string;
}

/** User texts the loop persisted itself while their prompt runs, so the engine's echo of them is not a second row. */
function createPersistedEchoes(): {
	consume(text: string): boolean;
	mark(text: string, prompt: () => Promise<void>): Promise<void>;
	clear(): void;
} {
	const texts: string[] = [];
	const drop = (text: string): boolean => {
		const idx = texts.indexOf(text);
		if (idx < 0) return false;
		texts.splice(idx, 1);
		return true;
	};
	return {
		consume: drop,
		async mark(text, prompt) {
			texts.push(text);
			try {
				await prompt();
			} finally {
				drop(text);
			}
		},
		clear: () => {
			texts.length = 0;
		},
	};
}

interface TurnQueues {
	/** `front` puts the entry at the head of the queue: a send-now the operator chose to wait with. Null when nothing is running. */
	steer(text: string, display?: QueuedChatMessage["display"], options?: QueueEnqueueOptions): QueuedChatMessage | null;
	queueFollowUp(
		text: string,
		display?: QueuedChatMessage["display"],
		options?: QueueEnqueueOptions,
	): QueuedChatMessage | null;
	queuedMessages(): QueuedMessagesSnapshot;
	/**
	 * A host-framed message for the running turn (X6): it waits for the next tool-batch boundary that carries the run
	 * on, where the turn runtime takes it ({@link takeHostMessages}) and appends it as a host insert, and is dropped
	 * when the run ends first. It never reaches the engine's steering queue, is never shown in the queue panel, never
	 * counts as a pending steer (so it never interrupts a running tool) and never starts a user turn. False when
	 * nothing is running or the same text already waits.
	 */
	queueHostMessage(text: string, source: HostInsertSource, rule?: string): boolean;
	/**
	 * Messages agents addressed to main on the agent ledger (spec 5.3). They wait on the host lane and reach the
	 * running turn as one labelled peer-data block per boundary, at most 2 KiB, with the rest counted; each entry at
	 * most once. Nothing is accepted while no run is going, so they never start a turn: they stay on the board.
	 * Returns how many were offered to the lane, 0 when none was.
	 */
	queuePeerData(deliveries: readonly LedgerDelivery[]): number;
	/** The host messages waiting for this boundary, in queue order; taking them empties the lane. */
	takeHostMessages(): QueuedHostMessage[];
	/** Copies of the entries still in PanCode's hands, in delivery order. */
	entries(): QueuedChatMessage[];
	/**
	 * Identity-stable read-only snapshot of operator messages currently pending delivery: detached fresh prompts in
	 * take order, engine in-flight entries in delivery order, then actionable queue entries in queue order, deduped by
	 * `id`. Peer/origin entries are excluded.
	 */
	pendingOperatorMessages(): readonly PendingOperatorMessage[];
	/**
	 * Retire detached fresh-prompt preview IDs after durable commit or unstarted abandonment. Returns true when at
	 * least one detached entry was dropped; when `notify` is set, emits a queue update so views repaint.
	 */
	finishPendingDelivery(ids: readonly string[], options?: { notify?: boolean }): boolean;
	/** True while a next-slot message is queued or handed over but not yet injected. */
	hasPendingSteer(): boolean;
	/** Cooperative wait-yield channel for pure waiting tools; driven strictly by unheld `steer` entries. */
	readonly operatorMail: OperatorMailChannel;
	/** Foreground command-stop channel for explicit urgent creator or operator mail. */
	readonly commandInterrupt: CommandInterruptChannel;
	/** True while at least one supported waiting tool is subscribed to `operatorMail`. */
	hasActiveWaiter(): boolean;
	/** Called when a triage round settles: wakes waiting tools at once if an unheld steer remains, else drops grace. */
	notifyTriageSettled(): void;
	removeEntry(id: string, reason?: QueueRemovalReason): QueuedChatMessage | null;
	/** Move one entry up (-1) or down (+1); false when it cannot move. */
	moveEntry(id: string, delta: -1 | 1): boolean;
	/** The operator's own choice of slot; pins the entry against producers. */
	setEntryKind(id: string, kind: QueuedMessageKind): boolean;
	/** A producer's advisory labels, and a new kind unless the operator pinned the entry. */
	relabel(id: string, labels: Readonly<Record<string, string>>, kind?: QueuedMessageKind): boolean;
	/**
	 * Rewrite a queued operator entry in place. It keeps its durable id and position and takes a new `#n`; the old
	 * one stands as a `replaced` tombstone in the next frame. An entry whose text was expanded (a display or inlined
	 * paths) needs the re-expansion. Labelling newly referenced paths for information flow is the caller's job, as at
	 * enqueue.
	 */
	editEntry(id: string, nextText: string, expansion?: QueueEntryExpansion): QueueEditResult;
	/** The operator's pin against producers, without changing the slot; false for a machine or template entry. */
	pinEntry(id: string, pinned: boolean): boolean;
	/**
	 * Drain PanCode's queue, the in-flight list and both engine queues. Returns the
	 * operator's entries for the caller to restore; machine-origin entries are
	 * retired with a notice and never returned.
	 */
	clearQueuedMirror(): QueuedChatMessage[];
	/**
	 * Copies of exactly the entries {@link clearQueuedMirror} would return right now, in-flight ones included, without
	 * draining anything, so a caller can refuse a clear it could not hand back whole.
	 */
	restorableQueued(): QueuedChatMessage[];
	/**
	 * Hand next-slot entries to the engine after a tool batch, before Pi polls.
	 * At the run's final turn with nothing left to steer, end-of-turn entries
	 * go to the follow-up queue instead, so the loop carries the run on with them.
	 */
	handOverAtFinishTurn(final: boolean): void;
	/** Hand next-slot entries typed during a long preparation to the loop's second poll. */
	handOverAfterPrepareNextTurn(): void;
	/**
	 * Just before `agent.prompt`: release a hold the new prompt answers. `keepOperatorHold` is for a prompt the operator
	 * did not type (a job, a peer, a continuation), which must not deliver what an operator stop told them was held.
	 * `deliverPendingSteers` is for a separately submitted fresh prompt (not itself queued mail): the unheld next-slot
	 * entries go to the engine now, as one framed batch, so they accompany it at the opening poll.
	 */
	handOverBeforePrompt(
		agent: EngineAgent,
		options?: { keepOperatorHold?: boolean; deliverPendingSteers?: boolean },
	): void;
	/**
	 * Take the leading operator run as one framed batch for a fresh prompt (Alt+S with an empty draft). Null unless the
	 * head of the queue is an operator entry, and, given `expectedHeadId`, unless it is still that entry.
	 */
	takeLeadingBatch(expectedHeadId?: string): PromptBatch | null;
	/**
	 * A prompt carrying this batch never started: its members and tombstones return to the head of the queue.
	 * `holdOperator`: an operator stop arrived while the prompt waited, so the returned entries stay held for the
	 * operator, even when an earlier settle already released an empty queue.
	 */
	requeueUnstartedBatch(batch: PromptBatch, options?: { holdOperator?: boolean }): void;
	/** Bumped on every change to membership, order, text, kind or pin. */
	generation(): number;
	/**
	 * The run was cancelled. Messages the engine was handed but never injected
	 * come back to the head of the queue. An interrupt holds the queue for the
	 * prompt that follows. A job cancellation preserves every entry for the
	 * settle path (#411). `settle` (a loop-guard or tool-budget stop) does the
	 * same for the operator's entries and retires machine-origin ones. Any other
	 * cancel is an operator stop: it sends nothing, retires machine-origin
	 * entries and holds the operator's until they act (#447).
	 */
	onRunCancelled(options: { hold: boolean; preserve?: boolean; settle?: boolean }): void;
	/** A prompt carrying this entry never started: the entry returns to the head of the queue. */
	requeueUnstarted(entry: QueuedChatMessage, options?: { holdOperator?: boolean }): void;
	/** Say what a session change took unsent, for an entry no longer in the queue. */
	reportDropped(entries: ReadonlyArray<QueuedChatMessage>): void;
	/**
	 * The submit that owned the session ended. A prompt that never started
	 * leaves any queue held, and a held queue is announced here, after the stream
	 * closed, so the notice cannot split the aborted assistant entry (#425).
	 */
	settleSubmit(promptStarted: boolean): void;
	/** True (and consumed) when the loop already persisted this exact user text. */
	consumePersistedEcho(text: string): boolean;
	markPersistedUserEcho(text: string, prompt: () => Promise<void>): Promise<void>;
	/** The engine injected this message: it leaves the queue panel and enters the transcript. Returns the batch it was. */
	acknowledgeInjected(message: AgentMessage, text: string): InFlightBatch | null;
	/**
	 * Stranded fallback: resubmit entries the run never took as a fresh prompt; true when one was sent. Hand-over
	 * happens at `finishTurn`, so a message can still be left behind only when it arrived after the run's final turn
	 * settled or when that turn ended in an error or an abort, where nothing is handed over. The leading contiguous
	 * operator run becomes one framed fresh prompt, which the commit emits once to the transcript; a peer or template
	 * head goes alone and unframed, as before. A held queue (an interrupt is about to prompt, or the operator stopped
	 * the run) waits instead, except for messages typed after that stop: they go out as the prompt they would have been
	 * had the tool died sooner, and entries held before the stop are never members.
	 */
	resubmitStranded(): Promise<boolean>;
	resubmitRequestContinuation(): Promise<void>;
	/** `keepOperator`: the session did not change (a local shell line, a /tree move), so the operator's entries stay held. */
	reset(options?: { keepOperator?: boolean }): void;
}

/** The queue's records: what became of each entry for `onEvent`, and the notices a retirement or a drop says. */
function createQueueRecords(
	deps: Pick<TurnQueuesDeps, "onEvent" | "emitNotice" | "emitQueueDropped">,
	queuedAt: WeakMap<QueuedChatMessage, number>,
) {
	const report = (event: QueueEvent): void => {
		try {
			deps.onEvent?.(event);
		} catch {
			// Recording never costs the queue operation it describes.
		}
	};
	const waited = (entry: QueuedChatMessage): number => performance.now() - (queuedAt.get(entry) as number);
	const removed = (
		entries: ReadonlyArray<QueuedChatMessage>,
		reason: QueueRemovalReason,
		redact = reason === "removed",
	): void => {
		// A withdrawal's words never leave the queue, not even in its own record.
		for (const entry of entries)
			report({
				type: "removed",
				entry: redact ? withdrawnView(entry) : { ...entry },
				reason,
				waitedMs: waited(entry),
			});
	};

	/**
	 * A machine-origin entry that leaves the queue unrun is retired, never
	 * restored: its sender was told it was accepted, and its text is not the
	 * operator's to find in the composer and send as their own. The transcript
	 * says what was dropped and why, which is the only place the sender can
	 * still read it. `redact`: the operator deleted it, so its record carries no words (the notice still names it).
	 */
	const retire = (entries: ReadonlyArray<QueuedChatMessage>, why: string, redact = false): void => {
		removed(entries, "cancelled", redact);
		for (const entry of entries) {
			deps.emitNotice(`[PanCode] ${entry.origin} was accepted into the queue and dropped unrun: ${why}.`);
		}
	};
	const reportDropped = (entries: ReadonlyArray<QueuedChatMessage>): void => {
		if (entries.length === 0) return;
		removed(entries, "cancelled");
		const texts = entries.map((entry) => entry.text);
		if (deps.emitQueueDropped) deps.emitQueueDropped(texts);
		else deps.emitNotice(`[PanCode] the session changed; not sent: ${texts.join(" | ")}`);
	};

	const reportReturned = (entries: ReadonlyArray<QueuedChatMessage>, why: QueueReturnReason): void => {
		for (const entry of entries) report({ type: "returned", entry: { ...entry }, why });
	};
	return { report, waited, removed, retire, reportDropped, reportReturned };
}

const MAIL_WAKE_GRACE_MS = 400;

/**
 * Cooperative wait-yield controller for pending unheld `steer` mail: the operator's own, and agent mail the mail seam
 * steers (`wakesWaits`), which is pinned and so never waits out the grace.
 * Wakes waiters immediately (0ms) unless triage is enabled on a bound typed (`kind === "systemone"`) engine
 * and a new unpinned steer arrives during an active wait, in which case one independent non-resetting 400ms
 * grace cap bounds the wait while 0ms-triggered triage decides whether to demote or keep it.
 */
function createOperatorMailController(deps: {
	hasPendingSteer: () => boolean;
	shouldDelayWake?: () => boolean;
	graceMs?: number;
}) {
	const waiters = new Set<() => void>();
	let graceTimer: ReturnType<typeof setTimeout> | null = null;
	const clearGrace = (): void => {
		if (graceTimer !== null) {
			clearTimeout(graceTimer);
			graceTimer = null;
		}
	};
	const wakeNow = (): void => {
		clearGrace();
		if (!deps.hasPendingSteer() || waiters.size === 0) return;
		for (const notify of [...waiters]) {
			try {
				notify();
			} catch {
				// One waiter failing never blocks other waiting tools from waking.
			}
		}
	};
	const startGrace = (): void => {
		if (waiters.size === 0 || graceTimer !== null) return;
		graceTimer = setTimeout(() => {
			graceTimer = null;
			wakeNow();
		}, deps.graceMs ?? MAIL_WAKE_GRACE_MS);
		graceTimer.unref?.();
	};
	const channel: OperatorMailChannel = {
		hasPendingSteer: deps.hasPendingSteer,
		subscribe(onWake) {
			waiters.add(onWake);
			return () => {
				waiters.delete(onWake);
				if (waiters.size === 0) clearGrace();
			};
		},
	};
	return {
		channel,
		hasActiveWaiter: () => waiters.size > 0,
		clearGrace,
		syncGrace: () => {
			if (!deps.hasPendingSteer()) clearGrace();
		},
		wakeNow,
		onSteerArrival: (pinned: boolean) => {
			if (waiters.size === 0) return;
			if (pinned || deps.shouldDelayWake?.() !== true) wakeNow();
			else startGrace();
		},
		onTriageSettled: () => {
			if (graceTimer === null) return;
			clearGrace();
			if (deps.hasPendingSteer()) wakeNow();
		},
	};
}

/**
 * Foreground command-stop channel backed by a private `WeakSet` of owned machine steers, so stop authority never
 * leaks into serialized queue payloads and disappears automatically if the entry is withdrawn or injected.
 */
function createCommandInterruptController(deps: {
	isUnheld: () => boolean;
	hasMatchingEntry: (predicate: (entry: QueuedChatMessage) => boolean) => boolean;
}) {
	const marked = new WeakSet<QueuedChatMessage>();
	const subscribers = new Set<() => void>();
	const isMarkedSteer = (entry: QueuedChatMessage): boolean =>
		entry.kind === "steer" && entry.constraints === undefined && entry.origin !== undefined && marked.has(entry);
	const pending = (): boolean => deps.isUnheld() && deps.hasMatchingEntry(isMarkedSteer);
	const channel: CommandInterruptChannel = {
		pending,
		subscribe(onInterrupt) {
			subscribers.add(onInterrupt);
			return () => {
				subscribers.delete(onInterrupt);
			};
		},
	};
	return {
		channel,
		mark(entry: OwnedQueuedMessage): void {
			if (entry.kind === "steer" && entry.constraints === undefined && entry.origin !== undefined) marked.add(entry);
		},
		onSteerArrival(entry: OwnedQueuedMessage): void {
			if (!isMarkedSteer(entry) || !pending() || subscribers.size === 0) return;
			for (const notify of [...subscribers]) {
				try {
					notify();
				} catch {
					// One subscriber failing never stops other foreground commands from receiving the interrupt.
				}
			}
		},
	};
}

/** Host messages and peer-data blocks waiting for the next tool-batch boundary; never part of the operator queue. */
function createHostLane(state: TurnQueuesState) {
	const hostQueue: QueuedHostMessage[] = [];
	const peerData = createPeerDataInbox({ board: "read the rest with the ledger tool, action read" });
	return {
		drop(): void {
			hostQueue.length = 0;
			peerData.clear();
		},
		queueHostMessage(text: string, source: HostInsertSource, rule?: string): boolean {
			if (text.trim().length === 0 || !state.streaming || !state.runtime) return false;
			if (hostQueue.some((entry) => entry.text === text)) return false;
			hostQueue.push({ text, source, ...(rule !== undefined ? { rule } : {}) });
			return true;
		},
		queuePeerData(deliveries: readonly LedgerDelivery[]): number {
			if (deliveries.length === 0 || !state.streaming || !state.runtime) return 0;
			peerData.push(deliveries);
			return deliveries.length;
		},
		takeHostMessages(): QueuedHostMessage[] {
			const block = peerData.take();
			if (block !== null) hostQueue.push({ text: block, source: "peer-data" });
			return hostQueue.splice(0, hostQueue.length);
		},
	};
}

/** Detached display projection kept while a fresh prompt waits on cancel settlement or preflight. */
interface DetachedOperatorEntry {
	readonly id: string;
	readonly kind: QueuedMessageKind;
	readonly text: string;
	readonly note?: string;
}

/** Project one operator entry into its immutable pending-delivery view. */
function projectPendingOperator(
	entry: Pick<QueuedChatMessage, "id" | "kind" | "text" | "display">,
	held: boolean,
): PendingOperatorMessage {
	const text = entry.display?.text ?? entry.text;
	const note = entry.display?.note;
	return Object.freeze({
		id: entry.id,
		kind: entry.kind,
		text,
		...(note !== undefined ? { note } : {}),
		held,
	});
}

/**
 * Owns the read-only pending-operator snapshot and the detached display map for operator entries extracted from the
 * editable queue for fresh-prompt delivery. Keeps the same array reference while unchanged so streamed frames stay O(1).
 */
function createPendingOperatorView() {
	const detached = new Map<string, DetachedOperatorEntry>();
	let cached: readonly PendingOperatorMessage[] | null = null;
	const invalidate = (): void => {
		cached = null;
	};
	const detach = (entries: ReadonlyArray<QueuedChatMessage>): void => {
		let changed = false;
		for (const entry of entries) {
			if (entry.origin !== undefined) continue;
			const text = entry.display?.text ?? entry.text;
			const note = entry.display?.note;
			detached.set(entry.id, {
				id: entry.id,
				kind: entry.kind,
				text,
				...(note !== undefined ? { note } : {}),
			});
			changed = true;
		}
		if (changed) cached = null;
	};
	const finish = (ids: ReadonlyArray<string>): boolean => {
		let dropped = false;
		for (const id of ids) {
			if (detached.delete(id)) dropped = true;
		}
		if (dropped) cached = null;
		return dropped;
	};
	const clear = (): void => {
		detached.clear();
		cached = null;
	};
	const snapshot = (
		inFlight: ReadonlyArray<QueuedChatMessage>,
		queue: ReadonlyArray<QueuedChatMessage>,
		isHeld: (entry: QueuedChatMessage) => boolean,
	): readonly PendingOperatorMessage[] => {
		if (cached !== null) return cached;
		const items: PendingOperatorMessage[] = [];
		const seen = new Set<string>();
		for (const entry of detached.values()) {
			if (seen.has(entry.id)) continue;
			seen.add(entry.id);
			items.push(
				Object.freeze({
					id: entry.id,
					kind: entry.kind,
					text: entry.text,
					...(entry.note !== undefined ? { note: entry.note } : {}),
					held: false,
				}),
			);
		}
		for (const entry of inFlight) {
			if (entry.origin !== undefined || seen.has(entry.id)) continue;
			seen.add(entry.id);
			items.push(projectPendingOperator(entry, false));
		}
		for (const entry of queue) {
			if (entry.origin !== undefined || seen.has(entry.id)) continue;
			seen.add(entry.id);
			items.push(projectPendingOperator(entry, isHeld(entry)));
		}
		cached = Object.freeze(items);
		return cached;
	};
	return { invalidate, detach, finish, clear, snapshot };
}

/** Construct a queue-owned entry, preserving continued identity when re-enqueuing an extracted entry. */
function buildOwnedEntry(
	text: string,
	kind: QueuedMessageKind,
	sequence: number,
	nextShortId: () => number,
	now: () => number,
	display?: QueuedChatMessage["display"],
	options?: QueueEnqueueOptions,
): OwnedQueuedMessage {
	const paths = options?.referencedPaths ?? [];
	// Unique across sessions: the id is the join key between the steer site's
	// reading of this entry and the outcome rows written when it leaves.
	return {
		id: options?.continues?.id ?? `steer_${randomUUID().slice(0, 8)}_${sequence}`,
		text,
		kind,
		enqueuedAt: options?.continues?.enqueuedAt ?? now(),
		shortId: options?.continues?.shortId ?? nextShortId(),
		originalKind: options?.continues?.originalKind ?? kind,
		revision: options?.continues?.revision ?? 1,
		...(options?.continues?.pinned !== undefined ? { pinned: options.continues.pinned } : {}),
		...(display ? { display } : {}),
		...(paths.length > 0 ? { referencedPaths: [...paths] } : {}),
		...(options?.origin !== undefined ? { origin: options.origin, pinned: true } : {}),
		...(options?.origin !== undefined && options?.operatorAuthored === true ? { operatorAuthored: true } : {}),
		...(options?.wakesWaits === true ? { wakesWaits: true } : {}),
		...(options?.constraints !== undefined ? { constraints: options.constraints, pinned: true } : {}),
	};
}

/** True when an entry carries machine/peer provenance rather than being a local operator message. */
function fromMachine(entry: QueuedChatMessage): boolean {
	return entry.origin !== undefined;
}

/** True when a queued entry wakes waiting tools under the cooperative operator-mail channel. */
function isUnheldOperatorSteer(entry: QueuedChatMessage): boolean {
	return (
		entry.kind === "steer" &&
		entry.constraints === undefined &&
		(entry.origin === undefined || entry.operatorAuthored === true || entry.wakesWaits === true)
	);
}

/** Owns the queue's interrupt/operator hold state, post-stop arrivals, hold announcements, and hold/release records. */
function createHoldState(
	queue: readonly OwnedQueuedMessage[],
	deps: Pick<TurnQueuesDeps, "emitQueueHeld" | "emitNotice">,
	report: (event: QueueEvent) => void,
) {
	// The queue waits instead of being resubmitted by the cancelled run's settle:
	// for the fresh prompt an interrupt is about to send, or for the operator to
	// act after a stop.
	let heldFor: "interrupt" | "operator" | null = null;
	// Typed after the operator stop, while the run was still dying. It answers the
	// stop instead of preceding it, so the settle sends it (#447).
	let typedAfterStop = new WeakSet<QueuedChatMessage>();
	// Entries a hold was already reported for, so a second Esc reports nothing new and a release knows what it frees.
	let reportedHeld = new WeakSet<QueuedChatMessage>();
	let announcedHeld = 0;

	return {
		get mode(): "interrupt" | "operator" | null {
			return heldFor;
		},
		set mode(next: "interrupt" | "operator" | null) {
			heldFor = next;
		},
		isTypedAfterStop: (entry: QueuedChatMessage): boolean => typedAfterStop.has(entry),
		markTypedAfterStop(entry: QueuedChatMessage): void {
			typedAfterStop.add(entry);
		},
		clearTypedAfterStop(): void {
			typedAfterStop = new WeakSet();
		},
		isOperatorHeld: (entry: QueuedChatMessage): boolean => heldFor === "operator" && !typedAfterStop.has(entry),
		resetAnnounced(): void {
			announcedHeld = 0;
		},
		reportHeld(why: QueueHoldReason): void {
			for (const entry of queue) {
				if (reportedHeld.has(entry)) continue;
				reportedHeld.add(entry);
				report({ type: "held", entry: { ...entry }, why });
			}
		},
		reportReleased(): void {
			for (const entry of queue) if (reportedHeld.has(entry)) report({ type: "released", entry: { ...entry } });
			reportedHeld = new WeakSet();
		},
		// A count already announced stays quiet: a second Esc or a job's settle adds nothing.
		announceHeld(): void {
			if (heldFor !== "operator" || announcedHeld === queue.length) return;
			announcedHeld = queue.length;
			if (deps.emitQueueHeld) deps.emitQueueHeld(queue.length);
			else deps.emitNotice(heldQueueNotice(queue.length));
		},
	};
}

/** Build an engine user message stamped with the current queue clock. */
function toAgentMessage(text: string, now: () => number): AgentMessage {
	return { role: "user", content: text, timestamp: now() } as AgentMessage;
}

/**
 * Restore queue-owned fields on an entry handed back from outside the queue (preserving object identity for weak maps).
 */
function ensureOwnedEntry(
	entry: QueuedChatMessage,
	nextShortId: () => number,
	queuedAt: WeakMap<QueuedChatMessage, number>,
): OwnedQueuedMessage {
	entry.shortId ??= nextShortId();
	entry.originalKind ??= entry.kind;
	entry.revision ??= 1;
	if (!queuedAt.has(entry)) queuedAt.set(entry, performance.now());
	return entry as OwnedQueuedMessage;
}

export function createTurnQueues(deps: TurnQueuesDeps): TurnQueues {
	const { state } = deps;
	const now = deps.now ?? (() => Date.now());
	const sessionOf = (): string | null => deps.currentSessionId?.() ?? null;
	const queuedAt = new WeakMap<QueuedChatMessage, number>();
	const {
		report,
		waited,
		removed,
		retire,
		reportDropped: emitDropped,
		reportReturned,
	} = createQueueRecords(deps, queuedAt);
	// Entries still in PanCode's hands, in delivery order.
	const queue: OwnedQueuedMessage[] = [];
	// Entries handed to the engine and not yet injected. Pi polls right after
	// each hand-over, so this is normally empty between slots; a cancel between
	// the two puts them back.
	const inFlight: OwnedQueuedMessage[] = [];
	const pending = createPendingOperatorView();
	const echoes = createPersistedEchoes();
	const holdState = createHoldState(queue, deps, report);
	let sequence = 0;
	// `#n` is session-monotonic: a cancel or a new turn never reuses one.
	let shortIdSeq = 0;
	let queueGeneration = 0;
	let batchSeq = 0;
	// Withdrawn and edited entries waiting to stand in the next frame, sorted by `#n`.
	const tombstones = createTombstoneShelf();
	// Batches handed to the engine and not yet injected; `inFlight` holds their members flat.
	const handed = createHandedBatches();
	const nextBatchId = (): string => `batch_${++batchSeq}`;
	// Host messages waiting for the next tool-batch boundary.
	const host = createHostLane(state);
	const mail = createOperatorMailController({
		hasPendingSteer: () =>
			holdState.mode === null && (queue.some(isUnheldOperatorSteer) || inFlight.some(isUnheldOperatorSteer)),
		...(deps.shouldDelayMailWake !== undefined ? { shouldDelayWake: deps.shouldDelayMailWake } : {}),
		...(deps.mailWakeGraceMs !== undefined ? { graceMs: deps.mailWakeGraceMs } : {}),
	});
	const cmdInterrupt = createCommandInterruptController({
		isUnheld: () => holdState.mode === null,
		hasMatchingEntry: (predicate) => queue.some(predicate) || inFlight.some(predicate),
	});
	const notifySteerArrival = (entry: OwnedQueuedMessage): void => {
		if (holdState.mode === null && isUnheldOperatorSteer(entry)) mail.onSteerArrival(entry.pinned === true);
		cmdInterrupt.onSteerArrival(entry);
	};

	const emitQueueUpdate = (): void => {
		deps.emitQueueUpdateEvent(queue.map((entry) => ({ ...entry })));
	};
	const publishChange = (): void => {
		queueGeneration += 1;
		pending.invalidate();
		emitQueueUpdate();
	};
	const reportDropped = (entries: ReadonlyArray<QueuedChatMessage>): void => {
		pending.finish(entries.map((entry) => entry.id));
		emitDropped(entries);
	};

	// Enqueue does not write a durable transcript row: the live preview tail
	// reflects pending operator messages until injection or fresh-prompt commit.
	const enqueue = (
		text: string,
		kind: QueuedMessageKind,
		display?: QueuedChatMessage["display"],
		options?: QueueEnqueueOptions,
	): QueuedChatMessage | null => {
		// The payload crosses to the model exactly as it was submitted; only the
		// emptiness test reads a trimmed copy. A queued turn that shortened its own
		// text here would land in the ledger disagreeing with the expansion that
		// produced it, which is the same defect the persisted echo had (issue #244).
		if (text.trim().length === 0 || !state.streaming || !state.runtime) return null;
		sequence += 1;
		const entry = buildOwnedEntry(text, kind, sequence, () => ++shortIdSeq, now, display, options);
		if (options?.continues?.id !== undefined) pending.finish([options.continues.id]);
		queuedAt.set(entry, performance.now());
		if (options?.interruptCommand === true) cmdInterrupt.mark(entry);
		if (holdState.mode === "operator" && options?.origin === undefined) holdState.markTypedAfterStop(entry);
		if (options?.front === true) queue.unshift(entry);
		else queue.push(entry);
		publishChange();
		report({ type: "queued", entry: { ...entry } });
		notifySteerArrival(entry);
		return { ...entry };
	};

	const find = (id: string): number => queue.findIndex((entry) => entry.id === id);
	const owned = (entry: QueuedChatMessage): OwnedQueuedMessage => ensureOwnedEntry(entry, () => ++shortIdSeq, queuedAt);

	/** Hand every entry of `kind` to the engine; returns how many went. */
	const handOver = (agent: EngineAgent, kind: QueuedMessageKind, point: QueueDeliveryPoint): number => {
		const due = queue.filter((entry) => entry.kind === kind && entry.constraints === undefined);
		if (due.length === 0) return 0;
		for (const entry of due) queue.splice(queue.indexOf(entry), 1);
		// Each contiguous operator run is one framed message; pending tombstones ride the first frame only.
		let framedOnce = false;
		for (const run of deliveryRuns(due)) {
			const head = run[0];
			if (!head) continue;
			const operator = isOperatorEntry(head);
			const batch = operator
				? buildOperatorBatch(run, framedOnce ? [] : tombstones.take(), now(), kind, nextBatchId())
				: peerBatch(head, kind, nextBatchId());
			if (operator) framedOnce = true;
			const message = toAgentMessage(batch.renderedText, now);
			handed.hand(message, batch);
			inFlight.push(...run);
			if (kind === "steer") agent.steer(message);
			else agent.followUp(message);
			for (const entry of run) report({ type: "delivered", entry: { ...entry }, point, waitedMs: waited(entry) });
		}
		mail.syncGrace();
		publishChange();
		return due.length;
	};

	// A peer or template head of a stranded queue goes alone and unframed. Peers keep their pre-preflight
	// announcement; originless entries (constrained templates) stay in the detached preview until submit-commit emits.
	const resubmitSingle = async (first: OwnedQueuedMessage, at: number, afterStop: boolean): Promise<boolean> => {
		queue.splice(at, 1);
		tombstones.clear();
		if (first.origin === undefined) pending.detach([first]);
		const riding = queue.filter((entry) => entry.constraints === undefined).length;
		publishChange();
		deps.emitNotice(strandedNotice(afterStop, riding, first));
		if (first.origin !== undefined) {
			deps.emitQueuedUserTurn(deliveryOf(peerBatch(first, first.kind, nextBatchId())));
		}
		removed([first], "resubmitted");
		await deps.submit(first.text, singleResubmitOptions(first));
		return true;
	};

	// A prompt that never started: its entries return to the head of the queue.
	const requeueAtHead = (entries: OwnedQueuedMessage[], holdOperator: boolean | undefined): void => {
		pending.finish(entries.map((entry) => entry.id));
		queue.unshift(...entries);
		if (holdOperator === true) {
			// An operator stop arrived while the prompt waited: an earlier settle may have released an empty queue, so the
			// returned entries are held again until the operator acts, and no peer prompt carries them meanwhile.
			holdState.mode = "operator";
			holdState.clearTypedAfterStop();
		}
		publishChange();
		reportReturned(entries, "prompt-not-started");
		if (holdOperator !== true) return;
		holdState.reportHeld("operator-stop");
		holdState.announceHeld();
	};

	/** Return entries handed to the engine that the settled run never injected so they are never lost or wiped. */
	const reclaimInFlight = (why: QueueReturnReason): boolean => {
		if (inFlight.length === 0) return false;
		reportReturned(inFlight, why);
		tombstones.restore(handed.drain());
		queue.unshift(...inFlight.splice(0, inFlight.length));
		state.runtime?.agent.clearAllQueues();
		mail.syncGrace();
		return true;
	};

	return {
		steer: (text, display, options) => enqueue(text, "steer", display, options),
		queueFollowUp: (text, display, options) => enqueue(text, "follow-up", display, options),
		queueHostMessage: host.queueHostMessage,
		queuePeerData: host.queuePeerData,
		takeHostMessages: host.takeHostMessages,
		queuedMessages(): QueuedMessagesSnapshot {
			return {
				steer: queue.filter((entry) => entry.kind === "steer").map((entry) => entry.text),
				followUp: queue.filter((entry) => entry.kind === "follow-up").map((entry) => entry.text),
			};
		},
		entries: () => queue.map((entry) => ({ ...entry })),
		pendingOperatorMessages: () => pending.snapshot(inFlight, queue, holdState.isOperatorHeld),
		finishPendingDelivery(ids, options) {
			const dropped = pending.finish(ids);
			if (dropped && options?.notify === true) emitQueueUpdate();
			return dropped;
		},
		hasPendingSteer: () =>
			queue.some((entry) => entry.kind === "steer") || inFlight.some((entry) => entry.kind === "steer"),
		operatorMail: mail.channel,
		commandInterrupt: cmdInterrupt.channel,
		hasActiveWaiter: mail.hasActiveWaiter,
		notifyTriageSettled: mail.onTriageSettled,
		removeEntry(id, reason = "removed") {
			const idx = find(id);
			if (idx < 0) return null;
			// Moving an entry to the editor or sending it now makes its text the
			// operator's own submission; a machine prompt can only be deleted.
			if (queue[idx]?.origin !== undefined && (reason === "to-editor" || reason === "sent-now")) return null;
			const [entry] = queue.splice(idx, 1);
			if (entry && reason === "removed" && !fromMachine(entry)) {
				tombstones.restore([{ shortId: entry.shortId, enqueuedAt: entry.enqueuedAt, status: "withdrawn" }]);
			}
			if (entry && reason === "sent-now" && !fromMachine(entry)) {
				pending.detach([entry]);
			}
			mail.syncGrace();
			publishChange();
			// Only PanCode itself removes an entry as cancelled: the mail seam withdrawing a task whose deadline passed.
			const why = reason === "cancelled" ? "PanCode withdrew it" : "the operator removed it";
			// A machine entry leaves without retiring when it was not dropped unrun by the operator or PanCode:
			// "resubmitted" re-queues it as a fresh prompt, "taken" hands it over mid-turn through the agents inbox,
			// and "withdrawn" takes it back because its sender withdrew it (with its own notice) or a waiting-mail notice
			// was replaced.
			if (entry && fromMachine(entry) && reason !== "resubmitted" && reason !== "taken" && reason !== "withdrawn") {
				retire([entry], why, reason === "removed");
			} else if (entry) removed([entry], reason);
			return entry ?? null;
		},
		moveEntry(id, delta) {
			const idx = find(id);
			const target = idx + delta;
			if (idx < 0 || target < 0 || target >= queue.length) return false;
			const [entry] = queue.splice(idx, 1);
			if (!entry) return false;
			queue.splice(target, 0, entry);
			publishChange();
			return true;
		},
		setEntryKind(id, kind) {
			const entry = queue[find(id)];
			// A machine prompt stays a follow-up: it is never a steer, whoever asks. A
			// template's turn stays one too: its limits cannot bind a steer.
			if (!entry || fromMachine(entry) || entry.constraints !== undefined) return false;
			entry.kind = kind;
			entry.pinned = true;
			entry.revision += 1;
			publishChange();
			report({ type: "relabeled", entry: { ...entry }, by: "operator" });
			if (kind === "steer") mail.wakeNow();
			else mail.syncGrace();
			return true;
		},
		relabel(id, labels, kind) {
			const entry = queue[find(id)];
			if (!entry) return false;
			const previousKind = entry.kind;
			// Replaced, not merged: a later label verdict must not inherit the confidence an earlier round recorded.
			entry.labels = { ...labels };
			if (kind !== undefined && entry.pinned !== true) entry.kind = kind;
			publishChange();
			report({ type: "relabeled", entry: { ...entry }, by: "producer" });
			if (entry.kind === "steer" && previousKind !== "steer") mail.wakeNow();
			else mail.syncGrace();
			return true;
		},
		editEntry(id, nextText, expansion) {
			const entry = queue[find(id)];
			const refused = editRefusal(entry, nextText, expansion);
			if (refused !== null || !entry) return { ok: false, reason: refused ?? "not-found" };
			const oldShortId = entry.shortId;
			entry.shortId = ++shortIdSeq;
			tombstones.restore([
				{ shortId: oldShortId, enqueuedAt: entry.enqueuedAt, status: "replaced", replacedByShortId: entry.shortId },
			]);
			rewriteEntry(entry, expansion?.text ?? nextText, nextText, expansion);
			publishChange();
			report({ type: "edited", entry: { ...entry }, replacedShortId: oldShortId });
			notifySteerArrival(entry);
			return { ok: true, entry: { ...entry } };
		},
		pinEntry(id, pinned) {
			const entry = queue[find(id)];
			if (!entry || fromMachine(entry) || entry.constraints !== undefined) return false;
			entry.pinned = pinned;
			entry.revision += 1;
			publishChange();
			report({ type: "relabeled", entry: { ...entry }, by: "operator" });
			if (pinned && entry.kind === "steer") mail.wakeNow();
			return true;
		},
		clearQueuedMirror(): QueuedChatMessage[] {
			const drained = [...inFlight.splice(0, inFlight.length), ...queue.splice(0, queue.length)];
			host.drop();
			mail.clearGrace();
			holdState.mode = null;
			holdState.resetAnnounced();
			handed.drain();
			tombstones.clear();
			queueGeneration += 1;
			pending.finish(drained.map((entry) => entry.id));
			pending.invalidate();
			if (state.runtime) {
				state.runtime.agent.clearAllQueues();
			}
			if (drained.length > 0) emitQueueUpdate();
			const restored = drained.filter((entry) => !fromMachine(entry));
			removed(restored, "restored");
			retire(drained.filter(fromMachine), "the queue was cleared");
			return restored;
		},
		restorableQueued(): QueuedChatMessage[] {
			return [...inFlight, ...queue].filter((entry) => !fromMachine(entry)).map((entry) => ({ ...entry }));
		},
		handOverAtFinishTurn(final) {
			// A host message rides only a boundary the run continues past; at its final turn it would carry a finished run on.
			if (final) host.drop();
			const agent = state.runtime?.agent;
			if (!agent || holdState.mode !== null) return;
			const steered = handOver(agent, "steer", "finish-turn");
			if (final && steered === 0) handOver(agent, "follow-up", "finish-turn");
		},
		handOverAfterPrepareNextTurn() {
			const agent = state.runtime?.agent;
			if (!agent || holdState.mode !== null) return;
			handOver(agent, "steer", "prepare-next-turn");
		},
		handOverBeforePrompt(agent, options) {
			// A host message belongs to the run that queued it; a new prompt starts past it.
			host.drop();
			const wasHeld = holdState.mode !== null;
			if (holdState.mode !== "operator" || options?.keepOperatorHold !== true) {
				if (holdState.mode !== null) {
					holdState.reportReleased();
					pending.invalidate();
				}
				holdState.mode = null;
				holdState.resetAnnounced();
			}
			// Unheld steers ride with a separately typed prompt as one framed batch at its opening poll (DESIGN §3.3).
			if (options?.deliverPendingSteers === true && !wasHeld && holdState.mode === null)
				handOver(agent, "steer", "prompt");
		},
		takeLeadingBatch(expectedHeadId) {
			// Strictly the head: a flush never skips a peer to send mail queued behind it.
			const head = queue[0];
			if (head === undefined || !isOperatorEntry(head)) return null;
			if (expectedHeadId !== undefined && head.id !== expectedHeadId) return null;
			const members = leadingOperatorSegment(queue, 0, () => true);
			for (const entry of members) queue.splice(queue.indexOf(entry), 1);
			const built = buildOperatorBatch(members, tombstones.take(), now(), dominantKind(members), nextBatchId());
			const batch: PromptBatch = { ...built, originSessionId: sessionOf() };
			pending.detach(members);
			mail.syncGrace();
			publishChange();
			removed(members, "sent-now");
			return batch;
		},
		requeueUnstartedBatch(batch, options) {
			tombstones.restore(batch.tombstones);
			requeueAtHead(batch.entries, options?.holdOperator);
		},
		generation: () => queueGeneration,
		onRunCancelled({ hold, preserve = false, settle = false }) {
			host.drop();
			mail.clearGrace();
			const changed = inFlight.length > 0 || queue.length > 0;
			reportReturned(inFlight, "run-cancelled");
			tombstones.restore(handed.drain());
			queue.unshift(...inFlight.splice(0, inFlight.length));
			queueGeneration += 1;
			if (!hold && !preserve) {
				const machine = queue.filter(fromMachine);
				for (const entry of machine) queue.splice(queue.indexOf(entry), 1);
				retire(machine, "the run was cancelled");
			}
			// Preservation must not clear an interrupt or a stop that already owns the queue (#411).
			if (hold) {
				holdState.mode = queue.length > 0 || state.streaming ? "interrupt" : null;
				holdState.reportHeld("interrupt");
			} else if (!preserve && !settle) {
				// Armed even with an empty queue: what arrives while the run dies must not
				// reach a hand-over, and the settle clears an arm that caught nothing.
				holdState.mode = queue.length > 0 || state.streaming ? "operator" : null;
				holdState.clearTypedAfterStop();
				holdState.reportHeld("operator-stop");
			}
			pending.invalidate();
			state.runtime?.agent.clearAllQueues();
			if (changed) emitQueueUpdate();
		},
		requeueUnstarted: (entry, options) => requeueAtHead([owned(entry)], options?.holdOperator),
		reportDropped,
		settleSubmit(promptStarted) {
			if (reclaimInFlight("run-cancelled")) publishChange();
			// Tombstones clear when a run settles, but survive a prompt that never started and requeued its batch.
			if (promptStarted || queue.length === 0) tombstones.clear();
			const heldBefore = holdState.mode;
			if (!promptStarted && queue.length > 0) {
				holdState.mode = "operator";
				// Whatever was said before, this attempt failed: say where the queue stands again.
				holdState.resetAnnounced();
				holdState.reportHeld("prompt-not-started");
			}
			if (queue.length === 0) {
				if (holdState.mode === "operator" || !promptStarted) holdState.mode = null;
				holdState.resetAnnounced();
				if (holdState.mode !== heldBefore) pending.invalidate();
				return;
			}
			if (holdState.mode !== heldBefore) pending.invalidate();
			// A message typed behind a stop that stayed held was not in the queue when the stop was reported.
			if (holdState.mode === "operator") holdState.reportHeld("operator-stop");
			holdState.announceHeld();
		},
		consumePersistedEcho: (text) => echoes.consume(text),
		markPersistedUserEcho: (text, prompt) => echoes.mark(text, prompt),
		acknowledgeInjected(message, text) {
			const batch = handed.take(message, text, inFlight);
			if (batch === undefined) {
				// Defensive: a text the engine produced from the queue without a
				// hand-over this module saw leaves the pending view and commits synchronously.
				const idx = queue.findIndex((candidate) => candidate.text === text);
				const entry = idx >= 0 ? queue.splice(idx, 1)[0] : undefined;
				if (!entry) return null;
				const fallback = soloBatch(entry, now(), nextBatchId());
				queueGeneration += 1;
				pending.invalidate();
				deps.emitQueuedUserTurn(deliveryOf(fallback));
				emitQueueUpdate();
				for (const member of fallback.entries) report({ type: "injected", entry: { ...member } });
				return fallback;
			}
			// Invalidate before emitting queued_user_turn so the delivery paint never shows both preview and committed row.
			pending.invalidate();
			deps.emitQueuedUserTurn(deliveryOf(batch));
			for (const entry of batch.entries) report({ type: "injected", entry: { ...entry } });
			return batch;
		},
		async resubmitStranded(): Promise<boolean> {
			if (reclaimInFlight("run-cancelled")) publishChange();
			if (holdState.mode === "interrupt") return false;
			const afterStop = holdState.mode === "operator";
			const start = holdState.mode === null ? 0 : queue.findIndex((entry) => holdState.isTypedAfterStop(entry));
			const head = start >= 0 ? queue[start] : undefined;
			if (!head) return false;
			state.continuation.dropRequest();
			state.runtime?.agent.clearAllQueues();
			if (!isOperatorEntry(head)) return resubmitSingle(head, start, afterStop);
			const admit = afterStop ? (entry: QueuedChatMessage) => holdState.isTypedAfterStop(entry) : () => true;
			const members = leadingOperatorSegment(queue, start, admit);
			for (const entry of members) queue.splice(queue.indexOf(entry), 1);
			const built = buildOperatorBatch(members, tombstones.take(), now(), dominantKind(members), nextBatchId());
			const batch: PromptBatch = { ...built, originSessionId: sessionOf() };
			pending.detach(members);
			// A queued template turn is never framed into another prompt; it waits for its own settle.
			const riding = queue.filter((entry) => entry.constraints === undefined).length;
			publishChange();
			deps.emitNotice(strandedNotice(afterStop, riding, head));
			removed(members, "resubmitted");
			const paths = unionReferencedPaths(members);
			await deps.submit(batch.renderedText, {
				queuedBatch: batch,
				display: { text: batch.displayText },
				...(paths.length > 0 ? { workingContextPaths: paths } : {}),
			});
			return true;
		},
		async resubmitRequestContinuation(): Promise<void> {
			if (!state.continuation.takeRequest()) return;
			await deps.submit("", { requestContinuation: true });
		},
		reset(options): void {
			const unsent = [...inFlight, ...queue];
			retire(unsent.filter(fromMachine), "the session was reset");
			const operator = unsent.filter((entry) => !fromMachine(entry));
			if (options?.keepOperator !== true) reportDropped(operator);
			else
				reportReturned(
					inFlight.filter((entry) => !fromMachine(entry)),
					"session-move",
				);
			queue.length = 0;
			inFlight.length = 0;
			pending.clear();
			handed.drain();
			tombstones.clear();
			if (options?.keepOperator !== true) shortIdSeq = 0;
			host.drop();
			mail.clearGrace();
			echoes.clear();
			holdState.mode = null;
			if (options?.keepOperator === true && operator.length > 0) {
				queue.push(...operator);
				holdState.mode = "operator";
				holdState.clearTypedAfterStop();
				holdState.reportHeld("session-move");
			} else holdState.resetAnnounced();
			publishChange();
		},
	};
}
