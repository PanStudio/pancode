// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { FlowRestrictionSet } from "../../src/core/flow-restrictions.js";
import { closeCollective, createPeerDelivery, openPeerCollective } from "../../src/domains/agentives/index.js";
import { followSeat, holdRetrySeat, joinAttemptSeat, seatAttempt } from "../../src/domains/dispatch/attempt-ledger.js";
import { createLedgerPager } from "../../src/domains/dispatch/worker-channel/ledger-pager.js";
import type { WorkerChannelScope } from "../../src/domains/dispatch/worker-channel/scope.js";
import type { LedgerBody, LedgerWireEntry } from "../../src/lib/worker-wire/agentives.js";
import {
	LEDGER_PAGE_MAX_BYTES,
	type LedgerPageSource,
	ledgerFlowDigest,
	parseLedgerDeltaFrame,
	type WorkerLedgerDeltaFrame,
} from "../../src/lib/worker-wire/protocol.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

/**
 * The orchestrator-side pager against a live stand-in channel: pages are
 * captured as sent and run through the worker's own frame parser, so every
 * page is checked on the shape the worker would apply.
 */

function entry(seq: number, member: string, body: LedgerBody, extra: Partial<LedgerWireEntry> = {}): LedgerWireEntry {
	return {
		v: 1,
		seq,
		id: `e${seq}`,
		at: "2026-09-22T00:00:00.000Z",
		epoch: 1,
		collective: "c1",
		author: { principal: "member", member },
		aud: "all",
		body,
		...extra,
	};
}

function channel() {
	const scope = {
		isAlive: () => true,
		settled: false,
		abortStarted: false,
		closed: false,
		announceAccepted: true,
	} as unknown as WorkerChannelScope;
	const sent: WorkerLedgerDeltaFrame[] = [];
	const lane = {
		idle: () => true,
		send: (frame: unknown) => {
			sent.push(frame as WorkerLedgerDeltaFrame);
			return true;
		},
	} as Parameters<typeof createLedgerPager>[1];
	return { pager: createLedgerPager(scope, lane, "all"), sent };
}

function sourceOf(entries: LedgerWireEntry[], flows = new Map<string, FlowRestrictionSet>()): LedgerPageSource {
	return (after) => ({
		head: entries.at(-1)?.seq ?? 0,
		entries: entries.filter((candidate) => candidate.seq > after),
		flows,
	});
}

const recipient = { kind: "member", collective: "c1", member: "m2" } as const;

