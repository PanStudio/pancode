// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { FlowRestrictionSet } from "../core/flow-restrictions.js";
/**
 * Worker-side agent-ledger mirror and port.
 *
 * The mirror is the worker's whole view of the board. The orchestrator pages
 * `ledger_delta` frames down stdin and the mirror dedupes them by sequence, so
 * a read answers locally with an explicit watermark instead of blocking a tool
 * call on a round trip. A read is slightly stale and says so. Each applied page
 * is confirmed with `ledger_cursor`, which returns the orchestrator's credit.
 *
 * A post is a `ledger_propose` the orchestrator answers with an ack carrying
 * the entry id or a typed refusal. The port enforces the body bounds and the
 * per-attempt budget locally so a refusal it can know costs no round trip; the
 * orchestrator enforces the same rules authoritatively. Once the channel
 * closes, a pending post resolves at once with `outcome-unknown`.
 */

import type {
	AgentLedgerBody,
	AgentLedgerEntry,
	AgentLedgerPort,
	AgentLedgerPostOutcome,
	WorkerControlFrame,
	WorkerLedgerPage,
	WorkerLedgerView,
} from "../lib/worker-wire/protocol.js";
import {
	LEDGER_PROPOSAL_BODY_MAX_BYTES,
	LEDGER_PROPOSALS_PER_ATTEMPT,
	parseAgentLedgerBody,
	WORKER_CONTROL_FRAME_MAX_BYTES,
} from "../lib/worker-wire/protocol.js";

/** Entries one mirror holds, the board's own ceiling. */
const MIRROR_MAX_ENTRIES = 200;
const FLOW_SET_MAX_BYTES = 12000;

interface WorkerAgentLedgerMirror {
	/** Merge one applied page, deduping by sequence. */
	apply(entries: ReadonlyArray<AgentLedgerEntry>): void;
	entries(): ReadonlyArray<AgentLedgerEntry>;
	/** Highest sequence this mirror has seen. */
	watermark(): number;
}

function createWorkerAgentLedgerMirror(): WorkerAgentLedgerMirror {
	const bySequence = new Map<number, AgentLedgerEntry>();
	let watermark = 0;
	return {
		apply(entries: ReadonlyArray<AgentLedgerEntry>): void {
			for (const entry of entries) {
				if (bySequence.has(entry.sequence) || bySequence.size >= MIRROR_MAX_ENTRIES) continue;
				bySequence.set(entry.sequence, structuredClone(entry));
				if (entry.sequence > watermark) watermark = entry.sequence;
			}
		},
		entries(): ReadonlyArray<AgentLedgerEntry> {
			return [...bySequence.values()].sort((left, right) => left.sequence - right.sequence);
		},
		watermark(): number {
			return watermark;
		},
	};
}

interface WorkerAgentLedgerPortDeps {
	/** The spec's ledger field. Absent when this run has no ledger at all. */
	ledger?: { id: string; view: WorkerLedgerView };
	emitControlFrame: (frame: WorkerControlFrame) => void;
	/** Defaults to a private mirror; injectable so a caller can feed it pages. */
	mirror?: WorkerAgentLedgerMirror;
}

/** The shared port plus the stdin-side entry points. */
interface WorkerAgentLedgerPort extends AgentLedgerPort {
	acceptPage(page: WorkerLedgerPage): void;
	channelClosed(): void;
}

export function createWorkerAgentLedgerPort(deps: WorkerAgentLedgerPortDeps): WorkerAgentLedgerPort {
	const mirror = deps.mirror ?? createWorkerAgentLedgerMirror();
	const { ledger, emitControlFrame } = deps;
	const pending = new Map<number, (outcome: AgentLedgerPostOutcome) => void>();
	let proposed = 0;
	let closed = false;
	return {
		post(
			body: AgentLedgerBody,
			flowRestrictions?: FlowRestrictionSet,
		): AgentLedgerPostOutcome | Promise<AgentLedgerPostOutcome> {
			if (ledger === undefined) return { ok: false, reason: "no-ledger" };
			if (closed) return { ok: false, reason: "channel-closed" };
			const parsed = parseAgentLedgerBody(body);
			if (!parsed.ok) return { ok: false, reason: "invalid-body" };
			if (Buffer.byteLength(JSON.stringify(parsed.body), "utf8") > LEDGER_PROPOSAL_BODY_MAX_BYTES) {
				return { ok: false, reason: "too-large" };
			}
			if (proposed >= LEDGER_PROPOSALS_PER_ATTEMPT) return { ok: false, reason: "post-budget" };
			if (
				flowRestrictions !== undefined &&
				Buffer.byteLength(JSON.stringify(flowRestrictions), "utf8") > FLOW_SET_MAX_BYTES
			) {
				return { ok: false, reason: "invalid-body" };
			}
			const frame: WorkerControlFrame = {
				kind: "ledger_propose",
				p: proposed + 1,
				body: parsed.body,
				...(flowRestrictions ? { flow: flowRestrictions } : {}),
			};
			// A line the orchestrator's lane bound would reject never earns an ack, so it is refused here.
			if (Buffer.byteLength(JSON.stringify(frame), "utf8") > WORKER_CONTROL_FRAME_MAX_BYTES) {
				return { ok: false, reason: "too-large" };
			}
			proposed += 1;
			const p = proposed;
			return new Promise<AgentLedgerPostOutcome>((resolve) => {
				pending.set(p, resolve);
				emitControlFrame(frame);
			});
		},
		read(): { open: boolean; watermark: number; entries: ReadonlyArray<AgentLedgerEntry> } | null {
			if (ledger === undefined) return null;
			return { open: !closed, watermark: mirror.watermark(), entries: mirror.entries() };
		},
		acceptPage(page: WorkerLedgerPage): void {
			if (ledger === undefined) return;
			// A page for another view is a host fault; its entries stay out of this mirror and its credit still returns.
			if (page.view === ledger.view) mirror.apply(page.entries);
			for (const ack of page.acks) {
				const resolve = pending.get(ack.p);
				if (resolve === undefined) continue;
				pending.delete(ack.p);
				resolve("id" in ack ? { ok: true, id: ack.id } : { ok: false, reason: ack.refusal });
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
