// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Which addressed messages a recipient is handed as peer data (spec 5.3, D2). Pure selection over entries the
 * recipient may already read: the caller passes the recipient's view (`visibleEntries` or a `deltas` page), and this
 * keeps only `message` entries that name the recipient in `to`, were not posted by it, carry no flow restriction, and
 * were admitted after the attempt began. Each entry is selected at most once per delivery, so one attempt never sees
 * the same message twice; a retry is a new attempt whose delivery starts at the head it joined at, and reads the older
 * messages on its board snapshot instead of having them replayed as new.
 *
 * A restricted message is never pushed: reading it on the board is where the reader's flow check and taint apply.
 */
import type { LedgerEntry, LedgerWireEntry } from "../../lib/worker-wire/agentives.js";
import type { LedgerDelivery } from "../../lib/worker-wire/peer-data.js";
import type { LedgerViewEntry } from "./view.js";

type DeliverableEntry = LedgerEntry | LedgerViewEntry | LedgerWireEntry;

export type PeerRecipient = { kind: "member"; collective: string; member: string } | { kind: "main" };

export interface PeerDelivery {
	/** The entries of `entries` to hand the recipient now, in sequence order; each at most once. */
	select(entries: ReadonlyArray<DeliverableEntry>): LedgerDelivery[];
}

export interface PeerDeliveryOptions {
	recipient: PeerRecipient;
	/** The ledger head when the attempt (or main's run) began: nothing at or before it is pushed. */
	after: number;
}

function restricted(entry: DeliverableEntry): boolean {
	return ("flow" in entry && entry.flow !== undefined) || ("restricted" in entry && entry.restricted === true);
}

/** Whether the entry's audience lets this seat read it, checked again so a wrong page cannot leak a message. */
function seatReads(aud: string, member: string): boolean {
	if (aud === "all") return true;
	if (aud.startsWith("slot:")) return aud.slice(5) === member;
	return aud.startsWith("round:") && aud.split(":")[2] === member;
}

function addressed(entry: DeliverableEntry, recipient: PeerRecipient): boolean {
	const to = entry.to ?? [];
	if (recipient.kind === "main") return to.includes("main") && entry.author.principal !== "main";
	return (
		entry.collective === recipient.collective &&
		to.includes(recipient.member) &&
		entry.author.member !== recipient.member &&
		seatReads(entry.aud, recipient.member)
	);
}

function deliveryOf(entry: DeliverableEntry, text: string): LedgerDelivery {
	const { member, principal, run } = entry.author;
	return {
		id: entry.id,
		collective: entry.collective,
		from: member ?? principal,
		...(run !== undefined ? { run } : {}),
		text,
	};
}

export function createPeerDelivery(options: PeerDeliveryOptions): PeerDelivery {
	const delivered = new Set<string>();
	return {
		select(entries) {
			const out: LedgerDelivery[] = [];
			for (const entry of entries) {
				if (entry.body.kind !== "message" || entry.seq <= options.after || restricted(entry)) continue;
				if (!addressed(entry, options.recipient)) continue;
				const key = `${entry.collective}/${entry.id}`;
				if (delivered.has(key)) continue;
				delivered.add(key);
				out.push(deliveryOf(entry, entry.body.text));
			}
			return out;
		},
	};
}
