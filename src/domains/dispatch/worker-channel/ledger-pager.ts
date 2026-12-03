// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The orchestrator's ledger pager for one worker (protocol 3, spec 6.1).
 *
 * It holds a cursor into the worker's view and pulls from a page source, so
 * nothing waits in memory for a slow reader. A page is at most
 * LEDGER_PAGE_MAX_BYTES on the encoded line, flow sets ride once per page by
 * digest, and at most LEDGER_PAGES_IN_FLIGHT_MAX_BYTES of pages wait for the
 * worker's `ledger_cursor`. A page is written only while the stdin queue is
 * empty, so a cancel, permission or steer frame never waits behind a backlog of
 * pages. Nothing is resent: the cursor only moves forward.
 *
 * When the attempt binds a delivery, the messages a sent page addresses to
 * this seat ride the same page as `deliver[]` (spec 5.3). Each is selected
 * only once the page is certain to be written, and its bytes are reserved
 * inside the page bound before then.
 */

import type { LedgerWireEntry } from "../../../lib/worker-wire/agentives.js";
import type { LedgerDelivery } from "../../../lib/worker-wire/peer-data.js";
import {
	LEDGER_PAGE_MAX_BYTES,
	LEDGER_PAGES_IN_FLIGHT_MAX_BYTES,
	type LedgerAck,
	type LedgerPageSource,
	type WorkerLedgerDeltaFrame,
	type WorkerLedgerView,
} from "../../../lib/worker-wire/protocol.js";
import type { WorkerChannelScope } from "./scope.js";
import type { StdinLane } from "./stdin-lane.js";

/** What a dispatch attempt drives on its worker's ledger channel. */
export interface WorkerLedgerLink {
	/**
	 * Bind the view's source and start paging from its beginning; a second bind
	 * is ignored. `deliver` picks, at most once each, the messages of a sent
	 * page to hand this attempt as peer data (domains/agentives createPeerDelivery).
	 */
	attach(source: LedgerPageSource, deliver?: LedgerDeliverySelect): void;
	/** The source may have moved. False once this channel can carry no more pages. */
	wake(): boolean;
	/** Queue one proposal's answer for the next page. */
	ack(ack: LedgerAck): void;
	/** Highest ledger cursor the worker has confirmed via `ledger_cursor` so far. */
	confirmed?(): number;
}

export interface LedgerPager extends WorkerLedgerLink {
	/** The worker applied the oldest page in flight. */
	confirm(cursor: number): void;
	/** Try to write the next page; called on admission and whenever stdin drains. */
	pump(): void;
}

export type LedgerDeliverySelect = (entries: ReadonlyArray<LedgerWireEntry>) => LedgerDelivery[];

/** A page and the bytes its deliveries may add once they are selected. */
interface PendingPage {
	frame: WorkerLedgerDeltaFrame;
	reserve: number;
}

function lineBytes(value: unknown): number {
	return Buffer.byteLength(JSON.stringify(value), "utf8");
}

export type LedgerPagerScope = Pick<
	WorkerChannelScope,
	"isAlive" | "settled" | "abortStarted" | "closed" | "announceAccepted"
>;

export function createLedgerPager(
	scope: LedgerPagerScope,
	lane: Pick<StdinLane, "send" | "idle">,
	view: WorkerLedgerView,
): LedgerPager {
	let source: LedgerPageSource | null = null;
	let deliver: LedgerDeliverySelect | null = null;
	let cursor = 0;
	let confirmedCursor = 0;
	let acks: LedgerAck[] = [];
	const inFlight: Array<{ cursor: number; bytes: number }> = [];
	let inFlightBytes = 0;
	let dead = false;
	let pumping = false;

	const usable = (): boolean => !dead && scope.isAlive() && !scope.settled && !scope.abortStarted && !scope.closed;

	/** The next page, or null when nothing is owed. Advances the cursor over a span with nothing visible. */
	function nextPage(): PendingPage | null {
		let read: ReturnType<LedgerPageSource> = { head: cursor, entries: [], flows: new Map() };
		if (source !== null) {
			try {
				read = source(cursor);
			} catch {
				// The board could not be read; the next wake retries from the same cursor.
			}
		}
		const head = Math.max(cursor, read.head);
		if (read.entries.length === 0 && acks.length === 0) {
			cursor = head;
			return null;
		}
		const frame: WorkerLedgerDeltaFrame = { type: "ledger_delta", view, cursor: head, entries: [], flows: {}, acks };
		// The cursor is measured at its widest so the final line never grows past the estimate.
		let bytes = lineBytes(frame) + 1;
		// A delivery copies fields of its message entry, so it never outweighs that entry's line.
		const deliverKeyBytes = lineBytes({ deliver: [] });
		let reserve = 0;
		let reached = head;
		for (const entry of read.entries) {
			const digest = entry.flow;
			const set = digest === undefined ? undefined : read.flows.get(digest);
			// An entry whose set the source cannot produce would only be dropped by the worker; it is skipped here.
			if (digest !== undefined && set === undefined) continue;
			let cost = lineBytes(entry) + 1;
			const delivery =
				deliver !== null && entry.body.kind === "message" ? cost + (reserve === 0 ? deliverKeyBytes : 0) : 0;
			cost += delivery;
			const carriesSet = digest !== undefined && !(digest in frame.flows);
			if (carriesSet) cost += lineBytes(digest) + 1 + lineBytes(set) + 1;
			// One entry always fits a page: an entry line is bounded far below it.
			if (frame.entries.length > 0 && bytes + cost > LEDGER_PAGE_MAX_BYTES) {
				reached = frame.entries[frame.entries.length - 1]?.seq ?? cursor;
				break;
			}
			frame.entries.push(entry);
			if (carriesSet && set !== undefined) frame.flows[digest] = set;
			bytes += cost;
			reserve += delivery;
		}
		frame.cursor = reached;
		return { frame, reserve };
	}

	function pump(): void {
		if (pumping) return;
		pumping = true;
		try {
			while (usable() && scope.announceAccepted && lane.idle()) {
				const next = nextPage();
				if (next === null) return;
				const page = next.frame;
				if (inFlight.length > 0 && inFlightBytes + lineBytes(page) + 1 + next.reserve > LEDGER_PAGES_IN_FLIGHT_MAX_BYTES)
					return;
				const delivered = deliver === null || next.reserve === 0 ? [] : deliver(page.entries);
				if (delivered.length > 0) page.deliver = delivered;
				const bytes = lineBytes(page) + 1;
				if (!lane.send(page)) {
					dead = true;
					return;
				}
				cursor = page.cursor;
				acks = [];
				inFlight.push({ cursor: page.cursor, bytes });
				inFlightBytes += bytes;
			}
		} finally {
			pumping = false;
		}
	}

	return {
		attach(bound: LedgerPageSource, select?: LedgerDeliverySelect): void {
			if (source !== null) return;
			source = bound;
			deliver = select ?? null;
			pump();
		},
		wake(): boolean {
			pump();
			return usable();
		},
		ack(ack: LedgerAck): void {
			if (!usable()) return;
			acks.push(ack);
			pump();
		},
		confirm(confirmed: number): void {
			const oldest = inFlight[0];
			if (oldest === undefined || confirmed < oldest.cursor) return;
			// Clamp to the cursor of the delivered frame being acknowledged so a worker cannot inflate `seen`.
			if (oldest.cursor > confirmedCursor) confirmedCursor = oldest.cursor;
			inFlight.shift();
			inFlightBytes -= oldest.bytes;
			pump();
		},
		confirmed(): number {
			return confirmedCursor;
		},
		pump,
	};
}
