// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { FlowRestrictionSet } from "../../src/core/flow-restrictions.js";
import { gitExecFileSync } from "../../src/core/internal-git-run.js";
import { resolvePancodeDirs } from "../../src/core/xdg.js";
import { createSubmissionDiffDigester } from "../../src/domains/agentives/derivation.js";
import {
	AgentLedger,
	AgentLedgerError,
	assignSeat,
	classifySubmissions,
	closeCollective,
	contestIsolationOf,
	foldLedger,
	followMainPeerData,
	heldLedger,
	hostLedger,
	joinSeat,
	memberCapabilities,
	openContestBoard,
	openCouncilBoard,
	openPeerCollective,
	openReviewBoard,
	readLedgerSource,
	type SubmissionRecord,
	submissionGitFacts,
	visibleEntries,
} from "../../src/domains/agentives/index.js";
import { COUNCIL_SEAT_NOT_RUN_ID } from "../../src/domains/agents/result-contract-council.js";
import {
	endAttemptSeat,
	joinAttemptSeat,
	proposeFromSeat,
	seatAttempt,
} from "../../src/domains/dispatch/attempt-ledger.js";
import { pancodeControlPaths } from "../../src/lib/secrets/secret-paths.js";
import type { LedgerDelivery } from "../../src/lib/worker-wire/peer-data.js";
import { competeResult } from "../../src/tools/dispatch-compete.js";
import { councilResult, runCouncil } from "../../src/tools/dispatch-council.js";
import { reviewGateResult } from "../../src/tools/dispatch-review.js";
import type { DispatchToolDeps } from "../../src/tools/dispatch-types.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);
const DIGEST_C = "c".repeat(64);

const tempRoots: string[] = [];

function makeTempRoot(): string {
	const dir = mkdtempSync(path.join(tmpdir(), "pancode-g1-"));
	tempRoots.push(dir);
	return dir;
}

