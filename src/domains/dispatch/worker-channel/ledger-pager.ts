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
 */

import type { FlowRestrictionSet } from "../../../core/flow-restrictions.js";
import {
	type AgentLedgerWireEntry,
	LEDGER_PAGE_MAX_BYTES,
	LEDGER_PAGES_IN_FLIGHT_MAX_BYTES,
	type LedgerAck,
	type LedgerPageSource,
	ledgerFlowDigest,
	type WorkerLedgerDeltaFrame,
	type WorkerLedgerView,
} from "../../../lib/worker-wire/protocol.js";
import type { WorkerChannelScope } from "./scope.js";
import type { StdinLane } from "./stdin-lane.js";

/** What a dispatch attempt drives on its worker's ledger channel. */
export interface WorkerLedgerLink {
	/** Bind the view's source and start paging from its beginning; a second bind is ignored. */
	attach(source: LedgerPageSource): void;
	/** The source may have moved. False once this channel can carry no more pages. */
	wake(): boolean;
	/** Queue one proposal's answer for the next page. */
	ack(ack: LedgerAck): void;
}

export interface LedgerPager extends WorkerLedgerLink {
	/** The worker applied the oldest page in flight. */
	confirm(cursor: number): void;
	/** Try to write the next page; called on admission and whenever stdin drains. */
	pump(): void;
}

function lineBytes(value: unknown): number {
	return Buffer.byteLength(JSON.stringify(value), "utf8");
}

export function createLedgerPager(
	scope: WorkerChannelScope,
	lane: Pick<StdinLane, "send" | "idle">,
	view: WorkerLedgerView,
): LedgerPager {
	let source: LedgerPageSource | null = null;
	let cursor = 0;
	let acks: LedgerAck[] = [];
	const inFlight: Array<{ cursor: number; bytes: number }> = [];
	let inFlightBytes = 0;
	let dead = false;
	let pumping = false;

	const usable = (): boolean => !dead && scope.isAlive() && !scope.settled && !scope.abortStarted && !scope.closed;

	/** The next page, or null when nothing is owed. Advances the cursor over a span with nothing visible. */
	function nextPage(): WorkerLedgerDeltaFrame | null {
		let read: ReturnType<LedgerPageSource> = { head: cursor, entries: [] };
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
		let reached = head;
		for (const entry of read.entries) {
			const { flowRestrictions, ...rest } = entry;
			const digest = flowRestrictions === undefined ? undefined : ledgerFlowDigest(flowRestrictions);
			const wire: AgentLedgerWireEntry = digest === undefined ? rest : { ...rest, flow: digest };
			let cost = lineBytes(wire) + 1;
			const carriesSet = digest !== undefined && !(digest in frame.flows);
			if (carriesSet) cost += lineBytes(digest) + 1 + lineBytes(flowRestrictions) + 1;
			// One entry always fits a page: an entry body is bounded far below it.
			if (frame.entries.length > 0 && bytes + cost > LEDGER_PAGE_MAX_BYTES) {
				reached = frame.entries[frame.entries.length - 1]?.sequence ?? cursor;
				break;
			}
			frame.entries.push(wire);
			if (carriesSet && digest !== undefined) frame.flows[digest] = flowRestrictions as FlowRestrictionSet;
			bytes += cost;
		}
		frame.cursor = reached;
		return frame;
	}

	function pump(): void {
		if (pumping) return;
		pumping = true;
		try {
			while (usable() && scope.announceAccepted && lane.idle()) {
				const page = nextPage();
				if (page === null) return;
				const bytes = lineBytes(page) + 1;
				if (inFlight.length > 0 && inFlightBytes + bytes > LEDGER_PAGES_IN_FLIGHT_MAX_BYTES) return;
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
		attach(bound: LedgerPageSource): void {
			if (source !== null) return;
			source = bound;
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
			inFlight.shift();
			inFlightBytes -= oldest.bytes;
			pump();
		},
		pump,
	};
}
