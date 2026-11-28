// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	assignSeat,
	closeCollective,
	collectiveGrants,
	foldLedger,
	heldLedger,
	hostLedger,
	openPeerCollective,
	pendingGrants,
	readLedgerSource,
	recordGrant,
} from "../../src/domains/agentives/index.js";
import type { WorkerGrantView } from "../../src/domains/dispatch/contract.js";
import { createGrantBroker, type GrantRequestInput } from "../../src/domains/dispatch/grant-broker.js";
import { projectGrant } from "../../src/domains/dispatch/grant-ledger.js";
import type { RunLedgerLocator } from "../../src/domains/dispatch/types.js";
import { grantEffectDescriptor, grantEffectDigest } from "../../src/domains/safety/grant-effect.js";
import { collectiveRequestsAwaitingMain } from "../../src/tools/grant-request-text.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

/** Agentives D4: the broker decides every worker ask; a seated run's outcomes are recorded on its collective. */

const TOKEN = "0123456789abcdef0123456789abcdef";
const EFFECT = grantEffectDescriptor("bash", { command: "./mark-ledger.sh" });

function ask(workerRequestId: string, overrides: Partial<GrantRequestInput> = {}): GrantRequestInput {
	return {
		workerRequestId,
		runId: "run-a1",
		rootRunId: "assign-a",
		attempt: 0,
		attemptToken: TOKEN,
		ownerSessionId: "session-1",
		agentId: "coder",
		tool: "bash",
		actionClass: "execute",
		approvalAuthority: "main",
		argDigest: grantEffectDigest(EFFECT),
		effect: EFFECT,
		cwd: process.cwd(),
		permitTools: ["bash"],
		summary: "bash requires execute confirmation",
		reasons: [],
		deadlineAt: Date.now() + 60_000,
		...overrides,
	};
}

async function seatedBroker(ledgerId: string) {
	const peers = await openPeerCollective({ ledger: ledgerId, origin: "dispatch", tasks: [{ title: "t", brief: "b" }] });
	const seat = assignSeat(await hostLedger(ledgerId), {
		id: ledgerId,
		collective: peers.collective,
		task: peers.tasks[0] ?? "",
	});
	const locator: RunLedgerLocator = { ledger: ledgerId, collective: peers.collective, member: seat.member };
	const broker = createGrantBroker({
		deliver: () => true,
		onChange: (record) => projectGrant(record, (runId) => (runId.startsWith("run-") ? locator : null)),
	});
	const open = (workerRequestId: string, overrides: Partial<GrantRequestInput> = {}) => {
		const opened = broker.open(ask(workerRequestId, overrides));
		assert.ok(opened.ok, opened.ok ? "" : opened.reason);
		return opened.record.requestId;
	};
	const grants = () => heldLedger(ledgerId)?.collective(peers.collective)?.grants ?? [];
	const stateOf = (requestId: string) => grants().find((grant) => grant.request === requestId)?.state;
	const entryCount = () => readLedgerSource(ledgerId).entries.filter((entry) => entry.body.kind === "grant").length;
	return { broker, locator, open, grants, stateOf, entryCount, collective: peers.collective };
}

