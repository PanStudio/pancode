// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Audiences (spec 3, D7). The host assigns an entry's audience from its subject, the collective's policy and the round,
 * never from who wrote it. Every read path (snapshot, deltas, delivery, the spawn prompt, tool output) goes through
 * `visibleTo`, and so does every `refs` and `to` check on a proposal.
 */
import type { FlowRestrictionSet } from "../../core/flow-restrictions.js";
import {
	type AudiencePolicy,
	isProposedKind,
	type LedgerAudience,
	type LedgerAuthor,
	type LedgerBody,
	type LedgerEntry,
} from "../../lib/worker-wire/agentives.js";

/**
 * Who reads. `coord` is the host, the operator and main (a fork included); a member reads its own collective plus
 * shared result and coordination kinds across non-isolated collectives on the same ledger unless
 * `shareAcrossCollectives` is `false`. A reader without `flowAdmits` sees no restricted entry.
 */
export type LedgerReader =
	| { role: "coord"; flowAdmits?: (set: FlowRestrictionSet) => boolean }
	| {
			role: "member";
			collective: string;
			member: string;
			flowAdmits?: (set: FlowRestrictionSet) => boolean;
			shareAcrossCollectives?: boolean;
	  };

/** Entry kinds shared across non-isolated collectives on the same ledger for member readers. */
const CROSS_COLLECTIVE_SHARED_KINDS: ReadonlySet<LedgerBody["kind"]> = new Set([
	"collective.open",
	"collective.close",
	"member.join",
	"finding",
	"claim",
	"release",
	"message",
	"review",
	"attempt.end",
	"submission",
]);

/** Whether a ledger entry kind is shared across non-isolated collectives. */
export function isCrossCollectiveSharedKind(kind: LedgerBody["kind"]): boolean {
	return CROSS_COLLECTIVE_SHARED_KINDS.has(kind);
}

/** Kinds that concern the collective as a whole: every reader of it sees them, under every policy. */
const COLLECTIVE_KINDS = new Set<LedgerBody["kind"]>([
	"collective.open",
	"graph.revise",
	"task.skip",
	"round.barrier",
	"collective.close",
	"collective.collect",
	"collective.told",
]);

/** The seat a structural entry is about, or null when it is about the collective. */
function subjectOf(body: LedgerBody): string | null {
	switch (body.kind) {
		case "task.assign":
		case "member.join":
		case "attempt.end":
		case "grant":
			return body.member;
		case "directive":
		case "directive.ack":
			return body.target;
		case "stop":
			return body.target.startsWith("m") ? body.target : null;
		default:
			return null;
	}
}

interface AudienceInput {
	policy: AudiencePolicy;
	/** The round in progress: one past the last `round.barrier` of the collective. */
	round: number;
	author: LedgerAuthor;
	body: LedgerBody;
	to?: readonly string[] | undefined;
}

/** The audience the host stamps on a new entry. */
export function assignAudience(input: AudienceInput): LedgerAudience {
	const { policy, round, author, body } = input;
	if (body.kind === "graph.propose" || body.kind === "collective.detach" || body.kind === "contest") return "coord";
	if (policy === "all" || COLLECTIVE_KINDS.has(body.kind)) return "all";
	if (body.kind === "stop" && subjectOf(body) === null) return "all";
	if (body.kind === "verdict" || body.kind === "decision") return "coord";
	if (author.principal === "member" && author.member !== undefined && !isHostKind(body)) {
		return seatAudience(policy, round, author.member);
	}
	const subject = isHostKind(body) ? subjectOf(body) : soleSeat(input.to);
	if (subject === null) return "coord";
	if (policy === "round" && body.kind !== "attempt.end" && isHostKind(body)) return "coord";
	return seatAudience(policy, round, subject);
}

function seatAudience(policy: "slot" | "round", round: number, seat: string): LedgerAudience {
	return policy === "slot" ? `slot:${seat}` : `round:${round}:${seat}`;
}

function soleSeat(to: readonly string[] | undefined): string | null {
	const seats = (to ?? []).filter((name) => name !== "main");
	return seats.length === 1 ? (seats[0] as string) : null;
}

function isHostKind(body: LedgerBody): boolean {
	return !isProposedKind(body.kind);
}

/** Whether an attempt end keeps its preview: only where every member already sees every result. */
export function keepsPreview(audience: LedgerAudience): boolean {
	return audience === "all";
}

/** The barriers a view has passed: collective to the highest `round.barrier` recorded. */
export type BarrierIndex = ReadonlyMap<string, number>;

/** The one visibility predicate: audience, then the reader's information-flow check. */
export function visibleTo(
	reader: LedgerReader,
	entry: LedgerEntry,
	barriers: BarrierIndex,
	flows: ReadonlyMap<string, FlowRestrictionSet>,
): boolean {
	if (!audienceAdmits(reader, entry, barriers)) return false;
	if (entry.flow === undefined) return true;
	const set = flows.get(entry.flow);
	return set !== undefined && reader.flowAdmits?.(set) === true;
}

function audienceAdmits(reader: LedgerReader, entry: LedgerEntry, barriers: BarrierIndex): boolean {
	if (reader.role === "coord") return true;
	const aud = entry.aud;
	if (aud === "coord") return false;
	if (entry.collective === reader.collective) {
		if (aud === "all") return true;
		if (aud.startsWith("slot:")) return aud.slice(5) === reader.member;
		const [, round, seat] = aud.split(":");
		return seat === reader.member || (barriers.get(entry.collective) ?? 0) >= Number(round);
	}
	if (reader.shareAcrossCollectives === false || !CROSS_COLLECTIVE_SHARED_KINDS.has(entry.body.kind)) return false;
	if (aud === "all") return true;
	if (aud.startsWith("round:")) {
		const [, round] = aud.split(":");
		return (barriers.get(entry.collective) ?? 0) >= Number(round);
	}
	return false;
}