describe("ledger pager", () => {
	it("pages kernel entries with the flow sets they cite once by digest, and skips an entry whose set it cannot produce", () => {
		const set: FlowRestrictionSet = {
			version: 1,
			restrictions: [{ ruleId: "private", policyHash: "h", sourceRef: "src/secret", recipients: [] }],
		};
		const digest = ledgerFlowDigest(set);
		const missing = ledgerFlowDigest({ ...set, advisory: ["gone"] });
		const { pager, sent } = channel();
		pager.attach(
			sourceOf(
				[
					entry(1, "m1", { kind: "finding", claim: "a" }, { flow: digest }),
					entry(2, "m1", { kind: "finding", claim: "b" }, { flow: missing }),
					entry(3, "m3", { kind: "finding", claim: "c" }, { flow: digest }),
				],
				new Map([[digest, set]]),
			),
		);
		strictEqual(sent.length, 1);
		const page = parseLedgerDeltaFrame(JSON.parse(JSON.stringify(sent[0])));
		ok(page !== null);
		deepStrictEqual(
			page.entries.map((kept) => kept.id),
			["e1", "e3"],
		);
		deepStrictEqual([...page.flows.entries()], [[digest, set]]);
		strictEqual(page.cursor, 3);
		strictEqual(page.dropped, 0);
	});

	it("hands each message addressed to the seat over once, on the page that carries it, even when pages wait for credit", () => {
		const entries: LedgerWireEntry[] = [];
		let messages = 0;
		for (let seq = 1; seq <= 3000; seq += 1) {
			if (seq % 97 === 0) {
				messages += 1;
				entries.push(entry(seq, "m1", { kind: "message", text: `note ${seq} ${"x".repeat(900)}` }, { to: ["m2"] }));
			} else if (seq % 89 === 0) {
				// A seat never has its own message handed back.
				entries.push(entry(seq, "m2", { kind: "message", text: "self" }, { to: ["m2"] }));
			} else {
				entries.push(entry(seq, "m1", { kind: "finding", claim: "y".repeat(390) }));
			}
		}
		const { pager, sent } = channel();
		pager.attach(sourceOf(entries), createPeerDelivery({ recipient, after: 0 }).select);
		let confirmed = 0;
		for (let guard = 0; guard < 100 && confirmed < sent.length; guard += 1) {
			const page = sent[confirmed];
			ok(page !== undefined);
			confirmed += 1;
			pager.confirm(page.cursor);
		}
		ok(sent.length > 5, "the board spans more pages than the in-flight credit admits at once");
		const delivered: string[] = [];
		for (const frame of sent) {
			ok(Buffer.byteLength(JSON.stringify(frame), "utf8") <= LEDGER_PAGE_MAX_BYTES);
			const ids = new Set(frame.entries.map((carried) => carried.id));
			for (const delivery of frame.deliver ?? []) {
				ok(ids.has(delivery.id), `${delivery.id} rides the page that carries its entry`);
				delivered.push(delivery.id);
			}
		}
		strictEqual(sent.at(-1)?.cursor, 3000);
		strictEqual(delivered.length, messages);
		strictEqual(new Set(delivered).size, messages);
	});

	it("followSeat wires peer-data delivery only for post-join messages and never replays across retries", async () => {
		const env = await isolatePancodeEnv("pancode-follow-seat-peer-data-");
		try {
			const opened = await openPeerCollective({
				ledger: "follow-seat-peer",
				origin: "test",
				tasks: [
					{ title: "sender", brief: "send peer messages" },
					{ title: "receiver", brief: "receive peer messages" },
				],
			});
			const task1 = opened.tasks[0];
			const task2 = opened.tasks[1];
			ok(task1 !== undefined && task2 !== undefined);
			const sender = await seatAttempt({ id: opened.ledger, collective: opened.collective, task: task1 });
			const receiver = await seatAttempt({ id: opened.ledger, collective: opened.collective, task: task2 });
			ok(sender !== null && receiver !== null);
			const joinMeta = {
				agent: "scout",
				role: "explorer",
				node: "local",
				route: { connection: "local", model: "test-model" },
				capabilities: {
					hostFacts: true,
					readBoard: true,
					propose: true,
					peerData: true,
					directive: true,
					abort: true,
				},
			};
			ok(joinAttemptSeat(sender, { ...joinMeta, run: "run-sender" }));
			ok(sender.ingress !== null);

			// Message posted BEFORE receiver joins: readable on board snapshot, never delivered as new peer data.
			const beforeJoin = sender.ledger.propose(sender.ingress, {
				collective: opened.collective,
				body: { kind: "message", text: "before-join" },
				to: [receiver.member],
			});
			ok(beforeJoin.ok);

			ok(joinAttemptSeat(receiver, { ...joinMeta, run: "run-receiver-1" }));
			const { pager, sent } = channel();
			const stopFollow = followSeat(receiver, pager, () => true, true);
			try {
				// Initial snapshot includes before-join on the board, with no peer-data delivery.
				ok(sent.some((frame) => frame.entries.some((e) => e.id === beforeJoin.entry.id)));
				deepStrictEqual(
					sent.flatMap((frame) => frame.deliver ?? []),
					[],
				);

				// Post-join message addressed to receiver arrives once in deliver[].
				const afterJoin = sender.ledger.propose(sender.ingress, {
					collective: opened.collective,
					body: { kind: "message", text: "after-join" },
					to: [receiver.member],
				});
				ok(afterJoin.ok);
				await new Promise<void>((resolve) => queueMicrotask(resolve));
				const firstAttemptDeliveries = sent.flatMap((frame) => frame.deliver ?? []);
				deepStrictEqual(
					firstAttemptDeliveries.map((item) => item.text),
					["after-join"],
				);

				// Retry attempt resets joinedAt and joins at a newer head: neither pre-join nor first-attempt messages replay as new.
				const retry = holdRetrySeat(receiver);
				ok(retry !== null);
				strictEqual(retry.joinedAt, 0);
				ok(joinAttemptSeat(retry, { ...joinMeta, run: "run-receiver-2" }));
				ok(retry.joinedAt > receiver.joinedAt);
				const retryChannel = channel();
				const stopRetry = followSeat(retry, retryChannel.pager, () => true, true);
				try {
					deepStrictEqual(
						retryChannel.sent.flatMap((frame) => frame.deliver ?? []),
						[],
					);
					const afterRetry = sender.ledger.propose(sender.ingress, {
						collective: opened.collective,
						body: { kind: "message", text: "after-retry" },
						to: [retry.member],
					});
					ok(afterRetry.ok);
					await new Promise<void>((resolve) => queueMicrotask(resolve));
					deepStrictEqual(
						retryChannel.sent.flatMap((frame) => frame.deliver ?? []).map((item) => item.text),
						["after-retry"],
					);
				} finally {
					stopRetry();
				}

				// A worker without peerData capability gets board pages without deliver[].
				const noPeerChannel = channel();
				const stopNoPeer = followSeat(retry, noPeerChannel.pager, () => true, false);
				try {
					const ignored = sender.ledger.propose(sender.ingress, {
						collective: opened.collective,
						body: { kind: "message", text: "board-only" },
						to: [retry.member],
					});
					ok(ignored.ok);
					await new Promise<void>((resolve) => queueMicrotask(resolve));
					deepStrictEqual(
						noPeerChannel.sent.flatMap((frame) => frame.deliver ?? []),
						[],
					);
				} finally {
					stopNoPeer();
				}
			} finally {
				stopFollow();
				await closeCollective(opened.ledger, opened.collective);
			}
		} finally {
			env.restore();
		}
	});
});