describe("agentives D4: grant broker outcomes on the ledger", () => {
	it("records each broker outcome for the seat, and never the token, digest or effect", async () => {
		const env = await isolatePancodeEnv("pancode-grant-ledger-");
		try {
			const s = await seatedBroker("grant-ledger-outcomes");
			const done = s.open("perm-done");
			assert.equal(s.stateOf(done), "pending");
			assert.ok(s.broker.decide(done, { decision: "approve", issuer: "main", sessionId: "session-1" }).ok);
			assert.equal(s.stateOf(done), "authorized");
			const before = s.entryCount();
			s.broker.markExecution("run-a1", "perm-done", "start");
			assert.equal(s.entryCount(), before, "executing is not a ledger state");
			s.broker.markExecution("run-a1", "perm-done", "end");
			assert.equal(s.stateOf(done), "completed");

			const denied = s.open("perm-denied");
			assert.ok(s.broker.decide(denied, { decision: "deny", issuer: "main", sessionId: "session-1" }).ok);
			const expired = s.open("perm-expired");
			s.broker.expire(expired);
			const forwarded = s.open("perm-forwarded");
			const beforeForward = s.entryCount();
			s.broker.markForwarded(forwarded, "changed git hooks");
			assert.equal(s.entryCount(), beforeForward, "forwarding leaves the request pending");
			s.broker.revokeRun("run-a1", "the owning main turn was cancelled");

			assert.equal(s.stateOf(denied), "denied");
			assert.equal(s.stateOf(expired), "expired");
			assert.equal(s.stateOf(forwarded), "revoked");
			assert.ok(s.grants().every((grant) => grant.member === s.locator.member && grant.tool === "bash"));
			const written = JSON.stringify(readLedgerSource("grant-ledger-outcomes").entries);
			for (const secret of [TOKEN, grantEffectDigest(EFFECT), "mark-ledger.sh", "changed git hooks"])
				assert.equal(written.includes(secret), false, secret);
			await closeCollective("grant-ledger-outcomes", s.collective);
		} finally {
			env.restore();
		}
	});

	it("reads an approval whose execution the worker never confirmed as failed, not completed", async () => {
		const env = await isolatePancodeEnv("pancode-grant-ledger-");
		try {
			const s = await seatedBroker("grant-ledger-unknown");
			const request = s.open("perm-1");
			assert.ok(s.broker.decide(request, { decision: "approve", issuer: "main", sessionId: "session-1" }).ok);
			s.broker.revokeRun("run-a1", "worker exited", { final: true });
			assert.equal(s.broker.get(request)?.state, "completed");
			assert.equal(s.broker.get(request)?.execution, "unknown");
			assert.equal(s.stateOf(request), "failed");
			await closeCollective("grant-ledger-unknown", s.collective);
		} finally {
			env.restore();
		}
	});

	it("an answer after a fork takes the request over reads on the ledger; one after expiry changes nothing", async () => {
		const env = await isolatePancodeEnv("pancode-grant-ledger-");
		try {
			const s = await seatedBroker("grant-ledger-takeover");
			const adopted = s.open("perm-adopted");
			const before = s.entryCount();
			assert.ok(s.broker.adopt(adopted, "session-fork"));
			assert.equal(s.entryCount(), before, "the takeover itself is silent");
			assert.equal(
				s.broker.decide(adopted, { decision: "approve", issuer: "main", sessionId: "session-1" }).ok,
				false,
				"the parked parent no longer answers",
			);
			assert.ok(s.broker.decide(adopted, { decision: "approve", issuer: "main", sessionId: "session-fork" }).ok);
			assert.equal(s.stateOf(adopted), "authorized");

			const late = s.open("perm-late");
			s.broker.expire(late);
			assert.equal(s.broker.decide(late, { decision: "approve", issuer: "operator", sessionId: "session-1" }).ok, false);
			assert.equal(s.stateOf(late), "expired");
			assert.equal(
				recordGrant(s.locator, { request: late, tool: "bash", actionClass: "execute", state: "authorized" }),
				false,
			);
			// A writer that appends anyway (another process's record, a replayed line) cannot reopen a settled request.
			heldLedger("grant-ledger-takeover")?.record({
				collective: s.collective,
				body: {
					kind: "grant",
					member: s.locator.member,
					request: late,
					tool: "bash",
					actionClass: "execute",
					state: "pending",
				},
			});
			assert.equal(s.stateOf(late), "expired");
			const folded = foldLedger(readLedgerSource("grant-ledger-takeover").entries).collectives[0];
			assert.equal(folded?.grants.find((grant) => grant.request === late)?.state, "expired");
			await closeCollective("grant-ledger-takeover", s.collective);
		} finally {
			env.restore();
		}
	});

	it("closing a collective settles the requests its broker never ended, and nothing is recorded after", async () => {
		const env = await isolatePancodeEnv("pancode-grant-ledger-");
		try {
			const s = await seatedBroker("grant-ledger-close");
			const pending = s.open("perm-pending");
			const authorized = s.open("perm-authorized", { runId: "run-a2" });
			assert.ok(s.broker.decide(authorized, { decision: "approve", issuer: "main", sessionId: "session-1" }).ok);
			// The host dies with both open: its broker never records their end.
			await closeCollective("grant-ledger-close", s.collective);
			assert.equal(heldLedger("grant-ledger-close"), undefined);
			const states = new Map(
				collectiveGrants("grant-ledger-close", s.collective).map((grant) => [grant.request, grant.state]),
			);
			assert.equal(states.get(pending), "revoked");
			assert.equal(states.get(authorized), "failed");
			const grantLines = () =>
				readLedgerSource("grant-ledger-close").entries.filter((entry) => entry.body.kind === "grant").length;
			const settled = grantLines();
			s.broker.markExecution("run-a2", "perm-authorized", "start");
			s.broker.markExecution("run-a2", "perm-authorized", "end");
			assert.equal(s.broker.get(authorized)?.state, "completed");
			assert.equal(grantLines(), settled, "a closed collective records nothing more");
		} finally {
			env.restore();
		}
	});

	it("collect discovers a collective's pending requests from its ledger and asks the broker who decides each", async () => {
		const env = await isolatePancodeEnv("pancode-grant-ledger-");
		try {
			const s = await seatedBroker("grant-ledger-discovery");
			const mainAsk = s.open("perm-main");
			s.open("perm-operator", { runId: "run-a2", approvalAuthority: "operator" });
			const forwarded = s.open("perm-forwarded", { runId: "run-a3" });
			s.broker.markForwarded(forwarded);
			const decided = s.open("perm-decided", { runId: "run-a4" });
			assert.ok(s.broker.decide(decided, { decision: "deny", issuer: "main", sessionId: "session-1" }).ok);
			const dispatch = {
				grants: { get: (requestId: string) => s.broker.get(requestId) as WorkerGrantView | null },
			} as unknown as Parameters<typeof collectiveRequestsAwaitingMain>[0];
			const pending = pendingGrants({ grants: collectiveGrants("grant-ledger-discovery", s.collective) });
			assert.equal(pending.length, 3);
			assert.deepEqual(
				collectiveRequestsAwaitingMain(
					dispatch,
					pending.map((grant) => grant.request),
				).map((view) => view.requestId),
				[mainAsk],
			);
			await closeCollective("grant-ledger-discovery", s.collective);
		} finally {
			env.restore();
		}
	});
});
