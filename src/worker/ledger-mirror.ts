// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Worker-side agent-ledger mirror and port.
 *
 * The mirror is the worker's whole view of the board. The orchestrator pages
 * `ledger_delta` frames down stdin and the mirror dedupes them by seq, so a
 * read answers locally with an explicit watermark instead of blocking a tool
 * call on a round trip. A read is slightly stale and says so. Each applied page
 * is confirmed with `ledger_cursor`, which returns the orchestrator's credit.
 *
 * A post is a `ledger_propose` carrying a kernel proposal, which the
 * orchestrator answers with an ack carrying the entry id or a typed refusal.
 * The port checks the proposal with the kernel's own validator and enforces
 * the per-attempt budget locally so a refusal it can know costs no round trip;
 * the orchestrator admits authoritatively. Once the channel closes, a pending
 * post resolves at once with `outcome-unknown`.
 */

import type { FlowRestrictionSet } from "../core/flow-restrictions.js";
import { isFlowRestrictionSet } from "../core/flow-restrictions.js";
import type { LedgerProposal, LedgerWireEntry } from "../lib/worker-wire/agentives.js";
import { LEDGER_ENTRY_MAX_BYTES, LEDGER_POSTS_PER_ATTEMPT, parseLedgerProposal } from "../lib/worker-wire/agentives.js";
import type {
	AgentLedgerBoard,
	AgentLedgerPort,
	AgentLedgerPostOutcome,
	WorkerControlFrame,
	WorkerLedgerPage,
	WorkerLedgerView,
} from "../lib/worker-wire/protocol.js";
import { WORKER_CONTROL_FRAME_MAX_BYTES } from "../lib/worker-wire/protocol.js";

/** Entries one mirror holds; the oldest go first, since the board renders the newest. */
const MIRROR_MAX_ENTRIES = 200;
const FLOW_SET_MAX_BYTES = 12000;

interface WorkerAgentLedgerMirror {
	/** Merge one applied page, deduping by seq. */
	apply(entries: ReadonlyArray<LedgerWireEntry>, flows: ReadonlyMap<string, FlowRestrictionSet>): void;
	board(open: boolean, self: string): AgentLedgerBoard;
}

function createWorkerAgentLedgerMirror(): WorkerAgentLedgerMirror {
	const bySeq = new Map<number, LedgerWireEntry>();
	const sets = new Map<string, FlowRestrictionSet>();
	let watermark = 0;
	return {
		apply(entries, flows): void {
			for (const entry of entries) {
				if (bySeq.has(entry.seq)) continue;
				bySeq.set(entry.seq, entry);
				const set = entry.flow === undefined ? undefined : flows.get(entry.flow);
				if (entry.flow !== undefined && set !== undefined) sets.set(entry.flow, set);
				if (entry.seq > watermark) watermark = entry.seq;
			}
			if (bySeq.size <= MIRROR_MAX_ENTRIES) return;
			const ordered = [...bySeq.keys()].sort((left, right) => left - right);
			for (const seq of ordered.slice(0, bySeq.size - MIRROR_MAX_ENTRIES)) bySeq.delete(seq);
			const cited = new Set([...bySeq.values()].flatMap((entry) => (entry.flow === undefined ? [] : [entry.flow])));
			for (const digest of sets.keys()) if (!cited.has(digest)) sets.delete(digest);
		},
		board(open: boolean, self: string): AgentLedgerBoard {
			return {
				open,
				self,
				watermark,
				entries: [...bySeq.values()].sort((left, right) => left.seq - right.seq),
				flows: new Map(sets),
			};
		},
	};
}

interface WorkerAgentLedgerPortDeps {
	/** The spec's ledger field. Absent when this run has no ledger at all. */
	ledger?: { id: string; collective: string; member: string; task: string; view: WorkerLedgerView };
	emitControlFrame: (frame: WorkerControlFrame) => void;
}