afterEach(() => {
	while (tempRoots.length > 0) {
		const dir = tempRoots.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

async function openTestLedger(ledgerId = "g1-test"): Promise<AgentLedger> {
	return AgentLedger.open({ ledger: ledgerId, owned: () => true, root: makeTempRoot() });
}

function joinDraft(member: string, attempt: string, run: string) {
	return {
		kind: "member.join" as const,
		member,
		attempt,
		agent: "worker",
		role: "candidate",
		run,
		node: "local",
		route: { connection: "default", model: "test-model" },
		capabilities: {
			hostFacts: true,
			readBoard: true,
			propose: true,
			peerData: true,
			directive: false,
			abort: true,
		},
	};
}

describe("G1 slot audience negative checks (competitors)", () => {
	it("isolates candidate reads, addressing, citations, preview, and verdict visibility", async () => {
		const ledger = await openTestLedger("slot-neg");
		try {
			const c = ledger.nextCollectiveId();
			const t1 = ledger.nextTaskIds(1)[0] ?? "t1";
			ledger.record({
				collective: c,
				body: {
					kind: "collective.open",
					form: "competitors",
					audience: "slot",
					carry: "none",
					failure: "continue",
					settle: { kind: "winner", confirm: "operator" },
					limits: { workers: 2, writers: 2 },
					origin: "compete:test",
					isolation: "unenforced",
				},
			});
			ledger.record({
				collective: c,
				body: {
					kind: "graph.revise",
					add: [{ task: t1, def: { title: "Solve X", dependsOn: [], writes: ["src/x.ts"], brief: DIGEST_A } }],
					revise: [],
					cancel: [],
					rewire: [],
				},
			});

			const assignM1 = ledger.record({
				collective: c,
				task: t1,
				body: { kind: "task.assign", member: "m1", attempt: "a1", slot: 1 },
			});
			const assignM2 = ledger.record({
				collective: c,
				task: t1,
				body: { kind: "task.assign", member: "m2", attempt: "a2", slot: 2 },
			});
			const joinM1 = ledger.record({ collective: c, task: t1, body: joinDraft("m1", "a1", "run-1") });
			const joinM2 = ledger.record({ collective: c, task: t1, body: joinDraft("m2", "a2", "run-2") });

			const m1Ingress = { principal: "member" as const, collective: c, member: "m1", attempt: "a1", run: "run-1" };
			const m2Ingress = { principal: "member" as const, collective: c, member: "m2", attempt: "a2", run: "run-2" };

			// m2 posts a finding and a claim in its own slot
			const m2Finding = ledger.propose(m2Ingress, {
				collective: c,
				task: t1,
				body: { kind: "finding", claim: "candidate 2 secret insight" },
			});
			assert.equal(m2Finding.ok, true);
			const m2FindingId = m2Finding.ok ? m2Finding.entry.id : "";

			const m2Claim = ledger.propose(m2Ingress, {
				collective: c,
				task: t1,
				body: { kind: "claim", scope: ["src/x.ts"], intent: "m2 plan" },
			});
			assert.equal(m2Claim.ok, true);

			// main -> m1 only is visible to m1, not m2; main -> [m1, m2] is coord-only
			const mainToM1 = ledger.propose(
				{ principal: "main" },
				{ collective: c, to: ["m1"], body: { kind: "message", text: "hint for m1" } },
			);
			assert.equal(mainToM1.ok, true);
			const mainBroadcast = ledger.propose(
				{ principal: "main" },
				{ collective: c, to: ["m1", "m2"], body: { kind: "message", text: "coord note" } },
			);
			assert.equal(mainBroadcast.ok, true);

			// m1 snapshot, visibleEntries, and deltas must NEVER expose m2's posts, host facts, or coord-only messages
			const m1Reader = { role: "member" as const, collective: c, member: "m1" };
			const m2Reader = { role: "member" as const, collective: c, member: "m2" };
			const snapM1 = ledger.snapshot(m1Reader);
			const visibleIdsM1 = new Set(visibleEntries(ledger.source, m1Reader).map((e) => e.id));
			assert.equal(visibleIdsM1.has(assignM1.id), true);
			assert.equal(visibleIdsM1.has(joinM1.id), true);
			assert.equal(visibleIdsM1.has(assignM2.id), false, "m1 must not see m2's task.assign");
			assert.equal(visibleIdsM1.has(joinM2.id), false, "m1 must not see m2's member.join");
			assert.equal(visibleIdsM1.has(m2FindingId), false, "m1 must not see m2's finding");
			if (m2Claim.ok) assert.equal(visibleIdsM1.has(m2Claim.entry.id), false, "m1 must not see m2's claim");
			if (mainToM1.ok) assert.equal(visibleIdsM1.has(mainToM1.entry.id), true, "m1 sees main->m1 message");
			if (mainBroadcast.ok) {
				assert.equal(visibleIdsM1.has(mainBroadcast.entry.id), false, "main multi-seat post stays coord-only");
			}
			// Folded snapshot state for m1 must also exclude m2's member, attempts, findings, and claims
			const m1View = snapM1.state.collectives[0];
			assert.deepEqual(
				m1View?.members.map((m) => m.id),
				["m1"],
			);
			assert.equal(m1View?.board.findings.length, 0);
			assert.equal(m1View?.board.claims.length, 0);

			const visibleIdsM2 = new Set(visibleEntries(ledger.source, m2Reader).map((e) => e.id));
			if (mainToM1.ok) assert.equal(visibleIdsM2.has(mainToM1.entry.id), false, "m2 must not see main->m1 message");

			// NEGATIVE: m1 cannot address m2 OR nonexistent m99, and gets the exact same refusal (no seat oracle)
			const addrM2 = ledger.propose(m1Ingress, {
				collective: c,
				to: ["m2"],
				body: { kind: "message", text: "hello competitor" },
			});
			const addrM99 = ledger.propose(m1Ingress, {
				collective: c,
				to: ["m99"],
				body: { kind: "message", text: "hello ghost" },
			});
			assert.equal(addrM2.ok, false);
			assert.equal(addrM99.ok, false);
			if (!addrM2.ok && !addrM99.ok) {
				assert.equal(addrM2.reason, addrM99.reason, "addressing peer vs nonexistent seat must not leak existence");
			}

			// m1 CAN address main
			const addrMain = ledger.propose(m1Ingress, {
				collective: c,
				to: ["main"],
				body: { kind: "message", text: "progress update" },
			});
			assert.equal(addrMain.ok, true);

			// NEGATIVE: m1 cannot cite m2's entry in refs; refusal matches nonexistent entry id shape (no existence oracle)
			const citeM2 = ledger.propose(m1Ingress, {
				collective: c,
				refs: [m2FindingId],
				body: { kind: "message", text: "trying to cite m2" },
			});
			const citeGhost = ledger.propose(m1Ingress, {
				collective: c,
				refs: ["e9999"],
				body: { kind: "message", text: "trying to cite ghost" },
			});
			assert.equal(citeM2.ok, false);
			assert.equal(citeGhost.ok, false);
			if (!citeM2.ok && !citeGhost.ok) {
				assert.equal(citeM2.reason, `${m2FindingId} does not exist`);
				assert.equal(citeGhost.reason, "e9999 does not exist");
			}

			// attempt.end drops preview under slot audience, AND one successful candidate does NOT settle the task!
			const endM1 = ledger.record({
				collective: c,
				task: t1,
				body: {
					kind: "attempt.end",
					member: "m1",
					attempt: "a1",
					run: "run-1",
					outcome: "succeeded",
					preview: "LEAKED CANDIDATE PREVIEW",
				},
			});
			assert.equal("preview" in endM1.body, false, "attempt.end under slot audience must strip preview");

			const midCoord = ledger.collective(c);
			assert.equal(midCoord?.tasks[0]?.state, "running", "m2 still running, task not done");

			const endM2 = ledger.record({
				collective: c,
				task: t1,
				body: {
					kind: "attempt.end",
					member: "m2",
					attempt: "a2",
					run: "run-2",
					outcome: "succeeded",
					preview: "M2 PREVIEW",
				},
			});
			assert.equal("preview" in endM2.body, false);

			// Deltas for m1 must NOT include m2's attempt.end
			const m1Deltas = ledger.deltas(m1Reader, snapM1.cursor);
			assert.equal(m1Deltas.resync, false);
			if (!m1Deltas.resync) {
				const deltaIds = new Set(m1Deltas.entries.map((e) => e.id));
				assert.equal(deltaIds.has(endM1.id), true);
				assert.equal(deltaIds.has(endM2.id), false, "m1 deltas must not include m2's attempt.end");
			}

			// Spec §11: both candidates succeeded, yet NO verdict yet -> task stays pending, collective stays open!
			const preVerdict = ledger.collective(c);
			assert.equal(preVerdict?.tasks[0]?.state, "pending", "successful candidates must not settle winner task");
			assert.equal(preVerdict?.status, "open", "collective stays open awaiting verdict");

			// Verdict gets aud: coord (invisible to candidates) and settles task, but operator confirm keeps status open
			const verdict = ledger.record({
				collective: c,
				task: t1,
				body: {
					kind: "verdict",
					outcome: "winner",
					winner: "m2",
					cycle: 1,
					decision: "gate-dec-1",
					packet: DIGEST_B,
				},
			});
			assert.equal(verdict.aud, "coord");
			const postVerdict = ledger.collective(c);
			assert.equal(postVerdict?.tasks[0]?.state, "done");
			assert.equal(postVerdict?.status, "open", "confirm=operator keeps collective open until decision");

			const m1AfterVerdict = visibleEntries(ledger.source, m1Reader);
			assert.equal(
				m1AfterVerdict.some((e) => e.id === verdict.id),
				false,
				"candidates must not see verdict",
			);
			assert.equal(ledger.snapshot(m1Reader).state.collectives[0]?.verdicts.length, 0);

			// Decision cites verdict -> transitions collective to settling; still invisible to candidates
			const decision = ledger.record({
				collective: c,
				refs: [verdict.id],
				author: { principal: "operator" },
				body: { kind: "decision", act: "confirm" },
			});
			assert.equal(decision.aud, "coord");
			assert.equal(ledger.collective(c)?.status, "settling");
			assert.equal(
				visibleEntries(ledger.source, m1Reader).some((e) => e.id === decision.id),
				false,
				"candidates must not see decision",
			);
		} finally {
			await ledger.close();
		}
	});
});

describe("G1 round audience negative checks (councils)", () => {
	it("hides in-round peers, opens round on barrier with resync while preserving flow policy, and re-isolates round 2", async () => {
		const ledger = await openTestLedger("round-neg");
		try {
			const c = ledger.nextCollectiveId();
			const [t1 = "t1", t2 = "t2"] = ledger.nextTaskIds(2);
			ledger.record({
				collective: c,
				body: {
					kind: "collective.open",
					form: "peers",
					audience: "round",
					carry: "output",
					failure: "continue",
					settle: { kind: "synthesis", synthesis: "judge" },
					limits: { workers: 3, writers: 0 },
					origin: "council:test",
					isolation: "unenforced",
				},
			});
			ledger.record({
				collective: c,
				body: {
					kind: "graph.revise",
					add: [
						{ task: t1, def: { title: "Round 1", dependsOn: [], writes: [], brief: DIGEST_A } },
						{ task: t2, def: { title: "Round 2", dependsOn: [t1], writes: [], brief: DIGEST_A } },
					],
					revise: [],
					cancel: [],
					rewire: [],
				},
			});

			// Round 1: assign m1, m2, m3 (m3 fails/times out)
			ledger.record({ collective: c, task: t1, body: { kind: "task.assign", member: "m1", attempt: "r1a1" } });
			ledger.record({ collective: c, task: t1, body: { kind: "task.assign", member: "m2", attempt: "r1a2" } });
			ledger.record({ collective: c, task: t1, body: { kind: "task.assign", member: "m3", attempt: "r1a3" } });
			ledger.record({ collective: c, task: t1, body: joinDraft("m1", "r1a1", "r1-run-1") });
			ledger.record({ collective: c, task: t1, body: joinDraft("m2", "r1a2", "r1-run-2") });

			const m1IngressR1 = { principal: "member" as const, collective: c, member: "m1", attempt: "r1a1", run: "r1-run-1" };
			const m2IngressR1 = { principal: "member" as const, collective: c, member: "m2", attempt: "r1a2", run: "r1-run-2" };

			// m2 posts an unrestricted finding AND a flow-restricted finding in round 1
			const m2Public = ledger.propose(m2IngressR1, {
				collective: c,
				task: t1,
				body: { kind: "finding", claim: "round 1 public view" },
			});
			assert.equal(m2Public.ok, true);
			const m2PublicId = m2Public.ok ? m2Public.entry.id : "";

			const secretFlow: FlowRestrictionSet = {
				version: 1,
				restrictions: [
					{
						ruleId: "sensitive-peer-input",
						policyHash: DIGEST_C,
						sourceRef: "secrets/policy.yaml",
						recipients: ["m2"],
					},
				],
			};
			const m2Secret = ledger.propose(
				m2IngressR1,
				{
					collective: c,
					task: t1,
					body: { kind: "finding", claim: "round 1 restricted view" },
				},
				secretFlow,
			);
			assert.equal(m2Secret.ok, true);
			const m2SecretId = m2Secret.ok ? m2Secret.entry.id : "";

			const endM2R1 = ledger.record({
				collective: c,
				task: t1,
				body: {
					kind: "attempt.end",
					member: "m2",
					attempt: "r1a2",
					run: "r1-run-2",
					outcome: "succeeded",
					preview: "SHOULD BE STRIPPED",
				},
			});
			assert.equal(endM2R1.aud, "round:1:m2");
			assert.equal("preview" in endM2R1.body, false, "attempt.end under round audience strips preview");

			// NEGATIVE before barrier: m1 cannot read m2's round-1 finding or attempt.end
			const m1Reader = {
				role: "member" as const,
				collective: c,
				member: "m1",
				flowAdmits: (set: FlowRestrictionSet) => set.restrictions.every((r) => r.recipients.includes("m1")),
			};
			const beforeBarrier = ledger.snapshot(m1Reader);
			const beforeIds = new Set(visibleEntries(ledger.source, m1Reader).map((e) => e.id));
			assert.equal(beforeIds.has(m2PublicId), false, "m1 must not see m2's round-1 post before barrier");
			assert.equal(beforeIds.has(m2SecretId), false);
			assert.equal(beforeIds.has(endM2R1.id), false, "m1 must not see m2's round-1 attempt.end before barrier");
			assert.equal(beforeBarrier.state.collectives[0]?.board.findings.length, 0);

			// NEGATIVE before barrier: m1 cannot cite m2's round-1 entry or address m2
			const citeBefore = ledger.propose(m1IngressR1, {
				collective: c,
				refs: [m2PublicId],
				body: { kind: "message", text: "peeking at m2" },
			});
			assert.equal(citeBefore.ok, false);
			if (!citeBefore.ok) assert.equal(citeBefore.reason, `${m2PublicId} does not exist`);

			const addrBefore = ledger.propose(m1IngressR1, {
				collective: c,
				to: ["m2"],
				body: { kind: "message", text: "dm in round 1" },
			});
			assert.equal(addrBefore.ok, false);

			// End m1 and m3 (missing/timed out), then record round.barrier(1)
			ledger.record({
				collective: c,
				task: t1,
				body: { kind: "attempt.end", member: "m1", attempt: "r1a1", run: "r1-run-1", outcome: "succeeded" },
			});
			ledger.record({
				collective: c,
				task: t1,
				body: {
					kind: "attempt.end",
					member: "m3",
					attempt: "r1a3",
					noRun: "queue-timeout",
					outcome: "timed_out",
				},
			});
			ledger.record({
				collective: c,
				body: {
					kind: "round.barrier",
					round: 1,
					present: ["m1", "m2"],
					missing: [{ member: "m3", reason: "timed_out" }],
				},
			});

			// Barrier triggers resync in deltas: first delivers pre-barrier entries (more=true), then resync=true at barrier!
			const page1 = ledger.deltas(m1Reader, beforeBarrier.cursor);
			assert.equal(page1.resync, false);
			if (!page1.resync) {
				assert.equal(page1.more, true, "pre-barrier page stops before barrier with more=true");
				const page2 = ledger.deltas(m1Reader, page1.cursor);
				assert.equal(page2.resync, true, "round.barrier must trigger resync for previously hidden entries");
			}

			// Fresh snapshot reveals m2's unrestricted round-1 entries, records missing m3, and STILL hides flow-restricted entry!
			const afterBarrier = ledger.snapshot(m1Reader);
			const afterIds = new Set(visibleEntries(ledger.source, m1Reader).map((e) => e.id));
			assert.equal(afterIds.has(m2PublicId), true, "barrier opens m2's round-1 post");
			assert.equal(afterIds.has(endM2R1.id), true, "barrier opens m2's round-1 attempt.end");
			assert.equal(afterIds.has(m2SecretId), false, "barrier must still intersect with flow policy");
			assert.deepEqual(
				afterBarrier.state.collectives[0]?.board.findings.map((f) => f.id),
				[m2PublicId],
			);

			const coordView = ledger.collective(c);
			assert.equal(coordView?.round, 2);
			assert.deepEqual(coordView?.barriers, [
				{ round: 1, present: ["m1", "m2"], missing: [{ member: "m3", reason: "timed_out" }] },
			]);

			// Round 2: m1 can cite m2's round-1 entry, CANNOT address m2 directly, CANNOT read/cite m2's round-2 posts
			ledger.record({ collective: c, task: t2, body: { kind: "task.assign", member: "m1", attempt: "r2a1" } });
			ledger.record({ collective: c, task: t2, body: { kind: "task.assign", member: "m2", attempt: "r2a2" } });
			ledger.record({ collective: c, task: t2, body: joinDraft("m1", "r2a1", "r2-run-1") });
			ledger.record({ collective: c, task: t2, body: joinDraft("m2", "r2a2", "r2-run-2") });
			const m1IngressR2 = { principal: "member" as const, collective: c, member: "m1", attempt: "r2a1", run: "r2-run-1" };
			const m2IngressR2 = { principal: "member" as const, collective: c, member: "m2", attempt: "r2a2", run: "r2-run-2" };

			const m1CitesR1 = ledger.propose(m1IngressR2, {
				collective: c,
				task: t2,
				refs: [m2PublicId],
				body: { kind: "finding", claim: "building on round 1 finding" },
			});
			assert.equal(m1CitesR1.ok, true, "m1 can cite visible round-1 entry in round 2");

			const m2R2Post = ledger.propose(m2IngressR2, {
				collective: c,
				task: t2,
				body: { kind: "finding", claim: "round 2 private view" },
			});
			assert.equal(m2R2Post.ok, true);
			const m2R2Id = m2R2Post.ok ? m2R2Post.entry.id : "";

			assert.equal(
				visibleEntries(ledger.source, m1Reader).some((e) => e.id === m2R2Id),
				false,
				"m1 must not see m2's round-2 post before round-2 barrier",
			);

			const citeR2 = ledger.propose(m1IngressR2, {
				collective: c,
				refs: [m2R2Id],
				body: { kind: "message", text: "peeking at round 2" },
			});
			assert.equal(citeR2.ok, false);
			if (!citeR2.ok) assert.equal(citeR2.reason, `${m2R2Id} does not exist`);

			const addrInR2 = ledger.propose(m1IngressR2, {
				collective: c,
				to: ["m2"],
				body: { kind: "message", text: "dm in round 2" },
			});
			assert.equal(addrInR2.ok, false, "round audience still refuses direct peer addressing");
		} finally {
			await ledger.close();
		}
	});
});

describe("G1 host-admission invariants & review gate fold", () => {
	it("enforces verdict, decision, and round.barrier invariants", async () => {
		const ledger = await openTestLedger("host-inv");
		try {
			const c = ledger.nextCollectiveId();
			const t1 = ledger.nextTaskIds(1)[0] ?? "t1";
			ledger.record({
				collective: c,
				body: {
					kind: "collective.open",
					form: "competitors",
					audience: "slot",
					carry: "none",
					failure: "continue",
					settle: { kind: "winner", confirm: "operator" },
					limits: { workers: 2, writers: 2 },
					origin: "compete:inv",
					isolation: "unenforced",
				},
			});
			ledger.record({
				collective: c,
				body: {
					kind: "graph.revise",
					add: [{ task: t1, def: { title: "T", dependsOn: [], writes: [], brief: DIGEST_A } }],
					revise: [],
					cancel: [],
					rewire: [],
				},
			});
			ledger.record({ collective: c, task: t1, body: { kind: "task.assign", member: "m1", attempt: "a1", slot: 1 } });

			// round.barrier refused on non-round collective
			assert.throws(
				() => ledger.record({ collective: c, body: { kind: "round.barrier", round: 1, present: ["m1"], missing: [] } }),
				AgentLedgerError,
			);
			// winner verdict without winner refused
			assert.throws(
				() =>
					ledger.record({
						collective: c,
						task: t1,
						body: { kind: "verdict", outcome: "winner", cycle: 1, decision: "d1", packet: DIGEST_B },
					}),
				AgentLedgerError,
			);
			// winner verdict naming unknown seat refused
			assert.throws(
				() =>
					ledger.record({
						collective: c,
						task: t1,
						body: { kind: "verdict", outcome: "winner", winner: "m9", cycle: 1, decision: "d1", packet: DIGEST_B },
					}),
				AgentLedgerError,
			);
			// non-winner verdict naming winner refused
			assert.throws(
				() =>
					ledger.record({
						collective: c,
						task: t1,
						body: { kind: "verdict", outcome: "no-winner", winner: "m1", cycle: 1, decision: "d1", packet: DIGEST_B },
					}),
				AgentLedgerError,
			);

			const noWinner = ledger.record({
				collective: c,
				task: t1,
				body: { kind: "verdict", outcome: "no-winner", cycle: 1, decision: "d-none", packet: DIGEST_B },
			});
			// decision citing non-winner verdict refused
			assert.throws(
				() => ledger.record({ collective: c, refs: [noWinner.id], body: { kind: "decision", act: "confirm" } }),
				AgentLedgerError,
			);

			// Round barrier duplicate / unknown seat checks
			const c2 = ledger.nextCollectiveId();
			const t2 = ledger.nextTaskIds(1)[0] ?? "t2";
			ledger.record({
				collective: c2,
				body: {
					kind: "collective.open",
					form: "peers",
					audience: "round",
					carry: "output",
					failure: "continue",
					settle: { kind: "synthesis", synthesis: "none" },
					limits: { workers: 2, writers: 0 },
					origin: "council:inv",
					isolation: "unenforced",
				},
			});
			ledger.record({
				collective: c2,
				body: {
					kind: "graph.revise",
					add: [{ task: t2, def: { title: "R1", dependsOn: [], writes: [], brief: DIGEST_A } }],
					revise: [],
					cancel: [],
					rewire: [],
				},
			});
			ledger.record({ collective: c2, task: t2, body: { kind: "task.assign", member: "m1", attempt: "r1a1" } });
			// unknown seat in present
			assert.throws(
				() =>
					ledger.record({
						collective: c2,
						body: { kind: "round.barrier", round: 1, present: ["m1", "m9"], missing: [] },
					}),
				AgentLedgerError,
			);
			// seat listed in both present and missing
			assert.throws(
				() =>
					ledger.record({
						collective: c2,
						body: {
							kind: "round.barrier",
							round: 1,
							present: ["m1"],
							missing: [{ member: "m1", reason: "dup" }],
						},
					}),
				AgentLedgerError,
			);
		} finally {
			await ledger.close();
		}
	});

	it("handles review gate cycles and exhausted verdict without settling on builder attempt.end", async () => {
		const board = await openReviewBoard({
			ledgerId: "review-exhaust",
			root: makeTempRoot(),
			origin: "review:test",
			cycles: 2,
			isolation: "unenforced",
			title: "Fix bug",
			brief: "Fix bug brief",
			writes: ["src/bug.ts"],
		});
		assert.ok(board);
		try {
			const a1 = board.assignCycle(1);
			assert.ok(a1);
			board.joinBuilder(a1, { run: "b-1", agent: "coder" });
			board.endBuilder(a1, { outcome: "succeeded", run: "b-1" });
			// Builder succeeded, but no verdict yet -> task must stay pending!
			assert.equal(board.ledger.collective(board.collective)?.tasks[0]?.state, "pending");

			board.recordVerdict({ outcome: "failed", cycle: 1, decision: "gate-1", packet: DIGEST_B });
			assert.equal(board.ledger.collective(board.collective)?.tasks[0]?.state, "failed");

			// Cycle 2 reopens task until cycle 2 verdict arrives
			const a2 = board.assignCycle(2);
			assert.ok(a2);
			board.joinBuilder(a2, { run: "b-2", agent: "coder" });
			board.endBuilder(a2, { outcome: "succeeded", run: "b-2" });
			assert.equal(board.ledger.collective(board.collective)?.tasks[0]?.state, "pending");

			board.recordVerdict({ outcome: "exhausted", cycle: 2, decision: "gate-2", packet: DIGEST_C });
			const view = board.ledger.collective(board.collective);
			assert.equal(view?.tasks[0]?.state, "failed");
			assert.equal(view?.verdicts.length, 2);
			assert.equal(view?.verdicts[1]?.outcome, "exhausted");
			assert.equal(view?.verdicts[1]?.packet, DIGEST_C);
		} finally {
			await board.close("failed", "review-exhaust");
		}
	});
});

describe("G1 file masking, D7 blinded judge digest, and D15 isolation: unenforced", () => {
	it("masks <state>/agentives in pancodeControlPaths", () => {
		const expected = path.join(resolvePancodeDirs().state, "agentives");
		assert.equal(pancodeControlPaths().includes(expected), true);
	});

	it("evaluates D15 contestIsolationOf strictly", () => {
		const active = { sandbox: { mode: "auto", backend: "bwrap", available: true } };
		assert.equal(contestIsolationOf([active, active]), "enforced");
		assert.equal(contestIsolationOf([]), "unenforced");
		assert.equal(contestIsolationOf([{ sandbox: { mode: "off", backend: null, available: null } }]), "unenforced");
		assert.equal(contestIsolationOf([active, { sandbox: undefined }]), "unenforced");
		assert.equal(
			contestIsolationOf([active, { sandbox: { mode: "auto", backend: "bwrap", available: true, unconfined: true } }]),
			"unenforced",
		);
		assert.equal(contestIsolationOf([{ sandbox: { mode: "auto", backend: null, available: false } }]), "unenforced");
	});

	it("records D15 isolation: unenforced and D7 blinded packet digest on ContestBoard without calling it sealed", async () => {
		const board = await openContestBoard({
			ledgerId: "contest-d15",
			root: makeTempRoot(),
			origin: "compete:d15",
			confirm: "operator",
			isolation: "unenforced",
			candidateCount: 2,
			title: "Contest task",
			brief: "Implement feature",
		});
		assert.ok(board);
		try {
			const a1 = board.assignCandidate(1);
			const a2 = board.assignCandidate(2);
			assert.ok(a1 && a2);
			board.joinCandidate(1, a1, { run: "c-1", agent: "coder" });
			board.joinCandidate(2, a2, { run: "c-2", agent: "coder" });
			board.endCandidate(1, a1, { outcome: "succeeded", run: "c-1", preview: "candidate 1 text" });
			board.endCandidate(2, a2, { outcome: "succeeded", run: "c-2", preview: "candidate 2 text" });

			const verdictId = board.recordVerdict({
				outcome: "winner",
				winnerSlot: 2,
				decision: "gate-win-1",
				packet: DIGEST_B,
			});
			assert.ok(verdictId);
			const view = board.ledger.collective(board.collective);
			assert.equal(view?.policy.isolation, "unenforced");
			assert.equal(view?.verdicts[0]?.winner, "m2");
			assert.equal(view?.verdicts[0]?.packet, DIGEST_B);

			const rendered = board.renderBoard();
			assert.ok(rendered);
			assert.match(rendered, /isolation=unenforced/);
			assert.doesNotMatch(rendered.toLowerCase(), /\bsealed\b/);
		} finally {
			await board.close("succeeded", "contest-d15");
		}
	});

	it("records council roster seats and missing seat reasons across rounds", async () => {
		const board = await openCouncilBoard({
			ledgerId: "council-missing",
			root: makeTempRoot(),
			origin: "council:missing",
			rounds: 2,
			synthesis: "judge",
			isolation: "unenforced",
			rosterSize: 3,
			title: "Architecture review",
			brief: "Compare approaches",
		});
		assert.ok(board);
		try {
			const a1 = board.assignSeat(1, 0);
			const a2 = board.assignSeat(1, 1);
			const a3 = board.assignSeat(1, 2);
			assert.ok(a1 && a2 && a3);
			board.joinSeat(1, 0, a1, { run: "m1-r1", agent: "architect" });
			board.joinSeat(1, 1, a2, { run: "m2-r1", agent: "reviewer" });
			board.endSeat(1, 0, a1, { outcome: "succeeded", run: "m1-r1" });
			board.endSeat(1, 1, a2, { outcome: "succeeded", run: "m2-r1" });
			board.endSeat(1, 2, a3, { outcome: "timed_out", noRun: "cancelled-before-spawn", evidence: "down" });
			board.recordBarrier(1, ["m1", "m2"], [{ member: "m3", reason: "down" }]);

			const rendered = board.renderBoard();
			assert.ok(rendered);
			assert.match(rendered, /round 1 barrier: present=\[m1, m2\] missing=\[m3:down\]/);
			assert.match(rendered, /isolation=unenforced/);
		} finally {
			await board.close("succeeded", "council-missing");
		}
	});

	it("surfaces D15 isolation: unenforced in competeResult output and details without calling it sealed", () => {
		const fakeDeps = {
			dispatch: {},
			getAgentSpecs: () => [],
		} as unknown as DispatchToolDeps;
		const res = competeResult(
			fakeDeps,
			{
				runs: [],
				decisions: [],
				group: "compete-test",
				winner: { index: 1, branch: "pancode/compete/compete-test/1", applied: false },
				isolation: "unenforced",
				board: "collective c1 (competitors, audience=slot, status=open, isolation=unenforced)",
			},
			"default",
			4096,
			"compact",
		);
		assert.equal(res.kind, "ok");
		if (res.kind === "ok") {
			assert.match(res.output, /isolation: unenforced/);
			assert.doesNotMatch(res.output.toLowerCase(), /\bsealed\b/);
			const competeDetails = (res.details as { compete?: { isolation?: string; board?: string } } | undefined)?.compete;
			assert.equal(competeDetails?.isolation, "unenforced");
			assert.match(competeDetails?.board ?? "", /isolation=unenforced/);
		}
	});

	it("shares hostLedger across openContestBoard and sibling collectives and enforces live slot seating", async () => {
		const prevState = process.env.PANCODE_STATE_DIR;
		const stateDir = makeTempRoot();
		process.env.PANCODE_STATE_DIR = stateDir;
		const ledgerId = `g1-host-${Date.now()}`;
		try {
			const peer = await openPeerCollective({
				ledger: ledgerId,
				origin: "parallel:sibling",
				tasks: [{ title: "sibling task", brief: "keep ledger open" }],
			});
			const board = await openContestBoard({
				ledgerId,
				origin: "compete:live-slot",
				confirm: "operator",
				isolation: "unenforced",
				candidateCount: 2,
				title: "Live slot contest",
				brief: "Two candidates isolated by slot",
			});
			assert.ok(board);
			assert.equal(board.ledger, heldLedger(ledgerId), "contest board must reuse process hostLedger");
			assert.equal(
				readLedgerSource(ledgerId).entries.some((e) => e.collective === board.collective),
				true,
				"live contest entries must be visible through readLedgerSource before close",
			);

			const seat1 = await seatAttempt({
				id: board.ledgerId,
				collective: board.collective,
				task: board.task,
				member: board.seatForSlot(1),
				slot: 1,
			});
			const seat2 = await seatAttempt({
				id: board.ledgerId,
				collective: board.collective,
				task: board.task,
				member: board.seatForSlot(2),
				slot: 2,
			});
			assert.ok(seat1 && seat2);
			assert.equal(seat1.member, "m1");
			assert.equal(seat2.member, "m2");
			const caps = memberCapabilities({
				runtime: { id: "native", kind: "http" },
				bridgesLedger: true,
				peerData: true,
				steers: true,
			});
			assert.equal(
				joinAttemptSeat(seat1, {
					agent: "coder",
					role: "candidate",
					run: "live-run-1",
					node: "local",
					route: { connection: "openai-codex", model: "gpt-6-luna" },
					capabilities: caps,
				}),
				true,
			);
			assert.equal(
				joinAttemptSeat(seat2, {
					agent: "coder",
					role: "candidate",
					run: "live-run-2",
					node: "local",
					route: { connection: "openai-codex", model: "gpt-6-luna" },
					capabilities: caps,
				}),
				true,
			);
			assert.equal(board.hasMemberRun(1, "live-run-1"), true);
			assert.equal(board.hasMemberRun(2, "live-run-2"), true);
			assert.equal(board.hasMemberRun(1, "unseated-run"), false);

			const m2Post = proposeFromSeat(
				seat2,
				{ collective: board.collective, task: board.task, body: { kind: "finding", claim: "slot-2 private finding" } },
				undefined,
				stateDir,
			);
			assert.equal("id" in m2Post, true);
			const m2EntryId = "id" in m2Post ? m2Post.id : "";

			const m1AddressM2 = proposeFromSeat(
				seat1,
				{ collective: board.collective, to: ["m2"], body: { kind: "message", text: "peek" } },
				undefined,
				stateDir,
			);
			assert.equal("refusal" in m1AddressM2, true, "live slot seat must not address competitor");

			const m1CiteM2 = proposeFromSeat(
				seat1,
				{
					collective: board.collective,
					refs: [m2EntryId],
					body: { kind: "review", passed: true, evidence: "cited peer" },
				},
				undefined,
				stateDir,
			);
			assert.equal("refusal" in m1CiteM2, true, "live slot seat must not cite competitor entry");

			const m1Visible = visibleEntries(board.ledger.source, {
				role: "member",
				collective: board.collective,
				member: "m1",
			});
			assert.equal(
				m1Visible.some((e) => e.id === m2EntryId),
				false,
				"m1 view must hide m2 finding",
			);

			endAttemptSeat(
				seat1,
				{ outcome: "succeeded", output: { state: "final", text: "c1", bytes: 2, truncated: false }, digest: DIGEST_A },
				false,
			);
			endAttemptSeat(
				seat2,
				{ outcome: "succeeded", output: { state: "final", text: "c2", bytes: 2, truncated: false }, digest: DIGEST_B },
				false,
			);

			await board.close("succeeded", "compete:live-slot");
			assert.ok(
				heldLedger(ledgerId),
				"closing contest board must not release hostLedger while sibling collective is open",
			);

			await closeCollective(ledgerId, peer.collective);
			assert.equal(heldLedger(ledgerId), undefined, "hostLedger releases once last collective closes");
		} finally {
			if (prevState === undefined) delete process.env.PANCODE_STATE_DIR;
			else process.env.PANCODE_STATE_DIR = prevState;
		}
	});

	it("surfaces D15 isolation: unenforced in councilResult and reviewGateResult (pass and exhausted)", async () => {
		const fakeDeps = {
			dispatch: {},
			getAgentSpecs: () => [],
		} as unknown as DispatchToolDeps;

		const councilRes = councilResult(fakeDeps, {
			group: "council-d15",
			isolation: "unenforced",
			board: "collective c1 (peers, audience=round, status=succeeded, isolation=unenforced)",
			runs: [],
			report: {
				members: [
					{ label: "m1", runId: "r1", round: 1, answer: "answer one" },
					{ label: "m2", runId: COUNCIL_SEAT_NOT_RUN_ID, round: 1, answer: "", failed: { reason: "target down" } },
				],
				synthesis: { kind: "none" },
			},
		});
		assert.equal(councilRes.kind, "ok");
		if (councilRes.kind === "ok") {
			assert.match(councilRes.output, /isolation: unenforced/);
			assert.doesNotMatch(councilRes.output.toLowerCase(), /\bsealed\b/);
		}

		const reviewPass = await reviewGateResult(
			fakeDeps,
			{
				runs: [],
				decisions: [],
				group: "review-d15",
				verdict: "pass",
				cycles: 1,
				isolation: "unenforced",
				board: "collective c2 (serialized, audience=all, status=succeeded, isolation=unenforced)",
			},
			4096,
			"compact",
		);
		assert.equal(reviewPass.kind, "ok");
		if (reviewPass.kind === "ok") {
			assert.match(reviewPass.output, /isolation: unenforced/);
			assert.doesNotMatch(reviewPass.output.toLowerCase(), /\bsealed\b/);
			const gate = (reviewPass.details as { gate?: { group?: string; isolation?: string; board?: string } } | undefined)
				?.gate;
			assert.equal(gate?.group, "review-d15");
			assert.equal(gate?.isolation, "unenforced");
			assert.match(gate?.board ?? "", /isolation=unenforced/);
		}

		const reviewExhausted = await reviewGateResult(
			fakeDeps,
			{
				runs: [],
				decisions: [],
				group: "review-exhaust-d15",
				verdict: null,
				cycles: 2,
				isolation: "unenforced",
				board:
					"collective c3 (serialized, audience=all, status=failed, isolation=unenforced)\n  verdict e9: exhausted cycle=2",
				needsDecision: "review gate exhausted after 2 cycles",
			},
			4096,
			"compact",
		);
		assert.equal(reviewExhausted.kind, "error");
		if (reviewExhausted.kind === "error") {
			assert.match(reviewExhausted.message, /isolation: unenforced/);
			assert.match(reviewExhausted.message, /exhausted/);
			assert.doesNotMatch(reviewExhausted.message.toLowerCase(), /\bsealed\b/);
			const gate = (reviewExhausted.details as { gate?: { isolation?: string; board?: string } } | undefined)?.gate;
			assert.equal(gate?.isolation, "unenforced");
			assert.match(gate?.board ?? "", /exhausted/);
		}
	});

	it("closes council collective as partial when a seat fails at runtime and failed when all seats fail", async () => {
		const prevState = process.env.PANCODE_STATE_DIR;
		const stateDir = makeTempRoot();
		process.env.PANCODE_STATE_DIR = stateDir;
		try {
			const makeCouncilDeps = (outcomes: Record<string, "succeeded" | "failed">): Parameters<typeof runCouncil>[0] => {
				let n = 0;
				return {
					dispatch: {
						dispatch: async (req: { council?: { label: string; round?: number }; connection?: string; model?: string }) => {
							const runId = `council-run-${++n}`;
							const label = req.council?.label ?? "member";
							const outcome = outcomes[label] ?? "succeeded";
							return {
								runId,
								events: (async function* () {})(),
								finalPromise: Promise.resolve({
									runId,
									agentId: "scout",
									connectionId: req.connection ?? "openai-codex",
									wireModelId: req.model ?? "gpt-6-luna",
									outcome,
									exitCode: outcome === "succeeded" ? 0 : 1,
									...(outcome === "failed" ? { outcomeDetail: "provider 400" } : {}),
									output: { state: "final", text: outcome === "succeeded" ? "answer" : "", bytes: 6, truncated: false },
									council: req.council,
									node: { id: "local", kind: "local" },
									safety: { sandbox: { mode: "off", backend: null, available: null } },
								}),
							};
						},
						abort: () => {},
						getRun: () => undefined,
					},
					getAgentSpecs: () => [],
					getSandboxIsolation: () => "unenforced",
				} as unknown as Parameters<typeof runCouncil>[0];
			};

			const partialId = `g1-council-partial-${Date.now()}`;
			await runCouncil(
				makeCouncilDeps({ ok: "succeeded", broken: "failed" }),
				{ agentId: "scout", executionRole: "seat", task: "Inspect math.js" },
				{
					members: [
						{ label: "ok", connection: "openai-codex", model: "gpt-6-luna" },
						{ label: "broken", connection: "openai-codex", model: "missing-model" },
					],
					rounds: 1,
					synthesis: "none",
				},
				undefined,
				undefined,
				undefined,
				partialId,
			);
			const partialEntries = readLedgerSource(partialId).entries;
			const partialBarrier = partialEntries.find((e) => e.body.kind === "round.barrier");
			const partialClose = partialEntries.find((e) => e.body.kind === "collective.close");
			assert.ok(partialBarrier && partialBarrier.body.kind === "round.barrier");
			assert.deepEqual(partialBarrier.body.present, ["m1"]);
			assert.equal(partialBarrier.body.missing.length, 1);
			assert.equal(partialBarrier.body.missing[0]?.member, "m2");
			assert.ok(partialClose && partialClose.body.kind === "collective.close");
			assert.equal(partialClose.body.outcome, "partial");

			const failedId = `g1-council-failed-${Date.now()}`;
			await runCouncil(
				makeCouncilDeps({ a: "failed", b: "failed" }),
				{ agentId: "scout", executionRole: "seat", task: "Inspect math.js" },
				{
					members: [
						{ label: "a", connection: "openai-codex", model: "missing-a" },
						{ label: "b", connection: "openai-codex", model: "missing-b" },
					],
					rounds: 1,
					synthesis: "none",
				},
				undefined,
				undefined,
				undefined,
				failedId,
			);
			const failedClose = readLedgerSource(failedId).entries.find((e) => e.body.kind === "collective.close");
			assert.ok(failedClose && failedClose.body.kind === "collective.close");
			assert.equal(failedClose.body.outcome, "failed");
		} finally {
			if (prevState === undefined) delete process.env.PANCODE_STATE_DIR;
			else process.env.PANCODE_STATE_DIR = prevState;
		}
	});
});

describe("G1 contests on the session ledger", () => {
	it("shares the host writer with a dispatch collective, so neither fences the other", async () => {
		const env = await isolatePancodeEnv("pancode-g1-shared-");
		try {
			const peers = await openPeerCollective({
				ledger: "shared-session",
				origin: "dispatch",
				tasks: [{ title: "scout", brief: "Inspect" }],
			});
			const board = await openCouncilBoard({
				ledgerId: "shared-session",
				origin: "council:shared",
				rounds: 1,
				synthesis: "judge",
				isolation: "unenforced",
				rosterSize: 1,
				title: "Shared",
				brief: "Compare",
			});
			assert.ok(board);
			const seat = board.assignSeat(1, 0);
			assert.ok(seat);
			board.endSeat(1, 0, seat, { outcome: "timed_out", noRun: "cancelled-before-spawn", evidence: "down" });
			await board.close("failed", "council-shared");
			assignSeat(await hostLedger("shared-session"), {
				id: "shared-session",
				collective: peers.collective,
				task: peers.tasks[0] ?? "",
			});
			await closeCollective("shared-session", peers.collective);
			const collectives = foldLedger(readLedgerSource("shared-session").entries).collectives;
			assert.equal(collectives.length, 2);
			assert.ok(collectives.every((collective) => collective.close !== undefined));
		} finally {
			env.restore();
		}
	});
});

describe("G1 peer data for main", () => {
	it("hands main each message addressed to it on the current session's ledger once, across a writer reopen", async () => {
		const env = await isolatePancodeEnv("pancode-g1-main-peer-");
		const seated = async (ledgerId: string, run: string) => {
			const peers = await openPeerCollective({
				ledger: ledgerId,
				origin: "dispatch",
				tasks: [{ title: "scout", brief: "Inspect" }],
			});
			const ledger = await hostLedger(ledgerId);
			const seat = assignSeat(ledger, { id: ledgerId, collective: peers.collective, task: peers.tasks[0] ?? "" });
			const { kind: _kind, ...join } = joinDraft(seat.member, seat.attempt, run);
			const ingress = joinSeat(ledger, peers.collective, join);
			return {
				collective: peers.collective,
				post: (text: string, to?: string[]) => {
					const posted = ledger.propose(ingress, {
						collective: peers.collective,
						...(to === undefined ? {} : { to }),
						body: { kind: "message", text },
					});
					assert.equal(posted.ok, true, text);
				},
			};
		};
		const pushed: LedgerDelivery[][] = [];
		let current: string | null = "s-main";
		let detach = () => {};
		try {
			const first = await seated("s-main", "run-1");
			first.post("before the follow", ["main"]);
			const other = await seated("s-other", "run-9");
			detach = followMainPeerData(
				() => current,
				(deliveries) => {
					pushed.push(deliveries);
				},
			);
			first.post("for main", ["main"]);
			first.post("for everyone");
			other.post("another session's main", ["main"]);
			await new Promise<void>((resolve) => setImmediate(resolve));
			assert.deepEqual(
				pushed.map((batch) => batch.map((delivery) => [delivery.from, delivery.run, delivery.text])),
				[[["m1", "run-1", "for main"]]],
			);

			await closeCollective("s-main", first.collective);
			const second = await seated("s-main", "run-2");
			second.post("after the reopen", ["main"]);
			await new Promise<void>((resolve) => setImmediate(resolve));
			current = null;
			second.post("no session", ["main"]);
			await new Promise<void>((resolve) => setImmediate(resolve));
			current = "s-main";
			detach();
			second.post("after the detach", ["main"]);
			await new Promise<void>((resolve) => setImmediate(resolve));
			assert.deepEqual(
				pushed.flat().map((delivery) => delivery.text),
				["for main", "after the reopen"],
			);
			await closeCollective("s-main", second.collective);
			await closeCollective("s-other", other.collective);
		} finally {
			detach();
			env.restore();
		}
	});
});

describe("S3a submission derivation classifier", () => {
	it("classifies reuse, derived, independent reproduction, and distinct from attempt.end exposure", () => {
		const baseCommit = "0".repeat(40);
		const sharedHunk = "b".repeat(32);
		const earlier: SubmissionRecord = {
			id: "e21",
			seq: 21,
			member: "m1",
			commit: "1".repeat(40),
			tree: "2".repeat(40),
			base: baseCommit,
			run: "run-1",
			end: "e6",
			seen: 2,
			patch: "a".repeat(40),
			hunks: [sharedHunk],
			check: { id: "test", status: "passed" },
		};
		const rows: ReadonlyArray<{
			label: string;
			candidate: SubmissionRecord;
			expected: "reuse" | "derived" | "independent reproduction" | "distinct";
			sourceId: string | undefined;
			discoveries: number;
		}> = [
			{
				label: "reuse",
				candidate: {
					...earlier,
					id: "e20",
					seq: 20,
					member: "m2",
					commit: "3".repeat(40),
					run: "run-2",
					end: "e10",
					seen: 8,
				},
				expected: "reuse",
				sourceId: earlier.id,
				discoveries: 1,
			},
			{
				label: "derived",
				candidate: {
					...earlier,
					id: "e20",
					seq: 20,
					member: "m2",
					commit: "4".repeat(40),
					tree: "5".repeat(40),
					patch: "c".repeat(40),
					hunks: [sharedHunk, "d".repeat(32)],
					run: "run-2",
					end: "e10",
					seen: 6,
				},
				expected: "derived",
				sourceId: earlier.id,
				discoveries: 1,
			},
			{
				label: "independent reproduction",
				candidate: {
					...earlier,
					id: "e20",
					seq: 20,
					member: "m2",
					commit: "6".repeat(40),
					run: "run-2",
					end: "e10",
					seen: 5,
				},
				expected: "independent reproduction",
				sourceId: earlier.id,
				discoveries: 1,
			},
			{
				label: "distinct",
				candidate: {
					...earlier,
					id: "e20",
					seq: 20,
					member: "m2",
					commit: "7".repeat(40),
					tree: "8".repeat(40),
					patch: "e".repeat(40),
					hunks: ["f".repeat(32)],
					run: "run-2",
					end: "e10",
					seen: 9,
				},
				expected: "distinct",
				sourceId: undefined,
				discoveries: 2,
			},
		];
		for (const row of rows) {
			const summary = classifySubmissions([row.candidate, earlier]);
			assert.equal(summary.total, 2, row.label);
			assert.equal(summary.discoveries, row.discoveries, row.label);
			assert.equal(summary.items[0]?.submission.id, earlier.id, row.label);
			assert.equal(summary.items[0]?.classification, "distinct", row.label);
			assert.equal(summary.items[1]?.submission.id, row.candidate.id, row.label);
			assert.equal(summary.items[1]?.classification, row.expected, row.label);
			assert.equal(summary.items[1]?.source?.id, row.sourceId, row.label);
		}
	});

	it("submissionGitFacts handles diffs larger than 1 MiB without ENOBUFS", async () => {
		const repo = makeTempRoot();
		const runGit = (args: string[]) => gitExecFileSync(["-C", repo, ...args], { encoding: "utf8" }).trim();
		runGit(["init", "-q", "-b", "main"]);
		runGit(["config", "user.name", "Test"]);
		runGit(["config", "user.email", "test@example.com"]);
		writeFileSync(path.join(repo, "big.txt"), "base\n", "utf8");
		runGit(["add", "big.txt"]);
		runGit(["commit", "-q", "-m", "base"]);
		const base = runGit(["rev-parse", "HEAD"]);
		writeFileSync(path.join(repo, "big.txt"), `${"x".repeat(120)}\n`.repeat(12_000), "utf8");
		runGit(["add", "big.txt"]);
		runGit(["commit", "-q", "-m", "big"]);
		const commit = runGit(["rev-parse", "HEAD"]);
		const facts = await submissionGitFacts(repo, base, commit);
		assert.ok(facts !== null);
		assert.match(facts.tree, /^[0-9a-f]{40}$/u);
		assert.match(facts.patch, /^[0-9a-f]{64}$/u);
		assert.equal(facts.hunks.length, 1);
	});

	function digestSubmissionDiff(diffText: string): { patch: string; hunks: string[] } {
		const digester = createSubmissionDiffDigester();
		for (const line of diffText.split("\n")) digester.pushLine(line);
		return digester.finish();
	}

	it("digestSubmissionDiff preserves -- and ++ content lines inside hunks and distinguishes whitespace-only changes", () => {
		const removeSqlComment = [
			"diff --git a/query.sql b/query.sql",
			"--- a/query.sql",
			"+++ b/query.sql",
			"@@ -1,1 +0,0 @@",
			"--- comment one",
		].join("\n");
		assert.equal(digestSubmissionDiff(removeSqlComment).hunks.length, 1);

		const addX = ["diff --git a/a.c b/a.c", "--- a/a.c", "+++ b/a.c", "@@ -1,1 +1,1 @@", "-old", "+++ x"].join("\n");
		const addY = ["diff --git a/a.c b/a.c", "--- a/a.c", "+++ b/a.c", "@@ -1,1 +1,1 @@", "-old", "+++ y"].join("\n");
		assert.notDeepEqual(digestSubmissionDiff(addX).hunks, digestSubmissionDiff(addY).hunks);

		const wsA = [
			"diff --git a/app.py b/app.py",
			"--- a/app.py",
			"+++ b/app.py",
			"@@ -1,1 +1,1 @@",
			"-line2",
			"+line 2",
		].join("\n");
		const wsB = [
			"diff --git a/app.py b/app.py",
			"--- a/app.py",
			"+++ b/app.py",
			"@@ -1,1 +1,1 @@",
			"-line2",
			"+l ine2",
		].join("\n");
		assert.notEqual(digestSubmissionDiff(wsA).patch, digestSubmissionDiff(wsB).patch);
	});

	it("submissionGitFacts distinguishes CRLF vs LF and distinct non-UTF-8 bytes verbatim", async () => {
		const repo = makeTempRoot();
		const runGit = (args: string[]) => gitExecFileSync(["-C", repo, ...args], { encoding: "utf8" }).trim();
		runGit(["init", "-q", "-b", "main"]);
		runGit(["config", "user.name", "Test"]);
		runGit(["config", "user.email", "test@example.com"]);
		writeFileSync(path.join(repo, "f.txt"), Buffer.from("base\n"));
		runGit(["add", "f.txt"]);
		runGit(["commit", "-q", "-m", "base"]);
		const base = runGit(["rev-parse", "HEAD"]);

		const commitBytes = (content: Buffer, name: string): string => {
			runGit(["checkout", "-q", "--detach", base]);
			writeFileSync(path.join(repo, "f.txt"), content);
			runGit(["add", "f.txt"]);
			runGit(["commit", "-q", "-m", name]);
			return runGit(["rev-parse", "HEAD"]);
		};
		const lf = await submissionGitFacts(repo, base, commitBytes(Buffer.from("hello\n"), "lf"));
		const crlf = await submissionGitFacts(repo, base, commitBytes(Buffer.from("hello\r\n"), "crlf"));
		assert.ok(lf !== null && crlf !== null);
		assert.notEqual(lf.patch, crlf.patch);
		assert.notDeepEqual(lf.hunks, crlf.hunks);

		const bE9 = await submissionGitFacts(repo, base, commitBytes(Buffer.from([0x61, 0xe9, 0x0a]), "e9"));
		const bE8 = await submissionGitFacts(repo, base, commitBytes(Buffer.from([0x61, 0xe8, 0x0a]), "e8"));
		assert.ok(bE9 !== null && bE8 !== null);
		assert.notEqual(bE9.patch, bE8.patch);
		assert.notDeepEqual(bE9.hunks, bE8.hunks);
	});

	it("submissionGitFacts streams a multi-MB single-line diff linearly and matches digestSubmissionDiff", async () => {
		const repo = makeTempRoot();
		const runGit = (args: string[]) => gitExecFileSync(["-C", repo, ...args], { encoding: "utf8" }).trim();
		runGit(["init", "-q", "-b", "main"]);
		runGit(["config", "user.name", "Test"]);
		runGit(["config", "user.email", "test@example.com"]);
		writeFileSync(path.join(repo, "bundle.js"), "base\n", "utf8");
		runGit(["add", "bundle.js"]);
		runGit(["commit", "-q", "-m", "base"]);
		const base = runGit(["rev-parse", "HEAD"]);
		writeFileSync(path.join(repo, "bundle.js"), `${"a".repeat(4 * 1024 * 1024)}\n`, "utf8");
		runGit(["add", "bundle.js"]);
		runGit(["commit", "-q", "-m", "long-line"]);
		const commit = runGit(["rev-parse", "HEAD"]);
		const streamed = await submissionGitFacts(repo, base, commit);
		assert.ok(streamed !== null);
		const bufferedDiff = gitExecFileSync(
			[
				"-C",
				repo,
				"diff",
				"-U0",
				"--full-index",
				"--no-color",
				"--no-ext-diff",
				"--no-textconv",
				"--src-prefix=a/",
				"--dst-prefix=b/",
				`${base}..${commit}`,
			],
			{ encoding: "latin1", maxBuffer: 16 * 1024 * 1024 },
		);
		const buffered = digestSubmissionDiff(bufferedDiff);
		assert.equal(streamed.patch, buffered.patch);
		assert.deepEqual(streamed.hunks, buffered.hunks);
	});
});