/** The shared port plus the stdin-side entry points. */
interface WorkerAgentLedgerPort extends AgentLedgerPort {
	acceptPage(page: WorkerLedgerPage): void;
	channelClosed(): void;
}

export function createWorkerAgentLedgerPort(deps: WorkerAgentLedgerPortDeps): WorkerAgentLedgerPort {
	const mirror = createWorkerAgentLedgerMirror();
	const { ledger, emitControlFrame } = deps;
	const pending = new Map<number, (outcome: AgentLedgerPostOutcome) => void>();
	let proposed = 0;
	let closed = false;
	return {
		scope(): { collective: string; task: string } | null {
			return ledger === undefined ? null : { collective: ledger.collective, task: ledger.task };
		},
		post(
			proposal: LedgerProposal,
			flowRestrictions?: FlowRestrictionSet,
		): AgentLedgerPostOutcome | Promise<AgentLedgerPostOutcome> {
			if (ledger === undefined) return { ok: false, reason: "no-ledger" };
			if (closed) return { ok: false, reason: "channel-closed" };
			const parsed = parseLedgerProposal(proposal);
			if (!parsed.ok) return { ok: false, reason: "invalid", detail: parsed.reason };
			if (parsed.value.collective !== ledger.collective) {
				return { ok: false, reason: "invalid", detail: `this run posts to collective ${ledger.collective}` };
			}
			if (Buffer.byteLength(JSON.stringify(parsed.value), "utf8") > LEDGER_ENTRY_MAX_BYTES) {
				return { ok: false, reason: "invalid", detail: `the entry exceeds ${LEDGER_ENTRY_MAX_BYTES} bytes; shorten it` };
			}
			if (proposed >= LEDGER_POSTS_PER_ATTEMPT) return { ok: false, reason: "budget" };
			if (
				flowRestrictions !== undefined &&
				(!isFlowRestrictionSet(flowRestrictions) ||
					Buffer.byteLength(JSON.stringify(flowRestrictions), "utf8") > FLOW_SET_MAX_BYTES)
			) {
				return { ok: false, reason: "invalid", detail: "the carried flow restrictions are not a bounded set" };
			}
			const frame: WorkerControlFrame = {
				kind: "ledger_propose",
				p: proposed + 1,
				proposal: parsed.value,
				...(flowRestrictions ? { flow: flowRestrictions } : {}),
			};
			// A line the orchestrator's lane bound would reject never earns an ack, so it is refused here.
			if (Buffer.byteLength(JSON.stringify(frame), "utf8") > WORKER_CONTROL_FRAME_MAX_BYTES) {
				return { ok: false, reason: "invalid", detail: "the entry and its flow restrictions exceed one control frame" };
			}
			proposed += 1;
			const p = proposed;
			return new Promise<AgentLedgerPostOutcome>((resolve) => {
				pending.set(p, resolve);
				emitControlFrame(frame);
			});
		},
		read(): AgentLedgerBoard | null {
			if (ledger === undefined) return null;
			return mirror.board(!closed, ledger.member);
		},
		acceptPage(page: WorkerLedgerPage): void {
			if (ledger === undefined) return;
			// A page for another view is a host fault; its entries stay out of this mirror and its credit still returns.
			if (page.view === ledger.view) mirror.apply(page.entries, page.flows);
			for (const ack of page.acks) {
				const resolve = pending.get(ack.p);
				if (resolve === undefined) continue;
				pending.delete(ack.p);
				resolve(
					"id" in ack
						? { ok: true, id: ack.id }
						: { ok: false, reason: ack.refusal, ...(ack.reason === undefined ? {} : { detail: ack.reason }) },
				);
			}
			if (!closed) emitControlFrame({ kind: "ledger_cursor", cursor: page.cursor });
		},
		channelClosed(): void {
			closed = true;
			for (const resolve of pending.values()) resolve({ ok: false, reason: "outcome-unknown" });
			pending.clear();
		},
	};
}
